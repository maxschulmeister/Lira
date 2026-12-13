/** One-time import of the old Lira layout into the app root: `bun run import [--dry-run] [--from <dir>] [--name <label>]`.
 *
 *  Reads repo `instances/<name>/`, `~/.config/lira/instances/*` (with its cache and data siblings), and
 *  `<appRoot>/profiles/*`, then copies into the app root (`~/Library/Application Support/Lira` on macOS).
 *  It copies, never deletes: every write goes to a temp name and is renamed into place, already-identical files are
 *  skipped, and a repeated or interrupted run converges. Each profile's Jira pair is copied to its `credentials.env`
 *  (0600) for setup's validated "Import from credentials.env"; it never overwrites a profile's private record, and the old
 *  credentials file stays where it was. Only the `work` instance (or the profile already at the app root)
 *  becomes the default profile; every other source, including a lone `--from`, becomes `profiles/<id>`. */
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseEnvText, resolveInstancePaths } from "@lira/server/cli/env";
import type { LocalSettings } from "@lira/server/config";
import { chmod } from "node:fs/promises";
import { credentialProfileKey, credentialsLocation } from "@lira/server/credentials";
import { profileDirectories } from "@lira/server/instance-files";

type Environment = Record<string, string | undefined>;

type Source = {
  dir: string;
  cacheDir: string;
  dataDir: string;
  label: string;
  settings: LocalSettings;
};

type PlannedFile = {
  source: string;
  destination: string;
  size: number;
  action: "copy" | "same" | "newer";
  content?: Uint8Array;
};

export type ImportOptions = {
  from?: string;
  name?: string;
  dryRun?: boolean;
  root?: string;
  cacheRoot?: string;
  homeDir?: string;
  env?: Environment;
  /** Test seam: runs after each copied file so a test can interrupt the import. */
  onFileCopied?: (destination: string) => void | Promise<void>;
  log?: (line: string) => void;
};

export type ImportResult = { copied: number; skipped: number; credentials: number };

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SKIPPED_DIRS = new Set([".git", "node_modules", "dist"]);
const isCredentialsFile = (name: string) => name === "credentials.env" || /^\.env(?:\.|$)/.test(name);
const isCacheFile = (name: string) => /^cache(?:-[\w.-]+)?\.db(?:-|$)/.test(name) || name === "trips.jsonl";

/** The pre-import roots: config held settings and the credentials file, data held user.db, cache held cache.db. */
function legacyRoots(homeDir: string, env: Environment) {
  const root = (xdg: string | undefined, fallback: string[]) =>
    xdg?.trim() ? resolve(xdg.trim()) : join(homeDir, ...fallback);
  return {
    config: join(root(env.XDG_CONFIG_HOME, [".config"]), "lira"),
    cache: join(root(env.XDG_CACHE_HOME, [".cache"]), "lira"),
    data: join(root(env.XDG_DATA_HOME, [".local", "share"]), "lira"),
  };
}

function readSettings(dir: string): LocalSettings {
  try {
    const data = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as LocalSettings;
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function sourceAt(dir: string, cacheDir: string, dataDir: string): Source {
  const settings = readSettings(dir);
  return {
    dir,
    cacheDir,
    dataDir,
    settings,
    label: settings.name?.trim() || basename(dir),
  };
}

async function directories(path: string): Promise<string[]> {
  return (await readdir(path, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function discoverSources(paths: ReturnType<typeof resolveInstancePaths>, homeDir: string, env: Environment) {
  const sources = new Map<string, Source>();
  const add = (source: Source) => {
    if (!sources.has(source.dir)) sources.set(source.dir, source);
  };
  const addRoot = async (
    parent: string,
    subdir: string,
    cacheRoot: string,
    dataRoot: string,
  ) => {
    for (const name of await directories(join(parent, subdir))) {
      const dataDir = join(dataRoot, subdir, name);
      add(sourceAt(join(parent, subdir, name), join(cacheRoot, subdir, name), dataDir));
    }
  };

  for (const name of await directories(join(REPO_ROOT, "instances"))) {
    const dir = join(REPO_ROOT, "instances", name);
    add(sourceAt(dir, dir, dir));
  }
  const legacy = legacyRoots(homeDir, env);
  await addRoot(legacy.config, "instances", legacy.cache, legacy.data);
  await addRoot(paths.appRoot, "profiles", paths.cacheRoot, paths.appRoot);
  return [...sources.values()];
}

function sourceForFrom(from: string, paths: ReturnType<typeof resolveInstancePaths>, homeDir: string, env: Environment): Source {
  const dir = resolve(from);
  const name = basename(dir);
  const parent = dirname(dir);
  const legacy = legacyRoots(homeDir, env);
  if (parent === join(REPO_ROOT, "instances")) return sourceAt(dir, dir, dir);
  if (parent === join(legacy.config, "instances")) {
    return sourceAt(dir, join(legacy.cache, "instances", name), join(legacy.data, "instances", name));
  }
  if (parent === join(paths.appRoot, "profiles")) {
    return sourceAt(dir, join(paths.cacheRoot, "profiles", name), dir);
  }
  return sourceAt(dir, dir, dir);
}

/** Only `work` (or the profile already at the app root) is the default. A single `--from` that names any other
 *  workspace is a profile, so a second import cannot take the default's place or its credentials. */
function pickDefault(sources: Source[], appRoot: string, explicit: boolean): Source | undefined {
  const named = sources.find(
    (source) =>
      resolve(source.dir) === resolve(appRoot) ||
      basename(source.dir).toLowerCase() === "work" ||
      source.label.toLowerCase() === "work",
  );
  if (named) return named;
  // Discovering a whole old layout has to seed a default; an explicit --from does not.
  return explicit ? undefined : sources[0];
}

function profileId(label: string, taken: Set<string>): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "profile";
  let id = base === "default" ? "workspace" : base;
  for (let suffix = 2; taken.has(id); suffix++) id = `${base === "default" ? "workspace" : base}-${suffix}`;
  taken.add(id);
  return id;
}

async function walk(dir: string): Promise<string[]> {
  const files: string[] = [];
  const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...(await walk(path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = Bun.file(path).stream();
  return (async () => {
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest("hex");
  })();
}

async function planFile(source: string, destination: string, content?: Uint8Array): Promise<PlannedFile> {
  const size = content ? content.length : (await stat(source)).size;
  const planned = { source, destination, size, ...(content ? { content } : {}) };
  const existing = await stat(destination).catch(() => null);
  if (!existing) return { ...planned, action: "copy" };
  if (content) {
    const current = await readFile(destination).catch(() => null);
    const same = current !== null && current.length === size && current.equals(Buffer.from(content));
    return { ...planned, action: same ? "same" : "copy" };
  }
  if (existing.size === size && (await digest(source)) === (await digest(destination))) {
    return { ...planned, action: "same" };
  }
  // Keep data the app wrote after the import: only a newer source replaces a different destination.
  const sourceStat = await stat(source);
  return { ...planned, action: existing.mtimeMs >= sourceStat.mtimeMs ? "newer" : "copy" };
}

let temporary = 0;
async function writeAtomic(destination: string, write: (temp: string) => Promise<void>) {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const temp = `${destination}.import-${process.pid}-${temporary++}.tmp`;
  try {
    await write(temp);
    await rename(temp, destination);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function readCredentialsFrom(source: Source) {
  for (const name of ["credentials.env", ".env"]) {
    const path = join(source.dir, name);
    const text = await readFile(path, "utf8").catch(() => null);
    if (text === null) continue;
    const env = parseEnvText(text);
    const email = env.JIRA_EMAIL?.trim();
    const token = env.JIRA_TOKEN?.trim();
    if (email && token) return { path, credentials: { email, token } };
  }
  return null;
}

/** Imports the old layout into the app root. Throws on the first failed write; already-copied files stay. */
export async function runImport(options: ImportOptions = {}): Promise<ImportResult> {
  const log = options.log ?? console.log;
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const resolved = resolveInstancePaths({
    home: options.root,
    homeDir,
    env: { ...env, ...(options.root ? { LIRA_HOME: options.root } : {}) },
  });
  const appRoot = options.root ? resolve(options.root) : resolved.appRoot;
  const cacheRoot = options.cacheRoot ? resolve(options.cacheRoot) : options.root ? appRoot : resolved.cacheRoot;

  const sources = options.from
    ? [sourceForFrom(options.from, resolved, homeDir, env)]
    : await discoverSources(resolved, homeDir, env);
  if (!sources.length) {
    log("Nothing to import: no old Lira instances found.");
    return { copied: 0, skipped: 0, credentials: 0 };
  }

  const defaultSource = pickDefault(sources, appRoot, Boolean(options.from));
  const taken = new Set<string>();
  const destinations = new Map<Source, { dataDir: string; cacheDir: string }>();
  // A --from import names that one workspace; discovery only renames the default.
  const renaming = (source: Source) => Boolean(options.name && (source === defaultSource || options.from));
  for (const source of sources) {
    if (source === defaultSource) {
      destinations.set(source, { dataDir: appRoot, cacheDir: cacheRoot });
    } else {
      // A profile already under the new root keeps its folder name, so a repeated import does not make a twin.
      const existing =
        dirname(source.dir) === join(appRoot, "profiles") ? basename(source.dir) : undefined;
      let id: string;
      if (existing && existing !== "default" && !taken.has(existing)) {
        taken.add(existing);
        id = existing;
      } else {
        id = profileId(renaming(source) ? options.name! : source.label, taken);
      }
      destinations.set(source, profileDirectories(appRoot, cacheRoot, id));
    }
  }

  const planned = new Map<string, PlannedFile>();
  const credentials = new Map<string, { path: string; credentials: { email: string; token: string } }>();
  for (const source of sources) {
    const target = destinations.get(source)!;
    const named = renaming(source);
    const label = named ? options.name! : source.label;
    const settingsContent = named
      ? Buffer.from(`${JSON.stringify({ ...source.settings, name: label }, null, 2)}\n`)
      : undefined;
    const found = await readCredentialsFrom(source);
    if (found) credentials.set(target.dataDir, found);

    for (const dir of new Set([source.dir, source.dataDir, source.cacheDir])) {
      for (const file of await walk(dir)) {
        const name = basename(file);
        // A profile's private record never travels as a plain copy; setup's import writes a fresh one.
        if (isCredentialsFile(name) || relative(dir, file).split(sep)[0] === "secrets") continue;
        const destination = join(
          isCacheFile(name) ? target.cacheDir : target.dataDir,
          relative(dir, file),
        );
        const content = name === "settings.json" && dir === source.dir ? settingsContent : undefined;
        planned.set(destination, await planFile(file, destination, content));
      }
    }
  }

  for (const file of planned.values()) {
    if (file.action === "copy") log(`copy ${file.source} -> ${file.destination} (${file.size} bytes)`);
    else log(`${file.action} ${file.source} -> ${file.destination} (${file.size} bytes)`);
  }
  for (const [dataDir, saved] of credentials) {
    if (options.dryRun) log(`credentials ${saved.path} -> ${join(dataDir, "credentials.env")}`);
  }

  if (options.dryRun) {
    const copied = [...planned.values()].filter((file) => file.action === "copy").length;
    log(`Dry run: ${copied} file(s) would be copied, ${planned.size - copied} unchanged. Nothing changed.`);
    return { copied: 0, skipped: 0, credentials: 0 };
  }

  let copied = 0;
  for (const file of planned.values()) {
    if (file.action !== "copy") continue;
    await writeAtomic(file.destination, async (temp) => {
      if (file.content) await writeFile(temp, file.content);
      else await copyFile(file.source, temp);
    });
    copied++;
    await options.onFileCopied?.(file.destination);
  }

  let saved = 0;
  for (const [dataDir, found] of credentials) {
    // A profile that already has its private record is set up; a plain copy beside it would never be imported or cleaned.
    if (existsSync(credentialsLocation(credentialProfileKey(dataDir)))) continue;
    const destination = join(dataDir, "credentials.env");
    const { email, token } = found.credentials;
    const content = `JIRA_EMAIL=${JSON.stringify(email)}\nJIRA_TOKEN=${JSON.stringify(token)}\n`;
    if ((await readFile(destination, "utf8").catch(() => null)) !== content) {
      await mkdir(dataDir, { recursive: true });
      await writeAtomic(destination, async (temp) => {
        await writeFile(temp, content, { mode: 0o600 });
        await chmod(temp, 0o600);
      });
    }
    saved++;
  }

  log(`Imported ${copied} file(s), ${planned.size - copied} already in place, ${saved} credential(s).`);
  return { copied, skipped: planned.size - copied, credentials: saved };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let from: string | undefined;
  let name: string | undefined;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--from" || arg.startsWith("--from=")) {
      from = arg.includes("=") ? arg.slice("--from=".length) : args[++i];
      if (!from) throw new Error("--from needs a directory.");
    } else if (arg === "--name" || arg.startsWith("--name=")) {
      name = arg.includes("=") ? arg.slice("--name=".length) : args[++i];
      if (!name) throw new Error("--name needs a label.");
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "bun run import [--dry-run] [--from <dir>] [--name <label>]\n\n" +
          "Copies the old Lira instances into the app's data root, moves each Jira token into the credential store,\n" +
          "and leaves every source file untouched. --dry-run prints each file and changes nothing.",
      );
      process.exit(0);
    } else throw new Error(`Unknown option "${arg}". Run bun run import --help.`);
  }
  runImport({ from, name, dryRun }).catch((error) => {
    console.error(`import: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
