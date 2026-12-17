/** What the extension does with a Jira issue link, and the pure redirect rules that carry it out. */

/** @typedef {{ enabled: boolean, open: "desktop" | "browser", server: string }} Settings */

/** @type {Settings} */
export const DEFAULTS = { enabled: true, open: "desktop", server: "http://127.0.0.1:4747" };

/** The settings kept in storage, with anything missing or wrong put back to its default. @returns {Settings} */
export function readSettings(/** @type {Record<string, unknown>} */ stored) {
  const server = typeof stored.server === "string" ? serverOrigin(stored.server) : null;
  return {
    enabled: typeof stored.enabled === "boolean" ? stored.enabled : DEFAULTS.enabled,
    open: stored.open === "browser" || stored.open === "desktop" ? stored.open : DEFAULTS.open,
    server: server ?? DEFAULTS.server,
  };
}

/** A Lira server's origin: http(s) on this machine only, so a link never leaves for another host. */
export function serverOrigin(/** @type {string} */ value) {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? url.origin : null;
}

/** A Jira Cloud issue page, one RE2 pattern per shape (one alone outgrows Chrome's 2KB compiled-regex limit), matched
 *  without case and to the end, since the redirect carries the whole match: `/browse/KEY`, `/jira/<product>/.../issues/KEY`,
 *  and a board with `selectedIssue=KEY`. */
const SITE = "^https://[a-z0-9-]+\\.atlassian\\.net/",
  KEY = "[a-z][a-z0-9_]+-[0-9]+";
export const ISSUE_URLS = [
  `${SITE}browse/${KEY}([/?#].*)?$`,
  `${SITE}jira/(software|core|servicedesk)/.*issues/${KEY}([/?#].*)?$`,
  `${SITE}jira/[^?#]*\\?(.*&)?selectedIssue=${KEY}.*$`,
];

/** A link Lira itself sends to Jira ("Open in Jira") carries this, and stays in Jira. */
export const BYPASS = "[?&]lira_web=1(&|#|$)";

/** The redirect rules for `settings`: none while off. The Jira URL goes last and raw (`\0`); the extension handoff
 *  (desktop) or Lira's `/open` (browser) reads everything after `url=`, preserving its own parameters. @returns {chrome.declarativeNetRequest.Rule[]} */
export function redirectRules(/** @type {Settings} */ settings, /** @type {string} */ handoffUrl) {
  if (!settings.enabled) return [];
  const target = settings.open === "desktop" ? `${handoffUrl}?url=` : `${settings.server}/open?url=`;
  return [
    {
      id: 1,
      priority: 2,
      action: { type: "allow" },
      condition: { regexFilter: BYPASS, requestDomains: ["atlassian.net"], resourceTypes: ["main_frame"] },
    },
    ...ISSUE_URLS.map((regexFilter, i) => ({
      id: i + 2,
      priority: 1,
      action: { type: "redirect", redirect: { regexSubstitution: `${target}\\0` } },
      condition: { regexFilter, requestDomains: ["atlassian.net"], resourceTypes: ["main_frame"] },
    })),
  ];
}

/** Whether `url` is the extension page handing an issue to the desktop app. */
export const isHandoff = (/** @type {string} */ url, /** @type {string} */ handoffUrl) =>
  url.startsWith(`${handoffUrl}?url=`);
