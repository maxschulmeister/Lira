import { namesKey, renameIds, renameCommentIds } from "@lira/shared/jira-ops";
import type { Database } from "bun:sqlite";

export type JournalResult = { error?: string; retry?: boolean; [key: string]: unknown };
export type WriteSubmission =
  | { kind: "ops"; key: string; ops: import("@lira/shared/jira-ops").Op[]; board?: number; settle: boolean; resend: boolean }
  | { kind: "upload"; key: string; name: string; type: string; client: string; digest: string };
type Row = { seq: number; id: string; input: string; result: string | null; attempts: number; next_at: number; last_error: string | null };
export class WriteIdentityConflict extends Error {}

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const COMPACT_INTERVAL_MS = 60 * 60 * 1000;

/** Whether `input` references a local comment id `ref` (edit, delete, or reply parent). */
function namesLocalComment(input: WriteSubmission, ref: string): boolean {
  if (input.kind !== "ops") return false;
  return input.ops.some(
    (op) =>
      ((op.op === "comment.edit" || op.op === "comment.delete") && op.id === ref) ||
      (op.op === "comment" && op.parentId === ref),
  );
}

/** Ensures non-idempotent create/comment ops carry a deterministic dedupe key at the journal boundary. */
function stampClientIds(id: string, input: WriteSubmission): WriteSubmission {
  if (input.kind !== "ops") return input;
  let changed = false;
  const ops = input.ops.map((op, index) => {
    if ((op.op === "create" || op.op === "comment") && !op.client) {
      changed = true;
      return { ...op, client: `request:${id}:${index}` };
    }
    return op;
  });
  return changed ? { ...input, ops } : input;
}

/** One durable owner for accepted Jira writes and upload bytes. The ledger reconciles uncertain Jira answers. */
export function createWriteJournal({ db, execute, canWrite, scope, now = Date.now, retryMs = 5000, retentionMs = DEFAULT_RETENTION_MS }: {
  db: Database;
  scope: string;
  execute: (input: WriteSubmission, bytes: Uint8Array | null) => Promise<JournalResult>;
  canWrite: () => boolean;
  now?: () => number;
  retryMs?: number;
  retentionMs?: number;
}) {
  db.run(`CREATE TABLE IF NOT EXISTS write_jobs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, scope TEXT NOT NULL, input TEXT NOT NULL,
    bytes BLOB, result TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, accepted_at INTEGER NOT NULL, completed_at INTEGER, UNIQUE(scope,id)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS write_aliases (scope TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL,
    target TEXT NOT NULL, through_seq INTEGER, PRIMARY KEY(scope,kind,source))`);
  db.run("CREATE INDEX IF NOT EXISTS pending_write_jobs ON write_jobs(scope,seq) WHERE result IS NULL");
  const aliases = (kind: string, sequence = Number.MAX_SAFE_INTEGER) => new Map(db.query<{ source: string; target: string }, [string, string, number]>(
    "SELECT source,target FROM write_aliases WHERE scope=? AND kind=? AND (through_seq IS NULL OR through_seq>=?)")
    .all(scope, kind, sequence).map(row => [row.source, row.target]));
  const finish = db.transaction((row: Row, input: WriteSubmission, result: JournalResult) => {
    if (input.kind === "ops" && input.ops[0]?.op === "create" && result.error &&
      !(result.created && typeof result.created === "object" && input.key in result.created)) {
      db.query("INSERT OR REPLACE INTO write_aliases(scope,kind,source,target) VALUES (?,?,?,?)").run(scope, "refused", input.key, result.error);
    }
    if (input.kind === "ops" && result.error) {
      const createdMap = result.created && typeof result.created === "object" ? (result.created as Record<string, unknown>) : {};
      for (const op of input.ops) {
        if (op.op === "comment" && op.ref.startsWith("local-") && !(op.ref in createdMap)) {
          db.query("INSERT OR REPLACE INTO write_aliases(scope,kind,source,target) VALUES (?,?,?,?)").run(
            scope,
            "refused-comment",
            op.ref,
            result.error,
          );
        }
      }
    }
    if (input.kind === "ops" && result.created && typeof result.created === "object") {
      for (const [from, to] of Object.entries(result.created)) if (typeof to === "string")
        db.query("INSERT OR REPLACE INTO write_aliases(scope,kind,source,target,through_seq) VALUES (?,?,?,?,?)").run(
          scope, from === input.key ? "issue" : "comment", from, to,
          from === input.key || from.startsWith("local-") ? null :
            db.query<{ seq: number }, [string]>("SELECT MAX(seq) AS seq FROM write_jobs WHERE scope=?").get(scope)!.seq);

    }
    db.query("UPDATE write_jobs SET result=?,bytes=NULL,completed_at=? WHERE scope=? AND id=?")
      .run(JSON.stringify(result), now(), scope, row.id);
  });
  const find = db.query<Row, [string, string]>("SELECT seq,id,input,result,attempts,next_at,last_error FROM write_jobs WHERE scope=? AND id=?");
  const waiting = db.query<Row, [string]>("SELECT seq,id,input,result,attempts,next_at,last_error FROM write_jobs WHERE scope=? AND result IS NULL ORDER BY seq");
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let lastCompactedAt = 0;
  function compact(maxAgeMs = retentionMs): number {
    const cutoff = now() - maxAgeMs;
    const deleted = db
      .query("DELETE FROM write_jobs WHERE scope=? AND result IS NOT NULL AND completed_at IS NOT NULL AND completed_at < ?")
      .run(scope, cutoff).changes;
    lastCompactedAt = now();
    return deleted;
  }
  const schedule = (delay = 0) => {
    if (stopped || running) return;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void drain(); }, delay);
    timer.unref?.();
  };
  async function drain() {
    if (stopped || running) return running;
    running = (async () => {
      if (!canWrite()) return;
      // Keep writes to one issue in order; another issue's outage need not block the whole profile.
      const blocked = new Set<string>();
      const rows = waiting.all(scope);
      const isCreate = (row: Row) => {
        const input: WriteSubmission = JSON.parse(row.input);
        return input.kind === "ops" && input.ops[0]?.op === "create";
      };
      rows.sort((a, b) => Number(isCreate(b)) - Number(isCreate(a)));
      for (const row of rows) {
        if (stopped) break;
        const input: WriteSubmission = JSON.parse(row.input);
        const failed = [...aliases("refused")].find(([key]) => namesKey(input, key));
        if (failed) { finish.immediate(row, input, { key: input.key, error: `The issue ${failed[0]} was not created in Jira: ${failed[1]}` }); continue; }
        const failedComment = [...aliases("refused-comment")].find(([ref]) => namesLocalComment(input, ref));
        if (failedComment) {
          finish.immediate(row, input, { key: input.key, error: `The comment ${failedComment[0]} was not created in Jira: ${failedComment[1]}` });
          continue;
        }
        const resolvedKey = aliases("issue").get(input.key) ?? input.key;
        if (blocked.has(resolvedKey)) continue;
        const creating = input.kind === "ops" && input.ops[0]?.op === "create";
        const issueKeys = aliases("issue");
        const commentKeys = aliases("comment", row.seq);
        const pendingRows = waiting.all(scope);
        const dependencies = pendingRows.flatMap(other => {
          const job: WriteSubmission = JSON.parse(other.input);
          return job.kind === "ops" && job.ops[0]?.op === "create" && job.key !== input.key ? [job.key] : [];
        });
        const pendingComments = pendingRows.flatMap(other => {
          if (other.id === row.id) return [];
          const job: WriteSubmission = JSON.parse(other.input);
          if (job.kind !== "ops") return [];
          return job.ops.flatMap(op => op.op === "comment" && op.ref.startsWith("local-") ? [op.ref] : []);
        });
        if ((!creating && /-NEW\d+$/.test(input.key) && !issueKeys.has(input.key)) ||
          dependencies.some(key => !issueKeys.has(key) && namesKey(input, key)) ||
          pendingComments.some(ref => !commentKeys.has(ref) && namesLocalComment(input, ref))) {
          blocked.add(resolvedKey); continue;
        }
        if (row.next_at > now()) { blocked.add(resolvedKey); continue; }
        let result: JournalResult;
        const keys = aliases("issue"), comments = aliases("comment", row.seq);
        const create = input.kind === "ops" && input.ops[0]?.op === "create";
        const key = create ? input.key : keys.get(input.key) ?? input.key;
        const prepared = input.kind === "ops" ? {
          ...input, key, ops: renameCommentIds(renameIds(input.ops, keys), comments), resend: input.resend || row.attempts > 0,
        } : { ...input, key };
        try {
          const bytes = input.kind === "upload" ? db.query<{ bytes: Uint8Array | null }, [string, string]>(
            "SELECT bytes FROM write_jobs WHERE scope=? AND id=?").get(scope, row.id)?.bytes ?? null : null;
          // Persist the attempt before contacting Jira, so a crash before its answer still takes the replay path.
          db.query("UPDATE write_jobs SET attempts=attempts+1 WHERE scope=? AND id=?").run(scope, row.id);
          result = await execute(prepared, bytes);
          if (key !== input.key) result.created = { ...(result.created && typeof result.created === "object" ? result.created : {}), [input.key]: key };
        }
        catch { result = { error: "Jira did not answer. Lira will retry this saved write.", retry: true }; }
        if (result.retry) {
          db.query("UPDATE write_jobs SET next_at=?,last_error=? WHERE scope=? AND id=?")
            .run(now() + Math.min(retryMs * 2 ** Math.min(row.attempts, 4), 60000), result.error ?? "Jira did not answer.", scope, row.id);
          blocked.add(resolvedKey);
        } else {
          finish.immediate(row, input, result);
        }
      }
    })();
    try { await running; }
    finally {
      running = undefined;
      const pending = waiting.all(scope);
      if (!stopped && pending.length) {
        if (!canWrite()) {
          schedule(retryMs);
        } else {
          const ts = now();
          const futureWaits = pending.map(row => row.next_at - ts).filter(wait => wait > 0);
          const delay = futureWaits.length ? Math.min(retryMs, ...futureWaits) : retryMs;
          schedule(Math.max(50, delay));
        }
      }
      else if (!stopped && now() - lastCompactedAt >= COMPACT_INTERVAL_MS) compact();
    }
  }
  const insert = db.transaction((id: string, rawInput: WriteSubmission, bytes: Uint8Array | null) => {
    const input = stampClientIds(id, rawInput);
    const encoded = JSON.stringify(input), existing = find.get(scope, id);
    if (existing) {
      // Upload bytes are released after completion, so retain their digest with the immutable input.
      const identity = (value: WriteSubmission) => JSON.stringify(value.kind === "ops" ? { ...value, resend: false, settle: true } : value);
      if (identity(JSON.parse(existing.input)) !== identity(input)) throw new WriteIdentityConflict("A write ID was reused for a different request.");
      return;
    }
    db.query("INSERT INTO write_jobs(id,scope,input,bytes,accepted_at) VALUES (?,?,?,?,?)").run(id, scope, encoded, bytes, now());
  });
  compact();
  schedule();
  return {
    submit(id: string, input: WriteSubmission, bytes: Uint8Array | null = null) {
      insert.immediate(id, input, bytes);
      schedule();
      return status(id);
    },
    status,
    request: (id: string): WriteSubmission | undefined => {
      const row = find.get(scope, id);
      return row ? JSON.parse(row.input) : undefined;
    },
    pending: () => waiting.all(scope).map(row => ({ id: row.id, input: JSON.parse(row.input) as WriteSubmission, attempts: row.attempts, retryAt: row.next_at, error: row.last_error })),
    compact,
    drain,
    wake: () => schedule(0),
    async stop() { stopped = true; clearTimeout(timer); await running; },
  };
  function status(id: string) {
    const row = find.get(scope, id);
    if (!row) return undefined;
    return row.result === null
      ? { state: "pending" as const, id, attempts: row.attempts, retryAt: row.next_at, error: row.last_error }
      : { state: "completed" as const, id, result: JSON.parse(row.result) as JournalResult };
  }
}
export type WriteJournal = ReturnType<typeof createWriteJournal>;
