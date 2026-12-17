/**
 * The desktop app's updater as the window sees it. Main owns the state (apps/desktop/src/updates.ts) and sends every change;
 * this keeps the latest for the sidebar's update pill (features/navigation/sidebar-update.tsx) and Settings › About, and
 * answers a check the user asked for (the app menu, ⌘K, About) in a toast.
 */
import { useSyncExternalStore } from "react";
import type { DesktopBridge } from "@lira/contracts/desktop-bridge";
import type { DesktopUpdateState } from "@lira/contracts/desktop-update";
import { showNotification } from "./app-notifications";

let state: DesktopUpdateState | undefined;
let bridge: DesktopBridge | undefined;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The desktop updater's state as main last sent it; undefined outside the desktop app. */
export const useDesktopUpdate = () => useSyncExternalStore(subscribe, () => state);
export const desktopUpdate = () => state;

function apply(next: DesktopUpdateState) {
  const previous = state;
  state = next;
  for (const listener of listeners) listener();
  if (previous === undefined || next.userCheck <= previous.userCheck) return;
  if (!next.enabled) showNotification({ text: "Updates are off", detail: next.message ?? undefined });
  else if (next.status === "error") showNotification({ text: "Couldn’t check for updates", detail: next.message ?? undefined, error: true });
  else if (next.status === "up-to-date") showNotification({ text: "Lira is up to date", detail: `You have the newest version, ${next.currentVersion}.` });
  // Linear's desktop app answers a check the user asked for that found a version with its "Update available" toast and its button.
  else if (next.status === "available")
    showNotification({ text: "Update available", detail: `Lira ${next.availableVersion} is available.`, action: { label: "Download", onClick: () => void bridge?.downloadUpdate().catch(() => {}) } });
  else if (next.status === "downloaded")
    showNotification({ text: "Update ready", detail: `Lira ${next.downloadedVersion} is downloaded.`, action: { label: "Restart to update", onClick: () => void bridge?.installUpdate().catch(() => {}) } });
}

let started = false;
export function startDesktopUpdates(desktop: DesktopBridge) {
  if (started) return;
  started = true;
  bridge = desktop;
  desktop.onUpdateState(apply);
  void desktop.updateState().then((initial) => {
    if (!state) apply(initial);
  }, () => {});
}
