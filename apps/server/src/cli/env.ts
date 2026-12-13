import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isValidInstanceName, profileDirectories } from "../instance-files";
import { savedInstancePort } from "../config";

type Environment = Record<string, string | undefined>;

/** Durable app root (settings, user.db, `profiles/<id>`): macOS Application Support, else the XDG data dir. */
export function defaultAppRoot(
  homeDir: string = homedir(),
  env: Environment = process.env,
  platform: string = process.platform,
): string {
  if (platform === "darwin") return join(homeDir, "Library", "Application Support", "Lira");
  if (env.XDG_DATA_HOME?.trim()) return join(resolve(env.XDG_DATA_HOME.trim()), "lira");
  return join(homeDir, ".local", "share", "lira");
}

/** Rebuildable app root (cache.db, trips): macOS Caches, else the XDG cache dir. */
export function defaultCacheRoot(
  homeDir: string = homedir(),
  env: Environment = process.env,
  platform: string = process.platform,
): string {
  if (platform === "darwin") return join(homeDir, "Library", "Caches", "Lira");
  if (env.XDG_CACHE_HOME?.trim()) return join(resolve(env.XDG_CACHE_HOME.trim()), "lira");
  return join(homeDir, ".cache", "lira");
}

export type InstancePaths = {
  instance: string;
  appRoot: string;
  cacheRoot: string;
  instanceDir: string;
  cacheDir: string;
  settingsFile: string;
  cacheFile: string;
  userFile: string;
  tripsFile: string;
};

/** Resolves a profile's durable folder and rebuildable cache. `LIRA_HOME` (or `home`) overrides both roots. */
export function resolveInstancePaths(options: {
  instance?: string;
  home?: string;
  homeDir?: string;
  env?: Environment;
  platform?: string;
} = {}): InstancePaths {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const instance = options.instance?.trim() || "default";
  if (!isValidInstanceName(instance)) {
    throw new Error(`Invalid instance name "${instance}": use letters, digits, ".", "-" and "_".`);
  }
  const explicitHome = options.home?.trim() || env.LIRA_HOME?.trim();
  const homeDir = options.homeDir ?? homedir();
  const appRoot = explicitHome ? resolve(explicitHome) : defaultAppRoot(homeDir, env, platform);
  const cacheRoot = explicitHome ? resolve(explicitHome) : defaultCacheRoot(homeDir, env, platform);
  const { dataDir: instanceDir, cacheDir } = profileDirectories(appRoot, cacheRoot, instance);
  const cacheFile = env.JIRA_CACHE?.trim() ? resolve(env.JIRA_CACHE.trim()) : join(cacheDir, "cache.db");
  const tripsFile = env.JIRA_TRIPS?.trim() ? resolve(env.JIRA_TRIPS.trim()) : join(cacheDir, "trips.jsonl");
  return {
    instance,
    appRoot,
    cacheRoot,
    instanceDir,
    cacheDir,
    settingsFile: join(instanceDir, "settings.json"),
    cacheFile,
    userFile: join(instanceDir, "user.db"),
    tripsFile,
  };
}

/** Parses `.env` / `credentials.env` lines (`KEY=val`, `export KEY="val"`, `'val'`, comments). */
export function parseEnvText(text: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue = ""] = match;
    let value = rawValue.trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment !== -1) value = value.slice(0, comment).trimEnd();
    }
    parsed[key!] = value;
  }
  return parsed;
}

/** Reads the saved `port` from `<instanceDir>/settings.json`, if present. */
export function readSavedPort(instanceDir: string): number | undefined {
  try {
    const data = JSON.parse(readFileSync(join(instanceDir, "settings.json"), "utf8")) as { port?: unknown };
    return savedInstancePort(data.port);
  } catch {
    return undefined;
  }
}
