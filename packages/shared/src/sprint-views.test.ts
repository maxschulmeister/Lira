import { expect, test } from "bun:test";
import { boardColumns, boardIssues, boardView, defaultPreferences, sprintPreferences, sprintScope } from "./view-model";
import type { Board, Issue } from "./issue-model";

const board: Board = {
  id: 1, name: "Delivery",
  columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
    { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] }],
  sprints: [
    { id: 1, originBoardId: 1, state: "closed", name: "Previous" },
    { id: 2, originBoardId: 1, state: "active", name: "Now" },
    { id: 3, originBoardId: 1, state: "future", name: "Next" },
    { id: 4, originBoardId: 1, state: "future", name: "Empty future sprint" },
  ],
};
const issue = (key: string, status: string, sprintIds: number[]): Issue => ({
  key, summary: key, boards: [1], status, sprintIds, updated: "", resolved: null, assignee: null, labels: [], comments: 0,
  rank: key,
});
const issues = [issue("A", "done", [1, 2]), issue("B", "todo", [3]), issue("C", "todo", [1]), issue("D", "done", [])];

test("backlog planning includes empty future sections, ranked open work, and rolled-over issues", () => {
  const prefs = sprintPreferences(board, { ...defaultPreferences(), scope: "backlog" });
  const { visible } = boardIssues(issues, board, prefs, false, "", "");
  expect(boardColumns(visible, board, prefs, issues).map(({ name, issues }) => [name, issues.map(({ key }) => key)])).toEqual([
    ["Next", ["B"]], ["Empty future sprint", []], ["Backlog", ["C"]],
  ]);
});

test("active and closed sprint views use membership, including done and rolled-over issues", () => {
  const list = (scope: typeof prefs.scope) => boardIssues(issues, board, { ...prefs, scope }, false, "", "").visible.map(({ key }) => key).sort();
  const prefs = defaultPreferences();
  expect(list("active")).toEqual(["A"]);
  expect(list(sprintScope(1))).toEqual(["A", "C"]);
  expect(list("all")).toEqual(["A", "B", "C", "D"]);
  expect(boardIssues(issues, { ...board, sprints: [] }, { ...prefs, scope: "active" }, false, "", "").visible).toEqual([]);
});

test("the backlog's board view is the same object while its inputs are, so store selectors settle", () => {
  const prefs = { ...defaultPreferences(), scope: "backlog" as const };
  expect(sprintPreferences(board, prefs)).toBe(sprintPreferences(board, prefs));
  const state = { boards: [board], board: 1, issues: new Map(issues.map((i) => [i.key, i])), preferences: { 1: prefs }, mine: false, query: "" } as any;
  const first = boardView(state, "me");
  expect(first?.columns.map(({ name }) => name)).toEqual(["Next", "Empty future sprint", "Backlog"]);
  expect(boardView(state, "me")).toBe(first);
});

test("switching back to a recent board reuses its view, and an edit drops views of the old issues", async () => {
  const { issuesForBoard, updateIssueMap } = await import("./board-membership");
  const other: Board = { ...board, id: 2, name: "Platform", sprints: undefined };
  const all = new Map([...issues, { ...issue("E", "todo", []), boards: [2] }].map((i) => [i.key, i]));
  const at = (id: number, map = all) =>
    ({ boards: [board, other], board: id, issues: map, preferences: {}, mine: false, query: "" }) as any;
  const one = boardView(at(1), "me"),
    two = boardView(at(2), "me");
  expect(boardView(at(1), "me")).toBe(one);
  expect(boardView(at(2), "me")).toBe(two);
  expect(two?.order.flat().map(({ key }) => key)).toEqual(["E"]);

  // The all-scope fast path hands out a copy, never the cached partition itself.
  const bucket = issuesForBoard(all, 1);
  const { visible, eligible } = boardIssues(bucket, board, defaultPreferences(), false, "", "");
  expect(eligible).not.toBe(bucket);
  expect(visible.map(({ key }) => key)).toEqual(["A", "B", "C", "D"]);
  expect(bucket.map(({ key }) => key)).toEqual(["A", "B", "C", "D"]);

  const edited = updateIssueMap(all, [["B", { ...all.get("B")!, summary: "edited" }]]);
  const after = boardView(at(1, edited), "me");
  expect(after).not.toBe(one);
  expect(after?.order.flat().find(({ key }) => key === "B")?.summary).toBe("edited");
});

test("each ordering sorts as before, ties broken by key", () => {
  const prefs = defaultPreferences();
  const rows: Issue[] = [
    { ...issue("X-10", "todo", []), rank: "b", updated: "2", created: "1", priority: "High", estimate: 3, due: "2026-02-01" },
    { ...issue("X-2", "done", []), rank: "a", updated: "3", created: "3", priority: "Low", statusSince: "2026-01-02" },
    { ...issue("X-1", "todo", []), rank: "b", updated: "2", created: "2", priority: "High", estimate: 1, due: "2026-01-01" },
  ];
  const order = (ordering: string, descending = false) =>
    boardIssues(rows, board, { ...prefs, scope: "all", display: { ...prefs.display, ordering, descending, completedRecency: false } } as any, false, "", "")
      .visible.map(({ key }) => key);
  expect(order("manual")).toEqual(["X-2", "X-1", "X-10"]);
  expect(order("manual", true)).toEqual(["X-1", "X-10", "X-2"]);
  expect(order("updated")).toEqual(["X-2", "X-1", "X-10"]);
  expect(order("created")).toEqual(["X-2", "X-1", "X-10"]);
  expect(order("priority")).toEqual(["X-1", "X-10", "X-2"]);
  expect(order("estimate")).toEqual(["X-1", "X-10", "X-2"]);
  expect(order("due")).toEqual(["X-1", "X-10", "X-2"]);
  expect(order("status")).toEqual(["X-1", "X-10", "X-2"]);
});
