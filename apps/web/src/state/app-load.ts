import { credentialStoreInfoOf, type CredentialStoreInfo } from "@lira/shared/credential-store";
import { apiURL, fetchApi, isolatedProfile, profileId, routePath } from "../lib/profile";
import { chunkReload, retryImport } from "../lib/chunk-reload";
import { type User, type Full, type Issue, type Board, type JiraOptions } from "@lira/shared/issue-model";
import { assertNever, sendWriteRequest } from "@lira/shared/write-transport";
/**
 * Loading the app: the account, boards, issues and saved views from the server, this account's saved local data over
 * them, then the poll, Jira sync and the window listeners. The app machine runs a load and keeps its error on
 * `loadError`; `load` starts one and resolves when it has settled.
 */
import {
  keyMoves,
  learnKeys,
  restartSync,
  resumeSync,
  unsentWrites,
} from "./jira-sync";
import { issuesDeletedInJira } from "./deleted-issues";
import {
  fetchBoardIssueBoot,
  fetchIssueList,
  fetchJson,
  holdIssueBoot,
  loadFull,
  preloadFound,
  preloadFull,
  scheduleSearchText,
  startPoll,
} from "./server-data";
import {
  flushLocalChanges,
  localDataBlocked,
  openLocalData,
  queueSave,
  storage,
  unsavedLocalChanges,
} from "./local-database";
import { loadHistory, savedHistory } from "./undo-history";
import { localDataName, emptyLocalState } from "./local-data";
import { mergeBootRemainder, resetLocalEdits, savedChanges } from "./local-edits";
import { navigate, router, startNavigation, ui, refreshSavedViews, addressScopedPreferences } from "../features/navigation/app-navigation";
import { preloadIssueScreens } from "../routes/tree";
import { startDesktopShell } from "./desktop-shell";
import { liveFavorites } from "../features/navigation/favorites";
import { savedViewData, viewError } from "../features/views/saved-views";
import { defaultPreferences, parseDisplayDefault } from "@lira/shared/view-model";
import { createActor, fromPromise, waitFor } from "xstate";
import { appMachine, inspector, StillSyncing } from "./machines";
import { syncProgress } from "./sync-problem";
import type { MigrationStatus, SyncHealth } from "@lira/shared/property-poll";
import {
  savedBoard,
  savedDefaults,
  savedHomeView,
  savedLastVisited,
  savedOpenIn,
  savedViewPreferences,
  savedPageFilters,
  savedViewWorkingCopies,
  scopePreferences,
} from "./browser-preferences";
import { resolveHomePlace } from "@lira/shared/home-view";
import { queryClient, commit, get, set, ME } from "./store";
import { reopenComposer, restoreSelection } from "../features/issue/refused-create";
import { pruneSubIssueDrafts } from "../features/issue/sub-issue-draft";
import { issueBootPath } from "./issue-boot";
import { internIssue } from "./issue-intern";
import { issuesForBoard } from "@lira/shared/board-membership";
import { afterBootPaint } from "../boot-shell";
import { hydrateSharedPreferences, onSharedPreferencesChange, refreshSharedPreferences } from "./shared-preferences";

/** How long a boot read may wait: a request parked behind a dead connection (a network change, or six tabs' event streams)
 *  never returns on its own, and the splash has no timeout (qa-list-4). Past this the load fails into the error screen, whose
 *  Retry and backoff pick the app up as soon as the server answers. */
export const BOOT_READ_MS = 15_000;

/** The app's boot read, with the deadline each of its reads carries. Its own actor runs the same one (app-load.test.ts). */
export const loadApp = fromPromise(({ input }: { input?: { deadline?: number } }) => loadApplication(input?.deadline));
const app = createActor(appMachine.provide({ actors: { load: loadApp } }), {
  inspect: inspector("app"),
}).start();
app.subscribe(({ context }) => {
  if (context.error !== get().loadError || context.waiting !== get().loadWaiting)
    commit({ loadError: context.error, loadWaiting: context.waiting });
});
if (typeof window !== "undefined")
  Object.assign(window, { machines: { ui, app, storage }, queryClient, loadFull });

const settled = (s: ReturnType<typeof app.getSnapshot>) =>
  s.matches("ready") || s.matches("failed");
export async function load() {
  app.send({ type: "load" });
  await waitFor(app, settled);
}
/** Exits setup mode after the server hot-reloads into the full Jira mirror and starts loading boards immediately. */
export async function reloadAfterSetup() {
  commit({ needsSetup: null, loadError: "", loadWaiting: "syncing" });
  app.send({ type: "reload" });
  await waitFor(app, settled);
}
/** The issue an issue page's address names (`/issue/KEY/…`), as Linear's `preloadTargetForPath` reads it. Jira keys
 *  need no decoding. */
const issueOfPath = (path: string) => path.match(/^\/issue\/([^/]+)/)?.[1];
const BOOT_SNAPSHOT_KEY = "lira:boot-snapshot";
let hydratedFromSnapshot = false;
export const isSnapshotHydrated = () => hydratedFromSnapshot;

type SavedBootSnapshot = {
  v: 1;
  profileId: string;
  path: string;
  site: string;
  user: User;
  writable: boolean;
  boards: Board[];
  savedViews: import("@lira/shared/saved-view-model").SavedView[];
  userState?: unknown;
  issues: Issue[];
};

/**
 * Synchronously hydrates the store from the last clean session's ~60-issue viewport snapshot before React's first render,
 * so Cmd+Q relaunches paint and become clickable on frame 1 while live `/api/boot` + `/api/issues` reconcile immediately.
 */
export function hydrateBootSnapshot(): boolean {
  if (typeof window === "undefined" || get().boards.length > 0) return false;
  try {
    if (localStorage.getItem("lira:has-local-edits") !== "0") return false;
    const raw = localStorage.getItem(BOOT_SNAPSHOT_KEY);
    if (!raw) return false;
    const snap = JSON.parse(raw) as Partial<SavedBootSnapshot> | null;
    if (
      !snap ||
      snap.v !== 1 ||
      snap.profileId !== (profileId ?? "") ||
      snap.path !== location.pathname ||
      !snap.site ||
      !snap.user?.id ||
      !snap.user?.name ||
      !Array.isArray(snap.boards) ||
      !snap.boards.length ||
      !Array.isArray(snap.issues)
    ) {
      return false;
    }
    Object.assign(ME, snap.user);
    const account = `${snap.site}/${snap.user.id}`;
    const namespace = isolatedProfile ? `profile:${snap.profileId}:${account}` : account;
    scopePreferences(namespace);
    if (snap.userState !== undefined) hydrateSharedPreferences(snap.userState);
    const defaults = savedDefaults();
    const preferences = savedViewPreferences();
    const pageFilters = savedPageFilters();
    for (const b of snap.boards)
      if (!preferences[b.id]) {
        const saved = parseDisplayDefault(defaults[b.id]);
        if (!defaults[b.id]) saved.display.openIn = savedOpenIn();
        preferences[b.id] = { ...defaultPreferences(), ...saved, scope: b.sprints ? "active" : "all" };
      }
    if (!preferences[0] && defaults[0]) {
      preferences[0] = { ...defaultPreferences(), ...parseDisplayDefault(defaults[0]) };
    }
    const last = savedBoard();
    const lastVisited = savedLastVisited();
    const fallbackBoard = snap.boards.some((b) => b.id === last) ? last : snap.boards[0]!.id;
    const savedViews = Array.isArray(snap.savedViews) ? snap.savedViews : [];
    const home = resolveHomePlace(savedHomeView(), {
      lastBoard: fallbackBoard,
      scope: (id) => (preferences[id] ?? defaultPreferences()).scope,
      hasBoard: (id) => snap.boards!.some((b) => b.id === id),
      hasView: (id) => savedViews.some((v) => v.id === id),
      lastVisited,
    });
    const board = home.to === "board" && snap.boards.some((b) => b.id === home.board) ? home.board : fallbackBoard;
    const issues = new Map<string, Issue>();
    for (let i = 0; i < snap.issues.length; i++) {
      const issue = internIssue(snap.issues[i]!);
      issues.set(issue.key, issue);
    }
    hydratedFromSnapshot = true;
    commit({
      boards: snap.boards,
      site: snap.site,
      namespace,
      writable: snap.writable === true,
      issues,
      mirrorRevision: 0,
      full: new Map<string, Full>(),
      defaults,
      preferences,
      pageFilters,
      viewWorkingCopies: savedViewWorkingCopies(),
      savedViews,
      favorites: liveFavorites(savedViews),
    }, false);
    if (!get().activeViewId) navigate({ board, view: preferences[board]?.display.openIn ?? "side" });
    startNavigation();
    void preloadIssueScreens();
    void router.load().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** Window listeners are added by the first load only; a storage retry loads again. */
let listening = false;
export async function loadApplication(deadline = BOOT_READ_MS) {
  /** One boot read's deadline. */
  const bootSignal = () => AbortSignal.timeout(deadline);
  const opened = issueOfPath(routePath(location.pathname));
  if (opened) preloadFull(opened, bootSignal());
  type ClientResponse = {
    needsSetup?: boolean;
    migrating?: Partial<MigrationStatus>;
    site: string;
    email?: string;
    hasToken?: boolean;
    boards?: number[];
    writes?: boolean;
    tokenPage?: string;
    user?: User;
  } & Partial<CredentialStoreInfo> & {
    writable?: boolean;
    profileId?: string;
  };
  type BootResponse = {
    migrating?: Partial<MigrationStatus>;
    client: ClientResponse;
    boards: Board[];
    views: import("@lira/shared/saved-view-model").SavedView[];
    userState?: unknown;
  };
  const migrationMessage = (status: Partial<MigrationStatus>) =>
    status.total && status.total > 0 && typeof status.completed === "number"
      ? `${status.label || "Updating local database"} (${status.completed.toLocaleString("en-US")} of ${status.total.toLocaleString("en-US")})`
      : status.label || "Updating local database…";
  type BootPrefetch = {
    boot?: Promise<Response>;
    issuesPath?: string | null;
    issues?: Promise<Response> | null;
  };
  const win = typeof window !== "undefined" ? (window as Window & { liraBootPrefetch?: BootPrefetch }) : undefined;
  const prefetch = win?.liraBootPrefetch;
  if (win) win.liraBootPrefetch = undefined;
  const bootFetch = prefetch?.boot ?? fetchApi("/api/boot", { signal: bootSignal() });
  const bootRaw = await bootFetch
    .then(async (res) => {
      if (!res.ok) return null;
      const data = await res.json().catch(() => null) as Partial<BootResponse> | null;
      if (data?.migrating) return { migrating: data.migrating } as const;
      return data && data.client && Array.isArray(data.boards) && Array.isArray(data.views)
        ? (data as BootResponse)
        : null;
    })
    .catch(() => null);
  if (bootRaw && "migrating" in bootRaw && bootRaw.migrating) {
    void prefetch?.issues?.then((res) => res.body?.cancel().catch(() => {}), () => {});
    throw new StillSyncing(migrationMessage(bootRaw.migrating), "migrating");
  }
  const bootResponse: BootResponse | null = bootRaw && !("migrating" in bootRaw) ? bootRaw : null;
  const client = bootResponse?.client ?? await fetchJson<ClientResponse>("/api/client", bootSignal());
  if (client.migrating) {
    void prefetch?.issues?.then((res) => res.body?.cancel().catch(() => {}), () => {});
    throw new StillSyncing(migrationMessage(client.migrating), "migrating");
  }
  if (client.needsSetup) {
    commit({
      needsSetup: {
        site: client.site ?? "",
        email: client.email ?? "",
        hasToken: Boolean(client.hasToken),
        boards: Array.isArray(client.boards) ? client.boards : [],
        writes: client.writes !== false,
        tokenPage: client.tokenPage ?? "https://id.atlassian.com/manage-profile/security/api-tokens",
        credentials: credentialStoreInfoOf(client),
      },
      loadError: "",
      loadWaiting: false,
    });
    return;
  }
  if (get().needsSetup) commit({ needsSetup: null });
  if (profileId && client.profileId !== profileId)
    throw new Error("Could not load the requested Lira profile");
  if (!client.site || !client.user?.id || !client.user.name)
    throw new Error("Jira account setup is incomplete");
  Object.assign(ME, client.user);
  const account = `${client.site}/${client.user.id}`;
  const namespace = isolatedProfile ? `profile:${client.profileId}:${account}` : account;
  scopePreferences(namespace);
  onSharedPreferencesChange((keys) => {
    if (get().namespace !== namespace) return;
    // The address names the board's tab, so it wins over the one another window chose (app-navigation `addressScopedPreferences`).
    if (keys.includes("board-display")) commit({ preferences: addressScopedPreferences(savedViewPreferences()) }, false);
    if (keys.includes("board-defaults")) commit({ defaults: savedDefaults() }, false);
  });
  if (bootResponse) hydrateSharedPreferences(bootResponse.userState);
  const list = async () => ({ kind: "list" as const, ...(await fetchIssueList(bootSignal())) });
  const localDataPromise = openLocalData(localDataName(namespace, client.writable === true), {
    snapshot: () => ({ changes: savedChanges(), ...savedHistory(), keys: keyMoves() }),
    moved: learnKeys,
  });
  // When /api/boot succeeded, boards & preferences are already in memory, so kick off the issue fetch
  // immediately in parallel with IndexedDB open instead of waiting for IDB before touching /api/issues.
  const [boards, savedViews] = await Promise.all([
    bootResponse ? Promise.resolve(bootResponse.boards) : fetchJson<Board[]>("/api/boards", bootSignal()),
    bootResponse ? savedViewData.loadFromBoot(bootResponse.views, bootSignal()) : savedViewData.load(true, bootSignal()),
    bootResponse ? Promise.resolve() : refreshSharedPreferences(),
  ]);
  // A board shows once its first sync has read its first page (BJ-338); until then say how far it has got, or why it can't.
  if (!boards.length) {
    await localDataPromise.catch(() => {});
    const health = await fetchJson<SyncHealth>("/api/sync", bootSignal());
    if (health.migrating) throw new StillSyncing(migrationMessage(health.migrating), "migrating");
    if (health.errors.length) throw new Error(health.errors.join(" "));
    throw new StillSyncing(syncProgress(health));
  }
  const defaults = savedDefaults();
  const preferences = savedViewPreferences(),
    pageFilters = savedPageFilters();
  for (const b of boards)
    if (!preferences[b.id]) {
      const saved = parseDisplayDefault(defaults[b.id]);
      if (!defaults[b.id]) saved.display.openIn = savedOpenIn();
      preferences[b.id] = { ...defaultPreferences(), ...saved, scope: b.sprints ? "active" : "all" };
    }
  if (!preferences[0] && defaults[0]) {
    preferences[0] = { ...defaultPreferences(), ...parseDisplayDefault(defaults[0]) };
  }
  const last = savedBoard();
  const lastVisited = savedLastVisited();
  const fallbackBoard = boards.some((b) => b.id === last) ? last : boards[0]!.id;
  const home = resolveHomePlace(savedHomeView(), {
    lastBoard: fallbackBoard,
    scope: (id) => (preferences[id] ?? defaultPreferences()).scope,
    hasBoard: (id) => boards.some((b) => b.id === id),
    hasView: (id) => savedViews.some((v) => v.id === id),
    lastVisited,
  });
  const board = home.to === "board" && boards.some((b) => b.id === home.board) ? home.board : fallbackBoard;
  const wasHydrated = hydratedFromSnapshot;
  const speculativePath = get().boards.length && !wasHydrated
    ? undefined
    : issueBootPath(new URL(location.href), home, boards, preferences, []);
  hydratedFromSnapshot = false;
  // Save the speculative boot path so index.html can start fetching /api/issues in parallel with JS parse on next launch.
  try {
    if (speculativePath) localStorage.setItem("lira:boot-issues-url", speculativePath);
    else localStorage.removeItem("lira:boot-issues-url");
  } catch {}
  let prefetchedIssues: Promise<Response> | undefined;
  if (prefetch?.issues) {
    if (speculativePath && prefetch.issuesPath === speculativePath) {
      prefetchedIssues = prefetch.issues;
    } else {
      void prefetch.issues.then((res) => res.body?.cancel().catch(() => {}), () => {});
    }
  }
  const issueBootPromise = speculativePath
    ? fetchBoardIssueBoot(speculativePath, bootSignal(), prefetchedIssues).catch(list)
    : list();
  let skipIdbWait = false;
  try {
    skipIdbWait = localStorage.getItem("lira:has-local-edits") === "0";
  } catch {}
  let local = emptyLocalState();
  let startSaving: (() => void) | undefined;
  let first: Awaited<typeof issueBootPromise>;
  if (skipIdbWait) {
    first = await issueBootPromise;
    void localDataPromise.then(({ local: openedLocal, start }) => {
      if (openedLocal.undo.length > 0 || openedLocal.redo.length > 0) {
        set(loadHistory(openedLocal));
      }
      start();
    }, () => {});
  } else {
    const [openedLocal, bootedIssues] = await Promise.all([localDataPromise, issueBootPromise]);
    local = openedLocal.local;
    startSaving = openedLocal.start;
    first = bootedIssues;
  }
  // If offline edits exist for keys outside the speculative board slice, widen to the full list.
  const firstKeys = local.changes.length ? new Set(first.issues.map((i) => i.key)) : null;
  const missingLocalChange = firstKeys ? local.changes.some((change) => !firstKeys.has(change.key)) : false;
  // A direct read can have the mirror keep an issue that no board holds.
  const boot =
    missingLocalChange || (opened && !first.issues.some((i) => i.key === opened) && (await preloadFound(opened)))
      ? await list()
      : first;
  const issues = new Map<string, Issue>();
  for (const issue of boot.issues) issues.set(issue.key, issue);
  // Only saved changes need a separate Jira baseline during restoration and replay.
  const inJira = new Map<string, Issue>();
  for (const { key } of local.changes) {
    const issue = issues.get(key);
    if (issue) inJira.set(key, issue);
  }
  const full = wasHydrated ? new Map(get().full) : new Map<string, Full>();
  resetLocalEdits();
  restartSync(local, inJira, issues, full, client.writable === true, {
    restoreSelection,
    reopenComposer,
    issuesDeleted: issuesDeletedInJira,
  });
  // Undo covers this tab's own edits only, as Linear's per-client history does; a reload keeps them (R2-inbox-D3).
  const history = loadHistory(local);
  commit({
    boards,
    site: client.site,
    namespace,
    writable: client.writable === true,
    issues,
    mirrorRevision: boot.kind === "list" ? boot.revision : 0,
    full,
    defaults,
    preferences,
    pageFilters,
    viewWorkingCopies: savedViewWorkingCopies(),
    savedViews,
    favorites: liveFavorites(savedViews),
    ...history,
  }, false);
  if (!get().activeViewId) navigate({ board, view: preferences[board]?.display.openIn ?? "side" });
  startSaving?.();
  // Warm the issue detail chunk immediately in parallel with first paint so clicking any ticket opens in ~1 frame.
  if (typeof document !== "undefined") void preloadIssueScreens();
  const persistBootSnapshot = (preferredIssues?: Issue[]) => {
    try {
      const state = get();
      if (!state.boards.length || !state.site || !ME.id || savedChanges().length > 0) return;
      const activeBoard = state.board;
      const boardIssues = preferredIssues ?? issuesForBoard(state.issues, activeBoard);
      const perStatus = new Map<string, number>();
      const slice: Issue[] = [];
      for (const issue of boardIssues) {
        const seen = perStatus.get(issue.status) ?? 0;
        if (seen >= 15) continue;
        perStatus.set(issue.status, seen + 1);
        slice.push(issue);
        if (slice.length >= 80) break;
      }
      const snapshot: SavedBootSnapshot = {
        v: 1,
        profileId: profileId ?? "",
        path: location.pathname,
        site: state.site,
        user: { ...ME },
        writable: state.writable,
        boards: state.boards,
        savedViews: state.savedViews,
        userState: bootResponse?.userState,
        issues: slice,
      };
      localStorage.setItem(BOOT_SNAPSHOT_KEY, JSON.stringify(snapshot));
      const nextHome = resolveHomePlace(savedHomeView(), {
        lastBoard: activeBoard,
        scope: (id) => (state.preferences[id] ?? defaultPreferences()).scope,
        hasBoard: (id) => state.boards.some((b) => b.id === id),
        hasView: (id) => state.savedViews.some((v) => v.id === id),
        lastVisited: savedLastVisited(),
      });
      const nextBootPath = issueBootPath(new URL(location.href), nextHome, state.boards, state.preferences, []);
      if (nextBootPath) localStorage.setItem("lira:boot-issues-url", nextBootPath);
    } catch {}
  };
  const startBackground = () => {
    if (boot.kind === "stream" && local.changes.length === 0) {
      persistBootSnapshot(boot.issues);
    }
    scheduleSearchText();
    resumeSync(local.changes, inJira);
    startPoll({
      issuesDeleted: issuesDeletedInJira,
      selectFallbackBoard: (board) => navigate({ board, selected: null, panel: false }),
      viewsChanged: reloadViews,
    });
  };
  const hydration = boot.kind === "stream" ? (async () => {
    await afterBootPaint();
    startBackground();
    // An incomplete stream leaves the cursor unset, so the first property poll asks for a full snapshot.
    const remaining = await boot.remaining().catch(() => undefined);
    if (!remaining) return;
    set({ issues: mergeBootRemainder(remaining), mirrorRevision: boot.revision });
    if (client.writable === true) pruneSubIssueDrafts(namespace, get().issues);
  })() : undefined;
  if (hydration) holdIssueBoot(hydration);
  else if (client.writable === true) pruneSubIssueDrafts(namespace, issues);
  const reloadViews = () => void refreshSavedViews().catch(viewError);
  if (!listening) {
    listening = true;
    window.addEventListener("focus", reloadViews);
    window.addEventListener("focus", () => void refreshSharedPreferences());
    window.addEventListener("online", () => void refreshSharedPreferences());
    let preferencesTimer: ReturnType<typeof setInterval> | undefined;
    let clockTimer: ReturnType<typeof setInterval> | undefined;
    const tick = () => set({ clock: Date.now() });
    const schedule = () => {
      clearInterval(preferencesTimer);
      clearInterval(clockTimer);
      if (typeof document !== "undefined" && document.hidden) return;
      preferencesTimer = setInterval(() => void refreshSharedPreferences(), 30_000);
      clockTimer = setInterval(tick, 60_000);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => {
      schedule();
      if (document.hidden) return;
      tick();
    });
    schedule();
    startNavigation();
    startDesktopShell(() => persistBootSnapshot());
    if (typeof document !== "undefined") void router.load().catch(() => {});
    window.addEventListener("pagehide", () => persistBootSnapshot());
    window.addEventListener("beforeunload", (event) => {
      persistBootSnapshot();
      // Only drafts not yet accepted by the server need an unload warning.
      if (!writesSettled()) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
    // A chunk gone after a rebuild reloads only once leaving would lose nothing (Linear's `reloadAfterPendingWrites`).
    chunkReload.whenSettled(writesSettled);
  }
  if (!hydration) startBackground();
  if (hydration) await hydration;
  if (get().writable)
    void retryImport(() => import("../features/issue/draft-uploads")).then(({ keepDraftUploadsClean }) =>
      keepDraftUploadsClean(namespace, () => JSON.stringify(savedChanges()), {
        full: async (key) => {
          const response = await fetchApi(`/api/issues/${encodeURIComponent(key)}`);
          if (response.status === 404) return null;
          if (!response.ok) throw new Error("Could not read the issue");
          return response.json();
        },
        uploaded: async (client) => {
          const response = await fetchApi(`/api/uploads/${encodeURIComponent(client)}`);
          if (response.status === 404) return undefined;
          if (!response.ok) throw new Error("Could not read the upload");
          return response.json();
        },
        remove: async (key, id) => {
          const outcome = await sendWriteRequest<{ error?: string }>(
            apiURL(`/api/issues/${encodeURIComponent(key)}/ops`),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ops: [{ op: "attachment.delete", id }],
                // Only places an issue no board holds yet (issue-store.ts `claim`).
                board: get().issues.get(key)?.boards[0],
              }),
            },
            { fallbackError: "No answer" },
          );
          switch (outcome.kind) {
            case "ok":
              if (outcome.data?.error) throw new Error(outcome.data.error);
              return;
            case "unreachable":
            case "no_answer":
            case "refused":
              throw new Error(outcome.error);
            default:
              return assertNever(outcome);
          }
        },
      }),
    );
  if (get().writable)
    fetchJson<JiraOptions>("/api/options").then(
      (options) => set({ options }),
      () => {},
    );
}

/** Leaving now would lose nothing: no local save running or failed, no Jira write this tab must still send. */
const writesSettled = () => !unsavedLocalChanges() && !unsentWrites();
export async function retryLocalStorage() {
  if (localDataBlocked()) {
    app.send({ type: "reload" });
    await waitFor(app, settled);
  } else {
    queueSave();
    await flushLocalChanges();
  }
}
