import type { BunRequest } from "bun";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { issueStore } from "./issue-store";
import { propertyFeed } from "./property-feed";
import { completeUploadedAttachment, createRuntimeRoutes, type RuntimeRoutesDeps } from "./runtime-routes";
import { ISSUE_BATCH_SIZE, ISSUE_STREAM_TYPE, type IssueBootFrame } from "@localboard/shared/issue-boot";
import type { Board } from "@localboard/shared/issue-model";

class FakeNoAnswer extends Error {}

function localRequest<T extends string = string>(
  path: string,
  init: RequestInit = {},
  params: Record<string, string> = {},
): BunRequest<T> {
  const req = new Request(`http://127.0.0.1:3002${path}`, {
    headers: { "X-Localboard-Write-Id": crypto.randomUUID(), host: "127.0.0.1:3002", origin: "http://127.0.0.1:3002", ...(init.headers as Record<string, string>) },
    ...init,
  });
  return Object.assign(req, { params }) as unknown as BunRequest<T>;
}

function crossOriginRequest<T extends string = string>(
  path: string,
  method = "GET",
  params: Record<string, string> = {},
): BunRequest<T> {
  const req = new Request(`http://127.0.0.1:3002${path}`, {
    method,
    headers: { host: "127.0.0.1:3002", origin: "https://evil.example" },
  });
  return Object.assign(req, { params }) as unknown as BunRequest<T>;
}

function makeDeps(overrides: Partial<RuntimeRoutesDeps<string>> = {}): RuntimeRoutesDeps<string> {
  return {
    writeDb: new Database(":memory:"),
    writeScope: "fixture",
    index: "index.html",
    site: () => "https://team.atlassian.net",
    canWrite: () => true,
    disableTimeout: () => {},
    availableBoards: async () => ({ boards: [], partial: false }),
    searchMentionPeople: async () => [],
    fetchPreview: async () => null,
    remoteImage: async () => new Response(null, { status: 204 }),
    tripLog: async () => new Response(null, { status: 204 }),
    views: { handle: () => Response.json([]) },
    boards: {
      list: () => [],
      add: async (board) => ({ id: Number(board) || 1, message: "Added." }),
      remove: async () => {},
      has: (id) => id === 1,
    },
    events: { watch: () => () => {} },
    clientInfo: async () => ({
      site: "https://team.atlassian.net",
      user: { id: "u-1", name: "Alex" },
      namespace: "https://team.atlassian.net/u-1",
    }),
    syncHealth: () => ({ errors: [], syncing: [] }),
    inbox: {
      keptFirstPage: () => undefined,
      feed: async () => ({ items: [], unseen: 0, unread: [], more: false }),
      firstPage: async () => ({ items: [], unseen: 0, unread: [], more: false }),
      group: async () => ({ notes: [], more: false }),
      writing: (run) => run(),
      mark: async () => {},
      readAll: async () => [],
      clearUnseen: async () => {},
      isNoAnswer: (e) => e instanceof FakeNoAnswer,
    },
    issues: {
      list: () => ({ body: "[]", revision: 1 }),
      searchText: () => ({}),
      search: async () => [],
      detail: async () => '{"key":"TEST-1","fields":{}}',
      pullRequests: async () => [],
      history: async () => "[]",
      properties: () => ({
        kind: "snapshot",
        revision: 1,
        entries: {},
        progress: { total: 0, pending: 0, completed: 0, errors: 0 },
        sync: { errors: [], syncing: [] },
      }),
      options: async () => ({ priorities: [], users: [], labels: [], versions: {}, types: {} }),
      applyOps: async () => ({}),
      uploadAttachment: async () => ({
        id: "10",
        found: false,
        issueId: "1001",
        attachment: { id: "10", filename: "shot.png", mimeType: "image/png", size: 12 },
      }),
      uploadFailure: () => ({ error: "Jira didn't answer.", retry: true }),
      readIssueAttachments: async () => ({ id: "1001", fields: { attachment: [] } }),
      uploadRecord: () => undefined,
      media: {
        identify: async () => "media-uuid-1",
        resolve: async () => undefined,
        content: async () => new Response("ok"),
      },
    },
    avatar: async () => new Response("avatar"),
    favicon: async () => new Response("favicon"),
    smartLinkDetails: async () => null,
    ...overrides,
  };
}

async function completed(routes: ReturnType<typeof createRuntimeRoutes>, response: Response) {
  if (response.status !== 202) return response;
  const id = response.headers.get("X-Localboard-Write")!;
  for (let n = 0; n < 100; n++) {
    const result = await routes["/api/writes/:id"](localRequest(`/api/writes/${id}`, {}, { id }));
    if (result.status !== 202) return result;
    await Bun.sleep(2);
  }
  throw new Error("Write did not complete");
}

describe("createRuntimeRoutes", () => {
  test("boot rows omit text and the search-text endpoint serves only visible nonempty pairs", async () => {
    using db = new Database(":memory:");
    const store = issueStore(db);
    store.put({ key: "TEST-1", slim: { key: "TEST-1", description: "Description only" }, full: {} });
    store.put({ key: "TEST-2", slim: { key: "TEST-2", commentText: "Comment only" }, full: {} });
    store.put({ key: "TEST-3", slim: { key: "TEST-3", description: "", commentText: "" }, full: {} });
    store.put({ key: "TEST-4", slim: { key: "TEST-4", description: "Hidden", commentText: "Hidden too" }, full: {} });
    store.see("TEST-1", 1, 1);
    store.see("TEST-4", 2, 1);
    const boards = () => [1];
    const feed = propertyFeed({
      store, read: (run) => db.transaction(run)(), boards, pending: () => 0,
      sync: () => ({ errors: [], syncing: [] }),
    });
    const deps = makeDeps();
    const routes = createRuntimeRoutes({
      ...deps, issues: { ...deps.issues, list: feed.issues, searchText: (key) => store.searchText(boards(), key) },
    });
    const boot = await routes["/api/issues"](localRequest("/api/issues"));
    expect(await boot.json()).toEqual([
      { key: "TEST-1", boards: [1], links: [] },
      { key: "TEST-2", boards: [], links: [] },
      { key: "TEST-3", boards: [], links: [] },
    ]);
    const text = await routes["/api/search-text"].GET(localRequest("/api/search-text"));
    expect(await text.json()).toEqual({
      "TEST-1": ["Description only", ""],
      "TEST-2": ["", "Comment only"],
    });
    for (const [key, expected] of [
      ["TEST-1", { "TEST-1": ["Description only", ""] }],
      ["TEST-2", { "TEST-2": ["", "Comment only"] }],
      ["TEST-3", {}],
      ["TEST-4", {}],
      ["missing", {}],
      ["", {}],
      ["' OR 1=1 --", {}],
    ] as const) {
      const path = `/api/search-text?key=${encodeURIComponent(key)}`;
      const response = await routes["/api/search-text"].GET(localRequest(path));
      expect(await response.json()).toEqual(expected);
    }
  });

  test("the issues array carries the revision of its enriched rows for the first incremental poll", async () => {
    using db = new Database(":memory:");
    const store = issueStore(db);
    store.put({ key: "TEST-1", slim: { key: "TEST-1", updated: "1" }, full: {} });
    db.run("INSERT INTO issue_properties VALUES ('TEST-1', '1', 1, '{\"watchers\":[]}')");
    const feed = propertyFeed({
      store, read: (run) => db.transaction(run)(), boards: () => [1], pending: () => 0,
      sync: () => ({ errors: [], syncing: [] }),
    });
    const deps = makeDeps();
    const routes = createRuntimeRoutes({ ...deps, issues: { ...deps.issues, list: feed.issues, properties: feed.poll } });
    const list = await routes["/api/issues"](localRequest("/api/issues"));
    const revision = list.headers.get("X-Mirror-Revision");
    expect(revision).toBe(String(store.revision().revision));
    expect(await list.json()).toEqual([{ key: "TEST-1", updated: "1", boards: [], watchers: [], links: [] }]);
    const poll = await routes["/api/properties"](localRequest(`/api/properties?after=${revision}`));
    expect(await poll.json()).toMatchObject({ kind: "unchanged", revision: Number(revision) });
    const snapshot = await routes["/api/properties"](localRequest("/api/properties"));
    expect(await snapshot.json()).toMatchObject({ kind: "snapshot", entries: { "TEST-1": { watchers: [] } } });
  });

  test("streams visible columns and saved-edit rows first, with every batch at the same revision", async () => {
    using db = new Database(":memory:");
    const store = issueStore(db);
    const board: Board = {
      id: 1, name: "Primary", columns: [
        { name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
        { name: "Doing", statuses: [{ id: "doing", name: "Doing", category: "indeterminate" }] },
        { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] },
      ],
    };
    const put = (key: string, status: string, board: number) => {
      store.put({ key, full: {}, slim: { key, status, summary: key, updated: "1", description: "Deferred" } });
      store.see(key, board, 1);
    };
    put("TEST-VISIBLE", "todo", 1);
    put("TEST-HIDDEN", "doing", 1);
    put("TEST-DONE", "done", 1);
    put("TEST-EDIT", "todo", 2);
    for (let i = 0; i < ISSUE_BATCH_SIZE; i++) put(`OTHER-${i}`, "todo", 2);
    const hits: boolean[] = [];
    const feed = propertyFeed({
      store, read: (run) => db.transaction(run)(), boards: () => [1, 2], pending: () => 0,
      sync: () => ({ errors: [], syncing: [] }), onBootCache: (hit) => hits.push(hit),
    });
    const deps = makeDeps();
    const routes = createRuntimeRoutes({
      ...deps, boards: { ...deps.boards, list: () => [board] },
      issues: { ...deps.issues, list: feed.issues, stream: feed.streamIssues, properties: feed.poll },
    });
    const path = "/api/issues?stream=1&board=1&scope=active&hide=Doing&key=TEST-EDIT";
    const response = await routes["/api/issues"](localRequest(path));
    const revision = response.headers.get("X-Mirror-Revision");
    expect(response.headers.get("Content-Type")).toBe(ISSUE_STREAM_TYPE);
    if (!response.body) throw new Error("No issue stream");
    const stream = response.body.getReader();
    const decoder = new TextDecoder();
    const first: IssueBootFrame = JSON.parse(decoder.decode((await stream.read()).value));
    expect(first).toMatchObject({ kind: "initial", total: ISSUE_BATCH_SIZE + 4 });
    expect(first.issues.map((issue) => issue.key)).toEqual(["TEST-VISIBLE", "TEST-EDIT"]);
    expect(first.issues.every((issue) => !("description" in issue))).toBe(true);
    const warm = await routes["/api/issues"](localRequest(path));
    await warm.body?.cancel();
    expect(hits).toEqual([false, true]);

    store.replaceSlim("TEST-HIDDEN", { key: "TEST-HIDDEN", status: "todo", summary: "Newer", updated: "2" });
    store.remove("TEST-DONE");
    const remainder: IssueBootFrame[] = [];
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      remainder.push(JSON.parse(decoder.decode(value)));
    }
    expect(remainder.map((frame) => [frame.kind, frame.issues.length])).toEqual([
      ["batch", ISSUE_BATCH_SIZE], ["batch", 2],
    ]);
    expect(remainder[0]?.issues.slice(0, 2)).toMatchObject([
      { key: "TEST-HIDDEN", status: "doing", summary: "TEST-HIDDEN" },
      { key: "TEST-DONE", status: "done" },
    ]);
    const poll = await routes["/api/properties"](localRequest(`/api/properties?after=${revision}`));
    expect(await poll.json()).toMatchObject({
      kind: "delta", entries: { "TEST-HIDDEN": { summary: "Newer" } }, removed: ["TEST-DONE"],
    });
    const legacy = await routes["/api/issues"](localRequest("/api/issues"));
    expect(await legacy.json()).toHaveLength(ISSUE_BATCH_SIZE + 3);
    expect(hits).toEqual([false, true, false]);
  });

  test("every /api/* runtime route enforces local-only access", async () => {
    const routes = createRuntimeRoutes(makeDeps());
    const checks: [string, Promise<Response>][] = [
      ["GET /api/views", Promise.resolve(routes["/api/views"](crossOriginRequest("/api/views")))],
      ["GET /api/views/:id", Promise.resolve(routes["/api/views/:id"](crossOriginRequest("/api/views/v1", "GET", { id: "v1" })))],
      ["GET /api/boards", Promise.resolve(routes["/api/boards"].GET(crossOriginRequest("/api/boards")))],
      ["POST /api/boards", Promise.resolve(routes["/api/boards"].POST(crossOriginRequest("/api/boards", "POST")))],
      ["GET /api/boards/available", Promise.resolve(routes["/api/boards/available"].GET(crossOriginRequest("/api/boards/available")))],
      ["DELETE /api/boards/:id", Promise.resolve(routes["/api/boards/:id"].DELETE(crossOriginRequest("/api/boards/2", "DELETE", { id: "2" })))],
      ["GET /api/events", Promise.resolve(routes["/api/events"](crossOriginRequest("/api/events")))],
      ["GET /api/client", Promise.resolve(routes["/api/client"](crossOriginRequest("/api/client")))],
      ["GET /api/sync", Promise.resolve(routes["/api/sync"](crossOriginRequest("/api/sync")))],
      ["GET /api/inbox", Promise.resolve(routes["/api/inbox"].GET(crossOriginRequest("/api/inbox")))],
      ["POST /api/inbox", Promise.resolve(routes["/api/inbox"].POST(crossOriginRequest("/api/inbox", "POST")))],
      ["GET /api/inbox/group", Promise.resolve(routes["/api/inbox/group"](crossOriginRequest("/api/inbox/group?id=ari:cloud:1")))],
      ["GET /api/properties", Promise.resolve(routes["/api/properties"](crossOriginRequest("/api/properties")))],
      ["GET /api/options", Promise.resolve(routes["/api/options"](crossOriginRequest("/api/options")))],
      ["GET /api/users", Promise.resolve(routes["/api/users"](crossOriginRequest("/api/users")))],
      ["POST /api/trips", Promise.resolve(routes["/api/trips"].POST(crossOriginRequest("/api/trips", "POST")))],
      ["GET /api/remote-image", Promise.resolve(routes["/api/remote-image"](crossOriginRequest("/api/remote-image")))],
      ["GET /api/search", Promise.resolve(routes["/api/search"].GET(crossOriginRequest("/api/search?q=test")))],
      ["GET /api/issues", Promise.resolve(routes["/api/issues"](crossOriginRequest("/api/issues")))],
      ["GET /api/search-text", Promise.resolve(routes["/api/search-text"].GET(crossOriginRequest("/api/search-text")))],
      ["GET /api/avatar", Promise.resolve(routes["/api/avatar"].GET(crossOriginRequest("/api/avatar")))],
      ["GET /api/favicon", Promise.resolve(routes["/api/favicon"].GET(crossOriginRequest("/api/favicon")))],
      ["GET /api/smart-link", Promise.resolve(routes["/api/smart-link"](crossOriginRequest("/api/smart-link")))],
      ["GET /api/link-preview", Promise.resolve(routes["/api/link-preview"](crossOriginRequest("/api/link-preview")))],
      ["GET /api/issues/:key", Promise.resolve(routes["/api/issues/:key"](crossOriginRequest("/api/issues/TEST-1", "GET", { key: "TEST-1" })))],
      ["GET /api/issues/:key/pull-requests", Promise.resolve(routes["/api/issues/:key/pull-requests"](crossOriginRequest("/api/issues/TEST-1/pull-requests", "GET", { key: "TEST-1" })))],
      ["GET /api/issues/:key/history", Promise.resolve(routes["/api/issues/:key/history"](crossOriginRequest("/api/issues/TEST-1/history", "GET", { key: "TEST-1" })))],
      ["POST /api/issues/:key/ops", Promise.resolve(routes["/api/issues/:key/ops"].POST(crossOriginRequest("/api/issues/TEST-1/ops", "POST", { key: "TEST-1" })))],
      ["POST /api/issues/:key/attachments", Promise.resolve(routes["/api/issues/:key/attachments"].POST(crossOriginRequest("/api/issues/TEST-1/attachments", "POST", { key: "TEST-1" })))],
      ["GET /api/uploads/:client", Promise.resolve(routes["/api/uploads/:client"](crossOriginRequest("/api/uploads/c1", "GET", { client: "c1" })))],
      ["GET /api/issues/:key/media/:mediaId", Promise.resolve(routes["/api/issues/:key/media/:mediaId"](crossOriginRequest("/api/issues/TEST-1/media/m1", "GET", { key: "TEST-1", mediaId: "m1" })))],
      ["GET /api/issues/:key/attachments/:id", Promise.resolve(routes["/api/issues/:key/attachments/:id"](crossOriginRequest("/api/issues/TEST-1/attachments/10", "GET", { key: "TEST-1", id: "10" })))],
    ];

    const failures = (await Promise.all(checks.map(async ([name, pending]) => [name, (await pending).status] as const))).filter(
      ([, status]) => status !== 403,
    );
    expect(failures).toEqual([]);
  });

  test("write endpoints return 403 without invoking domain writes when canWrite is false", async () => {
    let called = 0;
    const base = makeDeps({ canWrite: () => false });
    const routes = createRuntimeRoutes({
      ...base,
      inbox: {
        ...base.inbox,
        clearUnseen: async () => {
          called++;
        },
      },
      issues: {
        ...base.issues,
        applyOps: async () => {
          called++;
          return {};
        },
        uploadAttachment: async () => {
          called++;
          throw new Error("should not run");
        },
      },
    });

    const inboxRes = await routes["/api/inbox"].POST(
      localRequest("/api/inbox", { method: "POST", body: JSON.stringify({ action: "seen" }) }),
    );
    const opsRes = await routes["/api/issues/:key/ops"].POST(
      localRequest("/api/issues/TEST-1/ops", { method: "POST", body: JSON.stringify({ ops: [] }) }, { key: "TEST-1" }),
    );
    const uploadRes = await routes["/api/issues/:key/attachments"].POST(
      localRequest("/api/issues/TEST-1/attachments", { method: "POST" }, { key: "TEST-1" }),
    );

    for (const res of [inboxRes, opsRes, uploadRes]) {
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Jira writes are disabled for this site." });
    }
    expect(called).toBe(0);
  });

  test("classifies write responses across ops, inbox marks, and uploads", async () => {
    const marked: { groups: string[]; read: boolean }[] = [];
    const base = makeDeps();
    let opsResult: { error?: string; retry?: boolean } = { error: "Conflict" };
    let inboxError: Error | undefined;
    const routes = createRuntimeRoutes({
      ...base,
      inbox: {
        ...base.inbox,
        mark: async (groups, read) => {
          if (inboxError) throw inboxError;
          marked.push({ groups, read });
        },
        readAll: async (except) => except.map((h) => `changed:${h}`),
      },
      issues: {
        ...base.issues,
        applyOps: async () => opsResult,
      },
    });

    // Invalid ops JSON & non-array ops → 400.
    expect(
      (
        await routes["/api/issues/:key/ops"].POST(
          localRequest("/api/issues/TEST-1/ops", { method: "POST", body: "{" }, { key: "TEST-1" }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await routes["/api/issues/:key/ops"].POST(
          localRequest("/api/issues/TEST-1/ops", { method: "POST", body: JSON.stringify({ ops: "bad" }) }, { key: "TEST-1" }),
        )
      ).status,
    ).toBe(400);

    // Ops refusal → 422; ambiguous retry → 503.
    const refused = await routes["/api/issues/:key/ops"].POST(
      localRequest("/api/issues/TEST-1/ops", { method: "POST", body: JSON.stringify({ ops: [] }) }, { key: "TEST-1" }),
    );
    expect(refused.status).toBe(422);

    opsResult = { error: "Jira didn't answer.", retry: true };
    const retried = await routes["/api/issues/:key/ops"].POST(
      localRequest("/api/issues/TEST-1/ops", { method: "POST", body: JSON.stringify({ ops: [] }) }, { key: "TEST-1" }),
    );
    expect(retried.status).toBe(503);

    // Inbox mark caps groups at 50 and classifies NoAnswer → 503 retry vs other errors → 502.
    const many = Array.from({ length: 60 }, (_, i) => `g-${i}`);
    const markOk = await routes["/api/inbox"].POST(
      localRequest("/api/inbox", { method: "POST", body: JSON.stringify({ action: "read", groups: many }) }),
    );
    expect(markOk.status).toBe(200);
    expect(marked[0]?.groups).toHaveLength(50);

    const readAll = await routes["/api/inbox"].POST(
      localRequest("/api/inbox", { method: "POST", body: JSON.stringify({ action: "read-all", except: ["h1", 9] }) }),
    );
    expect(readAll.status).toBe(200);
    expect(await readAll.json()).toEqual({ ok: true, groups: ["changed:h1"] });

    inboxError = new FakeNoAnswer("timeout");
    const inboxRetry = await routes["/api/inbox"].POST(
      localRequest("/api/inbox", { method: "POST", body: JSON.stringify({ action: "unread", groups: ["g-1"] }) }),
    );
    expect(inboxRetry.status).toBe(503);
    expect(await inboxRetry.json()).toEqual({ error: "Jira didn't answer.", retry: true });

    inboxError = new Error("500 from gateway");
    const inboxBadGateway = await routes["/api/inbox"].POST(
      localRequest("/api/inbox", { method: "POST", body: JSON.stringify({ action: "unread", groups: ["g-1"] }) }),
    );
    expect(inboxBadGateway.status).toBe(502);
  });

  test("completeUploadedAttachment skips extra Jira reads when upload returned metadata and falls back on replay", async () => {
    let issueReads = 0;
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });

    const direct = await completeUploadedAttachment({
      key: "TEST-1",
      file,
      made: {
        id: "10",
        found: false,
        issueId: "1001",
        attachment: { id: "10", filename: "notes.txt", mimeType: "text/plain", size: 5 },
      },
      identify: async () => "media-1",
      readIssueAttachments: async () => {
        issueReads++;
        return { id: "1001", fields: { attachment: [] } };
      },
    });
    expect(issueReads).toBe(0);
    expect(direct).toEqual({
      attachment: {
        id: "10",
        name: "notes.txt",
        type: "text/plain",
        size: 5,
        url: "/api/issues/TEST-1/attachments/10",
        mediaId: "media-1",
      },
      collection: "jira-1001",
    });

    // Replay without attachment metadata reads the issue and preserves `found: true`.
    const replay = await completeUploadedAttachment({
      key: "TEST-1",
      file,
      made: { id: "11", found: true },
      identify: async () => "media-2",
      readIssueAttachments: async () => {
        issueReads++;
        return {
          id: "1001",
          fields: {
            attachment: [{ id: 11, filename: "server-name.txt", mimeType: "text/plain", size: 5 }],
          },
        };
      },
    });
    expect(issueReads).toBe(1);
    expect(replay).toEqual({
      attachment: {
        id: "11",
        name: "server-name.txt",
        type: "text/plain",
        size: 5,
        url: "/api/issues/TEST-1/attachments/11",
        mediaId: "media-2",
        found: true,
      },
      collection: "jira-1001",
    });

    await expect(
      completeUploadedAttachment({
        key: "TEST-1",
        file,
        made: { id: "12", found: false },
        identify: async () => "media-3",
        readIssueAttachments: async () => ({}),
      }),
    ).rejects.toThrow("Jira did not return an issue ID for TEST-1.");
  });

  test("attachment upload route validates file input, forwards client id, and classifies failures", async () => {
    const seenClients: (string | undefined)[] = [];
    let failWith: { error: string; retry?: true } | undefined;
    let missingIssueId = false;
    const base = makeDeps();
    const routes = createRuntimeRoutes({
      ...base,
      issues: {
        ...base.issues,
        uploadAttachment: async (_key, file, client) => {
          seenClients.push(client);
          if (failWith) throw new Error(failWith.error);
          if (missingIssueId) return { id: "12", found: false };
          return {
            id: "10",
            found: false,
            issueId: "1001",
            attachment: { id: "10", filename: file.name, mimeType: file.type, size: file.size },
          };
        },
        readIssueAttachments: async () => ({}),
        uploadFailure: () => failWith ?? { error: "Jira didn't answer.", retry: true },
      },
    });

    // Missing file → 400.
    const noFile = await routes["/api/issues/:key/attachments"].POST(
      localRequest("/api/issues/TEST-1/attachments", { method: "POST", body: new FormData() }, { key: "TEST-1" }),
    );
    expect(noFile.status).toBe(400);
    expect(await noFile.json()).toEqual({ error: "Choose a file." });

    // Valid FormData forwards client id and returns assembled payload.
    const form = new FormData();
    form.append("file", new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" }));
    form.append("client", "client-123");
    const accepted = await routes["/api/issues/:key/attachments"].POST(
      localRequest("/api/issues/TEST-1/attachments", { method: "POST", body: form }, { key: "TEST-1" }),
    );
    expect(accepted.status).toBe(202);
    const ok = await completed(routes, accepted);
    expect(ok.status).toBe(200);
    expect(seenClients).toEqual(["client-123"]);
    expect(await ok.json()).toEqual({
      attachment: {
        id: "10",
        name: "clip.png",
        type: "image/png",
        size: 3,
        url: "/api/issues/TEST-1/attachments/10",
        mediaId: "media-uuid-1",
      },
      collection: "jira-1001",
    });

    // Missing issue ID on fallback read falls through to uploadFailure → 503 retry.
    missingIssueId = true;
    const missingForm = new FormData();
    missingForm.append("file", new File(["abc"], "clip.txt", { type: "text/plain" }));
    const retryMissingId = await routes["/api/issues/:key/attachments"].POST(
      localRequest("/api/issues/TEST-1/attachments", { method: "POST", body: missingForm }, { key: "TEST-1" }),
    );
    expect(retryMissingId.status).toBe(202);

    // Refused upload → 422.
    missingIssueId = false;
    failWith = { error: "File is too large." };
    const refusedForm = new FormData();
    refusedForm.append("file", new File(["abc"], "clip.txt", { type: "text/plain" }));
    const refused = await routes["/api/issues/:key/attachments"].POST(
      localRequest("/api/issues/TEST-2/attachments", { method: "POST", body: refusedForm }, { key: "TEST-2" }),
    );
    const refusal = await completed(routes, refused);
    expect(refusal.status).toBe(422);
    expect(await refusal.json()).toEqual({ error: "File is too large." });
  });

  test("handles SSE events, upload ledger lookup, media method guard, and inbox kept 204", async () => {
    let disabled = false;
    let stopped = false;
    let sendEvent: ((kind?: "changed" | "inbox" | "boards" | "views") => void) | undefined;
    const base = makeDeps({
      disableTimeout: () => {
        disabled = true;
      },
      events: {
        watch: (client) => {
          sendEvent = client.send;
          return () => {
            stopped = true;
          };
        },
      },
      issues: {
        ...makeDeps().issues,
        uploadRecord: (client) =>
          client === "pending" ? { key: null } : client === "done" ? { key: "42", found: true } : undefined,
        media: {
          ...makeDeps().issues.media,
          resolve: async (_key, id) => (id === "m1" ? { id: "42", url: "/api/issues/TEST-1/attachments/42" } : undefined),
        },
      },
    });
    const routes = createRuntimeRoutes(base);

    // SSE stream disables timeout, writes open + hello version + event frames, and unregisters on cancel.
    const sse = await routes["/api/events"](localRequest("/api/events?issue=TEST-1"));
    expect(disabled).toBe(true);
    expect(sse.headers.get("Content-Type")).toBe("text/event-stream");
    const reader = sse.body!.getReader();
    const decode = new TextDecoder();
    expect(decode.decode((await reader.read()).value)).toBe(": open\n\nevent: hello\ndata: 0\n\n");
    sendEvent?.("boards");
    expect(decode.decode((await reader.read()).value)).toBe("data: boards\n\n");
    await reader.cancel();
    expect(stopped).toBe(true);

    // Hidden tabs stay connected for inbox notifications with active: false and without pinning an open issue.
    let watchedHidden: { issue?: string; active?: boolean } | undefined;
    const hiddenRoutes = createRuntimeRoutes({
      ...base,
      inbox: { ...base.inbox, version: () => 7 },
      events: {
        watch: (client) => {
          watchedHidden = { issue: client.issue, active: client.active };
          return () => {};
        },
      },
    });
    const hiddenSse = await hiddenRoutes["/api/events"](localRequest("/api/events?hidden=1&issue=TEST-1"));
    const hiddenReader = hiddenSse.body!.getReader();
    expect(decode.decode((await hiddenReader.read()).value)).toBe(": open\n\nevent: hello\ndata: 7\n\n");
    expect(watchedHidden).toEqual({ issue: undefined, active: false });
    await hiddenReader.cancel();

    // The one stream a browser's tabs share names every issue its visible tabs show (web `event-stream.ts`).
    let watchedShared: { issue?: string; issues?: string[]; active?: boolean } | undefined;
    const sharedRoutes = createRuntimeRoutes({
      ...base,
      events: {
        watch: (client) => {
          watchedShared = client;
          return () => {};
        },
      },
    });
    const sharedSse = await sharedRoutes["/api/events"](localRequest("/api/events?issues=TEST-1,TEST-2"));
    await sharedSse.body!.getReader().read();
    expect(watchedShared).toMatchObject({ issue: "TEST-1", issues: ["TEST-1", "TEST-2"], active: true });

    // Client request abort also unregisters the SSE watcher.
    stopped = false;
    const abort = new AbortController();
    const abortedSse = await routes["/api/events"](localRequest("/api/events", { signal: abort.signal }));
    const abortedReader = abortedSse.body!.getReader();
    await abortedReader.read();
    abort.abort();
    expect(stopped).toBe(true);
    await abortedReader.cancel();

    // Upload ledger responses: 404, pending, found.
    expect((await routes["/api/uploads/:client"](localRequest("/api/uploads/missing", {}, { client: "missing" }))).status).toBe(404);
    expect(await (await routes["/api/uploads/:client"](localRequest("/api/uploads/pending", {}, { client: "pending" }))).json()).toEqual({ pending: true });
    expect(await (await routes["/api/uploads/:client"](localRequest("/api/uploads/done", {}, { client: "done" }))).json()).toEqual({ id: "42", found: true });

    // Inbox kept 204 and inbox group ARI validation.
    expect((await routes["/api/inbox"].GET(localRequest("/api/inbox?kept=1"))).status).toBe(204);
    expect((await routes["/api/inbox/group"](localRequest("/api/inbox/group?id=bad"))).status).toBe(400);

    // Media route enforces GET and Cache-Control.
    const badMethod = await routes["/api/issues/:key/media/:mediaId"](
      localRequest("/api/issues/TEST-1/media/m1", { method: "POST" }, { key: "TEST-1", mediaId: "m1" }),
    );
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("Allow")).toBe("GET");
    const resolved = await routes["/api/issues/:key/media/:mediaId"](
      localRequest("/api/issues/TEST-1/media/m1", {}, { key: "TEST-1", mediaId: "m1" }),
    );
    expect(resolved.status).toBe(200);
    expect(resolved.headers.get("Cache-Control")).toBe("private, no-store");
  });
});

test("journal APIs reject foreign origins, malformed operations and conflicting reuse of a receipt", async () => {
  const routes = createRuntimeRoutes(makeDeps());
  const submit = (ops: unknown) => routes["/api/issues/:key/ops"].POST(localRequest("/api/issues/TEST-1/ops", {
    method: "POST", headers: { "X-Localboard-Write-Id": "one-request" }, body: JSON.stringify({ ops }),
  }, { key: "TEST-1" }));
  expect((await submit([{ op: "fields", fields: { priority: 42 } }])).status).toBe(400);
  expect((await submit([{ op: "not-a-write" }])).status).toBe(400);
  expect(await (await routes["/api/writes"](localRequest("/api/writes"))).json()).toEqual([]);
  const response = await submit([{ op: "fields", fields: { summary: "One" } }]);
  expect(response.status).toBe(202);
  await completed(routes, response);
  expect((await submit([{ op: "fields", fields: { summary: "Different" } }])).status).toBe(409);
  expect((await routes["/api/writes"](crossOriginRequest("/api/writes"))).status).toBe(403);
  expect((await routes["/api/writes/:id"](crossOriginRequest("/api/writes/one-request", "GET", { id: "one-request" }))).status).toBe(403);
  expect((await routes["/api/writes/:id/request"](crossOriginRequest("/api/writes/one-request/request", "GET", { id: "one-request" }))).status).toBe(403);
});

test("sprint mutations obey the write gate and reach the journal with a stable request ID", async () => {
  const path = "/api/boards/3/sprints";
  let writable = false;
  const sent: unknown[] = [];
  const deps = makeDeps({ canWrite: () => writable });
  const routes = createRuntimeRoutes({
    ...deps,
    issues: {
      ...deps.issues,
      applyOps: async (key, ops, board) => { sent.push({ key, ops, board }); return {}; },
    },
  });
  const send = (command: unknown) => routes["/api/boards/:board/sprints"].POST(localRequest(path, {
    method: "POST",
    body: JSON.stringify({ ops: [{ command }] }),
  }, { board: "3" }));
  const command = { action: "create", details: { name: "Launch preparation", goal: "" } };
  expect((await send(command)).status).toBe(403);
  expect(sent).toEqual([]);

  writable = true;
  expect((await send({ action: "start", id: 31, startDate: "invalid", endDate: "2027-01-01" })).status).toBe(400);
  expect(sent).toEqual([]);
  const response = await send(command);
  expect(response.status).toBe(202);
  const client = response.headers.get("X-Localboard-Write");
  expect(client).toEqual(expect.any(String));
  expect((await completed(routes, response)).status).toBe(200);
  expect(sent).toEqual([{ key: "sprint-board-3", board: 3, ops: [{ op: "sprint.manage", board: 3, command, client }] }]);
});

test("boot endpoint combines client, boards, views and userState in one round-trip", async () => {
  const deps = makeDeps();
  let stop: (() => Promise<void>) | undefined;
  deps.onStop = (callback) => { stop = callback; };
  const routes = createRuntimeRoutes(deps);
  const res = await routes["/api/boot"].GET(localRequest("/api/boot"));
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const data = await res.json();
  expect(data.client.writable).toBe(true);
  expect(Array.isArray(data.boards)).toBe(true);
  expect(Array.isArray(data.views)).toBe(true);
  await stop?.();
  deps.writeDb.close();
});
