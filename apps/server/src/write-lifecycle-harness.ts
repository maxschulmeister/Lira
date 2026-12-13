import { Database } from "bun:sqlite";
import type { Op } from "@lira/shared/jira-ops";
import { createWriteJournal, type JournalResult, type WriteSubmission } from "./write-journal";
import { writeLedger } from "./write-ledger";
import { createJiraWrites, uploadFailure } from "./jira-writes";
import { JiraError, type JiraRequest } from "./jira";

/**
 * Compile-time exhaustive inventory of every `Op["op"]` in `packages/shared/src/jira-ops.ts`.
 * Adding a new write type to `Op` without registering it here fails `bun run typecheck`.
 */
export const ALL_OP_KINDS = {
  fields: true,
  status: true,
  watcher: true,
  "attachment.add": true,
  "attachment.delete": true,
  rank: true,
  sprint: true,
  "sprint.manage": true,
  estimate: true,
  create: true,
  delete: true,
  comment: true,
  "comment.edit": true,
  "comment.delete": true,
  link: true,
  weblink: true,
} as const satisfies Record<Op["op"], true>;

export type OpKind = keyof typeof ALL_OP_KINDS;

export type FaultKind =
  | "lost_request"
  | "lost_response"
  | "jira_503"
  | "jira_429"
  | "jira_400"
  | "jira_403"
  | "delayed_response";

export type InjectedFault = {
  step: number;
  kind: FaultKind;
  matchPath?: string;
  matchMethod?: string;
};

export type JiraMutationEvent = {
  seq: number;
  method: string;
  path: string;
  kind: string;
  key?: string;
  client?: string;
  summary?: string;
  status?: string;
  commentId?: string;
  attachmentId?: string;
  faultAfter?: FaultKind;
};

type SyntheticIssue = {
  key: string;
  summary: string;
  status: string;
  priority: string | null;
  labels: string[];
  description: unknown;
  watchers: Set<string>;
  links: { id: string; type: string; outward: string; inward: string }[];
  weblinks: { id: string; url: string; title: string }[];
  properties: { key: string; value: unknown }[];
  deleted?: boolean;
};

type SyntheticComment = {
  id: string;
  issueKey: string;
  body: unknown;
  parentId?: string;
  properties: { key: string; value: unknown }[];
  deleted?: boolean;
};

type SyntheticAttachment = {
  id: string;
  issueKey: string;
  filename: string;
  mimeType: string;
  size: number;
  author: { accountId: string };
  created: string;
  deleted?: boolean;
};

/**
 * Independent synthetic Jira backend with deterministic fault injection and an append-only mutation log.
 * Invariants are checked against this backend's history, never against the app's own view of itself.
 */
export function createSyntheticJira() {
  const issues = new Map<string, SyntheticIssue>();
  const comments = new Map<string, SyntheticComment>();
  const attachments = new Map<string, SyntheticAttachment>();
  const rankOrder: string[] = [];
  const history: JiraMutationEvent[] = [];
  const injectedFaults: InjectedFault[] = [];
  const faultQueue: { kind: FaultKind; matchPath?: string; matchMethod?: string; delayMs?: number }[] = [];
  let nextIssueNum = 100;
  let nextCommentNum = 900;
  let nextAttachmentNum = 700;
  let nextLinkNum = 1;
  let stepCounter = 0;

  function seedIssue(key: string, summary: string, status = "todo") {
    issues.set(key, {
      key,
      summary,
      status,
      priority: "Medium",
      labels: [],
      description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: `Initial ${key}` }] }] },
      watchers: new Set(),
      links: [],
      weblinks: [],
      properties: [],
    });
    if (!rankOrder.includes(key)) rankOrder.push(key);
  }

  function injectFault(kind: FaultKind, opts?: { matchPath?: string; matchMethod?: string; delayMs?: number }) {
    faultQueue.push({ kind, ...opts });
  }

  function consumeFault(method: string, path: string) {
    const idx = faultQueue.findIndex(
      (f) => (!f.matchMethod || f.matchMethod === method) && (!f.matchPath || path.includes(f.matchPath)),
    );
    if (idx < 0) return null;
    const [fault] = faultQueue.splice(idx, 1);
    injectedFaults.push({ step: stepCounter, kind: fault!.kind, matchPath: path, matchMethod: method });
    return fault!;
  }

  function record(event: Omit<JiraMutationEvent, "seq">) {
    history.push({ seq: history.length + 1, ...event });
  }

  function issuePayload(issue: SyntheticIssue) {
    const issueComments = [...comments.values()]
      .filter((c) => c.issueKey === issue.key && !c.deleted)
      .map((c) => ({
        id: c.id,
        body: c.body,
        ...(c.parentId ? { parentId: c.parentId } : {}),
        properties: c.properties,
        author: { accountId: "me", displayName: "Me" },
        created: "2026-12-07T00:00:00.000Z",
        updated: "2026-12-07T00:00:00.000Z",
      }));
    const issueAttachments = [...attachments.values()]
      .filter((a) => a.issueKey === issue.key && !a.deleted)
      .map((a) => ({
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        author: a.author,
        created: a.created,
      }));
    return {
      id: issue.key,
      key: issue.key,
      fields: {
        summary: issue.summary,
        status: { id: issue.status, name: issue.status },
        priority: issue.priority ? { name: issue.priority } : null,
        labels: [...issue.labels],
        description: issue.description,
        issuetype: { name: "Task", hierarchyLevel: 0 },
        project: { key: issue.key.split("-")[0] ?? "TEST" },
        comment: { comments: issueComments, total: issueComments.length },
        attachment: issueAttachments,
        issuelinks: issue.links.map((l) => ({
          id: l.id,
          type: { name: l.type },
          ...(l.outward === issue.key ? { outwardIssue: { key: l.inward } } : { inwardIssue: { key: l.outward } }),
        })),
      },
    };
  }

  const jira: JiraRequest = async <T = any>(path: string, init: RequestInit = {}): Promise<T> => {
    const method = (init.method ?? "GET").toUpperCase();
    const cleanPath = path.split("?")[0]!;
    const isMutation = method !== "GET";
    const fault = isMutation ? consumeFault(method, cleanPath) : null;

    if (fault?.kind === "lost_request") throw new TypeError("Simulated lost request");
    if (fault?.kind === "jira_503") throw new JiraError(method, path, 503, "Service Unavailable");
    if (fault?.kind === "jira_429") throw new JiraError(method, path, 429, "Rate limited");
    if (fault?.kind === "jira_400") throw new JiraError(method, path, 400, "Invalid Jira payload");
    if (fault?.kind === "jira_403") throw new JiraError(method, path, 403, "Permission denied");
    if (fault?.kind === "delayed_response") await Bun.sleep(fault.delayMs ?? 30);

    const finish = <R>(value: R): R => {
      if (fault?.kind === "lost_response") throw new TypeError("Simulated lost Jira response");
      return value;
    };

    if (cleanPath === "/rest/api/3/myself") return { accountId: "me", displayName: "Me" } as T;
    if (cleanPath.endsWith("/issuetypes")) return { issueTypes: [{ name: "Task", hierarchyLevel: 0 }] } as T;
    if (cleanPath === "/rest/api/3/issueLinkType") {
      return { issueLinkTypes: [{ id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" }] } as T;
    }
    if (cleanPath === "/rest/api/3/search/jql") {
      const list = [...issues.values()]
        .filter((i) => !i.deleted)
        .map((i) => ({ key: i.key, properties: Object.fromEntries(i.properties.map((p) => [p.key, p.value])) }));
      return { issues: list } as T;
    }

    // Create issue
    if (cleanPath === "/rest/api/3/issue" && method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      const client = body.properties?.find((p: any) => p.key === "lira")?.value?.client as string | undefined;
      const key = `TEST-${nextIssueNum++}`;
      const summary = String(body.fields?.summary ?? "Untitled");
      const created: SyntheticIssue = {
        key,
        summary,
        status: "todo",
        priority: body.fields?.priority?.name ?? "Medium",
        labels: body.fields?.labels ?? [],
        description: body.fields?.description ?? null,
        watchers: new Set(),
        links: [],
        weblinks: [],
        properties: body.properties ?? [],
      };
      issues.set(key, created);
      rankOrder.push(key);
      record({ method, path: cleanPath, kind: "create", key, client, summary, faultAfter: fault?.kind });
      return finish({ id: key, key } as T);
    }

    // Issue transitions
    const transMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/);
    if (transMatch) {
      const key = decodeURIComponent(transMatch[1]!);
      const issue = issues.get(key);
      if (!issue || issue.deleted) throw new JiraError(method, path, 404, `Issue ${key} not found`);
      if (method === "GET") {
        return {
          transitions: [
            { id: "t-todo", to: { id: "todo", name: "Todo" } },
            { id: "t-doing", to: { id: "doing", name: "Doing" } },
            { id: "t-done", to: { id: "done", name: "Done" } },
          ],
        } as T;
      }
      const body = JSON.parse(String(init.body ?? "{}"));
      const map: Record<string, string> = { "t-todo": "todo", "t-doing": "doing", "t-done": "done" };
      issue.status = map[body.transition?.id] ?? issue.status;
      record({ method, path: cleanPath, kind: "status", key, status: issue.status, faultAfter: fault?.kind });
      return finish(undefined as T);
    }

    // Watchers
    const watchMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)\/watchers$/);
    if (watchMatch) {
      const key = decodeURIComponent(watchMatch[1]!);
      const issue = issues.get(key);
      if (!issue || issue.deleted) throw new JiraError(method, path, 404, `Issue ${key} not found`);
      if (method === "POST") {
        const accountId = JSON.parse(String(init.body ?? '"me"'));
        issue.watchers.add(String(accountId));
        record({ method, path: cleanPath, kind: "watcher.add", key, faultAfter: fault?.kind });
        return finish(undefined as T);
      }
      if (method === "DELETE") {
        const accountId = new URL(`http://x${path}`).searchParams.get("accountId") ?? "me";
        issue.watchers.delete(accountId);
        record({ method, path: cleanPath, kind: "watcher.remove", key, faultAfter: fault?.kind });
        return finish(undefined as T);
      }
    }

    // Comments collection
    const commentColMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment$/);
    if (commentColMatch) {
      const key = decodeURIComponent(commentColMatch[1]!);
      const issue = issues.get(key);
      if (!issue || issue.deleted) throw new JiraError(method, path, 404, `Issue ${key} not found`);
      if (method === "GET") {
        const list = [...comments.values()].filter((c) => c.issueKey === key && !c.deleted);
        return { comments: list, total: list.length } as T;
      }
      const body = JSON.parse(String(init.body ?? "{}"));
      const client = body.properties?.find((p: any) => p.key === "lira")?.value?.client as string | undefined;
      const id = String(nextCommentNum++);
      const comment: SyntheticComment = {
        id,
        issueKey: key,
        body: body.body,
        ...(body.parentId ? { parentId: String(body.parentId) } : {}),
        properties: body.properties ?? [],
      };
      comments.set(id, comment);
      record({ method, path: cleanPath, kind: "comment", key, client, commentId: id, faultAfter: fault?.kind });
      return finish(comment as T);
    }

    // Single comment
    const commentOneMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)\/comment\/([^/]+)$/);
    if (commentOneMatch) {
      const key = decodeURIComponent(commentOneMatch[1]!);
      const cid = decodeURIComponent(commentOneMatch[2]!);
      const comment = comments.get(cid);
      if (!comment || comment.deleted || comment.issueKey !== key) throw new JiraError(method, path, 404, `Comment ${cid} not found`);
      if (method === "GET") return comment as T;
      if (method === "PUT") {
        const body = JSON.parse(String(init.body ?? "{}"));
        comment.body = body.body;
        record({ method, path: cleanPath, kind: "comment.edit", key, commentId: cid, faultAfter: fault?.kind });
        return finish(comment as T);
      }
      if (method === "DELETE") {
        comment.deleted = true;
        record({ method, path: cleanPath, kind: "comment.delete", key, commentId: cid, faultAfter: fault?.kind });
        return finish(undefined as T);
      }
    }

    // Attachments
    const attachMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)\/attachments$/);
    if (attachMatch && method === "POST") {
      const key = decodeURIComponent(attachMatch[1]!);
      const issue = issues.get(key);
      if (!issue || issue.deleted) throw new JiraError(method, path, 404, `Issue ${key} not found`);
      const form = init.body as FormData;
      const file = form.get("file") as File;
      const id = String(nextAttachmentNum++);
      const attachment: SyntheticAttachment = {
        id,
        issueKey: key,
        filename: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        author: { accountId: "me" },
        created: new Date().toISOString(),
      };
      attachments.set(id, attachment);
      record({ method, path: cleanPath, kind: "upload", key, attachmentId: id, faultAfter: fault?.kind });
      return finish([attachment] as T);
    }

    const delAttachMatch = cleanPath.match(/^\/rest\/api\/3\/attachment\/([^/]+)$/);
    if (delAttachMatch && method === "DELETE") {
      const id = decodeURIComponent(delAttachMatch[1]!);
      const a = attachments.get(id);
      if (a) a.deleted = true;
      record({ method, path: cleanPath, kind: "attachment.delete", attachmentId: id, faultAfter: fault?.kind });
      return finish(undefined as T);
    }

    // Rank
    if (cleanPath === "/rest/agile/1.0/issue/rank" && method === "PUT") {
      const body = JSON.parse(String(init.body ?? "{}"));
      const [key] = body.issues ?? [];
      const curIdx = rankOrder.indexOf(key);
      if (curIdx >= 0) rankOrder.splice(curIdx, 1);
      if (body.rankAfterIssue) {
        const afterIdx = rankOrder.indexOf(body.rankAfterIssue);
        rankOrder.splice(afterIdx >= 0 ? afterIdx + 1 : rankOrder.length, 0, key);
      } else if (body.rankBeforeIssue) {
        const beforeIdx = rankOrder.indexOf(body.rankBeforeIssue);
        rankOrder.splice(beforeIdx >= 0 ? beforeIdx : 0, 0, key);
      } else {
        rankOrder.push(key);
      }
      record({ method, path: cleanPath, kind: "rank", key, faultAfter: fault?.kind });
      return finish(undefined as T);
    }

    // Issue links
    if (cleanPath === "/rest/api/3/issueLink" && method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}"));
      const id = String(nextLinkNum++);
      const outward = body.outwardIssue?.key;
      const inward = body.inwardIssue?.key;
      const link = { id, type: body.type?.name ?? "Blocks", outward, inward };
      issues.get(outward)?.links.push(link);
      issues.get(inward)?.links.push(link);
      record({ method, path: cleanPath, kind: "link", key: outward, faultAfter: fault?.kind });
      return finish(undefined as T);
    }

    const delLinkMatch = cleanPath.match(/^\/rest\/api\/3\/issueLink\/([^/]+)$/);
    if (delLinkMatch && method === "DELETE") {
      const id = decodeURIComponent(delLinkMatch[1]!);
      for (const issue of issues.values()) issue.links = issue.links.filter((l) => l.id !== id);
      record({ method, path: cleanPath, kind: "link.delete", faultAfter: fault?.kind });
      return finish(undefined as T);
    }

    // Remote weblinks
    const webMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)\/remotelink$/);
    if (webMatch) {
      const key = decodeURIComponent(webMatch[1]!);
      const issue = issues.get(key);
      if (!issue || issue.deleted) throw new JiraError(method, path, 404, `Issue ${key} not found`);
      if (method === "GET") {
        return issue.weblinks.map((w) => ({ id: w.id, object: { url: w.url, title: w.title } })) as T;
      }
      if (method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}"));
        const url = body.object?.url;
        const title = body.object?.title ?? url;
        const existing = issue.weblinks.find((w) => w.url === url);
        if (existing) existing.title = title;
        else issue.weblinks.push({ id: String(nextLinkNum++), url, title });
        record({ method, path: cleanPath, kind: "weblink", key, faultAfter: fault?.kind });
        return finish({ id: "1" } as T);
      }
    }

    // Single issue GET / PUT / DELETE
    const issueMatch = cleanPath.match(/^\/rest\/api\/3\/issue\/([^/]+)$/);
    if (issueMatch) {
      const key = decodeURIComponent(issueMatch[1]!);
      const issue = issues.get(key);
      if (!issue || issue.deleted) throw new JiraError(method, path, 404, `Issue ${key} not found`);
      if (method === "GET") return issuePayload(issue) as T;
      if (method === "PUT") {
        const body = JSON.parse(String(init.body ?? "{}"));
        if (body.fields?.summary !== undefined) issue.summary = body.fields.summary;
        if (body.fields?.priority !== undefined) issue.priority = body.fields.priority?.name ?? null;
        if (body.fields?.labels !== undefined) issue.labels = [...body.fields.labels];
        if (body.fields?.description !== undefined) issue.description = body.fields.description;
        if (body.update?.labels) {
          for (const entry of body.update.labels) {
            if (entry.add && !issue.labels.includes(entry.add)) issue.labels.push(entry.add);
            if (entry.remove) issue.labels = issue.labels.filter((l) => l !== entry.remove);
          }
        }
        record({ method, path: cleanPath, kind: "fields", key, summary: issue.summary, faultAfter: fault?.kind });
        return finish(undefined as T);
      }
      if (method === "DELETE") {
        issue.deleted = true;
        record({ method, path: cleanPath, kind: "delete", key, faultAfter: fault?.kind });
        return finish(undefined as T);
      }
    }

    throw new JiraError(method, path, 404, `Unhandled synthetic Jira route: ${method} ${path}`);
  };

  return {
    jira,
    issues,
    comments,
    attachments,
    rankOrder,
    history,
    injectedFaults,
    seedIssue,
    injectFault,
    advanceStep: () => ++stepCounter,
    remoteEdit: (key: string, patch: { summary?: string; descriptionText?: string }) => {
      const issue = issues.get(key);
      if (!issue) throw new Error(`Missing issue ${key}`);
      if (patch.summary !== undefined) issue.summary = patch.summary;
      if (patch.descriptionText !== undefined) {
        issue.description = {
          type: "doc",
          version: 1,
          content: [{ type: "paragraph", content: [{ type: "text", text: patch.descriptionText }] }],
        };
      }
      record({ method: "REMOTE", path: `/remote/${key}`, kind: "remote.edit", key, summary: issue.summary });
    },
  };
}

export type HarnessFailureDump = {
  seed: number;
  sequence: string[];
  injectedFaults: InjectedFault[];
  journalPending: unknown[];
  jiraHistory: JiraMutationEvent[];
  expectedState: unknown;
  actualState: unknown;
};

export function createWriteLifecycleHarness(opts: {
  seed?: number;
  dbPath?: string;
  /** Controlled mutation-testing defect hooks (must all be false in normal runs). */
  defects?: {
    stripCreateClientKey?: boolean;
    dropJournalBeforeConfirm?: boolean;
  };
} = {}) {
  const seed = opts.seed ?? 1;
  const dbPath = opts.dbPath ?? ":memory:";
  const synthetic = createSyntheticJira();
  const sequence: string[] = [];
  let writesEnabled = true;
  let db = new Database(dbPath);
  const scope = "synthetic-scope";

  const makeJournal = (database: Database) => {
    const ledger = writeLedger(database);
    const writes = createJiraWrites({
      jira: synthetic.jira,
      estimates: () => [],
      ledger,
      refresh: async () => null,
      workflowPlace: () => undefined,
    });

    const journal = createWriteJournal({
      db: database,
      scope,
      canWrite: () => writesEnabled,
      retryMs: 20,
      execute: async (input, bytes): Promise<JournalResult> => {
        let prepared = input;
        if (opts.defects?.stripCreateClientKey && prepared.kind === "ops") {
          prepared = {
            ...prepared,
            ops: prepared.ops.map((op) => (op.op === "create" ? { ...op, client: undefined } : op)),
          };
        }
        if (prepared.kind === "ops") {
          return writes.applyOps(prepared.key, prepared.ops, prepared.board, false, prepared.resend);
        }
        try {
          const file = new File([new Uint8Array(bytes ?? [])], prepared.name, { type: prepared.type });
          const made = await writes.uploadAttachment(prepared.key, file, prepared.client);
          return { id: made.id, found: made.found };
        } catch (error) {
          return uploadFailure(error);
        }
      },
    });
    return journal;
  };

  let journal = makeJournal(db);

  async function restartServer() {
    sequence.push("server.restart");
    await journal.stop();
    if (opts.defects?.dropJournalBeforeConfirm) {
      db.run("DELETE FROM write_jobs WHERE result IS NULL");
    }
    if (dbPath !== ":memory:") {
      db.close();
      db = new Database(dbPath);
    }
    journal = makeJournal(db);
  }

  async function waitCompleted(id: string, maxMs = 4000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      await journal.drain();
      const st = journal.status(id);
      if (st?.state === "completed") return st.result;
      // When a create lost its request before reaching Jira, jira-writes waits SEARCH_WAIT_MS (5m)
      // before safely retrying; age the intent timestamp in SQLite to simulate that wait elapsing.
      if (st?.state === "pending" && st.error?.includes("Jira hasn't confirmed")) {
        db.run("UPDATE created_issues SET at = at - 301000 WHERE key = ''");
        db.run("UPDATE write_jobs SET next_at = 0 WHERE scope = ? AND id = ?", [scope, id]);
      }
      await Bun.sleep(15);
    }
    throw fail("Timed out waiting for job completion", { id }, journal.status(id));
  }

  function fail(message: string, expectedState: unknown, actualState: unknown): Error {
    const dump: HarnessFailureDump = {
      seed,
      sequence: [...sequence],
      injectedFaults: [...synthetic.injectedFaults],
      journalPending: journal.pending(),
      jiraHistory: [...synthetic.history],
      expectedState,
      actualState,
    };
    return new Error(`${message}\n${JSON.stringify(dump, null, 2)}`);
  }

  function assertAtMostOnce(kind: "create" | "comment" | "upload") {
    const counts = new Map<string, number>();
    for (const ev of synthetic.history) {
      if (ev.kind !== kind || !ev.client) continue;
      counts.set(ev.client, (counts.get(ev.client) ?? 0) + 1);
    }
    for (const [client, count] of counts) {
      if (count > 1) {
        throw fail(`Duplicate ${kind} in Jira for client "${client}"`, { client, count: 1 }, { client, count });
      }
    }
  }

  function assertNoLocalIdsSentToJira() {
    for (const ev of synthetic.history) {
      if (ev.path.includes("-NEW") || ev.path.includes("local-")) {
        throw fail(`Local temporary ID leaked to Jira: ${ev.method} ${ev.path}`, "real Jira ID", ev);
      }
    }
  }

  return {
    synthetic,
    sequence,
    get journal() {
      return journal;
    },
    setWritesEnabled(enabled: boolean) {
      sequence.push(`writes.${enabled ? "enable" : "disable"}`);
      writesEnabled = enabled;
      if (enabled) journal.wake();
    },
    submit(id: string, input: WriteSubmission, bytes: Uint8Array | null = null) {
      synthetic.advanceStep();
      sequence.push(`submit:${id}:${input.kind === "ops" ? input.ops.map((o) => o.op).join("+") : "upload"}:${input.key}`);
      return journal.submit(id, input, bytes);
    },
    restartServer,
    waitCompleted,
    assertAtMostOnce,
    assertNoLocalIdsSentToJira,
    fail,
    async close() {
      await journal.stop();
      db.close();
    },
  };
}

/** Deterministic PRNG (Mulberry32) for reproducible seeded exploration. */
export function seededRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
