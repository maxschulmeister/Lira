export const title = "Lira focus, selection, hover, overlay, and navigation state machine";

export const state = (v) => ({
  Route:
    v.route === "board2"
      ? "Board 2 (cleared)"
      : v.panel === "page"
        ? `Board 1 + Issue ${v.panelIssue} open`
        : "Board 1",
  Focus:
    v.active === "none"
      ? `None (${v.modality}, DOM: ${v.domFocus})`
      : `${v.active} (${v.modality}, DOM: ${v.domFocus}${v.pending !== "none" ? `, pending ${v.pending}` : ""})`,
  HoverAndPeek: `hover=${v.hovered}, peek=${v.peek}`,
  Layers:
    v.layers.length === 0
      ? "None"
      : v.layers.map((l) => `L${l.id}(ret=${l.ret}${l.moved ? ",moved" : ""})`).join(" -> "),
});

export const step = (action) => {
  const labels = {
    KeyboardStepBoard: "step board focus with j/k",
    FlushPendingFocus: "flush pending DOM focus",
    DomFocusRow: "Tab/click focuses board row",
    EmptySpaceClick: "click empty board space",
    PointerHover: "move pointer hover",
    TogglePeek: "toggle View Peek (Space)",
    RunIssueShortcut: "run issue shortcut (S/A/Enter)",
    OpenPanel: "open issue panel",
    StepInPanel: "step issue inside panel (j/k)",
    ClosePanel: "close issue panel",
    SwitchRoute: "switch to another board",
    PushLayer1: "open foreground layer (menu/dialog)",
    PushLayer2: "open nested child layer (dialog)",
    LayerActionMovesFocus: "layer action moves focus explicitly",
    PopLayer1Handoff: "parent menu unmounts (handoff to dialog)",
    PopTopLayer: "close topmost foreground layer",
    PressEscape: "press Escape",
    FilterOutI1: "filter/delete I1 from board",
  };
  return labels[action] ?? action;
};

export const group = (v) =>
  v.badIsolation || v.badTarget || v.badRestore
    ? "error"
    : v.route === "board2"
      ? "done"
      : "active";

export const colors = { active: "blue", done: "teal", error: "pink" };
