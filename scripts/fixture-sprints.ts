import type { Board, Issue, Sprint } from "@lira/shared/issue-model";
import { rankFor } from "./fixture-ops";

const sprintField = "customfield_10481";
const pointField = "customfield_10482";
const rankField = "customfield_10483";

export const sprintBoard = {
  id: 3,
  name: "Delivery board",
  project: { key: "PLAN", name: "Delivery" },
  columns: [
    { name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
    { name: "Doing", statuses: [{ id: "doing", name: "Doing", category: "indeterminate" }] },
    { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] },
  ],
} satisfies Board;

type SprintIssue = Issue & { sprintIds: number[] };

export function sprintFixture() {
  const day = 86_400_000;
  const date = (days: number) => new Date(Date.now() + days * day).toISOString();
  const sprints = new Map<number, Sprint>([
    [30, { id: 30, originBoardId: 3, name: "Launch prep", state: "closed", startDate: date(-42), endDate: date(-28), completeDate: date(-28) }],
    [31, { id: 31, originBoardId: 3, name: "Launch sprint", state: "active", goal: "Ship the beta.\nCollect feedback.", startDate: date(-6), endDate: date(8) }],
    [32, { id: 32, originBoardId: 3, name: "Follow-up sprint", state: "future", goal: "Improve onboarding." }],
    [33, { id: 33, originBoardId: 8, name: "Partner sprint", state: "active", startDate: date(-2), endDate: date(12) }],
    [34, { id: 34, originBoardId: 3, name: "Overdue sprint", state: "active", startDate: date(-21), endDate: date(-7) }],
  ]);
  const issues = new Map<string, SprintIssue>();
  function addIssue(summary: string, status: string, estimate: number | undefined, sprintIds: number[], updated = "2026-01-01T00:00:00.000Z") {
    const number = issues.size + 1;
    const key = `PLAN-${number}`;
    const issue = {
      key, summary, status, estimate, sprintIds, updated, created: updated, boards: [sprintBoard.id],
      rank: `0|i${String(number).padStart(5, "0")}:`, type: "Task", assignee: null, labels: [], comments: 0,
      resolved: status === "done" ? updated : null, project: sprintBoard.project,
    };
    issues.set(key, issue);
    return issue;
  }
  addIssue("Finish onboarding", "doing", 3, [30, 31]);
  // Finished mid-sprint, so the burn-up graph climbs.
  addIssue("Ship welcome screen", "done", 5, [31], date(-2));
  addIssue("Add feedback form", "todo", 2, [32]);
  addIssue("Sketch settings page", "todo", 2, []);
  addIssue("Prepare launch checklist", "done", 1, [30]);
  addIssue("Check partner integration", "doing", 3, [33]);
  addIssue("Fix late export", "todo", 1, [34]);
  addIssue("File old notes", "done", 1, []);
  addIssue("Review help copy", "todo", 1, []);
  let nextId = 35;
  const rank = (a: SprintIssue, b: SprintIssue) => (a.rank ?? "").localeCompare(b.rank ?? "");
  const closed = (id: number) => sprints.get(id)?.state === "closed";
  const backlog = (issue: SprintIssue) => issue.status !== "done" && issue.sprintIds.every(closed);
  const values = () => [...sprints.values()];
  const missing = (name: string) => error(`${name} not found`, 404);
  const empty = () => new Response(null, { status: 204 });
  function error(message: string, status = 400) {
    return Response.json({ errorMessages: [message] }, { status });
  }
  function raw(issue: SprintIssue, fields: string | null) {
    const status = sprintBoard.columns.flatMap((column) => column.statuses).find((status) => status.id === issue.status);
    const all = {
      summary: issue.summary,
      status: { id: issue.status, name: status?.name, statusCategory: { key: status?.category } },
      project: sprintBoard.project, updated: issue.updated, created: issue.created, resolutiondate: issue.resolved,
      issuetype: { id: "10001", name: "Task", hierarchyLevel: 0 }, labels: issue.labels,
      [sprintField]: issue.sprintIds.flatMap((id) => sprints.get(id) ?? []),
      [pointField]: issue.estimate,
      [rankField]: issue.rank,
    };
    return { key: issue.key, fields: fields ? Object.fromEntries(Object.entries(all).filter(([k]) => fields.split(",").includes(k))) : all };
  }

  function move(body: { issues?: string[]; rankBeforeIssue?: string; rankAfterIssue?: string }, destination?: Sprint) {
    const targets = body.issues?.map((key) => issues.get(key)) ?? [];
    if (targets.length === 0 || targets.length > 50 || targets.some((issue) => !issue)) return error("Invalid issues.");
    for (const issue of targets) {
      if (!issue) continue;
      const ranks = new Map([...issues].flatMap(([key, row]) => row.rank ? [[key, row.rank]] : []));
      issue.rank = rankFor(ranks, issue.key, { before: body.rankBeforeIssue, after: body.rankAfterIssue }) ?? issue.rank;
      issue.sprintIds = [...issue.sprintIds.filter(closed), ...(destination ? [destination.id] : [])];
      issue.updated = new Date().toISOString();
    }
    return empty();
  }

  /** Jira's estimation API: a string number sets the board's field, an empty string clears it. */
  function estimate(key: string, value: unknown) {
    const issue = issues.get(key);
    if (!issue) return missing("Issue");
    if (typeof value !== "string" || (value.trim() !== "" && !Number.isFinite(Number(value))))
      return error("The value was in a wrong format.");
    issue.estimate = value.trim() === "" ? undefined : Number(value);
    issue.updated = new Date().toISOString();
    return Response.json({ fieldId: pointField, value: issue.estimate === undefined ? null : String(issue.estimate) });
  }

  async function route(req: Request, url: URL) {
    const { pathname, searchParams } = url;
    const startAt = Number(searchParams.get("nextPageToken") ?? searchParams.get("startAt") ?? 0);
    const maxResults = Number(searchParams.get("maxResults") ?? 50);
    const fields = searchParams.get("fields");
    const paged = (rows: SprintIssue[]) => {
      const jql = searchParams.get("jql") ?? "";
      const minutes = /updated >= -(\d+)m/.exec(jql)?.[1];
      const since = minutes ? Date.now() - Number(minutes) * 60_000 : 0;
      const filtered = rows.filter((issue) => Date.parse(issue.updated) >= since &&
        (!jql.includes("statusCategory != Done") || issue.status !== "done"));
      const nextPageToken = startAt + maxResults < filtered.length ? String(startAt + maxResults) : undefined;
      return Response.json({ startAt, maxResults, total: filtered.length, nextPageToken, issues: filtered.slice(startAt, startAt + maxResults).map((issue) => raw(issue, fields)) });
    };
    const method = req.method;
    const get = method === "GET";
    if (pathname === "/rest/api/3/field" && get)
      return Response.json([
        { id: sprintField, name: "Sprint", schema: { custom: "com.pyxis.greenhopper.jira:gh-sprint" } },
        { id: pointField, name: "Planning estimate", schema: { type: "number" } },
        { id: rankField, name: "Rank", schema: { custom: "com.pyxis.greenhopper.jira:gh-lexo-rank" } },
      ]);
    if (pathname === "/rest/api/3/status" && get)
      return Response.json(sprintBoard.columns.flatMap((col) => col.statuses.map((s) => ({ ...s, statusCategory: { key: s.category } }))));
    const issuePath = /^\/rest\/api\/3\/issue\/(PLAN-\d+)$/.exec(pathname);
    if (issuePath && get) {
      const issue = issues.get(issuePath[1] ?? "");
      return issue ? Response.json(raw(issue, fields)) : missing("Issue");
    }
    // Company-managed projects keep the board's estimation field off the edit screen, as Jira does.
    if (issuePath && method === "PUT") {
      const body: { fields?: Record<string, unknown> } = await req.json();
      if (body.fields && pointField in body.fields)
        return Response.json({ errorMessages: [], errors: { [pointField]: `Field '${pointField}' cannot be set. It is not on the appropriate screen, or unknown.` } }, { status: 400 });
      return empty();
    }
    const estimationPath = /^\/rest\/agile\/1\.0\/issue\/(PLAN-\d+)\/estimation$/.exec(pathname);
    if (estimationPath && method === "PUT") {
      if (searchParams.get("boardId") !== String(sprintBoard.id)) return error("The boardId is required.");
      const { value }: { value?: unknown } = await req.json();
      return estimate(estimationPath[1] ?? "", value);
    }
    const boardPath = /^\/rest\/agile\/1\.0\/board\/(\d+)\/(sprint|configuration|issue|backlog)$/.exec(pathname);
    if (boardPath && get) {
      const [, id, resource] = boardPath;
      if (Number(id) !== sprintBoard.id)
        return resource === "sprint" ? error("The board does not support sprints.") : undefined;
      if (resource === "configuration")
        return Response.json({ id: sprintBoard.id, name: sprintBoard.name, type: "scrum", filter: { id: 103 },
          location: { type: "project", key: sprintBoard.project.key, name: sprintBoard.project.name },
          columnConfig: { columns: sprintBoard.columns },
          estimation: { type: "field", field: { fieldId: pointField, displayName: "Story Points" } } });
      if (resource === "sprint") {
        const state = searchParams.get("state")?.split(",");
        const rows = values().filter((sprint) => !state || state.includes(sprint.state));
        return Response.json({ startAt, maxResults, total: rows.length, isLast: startAt + maxResults >= rows.length, values: rows.slice(startAt, startAt + maxResults) });
      }
      const rows = [...issues.values()].sort(rank);
      return paged(resource === "backlog" ? rows.filter(backlog) : rows);
    }
    if (pathname === "/rest/agile/1.0/backlog/issue" && method === "POST") return move(await req.json());
    if (pathname === "/rest/agile/1.0/issue/rank" && method === "PUT") {
      const body: { issues?: string[]; rankBeforeIssue?: string; rankAfterIssue?: string } = await req.json();
      const ranks = new Map([...issues].flatMap(([key, row]) => row.rank ? [[key, row.rank]] : []));
      for (const key of body.issues ?? []) {
        const issue = issues.get(key);
        const next = rankFor(ranks, key, { before: body.rankBeforeIssue, after: body.rankAfterIssue });
        if (!issue || next === undefined) return error("Invalid rank.");
        issue.rank = next;
        issue.updated = new Date().toISOString();
      }
      return empty();
    }
    const sprintPath = /^\/rest\/agile\/1\.0\/sprint(?:\/(\d+)(\/issue)?)?$/.exec(pathname);
    if (!sprintPath) return undefined;
    const [, id, members] = sprintPath;
    if (id === undefined && method === "POST") {
      const { name, goal, startDate, endDate, originBoardId }: Partial<Sprint> = await req.json();
      if (!name?.trim() || originBoardId !== sprintBoard.id) return error("A name and origin board are required.");
      const sprint = { id: nextId++, name: name.trim(), goal, startDate, endDate, originBoardId, state: "future" } satisfies Sprint;
      sprints.set(sprint.id, sprint);
      return Response.json(sprint, { status: 201 });
    }
    const sprint = sprints.get(Number(id));
    if (!sprint) return missing("Sprint");
    if (members && get) return paged([...issues.values()].filter((issue) => issue.sprintIds.includes(sprint.id)).sort(rank));
    if (members && method === "POST") return sprint.state === "closed" ? error("The sprint is closed.") : move(await req.json(), sprint);
    if (get) return Response.json(sprint);
    if (method === "DELETE") {
      if (sprint.state !== "future") return error("Only future sprints can be deleted.");
      sprints.delete(sprint.id);
      for (const issue of issues.values()) {
        if (!issue.sprintIds.includes(sprint.id)) continue;
        issue.sprintIds = issue.sprintIds.filter((id) => id !== sprint.id);
        issue.updated = new Date().toISOString();
      }
      return empty();
    }
    if (method === "POST") {
      const { state = sprint.state, name = sprint.name, goal = sprint.goal, startDate = sprint.startDate, endDate = sprint.endDate }: Partial<Sprint> = await req.json();
      if (state !== sprint.state &&
        !(state === "active" && sprint.state === "future" && startDate && endDate) &&
        !(state === "closed" && sprint.state === "active")) return error("Invalid sprint transition.");
      if (state === "closed" && sprint.state === "active") sprint.completeDate = date(0);
      Object.assign(sprint, { state, name, goal, startDate, endDate });
      return Response.json(sprint);
    }
    return undefined;
  }
  return {
    issues, values, route,
    createIssue: (summary: string, status: string) => addIssue(summary, status, undefined, [], date(0)),
    moveIssue: (key: string, id: number | null) => {
      const destination = id === null ? undefined : sprints.get(id);
      if (id !== null && (!destination || destination.state === "closed")) return error("Choose an open sprint.");
      return move({ issues: [key] }, destination);
    },
    estimate: (key: string, value: number | null) => estimate(key, value === null ? "" : String(value)),
    estimation: { fieldId: pointField, name: "Story Points" },
    projectIssue: (issue: SprintIssue) => ({
      ...issue, ...(issue.estimate === undefined ? {} : { estimatesByField: { [pointField]: issue.estimate } }),
    }),
  };
}
