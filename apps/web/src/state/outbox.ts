import { type Full, type Issue } from "@lira/shared/issue-model";
import { DESCRIPTION_CONFLICT, mergeOps, opsFor, renameCommentIds, renameIds, type Op, type Side } from "@lira/shared/jira-ops";
import { assertNever, classifyWriteResponse, type ReceiptProgress } from "@lira/shared/write-transport";
import { NoAnswer, Unreachable, withoutLocalMedia } from "./jira-media";


/** Browser submission staging. Merges optimistic edits, preserves the undo window and prepares local files.
 * After the server acknowledges a request, its durable journal owns retries; this module only follows the receipt. */

/** `hold`: a status change made soon after the issue's last waits until then, so the rest of a burst reaches Jira as one
 *  transition (R2-issue-fields-D13). */
type Job = {
  key: string;
  /** The board a new issue was made on; none for an issue no board holds. */
  board?: number;
  ops: Op[];
  started?: boolean;
  accepted?: boolean;
  receiving?: boolean;
  response?: Response;
  requestId?: string;
  cancelled?: boolean;
  hold?: number;
  /** Jira couldn't tell yet whether an earlier send went through: tries so far, and when to send it again. */
  tries?: number;
  retryAt?: number;
  /** Follow-up job split from a create whose settle was skipped: reread Jira once upload-only ops finish. */
  settleAfterUpload?: boolean;
};
/** The server's answer to a write. */
export type WriteResult = {
  error?: string;
  key?: string;
  created?: Record<string, string>;
  others?: Issue[];
  /** Other issues Jira no longer has (sub-issues deleted with their parent). */
  gone?: string[];
  issue?: Issue | null;
  full?: Full | null;
  /** Issues whose fresh copy the server didn't wait for: Jira has the write, and the outbox reads them again. */
  unsettled?: string[];
};
/** A write Jira answered. `created`: app ids (the issue's key, new comment ids) → Jira's; `refused`: a create Jira refused;
 *  `describes`: the write carried a description. */
export type Answer = {
  key: string;
  ops: Op[];
  result: WriteResult;
  created: Map<string, string>;
  refused: boolean;
  describes: boolean;
  requestId?: string;
};
export type OutboxPorts = {
  /** `POST /api/issues/:key/ops`. Rejects when the server can't be reached; a 503 means Jira couldn't settle the write yet. */
  post(key: string, body: object, accepted?: () => void, progress?: (status: ReceiptProgress) => void): Promise<Response>;
  /** Uploads the files a job places and returns the ops to send (jira-media's prepareOps). Rejects with `Unreachable` when
   *  the server can't be reached, with `NoAnswer` when Jira didn't answer an upload, and with any other error when a file
   *  can't be sent (Jira refused it). */
  prepare(key: string, ops: Op[]): Promise<Op[]>;
  /** Whether `ops` place a file an editor here is still uploading (jira-media's uploadingIn): the job waits for it. */
  uploading?(ops: Op[]): boolean;
  clock: {
    now(): number;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(timer: unknown): void;
  };

};
export type OutboxEvents = {
  /** The number of queued writes changed. */
  pending(count: number): void;
  /** A status line for the footer. */
  status(text: string): void;
  /** The lira server can't be reached while sending `key`'s write (it goes again until it can); null once it answers. */
  unreachable(key: string | null): void;
  /** Jira couldn't settle `key`'s write; it goes again later. `shown`: it has failed often enough to show as an error. */
  retrying(key: string, text: string, shown: boolean): void;
  /** A job of only attachment changes left nothing to send: its files were uploaded before they were placed. */
  uploadsOnly(key: string): void;
  answered(answer: Answer): void | Promise<void>;
  /** Another tab saved the Jira key of an issue it created. */
  moved(from: string, to: string): void;

};

// ponytail: fixed backoff (5 s doubling to 1 min) and error after 4 tries; tune if outages need other pacing.
const RETRY_WAIT = 5000,
  RETRY_WAIT_MAX = 60_000,
  RETRY_SHOWN = 4,
  UNREACHABLE_WAIT = 5000;
// ponytail: fixed 400 ms debounce on the rest of a burst of status writes; tune if bursts need other pacing.
const STATUS_HOLD = 400;
/**
 * Jira can't restore a deleted comment's id, time or thread, so a comment delete waits out the undo window and ⌘Z
 * simply cancels it, leaving the comment where it was (R1-D16). The comment is hidden locally meanwhile.
 */
const COMMENT_UNDO_WINDOW = 8000;

// Unsubmitted drafts are guarded on unload; accepted requests no longer depend on this window.
export function createOutbox(ports: OutboxPorts, events: OutboxEvents) {
  const { clock } = ports;
  const sleep = (ms: number) => new Promise<void>((resolve) => clock.setTimeout(resolve, ms));
  const outbox: Job[] = [];
  /** App ids (new issue keys, new comment ids) that Jira has since replaced. Kept apart: comment ids are plain numbers. */
  const jiraKeys = new Map<string, string>(),
    jiraComments = new Map<string, string>();
  const heldDeletes = new Map<string, unknown>();
  /** When each issue's status last changed, to tell a burst's later changes from a lone one. */
  const statusChanged = new Map<string, number>();
  const currentKey = (key: string) => jiraKeys.get(key) ?? key;
  const drop = (key: string) => {
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i]!.key === key) outbox.splice(i, 1);
  };

  function holdCommentDeletes(key: string, board: number | undefined, ops: Op[]): Op[] {
    let changed = false;
    const kept = ops.filter((op) => {
      if (op.op === "comment" && heldDeletes.has(op.ref)) {
        clock.clearTimeout(heldDeletes.get(op.ref));
        heldDeletes.delete(op.ref);
        changed = true;
        return false;
      }
      if (op.op !== "comment.delete") return true;
      clock.clearTimeout(heldDeletes.get(op.id));
      heldDeletes.set(
        op.id,
        clock.setTimeout(() => {
          heldDeletes.delete(op.id);
          outbox.push({ key: currentKey(key), board, ops: [op] });
          flush();
        }, COMMENT_UNDO_WINDOW),
      );
      changed = true;
      return false;
    });
    if (changed) events.pending(outbox.length + heldDeletes.size);
    return kept;
  }

  function learnKeys(keys: Record<string, string> = {}) {
    let learned = false;
    for (const [from, to] of Object.entries(keys))
      if (!jiraKeys.has(from)) {
        jiraKeys.set(from, to);
        learned = true;
        events.moved(from, to);
      }
    return learned;
  }

  let reconnect: (() => void) | undefined;
  /** An unreachable server means nothing reached Jira: the same send goes again until it answers, every 5 s or as soon as
   *  `retryNow` says the connection is back. Any other failure rejects. */
  async function reach<T>(key: string, send: () => Promise<T>): Promise<T> {
    for (let failed = false; ; failed = true)
      try {
        const answer = await send();
        if (failed) events.unreachable(null);
        return answer;
      } catch (e) {
        if (!(e instanceof Unreachable)) throw e;
        events.unreachable(key);
        await new Promise<void>((resolve) => {
          const timer = clock.setTimeout(resolve, UNREACHABLE_WAIT);
          reconnect = () => (clock.clearTimeout(timer), resolve());
        });
        reconnect = undefined;
      }
  }
  /** Answers per issue, so a slow read of Jira's copy never settles over a later write's answer. */
  const answers = new Map<string, number>();
  /**
   * Jira has the write, but its copy was slow to read: the write counts as saved, and Jira's copy is read again apart from
   * the queue, so the edit still settles to it (R3-palette-shortcuts-D7). An empty write only reads (the server waits for it).
   */
  async function reread(key: string, board: number | undefined) {
    const startKey = currentKey(key);
    const seen = answers.get(startKey);
    try {
      const response = await ports.post(startKey, { ops: [], ...(board === undefined ? {} : { board }) });
      const result: WriteResult = await response.json();
      if (!response.ok || result.error || result.issue === undefined || answers.get(currentKey(startKey)) !== seen) return;
      events.answered({ key: currentKey(startKey), ops: [], result, created: new Map(), refused: false, describes: false });
    } catch {
      // Unreachable: the edit stays shown as made until the issue's next write settles it.
    }
  }
  let flushing = false,
    wake: (() => void) | undefined;
  /** Sends queued jobs one at a time until none is left. */
  async function run() {
    // A write made while the loop waits on a retry goes now.
    if (flushing) return wake?.();
    flushing = true;
    try {
      while (outbox.length) {
        // A pending receipt, retry or file preparation holds only its own issue's later drafts.
        const now = clock.now(),
          cooling = new Set(
            outbox.flatMap((job) =>
              job.retryAt! > now || (job.receiving && !job.response) || ports.uploading?.(job.ops) ? [currentKey(job.key)] : [],
            ),
          );
        const index = outbox.findIndex(
          (job) => !cooling.has(currentKey(job.key)),
        );
        if (index < 0) {
          {
            // The issue's later jobs, behind the one cooling, have no retry time of their own: they don't make the wait 0 ms.
            const next = Math.min(...outbox.map((job) => job.retryAt ?? Infinity));
            await new Promise<void>((resolve) => {
              wake = resolve;
              clock.setTimeout(resolve, Math.min(next - now, 1000));
            });
            wake = undefined;
          }
          continue;
        }
        if (index > 0) outbox.unshift(...outbox.splice(index, 1));
        const job = outbox[0]!;
        // Later status changes merge into a held job; the wait restarts with each.
        if (job.hold && job.hold > clock.now()) {
          await sleep(job.hold - clock.now());
          continue;
        }
        job.started = true;
        job.key = currentKey(job.key);
        job.ops = renameCommentIds(renameIds(job.ops, jiraKeys), jiraComments);
        // Files attach to an existing issue: create it first, then upload and attach in a follow-up job.
        const [first, ...rest] = job.ops;
        if (
          first?.op === "create" &&
          (rest.some((op) => op.op === "attachment.add") ||
            JSON.stringify(first).includes('"collection":"local"'))
        ) {
          const description = first.fields.description;
          job.ops = [
            {
              ...first,
              fields: {
                ...first.fields,
                ...(description ? { description: withoutLocalMedia(description) } : {}),
              },
            },
          ];
          outbox.splice(1, 0, {
            key: job.key,
            board: job.board,
            settleAfterUpload: true,
            ops: [
              ...(description && JSON.stringify(description).includes('"collection":"local"')
                ? [{ op: "fields" as const, fields: { description } }]
                : []),
              ...rest,
            ],
          });
        }
        // A cancelled job (Restore mirrored Jira version) stops retrying instead of sending discarded edits (R2-D3).
        let acceptedSignal: (() => void) | undefined;
        const post = async (ops: Op[]) => {
          if (job.cancelled) return Response.json({});
          let pollUnreachable = false;
          return ports.post(job.key, {
            ops,
            requestId: (job.requestId ??= crypto.randomUUID()),
            ...(job.accepted ? { accepted: true } : {}),
            board: job.board,
            // A later write for this issue re-reads it anyway: don't wait for Jira's copy twice (R2-create-D2).
            ...(ops.length && outbox.some((other) => other !== job && other.key === job.key)
              ? { settle: false }
              : {}),
            ...(job.tries ? { resend: true } : {}),
          }, () => { job.accepted = true; acceptedSignal?.(); }, (status) => {
            if (status.state === "unreachable") {
              pollUnreachable = true;
              events.unreachable(currentKey(job.key));
            } else {
              pollUnreachable = false;
              events.unreachable(null);
              if (status.attempts >= 2 && status.error) {
                events.retrying(currentKey(job.key), status.error, true);
              }
            }
          }).then((response) => {
            if (pollUnreachable) events.unreachable(null);
            return response;
          }).catch((cause) => {
            throw new Unreachable(cause);
          });
        };
        // Jira didn't answer, or can't tell yet whether an earlier send went through. The same job (same client ids) goes
        // again later, with backoff, behind other issues' writes; it is never dropped (sync review 2-2, 3-1, 3-2).
        const later = (text: string) => {
          job.tries = (job.tries ?? 0) + 1;
          job.retryAt = clock.now() + Math.min(RETRY_WAIT * 2 ** (job.tries - 1), RETRY_WAIT_MAX);
          events.retrying(job.key, text, job.tries >= RETRY_SHOWN);
        };
        let result: WriteResult, ops: Op[] | undefined;
        try {
          // A server that can't be reached got none of the files: they go again, as a write to it does.
          ops = job.response ? job.ops : await reach(job.key, () => (job.cancelled || job.accepted ? Promise.resolve(job.ops) : ports.prepare(job.key, job.ops)));
        } catch (e) {
          // Jira didn't answer an upload, so it may have the file: the job goes again, and the server matches it.
          if (e instanceof NoAnswer) {
            later(e.message);
            continue;
          }
          // A file can't be sent (Jira refused it): fetch Jira's copy to roll back to.
          result = {
            error: e instanceof Error ? e.message : "Could not upload the file to Jira.",
          };
          try {
            result = { ...(await (await post([])).json()), error: result.error };
          } catch {}
        }
        // Files uploaded before they were placed leave nothing to send: no empty write for the next one to wait behind (R2-D10).
        // The issue's next write, or the property poll, brings Jira's attachment list.
        if (ops && !ops.length) {
          outbox.shift();
          if (job.ops.every((op) => op.op === "attachment.add" || op.op === "attachment.delete"))
            events.uploadsOnly(job.key);
          events.pending(outbox.length + heldDeletes.size);
          if (job.settleAfterUpload) void reread(job.key, job.board);
          continue;
        }
        if (ops) {
          const prepared = ops;
          let response = job.response;
          if (!response) {
            const accepted = new Promise<null>(resolve => { acceptedSignal = () => resolve(null); });
            const answer = reach(job.key, () => post(prepared));
            const first = await Promise.race([answer, accepted]);
            if (first === null) {
              job.receiving = true;
              void answer.then(
                (result) => {
                  job.response = result;
                  flush();
                },
                (cause) => {
                  job.receiving = false;
                  job.response = undefined;
                  later(cause instanceof Error ? cause.message : "Jira didn't answer. The change will be sent again shortly.");
                  flush();
                },
              );
              continue;
            }
            response = first;
          }
          job.receiving = false;
          job.response = undefined;
          const outcome = await classifyWriteResponse<WriteResult>(
            response,
            `Server returned ${response.status}`,
            "Jira didn't answer. The change will be sent again shortly.",
          );
          switch (outcome.kind) {
            case "no_answer":
              later(outcome.error);
              continue;
            case "unreachable":
              throw new Unreachable(outcome.cause);
            case "ok":
              result = outcome.data ?? {};
              break;
            case "refused":
              result = outcome.data ?? { error: outcome.error };
              break;
            default:
              assertNever(outcome);
          }
        }
        outbox.shift();
        // A create Jira refused leaves nothing for its follow-up uploads to attach to.
        const refused = first?.op === "create" && !result!.created?.[job.key];
        if (refused) drop(job.key);
        const created = new Map(Object.entries(result!.created ?? {}));
        for (const [from, to] of created)
          if (from === job.key) jiraKeys.set(from, to);
          // A re-created comment's old Jira id still files the replies Jira kept under it: only writes already queued move to the new id (R1-D15).
          else if (from.startsWith("local-")) jiraComments.set(from, to);
          else
            for (const queued of outbox)
              queued.ops = renameCommentIds(queued.ops, new Map([[from, to]]));
        // A replayed create whose description edit met a changed Jira copy counts too, so the edit is kept (BJ-20).
        const describes =
          job.ops.some((op) => op.op === "fields" && op.fields.description !== undefined) ||
          !!result!.error?.includes(DESCRIPTION_CONFLICT);
        // A refused description stands in for the description edits still queued: they started from the refused text, so Jira would refuse them too.
        if (result!.error && describes)
          for (const queued of outbox)
            if (queued.key === job.key && !queued.started)
              queued.ops = queued.ops.flatMap((op): Op[] => {
                if (op.op !== "fields" || op.fields.description === undefined) return [op];
                const { description: _d, descriptionBase: _b, descriptionBaseDigest: _bd, ...fields } = op.fields;
                return Object.keys(fields).length ? [{ op: "fields", fields }] : [];
              });
        answers.set(currentKey(job.key), (answers.get(currentKey(job.key)) ?? 0) + 1);
        await events.answered({
          key: job.key,
          ops: job.ops,
          result: result!,
          created,
          refused,
          describes,
          requestId: job.requestId,
        });
        for (const key of result!.unsettled ?? [])
          void reread(key, key === currentKey(job.key) ? job.board : undefined);
      }
    } finally {
      flushing = false;
    }
  }
  /** Starts sending (or wakes a loop waiting on a retry). */
  function flush() {
    events.pending(outbox.length + heldDeletes.size);
    void run();
  }

  return {
    restore(requestId: string, key: string, ops: Op[], board?: number) {
      if (outbox.some(job => job.requestId === requestId)) return;
      outbox.push({ key, ops, board, requestId, accepted: true, started: true });
    },
    stage(requestId: string, key: string, ops: Op[]) {
      if (!outbox.some(job => job.requestId === requestId)) outbox.push({ key, ops, requestId });
    },
    enqueue(key: string, ops: Op[]) {
      if (!ops.length) return;
      const waiting = outbox.findLast(job => job.key === key && !job.started && !job.accepted);
      if (waiting) waiting.ops = mergeOps(waiting.ops, ops);
      else outbox.push({ key, ops });
      flush();
    },
    /** The connection is back: a write waiting to resend to an unreachable server goes now. */
    retryNow: () => reconnect?.(),
    /**
     * Queues each change's ops (see jira-ops' opsFor). Doesn't send: call `flush`. Returns the keys of changes that
     * queued no write and have none waiting, so no answer will ever settle them.
     */
    queue(changes: [string, Side, Side][], issues: Map<string, Issue>): string[] {
      // Creates go first, so other issues can name the new key; deletes last, so edits to related issues (cleared parents, links) land first.
      const order = (ops: Op[]) => (ops[0]?.op === "create" ? -1 : ops[0]?.op === "delete" ? 1 : 0);
      const jobs = changes
        .map(([key, before, after]) => ({
          key,
          // The board a new issue was made on: the server places it there until that board's sync says (issue-store.ts `claim`).
          board: (after.issue ?? before.issue)?.boards[0],
          ops: opsFor(before, after, issues),
        }))
        .sort((a, b) => order(a.ops) - order(b.ops));
      // Jira detaches (or, for sub-tasks, deletes) the children of a deleted issue, and drops its links, itself (R1-D101).
      const deleted = new Set(
        jobs.filter((job) => job.ops[0]?.op === "delete").map((job) => job.key),
      );
      for (const job of jobs)
        if (deleted.size && !deleted.has(job.key)) {
          const parent = changes.find(([key]) => key === job.key)?.[1].issue?.parent;
          job.ops = job.ops.flatMap((op): Op[] => {
            if (op.op === "link" && op.remove && deleted.has(op.target)) return [];
            if (op.op !== "fields" || op.fields.parent !== null || !parent || !deleted.has(parent))
              return [op];
            const { parent: _, ...fields } = op.fields;
            return Object.keys(fields).length ? [{ op: "fields", fields }] : [];
          });
        }
      for (const job of jobs) job.ops = holdCommentDeletes(job.key, job.board, job.ops);
      for (const { key, board, ops } of jobs) {
        // An issue no board holds (one linked from a board issue) has no board, and its edits still go to Jira (BJ-341).
        if (!ops.length) continue;
        // Ops naming an issue whose create is still queued must run after that create, so they never fold into an earlier job.
        const text = JSON.stringify(ops),
          afterCreate = outbox.some(
            (job) => job.key !== key && job.ops[0]?.op === "create" && text.includes(`"${job.key}"`),
          );
        // Creates stay separate and precede the drafts that reference their local key.
        const create = ops[0]?.op === "create";
        const waiting = afterCreate || create
          ? undefined
          : outbox.findLast((job) => job.key === key && !job.started && !job.accepted);
        // A status change goes at once, as Linear's does; one soon after the issue's last waits for the rest of the burst.
        const status = ops.some((op) => op.op === "status"),
          last = statusChanged.get(key),
          hold = status && last !== undefined && clock.now() - last < STATUS_HOLD ? clock.now() + STATUS_HOLD : undefined;
        if (status) statusChanged.set(key, clock.now());
        if (waiting) {
          waiting.ops = mergeOps(waiting.ops, ops);
          if (hold) waiting.hold = hold;
          // An edit and its undo cancelled out: nothing is left to send, and the change comes back to settle.
          if (!waiting.ops.length) outbox.splice(outbox.indexOf(waiting), 1);
        } else {
          const job = { key, board, ops, ...(hold ? { hold } : {}) };
          // A late create precedes drafts that reference its local key.
          const naming = create
            ? outbox.findIndex(
                (other) =>
                  !other.started && (other.key === key || JSON.stringify(other.ops).includes(`"${key}"`)),
              )
            : -1;
          if (naming >= 0) outbox.splice(naming, 0, job);
          else outbox.push(job);
        }
      }
      return jobs.flatMap(({ key }) => (outbox.some((job) => job.key === key) ? [] : [key]));
    },
    flush,
    /** Queued writes, including one being sent or a comment delete held for undo. */
    pending: () => outbox.length + heldDeletes.size,
    /** Whether a write for `key` is queued or being sent. */
    has: (key: string) => outbox.some((job) => job.key === key),
    /** Ops still queued for `key`, used to keep local ownership across a split create rekey. */
    pendingOps: (key: string) => outbox.filter((job) => job.key === key).flatMap((job) => job.ops),
    /** Whether a create is queued or being sent. */
    creating: () => outbox.some((job) => job.ops[0]?.op === "create"),
    /** Whether closing the tab now would lose a write: one this tab must send, or a comment delete still held for undo.
     *  Accepted requests continue on the server. */
    unsent: () => outbox.some((job) => !job.accepted) || heldDeletes.size > 0,
    /** Whether the comment's delete waits out the undo window (not in Jira yet). */
    holdsDelete: (id: string) => heldDeletes.has(id),
    holdsDeletes: () => heldDeletes.size > 0,
    /** Drops the issue's queued writes; one already being sent stops retrying (an unreachable server never got it). */
    cancel(key: string) {
      if (outbox.some(job => job.key === key && job.accepted)) return false;
      for (let i = outbox.length - 1; i >= 0; i--)
        if (outbox[i]!.key === key) {
          if (outbox[i]!.started) outbox[i]!.cancelled = true;
          else outbox.splice(i, 1);
        }
      events.pending(outbox.length + heldDeletes.size);
      return true;
    },
    /** Moves queued writes from an issue's app key to its Jira key. */
    rename(from: string, to: string) {
      const ids = new Map([[from, to]]);
      for (const job of outbox) {
        job.key = ids.get(job.key) ?? job.key;
        job.ops = renameIds(job.ops, ids);
      }
    },
    /** The key Jira gave an issue created here, or `key`. */
    currentKey,
    /** The first key an issue had in this session. */
    firstKey(key: string) {
      for (const [from, to] of jiraKeys) if (to === key) return from;
      return key;
    },
    /** App key → Jira key, for the saved data. */
    keys: () => Object.fromEntries(jiraKeys),
    /** Key moves read back from saved data at load: known, not news. */
    restoreKeys(keys: Record<string, string> = {}) {
      for (const [from, to] of Object.entries(keys)) jiraKeys.set(from, to);
    },
    /** Takes up key moves another tab saved (`moved` fires for each new one). Returns whether any was new. */
    learnKeys,

  };
}
export type Outbox = ReturnType<typeof createOutbox>;
