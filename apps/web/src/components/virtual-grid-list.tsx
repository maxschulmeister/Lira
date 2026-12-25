import {
  createContext,
  memo,
  startTransition,
  use,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  Button,
  CollectionRendererContext,
  DefaultCollectionRenderer,
  DropIndicator,
  GridList,
  GridListItem,
  isTextDropItem,
  useDragAndDrop,
  type CollectionRenderer,
  type DropTarget,
} from "react-aria-components";
import { dragItem } from "../lib/clipboard";
import { registerFocusable } from "./focus-dom";
import { getFocus, type FocusSurface } from "../lib/focus-store";

/**
 * A React Aria `GridList` windowed within the scroll container it sits in (BJ-111), with React Aria's drag and drop.
 *
 * React Aria gives the rows their grid semantics (`row`/`gridcell`, so a card's badges and links are valid children), the
 * roving tab stop Linear's board items have, keyboard and screen-reader drag and drop, and the native mouse drag.
 *
 * Not React Aria's `Virtualizer`, which needs the collection to own its scroll container and places every row and drop
 * indicator absolutely: lists and swimlanes window many groups against one shared scroller with sticky headers, and Linear's
 * board opens a gap where a card will land (IssueList `Ll`), which an absolutely placed indicator can't do. So the window
 * is ours, through React Aria's own seam for it (`CollectionRendererContext`): the collection holds every item, built once,
 * and only the rows near the viewport render, in flow between spacers. The selected, focused, dragged and drop-target rows
 * always render, at their place in the list, so selection scrolling, menu anchors, focus and an in-flight drag keep their
 * element. A scroll never changes the collection, so the rows already mounted never re-render (Linear's board column is
 * windowed the same way, IssueList.CUOYX8Am.js `ju`/`wu`).
 *
 * Moving between rows is the app's, not React Aria's: its ↑/↓/←/→ (and j/k) shortcuts move the selection, which is Linear's
 * focused item, so the keys React Aria's grid would take for its own focus pass to them (`passRowKeysToShortcuts`). The selection
 * is the app's alone: React Aria's grid has no selection (`selectionMode` none), and each row draws the app's as
 * `data-selected`/`aria-selected`. A grid whose selection React Aria may not change can't be handed to it: after a drop that
 * adds rows to a list, React Aria selects them, and a controlled selection that ignores the change re-renders it forever
 * (React error #185, the whole app gone). A drag of a selected row carries every selected row of its list, as Linear's board does.
 */

/** Keys React Aria's grid moves its own focus with (and stops); the app's shortcuts answer them instead. */
const NAVIGATION = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

/**
 * For a React Aria grid's `onKeyDownCapture`: a navigation key pressed on a row, or on a control in it, goes to the app's
 * shortcuts (the document's listeners) instead of React Aria, which would move its own focus and stop the key there. Keys
 * in a field, menu or dialog inside the row stay theirs.
 */
export function passRowKeysToShortcuts(event: KeyboardEvent) {
  if (ownsKey(event.target as HTMLElement) && isShortcutKey(event)) passToShortcuts(event);
}

/**
 * Whether a key on `target` is the app's: on an item row (React Aria gives each its `data-key`) or a control in it, outside any
 * field, menu or dialog there. A drop target of React Aria's keyboard drag is a row too, but has no key: its arrows pick
 * where the drag lands and must never also move the app's selection.
 */
export function ownsKey(target: Pick<Element, "closest">) {
  return !!target.closest("[role=row][data-key]") && !target.closest('input, textarea, [contenteditable="true"], [role=dialog], [role=menu], [role=listbox]');
}

/** A key React Aria's grid takes for its own focus or selection: the arrows, Home/End, Page Up/Down and ⌘A/Ctrl+A. */
export const isShortcutKey = (event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey">) =>
  NAVIGATION.has(event.key) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a");

/**
 * Whether the focused element is a row (or a control in one) that hands this key to the app's shortcuts (`passRowKeysToShortcuts`).
 * The hotkey manager's own input check walks up from focus and finds React Aria's `role=grid`, which owns the arrows (⇧ too), so
 * the shortcuts must let such a key through themselves (BJ-374: ⇧→ "Go to linked pull request" and ↑/↓/←/→ on a focused card).
 */
export const rowHandsKey = (event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey">, focused: Pick<Element, "closest"> | null | undefined) =>
  !!focused && isShortcutKey(event) && ownsKey(focused);

/** Hands a key to the document's shortcut listeners, which React Aria's handlers would stop it reaching. */
function passToShortcuts(event: KeyboardEvent) {
  event.stopPropagation();
  const { key, code, altKey, ctrlKey, metaKey, shiftKey, repeat } = event;
  const copy = new globalThis.KeyboardEvent("keydown", { key, code, altKey, ctrlKey, metaKey, shiftKey, repeat, bubbles: true, cancelable: true });
  if (!document.dispatchEvent(copy)) event.preventDefault();
}

type DropTargetDelegate = NonNullable<Parameters<typeof useDragAndDrop>[0]["dropTargetDelegate"]>;
type Row = { key: string; top: number; bottom: number };
type Gap = { top: number; height: number };
export type DropSpot = { key: string; position: "before" | "after" };

/**
 * Where a drop at `y` lands among the mounted `rows` (in order, relative to the list's top), ignoring the gap already opened
 * for the current target: rows below the gap are measured where they sit without it, so opening the gap never moves the
 * target (no flicker). A collapsed row (the dragged one, `bottom === top`) is skipped. Null: the list is empty.
 */
export function dropSpotAt(y: number, rows: readonly Row[], gap: Gap | null): DropSpot | null {
  const live = rows.filter((r) => r.bottom > r.top);
  if (!live.length) return null;
  if (gap) y = y >= gap.top + gap.height ? y - gap.height : Math.min(y, gap.top);
  for (const r of live) {
    const shift = gap && r.top >= gap.top - 0.5 ? gap.height : 0;
    if (y < (r.top + r.bottom) / 2 - shift) return { key: r.key, position: "before" };
  }
  return { key: live.at(-1)!.key, position: "after" };
}

/** Each item's top in a list (`at(count)` is `total`, its height), without an array per item: an unmeasured item takes the
 *  estimate, so a lookup costs a search among the measured ones that differ from it. */
export type Offsets = { readonly count: number; readonly total: number; at: (index: number) => number };

const keyIndexes = new WeakMap<readonly string[], Map<string, number>>();
/** Each key's place in `keys`, built once per keys array. */
function indexesOf(keys: readonly string[]) {
  let index = keyIndexes.get(keys);
  if (!index) {
    index = new Map();
    for (let i = 0; i < keys.length; i++) index.set(keys[i]!, i);
    keyIndexes.set(keys, index);
  }
  return index;
}

/** The offsets of `keys`, each `estimate` tall unless `heights` measured it. */
export function offsetsOf(keys: readonly string[], heights: ReadonlyMap<string, number>, estimate: number): Offsets {
  const count = keys.length;
  const measured: [index: number, delta: number][] = [];
  if (heights.size) {
    const index = indexesOf(keys);
    for (const [key, height] of heights) {
      const i = index.get(key);
      if (i !== undefined && height !== estimate) measured.push([i, height - estimate]);
    }
  }
  if (!measured.length) return { count, total: count * estimate, at: (i) => i * estimate };
  measured.sort((a, b) => a[0] - b[0]);
  // `before[j]`: what the measured items ahead of the j-th add to the estimate.
  const places = measured.map(([i]) => i), before: number[] = [];
  let sum = 0;
  for (const [, delta] of measured) {
    before.push(sum);
    sum += delta;
  }
  return {
    count,
    total: count * estimate + sum,
    at: (i) => {
      let lo = 0, hi = places.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (places[mid]! < i) lo = mid + 1;
        else hi = mid;
      }
      return i * estimate + (lo < places.length ? before[lo]! : sum);
    },
  };
}

/** The items `[start, end)` that reach into `top`–`bottom`. */
export function windowOf(offsets: Offsets, top: number, bottom: number): [number, number] {
  const count = offsets.count;
  // The first item whose bottom reaches `top`, then the first from there whose top reaches `bottom`.
  let lo = 0, hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets.at(mid + 1) < top) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets.at(mid) < bottom) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo];
}

/** The part of a list's box its scroller shows, relative to the list's top (it may start above 0 or end past the list). */
export type Viewport = { top: number; bottom: number };

/** Overscan behind the scroll, and the least a mounted range may cover past the viewport before it moves (Linear: 400). */
const NEAR = 400;
/** The most overscan ahead of the scroll, and the farthest a mounted range may reach past the viewport (Linear: 1200). */
const FAR = 1200;

/**
 * The items to mount for `view`, Linear's board column window (IssueList.CUOYX8Am.js `wu.rangeForViewport`): the mounted
 * `current` range stays while it still covers 400px past either edge of the viewport and reaches no more than 1200px past
 * it, so most scroll frames change nothing and render nothing. A new range overscans 400px behind the scroll and, ahead of
 * it, the viewport's height or twice the scroll step, between 400px and 1200px. `previousTop` is the viewport's last top
 * (its direction and speed); null before the first measure.
 */
export function rangeFor(offsets: Offsets, current: readonly [number, number] | null, view: Viewport, previousTop: number | null): [number, number] {
  const { count, total } = offsets;
  if (current) {
    const end = Math.min(current[1], count), from = offsets.at(Math.min(current[0], end)), to = offsets.at(end);
    if (from <= Math.max(0, view.top - NEAR) && to >= Math.min(total, view.bottom + NEAR) && from >= view.top - FAR && to <= view.bottom + FAR)
      return [Math.min(current[0], end), end];
  }
  const step = previousTop === null ? 0 : view.top - previousTop;
  const ahead = Math.min(FAR, Math.max(NEAR, view.bottom - view.top, Math.abs(step) * 2));
  return step < 0 ? windowOf(offsets, view.top - ahead, view.bottom + NEAR) : windowOf(offsets, view.top - NEAR, view.bottom + ahead);
}

/** Whether the mounted `range` shows everything the viewport does: if not, moving it can't wait (Linear's urgent update). */
export function covers(offsets: Offsets, range: readonly [number, number] | null, view: Viewport) {
  const { count, total } = offsets;
  const top = Math.max(0, view.top), bottom = Math.min(total, view.bottom);
  if (bottom <= top) return true;
  if (!range) return false;
  const end = Math.min(range[1], count);
  return offsets.at(Math.min(range[0], end)) <= top && offsets.at(end) >= bottom;
}

/**
 * Whether a drop at `target` is allowed in a list of `count` rows: between rows, never onto one; the list itself (its root)
 * only when it has no row to land by. React Aria's keyboard drag steps through every allowed target, so an allowed root in a
 * list with rows was a stop past its first and last rows that dropped at the end, which read as ↑ wrapping to the bottom.
 */
export function dropOperation(target: DropTarget, count: number): "move" | "cancel" {
  if (target.type === "root") return count ? "cancel" : "move";
  return target.dropPosition === "on" ? "cancel" : "move";
}

/** The key a drop at `target` lands before, among `keys` with the dragged ones left out; undefined is the end. */
export function landsBefore(target: DropTarget, keys: readonly string[], dragged: ReadonlySet<string>): string | undefined {
  if (target.type === "root") return undefined;
  const at = keys.indexOf(String(target.key));
  if (at < 0) return undefined;
  const from = target.dropPosition === "after" ? at + 1 : at;
  return keys.slice(from).find((k) => !dragged.has(k));
}

/**
 * What a drag of `picked` does, as Linear's IssueList drag (`_l`): with any multi-selected row among them it carries every
 * selected row of the list, mounted or not (React Aria knows only the mounted ones), in list order; else it carries just
 * `picked` and clears the selection. The focused row (`selected`) is not part of the selection, as Linear's
 * `selectedItems` leaves out its focused item.
 */
export function dragOf(
  keys: readonly string[],
  picked: readonly string[],
  selection: ReadonlySet<string>,
): { moving: string[]; clearsSelection: boolean } {
  if (!picked.some((key) => selection.has(key))) return { moving: [...picked], clearsSelection: selection.size > 0 };
  const set = new Set(picked);
  return { moving: keys.filter((key) => selection.has(key) || set.has(key)), clearsSelection: false };
}
const NO_KEYS: ReadonlySet<string> = new Set();
/**
 * The row to focus after a drag was cancelled: React Aria's keyboard drag (Enter on the row's drag button) puts focus back on that
 * button once it ends (DragManager `cancel()`, after `onDragEnd`), where Enter would pick the card up again. Linear has no drag
 * button: after Escape mid-drag its card keeps focus and Enter opens it (live Linear, 16 Nov 2026, RAJ-68), so focus goes back to
 * the row (BJ-369). Null when focus is anywhere else.
 */
export const rowAfterCancel = <E extends Pick<Element, "closest" | "matches">>(active: E | null | undefined) =>
  active?.matches("[data-drag-button]") ? active.closest<HTMLElement>("[role=row]") : null;

/** For a React Aria list drag's `onDragEnd`: a cancelled drag hands focus from the row's drag button back to the row. */
export function refocusRowAfterCancel(event: { dropOperation: string }) {
  if (event.dropOperation === "cancel") queueMicrotask(() => rowAfterCancel(document.activeElement)?.focus());
}

/** A draggable row's drag button: React Aria's, visually hidden, for screen readers and its keyboard drag. Pair it with
 *  `refocusRowAfterCancel`. */
export const DragButton = () => <Button slot="drag" data-drag-button className="sr-only" />;

/** What a drag of `moving` carries: each row's key under the lists' own type, which an in-app drop reads, and its link. */
export const listDragItems = (drop: Pick<ListDrop, "type" | "link">, moving: string[]) =>
  moving.map((key) => dragItem(drop.type, key, drop.link(key)));

/** Drag and drop between every list sharing `type`: rows move by a drop, never onto another row. */
export type ListDrop = {
  /** The drag type the lists share; a list accepts only drags of its own type. */
  type: string;
  /** Dropped `keys` land before `before`, or at the end. */
  onDrop: (keys: string[], before: string | undefined) => void;
  /** The image under the pointer while dragging. */
  renderPreview: (keys: string[]) => ReactNode;
  /** Empties the list's `selectedKeys`: a drag of a row outside them leaves them, as Linear's drag start does. */
  clearSelection: () => void;
  /** The row's URL, which a drag carries as a link for drops outside the app (Linear's `dragData`). */
  link: (key: string) => string;
};

/** The space to leave above each mounted item (`indices`, ascending) so it sits at its offset, then the space below the last. */
export function flowOf(offsets: Offsets, indices: readonly number[]): { rows: { index: number; gap: number }[]; tail: number } {
  let cursor = 0;
  const rows = indices.map((index) => {
    const gap = offsets.at(index) - offsets.at(cursor);
    cursor = index + 1;
    return { index, gap };
  });
  return { rows, tail: offsets.total - offsets.at(cursor) };
}

/** The items to render: the window `[start, end)` and every `pinned` index outside it, ascending (DOM order is list order). */
export function mountedIndices(start: number, end: number, pinned: Iterable<number>): number[] {
  const outside = new Set([...pinned].filter((index) => index >= 0 && (index < start || index >= end)));
  return [
    ...[...outside].filter((index) => index < start).sort((a, b) => a - b),
    ...Array.from({ length: end - start }, (_, index) => start + index),
    ...[...outside].filter((index) => index >= end).sort((a, b) => a - b),
  ];
}

/**
 * The rows React Aria shows selected: `selectedKeys` and the app's `selected` item, when it is one of this list's (`index`).
 * The selection moving between other lists leaves this one's set, and so its rows, untouched.
 */
export function chosenKeys(selectedKeys: ReadonlySet<string> | undefined, selected: string | null, keys: readonly string[]): Set<string> {
  const set = new Set(selectedKeys);
  if (selected !== null && keys.includes(selected)) set.add(selected);
  return set;
}

/** What the list's collection renderer needs to window it: keys in order, offsets, the range and the keys always rendered. */
type Window = {
  keys: readonly string[];
  offsets: Offsets;
  start: number;
  end: number;
  pinned: readonly (string | null)[];
  footer: ReactNode;
};
const WindowContext = createContext<Window | null>(null);
/** False while the list is hidden: its rows stay mounted but leave the focus registry, so focus goes only to a row on screen. */
const LiveContext = createContext(true);

type RootProps = ComponentProps<CollectionRenderer["CollectionRoot"]>;
type CollectionNode = RootProps["collection"] extends Iterable<infer N> ? N : never;

/** React Aria's collection renderer, windowed: the mounted rows, each after the space the rows above it would take. */
function WindowRoot({ collection, persistedKeys, renderDropIndicator }: RootProps) {
  const w = use(WindowContext);
  if (!w) throw new Error("The windowed renderer renders inside VirtualGridList");
  const index = indexesOf(w.keys);
  const pinned = [...w.pinned, ...(persistedKeys ?? [])].map((key) => (key == null ? -1 : (index.get(String(key)) ?? -1)));
  const { rows, tail } = flowOf(w.offsets, mountedIndices(w.start, w.end, pinned));
  return (
    <>
      {rows.map(({ index, gap }) => {
        const node = collection.getItem(w.keys[index]!);
        return node ? (
          <WindowItem key={node.key} gap={gap}>
            <WindowRow node={node} renderDropIndicator={renderDropIndicator} />
          </WindowItem>
        ) : null;
      })}
      {tail > 0 && <Spacer height={tail} />}
      {w.footer != null && (
        // The footer (e.g. column "+" button) sits inside GridList for drop geometry, not as a collection item;
        // stop synthetic onFocus bubbling (Chromium/keyboard Tab) and mousedown focus-to-grid-ancestor (WebKit)
        // so React Aria's useSelectableCollection does not hijack focus onto row 0.
        <div
          role="row"
          className="ui-virtual-footer"
          onFocus={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.preventDefault()}
        >
          <div role="gridcell">{w.footer}</div>
        </div>
      )}
    </>
  );
}

function WindowItem({ gap, children }: { gap: number; children: ReactNode }) {
  return (
    <>
      {gap > 0 && <Spacer height={gap} />}
      {children}
    </>
  );
}

function Spacer({ height }: { height: number }) {
  return <div aria-hidden role="presentation" className="ui-virtual-spacer" style={{ height }} />;
}

/** One row with its drop indicators, React Aria's default per item; the row itself re-renders only when its node changes. */
const WindowRow = memo(function WindowRow({ node, renderDropIndicator }: { node: CollectionNode; renderDropIndicator: RootProps["renderDropIndicator"] }) {
  const row = useMemo(() => node.render?.(node), [node]);
  return (
    <>
      {renderDropIndicator?.({ type: "item", key: node.key, dropPosition: "before" })}
      {row}
      {node.nextKey == null && renderDropIndicator?.({ type: "item", key: node.key, dropPosition: "after" })}
    </>
  );
});

const WINDOWED: CollectionRenderer = { ...DefaultCollectionRenderer, CollectionRoot: WindowRoot };

/** Card heights while a drag is under way: the dragged row's, the size of the gap a list opens where it will land. */
const GAP_VAR = "--drag-gap";

/** Marks a mouse drag from its `dragstart` until its first `dragover`, when the OS drag session is live; the dragged row
 *  stays its full size until then (virtual-grid-list.css). A keyboard drag fires no `dragstart`, so it collapses at once. */
if (typeof document !== "undefined") {
  const root = document.documentElement;
  document.addEventListener("dragstart", () => root.setAttribute("data-drag-starting", ""), true);
  for (const type of ["dragover", "dragend", "drop", "pointerdown"])
    document.addEventListener(type, () => root.removeAttribute("data-drag-starting"), true);
}

export const VirtualGridWarmContext = createContext(true);

/** Memoised: a list whose items, selection and callbacks are unchanged renders nothing as the selection moves elsewhere. Keep
 *  `drop`, `footer`, `children` and the key/text functions stable for it to hold. */
export const VirtualGridList = memo(GridListWindow) as typeof GridListWindow;

function GridListWindow<T>({
  "aria-label": label,
  items,
  itemKey,
  itemText,
  subscribeText,
  rowClassName,
  selected,
  selectedKeys,
  estimate,
  drop,
  onRowKeyDown,
  className,
  footer,
  shown = true,
  column = false,
  focusSurface = "board",
  repeats = NO_KEYS,
  children,
}: {
  "aria-label": string;
  items: readonly T[];
  itemKey: (item: T) => string;
  /** A row's accessible name. */
  itemText: (item: T) => string;
  /** Optional external-store subscribe function when `itemText` reads live store data per row. */
  subscribeText?: (onStoreChange: () => void) => () => void;
  /** Each row's own classes, around its content (a card's 8px gap). */
  rowClassName?: string;
  /** The app's selected item (Linear's focused one): kept mounted, scrolled to, and shown selected. */
  selected: string | null;
  /** More items shown selected (a column's "Select all"); a drag of any of them carries all, a drag of another clears them
   *  (`drop.clearSelection`). */
  selectedKeys?: ReadonlySet<string>;
  estimate: number;
  drop?: ListDrop;
  /** A key pressed on a row itself (not on a control inside it), before React Aria's own handling. */
  onRowKeyDown?: (key: string, event: KeyboardEvent) => void;
  className?: string;
  /** Shown right after the last row (Linear's column "+" `rl`, the last item of its list). It sits inside the list, so a drop
   *  over it lands after the last row and a gap opening above it pushes it down, as Linear's does. */
  footer?: ReactNode;
  /** False while the list sits on a hidden screen (or a version number that increments when the screen becomes visible again). */
  shown?: boolean | number;
  /** An independently scrolling board column starts at the top and can mount its first viewport before measuring. */
  column?: boolean;
  /** Focus surface this list belongs to for deterministic focus registration. */
  focusSurface?: FocusSurface;
  /** Keys an earlier list already shows (an issue under its parent and in its own group): their rows here are never the selected one
   *  and never take the app's focus, so one issue has one place. Keep it stable. */
  repeats?: ReadonlySet<string>;
  /** One row's content. The row is the list's: React Aria's, with its state on it (`data-selected`, `data-focus-visible`,
   *  `data-dragging`) for the look inside (`in-data-*`). Keep it stable (a `useCallback`): a new one re-renders every row. */
  children: (item: T) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  // The measured window `[start, end)`. A board column can start with an estimate before layout.
  const [range, setRange] = useState<readonly [number, number] | null>(null);
  const [dragged, setDragged] = useState<ReadonlySet<string>>(() => new Set());
  const startFrame = useRef(0);
  const keys = useMemo<readonly string[]>(() => {
    if (items.length === 0) return EMPTY_STRINGS;
    // Fast path when items are already string keys (e.g. BoardView columns): avoid duplicating the array.
    if (typeof items[0] === "string" && itemKey(items[0]) === items[0]) return items as readonly string[];
    return items.map(itemKey);
  }, [items, itemKey]);
  const offsets = useMemo(() => offsetsOf(keys, heights, estimate), [keys, heights, estimate]);
  const isShown = shown !== false;
  // A list that has shown keeps its rows mounted while its screen is hidden (a recent board, board-cache.ts), so showing it
  // again mounts nothing; one never shown mounts none.
  const [hasBeenShown, setHasBeenShown] = useState(isShown);
  if (isShown && !hasBeenShown) setHasBeenShown(true);
  const mounted = range ?? (column && (isShown || hasBeenShown) && typeof window !== "undefined"
    ? windowOf(offsets, 0, window.innerHeight)
    : null);
  // What the scroll handler reads between renders: the latest offsets, the range last asked for and the viewport's last top.
  const geometry = useRef({ offsets, range: mounted, top: null as number | null, shown: isShown, column });
  /** False when the list isn't laid out to measure. */
  const measure = () => {
    const node = root.current, parent = scroller.current;
    if (!node || !parent || !geometry.current.shown || node.offsetParent === null) return false;
    const rect = node.getBoundingClientRect(), clip = parent.getBoundingClientRect();
    const view = { top: clip.top - rect.top, bottom: clip.bottom - rect.top };
    const g = geometry.current;
    const next = rangeFor(g.offsets, g.range, view, g.top);
    const urgent = !covers(g.offsets, g.range, view);
    g.top = view.top;
    if (g.range?.[0] === next[0] && g.range[1] === next[1]) return true;
    g.range = next;
    // Rows the viewport already shows can wait for the browser to paint the scroll; a blank viewport can't (Linear's
    // `startTransition` and `flushSync` split).
    if (urgent) setRange(next);
    else startTransition(() => setRange(next));
    return true;
  };
  useLayoutEffect(() => {
    let parent = root.current!.parentElement;
    if (!geometry.current.column)
      while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowY)) parent = parent.parentElement;
    if (!parent) return;
    scroller.current = parent;
    let frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); }); };
    parent.addEventListener("scroll", schedule, { passive: true });
    // A sibling group, lane or column that measures or collapses moves this one without a scroll.
    // ponytail: children present at mount only; a group added later is caught by the per-render measure below.
    const resize = new ResizeObserver(schedule);
    resize.observe(parent);
    for (const child of parent.children) resize.observe(child);
    return () => { parent.removeEventListener("scroll", schedule); resize.disconnect(); cancelAnimationFrame(frame); scroller.current = null; };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `measure` reads refs only.
  }, []);
  // Every render re-measures before paint, against its own offsets: a layout switch, a collapse or new items never paint a
  // stale window.
  // What the last render measured against: a render that changes neither (a selection moving through the list) forces no
  // layout, and the scroll and resize observers still catch a move from outside.
  const measuredFor = useRef<{ offsets: Offsets; shown: boolean } | null>(null);
  useLayoutEffect(() => {
    const g = geometry.current;
    g.offsets = offsets;
    g.shown = isShown;
    g.column = column;
    if (!isShown) return;
    const last = measuredFor.current;
    if (last?.offsets === offsets && last.shown) return;
    // The starting range already covers a board column's first screen. The resize observer measures it once the browser
    // has laid it out, so the first commit does not force a separate layout just to add overscan.
    if (g.column && g.top === null && !document.body.classList.contains("loaded")) return;
    measuredFor.current = measure() ? { offsets, shown: true } : null;
  });
  // A hidden list keeps its rows, so it lets go of focus itself: a row focused as its screen hides would keep React Aria's
  // focus ring (`data-focus-visible`) on a row no one sees.
  useLayoutEffect(() => {
    if (isShown) return;
    measuredFor.current = null;
    const active = document.activeElement;
    if (active instanceof HTMLElement && root.current?.contains(active)) active.blur();
  }, [isShown]);
  // One observer for the list's life, told about each row as it mounts: re-observing every row on every render would report
  // every row again each time.
  const sizes = useRef<{ observer: ResizeObserver; rows: Set<Element> } | null>(null);
  useLayoutEffect(() => {
    let heightFrame = 0;
    let pendingHeights = new Map<string, number>();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const height = entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        const key = (entry.target as HTMLElement).dataset.key;
        if (height > 0 && key) pendingHeights.set(key, height);
      }
      if (!pendingHeights.size || heightFrame) return;
      heightFrame = requestAnimationFrame(() => {
        heightFrame = 0;
        const batch = pendingHeights;
        pendingHeights = new Map();
        setHeights((current) => {
          let next: Map<string, number> | undefined;
          for (const [key, height] of batch) {
            if (current.get(key) !== height) (next ??= new Map(current)).set(key, height);
          }
          return next ?? current;
        });
      });
    });
    sizes.current = { observer, rows: new Set() };
    return () => {
      cancelAnimationFrame(heightFrame);
      observer.disconnect();
      sizes.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    const node = list.current, s = sizes.current;
    if (!node || !s) return;
    for (const row of s.rows) if (row.parentElement !== node) { s.observer.unobserve(row); s.rows.delete(row); }
    for (const row of node.querySelectorAll(":scope > [data-key]")) if (!s.rows.has(row)) { s.observer.observe(row); s.rows.add(row); }
  });
  const count = keys.length;
  const end = mounted ? Math.min(mounted[1], count) : 0, start = mounted ? Math.min(mounted[0], end) : 0;
  const at = selected === null || !isShown || repeats.has(selected) ? -1 : (indexesOf(keys).get(selected) ?? -1);
  // This list's own selection: another list's selected item never changes this one's React Aria state or window, and a
  // hidden list shows none.
  const own = at >= 0 ? selected : null;
  const windowed = useMemo<Window>(
    () => ({ keys, offsets, start, end, pinned: [own, ...dragged], footer }),
    [keys, offsets, start, end, own, dragged, footer],
  );

  // The selection scrolls into view, but never to a repeat of it: that would move a shared scroller off the selected one. One made while its item was outside the window scrolls to the item's estimated place;
  // once the window reaches it and it takes its measured place, it is scrolled to once more. Scrolling back later never
  // snaps to it.
  const selectedOutside = at >= 0 && (at < start || at >= end);
  const settling = useRef<string | null>(null);
  const row = (key: string) => list.current?.querySelector(`:scope > [data-key="${CSS.escape(key)}"]`);
  useLayoutEffect(() => {
    const shouldScroll = getFocus().reason !== "dom-focus";
    settling.current = shouldScroll && selectedOutside ? selected : null;
    if (selected && shouldScroll && !repeats.has(selected)) row(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected]); // oxlint-disable-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies
  useLayoutEffect(() => {
    if (!selected || settling.current !== selected || selectedOutside) return;
    settling.current = null;
    row(selected)?.scrollIntoView({ block: "nearest" });
  });

  const chosen = useMemo(() => (isShown ? chosenKeys(selectedKeys, own, keys) : NO_KEYS), [isShown, selectedKeys, own, keys]);
  // The drop target under the pointer, from the mounted rows as they sit without the gap opened for the current target.
  const delegate: DropTargetDelegate = {
    getDropTargetFromPoint(_x, y, isValid) {
      const node = list.current;
      if (!node) return null;
      const origin = node.getBoundingClientRect().top;
      const rows = [...node.querySelectorAll<HTMLElement>(":scope > [data-key]")].map((row) => {
        const r = row.getBoundingClientRect();
        return { key: row.dataset.key!, top: r.top - origin, bottom: r.bottom - origin };
      });
      const open = node.querySelector<HTMLElement>(":scope > .ui-drop-gap[data-drop-target]")?.getBoundingClientRect();
      const spot = dropSpotAt(y, rows, open?.height ? { top: open.top - origin, height: open.height } : null);
      const target: DropTarget = spot ? { type: "item", key: spot.key, dropPosition: spot.position } : { type: "root" };
      return isValid(target) ? target : null;
    },
  };
  const { dragAndDropHooks } = useDragAndDrop<T>({
    isDisabled: !drop,
    getItems: (picked) =>
      listDragItems(drop!, dragOf(keys, [...picked].map(String), selectedKeys ?? NO_KEYS).moving),
    renderDragPreview: (dragging) => <>{drop!.renderPreview(dragging.map((item) => item[drop!.type]!))}</>,
    renderDropIndicator: (target) => <DropIndicator target={target} className="ui-drop-gap" />,
    dropTargetDelegate: delegate,
    acceptedDragTypes: drop ? [drop.type] : [],
    getDropOperation: (target) => dropOperation(target, keys.length),
    onDragStart: (event) => {
      // React Aria knows no selection, so it names the picked row alone: the drag carries the app's selection with it.
      const plan = dragOf(keys, [...event.keys].map(String), selectedKeys ?? NO_KEYS);
      const moving = new Set(plan.moving);
      const row = list.current?.querySelector(`:scope > [data-key="${CSS.escape(plan.moving[0]!)}"]`);
      if (row) document.documentElement.style.setProperty(GAP_VAR, `${row.getBoundingClientRect().height}px`);
      // A frame later, as React Aria marks the rows dragging: Chrome ends a drag whose source changes during dragstart.
      startFrame.current = requestAnimationFrame(() => {
        setDragged(moving);
        if (plan.clearsSelection) drop!.clearSelection();
      });
    },
    onDragEnd: (event) => {
      cancelAnimationFrame(startFrame.current);
      setDragged(new Set());
      document.documentElement.style.removeProperty(GAP_VAR);
      refocusRowAfterCancel(event);
    },
    onDrop: async (event) => {
      const moving = await Promise.all(
        event.items.filter(isTextDropItem).filter((item) => item.types.has(drop!.type)).map((item) => item.getText(drop!.type)),
      );
      if (moving.length) drop!.onDrop(moving, landsBefore(event.target, keys, new Set(moving)));
    },
  });

  // Only mount rows in the visible window (plus selected/focused/dragged pinned rows) into React Aria's collection,
  // avoiding thousands of offscreen GridListItem fibers and collection nodes on large boards. A list on a hidden screen keeps
  // the rows it had, unselected and out of the focus registry (`LiveContext`), so showing it again mounts nothing.
  const warm = use(VirtualGridWarmContext);
  const draggable = !!drop;
  const visibleIndices = useMemo(() => {
    if (!isShown && !warm) return EMPTY_INDICES;
    const index = indexesOf(keys);
    return mountedIndices(start, end, [own, ...dragged].map((key) => (key == null ? -1 : (index.get(key) ?? -1))));
  }, [isShown, warm, start, end, own, dragged, keys]);
  // A row re-renders only when its own selected or dragged state flips; memoising the list keeps hides/scrolls from recreating elements.
  const rows = useMemo(
    () =>
      visibleIndices.map((i) => (
        <Row
          key={keys[i]}
          id={keys[i]!}
          item={items[i]!}
          text={itemText}
          subscribeText={subscribeText}
          className={rowClassName}
          draggable={draggable}
          chosen={chosen.has(keys[i]!)}
          dragging={dragged.has(keys[i]!)}
          focusSurface={repeats.has(keys[i]!) ? undefined : focusSurface}
          content={children}
        />
      )),
    [visibleIndices, items, keys, itemText, subscribeText, rowClassName, draggable, chosen, dragged, focusSurface, repeats, children],
  );
  return (
    <div
      ref={root}
      data-virtual-items
      className={className}
      // A column: the list grows to the room left, so a drop below the last row still lands in it.
      style={{ position: "relative", overflowAnchor: "none", display: "flex", flexDirection: "column" }}
      // Capture: React Aria's press handling stops Enter and Space on a row from bubbling.
      onKeyDownCapture={(event) => {
        const row = event.target as HTMLElement;
        if (row.getAttribute("role") === "row" && row.dataset.key) onRowKeyDown?.(row.dataset.key, event);
        if (!event.isPropagationStopped()) passRowKeysToShortcuts(event);
      }}
      onMouseDown={(event) => {
        // React Aria's useSelectableCollection calls preventDefault() on mousedown directly on the
        // grid container (to stop scrollbar clicks focusing the grid), which also suppresses the
        // browser's default blur of an unrelated focused control when clicking empty board/list space.
        if (
          event.button === 0 &&
          event.target === list.current &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body
        ) {
          document.activeElement.blur();
        }
      }}
    >
      <CollectionRendererContext value={WINDOWED}>
        <LiveContext value={isShown}>
        <WindowContext value={windowed}>
          <GridList
            ref={list}
            aria-label={label}
            // A letter is one of Linear's issue shortcuts on the focused row, never a jump to a row starting with it.
            disallowTypeAhead
            // No selectionMode: the app owns the selection and each row draws it (see the top of this file).
            escapeKeyBehavior="none"
            // Always the hooks, off by `isDisabled` with no `drop`: GridList calls more hooks with them than without, so
            // swapping them for undefined when `drop` changed would crash the list (React #311).
            dragAndDropHooks={dragAndDropHooks}
            className="ui-virtual-grid"
            style={GROW}
          >
            {rows}
          </GridList>
        </WindowContext>
        </LiveContext>
      </CollectionRendererContext>
    </div>
  );
}

const GROW = { flexGrow: 1 };
const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_INDICES: readonly number[] = [];

const NOOP_SUBSCRIBE = () => () => {};

type RowProps<T> = {
  id: string;
  item: T;
  text: (item: T) => string;
  subscribeText?: (onStoreChange: () => void) => () => void;
  className?: string;
  draggable: boolean;
  /** In the app's selection: drawn as React Aria draws its own (`data-selected`, `aria-selected`). */
  chosen: boolean;
  /** Carried by the drag under way, though React Aria only drags the picked row: hidden as that one is (`data-dragging`). */
  dragging: boolean;
  /** Where the row takes the app's focus; undefined for one that repeats an earlier list's. */
  focusSurface: FocusSurface | undefined;
  content: (item: T) => ReactNode;
};

function assignRef(ref: Ref<HTMLDivElement> | undefined, node: HTMLDivElement | null): (() => void) | void {
  if (typeof ref === "function") return ref(node);
  if (ref && typeof ref === "object") (ref as { current: HTMLDivElement | null }).current = node;
}

/** One item of the collection: React Aria's row, its `id` the item's key (its `data-key`), named by `text`. Memoised, so an
 *  unchanged item never tells React Aria's collection anything new. Draggable rows carry React Aria's drag button, visually
 *  hidden, for screen readers; the keyboard moves rows with the app's ⌥ arrow commands, as Linear's board does. React Aria
 *  writes its own `data-selected` and `data-dragging` last, so the row's element (`render`) sets the app's over them. */
const RowElement = memo(function RowElement<T>({
  domProps,
  id,
  item,
  text,
  subscribeText,
  chosen,
  dragging,
  focusSurface,
}: {
  domProps: Record<string, unknown>;
  id: string;
  item: T;
  text: (item: T) => string;
  subscribeText?: (onStoreChange: () => void) => () => void;
  chosen: boolean;
  dragging: boolean;
  focusSurface: FocusSurface | undefined;
}) {
  const readText = () => text(item);
  const textValue = useSyncExternalStore(subscribeText ?? NOOP_SUBSCRIBE, readText, readText);
  const ariaRef = domProps.ref as Ref<HTMLDivElement> | undefined;
  const live = use(LiveContext);
  const setRowRef = useCallback((node: HTMLDivElement | null) => {
    const ariaCleanup = assignRef(ariaRef, node);
    const unregister = live && focusSurface ? registerFocusable({ surface: focusSurface, id }, node) : undefined;
    return () => {
      unregister?.();
      if (typeof ariaCleanup === "function") ariaCleanup();
      else assignRef(ariaRef, null);
    };
  }, [ariaRef, focusSurface, id, live]);
  return (
    <div
      {...domProps}
      ref={setRowRef}
      aria-label={subscribeText ? textValue : (domProps["aria-label"] as string | undefined)}
      data-selected={chosen || undefined}
      aria-selected={chosen}
      data-dragging={dragging || (domProps as { "data-dragging"?: boolean })["data-dragging"] || undefined}
    />
  );
}) as <T>(props: {
  domProps: Record<string, unknown>;
  id: string;
  item: T;
  text: (item: T) => string;
  subscribeText?: (onStoreChange: () => void) => () => void;
  chosen: boolean;
  dragging: boolean;
  focusSurface: FocusSurface | undefined;
}) => ReactNode;

const Row = memo(function Row<T>({ id, item, text, subscribeText, className, draggable, chosen, dragging, focusSurface, content }: RowProps<T>) {
  return (
    <GridListItem
      id={id}
      data-key={id}
      textValue={text(item)}
      className={`ui-virtual-row ${className ?? ""}`}
      render={(props) => (
        <RowElement
          domProps={props as Record<string, unknown>}
          id={id}
          item={item}
          text={text}
          subscribeText={subscribeText}
          chosen={chosen}
          dragging={dragging}
          focusSurface={focusSurface}
        />
      )}
    >
      {draggable && <DragButton />}
      {content(item)}
    </GridListItem>
  );
}) as <T>(props: RowProps<T>) => ReactNode;
