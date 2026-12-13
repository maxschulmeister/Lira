/**
 * Single DOM bridge for LocalBoard's focus architecture.
 *
 * Owns:
 * - Ref-based focusable element registry (`registerFocusable`)
 * - Deterministic App→DOM focus delivery (`flushPendingFocus`, zero 500ms polling)
 * - Single root document observer (`installFocusObserver`) for modality, hover,
 *   Tab/`focusin` sync, empty-space `pointerdown` clear, Peek Space release, and
 *   topmost layer Escape/⌘K fallback
 * - React hooks `useFocusSurface` and `useFocusLayer`
 */
import { useEffectEvent, useLayoutEffect, useState, type RefObject } from "react";
import { setInteractionModality } from "react-aria-components";
import { isMac } from "./keycap";
import { ariaKeyboardAfter, keyboardModeAfter, modalityAfterMove, movedPointer, type PointerMove } from "./pointer-intent";
import {
  captureReturn,
  clearFocus,
  closePeek,
  focusItem,
  getFocus,
  getPendingFocus,
  hasOpenLayer,
  isTargetVisible,
  popFocusLayer,
  pushFocusLayer,
  releasePeekHold,
  sameTarget,
  setHoveredItem,
  setInputModality,
  setPendingFocus,
  setSurfaceOrder,
  SURFACE_POLICY,
  syncFocusFromDom,
  topFocusLayer,
  type FocusLayer,
  type FocusReason,
  type FocusSurface,
  type FocusTarget,
} from "../lib/focus-store";

export type AppFocusBlockerState = {
  readonly panel: boolean;
  readonly overlay: unknown;
  readonly toolbar: unknown;
};

const DEFAULT_APP_STATE: AppFocusBlockerState = { panel: false, overlay: null, toolbar: null };
let readAppState: () => AppFocusBlockerState = () => DEFAULT_APP_STATE;

/** Whether focus is lost as a popup closes, so handing it back to the opener is ours to do. */
function isFocusLost(active: object | null, body: object, popup: { contains(node: never): boolean } | null) {
  return !active || active === body || !!popup?.contains(active as never);
}

const INTERACTIVE_BLOCKER =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"], [role="menu"], [role="alertdialog"]';
const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="alertdialog"], [data-popover]';

const registry = new Map<string, HTMLElement>();
let applyingFocus = false;
let returningNode: HTMLElement | null = null;
let flushScheduled = false;
let inertRetryFrame = 0;
let keyboardFlag = false;

/** Whether the last input was a key, not a pointer that moved since (Linear's `isKeyboardModeRef`). */
export const isKeyboardMode = () => keyboardFlag;

export const focusRegistryKey = (surface: FocusSurface, id: string) => `${surface}:${id}`;

/** True synchronously while `focus-dom.ts` is restoring focus to `target` (prevents hover cards from reopening). */
export const isFocusReturn = (target: EventTarget | null) => target !== null && target === returningNode;

function focusElement(node: HTMLElement | null | undefined, opts?: { preventScroll?: boolean; asReturn?: boolean }) {
  if (!node || !node.isConnected) return;
  applyingFocus = true;
  if (opts?.asReturn) returningNode = node;
  try {
    node.focus(opts?.preventScroll ? { preventScroll: true } : undefined);
  } finally {
    applyingFocus = false;
    if (opts?.asReturn) returningNode = null;
  }
}

/** Resolves any DOM element (or descendant) to its logical `FocusTarget`. */
export function resolveDomTarget(el: Element | null): FocusTarget | null {
  if (!el) return null;
  const sub = el.closest<HTMLElement>("[data-sub-issue]");
  if (sub?.dataset.subIssue) return { surface: "sub-issues", id: sub.dataset.subIssue };
  const row = el.closest<HTMLElement>('[role="row"][data-key]');
  if (row?.dataset.key) return { surface: "board", id: row.dataset.key };
  const epic = el.closest<HTMLElement>("[data-epic-row]");
  if (epic?.dataset.epicRow) return { surface: "epics", id: epic.dataset.epicRow };
  const inbox = el.closest<HTMLElement>("[data-inbox-row]");
  if (inbox?.dataset.inboxRow) {
    return {
      surface: "inbox",
      id: inbox.dataset.inboxRow,
      issueKey: inbox.dataset.issueKey || undefined,
    };
  }
  return null;
}

/** Whether `el` is the focusable root of a collection row (not an inner button/badge inside it). */
function isRowFocusRoot(el: Element, target: FocusTarget): boolean {
  switch (target.surface) {
    case "board":
      return el.matches('[role="row"][data-key]');
    case "epics":
      return el.matches("[data-epic-row] a") || el.matches("[data-epic-row]");
    case "inbox":
      return el.matches("[data-inbox-row]");
    case "sub-issues":
      return el.matches("[data-sub-issue] a") || el.matches("[data-sub-issue]");
  }
}

/** Blurs `document.activeElement` if it is currently on a registered collection item. */
function blurActiveCollectionItem() {
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (active instanceof HTMLElement && resolveDomTarget(active)) {
    applyingFocus = true;
    try {
      active.blur();
    } finally {
      applyingFocus = false;
    }
  }
}

/**
 * Registers or unregisters a focusable DOM node for `target`.
 * - On mount: if `pendingFocus` matches `target`, schedules immediate delivery.
 * - On unmount: if this exact node was the active item while no layer/panel is open
 *   (e.g. cross-column move or `Mod+B` layout swap), arms `pendingFocus` so the
 *   replacement node receives focus as soon as it commits.
 */
export function registerFocusable(target: FocusTarget, node: HTMLElement | null): (() => void) | void {
  const key = focusRegistryKey(target.surface, target.id);
  if (node) {
    const prev = registry.get(key);
    registry.set(key, node);
    const cleanup = () => {
      if (registry.get(key) === node) registry.delete(key);
    };
    const pending = getPendingFocus();
    if (pending && sameTarget(pending.target, target)) {
      scheduleFlush();
      return cleanup;
    }
    // If the active item's DOM node was replaced (e.g. Mod+B layout toggle or cross-column move),
    // re-deliver DOM focus to the new node automatically.
    const current = getFocus();
    const app = readAppState();
    if (
      prev !== node &&
      sameTarget(current.active, target) &&
      current.layers.length === 0 &&
      !app.panel &&
      !app.overlay &&
      !app.toolbar &&
      typeof document !== "undefined" &&
      document.activeElement !== node
    ) {
      setPendingFocus({ target, reason: "restore", revision: current.focusRevision });
      scheduleFlush();
    }
    return cleanup;
  }
  const existing = registry.get(key);
  if (existing && !existing.isConnected) {
    registry.delete(key);
  }
}

function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    flushPendingFocus();
  });
}

/**
 * Delivers `pendingFocus` to its registered DOM node once visible and un-inerted.
 * Uses a microtask by default and at most one `requestAnimationFrame` if React Aria's
 * `ModalOverlay` is still tearing down `inert` during the same frame.
 */
export function flushPendingFocus(surface?: FocusSurface): void {
  if (typeof document === "undefined") return;
  const pending = getPendingFocus();
  if (!pending) return;
  if (surface && pending.target.surface !== surface) return;

  const current = getFocus();
  if (!sameTarget(current.active, pending.target)) {
    setPendingFocus(null);
    return;
  }
  const app = readAppState();
  if (current.layers.length > 0 || app.overlay || app.toolbar) return;
  if (app.panel && pending.target.surface !== "inbox" && pending.target.surface !== "sub-issues") return;

  const ae = document.activeElement;
  if (ae instanceof Element && ae.closest(INTERACTIVE_BLOCKER) && !resolveDomTarget(ae)) return;

  const node = registry.get(focusRegistryKey(pending.target.surface, pending.target.id));
  if (!node || !node.isConnected) return;
  if (node.getClientRects().length === 0) return;

  // If React Aria's ModalOverlay hasn't lifted `inert` yet in this commit, wait one animation frame.
  if (node.closest("[inert]")) {
    if (!inertRetryFrame && typeof requestAnimationFrame !== "undefined") {
      inertRetryFrame = requestAnimationFrame(() => {
        inertRetryFrame = 0;
        flushPendingFocus(surface);
      });
    }
    return;
  }

  if (pending.reason === "step" || pending.reason === "restore") {
    setInteractionModality("keyboard");
  }
  if (pending.reason === "step" || pending.reason === "programmatic") {
    node.scrollIntoView({ block: "nearest" });
  }
  focusElement(node, { preventScroll: true, asReturn: pending.reason === "restore" });
  if (document.activeElement === node) {
    setPendingFocus(null);
  }
}

/**
 * Installs the single root document/window focus & pointer observer.
 * Called once in `App.tsx` `Shell`.
 */
export function installFocusObserver(getAppState: () => AppFocusBlockerState = () => DEFAULT_APP_STATE): () => void {
  readAppState = getAppState;
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};

  let ariaKeyboard = false;
  let lastPointer: { x: number; y: number } | null = null;
  const mac = isMac();

  const onKeyDown = (event: KeyboardEvent) => {
    keyboardFlag = keyboardModeAfter(keyboardFlag, event);
    ariaKeyboard = ariaKeyboardAfter(ariaKeyboard, event, mac);

    // Topmost layer Escape fallback when focus rests on body/padding, plus ⌘K closing an open action-menu (BJ-221).
    const top = topFocusLayer();
    if (top && !event.defaultPrevented) {
      const isEsc =
        event.key === "Escape" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
      const isCommandK =
        top.kind === "action-menu" &&
        event.key.toLowerCase() === "k" &&
        (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
        !event.altKey &&
        !event.shiftKey;
      if (isCommandK) {
        event.preventDefault();
        event.stopPropagation();
        top.close();
      } else if (isEsc) {
        const box = top.element();
        // A Select's list or a date picker's month (React Aria's popovers, portalled out of the layer's box) closes itself first.
        const ownPopup = event.target instanceof Element && !!event.target.closest('[data-surface="select"], [data-surface="date-picker"]');
        if (!ownPopup && (!box || !box.contains(event.target as Node))) {
          event.preventDefault();
          event.stopPropagation();
          top.close();
        }
      }
    }
  };

  const onPointerMoveCapture = (event: Event) => {
    const move = event as PointerEvent;
    const firstOrMoved =
      movedPointer(move) ||
      lastPointer === null ||
      move.clientX !== lastPointer.x ||
      move.clientY !== lastPointer.y;
    lastPointer = { x: move.clientX, y: move.clientY };
    keyboardFlag = keyboardModeAfter(keyboardFlag, move);
    if (!firstOrMoved) return;
    setInputModality("pointer");
    const target = resolveDomTarget(event.target instanceof Element ? event.target : null);
    setHoveredItem(target);
  };

  const onPointerMoveBubble = (event: Event) => {
    const move = event as Event & PointerMove;
    const was = ariaKeyboard;
    ariaKeyboard = ariaKeyboardAfter(ariaKeyboard, move, mac);
    if (modalityAfterMove(was, move) === "keep") setInteractionModality("keyboard");
  };

  const onPressCapture = (event: Event) => {
    ariaKeyboard = ariaKeyboardAfter(ariaKeyboard, event as Event & PointerMove, mac);
  };

  const onPointerLeaveDoc = () => setHoveredItem(null);

  const onFocusIn = (event: FocusEvent) => {
    if (applyingFocus || getPendingFocus()) return;
    const current = getFocus();
    const app = readAppState();
    if (current.layers.length > 0 || app.overlay || app.toolbar) return;
    const el = event.target instanceof Element ? event.target : null;
    if (!el || el.closest(OVERLAY_SELECTOR)) return;

    const target = resolveDomTarget(el);
    if (app.panel) {
      if (target?.surface === "sub-issues") {
        syncFocusFromDom(target);
      } else if (current.active?.surface === "sub-issues") {
        syncFocusFromDom(null);
      }
      return;
    }
    if (target && isRowFocusRoot(el, target)) {
      syncFocusFromDom(target);
    } else if (current.active && SURFACE_POLICY[current.active.surface].clearOnOutsideFocus) {
      syncFocusFromDom(null);
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    onPressCapture(event);
    if (event.button !== 0) return;
    const current = getFocus();
    const app = readAppState();
    if (current.layers.length > 0 || app.panel || app.overlay || app.toolbar) return;
    const el = event.target instanceof Element ? event.target : null;
    if (!el || el.closest(OVERLAY_SELECTOR)) return;

    const target = resolveDomTarget(el);
    if (!target && current.active && SURFACE_POLICY[current.active.surface].clearOnEmptyClick) {
      clearFocus();
      blurActiveCollectionItem();
    }
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === " ") releasePeekHold(Date.now());
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") closePeek();
  };

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("pointermove", onPointerMoveCapture, true);
  window.addEventListener("mousemove", onPointerMoveCapture, true);
  document.addEventListener("pointermove", onPointerMoveBubble);
  document.addEventListener("mousemove", onPointerMoveBubble);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("pointerup", onPressCapture, true);
  document.addEventListener("mousedown", onPressCapture, true);
  document.addEventListener("mouseup", onPressCapture, true);
  document.addEventListener("focusin", onFocusIn, true);
  document.documentElement.addEventListener("pointerleave", onPointerLeaveDoc);
  document.addEventListener("keyup", onKeyUp);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    if (inertRetryFrame) {
      cancelAnimationFrame(inertRetryFrame);
      inertRetryFrame = 0;
    }
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("pointermove", onPointerMoveCapture, true);
    window.removeEventListener("mousemove", onPointerMoveCapture, true);
    document.removeEventListener("pointermove", onPointerMoveBubble);
    document.removeEventListener("mousemove", onPointerMoveBubble);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("pointerup", onPressCapture, true);
    document.removeEventListener("mousedown", onPressCapture, true);
    document.removeEventListener("mouseup", onPressCapture, true);
    document.removeEventListener("focusin", onFocusIn, true);
    document.documentElement.removeEventListener("pointerleave", onPointerLeaveDoc);
    document.removeEventListener("keyup", onKeyUp);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/**
 * React hook for collection surfaces (BoardView, EpicsScreen, InboxList):
 * publishes the visible ordered IDs for reconciliation and flushes pending DOM focus
 * when the surface becomes shown.
 */
export function useFocusSurface(
  surface: FocusSurface,
  orderedIds: readonly string[],
  opts: { readonly active: boolean; readonly shown: boolean },
): void {
  useLayoutEffect(() => {
    if (!opts.active) return;
    setSurfaceOrder(surface, orderedIds, opts.shown);
  }, [surface, orderedIds, opts.active, opts.shown]);

  useLayoutEffect(() => {
    if (opts.active && opts.shown) flushPendingFocus(surface);
  }, [surface, opts.active, opts.shown]);
}

/**
 * React hook replacing `useReturnFocus` + `useOpenActionMenu` across Dialog, MenuSurface,
 * Popover, and ActionMenu. Pushes a `FocusLayer` on mount, pops on unmount, and restores
 * focus deterministically via logical `returnTarget` (or `returnElement`) with zero polling.
 */
export function useFocusLayer({
  ref,
  kind,
  close,
  returnTo,
}: {
  ref: RefObject<HTMLElement | null>;
  kind: FocusLayer["kind"];
  close: () => void;
  returnTo?: RefObject<HTMLElement | null>;
}): HTMLElement | null {
  const [opener] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null,
  );
  const closeLatest = useEffectEvent(close);

  useLayoutEffect(() => {
    const trigger = returnTo?.current ?? null;
    const current = getFocus();
    const app = readAppState();
    const captured = captureReturn(
      { trigger, opener, openerTarget: resolveDomTarget(opener) },
      { panel: app.panel, active: current.active, layered: current.layers.length > 0 },
    );

    const id = pushFocusLayer({
      kind,
      element: () => ref.current,
      close: () => closeLatest(),
      ...captured,
    });

    return () => {
      const result = popFocusLayer(id);
      const after = getFocus();
      // If an action moved focus explicitly (e.g. Edit into comment editor, or CreateIssue focusing a new card),
      // respect that destination instead of restoring the old opener.
      const movedByAction = after.focusRevision !== result.openedAtRevision;
      if (movedByAction) {
        if (after.layers.length === 0 && after.active && !isTargetVisible(after.active)) {
          clearFocusAndBlur(after.active.surface);
          return;
        }
        scheduleFlush();
        return;
      }
      if (!result.restore) return;
      if (typeof document === "undefined") return;
      if (!isFocusLost(document.activeElement, document.body, result.popup)) return;

      if (result.restore.kind === "clear") {
        clearFocus();
        blurActiveCollectionItem();
      } else if (result.restore.kind === "target") {
        focusItem(result.restore.target, "restore");
        scheduleFlush();
      } else if (result.restore.kind === "element") {
        const el = result.restore.element;
        const restoreEl = () => {
          if (!el.isConnected) return;
          if (!isFocusLost(document.activeElement, document.body, result.popup)) return;
          if (el.closest("[inert]")) {
            requestAnimationFrame(() => {
              if (el.isConnected && isFocusLost(document.activeElement, document.body, result.popup)) {
                focusElement(el, { asReturn: true });
              }
            });
            return;
          }
          focusElement(el, { asReturn: true });
        };
        queueMicrotask(restoreEl);
      }
    };
  }, [ref, kind, opener, returnTo]);

  return opener;
}

/** Exposes blur helper for explicit clear actions (e.g. Escape clearing board selection). */
export function clearFocusAndBlur(surface?: FocusSurface): void {
  clearFocus(surface);
  blurActiveCollectionItem();
}

/** Scrolls a registered collection node into view without stealing DOM focus (e.g. Inbox master-detail open). */
export function scrollRegisteredNode(surface: FocusSurface, id: string): void {
  const node = registry.get(focusRegistryKey(surface, id));
  if (node?.isConnected) node.scrollIntoView({ block: "nearest" });
}

/** Exposes focus-and-flush helper for imperative keyboard steps (j/k/arrows). */
export function focusItemAndDeliver(target: FocusTarget, reason: Exclude<FocusReason, "dom-focus" | "clear">): void {
  focusItem(target, reason);
  flushPendingFocus(target.surface);
}

/** Resets DOM bridge state (unit tests only). */
export function resetFocusDomForTests(): void {
  registry.clear();
  applyingFocus = false;
  returningNode = null;
  flushScheduled = false;
  if (inertRetryFrame && typeof cancelAnimationFrame !== "undefined") {
    cancelAnimationFrame(inertRetryFrame);
    inertRetryFrame = 0;
  }
}

export { hasOpenLayer };
