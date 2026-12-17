// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/window/DesktopApplicationMenu.ts
import type { MenuItemConstructorOptions } from "electron";

export type MenuCommands = {
  appName: string;
  platform: NodeJS.Platform;
  development: boolean;
  /** Reload, force reload and DevTools always target the app window, never a focused embed. */
  contents(command: "reload" | "forceReload" | "toggleDevTools"): void;
  zoom(direction: "in" | "out" | "reset"): void;
  /** Opens Preferences in the app window. */
  settings(): void;
  /** Opens the project's README in the default browser. */
  help(): void;
  /** Looks for a new version now; absent when this build has no updater. */
  checkForUpdates?(): void;
  uninstall?(): void;
};

/**
 * T3's application menu without its agent items (custom frontend, paste as text, speech). Edit roles
 * keep their usual accelerators: Chromium hands a Cmd key to the page first, so a board shortcut the page handles (⌘Z,
 * ⌘C, ⌘A) never reaches the menu. Nothing here binds j/k/Enter/Escape/⌘K.
 */
export function applicationMenu(commands: MenuCommands): MenuItemConstructorOptions[] {
  const mac = commands.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [];
  const settings: MenuItemConstructorOptions = { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => commands.settings() };
  const updates: MenuItemConstructorOptions[] = commands.checkForUpdates
    ? [{ label: "Check for Updates…", click: () => commands.checkForUpdates?.() }]
    : [];
  if (mac) {
    template.push({
      label: commands.appName,
      submenu: [
        { role: "about" },
        ...updates,
        ...(commands.uninstall ? [{ label: "Uninstall Lira…", click: () => commands.uninstall?.() }] : []),
        { type: "separator" },
        settings,
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    });
  }
  template.push(
    {
      label: "File",
      submenu: mac ? [{ role: "close" }] : [settings, { type: "separator" }, { role: "quit" }],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "delete" },
        { type: "separator" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => commands.contents("reload") },
        { label: "Force Reload", accelerator: "Shift+CmdOrCtrl+R", click: () => commands.contents("forceReload") },
        ...(commands.development
          ? [{
            label: "Toggle Developer Tools",
            accelerator: mac ? "Alt+Command+I" : "Ctrl+Shift+I",
            click: () => commands.contents("toggleDevTools"),
          }]
          : []),
        { type: "separator" },
        { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => commands.zoom("reset") },
        { label: "Zoom In", accelerator: "CmdOrCtrl+=", click: () => commands.zoom("in") },
        { label: "Zoom In", accelerator: "CmdOrCtrl+Plus", visible: false, click: () => commands.zoom("in") },
        { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => commands.zoom("out") },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      role: "windowMenu",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(mac ? [{ type: "separator" as const }, { role: "front" as const }] : []),
      ],
    },
    {
      role: "help",
      submenu: [
        { label: `${commands.appName} Help`, click: () => commands.help() },
        ...(mac || !updates.length ? [] : [{ type: "separator" as const }, ...updates]),
      ],
    },
  );
  return template;
}

/** Accelerators the menu claims itself (click handlers), as `Mod+Key` strings comparable to the web's hotkeys. */
export function claimedAccelerators(template: readonly MenuItemConstructorOptions[]): string[] {
  const result: string[] = [];
  const visit = (items: readonly MenuItemConstructorOptions[]) => {
    for (const item of items) {
      if (item.accelerator && item.click) {
        result.push(String(item.accelerator).replace(/CmdOrCtrl|Command|Ctrl/g, "Mod").replace("Plus", "+"));
      }
      if (Array.isArray(item.submenu)) visit(item.submenu);
    }
  };
  visit(template);
  return result;
}
