import { DropZone, isTextDropItem, type DropZoneProps } from "react-aria-components";
import { fullTime } from "../features/issue/issue-dates";
import { type Board, type Issue } from "@lira/shared/issue-model";
import { epicLocked, epicName, epicOf, isEpic } from "@lira/shared/epics";
import { VirtualGridList, VirtualGridWarmContext, type ListDrop } from "../components/virtual-grid-list";
import { useDragAutoScroll } from "../components/drag-auto-scroll";
import { isMyIssues } from "../features/navigation/navigation";
import { personIssues } from "@lira/shared/people";
import { useEffectiveMine, useActiveView, useOverlayFilters } from "../features/views/saved-views";
import { clearFilters, hideGroup, showGroup, toggleAllCollapsed, toggleClosedParent, toggleCollapsed, useEffectiveSettings } from "../features/views/view-settings";
import { collapseClick, collapseTip } from "../features/views/group-collapse";
import { ViewDetails, ResultsFeedback } from "../features/views/views-navigation";
import { resultFeedback, type ResultPage } from "../features/views/views-navigation-model";
import { PersonEmptyState, ScopeEmptyState } from "../features/views/empty-states";
import { useRegisterViewGroups } from "../features/views/view-groups";
import { GroupIcon } from "../features/views/group-icon";
import { MilestoneSummaryText } from "../features/views/milestone-summary";
import { milestoneSummaries, versionById, type MilestoneSummary } from "@lira/shared/milestones";
import {
  createContext,
  memo,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";
import { finishKeyboardAction, startKeyboardAction } from "../lib/keyboard-timing";
import { Badge, IconMenuButton } from "../components/badge";
import { PropertyPicker, type IssueField } from "../features/issue/board-controls";
import { hasPullRequests, LinkBadges, PullRequestBadge, SubIssueBadge } from "../features/issue/card-badges";
import { DueIcon, Icon, LabelDot, PriorityIcon, StatusIcon, statusTint, TypeDot } from "../components/icons";
import { ME, get, set, subscribe, timed, useStore, statusOf, issueBoardId } from "../state/store";
import { priorityLabel } from "@lira/shared/priority";
import { rememberBoardScroll, restoreBoardScroll, type BoardScrollPositions } from "../lib/board-cache";
import { actions, beginCreateInView, record } from "../state/issue-actions";
import { historyWarmer, loadFull } from "../state/server-data";
import { navigate, preloadOnHover, ui } from "../features/navigation/app-navigation";
import { togglePeek } from "../features/views/view-peek-state";
import { focusItem, getFocus, hasOpenLayer, useSurfaceActiveKey } from "../lib/focus-store";
import { useFocusSurface } from "../components/focus-dom";
import { openInNewTabOnMiddleClick } from "../features/navigation/middle-click";
import { appURL } from "../features/issue/issue-urls";
import {
  myIssuesBoard,
  boardColumns,
  boardEstimate,
  issueSprint,
  sprintForScope,
  sprintPreferences,
  draftForGroup,
  drawnGroups,
  groupLayout,
  groupVisibility,
  boardIssues,
  filterCount,
  hiddenByDisplay,
  keysUnder,
  layoutOrder,
  listSections,
  resultsFeedback,
  statusDuration,
  type Bucket,
  type Display,
  type FilterGroup,
  type Preferences,
  type Property,
} from "@lira/shared/view-model";
import { BoardDetails, GroupMenu, groupMenuEntries } from "../features/issue/board-controls";
import { ContextMenu } from "../components/action-menu";
import { Avatar } from "../components/avatar";
import { compactDate, shortDate } from "../lib/due-date";
import { Button, IconButton } from "../components/button";
import { CountBadge } from "../components/count-badge";
import { StatusLozenge } from "../components/status-lozenge";
import { Text } from "../components/text";
import { EntityIdentifier } from "../components/entity-identifier";
import { dropAll, dropPlan } from "./board-drop";
import { SprintBar, SprintCatalog, SprintDetails, SprintRange } from "../features/sprints/sprint-view";
import { SprintActions, StartSprint } from "../features/sprints/sprint-controls";
import { issuesForBoard, issuesList } from "@lira/shared/board-membership";
import { issueKeyURL } from "../features/issue/issue-urls";
/** How long the j/k selection rests before its details and its neighbours' load: stepping through cards fires no reads. */
const PREFETCH_DELAY = 90;
const NO_ISSUES: ReadonlyMap<string, Issue> = new Map();
const EMPTY_SELECTION: ReadonlySet<string> = new Set();
const NO_GROUPS: ReadonlySet<string> = new Set();
const NO_IDS: string[] = [];
type GroupMeta = Pick<Bucket, "id" | "name" | "status">;
/** A list row: its issue, how deep it nests, whether its nested rows show (undefined: it has none), and whether it ends its section
 *  (no separator under it). `repeat`: an earlier row already shows the issue (a sub-issue under its parent and in its own group), so
 *  the selection and focus stay on that one. */
type KeyedListRow = { key: string; depth: number; nesting?: "open" | "closed"; last: boolean; repeat: boolean };
type KeyedListSection = { meta: GroupMeta; keys: readonly string[]; rows: readonly KeyedListRow[] };
const NO_LANE_META: GroupMeta = { id: "all", name: "All issues" };

function sameMeta(a: GroupMeta, b: GroupMeta): boolean {
  return a.id === b.id && a.name === b.name && a.status?.name === b.status?.name && a.status?.category === b.status?.category;
}
function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function sameKeyedRows(a: readonly KeyedListRow[], b: readonly KeyedListRow[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.key !== y.key || x.depth !== y.depth || x.nesting !== y.nesting || x.last !== y.last || x.repeat !== y.repeat) return false;
  }
  return true;
}
function sameKeyedSections(a: readonly KeyedListSection[], b: readonly KeyedListSection[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.meta !== y.meta || x.keys !== y.keys || x.rows !== y.rows) return false;
  }
  return true;
}
function sameMilestone(a: MilestoneSummary | undefined, b: MilestoneSummary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.done === b.done && a.total === b.total && a.version === b.version;
}
function sameBucketStructure(a: readonly Bucket[], b: readonly Bucket[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (!sameMeta(x, y) || x.issues.length !== y.issues.length) return false;
  }
  return true;
}
function sameCardFields(a: Issue, b: Issue): boolean {
  return (
    a.key === b.key &&
    a.summary === b.summary &&
    a.status === b.status &&
    a.statusSince === b.statusSince &&
    a.priority === b.priority &&
    a.type === b.type &&
    a.level === b.level &&
    a.parent === b.parent &&
    a.due === b.due &&
    a.resolved === b.resolved &&
    a.created === b.created &&
    a.updated === b.updated &&
    a.prCount === b.prCount &&
    a.prNumber === b.prNumber &&
    a.prStatus === b.prStatus &&
    a.assignee === b.assignee &&
    a.labels === b.labels &&
    a.milestones === b.milestones &&
    a.sprintIds === b.sprintIds &&
    a.estimatesByField === b.estimatesByField &&
    a.links === b.links &&
    a.remoteLinks === b.remoteLinks &&
    a.linkTitles === b.linkTitles &&
    a.resources === b.resources &&
    a.boards === b.boards
  );
}

/** Subscribes a board card or list row to its single issue, ignoring background hydration of fields cards never draw
 *  (such as `description`, `commentText`, and `comments` populated by neighbor prefetch or deferred search-text boot). */
function useCardIssue(key: string): Issue | undefined {
  const prevRef = useRef<Issue | undefined>(undefined);
  return useStore((s) => {
    const next = s.issues.get(key);
    const prev = prevRef.current;
    if (prev && next && (prev === next || sameCardFields(prev, next))) return prev;
    prevRef.current = next;
    return next;
  });
}

/** What a board derives its groups from. */
type Inputs = {
  issues: ReadonlyMap<string, Issue>;
  board: Board;
  prefs: Preferences;
  who: false | ((i: Issue) => boolean);
  mine: boolean;
  query: string;
  personal: boolean;
  activeView: ReturnType<typeof useActiveView>;
  overlay: FilterGroup;
  options: ReturnType<typeof get>["options"];
};

/** The inputs a board derives from: the live ones while it shows, else the ones it last showed with (no issues before it
 *  first shows). A hidden board re-derives nothing on a store change, and keeps its DOM, scroll and measured rows, until it
 *  shows again; then it takes the live inputs in the same render (a render-phase update), deriving them once. */
function useShownInputs(shown: boolean, live: Inputs): Inputs {
  const [held, hold] = useState(() => (shown ? live : { ...live, issues: NO_ISSUES }));
  if (shown && (Object.keys(live) as (keyof Inputs)[]).some((key) => live[key] !== held[key])) hold(live);
  return held;
}

/** `selected` when `items` hold it, else null: a list without the selection renders nothing new as it moves elsewhere. */
const holding = <T,>(items: readonly T[], key: (item: T) => string, selected: string | null) =>
  selected !== null && items.some((item) => key(item) === selected) ? selected : null;
const holdingKey = (keys: readonly string[], selected: string | null) =>
  selected !== null && keys.includes(selected) ? selected : null;
const keyedRowKey = (row: KeyedListRow) => row.key;

/** What a board's groups and cards do, stable while its groups are: j/k re-renders only the lists that hold the selection. */
type BoardActions = {
  hide: (id: string) => void;
  collapse: (id: string) => void;
  /** Every group takes the opposite of this one's state (Collapse all, ⌥-click). */
  collapseAll: (from: string) => void;
  /** Closes a list parent's sub-issues, or opens them. */
  toggleParent: (key: string) => void;
  create: (colId: string, laneId?: string) => void;
  drop: (colId: string, laneId: string | undefined, cellKeys: readonly string[], dropped: string[], before?: string) => void;
  /** Latest issues in a column/group, read lazily only when its context menu opens. */
  bucketIssues: (colId: string) => Issue[];
};

/** The board a card or row sits on, provided once by its BoardView, so no card subscribes to the store's active board: switching
 *  boards re-renders no card on either board. */
const CardBoard = createContext<Board | undefined>(undefined);

// Memoised: an overlay opening (⌘K) re-renders App, and must not re-render every board.
export const BoardView = memo(function BoardView({
  board: source,
  scrollPositions,
  active,
  shown,
  warm = true,
}: {
  board: Board;
  scrollPositions: BoardScrollPositions;
  active: boolean;
  shown: boolean;
  warm?: boolean;
}) {
  const activeKey = useSurfaceActiveKey("board", active);
  const sideOpenKey = useStore((s) => (active && s.panel && s.view === "side" ? s.selected : null));
  const selected = activeKey ?? sideOpenKey;
  const liveIssues = useStore((s) => s.issues);
  const livePersonal = useStore(isMyIssues);
  const boards = useStore(s => s.boards);
  const liveBoard = useMemo(() => livePersonal ? myIssuesBoard(boards, source) : source, [livePersonal, boards, source]);
  const liveView = useActiveView();
  const draft = useStore(s => s.editorDraft);
  const editedView = useStore(s => s.savedViews.find(v => v.id === draft?.id));
  const liveOverlay = useOverlayFilters();
  const liveMine = useEffectiveMine();
  const person = useStore((s) => s.person);
  const personTab = useStore((s) => s.personTab);
  // The personal page lists the open person's tab: my Assigned issues by default (BJ-28), or another user's (BJ-77).
  const liveWho = useMemo(
    () => (livePersonal ? personIssues(person ?? ME.id, personTab, ME.id) : false),
    [livePersonal, person, personTab],
  );
  const liveQuery = useStore((s) => s.query);
  const showDetails = useStore((s) => s.details && !s.panel);
  const settings = useEffectiveSettings(liveBoard.id);
  const livePrefs = useMemo(() => sprintPreferences(liveBoard, settings), [liveBoard, settings]);
  const liveOptions = useStore((s) => s.options);
  const { issues, board, prefs, who, mine, query, personal, activeView, overlay, options } = useShownInputs(shown, {
    issues: liveIssues,
    board: liveBoard,
    prefs: livePrefs,
    who: liveWho,
    mine: liveMine,
    query: liveQuery,
    personal: livePersonal,
    activeView: liveView,
    overlay: liveOverlay,
    options: liveOptions,
  });
  const selectedSprint = sprintForScope(board, prefs.scope);
  const activeSprints = board.sprints?.filter(({ state }) => state === "active") ?? [];
  const sprintBacklog = !!board.sprints && prefs.scope === "backlog";
  const detailView = draft && editedView ? { ...editedView, ...draft, id: editedView.id } : activeView;
  const d = prefs.display;
  const [hiddenOpen, setHiddenOpen] = useState(true);
  const universe = useMemo(() => (personal ? issuesList(issues) : issuesForBoard(issues, board.id)), [issues, board.id, personal]);
  const lookup = useMemo(() => (key: string) => issues.get(key), [issues]);
  const filterContext = useMemo(() => {
    if (personal) return universe;
    return filterCount(prefs.filters) > 0 || (activeView && activeView.board === board.id && filterCount(activeView.filters) > 0)
      ? issuesList(issues)
      : universe;
  }, [personal, universe, prefs.filters, activeView, board.id, issues]);
  // One pass over this board's issues: the visible ones in order, and those the display options alone hide.
  const selection = useMemo(
    () => boardIssues(universe, board, prefs, who || mine, query, ME.id, Date.now(), personal, lookup, filterContext),
    [universe, board, prefs, who, mine, query, personal, lookup, filterContext],
  );
  const visible = selection.visible;
  const columns = useMemo(() => boardColumns(visible, board, prefs, universe), [visible, board, prefs, universe]);
  // A milestone group's header names its release date and how much of it is done, over the page's every issue.
  const prevMilestonesRef = useRef(new Map<string, MilestoneSummary>());
  const milestones = useMemo(() => {
    if (d.columns !== "milestone") return undefined;
    const raw = milestoneSummaries(columns.map((c) => c.id), universe, board, options);
    const prev = prevMilestonesRef.current;
    const next = new Map<string, MilestoneSummary>();
    for (const [id, summary] of raw) {
      const old = prev.get(id);
      next.set(id, sameMilestone(old, summary) ? old! : summary);
    }
    prevMilestonesRef.current = next;
    return next;
  }, [d.columns, columns, universe, board, options]);
  const collapsed = prefs.collapsed[d.columns] ?? NO_IDS;
  // One pass per data change: shown and hidden groups, a list's rows per group, a board's cards per lane and column.
  const groups = useMemo(() => groupVisibility(columns, prefs), [columns, prefs]);
  const layout = useMemo(
    () => ({ ...groups, ...groupLayout(groups.show, visible, board, d, universe) }),
    [groups, visible, board, d, universe],
  );
  // A list's rows, nested sub-issues included, built once for what it draws and for the prefetch order.
  const listed = useMemo(() => listSections(layout, prefs, universe), [layout, prefs, universe]);
  // Stabilize column/lane metadata, cell key lists, and list sections by key identity so an in-place card update
  // (e.g. SSE delta changing summary/priority/PR status without changing count or order) re-renders ONLY that card,
  // never its column, heading, or sibling cards.
  const prevColMetaRef = useRef(new Map<string, GroupMeta>());
  const prevRowMetaRef = useRef(new Map<string, GroupMeta>());
  const prevCellKeysRef = useRef(new Map<string, readonly string[]>());
  const prevListSectionsRef = useRef(new Map<string, readonly KeyedListSection[]>());
  const prevListSectionMetaRef = useRef(new Map<string, GroupMeta>());
  const prevListSectionKeysRef = useRef(new Map<string, readonly string[]>());
  const prevListSectionRowsRef = useRef(new Map<string, readonly KeyedListRow[]>());
  const prevViewGroupsRef = useRef<{ columns: Bucket[]; hidden: Bucket[]; hiddenIds: string[] } | null>(null);
  const stableViewGroups = useMemo(() => {
    if (!active) {
      prevViewGroupsRef.current = null;
      return null;
    }
    const prev = prevViewGroupsRef.current;
    if (
      prev &&
      sameBucketStructure(prev.columns, columns) &&
      sameBucketStructure(prev.hidden, layout.hidden) &&
      sameStrings(prev.hiddenIds, layout.hiddenIds)
    ) {
      return prev;
    }
    const next = { columns, hidden: layout.hidden, hiddenIds: layout.hiddenIds };
    prevViewGroupsRef.current = next;
    return next;
  }, [active, columns, layout]);
  // The Group ordering panel lists the groups this view shows (Linear's ViewOptionsGroupsContext), even while a filter
  // leaves none to draw.
  useRegisterViewGroups(board.id, stableViewGroups);
  const feedback = useMemo(
    () => resultsFeedback(universe, board, prefs, activeView, { overlay, query, mine }, who, ME.id, Date.now(), visible.length, lookup, filterContext),
    [universe, board, prefs, activeView, overlay, query, mine, who, visible.length, lookup, filterContext],
  );
  // One answer for what the results say; any zero state (all but a partial result) stands in for the groups.
  const displayHidden = useMemo(() => hiddenByDisplay(selection.eligible, groups.show), [selection, groups]);
  const page: ResultPage = activeView ? "view" : personal ? "person" : "tab";
  const result = resultFeedback(visible.length, feedback.baseline, page, feedback.temporary, displayHidden);
  const zeroState = !sprintBacklog && !!result && result.kind !== "partial";
  const { hidden, hiddenIds, show } = useMemo(() => drawnGroups(layout, zeroState), [layout, zeroState]);
  const { colMetas, rowMetas, cellKeys, listGroups } = useMemo(() => {
    const nextColMeta = new Map<string, GroupMeta>();
    const colMetas = show.map((c) => {
      const raw: GroupMeta = { id: c.id, name: c.name, status: c.status };
      const old = prevColMetaRef.current.get(c.id);
      const stable = old && sameMeta(old, raw) ? old : raw;
      nextColMeta.set(c.id, stable);
      return stable;
    });
    prevColMetaRef.current = nextColMeta;

    const nextRowMeta = new Map<string, GroupMeta>();
    const rowMetas = layout.rows.map((r) => {
      if (d.rows === "none") return NO_LANE_META;
      const raw: GroupMeta = { id: r.id, name: r.name, status: r.status };
      const old = prevRowMetaRef.current.get(r.id);
      const stable = old && sameMeta(old, raw) ? old : raw;
      nextRowMeta.set(r.id, stable);
      return stable;
    });
    prevRowMetaRef.current = nextRowMeta;

    const nextCellKeys = new Map<string, readonly string[]>();
    const cellKeys = layout.cells.map((rowCells, ri) => {
      const rowId = layout.rows[ri]!.id;
      return rowCells.map((cell, ci) => {
        const colId = show[ci]?.id ?? String(ci);
        const slot = `${rowId}\0${colId}`;
        const raw = cell.map(issueKey);
        const old = prevCellKeysRef.current.get(slot);
        const stable = old && sameStrings(old, raw) ? old : raw;
        nextCellKeys.set(slot, stable);
        return stable;
      });
    });
    prevCellKeysRef.current = nextCellKeys;

    const nextListSections = new Map<string, readonly KeyedListSection[]>();
    const nextListMeta = new Map<string, GroupMeta>();
    const nextListKeys = new Map<string, readonly string[]>();
    const nextListRows = new Map<string, readonly KeyedListRow[]>();
    const listedKeys = new Set<string>();
    const isRepeat = (group: string, key: string) => {
      if (collapsed.includes(group)) return false;
      const seen = listedKeys.has(key);
      listedKeys.add(key);
      return seen;
    };
    const listGroups =
      d.layout === "list"
        ? show.map((c, ci) => {
            const sections = layout.sections[ci] ?? [];
            const sectionRows = listed[ci] ?? [];
            const rawSections: KeyedListSection[] = sections.map((r, ri) => {
              const slot = `${c.id}\0${r.id}`;
              const rawMeta: GroupMeta = { id: r.id, name: r.name, status: r.status };
              const oldMeta = prevListSectionMetaRef.current.get(slot);
              const meta = oldMeta && sameMeta(oldMeta, rawMeta) ? oldMeta : rawMeta;
              nextListMeta.set(slot, meta);

              const rawKeys = r.issues.map(issueKey);
              const oldKeys = prevListSectionKeysRef.current.get(slot);
              const keys = oldKeys && sameStrings(oldKeys, rawKeys) ? oldKeys : rawKeys;
              nextListKeys.set(slot, keys);

              const rawRows = (sectionRows[ri] ?? []).map((row, i, all) => ({ key: row.issue.key, depth: row.depth, nesting: row.children, last: i === all.length - 1, repeat: isRepeat(c.id, row.issue.key) }));
              const oldRows = prevListSectionRowsRef.current.get(slot);
              const rows = oldRows && sameKeyedRows(oldRows, rawRows) ? oldRows : rawRows;
              nextListRows.set(slot, rows);

              return { meta, keys, rows };
            });
            const oldGroup = prevListSectionsRef.current.get(c.id);
            const stableGroup = oldGroup && sameKeyedSections(oldGroup, rawSections) ? oldGroup : rawSections;
            nextListSections.set(c.id, stableGroup);
            return stableGroup;
          })
        : [];
    prevListSectionsRef.current = nextListSections;
    prevListSectionMetaRef.current = nextListMeta;
    prevListSectionKeysRef.current = nextListKeys;
    prevListSectionRowsRef.current = nextListRows;

    return { colMetas, rowMetas, cellKeys, listGroups };
  }, [show, layout, listed, collapsed, d.layout, d.rows]);
  // The prefetch order follows the cards and rows just laid out, so which groups show is decided once.
  const flatVisibleKeys = useMemo(() => {
    if (d.layout !== "list" && d.rows === "none" && d.columns !== "label" && d.columns !== "milestone") {
      return cellKeys[0]?.flat() ?? [];
    }
    return layoutOrder(layout.show, layout, prefs, universe, listed).flat().map(issueKey);
  }, [d.layout, d.rows, d.columns, cellKeys, layout, prefs, universe, listed]);
  useLayoutEffect(() => {
    if (!shown) return;
    finishKeyboardAction("status-move");
    finishKeyboardAction("switch-view");
  }, [shown, issues, prefs, activeView]);
  useEffect(() => {
    if (!active || !selected) return;
    const key = selected;
    // An open issue loads at once (its route preloads it too); a j/k step waits for the keys to rest.
    if (get().panel && !get().fullErrors.get(key)) void loadFull(key);
    // The j/k selection is the issue likely to open next: its history too, once the keys stop (only the selection's, not its
    // neighbours': each is a Jira changelog read).
    historyWarmer.warmSoon(key);
    const timer = setTimeout(() => {
      if (!get().fullErrors.get(key)) void loadFull(key);
      const i = flatVisibleKeys.indexOf(key);
      if (i >= 0)
        for (const offset of [-2, -1, 1, 2]) {
          const near = flatVisibleKeys[i + offset];
          if (near) void loadFull(near);
        }
    }, PREFETCH_DELAY);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Prefetch and draft recovery follow selection/load transitions, not render-local arrays or refreshed full issue objects.
  }, [active, selected, visible]);

  // Publish the visible rendered keys to the single focus controller (handles stale pruning & post-close focus delivery).
  useFocusSurface("board", flatVisibleKeys, { active, shown });

  // The cards an earlier column or lane already shows (a label grouping repeats a card), per cell, as one string so an unchanged one
  // re-renders no column.
  const repeats = useMemo(() => {
    const seen = new Set<string>();
    return cellKeys.map((cells) => cells.map((keys) => keys.filter((key) => seen.size === seen.add(key).size).join(" ")));
  }, [cellKeys]);

  const actionStateRef = useRef({ board, d, universe, scope: prefs.scope, personal, show, rows: layout.rows, listGroups });
  actionStateRef.current = { board, d, universe, scope: prefs.scope, personal, show, rows: layout.rows, listGroups };
  const groupActions = useMemo<BoardActions>(
    () => ({
      hide: (id) => hideGroup(actionStateRef.current.board.id, id),
      collapse: (id) => toggleCollapsed(actionStateRef.current.board.id, [id]),
      collapseAll: (from) =>
        toggleAllCollapsed(
          actionStateRef.current.board.id,
          actionStateRef.current.show.map((g) => g.id),
          from,
        ),
      toggleParent: (key) => {
        // A selected sub-issue hands the selection to the parent that closes over it, before its row goes.
        const { active } = getFocus();
        if (active?.surface === "board" && actionStateRef.current.listGroups.flat().some((sec) => keysUnder(sec.rows, key).includes(active.id)))
          focusItem({ surface: "board", id: key }, "programmatic");
        toggleClosedParent(actionStateRef.current.board.id, key);
      },
      create: (colId, laneId) => {
        const cur = actionStateRef.current;
        beginCreateInView({
          ...draftForGroup(cur.d.columns, colId, cur.board, cur.universe, cur.scope),
          ...(laneId ? draftForGroup(cur.d.rows, laneId, cur.board, cur.universe, cur.scope) : {}),
        });
      },
      drop: (colId, laneId, cellKeys, dropped, before) => {
        const cur = actionStateRef.current;
        const col = cur.show.find((g) => g.id === colId);
        const row = laneId ? cur.rows.find((r) => r.id === laneId) : undefined;
        // Milestones are read-only here: a card reorders within its milestone group but never moves into another one.
        const keys = dropped.filter(
          (key) =>
            (cur.d.columns !== "milestone" || (col ? col.issues.some((i) => i.key === key) : false)) &&
            (!row || cur.d.rows !== "milestone" || row.issues.some((i) => i.key === key)),
        );
        const groups = [{ by: cur.d.columns, id: colId }];
        if (laneId && cur.d.rows !== "none") groups.push({ by: cur.d.rows, id: laneId });
        const now = get().issues;
        const cell = cellKeys.flatMap((k) => now.get(k) ?? []);
        dropAll(
          dropPlan(cell, keys, before, { manual: cur.d.ordering === "manual", descending: cur.d.descending }, now),
          ({ key, ...place }) =>
            actions.drop(key, cur.personal ? issueBoardId(now.get(key)) : cur.board.id, groups, place),
          record,
        );
      },
      bucketIssues: (colId) => actionStateRef.current.show.find((g) => g.id === colId)?.issues ?? [],
    }),
    [],
  );
  // Linear offers Show only for a column the user hid; an empty column comes back only through Show empty columns.
  const reveal = (id: string) => showGroup(board.id, id);
  const clearAll = () => {
    clearFilters(board.id);
    ui.send({ type: "query.set", query: "" });
    ui.send({ type: "mine.set", mine: personal });
    set({ findInView: false });
  };
  // One feedback, placed by layout: the zero state above the groups, else the list's last row or the board's footer.
  const empty = personal
    ? <PersonEmptyState tab={personTab} person={person} />
    : board.sprints && (prefs.scope === "active" || selectedSprint)
      ? <p className="p-8 text-center text-sm text-fg-3">{selectedSprint || activeSprints.length ? "No issues in this sprint." : "No active sprints."}</p>
      : <ScopeEmptyState scope={prefs.scope} />;
  const results = <ResultsFeedback feedback={result} empty={empty} clear={clearAll} layout={d.layout} />;
  const shownVersionRef = useRef(0);
  const wasShownRef = useRef(shown);
  if (shown && !wasShownRef.current) shownVersionRef.current += 1;
  wasShownRef.current = shown;
  const shownVersion = shownVersionRef.current;
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (shown && root.current) restoreBoardScroll(root.current, scrollPositions);
  }, [shown, scrollPositions]);
  const boardScroller = useRef<HTMLDivElement>(null);
  useDragAutoScroll(boardScroller);
  if (board.sprints && prefs.scope === "sprints")
    return <div className={shown ? "flex min-w-0 flex-1" : "hidden"}><SprintCatalog board={board} issues={universe} /></div>;
  return (
    <VirtualGridWarmContext value={warm}>
      <CardBoard value={board}>
    <div
      ref={root}
      onScrollCapture={(event) => {
        if (shown) rememberBoardScroll(event.target as HTMLElement, scrollPositions);
      }}
      className={`${shown ? "flex" : "hidden"} min-w-0 min-h-0 flex-1`}
    >
      <div className="relative flex min-w-0 min-h-0 flex-1 flex-col" data-layout={d.layout}>
        {(selectedSprint || (prefs.scope === "active" && activeSprints.length > 0)) && (
          <div className="flex shrink-0 flex-col border-t border-line">
            {(selectedSprint ? [selectedSprint] : activeSprints).map((sprint) => (
              <SprintBar key={sprint.id} board={board} sprint={sprint} issues={universe} clickable={!selectedSprint} />
            ))}
          </div>
        )}
        {!visible.length && !sprintBacklog && results}
        {d.layout === "list" ? (
          <>
          <div ref={boardScroller} data-scroll-restoration-id={`board-${board.id}`} className="ui-scroll-stable @container/list flex flex-1 flex-col gap-4 overflow-auto scroll-pt-[38px] scroll-pb-2 pr-[max(0px,calc(10px-var(--scrollbar-width)))] pb-2 pl-2.5 *:first:mt-3">
            {/* 10px at the sides (less the scrollbar's room), 12px above the first group (its margin: a sticky header would stop below
                the scroller's own padding), 16px between groups. */}
            {show.map((c, ci) => {
              const sections = listGroups[ci]!;
              return (
                <ListGroup
                  key={c.id}
                  bucket={colMetas[ci]!}
                  count={c.issues.length}
                  sections={sections}
                  display={d}
                  milestone={milestones?.get(c.id)}
                  sprintMeta={sprintBacklog && c.id !== "$none" ? <BacklogSprintMeta board={board} id={c.id} issues={c.issues} /> : undefined}
                  sprintActions={sprintBacklog && c.id !== "$none" ? <BacklogSprintActions board={board} id={c.id} /> : undefined}
                  collapsed={collapsed.includes(c.id)}
                  selected={sections.some((sec) => holding(sec.rows, keyedRowKey, selected)) ? selected : null}
                  shown={active ? shownVersion : false}
                  actions={groupActions}
                />
              );
            })}
            {/* The list footer scrolls with the rows, right after the last one. */}
            {visible.length > 0 && results}
          </div>
          {d.columns === "status" && <GroupsBelow scroller={boardScroller} groups={show} actions={groupActions} collapsed={collapsed} />}
          </>
        ) : (
          <div className="flex min-h-0 flex-1">
            {/* overscroll-behavior none and 90px scroll-padding top and bottom (BJ-388): a sideways swipe that reaches the columns' end
                stops there, so Chrome never slides in its back/forward arrow. The desktop shell's swipe reads wheel deltas
                (swipe-navigation.ts), which this does not stop. Columns are 348px wide with no gap, split by one line each
                (board-column.css), 6px in from the left. It is a flex row spaced between, so Hidden columns, its last child, sits
                after the last column and scrolls sideways with them, at the right edge only while the columns fit. */}
            <div ref={boardScroller} data-scroll-restoration-id={`board-${board.id}`} className="flex min-h-0 min-w-0 flex-1 justify-between overflow-auto overscroll-none scroll-py-[90px] pl-1.5">
              {/* Without swimlanes the columns fill the board's height; swimlanes grow past it, so the sticky header row keeps
                  its containing block as tall as the lanes. */}
              <div className={d.rows === "none" ? "h-full shrink-0" : "board-lanes min-h-full shrink-0 self-start"}>
                {d.rows !== "none" && (
                  <div className="board-lanes sticky top-0 z-10 flex w-max bg-panel">
                    {show.map((col, ci) => (
                      <div key={col.id} className="w-[348px] shrink-0">
                        <ColumnHeading
                          bucket={colMetas[ci]!}
                          count={col.issues.length}
                          display={d}
                          milestone={milestones?.get(col.id)}
                          actions={groupActions}
                        />
                      </div>
                    ))}
                  </div>
                )}
                {layout.rows.map(
                  (row, ri) =>
                    (d.rows === "none" || row.issues.length > 0) && (
                    <div
                      key={row.id}
                      className={d.rows === "none" ? "flex h-full min-h-0" : "w-max pb-4"}
                    >
                      {/* The lane spans the board's full width, so its title can stay pinned left while the board scrolls. */}
                      {d.rows !== "none" && (
                        <div className="sticky left-0 flex w-fit items-center gap-2 px-3 py-2 text-[12px] font-medium text-fg-3">
                          <span>{row.name}</span>
                          <span>{row.issues.length}</span>
                          {show[0] && (
                            <IconButton
                              label={`New issue in ${row.name}`}
                              variant="muted"
                              size="small"
                              onClick={() => groupActions.create(show[0]!.id, row.id)}
                            >
                              <Icon name="plus" />
                            </IconButton>
                          )}
                        </div>
                      )}
                      <div className={d.rows === "none" ? "contents" : "flex"}>
                        {show.map((col, ci) => {
                          const keys = cellKeys[ri]![ci]!;
                          return (
                            <ColumnView
                              key={col.id}
                              bucket={colMetas[ci]!}
                              lane={rowMetas[ri]!}
                              label={d.rows !== "none" ? `${col.name}, ${row.name}` : col.name}
                              issueKeys={keys}
                              repeated={repeats[ri]![ci]!}
                              selected={holdingKey(keys, selected)}
                              display={d}
                              milestone={milestones?.get(col.id)}
                              scroll={d.rows === "none" ? `board-${board.id}-column-${col.id}` : undefined}
                              header={d.rows === "none"}
                              shown={active ? shownVersion : false}
                              actions={groupActions}
                            />
                          );
                        })}
                      </div>
                    </div>
                  ),
                )}
              </div>
              {hidden.length > 0 && (
                <HiddenColumns
                  columns={hidden}
                  by={d.columns}
                  hiddenIds={hiddenIds}
                  open={hiddenOpen}
                  toggle={() => setHiddenOpen((was) => !was)}
                  reveal={reveal}
                />
              )}
            </div>
          </div>
        )}
        {/* Not HiddenColumns in another variant: Linear's board "Hidden columns" (data-board-hidden-columns), drawn with or
            without swimlanes, and swimlane "Hidden rows" (data-board-hidden-rows) are separate components sharing only the
            toggle, and its list counts hidden groups in the footer instead. This list strip is ours, so it stays its own element. */}
        {d.layout === "list" && hidden.length > 0 && (
          <details
            open
            className="shrink-0 border-t border-frame px-4 py-2 text-[12px] text-fg-3"
          >
            <summary className="cursor-default">
              Hidden groups
            </summary>
            <div className="mt-2 flex max-h-40 flex-wrap gap-2 overflow-y-auto">
              {hidden.map((c) =>
                hiddenIds.includes(c.id) ? (
                  <Button
                    key={c.id}
                    variant="secondary"
                    aria-label={`Show ${c.name}`}
                    data-hidden-group={c.name}
                    icon={<GroupIcon bucket={c} by={d.columns} />}
                    onClick={() => reveal(c.id)}
                  >
                    {c.name}
                    <CountBadge>{c.issues.length}</CountBadge>
                  </Button>
                ) : (
                  <span key={c.id} data-hidden-group={c.name} className="flex h-7 items-center gap-1.5 px-2 text-fg-2">
                    <GroupIcon bucket={c} by={d.columns} />
                    {c.name}
                    <CountBadge>{c.issues.length}</CountBadge>
                  </span>
                ),
              )}
            </div>
          </details>
        )}
        {d.layout === "board" && visible.length > 0 && results}
        {displayHidden > 0 && <div role="status" className="flex shrink-0 items-center justify-center gap-2 py-3">
          <Text variant="mini" color="muted">{displayHidden} issue{displayHidden === 1 ? "" : "s"} hidden by display options</Text>
          <Button variant="borderless" size="small" onClick={() => ui.send({ type: "toolbar.open", toolbar: "display" })}>Show options</Button>
        </div>}
      </div>
      {active && shown && showDetails && (detailView ? <ViewDetails view={detailView} issues={visible} /> : <BoardDetails board={board} issues={visible} header={(selectedSprint ? [selectedSprint] : prefs.scope === "active" ? activeSprints : [])
        .map((sprint) => <SprintDetails key={sprint.id} board={board} sprint={sprint} issues={universe} />)} />)}
    </div>
      </CardBoard>
    </VirtualGridWarmContext>
  );
});

/** The "Hidden columns" list: the board scroller's last child, as wide as a column with the same 12px sides, sticky to the top only,
 *  so it keeps the board's height while lanes scroll and moves sideways with the columns. Its header is as tall as a column's and
 *  sticks over its own scrolled rows; 37px rows, 8px apart as cards are. */
export function HiddenColumns({
  columns,
  by,
  hiddenIds,
  open,
  toggle,
  reveal,
}: {
  columns: Bucket[];
  by: Display["columns"];
  hiddenIds: string[];
  open: boolean;
  toggle: () => void;
  reveal: (id: string) => void;
}) {
  return (
    <aside
      aria-label="Hidden columns"
      data-board-hidden-columns
      className="sticky top-0 flex h-full w-[348px] shrink-0 flex-col overflow-y-auto px-3"
    >
      <div className="sticky top-0 z-10 flex h-[46px] w-full shrink-0 items-center bg-panel">
        {/* Not Button: the disclosure draws an 18px triangle, which a small Button would shrink to its 14px icon. */}
        <button
          aria-expanded={open}
          onClick={toggle}
          className="flex h-6 items-center gap-1 rounded-md pr-2 pl-1 text-[12px] font-medium text-fg-2 hover:bg-(--control-tertiary-hover)"
        >
          <Disclosure open={open} size={18} />
          Hidden columns
        </button>
      </div>
      {open && (
        <div className="mb-[50px] flex flex-col gap-2 pt-1">
          {columns.map((c) => (
            <HiddenGroup
              key={c.id}
              bucket={c}
              reveal={hiddenIds.includes(c.id) ? () => reveal(c.id) : undefined}
              className="flex h-[37px] shrink-0 items-center gap-3.5 rounded-lg bg-card px-3 text-left text-[13px] font-medium text-fg shadow-(--card-shadow)"
            >
              <GroupIcon bucket={c} by={by} />
              <span className="flex-1 truncate">{c.name}</span>
              <span className="font-[450] text-card-fg-3">{c.issues.length}</span>
            </HiddenGroup>
          ))}
        </div>
      )}
    </aside>
  );
}

/** A row in the hidden list. Only a group the user hid can be shown again (Linear's handleShowGroup); an empty
 * group stays listed, without Show, until Show empty columns is turned on. */
function HiddenGroup({
  bucket,
  reveal,
  className,
  children,
}: {
  bucket: Bucket;
  reveal: (() => void) | undefined;
  className: string;
  children: ReactNode;
}) {
  return reveal ? (
    <button aria-label={`Show ${bucket.name}`} data-hidden-group={bucket.name} onClick={reveal} className={`${className} hover:bg-card-hover`}>
      {children}
    </button>
  ) : (
    <div data-hidden-group={bucket.name} className={className}>
      {children}
    </div>
  );
}

function GroupDrop({ onDropIssues, ...props }: DropZoneProps & { onDropIssues: (keys: string[]) => void }) {
  return <DropZone
    {...props}
    getDropOperation={types => types.has(ISSUE_DRAG) ? "move" : "cancel"}
    onDrop={async event => {
      const items = event.items.filter(isTextDropItem).filter(item => item.types.has(ISSUE_DRAG));
      if (items.length) onDropIssues(await Promise.all(items.map(item => item.getText(ISSUE_DRAG))));
    }}
  />;
}

/** A list group: its header and, unless collapsed, its sub-groups' rows. Memoised, so j/k re-renders only the group that
 *  holds the selection. */
const ListGroup = memo(function ListGroup({
  bucket: c,
  count,
  sections,
  display: d,
  milestone,
  sprintMeta,
  sprintActions,
  collapsed,
  selected,
  shown,
  actions,
}: {
  bucket: GroupMeta;
  count: number;
  sections: readonly KeyedListSection[];
  display: Display;
  milestone?: MilestoneSummary;
  sprintMeta?: ReactNode;
  sprintActions?: ReactNode;
  collapsed: boolean;
  selected: string | null;
  /** The board shows: each list measures its window again as it does (a version number that bumps on false -> true). */
  shown: boolean | number;
  actions: BoardActions;
}) {
  return (
    <section>
      <GroupHeading
        bucket={c}
        count={count}
        onDropIssues={keys => {
          const allKeys = actions.bucketIssues(c.id).map(issueKey);
          actions.drop(c.id, undefined, allKeys, keys, allKeys[0]);
        }}
        display={d}
        milestone={milestone}
        sprintMeta={sprintMeta}
        sprintActions={sprintActions}
        collapsed={collapsed}
        toggle={() => actions.collapse(c.id)}
        toggleAll={() => actions.collapseAll(c.id)}
        hide={() => actions.hide(c.id)}
        create={() => actions.create(c.id)}
        bucketIssues={() => actions.bucketIssues(c.id)}
      />
      {!collapsed &&
        sections.map((sec) => (
            <div key={sec.meta.id}>
              {/* A sub-group's heading is as tall as a group's and scrolls with its rows: only the group header sticks. */}
              {d.rows !== "none" && (
                <GroupDrop onDropIssues={keys => actions.drop(c.id, sec.meta.id, sec.keys, keys, sec.keys[0])} aria-label={sec.meta.name} data-list-subgroup={sec.meta.name} className="flex h-9 items-center pl-[34px] text-[12px] font-medium text-fg-3">
                  {sec.meta.name} <span className="ml-2">{sec.keys.length}</span>
                </GroupDrop>
              )}
              <IssueList
                label={d.rows !== "none" ? `${c.name}, ${sec.meta.name}` : c.name}
                col={c}
                lane={sec.meta}
                issueKeys={sec.keys}
                rows={sec.rows}
                display={d}
                selected={holding(sec.rows, keyedRowKey, selected)}
                shown={shown}
                actions={actions}
              />
            </div>
          ))}
    </section>
  );
});

/** A list group's header; right-click opens the group menu. ⌥-click toggles every group from this one's state; the chevron's tooltip
 *  says so. It is 36px tall and sticks to the top of the list while its rows scroll under it; the section bounds it, so the next
 *  group's header takes its place. Its band is see-through, so it sits on an opaque layer of the panel's colour. */
function GroupHeading({
  bucket,
  count,
  display,
  onDropIssues,
  collapsed,
  toggle,
  toggleAll,
  hide,
  create,
  milestone,
  sprintMeta,
  sprintActions,
  bucketIssues,
}: {
  bucket: GroupMeta;
  count: number;
  display: Display;
  milestone?: MilestoneSummary;
  sprintMeta?: ReactNode;
  /** A backlog sprint's hover actions, beside "+" and outside the collapse button. */
  sprintActions?: ReactNode;
  onDropIssues: (keys: string[]) => void;
  collapsed: boolean;
  toggle: () => void;
  /** Every group takes the opposite of this one's state (Collapse all, ⌥-click). */
  toggleAll: () => void;
  hide: () => void;
  create: () => void;
  bucketIssues: () => Issue[];
}) {
  const entries = () =>
    groupMenuEntries({
      unit: "group",
      issues: bucketIssues(),
      hide,
      completed: bucket.status?.category === "done",
      display,
      collapse: { collapsed, toggle, toggleAll },
    });
  return (
    <ContextMenu label={`Group ${bucket.name}`} entries={entries}>
      <GroupDrop aria-label={bucket.name} onDropIssues={onDropIssues} data-list-group={bucket.name} data-list-group-id={bucket.id} className="group/header sticky top-0 z-[2] mb-0.5 bg-panel">
        <div className={GROUP_BAND} style={groupBand(bucket)}>
        <button
          aria-label={`${collapsed ? "Expand" : "Collapse"} ${bucket.name}`}
          aria-expanded={!collapsed}
          onClick={(e) => collapseClick(e, toggle, toggleAll)}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-left"
        >
          {/* The tooltip sits on the chevron only. */}
          <span title={collapseTip(collapsed)} className="flex">
            <Disclosure open={!collapsed} />
          </span>
          <span className="flex min-w-0 items-center gap-1.5">
            {bucket.status ? <StatusIcon status={bucket.status} /> : (display.columns === "milestone" || display.columns === "sprint") && <GroupIcon bucket={bucket} by={display.columns} />}
            <span className="truncate">{bucket.name}</span>
          </span>
          <span>{count}</span>
          {milestone && <MilestoneSummaryText summary={milestone} />}
          {sprintMeta}
        </button>
        {sprintActions && (
          <span className="flex items-center gap-1 opacity-0 group-hover/header:opacity-100 focus-within:opacity-100" data-group-actions>
            {sprintActions}
          </span>
        )}
        <IconButton label={`New issue in ${bucket.name}`} variant="muted" size="small" onClick={create}>
          <Icon name="plus" />
        </IconButton>
        </div>
      </GroupDrop>
    </ContextMenu>
  );
}

/** A group's band: 36px, on its status's tint, or a neutral one for a group without a status. */
const GROUP_BAND = "flex h-9 items-center gap-2.5 rounded-md bg-(--band-fill) px-2 text-[12px] font-medium text-(--band-text)";
function groupBand({ status }: Pick<GroupMeta, "status">): CSSProperties {
  const { fill, text } = status ? statusTint(status) : { fill: "var(--neutral-tint)", text: "var(--fg)" };
  return { "--band-fill": fill, "--band-text": text } as CSSProperties;
}

const headerOf = (scroller: HTMLElement, group: string) => scroller.querySelector(`[data-list-group-id="${CSS.escape(group)}"]`);

/**
 * The headers of the status groups still below the list, pinned under it (sticky can't: a header is held inside its own section). A
 * click scrolls to the group and opens it; its + creates an issue there. It repeats headers the list has, so it is a nav of its own
 * and no part of the j/k focus chain.
 *
 * A group is in it while its real header is cut off by the scroller's bottom edge. The strip shortens the scroller by a header each,
 * so a header joins 40px further down than it leaves: neither move can undo itself, and no header is ever hidden behind the strip.
 */
function GroupsBelow({
  scroller,
  groups,
  collapsed,
  actions,
}: {
  scroller: RefObject<HTMLDivElement | null>;
  groups: readonly Bucket[];
  collapsed: readonly string[];
  actions: BoardActions;
}) {
  const [below, setBelow] = useState<ReadonlySet<string>>(NO_GROUPS);
  const ids = groups.map((g) => g.id).join("\0");
  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        // A hidden board has no size to measure: it keeps the strip it had.
        if (!root.clientHeight) return;
        setBelow((was) => {
          const next = new Set(was);
          for (const { target, boundingClientRect, rootBounds } of entries) {
            const id = (target as HTMLElement).dataset.listGroupId!;
            if (rootBounds && boundingClientRect.bottom > rootBounds.bottom) next.add(id);
            else next.delete(id);
          }
          return next;
        });
      },
      // Everything above the bottom edge counts as in view, so a jump past a header is seen as well as a scroll over it.
      { root, rootMargin: "1000000px 0px 0px", threshold: [0, 1] },
    );
    for (const id of ids.split("\0")) {
      const node = headerOf(root, id);
      if (node) observer.observe(node);
    }
    return () => observer.disconnect();
  }, [scroller, ids]);
  const shown = groups.filter((g) => below.has(g.id));
  if (!shown.length) return null;
  const go = (id: string) => {
    if (collapsed.includes(id)) actions.collapse(id);
    // Once the opened rows have given the list the height to scroll by.
    requestAnimationFrame(() => {
      const root = scroller.current;
      const section = root && headerOf(root, id)?.closest("section");
      if (section) root.scrollTop += section.getBoundingClientRect().top - root.getBoundingClientRect().top;
    });
  };
  return (
    <nav aria-label="Groups further down" className="flex shrink-0 flex-col gap-1 border-t border-frame bg-panel px-2.5 pt-2 pb-2.5">
      {shown.map((group) => (
        <div key={group.id} className={GROUP_BAND} style={groupBand(group)}>
          <button
            type="button"
            aria-label={`Go to ${group.name}, ${group.issues.length} ${group.issues.length === 1 ? "issue" : "issues"}`}
            onClick={() => go(group.id)}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md text-left"
          >
            <Disclosure open={false} />
            <span className="flex min-w-0 items-center gap-1.5">
              {group.status && <StatusIcon status={group.status} />}
              <span className="truncate">{group.name}</span>
            </span>
            <span>{group.issues.length}</span>
          </button>
          <IconButton label={`Create issue in ${group.name}`} variant="muted" size="small" onClick={() => actions.create(group.id)}>
            <Icon name="plus" />
          </IconButton>
        </div>
      ))}
    </nav>
  );
}

/** The disclosure triangle, pointing right when closed and down when open. */
function Disclosure({ open, size = 16 }: { open: boolean; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden
      className={`shrink-0 text-fg-3 transition-transform ${open ? "rotate-90" : ""}`}>
      <path d="M6.75194 10.6239C6.41861 10.8183 6 10.5779 6 10.192V5.80802C6 5.42212 6.41861 5.18169 6.75194 5.37613L10.5096 7.56811C10.8404 7.76105 10.8404 8.23895 10.5096 8.43189L6.75194 10.6239Z" />
    </svg>
  );
}

function BacklogSprintActions({ board, id }: { board: Board; id: string }) {
  const sprint = board.sprints?.find((sprint) => String(sprint.id) === id);
  if (!sprint) return null;
  const next = board.sprints?.find(({ state }) => state === "future");
  return (
    <>
      {next?.id === sprint.id && <StartSprint board={board} sprint={sprint} />}
      <SprintActions board={board} sprint={sprint} />
    </>
  );
}

function BacklogSprintMeta({ board, id, issues }: { board: Board; id: string; issues: Issue[] }) {
  const clock = useStore((s) => s.clock);
  const sprint = board.sprints?.find((sprint) => String(sprint.id) === id);
  if (!sprint) return null;
  const points = issues.reduce((sum, issue) => sum + (boardEstimate(issue, board) ?? 0), 0);
  return (
    <span className="flex min-w-0 items-center gap-3 text-fg-3">
      <SprintRange sprint={sprint} now={clock} />
      {board.estimation && <span>{points} {board.estimation.name.toLowerCase()}</span>}
      {sprint.goal && <span className="truncate" title={sprint.goal}>{sprint.goal}</span>}
    </span>
  );
}

const issueKey = (issue: Issue) => issue.key;
const identityKey = (key: string) => key;
/** A row's or card's accessible name, read from the store per row so an SSE edit never re-renders its column. */
const issueKeyText = (key: string) => {
  const summary = get().issues.get(key)?.summary;
  return summary ? `${key} ${summary}` : key;
};
const listRowText = (row: KeyedListRow) => issueKeyText(row.key);

const IssueList = memo(function IssueList({
  label,
  col,
  lane,
  issueKeys: sectionKeys,
  rows,
  display,
  selected,
  shown,
  actions,
}: {
  label: string;
  col: GroupMeta;
  lane: GroupMeta;
  /** The section's own issue keys; `rows` may add nested children shown from other groups. */
  issueKeys: readonly string[];
  rows: readonly KeyedListRow[];
  display: Display;
  selected: string | null;
  shown: boolean | number;
  actions: BoardActions;
}) {
  // A group's "Select all" shows on its rows as the selection does.
  const columnSelection = useStore((s) => (s.columnSelection.size ? s.columnSelection : EMPTY_SELECTION));
  const drop = useMemo<ListDrop>(() => ({
    type: ISSUE_DRAG,
    onDrop(keys, before) {
      // A nested child shown from another group cannot anchor this group's Jira rank.
      const members = new Set(sectionKeys);
      const cell = rows.map(row => row.key).filter(key => members.has(key));
      const at = rows.findIndex(row => row.key === before);
      const anchor = at < 0 ? undefined : rows.slice(at).find(row => members.has(row.key))?.key;
      actions.drop(col.id, lane.id, cell, keys, anchor);
    },
    clearSelection: clearColumnSelection,
    link: issueKeyURL,
    renderPreview: keys => {
      const first = get().issues.get(keys[0]!);
      return first && (
        <div className="max-w-lg truncate rounded-md bg-card-hover px-3 py-2 shadow-(--menu-shadow)">
          {first.key} {first.summary}{keys.length > 1 && ` (+${keys.length - 1})`}
        </div>
      );
    },
  }), [sectionKeys, rows, col, lane, actions]);
  const repeats = useMemo(() => new Set(rows.flatMap((row) => (row.repeat ? row.key : []))), [rows]);
  const row = useCallback(
    ({ key, depth, nesting, last }: KeyedListRow) => (
      <IssueRow issueKey={key} display={display} depth={depth} nesting={nesting} last={last} toggle={actions.toggleParent} />
    ),
    [display, actions],
  );
  return (
    <VirtualGridList aria-label={label} items={rows} itemKey={keyedRowKey} itemText={listRowText} subscribeText={subscribe}
      selected={selected} selectedKeys={columnSelection} estimate={36} repeats={repeats} drop={drop} onRowKeyDown={issueKeys} shown={shown}>
      {row}
    </VirtualGridList>
  );
});

/** A board column's header: its ⋯ and a right-click on it open the same menu (Linear's `qu`, its info area wrapped by `Gd`). */
const ColumnHeading = memo(function ColumnHeading({
  bucket,
  count,
  display,
  milestone,
  actions,
}: {
  bucket: GroupMeta;
  count: number;
  display: Display;
  milestone?: MilestoneSummary;
  actions: BoardActions;
}) {
  const hide = () => actions.hide(bucket.id);
  const entries = () =>
    groupMenuEntries({ unit: "column", issues: actions.bucketIssues(bucket.id), hide, completed: bucket.status?.category === "done", display });
  return (
    <ContextMenu label={`Column ${bucket.name}`} entries={entries}>
      <h2 className="board-column-heading flex h-[46px] shrink-0 items-center gap-2 pr-2 pl-3 text-[13px]">
        {display.columns === "status" && bucket.status ? (
          <StatusLozenge status={bucket.status} name={bucket.name} />
        ) : (
          <>
            <GroupIcon bucket={bucket} by={display.columns} />
            <Text variant="smallPlus" color="title" wrap="truncate">
              {bucket.name}
            </Text>
          </>
        )}
        <Text variant="smallPlus" color="muted">
          {count}
        </Text>
        {milestone && <MilestoneSummaryText summary={milestone} />}
        <GroupMenu name={bucket.name} entries={entries} />
        <IconButton label={`New issue in ${bucket.name}`} variant="muted" size="small" onClick={() => actions.create(bucket.id)} className="-ml-1.5">
          <Icon name="plus" />
        </IconButton>
      </h2>
    </ContextMenu>
  );
});

/** Where every board card can be dragged to: any column or swimlane cell of the board. */
const ISSUE_DRAG = "application/x-lira-issue";

/** Linear's `clearSelection`: the board's multi-selection (a column's "Select all") goes. */
const clearColumnSelection = () => {
  if (get().columnSelection.size > 0) set({ columnSelection: EMPTY_SELECTION });
};

/** `header={false}` in swimlanes: Linear shows one sticky header row above all lanes. Memoised, so j/k and single-card
 *  in-place updates re-render only the columns whose key list or selection actually changed. */
const ColumnView = memo(function ColumnView({
  bucket,
  lane,
  label,
  issueKeys: keys,
  repeated,
  selected,
  display,
  milestone,
  scroll,
  shown,
  actions,
  header = true,
}: {
  bucket: GroupMeta;
  /** The swimlane the cards are in; the one lane of every visible issue without swimlanes. */
  lane: GroupMeta;
  milestone?: MilestoneSummary;
  /** The cards' list name: the column, and the lane in swimlanes. */
  label: string;
  issueKeys: readonly string[];
  /** The keys among them that an earlier column or lane already shows, space-separated: the selection and focus stay there. */
  repeated: string;
  selected: string | null;
  display: Display;
  /** The column scrolls on its own (no swimlanes); Back restores it under this id. */
  scroll?: string;
  /** The board shows: the list measures its window again as it does (a version number that bumps on false -> true). */
  shown: boolean | number;
  actions: BoardActions;
  header?: boolean;
}) {
  const columnSelection = useStore((s) => (s.columnSelection.size ? s.columnSelection : EMPTY_SELECTION));
  const swimlane = display.rows !== "none";
  const drop = useMemo<ListDrop>(() => ({
    type: ISSUE_DRAG,
    // Dropped cards land before `before`, or at the end.
    onDrop: (dropped, before) => actions.drop(bucket.id, swimlane ? lane.id : undefined, keys, dropped, before),
    renderPreview: (dropped) => <CardPreview issues={dropped.flatMap((key) => get().issues.get(key) ?? [])} display={display} />,
    clearSelection: clearColumnSelection,
    link: issueKeyURL,
  }), [actions, bucket, lane, swimlane, keys, display]);
  const footer = useMemo(
    () => <AddIssueSlot onClick={() => actions.create(bucket.id, swimlane ? lane.id : undefined)} />,
    [actions, bucket, lane, swimlane],
  );
  const repeats = useMemo(() => new Set(repeated ? repeated.split(" ") : []), [repeated]);
  const card = useCallback((key: string) => <BoardCard issueKey={key} display={display} />, [display]);
  return (
    <section data-board-column={bucket.name} className="board-column flex w-[348px] shrink-0 flex-col">
      {/* Linear drops a card on a column's header or on the gap above its first card, landing it at the top of the column;
          the cards themselves are the list's own targets. */}
      <GroupDrop
        aria-label={`${bucket.name} column`}
        onDropIssues={(dropped) => actions.drop(bucket.id, swimlane ? lane.id : undefined, keys, dropped, keys[0])}
        className="flex min-h-0 flex-1 flex-col"
      >
        {header && (
          <ColumnHeading
            bucket={bucket}
            count={keys.length}
            display={display}
            milestone={milestone}
            actions={actions}
          />
        )}
        <div
          data-scroll-restoration-id={scroll}
          className={`board-column-body flex flex-1 flex-col px-3 pt-1 ${scroll ? "board-column-scroller overflow-y-auto" : ""}`}
        >
          <VirtualGridList
            aria-label={label}
            items={keys}
            itemKey={identityKey}
            itemText={issueKeyText}
            subscribeText={subscribe}
            rowClassName="pb-2"
            selected={selected}
            selectedKeys={columnSelection}
            estimate={124}
            repeats={repeats}
            column={!!scroll}
            drop={drop}
            onRowKeyDown={issueKeys}
            className="flex-1"
            footer={footer}
            shown={shown}
          >
            {card}
          </VirtualGridList>
        </div>
      </GroupDrop>
    </section>
  );
});

/** A column's foot, right after the last card: a full-width 28px button holding only a plus, shown while the pointer is over the
 *  column; every column's is "Add new issue" (board-column.css). */
function AddIssueSlot({ onClick }: { onClick: () => void }) {
  return (
    <div className="board-add-slot">
      <button type="button" aria-label="Add new issue" className="ui-button board-add" onClick={onClick}>
        <Icon name="plus" size={16} />
      </button>
    </div>
  );
}

/** Enter on a focused row or card opens the issue where the list opens issues (its "Open issues in"), as a click does; Space
 *  peeks into it, as the global Space does on the hovered one. */
function issueKeys(key: string, event: KeyboardEvent) {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (get().overlay || get().toolbar || hasOpenLayer()) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  if (event.key === "Enter") {
    startKeyboardAction("open-issue");
    navigate({ selected: key, panel: true });
  } else togglePeek(key);
}

/** What a row and a card share: the clickable surface inside the list's row, with the menu highlight and the pointer behaviour.
 *  The row (VirtualGridList's, named by the issue) carries `data-selected` (the j/k or column selection) and
 *  `data-focus-visible`, which style the surface (`in-data-*`); the surface carries `data-menu` while its right-click menu is
 *  open. The list scrolls the selection into view. */
function IssueTarget({
  issue,
  className,
  style,
  children,
}: {
  issue: Issue;
  className: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  // A right-clicked card is highlighted only while its menu is open, as Linear does; it never becomes the selection.
  const menu = useStore((s) => !!s.overlay && s.target === issue.key);
  // A property control inside (a badge, a status icon, the avatar, a link) and the menu it opens, which renders inside the card,
  // handle their own clicks: Linear's `FI` stops them reaching the card, so the issue does not open.
  const own = (e: SyntheticEvent) =>
    e.currentTarget.contains(e.target as Node) && !(e.target as Element).closest('button, a, [role="dialog"]');
  return (
    <div
      data-menu={menu || undefined}
      // The preload waits for the pointer to rest on the card (Linear's hover intent), so it hears every move too.
      onPointerEnter={(e) => preloadOnHover({ selected: issue.key, panel: true }, { x: e.clientX, y: e.clientY })}
      // Pointer hover tracking & Peek following live in focus-dom.ts; keep hover-intent route preloading here.
      onPointerMove={(e) => {
        preloadOnHover({ selected: issue.key, panel: true }, { x: e.clientX, y: e.clientY });
      }}
      // Leaving a card never closes the peek: Linear skips its mouse-leave deactivate while a peek is mounted.
      onPointerLeave={() => preloadOnHover(null)}
      // Middle-click opens the issue's page in a new tab, as Linear's row links do; ⌘-click stays the list's.
      onAuxClick={openInNewTabOnMiddleClick(() => appURL(issue))}
      onClick={(e) =>
        own(e) &&
        timed(`open ${issue.key}`, () => {
          clearColumnSelection();
          navigate({ selected: issue.key, panel: true });
        })
      }
      // Linear's row menu: Issue options at the pointer, on this issue, without selecting it.
      onContextMenu={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        e.preventDefault();
        ui.send({
          type: "overlay.open",
          overlay: "options",
          target: issue.key,
          point: { x: e.clientX, y: e.clientY },
        });
      }}
      className={className}
      style={style}
    >
      {children}
    </div>
  );
}

type FieldControl = { issue: Issue; field: IssueField; label: string; title?: string; className?: string; children: ReactNode };

/** One of the issue's properties as a badge that opens that property's menu (the issue detail's PropertyPicker) anchored to it:
 *  Linear's `ZB`. Named "<Field> on <key>"; `title` is its tooltip. */
function FieldBadge({ issue, field, label, title, className, children }: FieldControl) {
  return (
    <Badge.Menu
      aria-label={`${label} on ${issue.key}`}
      title={title}
      className={className}
      menu={PropertyPicker}
      menuProps={{ issue, field }}
    >
      {children}
    </Badge.Menu>
  );
}

/** The card's Project badge: the issue's epic (shared/epics.ts), opening the project picker. Its icon is the epic's Jira type
 *  (the violet Epic TypeDot), not Linear's project glyph: the user's choice. */
function ProjectBadge({ issue }: { issue: Issue }) {
  // Only an issue under a Jira parent can name an epic (epicOf): an epic's own card names none, and an issue with no parent is in
  // no epic, so neither subscribes to the store.
  return issue.parent && !isEpic(issue) ? <ResolvedProjectBadge issue={issue} /> : null;
}

function ResolvedProjectBadge({ issue }: { issue: Issue }) {
  const epic = useStore((s) => epicOf(issue, (key) => s.issues.get(key)));
  const name = useStore((s) => (epic ? epicName(epic, (key) => s.issues.get(key)) : undefined));
  // An epic outside the mirror is still an epic: its key came from the parent's level.
  const type = useStore((s) => (epic ? (s.issues.get(epic)?.type ?? "Epic") : undefined));
  // An epic or a sub-issue can't pick its project (epicLocked), so its badge only names it, as the detail pill does.
  const locked = useStore((s) => epicLocked(issue, (key) => s.issues.get(key)));
  // An epic's own card names no epic: it is the epic.
  if (!name || epic === issue.key) return null;
  const content = (
    <>
      <Badge.Icon>
        <TypeDot type={type} />
      </Badge.Icon>
      <Badge.Text>{name}</Badge.Text>
    </>
  );
  return locked ? (
    <Badge data-project-badge title={`${name}: ${locked}`}>{content}</Badge>
  ) : (
    <FieldBadge issue={issue} field="project" label="Epic" title={name}>
      {content}
    </FieldBadge>
  );
}

/** A bare property icon (status, priority leading a row, the assignee's avatar) that opens its menu: Linear's brightening trigger. */
function FieldIcon({ issue, field, label, title, className, children }: FieldControl) {
  return (
    <IconMenuButton
      aria-label={`${label} on ${issue.key}`}
      title={title}
      className={className}
      menu={PropertyPicker}
      menuProps={{ issue, field }}
    >
      {children}
    </IconMenuButton>
  );
}

/** The issue's labels, Linear's `LabelsBadges`: up to `max` inline; past that `max - 1` and one "+N labels" badge for the rest,
 *  with the first hidden label's dot. Each opens the label menu, which Linear places left of the badge (`horizontal-left`). */
function IssueLabels({ issue, max }: { issue: Issue; max: number }) {
  const inline = issue.labels.length > max ? issue.labels.slice(0, max - 1) : issue.labels;
  const hidden = issue.labels.slice(inline.length);
  return (
    <>
      {inline.map((l) => (
        <FieldBadge key={l} issue={issue} field="labels" label="Labels" title={l}>
          <Badge.Icon>
            <LabelDot name={l} />
          </Badge.Icon>
          <Badge.Text>{l}</Badge.Text>
        </FieldBadge>
      ))}
      {hidden.length > 0 && (
        <FieldBadge issue={issue} field="labels" label="Labels" title={hidden.join(", ")}>
          <Badge.Icon>
            <LabelDot name={hidden[0]!} />
          </Badge.Icon>
          <Badge.Text>
            {inline.length ? "+" : ""}
            {hidden.length} {hidden.length === 1 ? "label" : "labels"}
          </Badge.Text>
        </FieldBadge>
      )}
    </>
  );
}

/** A milestone badge: the fix version's name, with its release date in the tooltip once Jira lists it. */
function MilestoneBadge({ issue, milestone }: { issue: Issue; milestone: { id: string; name: string } }) {
  const version = useStore((s) => versionById(s.options, milestone.id)),
    release = version?.releaseDate;
  const when = release ? ` · ${version.released ? "Released" : "Release date"} ${shortDate(release)}` : "";
  return (
    <FieldBadge issue={issue} field="milestone" label="Milestone" title={`Jira fix version: ${milestone.name}${when}`}>
      <Badge.Icon>
        <Icon name="milestone" />
      </Badge.Icon>
      <Badge.Text>{milestone.name}</Badge.Text>
    </FieldBadge>
  );
}

/** The display's property badges besides the labels: a card draws them after its labels, a row before them. The type is not one of
 *  them: a card has it as its footer's icon, a row before its title. */
function IssueProperties({ issue, display: d }: { issue: Issue; display: Display }) {
  const show = (p: Property) => d.properties.includes(p);
  // Only a shown time-in-status badge ticks with the clock.
  const clock = useStore((s) => (show("statusAge") && issue.statusSince ? s.clock : 0));
  const board = use(CardBoard);
  const sprint = show("sprint") ? issueSprint(issue, board?.sprints) : undefined;
  const points = board?.sprints ? boardEstimate(issue, board) : undefined;
  return (
    <>
      {show("statusAge") && issue.statusSince && (
        <FieldBadge issue={issue} field="status" label="Time in status" title={`In current status since ${fullTime(issue.statusSince)}`}>
          <Badge.Icon>
            <Icon name="clock" />
          </Badge.Icon>
          {/* oxlint-disable-next-line react/purity -- the elapsed time is read at render; `clock` re-renders it each minute. */}
          <Badge.Text>{statusDuration(issue.statusSince, Math.max(clock, Date.now()))}</Badge.Text>
        </FieldBadge>
      )}
      {show("due") && issue.due && (
        <FieldBadge issue={issue} field="due" label="Due date" title={`Due ${fullTime(`${issue.due}T00:00:00`)}`}>
          <Badge.Icon>
            <DueIcon due={issue.due} resolved={issue.resolved} />
          </Badge.Icon>
          <Badge.Text>{shortDate(issue.due, undefined, true)}</Badge.Text>
        </FieldBadge>
      )}
      {show("project") && <ProjectBadge issue={issue} />}
      {show("milestone") &&
        issue.milestones?.map((v) => <MilestoneBadge key={v.id} issue={issue} milestone={v} />)}
      {sprint && <Badge><Badge.Text>{sprint.name}</Badge.Text></Badge>}
      {points !== undefined && <Badge title={`${points} ${board?.estimation?.name.toLowerCase()}`}><Badge.Icon><Icon name="estimate" /></Badge.Icon><Badge.Text>{points}</Badge.Text></Badge>}
      {show("pullRequests") && hasPullRequests(issue) && <PullRequestBadge issue={issue} layout={d.layout} />}
      {show("links") && <LinkBadges issue={issue} />}
    </>
  );
}

/** Created and updated dates on a card: plain badges with the full time as their tooltip. */
function IssueDates({ issue, display: d }: { issue: Issue; display: Display }) {
  return (
    <>
      {d.properties.includes("created") && issue.created && (
        <Badge variant="plain" title={`Created ${fullTime(issue.created)}`}>
          <Badge.Text>
            Created {shortDate(issue.created)}
            {/* The Creator display property names the issue's creator on the Created badge, rather than adding a badge of its own. */}
            {d.properties.includes("creator") && issue.creator ? ` by ${issue.creator.name}` : ""}
          </Badge.Text>
        </Badge>
      )}
      {d.properties.includes("updated") && (
        <Badge variant="plain" title={`Updated ${fullTime(issue.updated)}`}>
          <Badge.Text>Updated {shortDate(issue.updated)}</Badge.Text>
        </Badge>
      )}
    </>
  );
}

/** A date at the end of a list row: 42px, right-aligned, so the columns before it line up in every row; its tooltip says which date
 *  it is. */
const RowDate = ({ label, at }: { label: string; at: string | undefined }) => (
  <span title={at && `${label} ${fullTime(at)}`} className="w-[42px] shrink-0 text-right text-[12px] whitespace-nowrap text-fg-3">
    {at && compactDate(at)}
  </span>
);

/** The status icon before the title, opening the status menu. */
function IssueStatus({ issue, className }: { issue: Issue; className?: string }) {
  const status = statusOf(issue);
  if (!status) return null;
  return (
    <FieldIcon issue={issue} field="status" label="Status" title={status.name} className={className}>
      <StatusIcon status={status} />
    </FieldIcon>
  );
}

/** The priority's icon, opening the priority menu. */
function IssuePriority({ issue }: { issue: Issue }) {
  return (
    <FieldIcon issue={issue} field="priority" label="Priority" title={issue.priority ? priorityLabel(issue.priority) : "No priority"} className="text-fg-3">
      <PriorityIcon name={issue.priority} />
    </FieldIcon>
  );
}

/** The issue type's icon, opening the type menu; its tooltip names the type. */
function IssueType({ issue }: { issue: Issue }) {
  return (
    <FieldIcon issue={issue} field="type" label="Type" title={issue.type}>
      <TypeDot type={issue.type} />
    </FieldIcon>
  );
}

/** The assignee's avatar, opening the assignee menu. */
function IssueAssignee({ issue, size }: { issue: Issue; size: number }) {
  return (
    <FieldIcon issue={issue} field="assignee" label="Assignee">
      <Avatar user={issue.assignee} size={size} />
    </FieldIcon>
  );
}

/** A list row, 36px tall: caret slot, priority, key, status, title, then the other badges, the labels, the assignee and the dates. What
 *  comes after the title is as wide in every row, so labels start at the same x. A nested row moves 24px in per level, with a line down
 *  from each parent's caret. The separator is drawn inside the row, from the priority icon to 8px before its end; so is the keyboard
 *  ring (outline-offset −1px), which the next row would cover. */
const IssueRow = memo(function IssueRow({
  issueKey: key,
  display: d,
  depth,
  nesting,
  last,
  toggle,
}: Omit<KeyedListRow, "key" | "repeat"> & {
  issueKey: string;
  display: Display;
  toggle: (key: string) => void;
}) {
  const issue = useCardIssue(key);
  if (!issue) return null;
  const show = (p: Property) => d.properties.includes(p);
  const nested = depth > 0;
  return (
      <IssueTarget
        issue={issue}
        className="relative flex h-9 cursor-default items-center gap-2.5 rounded-md px-2 text-[13px] -outline-offset-1 hover:bg-(--row-hover) data-menu:bg-(--row-hover) in-data-selected:bg-selected in-data-dragging:bg-(--row-hover) in-data-focus-visible:outline-1 in-data-focus-visible:outline-accent in-data-focus-visible:outline-solid"
        style={nested ? { paddingLeft: 8 + depth * ROW_INDENT } : undefined}
      >
        {nested && <span aria-hidden className="list-row-guide" style={{ width: depth * ROW_INDENT }} />}
        {!last && <span aria-hidden className="absolute right-2 bottom-0 h-px bg-row-line" style={{ left: 34 + depth * ROW_INDENT }} />}
        {nesting ? (
          <button
            type="button"
            aria-label={`${nesting === "open" ? "Collapse" : "Expand"} sub-issues of ${key}`}
            aria-expanded={nesting === "open"}
            // A press leaves focus, and so the selection, where it was: closing then knows whether the selected row goes with it.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggle(key)}
            className="relative size-4 shrink-0 rounded-[4px] before:absolute before:-inset-x-1 before:-inset-y-2.5 hover:bg-neutral-tint"
          >
            <Disclosure open={nesting === "open"} />
          </button>
        ) : (
          <span className="size-4 shrink-0" />
        )}
        {show("priority") && <IssuePriority issue={issue} />}
        {show("id") && (
          <EntityIdentifier className={`min-w-16 shrink-0 text-fg-3 ${nested ? "font-normal" : "font-medium"}`}>{issue.key}</EntityIdentifier>
        )}
        {/* A nested row can be in another status than its group, so it always shows its own. */}
        {show("status") && (nested || d.columns !== "status") && <IssueStatus issue={issue} />}
        <span className="flex min-w-32 flex-1 items-center gap-2 overflow-hidden">
          {/* A plain task needs no type icon, nor does a sub-task under its parent: the nesting says it. */}
          {show("type") && issue.type && !(nested ? /^(task|sub-?task)$/i : /^task$/i).test(issue.type) && <IssueType issue={issue} />}
          <span className={`truncate ${nested ? "font-normal text-fg-2" : "font-medium"}`}>{issue.summary}</span>
          <SubIssueBadge issue={issue} layout="list" />
        </span>
        <span className="flex max-w-[40%] shrink-0 items-center gap-1 overflow-hidden empty:hidden @max-[720px]/list:hidden">
          <IssueProperties issue={issue} display={d} />
          {show("created") && show("creator") && issue.creator && (
            <Badge title={`Created by ${issue.creator.name}`}>
              <Badge.Icon>
                <Avatar user={issue.creator} size={14} title={null} />
              </Badge.Icon>
              <Badge.Text>{issue.creator.name}</Badge.Text>
            </Badge>
          )}
        </span>
        {show("labels") && (
          <span data-row-labels className="flex w-[170px] shrink-0 items-center gap-1 overflow-hidden @max-[720px]/list:hidden">
            <IssueLabels issue={issue} max={2} />
          </span>
        )}
        {show("assignee") && <IssueAssignee issue={issue} size={18} />}
        {show("created") && <RowDate label="Created" at={issue.created} />}
        {show("updated") && <RowDate label="Updated" at={issue.updated} />}
      </IssueTarget>
  );
});
/** How far a nested row moves in per level: its caret slot and the gap after it, so a child's content starts under its parent's. */
const ROW_INDENT = 24;

/**
 * A board card: title, badges and footer, 10px apart. Hovered or with a property menu open it takes the hover fill; selected it keeps
 * its border and wears the selection's tint over its own fill; keyboard-focused it draws a 1px accent outline 1px inside its edge, so
 * no ancestor's overflow can clip it.
 */
const BoardCard = memo(function BoardCard({ issueKey: key, display }: { issueKey: string; display: Display }) {
  const issue = useCardIssue(key);
  if (!issue) return null;
  return (
    <IssueTarget
      issue={issue}
      className="relative flex cursor-default flex-col gap-2.5 rounded-lg bg-card p-3 shadow-(--card-shadow) -outline-offset-1 hover:bg-card-hover has-[[aria-expanded=true]]:bg-card-hover data-menu:bg-card-hover in-data-selected:bg-card in-data-selected:bg-[linear-gradient(var(--selected),var(--selected))] in-data-focus-visible:outline-1 in-data-focus-visible:outline-accent in-data-focus-visible:outline-solid"
    >
      <CardContent issue={issue} display={display} />
    </IssueTarget>
  );
});

/** What a board card shows: the title, then the labels, other properties and sub-issue progress, then a footer with the type, key and
 *  dates, and the priority and assignee at its end. The status shows before the title unless the columns already say it. */
function CardContent({ issue, display: d }: { issue: Issue; display: Display }) {
  const show = (p: Property) => d.properties.includes(p);
  const type = show("type") && !!issue.type, dates = show("updated") || (show("created") && !!issue.created);
  const end = show("priority") || show("assignee");
  return (
    <>
      <div className="flex items-start gap-1.5">
        {show("status") && d.columns !== "status" && <IssueStatus issue={issue} className="mt-px" />}
        <span className="line-clamp-2 text-[13px] leading-4 font-medium [overflow-wrap:anywhere]">{issue.summary}</span>
      </div>
      {/* data-badges: the badge row; the label menu opens left of a label badge here (`horizontal-left`). */}
      <div data-badges className="flex flex-wrap items-center gap-1 empty:hidden in-data-selected:[--card-fg-3:var(--fg-2)]">
        {show("labels") && <IssueLabels issue={issue} max={5} />}
        <IssueProperties issue={issue} display={d} />
        <SubIssueBadge issue={issue} layout="board" />
      </div>
      {(type || show("id") || dates || end) && (
        <div className="flex h-6 items-center gap-2">
          {type && <IssueType issue={issue} />}
          {show("id") && <EntityIdentifier className="shrink-0 text-[12px] font-medium text-fg-2">{issue.key}</EntityIdentifier>}
          {dates && (
            <span className="flex min-w-0 items-center gap-2 overflow-hidden">
              <IssueDates issue={issue} display={d} />
            </span>
          )}
          {end && (
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {show("priority") && <IssuePriority issue={issue} />}
              {show("assignee") && <IssueAssignee issue={issue} size={20} />}
            </span>
          )}
        </div>
      )}
    </>
  );
}

/**
 * The card under the pointer while dragging: the card at the column's width (324px), on the opaque hover fill with the popup shadow.
 * Several cards show their count over the first. A native drag image, so the browser draws it translucent.
 */
function CardPreview({ issues, display }: { issues: Issue[]; display: Display }) {
  const [first] = issues;
  if (!first) return null;
  return (
    <div data-drag-preview className="relative w-[326px] p-px pb-2">
      <div className="relative flex flex-col gap-2.5 rounded-lg bg-card-hover p-3 shadow-(--card-shadow)">
        <CardContent issue={first} display={display} />
      </div>
      {issues.length > 1 && (
        <span className="absolute -top-1 -right-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-[11px] font-medium text-white">
          {issues.length}
        </span>
      )}
    </div>
  );
}
