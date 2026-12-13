/**
 * Server-side read-only notification context enrichment for both Confluence and Jira.
 * Reuses Lira's local mirror for mirrored Jira issues and caches read-only GETs
 * for Confluence pages and unmirrored Jira issues.
 */
import { adfText, notificationSource, type InboxFeed, type InboxItem, type InboxNote, type InboxRowEnrichment } from "@lira/shared/inbox-model";
import type { InboxContext } from "@lira/shared/inbox-context";
import { summarizeJiraGroup, type JiraIssueSnapshot, type JiraReply } from "@lira/shared/inbox-jira-context";
import type { HistoryEntry } from "@lira/shared/jira-history";
import { createConfluenceContextService, type ConfluenceRead } from "./confluence-context";
import type { InboxEnrichmentStore } from "./inbox-enrichment-store";

export type InboxContextDeps = {
  track?: (work: Promise<unknown>) => void;
  read: ConfluenceRead;
  clientInfo: () => Promise<{ user: { id: string; name: string } }>;
  store?: InboxEnrichmentStore;
  issueDetail?: (key: string) => Promise<string | undefined>;
  issueHistory?: (key: string) => Promise<string | undefined>;
  issuePullRequests?: (key: string) => Promise<unknown>;
};

const ENRICHMENT_REFRESH_MS = 10 * 60_000;

function toRowEnrichment(ctx: InboxContext): InboxRowEnrichment {
  if (ctx.kind === "confluence") {
    const commentOnlyResolved =
      !ctx.editDiff &&
      ctx.inlineThreads.length > 0 &&
      ctx.inlineThreads.every((t) => t.resolutionStatus === "resolved");
    return {
      ...(ctx.summaryLine ? { summaryLine: ctx.summaryLine } : {}),
      ...(ctx.mentionsMe ? { mentionsMe: true } : {}),
      ...(commentOnlyResolved ? { settled: true } : {}),
      ...(ctx.suppressedReason ? { suppressedReason: ctx.suppressedReason } : {}),
    };
  }
  return {
    ...(ctx.summaryLine ? { summaryLine: ctx.summaryLine } : {}),
    ...(ctx.mention && !ctx.mention.repliedByMe && !ctx.mention.issueSettled ? { mentionsMe: true } : {}),
    ...(ctx.settled ? { settled: true } : {}),
    ...(ctx.suppressedReason ? { suppressedReason: ctx.suppressedReason } : {}),
    ...(ctx.commentDeleted ? { commentDeleted: true } : {}),
    ...(ctx.reply
      ? { reply: { ...(ctx.reply.author ? { author: ctx.reply.author } : {}), toYou: ctx.reply.toYou, ...(ctx.reply.comment ? { comment: ctx.reply.comment } : {}) } }
      : {}),
  };
}

type CacheEntry<T> = { at: number; value: T };
const UNMIRRORED_TTL_MS = 2 * 60_000;

function mapRawChangelog(raw: any): HistoryEntry[] {
  const list = Array.isArray(raw?.histories) ? raw.histories : [];
  return list.map((h: any) => ({
    id: String(h.id ?? ""),
    at: String(h.created ?? ""),
    actor: h.author
      ? {
          id: String(h.author.accountId ?? h.author.name ?? ""),
          name: String(h.author.displayName ?? h.author.name ?? "Someone"),
          ...(h.author.avatarUrls?.["48x48"] ? { avatar: String(h.author.avatarUrls["48x48"]) } : {}),
        }
      : null,
    items: (Array.isArray(h.items) ? h.items : []).map((i: any) => ({
      field: String(i.field ?? ""),
      ...(i.fieldId ? { fieldId: String(i.fieldId) } : {}),
      from: i.from != null ? String(i.from) : null,
      fromText: i.fromString != null ? String(i.fromString) : null,
      to: i.to != null ? String(i.to) : null,
      toText: i.toString != null ? String(i.toString) : null,
    })),
  }));
}

function mapPrList(raw: unknown): NonNullable<JiraIssueSnapshot["prs"]> {
  const list = Array.isArray(raw) ? raw : [];
  return list.flatMap((p: any) => {
    if (!p || typeof p !== "object") return [];
    const num = p.number != null ? String(p.number) : p.id != null ? String(p.id) : "";
    const status = String(p.status ?? p.state ?? "");
    if (!num && !status) return [];
    return [
      {
        number: num.startsWith("#") ? num : num ? `#${num}` : "PR",
        status,
        ...(typeof p.title === "string" ? { title: p.title } : {}),
        ...(typeof p.url === "string" ? { url: p.url } : {}),
      },
    ];
  });
}

function parseIssueSnapshot(key: string, full: any, prsRaw: unknown): JiraIssueSnapshot {
  const fields = full?.fields ?? full ?? {};
  const commentsRaw = Array.isArray(fields.comment?.comments)
    ? fields.comment.comments
    : Array.isArray(fields.comments)
      ? fields.comments
      : [];
  return {
    key,
    status: fields.status?.name ?? (typeof fields.status === "string" ? fields.status : undefined),
    statusCategory: fields.status?.statusCategory?.key ?? fields.statusCategory,
    resolution: fields.resolution?.name ?? (typeof fields.resolution === "string" ? fields.resolution : undefined),
    assignee: fields.assignee?.displayName ?? fields.assignee?.name ?? undefined,
    priority: fields.priority?.name ?? (typeof fields.priority === "string" ? fields.priority : undefined),
    prs: mapPrList(prsRaw),
    comments: commentsRaw.map((c: any) => ({
      id: String(c.id ?? ""),
      authorId: c.author?.accountId ?? c.author?.id ?? undefined,
      authorName: c.author?.displayName ?? c.author?.name ?? undefined,
      created: String(c.created ?? ""),
      bodyText: typeof c.body === "string" ? c.body : adfText(c.body),
    })),
  };
}

export function createInboxContextService(deps: InboxContextDeps) {
  const confluence = createConfluenceContextService(deps.read);
  const unmirroredCache = new Map<string, CacheEntry<{ issue: JiraIssueSnapshot; history: HistoryEntry[] }>>();
  const warming = new Set<string>();

  /** The comment a comment notification is about, and the parent it answers. Jira's issue read doesn't carry a comment's
   *  `parentId` (its `fields=comment` list leaves it out), so the one comment the row is about is read on its own. */
  async function readReply(item: InboxItem, issue: JiraIssueSnapshot | undefined): Promise<JiraReply | undefined> {
    if (item.kind !== "comment" || !item.key || !item.commentId) return undefined;
    const comment = await deps.read<any>(
      `/rest/api/3/issue/${encodeURIComponent(item.key)}/comment/${encodeURIComponent(item.commentId)}`,
    ).catch(() => undefined);
    const parentId = comment?.parentId ? String(comment.parentId) : "";
    if (!parentId) return undefined;
    const parent = issue?.comments?.find((c) => c.id === parentId);
    return {
      parentId,
      ...(parent?.authorId ? { authorId: parent.authorId } : {}),
      ...(parent?.authorName ? { author: parent.authorName } : {}),
      ...(parent?.bodyText ? { comment: parent.bodyText } : {}),
    };
  }

  async function readUnmirroredIssue(key: string): Promise<{ issue?: JiraIssueSnapshot; history: HistoryEntry[] }> {
    const hit = unmirroredCache.get(key);
    if (hit && Date.now() - hit.at < UNMIRRORED_TTL_MS) return hit.value;
    try {
      const raw = await deps.read<any>(
        `/rest/api/3/issue/${encodeURIComponent(key)}?fields=status,resolution,assignee,priority,summary,issuetype,comment&expand=changelog`,
      );
      const value = {
        issue: parseIssueSnapshot(key, raw, []),
        history: mapRawChangelog(raw?.changelog),
      };
      unmirroredCache.set(key, { at: Date.now(), value });
      if (unmirroredCache.size > 100) {
        const oldest = unmirroredCache.keys().next().value;
        if (oldest) unmirroredCache.delete(oldest);
      }
      return value;
    } catch {
      return { history: [] };
    }
  }

  async function resolve(
    item: InboxItem,
    notes: readonly InboxNote[],
    previousCommentBody?: string,
    allowUnmirroredFetch = true,
  ): Promise<InboxContext> {
    const me = await deps.clientInfo().then((c) => c.user).catch(() => undefined);

    if (!item.key && notificationSource(item) === "Confluence") {
      const ctx = await confluence.enrich(item, notes, me?.id);
      if (ctx.available) deps.store?.put(item.id, item.head, toRowEnrichment(ctx));
      return ctx;
    }

    if (item.key) {
      let issue: JiraIssueSnapshot | undefined;
      let history: HistoryEntry[] = [];
      try {
        const [detailJson, historyJson, prsRaw] = await Promise.all([
          deps.issueDetail ? deps.issueDetail(item.key).catch(() => undefined) : Promise.resolve(undefined),
          deps.issueHistory ? deps.issueHistory(item.key).catch(() => undefined) : Promise.resolve(undefined),
          deps.issuePullRequests ? deps.issuePullRequests(item.key).catch(() => []) : Promise.resolve([]),
        ]);
        if (detailJson) {
          issue = parseIssueSnapshot(item.key, JSON.parse(detailJson), prsRaw);
        }
        if (historyJson) {
          const parsed = JSON.parse(historyJson);
          if (Array.isArray(parsed)) history = parsed as HistoryEntry[];
        }
      } catch {
        // Fall through to unmirrored Jira read below
      }
      if (allowUnmirroredFetch && (!issue || !history.length)) {
        const fallback = await readUnmirroredIssue(item.key);
        if (!issue && fallback.issue) issue = fallback.issue;
        if (!history.length && fallback.history.length) history = fallback.history;
      }
      const reply = await readReply(item, issue);
      const ctx = summarizeJiraGroup({
        item,
        notes,
        history,
        issue,
        currentUserId: me?.id,
        currentUserName: me?.name,
        previousCommentBody,
        ...(reply ? { reply } : {}),
      });
      if (issue || history.length || ctx.suppressedReason || ctx.summaryLine) {
        deps.store?.put(item.id, item.head, toRowEnrichment(ctx));
      }
      return ctx;
    }

    const ctx = await confluence.enrich(item, notes, me?.id);
    if (ctx.available) deps.store?.put(item.id, item.head, toRowEnrichment(ctx));
    return ctx;
  }

  /** Warms SQLite enrichment summaries in the background (bounded concurrency = 3, never fetches unmirrored Jira). */
  function warmInBackground(items: readonly InboxItem[]) {
    if (!deps.store) return;
    const now = Date.now();
    const queue = items
      .filter((item) => {
        const key = `${item.id}:${item.head}`;
        if (warming.has(key)) return false;
        const cached = deps.store!.get(item.id, item.head);
        return !cached || now - cached.updatedAt > ENRICHMENT_REFRESH_MS;
      })
      .slice(0, 25);
    if (!queue.length) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        const item = queue[cursor++]!;
        const key = `${item.id}:${item.head}`;
        warming.add(key);
        try {
          await resolve(item, item.group?.notes ?? [], undefined, false);
        } catch {
          // Background warming is best-effort
        } finally {
          warming.delete(key);
        }
      }
    };
    for (let i = 0; i < Math.min(3, queue.length); i++) {
      const work = worker();
      deps.track?.(work);
    }
  }

  /** Synchronously attaches cached SQLite enrichments to an InboxFeed and queues background warming for uncached rows. */
  function decorateFeed(feed: InboxFeed): InboxFeed {
    if (!deps.store) return feed;
    warmInBackground(feed.items);
    return {
      ...feed,
      items: feed.items.map((item) => {
        const hit = deps.store!.get(item.id, item.head);
        return hit ? { ...item, enrichment: hit.enrichment } : item;
      }),
    };
  }

  return { resolve, decorateFeed, warmInBackground };
}
