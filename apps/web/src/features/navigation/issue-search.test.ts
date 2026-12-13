import { expect, test } from "bun:test";
import type { Issue } from "@lira/shared/issue-model";
import type { SearchTextLookup } from "@lira/shared/issue-search-text";
import { searchFixture } from "../../../../../scripts/fixtures/search";
import { queryCases, scanIssues } from "../../../../../scripts/search-benchmark";
import { distinctJiraHits, matchIssues, matchesSearchFilters, toggleSearchValue, type SearchFilter } from "./issue-search";

function issue(key: string, fields: Partial<Issue> = {}): Issue {
  return {
    key, boards: [1], summary: key, status: "todo", labels: [], assignee: null, comments: 0,
    updated: "2026-11-01", resolved: null, ...fields,
  };
}

test("local search uses deferred descriptions and comments and honors text already on the issue", () => {
  const key = "TEST-1";
  const row = issue(key);
  const issues = new Map([[key, row]]);
  const text: SearchTextLookup = new Map([[key, ["Original description", "Original comment"]]]);
  expect(matchIssues(issues, "original description", "relevance", text)).toEqual([row]);
  expect(matchIssues(issues, '"original comment"', "relevance", text)).toEqual([row]);
  const edited = { ...row, description: "", commentText: "Edited comment" };
  issues.set(key, edited);
  expect(matchIssues(issues, "original", "relevance", text)).toEqual([]);
  expect(matchIssues(issues, "edited comment", "relevance", text)).toEqual([edited]);
});

test("indexed search follows issue edits, insertions and deletions and preserves phrases across fields", () => {
  const row = issue("TEST-1", { summary: "Publish build", description: "Deployment verification", commentText: "Canary ok" });
  const issues = new Map([[row.key, row]]);
  const search = (q: string) => matchIssues(issues, q).map(({ key }) => key);
  expect(search('"build\ndeployment"')).toEqual([row.key]);
  expect(search("canary")).toEqual([row.key]);

  issues.set(row.key, { ...row, description: "", commentText: "Staging cache invalidated" });
  expect(search("deployment")).toEqual([]);
  expect(search("canary")).toEqual([]);
  expect(search("invalidated")).toEqual([row.key]);
  const added = issue("OPS-2", { boards: [2], description: "Invalidate edge caches" });
  issues.set(added.key, added);
  expect(search("invalidate")).toEqual([added.key, row.key]);
  issues.delete(row.key);
  expect(search("invalidate")).toEqual([added.key]);
});

test("50 realistic searches preserve the exact scan results and each stays within a 10 ms median on 3,100 issues", () => {
  const rows = searchFixture();
  const cases = queryCases(rows);
  expect(rows).toHaveLength(3100);
  expect(cases).toHaveLength(50);
  const searches = cases.map(({ q, ordering, issues }) => {
    const run = () => matchIssues(issues, q, ordering);
    expect(run(), q).toEqual(scanIssues(issues, q, ordering));
    const samples: number[] = [];
    return { q, run, samples };
  });
  // Warm the matcher before timing. Sample across the workload so a burst of CPU contention hits fewer samples of any query.
  for (const { run } of searches) run();
  for (let round = 0; round < 11; round++) {
    for (const { run, samples } of searches) {
      const start = performance.now();
      const results = run();
      samples.push(performance.now() - start);
      expect(results.length).toBeLessThanOrEqual(50);
    }
  }
  for (const { q, samples } of searches) {
    samples.sort((a, b) => a - b);
    expect(samples[5]!, JSON.stringify(q)).toBeLessThan(10);
  }
});

test("assignee, epic and type intersect and use the mirrored issue hierarchy", () => {
  const epic = issue("TEST-1", { level: 1, type: "Epic", summary: "Release planning" });
  const task = issue("TEST-2", { parent: epic.key, type: "Task" });
  const child = issue("TEST-3", {
    parent: task.key, type: "Subtask", assignee: { id: "alex", name: "Alex" }, summary: "Verify plan",
  });
  const unrelated = issue("TEST-4", { type: "Subtask", assignee: { id: "alex", name: "Alex" }, summary: "Verify link" });
  const all = new Map([epic, task, child, unrelated].map((row) => [row.key, row]));
  const filters: SearchFilter[] = [
    { field: "assignee", values: ["alex"] },
    { field: "epic", values: [epic.key] },
    { field: "type", values: ["Subtask", "Bug"] },
  ];

  const local = new Map([...all].filter(([, row]) => matchesSearchFilters(row, filters, () => "Todo", (key) => all.get(key))));
  expect(matchIssues(local, "verify")).toEqual([child]);
  expect(matchesSearchFilters(epic, [filters[1]!], () => "Todo", (key) => all.get(key))).toBe(true);
});

test("filter exclusions include issues where the property has no value", () => {
  const row = issue("TEST-1");
  const filters: SearchFilter[] = [{ field: "assignee", values: ["alex"], op: "isNot" }];
  expect(matchesSearchFilters(row, filters, () => "Todo", () => undefined)).toBe(true);
  expect(toggleSearchValue(filters, "assignee", "priya")).toEqual([
    { field: "assignee", values: ["alex", "priya"], op: "isNot" },
  ]);
  expect(toggleSearchValue(filters, "assignee", "alex")).toEqual([]);
});

test("remote deduplication keeps Jira's order without repeating a shown or returned key", () => {
  const first = { key: "FAR-1", summary: "First response" };
  const second = { key: "FAR-2", summary: "Second response" };
  expect(distinctJiraHits([
    { key: "TEST-1", summary: "Mirrored issue" }, first, second, { ...first, summary: "Duplicate" },
  ], ["TEST-1"])).toEqual([first, second]);
});
