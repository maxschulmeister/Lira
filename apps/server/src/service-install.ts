import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launchdController, serviceLabel, type ServiceController } from "./cli/service";
import { launcherScript, readLauncherTarget, writeLauncher } from "./cli/runtime";
import { desktopPreferences, hasInstaller, installerPaths, installRuntime, recordInstaller, runtimePaths, withRuntimeLock, currentRuntimeVersion } from "./service-runtime";

export function ensureService(input: { appRoot: string; explicitHome?: string; controller?: ServiceController; start?: boolean; alreadyRunning?: boolean }) {
  const paths = runtimePaths(input.appRoot);
  const controller = input.controller ?? launchdController();
  controller.install({
    label: serviceLabel(input.explicitHome), executable: paths.executable,
    appHome: input.explicitHome, logFile: join(paths.runtime, "service.log"),
  }, { start: input.start !== false, alreadyRunning: input.alreadyRunning });
}

export async function installService(input: {
  appRoot: string; source: string; version: string; explicitHome?: string;
  installer: { kind: "app" | "cli"; path: string }; controller?: ServiceController; runningPid?: number; runningVersion?: string;
}) {
  return withRuntimeLock(input.appRoot, async () => {
  const installed = await installRuntime(input, true);
  recordInstaller(input.appRoot, input.installer.kind, input.installer.path);
  if (input.installer.kind === "cli") {
    const path = input.installer.path;
    const target = runtimePaths(input.appRoot).executable;
    if (existsSync(path) && readLauncherTarget(path) !== target) throw new Error("Another command occupies the Lira launcher path.");
    const script = launcherScript(target);
    if (!existsSync(path) || readFileSync(path, "utf8") !== script) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, script, { mode: 0o755 });
      chmodSync(path, 0o755);
    }
  }
  const controller = input.controller ?? launchdController();
  const status = controller.status(serviceLabel(input.explicitHome));
  const managed = input.runningPid === undefined || status.pid === input.runningPid;
  ensureService({ ...input, controller, start: managed, alreadyRunning: managed && status.running });
  const restarted = status.running && managed && (installed.changed || (input.runningVersion !== undefined && input.runningVersion !== currentRuntimeVersion(input.appRoot)));
  if (restarted) controller.restart(serviceLabel(input.explicitHome));
  return { ...installed, restarted };
  });
}

/** Stops and removes the login service and its runtime copy; the user's data stays. Idempotent. */
export async function removeService(input: { appRoot: string; explicitHome?: string; controller?: ServiceController }) {
  return withRuntimeLock(input.appRoot, () => {
    (input.controller ?? launchdController()).uninstall(serviceLabel(input.explicitHome));
    rmSync(runtimePaths(input.appRoot).runtime, { recursive: true, force: true });
  });
}

/** Points the `lira` command at the server inside the app bundle, so it follows app updates; only a launcher Lira wrote is replaced. */
export function installAppLauncher(launcher: string, executable: string) {
  if (existsSync(launcher)) {
    if (readLauncherTarget(launcher) === undefined) throw new Error("Another command occupies the Lira launcher path.");
    if (readFileSync(launcher, "utf8") === launcherScript(executable)) return;
  }
  mkdirSync(dirname(launcher), { recursive: true });
  writeLauncher(launcher, executable);
}

export async function uninstallService(input: {
  appRoot: string; explicitHome?: string; deleteData: boolean;
  preferences: string[]; cacheRoot: string; controller?: ServiceController;
  /** The app's `lira` command, removed when it is a launcher Lira wrote. */
  launcher?: string;
}) {
  return withRuntimeLock(input.appRoot, () => {
  (input.controller ?? launchdController()).uninstall(serviceLabel(input.explicitHome));
  const installers = installerPaths(input.appRoot);
  if (installers.cli && readLauncherTarget(installers.cli) === runtimePaths(input.appRoot).executable) rmSync(installers.cli, { force: true });
  if (input.launcher && readLauncherTarget(input.launcher) !== undefined) rmSync(input.launcher, { force: true });
  const preferences = [...new Set([...desktopPreferences(input.appRoot), ...input.preferences])];
  rmSync(runtimePaths(input.appRoot).runtime, { recursive: true, force: true });
  for (const folder of preferences) rmSync(folder, { recursive: true, force: true });
  if (input.deleteData) {
    const names = new Set(["profiles", "workspaces", "settings.json", "user.db", "cache.db", "secrets", "trips.jsonl", "listener.sqlite", "server-owner.sqlite"]);
    for (const root of new Set([input.appRoot, input.cacheRoot])) {
      if (!existsSync(root)) continue;
      for (const name of readdirSync(root)) {
        if (names.has(name.replace(/-(?:wal|shm)$/, ""))) rmSync(join(root, name), { recursive: true, force: true });
      }
      try { rmdirSync(root); } catch {}
    }
  }
  });
}

export async function removeOrphanService(input: Omit<Parameters<typeof uninstallService>[0], "deleteData">) {
  if (hasInstaller(input.appRoot)) return false;
  await uninstallService({ ...input, deleteData: false });
  return true;
}
