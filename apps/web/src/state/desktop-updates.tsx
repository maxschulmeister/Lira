/**
 * The desktop app's updater as the window sees it. Main owns the state (apps/desktop/src/updates.ts) and sends every change;
 * this keeps the latest for the sidebar's update pill (features/navigation/sidebar-update.tsx) and Settings › About, and
 * answers a check the user asked for that found nothing, since no pill appears for it.
 */
import { useSyncExternalStore } from "react";
import type { DesktopBridge } from "@lira/contracts/desktop-bridge";
import type { DesktopUpdateState } from "@lira/contracts/desktop-update";
import { showNotification } from "./app-notifications";

let state: DesktopUpdateState | undefined;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The desktop updater's state as main last sent it; undefined outside the desktop app. */
export const useDesktopUpdate = () => useSyncExternalStore(subscribe, () => state);

function apply(next: DesktopUpdateState) {
  const previous = state;
  state = next;
  for (const listener of listeners) listener();
  if (previous === undefined || next.userCheck <= previous.userCheck) return;
  if (!next.enabled) showNotification({ text: "Updates are off", detail: next.message ?? undefined });
  else if (next.status === "error") showNotification({ text: "Couldn’t check for updates", detail: next.message ?? undefined, error: true });
  else if (next.status === "up-to-date") showNotification({ text: "Lira is up to date", detail: `You have the newest version, ${next.currentVersion}.` });
}

let started = false;
export function startDesktopUpdates(desktop: DesktopBridge) {
  if (started) return;
  started = true;
  desktop.onUpdateState(apply);
  void desktop.updateState().then((initial) => {
    if (!state) apply(initial);
  }, () => {});
}
