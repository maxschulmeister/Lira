import { isMyIssues } from "../navigation/navigation";
import { useSearchText } from "../../state/server-data";
/** Controls edit browser preferences on boards, a detached draft in the editor, and browser-local overrides on saved views. */
import { boardPreferenceKey, get, set, storedViewPreferences, useStore, effectiveViewSettings } from "../../state/store";
import { navigate, setOverlay, setViewDraft } from "../navigation/app-navigation";
import { emptyOverlay } from "@lira/shared/saved-view-model";
import { saveDefaults } from "../../state/browser-preferences";
import {
  defaultDisplayBaseline,
  defaultPreferences,
  filterCount,
  hasContentFilter,
  hasEstimates,
  collapseAllFrom,
  resetDisplayPreferences,
  storedGroupOrder,
  updateFilter,
  type Display,
  type DisplayDefault,
  type FilterGroup,
  type Preferences,
  type Rule,
} from "@lira/shared/view-model";

type State = ReturnType<typeof get>;

function write(board: number, patch: Partial<Preferences>) {
  const s = get(),
    openIn = viewSettings(board, s).display.openIn;
  save(s, board, patch);
  // The Display menu's "Open issues in" changed for the list on screen: show it now, whichever of the draft, the view or the board
  // keeps it (navigation.ts then sees the list's own way, so nothing reverts it).
  const next = patch.display?.openIn;
  if (board === s.board && next && next !== openIn) navigate({ view: next });
}
function save(s: State, board: number, patch: Partial<Preferences>) {
  if (s.editorDraft && board === s.board) {
    setViewDraft({ ...s.editorDraft, ...patch });
    return;
  }
  const { filters, ...rest } = patch;
  // Only the page on screen has a temporary filter to set.
  if (filters && board === s.board) setOverlay(filters);
  if (!Object.keys(rest).length) return;
  if (s.activeViewId && board === s.board) {
    set({ viewWorkingCopies: { ...s.viewWorkingCopies, [s.activeViewId]: { ...s.viewWorkingCopies[s.activeViewId], ...rest } } });
    return;
  }
  const prefs = { ...storedViewPreferences(s, board), ...rest };
  set({ preferences: { ...s.preferences, [boardPreferenceKey(s, board)]: prefs } });
}
const filters = (board: number, change: (f: FilterGroup) => FilterGroup) =>
  write(board, { filters: change(viewSettings(board).filters) });

export function resetSavedView() {
  const s = get();
  if (!s.activeViewId) return;
  const { [s.activeViewId]: _working, ...viewWorkingCopies } = s.viewWorkingCopies;
  set({ viewWorkingCopies });
  setOverlay(emptyOverlay());
  const view = s.savedViews.find((v) => v.id === s.activeViewId);
  if (view && s.view !== view.display.openIn) navigate({ view: view.display.openIn });
}

/** Patches a rule or group by id; `null` removes it. */
export const updateRule = (board: number, id: string, change: Partial<Rule & FilterGroup> | null) =>
  filters(board, (f) => updateFilter(f, id, change));
/** Replaces the top-level rule with this id in place, or adds it at the end. */
export const setRule = (board: number, rule: Rule) =>
  filters(board, (f) => ({
    ...f,
    children: f.children.some((c) => c.id === rule.id)
      ? f.children.map((c) => (c.id === rule.id ? rule : c))
      : [...f.children, rule],
  }));
/** Makes this the only top-level rule on its field, at the end. */
export const setOnlyRule = (board: number, rule: Rule) =>
  filters(board, (f) => ({
    ...f,
    children: [...f.children.filter((c) => !("field" in c && c.field === rule.field)), rule],
  }));

/**
 * The filters the page's filter bar draws: the page's own temporary ones, and the draft's while a view is edited. A saved view's
 * rules are the view's, and Linear draws them only in its editor, never as chips on the view itself: its page at rest has no bar.
 */
export const filterBarFilters = (s: State, board: number) => viewSettings(board, s).filters;
/** The bar's chips, and with them whether it shows: each top-level rule, and a group that holds at least one. */
export const filterBarChips = (filters: FilterGroup) =>
  filters.children.filter((c) => !("children" in c) || filterCount(c));
/**
 * The settings a filter menu counts among: a saved view's own filters and the page's temporary ones together, less the rule
 * being edited (a rule never narrows its own values). Linear's counts respect the whole filter bar.
 */
export function countSettings(
  prefs: Preferences,
  own: FilterGroup | null,
  page: FilterGroup,
  ruleId: string,
): Preferences {
  const rest = (g: FilterGroup) => g.children.filter((c) => c.id !== ruleId);
  const filters = own
    ? { id: "count", join: "and" as const, children: [...rest(own), ...rest(page)] }
    : { ...prefs.filters, children: rest(prefs.filters) };
  return { ...prefs, filters };
}
/** Clears the filters being edited; a saved view keeps its base filters. */
export const clearFilters = (board: number) => write(board, { filters: defaultPreferences().filters });

/** Board layout always has columns, and rows never repeat the column grouping. */
export function setDisplay(board: number, patch: Partial<Display>) {
  const display = { ...viewSettings(board).display, ...patch };
  if (display.layout === "board" && display.columns === "none") display.columns = "status";
  if (display.rows === display.columns) display.rows = "none";
  write(board, { display });
}
/** Linear's Reset: back to the display saved as this browser's default for the board, else the app's, dropping the hidden
 *  groups and group order with it (resetDisplayPreferences). */
export const resetDisplay = (board: number) => {
  const s = get();
  write(board, resetDisplayPreferences(s.defaults[boardPreferenceKey(s, board)] ?? defaultDisplayBaseline()));
};

/** Hidden and collapsed groups, and the group order, belong to the current column grouping. */
const grouped = (board: number, key: "hidden" | "collapsed" | "order", change: (ids: string[]) => string[]) => {
  const p = viewSettings(board),
    by = p.display.columns;
  write(board, { [key]: { ...p[key], [by]: change(p[key][by] ?? []) } });
};
export const hideGroup = (board: number, id: string) => grouped(board, "hidden", (ids) => [...ids, id]);
export const showGroup = (board: number, id: string) =>
  grouped(board, "hidden", (ids) => ids.filter((x) => x !== id));
/** The Group ordering panel's drop: `order` is every current group in its new order (Linear's `setGroupOrder`). */
export const setGroupOrder = (board: number, order: string[]) =>
  grouped(board, "order", (stored) => storedGroupOrder(order, stored));
/** Collapses these groups, or expands them when all are already collapsed. */
export const toggleCollapsed = (board: number, groups: string[]) =>
  grouped(board, "collapsed", (ids) =>
    groups.every((id) => ids.includes(id))
      ? ids.filter((id) => !groups.includes(id))
      : [...new Set([...ids, ...groups])],
  );
/** Closes a list parent's sub-issues, or opens them again. */
export const toggleClosedParent = (board: number, key: string) => {
  const { closedParents } = viewSettings(board);
  write(board, { closedParents: closedParents.includes(key) ? closedParents.filter((k) => k !== key) : [...closedParents, key] });
};
/** Every group in `groups` takes the opposite of `ref`'s state (Linear's toggle-all, `collapseAllFrom`). */
export const toggleAllCollapsed = (board: number, groups: string[], ref: string) =>
  grouped(board, "collapsed", (ids) => collapseAllFrom(ids, groups, ref));
/** "Save my default": the board's (or My issues') display, hidden groups, and group order become its default in this browser. Not while a view is open. */
export async function saveDefault(board: number): Promise<boolean> {
  const s = get();
  if (s.activeViewId) return false;
  const key = boardPreferenceKey(s, board);
  const { display, hidden, order } = viewSettings(board, s);
  const next: DisplayDefault = {
    display: structuredClone(display),
    hidden: structuredClone(hidden),
    order: structuredClone(order),
  };
  try {
    const defaults = { ...s.defaults, [key]: next };
    saveDefaults(defaults);
    set({ defaults, perf: "Saved your default in this browser" });
    return true;
  } catch {
    set({ perf: "Could not save your default in this browser" });
    return false;
  }
}

/** The settings the view controls show and edit. Inside a saved view, `filters` is only its overlay. */
export const viewSettings = (board: number, s = get()) =>
  (board === s.board ? s.viewPreferences : null) ?? storedViewPreferences(s, board);
export const useViewSettings = (board: number) => useStore((s) => viewSettings(board, s));
/** How many temporary filters the page holds. A saved view's own rules are not chips, so they never make the toolbar say "Add
 *  another filter": Linear's view at rest says "Add filter", and so does its editor, whose chips are the view's own. */
export const filterBarCount = (s: State, board: number) =>
  filterCount(board === s.board ? s.overlayFilters : viewSettings(board, s).filters);
export const useFilterBarCount = (board: number) => useStore((s) => filterBarCount(s, board));
/** The settings the issues are selected with. Inside a saved view, `filters` is its base AND its overlay. */
export { effectiveSettings } from "../../state/store";
export function useEffectiveSettings(board: number) {
  const settings = useStore((s) => effectiveViewSettings(s, board));
  const finding = useStore((s) => s.board === board && (s.findInView || !!s.query));
  const usesText = finding || hasContentFilter(settings.filters);
  useSearchText(usesText);
  return settings;
}
/** Whether the issues a board shows carry estimates: My issues shows every board's. */
const estimates = (s: State, board: number) => hasEstimates(s.issues, board === s.board && isMyIssues(s) ? undefined : board);
export const boardHasEstimates = (board: number) => estimates(get(), board);
export const useBoardHasEstimates = (board: number) => useStore((s) => estimates(s, board));
