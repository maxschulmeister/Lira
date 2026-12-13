/**
 * Linear's SidebarLink (`h$`): every sidebar row that opens a place (Inbox, My issues, boards, views, favorites) is this
 * one link, marked active by the one rule in sidebar-active.ts. Two variants by what they open: a destination or a
 * saved view.
 */
import type { ComponentProps } from "react";
import { useRouterState } from "@tanstack/react-router";
import { routeNotFound } from "../../routes/tree";
import type { SavedView } from "@lira/shared/saved-view-model";
import { useStore } from "../../state/store";
import { shortcutTitle, type Keys } from "../../components/keycap";
import { AppLink, SavedViewLink } from "./app-link";
import type { Destination } from "./navigation";
import { isSidebarActive, type SidebarRow } from "./sidebar-active";

/** Whether this row is the active one; boolean selectors, so a row re-renders only when its own state flips. A Not found
 *  screen lights no row, though the store still holds the board it fell back to (R3-chrome-D7). */
const useSidebarActive = (row: SidebarRow) => {
  const notFound = useRouterState({ select: (s) => routeNotFound(s.matches) });
  return useStore((s) => isSidebarActive(row, s)) && !notFound;
};

/**
 * Every sidebar row's box: Linear's SidebarLink (`_$.linkBase` + `_$.containerBg`) and sidebar button (`qsr.button`, Search
 * and New issue) light up with the sidebar theme's sidebarLinkBg (`--sidebar-hover`) under the pointer and while their
 * context menu is open (`[data-menu-open]`). The keyboard ring is the global :focus-visible one, so a mouse click leaves
 * no ring (Linear's linkBase only styles :focus-visible), drawn inside the row (offset -1px). At rest the label and icon are
 * labelMuted; hover, menu-open and the active row turn them labelTitle at once, with no transition (Linear's `_$`).
 */
export const sidebarRowClass = (active: boolean, className = "") =>
  `flex h-7 shrink-0 items-center gap-1.5 rounded-lg pr-[9px] pl-2 text-left leading-[normal] transition-none focus-visible:outline-offset-[-1px] ${active ? "bg-(--sidebar-active) text-(--sidebar-title)" : "text-(--sidebar-label) hover:bg-(--sidebar-hover) hover:text-(--sidebar-title) in-data-menu-open:bg-(--sidebar-hover) in-data-menu-open:text-(--sidebar-title)"} ${className}`;

/**
 * The one rule for a sidebar row's shortcut: never drawn in the row, at rest or on hover; a row that has one shows it in Linear's row
 * tooltip to its right, the action's name then its caps ("Go to inbox G then I"). Linear's SidebarLink (`h$`) wraps itself in `wZ`
 * with `position: "right"` and `shortcutAction`, whose title is the action's name (`bDt`), e.g. `f_r` "Go to inbox" for Inbox.
 * A row without one shows its name alone, marked plain so a name ending in "(…)" isn't drawn as caps.
 */
export const sidebarTip = (name: string, keys: Keys) =>
  keys.length
    ? { title: shortcutTitle(name, keys), "data-tip": "right" }
    : { title: name, "data-tip": "right", "data-tip-plain": "" };

type RowProps = { row: SidebarRow } & Omit<ComponentProps<"a">, "aria-current">;

/** A sidebar row that goes to a destination, opened from its favorite or from none (Linear's link `state.favoriteId`). */
export function SidebarLink({ row, to, className, inactive = false, ...props }: RowProps & {
  to: Destination;
  /** A child row holds the highlight (a sprint board's Sprints rows), so this one stays unlit. */
  inactive?: boolean;
}) {
  const active = useSidebarActive(row) && !inactive;
  return (
    <AppLink
      to={{ ...to, favorite: row.favorite ?? null }}
      aria-current={active ? "page" : undefined}
      className={sidebarRowClass(active, className)}
      {...props}
    />
  );
}

/** A sidebar row that opens a saved view. */
export function SidebarViewLink({ row, view, className, ...props }: RowProps & { view: SavedView }) {
  const active = useSidebarActive(row);
  return (
    <SavedViewLink
      view={view}
      favorite={row.favorite}
      aria-current={active ? "page" : undefined}
      className={sidebarRowClass(active, className)}
      {...props}
    />
  );
}
