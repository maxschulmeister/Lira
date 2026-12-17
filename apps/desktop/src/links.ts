// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/app/DesktopClerk.ts
/**
 * OS links. Like T3, one scheme carries two roles told apart by host: `<scheme>://app/` serves the renderer (never an OS
 * link), while `<scheme>://issue/KEY` and `<scheme>://open/<app route>` come from the OS, a second instance or the CLI.
 */
import { isAppRoutePath } from "@lira/contracts/desktop-bridge";
import { isAtlassianHost, parseJiraIssueUrl } from "@lira/shared/jira-link";
import { APP_HOST } from "./protocol";

const ISSUE_KEY = /^[A-Z][A-Z0-9_]{0,63}-[1-9]\d{0,9}$/;

/** The app route an OS link opens, or undefined for anything else (including the serving host). */
export function linkRoute(value: unknown, scheme: string): string | undefined {
  if (typeof value !== "string" || value.length > 2_048) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== `${scheme}:` || url.host === APP_HOST || url.username || url.password || url.port || url.hash) return;
  if (url.host === "jira") {
    const jira = url.searchParams.get("url");
    if ((url.pathname && url.pathname !== "/") || !jira || !isAtlassianHost(URL.parse(jira)?.hostname ?? "") || !parseJiraIssueUrl(jira)) return;
    return `/open?url=${encodeURIComponent(jira)}`;
  }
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

/** Resolve through the ready server before sending a screen route to the SPA, including on warm launches. This must be
 *  Node's fetch: Electron's net.fetch refuses a manual redirect ("Redirect was cancelled") instead of answering the 302. */
export async function resolveJiraLink(route: string, listener: string): Promise<{ route?: string; external?: string }> {
  const response = await fetch(`${listener}${route}`, { redirect: "manual" });
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) throw new Error("Jira link could not be resolved.");
  const target = new URL(location, listener);
  if (target.origin === new URL(listener).origin) {
    const comment = /^#comment-(\d+)$/.exec(target.hash)?.[1];
    if (comment) target.searchParams.set("comment", comment);
    const path = `${target.pathname}${target.search}`;
    if (!isAppRoutePath(path)) throw new Error("Unexpected app route.");
    return { route: path };
  }
  const jira = new URLSearchParams(route.slice(route.indexOf("?"))).get("url");
  if (!jira || target.origin !== new URL(jira).origin || target.searchParams.get("lira_web") !== "1") {
    throw new Error("Unexpected Jira link redirect.");
  }
  return { external: target.href };
}
