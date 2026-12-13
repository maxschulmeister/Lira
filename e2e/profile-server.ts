import { startServer } from "@lira/server/start";

const status = { id: "1", name: "To Do", statusCategory: { key: "new", name: "To Do" } };
const titles = new Map([["Work", "Work issue"], ["Personal", "Personal issue"]]);

// The app uses its production Jira transport. Only the remote responses are replaced.
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const project = url.hostname === "work.example.test" ? "Work"
    : url.hostname === "personal.example.test" ? "Personal" : null;
  if (!project) return new Response(null, { status: 404 });
  const method = init?.method ?? "GET";
  const path = url.pathname;
  if (path === "/_edge/tenant_info") return Response.json({});
  const expectedAuth = `Basic ${btoa(`${project.toLowerCase()}@example.test:fixture-${project.toLowerCase()}`)}`;
  if (new Headers(init?.headers).get("Authorization") !== expectedAuth) {
    return new Response(null, { status: 401 });
  }
  const board = { id: 1, name: `${project} board`, location: { projectKey: "TEST", projectId: 1, name: "Test" } };
  const issue = {
    id: "1", key: "TEST-1",
    fields: {
      summary: titles.get(project),
      labels: [],
      status,
      issuetype: { id: "1", name: "Task", hierarchyLevel: 0 },
      project: { id: "1", key: "TEST", name: "Test" },
      updated: "2026-01-01T00:00:00.000Z",
      created: "2026-01-01T00:00:00.000Z",
    },
  };
  if (path === "/rest/api/3/myself") return Response.json({ accountId: "1", displayName: project });
  if (path === "/rest/api/3/field") return Response.json([]);
  if (path === "/rest/api/3/status") return Response.json([status]);
  if (path === "/rest/agile/1.0/board") return Response.json({ values: [board], isLast: true });
  if (path === "/rest/agile/1.0/board/1") return Response.json(board);
  if (path === "/rest/agile/1.0/board/1/configuration") {
    return Response.json({ ...board, columnConfig: { columns: [{ name: status.name, statuses: [{ id: status.id }] }] } });
  }
  if (path === "/rest/agile/1.0/board/1/issue") return Response.json({ total: 1, issues: [issue] });
  if (path === "/rest/api/3/issue/TEST-1" && method === "PUT") {
    const body = JSON.parse(String(init?.body));
    titles.set(project, body.fields.summary);
    console.log(`FIXTURE_WRITE ${project}`);
    return new Response(null, { status: 204 });
  }
  if (path === "/rest/api/3/issue/TEST-1") return Response.json(issue);
  return new Response(null, { status: 404 });
}, { preconnect: globalThis.fetch.preconnect });

await startServer({ port: 0 });
process.stdin.resume();
process.stdin.once("end", () => process.exit(0));
