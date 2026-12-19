---
name: verify-focus
description: Formally verify changes to Lira's keyboard focus, selection, pointer-hover, View Peek, foreground overlay/dialog layer stack, and route focus restoration state machine using TLA+ and TLC. Use whenever editing focus-store.ts, focus-dom.ts, dialog.tsx, menu-surface.tsx, shortcuts.tsx, app-navigation.ts, board-view.tsx, epics.tsx, inbox.tsx, jira-sync.ts, or issue-actions.ts focus transitions.
---

# Verify focus, overlay, and navigation state machine

This skill checks `specs/focus_state.tla` with TLC (`tla2tools.jar` v1.7.4) so every interleaving of keyboard stepping, pointer hover, View Peek, foreground modal layers, route navigation, and filter/delete reconciliation preserves single-focus ownership, overlay isolation, target accuracy, and deterministic focus restoration.

## Covered files and functions

Use commit `07007402` as the audit baseline. Before advancing it, confirm every guarded transition in `specs/focus_state.tla` still matches the implementation below.

- `specs/focus_state.tla` + `specs/focus_state.cfg` + `specs/focus_state.view.mjs`
  - `apps/web/src/lib/focus-store.ts`: `focusItem`, `syncFocusFromDom`, `clearFocus`, `setHoveredItem`, `setInputModality`, `setSurfaceOrder`, `syncFocusFromRoute`, `pushFocusLayer`, `popFocusLayer`, `togglePeek`, `closePeek`, `resolveIssueKey`, `resolveEscapeAction`
  - `apps/web/src/components/focus-dom.ts`: `flushPendingFocus`, `installFocusObserver` (`onPointerMoveCapture`, `onFocusIn`, `onPointerDown`), `useFocusSurface`, `useFocusLayer` (restore after `popFocusLayer`), `clearFocusAndBlur`, `focusItemAndDeliver`
  - `apps/web/src/features/navigation/shortcuts.tsx`: `move`, `target`, `selected`, `back` (`Escape`), `open` (`Enter`), `peek` (`Space`), `hotkeyEnabled`
  - `apps/web/src/features/navigation/app-navigation.ts`: `go` (`syncFocusFromRoute` + `flushPendingFocus`)
  - `apps/web/src/components/dialog.tsx` and `apps/web/src/components/menu-surface.tsx`: `useFocusLayer` mount/unmount and nested menu-to-dialog handoff
  - `apps/web/src/routes/board-view.tsx`: `useFocusSurface` (`setSurfaceOrder` with `reconcile = shown`), `useSurfaceActiveKey`

## Properties verified

- `SingleFocusOwnership`: When settled on a visible board (no pending focus flush, no open layer, no open issue page), DOM focus on a board row never diverges from `active`, and neither `active` nor `peek` references a filtered-out item (harm: two items show simultaneous focus rings, or focus/Peek stays stranded on an item that disappeared).
- `ForegroundOverlayIsolation`: While any foreground modal layer (dialog, menu, popover, palette, action-menu) or full-page issue is open, View Peek is closed, DOM focus never leaks back to a background board card, and Escape / pending focus flushes never bypass the topmost layer (harm: background shortcuts or Escape mutate or dismiss the board behind an open modal, or focus escapes the dialog).
- `ActivationTargetAccuracy`: Issue shortcuts, `Enter`, and View Peek always resolve the exact target for the current surface, open panel, and input modality (harm: a resting mouse cursor hijacks `Enter`/`S`/`A` after `j`/`k` navigation, or a shortcut inside an open issue mutates a background board card).
- `FocusRestoration`: Closing a foreground layer (including menu-to-dialog handoff) or closing an issue page back to the same board restores focus to the captured visible target, clears focus if that target was filtered out, and never clobbers an explicit focus change performed by an action while the layer was open (harm: focus drops to `body` after closing a dialog, lands on a deleted card, or jumps back over a newly created card).

## Filter and layer-close regressions

- `setSurfaceOrder` clears hover when reconciliation removes the hovered card. `BUG_STALE_HOVER_ON_FILTER` reenables stale hover and lets View Peek open on a hidden card.
- `popFocusLayer` clears active and pending focus when the final layer closes and an action's focus destination is hidden. `BUG_MOVED_ACTION_STALE_VISIBLE` reenables stale focus after that close.
- `popFocusLayer` also clears an active item filtered out while a picker was open, though the picker hands focus back to its trigger. `BUG_PICKER_STALE_HIDDEN` keeps that item active off screen, where `S`/`A`/`P` still act on it.

All three broken variants must violate `SingleFocusOwnership` under `--prove-bugs`.

## Scope and bounds

- Bounded to 2 board items (`I1`, `I2`), 2 collection routes (`board1`, `board2`), foreground layer stack depth `0..2`, one open issue page, one browser tab, and abstract DOM focus (`body`, `I1`, `I2`, `layer1`, `layer2`, `panel`).
- `focusRevision !== openedAtRevision` is modeled as a per-layer boolean `moved` (exact abstraction of monotonic revision comparison).
- Does not model CSS layout/geometry, React Aria's internal `FocusScope` Tab walker, 2D column/row navigation coordinates, `view === "side"` split panel highlighting (`BoardView` `sideOpenKey`), sub-issue rows inside an open panel, or Inbox master-detail `SURFACE_POLICY`.

## How to run

1. Check whether your change touches any file in **Covered files and functions**:
   `git diff --name-only 60b596a4..HEAD`
2. Run all TLA+ models and verify every broken variant fails TLC on its expected invariant:
   `bun run verify:models --prove-bugs`
3. Read every result (and inspect any counterexample path or state graph) with the `/statechart` skill, passing `specs/focus_state.tla`, `specs/focus_state.cfg`, and `specs/focus_state.view.mjs`.
4. Confirm the real code against its unit tests, then drive the flow on `:4800` (`verify-better-jira`): after `Escape`, `j` must leave exactly one selected row and one focus ring.
   `bun test apps/web/src/lib/focus-store.test.ts`

## Telling a real bug from model drift

- If an invariant fails, replay the `/statechart` shortest counterexample step by step against `apps/web/src/lib/focus-store.ts`, or `apps/web/src/components/focus-dom.ts`.
- If the real code exhibits the failure, fix the code and never weaken the invariant.
- If you intentionally changed the focus or overlay protocol, update `specs/focus_state.tla` and `specs/focus_state.view.mjs`, confirm all invariants pass and all `BUG_*` variants fail `--prove-bugs`, and only then update the sync commit above.
