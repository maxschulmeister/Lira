import type { Issue } from "@lira/shared/issue-model";
import { parseIssueSearch, parseQuery, shorthandKey, type IssueSearchQuery } from "@lira/shared/issue-search-query";
import { JiraError, JiraTimeout, type jira } from "./jira";
import { searchMentionPeople } from "./jira-people";
import { issueProjection } from "./issue-projection";

const jqlString = (value: string) => JSON.stringify(value);
const list = (values: string[]) => `(${values.map(jqlString).join(", ")})`;
const textMatch = (value: string) => `text ~ ${jqlString(jqlString(value))}`;

export function searchJql(
  { q, filters, ordering }: IssueSearchQuery,
  boardFilters: ReadonlyMap<string, string>,
  assigneeMatches: string[][],
): string | undefined {
  const { words, phrases } = parseQuery(q);
  const exact = /^[A-Z][A-Z0-9_]*-\d+$/i.test(q) ? q.toUpperCase() : shorthandKey(q);
  const text = [...words, ...phrases].filter((term) => /[\p{L}\p{N}]/u.test(term)).map(textMatch).join(" AND ");
  const clauses = exact ? [`(key = ${jqlString(exact)} OR (${text}))`] : text ? [text] : [];

  for (const group of assigneeMatches) {
    if (!group.length) return undefined;
    clauses.push(`assignee IN ${list(group)}`);
  }

  for (const { field, values, op } of filters) {
    const exclude = op === "isNot";
    const operator = exclude ? "NOT IN" : "IN";
    const args = list(values);
    if (field === "epic") {
      const matches = `(key IN ${args} OR parent IN ${args} OR parentEpic IN ${args})`;
      clauses.push(exclude ? `NOT ${matches}` : matches);
    } else if (field === "board") {
      const ids = values.flatMap((board) => {
        const id = boardFilters.get(board);
        return id ? [id] : [];
      });
      if (!ids.length) {
        if (!exclude) return undefined;
        continue;
      }
      clauses.push(`filter ${operator} ${list(ids)}`);
    } else {
      const jiraField = field === "type" ? "issuetype" : field;
      const membership = `${jiraField} ${operator} ${args}`;
      const nullable = field === "assignee" || field === "labels" || field === "priority";
      clauses.push(exclude && nullable ? `(${membership} OR ${jiraField} IS EMPTY)` : membership);
    }
  }
  if (!clauses.length) return undefined;
  const order = ordering === "createdAt" ? " ORDER BY created DESC" : ordering === "updatedAt" || !text ? " ORDER BY updated DESC" : "";
  return clauses.join(" AND ") + order;
}

const { slim } = issueProjection(null);
const searchFields = "summary,status,issuetype,priority,assignee,created,updated,labels,parent,description,project,duedate,resolutiondate";

export function createJiraIssueSearch({ read, configuredBoards }: { read: typeof jira; configuredBoards: () => number[] }) {
  return async (query: IssueSearchQuery, signal: AbortSignal): Promise<Issue[]> => {
    const jiraRead: typeof read = (path) => read(path, { signal });
    const boardIds = new Set(configuredBoards().map(String));
    const boards = new Set(query.filters.filter(({ field }) => field === "board").flatMap(({ values }) => values));
    const { people } = parseQuery(query.q);
    const [boardFilters, assignees] = await Promise.all([
      Promise.all([...boards].filter((id) => boardIds.has(id)).map(async (id) => {
        const board = await jiraRead<{ filter?: { id?: string | number } }>(`/rest/agile/1.0/board/${id}/configuration`);
        const filter = String(board.filter?.id ?? "");
        if (!/^\d+$/.test(filter)) throw new Error("Jira did not return a saved filter for this space.");
        return [id, filter] as const;
      })),
      Promise.all(people.map(async (person) => (await searchMentionPeople(jiraRead, person)).map(({ id }) => id))),
    ]);
    const jql = searchJql(query, new Map(boardFilters), assignees);
    if (!jql) return [];
    const params = new URLSearchParams({ jql, fields: searchFields, maxResults: "50" });
    const result = await jiraRead<{ issues: unknown[] }>(`/rest/api/3/search/jql?${params}`);
    return result.issues.map((raw) => ({ ...slim(raw), boards: [] }));
  };
}

export function jiraIssueSearchResponse(search: ReturnType<typeof createJiraIssueSearch>) {
  return async (req: Request) => {
    const query = parseIssueSearch(new URL(req.url).searchParams);
    if (!query) return Response.json({ error: "Invalid issue search." }, { status: 400 });
    try {
      return Response.json(await search(query, req.signal));
    } catch (error) {
      if (error instanceof JiraError) {
        if (error.status === 401) return Response.json({ error: error.reason, auth: true }, { status: 401 });
        if (error.status === 403 || error.status === 400) {
          return Response.json({ error: error.reason }, { status: error.status });
        }
      }
      if (error instanceof JiraTimeout) {
        return Response.json({ error: "Jira search timed out. Try again." }, { status: 503 });
      }
      return Response.json({ error: "Jira search is temporarily unavailable." }, { status: 503 });
    }
  };
}
