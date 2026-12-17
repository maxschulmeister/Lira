import { expect, test } from "bun:test";
import { BYPASS, DEFAULTS, ISSUE_URLS, isHandoff, readSettings, redirectRules, serverOrigin } from "./rules.js";

const handoffUrl = "chrome-extension://test/handoff.html";
const issues = ISSUE_URLS.map((pattern) => new RegExp(pattern, "i")),
  bypass = new RegExp(BYPASS, "i");
/** What Chrome does with `url` under the rules: the redirect it makes, or null when Jira loads. */
const redirected = (url: string, settings = DEFAULTS) => {
  const rules = redirectRules(settings, handoffUrl);
  const match = issues.map((issue) => url.match(issue)?.[0]).find(Boolean);
  if (!rules.length || bypass.test(url) || !match) return null;
  return rules[1]!.action.redirect!.regexSubstitution!.replace("\\0", match);
};

test("desktop issue links use the extension handoff; browser links use the server", () => {
  for (const url of [
    "https://acme.atlassian.net/browse/VB-123",
    "https://acme.atlassian.net/browse/vb-123?focusedCommentId=9",
    "https://acme.atlassian.net/jira/software/c/projects/VB/issues/VB-7",
    "https://acme.atlassian.net/jira/core/projects/VB/issues/VB-7?filter=all",
    "https://acme.atlassian.net/jira/software/c/projects/VB/boards/1?assignee=me&selectedIssue=VB-99",
  ])
    expect(redirected(url)).toBe(`${handoffUrl}?url=${url}`);
  expect(redirected("https://acme.atlassian.net/browse/VB-1", { ...DEFAULTS, open: "browser" })).toBe(
    "http://127.0.0.1:4747/open?url=https://acme.atlassian.net/browse/VB-1",
  );
});

test("pages that aren't an issue, Lira's own Open in Jira, and a turned-off extension stay in Jira", () => {
  for (const url of [
    "https://acme.atlassian.net/wiki/spaces/ENG/pages/1",
    "https://acme.atlassian.net/jira/software/c/projects/VB/boards/1",
    "https://acme.atlassian.net/jira/software/c/projects/VB/issues/?jql=project%3DVB",
    "https://acme.atlassian.net/browse/VB-123?lira_web=1",
    "https://acme.atlassian.net/browse/VB-123?focusedCommentId=9&lira_web=1",
    "https://evil.example/browse/VB-1",
    "https://acme.atlassian.net.evil.example/browse/VB-1",
  ])
    expect(redirected(url)).toBeNull();
  expect(redirected("https://acme.atlassian.net/browse/VB-1", { ...DEFAULTS, enabled: false })).toBeNull();
});

test("settings fall back to their defaults, and the server stays on this computer", () => {
  expect(readSettings({})).toEqual(DEFAULTS);
  expect(readSettings({ open: "browser", server: "http://localhost:4800/x", enabled: false })).toEqual({
    enabled: false,
    open: "browser",
    server: "http://localhost:4800",
  });
  expect(readSettings({ open: "nowhere", server: "https://evil.example" })).toEqual(DEFAULTS);
  expect(serverOrigin("javascript:alert(1)")).toBeNull();
  expect(isHandoff(`${handoffUrl}?url=https://a.atlassian.net/browse/AA-1`, handoffUrl)).toBe(true);
  expect(isHandoff("http://127.0.0.1:4747/issue/AA-1", handoffUrl)).toBe(false);
});
