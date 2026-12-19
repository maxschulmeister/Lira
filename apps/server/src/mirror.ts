import { createJiraOptions } from "./jira-options";
import { openUserData } from "./user-state";
import { Database } from "bun:sqlite";
import { JiraError, type JiraRequest } from "./jira";
import { jiraProblem } from "./jira-problem";
import { boardFromInput, boardProject, withoutAddedBoard, type Configuration } from "./config";
import type { Board, Sprint } from "@lira/shared/issue-model";
import type { MigrationStatus, ServerEvent, SseDeltaPayload } from "@lira/shared/property-poll";
import { detailCache } from "./detail-cache";
import { historyCache, readHistory } from "./issue-history";
import { gitHubClient, gitHubConfiguration, gitHubToken } from "./github-pull-requests";
import { createPullRequestMirror } from "./pull-request-mirror";
import { createPropertyCache } from "./property-cache";
import { propertyFeed } from "./property-feed";
import { createClientProfile } from "./client-profile";
import { createMediaCaches } from "./media-caches";
import { threadParent } from "@lira/shared/jira-ops";
import {
  issueProjection,
  SLIM_VERSION,
  type IssueProjection,
  remoteLinkData,
  watcherList,
} from "./issue-projection";
import { createNotificationActivity } from "./notification-activity";
import { createInboxEnrichmentStore } from "./inbox-enrichment-store";
import { configureCacheDatabase, droppedBoardMeta, issueStore } from "./issue-store";
import { readWholeBoard, saveBoardPage, syncHealthOf } from "./board-sync";
import { boardEstimation, readSprints, refreshOpenSprints } from "./jira-sprints";
import { readEpics } from "./jira-epics";
import { siteFieldReader } from "./site-fields";
import { keptChildren, keptIssues } from "./kept-issues";
import {
  cadence,
  connectHeats,
  connectWakesInbox,
  createBackoff,
  createBoardSchedule,
  createOpenIssueSchedule,
  createSyncTelemetry,
  inboxDelay,
  SYNC_POLICY as POLICY,
} from "./sync-scheduler";

import type { saveAddedBoard as saveBoard } from "./server-config";
import type { ServerLifetime } from "./server-lifetime";

export function createMirror({ configuration, jira, cacheFile, userFile, saveAddedBoard, unseenChanged, lifetime }: {
  configuration: Configuration;
  jira: JiraRequest;
  cacheFile: string;
  userFile: string;
  saveAddedBoard: typeof saveBoard;
  unseenChanged: () => Promise<boolean>;
  lifetime: ServerLifetime;
}) {
  const BOARDS = [...configuration.boards];
  /** Set by `start`, from the site's fields. */
  let projection: IssueProjection;
  /** The site's story point field IDs, the preferred one first. Set by `start`. */
  let ESTIMATES: string[] = [];
  const boardEstimates = new Set<string>();
  const FULL_SYNC_EVERY_MS = 6 * 3600_000; // full sync also sweeps out issues that left a board
  const SSE_DELTA_MAX_KEYS = 25;
  const PAGE = 100;
  const PARALLEL = 4;

  // Every loop's timing is `POLICY` (sync-scheduler.ts); sync-simulator.ts counts an hour of its calls against the old timings.
  const boardSchedule = createBoardSchedule(POLICY);
  const inboxBackoff = createBackoff(POLICY.inboxBackoffMs, POLICY.inboxIdleMs);
  const openSchedule = createOpenIssueSchedule(undefined, POLICY.openIssueBackoffMs, POLICY.remoteLinkCadenceMs);
  const telemetry = createSyncTelemetry();

  const db = new Database(cacheFile, { create: true, strict: true });
  lifetime.onDispose(() => db.close());
  // Every open tab re-reads the views when one changes; `notify` is defined below and only runs after a write.
  configureCacheDatabase(db);
  let migration: MigrationStatus | undefined;
  /** Issues and the boards that hold them (an issue is on every board whose filter holds it). */
  const store = issueStore(db, (progress) => {
    migration = progress.completed < progress.total
      ? { label: progress.label, completed: progress.completed, total: progress.total }
      : undefined;
  });
  migration = undefined;
  /** Bumped when every board needs a full sync on its next turn: "5" came with per-board membership, whose migration kept only
   *  the last board's claim to a shared issue. */
  const fieldVersion = () => JSON.stringify(["6", projection.sprint]);
  db.run("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  // Drop orphaned server-side view-default:* entries (defaults moved to browser localStorage).
  db.run("DELETE FROM meta WHERE k LIKE 'view-default:%'");
  const propertyCache = createPropertyCache({ db, jira, boards: () => boards(), maxAgeMs: FULL_SYNC_EVERY_MS });
  const notificationActivity = createNotificationActivity(db);
  const inboxEnrichment = createInboxEnrichmentStore(db);

  const getMeta = (k: string) =>
    db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(k)?.v;
  const setMeta = (k: string, v: string) =>
    db.query("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(k, v);
  const pullRequestMirror = createPullRequestMirror({
    db,
    store,
    jira,
    projectIssue: (raw) => projection.slim(raw),
    meta: { get: getMeta, set: setMeta },
    cadence: () => {
      const active = hasActiveClients();
      return { prProbeMs: cadence(POLICY.prProbeMs, active), githubPollMs: cadence(POLICY.githubPollMs, active) };
    },
    githubOptions: { client: gitHubClient(() => gitHubToken()), ...gitHubConfiguration() },
    notify: () => notify(),
    onProbe: () => telemetry.recordJira("prProbe"),
    track: lifetime.track,
  });
  const source = JSON.stringify({ site: configuration.site, email: configuration.email });
  if (getMeta("source") && getMeta("source") !== source)
    throw new Error(
      "This cache belongs to another Jira site or account. Choose a different JIRA_CACHE or rerun setup.",
    );
  setMeta("source", source);
  const userData = openUserData(userFile, cacheFile, db, (kind) => notify(kind), source);
  lifetime.onDispose(() => userData.db.close());
  const views = userData.views;
  const ledger = userData.ledger;
  /** Saves an issue Jira returned, for the boards already holding it; never changes which boards those are. One no board holds
   *  is kept on none. */
  const saveContent = (raw: any) => {
    store.put({ key: raw.key, slim: pullRequestMirror.project(raw, store.boardsOf(raw.key)), full: raw });
    propertyCache.issueChanged();
  };
  const boardWrites = { see: store.see, updated: store.updated, saveContent };
  const save = db.transaction((board: number, issues: Parameters<typeof saveBoardPage>[1], seen: number, skipUnchanged = false) =>
    saveBoardPage(boardWrites, issues, { board, seen, skipUnchanged }),
  );

  /** Whether the mirror has the issue, reading it from Jira the first time something asks for it by key (kept-issues.ts). */
  const kept = keptIssues({
    has: (key) => !!store.updated(key),
    read: (key) => jira(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${projection.fields}`),
    save: saveContent,
  });

  const page = (board: number, jql: string, startAt: number) =>
    jira(
      `/rest/agile/1.0/board/${board}/issue?` +
        new URLSearchParams({
          jql,
          fields: projection.fields,
          startAt: String(startAt),
          maxResults: String(PAGE),
        }),
    );

  /** A board's columns and Jira project: its configuration lists status ids only; names and categories come from the status list.
   *  The project is the board's location (null for a board kept in a user's space): what an empty board creates in, and whose
   *  issue types the options list. */
  async function boardColumns(board: number): Promise<Board> {
    const [config, statuses] = await Promise.all([
      jira(`/rest/agile/1.0/board/${board}/configuration`),
      jira<any[]>("/rest/api/3/status"),
    ]);
    const byId = new Map(
      statuses.map((s) => [s.id, { id: s.id, name: s.name, category: s.statusCategory.key }]),
    );
    const columns = config.columnConfig.columns.map((c: any) => ({
      name: c.name,
      statuses: c.statuses.map(
        (s: any) => byId.get(s.id) ?? { id: s.id, name: s.id, category: "indeterminate" },
      ),
    }));
    const estimation = boardEstimation(config.estimation);
    if (estimation) boardEstimates.add(estimation.fieldId);
    return { id: board, name: config.name, columns, project: boardProject(config.location), estimation };
  }

  const sprintReads = new Map<number, Promise<boolean>>();
  const lastClosedRead = new Map<number, number>();
  /** Every sprint, closed ones included, is read this often: only a full read notices a closed sprint Jira no longer has. */
  const CLOSED_REFRESH_MS = 60_000;
  async function readSprintCatalog(board: number, previous: Sprint[] | null, probe: boolean) {
    if (!previous || probe || Date.now() - (lastClosedRead.get(board) ?? 0) >= CLOSED_REFRESH_MS) {
      const all = await readSprints(jira, board);
      lastClosedRead.set(board, Date.now());
      return all;
    }
    return refreshOpenSprints(jira, board, previous);
  }
  function refreshSprints(board: number, probe = false) {
    const pending = sprintReads.get(board);
    if (pending) return pending;
    const key = `sprints:${board}`;
    const previous = getMeta(key);
    if (previous === "null" && !probe) return Promise.resolve(false);
    const saved: Sprint[] | null = JSON.parse(previous ?? "null");
    const read = readSprintCatalog(board, saved, probe).then((sprints) => {
      const current = JSON.stringify(sprints);
      if (current === previous) return false;
      setMeta(key, current);
      notify("boards");
      return true;
    }).finally(() => sprintReads.delete(board));
    sprintReads.set(board, read);
    return read;
  }

  async function sprintsChanged(board: number) {
    try {
      await sprintReads.get(board)?.catch(() => {});
      await refreshSprints(board, true);
    } catch (error) {
      console.error(`[sprints] board ${board}:`, String(error).slice(0, 200));
    }
    boardSchedule.heat(false);
    live.wake();
  }

  /** While a first sync streams in, open tabs re-read the mirror at most this often. */
  const STREAM_NOTIFY_MS = 2_000;
  /** Full syncs under way, by board: the loop never starts a second read of a board one is still reading. */
  const fullSyncs = new Map<number, Promise<void>>();
  /** Reads every issue on the board and sweeps out the ones it no longer holds. `shown` runs once the first page and the
   *  board's columns are in: on the board's first sync it shows then, and the rest streams into open tabs (BJ-338). */
  function fullSync(board: number, shown?: () => void) {
    const run = readFullBoard(board, shown).finally(() => fullSyncs.delete(board));
    fullSyncs.set(board, run);
    return run;
  }
  async function readFullBoard(board: number, shown?: () => void) {
    const t0 = Date.now(),
      first = !getMeta(`full:${board}`);
    const version = fieldVersion();
    // Newest keys first keeps recent active tickets ahead of archived history, and stays stable across parallel startAt pages.
    const jql = "ORDER BY key DESC";
    // On a board's first sync, load the 100 most recently updated active (non-Done) issues right away so the user lands in
    // their space immediately with minimal layout shift while older/Done history streams in the background.
    const priorityJql = "statusCategory != Done ORDER BY updated DESC";
    let streamed = 0;
    const catalog = refreshSprints(board, true).catch((error) => {
      console.error(`[sprints] board ${board}:`, String(error).slice(0, 200));
    });
    const config = boardColumns(board);
    const readPage = async (query: string, startAt: number) => {
      await config;
      return page(board, query, startAt);
    };
    const { total } = await readWholeBoard({
      page: (startAt) => readPage(jql, startAt),
      priorityFirstPage: first ? () => readPage(priorityJql, 0) : undefined,
      columns: () => config,
      save: (issues) => save(board, issues, t0),
      shown: (columns, progress) => {
        setMeta(`config:${board}`, JSON.stringify(columns));
        boardSync.set(board, { ...boardSync.get(board), progress });
        if (first) notify("boards");
        shown?.();
      },
      landed: (progress) => {
        boardSync.set(board, { ...boardSync.get(board), progress: { ...progress } });
        if (!first || Date.now() - streamed < STREAM_NOTIFY_MS) return;
        streamed = Date.now();
        notify();
      },
      pageSize: PAGE,
      parallel: PARALLEL,
    });
    await catalog;
    const gone = store.sweep(board, t0);
    boardSync.set(board, { ...boardSync.get(board), progress: undefined });
    setMeta(`full:${board}`, String(t0));
    setMeta(`inc:${board}`, String(t0));
    setMeta(`fields:${board}`, version);
    console.log(`[sync] board ${board}: full, ${total} issues, ${gone} removed, ${Date.now() - t0}ms`);
  }

  /** The level-one issue types of a project (its epics), as Jira lists them, kept for a day. */
  const epicTypes = new Map<string, { at: number; names: string[] }>();
  async function epicTypeNames(project: string) {
    const cached = epicTypes.get(project);
    if (cached && Date.now() - cached.at < 86_400_000) return cached.names;
    const names = await jira<{ issueTypes?: { name?: string; hierarchyLevel?: number }[] }>(
      `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`,
    ).then(
      (r) => (r.issueTypes ?? []).flatMap((t) => (t.hierarchyLevel === 1 && t.name ? [t.name] : [])),
      () => ["Epic"],
    );
    const value = names.length ? names : ["Epic"];
    epicTypes.set(project, { at: Date.now(), names: value });
    return value;
  }
  /**
   * A project's epics, read apart from its board: Jira's board filters may leave epics out (the SPR board's does), and the
   * Epics page lists every epic of a space. Each is kept on no board until a board's own sync holds it.
   */
  async function syncEpics(project: string) {
    const t0 = Date.now(),
      marker = `epics:${project}`,
      since = getMeta(marker);
    const epics = await readEpics(jira, {
      project,
      types: await epicTypeNames(project),
      fields: projection.fields,
      ...(since === undefined ? {} : { since: Number(since), now: t0 }),
    });
    let changed = false;
    for (const raw of epics) {
      const before = store.updated(raw.key);
      // Jira's search index can lag a newer read: keep the newer copy, as a board's page does (board-sync.ts).
      if (before && before >= (raw.fields?.updated ?? "")) continue;
      saveContent(raw);
      changed = true;
    }
    setMeta(marker, String(t0));
    return changed;
  }

  /** Fetch issues updated since the last sync (with a minute of overlap). Returns the keys that actually changed. */
  async function incrementalSync(board: number): Promise<string[]> {
    const t0 = Date.now();
    const since = Number(getMeta(`inc:${board}`));
    const skipUnchanged = getMeta(`fields:${board}`) === fieldVersion();
    // Relative minutes avoid JQL's profile-timezone date parsing; +1 minute of overlap.
    const jql = `updated >= -${Math.ceil((t0 - since) / 60_000) + 1}m ORDER BY key ASC`;
    const keys: string[] = [];
    for (let s = 0, total = 1; s < total; s += PAGE) {
      telemetry.recordJira("board");
      const p = await page(board, jql, s);
      total = p.total;
      keys.push(...save(board, p.issues, t0, skipUnchanged));
    }
    setMeta(`inc:${board}`, String(t0));
    return keys;
  }

  const probed = new Map<number, number>();
  /** Returns whether the mirror changed. */
  async function syncBoard(board: number) {
    // A board added in the app is still streaming in: its own read tells open tabs.
    if (fullSyncs.has(board)) return false;
    const lastFull = Number(getMeta(`full:${board}`) ?? 0);
    if (getMeta(`fields:${board}`) !== fieldVersion() || Date.now() - lastFull > FULL_SYNC_EVERY_MS)
      return (await fullSync(board), true);
    // A board mirrored before its project was kept reads its configuration again, once.
    if (!("project" in (JSON.parse(getMeta(`config:${board}`) ?? "{}") as object)))
      setMeta(`config:${board}`, JSON.stringify(await boardColumns(board)));
    const [keys, sprintsChanged] = await Promise.all([
      incrementalSync(board),
      refreshSprints(board).catch((error) => {
        console.error(`[sprints] board ${board}:`, String(error).slice(0, 200));
        return false;
      }),
    ]);
    if (keys.length) console.log(`[sync] board ${board}: ${keys.join(" ")}`);
    if (Date.now() - (probed.get(board) ?? 0) < cadence(POLICY.probeMs, hasActiveClients())) return keys.length > 0 || sprintsChanged;
    probed.set(board, Date.now());
    // Jira has no feed of deleted issues. A board holding fewer issues than the mirror lost some (deleted or moved off it): resync it.
    telemetry.recordJira("probe");
    const { total } = await jira<{ total: number }>(
      `/rest/agile/1.0/board/${board}/issue?maxResults=1&fields=key`,
    );
    if (total < store.count(board)) return (await fullSync(board), true);
    return keys.length > 0 || sprintsChanged;
  }

  /** Per board: why the last sync failed, in words (jira-problem.ts), and a full sync's progress while it reads. */
  const boardSync = new Map<number, { error?: string; progress?: { loaded: number; total: number } }>();
  /** Records a board's sync outcome; open tabs re-read the health when the error appears, changes or clears. */
  function recordSync(board: number, error?: unknown) {
    const before = boardSync.get(board)?.error,
      after = error === undefined ? undefined : jiraProblem(error, configuration.site, board);
    boardSync.set(board, { ...boardSync.get(board), error: after });
    if (before !== after) notify();
  }
  /** What the app shows about syncing (board-sync.ts `syncHealthOf`). */
  const syncHealth = () => {
    const base = syncHealthOf(
      BOARDS.map((id) => ({ id, ...boardSync.get(id) })),
      (board) => !!getMeta(`full:${board}`),
    );
    return migration ? { ...base, migrating: migration } : base;
  };

  const feed = propertyFeed({
    store,
    read: (run) => db.transaction(run)(),
    boards: () => BOARDS,
    pending: () => propertyCache.pending,
    sync: syncHealth,
    onBootCache: (hit) => telemetry.recordBootCache(hit),
  });
  const { issues, streamIssues } = feed;
  const properties = (after?: number) => {
    telemetry.recordHttpPoll();
    return feed.poll(after);
  };
  const searchText = (key?: string) => store.searchText(BOARDS, key);

  type Client = { issue?: string; issues?: string[]; active?: boolean; send: (event?: ServerEvent) => void };
  const live = { clients: new Set<Client>(), wake: () => {}, wakeInbox: () => {}, wakeOpen: () => {} };
  lifetime.signal.addEventListener("abort", () => {
    live.wake();
    live.wakeInbox();
    live.wakeOpen();
  }, { once: true });
  const hasActiveClients = () => {
    for (const client of live.clients) if (client.active !== false) return true;
    return false;
  };
  /** Every issue an open connection names: one per tab before browsers shared a stream (web `event-stream.ts`). */
  const openIssueKeys = () =>
    new Set([...live.clients].flatMap((c) => (c.issues?.length ? c.issues : c.issue ? [c.issue] : [])));
  function wakeHot(issueKey?: string, immediateOpen = false) {
    boardSchedule.heat(true);
    openSchedule.heat(issueKey, immediateOpen);
    live.wake();
    live.wakeOpen();
  }
  /** When the last visible tab, and the last tab, left: one connecting soon after is the same tab reopening its event stream (an
   *  issue panel switch, or a moment away). */
  let lastActiveGoneAt = 0,
    lastClientGoneAt = 0;
  function sleepWakeable(ms: number, assign: (wake: () => void) => void) {
    if (lifetime.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, ms);
      assign(done);
    });
  }
  const syncStats = () => {
    let activeClients = 0;
    for (const client of live.clients) if (client.active !== false) activeClients++;
    return telemetry.snapshot({
      boardDelayMs: boardSchedule.delay(BOARDS, activeClients > 0),
      activeClients,
      openIssues: openIssueKeys().size,
    });
  };
  /** An open tab (visible or hidden), and the issue it shows when visible. Board sync polls fast right after activity and backs
   *  off when quiet; inbox notifications stay live for hidden tabs too so desktop pushes arrive without refreshing. */
  function watch(client: Client) {
    const now = Date.now(),
      hadClients = live.clients.size > 0,
      hadActive = hasActiveClients(),
      active = client.active !== false,
      returning = active && connectHeats(POLICY, { hadActive, lastActiveGoneAt, now });
    live.clients.add(client);
    if (returning) wakeHot(client.issue);
    else if (active) {
      // The same tab reopened its stream (an issue panel switch): only the new issue is checked sooner, and a board left waiting on
      // the no-tab delay in between waits no longer than with a visible tab.
      openSchedule.heat(client.issue);
      live.wakeOpen();
      if (!hadActive) {
        boardSchedule.activate();
        live.wake();
      }
    }
    if (connectWakesInbox(POLICY, { hadClients, lastClientGoneAt, now }) || (returning && !hadActive && POLICY.returnWakesInbox)) {
      inboxBackoff.heat();
      live.wakeInbox();
    }
    return () => {
      live.clients.delete(client);
      if (active && !hasActiveClients()) lastActiveGoneAt = Date.now();
      if (!live.clients.size) lastClientGoneAt = Date.now();
    };
  }
  let lastBroadcastRev = store.revision().revision;
  /** Tells every connected tab the mirror or inbox changed. Small mirror deltas stream directly in the SSE frame so tabs apply
   *  them without an extra HTTP round-trip; large bursts fall back to a bare "changed" ping. */
  const notify = (kind?: "inbox" | "boards" | "views" | "user-state") => {
    if (kind) {
      for (const client of live.clients) client.send(kind);
      return;
    }
    const prevRevision = lastBroadcastRev;
    const poll = feed.poll(prevRevision);
    lastBroadcastRev = poll.revision;
    if (!hasActiveClients()) return;
    const deltaSize = poll.kind === "delta" ? Object.keys(poll.entries).length + poll.removed.length : Infinity;
    let event: ServerEvent;
    if (poll.kind === "unchanged" || (poll.kind === "delta" && deltaSize <= SSE_DELTA_MAX_KEYS)) {
      const payload: SseDeltaPayload = { ...poll, prevRevision };
      event = { event: "delta", data: JSON.stringify(payload) };
      telemetry.recordSseDelta();
    } else {
      event = "changed";
      telemetry.recordSseFallback();
    }
    for (const client of live.clients) {
      if (client.active !== false) client.send(event);
    }
  };

  async function loop() {
    while (!lifetime.signal.aborted) {
      if (siteFields.due(missingSprintField())) await readProjection();
      const due = boardSchedule.due(BOARDS);
      const catalog = boards();
      // Every due board's project has its epics read too: they may not be on any board's filter.
      const projects = [...new Set(due.flatMap((id) => {
        const project = catalog.find((board) => board.id === id)?.project;
        return project ? [project.key] : [];
      }))];
      const [changed, epics] = await Promise.all([
        Promise.all(
          due.map(async (b) => {
            const synced = await syncBoard(b).then(
              (changed) => (recordSync(b), changed),
              (e) => (console.error(`[sync] board ${b}:`, e.message), recordSync(b, e), false),
            );
            const prs = await pullRequestMirror.refreshBoard(b).catch((e) => (console.error(`[prs] board ${b}:`, e.message), false));
            return synced || prs;
          }),
        ),
        Promise.all(
          projects.map((project) =>
            syncEpics(project).catch((e) => (console.error(`[epics] ${project}:`, String(e).slice(0, 200)), false)),
          ),
        ),
      ]);
      const anyChanged = changed.includes(true) || epics.includes(true);
      boardSchedule.record(due.map((b, i) => [b, changed[i]!] as const), hasActiveClients());
      if (anyChanged) notify();
      pullRequestMirror.poll(anyChanged);
      lifetime.track(propertyCache.enrich().catch((e) => console.error("[properties]", String(e).slice(0, 200))));
      await sleepWakeable(boardSchedule.msUntilNext(BOARDS), (wake) => {
        live.wake = wake;
      });
    }
  }

  /** Independent of board and PR syncs so slow board refreshes never delay live inbox updates or desktop pushes.
   *  When Jira's notification stream reports new activity, it also wakes the board/open-issue sync loops immediately. */
  async function watchInbox() {
    while (!lifetime.signal.aborted) {
      telemetry.recordJira("inbox");
      await unseenChanged().then(
        (moved) => {
          inboxBackoff.onResult(moved);
          if (!moved) return;
          if (live.clients.size) notify("inbox");
          if (hasActiveClients()) wakeHot(undefined, true);
        },
        (error: unknown) => {
          inboxBackoff.onResult(false);
          for (const source of ["Jira", "Confluence"] as const) {
            notificationActivity.check(source, "degraded", "The shared Atlassian bell could not be polled.");
          }
          console.error("[inbox]", String(error).slice(0, 200));
        },
      );
      const delay = inboxDelay(POLICY, inboxBackoff, { any: live.clients.size > 0, active: hasActiveClients() });
      await sleepWakeable(delay, (wake) => {
        live.wakeInbox = wake;
      });
    }
  }

  /** The `updated` each open issue a board holds had when last checked: the board's sync reads those, so their check is local. */
  const openSeen = new Map<string, string>();
  /** The issues open in tabs are checked on an adaptive backoff: a cheap `updated` read first (local for an issue a board holds,
   *  whose sync reads it as fast), and `/remotelink` or full fields only when `updated` moved or the slower remote-link cadence
   *  elapsed. */
  async function watchOpenIssues() {
    while (!lifetime.signal.aborted) {
      const open = openIssueKeys();
      for (const key of openSeen.keys()) if (!open.has(key)) openSeen.delete(key);
      const due = openSchedule.due(open);
      let changed = false;
      for (const { key, checkRemoteLinks, readDue } of due) {
        // Only issues the mirror has: one it lacks is read when something asks for it by key (`kept`), never by this poll, which
        // would ask Jira for an unsaved draft's key every few seconds.
        const updated = store.updated(key);
        if (!updated) {
          openSchedule.record(key, false, false);
          continue;
        }
        try {
          // A board's sync reads the issue as fast, so its check is local until its own read is due (every slowest step), which
          // still catches what the board can't: the issue deleted, or moved off the board.
          const onBoard = POLICY.openIssueTrustsBoard && store.boardsOf(key).some((b) => BOARDS.includes(b)) && !readDue;
          let moved: boolean;
          if (onBoard) {
            // The board's sync already saved and pushed it; only its web links are left to read.
            moved = openSeen.has(key) && openSeen.get(key) !== updated;
          } else {
            telemetry.recordJira("openIssue");
            const { fields } = await jira<{ fields: { updated: string } }>(
              `/rest/api/3/issue/${encodeURIComponent(key)}?fields=updated`,
            );
            moved = fields.updated !== updated;
          }
          const readLinks = checkRemoteLinks || moved;
          let issueChanged = false;
          if (readLinks) {
            telemetry.recordJira("remoteLink");
            const remote = await jira<any[]>(`/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`);
            if (propertyCache.storeRemoteLinks(key, remoteLinkData(remote))) {
              db.query("DELETE FROM issue_details WHERE key = ?").run(key); // the panel's web links too
              pullRequestMirror.reprojectKey(key);
              issueChanged = true;
            }
          }
          if (moved && !onBoard) {
            saveContent(await jira(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${projection.fields}`));
            console.log(`[sync] open issue ${key}`);
            issueChanged = true;
          }
          openSeen.set(key, store.updated(key) ?? updated);
          // A board-held issue that moved checks again soon, though the board's sync already told the tabs.
          openSchedule.record(key, issueChanged || moved, readLinks, !onBoard);
          if (issueChanged) changed = true;
        } catch (error) {
          if ((error as { status?: number }).status === 404) {
            store.remove(key);
            openSchedule.record(key, true, false);
            changed = true;
          } else {
            openSchedule.record(key, false, false);
            console.error(`[sync] ${key}:`, String(error).slice(0, 200));
          }
        }
      }
      if (changed) notify();
      await sleepWakeable(openSchedule.msUntilNext(openIssueKeys()), (wake) => {
        live.wakeOpen = wake;
      });
    }
  }

  const siteFields = siteFieldReader({
    read: () => jira<unknown[]>("/rest/api/3/field"),
    cached: () => JSON.parse(getMeta("issue-fields") ?? "null"),
    save: (fields) => setMeta("issue-fields", JSON.stringify(fields)),
  });
  /** A board with a sprint catalog on a site whose field list had no Sprint field yet (see site-fields.ts). The new
   *  projection changes `fieldVersion`, so every board reads its issues in full again with the field. */
  const missingSprintField = () =>
    !projection.sprint && BOARDS.some((board) => (getMeta(`sprints:${board}`) ?? "null") !== "null");
  async function readProjection() {
    projection = issueProjection(await siteFields.read(), boardEstimates);
    ESTIMATES = projection.estimates;
  }
  /** Discovers the site fields, re-projects the cache, then starts polling Jira. */
  async function start() {
    for (const board of boards()) {
      if (board.estimation) boardEstimates.add(board.estimation.fieldId);
    }
    await readProjection();
    // Expand existing cached rows immediately; a subsequent full sync fetches newly requested fields.
    if (getMeta("slim-version") !== SLIM_VERSION) {
      const total = db.query<{ n: number }, []>("SELECT count(*) AS n FROM issues").get()!.n;
      if (total) migration = { label: "Updating local database", completed: 0, total };
      try {
        db.transaction(() => {
          const rows = db.query<{ key: string; full: string }, []>("SELECT key, full FROM issues");
          let completed = 0;
          for (const row of rows.iterate()) {
            store.replaceSlim(row.key, pullRequestMirror.project(JSON.parse(row.full), store.boardsOf(row.key)));
            completed++;
            if (total) migration = { label: "Updating local database", completed, total };
          }
          setMeta("slim-version", SLIM_VERSION);
        })();
      } finally {
        migration = undefined;
      }
    }
    forgetDroppedBoards();
    feed.configure();
    lastBroadcastRev = feed.revision();
    lifetime.track(loop());
    lifetime.track(watchOpenIssues());
    lifetime.track(watchInbox());
  }

  /** Boards no longer configured (dropped from setup, or removed in the app last run) let go of their issues and memberships,
   *  keeping any a configured board holds or that is kept on no board, and of their sync state (BJ-342). */
  function forgetDroppedBoards() {
    const dropped = store.forgetBoards(BOARDS);
    const keys = db.query<{ k: string }, []>("SELECT k FROM meta").all().map((r) => r.k);
    const forget = db.query("DELETE FROM meta WHERE k = ?");
    for (const k of droppedBoardMeta(keys, BOARDS)) forget.run(k);
    if (dropped.length) console.log(`[sync] forgot boards no longer configured: ${dropped.join(", ")}`);
  }

  // --- reads (the UI only ever reads from here) ---

  /** `removable` is true whenever more than one space is configured, so any space can be removed while keeping at least one. */
  const boards = (): Board[] =>
    BOARDS.flatMap((id) => {
      const config: Board | null = JSON.parse(getMeta(`config:${id}`) ?? "null");
      if (!config) return [];
      const sprints: Sprint[] | null = JSON.parse(getMeta(`sprints:${id}`) ?? "null");
      return [{ ...config, removable: BOARDS.length > 1, ...(sprints ? { sprints } : {}) }];
    });

  /** Adds a board from a pasted link or ID: checked against Jira (reads only), mirrored, then saved for this site and pushed to open tabs. */
  async function addBoard(input: string) {
    const id = boardFromInput(input, configuration.site);
    if (BOARDS.includes(id)) {
      const name = boards().find((b) => b.id === id)?.name ?? `Board ${id}`;
      return { id, message: `${name} is already in your sidebar.` };
    }
    try {
      await jira(`/rest/agile/1.0/board/${id}`);
      // The site's first Scrum board may come with its Sprint field: read the field list before the board's first page.
      if (!projection.sprint) await readProjection();
      // The board is added once its first page is in, and the rest streams in (BJ-338). A later page that fails is the
      // board's sync error, and the loop reads the board in full again.
      await new Promise<void>((added, failed) => {
        let shown = false;
        lifetime.track(fullSync(id, () => ((shown = true), added())).then(
          () => notify(),
          (error) => {
            if (!shown) return failed(error);
            console.error(`[sync] board ${id}:`, String(error).slice(0, 300));
            recordSync(id, error);
          },
        ));
      });
    } catch (error) {
      console.error(`[boards] add ${id}:`, String(error).slice(0, 300));
      if (error instanceof JiraError && [400, 401, 403, 404].includes(error.status))
        throw new Error(
          `Board ${id} doesn't exist on ${new URL(configuration.site).host}, or your Jira account can't see it.`,
          { cause: error },
        );
      throw new Error(`Could not read board ${id} from Jira. Retry in a moment.`, { cause: error });
    }
    await saveAddedBoard(id);
    if (!BOARDS.includes(id)) BOARDS.push(id);
    feed.configure();
    lastBroadcastRev = feed.revision();
    notify("boards");
    return { id, message: `Added ${boards().find((b) => b.id === id)?.name ?? `board ${id}`}.` };
  }

  /** Removes a space from this site's sidebar (keeping at least one). Its cached rows stay unread until the next start forgets
   *  them (`forgetDroppedBoards`). */
  async function removeBoard(id: number) {
    if (!BOARDS.includes(id)) throw new Error("That space is not in your sidebar.");
    if (BOARDS.length <= 1) throw new Error("Keep at least one space in your sidebar.");
    await saveAddedBoard(id, withoutAddedBoard);
    BOARDS.splice(BOARDS.indexOf(id), 1);
    feed.configure();
    lastBroadcastRev = feed.revision();
    boardSync.delete(id);
    lastClosedRead.delete(id);
    notify("boards");
  }

  const details = detailCache(db, async (key) => {
    // The Agile endpoint returns legacy strings. API v3 preserves Jira's rich ADF tree.
    // Remote ("web") links someone added in Jira; the app shows them as link resources. Read alongside the fields.
    const [detail, remotelinks] = await Promise.all([
      jira(
        `/rest/api/3/issue/${encodeURIComponent(key)}?fields=description,comment,reporter,created,updated,attachment`,
      ),
      jira<any[]>(`/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`),
    ]);
    detail.fields.attachment ??= [];
    detail.remotelinks = remotelinks.flatMap((l) =>
      l.object?.url ? [{ url: l.object.url, title: l.object.title ?? l.object.url }] : [],
    );
    if (propertyCache.storeRemoteLinks(key, remoteLinkData(remotelinks))) {
      pullRequestMirror.reprojectKey(key);
      notify();
    }
    const comments = detail.fields.comment;
    if (comments?.total) {
      // The comment endpoint carries Jira's reply threads (parentId), and the comment property older replies from this app kept them in.
      const complete: any[] = [];
      for (let start = 0; start < comments.total; start += 100) {
        const page = await jira(
          `/rest/api/3/issue/${encodeURIComponent(key)}/comment?startAt=${start}&maxResults=100&expand=properties`,
        );
        complete.push(...page.comments);
        if (!page.comments.length) break;
      }
      detail.fields.comment = {
        ...comments,
        comments: complete.map(threadParent),
      };
    }
    return detail;
  });
  /** Every child Jira gives an issue through its `parent` field, kept when no board brought it (kept-issues.ts `keptChildren`). */
  const children = keptChildren({
    search: async (key) => {
      const found: any[] = [];
      let nextPageToken: string | undefined;
      do {
        const page = await jira<{ issues?: any[]; nextPageToken?: string }>(
          "/rest/api/3/search/jql?" +
            new URLSearchParams({
              jql: `parent = "${key}"`,
              fields: projection.fields,
              maxResults: "100",
              ...(nextPageToken ? { nextPageToken } : {}),
            }),
        );
        found.push(...(page.issues ?? []));
        nextPageToken = page.nextPageToken;
      } while (nextPageToken);
      return found;
    },
    updated: (key) => store.updated(key),
    save: saveContent,
    keptUnder: (key) =>
      db
        .query<{ key: string }, [string]>(
          `SELECT key FROM issues i WHERE json_extract(slim,'$.parent') = ?
             AND NOT EXISTS (SELECT 1 FROM issue_boards m WHERE m.key = i.key)`,
        )
        .all(key)
        .map((r) => r.key),
    read: (key) => jira(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${projection.fields}`),
    remove: (key) => store.remove(key),
  });
  /** The issue's details; one the mirror lacks is read and kept first (`kept`). Undefined when Jira has no such issue. Its
   *  children no board holds are read alongside, and open tabs hear when one arrives. */
  const issue = async (key: string) => {
    if (!(await kept(key))) return undefined;
    const [row] = store.rowsByKeys([key]);
    lifetime.track(children(key, row && JSON.parse(row.slim).level).then(
      (saved) => saved && notify(),
      (e) => console.error(`[sync] children of ${key}:`, String(e).slice(0, 200)),
    ));
    return details.read(key);
  };
  /** Where the mirror last saw `key` in its workflow: the project and type that pick the workflow, and the status. */
  const workflowPlace = (key: string) =>
    db
      .query<{ project: string; type: string; status: string }, [string]>(
        `SELECT json_extract(full,'$.fields.project.id') AS project, json_extract(full,'$.fields.issuetype.id') AS type,
          json_extract(full,'$.fields.status.id') AS status FROM issues WHERE key = ?`,
      )
      .get(key) ?? undefined;
  const histories = historyCache(
    db,
    (key) => readHistory(jira, key),
    (key) =>
      db
        .query<{ updated: string }, [string]>(
          "SELECT updated FROM issues WHERE key = ?",
        )
        .get(key)?.updated,
  );
  /** The issue's whole Jira changelog for its Activity, read apart from the details so it never holds up their first paint. */
  const history = async (key: string) => ((await kept(key)) ? histories(key) : undefined);
  const pullRequests = pullRequestMirror.read;
  /** Re-read one issue from Jira after a write, so reads and the next client poll see Jira's truth. Null when it no longer exists. */
  async function refresh(
    key: string,
    board?: number,
  ): Promise<{ issue: any; full: any } | null> {
    // Watchers are read alongside, so a write settles in two Jira round trips, not four (R2-create-D2).
    const watching = jira(`/rest/api/3/issue/${encodeURIComponent(key)}/watchers`);
    watching.catch(() => {});
    let raw: any;
    try {
      raw = await jira(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=${projection.fields}`);
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        store.remove(key);
        notify(); // other tabs drop it
        return null;
      }
      throw error;
    }
    // `board` is the board a new issue was made on (jira-writes.ts sends it for a create only): it starts there. An issue no
    // board holds (one linked from a board issue) is kept on none, and so is an epic: a board's filter decides whether a board
    // holds one, and the Epics page reads epics from their Jira project (syncEpics), so claiming one would only make the board's
    // next sync sweep it away.
    if (board !== undefined && Number(raw.fields?.issuetype?.hierarchyLevel ?? 0) < 1) store.claim(raw.key, board, BOARDS);
    const held = store.boardsOf(raw.key);
    saveContent(raw);
    // The write's own `updated` isn't news to the open issue's check: the details below re-read its web links.
    if (openSeen.has(raw.key)) openSeen.set(raw.key, raw.fields.updated);
    db.query("DELETE FROM issue_details WHERE key = ?").run(raw.key);
    const [full, w] = await Promise.all([details.read(raw.key, true), watching]),
      issue = { boards: BOARDS.filter((b) => held.includes(b)), ...pullRequestMirror.project(raw, held) };
    const { watchers, watchersComplete } = watcherList(w);
    propertyCache.storeWatchers(key, { watchers, watchersComplete });
    notify(); // other tabs see the write
    boardSchedule.heat(false);
    openSchedule.heat(raw.key, false);
    return {
      issue: { ...issue, watchers, watchersComplete },
      full: full && JSON.parse(full),
    };
  }
  const { avatar, favicon, media, smartLinkDetails } = createMediaCaches({
    db,
    site: configuration.site,
    auth: configuration,
    readIssue: details.readParsed,
    jira,
  });
  const clientInfo = createClientProfile({
    site: configuration.site,
    jira,
    meta: { get: getMeta, set: setMeta },
  });

  const options = createJiraOptions({
    jira,
    projectKeys: () => [
      ...boards().flatMap((board: Board) => (board.project ? [board.project.key] : [])),
      ...store.projectKeys(),
    ],
  });

  return {
    BOARDS, estimates: () => ESTIMATES, ledger, notificationActivity, inboxEnrichment, userData, views,
    syncHealth, migration: () => migration, issues, streamIssues, properties, searchText,
    ftsSearch: (q: string, limit?: number) => store.ftsSearch(BOARDS, q, limit), syncStats, watch, start, boards, addBoard,
    removeBoard, sprintsChanged, boardsOf: (key: string) => store.boardsOf(key), issue, workflowPlace, history, pullRequests, refresh, avatar, favicon, media,
    smartLinkDetails, clientInfo, options,
  };
}
