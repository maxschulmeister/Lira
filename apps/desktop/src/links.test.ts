import { expect, test } from "bun:test";
import { commentRoute, DESKTOP_LINK_SCHEME } from "@lira/contracts/desktop-bridge";
import { linkRoute } from "./links";

test("the server's desktop hand-off link opens the issue at its comment", () => {
  const route = linkRoute(`${DESKTOP_LINK_SCHEME}://open/p/personal/issue/PER-7?comment=10042`, DESKTOP_LINK_SCHEME);
  expect(route).toBe("/p/personal/issue/PER-7?comment=10042");
  expect(commentRoute(route!)).toBe("/p/personal/issue/PER-7#comment-10042");
  expect(commentRoute("/issue/VB-1")).toBe("/issue/VB-1");
  expect(commentRoute("/issue/VB-1?comment=x")).toBe("/issue/VB-1?comment=x");
});

test("extension links resolve Jira URLs after the desktop server starts", () => {
  const jira = "https://sandbox.atlassian.net/browse/SYN-1?focusedCommentId=42";
  expect(linkRoute(`lira://jira?url=${encodeURIComponent(jira)}`, "lira")).toBe(`/open?url=${encodeURIComponent(jira)}`);
  for (const bad of ["javascript:alert(1)", "https://evil.example/browse/SYN-1", "https://sandbox.atlassian.net/wiki/page"]) {
    expect(linkRoute(`lira://jira?url=${encodeURIComponent(bad)}`, "lira")).toBeUndefined();
  }
  expect(linkRoute(`lira://jira/extra?url=${encodeURIComponent(jira)}`, "lira")).toBeUndefined();
});

test("server resolution yields a profile screen and preserves comments for warm IPC delivery", async () => {
  const { resolveJiraLink } = await import("./links");
  const { resolveOpenLink } = await import("../../server/src/open-link");
  const jira = "https://sandbox.atlassian.net/browse/SYN-1?focusedCommentId=42";
  const route = linkRoute(`lira://jira?url=${encodeURIComponent(jira)}`, "lira")!;
  const fetch = async (url: string) => resolveOpenLink(new Request(url), [{ id: "personal", site: "https://sandbox.atlassian.net" }]);
  const target = await resolveJiraLink(route, "http://127.0.0.1:62999", fetch);
  expect(target.route).toBe("/p/personal/issue/SYN-1?comment=42");
  expect(commentRoute(target.route!)).toBe("/p/personal/issue/SYN-1#comment-42");
  const unknown = await resolveJiraLink(route, "http://127.0.0.1:62999", async (url) => resolveOpenLink(new Request(url), []));
  expect(unknown.external).toBe(`${jira}&lira_web=1`);
  await expect(resolveJiraLink(route, "http://127.0.0.1:62999", async () => new Response(null, {
    status: 302, headers: { location: "https://evil.example/?lira_web=1" },
  }))).rejects.toThrow("Unexpected Jira link redirect");
});
