/**
 * The sidebar's right-click menus, built the way Linear builds them (startup-root):
 * - a personal item (Inbox, My issues): `yPn(key)`, then the SidebarLink's own `O$n.build` link group;
 * - the More menu: `yPn(Jp.more_workspace)`, the hidden items and then Customize sidebar;
 * - a board row: the team row's `g3()`;
 * - a favorite: `d5n`'s actions.
 * One builder per kind, so the right-click and any button that opens the same menu list the same rows.
 */
import type { Board } from "@lira/shared/issue-model";
import { defaultPreferences } from "@lira/shared/view-model";
import { joinGroups, type ActionEntry } from "../../components/action-menu";
import { get } from "../../state/store";
import { COPY_FAILED, showNotification } from "../../state/app-notifications";
import { removeBoard } from "../../state/server-data";
import { placeURL, ui } from "./app-navigation";
import { toggleFavorite } from "./favorites";
import { openTab } from "./jira-trips";
import { copyText } from "../../lib/clipboard";
import type { IconName } from "../../components/icons";

/** Linear's sidebar visibility preferences (`$xe`) and their labels (`eSe`). */
export const VISIBILITY = {
  Always: "Always show",
  WithNotifications: "Show when badged",
  MoreMenu: "Don't show",
} as const;
export type Visibility = keyof typeof VISIBILITY;
/** Linear's badge styles: an item's own (`Default` follows the sidebar's default) and the default itself. */
export type BadgeStyle = "Count" | "Dot";
export type Badge = "Default" | BadgeStyle | "None";
export const BADGES: readonly Badge[] = ["Default", "Count", "Dot", "None"];
/** The sidebar's top items, in their default order. Only Inbox has a badge (its unread count). */
export const SIDEBAR_ITEMS = ["inbox", "myIssues", "epics"] as const;
export type SidebarItem = (typeof SIDEBAR_ITEMS)[number];
export const badged = (item: SidebarItem) => item === "inbox";
export type SidebarPrefs = {
  collapsed: string[];
  inbox: Visibility;
  myIssues: Visibility;
  epics: Visibility;
  badge: Badge;
  defaultBadge: BadgeStyle;
  order: SidebarItem[];
};
export const SIDEBAR_PREFS: SidebarPrefs = {
  collapsed: [],
  inbox: "Always",
  myIssues: "Always",
  epics: "Always",
  badge: "Default",
  defaultBadge: "Count",
  order: [...SIDEBAR_ITEMS],
};

/** Linear's `OPn`: Always for every item, Show when badged only for badged items (`JY`: Inbox), and Don't show for every
 *  item but Inbox (`DPn`), which can't move to More. The Customize sidebar dialog and the row's Visibility submenu share it. */
export const visibilityOptions = (item: SidebarItem): Visibility[] =>
  badged(item) ? ["Always", "WithNotifications"] : ["Always", "MoreMenu"];

/** Linear's count badge: 99 at most, then 99+. */
export const badgeCount = (count: number) => (count > 99 ? "99+" : String(count));

/** The badge an item draws: its own style, or the sidebar's default. */
export const badgeStyle = (prefs: SidebarPrefs): BadgeStyle | "None" =>
  prefs.badge === "Default" ? prefs.defaultBadge : prefs.badge;

const visibility = (item: SidebarItem, v: unknown): Visibility =>
  typeof v === "string" && (visibilityOptions(item) as string[]).includes(v) ? (v as Visibility) : "Always";
/** Reads stored preferences; fields an older version didn't store take their defaults, so no migration is needed. */
export const parseSidebarPrefs = (raw: unknown): SidebarPrefs => {
  const r = (raw ?? {}) as Partial<Record<keyof SidebarPrefs, unknown>>;
  const order = Array.isArray(r.order) ? r.order.filter((k): k is SidebarItem => (SIDEBAR_ITEMS as readonly unknown[]).includes(k)) : [];
  return {
    collapsed: Array.isArray(r.collapsed) ? r.collapsed.filter((c) => typeof c === "string") : [],
    inbox: visibility("inbox", r.inbox),
    myIssues: visibility("myIssues", r.myIssues),
    epics: visibility("epics", r.epics),
    badge: (BADGES as readonly unknown[]).includes(r.badge) ? (r.badge as Badge) : "Default",
    defaultBadge: r.defaultBadge === "Dot" ? "Dot" : "Count",
    order: [...new Set([...order, ...SIDEBAR_ITEMS])],
  };
};

const copy = (url: string, toast: string) =>
  void copyText(url).then(
    () => showNotification({ text: toast }),
    () => showNotification(COPY_FAILED),
  );

/** The SidebarLink's own rows (`O$n.build`): Copy link (`iX`, toast "Link copied to clipboard") and Open in new tab (`n4`; Linear
 *  shows it in its desktop app, where it opens an app tab, and here it opens a browser tab). */
export function linkEntries(url: () => string): ActionEntry[] {
  return [
    { name: "Copy link", icon: "link", run: () => copy(url(), "Link copied to clipboard") },
    { name: "Open in new tab", icon: "external", run: () => openTab(url(), "sidebar-new-tab") },
  ];
}

const customizeSidebar: ActionEntry = {
  name: "Customize sidebar…",
  icon: "side",
  run: () => ui.send({ type: "overlay.open", overlay: "customize-sidebar" }),
};
/** The registry of the sidebar's top items: name, icon and link. */
export const ITEM: Record<SidebarItem, { name: string; icon: IconName; url: () => string }> = {
  inbox: { name: "Inbox", icon: "inbox", url: () => placeURL({ to: "inbox" }) },
  // Linear's My issues row links to the tab last open (`myIssuesLastTab`), Assigned by default.
  myIssues: { name: "My issues", icon: "user", url: () => placeURL({ to: "person", person: null, tab: get().personTab }) },
  epics: { name: "Epics", icon: "layers", url: () => placeURL({ to: "epics" }) },
};

type Prefs = { prefs: SidebarPrefs; setPrefs: (prefs: SidebarPrefs) => void };
/** Linear's Visibility submenu (`SPn`): the item's options (`xPn`), the current one checked. */
function visibilityEntry(item: SidebarItem, { prefs, setPrefs }: Prefs): ActionEntry {
  return {
    name: "Visibility",
    icon: "eye",
    children: visibilityOptions(item).map((v) => ({
      name: VISIBILITY[v],
      selected: prefs[item] === v,
      run: () => setPrefs({ ...prefs, [item]: v }),
    })),
  };
}

/** Linear's Badge submenu: Default (the sidebar's default named), Count, Dot and None, the current one checked. */
function badgeEntry({ prefs, setPrefs }: Prefs): ActionEntry {
  const hint: Record<Badge, string | undefined> = { Default: undefined, Count: "1", Dot: "●", None: undefined };
  return {
    name: "Badge",
    icon: "badge",
    children: BADGES.map((b) => ({
      name: b === "Default" ? `Default (${prefs.defaultBadge})` : b,
      hint: hint[b],
      selected: prefs.badge === b,
      run: () => setPrefs({ ...prefs, badge: b }),
    })),
  };
}

/**
 * A personal sidebar row's right-click menu (chrome-54), Linear's `yPn(key)` plus the link group:
 * Inbox: Mark all notifications as read (`gEn`, while anything is unread, its ⌥U hint dropped), ┄ Visibility ▸, Badge ▸,
 * Customize sidebar, ┄ Copy link, Open in new tab. My issues and Epics: the same without Mark all and Badge.
 */
export function sidebarItemEntries(
  item: SidebarItem,
  options: Prefs & { unread?: number; markAllRead?: () => void },
): ActionEntry[] {
  const mark: ActionEntry[] =
    item === "inbox" && options.unread && options.markAllRead
      ? [{ name: "Mark all notifications as read", icon: "check", run: options.markAllRead }]
      : [];
  const badge = badged(item) ? [badgeEntry(options)] : [];
  return joinGroups(mark, [visibilityEntry(item, options), ...badge, customizeSidebar], linkEntries(ITEM[item].url));
}

/** Linear's More menu (`yPn(Jp.more_workspace)`, chrome-53): every item set to Don't show, then ┄ Customize sidebar. */
export function moreEntries(
  prefs: SidebarPrefs,
  open: Record<SidebarItem, () => void>,
  shortcut: Record<SidebarItem, ActionEntry["shortcut"]>,
  /** Linear's Members and Teams rows: ours open the people and space pickers. */
  directory: ActionEntry[] = [],
): ActionEntry[] {
  const hidden = prefs.order
    .filter((item) => prefs[item] === "MoreMenu")
    .map((item): ActionEntry => ({ name: ITEM[item].name, icon: ITEM[item].icon, shortcut: shortcut[item], run: open[item] }));
  return joinGroups([...hidden, ...directory], [customizeSidebar]);
}

export const boardURL = (board: Pick<Board, "id">) =>
  placeURL({ to: "board", board: board.id, scope: (get().preferences[board.id] ?? defaultPreferences()).scope });
/** Copy URL as Linear's team `gBn` names it in a contextual menu, with its ⌘⇧, hint and "Team URL copied to clipboard" toast. */
export const boardCopyURL = (board: Board, shortcut?: ActionEntry["shortcut"]): ActionEntry => ({
  name: "Copy URL",
  icon: "link",
  shortcut,
  run: () => copy(boardURL(board), "Board URL copied to clipboard"),
});

/**
 * A sidebar board's right-click menu, as Linear's team row (`g3()`: Join team, Favorite, ┄ Team settings, Copy URL, Open archive,
 * ┄ Subscribe ▸, Configure Slack…, ┄ Leave team…), with what Jira backs: Favorite, ┄ Board settings (Jira's board configuration),
 * Copy URL, and ┄ Remove from sidebar in Leave team's place, only for a board added in the app (BJ-24).
 */
export function boardEntries(board: Board, shortcut?: ActionEntry["shortcut"]): ActionEntry[] {
  const id = `board:${board.id}`,
    favorite = get().favorites.includes(id);
  return joinGroups(
    [{ name: favorite ? "Unfavorite" : "Favorite", icon: favorite ? "starred" : "star", shortcut: "Alt+F", run: () => toggleFavorite(id) }],
    [
      {
        name: "Board settings",
        icon: "external",
        run: () => openTab(`${get().site}/secure/RapidView.jspa?rapidView=${board.id}`, "board-settings"),
      },
      boardCopyURL(board, shortcut),
    ],
    board.removable
      ? [
          {
            name: "Remove from sidebar",
            icon: "trash",
            run: () =>
              void removeBoard(board.id).then(
                () => showNotification({ text: `Removed ${board.name}`, detail: "Add it again from Add board." }),
                (error: Error) => showNotification({ text: error.message }),
              ),
          },
        ]
      : [],
  );
}

/** A Favorites row's right-click menu, Linear's `d5n` for every kind of favorite: Copy URL (`b6n`), Open in new tab (`n4`),
 *  ┄ Remove favorite (`W1`). Move to… (`S6n`) needs favorite folders, which this app doesn't have. */
export function favoriteEntries(id: string, url: () => string): ActionEntry[] {
  return joinGroups(
    [
      { name: "Copy URL", icon: "link", run: () => copy(url(), "URL copied to clipboard") },
      { name: "Open in new tab", icon: "external", run: () => openTab(url(), "sidebar-new-tab") },
    ],
    [{ name: "Remove favorite", icon: "close", run: () => toggleFavorite(id) }],
  );
}
