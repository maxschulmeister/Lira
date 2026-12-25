import { beforeEach, describe, expect, test } from "bun:test";
import type { Screen } from "../features/navigation/navigation";
import { emptyOverlay } from "@lira/shared/saved-view-model";
import {
  captureReturn,
  clearFocus,
  closePeek,
  focusItem,
  getFocus,
  getPendingFocus,
  getSurfaceOrder,
  hasOpenLayer,
  isPeekOpen,
  isTargetVisible,
  noteKeyStep,
  PEEK_HOLD_MS,
  popFocusLayer,
  pushFocusLayer,
  releasePeekHold,
  removeFocusKey,
  renameFocusKey,
  resetFocusStore,
  resolveEscapeAction,
  resolveIssueKey,
  setHoveredItem,
  setInputModality,
  setSurfaceOrder,
  SURFACE_POLICY,
  syncFocusFromDom,
  syncFocusFromRoute,
  togglePeek,
  type FocusTarget,
} from "./focus-store";

function baseApp(overrides: Partial<Parameters<typeof resolveIssueKey>[0]> = {}) {
  return {
    panel: false,
    selected: null,
    document: null,
    inbox: false,
    epics: false,
    overlay: null,
    target: null,
    ...overrides,
  };
}

function baseEscapeApp(overrides: Partial<Parameters<typeof resolveEscapeAction>[0]> = {}) {
  return {
    columnSelection: new Set<string>(),
    sidebarOpen: false,
    document: null,
    direct: false,
    inbox: false,
    selected: null,
    panel: false,
    view: "side" as const,
    query: "",
    ...overrides,
  };
}

function baseScreen(overrides: Partial<Screen> = {}): Screen {
  return {
    board: 1,
    view: "side",
    selected: null,
    panel: false,
    document: null,
    inbox: false,
    epics: false,
    mine: false,
    person: null,
    personTab: "assigned",
    activeViewId: null,
    overlayFilters: emptyOverlay(),
    editorDraft: null,
    linkView: false,
    favorite: null,
    trail: null,
    direct: false,
    ...overrides,
  };
}

describe("focus-store", () => {
  beforeEach(() => {
    resetFocusStore();
  });

  test("focusItem sets active, increments revision, arms pendingFocus, and updates modality on step", () => {
    focusItem({ surface: "board", id: "TEST-1" }, "step");
    expect(getFocus().active).toEqual({ surface: "board", id: "TEST-1" });
    expect(getFocus().focusRevision).toBe(1);
    expect(getFocus().modality).toBe("keyboard");
    expect(getPendingFocus()).toEqual({
      target: { surface: "board", id: "TEST-1" },
      reason: "step",
      revision: 1,
    });
  });

  test("syncFocusFromDom adopts DOM focus without arming pendingFocus or incrementing revision", () => {
    syncFocusFromDom({ surface: "board", id: "TEST-2" });
    expect(getFocus().active).toEqual({ surface: "board", id: "TEST-2" });
    expect(getFocus().reason).toBe("dom-focus");
    expect(getFocus().focusRevision).toBe(0);
    expect(getPendingFocus()).toBeNull();
  });

  test("resolveIssueKey precedence: override > overlay target > panel open issue > modality-aware hover/active", () => {
    // 1. Resting hover ignored when modality is keyboard
    setHoveredItem({ surface: "board", id: "TEST-1" });
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    expect(resolveIssueKey(baseApp(), getFocus())).toBe("TEST-2");

    // 2. Moving pointer switches modality to pointer -> hover wins over board active
    setInputModality("pointer");
    expect(resolveIssueKey(baseApp(), getFocus())).toBe("TEST-1");

    // 3. committed-only / reorder policies ignore hover even in pointer mode
    expect(resolveIssueKey(baseApp(), getFocus(), { policy: "committed-only" })).toBe("TEST-2");
    expect(resolveIssueKey(baseApp(), getFocus(), { policy: "reorder" })).toBe("TEST-2");

    // 4. Open issue panel ALWAYS wins over background board hover
    expect(resolveIssueKey(baseApp({ panel: true, selected: "TEST-9" }), getFocus())).toBe("TEST-9");

    // 5. Sub-issue hover inside an open issue panel targets the sub-issue
    setHoveredItem({ surface: "sub-issues", id: "TEST-10" });
    expect(resolveIssueKey(baseApp({ panel: true, selected: "TEST-9" }), getFocus())).toBe("TEST-10");
    expect(resolveIssueKey(baseApp({ panel: true, selected: "TEST-9" }), getFocus(), { policy: "committed-only" })).toBe("TEST-9");

    // 6. Explicit menu override & overlay target beat everything
    expect(resolveIssueKey(baseApp({ panel: true, selected: "TEST-9", overlay: "options", target: "TEST-5" }), getFocus())).toBe("TEST-5");
    expect(resolveIssueKey(baseApp({ panel: true, selected: "TEST-9" }), getFocus(), { overrideKey: "TEST-7" })).toBe("TEST-7");

    // 7. Open document blocks issue shortcuts
    expect(resolveIssueKey(baseApp({ panel: true, selected: "TEST-9", document: "doc-1" }), getFocus())).toBeNull();

    // 8. Epics surface uses epics active/hover
    setHoveredItem({ surface: "epics", id: "EPIC-2" });
    focusItem({ surface: "epics", id: "EPIC-1" }, "step");
    expect(resolveIssueKey(baseApp({ epics: true }), getFocus())).toBe("EPIC-1");
    setInputModality("pointer");
    expect(resolveIssueKey(baseApp({ epics: true }), getFocus())).toBe("EPIC-2");

    // 9. Inbox surface uses active notification's mirrored issueKey
    focusItem({ surface: "inbox", id: "notif-1", issueKey: "TEST-4" }, "step");
    expect(resolveIssueKey(baseApp({ inbox: true }), getFocus())).toBe("TEST-4");
  });

  test("Peek follows keyboard steps and pointer hover automatically, and closes on hold release or layer open", () => {
    focusItem({ surface: "board", id: "TEST-1" }, "step");
    togglePeek("TEST-1", 1000);
    expect(isPeekOpen()).toBe(true);
    expect(getFocus().peek?.key).toBe("TEST-1");

    // Keyboard step updates peek automatically
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    expect(getFocus().peek?.key).toBe("TEST-2");

    // Pointer hover onto another board card updates peek automatically; leaving onto null keeps peek
    setHoveredItem({ surface: "board", id: "TEST-3" });
    expect(getFocus().peek?.key).toBe("TEST-3");
    setHoveredItem(null);
    expect(getFocus().peek?.key).toBe("TEST-3");

    // Short tap (< PEEK_HOLD_MS) keeps peek open; long hold (> PEEK_HOLD_MS) closes it
    releasePeekHold(1000 + PEEK_HOLD_MS - 10);
    expect(isPeekOpen()).toBe(true);
    releasePeekHold(1000 + PEEK_HOLD_MS + 10);
    expect(isPeekOpen()).toBe(false);

    // Opening a foreground layer closes peek
    togglePeek("TEST-3", 2000);
    expect(isPeekOpen()).toBe(true);
    const layerId = pushFocusLayer({
      kind: "dialog",
      element: () => null,
      close: () => {},
      returnElement: null,
      returnTarget: { surface: "board", id: "TEST-3" },
    });
    expect(isPeekOpen()).toBe(false);
    popFocusLayer(layerId);
  });

  test("setSurfaceOrder prunes stale active item and peek when filtered out or deleted", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2", "TEST-3"], true);
    expect(getSurfaceOrder("board")).toEqual(["TEST-1", "TEST-2", "TEST-3"]);

    focusItem({ surface: "board", id: "TEST-2" }, "step");
    togglePeek("TEST-2", 100);
    // Filter removes TEST-2
    setSurfaceOrder("board", ["TEST-1", "TEST-3"], true);
    expect(getFocus().active).toBeNull();
    expect(getFocus().peek).toBeNull();
  });

  test("revisiting an immutable order restores membership and reconciles stale focus", () => {
    const first = Object.freeze(["TEST-1", "TEST-2"]);
    const second = Object.freeze(["TEST-3"]);
    setSurfaceOrder("board", first, true);
    setSurfaceOrder("board", second, true);
    focusItem({ surface: "board", id: "TEST-3" }, "step");
    setHoveredItem({ surface: "board", id: "TEST-3" });
    togglePeek("TEST-3");

    setSurfaceOrder("board", first, true);
    expect(getSurfaceOrder("board")).toBe(first);
    expect(isTargetVisible({ surface: "board", id: "TEST-1" })).toBe(true);
    expect(isTargetVisible({ surface: "board", id: "TEST-3" })).toBe(false);
    expect(getFocus().active).toBeNull();
    expect(getFocus().hovered).toBeNull();
    expect(getFocus().peek).toBeNull();
    expect(getPendingFocus()).toBeNull();

    focusItem({ surface: "board", id: "TEST-2" }, "step");
    expect(resolveIssueKey(baseApp(), getFocus())).toBe("TEST-2");
  });

  test("an identical order still reconciles when reconciliation was deferred", () => {
    const order = Object.freeze(["TEST-1"]);
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    setHoveredItem({ surface: "board", id: "TEST-2" });
    togglePeek("TEST-2");
    setSurfaceOrder("board", order, false);
    expect(getFocus().active?.id).toBe("TEST-2");

    setSurfaceOrder("board", order, true);
    expect(getFocus().active).toBeNull();
    expect(getFocus().hovered).toBeNull();
    expect(getFocus().peek).toBeNull();
    expect(getPendingFocus()).toBeNull();

    focusItem({ surface: "board", id: "TEST-1" }, "step");
    setSurfaceOrder("board", [...order], true);
    expect(getSurfaceOrder("board")).toBe(order);
    expect(resolveIssueKey(baseApp(), getFocus())).toBe("TEST-1");
  });

  test("filtering out the hovered card returns issue shortcuts to the visible active card", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    setHoveredItem({ surface: "board", id: "TEST-1" });
    setInputModality("pointer");
    expect(resolveIssueKey(baseApp(), getFocus())).toBe("TEST-1");

    setSurfaceOrder("board", ["TEST-2"], true);
    expect(getFocus().hovered).toBeNull();
    expect(resolveIssueKey(baseApp(), getFocus())).toBe("TEST-2");
  });

  test("syncFocusFromRoute remembers panelReturn on open, updates on step, restores on close, and clears on route change", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    const board = baseScreen();
    const opened = baseScreen({ panel: true, selected: "TEST-2", view: "page" });
    syncFocusFromRoute(board, opened);
    expect(getFocus().panelReturn).toEqual({ surface: "board", id: "TEST-2" });

    // Following related issue TEST-1 updates panelReturn
    const followed = baseScreen({ panel: true, selected: "TEST-1", view: "page" });
    syncFocusFromRoute(opened, followed);
    expect(getFocus().panelReturn).toEqual({ surface: "board", id: "TEST-1" });

    // Closing panel restores focus to TEST-1
    syncFocusFromRoute(followed, board);
    expect(getFocus().active).toEqual({ surface: "board", id: "TEST-1" });
    expect(getFocus().reason).toBe("restore");

    // Switching to another board clears stale focus
    const board2 = baseScreen({ board: 2 });
    syncFocusFromRoute(board, board2);
    expect(getFocus().active).toBeNull();
    expect(getFocus().panelReturn).toBeNull();
  });

  test("closing the inbox's notification leaves no row focused, so the next J starts from the top", () => {
    syncFocusFromDom({ surface: "inbox", id: "group-1", issueKey: "TEST-1" });
    expect(getFocus().active).toEqual({ surface: "inbox", id: "group-1", issueKey: "TEST-1" });

    const pane = baseScreen({ inbox: true, panel: true, selected: "TEST-1", view: "side" });
    const root = baseScreen({ inbox: true });
    syncFocusFromRoute(pane, root);
    expect(getFocus().active).toBeNull();
    expect(getPendingFocus()).toBeNull();
  });

  test("a layer returns focus to the trigger that opened it, not to the item the page covered", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    const trigger = { name: "status row" } as unknown as HTMLElement;
    const page = { name: "main" } as unknown as HTMLElement;

    // The picker sits over an open issue: its trigger is the property row, and the board card behind the page is no address.
    const captured = captureReturn(
      { trigger, opener: page, openerTarget: null },
      { panel: true, active: { surface: "board", id: "TEST-2" }, layered: false },
    );
    expect(captured).toEqual({ returnElement: trigger, returnTarget: null, returnElementIsTrigger: true });

    const picker = pushFocusLayer({ kind: "menu", element: () => null, close: () => {}, ...captured });
    expect(popFocusLayer(picker).restore).toEqual({ kind: "element", element: trigger });
  });

  test("without a trigger, a layer still returns to the item that opened it", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    const captured = captureReturn(
      { trigger: null, opener: { name: "card" } as unknown as HTMLElement, openerTarget: { surface: "board", id: "TEST-2" } },
      { panel: false, active: { surface: "board", id: "TEST-1" }, layered: false },
    );
    expect(captured.returnTarget).toEqual({ surface: "board", id: "TEST-2" });
  });

  test("a trigger inside a card returns focus to the card, as it does today", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-2" }, "step");
    const captured = captureReturn(
      {
        trigger: { name: "status badge" } as unknown as HTMLElement,
        opener: { name: "status badge" } as unknown as HTMLElement,
        openerTarget: { surface: "board", id: "TEST-2" },
      },
      { panel: false, active: null, layered: false },
    );
    expect(captured.returnElementIsTrigger).toBe(false);
    const badge = pushFocusLayer({ kind: "menu", element: () => null, close: () => {}, ...captured });
    expect(popFocusLayer(badge).restore).toEqual({ kind: "target", target: { surface: "board", id: "TEST-2" } });
  });

  test("pushFocusLayer / popFocusLayer supports nested handoff and visibility check on close", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-2" }, "step");

    const menuId = pushFocusLayer({
      kind: "action-menu",
      element: () => null,
      close: () => {},
      returnElement: null,
      returnTarget: { surface: "board", id: "TEST-2" },
    });
    expect(hasOpenLayer()).toBe(true);

    // Menu opens a confirm dialog on top before menu unmounts (handoff)
    const dialogId = pushFocusLayer({
      kind: "dialog",
      element: () => null,
      close: () => {},
      returnElement: null,
      returnTarget: null,
    });
    const menuPop = popFocusLayer(menuId);
    expect(menuPop.restore).toBeNull();
    expect(hasOpenLayer()).toBe(true);

    // Dialog closes -> inherits menu's original returnTarget (TEST-2)
    const dialogPop = popFocusLayer(dialogId);
    expect(dialogPop.restore).toEqual({ kind: "target", target: { surface: "board", id: "TEST-2" } });
    expect(hasOpenLayer()).toBe(false);

    // If target was filtered out while layer was open -> returns clear instead of stale target
    const filterId = pushFocusLayer({
      kind: "popover",
      element: () => null,
      close: () => {},
      returnElement: null,
      returnTarget: { surface: "board", id: "TEST-2" },
    });
    setSurfaceOrder("board", ["TEST-1"], true);
    const filterPop = popFocusLayer(filterId);
    expect(filterPop.restore).toEqual({ kind: "clear" });
  });

  test("visibility rejects an action's focus destination filtered out before the last layer closes", () => {
    const opener = { surface: "board", id: "TEST-1" } satisfies FocusTarget;
    const destination = { ...opener, id: "TEST-2" };
    setSurfaceOrder("board", [opener.id, destination.id], true);
    focusItem(opener, "step");
    const layerId = pushFocusLayer({
      kind: "dialog",
      element: () => null,
      close: () => {},
      returnElement: null,
      returnTarget: opener,
    });

    focusItem(destination, "programmatic");
    expect(isTargetVisible(destination)).toBe(true);
    setSurfaceOrder("board", [opener.id], true);
    expect(getFocus().active).toEqual(destination);

    const closed = popFocusLayer(layerId);
    expect(hasOpenLayer()).toBe(false);
    expect(getFocus().focusRevision).not.toBe(closed.openedAtRevision);
    expect(closed.restore).toEqual({ kind: "target", target: opener });
    expect(isTargetVisible(destination)).toBe(false);
  });

  test("a picker that hands focus back to its trigger clears the active card it filtered out", () => {
    // Found by TLA-ts: j onto TEST-1, open the Filter value picker, hide TEST-1, Escape. The card stayed active off screen,
    // so S/A/P acted on an issue no longer shown.
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-1" }, "step");
    const trigger = { name: "filter value" } as unknown as HTMLElement;
    const picker = pushFocusLayer({
      kind: "menu",
      element: () => null,
      close: () => {},
      ...captureReturn(
        { trigger, opener: trigger, openerTarget: null },
        { panel: false, active: getFocus().active, layered: false },
      ),
    });

    setSurfaceOrder("board", ["TEST-2"], true);
    expect(getFocus().active).toEqual({ surface: "board", id: "TEST-1" });

    expect(popFocusLayer(picker).restore).toEqual({ kind: "element", element: trigger });
    expect(getFocus().active).toBeNull();
    expect(getPendingFocus()).toBeNull();
  });

  test("closing a layer keeps an active card that is still shown", () => {
    setSurfaceOrder("board", ["TEST-1", "TEST-2"], true);
    focusItem({ surface: "board", id: "TEST-1" }, "step");
    const trigger = { name: "display" } as unknown as HTMLElement;
    const picker = pushFocusLayer({ kind: "menu", element: () => null, close: () => {}, returnElement: trigger, returnElementIsTrigger: true, returnTarget: null });
    setSurfaceOrder("board", ["TEST-2", "TEST-1"], true);
    popFocusLayer(picker);
    expect(getFocus().active).toEqual({ surface: "board", id: "TEST-1" });
  });

  test("resolveEscapeAction enforces strict Escape precedence chain", () => {
    // 1. Topmost layer first
    const layerId = pushFocusLayer({
      kind: "dialog",
      element: () => null,
      close: () => {},
      returnElement: null,
      returnTarget: null,
    });
    expect(resolveEscapeAction(baseEscapeApp(), getFocus()).kind).toBe("layer");
    popFocusLayer(layerId);

    // 2. Peek before selection clear
    focusItem({ surface: "board", id: "TEST-1" }, "step");
    togglePeek("TEST-1", 100);
    expect(resolveEscapeAction(baseEscapeApp(), getFocus())).toEqual({ kind: "peek" });
    closePeek();

    // 3. Column multi-selection
    expect(resolveEscapeAction(baseEscapeApp({ columnSelection: new Set(["TEST-1"]) }), getFocus())).toEqual({
      kind: "column-selection",
    });

    // 4. Sidebar overlay
    expect(resolveEscapeAction(baseEscapeApp({ sidebarOpen: true }), getFocus())).toEqual({ kind: "sidebar" });
    expect(resolveEscapeAction(baseEscapeApp({ sidebarPeek: true }), getFocus())).toEqual({ kind: "sidebar" });

    // 5. Direct issue page stays
    expect(resolveEscapeAction(baseEscapeApp({ direct: true, panel: true, selected: "TEST-1" }), getFocus())).toEqual({
      kind: "stay",
    });

    // 6. Inbox full-page -> inbox-back; Inbox pane -> inbox-root
    expect(resolveEscapeAction(baseEscapeApp({ inbox: true, panel: true, selected: "TEST-1", view: "page" }), getFocus())).toEqual({
      kind: "inbox-back",
    });
    expect(resolveEscapeAction(baseEscapeApp({ inbox: true, panel: true, selected: "TEST-1", view: "side" }), getFocus())).toEqual({
      kind: "inbox-root",
    });

    // Checked inbox rows are let go first; behind the full page, the page goes back first.
    expect(resolveEscapeAction(baseEscapeApp({ inbox: true, panel: true, selected: "TEST-1", view: "side" }), getFocus(), true, true)).toEqual({
      kind: "inbox-checked",
    });
    expect(resolveEscapeAction(baseEscapeApp({ inbox: true, panel: true, selected: "TEST-1", view: "page" }), getFocus(), true, true)).toEqual({
      kind: "inbox-back",
    });

    // 7. Open panel/document/query -> ui-escape
    expect(resolveEscapeAction(baseEscapeApp({ panel: true, selected: "TEST-1" }), getFocus())).toEqual({
      kind: "ui-escape",
    });
    expect(resolveEscapeAction(baseEscapeApp({ query: "foo" }), getFocus())).toEqual({ kind: "ui-escape" });

    // 8. Active browsing focus -> clear-focus; nothing active -> noop
    expect(resolveEscapeAction(baseEscapeApp(), getFocus())).toEqual({ kind: "clear-focus" });
    clearFocus();
    expect(resolveEscapeAction(baseEscapeApp(), getFocus())).toEqual({ kind: "noop" });
  });

  test("renameFocusKey and removeFocusKey keep active, hovered, panelReturn, and peek consistent", () => {
    focusItem({ surface: "board", id: "LOCAL-1" }, "step");
    setHoveredItem({ surface: "board", id: "LOCAL-1" });
    togglePeek("LOCAL-1", 100);
    renameFocusKey("LOCAL-1", "TEST-99");
    expect(getFocus().active).toEqual({ surface: "board", id: "TEST-99" });
    expect(getFocus().hovered).toEqual({ surface: "board", id: "TEST-99" });
    expect(getFocus().peek?.key).toBe("TEST-99");

    removeFocusKey("TEST-99");
    expect(getFocus().active).toBeNull();
    expect(getFocus().hovered).toBeNull();
    expect(getFocus().peek).toBeNull();
  });

  test("SURFACE_POLICY distinguishes board/epics from inbox master-detail", () => {
    expect(SURFACE_POLICY.board).toEqual({ clearOnOutsideFocus: true, clearOnEmptyClick: true });
    expect(SURFACE_POLICY.epics).toEqual({ clearOnOutsideFocus: true, clearOnEmptyClick: true });
    expect(SURFACE_POLICY.inbox).toEqual({ clearOnOutsideFocus: false, clearOnEmptyClick: false });
    noteKeyStep();
    expect(getFocus().modality).toBe("keyboard");
  });
});
