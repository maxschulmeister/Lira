import type { PullRequest } from "@lira/shared/pull-requests";
import {
  cadence,
  connectHeats,
  connectWakesInbox,
  createBackoff,
  createBoardSchedule,
  createOpenIssueSchedule,
  inboxDelay,
  LEGACY_POLICY,
  manualPrTtl,
  recentlyTouchedDue,
  SYNC_POLICY,
  type SyncPolicy,
} from "./sync-scheduler";

/** An hour of the mirror's background Jira and GitHub calls on a virtual clock, by endpoint, under a `SyncPolicy`: the board loop,
 *  InboxPulse, the open-issue check, the probes, the GitHub poll, and enrichment, each run as mirror.ts, pull-request-mirror.ts and
 *  property-cache.ts run them, through the same scheduler functions (backoff, open-issue schedule, cadences, connect heat, manual
 *  pull request TTL, recent recheck). `bun apps/server/src/sync-simulator.ts` prints the before/after tables. */

export const ENDPOINTS = [
  "boardIncremental",
  "deletedProbe",
  "prIndexProbe",
  "openIssueUpdated",
  "openIssueFull",
  "openIssueRemoteLink",
  "inboxPulse",
  "enrichChangelog",
  "enrichWatchers",
  "enrichRemoteLink",
  "githubOrgPoll",
  "githubManualPr",
] as const;
export type Endpoint = (typeof ENDPOINTS)[number];
/** Reads the user's own actions make (a write's re-read, an issue panel's details): the same under any policy. */
export const USER_ENDPOINTS = ["userWrite", "userPanel"] as const;
type UserEndpoint = (typeof USER_ENDPOINTS)[number];

export const HOUR = 3_600_000;
const MIN = 60_000;
/** Each Jira or GitHub request's round trip. */
export const LATENCY_MS = 1_500;
/** `unseenChanged`'s own guard (notifications.ts). */
const INBOX_GUARD_MS = 8_000;
/** property-cache.ts: with nothing due, enrichment looks again only this often unless the mirror changes. */
const ENRICH_IDLE_SCAN_MS = 30_000;
/** pull-request-mirror.ts `MANUAL_PR_BATCH`. */
const MANUAL_PR_BATCH = 10;
/** A write: the PUT, the issue and its watchers re-read, and the details (issue and web links) re-read. */
const WRITE_CALLS = 5;
/** Opening an issue panel: details (issue and web links), history, and children. */
const PANEL_CALLS = 4;

export type TabState = "none" | "hidden" | "visible";
/** One hour of use, repeated: the counted hour follows a warm-up hour so every gate and backoff is in its steady state. Issue keys
 *  name their board by prefix: `A-` board 0, `B-` board 1, `X-` no board. */
export type Scenario = {
  name: string;
  boards: number;
  /** The one browser tab's state from each time on. */
  tab: { at: number; state: TabState }[];
  /** The visible tab's open issue panel from each time on (each change reopens its event stream). */
  panel: { at: number; key?: string }[];
  /** Changes someone else makes in Jira. */
  changes: { at: number; key: string }[];
  /** Notifications addressed to the user (InboxPulse moves). */
  notifications: number[];
  /** The user's own writes. */
  writes: { at: number; key: string }[];
  /** Manually linked GitHub pull requests (Jira web links), by state. */
  manualPrs: PullRequest["status"][];
};

const boardOf = (key: string) => (key.startsWith("A-") ? 0 : key.startsWith("B-") ? 1 : undefined);

export type Freshness = { key: string; at: number; seenAt: number; latency: number; onBoard: boolean; open: boolean };
export type SimulationResult = {
  calls: Record<Endpoint, number>;
  /** When each counted call was made. */
  times: Record<Endpoint, number[]>;
  user: Record<UserEndpoint, number>;
  total: number;
  freshness: Freshness[];
};

/** Runs two hours of `scenario` under `policy` and counts the second. `extraChanges` are absolute times (ms from the start of the
 *  warm-up hour): the freshness tests place one change at every offset of a backoff cycle. */
export function simulate(policy: SyncPolicy, scenario: Scenario, extraChanges: { at: number; key: string }[] = []): SimulationResult {
  const hours = 2,
    end = hours * HOUR;
  const repeat = <T extends { at: number }>(items: T[]) =>
    Array.from({ length: hours }, (_, h) => items.map((item) => ({ ...item, at: item.at + h * HOUR }))).flat();
  const counted = (at: number) => at >= HOUR && at < end;

  const calls = Object.fromEntries(ENDPOINTS.map((e) => [e, 0])) as Record<Endpoint, number>;
  const user = Object.fromEntries(USER_ENDPOINTS.map((e) => [e, 0])) as Record<UserEndpoint, number>;
  const times = Object.fromEntries(ENDPOINTS.map((e) => [e, [] as number[]])) as Record<Endpoint, number[]>;
  const record = (endpoint: Endpoint, at: number, n = 1) => {
    if (!counted(at)) return;
    calls[endpoint] += n;
    times[endpoint].push(at);
  };

  // ——— Jira's truth and the mirror's copy ———
  const changes = [...repeat(scenario.changes), ...extraChanges].map((c) => ({ ...c, seenAt: undefined as number | undefined }));
  const writes = repeat(scenario.writes);
  /** When Jira last updated `key`, as a read issued at `t` sees it. */
  const jiraUpdated = (key: string, t: number) => {
    let latest = 0;
    for (const c of changes) if (c.key === key && c.at <= t && c.at > latest) latest = c.at;
    for (const w of writes) if (w.key === key && w.at <= t && w.at > latest) latest = w.at;
    return latest;
  };
  const mirror = new Map<string, number>();
  const keys = [...new Set([...changes, ...writes].map((c) => c.key))];
  /** Enrichment's row per touched issue: the `updated` it was read for and when (property-cache.ts). */
  const enriched = new Map<string, { source: number; synced: number }>();
  let nextScan = 0;
  /** The mirror saves what a read issued at `issuedAt` saw of `key`: open tabs see it when the read lands. */
  function save(key: string, issuedAt: number) {
    const updated = jiraUpdated(key, issuedAt);
    if (updated <= (mirror.get(key) ?? 0)) return false;
    mirror.set(key, updated);
    nextScan = 0;
    for (const c of changes) if (c.key === key && c.at <= issuedAt && c.seenAt === undefined) c.seenAt = issuedAt + LATENCY_MS;
    return true;
  }

  // ——— The clock and its timers ———
  let now = 0,
    seq = 0;
  type Timer = { at: number; seq: number; run: () => void; cancelled?: boolean };
  const queue: Timer[] = [];
  const timer = (at: number, run: () => void) => {
    const t = { at, seq: seq++, run };
    queue.push(t);
    return t;
  };
  type Loop = { sleeping?: Timer; run: () => void };
  /** `sleepWakeable`: a wake ends the loop's sleep now; a loop mid-request isn't sleeping, so the wake is lost. */
  const sleep = (loop: Loop, ms: number) =>
    void (loop.sleeping = timer(now + ms, () => {
      loop.sleeping = undefined;
      loop.run();
    }));
  const wake = (loop: Loop) => {
    if (!loop.sleeping) return;
    loop.sleeping.cancelled = true;
    sleep(loop, 0);
  };

  // ——— Tabs ———
  let tab: TabState = "none",
    panel: string | undefined,
    lastActiveGoneAt = -Infinity,
    lastClientGoneAt = -Infinity;
  const active = () => tab === "visible";
  const openKeys = () => new Set(active() && panel ? [panel] : []);

  const boards = Array.from({ length: scenario.boards }, (_, board) => board);
  const boardSchedule = createBoardSchedule(policy, () => now);
  const inboxBackoff = createBackoff(policy.inboxBackoffMs, policy.inboxIdleMs);
  const openSchedule = createOpenIssueSchedule(() => now, policy.openIssueBackoffMs, policy.remoteLinkCadenceMs);
  const probed = new Map<number, number>(),
    prsProbed = new Map<number, number>();
  let githubPolled = -Infinity;
  const manualReadAt = scenario.manualPrs.map(() => -Infinity);

  function wakeHot(key?: string, immediate = false) {
    boardSchedule.heat(true);
    openSchedule.heat(key, immediate);
    wake(boardLoop);
    wake(openLoop);
  }

  // ——— mirror.ts `loop` ———
  const boardLoop: Loop = {
    run() {
      const start = now;
      let body = 0;
      const results: [number, boolean][] = [];
      for (const board of boardSchedule.due(boards)) {
        let t = start,
          changed = false;
        // incrementalSync: one page.
        record("boardIncremental", t);
        for (const key of keys) if (boardOf(key) === board && save(key, t)) changed = true;
        results.push([board, changed]);
        t += LATENCY_MS;
        if (t - (probed.get(board) ?? -Infinity) >= cadence(policy.probeMs, active())) {
          probed.set(board, t);
          record("deletedProbe", t);
          t += LATENCY_MS;
        }
        // pullRequestMirror.refreshBoard
        if (t - (prsProbed.get(board) ?? -Infinity) >= cadence(policy.prProbeMs, active())) {
          prsProbed.set(board, t);
          record("prIndexProbe", t);
          t += LATENCY_MS;
        }
        body = Math.max(body, t - start);
      }
      timer(start + body, () => {
        boardSchedule.record(results, active());
        pollGitHub();
        enrich();
        sleep(boardLoop, boardSchedule.msUntilNext(boards));
      });
    },
  };

  // pull-request-mirror.ts `syncGitHub` and `syncManualPullRequests`
  function pollGitHub() {
    if (now - githubPolled < cadence(policy.githubPollMs, active())) return;
    githubPolled = now;
    record("githubOrgPoll", now);
    let t = now + LATENCY_MS,
      reads = 0;
    scenario.manualPrs.forEach((status, i) => {
      if (reads >= MANUAL_PR_BATCH || t - manualReadAt[i]! < manualPrTtl(policy, status)) return;
      reads++;
      record("githubManualPr", t);
      t += LATENCY_MS;
      manualReadAt[i] = t;
    });
  }

  // property-cache.ts `enrichProperties`
  function enrich() {
    if (now < nextScan) return;
    const due = [...mirror].filter(([key, updated]) => {
      const row = enriched.get(key);
      return !row || row.source !== updated || recentlyTouchedDue(policy, updated, row.synced, now);
    });
    if (!due.length) return void (nextScan = now + ENRICH_IDLE_SCAN_MS);
    // Due only as recently touched: with `recentRecheckLinksOnly`, its web links alone.
    const full = due.filter(([key, updated]) => !policy.recentRecheckLinksOnly || enriched.get(key)?.source !== updated);
    if (full.length) record("enrichChangelog", now);
    record("enrichWatchers", now, full.length);
    record("enrichRemoteLink", now, due.length);
    for (const [key, updated] of due) enriched.set(key, { source: updated, synced: now + 2 * LATENCY_MS });
  }

  // ——— mirror.ts `watchInbox` ———
  let pulsedAt: number | undefined;
  const notifications = repeat(scenario.notifications.map((at) => ({ at }))).map((n) => n.at);
  const inboxLoop: Loop = {
    run() {
      let moved = false,
        t = now;
      if (pulsedAt === undefined || now - pulsedAt >= INBOX_GUARD_MS) {
        record("inboxPulse", now);
        const since = pulsedAt;
        moved = since !== undefined && notifications.some((n) => n > since && n <= now);
        pulsedAt = now;
        t += LATENCY_MS;
      }
      timer(t, () => {
        inboxBackoff.onResult(moved);
        if (moved && active()) wakeHot(undefined, true);
        sleep(inboxLoop, inboxDelay(policy, inboxBackoff, { any: tab !== "none", active: active() }));
      });
    },
  };

  // ——— mirror.ts `watchOpenIssues` ———
  const openSeen = new Map<string, number>();
  const openLoop: Loop = {
    run() {
      const open = openKeys();
      for (const key of openSeen.keys()) if (!open.has(key)) openSeen.delete(key);
      const due = openSchedule.due(open);
      const start = now;
      for (const { key, checkRemoteLinks, readDue } of due) {
        const updated = mirror.get(key) ?? 0;
        const onBoard = policy.openIssueTrustsBoard && boardOf(key) !== undefined && !readDue;
        let moved: boolean;
        if (onBoard) {
          moved = openSeen.has(key) && openSeen.get(key) !== updated;
        } else {
          record("openIssueUpdated", now);
          moved = jiraUpdated(key, now) > updated;
          now += LATENCY_MS;
        }
        const readLinks = checkRemoteLinks || moved;
        if (readLinks) {
          record("openIssueRemoteLink", now);
          now += LATENCY_MS;
        }
        if (moved && !onBoard) {
          record("openIssueFull", now);
          save(key, now);
          now += LATENCY_MS;
        }
        openSeen.set(key, mirror.get(key) ?? 0);
        openSchedule.record(key, moved, readLinks, !onBoard);
      }
      const body = now - start;
      now = start;
      timer(start + body, () => sleep(openLoop, openSchedule.msUntilNext(openKeys())));
    },
  };

  // ——— What the user does ———
  /** mirror.ts `watch`. The tab reopens its event stream on each change of state or issue panel; the old stream drops first, the
   *  worse order (the board and inbox see no tab for a moment). */
  function reconnect(state: TabState) {
    if (tab === "visible") lastActiveGoneAt = now;
    if (tab !== "none") lastClientGoneAt = now;
    tab = "none";
    if (state === "none") return;
    const visible = state === "visible",
      returning = visible && connectHeats(policy, { hadActive: false, lastActiveGoneAt, now });
    tab = state;
    if (returning) wakeHot(panel);
    else if (visible) {
      openSchedule.heat(panel);
      wake(openLoop);
      boardSchedule.activate();
      wake(boardLoop);
    }
    if (connectWakesInbox(policy, { hadClients: false, lastClientGoneAt, now }) || (returning && policy.returnWakesInbox)) {
      inboxBackoff.heat();
      wake(inboxLoop);
    }
  }
  function setTab(state: TabState) {
    if (state !== tab) reconnect(state);
  }
  function setPanel(key: string | undefined) {
    panel = key;
    if (key) user.userPanel += counted(now) ? PANEL_CALLS : 0;
    if (active()) reconnect("visible");
  }
  function write(key: string) {
    if (counted(now)) user.userWrite += WRITE_CALLS;
    // `refresh`: the write's own re-read saves it, then heats without waking.
    mirror.set(key, now);
    nextScan = 0;
    if (openSeen.has(key)) openSeen.set(key, now);
    boardSchedule.heat(false);
    openSchedule.heat(key, false);
  }

  for (const { at, state } of repeat(scenario.tab)) timer(at, () => setTab(state));
  for (const { at, key } of repeat(scenario.panel)) timer(at, () => setPanel(key));
  for (const { at, key } of writes) timer(at, () => write(key));
  // `start`: the loops begin together.
  timer(0, boardLoop.run);
  timer(0, inboxLoop.run);
  timer(0, openLoop.run);

  while (queue.length) {
    let next = 0;
    for (let i = 1; i < queue.length; i++) {
      const a = queue[i]!,
        b = queue[next]!;
      if (a.at < b.at || (a.at === b.at && a.seq < b.seq)) next = i;
    }
    const [t] = queue.splice(next, 1);
    if (t!.cancelled) continue;
    if (t!.at >= end) break;
    now = t!.at;
    t!.run();
  }

  const openAt = (key: string, at: number) => {
    let state: TabState = "none",
      open: string | undefined;
    for (const s of repeat(scenario.tab)) if (s.at <= at) state = s.state;
    for (const p of repeat(scenario.panel)) if (p.at <= at) open = p.key;
    return state === "visible" && open === key;
  };
  const freshness = changes
    .filter((c) => counted(c.at) && c.seenAt !== undefined)
    .map((c) => ({
      key: c.key,
      at: c.at,
      seenAt: c.seenAt!,
      latency: c.seenAt! - c.at,
      onBoard: boardOf(c.key) !== undefined,
      open: openAt(c.key, c.at),
    }));
  return { calls, times, user, total: ENDPOINTS.reduce((sum, e) => sum + calls[e], 0), freshness };
}

// ——— The scenarios, fixed before measuring ———

const every = (stepMs: number, offsetMs: number, count: number) => Array.from({ length: count }, (_, i) => offsetMs + i * stepMs);
/** Three manually linked pull requests outside the configured GitHub organisations: one open, one merged, one closed. */
const MANUAL_PRS: PullRequest["status"][] = ["open", "merged", "declined"];

/** No tab open; teammates change 12 board issues and the user gets 3 notifications. */
export const IDLE_NO_TAB: Scenario = {
  name: "idle, no tab",
  boards: 2,
  tab: [{ at: 0, state: "none" }],
  panel: [],
  changes: every(5 * MIN, 2 * MIN + 13_000, 12).map((at, i) => ({ at, key: `${i % 2 ? "B" : "A"}-${i}` })),
  notifications: every(20 * MIN, 7 * MIN, 3),
  writes: [],
  manualPrs: MANUAL_PRS,
};

/** The same hour with one hidden tab (desktop notifications on). */
export const IDLE_HIDDEN_TAB: Scenario = { ...IDLE_NO_TAB, name: "idle, hidden tab", tab: [{ at: 0, state: "hidden" }] };

/** One visible tab on 2 boards for the hour, hidden for 5s twice (a glance at another window). The issue panel switches every
 *  5 minutes (12 opens, one of them an issue no board holds, one a closed panel); the user writes 6 times on the open issue;
 *  teammates change 24 board issues (4 of them the open one) and 2 on the open boardless issue; 6 notifications. */
export const WORKING: Scenario = {
  name: "working, 1 visible tab",
  boards: 2,
  tab: [
    { at: 0, state: "visible" },
    ...[16 * MIN + 1_000, 41 * MIN + 30_000].flatMap((at) => [
      { at, state: "hidden" as const },
      { at: at + 5_000, state: "visible" as const },
    ]),
  ],
  panel: every(5 * MIN, 0, 12).map((at, i) => ({ at, key: i === 6 ? "X-1" : i === 10 ? undefined : `${i % 2 ? "B" : "A"}-${100 + i}` })),
  changes: [
    ...every(150_000, 37_000, 24).map((at, i) => ({ at, key: `${i % 2 ? "B" : "A"}-${i}` })),
    // On the open issue: A-100 (0–5 min), B-101 (5–10), A-104 (20–25), B-107 (35–40); X-1 is open 30–35.
    { at: 3 * MIN, key: "A-100" },
    { at: 7 * MIN + 30_000, key: "B-101" },
    { at: 22 * MIN, key: "A-104" },
    { at: 38 * MIN, key: "B-107" },
    { at: 31 * MIN, key: "X-1" },
    { at: 33 * MIN + 20_000, key: "X-1" },
  ],
  notifications: every(10 * MIN, 6 * MIN, 6),
  // On the open issue (X-1 at 34 min); the panel is closed at 54 min, so that one is a card's.
  writes: ["A-100", "A-102", "A-104", "X-1", "A-108", "A-110"].map((key, i) => ({ at: (4 + 10 * i) * MIN, key })),
  manualPrs: MANUAL_PRS,
};

export const SCENARIOS = [IDLE_NO_TAB, IDLE_HIDDEN_TAB, WORKING];

export function compare(scenario: Scenario) {
  return { scenario, before: simulate(LEGACY_POLICY, scenario), after: simulate(SYNC_POLICY, scenario) };
}

export function table({ scenario, before, after }: ReturnType<typeof compare>) {
  const pct = (b: number, a: number) => (b ? `${Math.round((1 - a / b) * 100)}%` : "—");
  const rows = ENDPOINTS.map((e) => `| ${e} | ${before.calls[e]} | ${after.calls[e]} | ${pct(before.calls[e], after.calls[e])} |`);
  const worst = (r: SimulationResult) => (r.freshness.length ? `${Math.max(...r.freshness.map((f) => f.latency)) / 1000}s` : "—");
  return [
    `### ${scenario.name}`,
    "| endpoint | before | after | cut |",
    "|---|---:|---:|---:|",
    ...rows,
    `| **background total** | **${before.total}** | **${after.total}** | **${pct(before.total, after.total)}** |`,
    ...USER_ENDPOINTS.map((e) => `| ${e} (user-initiated, not in total) | ${before.user[e]} | ${after.user[e]} | — |`),
    "| devStatusDetail (Jira dev-status, not modelled: read only when an issue's PR count or state changes; unchanged) | — | — | — |",
    `| worst change → screen | ${worst(before)} | ${worst(after)} | |`,
  ].join("\n");
}

if (import.meta.main) for (const scenario of SCENARIOS) console.log(table(compare(scenario)) + "\n");
