import { parseEmoticons, EMOTICONS_DEFAULT } from "@lira/shared/emoticons";
import { parseWeekStart, type WeekStart } from "@lira/shared/week-start";
/**
 * Preferences kept in this browser's localStorage, per Jira site and account once `scopePreferences` names them. Reads
 * never throw: a missing, unreadable or malformed value reads as the default. Issue data lives in IndexedDB instead
 * (local-database.ts); a preference failure never touches it.
 */
import {
  defaultPreferences,
  parseDisplayDefault,
  parsePreferences,
  type DisplayDefault,
  type Preferences,
} from "@lira/shared/view-model";
import { migratePageFilters, parsePageFilters, type PageFilters } from "@lira/shared/page-filters";
import { AUTO_ASSIGN_DEFAULTS, parseAutoAssign, type AutoAssignPreferences } from "@lira/shared/auto-assign";
import {
  DEFAULT_HOME_VIEW,
  parseHomeView,
  parseLastVisited,
  type DefaultHomeView,
  type LastVisitedPlace,
} from "@lira/shared/home-view";
import { parseSendCommentOn, SEND_COMMENT_ON_DEFAULT, type SendCommentOn } from "@lira/shared/send-comment";
import { parseViewWorkingCopies, type ViewWorkingCopies } from "@lira/shared/saved-view-model";
import type { View } from "./store";
import { decodeStored, readStorage } from "../lib/browser-storage";
import { scopeSharedPreferences, writeSharedPreference } from "./shared-preferences";
import { isolatedProfile } from "../lib/profile";

/** Whether the sidebar is hidden ("hidden" or "shown"), unscoped: index.html's head script reads it before first paint. */
export const SIDEBAR_STATE_KEY = "lira:sidebar";
const VIEWS = "lira:views:v1",
  SIDEBAR = SIDEBAR_STATE_KEY,
  FAVORITES = "lira:favorites:v1",
  DEFAULTS = "lira:defaults:v1",
  SAVED_VIEWS = "lira:saved-views:v1",
  VIEW_WORKING = "lira:view-working:v1",
  VIEW_DETAILS = "lira:view-details:v1",
  AUTOMATIONS = "lira:automations:v1",
  HOME_VIEW = "lira:home-view:v1",
  LAST_VISITED = "lira:last-visited:v1",
  FILTERS = "lira:page-filters:v1",
  EMOTICONS = "lira:emoticons:v1",
  WEEK_START = "lira:week-start:v1",
  SEND_COMMENT = "lira:send-comment:v1",
  OWNER = "lira:preferences-owner";
let namespace = "";
const scoped = (key: string) => (namespace ? `${key}:${namespace}` : key);
const read = (key: string) => readStorage(scoped(key));
function readJson<T>(key: string, fallback: T, parse: (value: unknown) => T): T {
  return decodeStored(read(key) ?? "null", (saved) => parse(saved ?? fallback), fallback);
}

/** Keys preferences by site and account from now on. The first account in this browser takes over the unscoped ones. */
export function scopePreferences(scope: string) {
  namespace = scope;
  scopeSharedPreferences(scope);
  if (isolatedProfile) return;
  try {
    const owner = localStorage.getItem(OWNER);
    if (!owner) localStorage.setItem(OWNER, scope);
    if (!owner || owner === scope)
      for (const key of [VIEWS, "board", "view", SAVED_VIEWS, FAVORITES, DEFAULTS]) {
        const old = localStorage.getItem(key);
        if (old !== null && localStorage.getItem(scoped(key)) === null)
          localStorage.setItem(scoped(key), old);
      }
  } catch {
    /* The mirror can still load if browser preferences are unavailable. */
  }
}

/** The board open last (NaN or 0 when none). */
export const savedBoard = () => Number(read("board"));
export const savedOpenIn = (): View => (read("view") === "page" ? "page" : "side");
/** Not per site: it is read before the site is known, so the first paint has the right layout. */
export function savedSidebarHidden() {
  return readStorage(SIDEBAR) === "hidden";
}
/** Linear's sidebar width: 244 by default, kept within 192..330. Unscoped, like the hidden state, for the first paint. */
export const SIDEBAR_WIDTH_KEY = "lira:sidebar-width";
export const SIDEBAR_WIDTH = { min: 192, max: 330, initial: 244 };
export const clampSidebarWidth = (width: number) =>
  Number.isFinite(width) ? Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, width))) : SIDEBAR_WIDTH.initial;
export function savedSidebarWidth() {
  const saved = readStorage(SIDEBAR_WIDTH_KEY);
  return saved ? clampSidebarWidth(Number(saved)) : SIDEBAR_WIDTH.initial;
}
/** Calls `fn` with the hidden state another tab gave the sidebar. */
export function onSidebarHiddenChange(fn: (hidden: boolean) => void) {
  if (typeof addEventListener === "function")
    addEventListener("storage", (event: StorageEvent) => {
      if (event.key === SIDEBAR) fn(event.newValue === "hidden");
    });
}
const storedViewPreferences = (): Record<number, Preferences> =>
  readJson(VIEWS, {}, (saved) =>
    Object.fromEntries(Object.entries(Object(saved)).map(([id, p]) => [id, parsePreferences(p)])),
  );
/** Each board's view preferences. A filter is never one of them: each page keeps its own (`savedPageFilters`).
 *  Key 0 (My issues) has no Active/Backlog scope switcher, so its scope is always `"all"`. */
export const savedViewPreferences = (): Record<number, Preferences> =>
  Object.fromEntries(
    Object.entries(storedViewPreferences()).map(([id, p]) => [
      id,
      { ...p, filters: defaultPreferences().filters, ...(Number(id) === 0 ? { scope: "all" as const } : {}) },
    ]),
  );
/** Each page's temporary filter; until any is stored, the filters board preferences used to hold (migratePageFilters). */
export function savedPageFilters(): PageFilters {
  const stored = read(FILTERS);
  if (stored === null) return migratePageFilters(storedViewPreferences());
  return decodeStored(stored, parsePageFilters, {});
}
export const savedViewWorkingCopies = (): ViewWorkingCopies => readJson(VIEW_WORKING, {}, parseViewWorkingCopies);

/** Each board's default display, hidden groups, and group order ("Save my default"). */
export const savedDefaults = (): Record<number, DisplayDefault> =>
  readJson(DEFAULTS, {}, (saved) =>
    saved && typeof saved === "object" && !Array.isArray(saved)
      ? Object.fromEntries(
          Object.entries(saved).map(([id, entry]) => [id, parseDisplayDefault(entry)]),
        )
      : {},
  );
/** Throws when the browser refuses to store them. */
export function saveDefaults(defaults: Record<number, DisplayDefault>) {
  if (namespace) writeSharedPreference("board-defaults", defaults);
  else localStorage.setItem(scoped(DEFAULTS), JSON.stringify(defaults));
}
/** Boards are favourited once, not per tab; older `board:<id>:<tab>` entries collapse into `board:<id>`. */
export const savedFavorites = (): string[] =>
  readJson(FAVORITES, [], (values) =>
    Array.isArray(values)
      ? [
          ...new Set(
            values
              .filter((v) => typeof v === "string")
              .map((v: string) => v.replace(/^(board:\d+):.*$/, "$1")),
          ),
        ]
      : [],
  );
/** Calls `fn` when another tab changes the favorites. */
export function onFavoritesChange(fn: () => void) {
  if (typeof addEventListener === "function")
    addEventListener("storage", (event: StorageEvent) => {
      if (event.key === scoped(FAVORITES)) fn();
    });
}
/** Where the account's "Automations and workflows" preferences live (Linear keeps them per user). */
export const automationsKey = () => scoped(AUTOMATIONS);
/** Read at the moment an issue is created or moved, so a change in Preferences (or another tab) applies to the next one. */
export const savedAutomations = (): AutoAssignPreferences => readJson(AUTOMATIONS, AUTO_ASSIGN_DEFAULTS, parseAutoAssign);
/** Where the account's "Default home view" preference lives. */
export const homeViewKey = () => scoped(HOME_VIEW);
export const savedHomeView = (): DefaultHomeView => readJson(HOME_VIEW, DEFAULT_HOME_VIEW, parseHomeView);
/** The last visited list destination for this account (used when Default home view is "Last visited"). */
export const savedLastVisited = (): LastVisitedPlace | null => readJson(LAST_VISITED, null, parseLastVisited);
export function rememberLastVisited(place: LastVisitedPlace) {
  try {
    localStorage.setItem(scoped(LAST_VISITED), JSON.stringify(place));
  } catch {
    /* Preference failure is separate from durable issue storage. */
  }
}
/** Where saved views are cached for the current account. */
export const savedViewsKey = () => scoped(SAVED_VIEWS);

const detailViews = () =>
  readJson<string[]>(VIEW_DETAILS, [], (ids) => (Array.isArray(ids) ? ids : []));
/** Whether a custom view's details panel was left open; boards and tab views share one setting instead. */
export const sendCommentKey = () => scoped(SEND_COMMENT);
/** The account's "Send comments on…" preference, read at the moment a comment composer opens so a change in Preferences
 *  (or another tab) applies to the next one. */
export const savedSendCommentOn = (): SendCommentOn => readJson(SEND_COMMENT, SEND_COMMENT_ON_DEFAULT, parseSendCommentOn);
export const viewDetailsOpen = (id: string) => detailViews().includes(id);
export function rememberViewDetails(id: string, open: boolean) {
  try {
    const ids = detailViews().filter((v) => v !== id);
    localStorage.setItem(scoped(VIEW_DETAILS), JSON.stringify(open ? [...ids, id] : ids));
  } catch {
    /* Preference failure is separate from durable issue storage. */
  }
}

/** Stores the preference fields of a state change. Returns what to tell the user when the browser refused one. */
export function persistPreferences(patch: {
  board?: number;
  view?: View;
  sidebarHidden?: boolean;
  sidebarWidth?: number;
  preferences?: Record<number, Preferences>;
  pageFilters?: PageFilters;
  viewWorkingCopies?: ViewWorkingCopies;
  favorites?: string[];
}, share = true): string | undefined {
  let failed: string | undefined;
  try {
    if (patch.board) localStorage.setItem(scoped("board"), String(patch.board));
    if (patch.view) localStorage.setItem(scoped("view"), patch.view);
    if (patch.sidebarHidden !== undefined)
      localStorage.setItem(SIDEBAR, patch.sidebarHidden ? "hidden" : "shown");
    if (patch.sidebarWidth !== undefined) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(patch.sidebarWidth));
  } catch {
    /* Preference failure is separate from durable issue storage. */
  }
  if (patch.preferences)
    try {
      if (share && namespace) writeSharedPreference("board-display", patch.preferences);
      else localStorage.setItem(scoped(VIEWS), JSON.stringify(patch.preferences));
    } catch {
      failed = "Could not save view preferences in this browser";
    }
  if (patch.viewWorkingCopies)
    try {
      localStorage.setItem(scoped(VIEW_WORKING), JSON.stringify(patch.viewWorkingCopies));
    } catch {
      failed = "Could not save view changes in this browser";
    }
  if (patch.pageFilters)
    try {
      localStorage.setItem(scoped(FILTERS), JSON.stringify(patch.pageFilters));
    } catch {
      failed = "Could not save filters in this browser";
    }
  if (patch.favorites)
    try {
      if (share && namespace) writeSharedPreference("favorites", patch.favorites);
      else localStorage.setItem(scoped(FAVORITES), JSON.stringify(patch.favorites));
    } catch {
      failed = "Could not save favorites in this browser";
    }
  return failed;
}

export const weekStartKey = () => scoped(WEEK_START);
export const savedWeekStart = (): WeekStart | undefined => readJson(WEEK_START, undefined, parseWeekStart);

export const emoticonsKey = () => scoped(EMOTICONS);
export const savedEmoticons = (): boolean => readJson(EMOTICONS, EMOTICONS_DEFAULT, parseEmoticons);
