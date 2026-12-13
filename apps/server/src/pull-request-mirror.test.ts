import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { PullRequest } from "@lira/shared/pull-requests";
import { issueProjection } from "./issue-projection";
import { issueStore } from "./issue-store";
import { createPullRequestMirror } from "./pull-request-mirror";

test("reading an overlapping pull request settles the stored badge and retains GitHub data when Jira fails", async () => {
  using db = new Database(":memory:");
  const store = issueStore(db);
  const metadata = new Map<string, string>();
  const key = "TEST-1", board = 12;
  const url = "https://github.com/example/project/pull/8";
  const githubPull: PullRequest = { url, title: "GitHub title", number: "#8", status: "approved" };
  const raw = { key, fields: { summary: "Issue", status: { id: "todo" }, updated: "2026-01-01", customfield_10000: {} } };
  let unavailable = false, notifications = 0;
  const mirror = createPullRequestMirror({
    db, store,
    meta: { get: (id) => metadata.get(id), set: (id, value) => void metadata.set(id, value) },
    projectIssue: issueProjection(null).slim,
    jira: async (path) => {
      if (path.startsWith(`/rest/agile/1.0/board/${board}/issue?`)) return Response.json({ total: 1, issues: [{ key }] }).json();
      if (unavailable) throw new Error("Jira unavailable");
      if (path.startsWith("/rest/api/3/issue/")) return Response.json({ id: "100" }).json();
      if (path.startsWith("/rest/dev-status/latest/issue/summary?"))
        return Response.json({ summary: { pullrequest: { byInstanceType: { GitHub: { count: 1 } } } } }).json();
      if (path.startsWith("/rest/dev-status/latest/issue/detail?"))
        return Response.json({ detail: [{ pullRequests: [{ url, name: "Jira title", id: 8, status: "OPEN" }] }] }).json();
      throw new Error(`Unexpected Jira read: ${path}`);
    },
    githubOptions: {
      client: { graphql: async () => { throw new Error("Unexpected GitHub request"); } },
      sources: [], backfillDays: 1,
    },
    notify: () => { notifications++; },
  });
  db.query("INSERT INTO github_pull_requests VALUES (?, ?, ?)").run(url, JSON.stringify([key]), JSON.stringify(githubPull));
  store.put({ key, slim: mirror.project(raw, [board]), full: raw });
  store.see(key, board, 1);

  const slim = () => JSON.parse(store.rowsByKeys([key])[0]!.slim);
  expect(await mirror.refreshBoard(board)).toBe(true);
  expect(slim()).toMatchObject({ prCount: 2 });
  expect(await mirror.refreshBoard(board)).toBe(false);
  expect(await mirror.read(key)).toMatchObject([githubPull]);
  expect(slim()).toMatchObject({ prCount: 1, prNumber: "#8" });
  expect(notifications).toBe(1);

  unavailable = true;
  expect(await mirror.read(key)).toMatchObject([githubPull]);
  expect(notifications).toBe(1);
});

test("background poll hydrates manually linked GitHub PR status to merged without opening the issue", async () => {
  using db = new Database(":memory:");
  const store = issueStore(db);
  const metadata = new Map<string, string>();
  const key = "VB-2871", board = 1344;
  const url = "https://github.com/contentstack/live-preview-sdk/pull/694";
  const raw = { key, fields: { summary: "Harden timeline", status: { id: "done" }, updated: "2026-12-03", customfield_10000: {} } };
  let notifications = 0,
    reads = 0;

  db.query("INSERT INTO issue_properties (key, source_updated, synced, data) VALUES (?, ?, ?, ?)").run(
    key,
    "2026-12-03",
    Date.now(),
    JSON.stringify({ remoteLinks: [url], linkTitles: { [url]: "PR #694" } }),
  );

  const mirror = createPullRequestMirror({
    db, store,
    meta: { get: (id) => metadata.get(id), set: (id, value) => void metadata.set(id, value) },
    projectIssue: issueProjection(null).slim,
    jira: async () => { throw new Error("Unexpected Jira read"); },
    githubOptions: {
      client: {
        graphql: async () => (reads++, {
          repository: {
            pullRequest: {
              url,
              number: 694,
              title: "feat(timeline): harden",
              state: "MERGED",
              isDraft: false,
              updatedAt: "2026-12-03T07:01:25Z",
              mergedAt: "2026-12-03T07:01:22Z",
              closedAt: "2026-12-03T07:01:22Z",
              headRefName: "agent/harden",
              baseRefName: "develop_v4",
              reviewDecision: null,
              author: { login: "sairaj-cs", avatarUrl: "https://avatars.githubusercontent.com/u/1" },
            },
          },
        } as never),
      },
      sources: [],
      backfillDays: 1,
    },
    notify: () => { notifications++; },
  });

  // Initial projection before background poll uses fallback status "open".
  store.put({ key, slim: mirror.project(raw, [board]), full: raw });
  store.see(key, board, 1);
  const slim = () => JSON.parse(store.rowsByKeys([key])[0]!.slim);
  expect(slim()).toMatchObject({ prCount: 1, prStatus: "open", prNumber: "#694" });

  // Background poll hydrates live GitHub state and reprojects card badge to "merged".
  mirror.poll(false);
  await Bun.sleep(20);
  expect(slim()).toMatchObject({ prCount: 1, prStatus: "merged", prNumber: "#694" });
  expect(notifications).toBe(1);
  expect(reads).toBe(1);

  // Merged is final: a day of later polls, and opening the issue, never read it from GitHub again.
  using clock = spyOn(Date, "now");
  clock.mockReturnValue(Date.now() + 24 * 3600_000);
  mirror.poll(false);
  await Bun.sleep(20);
  await mirror.read(key).catch(() => {});
  expect(reads).toBe(1);
});
