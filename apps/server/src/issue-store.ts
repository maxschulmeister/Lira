import type { Database } from "bun:sqlite";
import type { SearchTextEntries } from "@lira/shared/issue-search-text";
import { createFtsSearch } from "./fts-search";

/** A mirrored issue with what enrichment stored for it (null until enriched). */
export type PropertyRow = {
  key: string;
  slim: string;
  data: string | null;
  source_updated: string | null;
  description?: string;
  comment_text?: string;
};

const indexedFields = {
  updated: "$.updated",
  status: "$.status",
  rank: "$.rank",
  priority: "$.priority",
  assignee_id: "$.assignee.id",
  project_key: "$.project.key",
} as const;

const indexedColumns = Object.keys(indexedFields);
const indexedSchema = indexedColumns.map((column) => `${column} TEXT NOT NULL DEFAULT ''`).join(", ");
const indexedBindings = indexedColumns.map((column) => `$${column}`).join(", ");
const indexedAssignments = indexedColumns.map((column) => `${column} = $${column}`).join(", ");
const text = (value: unknown) => typeof value === "string" ? value : "";

/** Separates heavy search text from slim JSON and extracts the fields indexed by SQLite. */
function splitSlim(slim: unknown) {
  const record = slim && typeof slim === "object" && !Array.isArray(slim)
    ? (slim as {
        description?: unknown; commentText?: unknown; updated?: unknown; status?: unknown; rank?: unknown;
        priority?: unknown; assignee?: { id?: unknown }; project?: { key?: unknown };
      })
    : undefined;
  const hasText = !!record && (Object.hasOwn(record, "description") || Object.hasOwn(record, "commentText"));
  const { description, commentText, ...rest } = hasText ? record : {};
  return {
    slim: JSON.stringify(hasText ? rest : slim),
    hasText,
    description: text(description),
    commentText: text(commentText),
    indexed: {
      updated: text(record?.updated),
      status: text(record?.status),
      rank: text(record?.rank),
      priority: text(record?.priority),
      assignee_id: text(record?.assignee?.id),
      project_key: text(record?.project?.key),
    },
  };
}

export type IssueMigrationProgress = {
  phase: "migrating";
  label: string;
  completed: number;
  total: number;
};

type Held<Row> = Row & { held: string | null };

/**
 * The mirror's issues and which boards hold them. In Jira an issue sits on every board whose filter holds it (a team board and a
 * squad board over one project share issues), so membership is many-to-many: one row per issue and board, written only when that
 * board's sync reads the issue and swept by that board's full sync. An issue's content is one row however many boards hold it.
 *
 * An issue no board holds (one linked from a board issue, a parent in another project, one the inbox names) is kept as content
 * with no membership once something asks for it by key, as Linear hydrates a model its sync didn't bring (`hydrateModel`). It
 * is listed with `boards: []`, so it opens anywhere but sits on no board, and it leaves when Jira deletes it.
 *
 * This is the one place membership is decided. Reads send each issue with `boards`: the configured boards that hold it, in the
 * sidebar's order.
 */
export function issueStore(db: Database, onProgress?: (progress: IssueMigrationProgress) => void) {
  migrateIssueStore(db, onProgress);
  migrateIssueRevisions(db);
  const ftsSearch = createFtsSearch(db);
  const upsert = db.query(
    // A poll page fetched before a write must not replace the newer row the write's refresh saved.
    `INSERT INTO issues (key, slim, full, description, comment_text, ${indexedColumns.join(", ")})
     VALUES ($key, $slim, $full, $description, $comment_text, ${indexedBindings})
     ON CONFLICT(key) DO UPDATE SET
       slim = excluded.slim, full = excluded.full, description = excluded.description, comment_text = excluded.comment_text,
       ${indexedColumns.map((column) => `${column} = excluded.${column}`).join(", ")}
     WHERE excluded.updated >= issues.updated`,
  );
  const member = db.query<{ seen: number }, [string, number]>("SELECT seen FROM issue_boards WHERE key = ? AND board = ?");
  const see = db.query(
    `INSERT INTO issue_boards (key, board, seen) VALUES (?, ?, ?)
     ON CONFLICT(key, board) DO UPDATE SET seen = excluded.seen WHERE seen < excluded.seen`,
  );
  const boardsOfKey = db.query<{ board: number }, [string]>("SELECT board FROM issue_boards WHERE key = ? ORDER BY board");
  const updatedOf = db.query<{ updated: string }, [string]>("SELECT updated FROM issues WHERE key = ?");
  const updateSlim = db.query(`UPDATE issues SET slim = $slim, ${indexedAssignments} WHERE key = $key`);
  const updateSlimWithText = db.query(
    `UPDATE issues SET slim = $slim, ${indexedAssignments}, description = $description, comment_text = $comment_text WHERE key = $key`,
  );
  const boardsOf = (key: string) => boardsOfKey.all(key).map((r) => r.board);
  const inList = (boards: readonly number[]) => boards.map((b) => Number(b)).filter(Number.isFinite).join(",") || "NULL";
  const heldBy = (boards: string) =>
    `(SELECT group_concat(m.board) FROM issue_boards m WHERE m.key = i.key AND m.board IN (${boards})) AS held`;
  const visible = (boards: string) =>
    `COALESCE((SELECT max((m.board IN (${boards})) IS TRUE) FROM issue_boards m WHERE m.key = i.key), 1)`;
  const allBoardsConfigured = (boards: readonly number[], ids: string) =>
    boards.length > 0 &&
    !db.query<{ found: number }, []>(`SELECT 1 AS found FROM issue_boards WHERE board NOT IN (${ids}) LIMIT 1`).get();
  const fastSlimsQuery = db.query<{ key: string; slim: string; board: number | null }, []>(
    "SELECT i.key, i.slim, m.board FROM issues i LEFT JOIN issue_boards m ON m.key = i.key ORDER BY i.rowid",
  );
  const fastSearchTextQuery = db.query<{ key: string; description: string; comments: string }, []>(
    "SELECT i.key, i.description, i.comment_text AS comments FROM issues i WHERE i.description <> '' OR i.comment_text <> ''",
  );
  const fastPropertyProgressQuery = db.query<{ total: number; pending: number; errors: number }, []>(
    `SELECT
       count(*) AS total,
       COALESCE(sum(CASE WHEN p.source_updated IS NULL OR p.source_updated <> i.updated THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(sum(CASE WHEN p.source_updated = i.updated AND instr(p.data, '"errors"') > 0
         THEN CASE WHEN json_array_length(p.data, '$.errors') > 0 THEN 1 ELSE 0 END ELSE 0 END), 0) AS errors
     FROM issues i
     LEFT JOIN issue_properties p ON p.key = i.key`,
  );
  const boardOrder = (boards: readonly number[]) => new Map(boards.map((b, i) => [b, i]));
  const orderedBoards = (held: string | null, order: ReadonlyMap<number, number>) => {
    if (!held) return [];
    if (!held.includes(",")) return [Number(held)];
    return held.split(",").map(Number).sort((a, b) => order.get(a)! - order.get(b)!);
  };
  const listedRows = <Row>(boards: readonly number[], columns: string, join = "") =>
    db.query<Held<Row>, []>(
      `SELECT ${columns}, group_concat(CASE WHEN m.board IN (${inList(boards)}) THEN m.board END) AS held
       FROM issues i ${join}
       LEFT JOIN issue_boards m ON m.key = i.key
       GROUP BY i.rowid
       HAVING held IS NOT NULL OR count(m.board) = 0`,
    ).all();
  const boardProjection = (boards: readonly number[]) => {
    const order = boardOrder(boards);
    const cache = new Map<string | null, { boards: number[]; prefix: string }>();
    return (held: string | null) => {
      let projection = cache.get(held);
      if (!projection) {
        const boards = orderedBoards(held, order);
        projection = { boards, prefix: `{"boards":${JSON.stringify(boards)}` };
        cache.set(held, projection);
      }
      return projection;
    };
  };
  /** Each issue on one of `boards`, and every issue kept on no board, with the boards that hold it in `boards`' order. */
  const listed = <Row extends { key: string; slim: string }>(boards: readonly number[], columns: string, join: string) => {
    const project = boardProjection(boards);
    const raw = listedRows<Row>(boards, columns, join) as (Held<Row> & { boards: number[] })[];
    for (const row of raw) {
      const { prefix, boards } = project(row.held);
      row.boards = boards.slice();
      row.slim = prefixSlim(prefix, row.slim);
    }
    return raw;
  };
  const revision = db.query<{ revision: number; minRevision: number }, []>(
    "SELECT revision, min_revision AS minRevision FROM mirror_revision WHERE id = 1",
  );
  return {
    ftsSearch,
    revision: () => revision.get()!,
    /** Changing the configured boards changes the projection even for issues no Jira sync has touched. */
    setRevisionBoards(boards: readonly number[]) {
      db.transaction(() => {
        const params = { boards: JSON.stringify(boards) };
        db.query("UPDATE mirror_revision SET boards = $boards WHERE id = 1 AND boards IS NULL").run(params);
        const changed = db.query(`
          UPDATE mirror_revision SET boards = $boards, revision = revision + 1, min_revision = revision + 1
          WHERE id = 1 AND boards IS NOT $boards
        `).run(params).changes;
        if (changed) db.run("DELETE FROM issue_revisions");
      })();
    },
    /** A board's sync read the issue: it is on that board as of `seen`. Returns whether that is new. */
    see(key: string, board: number, seen: number) {
      const known = member.get(key, board);
      if (!known || known.seen < seen) see.run(key, board, seen);
      return !known;
    },
    /** Without a board to say otherwise, an issue made from a board's composer starts on that board: when no configured board
     *  holds it yet, `board` does until that board's own sync says. Jira's board search lags a fresh create, so it isn't asked. */
    claim(key: string, board: number, configured: readonly number[]) {
      if (!configured.includes(board) || boardsOf(key).some((b) => configured.includes(b))) return;
      see.run(key, board, Date.now());
    },
    /** Saves the issue's content when it is new or no older than the saved copy. A board's sync says first that the board holds
     *  it (`see`); saved alone, an issue no board holds is kept on none. */
    put(row: { key: string; slim: unknown; full: unknown }) {
      const split = splitSlim(row.slim);
      upsert.run({
        key: row.key,
        slim: split.slim,
        full: JSON.stringify(row.full),
        description: split.description,
        comment_text: split.commentText,
        ...split.indexed,
      });
    },
    replaceSlim(key: string, slim: unknown) {
      const split = splitSlim(slim);
      const fields = { key, slim: split.slim, ...split.indexed };
      if (split.hasText) updateSlimWithText.run({ ...fields, description: split.description, comment_text: split.commentText });
      else updateSlim.run(fields);
    },
    updated: (key: string) => updatedOf.get(key)?.updated ?? "",
    boardsOf,
    count: (board: number) =>
      db.query<{ n: number }, [number]>("SELECT count(*) AS n FROM issue_boards WHERE board = ?").get(board)!.n,
    /** After a full sync of `board` that started at `since`: issues it no longer holds leave it, and one that just left its last
     *  board leaves the mirror. Issues kept on no board aren't this board's to sweep. Returns how many left the board. */
    sweep(board: number, since: number) {
      return db.transaction(() => {
        const gone = db
          .query<{ key: string }, [number, number]>("DELETE FROM issue_boards WHERE board = ? AND seen < ? RETURNING key")
          .all(board, since);
        const orphan = db.query("DELETE FROM issues WHERE key = $key AND NOT EXISTS (SELECT 1 FROM issue_boards WHERE key = $key)");
        for (const { key } of gone) orphan.run({ key });
        return gone.length;
      })();
    },
    /** On start: boards no longer configured let go of their issues. An issue only they held leaves the mirror; one a configured
     *  board holds stays on it, and one kept on no board stays kept. Returns the boards let go. With no board configured (setup
     *  not finished, settings unreadable) nothing is let go: that is no reason to empty the cache. */
    forgetBoards(configured: readonly number[]): number[] {
      if (!configured.length) return [];
      return db.transaction(() => {
        const kept = inList(configured);
        const gone = db
          .query<{ board: number }, []>(`SELECT DISTINCT board FROM issue_boards WHERE board NOT IN (${kept})`)
          .all()
          .map((r) => r.board);
        // Issues first: once their memberships go, an issue only a dropped board held looks like one kept on no board.
        db.run(
          `DELETE FROM issues WHERE key IN (SELECT key FROM issue_boards)
             AND key NOT IN (SELECT key FROM issue_boards WHERE board IN (${kept}))`,
        );
        db.run(`DELETE FROM issue_boards WHERE board NOT IN (${kept})`);
        return gone;
      })();
    },
    remove(key: string) {
      db.transaction(() => {
        db.query("DELETE FROM issue_boards WHERE key = ?").run(key);
        db.query("DELETE FROM issues WHERE key = ?").run(key);
      })();
    },
    rowsOn: (board: number) =>
      db
        .query<{ key: string; slim: string; full: string }, [number]>(
          "SELECT i.key, i.slim, i.full FROM issues i JOIN issue_boards m ON m.key = i.key WHERE m.board = ?",
        )
        .all(board),
    projectKeys: () =>
      db.query<{ project_key: string }, []>("SELECT DISTINCT project_key FROM issues WHERE project_key <> ''")
        .all()
        .map((row) => row.project_key),
    rowsByKeys: (keys: string[]) =>
      keys.length
        ? db
            .query<{ key: string; slim: string; full: string }, string[]>(
              `SELECT key, slim, full FROM issues WHERE key IN (${keys.map(() => "?").join(",")})`,
            )
            .all(...keys)
        : [],
    /** Every issue on the configured `boards`, and every issue kept on no board, as JSON with its `boards`. Issues only on other
     *  boards (removed from the sidebar, until the next start forgets them) are left out. */
    slims(boards: readonly number[]) {
      const ids = inList(boards);
      if (allBoardsConfigured(boards, ids)) {
        const order = boardOrder(boards);
        const singlePrefix = new Map<number | null, string>([[null, '{"boards":[]']]);
        for (const b of boards) singlePrefix.set(b, `{"boards":[${b}]`);
        const rows = fastSlimsQuery.all();
        const out: string[] = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          let next = i + 1;
          if (next < rows.length && rows[next]!.key === row.key) {
            const held = row.board !== null ? [row.board] : [];
            while (next < rows.length && rows[next]!.key === row.key) {
              const b = rows[next]!.board;
              if (b !== null) held.push(b);
              next++;
            }
            held.sort((a, b) => order.get(a)! - order.get(b)!);
            out.push(prefixSlim(`{"boards":${JSON.stringify(held)}`, row.slim));
            i = next - 1;
          } else {
            out.push(prefixSlim(singlePrefix.get(row.board)!, row.slim));
          }
        }
        return out;
      }
      const project = boardProjection(boards);
      return listedRows<{ slim: string }>(boards, "i.slim").map(({ slim, held }) => prefixSlim(project(held).prefix, slim));
    },
    searchText(boards: readonly number[], key?: string): SearchTextEntries {
      const ids = inList(boards);
      const rows = key === undefined && allBoardsConfigured(boards, ids)
        ? fastSearchTextQuery.all()
        : db.query<{ key: string; description: string; comments: string }, string[]>(
            `SELECT i.key, i.description, i.comment_text AS comments
             FROM issues i WHERE ${key === undefined ? "" : "i.key = ? AND "}(${visible(ids)}) AND (i.description <> '' OR i.comment_text <> '')`,
          ).all(...(key === undefined ? [] : [key]));
      const entries: SearchTextEntries = {};
      for (const { key, description, comments } of rows) {
        if (key === "__proto__") Object.defineProperty(entries, key, {
          value: [description, comments], enumerable: true, configurable: true, writable: true,
        });
        else entries[key] = [description, comments];
      }
      return entries;
    },
    /** Enrichment progress computed directly in SQLite without reading or parsing every slim row in JS. */
    propertyProgress(boards: readonly number[]) {
      const ids = inList(boards);
      const row = allBoardsConfigured(boards, ids)
        ? fastPropertyProgressQuery.get()!
        : db
            .query<{ total: number; pending: number; errors: number }, []>(
              `SELECT
                 count(*) AS total,
                 COALESCE(sum(CASE WHEN p.source_updated IS NULL OR p.source_updated <> i.updated THEN 1 ELSE 0 END), 0) AS pending,
                 COALESCE(sum(CASE WHEN p.source_updated = i.updated AND instr(p.data, '"errors"') > 0
                   THEN CASE WHEN json_array_length(p.data, '$.errors') > 0 THEN 1 ELSE 0 END ELSE 0 END), 0) AS errors
               FROM issues i
               LEFT JOIN issue_properties p ON p.key = i.key
               WHERE ${visible(ids)}`,
            )
            .get()!;
      return { total: row.total, pending: row.pending, completed: row.total - row.pending, errors: row.errors };
    },
    /** The same issues with what enrichment stored for them (see `propertyEntries`), without heavy search text. */
    propertyRows: (boards: readonly number[]) =>
      listed<PropertyRow>(
        boards,
        "i.key, i.slim, p.data, p.source_updated",
        "LEFT JOIN issue_properties p ON p.key = i.key",
      ),
    /** Full property rows including search text, used only for the rare full-snapshot poll fallback. */
    propertyRowsWithText: (boards: readonly number[]) =>
      listed<PropertyRow>(
        boards,
        "i.key, i.slim, i.description, i.comment_text, p.data, p.source_updated",
        "LEFT JOIN issue_properties p ON p.key = i.key",
      ),
    propertyChanges(boards: readonly number[], after: number) {
      const ids = inList(boards);
      const order = boardOrder(boards);
      return db
        .query<Held<Omit<PropertyRow, "slim"> & { slim: string | null; rev: number }>, [number]>(
          `SELECT r.key, r.rev, i.slim, i.description, i.comment_text, p.data, p.source_updated, ${heldBy(ids)}
           FROM issue_revisions r
           LEFT JOIN issues i ON i.key = r.key AND r.deleted = 0 AND (${visible(ids)})
           LEFT JOIN issue_properties p ON p.key = i.key
           WHERE r.rev > ?`,
        )
        .all(after)
        .map(({ key, rev, slim, description, comment_text, data, source_updated, held }) => ({
          key, rev,
          row: slim === null
            ? undefined
            : { key, slim: withBoards(slim, orderedBoards(held, order)), description, comment_text, data, source_updated },
        }));
    },
  };
}
export type IssueStore = ReturnType<typeof issueStore>;

/** Of the mirror's meta keys, the sync state of boards no longer `configured` (when each last synced, its columns): forgotten
 *  with their issues, so a board put back later starts with a full sync, not an incremental one over an empty board. None
 *  with no board configured, as `forgetBoards`. */
export const droppedBoardMeta = (keys: readonly string[], configured: readonly number[]) =>
  !configured.length ? [] : keys.filter((k) => {
    const board = k.match(/^(?:full|inc|fields|config|sprints):(\d+)$/)?.[1];
    return board !== undefined && !configured.includes(Number(board));
  });

/** Optimal SQLite settings for the rebuildable Jira mirror cache (`cache.db`). */
export function configureCacheDatabase(db: Database) {
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA cache_size = -64000");
  db.run("PRAGMA mmap_size = 268435456");
  db.run("PRAGMA temp_store = MEMORY");
}

/** The issue's stored JSON with the boards that hold it. */
const prefixSlim = (prefix: string, slim: string) => `${prefix}${slim === "{}" ? "" : ","}${slim.slice(1)}`;
export const withBoards = (slim: string, boards: readonly number[]) =>
  prefixSlim(`{"boards":${JSON.stringify(boards)}`, slim);

/**
 * Creates the issue tables, and moves a cache from before per-board membership (one `board` and `seen` on each issue, which the
 * last board to sync overwrote) onto `issue_boards`, keeping every row. Idempotent. Returns whether it moved an old cache: that
 * one kept only the last board's claim to a shared issue, so every board needs a full sync to find the rest.
 */
export function migrateIssueStore(db: Database, onProgress?: (progress: IssueMigrationProgress) => void) {
  db.run(
    `CREATE TABLE IF NOT EXISTS issues (key TEXT PRIMARY KEY, slim TEXT NOT NULL, full TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', comment_text TEXT NOT NULL DEFAULT '', ${indexedSchema})`,
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS issue_boards (key TEXT NOT NULL, board INTEGER NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY (key, board)) WITHOUT ROWID",
  );
  db.run("CREATE INDEX IF NOT EXISTS issue_boards_board ON issue_boards (board, seen)");
  const columns = db
    .query<{ name: string }, []>("SELECT name FROM pragma_table_info('issues')")
    .all()
    .map((c) => c.name);
  if (!columns.includes("description")) {
    db.transaction(() => {
      db.run("ALTER TABLE issues ADD COLUMN description TEXT NOT NULL DEFAULT ''");
      db.run("ALTER TABLE issues ADD COLUMN comment_text TEXT NOT NULL DEFAULT ''");
      db.run(
        `UPDATE issues SET
           description = COALESCE(json_extract(slim, '$.description'), ''),
           comment_text = COALESCE(json_extract(slim, '$.commentText'), ''),
           slim = json_remove(slim, '$.description', '$.commentText')
         WHERE json_type(slim, '$.description') IS NOT NULL OR json_type(slim, '$.commentText') IS NOT NULL`,
      );
    })();
  }
  db.transaction(() => {
    const missing = indexedColumns.filter((column) => !columns.includes(column));
    if (missing.length) {
      const total = db.query<{ n: number }, []>("SELECT count(*) AS n FROM issues").get()!.n;
      const report = (completed: number) => {
        if (total) onProgress?.({ phase: "migrating", label: "Updating local database", completed, total });
      };
      report(0);
      for (const column of missing) db.run(`ALTER TABLE issues ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
      if (total) {
        const values = Object.entries(indexedFields).map(([column, path]) =>
          `${column} = COALESCE(slim ->> '${path}', '')`);
        db.run(`UPDATE issues SET ${values.join(", ")} WHERE json_valid(slim)`);
      }
      report(total);
    }
    db.run(`
      CREATE INDEX IF NOT EXISTS issues_updated ON issues (updated);
      CREATE INDEX IF NOT EXISTS issues_project_key ON issues (project_key);
      CREATE INDEX IF NOT EXISTS issues_status_rank ON issues (status, rank);
    `);
  })();
  if (!columns.includes("board")) return false;
  db.transaction(() => {
    db.run("INSERT OR IGNORE INTO issue_boards (key, board, seen) SELECT key, board, seen FROM issues");
    db.run("ALTER TABLE issues DROP COLUMN board");
    db.run("ALTER TABLE issues DROP COLUMN seen");
  })();
  return true;
}

/** Track changes at the write boundary, including PR reprojections and writes from a hot-reloaded mirror. */
function migrateIssueRevisions(db: Database) {
  db.transaction(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS issue_properties (
        key TEXT PRIMARY KEY, source_updated TEXT NOT NULL, synced INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mirror_revision (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, min_revision INTEGER NOT NULL, boards TEXT
      );
      INSERT OR IGNORE INTO mirror_revision (id, revision, min_revision) VALUES (1, 1, 1);
      CREATE TABLE IF NOT EXISTS issue_revisions (
        key TEXT PRIMARY KEY, rev INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS issue_revisions_rev ON issue_revisions (rev);
    `);
    const track = (name: string, event: string, key: string, when = "", deleted = 0) =>
      db.run(`
        CREATE TRIGGER IF NOT EXISTS track_${name} AFTER ${event} ${when ? `WHEN ${when}` : ""} BEGIN
          UPDATE mirror_revision SET revision = revision + 1 WHERE id = 1;
          INSERT INTO issue_revisions (key, rev, deleted)
            VALUES (${key}, (SELECT revision FROM mirror_revision WHERE id = 1), ${deleted})
            ON CONFLICT(key) DO UPDATE SET rev = excluded.rev, deleted = excluded.deleted;
        END
      `);
    db.run("DROP TRIGGER IF EXISTS track_issue_update");
    track("issue_insert", "INSERT ON issues", "NEW.key");
    track(
      "issue_update",
      "UPDATE OF slim, description, comment_text ON issues",
      "NEW.key",
      "OLD.slim IS NOT NEW.slim OR OLD.description IS NOT NEW.description OR OLD.comment_text IS NOT NEW.comment_text",
    );
    track("issue_delete", "DELETE ON issues", "OLD.key", "", 1);
    track("board_insert", "INSERT ON issue_boards", "NEW.key", "EXISTS (SELECT 1 FROM issues WHERE key = NEW.key)");
    track("board_delete", "DELETE ON issue_boards", "OLD.key", "EXISTS (SELECT 1 FROM issues WHERE key = OLD.key)");
    track("property_insert", "INSERT ON issue_properties", "NEW.key", "EXISTS (SELECT 1 FROM issues WHERE key = NEW.key)");
    track("property_update", "UPDATE OF data, source_updated ON issue_properties", "NEW.key",
      "(OLD.data IS NOT NEW.data OR OLD.source_updated IS NOT NEW.source_updated) AND EXISTS (SELECT 1 FROM issues WHERE key = NEW.key)");
    track("property_delete", "DELETE ON issue_properties", "OLD.key", "EXISTS (SELECT 1 FROM issues WHERE key = OLD.key)");
  })();
}
