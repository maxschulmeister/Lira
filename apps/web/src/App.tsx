import "./index.css";
import "./styles";
import { useServerUpdates } from "./state/server-updates";
import { Suspense, memo, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { RouterProvider } from "@tanstack/react-router";
import { router, ui } from "./features/navigation/app-navigation";
import { AppRouterProvider } from "./features/navigation/app-link";
import { InboxPushDelivery } from "./features/inbox/desktop-notifications";
import { get, useStore } from "./state/store";
import { getFocus, resolveIssueKey } from "./lib/focus-store";
import type { Board } from "@lira/shared/issue-model";
import { chunkReload } from "./lib/chunk-reload";
import { loadable, preloadAtIdle } from "./lib/loadable";
import { lazyLoadable } from "./lib/lazy-loadable";
import { isSnapshotHydrated, load, reloadAfterSetup } from "./state/app-load";
import { PropertyPicker } from "./features/issue/board-controls";
import { TitleTooltips } from "./components/tooltip";
import { ToastViewport } from "./components/toast";
import { AppLoading } from "./components/empty-state";
import { GridLoader } from "./components/loader";
import { Text } from "./components/text";
import { BootScreen } from "./boot-screen";
import { Button } from "./components/button";
import { ErrorBoundary, SurfaceError } from "./components/error-boundary";
import { OverlayBoundary } from "./components/overlay-boundary";
import { installFocusObserver } from "./components/focus-dom";
import { ShortcutHelp, useLinearHotkeys } from "./features/navigation/shortcuts";
import { useRecordVisits } from "./features/navigation/recents";
import { RouteTitle } from "./features/navigation/route-title-updater";
import { BoardView } from "./routes/board-view";
import { recentBoards, type BoardScrollPositions } from "./lib/board-cache";
import { InboxHost, IssueHost, preloadIssueScreens } from "./routes/tree";
import {
  Sidebar,
  DeleteConfirm,
  StatusBar,
  StorageNotice,
  BoardHeader,
} from "./features/navigation/app-chrome";

const setupWizardChunk = loadable("setup-wizard", () => import("./features/setup/setup-wizard"), "skip");
const SetupWizard = lazyLoadable(setupWizardChunk, (m) => m.SetupWizard);
const paletteChunk = loadable("palette", () => import("./features/navigation/palette"));
const CommandPalette = lazyLoadable(paletteChunk, (m) => m.CommandPalette);
const IssueSearch = lazyLoadable(paletteChunk, (m) => m.IssueSearch);
const HelpMenu = lazyLoadable(paletteChunk, (m) => m.HelpMenu);
const preferencesChunk = loadable("preferences", () => import("./features/navigation/preferences"));
const Preferences = lazyLoadable(preferencesChunk, (m) => m.Preferences);
const epicSwitcherChunk = loadable("epic-switcher", () => import("./features/epics/epic-switcher"));
const EpicSwitcher = lazyLoadable(epicSwitcherChunk, (m) => m.EpicSwitcher);
const viewPeekChunk = loadable("view-peek", () => import("./features/views/view-peek"));
const ViewPeek = lazyLoadable(viewPeekChunk, (m) => m.ViewPeek);
const remindersChunk = loadable("reminders", () => import("./features/reminders/reminders"));
const ReminderPicker = lazyLoadable(remindersChunk, (m) => m.ReminderPicker);
const ReminderDelivery = lazyLoadable(remindersChunk, (m) => m.ReminderDelivery);
const personalControlsChunk = loadable("personal-controls", () => import("./features/issue/personal-controls"));
const AddBoard = lazyLoadable(personalControlsChunk, (m) => m.AddBoard);
const CreateIssue = lazyLoadable(personalControlsChunk, (m) => m.CreateIssue);
const IssueOptions = lazyLoadable(personalControlsChunk, (m) => m.IssueOptions);
const Relations = lazyLoadable(personalControlsChunk, (m) => m.Relations);
const Subscribers = lazyLoadable(personalControlsChunk, (m) => m.Subscribers);

const PALETTE_PAGES = new Set([
  "favorites", "boards", "views", "issues", "documents", "users", "help", "grouping", "ordering",
]);
type PalettePageName = "favorites" | "boards" | "views" | "issues" | "documents" | "users" | "help" | "grouping" | "ordering";
const isPalettePage = (overlay: string | null): overlay is PalettePageName => !!overlay && PALETTE_PAGES.has(overlay);
function Hotkeys() {
  useLinearHotkeys();
  useRecordVisits();
  return null;
}
// Router devtools load in development only; production builds drop the import.
const Devtools =
  process.env.NODE_ENV === "production"
    ? () => null
    : lazyLoadable(
        loadable("router-devtools", () => import("@tanstack/react-router-devtools"), "skip"),
        (m) => m.TanStackRouterDevtools,
      );

/** Waits for the boards, then for the router to show the address, so the first paint is the address's screen. Until then
 *  the boot shell (index.html #loading) stays over the page. A load that can't finish hands over to the boot screen, which
 *  stays up through its retries (BJ-277): a first sync's progress, or the error with what to do. */
export function App() {
  const ready = useStore((s) => s.boards.length > 0);
  const needsSetup = useStore((s) => s.needsSetup);
  const [opened, setOpened] = useState(() => get().boards.length > 0 && (isSnapshotHydrated() || router.state.matches.length > 0));
  const isOpened = opened || (ready && (isSnapshotHydrated() || router.state.matches.length > 0));
  useLayoutEffect(() => {
    // A first route load that fails is rethrown in render, so the app's error boundary shows it, not the splash forever.
    if (ready && !isOpened)
      router.load().then(
        () => setOpened(true),
        (error: unknown) =>
          setOpened(() => {
            throw error;
          }),
      );
  }, [ready, isOpened]);
  useEffect(() => {
    if (isOpened) startedUp();
  }, [isOpened]);
  if (needsSetup) return <Suspense fallback={<AppLoading className="h-screen" />}><SetupWizard initial={needsSetup} onComplete={reloadAfterSetup} /></Suspense>;
  if (!ready || !isOpened) return <Booting />;
  return (
    <AppRouterProvider>
      <RouterProvider router={router} InnerWrap={Shell} />
    </AppRouterProvider>
  );
}

let walking = false;
/** The app is on screen (Linear's `loadingDone` and LoadApplicationLayout's `Sr`): a minute on, a chunk reload's tries
 *  renew; and every lazy chunk is fetched at idle, while no navigation is under way and no menu is open. */
function startedUp() {
  if (walking) return;
  walking = true;
  chunkReload.loadingDone();
  // Warm the issue panel chunk right after first paint so clicking any ticket opens immediately.
  void preloadIssueScreens();
  void preloadAtIdle({ canPreload: () => router.state.status === "idle" && !get().overlay && !get().toolbar });
}

/** Before the app: the boot shell while nothing has gone wrong, else the boot screen. */
function Booting() {
  const loadError = useStore((s) => s.loadError);
  const waiting = useStore((s) => s.loadWaiting);
  const [retrying, setRetrying] = useState(false);
  if (!loadError) return <AppLoading className="h-screen" />;
  if (waiting) {
    const migrating = waiting === "migrating";
    return (
      <BootScreen role="status" title={migrating ? "Updating local database" : "Syncing your Jira boards"}>
        <div className="flex items-center gap-2 text-fg-3">
          <GridLoader variant="hourglass" size="regular" />
          <Text color="muted">{loadError}</Text>
        </div>
        <Text color="muted">
          {migrating
            ? "Optimizing your local cache for faster performance. This only takes a moment."
            : "The app opens as soon as your first board's first issues are in; the rest keep arriving."}
        </Text>
      </BootScreen>
    );
  }
  const retry = () => {
    setRetrying(true);
    void load().finally(() => setRetrying(false));
  };
  return (
    <BootScreen
      role="alert"
      title="Couldn't load your Jira data"
      actions={
        <Button
          variant="primary"
          size="medium"
          disabled={retrying}
          icon={retrying ? <GridLoader variant="pong" size="small" /> : undefined}
          onClick={retry}
        >
          {retrying ? "Trying again…" : "Try again"}
        </Button>
      }
    >
      <Text color="muted">{loadError}</Text>
      <Text color="muted">Retrying automatically…</Text>
    </BootScreen>
  );
}

const closeOverlay = () => ui.send({ type: "overlay.close" });
/** An overlay's name in a failure toast: "add-board" is "Add board". */
const overlayLabel = (overlay: string | null) => (overlay ? overlay[0]!.toUpperCase() + overlay.slice(1).replaceAll("-", " ") : "");

/** The frame every route renders inside: sidebar, the board header, the boards and the inbox kept mounted, overlays.
 *  `children` is the matched route: a side panel, an issue page or a document. It reads no selection: j/k re-renders the
 *  boards and the overlay host, never the sidebar or the chrome. */
function Shell({ children }: { children: ReactNode }) {
  useServerUpdates();
  const boards = useStore((s) => s.boards);
  const covered = useStore(boardsCovered);
  const sidebarHidden = useStore((s) => s.sidebarHidden);
  useEffect(() => installFocusObserver(() => get()), []);

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <a
        href="#skip-nav"
        className="sr-only focus:not-sr-only focus:fixed focus:top-[11px] focus:left-[11px] focus:z-50 focus:rounded-lg focus:bg-panel focus:p-4 focus:text-[13px] focus:text-fg focus:shadow-lg"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("skip-nav")?.focus({ preventScroll: true });
        }}
      >
        Skip to content
      </a>
      <Hotkeys />
      <RouteTitle />
      <div className="flex min-h-0 flex-1">
        <Sidebar boards={boards} />
        <TitleTooltips />
        <main
          tabIndex={-1}
          id="skip-nav"
          data-frame
          // Linear's mainPageMargin (8px, startup-root) on every free side; a collapsed sidebar's slot keeps the left one (BJ-276).
          // Below 880px Linear drops the frame and the collapsed slot's 8px (index.css).
          className={`relative my-2 mr-2 ${sidebarHidden ? "max-md:ml-2" : ""} flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border-[0.5px] border-frame bg-panel shadow-(--frame-shadow)`}
        >
          {!covered && <BoardHeader />}
          <div className="flex min-h-0 flex-1">
            <Boards boards={boards} covered={covered} />
            <InboxHost />
            <IssueHost />
            {children}
          </div>
        </main>
      </div>
      <Suspense fallback={null}>
        <ReminderDelivery />
      </Suspense>
      <InboxPushDelivery />
      <StorageNotice />
      <StatusBar />
      <ToastViewport />
      <Suspense fallback={null}>
        <ViewPeek />
      </Suspense>
      <Suspense>
        <Devtools position="bottom-right" />
      </Suspense>
      <Overlays />
      <DeleteConfirm />
    </div>
  );
}

/** The boards show unless an issue page, the inbox or the views list covers them. */
const boardsCovered = (s: ReturnType<typeof get>) =>
  (s.panel && !!s.selected && (s.view === "page" || !!s.document)) || s.inbox || s.epics;

/** The three most recently active boards stay mounted; only the active one shows the selection. */
const Boards = memo(function Boards({ boards, covered }: { boards: Board[]; covered: boolean }) {
  const boardId = useStore((s) => s.board);
  // Adjusted during render.
  const [recent, setRecent] = useState(() => [boardId]);
  const [scrollPositions] = useState<BoardScrollPositions>(() => new Map());
  if (recent[0] !== boardId) setRecent(recentBoards(recent, boardId));
  return boards
    .filter((b) => b.id === boardId || recent.includes(b.id))
    .map((b) => {
      const shown = !covered && b.id === boardId;
      return (
        // A board that fails to render shows its error in its own place; a hidden one shows nothing.
        <ErrorBoundary
          key={b.id}
          fallback={shown && <SurfaceError title={`Couldn't show ${b.name || "this board"}`} />}
        >
          <BoardView
            board={b}
            scrollPositions={scrollPositions}
            active={b.id === boardId}
            shown={shown}
            warm={shown || b.id === recent[1]}
          />
        </ErrorBoundary>
      );
    });
});

/** The overlay open now; a render error in it, above its own surface's boundary too, closes it with a toast. */
function Overlays() {
  const overlay = useStore((s) => s.overlay);
  // A menu opened by a shortcut acts on its captured target or the single focus resolver; with no overlay open, nothing is read.
  const target = useStore((s) => (s.overlay ? (s.target ?? resolveIssueKey(s, getFocus())) : null));
  const current = useStore((s) => (target ? s.issues.get(target) : undefined));
  return (
    <OverlayBoundary key={overlay} label={overlayLabel(overlay)} close={closeOverlay}>
      <Suspense fallback={null}>
        {overlay === "palette" && <CommandPalette />}
        {overlay === "search" && <IssueSearch />}
        {overlay === "shortcuts" && <ShortcutHelp />}
        {overlay === "add-board" && <AddBoard />}
        {overlay === "epics" && <EpicSwitcher />}
        {overlay === "preferences" && <Preferences />}
        {overlay === "help" && <HelpMenu />}
        {overlay !== "help" && isPalettePage(overlay) && <CommandPalette page={overlay} />}
        {current && overlay === "assign" && <PropertyPicker issue={current} field="assignee" />}
        {current && overlay === "status" && <PropertyPicker issue={current} field="status" />}
        {overlay === "create" && <CreateIssue />}
        {current &&
          (overlay === "priority" ||
            overlay === "type" ||
            overlay === "labels" ||
            overlay === "project" ||
            overlay === "milestone" ||
            overlay === "sprint" ||
            overlay === "estimate" ||
            overlay === "due") && <PropertyPicker issue={current} field={overlay} />}
        {current && overlay === "options" && <IssueOptions issue={current} />}
        {current && overlay === "reminder" && <ReminderPicker issue={current} />}
        {current && overlay === "relations" && <Relations issue={current} />}
        {current && overlay === "subscribers" && <Subscribers issue={current} />}
      </Suspense>
    </OverlayBoundary>
  );
}

export default App;
