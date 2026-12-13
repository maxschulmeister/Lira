import { expect, test } from "bun:test";
import type { Issue } from "@lira/shared/issue-model";
import { dropPlan } from "./board-drop";

const issue = (key: string, rank: string): Issue => ({
  key, rank, boards: [1], summary: key, status: "todo", assignee: null,
  labels: [], comments: 0, updated: "", resolved: null,
});
const first = issue("A-1", "a"), next = issue("A-2", "c"), moving = issue("A-3", "e");
const issues = new Map([first, next, moving].map(i => [i.key, i]));
const manual = { manual: true, descending: false };

test("a list drop between rows ranks beside the preceding visible issue", () => {
  expect(dropPlan([first, next], [moving.key], next.key, manual, issues)).toEqual([
    { key: moving.key, rank: expect.any(String), rankAnchor: { after: first.key } },
  ]);
  expect(dropPlan([first, next], [first.key], next.key, manual, issues)).toEqual([]);
});

test("a list drop on an empty or automatically ordered group changes membership only", () => {
  expect(dropPlan([], [moving.key], undefined, manual, issues)).toEqual([{ key: moving.key }]);
  expect(dropPlan([first], [first.key, moving.key], first.key, { ...manual, manual: false }, issues))
    .toEqual([{ key: moving.key }]);
});
