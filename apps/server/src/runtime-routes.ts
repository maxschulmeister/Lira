import type { Database } from "bun:sqlite";
import { credentialStoreKind, type CredentialStoreInfo, type CredentialStoreKind } from "./credentials";
import { isSprintCommand, isWriteOps } from "./write-request";
import { createWriteJournal, WriteIdentityConflict } from "./write-journal";
import type { BunRequest } from "bun";
import type { AvailableBoardsResult } from "@lira/shared/available-board";
import type { InboxFeed, InboxGroupPage, InboxItem, InboxNote } from "@lira/shared/inbox-model";
import type { InboxContext } from "@lira/shared/inbox-context";
import type { Board, JiraAttachment, JiraOptions, User } from "@lira/shared/issue-model";
import { localApiRoutes, localOnly } from "@lira/shared/local-request";
import { isAppKey, sprintWriteKey, type Op } from "@lira/shared/jira-ops";
import type { MigrationStatus, PropertyPoll, ServerEvent } from "@lira/shared/property-poll";
import { columnInScope, isBacklog } from "@lira/shared/view-model";
import { ISSUE_STREAM_TYPE } from "@lira/shared/issue-boot";
import type { propertyFeed } from "./property-feed";
import { jiraIssueSearchResponse, type createJiraIssueSearch } from "./jira-issue-search";
import type { SearchTextEntries } from "@lira/shared/issue-search-text";
import { jiraProblem } from "./jira-problem";
import type { JiraAttachment as UploadedJiraAttachment } from "./jira-writes";
import { localWritableOnly, retryWriteResponse, writeJsonResponse } from "./write-response";
import { notificationActivityRoutes, notificationCatchUpRoutes, type createNotificationActivity } from "./notification-activity";

const json = (body: string) =>
  new Response(body, { headers: { "Content-Type": "application/json" } });

/** Minimal notification-only Service Worker (no fetch interception) so Chrome delivers persistent OS notifications.
 *  One origin serves every profile, so a click must find a window showing the profile that raised the notification, or
 *  open that profile's Inbox when none is open. */
export const NOTIFICATION_SW = `self.addEventListener("install", () => { self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });
const profileOf = (url) => {
  try {
    const match = /^\\/p\\/([a-z0-9][a-z0-9-]{0,59})(?:\\/|$)/.exec(new URL(url).pathname);
    return match ? match[1] : "default";
  } catch {
    return "default";
  }
};
// A cold click carries its exact target in the Inbox URL it opens: the page reads it there instead of asking this
// worker for memory. A worker that sleeps or restarts loses nothing, and each click has its own target.
const carriesPush = (url) => {
  try {
    const parsed = new URL(url);
    return new URLSearchParams(parsed.hash.replace(/^#/, "")).has("push");
  } catch {
    return false;
  }
};
const pushTarget = (item) => {
  const target = { id: item.id, key: item.key };
  if (typeof item.head === "string" && item.head) target.head = item.head;
  if (typeof item.commentId === "string" && item.commentId) target.commentId = item.commentId;
  if (typeof item.document === "string" && item.document) target.document = item.document;
  if (item.unread === true) target.unread = true;
  return target;
};
const inboxUrl = (path, item) =>
  path + "/inbox#push=" + encodeURIComponent(JSON.stringify(pushTarget(item)));
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const { item, target } = data;
  const profile = typeof data.profile === "string" ? data.profile : "default";
  const path = typeof data.path === "string" && /^(\\/p\\/[a-z0-9][a-z0-9-]{0,59})?$/.test(data.path) ? data.path : "";
  const open = async () => {
    if (typeof target === "string" && /^https?:\\/\\//i.test(target)) {
      return self.clients.openWindow(target);
    }
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const mine = list.filter((client) => profileOf(client.url) === profile);
    // A window this worker just opened for another click still carries its target: do not post to it until it has
    // opened that target, or a rapid second click lands on a page that cannot listen yet and is lost.
    const ready = mine.filter((client) => !carriesPush(client.url));
    const shown = ready.find((client) => client.focused) || ready[0];
    if (shown) {
      if (item) shown.postMessage({ type: "open-push", item, profile });
      return shown.focus();
    }
    if (item && typeof item.id === "string" && item.id && typeof item.key === "string") {
      return self.clients.openWindow(inboxUrl(path, item));
    }
    return self.clients.openWindow(path + "/inbox");
  };
  event.waitUntil(open());
});
`;

export type UploadedAttachmentResult = {
  id: string;
  found: boolean;
  attachment?: UploadedJiraAttachment;
  issueId?: string;
};

export type IssueAttachmentFallback = {
  id?: string | number;
  fields?: { attachment?: JiraAttachment[] };
};

export async function completeUploadedAttachment({
  key,
  file,
  made,
  identify,
  readIssueAttachments,
}: {
  key: string;
  file: Pick<File, "name" | "type" | "size">;
  made: UploadedAttachmentResult;
  identify: (id: string) => Promise<string | undefined>;
  readIssueAttachments: (key: string) => Promise<IssueAttachmentFallback>;
}) {
  const [mediaId, issue] = await Promise.all([
    identify(made.id),
    made.attachment && made.issueId ? undefined : readIssueAttachments(key),
  ]);
  const issueId = made.issueId ?? (issue?.id !== undefined ? String(issue.id) : undefined);
  if (!issueId) throw new Error(`Jira did not return an issue ID for ${key}.`);
  const attachment = made.attachment ??
    issue?.fields?.attachment?.find((a) => String(a.id) === made.id) ?? {
      id: made.id,
      filename: file.name,
      mimeType: file.type,
      size: file.size,
    };
  return {
    attachment: {
      id: String(attachment.id),
      name: attachment.filename,
      type: attachment.mimeType,
      size: attachment.size,
      url: `/api/issues/${encodeURIComponent(key)}/attachments/${attachment.id}`,
      mediaId,
      ...(made.found ? { found: true } : {}),
    },
    collection: `jira-${issueId}`,
  };
}

export type RuntimeRoutesDeps<Index> = {
  index: Index;
  site: () => string;
  canWrite: () => boolean;
  disableTimeout: (req: Request) => void;
  availableBoards: (options: { name?: string; refresh?: boolean }) => Promise<AvailableBoardsResult>;
  authToken?: {
    info: () => { site: string; email: string; tokenUpdatedAt?: string; tokenPage: string } & CredentialStoreInfo;
    rotate: (token: string) => Promise<{ user: { id: string; name: string }; tokenUpdatedAt: string }>;
    switchStore: (store: CredentialStoreKind) => Promise<void>;
  };
  searchMentionPeople: (query: string, issue?: string) => Promise<User[]>;
  fetchPreview: (url: string) => Promise<unknown>;
  remoteImage: (url: string) => Promise<Response>;
  tripLog: (req: Request) => Promise<Response>;
  views: {
    handle: (req: Request, namespace: string, id?: string) => Response | Promise<Response>;
  };
  writeDb: Database;
  writeScope: string;
  onStop?: (stop: () => Promise<void>) => void;
  userData?: { handle: (req: Request, namespace: string) => Promise<Response> };
  boards: {
    list: () => Board[];
    add: (input: string) => Promise<unknown>;
    remove: (id: number) => Promise<void>;
    has: (id: number) => boolean;
  };
  events: {
    watch: (client: {
      issue?: string;
      /** Every open issue one connection names: a browser's tabs share a single stream. */
      issues?: string[];
      active?: boolean;
      send: (event?: ServerEvent) => void;
    }) => () => void;
  };
  clientInfo: () => Promise<{ site: string; user: User; namespace: string }>;
  syncHealth: () => unknown;
  migration?: () => MigrationStatus | undefined;
  syncStats?: () => unknown;
  inbox: {
    activity?: ReturnType<typeof createNotificationActivity>;
    /** Refreshes what the activity page says each source covers (runtime.ts checks Confluence on a slow cadence). */
    checkCoverage?: () => Promise<void>;
    keptFirstPage: (kind?: "direct" | "watching") => InboxFeed | undefined;
    feed: (kind?: "direct" | "watching", after?: string) => Promise<InboxFeed>;
    firstPage: (kind?: "direct" | "watching") => Promise<InboxFeed>;
    group: (id: string, after?: string) => Promise<InboxGroupPage>;
    writing: <T>(run: () => Promise<T>) => Promise<T>;
    mark: (groups: string[], read: boolean) => Promise<void>;
    readAll: (except: string[]) => Promise<string[]>;
    clearUnseen: () => Promise<void>;
    version?: () => number;
    isNoAnswer: (error: unknown) => boolean;
    context?: (item: InboxItem, notes: readonly InboxNote[], previousCommentBody?: string) => Promise<InboxContext>;
  };
  issues: {
    searchText: (key?: string) => SearchTextEntries;
    ftsSearch?: (q: string, limit?: number) => { keys: string[] };
    list: () => { body: string; revision: number };
    stream?: ReturnType<typeof propertyFeed>["streamIssues"];
    search: ReturnType<typeof createJiraIssueSearch>;
    detail: (key: string) => Promise<string | undefined>;
    pullRequests: (key: string) => Promise<unknown>;
    history: (key: string) => Promise<string | undefined>;
    properties: (after: number) => PropertyPoll;
    options: (options?: { refresh?: boolean }) => Promise<JiraOptions>;
    applyOps: (
      key: string,
      ops: Op[],
      board?: number,
      settle?: boolean,
      resend?: boolean,
    ) => Promise<{ error?: string; retry?: boolean }>;
    uploadAttachment: (key: string, file: File, client?: string) => Promise<UploadedAttachmentResult>;
    uploadFailure: (error: unknown) => { error: string; retry?: true };
    readIssueAttachments: (key: string) => Promise<IssueAttachmentFallback>;
    uploadRecord: (client: string) => { key?: string | null; found?: boolean } | undefined;
    media: {
      identify: (id: string) => Promise<string | undefined>;
      resolve: (key: string, mediaId: string) => Promise<unknown>;
      content: (req: Request, key: string, id: string) => Promise<Response>;
    };
  };
  avatar: (req: Request) => Promise<Response>;
  favicon: (req: Request) => Promise<Response>;
  smartLinkDetails: (url: string) => Promise<unknown>;
};

export function createRuntimeRoutes<Index>(deps: RuntimeRoutesDeps<Index>) {
  const journal = createWriteJournal({ db: deps.writeDb, scope: deps.writeScope, canWrite: deps.canWrite, execute: async (input, bytes) => {
    if (input.kind === "ops") return deps.issues.applyOps(input.key, input.ops, input.board, input.settle, input.resend);
    try {
      const file = new File([new Uint8Array(bytes ?? [])], input.name, { type: input.type });
      const made = await deps.issues.uploadAttachment(input.key, file, input.client);
      return await completeUploadedAttachment({ key: input.key, file, made,
        identify: deps.issues.media.identify, readIssueAttachments: deps.issues.readIssueAttachments });
    } catch (error) { return deps.issues.uploadFailure(error); }
  } });
  deps.onStop?.(journal.stop);
  const accepted = (id: string) => Response.json(journal.status(id) ?? { id }, { status: 202, headers: { "X-Lira-Write": id, "Cache-Control": "no-store" } });
  const writeId = (req: Request) => req.headers.get("X-Lira-Write-Id") ?? crypto.randomUUID();
  const submit = async (req: Request, id: string, input: Parameters<typeof journal.submit>[1], bytes?: Uint8Array) => {
    if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(id)) return Response.json({ error: "Invalid write ID." }, { status: 400 });
    try {
      journal.submit(id, input, bytes);
      if (req.headers.has("X-Lira-Write-Id")) return accepted(id);
      // An already-open older client or a simple HTTP caller can await the same durable job.
      deps.disableTimeout(req);
      for (;;) {
        const job = journal.status(id);
        if (job?.state === "completed") return writeJsonResponse(job.result);
        await Bun.sleep(250);
      }
    }
    catch (error) {
      if (error instanceof WriteIdentityConflict) return Response.json({ error: error.message }, { status: 409 });
      throw error;
    }
  };
  const writable = <R extends Request>(handler: (req: R) => Response | Promise<Response>) =>
    localWritableOnly(deps.canWrite, handler);

  return localApiRoutes({
    "/sw.js": localOnly(
      () =>
        new Response(NOTIFICATION_SW, {
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        }),
    ),
    "/*": deps.index,
    // A setup screen left open in another window or tab learns that setup already finished, instead of a 404.
    "/api/setup/status": localOnly(() => Response.json({ needsSetup: false }, { headers: { "Cache-Control": "no-store" } })),
    "/api/setup/*": localOnly(() =>
      Response.json({ alreadyConfigured: true, error: "Lira is already set up." }, { status: 409 }),
    ),
    "/api/views": localOnly(async (req: Request) =>
      deps.views.handle(req, (await deps.clientInfo()).namespace),
    ),
    "/api/user-state": localOnly(async (req: Request) =>
      deps.userData ? deps.userData.handle(req, (await deps.clientInfo()).namespace) : new Response(null, { status: 404 }),
    ),
    "/api/views/:id": localOnly(async (req: BunRequest<"/api/views/:id">) =>
      deps.views.handle(req, (await deps.clientInfo()).namespace, req.params.id),
    ),
    "/api/boards": {
      GET: localOnly(() => Response.json(deps.boards.list())),
      POST: localOnly(async (req: Request) => {
        try {
          const { board } = (await req.json().catch(() => ({}))) as { board?: unknown };
          return Response.json(await deps.boards.add(typeof board === "string" ? board : ""));
        } catch (e) {
          return Response.json(
            { error: e instanceof Error ? e.message : "Could not add the board." },
            { status: 422 },
          );
        }
      }),
    },
    "/api/boards/available": {
      GET: localOnly(async (req: Request) => {
        try {
          const url = new URL(req.url);
          const name = url.searchParams.get("name")?.trim() || undefined;
          const refresh = url.searchParams.get("refresh") === "1";
          return Response.json(await deps.availableBoards({ name, refresh }));
        } catch (e) {
          return Response.json({ error: jiraProblem(e, deps.site()) }, { status: 503 });
        }
      }),
    },
    "/api/boards/:id": {
      DELETE: localOnly(async (req: BunRequest<"/api/boards/:id">) => {
        try {
          await deps.boards.remove(Number(req.params.id));
          return new Response(null, { status: 204 });
        } catch (e) {
          return Response.json(
            { error: e instanceof Error ? e.message : "Could not remove the board." },
            { status: 422 },
          );
        }
      }),
    },
    "/api/events": localOnly((req: Request) => {
      deps.disableTimeout(req);
      const params = new URL(req.url).searchParams,
        hidden = params.get("hidden") === "1",
        // One stream serves every tab of a browser (web `event-stream.ts`), so it names each visible tab's open issue.
        issues = hidden ? [] : [...params.getAll("issue"), ...(params.get("issues") ?? "").split(",")]
          .map((key) => key.trim())
          .filter(Boolean),
        issue = issues[0],
        bytes = new TextEncoder();
      let stop = () => {};
      return new Response(
        new ReadableStream({
          start(stream) {
            const version = deps.inbox.version?.() ?? 0;
            stream.enqueue(bytes.encode(`: open\n\nevent: hello\ndata: ${version}\n\n`));
            stop = deps.events.watch({
              issue,
              issues: issues.length ? issues : undefined,
              active: !hidden,
              send: (event: ServerEvent = "changed") => {
                try {
                  const frame = typeof event === "string"
                    ? `data: ${event}\n\n`
                    : `event: ${event.event}\ndata: ${event.data}\n\n`;
                  stream.enqueue(bytes.encode(frame));
                } catch {
                  stop();
                }
              },
            });
            req.signal.addEventListener("abort", () => stop());
          },
          cancel: () => stop(),
        }),
        { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } },
      );
    }),
    "/api/boot": {
      GET: localOnly(async () => {
        const migrating = deps.migration?.();
        if (migrating) {
          return Response.json({ migrating }, { headers: { "Cache-Control": "no-store" } });
        }
        try {
          const info = await deps.clientInfo();
          const boards = deps.boards.list();
          const viewsRes = await deps.views.handle(new Request("http://127.0.0.1/api/views"), info.namespace);
          const views = viewsRes.ok ? await viewsRes.json() : [];
          const userStateRes = deps.userData
            ? await deps.userData.handle(new Request("http://127.0.0.1/api/user-state"), info.namespace)
            : undefined;
          const userState = userStateRes?.ok ? await userStateRes.json() : undefined;
          return Response.json(
            {
              client: { ...info, writable: deps.canWrite() },
              boards,
              views,
              userState,
            },
            { headers: { "Cache-Control": "no-store" } },
          );
        } catch (e) {
          return Response.json({ error: jiraProblem(e, deps.site()) }, { status: 503 });
        }
      }),
    },
    "/api/client": localOnly(async () => {
      const migrating = deps.migration?.();
      if (migrating) {
        return Response.json({ migrating }, { headers: { "Cache-Control": "no-store" } });
      }
      try {
        return Response.json({
          ...(await deps.clientInfo()),
          writable: deps.canWrite(),
        });
      } catch (e) {
        return Response.json({ error: jiraProblem(e, deps.site()) }, { status: 503 });
      }
    }),
    "/api/sync": localOnly(() => Response.json(deps.syncHealth())),
    "/api/sync/stats": localOnly(() => Response.json(deps.syncStats?.() ?? {})),
    "/api/inbox/activity": notificationActivityRoutes(deps.inbox.activity, deps.inbox.checkCoverage),
    "/api/inbox/catch-up": notificationCatchUpRoutes(deps.inbox.activity, deps.clientInfo, () => deps.inbox.firstPage()),
    "/api/inbox": {
      GET: localOnly(async (req: Request) => {
        const params = new URL(req.url).searchParams,
          category = params.get("category");
        try {
          const after = params.get("after") || undefined,
            kind = category === "direct" || category === "watching" ? category : undefined;
          // `kept`: the server's last first page, for a browser with none of its own to show while Jira's is read (R4-inbox-D5).
          if (params.has("kept")) {
            const page = deps.inbox.keptFirstPage(kind);
            return page
              ? Response.json({ ...page, writable: deps.canWrite() })
              : new Response(null, { status: 204 });
          }
          // The badge counts every unread row, not just the loaded pages; without the list it falls back to them.
          const page = after ? await deps.inbox.feed(kind, after) : await deps.inbox.firstPage(kind);
          return Response.json({ ...page, writable: deps.canWrite() });
        } catch (e) {
          console.error("[inbox]", String(e).slice(0, 300));
          return Response.json({ error: "Could not read Jira notifications." }, { status: 503 });
        }
      }),
      POST: writable(async (req: Request) => {
        let body: { action?: unknown; groups?: unknown; except?: unknown };
        try {
          body = (await req.json()) as { action?: unknown; groups?: unknown; except?: unknown };
        } catch {
          return Response.json({ error: "Invalid request" }, { status: 400 });
        }
        const groups = Array.isArray(body.groups)
          ? body.groups.filter((g): g is string => typeof g === "string").slice(0, 50)
          : [];
        try {
          if ((body.action === "read" || body.action === "unread") && groups.length)
            await deps.inbox.writing(() => deps.inbox.mark(groups, body.action === "read"));
          else if (body.action === "read-all") {
            // The groups it changed let ⌥U's undo reach rows that were never loaded.
            const except = Array.isArray(body.except)
              ? body.except.filter((h): h is string => typeof h === "string")
              : [];
            return Response.json({
              ok: true,
              groups: await deps.inbox.writing(() => deps.inbox.readAll(except)),
            });
          } else if (body.action === "seen") await deps.inbox.clearUnseen();
          else return Response.json({ error: "Invalid request" }, { status: 400 });
          return Response.json({ ok: true });
        } catch (e) {
          console.error("[inbox]", String(e).slice(0, 300));
          if (deps.inbox.isNoAnswer(e)) return retryWriteResponse();
          return Response.json({ error: "Jira did not update the notification." }, { status: 502 });
        }
      }),
    },
    // A row's earlier notifications (Jira's "+3 updates from …"), five at a time.
    "/api/inbox/group": localOnly(async (req: Request) => {
      const params = new URL(req.url).searchParams,
        id = params.get("id") ?? "";
      if (!id.startsWith("ari:cloud:")) return Response.json({ error: "Invalid request" }, { status: 400 });
      try {
        return Response.json(await deps.inbox.group(id, params.get("after") || undefined));
      } catch (e) {
        console.error("[inbox]", String(e).slice(0, 300));
        return Response.json({ error: "Could not read Jira notifications." }, { status: 503 });
      }
    }),
    // Read-only rich notification context (Confluence ADF diffs/inline anchors/outlines & Jira field diffs/milestones).
    "/api/inbox/context": {
      POST: localOnly(async (req: Request) => {
        if (!deps.inbox.context) return new Response(null, { status: 204 });
        const body = (await req.json().catch(() => null)) as {
          item?: InboxItem;
          notes?: InboxNote[];
          previousCommentBody?: string;
        } | null;
        if (!body?.item || typeof body.item.id !== "string") {
          return Response.json({ error: "Invalid request" }, { status: 400 });
        }
        try {
          const notes = Array.isArray(body.notes) ? body.notes : [];
          const prev = typeof body.previousCommentBody === "string" ? body.previousCommentBody : undefined;
          return Response.json(await deps.inbox.context(body.item, notes, prev), {
            headers: { "Cache-Control": "no-store" },
          });
        } catch (e) {
          console.error("[inbox-context]", String(e).slice(0, 300));
          return Response.json({ error: "Could not enrich notification." }, { status: 503 });
        }
      }),
    },
    "/api/properties": localOnly((req: Request) =>
      Response.json(deps.issues.properties(Number(new URL(req.url).searchParams.get("after")))),
    ),
    "/api/options": localOnly(async (req: Request) => {
      try {
        return Response.json(await deps.issues.options({ refresh: new URL(req.url).searchParams.has("refresh") }));
      } catch {
        return Response.json({ error: "Could not read Jira's options." }, { status: 503 });
      }
    }),
    "/api/users": localOnly(async (req: Request) => {
      const params = new URL(req.url).searchParams;
      try {
        return Response.json(
          await deps.searchMentionPeople(params.get("query") ?? "", params.get("issue") || undefined),
        );
      } catch {
        return Response.json({ error: "Could not search Jira people." }, { status: 503 });
      }
    }),
    "/api/trips": { POST: localOnly(deps.tripLog) },
    "/api/remote-image": localOnly((req: Request) =>
      deps.remoteImage(new URL(req.url).searchParams.get("url") ?? ""),
    ),
    "/api/issues": localOnly((req: Request) => {
      const params = new URL(req.url).searchParams;
      if (params.get("stream") === "1" && deps.issues.stream) {
        const board = deps.boards.list().find(({ id }) => id === Number(params.get("board")));
        const scope = params.get("scope");
        if (board && (scope === "all" || scope === "active" || scope === "backlog")) {
          const hidden = new Set(params.getAll("hide"));
          const statuses = new Map<string, boolean>();
          for (const column of board.columns) {
            const shown = columnInScope(column, scope) && !hidden.has(column.name);
            for (const status of column.statuses) {
              if (statuses.has(status.id)) continue;
              const backlog = isBacklog({ status: status.id }, board);
              statuses.set(status.id, shown && (scope === "all" || (scope === "backlog"
                ? backlog
                : !backlog && status.category !== "done")));
            }
          }
          const { revision, frames } = deps.issues.stream({
            board: board.id,
            visible: (status) => statuses.get(status) ?? (scope !== "backlog" && !hidden.has("Other")),
            keys: new Set(params.getAll("key")),
          });
          deps.disableTimeout(req);
          const encoder = new TextEncoder();
          return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              const frame = frames.next();
              if (frame.done) controller.close();
              else {
                controller.enqueue(encoder.encode(frame.value));
                await Bun.sleep(0);
              }
            },
          }), { headers: {
            "Content-Type": ISSUE_STREAM_TYPE,
            "Cache-Control": "no-store",
            "X-Mirror-Revision": String(revision),
          } });
        }
      }
      const { body, revision } = deps.issues.list();
      const response = json(body);
      response.headers.set("X-Mirror-Revision", String(revision));
      return response;
    }),
    "/api/fts-search": {
      GET: localOnly((req) => {
        if (!deps.issues.ftsSearch) return new Response(null, { status: 404 });
        const params = new URL(req.url).searchParams;
        const q = params.get("q") ?? "";
        const limit = Number(params.get("limit") ?? 50);
        return Response.json(deps.issues.ftsSearch(q, Number.isFinite(limit) ? limit : 50));
      }),
    },
    "/api/search-text": { GET: localOnly((req) => Response.json(deps.issues.searchText(new URL(req.url).searchParams.get("key") ?? undefined))) },
    "/api/search": { GET: localOnly(jiraIssueSearchResponse(deps.issues.search)) },
    "/api/avatar": { GET: localOnly(deps.avatar) },
    "/api/favicon": { GET: localOnly(deps.favicon) },
    "/api/smart-link": localOnly(async (req: Request) =>
      Response.json(await deps.smartLinkDetails(new URL(req.url).searchParams.get("url") ?? "")),
    ),
    "/api/link-preview": localOnly(async (req: Request) =>
      Response.json(await deps.fetchPreview(new URL(req.url).searchParams.get("url") ?? "")),
    ),
    "/api/issues/:key": localOnly(async (req: BunRequest<"/api/issues/:key">) => {
      try {
        const full = await deps.issues.detail(req.params.key);
        return full ? json(full) : Response.json({ error: "not found" }, { status: 404 });
      } catch {
        return Response.json(
          { error: "Could not read Jira issue details. Retry the request." },
          { status: 503 },
        );
      }
    }),
    "/api/issues/:key/pull-requests": localOnly(async (req: BunRequest<"/api/issues/:key/pull-requests">) => {
      try {
        return Response.json(await deps.issues.pullRequests(req.params.key));
      } catch {
        return Response.json({ error: "Could not read the pull requests from Jira." }, { status: 503 });
      }
    }),
    "/api/issues/:key/history": localOnly(async (req: BunRequest<"/api/issues/:key/history">) => {
      try {
        const history = await deps.issues.history(req.params.key);
        return history ? json(history) : Response.json({ error: "not found" }, { status: 404 });
      } catch {
        return Response.json(
          { error: "Could not read the Jira history. Retry the request." },
          { status: 503 },
        );
      }
    }),
    "/api/writes": localOnly(() => Response.json(journal.pending(), { headers: { "Cache-Control": "no-store" } })),
    "/api/writes/:id/request": localOnly((req: BunRequest<"/api/writes/:id/request">) => {
      if (req.method !== "GET") return new Response(null, { status: 405 });
      const input = journal.request(req.params.id);
      return input ? Response.json(input, { headers: { "Cache-Control": "no-store" } }) : new Response(null, { status: 404 });
    }),
    "/api/writes/:id": localOnly((req: BunRequest<"/api/writes/:id">) => {
      if (req.method !== "GET") return new Response(null, { status: 405 });
      const job = journal.status(req.params.id);
      if (!job) return Response.json({ error: "No such write." }, { status: 404 });
      return job.state === "pending" ? accepted(job.id) : writeJsonResponse(job.result);
    }),
    "/api/boards/:board/sprints": {
      POST: writable(async (req: BunRequest<"/api/boards/:board/sprints">) => {
        const board = Number(req.params.board);
        const body: { ops?: { command?: unknown }[] } | null = await req.json().catch(() => null);
        const command = body?.ops?.[0]?.command;
        if (!Number.isSafeInteger(board) || board <= 0 || !isSprintCommand(command))
          return Response.json({ error: "Invalid sprint request." }, { status: 400 });
        const id = writeId(req);
        return submit(req, id, { kind: "ops", key: sprintWriteKey(board), board,
          ops: [{ op: "sprint.manage", board, command, client: id }], settle: false, resend: false });
      }),
    },
    "/api/issues/:key/ops": {
      POST: writable(async (req: BunRequest<"/api/issues/:key/ops">) => {
        let body: { ops: unknown; board?: unknown; settle?: unknown; resend?: unknown };
        try {
          body = (await req.json()) as typeof body;
        } catch {
          return Response.json({ error: "Invalid request" }, { status: 400 });
        }
        if (!isWriteOps(body.ops) || (body.ops[0]?.op === "create" && !isAppKey(req.params.key)))
          return Response.json({ error: "Invalid request" }, { status: 400 });
        if (!body.ops.length) return writeJsonResponse(await deps.issues.applyOps(req.params.key, [], typeof body.board === "number" ? body.board : undefined));
        const id = writeId(req);
        const ops = body.ops.map((op, index) =>
          (op.op === "create" || op.op === "comment") && !op.client ? { ...op, client: `request:${id}:${index}` } : op);
        return submit(req, id, { kind: "ops", key: req.params.key, ops,
          ...(typeof body.board === "number" ? { board: body.board } : {}),
          settle: body.settle !== false, resend: body.resend === true });
      }),
    },
    "/api/issues/:key/attachments": {
      POST: writable(async (req: BunRequest<"/api/issues/:key/attachments">) => {
        const form = await req.formData().catch(() => undefined),
          file = form?.get("file"),
          client = form?.get("client");
        if (!(file instanceof File)) return Response.json({ error: "Choose a file." }, { status: 400 });
        const bytes = new Uint8Array(await file.arrayBuffer());
        const id = writeId(req);
        return submit(req, id, { kind: "upload", key: req.params.key, name: file.name, type: file.type,
          client: typeof client === "string" && client ? client : id,
          digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") }, bytes);
      }),
    },
    // The attachment an upload made, by the app's id for it, so a cut-off draft upload is removed by id, never guessed (R2-comments-D5).
    "/api/uploads/:client": localOnly((req: BunRequest<"/api/uploads/:client">) => {
      // No id yet: the upload was sent and its answer hasn't come (or was lost).
      const queued = journal.pending().some(job => job.input.kind === "upload" && job.input.client === req.params.client);
      if (queued) return Response.json({ pending: true });
      const made = deps.issues.uploadRecord(req.params.client);
      return made
        ? Response.json(
            made.key ? { id: made.key, ...(made.found ? { found: true } : {}) } : { pending: true },
          )
        : Response.json({ error: "No such upload" }, { status: 404 });
    }),
    "/api/issues/:key/media/:mediaId": localOnly(
      async (req: BunRequest<"/api/issues/:key/media/:mediaId">) => {
        if (req.method !== "GET")
          return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
        try {
          const attachment = await deps.issues.media.resolve(req.params.key, req.params.mediaId);
          return attachment
            ? Response.json(attachment, { headers: { "Cache-Control": "private, no-store" } })
            : Response.json({ error: "Media not found" }, { status: 404 });
        } catch {
          return Response.json(
            { error: "Could not resolve media. Retry the request." },
            { status: 503 },
          );
        }
      },
    ),
    "/api/auth/token": {
      GET: localOnly(async () => {
        if (!deps.authToken) return Response.json({ error: "Token rotation unavailable" }, { status: 404 });
        return Response.json(
          deps.authToken.info(),
          { headers: { "Cache-Control": "private, no-store" } },
        );
      }),
      POST: localOnly(async (req: Request) => {
        if (!deps.authToken) return Response.json({ error: "Token rotation unavailable" }, { status: 404 });
        const body = (await req.json().catch(() => null)) as { token?: unknown } | null;
        const token = typeof body?.token === "string" ? body.token.trim() : "";
        if (!token) return Response.json({ error: "Paste your new Jira API token." }, { status: 400 });
        try {
          const result = await deps.authToken.rotate(token);
          return Response.json({ ok: true, ...result });
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : "Could not verify the Jira API token." },
            { status: 400 },
          );
        }
      }),
    },
    "/api/auth/store": {
      POST: localOnly(async (req: Request) => {
        if (!deps.authToken) return Response.json({ error: "Token storage unavailable" }, { status: 404 });
        const body = (await req.json().catch(() => null)) as { store?: unknown } | null;
        const store = credentialStoreKind(body?.store);
        if (!store) return Response.json({ error: "Choose where to keep the Jira token." }, { status: 400 });
        try {
          await deps.authToken.switchStore(store);
          return Response.json({ ok: true, ...deps.authToken.info() }, { headers: { "Cache-Control": "private, no-store" } });
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : "Could not move the Jira token." },
            { status: 422 },
          );
        }
      }),
    },
    "/api/issues/:key/attachments/:id": localOnly(
      async (req: BunRequest<"/api/issues/:key/attachments/:id">) => {
        try {
          return await deps.issues.media.content(req, req.params.key, req.params.id);
        } catch {
          return Response.json(
            { error: "Could not load attachment. Retry the request." },
            { status: 503 },
          );
        }
      },
    ),
  });
}
