---- MODULE focus_state ----
\* Formal model of Lira's keyboard focus, selection, pointer-hover,
\* foreground overlay/dialog layer stack, View Peek, and route navigation state machine:
\*   - apps/web/src/lib/focus-store.ts: focusItem, syncFocusFromDom, clearFocus,
\*     setHoveredItem, setSurfaceOrder, syncFocusFromRoute, pushFocusLayer,
\*     popFocusLayer, togglePeek, resolveIssueKey, resolveEscapeAction
\*   - apps/web/src/components/focus-dom.ts: flushPendingFocus, installFocusObserver
\*     (onPointerMoveCapture, onFocusIn, onPointerDown), useFocusLayer, clearFocusAndBlur
\*   - Consumers: shortcuts.tsx (hotkeyEnabled, move, back/Escape, open/issueAction),
\*     app-navigation.ts (go -> syncFocusFromRoute + flushPendingFocus),
\*     dialog.tsx & menu-surface.tsx (useFocusLayer), board-view.tsx (useFocusSurface)

EXTENDS Integers, Sequences

CONSTANTS
  BUG_DOUBLE_FOCUS_OWNER,     \* TRUE: clearFocus skips blurring DOM focus (two focus owners / stale ring)
  BUG_FLUSH_THROUGH_LAYER,    \* TRUE: flushPendingFocus ignores open foreground layers and steals DOM focus
  BUG_ESCAPE_BYPASSES_LAYER,  \* TRUE: resolveEscapeAction checks peek/panel before topmost foreground layer
  BUG_HOVER_HIJACKS_KEYBOARD, \* TRUE: resolveIssueKey ignores modality, so resting pointer hover hijacks keyboard
  BUG_PANEL_LEAKS_BACKGROUND, \* TRUE: resolveIssueKey checks background board hover/active before open panel
  BUG_HANDOFF_LOSES_RETURN,   \* TRUE: popFocusLayer fails to transfer returnTarget on menu-to-dialog handoff
  BUG_RESTORE_STALE_HIDDEN,   \* TRUE: popFocusLayer / panel close restores hidden item without visibility check
  BUG_RESTORE_CLOBBERS_ACTION, \* TRUE: useFocusLayer cleanup ignores focusRevision change and overwrites action focus
  BUG_STALE_HOVER_ON_FILTER, \* TRUE: setSurfaceOrder keeps hover on a filtered-out card
  BUG_MOVED_ACTION_STALE_VISIBLE, \* TRUE: final layer close keeps an action's filtered-out focus destination
  BUG_PICKER_TRIGGER_STALE,   \* TRUE: a picker opened after another closed beside that one's button, not its own field's
  BUG_PICKER_STALE_HIDDEN     \* TRUE: a picker closing back to its trigger keeps an active item filtered out while it was open

ITEMS == {"I1", "I2"}
NONE == "none"

VARIABLES
  route,          \* "board1" | "board2"
  panel,          \* "none" | "page"
  panelIssue,     \* NONE | "I1" | "I2" (coupled: panel = "none" <=> panelIssue = NONE)
  active,         \* NONE | "I1" | "I2" (focusState.active on current board)
  hovered,        \* NONE | "I1" | "I2" (focusState.hovered on current board)
  modality,       \* "keyboard" | "pointer"
  peek,           \* NONE | "I1" | "I2" (focusState.peek)
  panelReturn,    \* NONE | "I1" | "I2" (focusState.panelReturn)
  pending,        \* NONE | "I1" | "I2" (pendingFocus waiting for microtask flushPendingFocus)
  domFocus,       \* "body" | "I1" | "I2" | "layer1" | "layer2" | "panel" | "P" | "L" (the property buttons)
  visible,        \* {"I1", "I2"} | {"I2"} (items currently visible on board surface)
  layers,         \* Seq of [id: {1, 2}, ret: {NONE} \cup ITEMS, moved: BOOLEAN,
                  \*   field: NONE | "P" | "L" (the property a picker edits), trig: NONE | "P" | "L" (its button)], length 0..2
  badIsolation,   \* TRUE if an overlay isolation guarantee was violated
  badTarget,      \* TRUE if resolveIssueKey returned an inaccurate target
  badRestore      \* TRUE if focus restoration failed or clobbered an action target

vars == <<route, panel, panelIssue, active, hovered, modality, peek, panelReturn,
          pending, domFocus, visible, layers, badIsolation, badTarget, badRestore>>

\* --- Pure helpers mirroring focus-store.ts ---

HasLayer == Len(layers) > 0

TopLayerDom ==
  IF Len(layers) = 0 THEN "body"
  ELSE IF layers[Len(layers)].id = 1 THEN "layer1"
  ELSE "layer2"

\* Mark every open layer as having observed a focusRevision increment (focusItem called).
MarkLayersMoved(ls) ==
  [i \in 1..Len(ls) |-> [ls[i] EXCEPT !.moved = TRUE]]

\* Pure target resolver mirroring resolveIssueKey (focus-store.ts:574-616).
ResolveIssueKey(policy) ==
  IF BUG_PANEL_LEAKS_BACKGROUND THEN
    \* Broken order: checks background board hover/active before open panel.
    IF policy = "issue-action" /\ modality = "pointer" /\ hovered # NONE THEN hovered
    ELSE IF active # NONE THEN active
    ELSE IF panel = "page" THEN panelIssue
    ELSE NONE
  ELSE
    IF panel = "page" THEN panelIssue
    ELSE IF policy = "issue-action" /\ (BUG_HOVER_HIJACKS_KEYBOARD \/ modality = "pointer") /\ hovered # NONE THEN hovered
    ELSE active

\* Ground-truth expected target for ActivationTargetAccuracy.
ExpectedIssueKey(policy) ==
  IF panel = "page" THEN panelIssue
  ELSE IF policy = "issue-action" /\ modality = "pointer" /\ hovered # NONE THEN hovered
  ELSE active

\* Pure Escape precedence mirroring resolveEscapeAction (focus-store.ts:630-648).
ResolveEscape ==
  IF BUG_ESCAPE_BYPASSES_LAYER THEN
    IF peek # NONE THEN "peek"
    ELSE IF panel = "page" THEN "ui-escape"
    ELSE IF HasLayer THEN "layer"
    ELSE IF active # NONE THEN "clear-focus"
    ELSE "noop"
  ELSE
    IF HasLayer THEN "layer"
    ELSE IF peek # NONE THEN "peek"
    ELSE IF panel = "page" THEN "ui-escape"
    ELSE IF active # NONE THEN "clear-focus"
    ELSE "noop"

Init ==
  /\ route = "board1"
  /\ panel = "none"
  /\ panelIssue = NONE
  /\ active = NONE
  /\ hovered = NONE
  /\ modality = "pointer"
  /\ peek = NONE
  /\ panelReturn = NONE
  /\ pending = NONE
  /\ domFocus = "body"
  /\ visible = {"I1", "I2"}
  /\ layers = << >>
  /\ badIsolation = FALSE
  /\ badTarget = FALSE
  /\ badRestore = FALSE

\* --- 1. Keyboard stepping & DOM focus delivery (shortcuts.tsx move + focus-dom.ts) ---

\* User presses j/k/arrows on Board -> shortcuts.tsx move() -> focusItemAndDeliver() (synchronous DOM delivery).
KeyboardStepBoard(k) ==
  /\ k \in visible
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "none"
  /\ active' = k
  /\ modality' = "keyboard"
  /\ domFocus' = k
  /\ pending' = NONE
  /\ peek' = IF peek # NONE THEN k ELSE NONE
  /\ UNCHANGED <<route, panel, panelIssue, hovered, panelReturn, visible,
                 layers, badIsolation, badTarget, badRestore>>

\* Microtask flushPendingFocus() (focus-dom.ts:189-232).
FlushPendingFocus ==
  /\ pending # NONE
  /\ IF active # pending THEN
       /\ pending' = NONE
       /\ UNCHANGED <<domFocus, badIsolation>>
     ELSE IF (HasLayer \/ panel = "page") /\ ~BUG_FLUSH_THROUGH_LAYER THEN
       \* Blocked while any foreground layer or issue page is open.
       UNCHANGED <<pending, domFocus, badIsolation>>
     ELSE IF pending \in visible THEN
       /\ domFocus' = pending
       /\ pending' = NONE
       /\ badIsolation' = (badIsolation \/ HasLayer \/ panel = "page")
     ELSE
       UNCHANGED <<pending, domFocus, badIsolation>>
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, peek,
                 panelReturn, visible, layers, badTarget, badRestore>>

\* Browser Tab / click focuses a board row root -> onFocusIn -> syncFocusFromDom (focus-dom.ts:297-319).
DomFocusRow(k) ==
  /\ k \in visible
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "none"
  /\ active' = k
  /\ pending' = NONE
  /\ domFocus' = k
  /\ peek' = IF peek # NONE THEN k ELSE NONE
  /\ UNCHANGED <<route, panel, panelIssue, hovered, modality, panelReturn, visible,
                 layers, badIsolation, badTarget, badRestore>>

\* Empty-space pointerdown -> clearFocusAndBlur (focus-dom.ts:321-335).
EmptySpaceClick ==
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "none"
  /\ active # NONE
  /\ active' = NONE
  /\ peek' = NONE
  /\ pending' = NONE
  /\ domFocus' = IF BUG_DOUBLE_FOCUS_OWNER THEN domFocus ELSE "body"
  /\ UNCHANGED <<route, panel, panelIssue, hovered, modality, panelReturn, visible,
                 layers, badIsolation, badTarget, badRestore>>

\* --- 2. Pointer hover & View Peek (focus-dom.ts onPointerMoveCapture + focus-store.ts togglePeek) ---

PointerHover(k) ==
  /\ k \in visible \cup {NONE}
  /\ route = "board1"
  /\ hovered # k \/ modality # "pointer"
  /\ hovered' = k
  /\ modality' = "pointer"
  /\ peek' = IF peek # NONE /\ k # NONE /\ panel = "none" /\ ~HasLayer THEN k ELSE peek
  /\ UNCHANGED <<route, panel, panelIssue, active, panelReturn, pending, domFocus,
                 visible, layers, badIsolation, badTarget, badRestore>>

TogglePeek ==
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "none"
  /\ LET t == ResolveIssueKey("issue-action")
         exp == ExpectedIssueKey("issue-action")
     IN
     /\ (peek # NONE \/ t # NONE)
     /\ badTarget' = (badTarget \/ (peek = NONE /\ t # exp))
     /\ peek' = IF peek # NONE THEN NONE ELSE t
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, panelReturn,
                 pending, domFocus, visible, layers, badIsolation, badRestore>>

\* --- 3. Issue activation / shortcut target check (shortcuts.tsx Enter / S / A / reorder) ---

RunIssueShortcut(policy) ==
  /\ policy \in {"issue-action", "committed-only"}
  /\ route = "board1"
  /\ ~HasLayer
  /\ LET actual == ResolveIssueKey(policy)
         expected == ExpectedIssueKey(policy)
     IN badTarget' = (badTarget \/ actual # expected)
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, peek, panelReturn,
                 pending, domFocus, visible, layers, badIsolation, badRestore>>

\* --- 4. Navigation: Open panel, step in panel, close panel, switch route (app-navigation.ts + syncFocusFromRoute) ---

OpenPanel ==
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "none"
  /\ LET t == ResolveIssueKey("issue-action")
         exp == ExpectedIssueKey("issue-action")
     IN
     /\ t # NONE
     /\ t \in visible
     /\ badTarget' = (badTarget \/ t # exp)
     /\ panel' = "page"
     /\ panelIssue' = t
     /\ panelReturn' = t
     /\ peek' = NONE
     /\ pending' = NONE
     /\ domFocus' = "panel"
  /\ UNCHANGED <<route, active, hovered, modality, visible, layers, badIsolation, badRestore>>

StepInPanel(k) ==
  /\ k \in visible
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "page"
  /\ k # panelIssue
  /\ panelIssue' = k
  /\ panelReturn' = k
  /\ modality' = "keyboard"
  /\ peek' = NONE
  /\ UNCHANGED <<route, panel, active, hovered, pending, domFocus, visible,
                 layers, badIsolation, badTarget, badRestore>>

ClosePanel ==
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "page"
  /\ panel' = "none"
  /\ panelIssue' = NONE
  /\ LET ret == panelReturn IN
     IF ret # NONE THEN
       IF (ret \in visible) \/ BUG_RESTORE_STALE_HIDDEN THEN
         /\ active' = ret
         /\ pending' = ret
         /\ domFocus' = "body"
         /\ badRestore' = (badRestore \/ (ret \notin visible))
       ELSE
         /\ active' = NONE
         /\ pending' = NONE
         /\ domFocus' = "body"
         /\ UNCHANGED badRestore
     ELSE
       /\ domFocus' = "body"
       /\ UNCHANGED <<active, pending, badRestore>>
  /\ UNCHANGED <<route, hovered, modality, peek, panelReturn, visible,
                 layers, badIsolation, badTarget>>

SwitchRoute ==
  /\ route = "board1"
  /\ ~HasLayer
  /\ panel = "none"
  /\ route' = "board2"
  /\ active' = NONE
  /\ hovered' = NONE
  /\ peek' = NONE
  /\ panelReturn' = NONE
  /\ pending' = NONE
  /\ domFocus' = "body"
  /\ UNCHANGED <<panel, panelIssue, modality, visible, layers,
                 badIsolation, badTarget, badRestore>>

\* --- 5. Foreground Layer Stack: Push, Nested/Handoff, Action Focus, Pop (useFocusLayer + focus-store.ts) ---

\* Open primary foreground layer (e.g. ActionMenu / Dialog / Command Palette).
PushLayer1 ==
  /\ route = "board1"
  /\ Len(layers) = 0
  /\ LET ret == IF panel = "none" THEN active ELSE NONE
         entry == [id |-> 1, ret |-> ret, moved |-> FALSE, field |-> NONE, trig |-> NONE]
     IN
     /\ layers' = << entry >>
     /\ peek' = NONE
     /\ domFocus' = "layer1"
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, panelReturn,
                 pending, visible, badIsolation, badTarget, badRestore>>

\* Open nested layer 2 on top of layer 1 (e.g. ConfirmDialog from ActionMenu, or sub-popover).
PushLayer2 ==
  /\ route = "board1"
  /\ Len(layers) = 1
  /\ layers[1].id = 1
  /\ LET entry == [id |-> 2, ret |-> NONE, moved |-> FALSE, field |-> NONE, trig |-> NONE]
     IN
     /\ layers' = Append(layers, entry)
     /\ peek' = NONE
     /\ domFocus' = "layer2"
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, panelReturn,
                 pending, visible, badIsolation, badTarget, badRestore>>

\* An explicit action inside a layer moves focus to a new target (e.g. CreateIssue focusing I2).
\* Mirrors focusItem(target, "programmatic") bumping focusRevision while layer is open.
LayerActionMovesFocus(k) ==
  /\ k \in visible
  /\ route = "board1"
  /\ HasLayer
  /\ panel = "none"
  /\ active # k
  /\ active' = k
  /\ pending' = k
  /\ layers' = MarkLayersMoved(layers)
  /\ UNCHANGED <<route, panel, panelIssue, hovered, modality, peek, panelReturn,
                 domFocus, visible, badIsolation, badTarget, badRestore>>

\* Menu-to-dialog handoff: layer 1 unmounts while child layer 2 sits above it (popFocusLayer:490-498).
PopLayer1Handoff ==
  /\ route = "board1"
  /\ Len(layers) = 2
  /\ layers[1].id = 1
  /\ layers[2].id = 2
  /\ IF BUG_HANDOFF_LOSES_RETURN THEN
       \* Broken: drops layer 1's returnTarget instead of handing it to child layer 2.
       layers' = << layers[2] >>
     ELSE
       \* The child keeps layer 1's return address, a picker's button included (popFocusLayer hands returnElement on).
       layers' = << [layers[2] EXCEPT !.ret = layers[1].ret, !.moved = layers[1].moved,
                                       !.field = layers[1].field, !.trig = layers[1].trig] >>
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, peek, panelReturn,
                 pending, domFocus, visible, badIsolation, badTarget, badRestore>>

\* A property picker (P: the Priority row, L: the Labels row) opens beside the field's own button. Its Escape hands focus back
\* to that button, whatever held focus before it opened: the row a picker edits, never the row the last picker returned to.
PushPicker(f) ==
  /\ f \in {"P", "L"}
  /\ route = "board1"
  /\ Len(layers) = 0
  /\ panel = "none"
  /\ LET entry == [id |-> 1, ret |-> NONE, moved |-> FALSE, field |-> f,
                   trig |-> IF BUG_PICKER_TRIGGER_STALE /\ domFocus \in {"P", "L"} THEN domFocus ELSE f]
     IN
     /\ layers' = << entry >>
     /\ peek' = NONE
     /\ domFocus' = "layer1"
  /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, panelReturn,
                 pending, visible, badIsolation, badTarget, badRestore>>

\* Close topmost layer (index = Len(layers)), executing popFocusLayer + useFocusLayer cleanup.
PopTopLayer ==
  /\ route = "board1"
  /\ HasLayer
  /\ LET top == layers[Len(layers)]
         rest == SubSeq(layers, 1, Len(layers) - 1)
     IN
     /\ layers' = rest
     /\ IF Len(rest) > 0 THEN
          \* Parent layer remains underneath -> focus returns inside parent layer, not board.
          /\ domFocus' = IF rest[Len(rest)].id = 1 THEN "layer1" ELSE "layer2"
          /\ UNCHANGED <<active, pending, badRestore>>
        ELSE IF top.moved /\ ~BUG_RESTORE_CLOBBERS_ACTION THEN
          \* Preserve the action's focus destination if it is still visible.
          /\ domFocus' = IF panel = "page" THEN "panel" ELSE "body"
          /\ IF active # NONE /\ active \notin visible /\ ~BUG_MOVED_ACTION_STALE_VISIBLE THEN
               /\ active' = NONE
               /\ pending' = NONE
             ELSE
               UNCHANGED <<active, pending>>
          /\ UNCHANGED badRestore
        ELSE IF top.trig # NONE THEN
          \* A property picker: focus returns to the button it opened beside, which must be its own field's row (F5: it
          \* returned to the row of the picker that had closed before it). A board item filtered out while it was open loses
          \* the ring rather than stranding it.
          /\ domFocus' = top.trig
          /\ badRestore' = (badRestore \/ top.trig # top.field)
          /\ IF active # NONE /\ active \notin visible /\ ~BUG_PICKER_STALE_HIDDEN
               THEN /\ active' = NONE
                    /\ pending' = NONE
               ELSE UNCHANGED <<active, pending>>
        ELSE IF top.ret # NONE THEN
          \* Stack empty and we have a captured logical returnTarget.
          IF top.moved /\ BUG_RESTORE_CLOBBERS_ACTION THEN
            \* Broken: clobbers action's new focus with old returnTarget!
            /\ active' = top.ret
            /\ pending' = top.ret
            /\ domFocus' = "body"
            /\ badRestore' = TRUE
          ELSE IF (top.ret \in visible) \/ BUG_RESTORE_STALE_HIDDEN THEN
            /\ active' = top.ret
            /\ pending' = top.ret
            /\ domFocus' = "body"
            /\ badRestore' = (badRestore \/ (top.ret \notin visible))
          ELSE
            /\ active' = NONE
            /\ pending' = NONE
            /\ domFocus' = "body"
            /\ UNCHANGED badRestore
        ELSE
          \* No returnTarget captured (e.g. handoff lost it when panel = "none" and active # NONE).
          /\ domFocus' = IF panel = "page" THEN "panel" ELSE "body"
          /\ badRestore' = (badRestore \/ (panel = "none" /\ active # NONE /\ ~top.moved))
          /\ UNCHANGED <<active, pending>>
  /\ UNCHANGED <<route, panel, panelIssue, hovered, modality, peek, panelReturn,
                 visible, badIsolation, badTarget>>

\* --- 6. Escape key dispatch (shortcuts.tsx back + resolveEscapeAction) ---

PressEscape ==
  /\ route = "board1"
  /\ LET act == ResolveEscape IN
     CASE act = "layer" ->
            PopTopLayer
       [] act = "peek" ->
            /\ peek' = NONE
            /\ badIsolation' = (badIsolation \/ HasLayer)
            /\ UNCHANGED <<route, panel, panelIssue, active, hovered, modality, panelReturn,
                           pending, domFocus, visible, layers, badTarget, badRestore>>
       [] act = "ui-escape" ->
            /\ badIsolation' = (badIsolation \/ HasLayer)
            /\ panel' = "none"
            /\ panelIssue' = NONE
            /\ domFocus' = IF HasLayer THEN domFocus ELSE "body"
            /\ LET ret == panelReturn IN
               IF ~HasLayer /\ ret # NONE /\ ret \in visible THEN
                 /\ active' = ret
                 /\ pending' = ret
               ELSE IF ~HasLayer /\ ret # NONE /\ ret \notin visible THEN
                 /\ active' = NONE
                 /\ pending' = NONE
               ELSE
                 UNCHANGED <<active, pending>>
            /\ UNCHANGED <<route, hovered, modality, peek, panelReturn, visible,
                           layers, badTarget, badRestore>>
       [] act = "clear-focus" ->
            /\ badIsolation' = (badIsolation \/ HasLayer)
            /\ active' = NONE
            /\ peek' = NONE
            /\ pending' = NONE
            /\ domFocus' = IF BUG_DOUBLE_FOCUS_OWNER THEN domFocus ELSE "body"
            /\ UNCHANGED <<route, panel, panelIssue, hovered, modality, panelReturn,
                           visible, layers, badTarget, badRestore>>
       [] OTHER ->
            UNCHANGED vars

\* --- 7. Surface filter / deletion reconciliation (setSurfaceOrder with reconcile = TRUE) ---

FilterOutI1 ==
  /\ route = "board1"
  /\ "I1" \in visible
  /\ panelIssue # "I1"
  /\ visible' = {"I2"}
  /\ IF active = "I1" /\ ~HasLayer THEN
       /\ active' = NONE
       /\ pending' = NONE
       /\ domFocus' = IF domFocus = "I1" THEN "body" ELSE domFocus
     ELSE
       UNCHANGED <<active, pending, domFocus>>
  /\ peek' = IF peek = "I1" THEN NONE ELSE peek
  /\ hovered' = IF hovered = "I1" /\ ~BUG_STALE_HOVER_ON_FILTER THEN NONE ELSE hovered
  /\ UNCHANGED <<route, panel, panelIssue, modality, panelReturn,
                 layers, badIsolation, badTarget, badRestore>>

Done ==
  /\ route = "board2"
  /\ UNCHANGED vars

Next ==
  \/ \E k \in ITEMS : KeyboardStepBoard(k)
  \/ FlushPendingFocus
  \/ \E k \in ITEMS : DomFocusRow(k)
  \/ EmptySpaceClick
  \/ \E k \in ITEMS \cup {NONE} : PointerHover(k)
  \/ TogglePeek
  \/ \E p \in {"issue-action", "committed-only"} : RunIssueShortcut(p)
  \/ OpenPanel
  \/ \E k \in ITEMS : StepInPanel(k)
  \/ ClosePanel
  \/ SwitchRoute
  \/ PushLayer1
  \/ PushLayer2
  \/ \E f \in {"P", "L"} : PushPicker(f)
  \/ \E k \in ITEMS : LayerActionMovesFocus(k)
  \/ PopLayer1Handoff
  \/ PopTopLayer
  \/ PressEscape
  \/ FilterOutI1
  \/ Done

\* --- Invariants (promises to users) ---

\* 1. Single-focus ownership:
\*    - When settled (no pending flush, no open layer, no open panel), DOM focus on a board row
\*      never diverges from `active` (never two distinct focus rings or a stray ring after clear).
\*    - When no layer is open, `active` and `peek` never reference a filtered-out/hidden item.
SingleFocusOwnership ==
  /\ (~HasLayer /\ panel = "none" /\ pending = NONE /\ domFocus \in ITEMS) => (domFocus = active)
  /\ (~HasLayer /\ panel = "none" /\ active # NONE) => (active \in visible)
  /\ (peek # NONE) => (peek \in visible)

\* 2. Foreground overlay isolation:
\*    - While any foreground layer is open, Peek is never open, DOM focus never leaks to a background
\*      board card, and Escape / pending focus flushes never bypass the topmost layer.
ForegroundOverlayIsolation ==
  /\ ~badIsolation
  /\ HasLayer => (peek = NONE /\ domFocus \notin ITEMS)
  /\ (panel = "page") => (peek = NONE /\ domFocus \notin ITEMS)

\* 3. Activation target accuracy:
\*    - Shortcuts, Enter, and Peek always resolve the exact target for the current surface,
\*      open panel, and input modality (resting pointer hover never hijacks keyboard navigation;
\*      open issue panel never leaks actions to background board cards).
ActivationTargetAccuracy ==
  ~badTarget

\* 4. Focus restoration:
\*    - Closing a layer (including menu-to-dialog handoff) or issue panel restores focus to the
\*      captured visible target, clears focus if that target was filtered out, and never clobbers
\*      an explicit focus change performed by an action while the layer was open.
FocusRestoration ==
  ~badRestore

====
