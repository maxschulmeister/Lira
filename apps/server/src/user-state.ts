import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { USER_STATE_KEYS, parseUserState, type UserState } from "@lira/shared/user-state";
import { writeLedger } from "./write-ledger";
import { viewRepository } from "./view-repository";

export function openUserData(path: string, cachePath: string, cache: Database, changed: (kind: "views" | "user-state") => void, writeScope = "") {
  if (resolve(path) === resolve(cachePath)) throw new Error("User data and cache must use separate databases.");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = FULL");
  const receipts = writeLedger(db);
  const clientKey = (client: string) => writeScope ? `${encodeURIComponent(writeScope)}|${client}` : client;
  const ledger: ReturnType<typeof writeLedger> = {
    made: client => receipts.made(clientKey(client)),
    intend: (client, data) => receipts.intend(clientKey(client), data),
    remember: (client, id, found) => receipts.remember(clientKey(client), id, found),
    owned: (prefix, id, client) => receipts.owned(clientKey(prefix), id, clientKey(client)),
    forget: client => receipts.forget(clientKey(client)),
  };
  // Copy receipts before any writes run. The marker and imported rows commit together; the source stays intact.
  db.run("CREATE TABLE IF NOT EXISTS durable_write_migrations (id TEXT PRIMARY KEY)");
  db.transaction(() => {
    if (db.query("SELECT id FROM durable_write_migrations WHERE id=?").get(`cache-ledger:${writeScope}:${resolve(cachePath)}`)) return;
    if (cache.query("SELECT name FROM sqlite_master WHERE type='table' AND name='created_issues'").get()) {
      writeLedger(cache);
      const copy = db.query("INSERT OR IGNORE INTO created_issues(client,key,at,data,found) VALUES (?,?,?,?,?)");
      for (const row of cache.query<{client: string; key: string; at: number; data: string | null; found: number}, []>(
        "SELECT client,key,at,data,found FROM created_issues").all()) copy.run(clientKey(row.client),row.key,row.at,row.data,row.found);
      db.query("INSERT INTO durable_write_migrations VALUES (?)").run(`cache-ledger:${writeScope}:${resolve(cachePath)}`);
    }
  }).immediate();
  const views = viewRepository(db, () => changed("views"));
  db.run(`CREATE TABLE IF NOT EXISTS user_data_migrations (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS user_state (
      namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      rev INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(namespace,key)
    );
    CREATE TABLE IF NOT EXISTS user_state_edits (
      namespace TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(namespace,key,id)
    )`);
  db.transaction(() => {
    if (db.query("SELECT id FROM user_data_migrations WHERE id = 'saved-views'").get()) return;
    if (cache.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'saved_views'").get()) {
      const insert = db.query("INSERT OR IGNORE INTO saved_views VALUES (?, ?, ?)");
      for (const row of cache.query<{ namespace: string; id: string; data: string }, []>(
        "SELECT namespace, id, data FROM saved_views ORDER BY rowid",
      ).all()) insert.run(row.namespace, row.id, row.data);
    }
    if (cache.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'view_imports'").get()) {
      const insert = db.query("INSERT OR IGNORE INTO view_imports VALUES (?)");
      for (const row of cache.query<{ namespace: string }, []>("SELECT namespace FROM view_imports").all()) insert.run(row.namespace);
    }
    db.run("INSERT INTO user_data_migrations VALUES ('saved-views')");
  }).immediate();

  const read = db.query<{ key: string; value: string }, [string]>("SELECT key, value FROM user_state WHERE namespace = ?");
  const seed = db.query("INSERT OR IGNORE INTO user_state VALUES (?, ?, ?, 1, ?)");
  const write = db.query(`INSERT INTO user_state VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(namespace,key) DO UPDATE SET value=excluded.value, rev=user_state.rev+1, updated_at=excluded.updated_at
    WHERE user_state.value <> excluded.value`);
  const receipt = db.query("INSERT OR IGNORE INTO user_state_edits VALUES (?, ?, ?)");
  const snapshot = (ns: string) => parseUserState(Object.fromEntries(read.all(ns).map(({ key, value }) => [key, JSON.parse(value)])));
  const update = db.transaction((ns: string, initial: UserState, edits: UserState) => {
    let modified = false;
    for (const key of USER_STATE_KEYS) {
      const edited = edits[key];
      if (edited && typeof edited === "object" && "id" in edited && typeof edited.id === "string" &&
        /^[\w-]{1,128}$/.test(edited.id) && "value" in edited) {
        if (receipt.run(ns, key, edited.id).changes) {
          modified = write.run(ns, key, JSON.stringify(edited.value), Date.now()).changes > 0 || modified;
        }
      } else if (Object.hasOwn(initial, key)) {
        modified = seed.run(ns, key, JSON.stringify(initial[key]), Date.now()).changes > 0 || modified;
      }
    }
    return { modified, state: snapshot(ns) };
  });
  return {
    db, ledger,
    views,
    async handle(req: Request, ns: string): Promise<Response> {
      if (req.method === "GET") return Response.json(snapshot(ns), { headers: { "Cache-Control": "no-store" } });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const raw = await req.text();
      if (raw.length > 256_000) return new Response(null, { status: 413 });
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!body || typeof body !== "object" || !("initial" in body) || !("edits" in body))
        return new Response(null, { status: 400 });
      const result = update.immediate(ns, parseUserState(body.initial), parseUserState(body.edits));
      if (result.modified) changed("user-state");
      return Response.json(result.state);
    },
  };
}
