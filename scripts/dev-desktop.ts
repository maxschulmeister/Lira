// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/scripts/dev-electron.mjs
/**
 * `bun run dev:desktop`: Electron on a disposable home, its own pinned port (never 4747's window, never 6000) and a
 * synthetic HTTPS Jira. Renderer edits hot-reload through the Bun source sidecar; main/preload edits rebuild the
 * shell and restart Electron once, 120 ms after the last change. Only the PIDs this script started are stopped.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { appRootIdentity } from "@lira/contracts/app-root";
import { parseServerReadiness, READINESS_PATH } from "@lira/contracts/readiness";
import { DEFAULT_PORT, PORT_FALLBACKS } from "@lira/server/config";
import { buildDesktopShell } from "../apps/desktop/scripts/build";
import { ensureElectron } from "../apps/desktop/scripts/electron";
import { startDesktopJira, type DesktopJira } from "./fixtures/desktop-jira";

const repo = resolve(import.meta.dir, "..");
const issuesIndex = process.argv.indexOf("--issues");
const issues = issuesIndex === -1 ? 1 : Number(process.argv[issuesIndex + 1]);
if (!Number.isSafeInteger(issues) || issues < 1) throw new Error("--issues must be a positive safe integer.");
const watchedDirectories = [join(repo, "apps/desktop/src"), join(repo, "packages/contracts/src")];
const restartDebounceMs = 120;
// The shell gives its sidecar up to 5 s to close before it exits (apps/desktop/src/backend.ts).
const forcedShutdownTimeoutMs = 6_000;
const sidecarExitTimeoutMs = 5_000;
const crashLoopWindowMs = 5_000;
const parentWatchIntervalMs = 1_000;
// Host variables Electron and the sidecar need to run. Nothing Jira, GitHub, cache or Lira comes from the shell.
const inheritedVariables = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM"];

const root = mkdtempSync(join(realpathSync(tmpdir()), "lira-dev-desktop-"));
const home = join(root, "home");
const userData = join(root, "electron-user-data");
const shellDir = join(root, "shell");
const certDir = join(root, "cert");

let shuttingDown = false;
let fixture: DesktopJira | undefined;
let electronPath = "";
let childEnv: Record<string, string> = {};
let port = 0;
let currentApp: ChildProcess | undefined;
let currentStartedAt = 0;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
let restartQueue = Promise.resolve();
const expectedExits = new WeakSet<ChildProcess>();
const watchers: FSWatcher[] = [];
// `bun run profile:startup` (scripts/profile-startup.ts) sets these: an absolute directory outside the disposable root,
// which shutdown() deletes, and how long to record.
const profileDir = process.env.LIRA_STARTUP_PROFILE_DIR?.trim() || undefined;
const profileSeconds = Number(process.env.LIRA_STARTUP_PROFILE_SECONDS) || 20;
if (profileDir && !isAbsolute(profileDir)) throw new Error("LIRA_STARTUP_PROFILE_DIR must be an absolute path.");

/** Chromium's startup trace of the shell (browser, renderer and GPU processes), written when the duration ends. */
function profileArgs(): string[] {
  if (!profileDir) return [];
  return [
    "--trace-startup=toplevel,electron,devtools.timeline,disabled-by-default-devtools.timeline,v8.execute," +
      "disabled-by-default-v8.cpu_profiler,blink.user_timing,loading,navigation",
    // Chromium writes Perfetto protobuf by default; JSON opens in DevTools and Perfetto alike.
    "--trace-startup-format=json",
    `--trace-startup-file=${join(profileDir, "electron", "trace.json")}`,
    `--trace-startup-duration=${profileSeconds}`,
  ];
}

/** Profiles Electron's main process (scripts/profile/electron-main.cjs) and the Bun sidecar (--cpu-prof). */
function profileEnvironment(): Record<string, string> {
  if (!profileDir) return {};
  return {
    LIRA_STARTUP_PROFILE_DIR: profileDir,
    LIRA_STARTUP_PROFILE_SECONDS: String(profileSeconds),
    NODE_OPTIONS: `--require=${join(repo, "scripts/profile/electron-main.cjs")}`,
    LIRA_DESKTOP_BUN_FLAGS: JSON.stringify([
      "--cpu-prof",
      `--cpu-prof-dir=${join(profileDir, "server")}`,
      "--cpu-prof-name=server.cpuprofile",
      `--preload=${join(repo, "scripts/profile/bun-sidecar.ts")}`,
    ]),
  };
}

function forbiddenPort(candidate: number): boolean {
  return candidate === 6000 || (candidate >= DEFAULT_PORT && candidate <= DEFAULT_PORT + PORT_FALLBACKS);
}

/** An OS-assigned free loopback port, outside Lira's installed window and 6000. */
async function isolatedPort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = await new Promise<number>((resolvePort, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => (address && typeof address === "object" ? resolvePort(address.port) : reject(new Error("No port."))));
      });
    });
    if (!forbiddenPort(candidate)) return candidate;
  }
  throw new Error("Could not find an isolated port for dev:desktop.");
}

function hostEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of inheritedVariables) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** The desktop-owned sidecar on our disposable home, if one answers: its PID is the only other process we may stop. */
async function ownedSidecarPid(): Promise<number | undefined> {
  try {
    const reply = await fetch(`http://127.0.0.1:${port}${READINESS_PATH}`, {
      redirect: "error",
      signal: AbortSignal.timeout(1_000),
    });
    const readiness = reply.ok ? parseServerReadiness(await reply.json()) : undefined;
    if (readiness?.owner.kind === "desktop" && readiness.appRootId === appRootIdentity(home)) return readiness.owner.pid;
  } catch {}
  return undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(50);
  }
  return true;
}

function startApp(): void {
  if (shuttingDown || currentApp) return;
  const debugPort = process.env.LIRA_DEV_DEBUG_PORT?.trim();
  if (debugPort && (!/^\d+$/.test(debugPort) || forbiddenPort(Number(debugPort)))) {
    throw new Error("LIRA_DEV_DEBUG_PORT must be a port number outside 4747's window and 6000.");
  }
  const args = [...(debugPort ? [`--remote-debugging-port=${debugPort}`] : []), ...profileArgs(), join(shellDir, "main.cjs")];
  const app = spawn(electronPath, args, { cwd: repo, env: childEnv, stdio: "inherit" });
  currentApp = app;
  currentStartedAt = Date.now();
  if (app.pid) console.log(`dev:desktop Electron PID ${app.pid}`);

  app.once("error", (error) => {
    if (currentApp === app) currentApp = undefined;
    console.error("dev:desktop could not launch Electron", error);
    if (!shuttingDown) void shutdown(1);
  });
  app.once("exit", (code, signal) => {
    if (currentApp === app) currentApp = undefined;
    if (shuttingDown || expectedExits.has(app)) return;
    if (signal === null && code === 0) {
      // The user quit the app: the dev session ends with it.
      void shutdown(0);
    } else if (Date.now() - currentStartedAt < crashLoopWindowMs) {
      console.error(`dev:desktop Electron failed during startup (code ${code}, signal ${signal}).`);
      void shutdown(1);
    } else {
      scheduleRestart(false);
    }
  });
}

async function stopApp(): Promise<void> {
  const app = currentApp;
  currentApp = undefined;
  const sidecar = await ownedSidecarPid();
  if (app) {
    expectedExits.add(app);
    if (app.exitCode === null && app.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => app.once("exit", () => resolveExit()));
      app.kill("SIGTERM");
      const timer = setTimeout(() => app.kill("SIGKILL"), forcedShutdownTimeoutMs);
      await exited;
      clearTimeout(timer);
    }
  }
  // A force-killed or crashed shell leaves its sidecar to notice the closed startup pipe; stop it only if it lingers.
  if (sidecar && !(await waitForExit(sidecar, sidecarExitTimeoutMs)) && (await ownedSidecarPid()) === sidecar) {
    process.kill(sidecar, "SIGKILL");
  }
}

function scheduleRestart(rebuild: boolean): void {
  if (shuttingDown) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = undefined;
    restartQueue = restartQueue
      .catch(() => undefined)
      .then(async () => {
        if (rebuild) {
          try {
            await buildDesktopShell(shellDir);
          } catch (error) {
            // Keep the running shell; the next save retries.
            console.error("dev:desktop shell rebuild failed", error);
            return;
          }
        }
        await stopApp();
        if (!shuttingDown) startApp();
      });
  }, restartDebounceMs);
}

function startWatchers(): void {
  for (const directory of watchedDirectories) {
    watchers.push(watch(directory, { recursive: true, persistent: true }, (_event, filename) => {
      if (typeof filename === "string" && /\.(c|m)?tsx?$/.test(filename)) scheduleRestart(true);
    }));
  }
}

let shutdownRun: Promise<void> | undefined;
async function shutdown(exitCode: number): Promise<never> {
  shutdownRun ??= (async () => {
    shuttingDown = true;
    if (restartTimer) clearTimeout(restartTimer);
    for (const watcher of watchers) watcher.close();
    await restartQueue.catch(() => undefined);
    await stopApp().catch((error) => console.error("dev:desktop could not stop Electron", error));
    await fixture?.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    process.exit(exitCode);
  })();
  await shutdownRun;
  return process.exit(exitCode);
}

async function main(): Promise<void> {
  for (const directory of [home, userData, shellDir, certDir, join(root, "gh")]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  port = await isolatedPort();
  const jira = fixture = await startDesktopJira(certDir, { issues });
  [electronPath] = await Promise.all([ensureElectron(), buildDesktopShell(shellDir)]);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ site: jira.site, boards: [1], writes: false }, null, 2) + "\n");

  childEnv = {
    ...hostEnvironment(),
    LIRA_DESKTOP_DEV: "1",
    LIRA_DESKTOP_BUN: process.execPath,
    LIRA_DESKTOP_SERVER_ENTRY: join(repo, "apps/server/src/cli/index.ts"),
    LIRA_DESKTOP_USER_DATA: userData,
    LIRA_HOME: home,
    // A disposable home never writes the developer's login keychain.
    LIRA_KEYCHAIN: "off",
    PORT: String(port),
    JIRA_EMAIL: jira.email,
    JIRA_TOKEN: jira.token,
    NODE_EXTRA_CA_CERTS: jira.caFile,
    // No GitHub pull-request source, and an empty GitHub CLI config, so the sidecar never asks for the developer's login.
    GITHUB_PR_SOURCES: "off",
    GH_CONFIG_DIR: join(root, "gh"),
    ...profileEnvironment(),
  };

  console.log(`dev:desktop home=${home} port=${port}`);
  startWatchers();
  startApp();
}

process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(143));
process.once("SIGHUP", () => void shutdown(129));
// A parent killed without forwarding a signal leaves us reparented; nothing else would stop the restart loop.
if (process.platform !== "win32") {
  const parentPid = process.ppid;
  setInterval(() => {
    if (process.ppid !== parentPid) void shutdown(129);
  }, parentWatchIntervalMs).unref();
}

try {
  await main();
} catch (error) {
  console.error("dev:desktop could not start", error);
  await shutdown(1);
}
