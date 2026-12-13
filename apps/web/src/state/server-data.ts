import { fetchApi } from "../lib/profile";
import { type Board, type Full, type Issue, type JiraOptions } from "@localboard/shared/issue-model";
import { type AvailableBoardsResult } from "@localboard/shared/available-board";
import type { PropertyEntries, PropertyPoll, PropertyProgress, SseDeltaPayload, SyncHealth } from "@localboard/shared/property-poll";
import type { KeptOutcome } from "@localboard/shared/inbox-model";
/**
 * Reading the server's mirror of Jira. Reads go through TanStack Query, which dedupes loads in flight; the property poll
 * merges Jira's changes into the issues (keeping local edits on top, see local-edits.ts) and runs at once when the
 * server's event stream says Jira changed. Boards are added and removed here too, for every tab.
 */
import { QueryObserver, replaceEqualDeep, type QueryObserverOptions } from "@tanstack/query-core";
import { createHistoryWarmer } from "./issue-history-query";
import { defaultPreferences, parseDisplayDefault } from "@localboard/shared/view-model";
import { mergeBootSearchText, mergeFull, mergeProperties, mergePropertiesDelta, needsFull, needsPropertySnapshot, writeAnswerRevision, writesAnswered } from "./local-edits";
import { queryClient, get, set, subscribe, useStore, type State } from "./store";
import { firstSyncNote, syncProblem } from "./sync-problem";
import { rejoinBoards } from "@localboard/shared/board-membership";
import { useEffect, useState } from "react";
import { clearSearchIndex, type SearchText } from "@localboard/shared/issue-search-text";
import { readIssueBoot } from "./issue-boot";
import { internIssue } from "./issue-intern";
import { openEventStream, type EventStream } from "./event-stream";
import { refreshSharedPreferences } from "./shared-preferences";

/** Next property poll: soon while Jira is still syncing, disabled while SSE pushes deltas, 30 s fallback when disconnected, 10 s after a failure. */
export const pollDelay = (failed: boolean, pending = 0, connected = false): number | false =>
  failed ? 10000 : pending ? 3000 : connected ? false : 30000;
let sseConnected = false;
const propertyOptions: QueryObserverOptions<true> = {
  queryKey: ["properties"],
  queryFn: fetchProperties,
  refetchInterval: (q) => pollDelay(q.state.status === "error", get().propertySync.pending, sseConnected),
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: true,
};
const poll = new QueryObserver(queryClient, propertyOptions);
function setConnected(connected: boolean) {
  sseConnected = connected;
  poll.setOptions(propertyOptions);
}
type MirrorEffects = {
  issuesDeleted: (keys: string[]) => void;
  selectFallbackBoard: (id: number) => void;
  viewsChanged: () => void;
};
let mirrorEffects: MirrorEffects | undefined;
let issueBoot: Promise<void> | undefined;

export const isIssueBootPending = () => !!issueBoot;

export function holdIssueBoot(pending: Promise<void>) {
  issueBoot = pending;
  const clear = () => { if (issueBoot === pending) issueBoot = undefined; };
  void pending.then(clear, clear);
}
export function startPoll(effects: MirrorEffects) {
  const started = !!mirrorEffects;
  mirrorEffects = effects;
  if (started) void refetchProperties();
  else {
    queryClient.mount();
    // A failed poll means the server itself is gone; the next good one clears the warning.
    poll.subscribe((result) => {
      const problem = syncProblem(undefined, true);
      if (result.isError && problem !== get().syncProblem) set({ syncProblem: problem });
    });
    listen();
    subscribe(() => {
      listen();
      syncSearchIndexRetention();
    });
    document.addEventListener("visibilitychange", listen);
  }
}
/** Share the current read. If a change arrived while it was in flight, check its successor once. */
let queuedPoll: ReturnType<typeof poll.refetch> | undefined;
export function refetchProperties() {
  if (queuedPoll) return queuedPoll;
  const shared = queryClient.getQueryState(["properties"])?.fetchStatus === "fetching";
  const current = poll.refetch({ cancelRefetch: false });
  if (!shared) return current;
  queuedPoll = current.then(() => {
    queuedPoll = undefined;
    return poll.refetch({ cancelRefetch: false });
  });
  return queuedPoll;
}
/** The server pushes small deltas directly over SSE (and "changed" for bulk updates), so the poll timer is only a disconnected
 *  backstop. A visible tab names its open issue so the server checks it; a hidden tab stays connected with `hidden=1` so live
 *  "inbox" events still arrive for background desktop notifications without keeping fast board polling active. */
let events: EventStream | undefined,
  eventsFor: string | undefined,
  seenInboxVersion: number | undefined,
  needsCatchupOnHello = false,
  missedEvents = false;
let searchIndexEvictTimer: ReturnType<typeof setTimeout> | undefined;
function syncSearchIndexRetention() {
  const { overlay, findInView } = get();
  const active = overlay === "search" || overlay === "palette" || findInView;
  if (active) {
    if (searchIndexEvictTimer) {
      clearTimeout(searchIndexEvictTimer);
      searchIndexEvictTimer = undefined;
    }
    return;
  }
  if (!searchIndexEvictTimer) {
    searchIndexEvictTimer = setTimeout(() => {
      searchIndexEvictTimer = undefined;
      const current = get();
      if (current.overlay !== "search" && current.overlay !== "palette" && !current.findInView)
        clearSearchIndex();
    }, 2000);
  }
}
function listen() {
  const hidden = document.visibilityState !== "visible";
  const { panel, selected } = get();
  const wanted = hidden ? "?hidden=1" : panel && selected ? `?issue=${encodeURIComponent(selected)}` : "";
  if (wanted === eventsFor) return;
  if (eventsFor === "?hidden=1" && !hidden) needsCatchupOnHello = true;
  eventsFor = wanted;
  if (!events) {
    events = openEventStream({
      hello: (version) => {
        setConnected(true);
        const revision = Number(version);
        if (Number.isFinite(revision)) {
          if (seenInboxVersion !== undefined && revision !== seenInboxVersion)
            void queryClient.invalidateQueries({ queryKey: ["inbox"] });
          seenInboxVersion = revision;
        }
        if (missedEvents) {
          missedEvents = false;
          mirrorEffects?.viewsChanged();
          void refreshSharedPreferences();
          void refreshBoards().catch(() => {});
        }
        if (needsCatchupOnHello && document.visibilityState === "visible") {
          needsCatchupOnHello = false;
          void refetchProperties();
        }
      },
      lost: () => {
        setConnected(false);
        needsCatchupOnHello = true;
        missedEvents = true;
      },
      delta: (data) => {
        if (document.visibilityState !== "visible") return;
        try {
          const delta = JSON.parse(data) as SseDeltaPayload;
          if (applyMirrorUpdate({ source: "sse", payload: delta }) === "gap") void refetchProperties();
        } catch {
          void refetchProperties();
        }
      },
      message: (data) => {
        switch (data) {
          case "inbox":
            void queryClient.invalidateQueries({ queryKey: ["inbox"] });
            break;
          case "boards":
            void refreshBoards().catch(() => {});
            break;
          case "views":
            mirrorEffects?.viewsChanged();
            break;
          case "user-state":
            void refreshSharedPreferences();
            break;
          case "changed":
            if (document.visibilityState === "visible") void refetchProperties();
            break;
        }
      },
    });
  }
  events.want(wanted);
}

let readingBoards: Promise<void> | undefined;
let nextBoards: Promise<void> | undefined;
/** Reads the board list again: a board added or removed here or in another tab, and a sprint catalog that changed. */
export function refreshBoards(): Promise<void> {
  if (nextBoards) return nextBoards;
  if (readingBoards) {
    nextBoards = readingBoards.catch(() => {}).then(() => {
      nextBoards = undefined;
      return refreshBoards();
    });
    return nextBoards;
  }
  readingBoards = readBoards().finally(() => { readingBoards = undefined; });
  return readingBoards;
}

/** Boards added or removed on the server since load, by this tab or another: the list, the new boards' issues (a removed
 *  board's leave), and their default view. */
async function readBoards() {
  if (issueBoot) await issueBoot;
  const current = get().boards;
  const boards = replaceEqualDeep(current, await json<Board[]>("/api/boards"));
  if (boards === current) return;
  // The list is what this read is for: an issue read that fails now must not hold back a catalog the server already has.
  const remote = await fetchIssueList().catch(() => undefined);
  applyMirrorUpdate(remote
    ? { source: "boards", boards, issues: remote.issues, revision: remote.revision }
    : { source: "boards", boards, issues: [], revision: 0 });
  void refetchProperties();
}
/** Removes a board added in the app from the sidebar, in every tab (BJ-24). */
export async function removeBoard(id: number) {
  const response = await fetchApi(`/api/boards/${id}`, { method: "DELETE" });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? "Could not remove the board. Retry in a moment.");
  }
  await refreshBoards();
}
/** Lists Jira boards visible to this account so Add board can pick them by name. */
export async function fetchAvailableBoards(options: {
  name?: string;
  refresh?: boolean;
  signal?: AbortSignal;
} = {}): Promise<AvailableBoardsResult> {
  const params = new URLSearchParams();
  if (options.name?.trim()) params.set("name", options.name.trim());
  if (options.refresh) params.set("refresh", "1");
  const qs = params.toString();
  const response = await fetchApi(`/api/boards/available${qs ? `?${qs}` : ""}`, { signal: options.signal });
  const body = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(typeof body.error === "string" ? body.error : "Could not load Jira boards.");
  return body;
}
/** Adds a Jira board by link or ID; the server checks it with Jira and mirrors it. Throws Jira's refusal in words. */
export async function addBoard(input: string): Promise<{ id: number; message: string }> {
  const response = await fetchApi("/api/boards", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ board: input }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error ?? "Could not add the board. Retry in a moment.");
  await refreshBoards();
  return body;
}
/** These reads land in the application snapshot or are consumed by one action. A boot read passes its deadline, so a
 *  connection the browser parks forever ends in the boot error and Retry instead of the splash (qa-list-4). */
export const fetchJson = <T>(path: string, signal?: AbortSignal) => json<T>(path, signal);
export async function fetchIssueList(signal?: AbortSignal) {
  const response = await read("/api/issues", signal);
  const revision = Number(response.headers.get("X-Mirror-Revision"));
  const issues = (await response.json()) as Issue[];
  for (let i = 0; i < issues.length; i++) internIssue(issues[i]!);
  return { issues, revision: Number.isSafeInteger(revision) && revision > 0 ? revision : 0 };
}
export const fetchBoardIssueBoot = async (
  path: string,
  signal: AbortSignal = AbortSignal.timeout(15_000),
  prefetched?: Promise<Response>,
) => {
  if (prefetched) {
    try {
      const response = await prefetched;
      if (response.ok) return await readIssueBoot(response);
    } catch {}
  }
  return readIssueBoot(await read(path, signal));
};
/** Jira's picker catalogs read again: a fix version, label, person or issue type added in Jira shows in the picker opened next,
 *  not after the server's ten-minute cache ages out. */
export async function refreshOptions() {
  if (!get().writable) return;
  const options = await fetchJson<JiraOptions>("/api/options?refresh=1").catch(() => undefined);
  if (options) set({ options });
}
/** A JSON read; a refusal throws the server's own reason (a rejected token, an unreachable Jira), not the path. */
const json = async <T>(path: string, signal?: AbortSignal): Promise<T> => (await read(path, signal)).json();
async function read(path: string, signal?: AbortSignal): Promise<Response> {
  let response: Response;
  try {
    response = await fetchApi(path, { signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(
      !navigator.onLine
        ? "You're offline. Reconnect and try again."
        : "Can't reach the LocalBoard server.",
      { cause: error },
    );
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const fallback =
      response.status === 401
        ? "Your Jira API token expired or was refused. Update it in Settings → Jira connection."
        : response.status === 403
          ? "Jira refused this request because your account doesn't have permission."
          : response.status === 404
            ? "This issue could not be found in Jira."
            : "Jira didn't respond in time. Try again in a moment.";
    throw new Error(typeof body.error === "string" && body.error.trim() ? body.error.trim() : fallback);
  }
  return response;
}
/** One property poll; the poll query schedules the next. */
async function fetchProperties(): Promise<true> {
  if (issueBoot) await issueBoot;
  const before = writeAnswerRevision();
  const { mirrorRevision } = get();
  const after = mirrorRevision > 0 && !needsPropertySnapshot() ? `?after=${mirrorRevision}` : "";
  const res = await fetchApi(`/api/properties${after}`);
  if (!res.ok) throw new Error("Properties unavailable");
  const data: PropertyPoll = await res.json();
  if (writeAnswerRevision() !== before) return fetchProperties();
  applyMirrorUpdate({ source: "poll", payload: data });
  return true;
}

type LegacyPropertyPoll = { kind?: undefined; entries: PropertyEntries; progress: PropertyProgress; sync?: SyncHealth };

export type MirrorUpdate =
  | { source: "sse"; payload: SseDeltaPayload }
  | { source: "poll"; payload: PropertyPoll | LegacyPropertyPoll }
  | { source: "boards"; boards: Board[]; issues: Issue[]; revision: number };

/** Single revision-aware merge boundary for SSE deltas, property polls, and board-list refreshes. */
export function applyMirrorUpdate(update: MirrorUpdate): "applied" | "stale" | "gap" {
  const state = get();
  if (update.source === "boards") {
    const known = new Set(state.boards.map((b) => b.id)),
      removed = new Set([...known].filter((id) => !update.boards.some((b) => b.id === id))),
      stale = update.revision < state.mirrorRevision,
      latest = stale ? [...state.issues.values()] : update.issues,
      issues = rejoinBoards(state.issues, latest, known, removed),
      preferences = { ...state.preferences };
    for (const b of update.boards)
      preferences[b.id] ??= {
        ...defaultPreferences(),
        ...parseDisplayDefault(get().defaults[b.id]),
        scope: b.sprints ? "active" : "all",
      };
    // This read adds only what a board the tab lacked holds: an issue on a board it knows keeps the tab's own copy, so the
    // read's rows are not all applied. Leaving the cursor where it was keeps the ones it kept coming: the next poll sends
    // every change it has not passed, no reload needed (qa-board-1, v-sync-R1).
    set({ boards: update.boards, issues, preferences });
    if (removed.has(get().board) && update.boards[0])
      mirrorEffects?.selectFallbackBoard(update.boards[0].id);
    return stale ? "stale" : "applied";
  }

  if (update.source === "sse") {
    if (issueBoot) return "gap";
    const delta = update.payload;
    if (delta.revision < state.mirrorRevision) return "stale";
    if (
      !needsPropertySnapshot() &&
      (state.mirrorRevision === delta.prevRevision ||
        (state.mirrorRevision === delta.revision && delta.kind === "unchanged"))
    ) {
      commitPropertyPayload(delta);
      poll.setOptions(propertyOptions);
      return "applied";
    }
    return "gap";
  }

  const revision = update.payload.kind ? update.payload.revision : 0;
  if (revision < state.mirrorRevision) return "stale";
  commitPropertyPayload(update.payload);
  return "applied";
}

export function applySseDelta(delta: SseDeltaPayload): "applied" | "stale" | "gap" {
  return applyMirrorUpdate({ source: "sse", payload: delta });
}

export function applyPropertyPoll(data: PropertyPoll | LegacyPropertyPoll): PropertyProgress {
  applyMirrorUpdate({ source: "poll", payload: data });
  return get().propertySync;
}

function commitPropertyPayload(data: PropertyPoll | LegacyPropertyPoll): void {
  const state = get();
  const revision = data.kind ? data.revision : 0;
  const patch: Partial<Pick<State, "mirrorRevision" | "syncProblem" | "firstSync" | "syncingBoards" | "propertySync" | "issues">> = {};
  if (revision !== state.mirrorRevision) patch.mirrorRevision = revision;
  const problem = syncProblem(data.sync, false),
    firstSync = firstSyncNote(data.sync);
  const nextSyncing: Record<number, { loaded: number; total: number }> = {};
  for (const item of data.sync?.syncing ?? []) {
    nextSyncing[item.board] = { loaded: item.loaded, total: item.total };
  }
  const prevSyncing = state.syncingBoards;
  const syncingChanged =
    Object.keys(prevSyncing).length !== Object.keys(nextSyncing).length ||
    Object.entries(nextSyncing).some(
      ([id, p]) => prevSyncing[Number(id)]?.loaded !== p.loaded || prevSyncing[Number(id)]?.total !== p.total,
    );
  if (problem !== state.syncProblem) patch.syncProblem = problem;
  if (firstSync !== state.firstSync) patch.firstSync = firstSync;
  if (syncingChanged) patch.syncingBoards = nextSyncing;
  const { progress } = data;
  const prior = state.propertySync;
  if (progress.total !== prior.total || progress.pending !== prior.pending ||
      progress.completed !== prior.completed || progress.errors !== prior.errors)
    patch.propertySync = progress;
  const merged = data.kind === "unchanged" ? undefined
    : data.kind === "delta" ? mergePropertiesDelta(data.entries, data.removed)
    : mergeProperties(data.entries, data.kind === "snapshot");
  if (merged?.issues) patch.issues = merged.issues;
  if (Object.keys(patch).length) set(patch);
  if (merged?.deleted.length) mirrorEffects?.issuesDeleted(merged.deleted);
  for (const key of merged?.stale ?? [])
    // The focused description takes Jira's newer text too: it asks before replacing what is being typed.
    if (
      get().panel && key === get().selected &&
      (!document.activeElement?.closest?.(".rich-editor") ||
        document.activeElement.id === "description")
    )
      void loadFull(key);
}

export async function loadFull(key: string, force = false) {
  if (!needsFull(key, force)) return;
  const error = (text: string) => {
    if ((get().fullErrors.get(key) ?? "") !== text)
      set({ fullErrors: new Map(get().fullErrors).set(key, text) });
  };
  error("");
  // A load while one runs joins it.
  try {
    await queryClient.fetchQuery({
      queryKey: ["issue", key],
      staleTime: force ? 0 : undefined,
      queryFn: () => fetchFull(key).then(() => true),
    });
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message : "";
    error(detail ? `Could not load issue details: ${detail}` : "Could not load issue details");
    listenForReconnect();
  }
}
/** An issue pane that failed while offline reads the issue again as soon as the browser is back: it shows the issue, not the
 *  error and its Retry button, which is what a user sees after reconnecting (qa-inbox-nav-2). */
export function retryFailedDetails() {
  for (const [key, message] of get().fullErrors) if (message) void loadFull(key, true);
}
let listening = false;
function listenForReconnect() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("online", retryFailedDetails);
}
const fullPath = (key: string) => `/api/issues/${encodeURIComponent(key)}`;
/** An issue the tab lacks, opened by key (a link, an inbox row): reading it has the mirror keep it on no board (server mirror.ts
 *  `kept`, as Linear's `hydrateModel` loads a model its sync didn't bring), and the poll then brings it here (BJ-341).
 *  Undefined when Jira has no such issue or hides it from this account: Jira answers both with a 404 ("does not exist or you
 *  do not have permission to see it"), and so does the server. Rejects when it can't be read now (Jira or the server
 *  unreachable), so a passing failure is never told as not found (BJ-355). Asks while one read is out share it; the last
 *  read's outcome is kept (`gcTime`), as `keptOutcome` reads it with no observer. */
export async function keptIssue(key: string): Promise<Issue | undefined> {
  if (!get().issues.has(key) && issueBoot) await issueBoot;
  if (!get().issues.has(key) && !(await queryClient.fetchQuery({ queryKey: keptKey(key), queryFn: () => readKept(key), gcTime: Infinity })))
    return undefined;
  return get().issues.get(key);
}
const keptKey = (key: string) => ["kept", key] as const;
async function readKept(key: string) {
  const response = await fetchApi(fullPath(key));
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`Could not read ${key} from Jira. Try again in a moment.`);
  await refetchProperties();
  return true;
}
/** `keptIssue`, with a failed read as undefined too, for a caller with its own fallback (⌘K opens Jira's page). */
export const keepIssue = (key: string) => keptIssue(key).catch(() => undefined);
/** How the last read of an issue the tab lacks went: still reading, couldn't be read, or else Jira has none (`missing`; also
 *  before any read, as for a notification reselected after a reload, which stayed only because its issue didn't open). */
export function keptOutcome(key: string): KeptOutcome {
  const read = queryClient.getQueryState(keptKey(key));
  return read?.fetchStatus === "fetching" ? "reading" : read?.status === "error" ? "unreachable" : "missing";
}
export const subscribeKept = (listener: () => void) => queryClient.getQueryCache().subscribe(listener);
/** Loads an issue's Jira record and keeps local field edits on top. The first read after a cold load takes the preloaded
 *  record when it is this issue's, and drops it otherwise, so a later read never gets an old answer. */
async function fetchFull(key: string): Promise<void> {
  const early = preloaded?.key === key ? preloaded : undefined;
  preloaded = undefined;
  const since = early?.since ?? writesAnswered(key);
  const stamp = get().issues.get(key)?.updated;
  const record = await (early?.record ?? json<Full>(fullPath(key)));
  const current = get().issues.get(key)?.updated;
  // A write answer or newer mirror row may have reached the store while this read was out.
  if (writesAnswered(key) !== since || (current !== stamp && record.fields.updated !== current))
    return fetchFull(key);
  mergeFull(key, record);
}
/** Linear's PageDataPreloader (`preloadTargetForPath`, `registerPreload`): an issue page opened cold starts that issue's
 *  record alongside the app's own load, instead of after it, so the issue's first read usually finds it arrived. */
let preloaded: { key: string; record: Promise<Full>; since: number } | undefined;
/** Whether the preloaded read of `key` found the issue: one no board holds is in the mirror once it has (BJ-341). */
export const preloadFound = (key: string) =>
  preloaded?.key === key ? preloaded.record.then(() => true, () => false) : Promise.resolve(false);
export function preloadFull(key: string, signal?: AbortSignal) {
  const since = writesAnswered(key),
    record = json<Full>(fullPath(key), signal);
  record.catch(() => {}); // the issue's own read reports it
  preloaded = { key, record, since };
}

/** The app's warmer: every surface that knows an issue is about to open (a resting pointer through the route preload, a j/k
 *  selection, the inbox's next row) calls this one. Details Jira refused aren't asked for again here: the issue shows that
 *  error, and asking again on each selection change would loop. */
export const historyWarmer = createHistoryWarmer({
  client: queryClient,
  loadDetails: async (key) => (get().fullErrors.get(key) ? undefined : loadFull(key)),
  stampOf: (key) => get().full.get(key)?.fields?.updated,
});

let searchTextRequest: Promise<void> | undefined;
let searchBoot = 0;

export function scheduleSearchText() {
  ++searchBoot;
  searchTextRequest = undefined;
  set({ searchTextStatus: "idle" });
}

function isSearchText(value: unknown): value is SearchText {
  return Array.isArray(value) && value.length === 2 && value.every((part) => typeof part === "string");
}

export function loadSearchText(): Promise<void> {
  if (get().searchTextStatus === "ready") return Promise.resolve();
  if (searchTextRequest) return searchTextRequest;
  const boot = searchBoot;
  const request = (async () => {
    const data = await json<unknown>("/api/search-text");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid local search text");
    const entries = new Map<string, SearchText>();
    for (const [key, value] of Object.entries(data)) {
      if (!isSearchText(value)) throw new Error("Invalid local search text");
      entries.set(key, value);
    }
    if (issueBoot) await issueBoot;
    if (searchBoot === boot) mergeBootSearchText(entries);
  })().catch((error: unknown) => {
    if (searchTextRequest === request) set({ searchTextStatus: "unavailable" });
    throw error;
  }).finally(() => {
    if (searchTextRequest === request) searchTextRequest = undefined;
  });
  searchTextRequest = request;
  set({ searchTextStatus: "loading" });
  return request;
}

export function useSearchText(enabled = true) {
  const status = useStore((s) => enabled ? s.searchTextStatus : "idle");
  useEffect(() => {
    if (!enabled) return;
    const load = () => void loadSearchText().catch(() => {});
    load();
    window.addEventListener("online", load);
    return () => window.removeEventListener("online", load);
  }, [enabled]);
  return status;
}

export function useIssueDescription(issue: Issue, enabled = true) {
  const { key, description } = issue;
  const [loaded, setLoaded] = useState<{ key: string; description: string }>();
  useEffect(() => {
    if (!enabled || description !== undefined || !key) return;
    const controller = new AbortController();
    void json<Record<string, unknown>>(`/api/search-text?key=${encodeURIComponent(key)}`, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        const text = data?.[key];
        if (isSearchText(text)) setLoaded({ key, description: text[0] });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [key, description, enabled]);
  return description ?? (enabled && loaded?.key === key ? loaded.description : "");
}
