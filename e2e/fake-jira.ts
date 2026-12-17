/**
 * An in-memory Jira Cloud site for the e2e journeys and `bun run dev:desktop`. Lira keeps its production transport: the site
 * is loopback HTTPS with a throwaway self-signed certificate (give the server NODE_EXTRA_CA_CERTS). The same handler also
 * answers plain HTTP on `api`, so a test reads Jira back over the REST paths it would use on a real site, plus `/__fake/*`
 * to take the site off the network. Keys, names and text are made up.
 *
 * `bun e2e/fake-jira.ts <dir> [--issues N] [--writes]` runs it and prints one JSON line: `FakeJiraInfo`.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";

export type FakeJiraInfo = { site: string; api: string; caFile: string; email: string; token: string };
export type FakeJira = FakeJiraInfo & {
  /** Requests the fake had no answer for, as `METHOD path`. */
  missed: string[];
  offline(): Promise<void>;
  online(): void;
  stop(): Promise<void>;
};

const EMAIL = "e2e@example.test";
const TOKEN = "fake-jira-token";
const AUTH = `Basic ${btoa(`${EMAIL}:${TOKEN}`)}`;
const ME = { accountId: "u-1", displayName: "Riley Example", emailAddress: EMAIL, active: true, accountType: "atlassian", avatarUrls: {} };
const TEAMMATE = { accountId: "u-2", displayName: "Sam Teammate", active: true, accountType: "atlassian", avatarUrls: {} };
const PROJECT = { id: "10000", key: "E2E", name: "Example space", projectTypeKey: "software", avatarUrls: {} };
const ISSUE_TYPE = { id: "10001", name: "Task", subtask: false, hierarchyLevel: 0, iconUrl: "" };
const EPIC_TYPE = { id: "10002", name: "Epic", subtask: false, hierarchyLevel: 1, iconUrl: "" };
const STATUSES = [
  { id: "1", name: "To Do", statusCategory: { id: 2, key: "new", name: "To Do" } },
  { id: "3", name: "In Progress", statusCategory: { id: 4, key: "indeterminate", name: "In Progress" } },
  { id: "4", name: "Done", statusCategory: { id: 3, key: "done", name: "Done" } },
];
const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"].map((name, index) => ({ id: String(index + 1), name, iconUrl: "", statusColor: "#888" }));
const RANK = "customfield_10019";
const DAY = 86_400_000;
const SPRINT_FIELD = "customfield_10020";
const FIELDS = [
  { id: "summary", name: "Summary", custom: false, schema: { type: "string", system: "summary" } },
  { id: RANK, name: "Rank", custom: true, schema: { type: "any", custom: "com.pyxis.greenhopper.jira:gh-lexo-rank", customId: 10019 } },
  { id: SPRINT_FIELD, name: "Sprint", custom: true, schema: { type: "array", items: "json", custom: "com.pyxis.greenhopper.jira:gh-sprint", customId: 10020 } },
];
const LOCATION = { projectId: 10000, projectKey: PROJECT.key, projectName: PROJECT.name, displayName: PROJECT.name, name: PROJECT.name };
/** Two boards over the same space: Kanban, and Scrum with sprints. */
const BOARDS = [
  { id: 1, name: "Example board", type: "kanban", location: LOCATION },
  { id: 2, name: "Example scrum board", type: "scrum", location: LOCATION },
];

type Comment = { id: string; author: typeof ME; body: unknown; created: string; updated: string };
type Item = { field: string; fieldtype: string; from: string | null; fromString: string | null; to: string | null; toString: string | null };
type History = { id: string; author: typeof ME; created: string; items: Item[] };
type Issue = {
  id: string; key: string; summary: string; status: string; priority: string; created: string; updated: string;
  description: unknown; labels: string[]; comments: Comment[]; history: History[];
  /** Position on the board, first is ranked highest. */
  rank: number;
  sprint: number | null;
};
type Sprint = { id: number; self: string; name: string; state: "future" | "active" | "closed"; originBoardId: number; goal: string; startDate?: string; endDate?: string; completeDate?: string };

async function selfSignedCertificate(directory: string): Promise<{ cert: string; key: string }> {
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const openssl = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-keyout", key, "-out", cert,
  ], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  if (await openssl.exited !== 0) throw new Error(`openssl could not make the fake Jira's certificate:\n${await new Response(openssl.stderr).text()}`);
  return { cert, key };
}

/** `issues` tasks titled "Example task N" on one Kanban board, To Do but for the fifth (In Progress) and sixth (Done). Without `writes`, every change is refused, as a
 *  read-only token would be. */
export async function startFakeJira(directory: string, options: { issues?: number; writes?: boolean } = {}): Promise<FakeJira> {
  const { cert, key } = await selfSignedCertificate(directory);
  const writes = options.writes ?? true;
  const missed: string[] = [];
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  /** Strictly increasing times, so every edit moves `updated` past what the app last saw. */
  const now = () => new Date((clock = Math.max(clock + 1000, Date.now()))).toISOString();
  let ids = 10_000;
  const nextId = () => String(++ids);

  /** Board order, first is ranked highest. */
  const order: Issue[] = [];
  const index = new Map<string, Issue>();
  const renumber = () => order.forEach((issue, position) => (issue.rank = position));
  const make = (summary: string): Issue => {
    const at = now();
    const issue: Issue = {
      id: nextId(), key: `${PROJECT.key}-${index.size / 2 + 1}`, summary, status: "1", priority: "3", created: at, updated: at,
      description: null, labels: [], comments: [], history: [], rank: order.length, sprint: null,
    };
    index.set(issue.key, issue).set(issue.id, issue);
    return issue;
  };
  for (let n = 1; n <= (options.issues ?? 6); n++) order.push(make(`Example task ${n}`));
  // The fifth is under way and the sixth finished, so every column of the default seed holds a card.
  if (order[4]) order[4].status = "3";
  if (order[5]) order[5].status = "4";
  const sprints: Sprint[] = [
    { id: 1, self: "", name: "Sprint 1", state: "active", originBoardId: 2, goal: "", startDate: new Date(Date.now() - 3 * DAY).toISOString(), endDate: new Date(Date.now() + 11 * DAY).toISOString() },
    { id: 2, self: "", name: "Sprint 2", state: "future", originBoardId: 2, goal: "" },
  ];
  // The first two are in the active sprint; the rest wait in the backlog.
  for (const issue of order.slice(0, 2)) issue.sprint = 1;
  const sprintJson = (id: number | null) => { const found = sprints.find((s) => s.id === id); return found ? [{ ...found, boardId: found.originBoardId }] : null; };
  const moveToSprint = (keys: string[], to: number | null) => {
    for (const issue of keys.map(byKey)) {
      if (!issue || issue.sprint === to) continue;
      record(issue, [{ field: "Sprint", fieldtype: "custom", from: String(issue.sprint ?? ""), fromString: sprints.find((s) => s.id === issue.sprint)?.name ?? null, to: String(to ?? ""), toString: sprints.find((s) => s.id === to)?.name ?? null }]);
      issue.sprint = to;
    }
  };
  const byKey = (k: string) => index.get(k);

  const record = (issue: Issue, items: Item[]) => {
    issue.updated = now();
    issue.history.push({ id: nextId(), author: ME, created: issue.updated, items });
  };
  const status = (id: string) => STATUSES.find((s) => s.id === id)!;
  const priority = (id: string) => PRIORITIES.find((p) => p.id === id)!;
  const rankOf = (issue: Issue) => `0|i${String(issue.rank).padStart(7, "0")}:`;
  const fields = (issue: Issue) => ({
    summary: issue.summary,
    status: status(issue.status),
    priority: priority(issue.priority),
    issuetype: ISSUE_TYPE,
    project: PROJECT,
    assignee: null,
    reporter: ME,
    creator: ME,
    created: issue.created,
    updated: issue.updated,
    resolutiondate: null,
    statuscategorychangedate: issue.updated,
    duedate: null,
    issuelinks: [],
    labels: issue.labels,
    parent: undefined,
    description: issue.description,
    comment: { comments: issue.comments, total: issue.comments.length, maxResults: issue.comments.length, startAt: 0 },
    fixVersions: [],
    watches: { watchCount: 0, isWatching: false },
    attachment: [],
    [RANK]: rankOf(issue),
    [SPRINT_FIELD]: sprintJson(issue.sprint),
  });
  const json = (issue: Issue) => ({ id: issue.id, key: issue.key, self: `/rest/api/3/issue/${issue.id}`, fields: fields(issue) });
  /** One page of `all`, each value rendered by `render` only once it is on the page (a 100,000-issue board stays cheap). */
  const page = <T>(all: T[], params: URLSearchParams, name: string, render: (value: T) => unknown = (value) => value) => {
    const startAt = Number(params.get("startAt") ?? 0);
    const maxResults = Number(params.get("maxResults") ?? 50);
    const values = all.slice(startAt, startAt + maxResults);
    return { startAt, maxResults, total: all.length, isLast: startAt + values.length >= all.length, [name]: values.map(render) };
  };
  /** The JQL this fake understands: `key in (…)` and `issuekey = …`. Any other clause matches every issue. */
  const matching = (jql: string) => {
    const keys = /(?:key|issuekey)\s*(?:in\s*\(([^)]*)\)|=\s*"?([A-Z0-9-]+)"?)/i.exec(jql);
    const wanted = keys && (keys[1] ?? keys[2]!).split(",").map((k) => k.trim().replace(/"/g, ""));
    return order.filter((issue) => !wanted || wanted.includes(issue.key) || wanted.includes(issue.id));
  };
  const refused = () => Response.json({ errorMessages: ["You do not have permission to edit issues in this space."] }, { status: 403 });

  type Route = [method: string, path: RegExp, answer: (match: RegExpExecArray, req: Request, params: URLSearchParams) => Response | Promise<Response>];
  const routes: Route[] = [
    ["GET", /^\/rest\/api\/3\/myself$/, () => Response.json(ME)],
    ["GET", /^\/rest\/api\/3\/serverInfo$/, () => Response.json({ baseUrl: "", deploymentType: "Cloud" })],
    ["GET", /^\/rest\/api\/3\/field$/, () => Response.json(FIELDS)],
    ["GET", /^\/rest\/api\/3\/status$/, () => Response.json(STATUSES)],
    ["GET", /^\/rest\/api\/3\/priority$/, () => Response.json(PRIORITIES)],
    ["GET", /^\/rest\/api\/3\/label$/, (_, __, params) => Response.json(page([...new Set(order.flatMap((i) => i.labels))], params, "values"))],
    ["GET", /^\/rest\/api\/3\/issueLinkType$/, () => Response.json({ issueLinkTypes: [] })],
    ["GET", /^\/rest\/api\/3\/user\/(assignable\/(multiProjectSearch|search)|search|viewissue\/search)$/, () => Response.json([ME, TEAMMATE])],
    ["GET", /^\/rest\/api\/3\/user$/, (_, __, params) => Response.json([ME, TEAMMATE].find((u) => u.accountId === params.get("accountId")) ?? ME)],
    ["GET", /^\/rest\/api\/3\/project\/[^/]+\/versions$/, () => Response.json([])],
    ["GET", /^\/rest\/api\/3\/issue\/createmeta\/[^/]+\/issuetypes$/, () => Response.json({ issueTypes: [ISSUE_TYPE, EPIC_TYPE], values: [ISSUE_TYPE, EPIC_TYPE], total: 2, startAt: 0, maxResults: 50 })],
    ["GET", /^\/rest\/agile\/1\.0\/board$/, () => Response.json({ values: BOARDS, isLast: true, startAt: 0, maxResults: 50, total: BOARDS.length })],
    ["GET", /^\/rest\/agile\/1\.0\/board\/([12])$/, ([, id]) => Response.json(BOARDS[Number(id) - 1])],
    ["GET", /^\/rest\/agile\/1\.0\/board\/([12])\/configuration$/, ([, id]) => Response.json({
      ...BOARDS[Number(id) - 1], filter: { id: "10000" },
      columnConfig: { columns: STATUSES.map((s) => ({ name: s.name, statuses: [{ id: s.id }] })) },
      estimation: { type: "none" },
    })],
    ["GET", /^\/rest\/agile\/1\.0\/board\/[12]\/issue$/, (_, __, params) => Response.json(page(matching(params.get("jql") ?? ""), params, "issues", json))],
    ["GET", /^\/rest\/agile\/1\.0\/board\/[12]\/backlog$/, (_, __, params) => Response.json(page(matching(params.get("jql") ?? "").filter((i) => i.sprint === null), params, "issues", json))],
    // A Kanban board has no sprints, and Jira says so with a 400.
    ["GET", /^\/rest\/agile\/1\.0\/board\/1\/sprint$/, () => Response.json({ errorMessages: ["The board does not support sprints"] }, { status: 400 })],
    ["GET", /^\/rest\/agile\/1\.0\/board\/2\/sprint$/, (_, __, params) => {
      const states = params.get("state")?.split(",");
      return Response.json(page(sprints.filter((s) => !states || states.includes(s.state)), params, "values"));
    }],
    ["GET", /^\/rest\/agile\/1\.0\/board\/[12]\/(epic|version)$/, () => Response.json({ values: [], isLast: true, startAt: 0, maxResults: 50 })],
    ["GET", /^\/rest\/agile\/1\.0\/sprint\/(\d+)$/, ([, id]) => { const found = sprints.find((s) => s.id === Number(id)); return found ? Response.json(found) : new Response(null, { status: 404 }); }],
    ["GET", /^\/rest\/agile\/1\.0\/sprint\/(\d+)\/issue$/, ([, id], _, params) => Response.json(page(matching(params.get("jql") ?? "").filter((i) => i.sprint === Number(id)), params, "issues", json))],
    // Atlassian's notification feed: always empty here. The inbox is proven by its own tests, not by this fake.
    ["POST", /^\/gateway\/api\/graphql$/, () => Response.json({ data: { notifications: {
      notificationFeed: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      notificationGroup: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      unread: { nodes: [] },
      unseenNotificationCount: 0,
    } } })],
    ["GET", /^\/rest\/api\/3\/search\/jql$/, (_, __, params) => {
      const found = matching(params.get("jql") ?? "").map(json);
      return Response.json({ issues: found.slice(0, Number(params.get("maxResults") ?? 50)), isLast: true });
    }],
    ["POST", /^\/rest\/api\/3\/search\/jql$/, async (_, req) => {
      const body = await req.json() as { jql?: string; maxResults?: number };
      return Response.json({ issues: matching(body.jql ?? "").map(json).slice(0, body.maxResults ?? 50), isLast: true });
    }],
    ["POST", /^\/rest\/api\/3\/changelog\/bulkfetch$/, async (_, req) => {
      const body = await req.json() as { issueIdsOrKeys?: string[] };
      const wanted = (body.issueIdsOrKeys ?? []).map(byKey).filter((issue): issue is Issue => !!issue);
      return Response.json({ issueChangeLogs: wanted.map((issue) => ({ issueId: issue.id, changeHistories: issue.history })) });
    }],
    ["GET", /^\/rest\/api\/3\/issue\/([^/]+)$/, ([, k]) => { const issue = byKey(k!); return issue ? Response.json(json(issue)) : new Response(null, { status: 404 }); }],
    ["GET", /^\/rest\/api\/3\/issue\/([^/]+)\/(remotelink|watchers)$/, ([, , what]) => Response.json(what === "watchers" ? { watchers: [], watchCount: 0, isWatching: false } : [])],
    ["GET", /^\/rest\/api\/3\/issue\/([^/]+)\/changelog$/, ([, k], _, params) => { const issue = byKey(k!); return issue ? Response.json(page(issue.history, params, "values")) : new Response(null, { status: 404 }); }],
    ["GET", /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/, ([, k], _, params) => { const issue = byKey(k!); return issue ? Response.json(page(issue.comments, params, "comments")) : new Response(null, { status: 404 }); }],
    ["GET", /^\/rest\/api\/3\/issue\/([^/]+)\/comment\/([^/]+)$/, ([, k, id]) => {
      const found = byKey(k!)?.comments.find((c) => c.id === id);
      return found ? Response.json(found) : new Response(null, { status: 404 });
    }],
    ["GET", /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/, ([, k]) => {
      const issue = byKey(k!);
      if (!issue) return new Response(null, { status: 404 });
      return Response.json({ transitions: STATUSES.filter((s) => s.id !== issue.status).map((s) => ({ id: `t${s.id}`, name: s.name, to: s, isGlobal: true })) });
    }],
    ["GET", /^\/wiki\/api\/v2\/spaces$/, () => Response.json({ results: [], _links: {} })],
    ["GET", /^\/rest\/dev-status\/latest\/issue\/(summary|detail)$/, () => Response.json({ summary: {}, detail: [], errors: [] })],

    ["PUT", /^\/rest\/api\/3\/issue\/([^/]+)$/, async ([, k], req) => {
      const issue = byKey(k!);
      if (!issue) return new Response(null, { status: 404 });
      const { fields: changed = {} } = await req.json() as { fields?: Record<string, any> };
      const items: Item[] = [];
      if (typeof changed.summary === "string" && changed.summary !== issue.summary) {
        items.push({ field: "summary", fieldtype: "jira", from: null, fromString: issue.summary, to: null, toString: changed.summary });
        issue.summary = changed.summary;
      }
      // Jira takes a priority by id or by name.
      const to = PRIORITIES.find((p) => p.id === changed.priority?.id || p.name === changed.priority?.name);
      if (to && to.id !== issue.priority) {
        items.push({ field: "priority", fieldtype: "jira", from: issue.priority, fromString: priority(issue.priority).name, to: to.id, toString: to.name });
        issue.priority = to.id;
      }
      if ("description" in changed) {
        items.push({ field: "description", fieldtype: "jira", from: null, fromString: null, to: null, toString: null });
        issue.description = changed.description;
      }
      if (Array.isArray(changed.labels)) {
        items.push({ field: "labels", fieldtype: "jira", from: null, fromString: issue.labels.join(" "), to: null, toString: changed.labels.join(" ") });
        issue.labels = changed.labels;
      }
      if (items.length) record(issue, items);
      return new Response(null, { status: 204 });
    }],
    ["POST", /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/, async ([, k], req) => {
      const issue = byKey(k!);
      const { transition } = await req.json() as { transition?: { id?: string } };
      const to = STATUSES.find((s) => `t${s.id}` === transition?.id);
      if (!issue || !to) return Response.json({ errorMessages: ["Transition id is not valid."] }, { status: 400 });
      if (to.id !== issue.status) {
        record(issue, [{ field: "status", fieldtype: "jira", from: issue.status, fromString: status(issue.status).name, to: to.id, toString: to.name }]);
        issue.status = to.id;
      }
      return new Response(null, { status: 204 });
    }],
    ["POST", /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/, async ([, k], req) => {
      const issue = byKey(k!);
      if (!issue) return new Response(null, { status: 404 });
      const { body } = await req.json() as { body: unknown };
      const at = now();
      const made: Comment = { id: nextId(), author: ME, body, created: at, updated: at };
      issue.comments.push(made);
      issue.updated = at;
      return Response.json(made, { status: 201 });
    }],
    ["PUT", /^\/rest\/api\/3\/issue\/([^/]+)\/comment\/([^/]+)$/, async ([, k, id], req) => {
      const issue = byKey(k!);
      const found = issue?.comments.find((c) => c.id === id);
      if (!issue || !found) return new Response(null, { status: 404 });
      found.body = (await req.json() as { body: unknown }).body;
      found.updated = issue.updated = now();
      return Response.json(found);
    }],
    ["DELETE", /^\/rest\/api\/3\/issue\/([^/]+)\/comment\/([^/]+)$/, ([, k, id]) => {
      const issue = byKey(k!);
      if (!issue?.comments.some((c) => c.id === id)) return new Response(null, { status: 404 });
      issue.comments = issue.comments.filter((c) => c.id !== id);
      issue.updated = now();
      return new Response(null, { status: 204 });
    }],
    ["PUT", /^\/rest\/agile\/1\.0\/issue\/rank$/, async (_, req) => {
      const body = await req.json() as { issues: string[]; rankBeforeIssue?: string; rankAfterIssue?: string };
      const moving = body.issues.map(byKey).filter((issue): issue is Issue => !!issue);
      const anchor = byKey(body.rankBeforeIssue ?? body.rankAfterIssue ?? "");
      if (!anchor || moving.length !== body.issues.length) return new Response(null, { status: 400 });
      for (const issue of moving) order.splice(order.indexOf(issue), 1);
      order.splice(order.indexOf(anchor) + (body.rankAfterIssue ? 1 : 0), 0, ...moving);
      renumber();
      for (const issue of moving) record(issue, [{ field: "Rank", fieldtype: "custom", from: null, fromString: null, to: null, toString: "Ranked higher" }]);
      return new Response(null, { status: 204 });
    }],
    ["POST", /^\/rest\/agile\/1\.0\/sprint\/(\d+)\/issue$/, async ([, id], req) => {
      if (!sprints.some((s) => s.id === Number(id))) return new Response(null, { status: 404 });
      moveToSprint((await req.json() as { issues: string[] }).issues, Number(id));
      return new Response(null, { status: 204 });
    }],
    ["POST", /^\/rest\/agile\/1\.0\/backlog\/issue$/, async (_, req) => {
      moveToSprint((await req.json() as { issues: string[] }).issues, null);
      return new Response(null, { status: 204 });
    }],
    ["POST", /^\/rest\/agile\/1\.0\/sprint\/(\d+)$/, async ([, id], req) => {
      const found = sprints.find((s) => s.id === Number(id));
      if (!found) return new Response(null, { status: 404 });
      const change = await req.json() as Partial<Sprint>;
      if (change.state === "closed") found.completeDate = now();
      Object.assign(found, change);
      return Response.json(found);
    }],
    ["POST", /^\/rest\/api\/3\/issue$/, async (_, req) => {
      const { fields: given = {} } = await req.json() as { fields?: Record<string, any> };
      if (typeof given.summary !== "string" || !given.summary.trim()) return Response.json({ errors: { summary: "You must specify a summary of the issue." } }, { status: 400 });
      const issue = make(given.summary);
      const chosen = PRIORITIES.find((p) => p.id === given.priority?.id || p.name === given.priority?.name);
      if (chosen) issue.priority = chosen.id;
      if (given.description) issue.description = given.description;
      if (Array.isArray(given.labels)) issue.labels = given.labels;
      order.unshift(issue);
      renumber();
      return Response.json({ id: issue.id, key: issue.key, self: `/rest/api/3/issue/${issue.id}` }, { status: 201 });
    }],
  ];

  async function answer(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/_edge/tenant_info") return Response.json({ cloudId: "fake-cloud" });
    if (req.headers.get("Authorization") !== AUTH) return new Response(null, { status: 401 });
    for (const [method, path, respond] of routes) {
      const match = req.method === method ? path.exec(url.pathname) : null;
      if (!match) continue;
      if (method !== "GET" && !(method === "POST" && /search\/jql|bulkfetch|graphql/.test(url.pathname)) && !writes) return refused();
      return respond(match, req, url.searchParams);
    }
    missed.push(`${req.method} ${url.pathname}`);
    return new Response(null, { status: 404 });
  }

  const serveSite = (port: number) => Bun.serve({ hostname: "127.0.0.1", port, tls: { cert: Bun.file(cert), key: Bun.file(key) }, fetch: answer });
  let site: ReturnType<typeof serveSite> | undefined = serveSite(0);
  const sitePort = Number(site.port);
  const offline = async () => {
    await site?.stop(true);
    site = undefined;
  };
  const online = () => {
    site ??= serveSite(sitePort);
  };
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/__fake/offline") return (await offline(), new Response(null, { status: 204 }));
      if (pathname === "/__fake/online") return (online(), new Response(null, { status: 204 }));
      if (pathname === "/__fake/missed") return Response.json(missed);
      return answer(req);
    },
  });

  return {
    site: `https://127.0.0.1:${sitePort}`,
    api: `http://127.0.0.1:${api.port}`,
    caFile: cert,
    email: EMAIL,
    token: TOKEN,
    missed,
    offline,
    online,
    stop: async () => {
      await offline();
      await api.stop(true);
    },
  };
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { issues: { type: "string" }, writes: { type: "boolean" } } });
  const [directory] = positionals;
  if (!directory) throw new Error("usage: bun e2e/fake-jira.ts <dir> [--issues N] [--writes]");
  const jira = await startFakeJira(directory, { issues: values.issues ? Number(values.issues) : undefined, writes: values.writes ?? true });
  const { site, api, caFile, email, token } = jira;
  console.log(JSON.stringify({ site, api, caFile, email, token } satisfies FakeJiraInfo));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void jira.stop().then(() => process.exit(0)));
}
