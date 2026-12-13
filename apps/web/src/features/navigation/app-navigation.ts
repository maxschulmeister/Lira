/**
 * The router owns the address and history. navigation.ts decides where to go, and this module applies that step to
 * the store and the address. An address the router opens (a link, Back, Forward,
 * a reload) comes back through `show`, which restores the screen it names.
 */
import { createBrowserHistory, createMemoryHistory, redirect, type ParsedLocation } from "@tanstack/react-router";
import { transitionUi, type UiContext, type UiEvent } from "../../state/machines";
import { MACHINE_FIELDS, placeOf, restoredTrail, transition, type Destination, type NavigationEvent, type Place, type Screen } from "./navigation";
import { commit, get, set, subscribe, type State, type View, issueBoardId, ME } from "../../state/store";
import { currentKey } from "../../state/browser-outbox";
import { createViewDraft, editViewDraft, savedViewData } from "../views/saved-views";
import { canMergeOverlay, emptyOverlay, mergeFilters, MERGE_CONFLICT, viewForRoute, type SavedView, type ViewDraft } from "@lira/shared/saved-view-model";
import { defaultPreferences, isScope, type FilterGroup, type Preferences, type Scope } from "@lira/shared/view-model";
import {
  onSidebarHiddenChange,
  rememberViewDetails,
  rememberLastVisited,
  savedHomeView,
  savedLastVisited,
} from "../../state/browser-preferences";
import { resolveHomePlace, type LastVisitedPlace } from "@lira/shared/home-view";
import { historyWarmer, keptIssue, loadFull } from "../../state/server-data";
import { smartLink } from "@lira/shared/smart-link";
import { createAppRouter, locationOf, preloadIssueScreens, routeURL } from "../../routes/tree";
import { readSessionStored } from "../../lib/browser-storage";
import { createHoverIntent, type Point } from "./hover-intent";
import { favoritesWithout, liveFavorites } from "./favorites";
import { bindJiraTripScreen, watchJiraLinks } from "./jira-trips";
import { startKeyboardAction } from "../../lib/keyboard-timing";
import { noteKeyStep, syncFocusFromRoute } from "../../lib/focus-store";
import { flushPendingFocus } from "../../components/focus-dom";
import { profileBasepath } from "../../lib/profile";

type UiKey = keyof UiContext;

export const ui = { send: sendUi };
function sendUi(event: UiEvent) {
  const before = get();
  const patch = { ...transitionUi(before, event) };
  for (const key of Object.keys(patch) as UiKey[])
    if (patch[key] === before[key]) delete patch[key];
  if (!Object.keys(patch).length) return;
  const moved = MACHINE_FIELDS.filter((key) => key in patch);
  if (moved.length) {
    const screen = Object.fromEntries(moved.map((key) => [key, patch[key]]));
    for (const key of moved) delete patch[key];
    go({ type: "moved", screen }, patch);
  } else commit(patch);
}

// Hiding or showing the sidebar in one tab does the same in the others (R3-chrome-D6).
onSidebarHiddenChange((hidden) => {
  if (hidden !== get().sidebarHidden) ui.send({ type: "sidebar.toggle" });
});

const scopeOf = (board: number) => (get().preferences[board] ?? defaultPreferences()).scope;
const findView = (segment: string) => viewForRoute(get().savedViews, segment);
/** The router. Tests (no DOM) run it on a memory history. */
export const router = createAppRouter(typeof document === "undefined" ? createMemoryHistory() : createBrowserHistory(), {
  show,
  // The history follows the details, outside what the preload waits for: a hover never waits on Jira's changelog.
  preload: (key) => {
    void historyWarmer.warm(key);
    return Promise.all([loadFull(key), preloadIssueScreens()]);
  },
  issue: (key) => get().issues.get(currentKey(key)),
  keep: async (key) => !!(await keptIssue(key)),
  currentKey,
  view: findView,
  hasBoard: (board) => get().boards.some((b) => b.id === board),
  scope: scopeOf,
  lastBoard: () => get().board,
  homePlace: () =>
    resolveHomePlace(savedHomeView(), {
      lastBoard: get().board,
      scope: scopeOf,
      hasBoard: (board) => get().boards.some((b) => b.id === board),
      hasView: (id) => get().savedViews.some((v) => v.id === id),
      lastVisited: savedLastVisited(),
    }),
}, profileBasepath || "/");
bindJiraTripScreen(() => router.state.matches.at(-1)?.routeId ?? "unknown");

/** The board tab the address names: `/board/<id>/<scope>`, or the list an issue page was opened over (`state.over`). */
export function addressScope(): { board: number; scope: Scope } | null {
  const over = (router.latestLocation.state as { over?: Place }).over;
  const list = over?.to === "board" ? over : undefined;
  const named = router.state.matches.findLast(
    (match) => "board" in (match.params as object) && "scope" in (match.params as object),
  )?.params as { board: string; scope: string } | undefined;
  const board = list?.board ?? Number(named?.board);
  const scope = list?.scope ?? named?.scope;
  return Number.isFinite(board) && isScope(scope) ? { board, scope } : null;
}
/**
 * The preferences with the address's board tab in place of the one they carry: a tab is part of the board's address
 * (`/board/<id>/backlog`), so another window changing it must not switch the tab on screen under the user and leave the
 * address naming a list that is not there. Every other preference still arrives from the shared state.
 */
export function addressScopedPreferences(preferences: Record<number, Preferences>): Record<number, Preferences> {
  const named = addressScope(),
    current = named && preferences[named.board];
  if (!named || !current || current.scope === named.scope) return preferences;
  return { ...preferences, [named.board]: { ...current, scope: named.scope } };
}

/** Where a destination is, as a link: its route, params, search and state, for `<Link>` and preloading. */
export function linkTo(to: Destination) {
  const t = transition(screen(), { type: "go", to }, data()),
    preferences = t.preferences ?? get().preferences;
  return withFavorite(
    locationOf(placeOf(t.screen, (board) => (preferences[board] ?? defaultPreferences()).scope), { view: findView }),
    t.screen.favorite,
  );
}
/** A destination's address, as a plain link's `href`. */
export const linkHref = (to: Destination) => router.buildLocation(linkTo(to) as never).publicHref;
/** A route location carrying the favorite its screen was opened from in history state, as Linear's `favoriteId`. */
export function withFavorite<T extends object>(target: T, favorite: string | null | undefined): T {
  if (!favorite) return target;
  const state = (target as { state?: object }).state;
  return { ...target, state: { ...state, favorite } };
}
/** Loads a destination's route ahead of time (its issue's details and screen), as hovering its link would. */
export function preload(to: Destination) {
  void router.preloadRoute(linkTo(to) as never).catch(() => {});
}
// Linear's hover intent (hover-intent.ts): a pointer resting on an issue loads it; one passing over doesn't.
const intent = createHoverIntent(preload, { keyOf: (to: Destination) => JSON.stringify(to) });
/** Preloads where an issue under the pointer opens, after the pointer rests on it (pass its position on enter and move, so a
 *  pointer still moving across it waits); `null` when it leaves. */
export const preloadOnHover = (to: Destination | null, at?: Point) => (to ? intent.over(to, at) : intent.out());

/** Goes somewhere: see navigation.ts for leaving views, how issues open and what the address shows. An issue the mirror doesn't
 *  hold yet (a linked issue, a parent on no board, a link in Jira content) goes by its address: the route keeps it first and then
 *  shows it, or shows Issue not found (tree.tsx `whenKept`), as Linear opens any issue's path in the app and loads what its
 *  sync didn't bring (BJ-354). */
export function navigate(to: Destination) {
  if (to.selected && !get().issues.has(currentKey(to.selected))) return void router.navigate(linkTo(to) as never);
  go({ type: "go", to });
}
/** Where an issue opens from a link to it: on the board that holds it (the one on screen for an issue no board holds), beside the
 *  list or as a page as that board opens issues (navigation.ts `openInOf`). */
export const issueAt = (key: string, s: State = get()): Destination => ({
  board: issueBoardId(s.issues.get(currentKey(key)), s),
  selected: key,
  panel: true,
});
/** A person's page: their issues (BJ-77), and My issues for me. Where the palette's Users page and a mention's card go. */
export const personAt = (id: string): Destination => ({ mine: true, person: id === ME.id ? null : id, selected: null, panel: false });
/** Escape on an issue page opened from the inbox's pane: back to that pane, as Linear's page with `backOnEsc` goes back (`co`). The
 *  entry before it is the pane it opened from; with none before it, the pane opens in its place. */
export function backToInbox() {
  if (router.history.canGoBack()) router.history.back();
  else navigate({ view: "side" });
}
/** Whether browser/app history has a previous screen to return to (`Mod+[`). */
export const canGoBack = () => router.history.canGoBack();
/** Step back in navigation history (e.g. returning from a followed related issue to the previous issue or board). */
export const goBack = () => {
  if (router.history.canGoBack()) router.history.back();
};
/** Step forward in navigation history (`Mod+]`). */
export const goForward = () => {
  router.history.forward();
};
/** The user's switch of the open issue between the side panel and the full page, remembered as the list's "Open issues in". */
export const openIssuesIn = (view: View) => go({ type: "open-in", view });
/** Opens an issue by its key here, whether or not the mirror holds it yet (`navigate`). */
export const openIssueByKey = (key: string) => navigate(issueAt(key));
/** The issue a link names when it is an issue's page on this Jira site (`/browse/KEY`, a board's `selectedIssue`). */
export function linkedIssueKey(href: string) {
  const link = smartLink(href);
  return link?.kind === "issue" && link.site === get().site ? link.key : undefined;
}
const screen = (s = get()): Screen => ({
  board: s.board,
  view: s.view,
  selected: s.selected,
  panel: s.panel,
  document: s.document,
  inbox: s.inbox,
  epics: s.epics,
  mine: s.mine,
  person: s.person,
  personTab: s.personTab,
  activeViewId: s.activeViewId,
  overlayFilters: s.overlayFilters,
  editorDraft: s.editorDraft,
  linkView: s.linkView,
  favorite: s.favorite,
  trail: s.trail,
  direct: s.direct,
});
const data = () => ({
  savedViews: get().savedViews.map((v) => ({ ...v, ...get().viewWorkingCopies[v.id] })),
  preferences: get().preferences,
  pageFilters: get().pageFilters,
  defaults: get().defaults,
  boards: get().boards,
  issue: (key: string) => get().issues.get(currentKey(key)),
  currentKey,
  draftFor: (id?: string) => (id ? editViewDraft(id) : createViewDraft()),
});
/** Converts a settled place into the list destination "Last visited" restores; issue pages and view editors don't overwrite it. */
function lastVisitedOf(place: Place): LastVisitedPlace | null {
  switch (place.to) {
    case "board":
      return { to: "board", board: place.board, scope: place.scope };
    case "view":
      return { to: "view", id: place.id };
    case "inbox":
      return { to: "inbox" };
    case "epics":
      return { to: "epics" };
    case "person":
      return place.person === null ? { to: "person", tab: place.tab } : null;
    default:
      return null;
  }
}
/** Applies a navigation step and its screen changes before updating the address. */
function go(event: NavigationEvent, uiPatch: Partial<State> = {}) {
  const prevScreen = screen();
  const t = transition(prevScreen, event, data());
  if (t.forgetDraft) drafts.forget(router.latestLocation.pathname);
  const before = get();
  const moved = MACHINE_FIELDS.filter((key) => before[key] !== t.screen[key]);
  const patch: Partial<State> = {
    ...uiPatch,
    ...(moved.length ? transitionUi(before, { type: "navigate", ...Object.fromEntries(moved.map((key) => [key, t.screen[key]])) }) : {}),
    ...(t.preferences ? { preferences: t.preferences } : {}),
    ...(t.pageFilters ? { pageFilters: t.pageFilters } : {}),
  };
  for (const key of Object.keys(t.screen) as (keyof Screen)[])
    if (t.screen[key] !== before[key]) Object.assign(patch, { [key]: t.screen[key] });
  if ("selected" in patch || "panel" in patch) noteKeyStep();
  if (Object.keys(patch).length) commit(patch);
  syncFocusFromRoute(prevScreen, t.screen);
  flushPendingFocus();
  if (navigationReady) {
    const visited = lastVisitedOf(placeOf(t.screen, scopeOf));
    if (visited) rememberLastVisited(visited);
    if (t.history === "push") showAddress();
  }
  if (t.viewDisplay)
    set({ viewWorkingCopies: { ...get().viewWorkingCopies, [t.viewDisplay.id]: {
      ...get().viewWorkingCopies[t.viewDisplay.id], display: t.viewDisplay.display,
    } } });
}
/** The view editor's draft, kept per address in sessionStorage (per tab), so history and reload keep it. */
const drafts = {
  key: (path: string) => `view-editor:${get().namespace}:${path}`,
  read(path: string): ViewDraft | null {
    return readSessionStored<ViewDraft | null>(
      drafts.key(path),
      (value) => (value && typeof value === "object" ? (value as ViewDraft) : null),
      null,
    );
  },
  keep(path: string, draft: ViewDraft) {
    try {
      sessionStorage.setItem(drafts.key(path), JSON.stringify(draft));
    } catch {
      /* Draft remains available until navigation. */
    }
  },
  forget(path: string) {
    try {
      sessionStorage.removeItem(drafts.key(path));
    } catch {
      /* Best effort. */
    }
  },
};
/** The screen's place and the address the router shows for it. */
function current() {
  const place = placeOf(screen(), scopeOf),
    named = withFavorite(locationOf(place, { view: findView }), screen().favorite),
    // The inbox keeps a selected row whose issue isn't mirrored in its address; the screen doesn't model it.
    inbox = place.to === "inbox" && !place.issue && router.latestLocation.pathname === "/inbox"
      ? router.latestLocation.search
      : undefined;
  const target = inbox
    ? { ...named, search: { ...named.search, notification: inbox.notification, activity: inbox.activity } }
    : named;
  const location = router.buildLocation(target as never);
  return { place, target, location };
}
/** Same address, opened from the same favorite and, on an issue's address, the same frame (the inbox's pane or the page) over the
 *  same list, reached the same way. */
export const sameAddress = (a: Pick<ParsedLocation, "pathname" | "searchStr" | "state">, b: Pick<ParsedLocation, "pathname" | "searchStr" | "state">) =>
  a.pathname === b.pathname &&
  a.searchStr === b.searchStr &&
  a.state.issueOrigin === b.state.issueOrigin &&
  a.state.favorite === b.state.favorite &&
  JSON.stringify(a.state.over) === JSON.stringify(b.state.over) &&
  JSON.stringify(a.state.trail) === JSON.stringify(b.state.trail);
/** Shows the screen's place in the address: a new history entry, or `replace` this one. */
function showAddress(replace = false) {
  const { target, location } = current(),
    shown = router.latestLocation;
  if (get().editorDraft) drafts.keep(location.pathname, get().editorDraft!);
  if (sameAddress(location, shown)) return;
  // The hash (a comment, an activity entry) stays while the address still shows the same issue and document.
  const sameIssue = issueOf(location) === issueOf(shown);
  void router.navigate({ ...(target as object), replace, ...(sameIssue ? { hash: true } : {}) } as never);
}
const issueOf = (l: ParsedLocation) =>
  /^\/issue\/([^/]+)(?:\/document\/([^/]+))?/.exec(l.pathname)?.slice(1).join("/") ??
  `${(l.search as { issue?: string }).issue}`;
/**
 * The router opened an address (a link, Back, Forward, a reload): show the place it names, with the editor draft kept
 * for it. Skipped when the screen already shows it (this app's own navigation) or a newer navigation took over.
 */
function show(place: Place, location: ParsedLocation) {
  if (location.href !== router.latestLocation.href) return;
  const entry = location.state.__TSR_key,
    seen = !!entry && shownEntries.has(entry);
  if (entry) shownEntries.add(entry);
  if (navigationReady && sameAddress(current().location, location)) return;
  go({
    type: "restore",
    place,
    draft: drafts.read(location.pathname),
    favorite: location.state.favorite,
    // An entry this page load never showed (a reload, an entry from before it) starts its trail afresh.
    trail: restoredTrail(location.state, !seen),
  });
  // The address names the screen differently (an issue beside another board's list): show its own address, once.
  const { target, location: shown } = current();
  if (location.state.settled || sameAddress(shown, location)) return;
  // A comment or attachment anchor (a deep link, the page's own `#…` link) stays while the address names the same issue.
  const hash = issueOf(shown) === issueOf(location) ? location.hash : undefined;
  throw redirect({ ...(target as object), hash, replace: true, state: { ...(target as { state?: object }).state, settled: true } } as never);
}
/** The history entries (`__TSR_key`) this page load has shown, Back and Forward's own. A reload's entry isn't one: it was shown
 *  before the reload, so its trail is dropped, as Linear's breadcrumb store starts empty (`restoredTrail`). Checking that load
 *  hasn't finished can't say it: load starts navigation before the router shows the first address. */
const shownEntries = new Set<string>();
/** Set once load has restored the address; before that nothing is written to history. */
let navigationReady = false;
/** Keeps the address in step with the screen from now on. Once, after load (the router then shows the address). */
export function startNavigation() {
  if (navigationReady) return;
  navigationReady = true;
  window.addEventListener("click", openIssueLink);
  window.addEventListener("click", followHash);
  watchJiraLinks();
  // The issue screens are preloaded by the idle walk (tree.tsx), so the first issue opens at once.
  // A rename (here or in another tab) moves the view's slug; the id suffix keeps the entry.
  let shown = get().savedViews;
  subscribe(() => {
    if (get().savedViews === shown) return;
    shown = get().savedViews;
    if (get().activeViewId && router.state.status === "idle") showAddress(true);
  });
}
/**
 * A link to an issue on this Jira site, in rendered Jira content (a description before the editor loads, a comment), opens it
 * here, held or not (BJ-354), like Linear's document-wide `handleDocumentClick` opening any app path in the app. The editor
 * handles its own links first.
 */
function openIssueLink(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>(".rich-doc a[href]") : null;
  const key = link && !link.hasAttribute("download") ? linkedIssueKey(link.href) : undefined;
  if (!key) return;
  event.preventDefault();
  openIssueByKey(key);
}
/**
 * A link to a spot on this page (a comment's timestamp) moves the hash through the router, so the entry keeps the
 * list the page opened over; the browser's own fragment navigation would write an entry without it.
 */
function followHash(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href*='#']") : null;
  if (!link || link.target || link.origin !== location.origin || link.pathname !== location.pathname) return;
  if (link.search !== location.search || !link.hash || link.hash === location.hash) return;
  event.preventDefault();
  router.history.push(link.pathname + link.search + link.hash, router.state.location.state);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}
/** Points the shown page's address at a spot on it (an issue's comment) in place, and lets the page follow it, as a
 *  click on a link to it does (`followHash`). */
export function showAnchor(anchor: string) {
  const shown = router.history.location;
  if (shown.hash === `#${anchor}`) return;
  router.history.replace(`${shown.pathname}${shown.search}#${anchor}`, shown.state);
  if (typeof HashChangeEvent !== "undefined") window.dispatchEvent(new HashChangeEvent("hashchange"));
}
/** `showAnchor` on the next frame, for the page just opened, and only while its history entry is still the one shown: a
 *  frame that comes late (a background tab) must not rewrite the entry of a page opened since, or the pane's entry that Back
 *  or Escape returned to, with another entry's state. */
export function showAnchorSoon(anchor: string, later: (run: () => void) => unknown = requestAnimationFrame) {
  const entry = router.history.location.state.__TSR_key;
  later(() => {
    if (router.history.location.state.__TSR_key === entry) showAnchor(anchor);
  });
}
/** The board's Issues › All. Leaves any view first, so its scope and details stay untouched. */
export function openAllIssues(board: number) {
  navigate({ board, scope: "all", selected: null, panel: false });
  ui.send({ type: "mine.set", mine: false });
  ui.send({ type: "query.set", query: "" });
  set({ details: false, findInView: false });
}
/** Sets the temporary filter of the page on screen (navigation.ts `pageKey`). */
export function setOverlay(filters: FilterGroup) {
  go({ type: "filters", filters });
}
export const clearOverlay = () => setOverlay(emptyOverlay());
export function openSavedView(view: SavedView | string, favorite?: string) {
  const v = typeof view === "string" ? get().savedViews.find((v) => v.id === view) : view;
  if (!v) return;
  startKeyboardAction("switch-view");
  go({ type: "open-view", view: { ...v, ...get().viewWorkingCopies[v.id] }, favorite });
  ui.send({ type: "toolbar.close" });
}

/** Editor routes keep a detached draft, including toolbar changes, across history and reload. */
export function beginViewEditor(draft: ViewDraft) {
  go({ type: "edit-view", draft });
}
export function setViewDraft(draft: ViewDraft) {
  go({ type: "draft", draft });
}
export function discardViewEditor() {
  go({ type: "discard-editor" });
  // Back on the view it edits or duplicates, as opening that view does.
  if (get().activeViewId) ui.send({ type: "toolbar.close" });
}

/** A shareable route address, independent of the browser's last committed history entry. */
export function placeURL(place: Place) {
  return routeURL(router, locationOf(place, { view: findView }), location.origin);
}
/** The screen's address, optionally pointing to one activity entry. */
export function pageURL(hash = router.latestLocation.hash) {
  return routeURL(router, current().target, location.origin, hash);
}

export async function refreshSavedViews() {
  const apply = (savedViews: SavedView[]) => {
    set({ savedViews, favorites: liveFavorites(savedViews) });
    if (get().activeViewId && !savedViews.some((v) => v.id === get().activeViewId))
      navigate({ board: get().board });
  };
  // An event can arrive during a write. If the read raced the write, read again once it settles.
  while (!(await savedViewData.refresh(apply))) { /* the next read waits for writes */ }
}
export async function deleteSavedView(id: string) {
  await savedViewData.remove(id, () => {
    rememberViewDetails(id, false);
    if (get().activeViewId === id) openAllIssues(get().board);
    set({
      savedViews: get().savedViews.filter((v) => v.id !== id),
      favorites: favoritesWithout(`view:${id}`),
    });
  });
}
export async function saveOverlayToView() {
  const v = get().savedViews.find((v) => v.id === get().activeViewId);
  if (!v) return;
  if (!canMergeOverlay(v.filters, get().overlayFilters)) throw new Error(MERGE_CONFLICT);
  const working = get().viewWorkingCopies[v.id];
  const overlay = get().overlayFilters;
  await savedViewData.update(v.id, {
    ...working,
    filters: mergeFilters(v.filters, overlay),
  });
  const s = get();
  if (s.viewWorkingCopies[v.id] === working) {
    const { [v.id]: _saved, ...viewWorkingCopies } = s.viewWorkingCopies;
    set({ viewWorkingCopies });
  }
  if (get().activeViewId === v.id && get().overlayFilters === overlay) clearOverlay();
}
