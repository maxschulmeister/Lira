import { subIssueCount } from "../issue/sub-issue-model";
import { dueQualifier } from "../../lib/due-date";
import { issueStatus } from "@lira/shared/board-catalog";
import { compareText } from "@lira/shared/compare";
import { epicOf, isEpic } from "@lira/shared/epics";
import { projectBoard } from "@lira/shared/board-membership";
import type { Board, Issue, Status } from "@lira/shared/issue-model";
import { priorityRank } from "@lira/shared/priority";
import { progressOf, type Completion } from "@lira/shared/progress";
import type { EpicDisplay } from "./epic-display";

type Milestone = NonNullable<Issue["milestones"]>[number] & { progress: { done: number; total: number } };
type Space = Pick<Board, "id" | "name">;
export type EpicRow = {
  epic: Issue;
  status: Status | undefined;
  done: boolean;
  progress: Completion;
  milestones: Milestone[];
  spaces: Space[];
};

const canceled = (status: Status | undefined) => /^cancell?ed$/i.test(status?.name ?? "");
const closed = (status: Status | undefined) => status?.category === "done" || canceled(status);

const built = new WeakMap<ReadonlyMap<string, Issue>, { boards: readonly Board[]; rows: EpicRow[] }>();
/** Every epic's row, built once per mirror: the Epics page and the epic switcher opening again over the same issues reuse it. */
export function epicRows(issues: ReadonlyMap<string, Issue>, boards: readonly Board[]): EpicRow[] {
  const last = built.get(issues);
  if (last?.boards === boards) return last.rows;
  const rows = buildEpicRows(issues, boards);
  built.set(issues, { boards, rows });
  return rows;
}

/** Milestones can come from the epic itself or from any of its descendants. */
function buildEpicRows(issues: ReadonlyMap<string, Issue>, boards: readonly Board[]): EpicRow[] {
  const lookup = (key: string) => issues.get(key);
  const byId = new Map(boards.map((board) => [board.id, board]));
  const milestones = new Map<string, Map<string, Milestone>>();
  for (const issue of issues.values()) {
    if (!issue.milestones?.length) continue;
    const epic = epicOf(issue, lookup);
    if (!epic) continue;
    const named = milestones.get(epic) ?? new Map<string, Milestone>();
    milestones.set(epic, named);
    const child = issue.key !== epic;
    const done = child && issueStatus(boards, issue)?.category === "done";
    for (const m of issue.milestones) {
      const entry = named.get(m.id) ?? { ...m, progress: { total: 0, done: 0 } };
      entry.progress.total += Number(child);
      entry.progress.done += Number(done);
      named.set(m.id, entry);
    }
  }
  return [...issues.values()]
    .filter(isEpic)
    .map((epic) => {
      const status = issueStatus(boards, epic);
      return {
        epic,
        status,
        done: closed(status),
        progress: subIssueCount(issues, boards, epic.key, "descendants") ?? { done: 0, total: 0 },
        milestones: [...(milestones.get(epic.key)?.values() ?? [])].sort((a, b) => compareText(a.name, b.name)),
        spaces: epic.boards.length
          ? epic.boards.flatMap((id) => {
              const board = byId.get(id);
              return board ? [board] : [];
            })
          // An epic a board's filter leaves out is still in its space: its Jira project's board.
          : [projectBoard(epic, boards)].flatMap((board) => (board ? [board] : [])),
      };
    })
    .sort((a, b) => Number(a.done) - Number(b.done) || compareText(a.epic.summary, b.epic.summary));
}

export const EPIC_FILTER_FIELDS = [
  ["status", "Status"],
  ["priority", "Priority"],
  ["lead", "Lead"],
  ["space", "Space"],
  ["labels", "Labels"],
  ["milestone", "Milestones"],
  ["due", "Target date"],
] as const;

type EpicFilterField = (typeof EPIC_FILTER_FIELDS)[number][0];
export type EpicFilter = { field: EpicFilterField; operator: "is" | "is not"; value: string; label: string };
type Choice = { value: string; label: string };
const choice = (value: string, label = value): Choice => ({ value, label });
const DUE_CHOICES = [choice("hasDue", "Has due date"), choice("overdue", "Overdue"), choice("noDue", "No due date")];
const statusCategory = (status: Status) => {
  if (closed(status)) return choice("category:done", "Done / canceled");
  switch (status.category) {
    case "new": return choice("category:new", "To do");
    case "indeterminate": return choice("category:indeterminate", "In progress");
  }
};

function groupValue(row: EpicRow, field: Exclude<EpicDisplay["grouping"], "none">): Choice {
  const { epic, status, spaces } = row;
  switch (field) {
    case "status": return choice(status?.id ?? epic.status, status?.name ?? "Unknown status");
    case "priority": return epic.priority ? choice(epic.priority) : choice("", "No priority");
    case "lead": return epic.assignee ? choice(epic.assignee.id, epic.assignee.name) : choice("", "No lead");
    case "space": return spaces[0] ? choice(String(spaces[0].id), spaces[0].name) : choice("", "No space");
  }
}

function propertyValues(row: EpicRow, field: Exclude<EpicFilterField, "due">): Choice[] {
  switch (field) {
    case "status": {
      const category = row.status && statusCategory(row.status);
      const name = row.status?.name ?? "Unknown status";
      const exact = choice(`name:${name.toLowerCase()}`, name);
      return category ? [exact, category] : [exact];
    }
    case "space":
      return row.spaces.length ? row.spaces.map((space) => choice(String(space.id), space.name)) : [groupValue(row, field)];
    case "labels":
      return row.epic.labels.length ? row.epic.labels.map((label) => choice(label)) : [choice("", "No labels")];
    case "milestone":
      return row.milestones.length ? row.milestones.map((m) => choice(m.id, m.name)) : [choice("", "No milestone")];
    default:
      return [groupValue(row, field)];
  }
}

export function epicFilterChoices(rows: readonly EpicRow[], field: EpicFilterField): Choice[] {
  if (field === "due") return DUE_CHOICES;
  const choices = new Map(rows.flatMap((row) => propertyValues(row, field).map((value) => [value.value, value] as const)));
  const counts = new Map<string, number>();
  for (const { label } of choices.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...choices.values()]
    .map(({ value, label }) => {
      if (counts.get(label) === 1) return choice(value, label);
      if (field !== "status") return choice(value, `${label} · ${value}`);
      return choice(value, value.startsWith("category:") ? `${label} · category` : label);
    })
    .sort((a, b) => compareText(a.label, b.label));
}

function matches(row: EpicRow, filter: EpicFilter, now: Date) {
  const { field, value } = filter;
  const found = field !== "due"
    ? propertyValues(row, field).some((entry) => entry.value === value)
    : value === "overdue"
      ? !row.done && dueQualifier(row.epic.due, now) === "overdue"
      : value === (row.epic.due ? "hasDue" : "noDue");
  return filter.operator === "is" ? found : !found;
}

function showClosed(row: EpicRow, show: EpicDisplay["closed"], now: Date) {
  if (!row.done || show === "all") return true;
  if (show === "none") return false;
  const closedAt = Date.parse(row.epic.resolved ?? row.epic.statusSince ?? "");
  return closedAt >= now.getTime() - (show === "week" ? 7 : 30) * 86_400_000;
}

const statusRank = (row: EpicRow) =>
  canceled(row.status) ? 3 : row.done ? 2 : row.status?.category === "indeterminate" ? 1 : row.status?.category === "new" ? 0 : 4;

function compareRows(a: EpicRow, b: EpicRow, order: EpicDisplay["ordering"]): number {
  switch (order) {
    case "name": return compareText(a.epic.summary, b.epic.summary);
    case "priority": return priorityRank(a.epic.priority) - priorityRank(b.epic.priority);
    case "status": return statusRank(a) - statusRank(b) || compareText(a.status?.name ?? "", b.status?.name ?? "");
    case "due": return compareText(a.epic.due ?? "", b.epic.due ?? "");
    case "progress": return progressOf(a.progress).value - progressOf(b.progress).value;
    case "updated": return (Date.parse(a.epic.updated) || 0) - (Date.parse(b.epic.updated) || 0);
  }
}

export function visibleEpicRows(
  rows: readonly EpicRow[],
  { display, filters, query, now = new Date() }: {
    display: EpicDisplay;
    filters: readonly EpicFilter[];
    query: string;
    now?: Date;
  },
): EpicRow[] {
  const term = query.trim().toLowerCase();
  return rows
    .filter((row) =>
      showClosed(row, display.closed, now) &&
      (!term || row.epic.summary.toLowerCase().includes(term) || row.epic.key.toLowerCase().includes(term)) &&
      filters.every((filter) => matches(row, filter, now)),
    )
    .sort((a, b) => {
      // Epics without a date stay after dated epics in both directions.
      if (display.ordering === "due" && !!a.epic.due !== !!b.epic.due) return a.epic.due ? -1 : 1;
      return (display.descending ? -1 : 1) * compareRows(a, b, display.ordering) ||
        compareText(a.epic.summary, b.epic.summary) ||
        compareText(a.epic.key, b.epic.key);
    });
}

export type EpicGroup = Choice & { rows: EpicRow[] };
export function groupEpicRows(rows: EpicRow[], { layout, grouping }: Pick<EpicDisplay, "layout" | "grouping">): EpicGroup[] {
  const field = grouping === "none" && layout === "board" ? "status" : grouping;
  if (field === "none") return [{ ...choice(""), rows }];
  const groups = new Map<string, EpicGroup>();
  for (const row of rows) {
    const entry = groupValue(row, field);
    const group = groups.get(entry.value);
    if (group) group.rows.push(row);
    else groups.set(entry.value, { ...entry, rows: [row] });
  }
  return [...groups.values()].sort((a, b) => {
    if (field === "status" || field === "priority") {
      const ordering = compareRows(a.rows[0]!, b.rows[0]!, field);
      if (ordering) return ordering;
    }
    return compareText(a.label, b.label);
  });
}
