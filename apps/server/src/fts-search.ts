import type { Database } from "bun:sqlite";

export type FtsSearchResult = { keys: string[] };

const FTS_SCHEMA_VERSION = "1";

/**
 * Turns arbitrary user input into a safe FTS5 prefix-match query.
 * Strips FTS5 syntax operators and wraps each term in double-quotes + `*`
 * so punctuation, hyphens (e.g. `KAN-123`), or quotes never cause SQLite syntax errors.
 */
export function buildFtsMatchQuery(raw: string): string | null {
  const terms = raw
    .trim()
    .split(/[\s"*:^()[\]{}]+/)
    .map((t) => t.replace(/[^\p{L}\p{N}_-]+/gu, ""))
    .filter((t) => t.length > 0);
  if (!terms.length) return null;
  return terms.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" ");
}

/**
 * Creates and maintains an FTS5 index (`issues_fts`) over issue keys, summaries,
 * descriptions, and comment text. Idempotent and safe on existing `cache.db` files.
 */
export function migrateFtsIndex(db: Database) {
  db.transaction(() => {
    db.run(`
      CREATE TABLE IF NOT EXISTS fts_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts USING fts5(
        key,
        summary,
        description,
        comment_text,
        tokenize = 'unicode61 remove_diacritics 2',
        prefix = '2 3'
      );
    `);

    const current = db.query<{ v: string }, []>("SELECT v FROM fts_meta WHERE k = 'version'").get()?.v;
    if (current !== FTS_SCHEMA_VERSION) {
      db.run("DELETE FROM issues_fts");
      db.run(`
        INSERT INTO issues_fts (key, summary, description, comment_text)
        SELECT key, COALESCE(json_extract(slim, '$.summary'), ''), description, comment_text
        FROM issues
      `);
      db.query("INSERT OR REPLACE INTO fts_meta (k, v) VALUES ('version', ?)").run(FTS_SCHEMA_VERSION);
    }

    db.run(`
      CREATE TRIGGER IF NOT EXISTS fts_issue_insert AFTER INSERT ON issues BEGIN
        INSERT INTO issues_fts (key, summary, description, comment_text)
        VALUES (NEW.key, COALESCE(json_extract(NEW.slim, '$.summary'), ''), NEW.description, NEW.comment_text);
      END;

      CREATE TRIGGER IF NOT EXISTS fts_issue_update AFTER UPDATE OF slim, description, comment_text ON issues
      WHEN OLD.slim IS NOT NEW.slim OR OLD.description IS NOT NEW.description OR OLD.comment_text IS NOT NEW.comment_text BEGIN
        DELETE FROM issues_fts WHERE key = OLD.key;
        INSERT INTO issues_fts (key, summary, description, comment_text)
        VALUES (NEW.key, COALESCE(json_extract(NEW.slim, '$.summary'), ''), NEW.description, NEW.comment_text);
      END;

      CREATE TRIGGER IF NOT EXISTS fts_issue_delete AFTER DELETE ON issues BEGIN
        DELETE FROM issues_fts WHERE key = OLD.key;
      END;
    `);
  })();
}

/**
 * Runs a BM25-ranked FTS5 prefix search scoped to configured `boards` (and unattached kept issues).
 * Key matches are boosted 10x, summaries 5x, descriptions 1.5x, comments 1x.
 */
export function createFtsSearch(db: Database) {
  migrateFtsIndex(db);
  return (boards: readonly number[], rawQuery: string, limit = 50): FtsSearchResult => {
    const match = buildFtsMatchQuery(rawQuery);
    if (!match) return { keys: [] };
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const ids = boards.map((b) => Number(b)).filter(Number.isFinite).join(",") || "NULL";
    const rows = db
      .query<{ key: string }, [string, number]>(
        `SELECT f.key
         FROM issues_fts f
         WHERE issues_fts MATCH ?
           AND (
             EXISTS (SELECT 1 FROM issue_boards m WHERE m.key = f.key AND m.board IN (${ids}))
             OR NOT EXISTS (SELECT 1 FROM issue_boards m WHERE m.key = f.key)
           )
         ORDER BY bm25(issues_fts, 10.0, 5.0, 1.5, 1.0)
         LIMIT ?`,
      )
      .all(match, safeLimit);
    return { keys: rows.map((r) => r.key) };
  };
}
