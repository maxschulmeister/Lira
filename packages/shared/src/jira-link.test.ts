import { describe, expect, test } from "bun:test";
import { parseHttpUrl, parseJiraIssueKey, parseJiraIssueUrl, withLiraWebBypass } from "./jira-link";

describe("parseJiraIssueKey", () => {
  test("normalizes valid issue keys and rejects invalid ones", () => {
    expect(parseJiraIssueKey("vb-123")).toBe("VB-123");
    expect(parseJiraIssueKey("KAN_2-42")).toBe("KAN_2-42");
    expect(parseJiraIssueKey("VB-0")).toBeNull();
    expect(parseJiraIssueKey("A-1")).toBeNull();
    expect(parseJiraIssueKey("not-a-key")).toBeNull();
    expect(parseJiraIssueKey("%E0%A4%A")).toBeNull();
    expect(parseJiraIssueKey("")).toBeNull();
  });
});

describe("parseHttpUrl", () => {
  test("accepts http(s) and rejects dangerous schemes or control characters", () => {
    expect(parseHttpUrl("https://acme.atlassian.net/browse/VB-1")?.hostname).toBe("acme.atlassian.net");
    expect(parseHttpUrl("http://localhost:4747/open")?.hostname).toBe("localhost");
    expect(parseHttpUrl("javascript:alert(1)")).toBeNull();
    expect(parseHttpUrl("file:///etc/passwd")).toBeNull();
    expect(parseHttpUrl("data:text/html,hi")).toBeNull();
    expect(parseHttpUrl("https://acme.atlassian.net/browse/VB-1\r\nX-Injected: 1")).toBeNull();
    expect(parseHttpUrl("https://user:pass@acme.atlassian.net/browse/VB-1")).toBeNull();
    expect(parseHttpUrl("//acme.atlassian.net/browse/VB-1")).toBeNull();
  });
});

describe("parseJiraIssueUrl", () => {
  test("parses /browse/<KEY> with optional trailing slash, query, and hash", () => {
    expect(parseJiraIssueUrl("https://Acme.Atlassian.net/browse/vb-123")).toEqual({
      host: "acme.atlassian.net",
      key: "VB-123",
    });
    expect(parseJiraIssueUrl("https://acme.atlassian.net/browse/VB-123/?foo=bar#top")).toEqual({
      host: "acme.atlassian.net",
      key: "VB-123",
    });
  });

  test("parses board URLs with ?selectedIssue=<KEY>", () => {
    expect(
      parseJiraIssueUrl(
        "https://acme.atlassian.net/jira/software/c/projects/VB/boards/42?selectedIssue=VB-789&assignee=me",
      ),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "VB-789",
    });
  });

  test("parses /jira/software/.../issues/<KEY> and /jira/core/.../issues/<KEY>", () => {
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/jira/software/c/projects/VB/issues/VB-55"),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "VB-55",
    });
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/jira/core/projects/OPS/issues/OPS-9/"),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "OPS-9",
    });
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/jira/your-work/issues/VB-1"),
    ).toBeNull();
  });

  test("extracts focusedCommentId and #comment-<id> anchors", () => {
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/browse/VB-12?focusedCommentId=98765"),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "VB-12",
      commentId: "98765",
    });
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/browse/VB-12#comment-4321"),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "VB-12",
      commentId: "4321",
    });
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/browse/VB-12?focusedCommentId=111#comment-222"),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "VB-12",
      commentId: "111",
    });
    // Non-numeric comment IDs are ignored rather than breaking the parse.
    expect(
      parseJiraIssueUrl("https://acme.atlassian.net/browse/VB-12?focusedCommentId=abc"),
    ).toEqual({
      host: "acme.atlassian.net",
      key: "VB-12",
    });
  });

  test("ignores non-issue URLs, Confluence /wiki, non-http(s) schemes, and lira_web=1", () => {
    expect(parseJiraIssueUrl("https://acme.atlassian.net/jira/settings/personal/notifications")).toBeNull();
    expect(parseJiraIssueUrl("https://acme.atlassian.net/jira/dashboards/10000")).toBeNull();
    expect(parseJiraIssueUrl("https://acme.atlassian.net/jira/software/c/projects/VB/boards/42")).toBeNull();
    expect(parseJiraIssueUrl("https://acme.atlassian.net/wiki/spaces/ENG/pages/42/Doc")).toBeNull();
    expect(parseJiraIssueUrl("https://acme.atlassian.net/wiki/spaces/ENG?selectedIssue=VB-1")).toBeNull();
    expect(parseJiraIssueUrl("javascript:alert(1)")).toBeNull();
    expect(parseJiraIssueUrl("file:///browse/VB-1")).toBeNull();
    expect(parseJiraIssueUrl("https://acme.atlassian.net/browse/VB-1?lira_web=1")).toBeNull();
  });
});

describe("withLiraWebBypass", () => {
  test("appends lira_web=1 while preserving query params and hash", () => {
    expect(
      withLiraWebBypass(
        "https://acme.atlassian.net/browse/VB-1?focusedCommentId=10#comment-10",
        "https://acme.atlassian.net",
      ),
    ).toBe("https://acme.atlassian.net/browse/VB-1?focusedCommentId=10&lira_web=1#comment-10");
  });

  test("is idempotent when lira_web=1 is already present and canonicalizes duplicates", () => {
    const url = "https://acme.atlassian.net/browse/VB-1?lira_web=1#comment-10";
    expect(withLiraWebBypass(url, "https://acme.atlassian.net")).toBe(url);
    expect(
      withLiraWebBypass(
        "https://acme.atlassian.net/browse/VB-1?lira_web=0&lira_web=1#comment-10",
        "https://acme.atlassian.net",
      ),
    ).toBe("https://acme.atlassian.net/browse/VB-1?lira_web=1#comment-10");
  });

  test("leaves non-matching hosts and non-http(s) URLs untouched", () => {
    const gh = "https://github.com/org/repo/pull/1";
    expect(withLiraWebBypass(gh, "https://acme.atlassian.net")).toBe(gh);
    expect(withLiraWebBypass("mailto:test@example.com", "https://acme.atlassian.net")).toBe(
      "mailto:test@example.com",
    );
  });

  test("appends unconditionally to valid http(s) URLs when jiraSite is omitted", () => {
    expect(withLiraWebBypass("https://other.atlassian.net/browse/OPS-9")).toBe(
      "https://other.atlassian.net/browse/OPS-9?lira_web=1",
    );
  });
});
