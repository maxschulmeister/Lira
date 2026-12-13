/**
 * Jira's in-app notifications (the bell), through the Atlassian GraphQL gateway's `notifications` field.
 * Not in Atlassian's public docs: every GraphQL string lives in this file, so a field change is a one-file fix.
 * The gateway needs `collabContextRoutingAri` (the site's ARI) to find the feed; without it every feed reads empty.
 */
import { jiraTimeouts } from "./jira";
import { GROUP_FIRST, GROUP_PAGE, groupPage, mapFeed, type InboxFeed, type InboxGroupPage, type InboxNote } from "@lira/shared/inbox-model";
import type { NotificationObservation } from "@lira/shared/notification-activity";
import { feedActivity } from "./atlassian-notification-activity";
import type { JiraAuth } from "./config";

const PAGE = 50;

/** Jira gave no answer: the connection failed or timed out. A mark is the same however often it lands, so it can go again. */
export class NoAnswer extends Error {}
const answered = (request: Promise<Response>) =>
  request.catch((cause: unknown) => {
    throw new NoAnswer(`Jira didn't answer: ${String(cause)}`, { cause });
  });

/** One notification (`InfluentsNotificationItem`): a feed head or a group's notification. */
const NOTE = `notificationId timestamp readState category
          analyticsAttributes { key value }
          content {
            type message url
            actor { displayName avatarURL }
            entity { title url status }
            path { title url }
            bodyItems { document { format data } }
          }`;
const FEED = `query InboxFeed($ari: String, $first: Int, $after: String, $category: InfluentsNotificationCategory) {
  notifications {
    unseenNotificationCount(collabContextRoutingAri: $ari)
    notificationFeed(first: $first, after: $after, collabContextRoutingAri: $ari, filter: { categoryFilter: $category }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        groupId groupSize readStates
        additionalActors { displayName avatarURL }
        headNotification { ${NOTE} }
      }
    }
  }
}`;
/** Groups per gateway request: the gateway answers a request in about as long whatever it holds, so the groups go as
 *  parallel requests of six. Measured on a 28-group feed: one request 1.63–1.83 s, six-group requests 1.36–1.63 s
 *  (R4-inbox-D5). */
export const GROUP_CHUNK = 6;
/** Maximum grouped rows prefetched alongside a feed page; older read groups hydrate lazily when expanded. */
export const GROUP_PREFETCH_CAP = 12;

/** Picks which multi-item groups to prefetch with the feed: every unread group (up to `GROUP_PREFETCH_CAP`) so recent
 *  mentions still promote cleanly, plus top recent groups to fill at least one `GROUP_CHUNK` request without blocking on
 *  dozens of older read groups. */
export function groupsToPrefetch(nodes: any[], max = GROUP_PREFETCH_CAP, minTop = GROUP_CHUNK): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (n: any) => {
    const id = n?.groupId ? String(n.groupId) : "";
    if (!id || Number(n.groupSize) <= 1 || seen.has(id) || out.length >= max) return;
    seen.add(id);
    out.push(id);
  };
  for (const n of nodes) {
    const states: unknown[] = Array.isArray(n?.readStates) ? n.readStates : [];
    const unread = states.length ? states.includes("unread") : n?.headNotification?.readState !== "read";
    if (unread) add(n);
  }
  for (const n of nodes) {
    if (out.length >= minTop) break;
    add(n);
  }
  return out;
}

const GROUP = `query InboxGroup($ari: String, $group: String!, $first: Int, $after: String) {
  notifications {
    notificationGroup(groupId: $group, first: $first, after: $after, collabContextRoutingAri: $ari) {
      pageInfo { hasNextPage endCursor }
      nodes { ${NOTE} }
    }
  }
}`;

const UNREAD_PAGE = 50;
const UNREAD = `query InboxUnread($ari: String, $after: String) {
  notifications {
    notificationFeed(first: ${UNREAD_PAGE}, after: $after, collabContextRoutingAri: $ari, filter: { readStateFilter: unread }) {
      pageInfo { hasNextPage endCursor }
      nodes { groupId groupSize headNotification { notificationId } }
    }
  }
}`;

/** What GET /api/inbox answers without a cursor: a tab's first page, and for the whole feed every unread group (the badge). */
export type FirstPage = InboxFeed & { unread?: { id: string; head: string; count?: number }[] };
type BellTab = "all" | "direct" | "watching";
const FIRST_PAGE_FRESH_MS = 3_000;

const PULSE = `query InboxPulse($ari: String) {
  notifications {
    unseenNotificationCount(collabContextRoutingAri: $ari)
    notificationFeed(first: 1, collabContextRoutingAri: $ari) {
      nodes { groupId groupSize readStates headNotification { notificationId } }
    }
    unread: notificationFeed(first: 50, collabContextRoutingAri: $ari, filter: { readStateFilter: unread }) {
      nodes { groupId groupSize headNotification { notificationId } }
    }
  }
}`;

export function createNotifications({ auth, canWrite, track }: {
  auth: () => JiraAuth;
  canWrite: () => boolean;
  track?: (work: Promise<unknown>) => void;
}) {
  let observeActivity: (events: NotificationObservation[]) => void = () => {};
  let observeGroup: (id: string, notes: readonly InboxNote[]) => void = () => {};

  function setInboxActivityObserver(feed: typeof observeActivity, group: typeof observeGroup) {
    observeActivity = feed;
    observeGroup = group;
  }

  async function gateway<T = any>(
    operationName: string,
    query: string,
    variables: object,
  ): Promise<T> {
    const { site, email, token } = auth();
    if (/^\s*mutation/.test(query) && !canWrite())
      throw new Error(`Jira writes are disabled for ${site}.`);
    // A stalled gateway must fail like any Jira read, not leave the inbox loading forever.
    const ari = await routingAri();
    const res = await answered(fetch(`${site}/gateway/api/graphql`, {
      method: "POST",
      signal: AbortSignal.timeout(jiraTimeouts.request),
      headers: {
        Authorization: "Basic " + btoa(`${email}:${token}`),
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        operationName,
        query,
        variables: { ...variables, ari },
      }),
    }));
    const body: any = await res.json().catch(() => null);
    if (!res.ok || !body?.data)
      throw new Error(
        `Jira notifications ${operationName} → ${res.status}: ${JSON.stringify(body?.errors ?? body).slice(0, 300)}`,
      );
    return body.data.notifications;
  }

  let ari: Promise<string> | undefined;
  /** `ari:cloud:platform::site/<cloudId>`, read once from the site's public tenant info. */
  function routingAri() {
    return (ari ??= (async () => {
      const { cloudId } = await (
        await answered(
          fetch(`${auth().site}/_edge/tenant_info`, {
            signal: AbortSignal.timeout(jiraTimeouts.request),
          }),
        )
      ).json();
      if (!cloudId) throw new Error("Jira did not return a cloud ID");
      return `ari:cloud:platform::site/${cloudId}`;
    })().catch((error) => {
      ari = undefined;
      throw error;
    }));
  }

  /** The first page of prefetched groups (aliases, like `mark`): each row leads with Linear's main notification, and
   *  expanding the group shows the same page at once. Unprefetched older groups read their page on demand when expanded. */
  async function groupNotes(groups: string[]): Promise<Record<string, { nodes: unknown[]; pageInfo?: any }>> {
    if (!groups.length) return {};
    const chunks: string[][] = [];
    for (let i = 0; i < groups.length; i += GROUP_CHUNK) chunks.push(groups.slice(i, i + GROUP_CHUNK));
    const read = await Promise.all(chunks.map(groupChunk));
    return Object.assign({}, ...read);
  }
  async function groupChunk(groups: string[]): Promise<Record<string, { nodes: unknown[]; pageInfo?: any }>> {
    const fields = groups
      .map(
        (_, i) =>
          `g${i}: notificationGroup(groupId: $g${i}, first: ${GROUP_FIRST}, collabContextRoutingAri: $ari) { pageInfo { hasNextPage endCursor } nodes { ${NOTE} } }`,
      )
      .join("\n");
    const vars = groups.map((_, i) => `$g${i}: String!`).join(", ");
    try {
      const data = await gateway(
        "InboxGroups",
        `query InboxGroups($ari: String, ${vars}) { notifications { ${fields} } }`,
        Object.fromEntries(groups.map((g, i) => [`g${i}`, g])),
      );
      return Object.fromEntries(
        groups.flatMap((g, i) => {
          const group = data?.[`g${i}`];
          return group ? [[g, { nodes: group.nodes ?? [], pageInfo: group.pageInfo }]] : [];
        }),
      );
    } catch (error) {
      console.error("[inbox] group notifications", String(error).slice(0, 200));
      return {};
    }
  }

  /** A row's notifications, newest first: the feed's first page (`GROUP_FIRST`), then five at a time as Jira's bell expands
   *  a group. */
  async function group(groupId: string, after?: string): Promise<InboxGroupPage> {
    const first = after ? GROUP_PAGE : GROUP_FIRST;
    const data = await gateway("InboxGroup", GROUP, { group: groupId, first, after: after ?? null });
    const page = groupPage(data.notificationGroup?.nodes, data.notificationGroup?.pageInfo, first);
    observeGroup(groupId, page.notes);
    return page;
  }
  /** Jira's bell tabs: Direct (assigned, mentioned, your issues) and Watching; no category is both. `after` is the previous page's cursor. */
  async function feed(category?: "direct" | "watching", after?: string): Promise<InboxFeed> {
    const data = await gateway("InboxFeed", FEED, {
      first: PAGE,
      after: after ?? null,
      category: category ?? null,
    });
    const page = data.notificationFeed?.pageInfo,
      nodes: any[] = data.notificationFeed?.nodes ?? [];
    const children = await groupNotes(groupsToPrefetch(nodes));
    const items = mapFeed(nodes, Object.fromEntries(Object.entries(children).map(([id, c]) => [id, c.nodes])));
    observeActivity(feedActivity(items, nodes, (id) => children[id]?.nodes ?? []));
    return {
      unseen: Number(data.unseenNotificationCount) || 0,
      items: items.map((item) => {
        const c = children[item.id];
        return c ? { ...item, group: groupPage(c.nodes, c.pageInfo, GROUP_FIRST) } : item;
      }),
      more: !!page?.hasNextPage && !!page.endCursor,
      ...(page?.endCursor ? { cursor: String(page.endCursor) } : {}),
    };
  }

  /** Every unread group in Jira's feed, with its unread notification count (`groupSize` under `readStateFilter: unread`). */
  async function unreadGroups(): Promise<{ id: string; head: string; count: number }[]> {
    const out: { id: string; head: string; count: number }[] = [];
    let after: string | null = null;
    // ponytail: 10 pages (about 500 unread groups) at most; raise it if anyone gets near that.
    for (let i = 0; i < 10; i++) {
      const f: any = (await gateway("InboxUnread", UNREAD, { after })).notificationFeed;
      const nodes = f?.nodes ?? [];
      for (const n of nodes)
        if (n?.groupId)
          out.push({
            id: String(n.groupId),
            head: String(n.headNotification?.notificationId ?? ""),
            count: Math.max(Number(n.groupSize) || 1, 1),
          });
      // Jira reports hasNextPage: true on the final short page before returning 0 nodes; stop once short.
      if (nodes.length < UNREAD_PAGE || !f?.pageInfo?.hasNextPage || !f.pageInfo.endCursor) break;
      after = String(f.pageInfo.endCursor);
    }
    return out;
  }

  /** The last first page Jira gave, per bell tab. Jira's feed takes 3–4 s to read (feed, then its groups); a browser with no
   *  page of its own shows this one at once and reads Jira's meanwhile, as one with a stored page does (R4-inbox-D5). Linear's
   *  inbox is instant because notifications are synced models in its local pool; this server is the nearest local copy. */
  const kept = new Map<BellTab, { page: FirstPage; at: number; generation: number }>();
  const firstPages = new Map<BellTab, { read: Promise<FirstPage>; generation: number }>();
  /** A page read across a write or a change detected by the pulse may predate it, so it isn't kept. */
  let generation = 0;
  function firstPage(kind?: "direct" | "watching"): Promise<FirstPage> {
    const tab = kind ?? "all";
    const at = generation;
    const active = firstPages.get(tab);
    if (active?.generation === at) return active.read;
    const cached = kept.get(tab);
    if (cached?.generation === at && Date.now() - cached.at < FIRST_PAGE_FRESH_MS)
      return Promise.resolve(cached.page);
    const read = Promise.all([feed(kind), kind ? undefined : unreadGroups().catch(() => undefined)])
      .then(([page, unread]): FirstPage => {
        const result = { ...page, ...(unread ? { unread } : {}) };
        if (at === generation) kept.set(tab, { page: result, at: Date.now(), generation: at });
        return result;
      })
      .finally(() => {
        if (firstPages.get(tab)?.read === read) firstPages.delete(tab);
      });
    firstPages.set(tab, { read, generation: at });
    return read;
  }
  /** The kept first page, without asking Jira; undefined until one was read since the server started or last wrote. */
  const keptFirstPage = (kind?: "direct" | "watching") => kept.get(kind ?? "all")?.page;
  /** Runs a write to the feed's read state (read, unread, read all): the kept pages go, since they may now be wrong, and a fresh one is read
   *  once it lands. */
  async function writing<T>(write: () => Promise<T>): Promise<T> {
    generation++;
    kept.clear();
    try {
      return await write();
    } finally {
      generation++;
      kept.clear();
      refreshKept();
    }
  }
  /** Warms the whole feed at startup and after it changes. Tabs asking for it share this read. */
  function refreshKept() {
    const refresh = firstPage()
      .catch((e) => console.error("[inbox] refresh", String(e).slice(0, 200)));
    track?.(refresh);
  }

  /** Read or unread, per row: a row is a Jira notification group, so the whole group changes. */
  async function mark(groups: string[], read: boolean) {
    const field = read ? "markNotificationsByGroupIdAsRead" : "markNotificationsByGroupIdAsUnread";
    const fields = groups
      .map((_, i) => `g${i}: ${field}(groupId: $g${i}, collabContextRoutingAri: $ari)`)
      .join("\n");
    const vars = groups.map((_, i) => `$g${i}: String!`).join(", ");
    await gateway(
      "InboxMark",
      `mutation InboxMark($ari: String, ${vars}) { notifications { ${fields} } }`,
      Object.fromEntries(groups.map((g, i) => [`g${i}`, g])),
    );
  }

  const markAllRead = () =>
    gateway(
      "InboxMarkAllRead",
      `mutation InboxMarkAllRead($ari: String) { notifications { markNotificationsAsRead(collabContextRoutingAri: $ari) } }`,
      {},
    );

  /** ⌥U: every unread row but the `except` heads (rows snoozed or deleted in the browser, which Linear leaves unread: R3-inbox-D3).
   *  When none of them is unread, Jira marks its whole feed in one call; otherwise the rest go by group. Returns the groups marked. */
  async function readAll(except: string[]) {
    const skip = new Set(except),
      unread = await unreadGroups(),
      groups = unread.filter((g) => !skip.has(g.head)).map((g) => g.id);
    // Skipped heads that are already read (old deletes kept in the browser) still allow the one-call path.
    if (groups.length === unread.length) await markAllRead();
    else for (let i = 0; i < groups.length; i += 50) await mark(groups.slice(i, i + 50), true);
    return groups;
  }

  /** Opening the inbox clears Jira's bell count, as opening the bell does. */
  async function clearUnseen() {
    await gateway(
      "InboxSeen",
      `mutation InboxSeen($ari: String) { notifications { clearUnseenCount(collabContextRoutingAri: $ari) } }`,
      {},
    );
    generation++;
    for (const entry of kept.values()) entry.page = { ...entry.page, unseen: 0 };
  }

  let lastPulse: string | undefined;
  let lastChecked = 0;
  let version = 0;
  /** Monotonic counter bumped whenever Jira's inbox pulse moves; lets reconnecting tabs detect missed updates. */
  const inboxVersion = () => version;
  /** Called from the mirror's inbox loop: a cheap read, at most every 10 s. True when the feed or any unread group moved,
   *  so the server refreshes its kept first page and tells open tabs to refetch. */
  async function unseenChanged(): Promise<boolean> {
    if (Date.now() - lastChecked < 8_000) return false;
    lastChecked = Date.now();
    const data = await gateway("InboxPulse", PULSE, {});
    const top = data.notificationFeed?.nodes?.[0];
    const topSig = top
      ? `${top.groupId ?? ""}:${top.headNotification?.notificationId ?? ""}:${top.groupSize ?? ""}:${(top.readStates ?? []).join(",")}`
      : "";
    const unreadSig = (data.unread?.nodes ?? [])
      .map((n: any) => `${n.groupId ?? ""}:${n.headNotification?.notificationId ?? ""}:${n.groupSize ?? ""}`)
      .join("|");
    const pulse = `${Number(data.unseenNotificationCount) || 0}#${topSig}#${unreadSig}`;
    const changed = lastPulse !== undefined && pulse !== lastPulse;
    lastPulse = pulse;
    if (changed) {
      version++;
      generation++;
      refreshKept();
    }
    return changed;
  }

  return {
    setInboxActivityObserver,
    group,
    feed,
    unreadGroups,
    firstPage,
    keptFirstPage,
    writing,
    refreshKept,
    mark,
    markAllRead,
    readAll,
    clearUnseen,
    inboxVersion,
    unseenChanged,
  };
}
