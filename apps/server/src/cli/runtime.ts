// Adapted from pingdotgg/t3code@2306a1f2 apps/server/src/cloud/pinnedRuntime.ts and apps/server/src/cli/update.ts
import { spawnSync } from "node:child_process";
import { installRuntime } from "../service-runtime";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * The independent CLI install (install.sh, `lira update`): `<app root>/runtime/versions/<version>/lira`, a
 * `runtime/launchers` list of the launcher scripts pointing into it, and a two-line launcher script in the user's bin
 * folder. Replacing that script with rename(2) is the atomic switch between versions.
 */
export const COMMAND = "lira";
const INSTALL_COMPLETE = ".install-complete";
const MAX_LAUNCHER_BYTES = 4096;
const LAUNCHER = /^#!\/bin\/sh\nexec '((?:[^']|'\\'')*)' "\$@"\n$/;

export type RuntimeLayout = { runtimeDir: string; versionsDir: string; launchersFile: string };

export function runtimeLayout(runtimeDir: string): RuntimeLayout {
  return { runtimeDir, versionsDir: join(runtimeDir, "versions"), launchersFile: join(runtimeDir, "launchers") };
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** The version directory name when `candidate` is exactly `<versionsDir>/<version>/lira`. */
export function versionOfExecutable(versionsDir: string, candidate: string): string | undefined {
  for (const [base, file] of [[versionsDir, candidate], [real(versionsDir), real(candidate)]] as const) {
    const parts = relative(base, resolve(file)).split(/[\\/]/);
    if (parts.length === 2 && parts[1] === COMMAND && parts[0] && !parts[0].startsWith(".") && parts[0] !== "..") return parts[0];
  }
  return undefined;
}

/**
 * The runtime a running executable belongs to: exactly `<...>/runtime/versions/<v>/lira` with a matching
 * `.install-complete`, since uninstall deletes that whole `runtime` folder.
 */
export function runtimeOfExecutable(executable: string): { layout: RuntimeLayout; version: string } | undefined {
  const file = real(executable);
  const versionsDir = dirname(dirname(file));
  const runtimeDir = dirname(versionsDir);
  if (basename(versionsDir) !== "versions" || basename(runtimeDir) !== "runtime") return undefined;
  const layout = runtimeLayout(runtimeDir);
  const version = versionOfExecutable(versionsDir, file);
  return version && installedVersion(layout, version) ? { layout, version } : undefined;
}

export function launcherScript(executable: string): string {
  return `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;
}

/** The executable an unedited launcher script runs; a user's own wrapper, a link or a binary gives undefined. */
export function readLauncherTarget(launcher: string): string | undefined {
  try {
    const info = lstatSync(launcher);
    if (!info.isFile() || info.size > MAX_LAUNCHER_BYTES) return undefined;
    return LAUNCHER.exec(readFileSync(launcher, "utf8"))?.[1]?.replaceAll("'\\''", "'");
  } catch {
    return undefined;
  }
}

/** A launcher script, or a symlink, into this runtime's versions: the only kind update repoints and uninstall removes. */
export function ownsLauncher(layout: RuntimeLayout, launcher: string): boolean {
  let target = readLauncherTarget(launcher);
  if (target === undefined) {
    try {
      const link = readlinkSync(launcher);
      target = isAbsolute(link) ? link : resolve(dirname(launcher), link);
    } catch {
      return false;
    }
  }
  return versionOfExecutable(layout.versionsDir, target) !== undefined;
}

export function recordedLaunchers(layout: RuntimeLayout): string[] {
  try {
    return [...new Set(readFileSync(layout.launchersFile, "utf8").split("\n").map((line) => line.trim()).filter((line) => isAbsolute(line)))];
  } catch {
    return [];
  }
}

/** Points a launcher at `executable` by writing a sibling and renaming it over the old one: no moment without a command. */
export function writeLauncher(launcher: string, executable: string) {
  const staging = join(dirname(launcher), `.${COMMAND}.${process.pid}.${randomBytes(4).toString("hex")}`);
  writeFileSync(staging, launcherScript(executable), { mode: 0o755, flag: "wx" });
  try {
    renameSync(staging, launcher);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

export function installedVersion(layout: RuntimeLayout, version: string): string | undefined {
  const dir = join(layout.versionsDir, version);
  try {
    return readFileSync(join(dir, INSTALL_COMPLETE), "utf8").trim() === version ? join(dir, COMMAND) : undefined;
  } catch {
    return undefined;
  }
}

export { compareVersions } from "../release-version";

// --- Release feed ---

export type ReleaseFeed = { baseUrl: string };

/** GitHub Releases, or a mirror (LIRA_RELEASE_BASE_URL) with the same `latest/download` and `download/v<version>` paths. */
export function releaseFeed(env: Record<string, string | undefined> = process.env): ReleaseFeed {
  const override = env.LIRA_RELEASE_BASE_URL?.trim().replace(/\/+$/, "");
  const repo = env.LIRA_REPO?.trim() || "sairajchouhan/Lira";
  return { baseUrl: override || `https://github.com/${repo}/releases` };
}

export function releaseAsset(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : undefined;
  if (!os || !cpu) throw new Error(`There is no lira release for ${platform}-${arch}.`);
  return `lira-${os}-${cpu}.tar.gz`;
}

function releaseUrl(feed: ReleaseFeed, version: string | undefined, file: string) {
  return version ? `${feed.baseUrl}/download/v${version.replace(/^v/, "")}/${file}` : `${feed.baseUrl}/latest/download/${file}`;
}

async function download(url: string): Promise<Uint8Array | undefined> {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}

/** `SHA256SUMS` (T3's name), or the `checksums.txt` that existing Lira releases carry. */
async function expectedChecksum(feed: ReleaseFeed, version: string | undefined, asset: string): Promise<string> {
  for (const name of ["SHA256SUMS", "checksums.txt"]) {
    const body = await download(releaseUrl(feed, version, name));
    if (!body) continue;
    for (const line of new TextDecoder().decode(body).split("\n")) {
      const [sum, file] = line.trim().split(/\s+/, 2);
      if (sum && file && (file === asset || file === `*${asset}`) && /^[0-9a-f]{64}$/i.test(sum)) return sum.toLowerCase();
    }
    throw new Error(`${name} has no entry for ${asset}.`);
  }
  throw new Error(`The release${version ? ` v${version}` : ""} has no checksums.`);
}

function run(argv: string[], cwd?: string): { code: number; stdout: string; stderr: string } {
  const child = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" } });
  return { code: child.status ?? 1, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
}

/**
 * Downloads, verifies and unpacks a release into `<versionsDir>/<version>`. The archive is checked against the release
 * checksums and the unpacked binary must run and name its own version before the directory is published by rename.
 */
export async function stageRelease(input: {
  layout: RuntimeLayout;
  feed: ReleaseFeed;
  version?: string;
  onStep?: (message: string) => void;
}): Promise<{ version: string; executable: string; reused: boolean }> {
  const { layout, feed } = input;
  const step = input.onStep ?? (() => {});
  const requested = input.version?.replace(/^v/, "");
  if (requested) {
    const existing = installedVersion(layout, requested);
    if (existing) {
      await installRuntime({ appRoot: dirname(layout.runtimeDir), source: existing, version: requested });
      return { version: requested, executable: existing, reused: true };
    }
  }
  const asset = releaseAsset();
  step(`Finding ${requested ? `v${requested}` : "the latest release"}...`);
  const expected = await expectedChecksum(feed, requested, asset);
  step(`Downloading ${asset}...`);
  const archive = await download(releaseUrl(feed, requested, asset));
  if (!archive) throw new Error(`The release has no ${asset}.`);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) throw new Error(`Checksum mismatch for ${asset}; nothing was installed.`);

  mkdirSync(layout.versionsDir, { recursive: true });
  const staging = mkdtempSync(join(layout.versionsDir, ".staging-"));
  try {
    writeFileSync(join(staging, asset), archive);
    const untar = run(["tar", "-xzf", asset], staging);
    if (untar.code !== 0) throw new Error(`Could not unpack ${asset}: ${untar.stderr.trim()}`);
    rmSync(join(staging, asset));
    const executable = join(staging, COMMAND);
    if (!existsSync(executable) || !statSync(executable).isFile()) throw new Error(`${asset} has no ${COMMAND} executable.`);
    const probe = run([executable, "--version"]);
    const version = /^lira v(\S+)\s*$/.exec(probe.stdout)?.[1];
    if (probe.code !== 0 || !version) throw new Error("The downloaded lira does not run.");
    if (requested && version !== requested) throw new Error(`The release for v${requested} contains lira v${version}.`);
    const existing = installedVersion(layout, version);
    if (existing) {
      await installRuntime({ appRoot: dirname(layout.runtimeDir), source: existing, version });
      return { version, executable: existing, reused: true };
    }
    await installRuntime({ appRoot: dirname(layout.runtimeDir), source: executable, version });
    return { version, executable: join(layout.versionsDir, version, COMMAND), reused: false };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Removes versions nothing uses; `keep` holds version names (the new one, a running service's, this process's). */
export function pruneVersions(layout: RuntimeLayout, keep: Iterable<string>): string[] {
  const kept = new Set(keep);
  for (const launcher of recordedLaunchers(layout)) {
    const target = readLauncherTarget(launcher);
    const version = target && versionOfExecutable(layout.versionsDir, target);
    if (version) kept.add(version);
  }
  const removed: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(layout.versionsDir);
  } catch {}
  for (const entry of entries) {
    if (entry.startsWith(".") || kept.has(entry)) continue;
    rmSync(join(layout.versionsDir, entry), { recursive: true, force: true });
    removed.push(entry);
  }
  return removed;
}
