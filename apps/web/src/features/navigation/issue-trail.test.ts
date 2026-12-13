import { expect, test } from "bun:test";
import type { Board, Issue } from "@lira/shared/issue-model";
import { issueCrumbs, spaceOf } from "./issue-trail";

const board = (id: number, name: string, project: string): Board => ({
  id,
  name,
  project: { key: project, name },
  columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }],
});
const kan = board(2, "KAN board", "KAN");
const spr = board(34, "SPR board", "SPR");
const issue = (key: string, patch: Partial<Issue> = {}): Issue => ({
  key,
  boards: [],
  summary: key,
  status: "todo",
  assignee: null,
  labels: [],
  comments: 0,
  updated: "",
  resolved: null,
  project: { key: "SPR", name: "Sprint Lab" },
  ...patch,
});

test("an epic no board's filter holds leads its breadcrumb with the board of its own Jira project", () => {
  const epic = issue("SPR-26", { type: "Epic", level: 1 });
  // The KAN board is the one on screen; the epic lives in SPR.
  expect(spaceOf(epic, [kan, spr], kan.id)?.name).toBe("SPR board");
  expect(issueCrumbs(epic, null, new Map([["SPR-26", epic]]), [kan, spr], kan.id).space?.name).toBe("SPR board");
  // A board that holds the issue still wins over its project's board.
  expect(spaceOf(issue("KAN-1", { boards: [2], project: { key: "KAN", name: "Team Astro" } }), [kan, spr], spr.id)?.name).toBe("KAN board");
  // No board works in the issue's project: the board on screen, as before.
  expect(spaceOf(issue("OTHER-1", { project: { key: "OTHER", name: "Other" } }), [kan, spr], spr.id)?.name).toBe("SPR board");
});
