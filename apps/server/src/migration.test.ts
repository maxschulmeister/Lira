import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueStore, migrateIssueStore, type IssueMigrationProgress } from "./issue-store";
import { createPropertyCache } from "./property-cache";
import { createRuntimeRoutes, type RuntimeRoutesDeps } from "./runtime-routes";

const tempDirs: string[] = [];
function tempDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lira-mig-${name}-`));
  tempDirs.push(dir);
  return join(dir, "cache.db");
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Builds a pre-migration legacy `cache.db` whose `issues` table only has `(key, slim, full, description, comment_text)`. */
function seedLegacyCacheDb(path: string) {
  const db = new Database(path, { create: true, strict: true });
  db.run(`
    CREATE TABLE issues (
      key TEXT PRIMARY KEY,
      slim TEXT NOT NULL,
      full TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      comment_text TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE issue_boards (
      key TEXT NOT NULL,
      board INTEGER NOT NULL,
      seen INTEGER NOT NULL,
      PRIMARY KEY (key, board)
    ) WITHOUT ROWID;
    CREATE INDEX issue_boards_board ON issue_boards (board, seen);
    CREATE TABLE issue_properties (
      key TEXT PRIMARY KEY,
      source_updated TEXT NOT NULL,
      synced INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);

  const insertIssue = db.query("INSERT INTO issues (key, slim, full, description, comment_text) VALUES (?, ?, ?, ?, ?)");
  const insertBoard = db.query("INSERT INTO issue_boards (key, board, seen) VALUES (?, ?, ?)");
  const insertProp = db.query("INSERT INTO issue_properties VALUES (?, ?, ?, ?)");

  // Shared across boards 1 and 2, enriched and up to date (no errors).
  insertIssue.run(
    "APP-1",
    JSON.stringify({
      key: "APP-1",
      summary: "Fix login timeout",
      status: "10001",
      rank: "0|i00001:",
      priority: "High",
      assignee: { id: "u-alice", name: "Alice" },
      project: { key: "APP", name: "App" },
      updated: "2026-11-20T10:00:00.000Z",
      labels: ["auth"],
      comments: 1,
      resolved: null,
    }),
    JSON.stringify({ id: "101", key: "APP-1", fields: { summary: "Fix login timeout" } }),
    "Session expires during SSO callback",
    "Confirmed on staging",
  );
  insertBoard.run("APP-1", 1, 1000);
  insertBoard.run("APP-1", 2, 1000);
  insertProp.run("APP-1", "2026-11-20T10:00:00.000Z", 1000, JSON.stringify({ watchers: [], watchersComplete: true }));

  // On board 2 only, enriched and up to date, with an enrichment error.
  insertIssue.run(
    "CORE-2",
    JSON.stringify({
      key: "CORE-2",
      summary: "Index SQLite cache",
      status: "10002",
      rank: "0|i00002:",
      priority: "Urgent",
      assignee: { id: "u-bob", name: "Bob" },
      project: { key: "CORE", name: "Core" },
      updated: "2026-11-21T12:30:00.000Z",
      labels: [],
      comments: 0,
      resolved: null,
    }),
    JSON.stringify({ id: "102", key: "CORE-2", fields: { summary: "Index SQLite cache" } }),
    "Eliminate json_extract table scans",
    "",
  );
  insertBoard.run("CORE-2", 2, 1000);
  insertProp.run(
    "CORE-2",
    "2026-11-21T12:30:00.000Z",
    1000,
    JSON.stringify({ watchers: [], watchersComplete: false, errors: ["Watcher list restricted"] }),
  );

  // Kept on no board, stale enrichment (source_updated != updated), null assignee & empty errors array.
  insertIssue.run(
    "EPIC-3",
    JSON.stringify({
      key: "EPIC-3",
      summary: "Q4 Reliability",
      status: "10003",
      rank: "0|i00003:",
      priority: "Medium",
      assignee: null,
      project: { key: "EPIC", name: "Epics" },
      updated: "2026-11-22T09:00:00.000Z",
      labels: [],
      comments: 0,
      resolved: null,
    }),
    JSON.stringify({ id: "103", key: "EPIC-3", fields: { summary: "Q4 Reliability" } }),
    "",
    "Tracking epic comments",
  );
  insertProp.run("EPIC-3", "2026-11-20T00:00:00.000Z", 1000, JSON.stringify({ errors: [] }));

  // On unconfigured board 99 only (must be excluded from boards [2, 1] queries, unenriched).
  insertIssue.run(
    "OLD-4",
    JSON.stringify({
      key: "OLD-4",
      summary: "Archived board ticket",
      status: "10004",
      rank: "0|i00004:",
      priority: "Low",
      assignee: null,
      project: null,
      updated: "2026-11-19T08:00:00.000Z",
      labels: [],
      comments: 0,
      resolved: null,
    }),
    JSON.stringify({ id: "104", key: "OLD-4", fields: { summary: "Archived board ticket" } }),
    "Old board description",
    "",
  );
  insertBoard.run("OLD-4", 99, 1000);

  db.close();
}

describe("cache.db indexed column migration", () => {
  test("migrates a legacy pre-migration cache.db, backfills columns, creates indexes, and preserves all query semantics", () => {
    const path = tempDbPath("legacy");
    seedLegacyCacheDb(path);

    const progressEvents: IssueMigrationProgress[] = [];
    using db = new Database(path, { create: true, strict: true });
    const store = issueStore(db, (event) => progressEvents.push(event));

    // (d) onProgress called during backfill of non-empty legacy DB.
    expect(progressEvents).toEqual([
      { phase: "migrating", label: "Updating local database", completed: 0, total: 4 },
      { phase: "migrating", label: "Updating local database", completed: 4, total: 4 },
    ]);

    // Schema & indexes verified.
    const cols = db
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('issues')")
      .all()
      .map((c) => c.name);
    for (const expected of ["updated", "status", "rank", "priority", "assignee_id", "project_key"]) {
      expect(cols).toContain(expected);
    }
    const indexes = db
      .query<{ name: string }, []>("SELECT name FROM pragma_index_list('issues')")
      .all()
      .map((i) => i.name);
    expect(indexes).toContain("issues_updated");
    expect(indexes).toContain("issues_project_key");
    expect(indexes).toContain("issues_status_rank");

    // issue_properties stays at 4 columns (positional INSERT compatibility).
    const propCols = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('issue_properties')").all();
    expect(propCols).toHaveLength(4);
    db.run("INSERT OR REPLACE INTO issue_properties VALUES ('APP-1', '2026-11-20T10:00:00.000Z', 1000, '{\"watchers\":[]}')");

    // Backfilled column values match slim JSON.
    const rawRows = db
      .query<
        { key: string; updated: string; status: string; rank: string; priority: string; assignee_id: string; project_key: string },
        []
      >("SELECT key, updated, status, rank, priority, assignee_id, project_key FROM issues ORDER BY key")
      .all();
    expect(rawRows).toEqual([
      {
        key: "APP-1",
        updated: "2026-11-20T10:00:00.000Z",
        status: "10001",
        rank: "0|i00001:",
        priority: "High",
        assignee_id: "u-alice",
        project_key: "APP",
      },
      {
        key: "CORE-2",
        updated: "2026-11-21T12:30:00.000Z",
        status: "10002",
        rank: "0|i00002:",
        priority: "Urgent",
        assignee_id: "u-bob",
        project_key: "CORE",
      },
      {
        key: "EPIC-3",
        updated: "2026-11-22T09:00:00.000Z",
        status: "10003",
        rank: "0|i00003:",
        priority: "Medium",
        assignee_id: "",
        project_key: "EPIC",
      },
      {
        key: "OLD-4",
        updated: "2026-11-19T08:00:00.000Z",
        status: "10004",
        rank: "0|i00004:",
        priority: "Low",
        assignee_id: "",
        project_key: "",
      },
    ]);

    // (b) updated(), projectKeys(), propertyProgress(), slims(), searchText(), ftsSearch() exact results.
    expect(store.updated("APP-1")).toBe("2026-11-20T10:00:00.000Z");
    expect(store.updated("CORE-2")).toBe("2026-11-21T12:30:00.000Z");
    expect(store.updated("MISSING-9")).toBe("");

    expect(store.projectKeys().sort()).toEqual(["APP", "CORE", "EPIC"]);

    // Configured boards in order [2, 1]: APP-1 is on [2, 1], CORE-2 on [2], EPIC-3 on [], OLD-4 excluded.
    const slims = store.slims([2, 1]).map((raw) => JSON.parse(raw) as { key: string; boards: number[]; summary: string });
    expect(slims.map((s) => [s.key, s.boards]).sort()).toEqual([
      ["APP-1", [2, 1]],
      ["CORE-2", [2]],
      ["EPIC-3", []],
    ]);

    // Empty configured boards returns only kept-on-no-board issues.
    const noBoardSlims = store.slims([]).map((raw) => JSON.parse(raw) as { key: string; boards: number[] });
    expect(noBoardSlims.map((s) => [s.key, s.boards])).toEqual([["EPIC-3", []]]);

    // propertyProgress on [2, 1]: 3 visible issues (APP-1 complete, CORE-2 complete with error, EPIC-3 pending).
    expect(store.propertyProgress([2, 1])).toEqual({ total: 3, pending: 1, completed: 2, errors: 1 });
    // propertyProgress on []: only EPIC-3 visible (pending, no current errors).
    expect(store.propertyProgress([])).toEqual({ total: 1, pending: 1, completed: 0, errors: 0 });

    // searchText returns exact entries for visible issues with description or comment text.
    expect(store.searchText([2, 1])).toEqual({
      "APP-1": ["Session expires during SSO callback", "Confirmed on staging"],
      "CORE-2": ["Eliminate json_extract table scans", ""],
      "EPIC-3": ["", "Tracking epic comments"],
    });
    expect(store.searchText([2, 1], "OLD-4")).toEqual({});

    // ftsSearch matches key, summary, description, comment_text and excludes unconfigured board 99.
    expect(store.ftsSearch([2, 1], "SSO").keys).toEqual(["APP-1"]);
    expect(store.ftsSearch([2, 1], "SQLite").keys).toEqual(["CORE-2"]);
    expect(store.ftsSearch([2, 1], "Tracking").keys).toEqual(["EPIC-3"]);
    expect(store.ftsSearch([2, 1], "Archived").keys).toEqual([]);

    // (c) Running migrateIssueStore a second time is idempotent and does not re-emit progress.
    const secondRun: IssueMigrationProgress[] = [];
    expect(migrateIssueStore(db, (event) => secondRun.push(event))).toBe(false);
    expect(secondRun).toEqual([]);
    expect(store.propertyProgress([2, 1])).toEqual({ total: 3, pending: 1, completed: 2, errors: 1 });
    expect(store.projectKeys().sort()).toEqual(["APP", "CORE", "EPIC"]);
  });

  test("post-migration upsert, replaceSlim, and propertyCache queries stay in sync with indexed columns", async () => {
    const path = tempDbPath("writes");
    seedLegacyCacheDb(path);
    using db = new Database(path, { create: true, strict: true });
    const store = issueStore(db);

    // Stale upsert does not overwrite newer row or indexed columns.
    store.put({
      key: "APP-1",
      slim: {
        key: "APP-1",
        summary: "Stale summary",
        status: "99999",
        rank: "0|z:",
        priority: "Lowest",
        assignee: { id: "u-stale", name: "Stale" },
        project: { key: "STALE", name: "Stale" },
        updated: "2026-11-19T00:00:00.000Z",
      },
      full: {},
    });
    expect(store.updated("APP-1")).toBe("2026-11-20T10:00:00.000Z");
    expect(store.projectKeys()).not.toContain("STALE");

    // Newer upsert and replaceSlim update all indexed columns.
    store.replaceSlim("APP-1", {
      key: "APP-1",
      summary: "Updated summary",
      status: "20001",
      rank: "0|a:",
      priority: "Critical",
      assignee: { id: "u-carol", name: "Carol" },
      project: { key: "NEXT", name: "Next" },
      updated: "2026-11-25T00:00:00.000Z",
    });
    expect(store.updated("APP-1")).toBe("2026-11-25T00:00:00.000Z");
    expect(
      db
        .query<{ status: string; rank: string; priority: string; assignee_id: string; project_key: string }, [string]>(
          "SELECT status, rank, priority, assignee_id, project_key FROM issues WHERE key = ?",
        )
        .get("APP-1"),
    ).toEqual({
      status: "20001",
      rank: "0|a:",
      priority: "Critical",
      assignee_id: "u-carol",
      project_key: "NEXT",
    });

    // Property cache finds due issues using indexed `i.updated` without errors.
    const cache = createPropertyCache({
      db,
      boards: () => [],
      maxAgeMs: 6 * 3600_000,
      jira: async (apiPath): Promise<any> => {
        if (apiPath.endsWith("/changelog/bulkfetch")) return { issueChangeLogs: [] };
        if (apiPath.endsWith("/remotelink")) return [];
        if (apiPath.endsWith("/watchers")) return { watchCount: 0, watchers: [] };
        throw new Error(`Unexpected Jira call: ${apiPath}`);
      },
    });
    await cache.enrich();
    expect(cache.pending).toBe(0);
    expect(store.propertyProgress([2, 1]).pending).toBe(0);
  });

  test("empty legacy database skips migration progress callbacks and remains idempotent", () => {
    using db = new Database(":memory:");
    db.run(
      "CREATE TABLE issues (key TEXT PRIMARY KEY, slim TEXT NOT NULL, full TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', comment_text TEXT NOT NULL DEFAULT '')",
    );
    const events: IssueMigrationProgress[] = [];
    migrateIssueStore(db, (event) => events.push(event));
    expect(events).toEqual([]);
    expect(migrateIssueStore(db, (event) => events.push(event))).toBe(false);
    expect(events).toEqual([]);
  });

  test("runtime boot and client routes expose startup migration status only while migrating", async () => {
    let activeMigration: { label: string; completed: number; total: number } | undefined = {
      label: "Updating local database",
      completed: 120,
      total: 500,
    };
    const deps: RuntimeRoutesDeps<string> = {
      writeDb: new Database(":memory:"),
      writeScope: "test",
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
      boards: { list: () => [], add: async () => ({}), remove: async () => {}, has: () => false },
      events: { watch: () => () => {} },
      clientInfo: async () => ({
        site: "https://team.atlassian.net",
        user: { id: "u-1", name: "Alex" },
        namespace: "https://team.atlassian.net/u-1",
      }),
      syncHealth: () => ({ errors: [], syncing: [], ...(activeMigration ? { migrating: activeMigration } : {}) }),
      migration: () => activeMigration,
      inbox: {
        keptFirstPage: () => undefined,
        feed: async () => ({ items: [], unseen: 0, unread: [], more: false }),
        firstPage: async () => ({ items: [], unseen: 0, unread: [], more: false }),
        group: async () => ({ notes: [], more: false }),
        writing: (run) => run(),
        mark: async () => {},
        readAll: async () => [],
        clearUnseen: async () => {},
        isNoAnswer: () => false,
      },
      issues: {
        list: () => ({ body: "[]", revision: 1 }),
        searchText: () => ({}),
        search: async () => [],
        detail: async () => undefined,
        pullRequests: async () => [],
        history: async () => undefined,
        properties: () => ({
          kind: "snapshot",
          revision: 1,
          entries: {},
          progress: { total: 0, pending: 0, completed: 0, errors: 0 },
          sync: { errors: [], syncing: [] },
        }),
        options: async () => ({ priorities: [], users: [], labels: [], versions: {}, types: {} }),
        applyOps: async () => ({}),
        uploadAttachment: async () => ({ id: "1", found: false }),
        uploadFailure: () => ({ error: "err" }),
        readIssueAttachments: async () => ({}),
        uploadRecord: () => undefined,
        media: { identify: async () => undefined, resolve: async () => undefined, content: async () => new Response("ok") },
      },
      avatar: async () => new Response("avatar"),
      favicon: async () => new Response("favicon"),
      smartLinkDetails: async () => null,
    };
    const routes = createRuntimeRoutes(deps);
    const localReq = (path: string) =>
      new Request(`http://127.0.0.1:4800${path}`, {
        headers: { host: "127.0.0.1:4800", origin: "http://127.0.0.1:4800" },
      });

    const migratingBoot = await routes["/api/boot"].GET(localReq("/api/boot"));
    expect(migratingBoot.status).toBe(200);
    expect(await migratingBoot.json()).toEqual({ migrating: activeMigration });

    const migratingClient = await routes["/api/client"](localReq("/api/client"));
    expect(await migratingClient.json()).toEqual({ migrating: activeMigration });

    activeMigration = undefined;
    const readyBoot = await routes["/api/boot"].GET(localReq("/api/boot"));
    expect(readyBoot.status).toBe(200);
    const payload = await readyBoot.json() as { migrating?: unknown; client: { site: string } };
    expect(payload.migrating).toBeUndefined();
    expect(payload.client.site).toBe("https://team.atlassian.net");
  });
});
