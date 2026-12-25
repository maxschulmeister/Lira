import { compareText } from "@lira/shared/compare";
import { DocumentGlyph } from "../issue/document-glyph";
import { EntityIdentifier } from "../../components/entity-identifier";
import { type Issue } from "@lira/shared/issue-model";
import { useActiveView, useOverlayFilters, createViewDraft, editViewDraft, duplicateViewDraft } from "../views/saved-views";
import { saveOverlayToView, navigate, openIssueByKey, openSavedView, personAt, placeURL, preloadOnHover, ui } from "./app-navigation";
import { openSettings } from "./settings-nav";
import { openViewEditor, ViewDeleteDialog } from "../views/view-editor";
import { canMergeOverlay } from "@lira/shared/saved-view-model";
import { createToolbarView } from "../views/view-toolbar-actions";
import { useCallback, useDeferredValue, useMemo, useRef, useState, useInsertionEffect, useLayoutEffect, type ReactNode } from "react";
import { Collection } from "react-aria-components";
import { finishKeyboardAction } from "../../lib/keyboard-timing";
import { navigationChoices, type NavigationChoice } from "./quick-navigation";
import { ActionLabel, ActionMenu, hoistedChildren, type ActionEntry } from "../../components/action-menu";
import { Icon, StatusIcon, TypeDot, type IconName } from "../../components/icons";
import { get, set, timed, useStore, statusOf, issueBoardId } from "../../state/store";
import { getFocus, resolveIssueKey } from "../../lib/focus-store";
import { Text } from "../../components/text";
import { currentKey } from "../../state/browser-outbox";
import { toggleFavorite } from "./favorites";
import { peopleOf } from "@lira/shared/people";
import { filterCount, type Display } from "@lira/shared/view-model";
import { boardHasEstimates, useViewSettings, setDisplay } from "../views/view-settings";
import {
  GROUPING_ACTION,
  ORDERING_ACTION,
  groupingChoices,
  hoistedViewChoices,
  orderingChoices,
} from "../views/view-choices";
import { MenuSurface } from "../../components/menu-surface";
import { Menu } from "../../components/menu";
import {
  COMMAND_MENU_WIDTH,
  CommandMenuPage,
  CommandMenuTitle,
  CommandTarget,
  issueTitle,
  PrefixedTitle,
} from "../../components/command-menu";
import { facets as inboxFacets, targetRows as targetNotifications } from "../inbox/inbox";
import { notificationTitle } from "@lira/shared/inbox-label";
import type { InboxItem } from "@lira/shared/inbox-model";
import { openIssueDialog, PropertyPicker, type IssueField } from "../issue/personal-controls";
import { ReminderPicker } from "../reminders/reminders";
import { Avatar } from "../../components/avatar";
import { actionScore, MIN_APPLICABILITY, type ScoredAction } from "../../lib/fuzzy-score";
import { issueMenuEntries, issuePropertyEntries } from "../issue/issue-menu";
import { workOnIssueEntry } from "../issue/coding-tools";
import { COMMAND_KEYWORDS, VIEW_COMMAND_KEYWORDS } from "./command-keywords";
import { COMMAND_ALT_NAMES, paletteName } from "./command-names";
import {
  distinctJiraHits,
  matchDocuments,
  matchesSearchFilters,
  matchIssues,
  SEARCH_ORDERINGS,
  type DocumentMatch,
  type SearchFilter,
  type SearchOrdering,
} from "./issue-search";
import { useStoredState } from "../../state/stored-state";
import { SelectRow } from "../../components/display-options";
import { recentIssues, recentSearches, recordSearch, resolveRecents } from "./recents";
import { hotkeyOf, runShortcut, shortcutApplies, shortcuts } from "./shortcuts";
import { isMac, type Keys } from "../../components/keycap";
import { appURL } from "../issue/issue-urls";
import { useSmartLinkDetails } from "../../state/smart-link-details";
import { browseURL, opensNewTab, pastedIssue, pastedRow, type PastedIssue } from "./pasted-issue";
import { openTab } from "./jira-trips";
import type { SmartLinkDetails } from "@lira/shared/smart-link";
import { IssuePeek } from "../issue/issue-peek";
import { copyIssue, copyNames } from "../issue/issue-copy";
import { useJiraSearch } from "./jira-search";
import { useFtsSearch } from "./fts-search";
import { useSearchText } from "../../state/server-data";
import { SearchFilterBar } from "./search-filter-bar";
import {
  groupPriority,
  LISTED_BY_VIEW_GROUP,
  orderGroups,
  paletteGroupOf,
  TARGET_PRIORITY,
  VIEW_PRIORITY,
  type PaletteGroup,
} from "./palette-groups";

/** `keys`: the hotkey that does the same thing, drawn after the name. `id` keys the row when names repeat (its value keeps the name).
 *  It is scored as Linear scores an action (`actionScore`): by its name, `keywords` and, for a hoisted value, its `parents`. */
type Cmd = ScoredAction & {
  id?: string;
  /** The name while ⌥ is held ("Copy issue ID as link"); search and the row's value stay on `name`. */
  altName?: string;
  keys?: Keys;
  icon?: ReactNode;
  detail?: string;
  disabled?: boolean;
  checked?: boolean;
  run: () => void;
};

/** One command row (Linear's command-menu Item, Fgn): icon, name, shortcut; ⌘K's commands and every nested page's choices. A value
 *  hoisted from a parent leads with its breadcrumb ("Change status › In Progress", Linear's M4e) and checks the current value. */
function CommandRow({ cmd: c }: { cmd: Cmd }) {
  return (
    <Menu.Item
      value={rowValue(c)}
      disabled={c.disabled}
      onSelect={c.run}
      icon={c.icon}
      checked={c.checked}
      shortcut={c.keys?.length ? c.keys : undefined}
    >
      <CommandLabel cmd={c} />
      {/* Linear's row detail (M4e `L4e`): small, labelFaint, 4px after the name, truncated. */}
      {c.detail && (
        <Text as="span" variant="small" color="faint" wrap="truncate" className="ml-1 grow">
          {c.detail}
        </Text>
      )}
    </Menu.Item>
  );
}
/** A command row's label with its breadcrumb, and its ⌥ name while ⌥ is held. */
export const CommandLabel = ({ cmd }: { cmd: Pick<Cmd, "name" | "parents" | "altName"> }) => (
  <ActionLabel name={rowLabel(cmd)} altName={cmd.altName && rowLabel({ ...cmd, name: cmd.altName })} />
);
const rowLabel = (c: Pick<Cmd, "name" | "parents">) => [...(c.parents ?? []), c.name].join(" › ");
/** A command row's menu value: what a page returns the highlight to when Backspace leaves it. */
const rowValue = (c: Cmd) => `cmd:${c.id ? `${c.id} ` : ""}${rowLabel(c)}`;

/** Each command's icon, as Linear's actions carry one; a group's own image (Help's Book: mO.defaultImage) otherwise. */
const COMMAND_ICONS: Record<string, IconName> = {
  "check-updates": "download",
  new: "plus",
  "new-full": "plus",
  search: "search",
  find: "search",
  undo: "undo",
  redo: "redo",
  "inbox-undo": "undo",
  back: "arrow-left",
  sidebar: "side",
  "customize-sidebar": "side",
  preferences: "user",
  details: "side",
  display: "display",
  layout: "display",
  "collapse-all": "display",
  // Linear's grouping image (useGroupingMenu `u`: three stacked bars) and ordering image (useOrderingMenu `m`: arrows up and down).
  grouping: "list",
  ordering: "sort-desc",
  "copy-page": "link",
  "pull-request": "branch",
  "dismiss-toast": "close",
  "toast-open": "external",
  "open-issue": "external",
  "open-document": "file",
  "open-user": "user",
  mine: "user",
  inbox: "inbox",
  active: "board",
  backlog: "board",
  all: "board",
  "team-open": "board",
  "board-add": "plus",
  "favorite-open": "star",
  "view-open": "view",
  "last-viewed": "clock",
  help: "help",
  shortcuts: "keyboard",
  filter: "filter",
  "filter-clear": "filter",
  "filter-last": "filter",
  "view-create": "plus",
  "view-save": "view",
  "view-favorite": "star",
  "document-rename": "pencil",
  "document-favorite": "star",
  "document-subscribers": "bell",
  "document-remind": "clock",
  "document-authors": "user",
  "document-copy-url": "link",
  "document-copy-title": "copy",
  "document-copy-link": "link",
  "document-copy-markdown": "copy",
};
const GROUP_ICONS: Record<PaletteGroup, IconName> = {
  Document: "file",
  Notifications: "inbox",
  Issues: "plus",
  Views: "view",
  Filter: "filter",
  Navigation: "arrow-left",
  "Display options": "display",
  Miscellaneous: "dots",
  Help: "help",
};
const commandIcon = (id: string, group?: PaletteGroup) => {
  const name = COMMAND_ICONS[id] ?? (group && GROUP_ICONS[group]);
  return name ? <Icon name={name} size={16} /> : undefined;
};
/** Linear's root search: the rows scoring at least 0.24 (DEFAULT_MIN_APPLICABILITY_SCORE), best first, so Enter runs the best one;
 *  ties keep their order. Every row while the query is empty. */
const ranked = (cmds: Cmd[], q: string): (readonly [number, Cmd])[] =>
  q.trim()
    ? cmds
        .map((c) => [actionScore(c, q), c] as const)
        .filter(([score]) => score >= MIN_APPLICABILITY)
        .sort(([a], [b]) => b - a)
    : cmds.map((c) => [0, c] as const);

/** The targeted issue's commands whose values ⌘K lists once enough is typed (Linear's subActionsHoisting on RCn, Odn, Xun, eK,
 *  zBn and Work on issue's K5t), by the registry id that must apply: status, priority and the coding tools from 2 characters,
 *  assignee, labels and the epic (Linear's project) from 3 (each entry's hoistFrom), the epic only once the query says "move",
 *  "add" or "project" (hoistWhen). */
export const HOISTED = [
  ["status", "status"],
  ["priority", "priority"],
  ["assign", "assignee"],
  ["labels", "labels"],
  ["project", "project"],
  ["copy-prompt", "work"],
] as const;
/** The values of each applicable command above, as every root search lists them (`hoistedChildren`: Linear's hoisted score, at
 *  most 10 per command). Picking one writes through the issue's actions, which undo, and closes the palette. */
function hoistedValues(issue: Issue, q: string, applies: (id: string) => boolean): (readonly [number, Cmd])[] {
  if (!q.trim()) return [];
  const entries = { ...issuePropertyEntries(issue, { close, menu: "command" }), work: workOnIssueEntry(issue, close) };
  return HOISTED.flatMap(([id, key]) => {
    const parent = entries[key];
    if (!applies(id)) return [];
    return hoistedChildren(parent, q, { root: true }).map(
      ({ child, path, score }) =>
        [
          score,
          {
            id: `${id}:${[...path, child.name].join(" › ")}`,
            name: child.name,
            parents: path,
            icon: child.image ?? (child.icon && <Icon name={child.icon} size={16} />),
            checked: child.selected,
            run: () => child.run?.(),
          },
        ] as const,
    );
  });
}

/** Linear's nested "Open …" command pages (`nameAsParent`, `searchShortcut.keyword` in startup-root.CnUSfl4j.js): their
 *  chord opens the palette on the page, with the parent's name as the input's chip; ⌫ in the empty input leaves it. */
const PAGES = {
  favorites: { parent: "Favorite", label: "Open favorite", keyword: "f" },
  boards: { parent: "Board", label: "Open board", keyword: "t" },
  views: { parent: "View", label: "Open view", keyword: "v" },
  issues: { parent: "Issue", label: "Open issue", keyword: "i" },
  documents: { parent: "Document", label: "Open document", keyword: "d" },
  users: { parent: "User", label: "Open user", keyword: "u" },
  /** Linear's `?` Help action (`mAt`, search input hidden) when the sidebar's Help button isn't there to anchor its menu. */
  help: { parent: "Help", label: "Help", keyword: undefined },
  /** ⌥⇧G and ⌥⇧O: the command menu on the action's sub-actions, its name as the chip (useGroupingMenu `d`, useOrderingMenu `_`). */
  grouping: { parent: GROUPING_ACTION.parent, label: GROUPING_ACTION.name, keyword: undefined },
  ordering: { parent: ORDERING_ACTION.parent, label: ORDERING_ACTION.name, keyword: undefined },
} as const;
export type PalettePage = keyof typeof PAGES;
export const isPalettePage = (overlay: string | null): overlay is PalettePage => !!overlay && overlay in PAGES;
/** The page a root query's `searchShortcut.keyword` and a space ("t ") focuses search on (BJ-64). */
export const keywordPage = (q: string) =>
  (Object.keys(PAGES) as PalettePage[]).find((page) => PAGES[page].keyword && q === `${PAGES[page].keyword} `);
const close = () => ui.send({ type: "overlay.close" });

function openChoice({ destination: to, favorite }: NavigationChoice) {
  close();
  // Linear's Open favorite links carry `favoriteId` like the sidebar row, so the favorite's row lights, not its board.
  if ("view" in to) return openSavedView(to.view, favorite);
  // ⌘K opens a page afresh (Linear's `resetBreadcrumb: true`).
  navigate({ ...to, favorite: favorite ?? null, trail: null });
}
/** The open board's grouping or ordering choices as rows, the current one checked; picking one writes the board's display as the
 *  Display menu's select does, and closes the menu. */
function viewChoiceRows(kind: "grouping" | "ordering", display: Display): Cmd[] {
  const board = get().board;
  const apply = (patch: Partial<Display>) => timed("display", () => setDisplay(board, patch));
  return (kind === "grouping" ? groupingChoices(display, apply, !!get().boards.find(({ id }) => id === board)?.sprints) : orderingChoices(display, boardHasEstimates(board), apply)).map((choice) => ({
    id: `${kind}:${choice.name}`,
    name: choice.name,
    keywords: choice.keywords,
    checked: choice.selected,
    run: () => (close(), choice.run?.()),
  }));
}
/** A page's rows, unfiltered. */
function usePageRows(page: PalettePage): Cmd[] {
  const board = useStore((s) => s.board);
  const display = useViewSettings(board).display;
  const boards = useStore((s) => s.boards);
  const savedViews = useStore((s) => s.savedViews);
  const favorites = useStore((s) => s.favorites);
  const issues = useStore((s) => s.issues);
  if (page === "issues" || page === "documents") return [];
  if (page === "users")
    return peopleOf(issues.values()).map((u) => ({
      id: u.id,
      name: u.name,
      icon: <Avatar user={u} size={16} />,
      // A user's issues (BJ-77); choosing myself is My issues.
      run: () => (close(), navigate(personAt(u.id))),
    }));
  if (page === "help")
    // Linear's Help menu, kept to the entries Lira has: Keyboard shortcuts and Settings (G S).
    return [
      { name: "Keyboard shortcuts", keys: hotkeyOf("shortcuts"), icon: commandIcon("shortcuts"), run: () => ui.send({ type: "overlay.open", overlay: "shortcuts" }) },
      { name: "Settings", keys: hotkeyOf("preferences"), icon: commandIcon("preferences"), run: () => runShortcut("preferences") },
    ];
  if (page === "grouping" || page === "ordering") return viewChoiceRows(page, display);
  const icon = commandIcon(page === "boards" ? "team-open" : page === "views" ? "view-open" : "favorite-open");
  return navigationChoices(page, { board, boards, savedViews, favorites, issues }).map((choice) => ({
    id: choice.id,
    name: choice.name,
    icon,
    run: () => openChoice(choice),
  }));
}
function PageRows({ page, q, setQ }: { page: PalettePage; q: string; setQ: (q: string) => void }) {
  const rows = ranked(usePageRows(page), q);
  if (page === "issues") return <IssueRows q={q} setQ={setQ} quick />;
  if (page === "documents") return <DocumentResults q={q} />;
  return rows.map(([, c]) => <CommandRow key={c.id ?? c.name} cmd={c} />);
}

/** Linear's Help menu under the sidebar's Help button; the same entries in the palette when that button is hidden. */
export function HelpMenu() {
  const [anchor] = useState(() => {
    const node = document.getElementById("help-menu");
    return node?.getClientRects().length ? node : null;
  });
  const rows = usePageRows("help");
  if (!anchor) return <CommandPalette page="help" />;
  return (
    <ActionMenu
      label="Help"
      anchor={anchor}
      close={close}
      entries={rows.map((c) => ({ name: c.name, shortcut: c.keys, run: c.run }))}
    />
  );
}

/** The palette both search and ⌘K use: Linear's command menu (WK in startup-root.CnUSfl4j.js; sizes VK, spelled out in index.css
 *  `.command-menu`) through the same `MenuSurface command` frame every issue's command menu uses. Centred, 720px, 13vh down,
 *  with no backdrop. One frame for the palette's life: a nested page (CommandMenuPage) renders inside it in place of the body. */
function CommandFrame({ label, children }: { label: string; children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);
  const exiting = useRef<Animation | null>(null);
  const dismiss = () => {
    const frame = content.current?.closest<HTMLElement>(".command-surface");
    if (!frame || matchMedia("(prefers-reduced-motion: reduce)").matches) return close();
    if (exiting.current) return;
    const animation = frame.animate([
      { opacity: 2, transform: "none", offset: 0 },
      { opacity: .541, transform: "scale(.97082)", offset: .25 },
      { opacity: .0783, transform: "scale(.96)", offset: .5 },
      { opacity: .0102, transform: "scale(.96)", offset: .75 },
      { opacity: 0, transform: "scale(.96)", offset: 1 },
    ], { duration: 200, fill: "forwards" });
    exiting.current = animation;
    animation.onfinish = () => {
      animation.cancel();
      close();
    };
  };
  useLayoutEffect(() => {
    finishKeyboardAction("open-palette");
    const node = content.current;
    const frame = node?.closest<HTMLElement>(".command-surface");
    if (!node || !frame) return;
    let height = 0;
    let animateResize = false;
    let animation: Animation | undefined;
    // Wait until initial list hydration settles before locking/animating frame height, so opening ⌘K
    // paints at its natural full height immediately instead of expanding 58px -> 450px top-to-bottom.
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => {
        height = parseFloat(getComputedStyle(node).height);
        frame.style.height = `${height}px`;
        animateResize = true;
      });
    });
    const measure = () => {
      const next = parseFloat(getComputedStyle(node).height);
      if (height === next) return;
      if (!animateResize) {
        height = next;
        return;
      }
      const previous = parseFloat(getComputedStyle(frame).height);
      animation?.cancel();
      frame.style.height = `${next}px`;
      if (height && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        // Live height samples decay by about half every 16ms and settle within 200ms.
        animation = frame.animate(Array.from({ length: 13 }, (_, index) => ({
          height: `${next + (previous - next) * (index === 12 ? 0 : Math.exp(-44 * index / 60))}px`,
          offset: index / 12,
        })), { duration: 200 });
      }
      height = next;
    };
    measure();
    const entrance = matchMedia("(prefers-reduced-motion: reduce)").matches ? undefined : frame.animate([
      { opacity: 0, transform: "scale(.98)", offset: 0 },
      { opacity: .275, transform: "scale(.98275)", offset: .13 },
      { opacity: 1.03, transform: "scale(.9903)", offset: .33 },
      { opacity: 1.613, transform: "scale(.99613)", offset: .53 },
      { opacity: 1.846, transform: "scale(.99846)", offset: .73 },
      { opacity: 2, transform: "none", offset: 1 },
    ], { duration: 250 });
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
      observer.disconnect();
      animation?.cancel();
      entrance?.cancel();
      exiting.current?.cancel();
    };
  }, []);
  return (
    <MenuSurface label={label} close={dismiss} command width={COMMAND_MENU_WIDTH}>
      <div
        ref={content}
        className="command-menu palette"
        // Before the menu runs the pick: whether it opens a new tab.
        onKeyDownCapture={(e) => {
          if (e.key === "Enter") holdNewTab(e);
        }}
        onClickCapture={(e) => { if (e.detail) holdNewTab(e); }}
      >
        {children}
      </div>
    </MenuSurface>
  );
}

type PaletteBodyProps = {
  label: string;
  q: string;
  setQ: (q: string) => void;
  /** The issue the commands act on, drawn as the menu's title chip. */
  /** The targeted model's chip: Linear's promoted group name. */
  title?: { prefix: string; title: string };
  /** A nested page's parent name, before the search. */
  chip?: ReactNode;
  placeholder?: string;
  issuePicker?: boolean;
  /** Backspace in the empty search (Linear's onEmptySearchBackspace, Menu.Back). */
  onBackspace?: () => void;
  /** The row highlighted as the menu mounts: the command a nested page was opened from, when Backspace returns from it. */
  defaultValue?: string;
  /** Controls under the results, outside the menu so their own menus keep their keys. */
  footer?: ReactNode;
  jiraHits?: Issue[];
  children: ReactNode;
};

/** The palette's content: the targeted issue's chip as its title, the 46px search, then the groups. */
function PaletteBody({
  label,
  q,
  setQ,
  title,
  chip,
  placeholder = "Type a command or search…",
  issuePicker = false,
  onBackspace,
  defaultValue,
  footer,
  jiraHits,
  children,
}: PaletteBodyProps) {
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState(false);
  const [peekHeight, setPeekHeight] = useState(0);
  const [nested, setNested] = useState<{ issue: Issue; remote: boolean; point: { x: number; y: number } }>();
  const menu = useRef<HTMLDivElement>(null);
  const remote = selected.startsWith("jira:");
  const remoteKey = remote ? selected.slice(5) : "";
  const hit = jiraHits?.find((issue) => issue.key === remoteKey);
  const site = useStore((s) => s.site);
  const details = useSmartLinkDetails(remote && site && !hit ? browseURL(site, remoteKey) : "", remote && !!site && !hit);
  const local = useStore((s) => s.issues.get(selected));
  const candidate = remote ? hit ?? (details && smartLinkIssue(remoteKey, details)) : local;
  const peek = preview && candidate;
  const chromeHeight = 46 + (title ? 34 : 0);
  const height = peek ? Math.max(PALETTE_HEIGHT, Math.min(PALETTE_PEEK_HEIGHT, peekHeight + chromeHeight)) : PALETTE_HEIGHT;
  const listHeight = height - chromeHeight;
  const measurePeek = useCallback((pane: HTMLElement | null) => {
    const content = pane?.firstElementChild;
    if (!content) return;
    const measure = () => setPeekHeight(parseFloat(getComputedStyle(content).height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);
  const focusedRow = () => menu.current?.querySelector<HTMLElement>(".menu-item[data-focused]");
  const focusInput = () => menu.current?.querySelector("input")?.focus();
  const togglePeek = (open: boolean) => {
    setPreview(open);
    focusInput();
  };
  const moreActions = (issue: Issue) => {
    const rect = focusedRow()?.getBoundingClientRect();
    if (rect) setNested({ issue, remote, point: { x: rect.right - 200, y: rect.top } });
  };
  const body = (
    <>
      {title && <CommandMenuTitle {...title} />}
      <Menu
        ref={menu}
        filter="none"
        search={q}
        onSearchChange={(value) => {
          setPreview(false);
          setQ(value);
        }}
        width="auto"
        defaultValue={defaultValue}
        className="flex min-h-0 flex-col"
        data-issue-picker={issuePicker || undefined}
        onKeyDownCapture={(event) => {
          if (event.nativeEvent.isComposing || nested) return;
          const { key, target } = event;
          if (preview && key === "ArrowLeft") togglePeek(false);
          else if (candidate && key === "Enter" && event.altKey) moreActions(candidate);
          else if (
            candidate && !peek && key === "ArrowRight" &&
            !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
            (!(target instanceof HTMLInputElement) || target.selectionStart === target.value.length)
          ) togglePeek(true);
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
        // The highlighted issue (arrow keys or pointer) loads before it is picked.
        onValueChange={(value) => {
          setSelected(value);
          const issue = get().issues.get(value);
          preloadOnHover(issue ? { board: issueBoardId(issue), selected: issue.key, panel: true } : null);
        }}
      >
        <Menu.Input
          autoFocus
          aria-label={label}
          placeholder={placeholder}
          chip={chip}
          leadingIcon={!chip && issuePicker && (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="8" cy="8" r="6.25" />
            </svg>
          )}
        />
        <div className="palette-results relative flex min-h-0" style={peek ? { minHeight: PALETTE_HEIGHT - chromeHeight } : undefined}>
          <div className="min-w-0 flex-1" style={peek ? { borderRight: "1px solid var(--menu-line)" } : undefined}>
            <Menu.List maxHeight={`${listHeight}px`} rowSize={46}>
              <Menu.Empty>{issuePicker ? <span role="status" className="sr-only">No results found</span> : "No results"}</Menu.Empty>
              {children}
            </Menu.List>
          </div>
          {candidate && (
            <IssuePeek
              ref={measurePeek}
              issue={candidate}
              className="palette-peek w-[415px] max-w-[58%]"
              aria-hidden={!peek}
              inert={!peek}
              data-open={!!peek}
              style={{ maxHeight: listHeight }}
            />
          )}
        </div>
      </Menu>
      {footer && <div className="palette-footer">{footer}</div>}
    </>
  );
  return (
    <>
      {onBackspace ? <Menu.Back onBack={onBackspace}>{body}</Menu.Back> : body}
      {nested && (
        <ActionMenu
          label="More actions"
          point={nested.point}
          close={() => setNested(undefined)}
          entries={paletteIssueActions(nested.issue, nested.remote)}
        />
      )}
    </>
  );
}

/** A palette with one body: search, and ⌘K's "Open …" pages. */
function PaletteFrame(props: PaletteBodyProps) {
  return (
    <CommandFrame label={props.label}>
      <PaletteBody {...props} />
    </CommandFrame>
  );
}
/** Linear's whole command-menu height budget, including input, title and action footer (hgn/vgn/ygn). */
const PALETTE_HEIGHT = 450;
const PALETTE_PEEK_HEIGHT = 600;

/** Whether ⌘ (Ctrl off a Mac) was held for the Enter or click that picks a row, read as the pick runs (Linear's `fu.metaKey`). */
let newTab = false;
const holdNewTab = (event: { metaKey: boolean; ctrlKey: boolean }) => void (newTab = opensNewTab(event, isMac()));
const openNewTab = (url: string) => (close(), openTab(url, "palette-new-tab"));

/** Opens the issue on its board; ⌘↵ or ⌘-click opens its page in a new tab (Linear's `openPage({ newTab: fu.metaKey })`). */
const openIssue = (i: Issue) =>
  newTab
    ? openNewTab(appURL(i))
    : timed(`open ${i.key}`, () => (close(), navigate({ board: issueBoardId(i), selected: i.key, panel: true, trail: null }), ui.send({ type: "query.set", query: "" })));

/** An issue row: status, key, title and assignee; picking it opens the issue on its board. */
function IssueRow({ issue: i, onOpen }: { issue: Issue; onOpen?: () => void }) {
  const s = statusOf(i);
  return (
    <Menu.Item
      value={i.key}
      onSelect={() => (onOpen?.(), openIssue(i))}
      icon={s ? <StatusIcon status={s} /> : <TypeDot type={i.type} />}
      hint={<Avatar user={i.assignee} size={18} />}
    >
      <EntityIdentifier className="palette-issue-key">{i.key}</EntityIdentifier>
      {i.summary}
    </Menu.Item>
  );
}

/** Opens an issue no board holds here (BJ-341), as Linear opens a pasted link to an issue in its workspace in the app;
 *  ⌘ opens its page in a new tab. Both go through the issue's address, whose route keeps the issue or says why it can't
 *  (BJ-354): one path with every other link to an issue. */
const openJiraIssue = (key: string, inNewTab = newTab) =>
  inNewTab
    ? openNewTab(placeURL({ to: "issue", key }))
    : (close(), openIssueByKey(key), ui.send({ type: "query.set", query: "" }));
function paletteIssueActions(issue: Issue, remote: boolean): ActionEntry[] {
  if (remote) {
    const url = browseURL(get().site, issue.key);
    return [
      { name: "Open issue", icon: "external", run: () => openJiraIssue(issue.key, false) },
      {
        name: "Copy",
        icon: "clipboard",
        children: (["ID", "URL", "title", "title as link"] as const).map((kind) => ({
          name: copyNames[kind],
          run: () => {
            close();
            void copyIssue(kind, issue, url);
          },
        })),
      },
    ];
  }
  const closePalette = (entries: ActionEntry[]): ActionEntry[] =>
    entries.map((entry) => ({
      ...entry,
      children: entry.children && closePalette(entry.children),
      run: entry.run && (() => (close(), entry.run?.())),
    }));
  return closePalette(issueMenuEntries(issue, { close, presentation: "row", openDialog: openIssueDialog(issue) }));
}

function smartLinkIssue(key: string, { title, status }: SmartLinkDetails): Issue {
  return {
    key, summary: title, boards: [], assignee: null, labels: [], comments: 0, updated: "", resolved: null,
    status: status?.name ?? "",
    jiraStatus: status && { id: status.name, ...status },
  };
}

function JiraIssueRow({ issue, q = "" }: { issue: Issue; q?: string }) {
  const status = statusOf(issue);
  return (
    <Menu.Item
      value={`jira:${issue.key}`}
      onSelect={() => (recordSearch(q), openJiraIssue(issue.key))}
      icon={status ? <StatusIcon status={status} /> : <TypeDot type={issue.type} />}
      hint={issue.assignee && <Avatar user={issue.assignee} size={18} />}
    >
      <EntityIdentifier className="palette-issue-key">{issue.key}</EntityIdentifier>
      {issue.summary}
    </Menu.Item>
  );
}
/** Linear's "No issues found for this link" (`url-no-results`): a link no issue answers; picking it does nothing. */
function MissingIssueRow() {
  return (
    <Menu.Item value="pasted:none" onSelect={() => {}} icon={<Icon name="info" size={16} />}>
      No issues found for this link
    </Menu.Item>
  );
}
/** The store's key for what the query names (a renamed key resolves to the issue's key now), so the search below skips it. */
const pastedKey = (pasted: PastedIssue | undefined) =>
  pasted && pasted.kind !== "elsewhere" ? currentKey(pasted.key) : undefined;
/** The issue a pasted link or typed key names, first (pasted-issue.ts): the store's issue, else the server's read of it. */
function PastedIssueGroup({ pasted }: { pasted: PastedIssue | undefined }) {
  const site = useStore((s) => s.site);
  const key = pastedKey(pasted);
  const issue = useStore((s) => (key ? s.issues.get(key) : undefined));
  const details = useSmartLinkDetails(key && site ? browseURL(site, key) : "", !!key && !!site && !issue);
  const row = pastedRow(pasted, issue, details);
  if (!row) return null;
  return (
    <Menu.Group>
      {row.kind === "app" ? (
        <IssueRow issue={row.issue} />
      ) : row.kind === "jira" ? (
        <JiraIssueRow issue={smartLinkIssue(row.key, row.details)} />
      ) : (
        <MissingIssueRow />
      )}
    </Menu.Group>
  );
}
const pastedIn = (q: string, site: string) => pastedIssue(q, { site, origin: location.origin });

/** The "Issues (n)" group for a typed query; opening one remembers the query as a recent search. */
function IssueResults({ results, q, quick = false }: { results: readonly Issue[]; q: string; quick?: boolean }) {
  const query = useRef(q);
  useInsertionEffect(() => { query.current = q; }, [q]);
  return useMemo(() => results.length ? (
    <Menu.Group heading={quick ? (q.trim() ? `Quick results for "${q}"` : undefined) : `Issues (${results.length === 50 ? "top 50" : results.length})`}>
      <Collection items={results}>
        {(issue) => <IssueRow key={issue.key} issue={issue} onOpen={() => recordSearch(query.current)} />}
      </Collection>
    </Menu.Group>
  ) : null, [results, q, quick]);
}

/** The "Documents" group: documents whose title or body matches (every document on the Open document page). */
function DocumentResults({ q, issueSource, filters = [] }: { q: string; issueSource?: Map<string, Issue>; filters?: SearchFilter[] }) {
  const issues = useStore((s) => issueSource ?? s.issues);
  const deferredQ = useDeferredValue(q);
  const results = useMemo(() => matchDocuments(issues, deferredQ, (issue) => matchesSearchFilters(issue, filters, (x) => statusOf(x)?.name, (key) => issues.get(key))), [deferredQ, issues, filters]);
  if (!results.length) return null;
  return (
    <Menu.Group heading="Documents">
      {results.map((m) => <DocumentRow key={m.resource.id} match={m} q={q} />)}
    </Menu.Group>
  );
}
function DocumentRow({ match: { issue, resource }, q }: { match: DocumentMatch; q: string }) {
  return (
    <Menu.Item
      value={`document:${resource.id}`}
      onSelect={() => {
        recordSearch(q);
        close();
        navigate({ board: issueBoardId(issue), selected: issue.key, panel: true, document: resource.id });
      }}
      icon={<DocumentGlyph resource={resource} />}
      hint={issue.key}
    >
      {resource.title || "New document"}
    </Menu.Item>
  );
}

/** Search (/) and Open issue (O I): matching issues; before anything is typed, Linear's Recent issues (the ten last
 *  opened, not the open one) and Recent searches, or the 20 most recently updated until any issue has been opened. */
function IssueRows({
  q,
  setQ,
  ordering,
  filters = [],
  jira,
  documents = false,
  quick = false,
}: {
  q: string;
  setQ: (q: string) => void;
  ordering?: SearchOrdering;
  filters?: SearchFilter[];
  jira?: ReturnType<typeof useJiraSearch>;
  documents?: boolean;
  quick?: boolean;
}) {
  const all = useStore((s) => s.issues);
  const site = useStore((s) => s.site);
  const deferredQ = useDeferredValue(q);
  const searching = !!deferredQ.trim() || filters.length > 0;
  const issues = useMemo(
    () =>
      filters.length
        ? new Map([...all].filter(([, i]) => matchesSearchFilters(i, filters, (x) => statusOf(x)?.name, (key) => all.get(key))))
        : all,
    [all, filters],
  );
  const [recent] = useState(() => {
    const open = get().panel ? get().selected : null;
    return resolveRecents(recentIssues(), (key) => issues.get(currentKey(key)), open, 10);
  });
  const [searches] = useState(recentSearches);
  const localText = useSearchText(!!deferredQ.trim());
  const ftsKeys = useFtsSearch(deferredQ, !!deferredQ.trim());
  const results = useMemo(() => {
    if (!searching) return [];
    const local = matchIssues(issues, deferredQ, ordering);
    if (!ftsKeys.length) return local;
    const seen = new Set(local.map((i) => i.key));
    const extra: Issue[] = [];
    for (const key of ftsKeys) {
      if (seen.has(key)) continue;
      const issue = issues.get(key);
      if (issue) {
        seen.add(key);
        extra.push(issue);
      }
    }
    return extra.length ? [...local, ...extra] : local;
  }, [searching, deferredQ, issues, ordering, ftsKeys]);
  const named = pastedIn(q, site);
  const namedKey = pastedKey(named);
  const useJira = jira && named?.kind !== "elsewhere";
  const passesFilters = (key: string) => {
    const issue = all.get(key);
    return !!issue && matchesSearchFilters(issue, filters, (x) => statusOf(x)?.name, (key) => all.get(key));
  };
  const pasted = namedKey && (all.has(namedKey) ? !passesFilters(namedKey) : !!useJira) ? undefined : named;
  const lifted = pastedKey(pasted);
  if (searching) {
    const localResults = lifted ? results.filter((issue) => issue.key !== lifted) : results;
    const remoteHits = useJira && jira.status === "ready"
      ? distinctJiraHits(jira.hits, [...results.map(({ key }) => key), ...(lifted ? [lifted] : [])])
        .filter(({ key }) => !all.has(key) || passesFilters(key))
      : [];
    return (
      <>
        <PastedIssueGroup pasted={pasted} />
        <IssueResults results={localResults} q={q} quick={quick} />
        {q.trim() && localText !== "ready" && (
          <Menu.Group>
            <Menu.Item value="local-search-status" disabled>
              {localText === "unavailable" ? "Local search text is unavailable" : "Loading descriptions and comments…"}
            </Menu.Item>
          </Menu.Group>
        )}
        {useJira && (
          <Menu.Group heading="Search Jira">
            {remoteHits.length ? remoteHits.map((issue) => {
              const local = issues.get(issue.key);
              return local
                ? <IssueRow key={local.key} issue={local} onOpen={() => recordSearch(q)} />
                : <JiraIssueRow key={issue.key} issue={issue} q={q} />;
            }) : jira.status === "unavailable" ? (
              <Menu.Item
                value="jira-search-status"
                onSelect={() => {
                  if (jira.auth) {
                    ui.send({ type: "overlay.close" });
                    openSettings("connection");
                  } else {
                    jira.retry();
                  }
                }}
              >
                <span className="truncate">Jira search is unavailable — {jira.reason}</span>
                <span className="ml-auto shrink-0 text-(--editor-link)">{jira.auth ? "Update token" : "Retry"}</span>
              </Menu.Item>
            ) : (
              <Menu.Item value="jira-search-status" disabled>
                {jira.status === "loading" ? "Searching Jira…" : "No additional issues in Jira"}
              </Menu.Item>
            )}
          </Menu.Group>
        )}
        {documents && q.trim() && <DocumentResults q={q} issueSource={all} filters={filters} />}
      </>
    );
  }
  if (!recent.length && !searches.length)
    return (
      <IssueResults
        results={[...issues.values()].sort((a, b) => compareText(b.updated, a.updated)).slice(0, 20)}
        q=""
        quick={quick}
      />
    );
  return (
    <>
      {recent.length > 0 && (
        <Menu.Group heading="Recent">
          {recent.map((i) => <IssueRow key={i.key} issue={i} />)}
        </Menu.Group>
      )}
      {searches.length > 0 && (
        <Menu.Group heading="Recent searches">
          {searches.map((search) => (
            <Menu.Item key={search} value={`search:${search}`} onSelect={() => setQ(search)} icon={<Icon name="search" size={16} />}>
              {search}
            </Menu.Item>
          ))}
        </Menu.Group>
      )}
    </>
  );
}

const isOrdering = (raw: unknown): SearchOrdering =>
  SEARCH_ORDERINGS.find(([value]) => value === raw)?.[0] ?? "relevance";

/** Search (/): issues, in Linear's Search ordering, then documents. */
export function IssueSearch() {
  const [q, setQ] = useState("");
  const [filters, setFilters] = useState<SearchFilter[]>([]);
  const namespace = useStore((s) => s.namespace);
  const [ordering, setOrdering] = useStoredState(`lira:search-ordering:v1:${namespace}`, isOrdering, "relevance");
  const site = useStore((s) => s.site);
  const named = pastedIn(q, site);
  const outside = named?.kind === "elsewhere";
  const jira = useJiraSearch({ q: outside ? "" : (pastedKey(named) ?? q), filters: outside ? [] : filters, ordering });
  const footer = useMemo(() => (
    <>
      <SearchFilterBar filters={filters} setFilters={setFilters} />
      <SelectRow label="Ordering" value={ordering} options={SEARCH_ORDERINGS} onChange={(v) => setOrdering(isOrdering(v))} />
    </>
  ), [filters, ordering, setOrdering]);
  return (
    <PaletteFrame
      label="Search issues"
      jiraHits={jira?.status === "ready" ? jira.hits : undefined}
      q={q}
      setQ={setQ}
      footer={footer}
    >
      <IssueRows q={q} setQ={setQ} ordering={ordering} filters={filters} jira={jira} documents />
    </PaletteFrame>
  );
}

/** ⌘K: commands for the selected issue (Backspace drops it), the open view and the app, then matching issues; or one of
 *  its nested pages, opened by its chord. */
export function CommandPalette({ page }: { page?: PalettePage }) {
  return <RootPalette initialPage={page} />;
}

/** A page of ⌘K's own frame: an "Open …" page or a field command's picker. */
type Page = { kind: "open"; page: PalettePage } | { kind: "field"; command: FieldCommand };
/** ⌘K's root search, the page open over it and the row Backspace returns the highlight to. */
type Nav = { q: string; page: Page | null; returnTo?: string };
/** Linear's openSubActions: the root's search and highlighted row wait on its stack while the page is open. A page entered by its
 *  keyword ("t ") keeps no search to return to, as Linear stacks "" when the search was the keyword (`from` is then absent). */
export const openPage = (nav: Nav, page: Page, from?: string): Nav =>
  from ? { q: nav.q, page, returnTo: from } : { q: "", page, returnTo: undefined };
/** Linear's closeSubActions: back to the root with its stacked search and highlight. */
export const leavePage = (nav: Nav): Nav => ({ ...nav, page: null });
/** The commands that open one of ⌘K's "Open …" pages (their chord opens the palette on it): in ⌘K they open it in place. */
export const PAGE_COMMANDS: Record<string, PalettePage> = {
  "open-issue": "issues",
  "open-document": "documents",
  "open-user": "users",
  "favorite-open": "favorites",
  "team-open": "boards",
  "view-open": "views",
  help: "help",
  grouping: "grouping",
  ordering: "ordering",
};

/** One "Open …" page in ⌘K's frame, with its own search; Backspace in the empty search runs `back`. */
function OpenPage({ page, back }: { page: PalettePage; back: () => void }) {
  const [q, setQ] = useState("");
  return (
    <PaletteBody issuePicker={page === "issues"} label={PAGES[page].label} q={q} setQ={setQ} chip={page === "issues" ? undefined : PAGES[page].parent} placeholder={page === "issues" ? "Open issue…" : "Search…"} onBackspace={back}>
      <PageRows page={page} q={q} setQ={setQ} />
    </PaletteBody>
  );
}
type Registered = (typeof shortcuts)[number];
/** Whom a registry command acts on: the targeted issue, the selected notification, or the app. */
type Acts = "issue" | "notification" | "app";
const actsOn = (s: Registered): Acts => (s.issue ? "issue" : s.notification ? "notification" : "app");
/** The registry commands ⌘K lists for `acts`, that apply now, without those Linear keeps out of its command menu
 *  (`hideInCommandMenu`, as Dismiss all toasts and the inbox's E) and without a second row of one name (↑ and K, Z and ⌘Z): the
 *  first listed wins, so a hidden or inapplicable command never takes its twin's row away (Delete notification's ⌫ under E). */
export const paletteEntries = (entries: readonly Registered[], applies: (entry: Registered) => boolean, acts: Acts) =>
  entries
    .filter((s) => actsOn(s) === acts && !s.hideInCommandMenu && applies(s))
    .filter((s, i, listed) => listed.findIndex((other) => other.name === s.name) === i);
/** The targeted models' groups, before the app's. The first one's is headless: Linear promotes its name to the menu's title
 *  (`promoteToTitle`). A selected notification's (`OD`, priority 0) comes first, ahead of Notifications (`kD`, also 0 in the
 *  inbox: `orderGroups` keeps this order); its issue's (`AD`, priority 1) then keeps its name, "RAJ-44 ⋅ title", as its heading. */
export function targetedGroups<R>({
  row,
  issue,
  notificationRows,
  issueRows,
}: {
  row: InboxItem | undefined;
  issue: Issue | undefined;
  notificationRows: R[];
  issueRows: R[];
}) {
  return [
    { key: "notification", heading: undefined, priority: 0, rows: row ? notificationRows : [] },
    {
      key: "target",
      heading: row && issue ? <PrefixedTitle {...issueTitle(issue)} /> : undefined,
      priority: TARGET_PRIORITY,
      rows: issueRows,
    },
  ];
}
/** ⌘K's title for the notification it acts on (Linear's `OD`): "Notification ⋅ Due: RAJ-47 …", or how many are checked. */
const notificationChip = (rows: InboxItem[]) =>
  rows.length > 1
    ? { prefix: "Notifications", title: `${rows.length} selected` }
    : { prefix: "Notification", title: notificationTitle(rows[0]!, inboxFacets(rows[0]!).statusType) };
/** A registry command's ⌘K wording: its name for the targeted issue, and the one it takes while ⌥ is held (Copy issue ID as link). */
export const commandWording = (entry: Registered, issue: Issue | undefined, lookup: (key: string) => Issue | undefined) => ({
  name: paletteName(entry, issue, lookup),
  altName: COMMAND_ALT_NAMES[entry.id],
});
function RootPalette({ initialPage }: { initialPage?: PalettePage }) {
  const issues = useStore((s) => s.issues);
  const boards = useStore((s) => s.boards);
  const boardId = useStore((s) => s.board);
  const display = useViewSettings(boardId).display;
  const inInbox = useStore((s) => s.inbox);
  // The ids of the shortcuts that apply now, as a string, so the palette re-renders only when that set changes.
  const applicable = useStore((s) => shortcuts.filter((e) => shortcutApplies(e, s)).map((e) => e.id).join(" "));
  const applyingIds = new Set(applicable.split(" "));
  const applies = (entry: (typeof shortcuts)[number]) => applyingIds.has(entry.id);
  const [scope, setScopeKey] = useState(() => resolveIssueKey(get(), getFocus()));
  // The notifications checked or open in the inbox: Linear targets them first (their group `OD` is the title, priority 0), then the issue.
  const [rows, setRows] = useState(() => (get().inbox ? targetNotifications() : []));
  const row = rows[0];
  // A page (an "Open …" page or the targeted issue's field command) opens over the root, which keeps its search and highlight.
  const [nav, setNav] = useState<Nav>(() => ({ q: "", page: initialPage ? { kind: "open", page: initialPage } : null }));
  const { q, page, returnTo } = nav;
  const setQ = (next: string) => setNav((current) => ({ ...current, q: next }));
  const back = () => setNav(leavePage);
  const scoped = scope ? issues.get(scope) : undefined;
  const activeView = useActiveView();
  const overlay = useOverlayFilters();
  const favorites = useStore(s => s.favorites);
  const [deletingView, setDeletingView] = useState(false);
  const [savingTo, setSavingTo] = useState(false);
  const viewAction = (run: () => void) => () => { ui.send({ type: "overlay.close" }); run(); };
  const viewCommands: Cmd[] = (activeView ? [
    { name: "Edit view…", run: viewAction(() => openViewEditor(editViewDraft(activeView.id))) },
    { name: "Save to…", run: () => { setSavingTo(true); setQ(""); } },
    { name: favorites.includes(`view:${activeView.id}`) ? "Unfavorite view" : "Favorite view", keys: hotkeyOf("view-favorite"), run: viewAction(() => toggleFavorite(`view:${activeView.id}`)) },
    { name: "Make a copy as new view…", run: viewAction(() => openViewEditor(duplicateViewDraft(activeView.id))) },
    { name: "Delete view", run: () => setDeletingView(true) },
  ] : []).map((c) => ({ ...c, keywords: VIEW_COMMAND_KEYWORDS[c.name] }));
  const site = useStore((s) => s.site);
  const pasted = pastedIn(q, site);
  const lifted = pastedKey(pasted);
  const deferredQ = useDeferredValue(q);
  useSearchText(!!deferredQ.trim());
  const ftsKeys = useFtsSearch(deferredQ, !!deferredQ.trim());
  const results = useMemo(() => {
    if (!deferredQ.trim()) return [];
    const matches = matchIssues(issues, deferredQ);
    const seen = new Set(matches.map((i) => i.key));
    const merged = [...matches];
    for (const key of ftsKeys) {
      if (seen.has(key)) continue;
      const issue = issues.get(key);
      if (issue) {
        seen.add(key);
        merged.push(issue);
      }
    }
    return lifted ? merged.filter((i) => i.key !== lifted) : merged;
  }, [deferredQ, issues, lifted, ftsKeys]);

  const command = (entry: (typeof shortcuts)[number]): Cmd => {
    const cmd: Cmd = {
      ...commandWording(entry, scoped, (key) => issues.get(key)),
      keywords: COMMAND_KEYWORDS[entry.id],
      keys: hotkeyOf(entry.id),
      detail: entry.detail?.(),
      icon: commandIcon(entry.id, entry.issue ? undefined : paletteGroupOf(entry)),
      run: () => {
        ui.send({ type: "overlay.close" });
        runShortcut(entry.id);
      },
    };
    // A field command on the targeted issue opens its picker as a page of this menu (Linear's openSubActions), not on its own;
    // so does an "Open …" command its page.
    const field = isFieldCommand(entry.id) && scoped ? entry.id : null;
    const opens = PAGE_COMMANDS[entry.id];
    const page: Page | null = field ? { kind: "field", command: field } : opens ? { kind: "open", page: opens } : null;
    if (page) cmd.run = () => setNav((current) => openPage(current, page, rowValue(cmd)));
    return cmd;
  };
  // Only commands that would do something now, as Linear lists them.
  const issueCmds: Cmd[] = scoped
    ? paletteEntries(shortcuts, applies, "issue").map(command)
    : [];
  const notificationCmds: Cmd[] = row ? paletteEntries(shortcuts, applies, "notification").map(command) : [];
  // The app's commands under Linear's group for each, with nothing filed twice under one name.
  const byGroup = new Map<PaletteGroup, Cmd[]>();
  const file = (group: PaletteGroup, cmd: Cmd) => byGroup.set(group, [...(byGroup.get(group) ?? []), cmd]);
  for (const s of paletteEntries(shortcuts, applies, "app"))
    if (s.id !== "commands" && !(activeView && LISTED_BY_VIEW_GROUP.has(s.id))) file(paletteGroupOf(s), command(s));
  for (const b of boards)
    if (b.id !== boardId)
      file("Navigation", {
        name: `Switch to ${b.name}`,
        icon: commandIcon("team-open"),
        run: () => {
          ui.send({ type: "overlay.close" });
          navigate({ board: b.id, selected: null, panel: false });
        },
      });
  file("Views", { name: "Create view…", keywords: VIEW_COMMAND_KEYWORDS["Create view…"], icon: commandIcon("view-create"), run: viewAction(() => openViewEditor(createViewDraft("custom"))) });
  const at = { inbox: inInbox, view: !!activeView };
  // Save to… mirrors the filter row's Save menu, so it is offered even before any temporary filter exists.
  const mergeable = !!activeView && !!filterCount(overlay) && canMergeOverlay(activeView.filters, overlay);
  const listed = savingTo && activeView ? [{ key: "Save to", heading: "Save to", priority: 0, rows: ranked([
    { name: filterCount(overlay) && !mergeable ? "Cannot merge these filters into the view" : "Save to this view", keys: hotkeyOf("view-save"), icon: commandIcon("view-save"), disabled: !mergeable, run: viewAction(() => { void saveOverlayToView().catch(e => set({ perf: String(e) })); }) },
    { name: "Create new view…", keys: hotkeyOf("view-create"), icon: commandIcon("view-create"), run: viewAction(createToolbarView) },
  ], q) }] : [
    ...targetedGroups({
      row,
      issue: scoped,
      notificationRows: ranked(notificationCmds, q),
      // Hoisted values join the targeted issue's group (Linear's groupWhenLifted), ranked with its commands.
      issueRows: [...ranked(issueCmds, q), ...(scoped ? hoistedValues(scoped, q, (id) => applyingIds.has(id)) : [])].sort(
        ([a], [b]) => b - a,
      ),
    }),
    { key: "view", heading: `View · ${activeView?.name ?? ""}`, priority: VIEW_PRIORITY, rows: ranked(viewCommands, q) },
    ...[...byGroup].map(([group, cmds]) => ({
      key: group,
      heading: group,
      priority: groupPriority(group, at),
      rows:
        group === "Display options"
          ? [
              ...ranked(cmds, q),
              ...hoistedViewChoices(
                { grouping: viewChoiceRows("grouping", display), ordering: viewChoiceRows("ordering", display) },
                q,
                (id) => applyingIds.has(id),
              ),
            ].sort(([a], [b]) => b - a)
          : ranked(cmds, q),
    })),
  ];
  const groups = orderGroups(
    // The group of the best-scoring row first (orderGroups ranks lower first).
    listed.filter((g) => g.rows.length).map((g) => ({ ...g, rank: -g.rows[0]![0] })),
    !!q.trim(),
  );

  if (deletingView && activeView) return <ViewDeleteDialog view={activeView} close={() => { setDeletingView(false); ui.send({ type: "overlay.close" }); }} />;
  const label = "Search issues and commands";
  return (
    <CommandFrame label={page?.kind === "open" ? PAGES[page.page].label : label}>
      {/* Backspace in a page's empty search comes back here with the search, the issue and the highlight as they were (Linear's
          closeSubActions restores the stacked searchInput and focusedIndex). Each body is keyed, so the root's menu starts afresh. */}
      {page?.kind === "field" && scoped ? (
        <FieldPage command={page.command} issue={scoped} back={back} />
      ) : page?.kind === "open" ? (
        <OpenPage key={page.page} page={page.page} back={back} />
      ) : (
        <PaletteBody
          key="root"
          label={label}
          q={q}
          setQ={(next) => {
            const keyword = keywordPage(next);
            if (keyword) setNav((current) => openPage(current, { kind: "open", page: keyword }));
            else setQ(next);
          }}
          title={row ? notificationChip(rows) : scoped && issueTitle(scoped)}
          defaultValue={returnTo}
          onBackspace={() => (savingTo ? setSavingTo(false) : (setRows([]), setScopeKey(null)))}
        >
          <PastedIssueGroup pasted={pasted} />
          {groups.map((g) => (
            <Menu.Group key={g.key} heading={g.heading}>
              {g.rows.map(([, c]) => <CommandRow key={c.id ?? c.name} cmd={c} />)}
            </Menu.Group>
          ))}
          <IssueResults results={results} q={q} quick />
          {q.trim() && <DocumentResults q={q} />}
        </PaletteBody>
      )}
    </CommandFrame>
  );
}

/** The targeted issue's field commands ⌘K opens as nested pages: each opens the picker its hotkey opens (shortcuts.tsx). */
const FIELD_PAGES = {
  assign: "assignee",
  status: "status",
  priority: "priority",
  type: "type",
  labels: "labels",
  due: "due",
  project: "project",
  milestone: "milestone",
  sprint: "sprint",
  estimate: "estimate",
} as const satisfies Record<string, IssueField>;
type FieldCommand = keyof typeof FIELD_PAGES | "remind";
export const isFieldCommand = (id: string): id is FieldCommand => id === "remind" || id in FIELD_PAGES;

/** One field command's page: the field's own picker on the issue, as Linear's command menu on it (CommandTarget), drawn in ⌘K's
 *  frame (CommandMenuPage). Picking a value writes it and closes ⌘K; Backspace in its empty search runs `back`. */
function FieldPage({ command, issue, back }: { command: FieldCommand; issue: Issue; back: () => void }) {
  return (
    <CommandTarget issue={issue}>
      <CommandMenuPage back={back}>
        {command === "remind" ? (
          <ReminderPicker issue={issue} />
        ) : (
          <PropertyPicker issue={issue} field={FIELD_PAGES[command]} />
        )}
      </CommandMenuPage>
    </CommandTarget>
  );
}
