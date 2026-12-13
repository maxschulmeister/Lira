import type { SprintCommand, SprintDetails } from "@lira/shared/jira-ops";
import { JiraError, type JiraRequest } from "./jira";
import { jiraSprint } from "./jira-sprints";

const SPRINT = "/rest/agile/1.0/sprint";
const BACKLOG = "/rest/agile/1.0/backlog/issue";
const MOVE_LIMIT = 50;

export async function moveSprintIssues(jira: JiraRequest, issues: string[], sprint: number | null) {
  const path = sprint === null ? BACKLOG : `${SPRINT}/${sprint}/issue`;
  for (let at = 0; at < issues.length; at += MOVE_LIMIT)
    await jira(path, { method: "POST", body: JSON.stringify({ issues: issues.slice(at, at + MOVE_LIMIT) }) });
}

type StatusRef = { id: string };
type SprintIssue = { key: string; fields: { status: StatusRef } };

async function incompleteIssues(jira: JiraRequest, board: number, sprint: number) {
  const { columnConfig } = await jira<{ columnConfig: { columns: { statuses: { id: string }[] }[] } }>(
    `/rest/agile/1.0/board/${board}/configuration`,
  );
  const done = new Set(columnConfig.columns.at(-1)?.statuses.map(({ id }) => id));
  const incomplete = new Set<string>();
  for (let startAt = 0; ; ) {
    const query = new URLSearchParams({ fields: "status", startAt: String(startAt), maxResults: "100" });
    const result = await jira<{ issues: SprintIssue[]; total?: number }>(`${SPRINT}/${sprint}/issue?${query}`);
    for (const issue of result.issues) {
      if (!done.has(issue.fields.status.id)) incomplete.add(issue.key);
    }
    startAt += result.issues.length;
    if (!result.issues.length || result.total === undefined || startAt >= result.total) break;
  }
  return [...incomplete];
}

export async function runSprintCommand({ jira, board, command, create, refuse }: {
  jira: JiraRequest;
  board: number;
  command: SprintCommand;
  create: (details: SprintDetails) => Promise<number>;
  refuse: (message: string) => never;
}) {
  if (command.action === "create") return create(command.details);
  const id = command.id;
  const path = `${SPRINT}/${id}`;
  const sprint = await jira<unknown>(path).then(jiraSprint, (error: unknown) => {
    if (command.action === "delete" && error instanceof JiraError && error.status === 404) return undefined;
    throw error;
  });
  if (!sprint) return id;
  if (sprint.originBoardId !== board) refuse("Manage this sprint from its origin board.");
  const update = (body: object) => jira(path, { method: "POST", body: JSON.stringify(body) });
  switch (command.action) {
    case "edit": {
      const { name, goal, startDate, endDate } = command.details;
      await update(sprint.state === "closed" ? { name, goal } : { name, goal, startDate, endDate });
      break;
    }
    case "start":
      if (sprint.state === "active") break;
      if (sprint.state !== "future") refuse("Only a future sprint can be started.");
      await update({ state: "active", startDate: command.startDate, endDate: command.endDate });
      break;
    case "delete":
      if (sprint.state !== "future") refuse("Only a future sprint can be deleted.");
      await jira(path, { method: "DELETE" }).catch((error: unknown) => {
        if (!(error instanceof JiraError && error.status === 404)) throw error;
      });
      break;
    case "complete": {
      // Jira's own Complete sprint closes first, so the unfinished issues keep the closed sprint in their history and in its
      // sprint report, then moves them on. A retry after the close still moves them; moving is idempotent.
      if (sprint.state === "future") refuse("Only an active sprint can be completed.");
      const destination = command.destination;
      const incomplete = await incompleteIssues(jira, board, id);
      let target = null;
      if (incomplete.length && destination.kind === "sprint") {
        const next = await jira<unknown>(`${SPRINT}/${destination.id}`).then(jiraSprint);
        if (next.state !== "future" || next.originBoardId !== board) refuse("Choose a future sprint on this board.");
        target = next.id;
      } else if (incomplete.length && destination.kind === "new" && sprint.state === "active") {
        target = await create({ name: destination.name, goal: "" });
      }
      if (sprint.state === "active") await update({ state: "closed" });
      if (target !== null) await moveSprintIssues(jira, incomplete, target);
      break;
    }
  }
  return id;
}
