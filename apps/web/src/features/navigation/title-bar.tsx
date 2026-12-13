/**
 * The macOS desktop window's title bar, drawn as Linear's: the sidebar's first row holds the traffic lights at its left and
 * Go back / Go forward at its right, and it drags the window like a native title bar.
 */
import { IconButton } from "../../components/button";
import { Icon } from "../../components/icons";
import { hotkeyOf, runShortcut } from "./shortcuts";

export function TitleBarRow() {
  return (
    <div className="title-bar-row">
      <IconButton label="Go back" tooltip="Go back" shortcut={hotkeyOf("history-back")} variant="muted" size="medium" onClick={() => runShortcut("history-back")}>
        <Icon name="back" />
      </IconButton>
      <IconButton label="Go forward" tooltip="Go forward" shortcut={hotkeyOf("history-forward")} variant="muted" size="medium" onClick={() => runShortcut("history-forward")}>
        <Icon name="forward" />
      </IconButton>
    </div>
  );
}
