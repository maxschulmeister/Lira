import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configuration, DEFAULT_PORT, instancePort, jiraAuth, withAddedBoard, type LocalSettings } from "./config";

/** The profile folder this server or setup runs on (e.g. `~/Library/Application Support/Lira` or `instances/<name>`). */
export function instanceHome(): string {
  const home = process.env.LIRA_HOME;
  if (!home)
    throw new Error(
      "No instance is chosen. Run lira start, or bun start <name> / bun run setup <name>.",
    );
  return home;
}
export const settingsPath = () => join(instanceHome(), "settings.json");

export function readSettingsSync(home?: string): LocalSettings {
  if (!home) return {};
  try {
    return JSON.parse(readFileSync(join(home, "settings.json"), "utf8")) as LocalSettings;
  } catch {
    return {};
  }
}

export const localSettings: LocalSettings = readSettingsSync(process.env.LIRA_HOME);

/** Replaces the in-memory `localSettings` snapshot in place so every module sees newly saved setup settings immediately. */
export function reloadLocalSettings(next: LocalSettings) {
  for (const key of Object.keys(localSettings) as (keyof LocalSettings)[]) delete localSettings[key];
  Object.assign(localSettings, next);
}

/** Re-reads `<LIRA_HOME>/settings.json` from disk into `localSettings` (used by the CLI after setting `LIRA_HOME`). */
export function loadLocalSettingsFromDisk() {
  reloadLocalSettings(readSettingsSync(process.env.LIRA_HOME));
}
export const serverConfiguration = () => configuration(process.env, localSettings);
export const serverAuth = () => jiraAuth(process.env, localSettings);
/** True when `LIRA_HOME` and Jira site/credentials/boards are all valid and ready to start the mirror. */
export function isConfigured(): boolean {
  try {
    instanceHome();
    serverConfiguration();
    return true;
  } catch {
    return false;
  }
}
/** Port to bind even before setup is complete. */
export function configuredPort(): number {
  return instancePort(process.env.PORT, localSettings.port) ?? DEFAULT_PORT;
}

/** Saves the port this server actually bound so the next start reuses it (never port 0, never a stale 3000). */
export async function savePortSetting(port: number): Promise<void> {
  const file = settingsPath();
  let saved: Record<string, unknown> = {};
  const text = await Bun.file(file).text().catch(() => "");
  if (text.trim()) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        saved = parsed as Record<string, unknown>;
      }
    } catch {
      // Never clobber a settings file someone is fixing by hand.
      return;
    }
  }
  if (saved.port === port) {
    localSettings.port = port;
    return;
  }
  await Bun.write(file, JSON.stringify({ ...saved, port }, null, 2) + "\n");
  localSettings.port = port;
}
/** The mirror's SQLite file: the instance's own cache.db, unless JIRA_CACHE names another. */
export const cachePath = () => process.env.JIRA_CACHE || join(instanceHome(), "cache.db");
/** Where the trips to Jira this instance's browsers send are kept (shared/jira-trips.ts): the instance's trips.jsonl, unless
 *  JIRA_TRIPS names another file. */
export const tripsPath = () => process.env.JIRA_TRIPS || join(instanceHome(), "trips.jsonl");
/** Saves a board added in the app for this site (or, with `withoutAddedBoard`, its removal). Re-reads the file first: another
 *  server may have saved to it. A broken file throws, never overwritten. */
export async function saveAddedBoard(board: number, edit = withAddedBoard) {
  const file = Bun.file(settingsPath()),
    saved = edit(
      (await file.exists()) ? await file.json() : {},
      serverAuth().site,
      board,
    );
  await Bun.write(file, JSON.stringify(saved, null, 2) + "\n");
  localSettings.boards = saved.boards;
  localSettings.addedBoards = saved.addedBoards;
  localSettings.removedBoards = saved.removedBoards;
}
