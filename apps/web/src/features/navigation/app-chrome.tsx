import { Sortable } from "../../components/sortable";
import { useSidebarOrder } from "./sidebar-order";
import { isSprintScope, sprintForScope, sprintScope, type Scope } from "@localboard/shared/view-model";
import { CreateSprint } from "../sprints/sprint-controls";
import { AppLink } from "./app-link";
import { type Board } from "@localboard/shared/issue-model";
import { BoardBreadcrumbs, PageHeader } from "./breadcrumbs";
import { SidebarLink, SidebarViewLink, sidebarRowClass, sidebarTip } from "./sidebar-link";
import { FavoriteButton } from "./favorite-button";
import { useActiveView, useSavedViews, createViewDraft } from "../views/saved-views";
import { useViewSettings } from "../views/view-settings";
import { openViewEditor, ViewMenu, ViewContextMenu, ViewEditorPage } from "../views/view-editor";
import { ViewFavorites, SavedViewIcon } from "../views/views-navigation";
import { memo, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties, type ReactNode, type RefObject } from "react";
import { isMyIssues } from "./navigation";
import { PERSON_TABS } from "@localboard/shared/people";
import { Icon } from "../../components/icons";
import { get, set, timed, useStore } from "../../state/store";
import { countRender } from "../../lib/render-counts";
import { actions, beginCreateInView } from "../../state/issue-actions";
import { retryLocalStorage } from "../../state/app-load";
import { dismissWriteError } from "../../state/jira-sync";
import { retryWritesNow } from "../../state/browser-outbox";
import { refetchProperties } from "../../state/server-data";
import { dismissRecoveryNotice, downloadLocalBackup } from "../../state/local-database";
import { undoEdit, redoEdit } from "../../state/undo-actions";
import { navigate, ui, openSavedView } from "./app-navigation";
import { openSettings } from "./settings-nav";
import { ActionMenu, ContextMenu } from "../../components/action-menu";
import { ProfileSwitcher } from "./profile-switcher";
import { SidebarUpdate } from "./sidebar-update";
import { TitleBarRow } from "./title-bar";
import { macTitleBar } from "../../lib/desktop";
import { profileKey } from "../../lib/profile";
import {
  ITEM,
  SIDEBAR_ITEMS,
  SIDEBAR_PREFS,
  VISIBILITY,
  badgeCount,
  badgeStyle,
  boardEntries,
  moreEntries,
  parseSidebarPrefs,
  sidebarItemEntries,
  visibilityOptions,
  type BadgeStyle,
  type SidebarItem,
  type SidebarPrefs,
  type Visibility,
} from "./sidebar-menus";
import { Select } from "../../components/select";
import { BoardControls, ViewFilterBar } from "../views/view-controls";
import { hotkeyOf, runShortcut } from "./shortcuts";
import { Button, IconButton } from "../../components/button";
import { Shortcut, shortcutTitle } from "../../components/keycap";
import { ResizeHandle, useResize } from "../../components/resize-handle";
import { clampSidebarWidth, SIDEBAR_WIDTH } from "../../state/browser-preferences";
import { SIDEBAR_SPRING } from "../../lib/spring";
import { useSidebarCollapsed } from "./sidebar-layout";
import { Text } from "../../components/text";
import { RESUME_EDITING, useHasLocalDraft } from "../issue/composer-local-draft";
import { FindField } from "../../components/find-field";
import { ConfirmDialog, Dialog } from "../../components/dialog";
import { useCommand, focusNode } from "./commands";
import { markAllRead, retryInboxWrites, useInboxBadge, usePendingInboxWrites } from "../inbox/inbox";
import { SidebarSection } from "./sidebar-section";
import { useStoredState } from "../../state/stored-state";
import { SpaceIcon } from "../../components/space-icon";
import { GridLoader } from "../../components/loader";

/** Linear's sidebar preferences (BJ-76): collapsed sections, and when Inbox and My issues show (Customize sidebar). */
const SIDEBAR_KEY = profileKey("localboard:sidebar:v1");

// --- chrome ---

/** A sidebar section's action (Linear's section `+`): a 24px round button the header shows on hover or focus. */
function SectionAction({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <IconButton label={label} variant="muted" size="small" onClick={onPress}>
      <Icon name="plus" />
    </IconButton>
  );
}

/**
 * Linear's floating sidebar (`sidebarFloatingOpen`): while it floats over the page it closes 230ms after the pointer leaves it
 * and the header's toggle, or 500ms after the pointer leaves the window, unless a menu it opened is up or the keyboard is in it.
 */
function useFloatingClose(floating: boolean, nav: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!floating) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const keep = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const later = (ms: number) => {
      timer ??= setTimeout(() => {
        timer = undefined;
        if (nav.current?.matches(":has(:focus-visible)") || document.querySelector('[role="menu"], [role="dialog"]')) return;
        set({ sidebarPeek: false });
      }, ms);
    };
    const onMove = (event: PointerEvent) => {
      const target = event.target as Element;
      if (nav.current?.contains(target) || target.closest?.("[data-sidebar-toggle], [data-sidebar-edge], [role=menu]")) keep();
      else later(230);
    };
    const onOut = (event: MouseEvent) => {
      if (event.relatedTarget) return;
      keep();
      later(500);
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("mouseout", onOut);
    return () => {
      keep();
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("mouseout", onOut);
    };
  }, [floating, nav]);
}

/** Linear's sidebar resize: a drag sets the width live (192..330); past a quarter of the minimum it collapses, and dragging back
 *  out opens it at the minimum. A click collapses it. */
function useSidebarResize(width: number) {
  const [resizing, setResizing] = useState(false);
  const drag = (next: number) => {
    const hidden = get().sidebarHidden;
    if (next < SIDEBAR_WIDTH.min / 4) {
      if (!hidden) ui.send({ type: "sidebar.toggle" });
      return;
    }
    if (hidden) ui.send({ type: "sidebar.toggle" });
    set({ sidebarWidth: clampSidebarWidth(next) });
  };
  const gesture = useResize({
    growDirection: "right",
    getCurrentWidth: () => width,
    onResizeStart: () => setResizing(true),
    onResize: drag,
    onResizeEnd: (next) => {
      drag(next);
      setResizing(false);
    },
    onClick: () => runShortcut("sidebar"),
    min: 0,
    max: SIDEBAR_WIDTH.max,
  });
  return { ...gesture, resizing };
}

/** The resize handle's tooltip: Linear's "Drag to resize / Click to collapse" with the [ that collapses. */
function SidebarResizeTooltip() {
  return (
    <>
      <span>
        <strong>Drag</strong> to resize
      </span>
      <span className="flex items-center gap-1.5">
        <span>
          <strong>Click</strong> to collapse
        </span>
        <Shortcut keys={hotkeyOf("sidebar")} size="small" />
      </span>
    </>
  );
}

/** The top rows' tooltips by the one sidebar rule (`sidebarTip`): Linear's action names, `f_r` "Go to inbox", `h_r` "Go to my
 *  issues". */
export const SIDEBAR_TIPS = {
  inbox: sidebarTip("Go to inbox", hotkeyOf("inbox")),
  myIssues: sidebarTip("Go to my issues", hotkeyOf("mine")),
  epics: sidebarTip("Go to epics", hotkeyOf("epics")),
};

/** The sidebar's collapsible sections, which Alt+click on any header opens or closes together. */
const SIDEBAR_SECTIONS = ["boards", "views", "favorites"];

/** A space row's tooltip, as Linear's team Home row (`n0` with `r4`): the space's name, then Ctrl ⇧ N for the first nine
 *  (`keyboardShortcut` `{key: n + 1, ctrl, shift}` while n < 9; our `team-N`); past nine, the name alone. */
export const spaceTip = (name: string, index: number) => sidebarTip(name, hotkeyOf(`team-${index + 1}`));

/** Memoised: it reads no selection, so j/k and an overlay opening never re-render it. */
export const Sidebar = memo(function Sidebar({ boards }: { boards: Board[] }) {
  countRender("Sidebar");
  const spaces = useSidebarOrder("spaces", boards);
  const views = useSidebarOrder("views", useSavedViews());
  const collapsed = useSidebarCollapsed();
  const open = useStore((s) => s.sidebarOpen);
  const floating = useStore((s) => s.sidebarPeek);
  const peek = floating && collapsed;
  // A docked sidebar (from another tab, or a window grown past 880px) can't float: drop the flag so Escape isn't spent on it.
  useEffect(() => {
    if (floating && !collapsed) set({ sidebarPeek: false });
  }, [floating, collapsed]);
  const width = useStore((s) => s.sidebarWidth);
  const [prefs, setPrefs] = useStoredState(SIDEBAR_KEY, parseSidebarPrefs, SIDEBAR_PREFS);
  const customizing = useStore((s) => s.overlay === "customize-sidebar");
  const dialog = customizing && <CustomizeSidebar prefs={prefs} setPrefs={setPrefs} />;
  const [backgroundMenu, setBackgroundMenu] = useState<{ x: number; y: number } | null>(null);
  const nav = useRef<HTMLElement>(null);
  useFloatingClose(peek, nav);
  const resize = useSidebarResize(width);
  // A floating sidebar slides back out from where it floated, not from the docked spot.
  const [leaving, setLeaving] = useState(false);
  const [wasPeek, setWasPeek] = useState(peek);
  if (wasPeek !== peek) {
    setWasPeek(peek);
    setLeaving(!peek && collapsed);
  }
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setLeaving(false), SIDEBAR_SPRING.duration);
    return () => clearTimeout(timer);
  }, [leaving]);
  const close = () => set({ sidebarOpen: false });
  const expanded = (section: string) => !prefs.collapsed.includes(section);
  const toggle = (section: string) =>
    setPrefs({
      ...prefs,
      collapsed: expanded(section)
        ? [...prefs.collapsed, section]
        : prefs.collapsed.filter((c) => c !== section),
    });
  const toggleAll = (expand: boolean) =>
    setPrefs({ ...prefs, collapsed: expand ? [] : [...SIDEBAR_SECTIONS] });
  return (
    <div
      className="sidebar-slot"
      data-collapsed={collapsed || undefined}
      data-floating={peek || undefined}
      data-leaving={leaving || undefined}
      data-resizing={resize.resizing || undefined}
      style={
        {
          "--sidebar-width": `${width}px`,
          "--sidebar-spring": SIDEBAR_SPRING.easing,
          "--sidebar-spring-duration": `${SIDEBAR_SPRING.duration}ms`,
        } as CSSProperties
      }
    >
      {open && (
        <button
          aria-label="Close menu"
          tabIndex={-1}
          onClick={close}
          className="fixed inset-0 z-40 bg-black/30 md:hidden"
        />
      )}
      {/* Linear's left-edge hover strip: with the sidebar collapsed, the pointer at the window's edge floats it in. */}
      {collapsed && !peek && (
        <div
          aria-hidden="true"
          data-sidebar-edge
          className="sidebar-edge"
          // Only a pointer that moves floats it in: the strip coming back under a still pointer (after Escape) does not.
          onPointerMove={(e) => (e.movementX || e.movementY) && set({ sidebarPeek: true })}
        />
      )}
      <nav
        ref={nav}
        aria-label="Main navigation"
        inert={collapsed && !peek && !open}
        // Below 768px the sidebar opens over the page from the Menu button or [, and closes after a pick.
        // A collapsed sidebar floats over the page below the header, so the header's toggle stays reachable (Linear's floating
        // panel `top`: r1 + mainPageMargin - 10 = 44 - hairline + 8 - 10).
        onClick={(e) => open && (e.target as Element).closest("button, a") && close()}
        // Linear wraps the sidebar's content in a contextual menu of the More rows and Customize sidebar (`Ffr`: `yPn()`); a row's
        // own menu stops the event first, and the Help trigger sits outside that content. A row's `in-data-menu-open` hover
        // reads any ancestor, so this menu marks no ancestor.
        onContextMenu={(e) => {
          if ((e.target as Element).closest("#help-menu")) return;
          e.preventDefault();
          setBackgroundMenu({ x: e.clientX, y: e.clientY });
        }}
        data-sidebar-peek={peek || undefined}
        className={`sidebar-panel flex flex-col font-medium max-md:w-[244px] ${open ? "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:bg-panel max-md:shadow-lg" : "max-md:hidden"}`}
      >
        {macTitleBar && !peek && <TitleBarRow />}
        <div className="sidebar-top">
          <ProfileSwitcher
            mark={<NotchMark />}
            caret={
              <svg aria-hidden viewBox="0 0 13 9" className="sidebar-workspace-caret">
                <path
                  transform="translate(0.77832 0.998535)"
                  d="M10.1611 0.314094L5.99463 4.48054L1.82819 0.314094C1.4094 -0.104698 0.732886 -0.104698 0.314094 0.314094C-0.104698 0.732886 -0.104698 1.4094 0.314094 1.82819L5.24295 6.75705C5.66175 7.17584 6.33825 7.17584 6.75705 6.75705L11.6859 1.82819C12.1047 1.4094 12.1047 0.732886 11.6859 0.314094C11.2671 -0.0939598 10.5799 -0.104698 10.1611 0.314094Z"
                />
              </svg>
            }
            className="sidebar-workspace"
          />
          <span className="min-w-2 flex-1" />
          <SearchButton />
          <NewIssueButton />
        </div>
        <div className="sidebar-scroller sidebar-content flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div className="sidebar-group">
            <TopItems prefs={prefs} setPrefs={setPrefs} />
            <SidebarMore prefs={prefs} />
          </div>
          <SidebarSection
            label="Your boards"
            expanded={expanded("boards")}
            onToggle={() => toggle("boards")}
            onToggleAll={toggleAll}
            action={<SectionAction label="Add board" onPress={() => ui.send({ type: "overlay.open", overlay: "add-board" })} />}
          >
            <Sortable ids={spaces.ids} onMove={spaces.onMove}>
              {spaces.sorted.map((b, index) => (
                <Sortable.Item key={b.id} id={String(b.id)}>
                  <Sortable.Surface>
                    <SpaceRow board={b} index={index} />
                  </Sortable.Surface>
                </Sortable.Item>
              ))}
            </Sortable>
          </SidebarSection>
          {/* Views is a section like Boards: every saved view inline, edited from its row's menu. */}
          <SidebarSection
            label="Views"
            expanded={expanded("views")}
            onToggle={() => toggle("views")}
            onToggleAll={toggleAll}
            action={<SectionAction label="New view" onPress={() => openViewEditor(createViewDraft("custom"))} />}
          >
            <Sortable ids={views.ids} onMove={views.onMove}>
              {views.sorted.map((v) => (
                <Sortable.Item key={v.id} id={v.id}>
                  <Sortable.Surface>
                    <ViewContextMenu view={v}>
                      <SidebarViewLink row={{ place: { to: "view", id: v.id } }} view={v}>
                        <SavedViewIcon view={v} />
                        <span className="truncate">{v.name}</span>
                      </SidebarViewLink>
                    </ViewContextMenu>
                  </Sortable.Surface>
                </Sortable.Item>
              ))}
            </Sortable>
          </SidebarSection>
          <ViewFavorites expanded={expanded("favorites")} onToggle={() => toggle("favorites")} onToggleAll={toggleAll} />
        </div>
        <div className="flex shrink-0 flex-col gap-1 px-3 pt-1 pb-2">
          <SidebarUpdate />
          <HelpButton />
        </div>
      </nav>
      {(!collapsed || resize.dragging) && (
        <ResizeHandle
          growDirection="right"
          className="sidebar-resize"
          onMouseDown={resize.onMouseDown}
          onTouchStart={resize.onTouchStart}
          dragging={resize.dragging}
          tooltip={<SidebarResizeTooltip />}
        />
      )}
      {backgroundMenu && (
        <ActionMenu
          label="Sidebar options"
          point={backgroundMenu}
          entries={sidebarMoreEntries(prefs)}
          close={() => setBackgroundMenu(null)}
        />
      )}
      {dialog}
    </div>
  );
});

const openMyIssues = () => timed("open my issues", () => navigate({ mine: true, selected: null, panel: false }));
const openEpics = () => navigate({ epics: true, selected: null, panel: false });

/** Where each top item goes, its active-row place and its tooltip (the registry's names and icons are sidebar-menus.ts's). */
const TOP_ITEMS = {
  inbox: { place: { to: "inbox" }, to: { inbox: true, selected: null, panel: false }, tip: SIDEBAR_TIPS.inbox },
  // Like Linear, My issues is a sidebar view rather than a tab beside Active/Backlog/All.
  myIssues: { place: { to: "my-issues" }, to: { mine: true, selected: null, panel: false }, tip: SIDEBAR_TIPS.myIssues },
  epics: { place: { to: "epics" }, to: { epics: true, selected: null, panel: false }, tip: SIDEBAR_TIPS.epics },
} as const;

type PrefsProps = { prefs: SidebarPrefs; setPrefs: (prefs: SidebarPrefs) => void };
/** A drop that moves `id` to `target`'s slot in the top items' order. */
const moveTopItem = ({ prefs, setPrefs }: PrefsProps, id: string, target: string) => {
  const order = prefs.order.filter((item) => item !== id);
  order.splice(order.indexOf(target as SidebarItem) + (prefs.order.indexOf(id as SidebarItem) < prefs.order.indexOf(target as SidebarItem) ? 1 : 0), 0, id as SidebarItem);
  setPrefs({ ...prefs, order });
};

/** Linear's badge: the unread count (11px, 99+) or an 8px dot, by the item's badge style; none at zero. */
function SidebarBadge({ count, style }: { count: number; style: BadgeStyle | "None" }) {
  if (count <= 0 || style === "None") return null;
  return style === "Dot" ? (
    <span data-inbox-badge className="sidebar-dot" aria-label={`${count} unread`} />
  ) : (
    <span data-inbox-badge className="sidebar-count">
      {badgeCount(count)}
    </span>
  );
}

/** The sidebar's top items (Inbox, My issues, Epics) in the user's order, each by its visibility, dragged to reorder. */
function TopItems({ prefs, setPrefs }: PrefsProps) {
  const inboxOpen = useStore((s) => s.inbox);
  const unread = useInboxBadge();
  const shown = prefs.order.filter((item) =>
    item === "inbox"
      ? prefs.inbox === "Always" || inboxOpen || (prefs.inbox === "WithNotifications" && unread > 0)
      : prefs[item] === "Always",
  );
  return (
    <Sortable ids={shown} onMove={(id, target) => moveTopItem({ prefs, setPrefs }, id, target)}>
      {shown.map((item) => {
        const { place, to, tip } = TOP_ITEMS[item];
        return (
          <Sortable.Item key={item} id={item}>
            <Sortable.Surface>
              <ContextMenu
                label={`${ITEM[item].name} options`}
                entries={() => sidebarItemEntries(item, { prefs, setPrefs, unread, markAllRead: () => void markAllRead() })}
              >
                <SidebarLink row={{ place }} to={to} {...tip}>
                  <Icon name={ITEM[item].icon} /> {ITEM[item].name}
                  {item === "inbox" && <SidebarBadge count={unread} style={badgeStyle(prefs)} />}
                </SidebarLink>
              </ContextMenu>
            </Sortable.Surface>
          </Sortable.Item>
        );
      })}
    </Sortable>
  );
}

/** The More menu's rows, which a right-click on the sidebar's own background lists too (Linear's `yPn()` on its content). */
const sidebarMoreEntries = (prefs: SidebarPrefs) =>
  moreEntries(
    prefs,
    { inbox: () => runShortcut("inbox"), myIssues: openMyIssues, epics: openEpics },
    { inbox: hotkeyOf("inbox"), myIssues: hotkeyOf("mine"), epics: hotkeyOf("epics") },
    // Linear's Members and Teams (`Jp.more_workspace`); a Jira space is Linear's team.
    [
      { name: "Members", icon: "user", shortcut: hotkeyOf("open-user"), run: () => runShortcut("open-user") },
      { name: "Boards", icon: "board", shortcut: hotkeyOf("team-open"), run: () => runShortcut("team-open") },
    ],
  );

/** Linear's sidebar "More" (`Jp.more_workspace`): shown while an item is set to "Don't show", it lists those items so they
 *  stay one click away, then ┄ Customize sidebar (`yPn`, chrome-53). */
function SidebarMore({ prefs }: { prefs: SidebarPrefs }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!SIDEBAR_ITEMS.some((item) => prefs[item] === "MoreMenu")) return null;
  const entries = sidebarMoreEntries(prefs);
  return (
    <>
      {/* Below 768px a pick closes the sidebar; this one opens a menu inside it, so it keeps the sidebar open. */}
      <SideItem onClick={(e) => (e.stopPropagation(), setAnchor(e.currentTarget))}>
        <Icon name="dots" /> More
      </SideItem>
      {anchor && <ActionMenu label="More" anchor={anchor} entries={entries} close={() => setAnchor(null)} />}
    </>
  );
}

/**
 * Linear's Customize sidebar (`rX`): the default badge style with its sample, then the Personal items in their order, each
 * with its grip, icon, name and visibility; a hidden item is dimmed. Changes apply at once; the shortcuts still work.
 */
function CustomizeSidebar({ prefs, setPrefs }: PrefsProps) {
  const close = () => ui.send({ type: "overlay.close" });
  return (
    <Dialog label="Customize sidebar" close={close} width={480}>
      <Dialog.Header className="p-6 pb-4">
        <Dialog.Title>Customize sidebar</Dialog.Title>
        <Dialog.Close />
      </Dialog.Header>
      <Dialog.Body className="flex flex-col px-6 pt-0 pb-6">
        <div className="customize-card">
          <div className="customize-row">
            <span>Default badge style</span>
            <span className="customize-sample">
              {prefs.defaultBadge === "Dot" ? <span className="sidebar-dot" aria-hidden /> : <span className="sidebar-count">1</span>}
              <Select
              label="Default badge style"
              align="end"
              value={prefs.defaultBadge}
              onValueChange={(v) => setPrefs({ ...prefs, defaultBadge: v as BadgeStyle })}
              className="customize-select"
            >
              <Select.Option value="Count">Count</Select.Option>
              <Select.Option value="Dot">Dot</Select.Option>
            </Select>
            </span>
          </div>
        </div>
        <Text as="h3" variant="smallPlus" className="mt-6 mb-2">
          Personal
        </Text>
        <div className="customize-card customize-list">
          <Sortable ids={prefs.order} onMove={(id, target) => moveTopItem({ prefs, setPrefs }, id, target)}>
            {prefs.order.map((item) => (
              <Sortable.Item key={item} id={item}>
                <div className="customize-row" data-hidden={prefs[item] === "MoreMenu" || undefined}>
                  <Sortable.Handle label={`Reorder ${ITEM[item].name}`}>
                    <Sortable.Grip />
                  </Sortable.Handle>
                  <span className="customize-item">
                    <Icon name={ITEM[item].icon} />
                    {ITEM[item].name}
                  </span>
                  <Select
                    label={ITEM[item].name}
                    align="end"
                    value={prefs[item]}
                    onValueChange={(v) => setPrefs({ ...prefs, [item]: v as Visibility })}
                    className="customize-select"
                  >
                    {visibilityOptions(item).map((v) => (
                      <Select.Option key={v} value={v}>
                        {VISIBILITY[v]}
                      </Select.Option>
                    ))}
                  </Select>
                </div>
              </Sortable.Item>
            ))}
          </Sortable>
        </div>
      </Dialog.Body>
    </Dialog>
  );
}

/** Linear's 28px bottom bar under the sidebar and panel; ours carries the perf readout and the local-only note. */
/** Linear's delete dialog instead of a native confirm. Jira deletes the issue's subtasks with it (deleteSubtasks=true), so it names them. */
export function DeleteConfirm() {
  const key = useStore((s) => s.deleting);
  // Mounted only while deleting, so a Jira poll doesn't re-render the closed dialog.
  return key ? <DeleteDialog issueKey={key} /> : null;
}
function DeleteDialog({ issueKey: key }: { issueKey: string }) {
  const issue = useStore((s) => s.issues.get(key)),
    issues = useStore((s) => s.issues),
    types = useStore((s) => s.options.types);
  if (!issue) return null;
  const levels = types?.[issue.project?.key ?? ""];
  // Subtasks go with the issue; an epic's own children (level 0 and up) stay in Jira, unparented.
  const subtasks = [...issues.values()].filter(
    (i) => i.parent === key && (levels?.find((t) => t.name === i.type)?.hierarchyLevel ?? -1) < 0,
  );
  const close = () => set({ deleting: null });
  return (
    <ConfirmDialog
      title={`Delete "${key} ‒ ${issue.summary}"?`}
      description={`${
        subtasks.length
          ? `This also deletes its ${subtasks.length} sub-issue${subtasks.length === 1 ? "" : "s"} (${subtasks.map((i) => i.key).join(", ")}). `
          : ""
      }Jira can't restore deleted issues, so this can't be undone.`}
      confirmLabel={subtasks.length ? `Delete ${subtasks.length + 1} issues` : "Delete"}
      onConfirm={() => {
        close();
        actions.remove(key, true);
      }}
      close={close}
    />
  );
}

const FOOTER_TONES = {
  alert: "shrink text-red-500",
  syncing: "shrink text-fg-3",
  on: "text-emerald-500",
  local: "text-amber-500",
} as const;
/** A footer status: a dot in its tone's colour, then its text, cut short when the footer is narrow. */
function FooterStatus({
  tone,
  role,
  label,
  title,
  children,
}: {
  tone: keyof typeof FOOTER_TONES;
  role?: "alert" | "status";
  label?: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <span role={role} aria-label={label} title={title} className={`flex min-w-0 items-center gap-1.5 ${FOOTER_TONES[tone]}`}>
      {tone === "syncing" ? (
        <GridLoader variant="hourglass" size="small" />
      ) : (
        <span className="size-1.5 shrink-0 rounded-full bg-current" />
      )}
      <span className="truncate">{children}</span>
    </span>
  );
}

const subscribeOnline = (onChange: () => void) => {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
};
const useOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);

export function StatusBar() {
  const perf = useStore((s) => s.perf);
  const undo = useStore((s) => s.undoCount),
    redo = useStore((s) => s.redoCount);
  const storage = useStore((s) => s.storage),
    writable = useStore((s) => s.writable),
    pendingWrites = useStore((s) => s.pendingWrites),
    pendingInbox = usePendingInboxWrites(),
    pending = pendingWrites + pendingInbox,
    online = useOnline(),
    writeError = useStore((s) => s.writeError);
  const syncProblem = useStore((s) => s.syncProblem),
    firstSync = useStore((s) => s.firstSync);
  const isProd = process.env.NODE_ENV === "production";
  const hasNotice = !online || !!syncProblem || !!firstSync || !!writeError || storage.status === "error";
  const hidden = isProd && !hasNotice;
  return (
    <footer className={hidden ? "sr-only" : "flex h-7 shrink-0 items-center gap-4 px-4 pb-2 text-[11px] whitespace-nowrap"}>
      {!online && (
        <button
          type="button"
          title="You are offline. Click to try reconnecting."
          onClick={() => {
            retryWritesNow();
            retryInboxWrites();
            refetchProperties();
          }}
          className="flex min-w-0 cursor-pointer items-center gap-1.5 text-red-500 hover:underline"
        >
          <span className="size-1.5 shrink-0 rounded-full bg-current" />
          <span>{pending > 0 ? `Offline ${pending}` : "Offline"}</span>
        </button>
      )}
      {/* The server or Jira can't be reached: what's on screen may be old (sync-problem.ts). */}
      {syncProblem && (
        <span className="flex min-w-0 items-center gap-2">
          <FooterStatus tone="alert" role="alert" label="Jira sync status" title={syncProblem}>
            {syncProblem}
          </FooterStatus>
          {online && (
            <button
              type="button"
              onClick={() => void refetchProperties()}
              className="shrink-0 cursor-pointer text-(--editor-link) hover:underline"
            >
              Retry
            </button>
          )}
          {/\b401\b|API token/i.test(syncProblem) && (
            <button
              type="button"
              onClick={() => openSettings("connection")}
              className="shrink-0 cursor-pointer text-(--editor-link) hover:underline"
            >
              Update token
            </button>
          )}
        </span>
      )}
      {/* A board's first sync still streaming in after it showed (BJ-338), as Linear's "Still setting up your workspace". */}
      {firstSync && (
        <FooterStatus tone="syncing" role="status" label="First sync" title={firstSync}>
          {firstSync}
        </FooterStatus>
      )}
      {writable ? (
        <FooterStatus tone="on" title="Issue edits are written to Jira.">
          Edits write to Jira
        </FooterStatus>
      ) : (
        <FooterStatus tone="local" title="Issue changes, files, and view preferences are saved in this browser.">
          Local only: nothing is sent to Jira
        </FooterStatus>
      )}
      {writable && (
        <span
          role="status"
          aria-label="Jira save status"
          data-jira-pending={pending}
          title={writeError?.text}
          className={`flex min-w-0 items-center gap-1 ${writeError && (!pending || writeError.retrying) ? "text-red-500" : "text-fg-3"}`}
        >
          <span className="truncate">
            {pending && writeError?.retrying
              ? `Still sending ${pending} to Jira: ${writeError.key}: ${writeError.text}`
              : pending
                ? `Sending ${pending} to Jira…`
                : writeError
                  ? `Not saved to Jira: ${writeError.key}: ${writeError.text}`
                  : "Saved to Jira"}
          </span>
          {online && pending > 0 && writeError?.retrying && (
            <button
              type="button"
              onClick={() => {
                retryWritesNow();
                retryInboxWrites();
              }}
              className="shrink-0 cursor-pointer text-(--editor-link) hover:underline"
            >
              Retry now
            </button>
          )}
          {writeError && !pending && /\b401\b|API token/i.test(writeError.text) && (
            <button
              type="button"
              onClick={() => openSettings("connection")}
              className="shrink-0 cursor-pointer text-(--editor-link) hover:underline"
            >
              Update token
            </button>
          )}
          {writeError && !pending && (
            <IconButton label="Dismiss Jira save error" variant="muted" onClick={dismissWriteError}>
              <Icon name="close" />
            </IconButton>
          )}
        </span>
      )}
      <span
        role="status"
        aria-label="Local save status"
        data-storage-status={storage.status}
        className="text-fg-3"
      >
        {storage.status === "saving"
          ? "Saving…"
          : storage.status === "saved"
            ? "Saved locally"
            : storage.status === "loading"
              ? "Opening local data…"
              : "Not saved"}
      </span>
      <span className="-ml-2 flex">
        <IconButton label="Undo" shortcut={hotkeyOf("undo")} variant="muted" disabled={!undo} onClick={undoEdit}>
          <Icon name="undo" />
        </IconButton>
        <IconButton label="Redo" shortcut={hotkeyOf("redo")} variant="muted" disabled={!redo} onClick={redoEdit}>
          <Icon name="redo" />
        </IconButton>
        <IconButton
          label="Download backup"
          tooltip="Download your local changes and files"
          variant="muted"
          onClick={() => void downloadLocalBackup()}
        >
          <Icon name="download" />
        </IconButton>
      </span>
      {!isProd && <span className="ml-auto truncate font-mono text-emerald-500">{perf}</span>}
    </footer>
  );
}

export function StorageNotice() {
  const storage = useStore((s) => s.storage);
  if (storage.status !== "error" && !storage.recovered) return null;
  return (
    <div
      role={storage.status === "error" ? "alert" : "status"}
      className="flex shrink-0 flex-wrap items-center gap-3 border-t border-line px-4 py-2 text-[12px] text-fg-2"
    >
      <span className="mr-auto">{storage.message}</span>
      {storage.status === "error" && (
        <Button variant="link" size="small" onClick={() => void retryLocalStorage()}>
          Retry local storage
        </Button>
      )}
      <Button variant="link" size="small" onClick={() => void downloadLocalBackup()}>
        Download local backup
      </Button>
      {storage.recovered && storage.status !== "error" && (
        <IconButton label="Dismiss local recovery notice" variant="muted" size="small" onClick={dismissRecoveryNotice}>
          <Icon name="close" />
        </IconButton>
      )}
    </div>
  );
}

/** A space row (Linear's team row): its menu opens from a right-click or from the `…` its hover shows at the right. */
function SpaceRow({ board, index }: { board: Board; index: number }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const sprintRow = useSprintRow(board);
  const entries = () => boardEntries(board, hotkeyOf("copy-url"));
  return (
    <div>
      <div className="sidebar-row" data-menu-open={anchor ? "" : undefined}>
      <ContextMenu label="Board options" entries={entries}>
        <SidebarLink
          row={{ place: { to: "board", board: board.id } }}
          to={{ board: board.id, selected: null, panel: false }}
          inactive={!!sprintRow}
          {...spaceTip(board.name, index)}
        >
          <SpaceIcon name={board.name} />
          <span className="truncate">{board.name}</span>
        </SidebarLink>
      </ContextMenu>
      <IconButton
        label="Board menu"
        tooltip="Board options"
        variant="muted"
        size="small"
        className="sidebar-row-action"
        onClick={(e) => {
          e.stopPropagation();
          setAnchor(e.currentTarget);
        }}
      >
        <Icon name="dots" />
      </IconButton>
      {anchor && <ActionMenu label="Board options" anchor={anchor} entries={entries()} close={() => setAnchor(null)} />}
      </div>
      {board.sprints && <SprintSidebar board={board} lit={sprintRow} />}
    </div>
  );
}

type SprintRow = "sprints" | "current" | "upcoming";
/** The sprint row the screen shows, as Linear lights only the exact Cycles / Current / Upcoming row: none on an issue page
 *  or on the board's other lists (they light the board row). */
function useSprintRow(board: Board): SprintRow | undefined {
  return useStore((s) => {
    if (s.board !== board.id || s.favorite || s.panel || s.activeViewId || s.inbox || s.epics || s.mine || !board.sprints) return undefined;
    const scope = s.preferences[board.id]?.scope;
    if (!scope) return undefined;
    if (scope === "active") return "current";
    if (scope === "sprints") return "sprints";
    const sprint = sprintForScope(board, scope);
    if (!sprint) return undefined;
    if (sprint.id === board.sprints.find(({ state }) => state === "future")?.id) return "upcoming";
    return "sprints";
  });
}

const parseOpen = (raw: unknown) => raw !== false;

/** Linear's team Cycles row: a disclosure that keeps its state, with Current (while a sprint runs) and Upcoming under it. */
function SprintSidebar({ board, lit }: { board: Board; lit: SprintRow | undefined }) {
  const [open, setOpen] = useStoredState(profileKey(`localboard:sprint-sidebar:v1:${board.id}`), parseOpen, true);
  const upcoming = board.sprints?.find(({ state }) => state === "future");
  const current = board.sprints?.some(({ state }) => state === "active");
  const children: [SprintRow, Scope, string, string][] = [];
  if (current) children.push(["current", "active", "Current", "sprint-current"]);
  if (upcoming) children.push(["upcoming", sprintScope(upcoming.id), "Upcoming", "sprint-upcoming"]);
  const link = (row: SprintRow, scope: Scope, label: string, shortcut: string, className: string, icon?: ReactNode) => (
    <AppLink key={row} to={{ board: board.id, scope, selected: null, panel: false, favorite: null }}
      aria-current={lit === row ? "page" : undefined} className={sidebarRowClass(lit === row, className)}
      {...sidebarTip(label === "Sprints" ? label : `${label} sprint`, hotkeyOf(shortcut))}>
      {icon}
      <span className="truncate">{label}</span>
    </AppLink>
  );
  return (
    <div className="ml-4 flex flex-col" data-sprint-sidebar={board.id}>
      <div className="flex items-center">
        {link("sprints", "sprints", "Sprints", "sprints", "min-w-0 flex-1", <Icon name="cycle" />)}
        {children.length > 0 && (
          <IconButton label={`${open ? "Collapse" : "Expand"} sprints`} variant="muted" size="small" aria-expanded={open}
            className="-ml-7 mr-1" onClick={() => setOpen(!open)}>
            <span className={`flex transition-transform ${open ? "rotate-90" : ""}`}><Icon name="chevron" /></span>
          </IconButton>
        )}
      </div>
      {open && children.length > 0 && (
        <div className="relative ml-[15px] flex flex-col border-l border-line pl-1.5">
          {children.map(([row, scope, label, shortcut]) => link(row, scope, label, shortcut, ""))}
        </div>
      )}
    </div>
  );
}

/** A sidebar row that runs an action (More) rather than opening a place, so it is never active. */
const SideItem = ({ children, ...props }: Omit<ComponentProps<"button">, "className">) => (
  <button {...props} className={sidebarRowClass(false)}>
    {children}
  </button>
);

/** Linear's top-bar Search (`Q$n`): a round ghost button, pressed while search is open. Ours opens the search overlay, as / does. */
function SearchButton() {
  const searching = useStore((s) => s.overlay === "search");
  return (
    <button
      type="button"
      aria-label="Search"
      aria-pressed={searching}
      title={shortcutTitle("Search", hotkeyOf("search"))}
      className="sidebar-top-button"
      onClick={() => runShortcut("search")}
    >
      <Icon name="sidebar-search" />
    </button>
  );
}

/**
 * Linear's top-bar Create new issue (`K$n`): a round filled button. While C would bring a kept draft back it carries Linear's
 * draft dot and says "Resume editing" (`hasLocalDraft`; BJ-273).
 */
export function NewIssueButton() {
  const resumes = useHasLocalDraft(useStore((s) => s.namespace));
  const name = resumes ? RESUME_EDITING : "Create new issue";
  return (
    <button
      type="button"
      data-create
      aria-label={name}
      title={shortcutTitle(name, hotkeyOf("new"))}
      className="sidebar-top-button relative"
      onClick={() => beginCreateInView()}
    >
      <Icon name="compose" />
      {/* Linear's dot: absolute at -1px/-1px, 8×8, controlPrimary, a 1px bgBase ring, radius 6px, no pointer events. */}
      {resumes && (
        <span
          data-draft-dot
          className="pointer-events-none absolute -top-px -right-px size-2 rounded-[6px] border border-[var(--app)] bg-[var(--accent)]"
        />
      )}
    </button>
  );
}

/** Linear's Help (`Help` trigger in the sidebar footer): a 24px muted icon button that opens the Help menu. */
function HelpButton() {
  return (
    <IconButton
      id="help-menu"
      label="Open Help menu"
      tooltip="Help"
      shortcut={hotkeyOf("help")}
      variant="muted"
      size="small"
      className="sidebar-help"
      onClick={() => runShortcut("help")}
    >
      <Icon name="help" />
    </IconButton>
  );
}

// Linear's pill button: 28px, 0.5px ring drawn as a shadow, 12px/500.
const PILL =
  "flex h-7 shrink-0 items-center gap-1.5 rounded-full border-[0.5px] border-transparent px-2.5 text-[12px] font-medium";
/** A team tab: the scope tabs (Active, Backlog, All issues) and saved tab views are the same pill.
 *  Not Tabs: these are Linear's header tab links (HeaderTabLinks), navigation pressed by aria-pressed, every one in the
 *  tab order and none selected while a view is open; Tabs is a roving tablist with exactly one selected tab. */
function ViewTab({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  // Linear's header tab is `jv` variant tab, size medium, `active` on the current one (UEe.tab / WEe.tab): the shared Button.
  return (
    <Button variant="tab" size="medium" aria-pressed={on} data-active={on || undefined} onClick={onClick}>
      {children}
    </Button>
  );
}

export const BoardHeader = memo(function BoardHeader() {
  countRender("BoardHeader");
  const activeView = useActiveView();
  const savedViews = useSavedViews();
  const board = useStore((s) => s.boards.find((b) => b.id === s.board));
  const query = useStore((s) => s.query);
  const draft = useStore((s) => s.editorDraft);
  const custom = (draft ?? activeView)?.kind === "custom";
  const details = useStore((s) => s.details);
  const prefs = useViewSettings(board!.id);
  const finding = useStore((s) => s.findInView);
  const findRef = useRef<HTMLInputElement>(null);
  useCommand("focus-find", () => focusNode(findRef.current));
  const favoriteId = activeView?.kind === "custom" ? `view:${activeView.id}` : `board:${board!.id}`;
  const boardSync = useStore((s) => (board ? s.syncingBoards[board.id] : undefined));
  const personal = useStore(isMyIssues);
  const personTab = useStore((s) => s.personTab);
  const tabs: Scope[] = ["active", "backlog", "all"];
  if (board?.sprints) tabs.push("sprints");
  const planning = board?.sprints && !activeView && !draft && !personal;
  return (
    <header className="shrink-0">
      <PageHeader className="relative justify-between">
        <div className="flex min-w-0 items-center pr-1 text-[13px] font-medium text-fg-2">
          <BoardBreadcrumbs board={board!} />
          {/* Linear: star, then ⋯ — 28px round buttons, 14px glyphs, 4px apart; hover fills --crumb-hover and whitens the glyph. */}
          <FavoriteButton id={favoriteId} className="ml-2 shrink-0" />
          {activeView?.kind === "custom" && (
            <ViewMenu view={activeView}>
              <IconButton label="Issue view options" variant="muted" className="ml-1">
                <Icon name="dots" />
              </IconButton>
            </ViewMenu>
          )}
        </div>
        {/* Linear's header topRight (`Wdi`): while the find field floats over it, inert and faded out (opacity .15s ease). */}
        <div
          inert={finding}
          className={`flex shrink-0 items-center transition-opacity duration-150 ease-[ease] motion-reduce:transition-none ${finding ? "pointer-events-none opacity-0" : ""}`}
        >
          <IconButton label="Search issues" variant="muted" size="small" onClick={() => runShortcut("search")} className="md:hidden">
            <Icon name="search" />
          </IconButton>
          {planning && prefs.scope === "backlog" && <CreateSprint board={board} />}
          <Button variant="muted" size="medium" icon={<Icon name="plus" />} onClick={() => beginCreateInView()}>
            New issue
          </Button>
        </div>
        {/* Linear's ContentViewHeaderInlineSearch: in the header's top row, absolute, 6px down, 8px in from the right (r2r's
            minPaddingRight), 160px at most and over the buttons (z-index 10); it fades in and out (FindField.Presence). */}
        <FindField.Presence open={finding}>
          <FindField
            id="find-in-view"
            ref={findRef}
            placeholder="Find in view…"
            defaultValue={query}
            onValueChange={(term) => ui.send({ type: "query.set", query: term })}
            onClose={() => {
              set({ findInView: false });
              ui.send({ type: "query.set", query: "" });
            }}
            className="absolute top-1.5 right-2 z-10 w-[160px]"
          >
            <FindField.Clear />
          </FindField>
        </FindField.Presence>
      </PageHeader>
      {/* Linear: custom views (and their editor) show only the breadcrumb, no team tabs. The editor floats this row's
          controls into its card, so a custom draft collapses the row. */}
      <div className={`flex flex-wrap items-center gap-1 px-2 ${custom && draft ? "" : "min-h-[43.5px] py-1"}`}>
        {/* Linear's My issues (and a user's issues) has Assigned / Created / Subscribed / Activity instead of team scopes. */}
        {personal && PERSON_TABS.map(([tab, name]) => (
          <ViewTab key={tab} on={personTab === tab} onClick={() => navigate({ personTab: tab, selected: null, panel: false })}>
            {name}
          </ViewTab>
        ))}
        {!custom && !personal && tabs.map((scope) => (
          <ViewTab
            key={scope}
            on={!activeView && !draft && (prefs.scope === scope || (scope === "sprints" && isSprintScope(prefs.scope)))}
            onClick={() => navigate({ board: board!.id, selected: null, panel: false, scope })}
          >
            {scope === "active" ? (board?.sprints ? "Active sprints" : "Active") : scope === "backlog" ? "Backlog" : scope === "sprints" ? "Sprints" : "All issues"}
          </ViewTab>
        ))}
        {!custom && !personal && savedViews.filter(v => v.board === board!.id && v.kind === "tab").map(view => <ViewContextMenu key={view.id} view={view}><ViewTab on={activeView?.id === view.id || draft?.id === view.id} onClick={() => openSavedView(view)}>{view.name}</ViewTab></ViewContextMenu>)}
        {/* Linear swaps Add new view for the draft tab while a new tab view is being made. */}
        {draft && !draft.id && draft.kind === "tab" ? <span aria-current="page" className={`${PILL} bg-tab-on text-fg-3 shadow-(--tab-on-shadow)`}><SavedViewIcon view={draft} />{draft.name.trim() || "New view"}<Icon name="pencil" size={12} /></span>
          : !custom && !draft && !personal && (
            <Button variant="muted" size="medium" icon={<Icon name="plus" />} onClick={() => openViewEditor(createViewDraft("tab"))}>
              Add new view
            </Button>
          )}
        <div className="ml-auto flex items-center gap-1">
          {boardSync && (
            <span
              role="status"
              aria-label="Syncing board issues"
              title="Loading remaining issues in the background — active issues are ready to use"
              className="mr-1 inline-flex h-7 items-center gap-1.5 rounded-[5px] border border-line bg-panel/60 px-2 text-[11px] font-medium text-fg-3 tabular-nums"
            >
              <GridLoader variant="hourglass" size="small" />
              <span>
                Syncing {boardSync.loaded.toLocaleString("en-US")} / {boardSync.total.toLocaleString("en-US")}
              </span>
            </span>
          )}
          <BoardControls board={board!} />
        </div>
        <IconButton
          label="Board details"
          variant="secondary"
          aria-expanded={details}
          onClick={() => (set({ details: !details }), navigate({ panel: false }))}
        >
          <Icon name="side" />
        </IconButton>
      </div>
      <ViewEditorPage />
      {board && <ViewFilterBar board={board} />}
    </header>
  );
});

// --- board ---

/** The app's logo: the Notch kit's small mark (svg/notch-small-on-*.svg, pixel-snapped for under 48px) in the theme's ink and accent. */
function NotchMark() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-[18px] shrink-0">
      <path d="M8 1.519A0.5 0.5 0 0 0 7.462 1.021A7 7 0 1 0 14.979 8.538A0.5 0.5 0 0 0 14.481 8H8.5A0.5 0.5 0 0 1 8 7.5Z" fill="var(--logo-ink)" />
      <rect x="10" y="1" width="5" height="5" rx="1.25" fill="var(--logo-accent)" />
    </svg>
  );
}
