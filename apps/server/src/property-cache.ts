import type { Database } from "bun:sqlite";
import type { Board } from "@lira/shared/issue-model";
import { statusDates, type History } from "@lira/shared/issue-properties";
import type { jira as jiraRequest } from "./jira";
import { remoteLinkData, watcherList, type PropertyEnrichment, type RemoteLinks } from "./issue-projection";
import { recentlyTouchedDue, SYNC_POLICY, type SyncPolicy } from "./sync-scheduler";

type PropertyCacheOptions = {
  db: Database;
  jira: typeof jiraRequest;
  boards: () => readonly Board[];
  maxAgeMs: number;
  policy?: SyncPolicy;
};

const IDLE_SCAN_MS = 30_000;

export function createPropertyCache({ db, jira, boards, maxAgeMs, policy = SYNC_POLICY }: PropertyCacheOptions) {
  let nextScan = 0;
  const issueChanged = () => { nextScan = 0; };
  function save(key: string, sourceUpdated: string, data: PropertyEnrichment) {
    db.query(`INSERT INTO issue_properties (key, source_updated, synced, data) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET source_updated = excluded.source_updated, synced = excluded.synced, data = excluded.data`).run(
      key, sourceUpdated, Date.now(), JSON.stringify(data),
    );
  }

  function storeWatchers(key: string, watchers: ReturnType<typeof watcherList>) {
    const old = db
      .query<{ data: string; source_updated: string }, [string]>(
        "SELECT data,source_updated FROM issue_properties WHERE key = ?",
      )
      .get(key);
    // A write's watcher refresh does not make the old status dates current.
    save(key, old?.source_updated ?? "", { ...(old ? JSON.parse(old.data) : {}), ...watchers });
  }

  /** Jira doesn't bump `updated` when a web link is added, so every fresh read of an issue's remote links updates the
   * property cache the Links filter reads (R2-D1). True when they changed. */
  function storeRemoteLinks(key: string, links: RemoteLinks): boolean {
    const row = db
      .query<{ data: string }, [string]>("SELECT data FROM issue_properties WHERE key = ?")
      .get(key);
    if (!row) return false;
    const data = JSON.parse(row.data);
    if (
      JSON.stringify(data.remoteLinks ?? []) === JSON.stringify(links.remoteLinks) &&
      JSON.stringify(data.linkTitles ?? {}) === JSON.stringify(links.linkTitles)
    )
      return false;
    db.query("UPDATE issue_properties SET data = ? WHERE key = ?").run(
      JSON.stringify({ ...data, ...links }),
      key,
    );
    issueChanged();
    return true;
  }

  let enriching = false;
  let pending = 0;

  /** Extra reads never sit on the board's request path. Cache them across process restarts. */
  async function enrichProperties() {
    const now = Date.now();
    if (enriching || now < nextScan) return;
    const touched = recentlyTouched(db, policy, now);
    const recent = [...touched, ...missingLinkTitles(db)];
    const due = db
      .query<{ key: string; linksOnly: number }, [number, number, string, number, number, string]>(
        `SELECT i.key,
          (p.key IS NOT NULL AND p.source_updated = json_extract(i.slim,'$.updated') AND p.synced >= ?
            AND NOT (json_array_length(p.data,'$.errors') > 0 AND p.synced < ?) AND i.key IN (SELECT value FROM json_each(?))) AS linksOnly
        FROM issues i LEFT JOIN issue_properties p ON p.key=i.key
      WHERE p.key IS NULL OR p.source_updated != json_extract(i.slim,'$.updated') OR p.synced < ?
        OR (json_array_length(p.data,'$.errors') > 0 AND p.synced < ?)
        OR i.key IN (SELECT value FROM json_each(?))`,
      )
      .all(
        now - maxAgeMs, now - 15 * 60000, JSON.stringify(policy.recentRecheckLinksOnly ? touched : []),
        now - maxAgeMs, now - 15 * 60000, JSON.stringify(recent),
      );
    if (!due.length) {
      nextScan = now + IDLE_SCAN_MS;
      return;
    }
    enriching = true;
    pending = due.length;
    // An issue due only as recently touched has its web links re-read, and keeps its watchers and status dates.
    const linksOnly = due.filter((row) => row.linksOnly);
    const rows = due.filter((row) => !row.linksOnly);
    const byStatus = new Map(
      boards().flatMap((board) => board.columns.flatMap((column) => column.statuses.map(({ id, category }) => [id, category] as const))),
    );
    try {
      for (const row of linksOnly) {
        const old = db
          .query<{ source_updated: string }, [string]>(`SELECT p.source_updated FROM issue_properties p
            JOIN issues i ON i.key = p.key WHERE p.key = ? AND p.source_updated = json_extract(i.slim,'$.updated')`)
          .get(row.key);
        if (!old) {
          pending--;
          continue;
        }
        // A failed read keeps the links it had; the issue is due again on the next gap.
        const links = await jira<any[]>(`/rest/api/3/issue/${encodeURIComponent(row.key)}/remotelink`, {
          signal: AbortSignal.timeout(30000),
        }).then(remoteLinkData, () => undefined);
        const current = db
          .query<{ data: string }, [string, string]>(`SELECT p.data FROM issue_properties p JOIN issues i ON i.key = p.key
            WHERE p.key = ? AND p.source_updated = ? AND p.source_updated = json_extract(i.slim,'$.updated')`)
          .get(row.key, old.source_updated);
        if (current) save(row.key, old.source_updated, { ...JSON.parse(current.data), ...links });
        pending--;
      }
      for (let offset = 0; offset < rows.length; offset += 500) {
        const keys = rows.slice(offset, offset + 500).map((row) => row.key);
        const batch = db
          .query<{ key: string; full: string; slim: string }, [string]>(`SELECT i.key,i.full,i.slim
            FROM json_each(?) due JOIN issues i ON i.key = due.value ORDER BY CAST(due.key AS INTEGER)`)
          .all(JSON.stringify(keys))
          .map((r) => ({ ...r, raw: JSON.parse(r.full), issue: JSON.parse(r.slim) }));
        pending -= keys.length - batch.length;
        if (!batch.length) continue;
        const histories = new Map<string, History[]>();
        let historyError = false;
        try {
          let nextPageToken: string | undefined;
          do {
            // POST is Jira's documented bulk READ endpoint. It changes no issues.
            const page = await jira("/rest/api/3/changelog/bulkfetch", {
              method: "POST",
              signal: AbortSignal.timeout(30000),
              body: JSON.stringify({
                issueIdsOrKeys: batch.map((r) => r.key),
                fieldIds: ["status"],
                maxResults: 1000,
                ...(nextPageToken ? { nextPageToken } : {}),
              }),
            });
            for (const entry of page.issueChangeLogs ?? [])
              histories.set(entry.issueId, [
                ...(histories.get(entry.issueId) ?? []),
                ...entry.changeHistories,
              ]);
            nextPageToken = page.nextPageToken;
          } while (nextPageToken);
        } catch (e) {
          historyError = true;
          console.error("[properties] status history:", String(e).slice(0, 200));
        }
        const queue = [...batch];
        await Promise.all(
          Array.from({ length: 4 }, async () => {
            for (let row; (row = queue.shift());) {
              const errors: string[] = [];
              const data: PropertyEnrichment = { status: row.issue.status };
              if (historyError) errors.push("Status history unavailable");
              else
                Object.assign(
                  data,
                  statusDates(
                    row.raw.fields.created,
                    row.issue.status,
                    histories.get(row.raw.id) ?? [],
                    (id) => byStatus.get(id),
                  ),
                );
              try {
                const watches = row.raw.fields.watches;
                const w =
                  watches?.watchCount === 0
                    ? { watchCount: 0, watchers: [] }
                    : await jira(`/rest/api/3/issue/${encodeURIComponent(row.key)}/watchers`, {
                        signal: AbortSignal.timeout(30000),
                      });
                Object.assign(data, watcherList(w));
                if (!data.watchersComplete)
                  errors.push("Watcher list restricted by Jira permissions");
              } catch {
                data.watchersComplete = false;
                errors.push("Watcher list unavailable");
              }
              try {
                // Jira web links live outside the search fields; the Links filter matches them too.
                Object.assign(
                  data,
                  remoteLinkData(
                    await jira<any[]>(`/rest/api/3/issue/${encodeURIComponent(row.key)}/remotelink`, {
                      signal: AbortSignal.timeout(30000),
                    }),
                  ),
                );
              } catch {
                errors.push("Web links unavailable");
              }
              if (errors.length) data.errors = errors;
              db.query(`INSERT INTO issue_properties (key, source_updated, synced, data)
                SELECT key, ?, ?, ? FROM issues WHERE key = ? AND slim = ? AND full = ?
                ON CONFLICT(key) DO UPDATE SET source_updated = excluded.source_updated,
                  synced = excluded.synced, data = excluded.data`).run(
                row.issue.updated, Date.now(), JSON.stringify(data), row.key, row.slim, row.full,
              );
              pending--;
            }
          }),
        );
      }
    } finally {
      enriching = false;
    }
  }

  return {
    enrich: enrichProperties,
    issueChanged,
    get pending() { return pending; },
    storeRemoteLinks,
    storeWatchers,
  };
}

/** People add web links right after creating or editing an issue, which Jira doesn't count as an update: rows enriched
 * within 15 min of their last update are due again, a minute after the update at first and up to three minutes apart as the
 * update ages (`recentlyTouchedDue`, R2-D1).
 * ponytail: later links reach the cache when the issue is opened or on the 6 h sweep; widen the window if that's too slow. */
const recentlyTouched = (db: Database, policy: SyncPolicy, now = Date.now()): string[] =>
  db
    .query<{ key: string; updated: string; synced: number }, [number]>(
      `SELECT p.key,json_extract(i.slim,'$.updated') AS updated,p.synced FROM issue_properties p JOIN issues i ON i.key=p.key
    WHERE p.synced < ? AND p.source_updated = json_extract(i.slim,'$.updated')`,
    )
    .all(now - policy.recentRecheckMs.min)
    .filter((r) => recentlyTouchedDue(policy, Date.parse(r.updated), r.synced, now))
    .map((r) => r.key);

/** Rows cached before the property cache kept web-link titles (R3-board-D3) have links but no `linkTitles`: they are due
 * at once, so a title set in Jira reaches the card without opening the issue or waiting for the 6 h sweep. */
const missingLinkTitles = (db: Database): string[] =>
  db
    .query<{ key: string }, []>(
      `SELECT key FROM issue_properties
    WHERE json_array_length(data,'$.remoteLinks') > 0 AND json_type(data,'$.linkTitles') IS NULL`,
    )
    .all()
    .map((r) => r.key);
