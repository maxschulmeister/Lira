import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openUserData } from "./user-state";
import { issueStore } from "./issue-store";
import { writeLedger } from "./write-ledger";
import { viewRepository } from "./view-repository";
import { DETAIL_CACHE_VERSION, detailCache } from "./detail-cache";
import { HISTORY_CACHE_VERSION, historyCache } from "./issue-history";
import { createMediaCaches } from "./media-caches";
import { createClientProfile } from "./client-profile";
import { defaultPreferences } from "@lira/shared/view-model";
import type { SavedView } from "@lira/shared/saved-view-model";
import { savedViewClient } from "@lira/web/features/views/saved-views";
import { createNotificationActivity, notificationActivityRoutes } from "./notification-activity";
import type { NotificationObservation } from "@lira/shared/notification-activity";

const tempDirs: string[] = [];
function tempDbPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lira-db-${name}-`));
  tempDirs.push(dir);
  return join(dir, "cache.db");
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

test("saved views and shared preferences survive a cache reset and a stale browser import", async () => {
  const cachePath = tempDbPath("durable-views");
  const userPath = join(dirname(cachePath), "data", "user.db");
  const namespace = "https://example.atlassian.net/user-1";
  const url = "http://localhost/api/user-state";
  const request = (initial: object, edits: object = {}) => new Request(url, {
    method: "POST", body: JSON.stringify({ initial, edits }),
  });
  {
    using cache = new Database(cachePath);
    viewRepository(cache);
    cache.run("INSERT INTO saved_views VALUES (?, ?, ?)", [
      namespace, "view-1", JSON.stringify({ id: "view-1", name: "My view", display: defaultPreferences().display }),
    ]);
    const data = openUserData(userPath, cachePath, cache, () => {});
    expect(data.views.list(namespace).map((view) => view.name)).toEqual(["My view"]);
    expect(await (await data.handle(request({ favorites: ["view-1"] }), namespace)).json())
      .toEqual({ favorites: ["view-1"] });
    await data.handle(request({}, { favorites: { id: "edit-1", value: ["old"] } }), namespace);
    await data.handle(request({}, { favorites: { id: "edit-2", value: [] } }), namespace);
  }
  rmSync(cachePath);
  using empty = new Database(cachePath);
  const reopened = openUserData(userPath, cachePath, empty, () => {});
  expect(reopened.views.list(namespace).map((view) => view.name)).toEqual(["My view"]);
  await reopened.handle(request({}, { favorites: { id: "edit-1", value: ["old"] } }), namespace);
  expect(await (await reopened.handle(request({ favorites: ["view-1"], "home-view": "inbox" }), namespace)).json())
    .toEqual({ favorites: [], "home-view": "inbox" });
  expect(await (await reopened.handle(new Request(url), "someone-else")).json()).toEqual({});
});

test("notification activity remembers distinct deliveries and their outcomes after a database reopen", async () => {
  const path = tempDbPath("notification-activity");
  const event: NotificationObservation = {
    source: "Jira",
    id: "one",
    thread: "issue-1",
    occurredAt: "2026-12-01T00:00:00Z",
    actor: "Ada",
    title: "Example",
    message: "Mentioned you",
    preview: "Can you review?",
    url: "https://example.atlassian.net/browse/APP-1?focusedCommentId=2",
    kind: "mentioned",
  };
  const grouped = { ...event, id: "two" };
  {
    using db = new Database(path);
    const activity = createNotificationActivity(db, () => 1);
    activity.observe([event, grouped]);
    activity.reportSubmission("Jira", "one");
    db.run(`
      INSERT INTO notification_activity
        (source, id, thread, occurred_at, seen_at, title, actor, message, preview, url, kind, decision, reason)
      SELECT 'GitHub', id, thread, occurred_at, seen_at, title, actor, message, preview, url, kind, decision, reason
      FROM notification_activity WHERE source = 'Jira' AND id = 'one'
    `);
    db.run("INSERT INTO notification_coverage VALUES ('GitHub', 1, 'connected', 'Legacy feed')");
  }
  using db = new Database(path);
  const activity = createNotificationActivity(db, () => 2);
  activity.observe([event, { ...event, source: "Confluence" }]);
  const routes = notificationActivityRoutes(activity);
  const url = "http://localhost/api/inbox/activity";
  const response = await routes.GET(new Request(url));
  expect(await response.json()).toMatchObject({
    coverage: [],
    events: [
      { source: "Confluence", id: "one", decision: "Inbox only", repeats: 0, seenAt: 2 },
      { source: "Jira", id: "two", decision: "grouped", repeats: 0, seenAt: 1 },
      { source: "Jira", id: "one", decision: "desktop submitted", repeats: 1, seenAt: 1, url: event.url },
    ],
  });
  expect((await routes.GET(new Request(url, { headers: { Origin: "https://example.org" } }))).status).toBe(403);
});

test("catch-up summarizes unsubmitted events once and keeps already delivered and self-authored events out", () => {
  const path = tempDbPath("notification-summary");
  const since = Date.parse("2026-12-01T12:00:00Z");
  const through = since + 90_000;
  {
    using db = new Database(path);
    const activity = createNotificationActivity(db, () => through);
    const event: NotificationObservation = {
      source: "Confluence", id: "missed", thread: "page-3",
      occurredAt: new Date(since + 30_000).toISOString(), title: "Spec", actor: "Ada",
      message: "Ada commented on a page", preview: "Ready for review", url: "https://example.atlassian.net/wiki/pages/3",
      kind: "comment",
    };
    activity.observe([
      event,
      { ...event, id: "sent" },
      { ...event, id: "own", actor: "Me" },
      { ...event, id: "old", occurredAt: new Date(since - 1_000).toISOString() },
    ]);
    activity.reportSubmission("Confluence", "sent");
    expect(activity.catchUp(since, "Me")).toEqual({ count: 1, through });
    activity.reportSummary(since, through, "Me");
  }
  using db = new Database(path);
  const activity = createNotificationActivity(db, () => through + 5_000);
  expect(activity.catchUp(since, "Me").count).toBe(0);
  expect(activity.page(null).events.find(({ id }) => id === "missed")).toMatchObject({
    decision: "grouped",
    reason: "Included in the catch-up summary.",
  });
});

describe("issueStore (real SQLite)", () => {
  test("stale poll put never overwrites a newer saved issue row", () => {
    const db = new Database(tempDbPath("stale"), { create: true, strict: true });
    const store = issueStore(db);
    store.see("APP-1", 1, 100);
    store.put({
      key: "APP-1",
      slim: { key: "APP-1", summary: "Newer write", updated: "2026-11-20T12:00:00.000Z" },
      full: { key: "APP-1", fields: { summary: "Newer write" } },
    });
    store.put({
      key: "APP-1",
      slim: { key: "APP-1", summary: "Stale poll", updated: "2026-11-20T11:59:00.000Z" },
      full: { key: "APP-1", fields: { summary: "Stale poll" } },
    });
    const [listed] = store.slims([1]).map((raw) => JSON.parse(raw));
    expect(listed.summary).toBe("Newer write");
    expect(store.updated("APP-1")).toBe("2026-11-20T12:00:00.000Z");
    db.close();
  });

  test("forgetBoards drops unconfigured boards while preserving shared and kept-on-no-board issues across reopen (2c8d6799, 08fbe86c)", () => {
    const path = tempDbPath("forget");
    let db = new Database(path, { create: true, strict: true });
    let store = issueStore(db);

    store.see("SHARED-1", 1, 100);
    store.see("SHARED-1", 2, 100);
    store.put({ key: "SHARED-1", slim: { key: "SHARED-1", updated: "2026-11-20T10:00:00Z" }, full: {} });

    store.see("BOARD2-ONLY", 2, 100);
    store.put({ key: "BOARD2-ONLY", slim: { key: "BOARD2-ONLY", updated: "2026-11-20T10:00:00Z" }, full: {} });

    store.put({ key: "KEPT-NONE", slim: { key: "KEPT-NONE", updated: "2026-11-20T10:00:00Z" }, full: {} });

    expect(store.forgetBoards([1])).toEqual([2]);
    db.close();

    db = new Database(path, { create: true, strict: true });
    store = issueStore(db);
    const items = store.slims([1]).map((raw) => JSON.parse(raw) as { key: string; boards: number[] });
    expect(items.map((i) => [i.key, i.boards]).sort()).toEqual([
      ["KEPT-NONE", []],
      ["SHARED-1", [1]],
    ]);
    db.close();
  });

  test("forgetBoards forgets nothing when configured boards list is empty (c339674e)", () => {
    const db = new Database(tempDbPath("empty-config"), { create: true, strict: true });
    const store = issueStore(db);
    store.see("APP-1", 1, 100);
    store.put({ key: "APP-1", slim: { key: "APP-1", updated: "2026-11-20T10:00:00Z" }, full: {} });

    expect(store.forgetBoards([])).toEqual([]);
    expect(store.slims([1])).toHaveLength(1);
    expect(store.count(1)).toBe(1);
    db.close();
  });

  test("sweep drops issues that left a board without deleting issues held by another board or kept on no board", () => {
    const db = new Database(tempDbPath("sweep"), { create: true, strict: true });
    const store = issueStore(db);
    store.see("STAY-1", 1, 200);
    store.put({ key: "STAY-1", slim: { key: "STAY-1", updated: "2026-11-20T10:00:00Z" }, full: {} });

    store.see("GONE-1", 1, 100);
    store.put({ key: "GONE-1", slim: { key: "GONE-1", updated: "2026-11-20T10:00:00Z" }, full: {} });

    store.put({ key: "KEPT-1", slim: { key: "KEPT-1", updated: "2026-11-20T10:00:00Z" }, full: {} });

    expect(store.sweep(1, 150)).toBe(1);
    const keys = store.slims([1]).map((raw) => (JSON.parse(raw) as { key: string }).key).sort();
    expect(keys).toEqual(["KEPT-1", "STAY-1"]);
    db.close();
  });
});

describe("writeLedger (real SQLite)", () => {
  test("persists intents, remembered ids, ownership, and 90-day pruning across reopen", () => {
    const path = tempDbPath("ledger");
    let now = 1_700_000_000_000;
    let db = new Database(path, { create: true, strict: true });
    let ledger = writeLedger(db, () => now);

    ledger.intend("upload:file-1", ["100"]);
    expect(ledger.made("upload:file-1")).toEqual({ key: "", at: now, data: ["100"], found: false });

    ledger.remember("upload:file-1", "205", true);
    expect(ledger.owned("upload:", "205", "upload:file-2")).toBe(true);
    expect(ledger.owned("upload:", "205", "upload:file-1")).toBe(false);
    db.close();

    db = new Database(path, { create: true, strict: true });
    ledger = writeLedger(db, () => now);
    expect(ledger.made("upload:file-1")).toEqual({ key: "205", at: now, data: ["100"], found: true });

    now += (90 * 24 * 3600_000) + 1;
    expect(ledger.made("upload:file-1")?.key).toBe("205");
    db.close();
  });
});

describe("viewRepository (real SQLite)", () => {
  test("persists CRUD and idempotent legacy imports across reopen", async () => {
    const path = tempDbPath("views");
    let changes = 0;
    let db = new Database(path, { create: true, strict: true });
    let repo = viewRepository(db, () => {
      changes++;
    });

    const prefs = defaultPreferences();
    const draft = {
      name: "High priority",
      description: "",
      icon: "filter" as const,
      color: "gray" as const,
      kind: "custom" as const,
      board: 1,
      filters: prefs.filters,
      display: prefs.display,
      hidden: {},
      collapsed: {},
      order: {},
    };
    const createRes = await repo.handle(
      new Request("http://127.0.0.1:3002/api/views", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://127.0.0.1:3002" },
        body: JSON.stringify(draft),
      }),
      "ns-1",
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; name: string };
    expect(changes).toBe(1);

    const legacy = [
      {
        ...draft,
        id: "legacy-1",
        name: "Legacy view",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    for (let i = 0; i < 2; i++) {
      const importRes = await repo.handle(
        new Request("http://127.0.0.1:3002/api/views/import", {
          method: "POST",
          headers: { "Content-Type": "application/json", origin: "http://127.0.0.1:3002" },
          body: JSON.stringify(legacy),
        }),
        "ns-1",
        "import",
      );
      expect(importRes.status).toBe(200);
    }
    db.close();

    db = new Database(path, { create: true, strict: true });
    repo = viewRepository(db);
    expect(repo.list("ns-1").map((v) => v.name)).toEqual(["High priority", "Legacy view"]);

    const delRes = await repo.handle(
      new Request(`http://127.0.0.1:3002/api/views/${created.id}`, {
        method: "DELETE",
        headers: { origin: "http://127.0.0.1:3002" },
      }),
      "ns-1",
      created.id,
    );
    expect(delRes.status).toBe(204);
    expect(repo.list("ns-1").map((v) => v.id)).toEqual(["legacy-1"]);
    db.close();
  });

  test("savedViewClient refresh started before a completed update never returns stale views", async () => {
    const db = new Database(tempDbPath("views-race"), { create: true, strict: true });
    const repo = viewRepository(db);
    const prefs = defaultPreferences();
    let views: SavedView[] = [];
    const storage = new Map<string, string>();
    const holdRefresh = Promise.withResolvers<void>();
    let holdNextGet = false;

    const client = savedViewClient(
      { read: () => views, write: (next) => void (views = next) },
      () => "legacy:ns-1",
      { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => void storage.set(k, v) },
      async (input, init) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        const id = path.startsWith("/api/views/") ? decodeURIComponent(path.slice("/api/views/".length)) : undefined;
        const req = new Request(`http://127.0.0.1:3002${path}`, {
          ...init,
          headers: { origin: "http://127.0.0.1:3002", ...(init?.headers as Record<string, string>) },
        });
        const response = await repo.handle(req, "ns-1", id);
        if (method === "GET" && holdNextGet) {
          holdNextGet = false;
          await holdRefresh.promise;
        }
        return response;
      },
    );

    const created = await client.create({
      name: "Original",
      description: "",
      icon: "filter",
      color: "gray",
      kind: "custom",
      board: 1,
      filters: prefs.filters,
      display: prefs.display,
      hidden: {},
      collapsed: {},
      order: {},
    });
    views = [created];

    holdNextGet = true;
    const staleRefresh = client.refresh();
    await client.update(created.id, { name: "Renamed" });
    holdRefresh.resolve();

    expect(await staleRefresh).toBeUndefined();
    expect(views[0]?.name).toBe("Renamed");
    expect((await client.refresh())?.[0]?.name).toBe("Renamed");
    db.close();
  });

  test("strips legacy hidden fields (scope, mine, unknown display keys) from existing SQLite rows and legacy imports", async () => {
    const db = new Database(tempDbPath("views-legacy-strip"), { create: true, strict: true });
    const repo = viewRepository(db);
    const prefs = defaultPreferences();
    // Insert a legacy row directly into SQLite containing deleted hidden fields.
    db.query("INSERT INTO saved_views VALUES (?,?,?)").run(
      "ns-1",
      "old-row",
      JSON.stringify({
        id: "old-row",
        board: 1,
        kind: "custom",
        name: "Legacy SQLite view",
        icon: "filter",
        color: "gray",
        description: "",
        filters: prefs.filters,
        display: { ...prefs.display, staleOption: true },
        scope: "active",
        mine: true,
        hidden: {},
        collapsed: {},
        order: {},
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const listed = repo.list("ns-1");
    expect(listed).toHaveLength(1);
    const loaded = listed[0]! as Record<string, unknown>;
    expect("scope" in loaded).toBe(false);
    expect("mine" in loaded).toBe(false);
    expect("staleOption" in (loaded.display as Record<string, unknown>)).toBe(false);

    // Updating the legacy row validates cleanly and writes back without hidden fields.
    const putRes = await repo.handle(
      new Request("http://127.0.0.1:3002/api/views/old-row", {
        method: "PUT",
        headers: { "Content-Type": "application/json", origin: "http://127.0.0.1:3002" },
        body: JSON.stringify({ name: "Updated legacy view" }),
      }),
      "ns-1",
      "old-row",
    );
    expect(putRes.status).toBe(200);
    const storedRaw = JSON.parse(
      db.query<{ data: string }, [string, string]>("SELECT data FROM saved_views WHERE namespace=? AND id=?")
        .get("ns-1", "old-row")!.data,
    ) as Record<string, unknown>;
    expect(storedRaw.name).toBe("Updated legacy view");
    expect("scope" in storedRaw).toBe(false);
    expect("mine" in storedRaw).toBe(false);

    // Importing a legacy snapshot with scope/mine succeeds and strips them.
    const importRes = await repo.handle(
      new Request("http://127.0.0.1:3002/api/views/import", {
        method: "POST",
        headers: { "Content-Type": "application/json", origin: "http://127.0.0.1:3002" },
        body: JSON.stringify([
          {
            id: "old-import",
            board: 1,
            kind: "tab",
            name: "Imported legacy",
            icon: "filter",
            color: "gray",
            description: "",
            filters: prefs.filters,
            display: prefs.display,
            scope: "backlog",
            mine: true,
            hidden: {},
            collapsed: {},
            order: {},
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ]),
      }),
      "ns-1",
      "import",
    );
    expect(importRes.status).toBe(200);
    const imported = repo.list("ns-1").find((v) => v.id === "old-import") as Record<string, unknown> | undefined;
    expect(imported?.name).toBe("Imported legacy");
    expect("scope" in imported!).toBe(false);
    expect("mine" in imported!).toBe(false);
    db.close();
  });
});

describe("detailCache and historyCache (real SQLite)", () => {
  test("invalidates stale schema versions on startup and caches by source_updated", async () => {
    const path = tempDbPath("caches");
    let db = new Database(path, { create: true, strict: true });
    const store = issueStore(db);
    store.see("APP-9", 1, 100);
    store.put({
      key: "APP-9",
      slim: { key: "APP-9", updated: "2026-11-20T10:00:00Z" },
      full: { key: "APP-9", fields: { summary: "Original" } },
    });

    db.run("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS issue_details (key TEXT PRIMARY KEY, source_updated TEXT NOT NULL, data TEXT NOT NULL)");
    db.run("CREATE TABLE IF NOT EXISTS issue_history (key TEXT PRIMARY KEY, source_updated TEXT NOT NULL, data TEXT NOT NULL)");
    db.query("INSERT OR REPLACE INTO meta VALUES ('details-version', '0')").run();
    db.query("INSERT OR REPLACE INTO meta VALUES ('history-version', '0')").run();
    db.query("INSERT INTO issue_details VALUES ('APP-9', '2026-11-20T10:00:00Z', '{\"stale\":true}')").run();
    db.query("INSERT INTO issue_history VALUES ('APP-9', '2026-11-20T10:00:00Z', '[{\"id\":\"stale\"}]')").run();

    let detailLoads = 0;
    const details = detailCache(db, async () => {
      detailLoads++;
      return { fields: { description: { type: "doc", version: 1, content: [] } } };
    });
    let historyLoads = 0;
    const history = historyCache(
      db,
      async () => {
        historyLoads++;
        return [{ id: "h1", at: "2026-11-20T10:00:00Z", actor: null, items: [] }];
      },
      (key) => store.updated(key) || undefined,
    );

    const d1 = JSON.parse((await details.read("APP-9"))!);
    const d2 = JSON.parse((await details.read("APP-9"))!);
    expect(d1.stale).toBeUndefined();
    expect(d2.fields.summary).toBe("Original");
    expect(detailLoads).toBe(1);

    const h1 = JSON.parse((await history("APP-9"))!);
    const h2 = JSON.parse((await history("APP-9"))!);
    expect(h1[0].id).toBe("h1");
    expect(h2[0].id).toBe("h1");
    expect(historyLoads).toBe(1);

    expect(db.query<{ v: string }, []>("SELECT v FROM meta WHERE k = 'details-version'").get()?.v).toBe(
      DETAIL_CACHE_VERSION,
    );
    expect(db.query<{ v: string }, []>("SELECT v FROM meta WHERE k = 'history-version'").get()?.v).toBe(
      HISTORY_CACHE_VERSION,
    );
    db.close();
  });
});

describe("mediaCaches and clientProfile (real SQLite persistence across reopen)", () => {
  test("createMediaCaches prunes old avatars and resolves persisted attachment_media across reopen", async () => {
    const path = tempDbPath("media-caches");
    const mediaUuid = "11111111-2222-3333-4444-555555555555";
    let now = 100;
    const make = (db: Database) =>
      createMediaCaches({
        db,
        site: "https://team.atlassian.net",
        auth: { site: "https://team.atlassian.net", email: "a@b.com", token: "tok" },
        readIssue: async () => ({
          key: "TEST-1",
          fields: {
            description: {
              type: "doc",
              version: 1,
              content: [{ type: "media", attrs: { id: mediaUuid, type: "file" } }],
            },
            attachment: [{ id: "10", filename: "shot.png", mimeType: "image/png", size: 4 }],
          },
        }),
        jira: async () => Response.json({}).json(),
        maxImages: 2,
        now: () => now,
      });

    let db = new Database(path, { create: true, strict: true });
    let caches = make(db);
    caches.imageCache.set("https://team.atlassian.net/a.png", "image/png", new Uint8Array([1]));
    now = 200;
    caches.imageCache.set("https://team.atlassian.net/b.png", "image/png", new Uint8Array([2]));
    now = 300;
    caches.imageCache.set("https://team.atlassian.net/c.png", "image/png", new Uint8Array([3]));
    db.query("INSERT INTO attachment_media VALUES (?, ?)").run("10", mediaUuid);
    db.close();

    db = new Database(path, { create: true, strict: true });
    caches = make(db);
    expect(caches.imageCache.get("https://team.atlassian.net/a.png")).toBeUndefined();
    expect(caches.imageCache.get("https://team.atlassian.net/b.png")?.body).toEqual(new Uint8Array([2]));
    expect(caches.imageCache.get("https://team.atlassian.net/c.png")?.body).toEqual(new Uint8Array([3]));
    expect(await caches.media.identify("10")).toBe(mediaUuid);
    expect(await caches.media.resolve("TEST-1", mediaUuid)).toMatchObject({
      id: "10",
      name: "shot.png",
      mediaId: mediaUuid,
    });
    db.close();
  });

  test("createClientProfile persists profile in SQLite meta and falls back offline after reopen", async () => {
    const path = tempDbPath("profile");
    const metaFor = (db: Database) => {
      db.run("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      return {
        get: (k: string) => db.query<{ v: string }, [string]>("SELECT v FROM meta WHERE k = ?").get(k)?.v,
        set: (k: string, v: string) => void db.query("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(k, v),
      };
    };

    let db = new Database(path, { create: true, strict: true });
    let reads = 0;
    const gate = Promise.withResolvers<unknown>();
    const online = createClientProfile({
      site: "https://team.atlassian.net",
      meta: metaFor(db),
      jira: async () => {
        reads++;
        return gate.promise;
      },
    });
    const first = online();
    const second = online();
    expect(reads).toBe(1);
    gate.resolve({ accountId: "acc-1", displayName: "Alex Rivera" });
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    db.close();

    db = new Database(path, { create: true, strict: true });
    const offline = createClientProfile({
      site: "https://team.atlassian.net",
      meta: metaFor(db),
      jira: async () => {
        throw new Error("Offline");
      },
    });
    expect(await offline()).toEqual(a);
    db.close();
  });
});

test("write receipts migrate without modifying the source and survive rebuilding the entire cache", () => {
  const cachePath = tempDbPath("durable-receipts"), userPath = join(dirname(cachePath), "user.db");
  let cache = new Database(cachePath);
  const old = writeLedger(cache);
  old.intend("upload:old", ["10"]);
  old.remember("upload:old", "20", true);
  const first = openUserData(userPath, cachePath, cache, () => {}, "site/account");
  expect(first.ledger.made("upload:old")).toMatchObject({ key: "20", found: true, data: ["10"] });
  first.ledger.remember("new-create", "TEST-42");
  expect(old.made("new-create")).toBeUndefined();
  expect(old.made("upload:old")?.key).toBe("20");
  first.db.close(); cache.close();
  rmSync(cachePath);
  cache = new Database(cachePath);
  const next = openUserData(userPath, cachePath, cache, () => {}, "site/account");
  expect(next.ledger.made("new-create")?.key).toBe("TEST-42");
  const other = openUserData(userPath, cachePath, cache, () => {}, "other/account");
  expect(other.ledger.made("new-create")).toBeUndefined();
  expect(other.ledger.owned("upload:", "20", "another-upload")).toBe(false);
  other.db.close(); next.db.close(); cache.close();
});
