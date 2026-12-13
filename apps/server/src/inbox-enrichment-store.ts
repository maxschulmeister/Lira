/**
 * SQLite-backed cache of compact left-sidebar Inbox row summaries, keyed by (groupId, headId).
 * Lets `/api/inbox` attach pre-enriched subtitles, mention cues, settled state, and noise flags
 * on first paint so clicking a row never mutates or shifts the left sidebar.
 */
import type { Database } from "bun:sqlite";
import type { InboxRowEnrichment } from "@lira/shared/inbox-model";

export type StoredInboxEnrichment = {
  updatedAt: number;
  enrichment: InboxRowEnrichment;
};

/** Bump when the words a row's enrichment carries change: a summary stored under another version is computed again,
 *  so a row never keeps a sentence the app no longer writes. */
export const ENRICHMENT_VERSION = 2;

export function createInboxEnrichmentStore(db: Database, now = Date.now) {
  db.run(`
    CREATE TABLE IF NOT EXISTS inbox_enrichment (
      group_id TEXT NOT NULL,
      head_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      summary_json TEXT NOT NULL,
      PRIMARY KEY (group_id, head_id)
    )
  `);
  const readRow = db.query<{ updated_at: number; summary_json: string }, [string, string]>(
    "SELECT updated_at, summary_json FROM inbox_enrichment WHERE group_id = ? AND head_id = ?",
  );
  const writeRow = db.query(`
    INSERT INTO inbox_enrichment (group_id, head_id, updated_at, summary_json)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id, head_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      summary_json = excluded.summary_json
  `);
  const pruneOld = db.query(
    "DELETE FROM inbox_enrichment WHERE updated_at < ?",
  );
  let writes = 0;

  return {
    get(groupId: string, headId: string): StoredInboxEnrichment | undefined {
      const row = readRow.get(groupId, headId);
      if (!row) return undefined;
      try {
        const stored = JSON.parse(row.summary_json) as { v?: number; enrichment?: InboxRowEnrichment };
        if (stored.v !== ENRICHMENT_VERSION || !stored.enrichment) return undefined;
        return { updatedAt: row.updated_at, enrichment: stored.enrichment };
      } catch {
        return undefined;
      }
    },
    put(groupId: string, headId: string, enrichment: InboxRowEnrichment) {
      const ts = now();
      writeRow.run(groupId, headId, ts, JSON.stringify({ v: ENRICHMENT_VERSION, enrichment }));
      if (++writes % 100 === 0) {
        pruneOld.run(ts - 30 * 24 * 3_600_000);
      }
    },
  };
}

export type InboxEnrichmentStore = ReturnType<typeof createInboxEnrichmentStore>;
