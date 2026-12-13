import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compareVersions } from "./release-version";

export const runtimePaths = (appRoot: string) => {
  const runtime = join(appRoot, "runtime");
  return { runtime, versions: join(runtime, "versions"), current: join(runtime, "current"), executable: join(runtime, "current", "lira") };
};

const validVersion = (version: string) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version);

export function currentRuntimeVersion(appRoot: string): string | undefined {
  const paths = runtimePaths(appRoot);
  try {
    const target = readlinkSync(paths.current);
    const version = target.replace(/^versions\//, "");
    return target === `versions/${version}` && validVersion(version) &&
      existsSync(join(paths.versions, version, "lira")) &&
      readFileSync(join(paths.versions, version, ".install-complete"), "utf8").trim() === version &&
      readFileSync(join(paths.versions, version, ".service-protocol"), "utf8") === "1" ? version : undefined;
  } catch { return undefined; }
}

export async function withRuntimeLock<T>(appRoot: string, task: () => Promise<T> | T): Promise<T> {
  const lock = join(dirname(appRoot), `.${basename(appRoot)}-runtime-lock`);
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { mkdirSync(lock); writeFileSync(join(lock, "pid"), String(process.pid)); break; }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      const recovery = lock + ".recover";
      try {
        mkdirSync(recovery);
        try {
          let abandoned = false;
          try {
            const pid = Number(readFileSync(join(lock, "pid"), "utf8"));
            if (Number.isSafeInteger(pid) && pid > 0) {
              try { process.kill(pid, 0); } catch (cause) { abandoned = cause instanceof Error && "code" in cause && cause.code === "ESRCH"; }
            }
          } catch { abandoned = existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 60_000; }
          if (abandoned) rmSync(lock, { recursive: true, force: true });
        } finally { rmSync(recovery, { recursive: true, force: true }); }
      } catch (cause) {
        if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
      }
      if (Date.now() > deadline) throw new Error("Lira installation is busy. Try again shortly.", { cause: error });
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  try { return await task(); }
  finally { rmSync(lock, { recursive: true, force: true }); }
}

/** The only publisher of a version and runtime/current, shared by both installers and the updater. */
export async function installRuntime(input: { appRoot: string; source: string; version: string }, lockHeld = false): Promise<{ version: string; changed: boolean }> {
  if (!lockHeld) return withRuntimeLock(input.appRoot, () => installRuntime(input, true));
  if (!validVersion(input.version)) throw new Error("Invalid Lira runtime version.");
  const paths = runtimePaths(input.appRoot);
  mkdirSync(paths.runtime, { recursive: true, mode: 0o700 });
  {
    if (existsSync(paths.current) && !lstatSync(paths.current).isSymbolicLink()) throw new Error("The Lira runtime pointer is not a symbolic link.");
    const current = currentRuntimeVersion(input.appRoot);
    if (current && compareVersions(current, input.version) > 0) return { version: current, changed: false };
    mkdirSync(paths.versions, { recursive: true });
    const target = join(paths.versions, input.version);
    let complete = false;
    try { complete = existsSync(join(target, "lira")) && readFileSync(join(target, ".install-complete"), "utf8").trim() === input.version && readFileSync(join(target, ".service-protocol"), "utf8") === "1"; } catch {}
    if (!complete) {
      const staging = mkdtempSync(join(paths.versions, ".staging-"));
      try {
        copyFileSync(input.source, join(staging, "lira"));
        chmodSync(join(staging, "lira"), 0o755);
        writeFileSync(join(staging, ".service-protocol"), "1");
        writeFileSync(join(staging, ".install-complete"), `${input.version}\n`);
        rmSync(target, { recursive: true, force: true });
        renameSync(staging, target);
      } finally { rmSync(staging, { recursive: true, force: true }); }
    }
    if (current === input.version) return { version: current, changed: false };
    const pointer = join(paths.runtime, `.current-${randomUUID()}`);
    try { symlinkSync(`versions/${input.version}`, pointer); renameSync(pointer, paths.current); }
    finally { rmSync(pointer, { force: true }); }
    return { version: input.version, changed: true };
  }
}

export function recordInstaller(appRoot: string, kind: "app" | "cli", path: string) {
  const file = join(runtimePaths(appRoot).runtime, `installer-${kind}`);
  const next = resolve(path) + "\n";
  if (existsSync(file) && readFileSync(file, "utf8") === next) return;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, next, { mode: 0o600 });
}

export function installerPaths(appRoot: string) {
  const runtime = runtimePaths(appRoot).runtime;
  const read = (kind: string) => { try { return readFileSync(join(runtime, `installer-${kind}`), "utf8").trim(); } catch { return undefined; } };
  return { app: read("app"), cli: read("cli") };
}

export function hasInstaller(appRoot: string) {
  const paths = Object.values(installerPaths(appRoot)).filter((path): path is string => Boolean(path));
  return !paths.length || paths.some((path) => existsSync(path));
}


export function recordDesktopPreferences(appRoot: string, paths: string[]) {
  const file = join(runtimePaths(appRoot).runtime, "desktop-preferences.json");
  const content = JSON.stringify(paths);
  if (existsSync(file) && readFileSync(file, "utf8") === content) return;
  writeFileSync(file, content, { mode: 0o600 });
}

export function desktopPreferences(appRoot: string): string[] {
  try {
    const value: unknown = JSON.parse(readFileSync(join(runtimePaths(appRoot).runtime, "desktop-preferences.json"), "utf8"));
    return Array.isArray(value) && value.every((path): path is string => typeof path === "string" && path.startsWith("/")) ? value : [];
  } catch { return []; }
}
