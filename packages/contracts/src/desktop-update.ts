// Adapted from pingdotgg/t3code@2306a1f2 packages/contracts (DesktopUpdateState) and apps/desktop/src/ipc/channels.ts
/** What the desktop updater is doing; main owns it and sends every change to the window. */
export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopUpdateState = {
  enabled: boolean;
  status: DesktopUpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  downloadedVersion: string | null;
  /** 0–100 while downloading, 100 once downloaded. */
  downloadPercent: number | null;
  checkedAt: string | null;
  /** Why updates are off (`disabled`), or what went wrong (`error`, or a failed download/install kept beside its offer). */
  message: string | null;
  errorContext: "check" | "download" | "install" | null;
  canRetry: boolean;
  /** A version this app last tried to install that did not apply (the app restarted on the old version). */
  notAppliedVersion: string | null;
  /** Bumps on every check the user asked for, so the window can answer it even when nothing changed. */
  userCheck: number;
};

/** Renderer → main update operations (sender-checked like the rest of the bridge). */
export const DESKTOP_UPDATE_STATE = "lira:update-state";
export const DESKTOP_UPDATE_CHECK = "lira:update-check";
export const DESKTOP_UPDATE_DOWNLOAD = "lira:update-download";
export const DESKTOP_UPDATE_INSTALL = "lira:update-install";
/** Main → renderer: the new state. */
export const DESKTOP_UPDATE_CHANGED = "lira:update-changed";

export type DesktopUpdateActionResult = { accepted: boolean; completed: boolean; state: DesktopUpdateState };
