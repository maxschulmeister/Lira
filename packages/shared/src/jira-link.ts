/** A Jira issue key: a project key of two or more characters, a hyphen, and a positive integer. */
export const JIRA_ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-[1-9]\d*$/;

const BROWSE_PATH_RE = /^\/browse\/([^/]+)\/?$/;
const JIRA_ISSUES_PATH_RE = /^\/jira\/(?:software|core|servicedesk)\/(?:.+\/)?issues\/([^/]+)\/?$/i;
const COMMENT_HASH_RE = /^#comment-(\d+)$/;
const COMMENT_ID_RE = /^\d+$/;

export const LIRA_WEB_PARAM = "lira_web";

export type JiraIssueLink = {
  /** Lowercase hostname of the Jira site (e.g. "acme.atlassian.net"). */
  host: string;
  /** Uppercase Jira issue key (e.g. "VB-123"). */
  key: string;
  /** Focused comment id when `?focusedCommentId=<id>` or `#comment-<id>` is present. */
  commentId?: string;
};

/** Validates and normalizes a raw Jira issue key (URL-decoding if needed), or returns null. */
export function parseJiraIssueKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let key: string;
  try {
    key = decodeURIComponent(raw).trim().toUpperCase();
  } catch {
    return null;
  }
  return JIRA_ISSUE_KEY_RE.test(key) ? key : null;
}

/** Validates an http(s) URL string, rejecting control characters, embedded credentials, and non-http(s) schemes. */
export function parseHttpUrl(raw: string | null | undefined): URL | null {
  if (!raw || /[\r\n\0]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return url;
}

/**
 * Extracts `{ host, key, commentId? }` from a Jira Cloud issue URL:
 * - `/browse/<KEY>`
 * - `/jira/software/.../issues/<KEY>` and `/jira/core/.../issues/<KEY>`
 * - any non-Confluence path with `?selectedIssue=<KEY>`
 *
 * Returns `null` for non-http(s) URLs, Confluence `/wiki/...` paths, non-issue Jira pages,
 * or URLs carrying `?lira_web=1`.
 */
export function parseJiraIssueUrl(raw: string): JiraIssueLink | null {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  if (url.searchParams.getAll(LIRA_WEB_PARAM).includes("1")) return null;

  const pathname = url.pathname;
  if (pathname === "/wiki" || pathname.startsWith("/wiki/")) return null;

  const rawKey =
    BROWSE_PATH_RE.exec(pathname)?.[1] ??
    JIRA_ISSUES_PATH_RE.exec(pathname)?.[1] ??
    url.searchParams.get("selectedIssue");

  const key = parseJiraIssueKey(rawKey);
  if (!key) return null;

  const queryComment = url.searchParams.get("focusedCommentId");
  const hashComment = COMMENT_HASH_RE.exec(url.hash)?.[1];
  const commentId =
    queryComment && COMMENT_ID_RE.test(queryComment)
      ? queryComment
      : hashComment && COMMENT_ID_RE.test(hashComment)
        ? hashComment
        : undefined;

  return commentId
    ? { host: url.hostname.toLowerCase(), key, commentId }
    : { host: url.hostname.toLowerCase(), key };
}

/** True for Jira Cloud / Atlassian tenant hostnames (`*.atlassian.net`, `*.jira.com`). */
export function isAtlassianHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    (lower.endsWith(".atlassian.net") && lower.length > ".atlassian.net".length) ||
    (lower.endsWith(".jira.com") && lower.length > ".jira.com".length)
  );
}

/**
 * Appends `lira_web=1` to an http(s) URL (preserving existing query params and hash)
 * so external Jira navigations from Lira never bounce back into the app.
 *
 * When `jiraSite` is provided, only URLs matching that site's hostname are modified.
 * Idempotent if `lira_web=1` is already present.
 */
export function withLiraWebBypass(rawUrl: string, jiraSite?: string): string {
  const url = parseHttpUrl(rawUrl);
  if (!url) return rawUrl;

  if (jiraSite !== undefined) {
    const site = parseHttpUrl(jiraSite);
    if (!site || url.hostname.toLowerCase() !== site.hostname.toLowerCase()) {
      return rawUrl;
    }
  }

  const existing = url.searchParams.getAll(LIRA_WEB_PARAM);
  if (existing.length === 1 && existing[0] === "1") {
    return rawUrl;
  }

  url.searchParams.set(LIRA_WEB_PARAM, "1");
  return url.toString();
}
