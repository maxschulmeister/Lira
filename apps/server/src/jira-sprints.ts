import type { Board, Sprint } from "@lira/shared/issue-model";
import { JiraError, type JiraRequest } from "./jira";

const sprintPath = (board: number) => `/rest/agile/1.0/board/${board}/sprint`;

export function boardEstimation(value: unknown): Board["estimation"] {
  if (!value || typeof value !== "object" || !("type" in value) || value.type !== "field" || !("field" in value))
    return undefined;
  const field = value.field;
  if (!field || typeof field !== "object" || !("fieldId" in field) || typeof field.fieldId !== "string")
    return undefined;
  return { fieldId: field.fieldId, name: "displayName" in field && typeof field.displayName === "string" ? field.displayName : "Estimate" };
}

export function jiraSprint(raw: unknown): Sprint {
  if (!raw || typeof raw !== "object" || !("id" in raw) || typeof raw.id !== "number" ||
    !("originBoardId" in raw) || typeof raw.originBoardId !== "number" ||
    !("name" in raw) || typeof raw.name !== "string" || !("state" in raw) ||
    (raw.state !== "future" && raw.state !== "active" && raw.state !== "closed"))
    throw new Error("Jira returned an invalid sprint.");
  const { id, originBoardId, name, state } = raw;
  const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
  return {
    id, originBoardId, name, state,
    goal: "goal" in raw && typeof raw.goal === "string" ? raw.goal : undefined,
    startDate: date("startDate" in raw && raw.startDate),
    endDate: date("endDate" in raw && raw.endDate),
    completeDate: date("completeDate" in raw && raw.completeDate),
  };
}

/** A successful empty list is still a sprint-capable board. A refused read leaves the previous catalog intact. */
export async function readSprints(jira: JiraRequest, board: number, state?: "active,future"): Promise<Sprint[] | null> {
  const rows = new Map<number, Sprint>();
  const maxResults = 50;
  for (let startAt = 0; ; ) {
    const params = new URLSearchParams({ startAt: String(startAt), maxResults: String(maxResults), ...(state ? { state } : {}) });
    const page = await jira<{ values: unknown[]; isLast?: boolean; total?: number }>(
      `${sprintPath(board)}?${params}`,
    ).catch((error: unknown) => {
      if (startAt === 0 && error instanceof JiraError && error.status === 400) return null;
      throw error;
    });
    if (!page) return null;
    for (const value of page.values) {
      const sprint = jiraSprint(value);
      rows.set(sprint.id, sprint);
    }
    startAt += page.values.length;
    if (page.isLast || page.values.length === 0 || (page.total !== undefined && startAt >= page.total))
      return [...rows.values()];
  }
}

/** Open state is polled separately from issues. An open sprint that vanishes is checked by ID for closure or deletion. */
export async function refreshOpenSprints(jira: JiraRequest, board: number, previous: Sprint[]): Promise<Sprint[] | null> {
  const open = await readSprints(jira, board, "active,future");
  if (!open) return null;
  const openIds = new Set(open.map(({ id }) => id));
  const closed = previous.filter(({ state }) => state === "closed");
  const gone = previous.filter(({ id, state }) => state !== "closed" && !openIds.has(id));
  const changed = await Promise.all(gone.map(({ id }) =>
    jira<unknown>(`/rest/agile/1.0/sprint/${id}`).then(jiraSprint).catch((error: unknown) => {
      if (error instanceof JiraError && (error.status === 404 || error.status === 403)) return undefined;
      throw error;
    }),
  ));
  for (const sprint of changed) {
    if (sprint?.state === "closed") closed.push(sprint);
    else if (sprint) open.push(sprint);
  }
  return [...closed, ...open];
}

/** Jira Cloud can return objects or legacy GreenHopper strings in the custom sprint field. */
export function sprintIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = new Set<number>();
  for (const entry of value) {
    const id = typeof entry === "string" ? Number(/(?:\[|,)id=(\d+)(?:,|\])/.exec(entry)?.[1])
      : entry && typeof entry === "object" && "id" in entry ? entry.id : entry;
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return ids.size ? [...ids] : undefined;
}
