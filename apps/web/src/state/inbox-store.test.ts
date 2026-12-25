import { expect, test } from "bun:test";
import { QueryClient, type InfiniteData } from "@tanstack/query-core";
import { createInboxStore, type Feed } from "./inbox-store";
import { Unreachable } from "./jira-media";
import { reminderItem, unreadCount, type InboxItem } from "@lira/shared/inbox-model";

const row = (n: number, unread: boolean): InboxItem => ({
  id: `group-${n}`,
  head: `head-${n}`,
  key: `TEST-${n}`,
  title: `Issue ${n}`,
  url: `https://example.atlassian.net/browse/TEST-${n}`,
  issueType: "Task",
  time: "2026-11-20T10:00:00.000Z",
  category: "direct",
  count: 1,
  others: [],
  actor: null,
  kind: "assigned",
  message: "assigned",
  preview: "",
  status: "To Do",
  link: "",
  commentId: "",
  unread,
});

function harness(opts: {
  send: (body: object) => Promise<{ groups?: string[] } | null>;
  fetchPage: (query: URLSearchParams, signal: AbortSignal) => Promise<Feed>;
  /** The first page the cache and the reload seed hold; the default holds an unread and a read row. */
  feed?: Feed;
  /** A reload: the browser storage an earlier store wrote. */
  storage?: Map<string, string>;
  readTimeout?: number;
}) {
  const storage = opts.storage ?? new Map<string, string>();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const initialFeed: Feed = opts.feed ?? {
    unseen: 0,
    items: [row(1, true), row(4, false)],
    more: false,
    unread: [{ id: "group-1", head: "head-1" }],
    writable: true,
  };
  storage.set("feed-all", JSON.stringify(initialFeed));
  queryClient.setQueryData<InfiniteData<Feed, string>>(["inbox", "all"], {
    pages: [initialFeed],
    pageParams: [""],
  });
  const store = createInboxStore({
    queryClient,
    get: () => ({ issues: new Map(), clock: Date.now() }),
    set: () => {},
    ui: { send: () => {} },
    statusOf: () => undefined,
    read: <T>(name: string, fallback: T): T => {
      const raw = storage.get(name);
      return raw ? (JSON.parse(raw) as T) : fallback;
    },
    save: (name, value) => void storage.set(name, JSON.stringify(value)),
    fetchPage: (query, signal) => opts.fetchPage(query, signal),
    readTimeout: opts.readTimeout,
    send: opts.send,
    openRow: () => {},
    clearSelection: () => {},
    confirm: async () => true,
    shown: () => true,
    fullPage: () => false,
  });
  return { store, queryClient, storage };
}

test("confirmed read/unread mark survives a failed feed refetch without snapping back", async () => {
  const { store, queryClient, storage } = harness({
    send: async () => ({}),
    fetchPage: async () => {
      throw new Unreachable(new Error("offline"));
    },
  });
  // Keep query observed so invalidateQueries attempts a refetch that fails.
  const unsubscribe = store.feed("all").subscribe(() => {});
  try {
    await store.markRead([{ id: "group-4", head: "head-4" }], false);
    const data = queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"])!;
    expect(data.pages[0]!.items.find((i) => i.id === "group-4")!.unread).toBe(true);
    expect(data.pages[0]!.unread).toContainEqual({ id: "group-4", head: "head-4" });
    expect(store.localState()["head-4"]).toBeUndefined();
    expect(store.pendingCount()).toBe(0);
    const saved = JSON.parse(storage.get("feed-all")!) as Feed;
    expect(saved.items.find((i) => i.id === "group-4")!.unread).toBe(true);
  } finally {
    unsubscribe();
  }
});

test("a pre-mark inbox read cannot replace the confirmed page or its reload seed", async () => {
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Feed>();
  let reads = 0;
  const { store, queryClient, storage } = harness({
    send: async () => ({}),
    fetchPage: async () => {
      if (++reads > 1) throw new Unreachable(new Error("offline"));
      started.resolve();
      return late.promise;
    },
  });
  const feed = store.feed("all");
  const unsubscribe = feed.subscribe(() => {});
  try {
    const read = feed.refetch({ cancelRefetch: false });
    await started.promise;
    await store.markRead([row(1, true)], true);
    late.resolve({ unseen: 0, items: [row(1, true)], more: false, writable: true });
    await read;
    await late.promise;
    expect(queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"])?.pages[0]?.items[0]?.unread).toBe(false);
    const saved: Feed = JSON.parse(storage.get("feed-all")!);
    expect(saved.items[0]?.unread).toBe(false);
    expect(store.pendingCount()).toBe(0);
  } finally {
    unsubscribe();
  }
});

test("pendingCount tracks unconfirmed offline marks and retryNow wakes waiting retries immediately", async () => {  let attempts = 0;
  const { store } = harness({
    send: async () => {
      attempts++;
      if (attempts === 1) throw new Unreachable(new Error("offline"));
      return {};
    },
    fetchPage: async () => ({
      unseen: 0,
      items: [row(1, true), row(4, true)],
      more: false,
      unread: [
        { id: "group-1", head: "head-1" },
        { id: "group-4", head: "head-4" },
      ],
      writable: true,
    }),
  });
  expect(store.pendingCount()).toBe(0);
  const promise = store.markRead([{ id: "group-4", head: "head-4" }], false);
  await Bun.sleep(10);
  expect(attempts).toBe(1);
  expect(store.pendingCount()).toBe(1);

  store.retryNow();
  await promise;
  expect(attempts).toBe(2);
  expect(store.pendingCount()).toBe(0);
});

test("the unread count comes back the moment ⌥U is undone, and stays right while Jira's bell catches up", async () => {
  const page = (read: boolean, unread: NonNullable<Feed["unread"]>): Feed => ({
    unseen: 0,
    items: [row(1, !read), row(2, !read), row(4, false)],
    more: false,
    unread,
    writable: true,
  });
  const listed = [
    { id: "group-1", head: "head-1", count: 3 },
    { id: "group-2", head: "head-2", count: 1 },
  ];
  // Jira applies a 50-group write one group at a time: for half a minute its bell can still read as it did before the undo.
  let bell = page(false, listed);
  const { store, queryClient } = harness({
    send: async (body) => {
      const { action, groups = [] } = body as { action: string; groups?: string[] };
      // A read lands on the bell at once; an undo's unread writes are what Jira's page lags behind here.
      if (action === "read" || action === "read-all")
        bell = page(true, action === "read-all" ? [] : (bell.unread ?? []).filter((u) => !groups.includes(u.id)));
      return action === "read-all" ? { groups: ["group-1", "group-2"] } : {};
    },
    fetchPage: async () => bell,
    feed: page(false, listed),
  });
  const unsubscribe = store.feed("all").subscribe(() => {});
  const total = () => {
    const data = queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"]);
    return unreadCount([...(data?.pages[0]?.unread ?? []), ...store.restoredUnread()], store.itemsOf(data), store.localState());
  };
  try {
    await Bun.sleep(5);
    expect(total()).toBe(4);
    // ⌥U: Jira's bell says every group is read from the write on; the undo comes before it has applied them.
    bell = page(true, []);
    await store.markAllRead();
    expect(total()).toBe(0);

    store.undoInbox();
    await Bun.sleep(20);
    // At once, with Jira's own weights (group 1 holds three unread notifications), not one per row.
    expect(total()).toBe(4);
    const stale = queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"])!;
    expect(store.itemsOf(stale).filter((r) => r.unread).map((r) => r.id)).toEqual(["group-1", "group-2"]);

    // The bell catches up: the count is Jira's again, and nothing is left to restore.
    bell = page(false, listed);
    await store.feed("all").refetch();
    expect(store.restoredUnread()).toEqual([]);
    expect(total()).toBe(4);

    // Reading one of them after the undo still wins.
    await store.markRead([{ id: "group-1", head: "head-1" }], true);
    expect(total()).toBe(1);
  } finally {
    unsubscribe();
  }
});

test("unread-only loads every unread group Jira counts, not just the first page", async () => {
  const listed = [1, 2, 3, 4, 5].map((n) => ({ id: `group-${n}`, head: `head-${n}` }));
  const pages: Feed[] = [
    { unseen: 0, items: [row(1, true)], more: true, cursor: "1", unread: listed, writable: true },
    { unseen: 0, items: [row(2, true), row(3, true)], more: true, cursor: "2", writable: true },
    { unseen: 0, items: [row(4, true), row(5, true)], more: false, writable: true },
  ];
  let reads = 0;
  const { store, queryClient } = harness({
    send: async () => ({}),
    fetchPage: async (query) => {
      reads++;
      const after = query.get("after");
      return after === "1" ? pages[1]! : after === "2" ? pages[2]! : pages[0]!;
    },
    feed: pages[0],
  });
  const unsubscribe = store.feed("all").subscribe(() => {});
  const data = () => queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"]);
  try {
    await Bun.sleep(5);
    // Jira counts five unread groups; only the first page's row is loaded.
    expect(store.unreadLoaded(data())).toBe(false);
    await store.loadUnread("all");
    expect(store.unreadLoaded(data())).toBe(true);
    expect(store.itemsOf(data()).map((r) => r.id)).toEqual(["group-1", "group-2", "group-3", "group-4", "group-5"]);
    // Nothing left to load: the drain stops instead of asking for another page.
    const before = reads;
    await store.loadUnread("all");
    expect(reads).toBe(before);
  } finally {
    unsubscribe();
  }
});

const reminder = (key: string, at = "2026-11-30T09:00:00.000Z") =>
  reminderItem({ key, at, title: `Remember ${key}` }, `https://example.atlassian.net/browse/${key}`);
/** A store whose every write to Jira is recorded: a reminder row must never be in one. */
function reminders(storage?: Map<string, string>) {
  const sent: object[] = [];
  const made = harness({
    send: async (body) => (sent.push(body), {}),
    fetchPage: async () => {
      throw new Unreachable(new Error("offline"));
    },
    storage,
  });
  const data = () => made.queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"]);
  return {
    ...made,
    sent,
    rows: () => made.store.orderOf(data(), made.store.localState(), made.store.shownView(), Date.now(), null).rows,
    unread: () => unreadCount(data()?.pages[0]?.unread, made.store.itemsOf(data()), made.store.localState()),
  };
}

test("a delivered reminder is an unread inbox row beside Jira's, filed once", () => {
  const { store, rows, unread } = reminders(),
    row = reminder("TEST-7");
  expect(unread()).toBe(1);
  expect(store.addReminder(row)).toBe(true);
  expect(rows().map((r) => r.id)).toEqual([row.id, "group-1", "group-4"]);
  expect(rows()[0]).toMatchObject({ kind: "reminder", unread: true, key: "TEST-7" });
  expect(unread()).toBe(2);
  // Another tab's timer, or a reload before the issue was saved as delivered, delivers the same reminder again.
  expect(store.addReminder(row)).toBe(false);
  expect(rows()).toHaveLength(3);
});

test("a reminder row's read mark stays in this browser, undoes, and never reaches Jira", async () => {
  const { store, sent, rows, unread } = reminders(),
    row = reminder("TEST-7");
  store.addReminder(row);
  await store.markRead([row], true, "mark as read");
  expect(rows()[0]!.unread).toBe(false);
  expect(unread()).toBe(1);
  expect(store.addReminder(row)).toBe(false);
  expect(rows()[0]!.unread).toBe(false);
  store.undoInbox();
  expect(rows()[0]!.unread).toBe(true);
  expect(unread()).toBe(2);
  expect(sent).toEqual([]);
  expect(store.localState()[row.head]).toBeUndefined();
  expect(store.pendingCount()).toBe(0);
});

test("mark all as read reads reminders here and Jira's rows in Jira, with no reminder in the write or its undo", async () => {
  const { store, sent, rows, unread } = reminders(),
    row = reminder("TEST-7"),
    gone = reminder("TEST-8");
  store.addReminder(row);
  store.addReminder(gone);
  store.deleteRow([gone]);
  await store.markAllRead();
  expect(sent).toEqual([{ action: "read-all" }]);
  expect(rows().map((r) => [r.id, r.unread])).toEqual([[row.id, false], ["group-1", false], ["group-4", false]]);
  expect(unread()).toBe(0);
  sent.length = 0;
  store.undoInbox();
  await Bun.sleep(1);
  expect(sent).toEqual([{ action: "unread", groups: ["group-1"] }]);
  expect(rows()[0]).toMatchObject({ id: row.id, unread: true });
});

test("deleting a reminder row hides it until the undo, like any row", () => {
  const { store, rows, unread } = reminders(),
    row = reminder("TEST-7");
  store.addReminder(row);
  store.deleteRow([row]);
  expect(rows().map((r) => r.id)).toEqual(["group-1", "group-4"]);
  expect(unread()).toBe(1);
  store.undoInbox();
  expect(rows()[0]).toMatchObject({ id: row.id, unread: true });
});

test("reminder rows, read or deleted, survive a reload", async () => {
  const first = reminders(),
    read = reminder("TEST-7"),
    kept = reminder("TEST-8"),
    deleted = reminder("TEST-9");
  for (const row of [read, kept, deleted]) first.store.addReminder(row);
  await first.store.markRead([read], true);
  first.store.deleteRow([deleted]);

  const reloaded = reminders(first.storage);
  expect(reloaded.rows().filter((r) => r.kind === "reminder").map((r) => [r.id, r.unread])).toEqual([
    [read.id, false],
    [kept.id, true],
  ]);
  expect(reloaded.unread()).toBe(2);
  expect(reloaded.store.addReminder(kept)).toBe(false);
});

test("a later reminder on the same issue takes the row's place, unread, without the old one's delete", () => {
  const { store, rows } = reminders(),
    old = reminder("TEST-7"),
    next = reminder("TEST-7", "2026-12-02T09:00:00.000Z");
  store.addReminder(old);
  store.deleteRow([old]);
  expect(store.addReminder(next)).toBe(true);
  expect(rows()[0]).toMatchObject({ id: old.id, head: next.head, unread: true });
  expect(store.localState()[old.head]).toBeUndefined();
  // An older reminder delivered late (a tab with stale data) never takes the newer one's place.
  expect(store.addReminder(old)).toBe(false);
  expect(rows()[0]!.head).toBe(next.head);
});

test("focus-aware read delay skips marking read while unfocused and marks once window regains focus", async () => {
  const sent: object[] = [];
  let hasFocus = false;
  let scheduled: (() => void) | undefined;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const initialFeed: Feed = {
    unseen: 0,
    items: [row(1, true)],
    more: false,
    unread: [{ id: "group-1", head: "head-1" }],
    writable: true,
  };
  queryClient.setQueryData<InfiniteData<Feed, string>>(["inbox", "all"], { pages: [initialFeed], pageParams: [""] });
  const store = createInboxStore({
    queryClient,
    scope: () => "test",
    get: () => ({ issues: new Map() }) as never,
    set: () => {},
    ui: { send: () => {} } as never,
    statusOf: () => undefined,
    read: (_n, fallback) => fallback,
    save: () => {},
    send: async (body) => {
      sent.push(body);
      return null;
    },
    fetchPage: async () => initialFeed,
    openRow: () => {},
    clearSelection: () => {},
    confirm: async () => true,
    shown: () => true,
    fullPage: () => false,
    focused: () => hasFocus,
    later: (fn) => {
      scheduled = fn;
      return () => {
        scheduled = undefined;
      };
    },
  });

  // Unfocused window: selecting the unread row does not schedule or send a read mark.
  store.selectRow(initialFeed.items[0]);
  expect(scheduled).toBeUndefined();
  expect(sent).toEqual([]);

  // Regaining OS focus arms the delayed read and marks the open row read once it fires.
  hasFocus = true;
  store.onWindowFocus();
  expect(scheduled).toBeDefined();
  scheduled!();
  await Bun.sleep(1);
  expect(sent).toEqual([{ action: "read", groups: ["group-1"] }]);
});

test("a feed read the browser never answers ends the whole-feed wait with an error, not a list that loads forever", async () => {
  const { store } = harness({
    send: async () => ({}),
    feed: {
      unseen: 0,
      items: [row(1, true)],
      more: true,
      cursor: "page-2",
      unread: [{ id: "group-1", head: "head-1" }],
      writable: true,
    },
    // A request parked behind a dead connection: it never answers, as a fetch waiting for a connection never does.
    fetchPage: (_query, signal) =>
      new Promise<Feed>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    readTimeout: 20,
  });
  const result = await store.loadAll("all");
  expect(result.isError).toBe(true);
});

/** Four rows, 1 and 2 unread, whose marks Jira takes; the feed answers with what Jira holds then. */
function several() {
  const unread = new Set(["group-1", "group-2"]),
    sent: { action: string; groups?: string[] }[] = [];
  const page = (): Feed => ({
    unseen: 0,
    items: [1, 2, 3, 4].map((n) => row(n, unread.has(`group-${n}`))),
    more: false,
    unread: [...unread].map((id) => ({ id, head: id.replace("group", "head") })),
    writable: true,
  });
  const { store } = harness({
    send: async (body) => {
      const write = body as { action: string; groups?: string[] };
      sent.push(write);
      for (const id of write.groups ?? [])
        if (write.action === "read") unread.delete(id);
        else unread.add(id);
      return {};
    },
    fetchPage: async () => page(),
    feed: page(),
  });
  const order = ["group-1", "group-2", "group-3", "group-4"];
  return { store, sent, order, ids: () => store.targetRows().map((r) => r.id) };
}

test("U marks every checked row read, then unread, and one undo takes a whole step back", async () => {
  const { store, sent, order } = several();
  store.checkAll(order);
  store.toggleRead();
  await Bun.sleep(5);
  // Only the unread ones change, so the undo doesn't touch rows that were read already.
  expect(sent).toEqual([{ action: "read", groups: ["group-1", "group-2"] }]);
  store.toggleRead();
  await Bun.sleep(5);
  expect(sent[1]).toEqual({ action: "unread", groups: order });
  store.undoInbox();
  await Bun.sleep(5);
  expect(sent[2]).toEqual({ action: "read", groups: order });
});

test("rows are checked one by one, and a range grows and shrinks from the last one picked without losing the others", () => {
  const { store, order, ids } = several();
  store.checkRow("group-1");
  store.checkRow("group-3");
  expect(ids()).toEqual(["group-1", "group-3"]);
  store.checkTo("group-4", order);
  expect(ids()).toEqual(["group-1", "group-3", "group-4"]);
  store.extendChecked(-1, order);
  expect(ids()).toEqual(["group-1", "group-3"]);
  store.checkRow("group-1");
  expect(ids()).toEqual(["group-3"]);
});

test("a range starts at the open row, and with nothing checked the actions take the open row", () => {
  const { store, order, ids } = several();
  store.restoreSelection("group-2");
  expect(ids()).toEqual(["group-2"]);
  store.extendChecked(1, order);
  expect(ids()).toEqual(["group-2", "group-3"]);
  store.uncheck();
  expect(ids()).toEqual(["group-2"]);
  // A row checked and let go again is no range's start once another row is open.
  store.checkRow("group-2");
  store.checkRow("group-2");
  store.restoreSelection("group-3");
  store.extendChecked(1, order);
  expect(ids()).toEqual(["group-3", "group-4"]);
});

test("the first row checked takes the open one along, and a range goes on from the open row once the last one picked is gone", () => {
  const { store, order, ids } = several();
  store.restoreSelection("group-2");
  store.checkRow("group-4");
  expect(ids()).toEqual(["group-2", "group-4"]);
  const left = order.slice(0, 3);
  store.keepChecked(left);
  store.extendChecked(1, left);
  expect(ids()).toEqual(["group-2", "group-3"]);
});

test("deleting the checked rows is one undo step, and a row the list no longer shows is not acted on", () => {
  const { store, order, ids } = several();
  store.checkAll(order);
  store.keepChecked(["group-1", "group-2"]);
  store.deleteRow();
  expect(Object.keys(store.localState()).sort()).toEqual(["head-1", "head-2"]);
  expect(ids()).toEqual([]);
  store.undoInbox();
  expect(store.localState()).toEqual({});
});

test("deleting checked rows moves on from the open one without reading the row it lands on", async () => {
  const { store, sent } = several();
  store.restoreSelection("group-1");
  store.checkRow("group-1");
  store.checkRow("group-3");
  store.deleteRow();
  expect(store.selected()).toBe("group-2");
  await Bun.sleep(350);
  expect(sent).toEqual([]);
});
