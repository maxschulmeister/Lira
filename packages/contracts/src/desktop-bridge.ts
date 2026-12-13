// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/ipc/channels.ts
import type { DesktopUpdateActionResult, DesktopUpdateState } from "./desktop-update";
import type { ServerReadiness } from "./readiness";

/** Renderer → main operations. Main answers only the app window's main frame on the app origin. */
export const DESKTOP_SERVER_INFO = "localboard:server-info";
export const DESKTOP_SET_BADGE = "localboard:set-badge";
export const DESKTOP_SET_THEME = "localboard:set-theme";
export const DESKTOP_OPEN_EXTERNAL = "localboard:open-external";
export const DESKTOP_FOCUS_WINDOW = "localboard:focus-window";
export const DESKTOP_ROUTES_READY = "localboard:routes-ready";
export const DESKTOP_FLUSHED = "localboard:flushed";
/** Main → renderer events. */
export const DESKTOP_OPEN_ROUTE = "localboard:open-route";
export const DESKTOP_FLUSH = "localboard:flush";

export const MAX_BADGE_COUNT = 99_999;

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
};

/** An http(s) URL without credentials: the only kind openExternal hands to the OS. */
export function externalWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 8_192) return;
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || !url.hostname) return;
  return url.href;
}

/** The installed app's OS link scheme: `localboard://open/<app route>` brings its window to that route. */
export const DESKTOP_LINK_SCHEME = "localboard";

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
