import { DESKTOP_LINK_SCHEME } from "@lira/contracts/desktop-bridge";
import {
  isAtlassianHost,
  parseHttpUrl,
  parseJiraIssueKey,
  parseJiraIssueUrl,
  withLiraWebBypass,
} from "@lira/shared/jira-link";

export type OpenLinkProfile = {
  id: string;
  site: string;
};

const COMMENT_ID_RE = /^\d+$/;

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
    },
  });
}

function badRequest(message: string): Response {
  return new Response(message, {
    status: 400,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function profileHost(site: string): string | null {
  return parseHttpUrl(site)?.hostname.toLowerCase() ?? null;
}

function issueLocation(profileId: string, key: string, commentId?: string): string {
  const prefix = profileId === "default" ? "" : `/p/${encodeURIComponent(profileId)}`;
  const hash = commentId && COMMENT_ID_RE.test(commentId) ? `#comment-${encodeURIComponent(commentId)}` : "";
  return `${prefix}/issue/${encodeURIComponent(key)}${hash}`;
}

function issueRoute(profileId: string, key: string): string {
  const prefix = profileId === "default" ? "" : `/p/${encodeURIComponent(profileId)}`;
  return `${prefix}/issue/${encodeURIComponent(key)}`;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page a desktop hand-off shows: it opens the issue in the desktop app, and offers this browser tab instead. */
function desktopHandoff(profileId: string, key: string, commentId?: string): Response {
  const comment = commentId && COMMENT_ID_RE.test(commentId) ? commentId : undefined;
  const app = `${DESKTOP_LINK_SCHEME}://open${issueRoute(profileId, key)}${comment ? `?comment=${comment}` : ""}`;
  const here = issueLocation(profileId, key, comment);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>${escapeHtml(key)} · Lira</title>
<meta http-equiv="refresh" content="0;url=${escapeHtml(app)}">
<style>body{font:14px system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;color:#888}a{color:inherit}</style>
<p data-lira-handoff>Opened ${escapeHtml(key)} in Lira. <a href="${escapeHtml(app)}">Open again</a> · <a href="${escapeHtml(here)}">Open in this tab</a></p>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

/** The Jira URL in `?url=`. A redirect rule can't encode it, so when it arrives raw it is everything after `url=`, its
 *  own `&` parameters (`selectedIssue`, `focusedCommentId`) included. */
function openUrlParam(requestUrl: URL): string | null {
  const raw = requestUrl.search.match(/[?&]url=(.*)$/)?.[1];
  if (raw !== undefined && /^https?:\/\//i.test(raw)) return raw;
  return requestUrl.searchParams.get("url");
}

/**
 * Resolves `GET /open?url=<jira-url>` or `GET /open?key=<KEY>&profile=<id>` to a local issue route,
 * or safely redirects unmatched/non-issue http(s) URLs back to the web with `lira_web=1`. With `to=desktop` before
 * `url`, an issue opens in the desktop app instead (the Lira browser extension's choice).
 */
export function resolveOpenLink(req: Request, profiles: Iterable<OpenLinkProfile>): Response {
  const requestUrl = new URL(req.url);
  const profileList = [...profiles];
  const rawUrl = openUrlParam(requestUrl);
  const desktop = requestUrl.searchParams.get("to") === "desktop";

  if (rawUrl !== null) {
    const safeUrl = parseHttpUrl(rawUrl);
    if (!safeUrl) {
      return badRequest("Invalid or unsupported URL.");
    }

    const parsed = parseJiraIssueUrl(safeUrl.toString());
    if (parsed) {
      const matched = profileList.find((profile) => profileHost(profile.site) === parsed.host);
      if (matched) {
        if (desktop) return desktopHandoff(matched.id, parsed.key, parsed.commentId);
        return redirect(issueLocation(matched.id, parsed.key, parsed.commentId));
      }
    }

    const host = safeUrl.hostname.toLowerCase();
    const isKnownJiraHost =
      isAtlassianHost(host) || profileList.some((profile) => profileHost(profile.site) === host);
    if (!isKnownJiraHost) {
      return badRequest("Unsupported host.");
    }

    return redirect(withLiraWebBypass(safeUrl.toString()));
  }

  const rawKey = requestUrl.searchParams.get("key");
  if (rawKey !== null) {
    const key = parseJiraIssueKey(rawKey);
    if (!key) {
      return badRequest("Invalid Jira issue key.");
    }
    const requestedProfile = requestUrl.searchParams.get("profile")?.trim() || "default";
    const matched = profileList.find((profile) => profile.id === requestedProfile);
    if (!matched) {
      return badRequest("Unknown profile.");
    }
    const rawCommentId = requestUrl.searchParams.get("commentId") ?? undefined;
    const commentId = rawCommentId && COMMENT_ID_RE.test(rawCommentId) ? rawCommentId : undefined;
    return redirect(issueLocation(matched.id, key, commentId));
  }

  return badRequest("Missing url or key parameter.");
}
