import { describe, expect, test } from "bun:test";
import { isLocalNavigationRequest } from "@lira/shared/local-request";
import { resolveOpenLink, type OpenLinkProfile } from "./open-link";

const profiles: OpenLinkProfile[] = [
  { id: "default", site: "https://work.atlassian.net" },
  { id: "personal", site: "https://sandbox.atlassian.net" },
];

const open = (query: string) =>
  resolveOpenLink(new Request(`http://127.0.0.1:4747/open?${query}`), profiles);

describe("GET /open resolver", () => {
  test("routes default profile Jira issue URLs to /issue/<KEY>", () => {
    const res = open(`url=${encodeURIComponent("https://work.atlassian.net/browse/VB-123")}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/issue/VB-123");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("routes named profile Jira issue URLs with focusedCommentId to /p/<id>/issue/<KEY>#comment-<id>", () => {
    const res = open(
      `url=${encodeURIComponent("https://SANDBOX.atlassian.net/browse/PER-7?focusedCommentId=10042")}`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/p/personal/issue/PER-7#comment-10042");
  });

  test("supports board selectedIssue and /jira/software/.../issues/<KEY> URLs", () => {
    const boardRes = open(
      `url=${encodeURIComponent("https://work.atlassian.net/jira/software/c/projects/VB/boards/1?selectedIssue=VB-99#comment-55")}`,
    );
    expect(boardRes.status).toBe(302);
    expect(boardRes.headers.get("location")).toBe("/issue/VB-99#comment-55");

    const issuesRes = open(
      `url=${encodeURIComponent("https://sandbox.atlassian.net/jira/core/projects/PER/issues/PER-22")}`,
    );
    expect(issuesRes.status).toBe(302);
    expect(issuesRes.headers.get("location")).toBe("/p/personal/issue/PER-22");
  });

  test("falls back to original URL with lira_web=1 for unmatched Jira hosts and non-issue Jira URLs", () => {
    const unmatched = open(
      `url=${encodeURIComponent("https://other.atlassian.net/browse/EXT-1?focusedCommentId=9#comment-9")}`,
    );
    expect(unmatched.status).toBe(302);
    expect(unmatched.headers.get("location")).toBe(
      "https://other.atlassian.net/browse/EXT-1?focusedCommentId=9&lira_web=1#comment-9",
    );

    const nonIssue = open(
      `url=${encodeURIComponent("https://work.atlassian.net/jira/settings/personal/notifications")}`,
    );
    expect(nonIssue.status).toBe(302);
    expect(nonIssue.headers.get("location")).toBe(
      "https://work.atlassian.net/jira/settings/personal/notifications?lira_web=1",
    );
  });

  test("rejects open-redirect, non-Jira hosts, and non-http(s) schemes with 400", () => {
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "//evil.example/browse/VB-1",
      "https://evil.example/phish",
      "not a url",
      "",
    ]) {
      const res = open(`url=${encodeURIComponent(bad)}`);
      expect(res.status).toBe(400);
    }
  });

  test("supports ?key=<KEY>&profile=<id> and rejects invalid keys or unknown profiles", () => {
    const def = open("key=vb-42");
    expect(def.status).toBe(302);
    expect(def.headers.get("location")).toBe("/issue/VB-42");

    const named = open("key=PER-8&profile=personal&commentId=321");
    expect(named.status).toBe(302);
    expect(named.headers.get("location")).toBe("/p/personal/issue/PER-8#comment-321");

    expect(open("key=bad-key").status).toBe(400);
    expect(open("key=VB-42&profile=nonexistent").status).toBe(400);
    expect(open("").status).toBe(400);
  });

  test("localNavigationOnly allows top-level navigations while blocking cross-site fetch/iframe", () => {
    const navReq = new Request("http://127.0.0.1:4747/open?key=VB-1", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(isLocalNavigationRequest(navReq)).toBe(true);

    const fetchReq = new Request("http://127.0.0.1:4747/open?key=VB-1", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    });
    expect(isLocalNavigationRequest(fetchReq)).toBe(false);

    const iframeReq = new Request("http://127.0.0.1:4747/open?key=VB-1", {
      headers: {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
      },
    });
    expect(isLocalNavigationRequest(iframeReq)).toBe(false);
  });

  test("an extension's raw Jira URL keeps its own parameters after url=", () => {
    const res = open("url=https://work.atlassian.net/jira/software/c/projects/VB/boards/1?assignee=me&selectedIssue=VB-99");
    expect(res.headers.get("location")).toBe("/issue/VB-99");
    const comment = open("url=https://SANDBOX.atlassian.net/browse/PER-7?atlOrigin=x&focusedCommentId=10042");
    expect(comment.headers.get("location")).toBe("/p/personal/issue/PER-7#comment-10042");
  });

  test("to=desktop hands an issue to the desktop app, with this tab as the fallback", async () => {
    const res = open("to=desktop&url=https://sandbox.atlassian.net/browse/PER-7?focusedCommentId=10042");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const page = await res.text();
    expect(page).toContain('content="0;url=lira://open/p/personal/issue/PER-7?comment=10042"');
    expect(page).toContain('href="/p/personal/issue/PER-7#comment-10042"');
  });

  test("to=desktop still sends a link no profile keeps back to Jira", () => {
    const res = open("to=desktop&url=https://other.atlassian.net/browse/OT-1");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://other.atlassian.net/browse/OT-1?lira_web=1");
  });
});
