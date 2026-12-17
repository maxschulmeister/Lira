// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/app/DesktopLifecycle.ts, window/DesktopWindow.ts and app/DesktopClerk.ts
import {
  BrowserWindow,
  Menu,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { appRootIdentity } from "@lira/contracts/app-root";
import { DESKTOP_ACTIVATION_PROTOCOL_VERSION, resolveDesktopActivationAddress, type DesktopActivationRequest, type DesktopActivationResponse } from "@lira/contracts/desktop-activation";
import {
  DESKTOP_BACKGROUND_SERVICE,
  DESKTOP_FLUSH,
  DESKTOP_FLUSHED,
  DESKTOP_FOCUS_WINDOW,
  DESKTOP_OPEN_EXTERNAL,
  DESKTOP_OPEN_ROUTE,
  DESKTOP_OPEN_SETTINGS,
  DESKTOP_ROUTES_READY,
  DESKTOP_SERVER_INFO,
  DESKTOP_SET_BACKGROUND_SERVICE,
  DESKTOP_SET_BADGE,
  DESKTOP_SET_THEME,
  MAX_BADGE_COUNT,
  externalWebUrl,
} from "@lira/contracts/desktop-bridge";
import {
  DESKTOP_UPDATE_CHANGED,
  DESKTOP_UPDATE_CHECK,
  DESKTOP_UPDATE_DOWNLOAD,
  DESKTOP_UPDATE_INSTALL,
  DESKTOP_UPDATE_STATE,
  type DesktopUpdateState,
} from "@lira/contracts/desktop-update";
import { defaultCacheRoot } from "@lira/server/cli/env";
import { installAppLauncher, removeService, uninstallService } from "@lira/server/service-install";
import { defaultAppRoot, readSavedPort } from "@lira/server/cli/env";
import { DEFAULT_PORT, PORT_FALLBACKS } from "@lira/server/config";
import manifest from "../../../package.json";
import { startActivationServer, type ActivationServer } from "./activation";
import { startBackend, type DesktopBackend } from "./backend";
import { isTrustedSender } from "./ipc";
import { argvRoute, linkRoute, resolveJiraLink } from "./links";
import { applicationMenu } from "./menu";
import { allowSchemeRequest, appOrigin, appScheme, forwardRequest, isSameOrigin, SCHEME_PRIVILEGES, serveStaticAssetAsync } from "./protocol";
import { backendRestartDelay, RECOVERABLE_RENDER_EXITS, windowRecovery } from "./recovery";
import { initialUpdateState } from "./update-machine";
import { createDesktopUpdates, type DesktopUpdates, type Updater } from "./updates";
import { BOUNDS_PERSIST_DEBOUNCE_MS, MIN_WINDOW_SIZE, initialBounds, normalizeBounds, windowStateFile } from "./window-state";

// Baked in at build time (scripts/build.ts). A "test" package fails closed without a disposable home, user data and
// port, and never registers itself as an OS link handler, however it is launched.
const flavor = process.env.LIRA_DESKTOP_FLAVOR === "test" ? "test" : "release";
const development = process.env.LIRA_DESKTOP_DEV === "1";
// Stamped at build time (scripts/build.ts) with the version the package, its sidecar and CLI carry.
const appVersion = process.env.LIRA_DESKTOP_VERSION?.trim() || manifest.version;
const isolated = !app.isPackaged || flavor === "test";
const home = process.env.LIRA_HOME?.trim() || undefined;
const userDataOverride = process.env.LIRA_DESKTOP_USER_DATA?.trim() || undefined;
const root = home ? resolve(home) : defaultAppRoot();
// A first launch after install (or after "delete data") has no app root yet; everything below identifies it by path.
mkdirSync(root, { recursive: true, mode: 0o700 });
const scheme = appScheme(app.isPackaged);
const origin = appOrigin(scheme);
const FLUSH_TIMEOUT_MS = 3_000;
const appSignal = new AbortController();
const traceStartup = process.env.LIRA_TRACE_STARTUP === "1";
const startupMark = (stage: string) => {
  if (traceStartup) console.error(`[startup] ${stage} ${Math.round(process.uptime() * 1000)}ms`);
};
startupMark("main-loaded");
// Bun inlines __dirname at build time, so locate the built shell at runtime.
// Unpacked runs point Electron at main.cjs; packaged apps keep it in dist/.
const shellDir = () => app.isPackaged ? join(app.getAppPath(), "dist") : app.getAppPath();

app.setName("Lira");
// Keep V8's nursery compact on large workspaces so rapid board switches don't balloon RSS, without slowing startup JIT.
app.commandLine.appendSwitch("js-flags", "--max-semi-space-size=8");
if (development) app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
if (isolated && (!home || !userDataOverride)) {
  process.stderr.write("This Lira test build requires its disposable app home and Electron user-data directory.\n");
  app.exit(1);
}
// Keep Chromium cookie encryption local without requesting OS credential storage.
if (isolated || userDataOverride) app.commandLine.appendSwitch("use-mock-keychain");
if (userDataOverride && !isAbsolute(userDataOverride)) throw new Error("LIRA_DESKTOP_USER_DATA must be an absolute path.");
// Chromium's profile stays out of the Lira app root, which shares the "Lira" Application Support name; T3
// likewise keeps its own user-data directory. The single-instance lock is keyed to this directory, so a disposable run
// never collides with an installed app.
app.setPath("userData", userDataOverride ?? join(app.getPath("appData"), "Lira Desktop"));
// Must run synchronously before Electron emits ready.
protocol.registerSchemesAsPrivileged([{ scheme, privileges: { ...SCHEME_PRIVILEGES, codeCache: app.isPackaged } }]);

const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();

let window: BrowserWindow | undefined;
let backend: DesktopBackend | undefined;
let updates: DesktopUpdates | undefined;
/** An update install stopped the owned server on purpose; its exit is not a crash to recover from. */
let updateInstalling = false;
let activation: ActivationServer | undefined;
/** The verified listener requests go to; unset while an owned sidecar restarts. */
let listener: string | undefined;
/** Resolves once initial backend launch finishes so early renderer API calls wait instead of failing. */
let initialBackendReady: Promise<string | undefined> | undefined;
/** Where the renderer is served from: the app scheme, or the dev listener so Bun's HMR socket can connect. */
let rendererBase: string | undefined;
let routesReady = false;
let retryFailedLoad: (() => void) | undefined;
let restartAttempt = 0;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
let quitting = false;
let quitReady = false;
let flushSequence = 0;
const pendingRoutes: string[] = [];
const pendingJiraRoutes: string[] = [];
const pendingFlushes = new Map<number, () => void>();
const windowState = windowStateFile(join(app.getPath("userData"), "window-state.json"));

function forbiddenPort(port: number) {
  return port === 6000 || (port >= DEFAULT_PORT && port <= DEFAULT_PORT + PORT_FALLBACKS);
}

function backendOptions() {
  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error("PORT must be a number between 1 and 65535.");
  }
  if (development && (port === undefined || forbiddenPort(port))) {
    throw new Error("Desktop development requires an isolated server port.");
  }
  if (flavor === "test") {
    // The default port and its fallbacks belong to the installed Lira.
    const preferred = port ?? readSavedPort(root);
    const range = port === undefined && preferred !== undefined
      ? Array.from({ length: PORT_FALLBACKS + 1 }, (_, i) => preferred + i)
      : [preferred];
    if (preferred === undefined || range.some((candidate) => candidate === undefined || forbiddenPort(candidate))) {
      throw new Error("A Lira test build needs PORT or a saved port away from 4747–4756 and 6000.");
    }
  }
  const bootstrap = { home, port, development };
  const common = { bootstrap, appRoot: root, version: appVersion, signal: appSignal.signal };
  if (development) {
    const bun = process.env.LIRA_DESKTOP_BUN;
    const entry = process.env.LIRA_DESKTOP_SERVER_ENTRY;
    if (!bun || !entry || !isAbsolute(entry)) throw new Error("The desktop dev runner did not provide the Bun server entry.");
    return { ...common, executable: bun, args: [...devBunFlags(), "--no-env-file", entry] };
  }
  const resources = app.isPackaged ? process.resourcesPath : join(shellDir(), "resources");
  const sidecar = process.platform === "win32" ? "lira.exe" : "lira";
  const bundled = { ...common, executable: join(resources, sidecar), args: [] };
  if (!backgroundServiceEnabled()) return bundled;
  return { ...bundled, packaged: { bundle: app.isPackaged ? resolve(process.resourcesPath, "../..") : shellDir(), explicitHome: home ? root : undefined, preferences: [app.getPath("userData"), join(homedir(), "Library", "Caches", "Lira Desktop"), join(homedir(), "Library", "Preferences", `com.lira.app${flavor === "test" ? ".test" : ""}.plist`), join(homedir(), "Library", "Saved Application State", `com.lira.app${flavor === "test" ? ".test" : ""}.savedState`)] } };
}

/** Extra Bun flags the dev runner passes to the source sidecar (`bun run profile:startup` adds `--cpu-prof`). Dev only. */
function devBunFlags(): string[] {
  const raw = process.env.LIRA_DESKTOP_BUN_FLAGS;
  if (!raw) return [];
  const flags: unknown = JSON.parse(raw);
  if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === "string" && flag.startsWith("--"))) {
    throw new Error("LIRA_DESKTOP_BUN_FLAGS must be a JSON array of Bun flags.");
  }
  return flags;
}

// --- Background service (opt-in, Preferences › Desktop application) ---

/**
 * By default the app runs its own server, like T3 Code's desktop app, so quitting or trashing Lira leaves nothing
 * running. A release on macOS can instead hand the server to a login service that outlives the app; a test build only
 * against the fake launchctl.
 */
const backgroundServiceAvailable = app.isPackaged && !development && process.platform === "darwin" &&
  (flavor === "release" || Boolean(process.env.LIRA_TEST_LAUNCHCTL?.trim()));
const backgroundServiceFile = () => join(app.getPath("userData"), "background-service.json");
let backgroundServiceQueue: Promise<unknown> = Promise.resolve();

function backgroundServiceEnabled(): boolean {
  if (!backgroundServiceAvailable) return false;
  try {
    const saved: unknown = JSON.parse(readFileSync(backgroundServiceFile(), "utf8"));
    return typeof saved === "object" && saved !== null && "enabled" in saved && saved.enabled === true;
  } catch {
    return false;
  }
}

const backgroundServiceState = () => ({ available: backgroundServiceAvailable, enabled: backgroundServiceEnabled() });

/** With the service off, any login service on this home (an older Lira installed one for everyone) is removed. */
async function removeUnwantedService() {
  if (!backgroundServiceAvailable || backgroundServiceEnabled()) return;
  await removeService({ appRoot: root, explicitHome: home ? root : undefined });
}

/** Stops the current server, installs or removes the service, and starts the server the new setting asks for. */
async function setBackgroundService(enabled: boolean) {
  if (!backgroundServiceAvailable) throw new Error("This build cannot run Lira in the background.");
  if (enabled === backgroundServiceEnabled()) return;
  await flushRenderer();
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = undefined;
  const previous = backend;
  backend = undefined;
  listener = undefined;
  await previous?.close();
  try {
    await switchBackend(enabled);
  } catch (error) {
    // Back to the setting that worked, so the app keeps a server either way.
    await switchBackend(!enabled).catch(() => scheduleBackendRestart());
    throw error;
  } finally {
    retryFailedLoad?.();
  }
}

async function switchBackend(enabled: boolean) {
  writeFileSync(backgroundServiceFile(), JSON.stringify({ enabled }));
  await removeUnwantedService();
  await launchBackend();
}

// --- Backend supervision (T3 DesktopBackendManager: restart 500 ms → 10 s) ---

async function launchBackend(): Promise<void> {
  startupMark("backend-start");
  const next = await startBackend(backendOptions());
  startupMark("backend-ready");
  if (quitting) {
    await next.close();
    return;
  }
  backend = next;
  listener = next.readiness.url;
  restartAttempt = 0;
  rendererBase ??= development ? next.readiness.url : origin;
  if (next.owned) void next.exited.then(() => backendExited(next));
}

function backendExited(dead: DesktopBackend) {
  if (backend !== dead || quitting || updateInstalling) return;
  listener = undefined;
  console.error("The Lira server exited unexpectedly; restarting it.");
  scheduleBackendRestart();
}

function scheduleBackendRestart() {
  const delay = backendRestartDelay(restartAttempt++);
  restartTimer = setTimeout(() => {
    restartTimer = undefined;
    if (quitting) return;
    void launchBackend().then(() => {
      console.error(`The Lira server is back on ${listener}.`);
      // The renderer reconnects by itself (T3); only a page that failed to load while the server was down reloads.
      retryFailedLoad?.();
    }, (error) => {
      if (quitting) return;
      console.error("The Lira server could not restart:", error instanceof Error ? error.message : error);
      scheduleBackendRestart();
    });
  }, delay);
}

// --- Window (T3 DesktopWindow) ---

function displays() {
  try {
    const primary = screen.getPrimaryDisplay();
    const others = screen.getAllDisplays().filter((display) => display.id !== primary.id);
    return [primary, ...others].map((display) => display.workArea);
  } catch {
    return [];
  }
}

/** The app URL to (re)load: the page the window showed, while it is on the app origin. */
function appUrl(target: BrowserWindow, route = "/") {
  const base = rendererBase ?? origin;
  const current = target.webContents.getURL();
  return route === "/" && current && isSameOrigin(current, base) ? current : `${base}${route}`;
}

function reveal(target: BrowserWindow) {
  if (target.isDestroyed()) return;
  if (target.isMinimized()) target.restore();
  if (!target.isVisible()) target.show();
  target.focus();
  if (process.platform === "darwin") app.focus({ steal: true });
}

function deliverRoutes() {
  if (!window || window.isDestroyed() || !routesReady) return;
  for (const route of pendingRoutes.splice(0)) window.webContents.send(DESKTOP_OPEN_ROUTE, route);
}

async function deliverJiraRoutes() {
  if (!listener) return;
  for (const route of pendingJiraRoutes.splice(0)) {
    try {
      const target = await resolveJiraLink(route, listener, (url, init) => net.fetch(url, init));
      if (target.route) openRoute(target.route);
      else if (target.external) await shell.openExternal(target.external);
    } catch (error) {
      console.error("Could not open Jira link:", error);
    }
  }
}

function openRoute(route: string) {
  if (route.startsWith("/open?url=")) {
    pendingJiraRoutes.push(route);
    void deliverJiraRoutes();
    return;
  }
  pendingRoutes.push(route);
  if (window && !window.isDestroyed()) {
    reveal(window);
    deliverRoutes();
  } else if (backend && !quitting) {
    createWindow();
  }
}

function activate() {
  if (quitting) return;
  if (window && !window.isDestroyed()) reveal(window);
  else if (backend) createWindow();
}

const TRAFFIC_LIGHTS = { x: 18, y: 23 };
const windowBg = (theme?: "light" | "dark") =>
  (theme ? theme === "dark" : nativeTheme.shouldUseDarkColors) ? "#09090a" : "#efeff0";
let savedTheme: "light" | "dark" | undefined;
let savedRoute: string | undefined;

function extractAppRoute(url: string, base: string): string | undefined {
  if (!isSameOrigin(url, base)) return undefined;
  const parsed = URL.parse(url);
  if (!parsed || !parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) return undefined;
  return `${parsed.pathname}${parsed.search}`;
}

function createWindow(): BrowserWindow {
  startupMark("window-create");
  const saved = windowState.read();
  if (saved.theme) savedTheme = saved.theme;
  if (saved.route) savedRoute = saved.route;
  const bounds = initialBounds(saved.bounds, displays());
  const next = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: true,
    backgroundColor: windowBg(savedTheme),
    title: "Lira",
    // Linear's macOS window: no title bar; the traffic lights sit in the sidebar's first row, 8px down and 44px tall
    // (apps/web/src/features/navigation/title-bar.css).
    ...(process.platform === "darwin" ? { titleBarStyle: "hidden" as const, trafficLightPosition: TRAFFIC_LIGHTS } : {}),
    webPreferences: {
      preload: join(shellDir(), "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      ...(traceStartup ? { additionalArguments: ["--lira-trace-startup"] } : {}),
    },
  });
  window = next;
  routesReady = false;
  const contents = next.webContents;

  // Bounds: persist normal bounds and maximized state on move/resize/maximize, flush on close.
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let lastState: { bounds: NonNullable<ReturnType<typeof normalizeBounds>>; maximized: boolean } | undefined;
  const readState = () => {
    if (next.isDestroyed()) return lastState;
    // Minimized windows report stale bounds, so they keep the state seen before minimizing.
    if (next.isMinimized()) return lastState;
    const maximized = next.isMaximized();
    const bounds = normalizeBounds(maximized || next.isFullScreen() ? next.getNormalBounds() : next.getBounds());
    if (bounds) lastState = { bounds, maximized };
    return lastState;
  };
  const persist = () => {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = undefined;
    const state = readState();
    if (!state) return;
    try {
      windowState.write({
        ...state,
        ...(savedTheme ? { theme: savedTheme } : {}),
        ...(savedRoute ? { route: savedRoute } : {}),
      });
    } catch (error) {
      console.error("Could not save the window bounds:", error);
    }
  };
  const schedulePersist = () => {
    readState();
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(persist, BOUNDS_PERSIST_DEBOUNCE_MS);
  };
  for (const name of ["resize", "move", "maximize", "unmaximize"] as const) next.on(name as "resize", schedulePersist);
  // On macOS, closing the window (⌘W / red button) hides it so reopening from the Dock is 1 frame (~16ms) instead of
  // spinning up a new renderer. Quitting (⌘Q) or installing an update destroys it normally.
  next.on("close", (event) => {
    persist();
    if (process.platform === "darwin" && !quitting && !updateInstalling) {
      event.preventDefault();
      if (next.isFullScreen()) {
        next.once("leave-full-screen", () => {
          if (!next.isDestroyed() && !quitting) next.hide();
        });
        next.setFullScreen(false);
      } else {
        next.hide();
      }
    }
  });

  // Navigation: the app origin stays in the window; web links open in the browser; everything else is refused.
  contents.setWindowOpenHandler(({ url }) => {
    const external = externalWebUrl(url);
    if (external) void shell.openExternal(external);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (rendererBase && isSameOrigin(url, rendererBase)) return;
    event.preventDefault();
    const external = externalWebUrl(url);
    if (external) void shell.openExternal(external);
  });
  contents.on("will-redirect", (event, url) => {
    if (!rendererBase || !isSameOrigin(url, rendererBase)) event.preventDefault();
  });
  let failedUrl: string | undefined;
  const recovery = windowRecovery(() => {
    if (next.isDestroyed() || quitting) return;
    if (updateInstalling) return recovery.failed();
    void next.loadURL(failedUrl ?? appUrl(next)).catch(() => {});
  });
  contents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    recovery.cancel();
    failedUrl = undefined;
    retryFailedLoad = undefined;
    routesReady = false;
  });
  // The renderer's beforeunload guard (unsettled writes) would otherwise block close and reload silently.
  contents.on("will-prevent-unload", (event) => {
    // Local saves were flushed before an update install closes the window.
    if (quitting || updateInstalling) return event.preventDefault();
    const choice = dialog.showMessageBoxSync(next, {
      type: "question",
      buttons: ["Leave", "Stay"],
      defaultId: 1,
      cancelId: 1,
      message: "Leave Lira?",
      detail: "Some changes have not reached Jira yet. They are kept on this computer and sent the next time Lira opens.",
    });
    if (choice === 0) event.preventDefault();
  });
  contents.on("did-fail-load", (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || !isSameOrigin(url, rendererBase ?? origin)) return;
    failedUrl = url;
    recovery.failed();
    retryFailedLoad = recovery.retry;
  });
  contents.on("did-navigate", (_event, url) => {
    failedUrl = undefined;
    recovery.loaded();
    retryFailedLoad = undefined;
    const route = extractAppRoute(url, rendererBase ?? origin);
    if (route) savedRoute = route;
  });
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    const route = extractAppRoute(url, rendererBase ?? origin);
    if (route) savedRoute = route;
  });
  contents.on("render-process-gone", (_event, details) => {
    routesReady = false;
    retryFailedLoad = undefined;
    if (!RECOVERABLE_RENDER_EXITS.has(details.reason) || next.isDestroyed() || quitting) return;
    console.error(`The Lira window's renderer ${details.reason}; reloading in ${recovery.crashed()} ms.`);
  });

  if (saved.maximized) next.maximize();
  next.once("ready-to-show", () => {
    startupMark("window-ready-to-show");
    if (!next.isVisible()) next.show();
    readState();
    if (development && !process.env.LIRA_STARTUP_PROFILE_DIR) contents.openDevTools({ mode: "detach" });
  });
  next.on("closed", () => {
    recovery.cancel();
    persist();
    if (window === next) {
      retryFailedLoad = undefined;
      window = undefined;
      routesReady = false;
    }
  });
  void next.loadURL(`${rendererBase ?? origin}${pendingRoutes.shift() ?? savedRoute ?? "/"}`).catch(() => {});
  return next;
}

// --- `lira app` activation (T3 DesktopAppActivation: a user-private socket per app root) ---

function activationRequest(request: DesktopActivationRequest): DesktopActivationResponse {
  const reply = { version: DESKTOP_ACTIVATION_PROTOCOL_VERSION, requestId: request.requestId } as const;
  if (request.appRootId !== appRootIdentity(root)) {
    return { ...reply, ok: false, code: "wrong-root", message: "This Lira app serves another app home." };
  }
  if (quitting || !backend) return { ...reply, ok: false, code: "unavailable", message: "Lira is starting or quitting." };
  if (request.type === "quit") {
    setTimeout(() => app.quit(), 25);
    return { ...reply, ok: true };
  }
  if (request.route) openRoute(request.route);
  else activate();
  return { ...reply, ok: true };
}

async function startActivation() {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const userId = process.getuid();
  const address = resolveDesktopActivationAddress({ appRoot: root, tempDir: tmpdir(), userId, platform: process.platform });
  try {
    activation = await startActivationServer({
      address,
      userId,
      handle: activationRequest,
      onError: (error) => console.error("The lira app socket could not be restored:", error),
    });
    if (quitting) await activation.close();
  } catch (error) {
    console.error(`Could not listen for \`lira app\` at ${address.address}:`, error);
  }
}

// --- First-launch `lira` command (T3 DesktopCliCommand) ---

/**
 * Only an installed release on its own home puts the command on PATH by default; a test package, or a release run on a
 * disposable home or user data, needs LIRA_DESKTOP_CLI_INSTALL=1.
 */
function cliInstallEnabled() {
  const setting = process.env.LIRA_DESKTOP_CLI_INSTALL?.trim();
  if (!app.isPackaged || development || process.platform === "win32") return false;
  return flavor === "test" || home || userDataOverride ? setting === "1" : setting !== "0";
}

const cliLauncher = () => join(homedir(), ".local", "bin", "lira");

/** `lira` runs the server inside this bundle: it opens the app, or the page when Lira already runs. */
function setUpCliCommand() {
  if (!cliInstallEnabled()) return;
  try {
    installAppLauncher(cliLauncher(), backendOptions().executable);
  } catch (error) {
    console.error("Could not install the lira command:", error instanceof Error ? error.message : error);
  }
}

// --- Updates (T3 DesktopUpdates on electron-updater) ---

/** The updater this launch may use, or why it has none. */
function updateSource(): { updater?: Updater; disabledReason: string | null; feedUrl?: string } {
  if (process.env.LIRA_DISABLE_AUTO_UPDATE?.trim() === "1") {
    return { disabledReason: "Updates are turned off by LIRA_DISABLE_AUTO_UPDATE." };
  }
  if (process.platform !== "darwin") return { disabledReason: "Automatic updates come to this platform later." };
  if (development || !app.isPackaged) return { disabledReason: "Automatic updates are only available in packaged builds." };
  // electron-updater reads app-update.yml (its cache folder name) even when the mock feed replaces the URL: an unpacked
  // --dir package has none and could offer an update it cannot download.
  if (!existsSync(join(process.resourcesPath, "app-update.yml"))) {
    return { disabledReason: "Automatic updates are not available because this build has no update feed." };
  }
  let feedUrl: string | undefined;
  // T3's opt-in local feed (scripts/mock-update-server.ts), replacing the packaged GitHub feed.
  if (process.env.LIRA_DESKTOP_MOCK_UPDATES?.trim() === "1") {
    const port = Number(process.env.LIRA_DESKTOP_MOCK_UPDATE_SERVER_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || forbiddenPort(port)) {
      return { disabledReason: "LIRA_DESKTOP_MOCK_UPDATE_SERVER_PORT must be a port outside 4747–4756 and 6000." };
    }
    feedUrl = `http://127.0.0.1:${port}`;
  } else if (flavor === "test") {
    return { disabledReason: "A Lira test build updates only from the local mock feed." };
  }
  // Loaded only here: electron-updater's macOS updater wires itself to Squirrel.Mac when first touched.
  const { autoUpdater } = require("electron-updater") as typeof import("electron-updater");
  const write = (stream: "log" | "error") => (message: unknown) => console[stream](`[electron-updater] ${String(message)}`);
  autoUpdater.logger = { info: write("log"), warn: write("error"), error: write("error"), debug: () => {} };
  return { updater: autoUpdater as unknown as Updater, disabledReason: null, feedUrl };
}

function publishUpdateState(state: DesktopUpdateState) {
  if (window && !window.isDestroyed()) window.webContents.send(DESKTOP_UPDATE_CHANGED, state);
}

function startUpdates() {
  const source = updateSource();
  updates = createDesktopUpdates({
    currentVersion: appVersion,
    updater: source.updater,
    disabledReason: source.disabledReason,
    feedUrl: source.feedUrl,
    // ShipIt opens the new app through LaunchServices, without this process's environment: a test package or a run on a
    // disposable home would come back on the real app home and port. Those quit and leave reopening to their caller.
    relaunch: flavor === "release" && !home && !userDataOverride,
    stateDir: app.getPath("userData"),
    publish: publishUpdateState,
    onResume: (listener) => powerMonitor.on("resume", listener),
    log: (message) => console.log(message),
    // The sidecar runs from the bundle Squirrel replaces and holds the home's lock, so it stops first (T3 stops its
    // backends); a server the CLI started is not ours and keeps running.
    prepareInstall: async () => {
      updateInstalling = true;
      await flushRenderer();
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = undefined;
      const current = backend;
      if (current?.owned) {
        listener = undefined;
        await current.close();
      }
    },
    recoverInstall: async () => {
      updateInstalling = false;
      if (quitting || listener) return;
      await launchBackend();
      retryFailedLoad?.();
    },
  });
  updates.configure();
}

// --- IPC (T3 DesktopIpc: named operations, sender-checked) ---

function handle(channel: string, operation: (event: IpcMainInvokeEvent, payload: unknown) => unknown) {
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, (event, payload) => {
    if (!isTrustedSender(event, window, rendererBase)) {
      throw new Error(`Rejected ${channel} from a sender that is not the Lira window.`);
    }
    return operation(event, payload);
  });
}

function registerIpc() {
  if (traceStartup) handle("lira:startup-trace", (_event, payload) => {
    if (typeof payload !== "object" || payload === null) return;
    const report = payload as { elapsed?: unknown; resources?: unknown };
    if (typeof report.elapsed !== "number" || !Number.isFinite(report.elapsed) || !Array.isArray(report.resources)) return;
    const resources = report.resources.filter((item): item is { stage: string; start: number; end: number } =>
      typeof item === "object" && item !== null && ["boot", "client", "boards", "views", "user-state", "issues"].includes(item.stage) &&
      typeof item.start === "number" && Number.isFinite(item.start) && typeof item.end === "number" && Number.isFinite(item.end));
    startupMark(`first-ticket renderer=${Math.round(report.elapsed)}ms resources=${JSON.stringify(resources)}`);
  });
  handle(DESKTOP_SERVER_INFO, () => {
    if (!backend || !listener) throw new Error("The Lira server is restarting.");
    return backend.readiness;
  });
  handle(DESKTOP_BACKGROUND_SERVICE, () => backgroundServiceState());
  handle(DESKTOP_SET_BACKGROUND_SERVICE, async (_event, enabled) => {
    if (typeof enabled !== "boolean") throw new Error("Invalid background service setting.");
    if (quitting) throw new Error("Lira is quitting.");
    // One switch at a time: each stops the server the previous one started.
    const run = backgroundServiceQueue.then(() => setBackgroundService(enabled));
    backgroundServiceQueue = run.catch(() => {});
    await run;
    return backgroundServiceState();
  });
  handle(DESKTOP_SET_BADGE, (_event, count) => {
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > MAX_BADGE_COUNT) {
      throw new Error("Invalid badge count.");
    }
    if (process.platform === "darwin" || process.platform === "linux") app.setBadgeCount(count);
  });
  handle(DESKTOP_SET_THEME, (_event, theme) => {
    if (theme !== "light" && theme !== "dark") throw new Error("Invalid theme.");
    if (savedTheme === theme) return;
    savedTheme = theme;
    if (window && !window.isDestroyed()) window.setBackgroundColor(windowBg(theme));
    try {
      const current = windowState.read();
      windowState.write({ ...current, theme });
    } catch (error) {
      console.error("Could not save the window theme:", error);
    }
  });
  handle(DESKTOP_OPEN_EXTERNAL, async (_event, value) => {
    const url = externalWebUrl(value);
    if (!url) return false;
    await shell.openExternal(url);
    return true;
  });
  handle(DESKTOP_FOCUS_WINDOW, () => {
    if (window) reveal(window);
  });
  handle(DESKTOP_ROUTES_READY, () => {
    routesReady = true;
    deliverRoutes();
  });
  handle(DESKTOP_FLUSHED, (_event, id) => {
    if (typeof id === "number") pendingFlushes.get(id)?.();
  });
  handle(DESKTOP_UPDATE_STATE, () => updates?.state ?? initialUpdateState(appVersion));
  handle(DESKTOP_UPDATE_CHECK, () => updates?.check("user", true));
  handle(DESKTOP_UPDATE_DOWNLOAD, () => updates?.download());
  handle(DESKTOP_UPDATE_INSTALL, () => updates?.install());
}

/** Asks the renderer to finish its local saves (drafts, the outbox) before the window goes away. */
async function flushRenderer() {
  const target = window;
  if (!target || target.isDestroyed() || !routesReady) return;
  const id = ++flushSequence;
  await new Promise<void>((done) => {
    const timer = setTimeout(done, FLUSH_TIMEOUT_MS);
    pendingFlushes.set(id, () => {
      clearTimeout(timer);
      done();
    });
    target.webContents.send(DESKTOP_FLUSH, id);
  });
  pendingFlushes.delete(id);
}

function fail(error: unknown) {
  if (appSignal.signal.aborted) return;
  console.error("Lira could not start:", error);
  dialog.showErrorBox("Lira could not start", error instanceof Error ? error.message : String(error));
  app.quit();
}

if (primary) {
  const launchRoute = argvRoute(process.argv, scheme);
  if (launchRoute) openRoute(launchRoute);
  // macOS hands a launch link to open-url, which can fire before ready.
  app.on("open-url", (event, url) => {
    const route = linkRoute(url, scheme);
    if (!route) return;
    event.preventDefault();
    openRoute(route);
  });
  app.on("second-instance", (_event, argv) => {
    const route = argvRoute(argv, scheme);
    if (route) openRoute(route);
    else activate();
  });
  // Only an installed release registers the OS link handler; dev, test and isolated runs never touch the real one.
  if (app.isPackaged && flavor === "release" && !home && !userDataOverride) app.setAsDefaultProtocolClient(scheme);

  app.on("activate", activate);
  // macOS keeps the app and its sidecar running with no window, so sync stays warm; the dock icon reopens the window.
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    if (quitReady) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    appSignal.abort();
    updates?.stop();
    if (restartTimer) clearTimeout(restartTimer);
    void (async () => {
      await flushRenderer();
      session.defaultSession.flushStorageData();
      // Like T3, destroy windows before re-quitting; a window left open lets Electron drop the second quit.
      for (const open of BrowserWindow.getAllWindows()) open.destroy();
      await activation?.close().catch(() => {});
      await backend?.close().catch(() => {});
      quitReady = true;
      app.quit();
    })();
  });
  process.once("SIGINT", () => app.quit());
  process.once("SIGTERM", () => app.quit());

  void app.whenReady().then(async () => {
    startupMark("electron-ready");
    powerMonitor.on("resume", () => retryFailedLoad?.());
    if (appSignal.signal.aborted) return;
    // A development shell wears the amber icon so it never passes for the installed app.
    if (!app.isPackaged) app.dock?.setIcon(join(shellDir(), "dev-icon.png"));
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !allowSchemeRequest(details, window?.webContents.id, scheme) });
    });
    // Chromium asks before handing a navigation to an OS protocol handler; links open through shell only (T3).
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission !== "openExternal"));
    const staticWebDir = !development && existsSync(join(shellDir(), "web", "index.html"))
      ? join(shellDir(), "web")
      : undefined;
    protocol.handle(scheme, async (request) => {
      if (staticWebDir) {
        const asset = await serveStaticAssetAsync(request, scheme, staticWebDir);
        if (asset) return asset;
      }
      return forwardRequest({
        request,
        scheme,
        listener: () => listener,
        waitForListener: () => initialBackendReady ?? Promise.resolve(listener),
        fetch: (url, init) => net.fetch(url, init),
      });
    });
    registerIpc();
    // Best effort: a service that will not go away must not keep the app from opening; its server is reused instead.
    const leftover = removeUnwantedService().catch((error) => {
      console.error("Could not remove the background service:", error instanceof Error ? error.message : error);
    });
    const backendPromise = leftover.then(launchBackend).then(() => listener);
    initialBackendReady = backendPromise;
    if (staticWebDir) {
      // Packaged app: static web assets live on disk, so spawn the renderer and parse JS in parallel with backend startup.
      rendererBase = origin;
      createWindow();
    }
    await backendPromise;
    void deliverJiraRoutes();
    initialBackendReady = undefined;
    if (appSignal.signal.aborted) return;
    if (!window) createWindow();
    // Defer native menu construction until after backend readiness & window creation so it never stalls boot.
    setImmediate(() => {
      if (appSignal.signal.aborted) return;
      Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenu({
        appName: "Lira",
        platform: process.platform,
        development,
        contents: (command) => {
          const target = window?.webContents;
          if (!target || target.isDestroyed()) return;
          if (command === "reload") target.reload();
          else if (command === "forceReload") target.reloadIgnoringCache();
          else if (development) target.toggleDevTools();
        },
        zoom: (direction) => {
          const target = window?.webContents;
          if (!target || target.isDestroyed()) return;
          target.setZoomLevel(direction === "reset" ? 0 : target.getZoomLevel() + (direction === "in" ? 0.5 : -0.5));
        },
        settings: () => {
          if (!window || window.isDestroyed()) return;
          reveal(window);
          window.webContents.send(DESKTOP_OPEN_SETTINGS);
        },
        help: () => void shell.openExternal(manifest.homepage),
        uninstall: () => {
          void (async () => {
            const result = await dialog.showMessageBox({ type: "warning", buttons: ["Cancel", "Uninstall"], defaultId: 0, cancelId: 0,
              message: "Uninstall Lira?", detail: "Your Jira connections and local data will be kept.", checkboxLabel: "Also delete my data", checkboxChecked: false });
            if (result.response !== 1) return;
            await flushRenderer();
            for (const open of BrowserWindow.getAllWindows()) open.destroy();
            quitting = true;
            if (restartTimer) clearTimeout(restartTimer);
            await backend?.close();
            await uninstallService({ appRoot: root, explicitHome: home ? root : undefined, deleteData: result.checkboxChecked,
              cacheRoot: home ? root : defaultCacheRoot(), preferences: [app.getPath("userData"), join(homedir(), "Library", "Caches", "Lira Desktop")],
              launcher: cliInstallEnabled() ? cliLauncher() : undefined });
            app.exit(0);
          })().catch(fail);
        },
        checkForUpdates: () => {
          activate();
          void updates?.check("menu", true);
        },
      })));
    });
    startUpdates();
    await startActivation();
    void backend?.deferredSetup?.().catch((error) => {
      console.error("Could not update the background service:", error instanceof Error ? error.message : error);
    });
    setUpCliCommand();
  }).catch(fail);
}
