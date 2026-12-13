import type { SyncHealth } from "@lira/shared/property-poll";

/** The footer's warning: the server gone (the poll itself failed), else why the mirror can't read Jira; "" when all is well.
 *  Without it a stopped server, an expired token or a Jira outage leaves the app showing old data as if it were current. */
export function syncProblem(health: SyncHealth | undefined, pollFailed: boolean): string {
  if (pollFailed) return "Can't reach the Lira server. Your edits are kept locally until it reconnects.";
  return health?.errors.length ? `Not syncing with Jira: ${health.errors.join(" ")}` : "";
}

/** The boot screen's line while the first sync reads a board: "Board 12: 1,200 of 5,400 issues". */
export function syncProgress(health: SyncHealth): string {
  if (!health.syncing.length) return "Reading your boards' settings from Jira…";
  const n = (value: number) => value.toLocaleString("en-US");
  return health.syncing
    .map((b) => `Board ${b.board}: ${n(b.loaded)} of ${n(b.total)} issues`)
    .join(". ");
}

/** The footer's note after boot, while a board that showed on its first page still streams in (BJ-338); "" once every board
 *  is read. Linear shows the app while bootstrapping with "Still setting up your workspace" (startup-root). */
export const firstSyncNote = (health: SyncHealth | undefined) =>
  health?.syncing.length ? `Still syncing ${syncProgress(health)}` : "";
