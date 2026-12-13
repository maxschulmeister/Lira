// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/app/DesktopClerk.ts
/**
 * OS links. Like T3, one scheme carries two roles told apart by host: `<scheme>://app/` serves the renderer (never an OS
 * link), while `<scheme>://issue/KEY` and `<scheme>://open/<app route>` come from the OS, a second instance or the CLI.
 */
import { isAppRoutePath } from "@lira/contracts/desktop-bridge";
import { APP_HOST } from "./protocol";

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,63}-[1-9]\d{0,9}$/;

/** The app route an OS link opens, or undefined for anything else (including the serving host). */
export function linkRoute(value: unknown, scheme: string): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== `${scheme}:` || url.host === APP_HOST || url.username || url.password || url.port || url.hash) return;
  if (url.host === "issue") {
    const key = url.pathname.slice(1);
    return !url.search && ISSUE_KEY.test(key) ? `/issue/${key}` : undefined;
  }
  if (url.host !== "open") return;
  const path = `${url.pathname || "/"}${url.search}`;
  return isAppRoutePath(path) ? path : undefined;
}

/** The first app link in a second instance's argv (or this process's own launch arguments). */
export function argvRoute(argv: readonly string[], scheme: string): string | undefined {
  for (const value of argv) {
    const route = linkRoute(value, scheme);
    if (route) return route;
  }
  return undefined;
}
