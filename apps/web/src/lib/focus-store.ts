/**
 * Single source of truth for ephemeral interactive focus, hover, modality, Peek,
 * panel return memory, and foreground modal layers across Lira.
 *
 * Ownership boundary:
 * - `store.selected` + `store.panel` own ONLY the durable URL-routed open issue
 *   (`panel === true` => `selected !== null`; `panel === false` => `selected === null`).
 * - `focus-store.ts` owns the browsing cursor across Board, List, Saved Views, Epics,
 *   Inbox, and Sub-issues, plus non-modal Peek and foreground layer focus return.
 *
 * Pure module (zero DOM dependency): every transition and resolver is unit-testable
 * directly under `bun test`. DOM delivery lives in `apps/web/src/components/focus-dom.ts`.
 */
import { useSyncExternalStore } from "react";

/** Structural slice of navigation Screen needed by `syncFocusFromRoute` (keeps `lib/focus-store` free of app imports). */
export type FocusRouteScreen = {
  readonly board: number;
  readonly view: "side" | "page";
  readonly selected: string | null;
  readonly panel: boolean;
  readonly document: string | null;
  readonly inbox: boolean;
  readonly epics: boolean;
  readonly mine: boolean;
  readonly person: string | null;
  readonly personTab: string;
  readonly activeViewId: string | null;
};

/** Structural slice of app State needed by `resolveIssueKey`. */
export type FocusIssueState = {
  readonly panel: boolean;
  readonly selected: string | null;
  readonly document: string | null;
  readonly inbox: boolean;
  readonly epics: boolean;
  readonly overlay: string | null;
  readonly target: string | null;
};

/** Structural slice of app State needed by `resolveEscapeAction`. */
export type FocusEscapeState = {
  readonly columnSelection: ReadonlySet<string>;
  readonly sidebarOpen: boolean;
  readonly sidebarPeek?: boolean;
  readonly document: string | null;
  readonly direct: boolean;
  readonly inbox: boolean;
  readonly selected: string | null;
  readonly panel: boolean;
  readonly view: "side" | "page";
  readonly query: string;
};

export type FocusSurface = "board" | "epics" | "inbox" | "sub-issues";

export type FocusTarget =
  | { readonly surface: "board"; readonly id: string }
  | { readonly surface: "epics"; readonly id: string }
  | { readonly surface: "inbox"; readonly id: string; readonly issueKey?: string }
  | { readonly surface: "sub-issues"; readonly id: string };

export type InputModality = "keyboard" | "pointer";

export type FocusReason = "step" | "dom-focus" | "restore" | "programmatic" | "clear";

export type SurfacePolicy = {
  /** Tabbing onto a non-item control clears `active` (true for board/epics; false for inbox master-detail). */
  readonly clearOnOutsideFocus: boolean;
  /** Clicking empty space clears `active` (true for board/epics; false for inbox). */
  readonly clearOnEmptyClick: boolean;
};

export const SURFACE_POLICY: Record<FocusSurface, SurfacePolicy> = {
  board: { clearOnOutsideFocus: true, clearOnEmptyClick: true },
  epics: { clearOnOutsideFocus: true, clearOnEmptyClick: true },
  inbox: { clearOnOutsideFocus: false, clearOnEmptyClick: false },
  "sub-issues": { clearOnOutsideFocus: true, clearOnEmptyClick: false },
};

export type FocusLayer = {
  readonly id: symbol;
  readonly kind: "dialog" | "menu" | "popover" | "palette" | "action-menu";
  readonly element: () => HTMLElement | null;
  readonly close: () => void;
  /** Captured opener DOM node (or explicit returnTo) for non-row openers. */
  returnElement: HTMLElement | null;
  /** `returnElement` is the trigger the layer was opened from: focus returns to it, not to the inferred target. */
  returnElementIsTrigger: boolean;
  /** Captured logical FocusTarget at open time — survives DOM unmount/remount (e.g. cross-column move). */
  returnTarget: FocusTarget | null;
  /** `focusState.focusRevision` at open time; if changed before close, an action moved focus explicitly. */
  openedAtRevision: number;
};

export type PeekState = { readonly key: string; readonly openedAt: number } | null;

export type PendingFocus = {
  readonly target: FocusTarget;
  readonly reason: Exclude<FocusReason, "dom-focus" | "clear">;
  readonly revision: number;
} | null;

export type FocusState = {
  readonly active: FocusTarget | null;
  readonly focusRevision: number;
  readonly reason: FocusReason;
  readonly hovered: FocusTarget | null;
  readonly modality: InputModality;
  readonly panelReturn: FocusTarget | null;
  readonly layers: readonly FocusLayer[];
  readonly peek: PeekState;
};

export type TargetPolicy = "issue-action" | "committed-only" | "reorder" | "peek";

export type EscapeAction =
  | { readonly kind: "layer"; readonly layer: FocusLayer }
  | { readonly kind: "peek" }
  | { readonly kind: "column-selection" }
  | { readonly kind: "sidebar" }
  | { readonly kind: "stay" }
  | { readonly kind: "inbox-back" }
  | { readonly kind: "inbox-checked" }
  | { readonly kind: "inbox-root" }
  | { readonly kind: "ui-escape" }
  | { readonly kind: "clear-focus" }
  | { readonly kind: "noop" };

export const PEEK_HOLD_MS = 250;

const INITIAL: FocusState = {
  active: null,
  focusRevision: 0,
  reason: "clear",
  hovered: null,
  modality: "pointer",
  panelReturn: null,
  layers: [],
  peek: null,
};

let state: FocusState = INITIAL;
let pendingFocus: PendingFocus = null;
const listeners = new Set<() => void>();
const peekHydraters = new Set<(key: string) => void>();
const surfaceOrders = new Map<FocusSurface, readonly string[]>();

export function sameTarget(a: FocusTarget | null | undefined, b: FocusTarget | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.surface !== b.surface || a.id !== b.id) return false;
  return a.surface !== "inbox" || b.surface !== "inbox" || a.issueKey === b.issueKey;
}

function emit() {
  for (const listener of listeners) listener();
}

function setState(next: FocusState) {
  if (next === state) return;
  const prevPeekKey = state.peek?.key;
  state = next;
  emit();
  if (next.peek && next.peek.key !== prevPeekKey) {
    for (const hydrate of peekHydraters) hydrate(next.peek.key);
  }
}

/** Subscribes to Peek key changes so the app can hydrate the peeked issue without circular imports. */
export function onPeekKey(fn: (key: string) => void): () => void {
  peekHydraters.add(fn);
  return () => peekHydraters.delete(fn);
}

export const getFocus = (): FocusState => state;
export const getPendingFocus = (): PendingFocus => pendingFocus;
export function setPendingFocus(next: PendingFocus): void {
  pendingFocus = next;
}

export function subscribeFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFocus<T>(selector: (s: FocusState) => T): T {
  return useSyncExternalStore(
    subscribeFocus,
    () => selector(state),
    () => selector(INITIAL),
  );
}

/**
 * Granular selector for collection views: returns the active item ID only when
 * `active.surface === surface` (and `enabled !== false`), else `null`.
 * Pointer hover (`hovered`) never notifies subscribers of this hook -> 0 re-renders on mousemove.
 */
export function useSurfaceActiveKey(surface: FocusSurface, enabled = true): string | null {
  return useFocus((s) => (enabled && s.active?.surface === surface ? s.active.id : null));
}

export function usePeekKey(): string | null {
  return useFocus((s) => s.peek?.key ?? null);
}

export function useHasOpenLayer(): boolean {
  return useFocus((s) => s.layers.length > 0);
}

// --- Focus transitions ---

/** Sets the single active item and arms pending DOM focus delivery. */
export function focusItem(target: FocusTarget, reason: Exclude<FocusReason, "dom-focus" | "clear">): void {
  const revision = state.focusRevision + 1;
  const peek =
    state.peek && target.surface === "board" && state.peek.key !== target.id
      ? { ...state.peek, key: target.id }
      : state.peek;
  pendingFocus = { target, reason, revision };
  setState({
    ...state,
    active: target,
    focusRevision: revision,
    reason,
    modality: reason === "step" ? "keyboard" : state.modality,
    peek,
  });
}

/** Syncs `active` from browser-initiated DOM focus (Tab / click on item). Never arms `pendingFocus`. */
export function syncFocusFromDom(target: FocusTarget | null): void {
  if (sameTarget(state.active, target)) return;
  pendingFocus = null;
  const peek =
    state.peek && target?.surface === "board" && state.peek.key !== target.id
      ? { ...state.peek, key: target.id }
      : target === null
        ? null
        : state.peek;
  setState({
    ...state,
    active: target,
    reason: target ? "dom-focus" : "clear",
    peek,
  });
}

/** Clears the active browsing item (Escape, empty-space click, Tab off, filtered-out/deleted). */
export function clearFocus(surface?: FocusSurface): void {
  if (surface && state.active && state.active.surface !== surface) return;
  pendingFocus = null;
  if (state.active === null && state.peek === null) return;
  setState({
    ...state,
    active: null,
    reason: "clear",
    peek: null,
  });
}

// --- Pointer & modality transitions ---

export function setHoveredItem(target: FocusTarget | null): void {
  if (sameTarget(state.hovered, target)) return;
  const peek =
    state.peek && target?.surface === "board" && state.peek.key !== target.id
      ? { ...state.peek, key: target.id }
      : state.peek;
  setState({ ...state, hovered: target, peek });
}

export function setInputModality(modality: InputModality): void {
  if (state.modality === modality) return;
  setState({ ...state, modality });
}

export function noteKeyStep(): void {
  setInputModality("keyboard");
}

// --- Surface visibility & ordering ---

export function setSurfaceOrder(surface: FocusSurface, orderedIds: readonly string[], reconcile: boolean): void {
  const previous = surfaceOrders.get(surface);
  if (previous !== orderedIds &&
      (previous?.length !== orderedIds.length || !previous.every((id, i) => id === orderedIds[i])))
    surfaceOrders.set(surface, orderedIds);
  if (!reconcile) return;
  const visible = orderedIds;
  let next = state;
  if (next.active?.surface === surface && !visible.includes(next.active.id) && next.layers.length === 0) {
    pendingFocus = null;
    next = { ...next, active: null, reason: "clear" };
  }
  if (next.hovered?.surface === surface && !visible.includes(next.hovered.id)) {
    next = { ...next, hovered: null };
  }
  if (next.peek && surface === "board" && !visible.includes(next.peek.key)) {
    next = { ...next, peek: null };
  }
  if (next !== state) setState(next);
}

export function getSurfaceOrder(surface: FocusSurface): readonly string[] {
  return surfaceOrders.get(surface) ?? [];
}

export function isTargetVisible(target: FocusTarget): boolean {
  const order = surfaceOrders.get(target.surface);
  // If the surface hasn't published yet (e.g. hidden board remounting), treat as eligible so restore can pin it.
  return !order || order.includes(target.id);
}

// --- Route & data lifecycle hooks ---

export function setPanelReturn(target: FocusTarget | null): void {
  if (sameTarget(state.panelReturn, target)) return;
  setState({ ...state, panelReturn: target });
}

export function restoreFocusFromPanel(): void {
  const ret = state.panelReturn;
  if (!ret) return;
  const visible = surfaceOrders.get(ret.surface);
  if (visible && visible.length > 0 && !visible.includes(ret.id)) {
    clearFocus(ret.surface);
    return;
  }
  focusItem(ret, "restore");
}

/**
 * Keeps ephemeral focus in sync with durable route transitions in `app-navigation.ts`.
 * - Opening an issue panel/page records `panelReturn` and closes Peek.
 * - Stepping issues while panel is open updates `panelReturn` so Escape lands on the last viewed issue.
 * - Closing an issue panel/page back to the same collection restores focus to `panelReturn`.
 * - Closing the inbox's notification clears its row.
 * - Switching board / saved view / My Issues / Epics / Inbox clears stale browsing focus and Peek.
 */
export function syncFocusFromRoute(prev: FocusRouteScreen, next: FocusRouteScreen): void {
  const routeChanged =
    prev.board !== next.board ||
    prev.epics !== next.epics ||
    prev.inbox !== next.inbox ||
    prev.activeViewId !== next.activeViewId ||
    prev.mine !== next.mine ||
    prev.person !== next.person ||
    prev.personTab !== next.personTab;

  // 1. Issue opened or changed while panel is open (outside Inbox).
  if (next.panel && next.selected && !next.inbox) {
    const surface: FocusSurface = next.epics ? "epics" : "board";
    const panelReturn: FocusTarget = { surface, id: next.selected };
    // Full page covers the list; clear any pending browsing focus so hidden board cannot steal focus.
    if (next.view === "page" || next.document) pendingFocus = null;
    setState({
      ...state,
      panelReturn,
      peek: null,
      // When opening a full page or switching routes, clear stale hover/active from another surface.
      ...(routeChanged ? { active: null, hovered: null, reason: "clear" as const } : {}),
    });
    return;
  }

  // 2. The inbox's notification closed back to its root: no row is the one the user is on any more, so none keeps its ring
  // (Linear focuses nothing there; the next J starts from the top).
  if (prev.inbox && prev.panel && !next.panel && next.inbox) {
    if (state.active?.surface === "inbox") {
      pendingFocus = null;
      setState({ ...state, active: null, reason: "clear" });
    }
    return;
  }

  // 3. Issue closed back to its underlying Board/List/Epics collection.
  if (prev.panel && !next.panel && !next.inbox && !routeChanged) {
    const surface: FocusSurface = next.epics ? "epics" : "board";
    const key = prev.selected ?? (state.panelReturn?.surface === surface ? state.panelReturn.id : null);
    if (key) {
      const target: FocusTarget = { surface, id: key };
      const visible = surfaceOrders.get(surface);
      if (visible && visible.length > 0 && !visible.includes(key)) {
        clearFocus(surface);
      } else {
        focusItem(target, "restore");
      }
    }
    return;
  }

  // 4. Collection route changed (different board, view, inbox, epics, person) -> clear stale focus & Peek.
  if (routeChanged) {
    pendingFocus = null;
    if (state.active !== null || state.hovered !== null || state.peek !== null || state.panelReturn !== null) {
      setState({
        ...state,
        active: null,
        hovered: null,
        peek: null,
        panelReturn: null,
        reason: "clear",
      });
    }
  }
}

/** Renames an optimistic local issue key to its server-assigned Jira key across all focus fields. */
export function renameFocusKey(from: string, to: string): void {
  if (from === to) return;
  const renameTarget = (t: FocusTarget | null): FocusTarget | null => {
    if (!t) return null;
    if (t.surface === "inbox") return t.issueKey === from ? { ...t, issueKey: to } : t;
    return t.id === from ? { ...t, id: to } : t;
  };
  const nextActive = renameTarget(state.active);
  const nextHovered = renameTarget(state.hovered);
  const nextReturn = renameTarget(state.panelReturn);
  const nextPeek = state.peek?.key === from ? { ...state.peek, key: to } : state.peek;
  for (const layer of state.layers) {
    if (layer.returnTarget) layer.returnTarget = renameTarget(layer.returnTarget);
  }
  if (pendingFocus) {
    const renamed = renameTarget(pendingFocus.target);
    if (renamed) pendingFocus = { ...pendingFocus, target: renamed };
  }
  if (
    nextActive === state.active &&
    nextHovered === state.hovered &&
    nextReturn === state.panelReturn &&
    nextPeek === state.peek
  ) {
    return;
  }
  setState({ ...state, active: nextActive, hovered: nextHovered, panelReturn: nextReturn, peek: nextPeek });
}

/** Removes a deleted issue key from active, hovered, panelReturn, and peek. */
export function removeFocusKey(key: string): void {
  const matches = (t: FocusTarget | null) =>
    !!t && (t.surface === "inbox" ? t.issueKey === key : t.id === key);
  const activeGone = matches(state.active);
  const hoveredGone = matches(state.hovered);
  const returnGone = matches(state.panelReturn);
  const peekGone = state.peek?.key === key;
  if (pendingFocus && matches(pendingFocus.target)) pendingFocus = null;
  if (!activeGone && !hoveredGone && !returnGone && !peekGone) return;
  setState({
    ...state,
    active: activeGone ? null : state.active,
    reason: activeGone ? "clear" : state.reason,
    hovered: hoveredGone ? null : state.hovered,
    panelReturn: returnGone ? null : state.panelReturn,
    peek: peekGone ? null : state.peek,
  });
}

// --- Foreground Layer Stack ---

/** What a layer opened from: the trigger its owner named (a menu's anchor, a popover's button) and the node that held focus. */
export type ReturnCapture<E> = {
  readonly trigger: E | null;
  readonly opener: E | null;
  /** The collection item `opener` is, when it is one (`resolveDomTarget`). */
  readonly openerTarget: FocusTarget | null;
};

export type ReturnAddress<E> = {
  readonly returnElement: E | null;
  readonly returnTarget: FocusTarget | null;
  /** `returnElement` is the trigger the layer was opened from, so it outranks the target (which is only a fallback). */
  readonly returnElementIsTrigger: boolean;
};

/**
 * The address a closing layer hands focus back to.
 * - The trigger the owner names (a menu's anchor, a popover's button) is where focus returns when the layer was opened
 *   from something that is not itself an item: what the user opened the layer from, while the item the surface last
 *   focused is only where the keyboard was (Linear returns a picker to its property row, not to the page under it).
 * - The collection item the opener is, or an opener that is one, comes first: a card's badge menu returns to its card.
 * - Else the active item — never while an issue page covers that item's list, where the item is hidden and the address
 *   would be a guess.
 */
export function captureReturn<E>(
  source: ReturnCapture<E>,
  context: { readonly panel: boolean; readonly active: FocusTarget | null; readonly layered: boolean },
): ReturnAddress<E> {
  const returnTarget = source.openerTarget ?? (context.panel || context.layered ? null : context.active);
  return {
    returnElement: source.trigger ?? source.opener,
    returnTarget,
    returnElementIsTrigger: !!source.trigger && !source.openerTarget,
  };
}

/** A layer to push; only a trigger the owner names marks its element as the address focus returns to. */
export type FocusLayerInput = Omit<FocusLayer, "id" | "openedAtRevision" | "returnElementIsTrigger"> & {
  readonly returnElementIsTrigger?: boolean;
};

export function pushFocusLayer(layer: FocusLayerInput): symbol {
  const id = Symbol(layer.kind);
  const entry: FocusLayer = {
    returnElementIsTrigger: false,
    ...layer,
    id,
    openedAtRevision: state.focusRevision,
  };
  setState({
    ...state,
    layers: [...state.layers, entry],
    peek: null,
  });
  return id;
}

export type LayerPopResult = {
  readonly restore:
    | { readonly kind: "target"; readonly target: FocusTarget }
    | { readonly kind: "element"; readonly element: HTMLElement }
    | { readonly kind: "clear" }
    | null;
  readonly popup: HTMLElement | null;
  readonly openedAtRevision: number;
};

/**
 * Pops a mounted foreground layer.
 * - If a child layer sits above this layer (menu-to-dialog handoff), transfers this layer's
 *   return address onto the child and returns `restore: null`.
 * - Otherwise returns the restore directive for `focus-dom.ts` to execute once the layer releases.
 */
export function popFocusLayer(id: symbol): LayerPopResult {
  const idx = state.layers.findIndex((l) => l.id === id);
  if (idx < 0) return { restore: null, popup: null, openedAtRevision: state.focusRevision };
  const layer = state.layers[idx]!;
  const popup = layer.element();
  const nextLayers = [...state.layers.slice(0, idx), ...state.layers.slice(idx + 1)];

  // Handoff: if a child layer opened on top of us before we closed, hand our return address to it.
  const child = nextLayers[idx];
  if (child) {
    child.returnElement = layer.returnElement;
    child.returnElementIsTrigger = layer.returnElementIsTrigger;
    child.returnTarget = layer.returnTarget;
    child.openedAtRevision = layer.openedAtRevision;
    setState({ ...state, layers: nextLayers });
    return { restore: null, popup, openedAtRevision: layer.openedAtRevision };
  }

  // The last layer closing settles what `setSurfaceOrder` left alone while it was open: an active item filtered out meanwhile
  // loses its ring, whatever the layer hands focus back to (a picker returns to its trigger, not to the item).
  const stranded = nextLayers.length === 0 && state.active !== null && !isTargetVisible(state.active);
  if (stranded) pendingFocus = null;
  setState({ ...state, layers: nextLayers, ...(stranded ? { active: null, reason: "clear" as const } : {}) });

  // If a parent layer remains underneath, restore to the child's opener inside that parent.
  if (nextLayers.length > 0) {
    return {
      restore: layer.returnElement ? { kind: "element", element: layer.returnElement } : null,
      popup,
      openedAtRevision: layer.openedAtRevision,
    };
  }

  // Stack is now empty: the trigger the layer was opened from, else the item it covered.
  if (layer.returnElement && layer.returnElementIsTrigger) {
    return {
      restore: { kind: "element", element: layer.returnElement },
      popup,
      openedAtRevision: layer.openedAtRevision,
    };
  }
  if (layer.returnTarget) {
    return {
      restore: isTargetVisible(layer.returnTarget)
        ? { kind: "target", target: layer.returnTarget }
        : { kind: "clear" },
      popup,
      openedAtRevision: layer.openedAtRevision,
    };
  }
  return {
    restore: layer.returnElement ? { kind: "element", element: layer.returnElement } : null,
    popup,
    openedAtRevision: layer.openedAtRevision,
  };
}

export const topFocusLayer = (): FocusLayer | undefined => state.layers.at(-1);
export const hasOpenLayer = (): boolean => state.layers.length > 0;

// --- Non-modal View Peek ---

export function togglePeek(key: string | undefined, now = Date.now()): void {
  if (state.peek) {
    setState({ ...state, peek: null });
    return;
  }
  if (!key) return;
  setState({ ...state, peek: { key, openedAt: now } });
}

export function releasePeekHold(now = Date.now()): void {
  if (state.peek && now - state.peek.openedAt > PEEK_HOLD_MS) {
    setState({ ...state, peek: null });
  }
}

export function closePeek(): void {
  if (!state.peek) return;
  setState({ ...state, peek: null });
}

export const isPeekOpen = (): boolean => state.peek !== null;

// --- Pure Target Resolution & Escape Policy ---

/**
 * Pure, single-source-of-truth issue target resolver across all 9 surfaces.
 * Performs ZERO DOM queries.
 *
 * Precedence:
 * 1. Explicit menu/acting override (`opts.overrideKey`) or open overlay's captured `app.target`.
 * 2. When an Issue Panel / Full Page is open (`app.panel && !app.document`):
 *    - Sub-issue hover/focus if `policy !== "committed-only"` and `hovered/active` is `"sub-issues"`.
 *    - Otherwise ALWAYS the open issue (`app.selected`) — never a background board card.
 * 3. When on Epics (`app.epics && !app.panel`):
 *    - Pointer-hovered epic when `modality === "pointer"` and `policy !== "committed-only"`, else active epic.
 * 4. When on Inbox (`app.inbox`):
 *    - Open pane's issue (`app.panel && app.selected`) or active inbox item's `issueKey`.
 * 5. When browsing Board / List / Saved Views (`!app.panel && !app.document && !app.inbox && !app.epics`):
 *    - Pointer-hovered board card when `modality === "pointer"` and `policy !== "committed-only"`,
 *    - Else active board card (`focus.active?.surface === "board"`).
 */
export function resolveIssueKey(
  app: FocusIssueState,
  focus: Pick<FocusState, "active" | "hovered" | "modality">,
  opts?: { readonly overrideKey?: string | null; readonly policy?: TargetPolicy },
): string | null {
  const policy = opts?.policy ?? "issue-action";
  if (opts?.overrideKey) return opts.overrideKey;
  if (app.overlay && app.target) return app.target;
  if (app.document) return null;

  // 1. Open Issue Panel / Page (or Inbox pane).
  if (app.panel) {
    if (policy !== "committed-only") {
      if (focus.modality === "pointer" && focus.hovered?.surface === "sub-issues") return focus.hovered.id;
      if (focus.active?.surface === "sub-issues") return focus.active.id;
    }
    return app.selected;
  }

  // 2. Inbox root (no open pane).
  if (app.inbox) {
    if (focus.active?.surface === "inbox") return focus.active.issueKey ?? null;
    return null;
  }

  // 3. Epics page.
  if (app.epics) {
    if (policy !== "committed-only" && focus.modality === "pointer" && focus.hovered?.surface === "epics") {
      return focus.hovered.id;
    }
    return focus.active?.surface === "epics" ? focus.active.id : null;
  }

  // 4. Board / List / Saved Views.
  if (policy !== "committed-only" && policy !== "reorder" && focus.modality === "pointer" && focus.hovered?.surface === "board") {
    return focus.hovered.id;
  }
  if (focus.active?.surface === "board") return focus.active.id;
  // For Peek / Enter when nothing is keyboard-selected, allow hovered board card even if modality is still "keyboard"
  // only when hovered is set and active is null? No: if modality is "keyboard", a resting cursor must NOT hijack.
  // If user moved pointer onto a card, modality is "pointer" and handled above.
  return null;
}

/**
 * Pure Escape precedence chain across all layers and surfaces.
 * 1. Topmost foreground layer (Dialog / Menu / Popover / Palette / ActionMenu)
 * 2. Non-modal View Peek
 * 3. Column multi-selection (`columnSelection`)
 * 4. Narrow-viewport sidebar overlay (`sidebarOpen`) or the floating sidebar (`sidebarPeek`)
 * 5. Direct-opened issue page (`direct && !document && !inbox`) -> stay
 * 6. Inbox full-page issue -> back to inbox pane
 * 7. Checked inbox rows -> let go of them
 * 8. Inbox split pane (or selected notification) -> inbox root
 * 9. Open document / issue panel / active search query -> `ui.send({ type: "escape" })`
 * 10. Active browsing focus on Board / List / Epics -> `clearFocus()`
 */
export function resolveEscapeAction(
  app: FocusEscapeState,
  focus: Pick<FocusState, "layers" | "peek" | "active">,
  hasSelectedInboxRow = false,
  hasCheckedInboxRows = false,
): EscapeAction {
  const top = focus.layers.at(-1);
  if (top) return { kind: "layer", layer: top };
  if (focus.peek) return { kind: "peek" };
  if (app.columnSelection.size) return { kind: "column-selection" };
  if (app.sidebarOpen || app.sidebarPeek) return { kind: "sidebar" };
  if (app.direct && !app.document && !app.inbox) return { kind: "stay" };
  if (app.inbox && app.panel && app.selected && app.view === "page" && !app.document) return { kind: "inbox-back" };
  if (app.inbox && !app.document && hasCheckedInboxRows) return { kind: "inbox-checked" };
  if (app.inbox && !app.document && (app.panel || hasSelectedInboxRow || focus.active?.surface === "inbox")) {
    return { kind: "inbox-root" };
  }
  if (app.document || app.panel || app.query) return { kind: "ui-escape" };
  if (focus.active) return { kind: "clear-focus" };
  return { kind: "noop" };
}

/** Resets all store and registry state (unit tests only). */
export function resetFocusStore(): void {
  state = INITIAL;
  pendingFocus = null;
  surfaceOrders.clear();
}
