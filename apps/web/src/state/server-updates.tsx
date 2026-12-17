/**
 * The Lira server's updater (apps/server/src/server-updates.ts) as the page sees it: asked every 10 s while the app
 * is visible and the desktop updater does not own the update pill. Installing restarts the server; the page reconnects on its own.
 */
import { useEffect, useSyncExternalStore } from "react";
import { useDesktopUpdate } from "./desktop-updates";

export type ServerUpdate = {
  status: "idle" | "available" | "installing" | "error";
  currentVersion: string;
  availableVersion?: string;
  message?: string;
};

let state: ServerUpdate | undefined;
const listeners = new Set<() => void>();
const set = (next: ServerUpdate) => {
  if (state?.status === next.status && state.currentVersion === next.currentVersion &&
      state.availableVersion === next.availableVersion && state.message === next.message) return;
  state = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useServerUpdate = () => useSyncExternalStore(subscribe, () => state);

async function refresh() {
  try {
    const response = await fetch("/api/updates", { cache: "no-store" });
    const value: unknown = response.ok ? await response.json() : undefined;
    if (!value || typeof value !== "object" || !("status" in value)) return;
    const next = value as ServerUpdate;
    // An install shows until the restarted server answers with its new version (or the old one reports a failure).
    if (state?.status === "installing" && next.currentVersion === state.currentVersion && next.status !== "error") return;
    set(next);
  } catch {}
}

/** Installs the update the server found; the server stages it and restarts. */
export async function installServerUpdate() {
  const current = state;
  if (!current) return;
  set({ ...current, status: "installing", message: undefined });
  try {
    const response = await fetch("/api/updates", { method: "POST" });
    if (response.ok) return;
    const body: unknown = await response.json().catch(() => null);
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "Could not install the update.";
    set({ ...current, status: "error", message });
  } catch {
    set({ ...current, status: "error", message: "Could not reach Lira." });
  }
}

const errorOf = (body: unknown) =>
  body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : undefined;

/** Asks the server to look for a new version now; the answer is its updater's state, or why it could not check. */
export async function checkServerUpdate(): Promise<ServerUpdate | { error: string }> {
  try {
    const response = await fetch("/api/updates/check", { method: "POST" });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok || !body || typeof body !== "object" || !("status" in body)) return { error: errorOf(body) ?? "Could not check for updates." };
    set(body as ServerUpdate);
    return body as ServerUpdate;
  } catch {
    return { error: "Could not reach Lira." };
  }
}

export function useServerUpdates() {
  const desktop = useDesktopUpdate();
  const desktopOwnsUpdates = !!(desktop?.enabled || desktop?.notAppliedVersion);
  useEffect(() => {
    if (desktopOwnsUpdates) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const visibilityChanged = () => {
      clearInterval(timer);
      timer = undefined;
      if (document.hidden) return;
      void refresh();
      timer = setInterval(() => void refresh(), 10_000);
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    visibilityChanged();
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [desktopOwnsUpdates]);
}
