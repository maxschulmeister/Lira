import { expect, test } from "bun:test";
import type { Board, Issue } from "@lira/shared/issue-model";
import { progressOf } from "@lira/shared/progress";
import { DEFAULT_EPIC_DISPLAY, parseEpicDisplay, type EpicDisplay } from "./epic-display";
import { epicFilterChoices, epicRows, groupEpicRows, visibleEpicRows, type EpicFilter } from "./epic-rows";

const board: Board = {
  id: 1,
  name: "Board",
  columns: [
    { name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
    { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] },
  ],
};
const issue = (key: string, patch: Partial<Issue> = {}): Issue => ({
  key,
  boards: [1],
  summary: key,
  status: "todo",
  assignee: null,
  labels: [],
  comments: 0,
  updated: "2026-11-06T10:00:00Z",
  resolved: null,
  ...patch,
});
const epic = (key: string, summary: string, patch: Partial<Issue> = {}) =>
  issue(key, { summary, type: "Epic", level: 1, ...patch });

test("epics list open ones first by title, each with its progress at every level and its issues' milestones", () => {
  const issues = new Map(
    [
      epic("E-1", "Zeta", { milestones: [{ id: "30", name: "3.0" }] }),
      epic("E-2", "Alpha"),
      epic("E-3", "Shipped", { status: "done" }),
      issue("T-1", { parent: "E-1", parentLevel: 1, status: "done", milestones: [{ id: "10", name: "1.0" }] }),
      issue("T-2", { parent: "E-1", parentLevel: 1, milestones: [{ id: "20", name: "2.0" }] }),
      issue("S-1", { parent: "T-2", type: "Subtask", level: -1, status: "done", milestones: [{ id: "10", name: "1.0" }] }),
      issue("T-3"),
    ].map((i) => [i.key, i]),
  );
  const rows = epicRows(issues, [board]);
  expect(rows.map((r) => [r.epic.key, r.done])).toEqual([
    ["E-2", false],
    ["E-1", false],
    ["E-3", true],
  ]);
  const zeta = rows.find((r) => r.epic.key === "E-1")!;
  expect(zeta.progress).toEqual({ done: 2, total: 3 });
  expect(progressOf(zeta.progress).percent).toBe("67%");
  expect(zeta.milestones).toEqual([
    { id: "10", name: "1.0", progress: { done: 2, total: 2 } },
    { id: "20", name: "2.0", progress: { done: 0, total: 1 } },
    { id: "30", name: "3.0", progress: { done: 0, total: 0 } },
  ]);
  expect(rows.find((r) => r.epic.key === "E-2")).toMatchObject({ progress: { done: 0, total: 0 }, milestones: [] });
});

const secondBoard = { ...board, id: 2, name: "Platform" };
const epics = [
  epic("E-1", "Zeta", {
    priority: "High", assignee: { id: "ada", name: "Ada" }, labels: ["roadmap"], boards: [1, 2], due: "2026-11-20",
  }),
  epic("E-2", "Alpha", { priority: "Low", boards: [2], due: "2026-12-01", updated: "2026-11-25T10:00:00Z" }),
  epic("E-3", "Recently shipped", { status: "done", resolved: "2026-11-25T10:00:00Z" }),
  epic("E-4", "Canceled", {
    status: "canceled",
    jiraStatus: { id: "canceled", name: "Cancelled", category: "indeterminate" },
    statusSince: "2026-11-12T10:00:00Z",
  }),
  epic("E-5", "Long ago", { status: "done", resolved: "2026-10-04T10:00:00Z" }),
  issue("T-1", { parent: "E-1", status: "done", milestones: [{ id: "10", name: "1.0" }] }),
];
const rows = epicRows(new Map(epics.map((i) => [i.key, i])), [board, secondBoard]);
const visible = ({ filters = [], query = "", display = {} }: {
  filters?: EpicFilter[];
  query?: string;
  display?: Partial<EpicDisplay>;
} = {}) => visibleEpicRows(rows, {
  filters, query, display: { ...DEFAULT_EPIC_DISPLAY, ...display }, now: new Date(2026, 10, 29, 12),
}).map(({ epic }) => epic.key);

test("filters epics by properties, status categories, either space, and title or key", () => {
  const filter = (field: EpicFilter["field"], value: string, operator: EpicFilter["operator"] = "is"): EpicFilter =>
    ({ field, value, operator, label: value });
  expect(visible({ filters: [filter("status", "name:todo"), filter("priority", "High")] })).toEqual(["E-1"]);
  expect(visible({ filters: [filter("status", "category:done")] })).toEqual(["E-4", "E-5", "E-3"]);
  expect(visible({ filters: [filter("space", "2"), filter("lead", "ada", "is not")] })).toEqual(["E-2"]);
  expect(visible({ filters: [filter("labels", "roadmap"), filter("milestone", "10")] })).toEqual(["E-1"]);
  expect(visible({ filters: [filter("due", "overdue")] })).toEqual(["E-1"]);
  expect(visible({ filters: [filter("due", "hasDue")] })).toEqual(["E-2", "E-1"]);
  expect(visible({ filters: [filter("due", "noDue")], query: " shipped " })).toEqual(["E-3"]);
  expect(visible({ query: "e-2" })).toEqual(["E-2"]);
  expect(epicFilterChoices(rows, "milestone")).toContainEqual({ label: "1.0", value: "10" });
});

test("orders every supported property and keeps epics without a target date last", () => {
  expect(visible({ display: { ordering: "name", descending: true } })).toEqual(["E-1", "E-3", "E-5", "E-4", "E-2"]);
  expect(visible({ display: { ordering: "priority" } }).slice(0, 2)).toEqual(["E-1", "E-2"]);
  expect(visible({ display: { ordering: "due", descending: true } }).slice(0, 2)).toEqual(["E-2", "E-1"]);
  expect(visible({ display: { ordering: "due" } }).slice(0, 2)).toEqual(["E-1", "E-2"]);
  expect(visible({ display: { ordering: "status" } })).toEqual(["E-2", "E-1", "E-5", "E-3", "E-4"]);
  expect(visible({ display: { ordering: "progress", descending: true } })[0]).toBe("E-1");
  expect(visible({ display: { ordering: "updated", descending: true } })[0]).toBe("E-2");
});

test("groups each epic once and uses status when a board has no selected grouping", () => {
  const names = (layout: EpicDisplay["layout"], grouping: EpicDisplay["grouping"]) =>
    groupEpicRows(rows, { layout, grouping }).map((group) => [group.label, group.rows.map((r) => r.epic.key)]);
  expect(names("board", "none")).toEqual([
    ["Todo", ["E-2", "E-1"]], ["Done", ["E-5", "E-3"]], ["Cancelled", ["E-4"]],
  ]);
  expect(names("list", "space")).toEqual([["Board", ["E-1", "E-4", "E-5", "E-3"]], ["Platform", ["E-2"]]]);
  expect(names("list", "lead").map(([name]) => name)).toEqual(["Ada", "No lead"]);
  expect(names("list", "priority").map(([name]) => name)).toEqual(["High", "Low", "No priority"]);
});

test("shows only closed epics resolved or moved to a closed status within the selected period", () => {
  expect(visible({ display: { closed: "all" } })).toHaveLength(5);
  expect(visible({ display: { closed: "none" } })).toEqual(["E-2", "E-1"]);
  expect(visible({ display: { closed: "week" } })).toEqual(["E-2", "E-3", "E-1"]);
  expect(visible({ display: { closed: "month" } })).toEqual(["E-2", "E-4", "E-3", "E-1"]);
});

test("an epic no board's filter holds reads its space from its own Jira project", () => {
  const spr: Board = { ...board, id: 34, name: "SPR", project: { key: "SPR", name: "Sprint Lab" } };
  const orphan = epic("SPR-26", "QA Planning Epic", { boards: [], project: { key: "SPR", name: "Sprint Lab" } });
  const [row] = epicRows(new Map([[orphan.key, orphan]]), [board, spr]);
  expect(row!.spaces.map((s) => s.name)).toEqual(["SPR"]);
  // Its space groups it, out of "No space".
  expect(groupEpicRows([row!], { layout: "list", grouping: "space" }).map((g) => g.label)).toEqual(["SPR"]);
  // A board that holds it still names that board.
  const held = epic("SPR-27", "Held", { boards: [34], project: { key: "SPR", name: "Sprint Lab" } });
  expect(epicRows(new Map([[held.key, held]]), [board, spr])[0]!.spaces.map((s) => s.name)).toEqual(["SPR"]);
});

test("display preferences retain supported values and fill in defaults for malformed saved selections", () => {
  expect(parseEpicDisplay({ layout: "board", grouping: "space", ordering: "health", closed: "week", properties: ["id", "id", "unknown"] }))
    .toEqual({ ...DEFAULT_EPIC_DISPLAY, layout: "board", grouping: "space", closed: "week", properties: ["id"] });
  expect(parseEpicDisplay({ properties: [] }).properties).toEqual([]);
});
