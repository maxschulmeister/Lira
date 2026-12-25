import { type Issue, type Status } from "@lira/shared/issue-model";
import { showNotification, INBOX_NOTIFICATION_ID } from "./app-notifications";
import { toasts } from "../components/toast-queue";
import { NoAnswer, Unreachable } from "./jira-media";
/** Inbox actions, pagination, and write sequencing over the application store. */
import {
  InfiniteQueryObserver,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/query-core";
import { DEFAULT_PUSH, type PushSettings } from "@lira/shared/inbox-push";
import {
  DEFAULT_VIEW,
  facetsOf,
  feedCategory,
  finding,
  inboxOrder,
  hasFilters,
  isReminder,
  isRetiredInboxId,
  sameInboxOrder,
  visibleItems,
  type FilterField,
  type InboxFeed,
  type InboxItem,
  type InboxOrder,
  type InboxView,
  type Local,
  type ShownView,
  unreadCount,
  withoutFilter,
  needsWholeFeed,
  LOADING_ORDER,
} from "@lira/shared/inbox-model";

export type Feed = InboxFeed & { writable: boolean };
export type Category = "all" | "direct" | "watching";
/** What a read write needs of a row: its Jira group and its head notification. Rows on unloaded pages have only these. */
export type InboxRow = Pick<InboxItem, "id" | "head">;
/** An unread group as Jira's bell lists it: its weight is how many of its notifications are unread. */
export type UnreadRow = { id: string; head: string; count: number };
/** Linear's confirmation for the bulk deletes: a title and a description, confirmed with a red "Delete all". */
export type DeleteConfirmation = { title: string; description: string };
export type InboxPorts = {
  queryClient: QueryClient;
  scope?: () => string;
  get: () => { issues: Map<string, Issue>; clock: number };
  set: (patch: { perf: string }) => void;
  ui: {
    send: (event: { type: "overlay.open"; overlay: "snooze" }) => void;
  };
  statusOf: (key: string) => Status | undefined;
  read: <T>(name: string, fallback: T) => T;
  save: (name: string, value: object) => void;
  fetchPage: (query: URLSearchParams, signal: AbortSignal) => Promise<Feed>;
  /** How long one feed read may wait before it fails. A request parked behind a dead connection never answers, and the list
   *  would show "Loading notifications…" for as long as the tab is open (qa-inbox-nav-6). */
  readTimeout?: number;
  /** The server's last first page (`?kept`), shown while Jira's is read when this browser stored none; none yet: undefined. */
  fetchKept?: (query: URLSearchParams) => Promise<Feed | undefined>;
  send: (body: object) => Promise<{ groups?: string[] } | null>;
  openRow: (item: InboxItem, open: "side" | "page") => void;
  clearSelection: () => void;
  confirm: (question: DeleteConfirmation) => Promise<boolean>;
  /** Whether the inbox is the screen: a row's delayed read lands only while its notification still shows. */
  shown: () => boolean;
  /** Whether the window currently has OS focus (Linear's `MarkNotificationAsRead`: never clear unreads in an unfocused window). */
  focused?: () => boolean;
  /** Whether the open notification fills the page rather than the inbox's split view (Linear's `redirectToInboxRoot`). */
  fullPage: () => boolean;
  /** Runs `fn` after `ms`; returns its cancel. */
  later?: (fn: () => void, ms: number) => () => void;
};
/** Linear's `MarkNotificationAsRead` `A` (2026-11-14): the open notification is marked read 300 ms after it shows, so rows
 *  that J/K or the mouse pass through stay unread. Showing another notification, or none, before then cancels it. */
export const READ_DELAY = 300;
/** Linear's toast for a failed mutation (`handleTransactionError`), and its description when the error has no message (`tb`). */
export const UPDATE_FAILED = "Update failed";
const ROLLED_BACK = "An unknown error occurred updating your data and changes have been rolled back.";
/** How long a send that couldn't reach the server waits before going again, unless the browser comes back online first
 *  (outbox.ts `UNREACHABLE_WAIT`). */
const UNREACHABLE_WAIT = 5000;
/** The most pages the inbox loads to show or delete the whole feed: about 1,000 notifications (ponytail). */
export const MAX_PAGES = 20;
/** How long one feed read may wait: Jira's bell is mirrored locally, so a page that takes longer is a request that never left. */
export const INBOX_READ_MS = 20_000;
/** `signal` plus a deadline: the read fails instead of waiting forever, as the query's own signal only follows a cancel. */
function deadline(signal: AbortSignal, ms: number) {
  const own = new AbortController();
  const stop = () => own.abort(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => own.abort(new DOMException("The inbox read took too long", "TimeoutError")), ms);
  return {
    signal: own.signal,
    done: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    },
  };
}
/** Whether `data` holds as much of the feed as the inbox ever loads at once: every page, or `MAX_PAGES`. */
export const wholeFeed = (data: InfiniteData<Feed, string> | undefined) =>
  !!data && (data.pages.length >= MAX_PAGES || !(data.pages.at(-1)?.more && data.pages.at(-1)?.cursor));
/** The longest wait `setTimeout` keeps (2^31 − 1 ms); a longer one fires at once. */
const MAX_WAIT = 2 ** 31 - 1;
const timeout = (fn: () => void, ms: number) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};
/** Linear's wording for each bulk delete's confirmation; the priority inbox names its tab. Linear's "completed" also covers
 *  reviews, which Jira has none of. */
export function deleteQuestion(
  which: "all" | "read" | "completed",
  view: Pick<InboxView, "priorityInbox" | "tab">,
): DeleteConfirmation {
  const inbox = view.priorityInbox
    ? `the ${view.tab === "direct" ? "Priority" : "Other"} inbox`
    : "your inbox";
  if (which === "completed") {
    const where = view.priorityInbox ? ` in ${inbox}` : "";
    return {
      title: `Delete all read notifications for completed issues${where}?`,
      description: `This will delete all read notifications${where} about issues that were marked as done or canceled.`,
    };
  }
  const what = which === "read" ? "read notifications" : "notifications";
  return {
    title: `Delete all ${what}?`,
    description: `This will delete all ${what} in ${inbox}.`,
  };
}
/** The rows checked for one action on all of them (Linear's multi-select). Shift picks a range from `anchor` to `head` on top of
 *  `base`, the rows checked before it, so a range that shrinks lets go only of its own rows. */
type Checked = { ids: ReadonlySet<string>; base: ReadonlySet<string>; anchor: string | null; head: string | null };
const NOTHING_CHECKED: Checked = { ids: new Set(), base: new Set(), anchor: null, head: null };
export function createInboxStore(ports: InboxPorts) {
  const { queryClient, get, set, ui, statusOf, read, save, send } = ports;

  /** Read writes not yet confirmed, kept by head so a reload mid-write sends them again. */
  type Pending = Record<string, { group: string; read: boolean }>;
  const stored = () => ({
    local: read<Record<string, Local>>("local", {}),
    view: read("view", DEFAULT_VIEW),
    push: read("push", DEFAULT_PUSH),
    reminders: read<Record<string, InboxItem>>("reminders", {}),
    pending: read<Pending>("pending", {}),
  });
  const initial = () => ({ ...stored(), selected: null as string | null, checked: NOTHING_CHECKED, find: { open: false, term: "" } });
  const localKey = () => ["inbox-local", ports.scope?.() ?? ""] as const;
  const queryOptions = () => ({
    queryKey: localKey(),
    initialData: initial,
    gcTime: Infinity,
    staleTime: "static" as const,
    structuralSharing: false,
  });
  const snapshot = () => queryClient.getQueryCache()
    .build(queryClient, queryClient.defaultQueryOptions(queryOptions())).state.data ?? initial();
  const update = (patch: Partial<ReturnType<typeof initial>>) =>
    queryClient.setQueryData(localKey(), { ...snapshot(), ...patch });
  const subscribe = (l: () => void) => queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.query.queryKey[0] === "inbox-local") l();
  });
  const localState = () => snapshot().local;
  const viewState = () => snapshot().view;
  const pushState = () => snapshot().push;
  const selected = () => snapshot().selected;
  function changePush(patch: Partial<PushSettings>) {
    const push = { ...pushState(), ...patch };
    save("push", push);
    update({ push });
  }
  function storageChanged(name: string) {
    switch (name) {
      case "local": update({ local: read("local", {}) }); break;
      case "view": update({ view: read("view", DEFAULT_VIEW) }); break;
      case "push": update({ push: read("push", DEFAULT_PUSH) }); break;
      case "reminders": update({ reminders: read("reminders", {}) }); break;
      case "pending": update({ pending: read("pending", {}) }); break;
    }
  }
  /** Changes each head's local state (`undefined` drops it), on top of what is stored now, so another tab's changes to other heads survive. */
  function putLocal(
    heads: string[],
    change: (old: Local | undefined, head: string) => Local | undefined,
  ) {
    const next = read<Record<string, Local> | null>("local", null) ?? {
      ...localState(),
    };
    for (const head of heads) {
      const value = change(next[head], head);
      if (value && Object.keys(value).length) next[head] = value;
      else delete next[head];
    }
    save("local", next);
    update({ local: next });
  }
  const setLocal = (heads: string[], patch: Local) =>
    putLocal(heads, (old) => ({ ...old, ...patch }));
  const dropLocal = (heads: string[], ...keys: (keyof Local)[]) =>
    putLocal(heads, (old) => {
      const rest = { ...old };
      for (const key of keys) delete rest[key];
      return rest;
    });
  /** What an undo of a delete or snooze puts back: the entry as it was, but the read mark as it is now. The read mark belongs
   *  to its write (`markRead`), which may have settled since; restoring an old one would strand it and count the row unread
   *  for good (QA round 4, D3). */
  const restoreLocal = (before: Map<string, Local | undefined>) =>
    putLocal([...before.keys()], (now, head) => {
      const { read: _, group: __, ...was } = before.get(head) ?? {};
      return {
        ...was,
        ...(now?.read !== undefined && { read: now.read }),
        ...(now?.group !== undefined && { group: now.group }),
      };
    });

  // --- reminders: delivered ones are rows of this browser alone, in every feed beside Jira's ---

  /** How many reminder rows are kept. ponytail: the oldest go first; raise it if anyone keeps more than this unread. */
  const REMINDERS_KEPT = 200;
  /** Delivered reminders by row id. Each holds its own read state: Jira never hears of it, so it needs no pending write. */
  const reminderState = () => snapshot().reminders;
  function putReminders(change: (rows: Record<string, InboxItem>) => void) {
    const next = { ...(read<Record<string, InboxItem> | null>("reminders", null) ?? reminderState()) };
    change(next);
    save("reminders", next);
    update({ reminders: next });
  }
  /** Files a delivered reminder as an unread row; false when it is here already (another tab, or a reload, delivered it) or a
   *  later reminder on the same issue or document is. A later one takes the row's place, with none of the old one's state. */
  function addReminder(row: InboxItem) {
    const held = (read<Record<string, InboxItem> | null>("reminders", null) ?? reminderState())[row.id];
    if (held && Date.parse(held.time) >= Date.parse(row.time)) return false;
    if (held) putLocal([held.head], () => undefined);
    putReminders((rows) => {
      rows[row.id] = row;
      const oldest = Object.values(rows)
        .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
        .slice(REMINDERS_KEPT);
      for (const old of oldest) delete rows[old.id];
    });
    return true;
  }
  const readReminders = (rows: InboxRow[], value: boolean) =>
    putReminders((stored) => {
      for (const { id } of rows) if (stored[id]) stored[id] = { ...stored[id], unread: !value };
    });
  function changeView(patch: Partial<InboxView>) {
    const view = { ...viewState(), ...patch };
    save("view", view);
    update({ view });
  }
  const toggleFilter = (field: FilterField, value: string) => {
    const values = viewState().filters[field] ?? [];
    const next = values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
    changeView(next.length ? { filters: { ...viewState().filters, [field]: next } } : withoutFilter(viewState(), field));
  };
  const clearFilters = () => changeView({ filters: {}, negated: [] });

  // --- find: Linear's ⌘F field over the list (startup-root `Idi`: "Find in view…", "Find in inbox…" in the priority inbox).
  // Not stored: the field opens empty each time the inbox does, as Linear's resets on a fresh visit. ---

  /** `open`: the field shows; it also shows while it holds a term. */
  const findState = () => snapshot().find;
  function putFind(find: ReturnType<typeof findState>) {
    const before = findState();
    if (find.open !== before.open || find.term !== before.term) update({ find });
  }
  const openFind = () => putFind({ ...findState(), open: true });
  const setFind = (term: string) => putFind({ open: true, term });
  /** Escape, the close button, or leaving the field empty: the term goes and the field hides. */
  const closeFind = () => putFind({ open: false, term: "" });
  let shown: { view: InboxView; term: string; value: ShownView } | undefined;
  /** The view the list applies: the stored one plus the find term; the same object while neither changes. */
  function shownView() {
    const v = viewState(), find = findState();
    if (shown?.view !== v || shown.term !== find.term)
      shown = { view: v, term: find.term, value: find.term ? { ...v, find: find.term } : v };
    return shown.value;
  }
  // --- data: TanStack Query, a page per Jira cursor; the server's SSE "inbox" message invalidates ["inbox"] ---

  const options = (category: Category) => ({
    queryKey: ["inbox", category],
    queryFn: async ({ pageParam, signal }: { pageParam: string; signal: AbortSignal }): Promise<Feed> => {
      const query = new URLSearchParams(category === "all" ? {} : { category });
      if (pageParam) query.set("after", pageParam);
      const read = deadline(signal, ports.readTimeout ?? INBOX_READ_MS);
      try {
        return await ports.fetchPage(query, read.signal);
      } finally {
        read.done();
      }
    },
    // The last first page shows at once on reload, and is refetched straight away (Jira's feed takes about a second).
    initialData: () => {
      const page = read<Partial<Feed>>(`feed-${category}`, {});
      return page.items
        ? { pages: [{
            ...page as Feed,
            items: page.items.filter(({ id }) => !isRetiredInboxId(id)),
            unread: page.unread?.filter(({ id }) => !isRetiredInboxId(id)),
          }], pageParams: [""] }
        : undefined;
    },
    initialDataUpdatedAt: 0,
    initialPageParam: "",
    getNextPageParam: (last: Feed) => (last.more && last.cursor) || undefined,
    staleTime: 10_000,
    refetchOnWindowFocus: true,
    refetchInterval: 5 * 60_000, // backstop; the server's unseen-count poll pushes changes sooner
    refetchIntervalInBackground: true,
  });
  /** Rows a mark made unread again, with the weight Jira's bell gave each. Jira applies a mark one group at a time and its
   *  bell page can lag for half a minute: an undo restores them here at once, so the badge comes back the moment Z does and
   *  stays right while Jira catches up (D9). */
  const restoring = new Map<string, UnreadRow>();
  const restoredUnread = () => [...restoring.values()];
  function restoreUnread(rows: UnreadRow[]) {
    for (const row of rows) restoring.set(row.head, row);
  }
  /** Drops the restored rows Jira's own page now lists unread: it has caught up, and its count is the one to trust. */
  function settleRestore(page: Feed) {
    if (!restoring.size) return;
    const listed = new Set((page.unread ?? []).map((u) => u.head));
    for (const head of restoring.keys()) if (listed.has(head)) restoring.delete(head);
  }
  // Persist only pages accepted by the cache. A cancelled, pre-mark read cannot overwrite the reload seed.
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || event.query.queryKey[0] !== "inbox") return;
    const [_, category] = event.query.queryKey;
    const page = queryClient.getQueryData<InfiniteData<Feed, string>>(event.query.queryKey)?.pages[0];
    if (page) save(`feed-${category}`, page);
    // A page Jira itself returned is Jira's answer, unlike the store's own optimistic patch: the rows it lists unread need
    // no restore here any more.
    if (page && !event.action.manual) settleRestore(page);
  });
  // One subscription lifecycle (and polling timer) per category, shared by every view.
  const feeds = new Map<Category, InfiniteQueryObserver<Feed, Error, InfiniteData<Feed, string>, string[], string>>();
  function feed(category: Category) {
    let observer = feeds.get(category);
    if (!observer) {
      observer = new InfiniteQueryObserver<Feed, Error, InfiniteData<Feed, string>, string[], string>(
        queryClient, options(category),
      );
      feeds.set(category, observer);
      seedKept(category);
    }
    return observer;
  }
  /** Seeds the query with the server's warm kept first page before the live fetch finishes, even when localStorage
   *  held an older snapshot (`dataUpdatedAt === 0`). Never overwrites a live fetch once `dataUpdatedAt > 0`. */
  function seedKept(category: Category) {
    const key = ["inbox", category];
    if (!ports.fetchKept) return;
    const state = queryClient.getQueryState(key);
    if (state && state.dataUpdatedAt > 0) return;
    void ports
      .fetchKept(new URLSearchParams(category === "all" ? {} : { category }))
      .then((page) => {
        const current = queryClient.getQueryState(key);
        if (!page?.items || (current && current.dataUpdatedAt > 0)) return;
        queryClient.setQueryData<InfiniteData<Feed, string>>(key, { pages: [page], pageParams: [""] }, { updatedAt: 0 });
      })
      .catch(() => {});
  }
  /** Every loaded page's rows, and this browser's delivered reminders; a row Jira repeats on a later page keeps its first
   *  place. A row a mark restored as unread counts as unread until Jira's bell lists it unread again (`restoreUnread`). */
  function itemsOf(data?: InfiniteData<Feed, string>) {
    const seen = new Set<string>();
    return [...Object.values(reminderState()), ...(data?.pages ?? []).flatMap((p) => p.items)]
      .filter((i) => !seen.has(i.id) && !!seen.add(i.id))
      .map((i) => (!i.unread && restoring.has(i.head) ? { ...i, unread: true } : i));
  }
  const firstPage = () =>
    queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"])
      ?.pages[0];

  /** Filter facts for a row; priority, project and status come from the mirror when the issue is in it. */
  const facets = (item: InboxItem) =>
    facetsOf(
      item,
      get().issues.get(item.key),
      statusOf(item.key),
      projectNames(),
    );
  /** Key prefix → project name, from the mirror; rebuilt when the issues change. */
  let projectsFor: Map<string, Issue> | undefined,
    projects = new Map<string, string>();
  function projectNames() {
    const issues = get().issues;
    if (projectsFor !== issues) {
      projectsFor = issues;
      projects = new Map();
      for (const issue of issues.values())
        if (issue.project) projects.set(issue.project.key, issue.project.name);
    }
    return projects;
  }

  // --- undo: Linear's Z steps back through inbox actions ---

  type Undo = { label: string; run: () => void };
  const undos: Undo[] = [];
  /** The action the inbox's toast offers to undo: not always the newest, once U or ⌥U follow it. */
  let toastUndo: Undo | undefined;
  function remember(label: string, run: () => void) {
    const entry = { label, run };
    undos.push(entry);
    undos.splice(0, undos.length - 50);
    return entry;
  }
  /** Z undoes the newest action; the toast's Undo its own. */
  function undoInbox(entry = undos.at(-1)) {
    const at = entry ? undos.indexOf(entry) : -1;
    if (!entry || at < 0) return;
    undos.splice(at, 1);
    entry.run();
    if (entry === toastUndo) toasts.dismiss(INBOX_NOTIFICATION_ID);
    set({ perf: `Undid ${entry.label}` });
  }
  const undoInboxToast = () => undoInbox(toastUndo);

  // --- actions (also the keyboard shortcuts) ---

  /** Linear's row names the issue as it is now (`notification.issue.title`, live: a rename shows at once), so a mirrored
   *  issue's title replaces the one Jira's notification carried; find, the row's name and Copy read the same (QA round 4, D6).
   *  A document reminder's row names its document. */
  const liveTitles = (items: InboxItem[], issues: Map<string, Issue>) =>
    items.map((item) => {
      const issue = issues.get(item.key),
        title = item.document ? issue?.resources?.find((r) => r.id === item.document)?.title : issue?.summary;
      return title && title !== item.title ? { ...item, title } : item;
    });
  let lastOrder: { inputs: unknown[]; order: InboxOrder } | undefined;
  /** The list's order from the feed's loaded pages, this browser's read, delete and snooze state, and the view.
   *  Memoised; when only the mirror changed (a Jira poll) and no row did, it returns the same order, so the list needn't re-render. */
  function orderOf(
    data: InfiniteData<Feed, string> | undefined,
    own: Record<string, Local>,
    v: ShownView,
    now: number,
    keep: string | null,
    issues = get().issues,
  ) {
    const inputs = [data, own, v, now, keep, reminderState(), issues],
      last = lastOrder;
    if (last?.inputs.every((x, i) => x === inputs[i])) return last.order;
    // Linear sorts every notification it holds (`fe`); Jira pages newest first, so any other order waits for every page (D12).
    let order =
      needsWholeFeed(v) && !wholeFeed(data)
        ? LOADING_ORDER
        : inboxOrder(liveTitles(itemsOf(data), issues), own, v, now, keep, facets);
    const onlyMirror =
      !!last && inputs.slice(0, 6).every((x, i) => x === last.inputs[i]);
    if (onlyMirror && sameInboxOrder(last!.order, order)) order = last!.order;
    lastOrder = { inputs, order };
    return order;
  }
  /** The rows on screen, in order: what the inbox's keys and actions act on. */
  function shownRows() {
    const v = shownView();
    return orderOf(
      queryClient.getQueryData<InfiniteData<Feed, string>>([
        "inbox",
        feedCategory(v),
      ]),
      localState(),
      v,
      get().clock,
      selected(),
    ).rows;
  }
  const selectedRow = () => shownRows().find((r) => r.id === selected());

  // --- checked rows: what U, E, ⌫, D, H and the row menu act on together, apart from the open row ---

  const checked = () => snapshot().checked.ids;
  /** The rows an action takes: the checked ones, else the open one. */
  function targetRows() {
    const ids = checked();
    // The issue's full page has no list, so nothing checked shows there.
    const rows = ids.size && !ports.fullPage() ? shownRows().filter((r) => ids.has(r.id)) : [];
    const open = selectedRow();
    return rows.length ? rows : open ? [open] : [];
  }
  function uncheck() {
    if (snapshot().checked !== NOTHING_CHECKED) update({ checked: NOTHING_CHECKED });
  }
  function checkAll(order: readonly string[]) {
    const ids = new Set(order);
    update({ checked: { ids, base: ids, anchor: null, head: null } });
  }
  /** Checks or lets go of one row; the first one checked takes the open row along (Linear's `cmdSelect` in split view). */
  function checkRow(id: string) {
    const ids = new Set(checked()),
      open = selectedRow()?.id;
    if (!ids.size && open && open !== id) ids.add(open);
    if (!ids.delete(id)) ids.add(id);
    if (!ids.size) return uncheck();
    update({ checked: { ids, base: ids, anchor: id, head: id } });
  }
  /** The row a range goes on from: the one last picked while the list shows it, else the open one. */
  const rangeRow = (picked: string | null, order: readonly string[]) =>
    picked && order.includes(picked) ? picked : selected();
  /** Checks from the last row picked, else the open one, to `id`, in the order the list shows. */
  function checkTo(id: string, order: readonly string[]) {
    const { base, anchor } = snapshot().checked,
      to = order.indexOf(id),
      start = order.indexOf(rangeRow(anchor, order) ?? id),
      from = start < 0 ? to : start;
    const ids = new Set([...base, ...order.slice(Math.min(from, to), Math.max(from, to) + 1)]);
    update({ checked: { ids, base, anchor: order[from]!, head: id } });
  }
  /** Shift+↑ and Shift+↓: the range's end moves one row; returns the row it is on now. */
  function extendChecked(direction: number, order: readonly string[]) {
    const at = order.indexOf(rangeRow(snapshot().checked.head, order) ?? ""),
      id = order[at < 0 ? 0 : at + direction];
    if (id) checkTo(id, order);
    return id;
  }
  /** Lets go of rows the list no longer shows (deleted, filtered, read under unread-only), so no action takes an unseen row. */
  function keepChecked(order: readonly string[]) {
    const { ids, base, anchor, head } = snapshot().checked,
      shown = new Set(order),
      left = [...ids].filter((id) => shown.has(id));
    if (left.length === ids.size) return;
    if (!left.length) return uncheck();
    update({ checked: { ids: new Set(left), base: new Set([...base].filter((id) => shown.has(id))), anchor, head } });
  }

  /** Resolves when the browser is back online, `retryNow()` is called, or after `UNREACHABLE_WAIT`, whichever comes first. */
  const reconnectors = new Set<() => void>();
  const reconnected = () =>
    new Promise<void>((resolve) => {
      const done = () => {
        reconnectors.delete(done);
        cancel();
        globalThis.removeEventListener?.("online", done);
        resolve();
      };
      const cancel = (ports.later ?? timeout)(done, UNREACHABLE_WAIT);
      reconnectors.add(done);
      globalThis.addEventListener?.("online", done);
    });
  const retryNow = () => {
    for (const done of reconnectors) done();
  };
  /** A send that couldn't reach the server, or that Jira didn't answer, goes again once the connection is back, as Linear
   *  queues an offline `save()` (startup-entry `CF.markAllAsUnread`); a mark is the same however often it lands. Only
   *  Jira's refusal rejects. */
  async function reach<T>(sendOnce: () => Promise<T>): Promise<T> {
    for (;;)
      try {
        return await sendOnce();
      } catch (error) {
        if (!(error instanceof Unreachable || error instanceof NoAnswer)) throw error;
        await reconnected();
      }
  }
  /** The server takes 50 groups per call. Groups whose newest mark is no longer `value` are left out, also on a resend. */
  async function sendGroups(value: boolean, groups: string[]) {
    for (let i = 0; i < groups.length; i += 50)
      await reach(async () => {
        const due = groups.slice(i, i + 50).filter((g) => wanted.get(g) === value);
        if (due.length) await send({ action: value ? "read" : "unread", groups: due });
      });
  }
  /** Stops every inbox read already started, so one begun before Jira's answer cannot land after it. `cancelQueries` would
   *  revert the query to the state before the read, which, for a page read cancelled while another read was in flight, says
   *  a page is still on its way; the list then waits for one nobody asked for (D2). A cancelled read leaves its query idle
   *  here instead, and the end of the list asks again. */
  function cancelReads() {
    for (const query of queryClient.getQueryCache().findAll({ queryKey: ["inbox"] })) {
      void query.cancel({ silent: true });
      if (query.state.fetchStatus !== "idle") query.setState({ fetchStatus: "idle" });
    }
  }
  /** Per group: the newest read state asked for, and its queue of sends. A group's sends run one at a time and a stale one is skipped,
   *  so rapid U presses end where the last one did, here and in Jira; sent together they could land out of order (R2-inbox-D1). */
  const wanted = new Map<string, boolean>(),
    queues = new Map<string, Promise<unknown>>();
  function editPending(change: (pending: Pending) => void) {
    const pending = read<Pending>("pending", {});
    change(pending);
    save("pending", pending);
    update({ pending });
  }
  /** Per head: the newest markRead call, the only one that drops the local override. */
  const marking = new Map<string, number>();
  let marks = 0;
  /** Unconfirmed read/unread marks in flight or persisted across reload. */
  function pendingCount() {
    const heads = new Set(marking.keys());
    for (const head of Object.keys(snapshot().pending)) heads.add(head);
    return heads.size;
  }
  /** Applies Jira's confirmed read state to cached feed pages so a failed refetch right after a successful write never snaps
   *  rows back to stale cached state. */
  function applyConfirmedRead(items: InboxRow[], groups: string[], value: boolean) {
    const groupSet = new Set(groups);
    const byGroup = new Map(items.map((item) => [item.id, item]));
    for (const category of ["all", "direct", "watching"] as const) {
      const key = ["inbox", category];
      const current = queryClient.getQueryData<InfiniteData<Feed, string>>(key);
      if (!current) continue;
      let changed = false;
      const pages = current.pages.map((page, pageIndex) => {
        let pageChanged = false;
        const nextItems = page.items.map((item) => {
          if (!groupSet.has(item.id) || item.unread === !value) return item;
          pageChanged = true;
          return { ...item, unread: !value };
        });
        let nextUnread = page.unread;
        if (pageIndex === 0 && page.unread) {
          if (value) {
            const filtered = page.unread.filter((u) => !groupSet.has(u.id));
            if (filtered.length !== page.unread.length) {
              nextUnread = filtered;
              pageChanged = true;
            }
          } else {
            const have = new Set(page.unread.map((u) => u.id));
            const added: { id: string; head: string }[] = [];
            for (const g of groupSet)
              if (!have.has(g)) {
                const row = byGroup.get(g) ?? page.items.find((i) => i.id === g);
                if (row) added.push({ id: row.id, head: row.head });
              }
            if (added.length) {
              nextUnread = [...page.unread, ...added];
              pageChanged = true;
            }
          }
        }
        if (!pageChanged) return page;
        changed = true;
        return { ...page, items: nextItems, ...(nextUnread !== page.unread ? { unread: nextUnread } : {}) };
      });
      if (!changed) continue;
      queryClient.setQueryData<InfiniteData<Feed, string>>(key, { ...current, pages });
    }
  }
  /** A mark that names reminder rows: theirs is kept on the row here, and the rest goes to Jira with no reminder among its
   *  rows or groups, as one undo step with them. */
  function markWithReminders(
    items: InboxRow[],
    value: boolean,
    label: string | undefined,
    groups: string[],
    all?: { except: string[] },
    restore?: UnreadRow[],
  ): Promise<void> {
    const mine = items.filter((i) => isReminder(i.id)),
      rest = items.filter((i) => !isReminder(i.id)),
      jira = groups.filter((g) => !isReminder(g));
    if (label)
      remember(label, () => {
        readReminders(mine, !value);
        void markRead(rest, !value, undefined, jira, undefined, restore);
      });
    readReminders(mine, value);
    return markRead(rest, value, undefined, jira, all, restore);
  }
  /** The weights Jira's bell gives the rows a read mark covers: what its undo restores, so the badge comes back at once. */
  function unreadWeights(items: InboxRow[]): UnreadRow[] {
    const listed = new Map((firstPage()?.unread ?? []).map((u) => [u.head, u]));
    return items.flatMap((item) => {
      const u = listed.get(item.head);
      return u ? [{ id: u.id, head: u.head, count: u.count ?? 1 }] : [];
    });
  }
  /** Shown at once; on a writable site Jira takes it and the local override goes once the feed agrees, or at once if Jira refuses.
   *  A `label` makes it undoable. `all` marks Jira's whole feed read but for its `except` heads (snoozed rows), and the groups
   *  Jira changed join `groups` for the undo. `restore` is what the undo brings back unread, with Jira's weights. */
  async function markRead(
    items: InboxRow[],
    value: boolean,
    label?: string,
    groups = items.map((i) => i.id),
    all?: { except: string[] },
    restore?: UnreadRow[],
  ) {
    if (!items.length) return;
    if (items.some((i) => isReminder(i.id))) return markWithReminders(items, value, label, groups, all, restore);
    // A read wins over a restored unread: the user asked for it after the undo.
    if (value) for (const item of items) restoring.delete(item.head);
    const back = value ? unreadWeights(items) : restore;
    if (label)
      remember(label, () => void markRead(items, !value, undefined, groups, undefined, back));
    const heads = items.map((i) => i.head),
      mark = ++marks;
    // A read-only site keeps the mark for good, with its group, so new activity on the issue can end it (`tidyLocal`).
    if (firstPage()?.writable === false)
      return putLocal(heads, (old, head) => ({ ...old, read: value, group: items.find((i) => i.head === head)!.id }));
    for (const head of heads) marking.set(head, mark);
    // Unknown (no page yet) is a write resumed at boot; the server refuses it if the site is read-only.
    setLocal(heads, { read: value });
    editPending((pending) => {
      for (const i of items) pending[i.head] = { group: i.id, read: value };
    });
    const mine = [...groups];
    for (const group of mine) wanted.set(group, value);
    const undoRestore = !value && back?.length ? back : undefined;
    const job = Promise.all(mine.map((g) => queues.get(g))).then(async () => {
      if (all) {
        const changed =
          (
            await reach(() =>
              send(
                all.except.length
                  ? { action: "read-all", except: all.except }
                  : { action: "read-all" },
              ),
            )
          )?.groups ?? [];
        groups.push(...changed.filter((g) => !groups.includes(g)));
      } else await sendGroups(value, mine);
      if (undoRestore) restoreUnread(undoRestore);
      // Join cancellation and the confirmed patch to the ordered write. A read started before Jira's answer cannot land after it.
      cancelReads();
      applyConfirmedRead(items, groups, value);
    });
    const queued = job.catch(() => {});
    for (const group of mine) queues.set(group, queued);
    try {
      await job;
      await queryClient.invalidateQueries({ queryKey: ["inbox"] });
    } catch (error) {
      // Linear's failed mutation (`handleTransactionError`): an "Update failed" toast with the error, the change rolled back
      // (QA round 4, D10).
      showNotification({ text: UPDATE_FAILED, detail: (error as Error).message || ROLLED_BACK });
    } finally {
      for (const group of mine)
        if (queues.get(group) === queued) {
          queues.delete(group);
          wanted.delete(group);
        }
      const latest = heads.filter((h) => marking.get(h) === mark);
      for (const head of latest) marking.delete(head);
      editPending((pending) => {
        for (const head of latest) delete pending[head];
      });
      dropLocal(latest, "read");
    }
  }
  /** Ends read marks that outlived their notification (QA round 4, D3): Linear's count is Jira's, so a mark counts only while
   *  it can still be true. On a writable site a mark lives only while its write is on the way (this tab's `marking`, or any
   *  tab's stored `pending`), so any other is left over. On a read-only site a mark is the only record, and it ends when the
   *  feed shows its group led by a newer notification. `feeds` are the loaded rows of every feed, and Jira's unread list. */
  function tidyLocal(feeds: Pick<InboxItem, "id" | "head">[]) {
    const own = localState(),
      writable = firstPage()?.writable;
    if (writable === undefined) return;
    let stale: string[];
    if (writable) {
      const pending = read<Pending>("pending", {});
      stale = Object.keys(own).filter(
        (head) => own[head]!.read !== undefined && !marking.has(head) && !pending[head],
      );
      if (stale.length) dropLocal(stale, "read", "group");
      return;
    }
    const heads = new Map<string, Set<string>>();
    for (const row of feeds) heads.set(row.id, (heads.get(row.id) ?? new Set()).add(row.head));
    stale = Object.keys(own).filter((head) => {
      const group = own[head]!.group,
        shown = group && heads.get(group);
      return !!shown && !shown.has(head);
    });
    if (stale.length) putLocal(stale, () => undefined);
  }
  /** Sends the read writes a reload cut off, once per page load; the feed refetches when they land. */
  let resumed = false;
  function resumeWrites() {
    if (resumed) return;
    resumed = true;
    const pending = Object.entries(read<Pending>("pending", {}));
    for (const value of [true, false]) {
      const rows = pending
        .filter(([, p]) => p.read === value)
        .map(([head, p]) => ({ id: p.group, head }));
      if (rows.length) void markRead(rows, value);
    }
    tidyLocal([]);
  }
  /** The pending delayed read (`READ_DELAY`) of the row that shows. */
  let pendingRead: { id: string; cancel: () => void } | undefined;
  function cancelRead(id?: string) {
    if (!pendingRead || (id !== undefined && pendingRead.id !== id)) return;
    pendingRead.cancel();
    pendingRead = undefined;
  }
  function reveal(item: InboxItem, open: "side" | "page") {
    update({ selected: item.id });
    ports.openRow(item, open);
  }
  /** Selects and opens a row without marking it read: undo and bulk deletes put the selection back or move it on, which is
   *  not a visit (R3-inbox-D1). It cancels the read of the row it replaces. */
  function showRow(item: InboxItem, open: "side" | "page" = "side") {
    cancelRead();
    reveal(item, open);
  }
  const isWindowFocused = () => ports.focused?.() ?? true;
  function scheduleRead(item: InboxItem) {
    cancelRead();
    if (!item.unread) return;
    const cancel = (ports.later ?? timeout)(() => {
      pendingRead = undefined;
      // Linear's timer goes with the notification view: only the row still showing in a focused inbox window is read.
      if (selected() !== item.id || !ports.shown() || !isWindowFocused()) return;
      const row = selectedRow() ?? item;
      if (row.unread) void markRead([row], true);
    }, READ_DELAY);
    pendingRead = { id: item.id, cancel };
  }
  /** Re-arms the delayed read when the window regains focus while an unread notification is open. */
  function onWindowFocus() {
    if (!ports.shown() || !isWindowFocused() || pendingRead) return;
    const row = selectedRow();
    if (row?.unread) scheduleRead(row);
  }
  /** A visit, by key or click alike: Linear marks the notification read once it has shown for `READ_DELAY` in a focused window. */
  function selectRow(
    item: InboxItem | undefined,
    open: "side" | "page" = "side",
  ) {
    if (!item) return;
    cancelRead();
    if (item.unread && isWindowFocused()) scheduleRead(item);
    reveal(item, open);
  }
  function moveRow(direction: number) {
    const rows = shownRows(),
      at = rows.findIndex((r) => r.id === selected());
    selectRow(rows[at < 0 ? 0 : at + direction]);
  }
  /** Enter: the focused row opens in the pane, never the page; Linear's list gets no opener in split view (`ListCell` `Gt`) and goes
   *  to the row's `linkForItem`, its `inboxPath()`. */
  const openRow = () => selectRow(selectedRow());
  /** Linear's U: reads the rows while any is unread, else marks them all unread. */
  function toggleRead(items = targetRows()) {
    // An explicit U wins over the pending read of the row it acts on.
    for (const item of items) cancelRead(item.id);
    const value = items.some((i) => i.unread);
    void markRead(
      items.filter((i) => i.unread === value),
      value,
      value ? "mark as read" : "mark as unread",
    );
  }
  /** Linear's ⌥U: every row in the current view. With no tab or filter, Jira marks its whole feed, unloaded rows too, but
   *  never a deleted one, nor a snoozed one unless snoozed rows show (Linear's `markAllAsRead(i, e => t || !e.snoozedUntilAt)`
   *  over the listed rows, R3-inbox-D3).
   *  Every unread row Jira listed is marked here at once, so the badge needn't wait for the refetch (R3-inbox-D5). */
  function markAllRead() {
    const v = shownView(),
      rows: InboxRow[] = shownRows().filter((r) => r.unread);
    const label = "mark notifications as read";
    if (v.priorityInbox || hasFilters(v) || finding(v)) return markRead(rows, true, label);
    const own = localState(),
      now = get().clock;
    // Deleted rows are gone from Linear's list, so its ⌥U never reaches them: they stay unread in Jira too (R3 G10).
    const except = Object.keys(own).filter(
      (head) => !isReminder(head) && (own[head]?.deleted || (!v.showSnoozed && (own[head]?.snoozed ?? 0) > now)),
    );
    const skip = new Set([...rows.map((r) => r.head), ...except]);
    for (const u of firstPage()?.unread ?? [])
      if (!skip.has(u.head)) {
        rows.push(u);
        skip.add(u.head);
      }
    return markRead(rows, true, label, undefined, { except });
  }
  /** Applies `patch` to rows here and remembers its undo. When the rows leave the list (`advance`), the next one is selected as
   *  Linear does, and hiding several is not a visit to it; a `toast` offers Linear's undo. Returns what the undo restores, so more
   *  rows can join it. */
  function hide(
    items: InboxItem[],
    patch: Local,
    label: string,
    {
      toast,
      activate = items.length > 1 ? showRow : selectRow,
      advance = true,
    }: { toast?: string; activate?: (item: InboxItem) => void; advance?: boolean },
  ) {
    if (!items.length) return;
    const before = new Map(items.map((i) => [i.head, localState()[i.head]])),
      was = selectedRow(),
      rows = shownRows();
    const gone = new Set(items.map((i) => i.id)),
      at = rows.findIndex((r) => r.id === selected()),
      next =
        rows.slice(at + 1).find((r) => !gone.has(r.id)) ??
        rows.slice(0, at).findLast((r) => !gone.has(r.id));
    setLocal(
      items.map((i) => i.head),
      patch,
    );
    const selection = selected();
    if (advance && selection && gone.has(selection)) {
      if (next) activate(next);
      else leaveRow();
    }
    const entry = remember(label, () => {
      restoreLocal(before);
      if (was && gone.has(was.id) && selected() !== was.id) showRow(was);
    });
    if (toast) {
      toastUndo = entry;
      showNotification({ text: toast, undo: undoInboxToast }, INBOX_NOTIFICATION_ID);
    }
    return before;
  }
  /** Nothing selected, here only: the open issue already closed (Back to the inbox's root). */
  function forgetSelection() {
    cancelRead();
    if (selected() !== null) update({ selected: null });
  }
  /** Nothing selected: the inbox's root, with no notification open. */
  function leaveRow() {
    forgetSelection();
    ports.clearSelection();
  }
  /** Linear's E and ⌫. Jira notifications cannot be deleted, so this hides the row in this browser until the issue has new activity. */
  function deleteRow(items = targetRows()) {
    hide(items, { deleted: true }, "delete notification", {
      toast: items.length === 1 ? "Notification deleted" : "Notifications deleted",
    });
  }
  function doneRow(items = targetRows()) {
    hide(items, { deleted: true }, "mark notification done", {
      toast: items.length === 1 ? "Notification marked done" : "Notifications marked done",
    });
  }
  const closed = (item: InboxItem) =>
    ["Completed", "Canceled", "Duplicate"].includes(facets(item).statusType);
  /** Loads the feed's older pages, as Linear holds every notification in memory. Ponytail: `MAX_PAGES` pages at most;
   *  anything older stays unloaded. */
  async function loadAll(category: Category) {
    const observer = feed(category);
    let result = observer.getCurrentResult();
    while (!wholeFeed(result.data) && result.hasNextPage && !result.isError)
      result = await observer.fetchNextPage({ cancelRefetch: false });
    return result;
  }
  /** Whether every unread group Jira's bell lists has a row loaded; a feed without its unread list (a bell tab) has none to
   *  wait for. */
  function unreadLoaded(data?: InfiniteData<Feed, string>) {
    const listed = data?.pages[0]?.unread;
    if (!listed?.length) return true;
    const have = new Set(itemsOf(data).map((i) => i.id));
    return listed.every((u) => have.has(u.id));
  }
  /** Unread-only shows every unread row, as Linear's feed does: older pages keep loading while an unread group Jira counts has
   *  no row yet (D11). Bounded by `wholeFeed` like every other drain here. */
  async function loadUnread(category: Category) {
    const observer = feed(category);
    let result = observer.getCurrentResult();
    while (!wholeFeed(result.data) && !unreadLoaded(result.data) && result.hasNextPage && !result.isError)
      result = await observer.fetchNextPage({ cancelRefetch: false });
    return result;
  }
  /** Linear's Delete all, Delete all read and Delete all completed (`zEn`, `LEn`, `FEn`): every notification in the inbox, or
   *  in the priority inbox's open tab (`XJ`), whatever the filters, find or unread-only show, as Linear's dialog says ("all
   *  notifications in your inbox", QA round 4, D13). Snoozed rows stay unless Show snoozed is on (`KJ`); "completed" never
   *  takes them and takes only read rows of done or canceled issues (Linear's `eEn`, R3-inbox-D4). The whole feed, not just
   *  the loaded rows: the loaded ones go at once; older pages load and join the same undo (R2-inbox-D2). A bulk delete is not
   *  a visit: when it removes the selected row, the next one is selected without being marked read (R3-inbox-D1). */
  async function deleteAll(which: "all" | "read" | "completed") {
    const v = shownView(),
      tab = v.priorityInbox ? v.tab : undefined,
      category: Category = tab ?? "all";
    const inScope = (items: InboxItem[], now: number) =>
      visibleItems(items, localState(), { ...DEFAULT_VIEW, showSnoozed: true, priorityInbox: !!tab, tab: tab ?? "direct" }, now, null, facets).filter((r) => {
        const snoozed = (localState()[r.head]?.snoozed ?? 0) > now;
        if (snoozed && (which === "completed" || !v.showSnoozed)) return false;
        return which === "read" ? !r.unread : which === "completed" ? !r.unread && closed(r) : true;
      });
    const loaded = () => itemsOf(queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", category]));
    if (
      (!inScope(loaded(), get().clock).length && !feed(category).getCurrentResult().hasNextPage) ||
      !(await ports.confirm(deleteQuestion(which, { priorityInbox: !!tab, tab: v.tab })))
    )
      return;
    const items = inScope(loaded(), get().clock),
      toast =
        items.length === 1 ? "Notification deleted" : "Notifications deleted";
    const before = hide(items, { deleted: true }, "delete notifications", { toast, activate: showRow });
    const rest = inScope(itemsOf((await loadAll(category)).data), Date.now());
    if (!rest.length) return;
    if (!before)
      return void hide(rest, { deleted: true }, "delete notifications", { toast, activate: showRow });
    for (const r of rest) before.set(r.head, localState()[r.head]);
    setLocal(
      rest.map((r) => r.head),
      { deleted: true },
    );
  }
  /** The snooze menu's rows (the right-clicked ones, else the ones an action takes), the step it opens on, and whether a key opened it
   *  (Linear's `keyboardInvoked`, which names its search "Snooze notification until…"). */
  let snoozing: { items?: InboxItem[]; step?: "custom"; invoked?: "keyboard" } = {};
  function openSnooze(options: typeof snoozing = {}) {
    snoozing = options;
    ui.send({ type: "overlay.open", overlay: "snooze" });
  }
  const snoozeMenu = () => ({ ...snoozing, items: snoozing.items ?? targetRows() });
  /** Linear's snooze (`mEn`): the next row is selected only while snoozed rows are hidden (`BEn`); with Show snoozed on, the row
   *  stays selected and shows its "Snoozed for" line. Only the full-page view toasts "Notification snoozed", and it goes back to
   *  the inbox's root (`redirectToInboxRoot`, `HEn`). */
  function snoozeRow(until: number, items = snoozing.items ?? targetRows()) {
    snoozing = {};
    if (!items.length) return;
    const page = ports.fullPage();
    hide(items, { snoozed: until }, "snooze notification", {
      advance: !shownView().showSnoozed && !page,
      toast: page ? "Notification snoozed" : undefined,
    });
    if (page) leaveRow();
  }
  /** Linear's Unsnooze notification (`pEn`'s first sub-action on a snoozed row): the snooze goes, with Z to put it back. */
  function unsnoozeRow(items: InboxItem[]) {
    snoozing = {};
    const before = new Map(items.map((i) => [i.head, localState()[i.head]]));
    dropLocal([...before.keys()], "snoozed");
    remember("unsnooze notification", () => restoreLocal(before));
  }
  /** Rows whose snooze ran out come back unread, in Jira too, as Linear's do, and remember when (`unsnoozedAt`). */
  function wakeSnoozed(items: InboxItem[], now: number) {
    const due = items.filter((i) => (localState()[i.head]?.snoozed ?? Infinity) <= now);
    if (!due.length) return;
    putLocal(
      due.map((i) => i.head),
      (old) => {
        const { snoozed, ...rest } = old ?? {};
        return { ...rest, unsnoozed: snoozed };
      },
    );
    void markRead(due, false);
  }
  /** Runs `wake` when the next snooze in `own` runs out (Linear unsnoozes at the time it shows), and returns its cancel. A wait
   *  longer than `setTimeout` keeps (24.8 days, under "A month from now") is waited for in steps. */
  function wakeAt(own: Record<string, Local>, wake: () => void) {
    const next = Math.min(...Object.values(own).map((l) => (l.snoozed && l.snoozed > Date.now() ? l.snoozed : Infinity)));
    if (next === Infinity) return;
    let cancel = () => {};
    const arm = () => {
      const left = next - Date.now();
      cancel = (ports.later ?? timeout)(() => (next - Date.now() > 0 ? arm() : wake()), Math.min(Math.max(left, 0), MAX_WAIT));
    };
    arm();
    return () => cancel();
  }
  const hasSelectedRow = () => !!selectedRow();
  const hasTargetRows = () => targetRows().length > 0;
  /** Whether a bulk action has anything to act on, as Linear's (startup-root.CnUSfl4j.js) lists it in ⌘K only then: Mark all
   *  as read (`gEn`) while anything in Jira's feed is unread, less deletes and snoozes (the badge's count); Delete all (`REn`)
   *  while any row shows; Delete all read (`IEn`) while a read row shows; Delete … for completed issues (`PEn`) while a row of a
   *  done, canceled or duplicate issue shows that isn't snoozed, read or not. */
  function bulkApplies(which: "unread" | "all" | "read" | "completed") {
    if (which === "unread") {
      const data = queryClient.getQueryData<InfiniteData<Feed, string>>(["inbox", "all"]);
      return (
        unreadCount([...(data?.pages[0]?.unread ?? []), ...restoredUnread()], itemsOf(data), localState(), get().clock) > 0
      );
    }
    const now = get().clock;
    return shownRows().some((r) =>
      which === "read"
        ? !r.unread
        : which === "completed"
          ? !((localState()[r.head]?.snoozed ?? 0) > now) && closed(r)
          : true,
    );
  }
  /** Linear's ⌥1 and ⌥2: the priority inbox's tabs. */
  const showTab = (tab: InboxView["tab"]) => changeView({ tab });
  const priorityInbox = () => viewState().priorityInbox;
  /** Unseen is Jira's bell count; opening the inbox clears it, as opening the bell does. */
  let clearing = false;
  async function clearUnseen() {
    if (clearing || !firstPage()?.writable || !firstPage()?.unseen) return;
    clearing = true;
    try {
      await send({ action: "seen" });
      queryClient.setQueryData<InfiniteData<Feed, string>>(
        ["inbox", "all"],
        (d) =>
          d && {
            ...d,
            pages: d.pages.map((p, i) => (i ? p : { ...p, unseen: 0 })),
          },
      );
    } catch {
      /* the bell count is cosmetic here */
    } finally {
      clearing = false;
    }
  }

  return {
    subscribe,
    localState,
    viewState,
    pushState,
    changePush,
    reminderState,
    addReminder,
    cancelRead: () => cancelRead(),
    shownView,
    findState,
    openFind,
    setFind,
    closeFind,
    selected,
    resumeWrites,
    restoreSelection: (id: string) => update({ selected: id }),
    storageChanged,
    feed,
    itemsOf,
    facets,
    orderOf,
    selectedRow,
    checked,
    targetRows,
    hasTargetRows,
    uncheck,
    checkAll,
    checkRow,
    checkTo,
    extendChecked,
    keepChecked,
    dropLocal,
    markRead,
    changeView,
    toggleFilter,
    clearFilters,
    selectRow,
    onWindowFocus,
    moveRow,
    openRow,
    toggleRead,
    markAllRead,
    deleteRow,
    doneRow,
    deleteAll,
    openSnooze,
    snoozeMenu,
    snoozeRow,
    unsnoozeRow,
    wakeSnoozed,
    wakeAt,
    tidyLocal,
    loadAll,
    loadUnread,
    unreadLoaded,
    restoredUnread,
    hasSelectedRow,
    bulkApplies,
    leaveRow,
    forgetSelection,
    showTab,
    priorityInbox,
    undoInbox,
    undoInboxToast,
    clearUnseen,
    pendingCount,
    retryNow,
  };
}
