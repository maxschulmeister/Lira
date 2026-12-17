// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/ipc/channels.ts
import type { DesktopUpdateActionResult, DesktopUpdateState } from "./desktop-update";
import type { ServerReadiness } from "./readiness";

/** Renderer → main operations. Main answers only the app window's main frame on the app origin. */
export const DESKTOP_SERVER_INFO = "lira:server-info";
export const DESKTOP_SET_BADGE = "lira:set-badge";
export const DESKTOP_SET_THEME = "lira:set-theme";
export const DESKTOP_OPEN_EXTERNAL = "lira:open-external";
export const DESKTOP_FOCUS_WINDOW = "lira:focus-window";
export const DESKTOP_ROUTES_READY = "lira:routes-ready";
export const DESKTOP_FLUSHED = "lira:flushed";
export const DESKTOP_BACKGROUND_SERVICE = "lira:background-service";
export const DESKTOP_SET_BACKGROUND_SERVICE = "lira:set-background-service";
/** Main → renderer events. */
export const DESKTOP_OPEN_ROUTE = "lira:open-route";
export const DESKTOP_FLUSH = "lira:flush";
export const DESKTOP_OPEN_SETTINGS = "lira:open-settings";

export const MAX_BADGE_COUNT = 99_999;

/**
 * Whether Lira's server outlives the app. Off (the default), the app runs the server itself and quitting stops it. On,
 * a login service runs it, so Lira keeps syncing after it quits. `available` is false where the app cannot install one.
 */
export type BackgroundServiceState = { available: boolean; enabled: boolean };

export type DesktopBridge = {
  serverInfo(): Promise<ServerReadiness>;
  /** The dock badge: unread Inbox rows. */
  setBadgeCount(count: number): Promise<void>;
  /** Syncs the resolved app theme ("light" | "dark") so the native window opens with zero theme flash. */
  setTheme?(theme: "light" | "dark"): Promise<void>;
  /** Opens an http(s) link in the default browser. */
  openExternal(url: string): Promise<boolean>;
  /** Raises and focuses the app window, e.g. after a notification click. */
  focusWindow(): Promise<void>;
  /** App routes from OS links and other instances; registering marks the renderer ready to take them. */
  onOpenRoute(listener: (path: string) => void): () => void;
  /** Main asks before quitting: finish local saves so a pending draft survives the restart. */
  onFlush(listener: () => Promise<void>): () => void;
  /** The app menu's Settings… (⌘,). */
  onOpenSettings(listener: () => void): () => void;
  /** The app updater's state now. */
  updateState(): Promise<DesktopUpdateState>;
  /** Every updater state change, from now on. */
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
  /** Looks for a new version now (the user asked). */
  checkForUpdate(): Promise<DesktopUpdateActionResult>;
  /** Downloads the offered version; nothing downloads until the user starts it. */
  downloadUpdate(): Promise<DesktopUpdateActionResult>;
  /** The user confirmed: quit, install the downloaded version and (on an installed app) open it again. */
  installUpdate(): Promise<DesktopUpdateActionResult>;
  backgroundService?(): Promise<BackgroundServiceState>;
  /** Installs or removes the login service and moves the server to it; resolves once the server answers again. */
  setBackgroundService?(enabled: boolean): Promise<BackgroundServiceState>;
};

/** An http(s) URL without credentials: the only kind openExternal hands to the OS. */
export function externalWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 8_192) return;
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || !url.hostname) return;
  return url.href;
}

/** The installed app's OS link scheme: `lira://open/<app route>` brings its window to that route. */
export const DESKTOP_LINK_SCHEME = "lira";

const PROFILE = /^\/p\/[a-z0-9][a-z0-9-]{0,59}(?=\/|$)/;
const ROUTE_ROOTS = new Set(["", "board", "team", "view", "my-issues", "profiles", "inbox", "epics", "issue"]);

/** Whether `path` (pathname plus optional query) names one of the app's own screens, optionally under a profile. */
export function isAppRoutePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 2_048 || !path.startsWith("/") || path.startsWith("//")) return false;
  if (/[\\\0#\s]|%(2f|5c|00)/i.test(path)) return false;
  const url = URL.parse(path, "http://route.invalid");
  if (!url || url.origin !== "http://route.invalid" || `${url.pathname}${url.search}` !== path) return false;
  const segments = url.pathname.replace(PROFILE, "").split("/").slice(1);
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  return ROUTE_ROOTS.has(segments[0] ?? "");
}

/** An OS link can't carry a hash, so a comment rides as `?comment=<id>` and opens as the issue's `#comment-<id>`. */
export function commentRoute(path: string) {
  const url = new URL(path, "http://route.invalid");
  const comment = url.searchParams.get("comment");
  if (!comment || !/^\d+$/.test(comment)) return path;
  url.searchParams.delete("comment");
  return `${url.pathname}${url.search}#comment-${comment}`;
}
