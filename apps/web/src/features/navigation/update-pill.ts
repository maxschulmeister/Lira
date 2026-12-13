/** What the sidebar's update pill shows: one step of one updater, the desktop app's first (it restarts the whole app). */
import type { DesktopUpdateState } from "@lira/contracts/desktop-update";
import type { ServerUpdate } from "../../state/server-updates";

export type UpdatePill =
  | { source: "desktop" | "server"; step: "available"; version: string }
  | { source: "desktop"; step: "downloading"; version: string; percent: number }
  | { source: "desktop"; step: "ready"; version: string }
  | { source: "server"; step: "installing"; version: string }
  | { source: "desktop" | "server"; step: "failed"; version: string; message: string };

export function updatePill(desktop: DesktopUpdateState | undefined, server: ServerUpdate | undefined): UpdatePill | undefined {
  if (desktop?.enabled || desktop?.notAppliedVersion) {
    const version = desktop.notAppliedVersion ?? desktop.downloadedVersion ?? desktop.availableVersion ?? desktop.currentVersion;
    if (desktop.status === "downloading") return { source: "desktop", step: "downloading", version, percent: Math.round(desktop.downloadPercent ?? 0) };
    if (desktop.errorContext === "install" || (desktop.errorContext === "download" && desktop.message))
      return { source: "desktop", step: "failed", version, message: desktop.message ?? `Lira ${version} could not be installed.` };
    if (desktop.status === "downloaded") return { source: "desktop", step: "ready", version };
    if (desktop.notAppliedVersion)
      return { source: "desktop", step: "failed", version, message: `Lira ${version} did not install; this is still ${desktop.currentVersion}.` };
    if (desktop.status === "available") return { source: "desktop", step: "available", version };
  }
  const version = server?.availableVersion;
  if (!server || !version) return undefined;
  if (server.status === "available") return { source: "server", step: "available", version };
  if (server.status === "installing") return { source: "server", step: "installing", version };
  if (server.status === "error") return { source: "server", step: "failed", version, message: server.message ?? `Lira ${version} could not be installed.` };
  return undefined;
}
