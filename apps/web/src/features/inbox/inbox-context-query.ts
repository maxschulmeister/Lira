import { fetchApi, profileKey } from "../../lib/profile";
/**
 * React Query hooks & local caches for rich Inbox notification context.
 * Fetches /api/inbox/context on demand when a notification is selected (and optionally
 * warms Confluence rows in the background so left-list subtitles & no-op suppression upgrade live).
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { QueryObserver, type QueryObserverResult } from "@tanstack/query-core";
import { readSessionStored } from "../../lib/browser-storage";
import { ME, queryClient, statusOf } from "../../state/store";
import type { InboxContext, JiraContext } from "@lira/shared/inbox-context";
import { summarizeJiraGroup, type JiraIssueSnapshot } from "@lira/shared/inbox-jira-context";
import type { Issue } from "@lira/shared/issue-model";
import { notificationSource, type InboxItem, type InboxNote } from "@lira/shared/inbox-model";

const COMMENT_CACHE_KEY = profileKey("lira:inbox-comment-prev:v1");

/** Remembers previous comment previews seen in this browser so "updated the comment" can show an inline word diff. */
const prevCommentBodies = new Map<string, string>();
let loadedCommentCache = false;

function ensureCommentCache() {
  if (loadedCommentCache || typeof sessionStorage === "undefined") return;
  loadedCommentCache = true;
  const raw = readSessionStored<Record<string, string>>(
    COMMENT_CACHE_KEY,
    (v) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {}),
    {},
  );
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string") prevCommentBodies.set(k, v);
}

export function rememberCommentBody(key: string, commentId: string, body: string) {
  if (!key || !commentId || !body) return;
  ensureCommentCache();
  const id = `${key}:${commentId}`;
  const existing = prevCommentBodies.get(id);
  if (existing === body) return;
  if (!existing) {
    prevCommentBodies.set(id, body);
    try {
      const obj: Record<string, string> = {};
      for (const [k, v] of [...prevCommentBodies.entries()].slice(-120)) obj[k] = v;
      sessionStorage.setItem(COMMENT_CACHE_KEY, JSON.stringify(obj));
    } catch {}
  }
}

export function previousCommentBodyOf(key: string, commentId: string, currentBody: string): string | undefined {
  if (!key || !commentId) return undefined;
  ensureCommentCache();
  const prev = prevCommentBodies.get(`${key}:${commentId}`);
  return prev && prev !== currentBody ? prev : undefined;
}

/** The issue as the context reads it, from the mirror already in the store: the pane paints from this, so it never waits
 *  for `/api/inbox/context` to know the issue's status, resolution or one pull request's state. */
function mirroredIssueSnapshot(issue: Issue | undefined): JiraIssueSnapshot | undefined {
  if (!issue) return undefined;
  const status = statusOf(issue);
  // The mirror names one pull request (`prNumber`) until the list is read; the card's chip is the same either way.
  const prs = issue.prNumber !== undefined ? [{ number: issue.prNumber, status: issue.prStatus ?? "" }] : [];
  return {
    key: issue.key,
    ...(status?.name ? { status: status.name } : {}),
    ...(status?.category ? { statusCategory: status.category } : {}),
    ...(issue.assignee?.name ? { assignee: issue.assignee.name } : {}),
    ...(issue.priority ? { priority: issue.priority } : {}),
    prs,
  };
}

/** The notification context the row already carries, as the pane paints it with the issue, before `/api/inbox/context`
 *  answers. Its notes hold the status move, the mention and the comment, and the mirror holds the issue and its one named
 *  pull request, so the request only fills in what the row cannot know (every pull request, field changes) without moving
 *  the issue behind it. */
export function rowJiraContext(item: InboxItem, issue?: Issue): JiraContext {
  const prevBody =
    item.key && item.commentId && /updated the comment/i.test(item.message)
      ? previousCommentBodyOf(item.key, item.commentId, item.preview)
      : undefined;
  return summarizeJiraGroup({
    item,
    notes: item.group?.notes ?? [],
    history: [],
    issue: mirroredIssueSnapshot(issue),
    currentUserId: ME.id,
    currentUserName: ME.name,
    ...(prevBody ? { previousCommentBody: prevBody } : {}),
    ...(item.enrichment?.reply ? { reply: item.enrichment.reply } : {}),
  });
}

const contextKey = (item: Pick<InboxItem, "id" | "head">, noteCount: number) =>
  ["inbox-context", item.id, item.head, noteCount] as const;

async function fetchInboxContext(
  item: InboxItem,
  notes: readonly InboxNote[],
  signal?: AbortSignal,
): Promise<InboxContext | null> {
  const prevBody =
    item.key && item.commentId && /updated the comment/i.test(item.message)
      ? previousCommentBodyOf(item.key, item.commentId, item.preview)
      : undefined;
  const res = await fetchApi("/api/inbox/context", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item, notes, ...(prevBody ? { previousCommentBody: prevBody } : {}) }),
  });
  if (res.status === 404 || res.status === 204) return null;
  if (!res.ok) throw new Error("Could not load notification context.");
  return (await res.json()) as InboxContext;
}

/** No row's context: the empty result a snapshot answers while the observer still holds the previous row's query. */
const NO_CONTEXT = { data: undefined, isPending: true } as unknown as QueryObserverResult<InboxContext | null, Error>;
const sameKey = (a: readonly unknown[] | undefined, b: readonly unknown[]) =>
  !!a && a.length === b.length && a.every((value, i) => value === b[i]);

/** Subscribes to rich server-computed context for a selected notification (Confluence or Jira). */
export function useInboxContext(item: InboxItem | undefined, notes?: readonly InboxNote[]) {
  const effectiveNotes = useMemo(() => (notes?.length ? notes : (item?.group?.notes ?? [])), [notes, item?.group?.notes]);
  const enabled = !!item && (notificationSource(item) === "Confluence" || !!item.key);
  const options = useMemo(
    () => ({
      queryKey: item ? contextKey(item, effectiveNotes.length) : (["inbox-context", "none"] as const),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        item ? fetchInboxContext(item, effectiveNotes, signal) : Promise.resolve(null),
      enabled,
      staleTime: 60_000,
      retry: false,
    }),
    [item, effectiveNotes, enabled],
  );
  const [observer] = useState(() => new QueryObserver<InboxContext | null, Error>(queryClient, options));
  useEffect(() => {
    observer.setOptions(options);
  }, [observer, options]);
  // The observer keeps the previous row's options until the effect runs. A snapshot reads its current query, so a pane that
  // moved to another row never paints the last one's context (which holds its own diffs, mention and milestone).
  const snapshot = useCallback(
    () => (sameKey(observer.getCurrentQuery().options.queryKey, options.queryKey) ? observer.getCurrentResult() : NO_CONTEXT),
    [observer, options],
  );
  return useSyncExternalStore(
    useCallback((listener) => observer.subscribe(listener), [observer]),
    snapshot,
    snapshot,
  );
}
