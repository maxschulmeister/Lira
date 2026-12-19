import type { CredentialStoreInfo } from "@lira/shared/credential-store";
import { QueryClient } from "@tanstack/query-core";
import type { PropertyProgress } from "@lira/shared/property-poll";
import type { User, Issue, Board, Full, IssueDraft, JiraOptions } from "@lira/shared/issue-model";
import { issueStatus, knownPeople } from "@lira/shared/board-catalog";
import { boardFor } from "@lira/shared/board-membership";
import { useMemo, useState, useSyncExternalStore } from "react";
import { defaultPreferences, type DisplayDefault, type FilterGroup, type Preferences } from "@lira/shared/view-model";
import type { UiContext, WaitReason } from "./machines";
import type { DeleteConfirmation } from "./inbox-store";
import type { ViewGroups } from "../features/views/view-groups";
import { isMyIssues, type Screen } from "../features/navigation/navigation";
import type { Trail } from "../features/navigation/issue-trail";
import type { PersonTab } from "@lira/shared/people";
import {
  persistPreferences,
  rememberViewDetails,
  savedBoard,
  savedFavorites,
  savedOpenIn,
  savedSidebarHidden,
  savedSidebarWidth,
  savedPageFilters,
  savedViewWorkingCopies,
  savedViewPreferences,
  viewDetailsOpen,
} from "./browser-preferences";
import type { PageFilters } from "@lira/shared/page-filters";
export type Overlay =
  | null
  | "palette"
  | "grouping"
  | "ordering"
  | "assign"
  | "status"
  | "create"
  | "priority"
  | "type"
  | "labels"
  | "project"
  | "milestone"
  | "sprint"
  | "estimate"
  | "due"
  | "options"
  | "relations"
  | "shortcuts"
  | "help"
  | "search"
  | "favorites"
  | "views"
  | "boards"
  | "issues"
  | "documents"
  | "users"
  | "epics"
  | "add-board"
  | "customize-sidebar"
  | "preferences"
  | "subscribers"
  | "reminder"
  | "inbox-actions"
  | "inbox-filter"
  | "inbox-display"
  | "inbox-push"
  | "snooze";
export type View = "side" | "page";
export type { SavedView } from "@lira/shared/saved-view-model";
import {
  type SavedView,
  type ViewDraft,
  emptyOverlay,
  mergeFilters,
} from "@lira/shared/saved-view-model";

export const ME: User = { id: "", name: "Me" };

export type SetupPrompt = {
  site: string;
  email: string;
  hasToken: boolean;
  boards: number[];
  writes: boolean;
  tokenPage: string;
  /** Where the token will be kept, and what this computer offers. */
  credentials: CredentialStoreInfo;
};

export type State = {
  boards: Board[];
  issues: Map<string, Issue>;
  full: Map<string, Full>;
  board: number;
  selected: string | null;
  columnSelection: ReadonlySet<string>;
  panel: boolean;
  document: string | null;
  /** Open issues in a side panel or as a full page. */
  view: View;
  mine: boolean;
  person: string | null;
  personTab: PersonTab;
  inbox: boolean;
  inboxConfirmation: (DeleteConfirmation & { answer: (ok: boolean) => void }) | null;
  /** The Epics page is the main view instead of the board; see navigation.ts. */
  epics: boolean;
  query: string;
  overlay: Overlay;
  perf: string;
  preferences: Record<number, Preferences>;
  defaults: Record<number, DisplayDefault>;
  toolbar: "display" | "filter" | "add-filter" | "advanced" | null;
  propertySync: PropertyProgress;
  searchTextStatus: "idle" | "loading" | "ready" | "unavailable";
  viewGroups: ReadonlyMap<number, ViewGroups>;
  mirrorRevision: number;
  clock: number;
  details: boolean;
  issuePropertiesHidden: boolean;
  findInView: boolean;
  sidebarHidden: boolean;
  /** Below 768px the sidebar is hidden; Menu or [ opens it over the page. */
  sidebarOpen: boolean;
  /** A wider window's hidden sidebar shows over the page while the pointer is on the header's Menu button or on it. */
  sidebarPeek: boolean;
  /** The docked sidebar's width (Linear's `sidebarWidth`, 192..330). */
  sidebarWidth: number;
  /** Where a right-click on a card or list row opened Issue options; null opens it under its button. */
  issueOptionsPoint: { x: number; y: number } | null;
  relation: string;
  /** The sub-issue row an issue shortcut opened the open menu for; null means the selected issue. */
  target: string | null;
  /** The issue waiting for the in-app delete confirmation. */
  deleting: string | null;
  draft: IssueDraft;
  undoCount: number;
  redoCount: number;
  fullErrors: Map<string, string>;
  savedViews: SavedView[];
  editorDraft: ViewDraft | null;
  activeViewId: string | null;
  /** A link's `view` shows the open issue that way once; see navigation.ts. */
  linkView: boolean;
  /** The sidebar favorite the screen was opened from; see navigation.ts. */
  favorite: string | null;
  /** How the open issue page was reached (navigation/issue-trail.ts). */
  trail: Trail | null;
  /** The open issue page was opened by its address alone; see navigation.ts. */
  direct: boolean;
  overlayFilters: import("@lira/shared/view-model").FilterGroup;
  /** Each page's temporary filter (shared/page-filters.ts); `overlayFilters` is the one on screen. */
  pageFilters: PageFilters;
  viewWorkingCopies: import("@lira/shared/saved-view-model").ViewWorkingCopies;
  /** The page on screen's settings, its temporary filter included: the open view's or editor's, else its board's (or My
   *  issues'). Derived in `commit`; view-settings.ts and view-model.ts `boardView` both read it. */
  viewPreferences: Preferences | null;
  /** `viewPreferences` with a saved view's own filters added. */
  effectiveViewPreferences: Preferences | null;
  favorites: string[];
  site: string;
  namespace: string;
  /** The server writes edits to this Jira site; otherwise edits stay local. */
  writable: boolean;
  pendingWrites: number;
  /** The last write Jira refused, shown until dismissed or a later write to that issue lands. */
  /** `retrying`: the write is kept and sent again; shown even while writes are pending. */
  writeError: { key: string; text: string; retrying?: boolean } | null;
  /** Jira's own choices for property menus, when writes go to Jira. */
  options: JiraOptions;
  loadError: string;
  /** The load is waiting on the first sync or a local DB migration, not failing: the boot screen shows progress, not an error. */
  loadWaiting: WaitReason;
  /** Non-null when the server booted unconfigured and needs the browser setup wizard first. */
  needsSetup: SetupPrompt | null;
  /** The footer's warning when the server or Jira can't be reached (sync-problem.ts); "" when all is well. */
  syncProblem: string;
  /** The footer's note while a board shown after its first page is still streaming in (sync-problem.ts `firstSyncNote`). */
  firstSync: string;
  /** Per-board initial background sync progress, so the board header can show Linear's hourglass loader while history streams. */
  syncingBoards: Record<number, { loaded: number; total: number }>;
  canEdit: boolean;
  storage: {
    status: "loading" | "saving" | "saved" | "error";
    message?: string;
    recovered?: boolean;
  };
};

/** One cache for the screen snapshot and keyed resources (inbox pages, changelogs, and links). */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 0, networkMode: "always" } },
});
const application = ["application"] as const;
queryClient.setQueryDefaults(application, { gcTime: Infinity, staleTime: "static", structuralSharing: false });
queryClient.setQueryData<State>(application, {
  boards: [],
  issues: new Map(),
  full: new Map(),
  board: savedBoard() || 0,
  selected: null,
  columnSelection: new Set(),
  panel: false,
  document: null,
  view: savedOpenIn(),
  mine: false,
  person: null,
  personTab: "assigned",
  inbox: false,
  inboxConfirmation: null,
  epics: false,
  query: "",
  overlay: null,
  perf: "",
  preferences: savedViewPreferences(),
  defaults: {},
  toolbar: null,
  propertySync: { total: 0, pending: 0, completed: 0, errors: 0 },
  mirrorRevision: 0,
  searchTextStatus: "idle",
  viewGroups: new Map(),
  clock: Date.now(),
  details: false,
  issuePropertiesHidden: false,
  findInView: false,
  sidebarHidden: savedSidebarHidden(),
  sidebarOpen: false,
  sidebarPeek: false,
  sidebarWidth: savedSidebarWidth(),
  issueOptionsPoint: null,
  relation: "related",
  target: null,
  deleting: null,
  draft: {},
  undoCount: 0,
  redoCount: 0,
  fullErrors: new Map(),
  savedViews: [],
  editorDraft: null,
  activeViewId: null,
  linkView: false,
  favorite: null,
  trail: null,
  direct: false,
  overlayFilters: emptyOverlay(),
  pageFilters: savedPageFilters(),
  viewWorkingCopies: savedViewWorkingCopies(),
  viewPreferences: null,
  effectiveViewPreferences: null,
  favorites: savedFavorites(),
  site: "",
  namespace: "",
  writable: false,
  pendingWrites: 0,
  writeError: null,
  options: { priorities: [], users: [], labels: [], versions: {} },
  loadError: "",
  loadWaiting: false,
  needsSetup: null,
  syncProblem: "",
  firstSync: "",
  syncingBoards: {},
  canEdit: true,
  storage: { status: "loading" },
});

const applicationQuery = queryClient.getQueryCache().find<State>({ queryKey: application })!;
/** The fields a `useStore` selector is reading right now (`select`); null outside one. */
let reading: Set<keyof State> | null = null;
/** The running selector read the whole state, or called `get()` itself: it can't be told apart by field. */
let readAll = false;
export const get = () => {
  if (reading) readAll = true;
  return applicationQuery.state.data!;
};
const appListeners = new Set<() => void>();
/** A `useStore` hook's subscription: told only when a field its selector last read changes (`keys` null: any change). */
type Watcher = { keys: ReadonlySet<keyof State> | null; listener: () => void };
const watchers = new Set<Watcher>();
let notified = get();
// One query-cache listener instead of N per-component listeners: inbox/detail/link query updates never fan out to useStore().
queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== "updated" || event.query.queryKey !== application) return;
  const previous = notified,
    state = get();
  notified = state;
  for (const listener of appListeners) listener();
  if (previous === state || !watchers.size) return;
  const changed = new Set<keyof State>();
  for (const key in state) if (!Object.is(previous[key as keyof State], state[key as keyof State])) changed.add(key as keyof State);
  if (!changed.size) return;
  for (const watcher of watchers) {
    if (!watcher.keys) watcher.listener();
    else for (const key of watcher.keys) if (changed.has(key)) { watcher.listener(); break; }
  }
});
export const subscribe = (listener: () => void) => {
  appListeners.add(listener);
  return () => {
    appListeners.delete(listener);
  };
};
type UiKey = keyof UiContext;
/** Data changes. Screen state changes only through `navigate` and the view functions (navigation.ts), or `ui.send` (app-navigation.ts). */
export function set(
  patch: Partial<Omit<State, UiKey | keyof Screen | "loadError" | "loadWaiting" | "storage" | "canEdit">>,
) {
  commit(patch);
}
/** Counts footer messages, so `timed` never covers one its action posted. */
let perfPosts = 0;
/** Details open on boards and tab views; a custom view keeps its own, as Linear does. */
let boardDetails = false;
const customViewId = (state: State) =>
  state.savedViews.find((v) => v.id === (state.editorDraft?.id ?? state.activeViewId) && v.kind === "custom")?.id;
const overlaid = new WeakMap<Preferences, WeakMap<FilterGroup, Preferences>>();
/** A plain board's settings with the page's temporary filter, the same object while neither changes: a board shown again
 *  derives nothing new (board-view.tsx). */
function withOverlay(prefs: Preferences, filters: FilterGroup): Preferences {
  let byFilters = overlaid.get(prefs);
  if (!byFilters) overlaid.set(prefs, (byFilters = new WeakMap()));
  let result = byFilters.get(filters);
  if (!result) byFilters.set(filters, (result = { ...prefs, filters }));
  return result;
}
/** Any change, screen state included: for app lifecycle, storage, and navigation. */
export function commit(patch: Partial<State>, sharePreferences = true) {
  if (patch.perf !== undefined) perfPosts++;
  const previous = get();
  let changed = false;
  for (const key in patch) {
    if (!Object.is(previous[key as keyof State], patch[key as keyof State])) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  const was = customViewId(previous),
    wasDetails = previous.details;
  const state = { ...previous, ...patch };
  const now = customViewId(state);
  if (was !== now) {
    if (!was) boardDetails = wasDetails;
    state.details = now ? viewDetailsOpen(now) : boardDetails;
  } else if (now && patch.details !== undefined && patch.details !== wasDetails)
    rememberViewDetails(now, patch.details);
  if (
    patch.savedViews ||
    patch.viewWorkingCopies ||
    patch.activeViewId !== undefined ||
    patch.overlayFilters ||
    patch.editorDraft !== undefined ||
    patch.preferences ||
    patch.board !== undefined ||
    patch.mine !== undefined ||
    patch.inbox !== undefined
  ) {
    const v = state.savedViews.find((v) => v.id === state.activeViewId);
    // A plain board's or My issues' settings are its preferences with the page's temporary filter.
    const prefKey = boardPreferenceKey(state, state.board);
    const rawBoard = state.preferences[prefKey];
    const board = rawBoard && prefKey === 0 && rawBoard.scope !== "all" ? { ...rawBoard, scope: "all" as const } : rawBoard;
    state.viewPreferences = state.editorDraft
      ? { ...defaultPreferences(), ...state.editorDraft, scope: "all" }
      : v
      ? {
          ...defaultPreferences(),
          // Saved views have no scope switcher, so they always include all statuses.
          scope: "all",
          display: v.display,
          hidden: v.hidden,
          collapsed: v.collapsed,
          order: v.order,
          ...state.viewWorkingCopies[v.id],
          filters: state.overlayFilters,
        }
      : board
      ? withOverlay(board, state.overlayFilters)
      : null;
    state.effectiveViewPreferences =
      v && !state.editorDraft && state.viewPreferences
        ? { ...state.viewPreferences, filters: mergeFilters(v.filters, state.overlayFilters) }
        : state.viewPreferences;
  }
  // A one-off view (a link, the Inbox, Enter's page) is not how issues open: it must not seed a new board's "Open issues in" on load.
  const refused = persistPreferences(state.linkView && patch.view ? { ...patch, view: undefined } : patch, sharePreferences);
  if (refused) {
    perfPosts++;
    state.perf = refused;
  }
  queryClient.setQueryData(application, state);
}
const fallback = defaultPreferences();
/** My issues uses its own preference key when it is the current view. */
export const boardPreferenceKey = (s: State, board: number) =>
  board === s.board && isMyIssues(s) ? 0 : board;
export const storedViewPreferences = (s: State, board: number) =>
  s.preferences[boardPreferenceKey(s, board)] ?? fallback;
export const effectiveViewSettings = (s: State, board: number) =>
  (board === s.board ? s.effectiveViewPreferences : null) ?? storedViewPreferences(s, board);
export const effectiveSettings = (board: number) => effectiveViewSettings(get(), board);

const tracker: ProxyHandler<State> = {
  get(target, key) {
    if (reading) reading.add(key as keyof State);
    return Reflect.get(target, key);
  },
  has(target, key) {
    readAll = true;
    return Reflect.has(target, key);
  },
  ownKeys(target) {
    readAll = true;
    return Reflect.ownKeys(target);
  },
};
/** `sel` over `state`, with the fields it read; null fields when it read the whole state (spread, `in`, `get()`, itself). */
function select<T>(sel: (s: State) => T, state: State): { value: T; keys: Set<keyof State> | null } {
  const outer = reading,
    outerAll = readAll,
    keys = new Set<keyof State>(),
    proxy = new Proxy(state, tracker);
  reading = keys;
  readAll = false;
  let value: T, all: boolean;
  try {
    value = sel(proxy);
  } finally {
    all = readAll;
    reading = outer;
    readAll = outerAll;
  }
  if ((value as unknown) === proxy) return { value: state as T, keys: null };
  return { value, keys: all ? null : keys };
}

/**
 * One `useStore` hook's link to the store: its `read` runs the selector and remembers the top-level fields it read, and its
 * listener hears only a change to one of them. While those fields are the same objects, `read` gives back its last value
 * without running the selector, so a change elsewhere (`perf`, `clock`, `pendingWrites`) wakes no component reading the board.
 */
export function storeSelection<T>() {
  const watcher: Watcher = { keys: null, listener: () => {} };
  let state: State | undefined, last: ((s: State) => T) | undefined, value: T;
  return {
    subscribe: (listener: () => void) => {
      watcher.listener = listener;
      watchers.add(watcher);
      return () => {
        watchers.delete(watcher);
      };
    },
    read: (sel: (s: State) => T): T => {
      const now = get();
      if (state && sel === last) {
        if (now === state) return value;
        const keys = watcher.keys;
        if (keys) {
          let same = true;
          for (const key of keys) if (!Object.is(state[key], now[key])) { same = false; break; }
          if (same) {
            state = now;
            return value;
          }
        }
      }
      const result = select(sel, now);
      state = now;
      last = sel;
      value = result.value;
      watcher.keys = result.keys;
      return value;
    },
  };
}

/** Selector must return a stable reference (a state field or a Map entry), never a fresh object. It re-renders the component
 *  only when a top-level field it read changes; read the store through its argument, not `get()` (that reads everything). */
export const useStore = <T>(sel: (s: State) => T) => {
  const [selection] = useState(storeSelection<T>);
  const read = () => selection.read(sel);
  // The same snapshot for a static render, so a component reading the store renders in a unit test too.
  return useSyncExternalStore(selection.subscribe, read, read);
};
const peopleCache = new WeakMap<ReadonlyMap<string, Issue>, WeakMap<User[], User[]>>();
function cachedPeople(issues: ReadonlyMap<string, Issue>, jiraUsers: User[]): User[] {
  let byUsers = peopleCache.get(issues);
  if (!byUsers) peopleCache.set(issues, (byUsers = new WeakMap()));
  let list = byUsers.get(jiraUsers);
  if (!list) {
    list = knownPeople(ME, jiraUsers, issues.values());
    byUsers.set(jiraUsers, list);
  }
  return list;
}
/** All known people; unlike assignable users this includes creators and watchers. */
export function usePeople(extra?: readonly User[]): User[] {
  const issues = useStore((s) => s.issues);
  const jiraUsers = useStore((s) => s.options.users);
  return useMemo(
    () => (extra?.length ? knownPeople(ME, jiraUsers, issues.values(), extra) : cachedPeople(issues, jiraUsers)),
    [issues, jiraUsers, extra],
  );
}

/** Time from the action to the next painted frame, shown in the header. */
export function timed(label: string, fn: () => void) {
  const t0 = performance.now(),
    posts = perfPosts;
  fn();
  // The action posted its own message, such as why it was refused; keep it.
  if (perfPosts !== posts) return;
  requestAnimationFrame(() =>
    setTimeout(() => set({ perf: `${label} · ${(performance.now() - t0).toFixed(1)}ms` })),
  );
}

export const isWatching = (issue: Issue) =>
  issue.watchers ? issue.watchers.some((u) => u.id === ME.id) : !!issue.watching;
/** The board an issue opens on and reads its statuses from: the one on screen when it holds the issue, else its first
 *  (board-membership.ts `boardFor`). Pass the selected state inside a `useStore` selector. */
export const issueBoardId = (issue: Pick<Issue, "boards"> | undefined, s: Pick<State, "board"> = get()) =>
  boardFor(issue, s.board);
/** That board's configuration. */
export const issueBoard = (issue: Pick<Issue, "boards"> | undefined, s: Pick<State, "board" | "boards"> = get()) =>
  s.boards.find((b) => b.id === issueBoardId(issue, s));
export const sprintBoardFor = (issue: Pick<Issue, "boards">, s: Pick<State, "board" | "boards"> = get()) =>
  s.boards.find((board) => board.id === s.board && board.sprints && issue.boards.includes(board.id))
    ?? s.boards.find((board) => board.sprints && issue.boards.includes(board.id));
/** The sprint board that estimates the issue (its configuration's story point field), whose estimate the issue shows. */
export const estimationBoardFor = (issue: Pick<Issue, "boards">, s: Pick<State, "board" | "boards"> = get()) => {
  const board = sprintBoardFor(issue, s);
  return board?.estimation ? board : undefined;
};
/** `issueBoard` for a mirrored issue. */
export const boardOf = (key: string) => {
  const issue = get().issues.get(key);
  return issue && issueBoard(issue);
};
/** The issue's status on its own board; one no configured board holds reads it from a board that knows it (`statusBoard`). */
export const statusOf = (i: Issue) => issueStatus(get().boards, i, boardOf(i.key));
