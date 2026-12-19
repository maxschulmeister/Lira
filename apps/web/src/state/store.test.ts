import { defaultPreferences, type FilterGroup } from "@lira/shared/view-model";
import { type Board } from "@lira/shared/issue-model";
import { latestNotification, hasConfirmation } from "./app-notifications";
import { toasts } from "../components/toast-queue";
import { expect, test } from "bun:test";

import { IDBFactory } from "fake-indexeddb";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
});
Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: new IDBFactory() });
// Tests after load() navigate; give them a browser origin, sessionStorage and window events. The router runs on a
// memory history (no DOM), so Back, Forward and a fresh tab go through it.
const windowListeners = new Map<string, () => void>();
const session = new Map<string, string>();
Object.defineProperty(globalThis, "location", {
  configurable: true,
  value: { href: "http://127.0.0.1:4747/", pathname: "/", search: "", origin: "http://127.0.0.1:4747" },
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { addEventListener: (name: string, listener: () => void) => windowListeners.set(name, listener) },
});
Object.defineProperty(globalThis, "sessionStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  },
});
const { router } = await import("../features/navigation/app-navigation");
const { createMemoryHistory } = await import("@tanstack/react-router");
/** Waits for the router to finish the address it is loading, redirects included. */
const settle = async () => {
  await router.load();
  while (router.state.status !== "idle" || router.state.location.href !== router.history.location.href) await Bun.sleep(1);
};
/** A fresh tab on this address: one history entry. */
const fresh = (url: string) => router.update({ ...router.options, history: createMemoryHistory({ initialEntries: [url] }) });
const entries = () => router.history.length;
const at = () => router.history.location.state.__TSR_index + 1;
/** The browser's Back (-1) or Forward (+1) button. */
const travel = async (step: number) => {
  router.history.go(step);
  await settle();
};
/** Opens an address (a reload, a pasted link), through the same restore Back and Forward use. */
const visit = async (url: string) => {
  fresh(url);
  await settle();
};
const address = () => router.history.location.pathname + router.history.location.search;

test("get reads direct application query replacements and subsequent store updates", async () => {
  const { get, set, queryClient } = await import("./store");
  const previous = get();
  const replacement = { ...previous, syncProblem: "Direct cache update" };
  try {
    queryClient.setQueryData(["application"], replacement);
    expect(get()).toBe(replacement);
    set({ syncProblem: "Store update" });
    expect(get().syncProblem).toBe("Store update");
    expect(queryClient.getQueryData(["application"])).toBe(get());
  } finally {
    queryClient.setQueryData(["application"], previous);
  }
});

test("a useStore selector wakes only for the fields it read", async () => {
  const { get, commit: set, storeSelection } = await import("./store");
  const before = get();
  const board = storeSelection<number>();
  const boardSel = (s: ReturnType<typeof get>) => s.board;
  let calls = 0;
  const stop = board.subscribe(() => calls++);
  try {
    expect(board.read(boardSel)).toBe(before.board);
    set({ perf: "unrelated · 1ms" });
    set({ clock: before.clock + 1 });
    set({ pendingWrites: before.pendingWrites + 1 });
    expect(calls).toBe(0);
    // An unrelated change hands back the same value without running the selector again.
    let runs = 0;
    const counted = (s: ReturnType<typeof get>) => (runs++, s.board);
    board.read(counted);
    set({ perf: "unrelated · 2ms" });
    expect(board.read(counted)).toBe(before.board);
    expect(runs).toBe(1);
    set({ board: before.board + 1000 });
    expect(calls).toBe(1);
    expect(board.read(boardSel)).toBe(before.board + 1000);
  } finally {
    stop();
    set({ board: before.board, perf: before.perf, clock: before.clock, pendingWrites: before.pendingWrites });
  }
});

test("a useStore selector follows the fields a branch reads, and the whole state when it reads all of it", async () => {
  const { get, commit: set, storeSelection } = await import("./store");
  const before = get();
  const branch = storeSelection<string>();
  const sel = (s: ReturnType<typeof get>) => (s.mine ? s.query : s.syncProblem);
  let calls = 0;
  const stop = branch.subscribe(() => calls++);
  const whole = storeSelection<number>();
  let wholeCalls = 0;
  const stopWhole = whole.subscribe(() => wholeCalls++);
  try {
    set({ mine: false });
    branch.read(sel);
    calls = 0;
    set({ query: "not read" });
    expect(calls).toBe(0);
    set({ syncProblem: "read" });
    expect(calls).toBe(1);
    set({ mine: true });
    expect(calls).toBe(2);
    expect(branch.read(sel)).toBe("not read");
    // The branch now reads `query`: its changes wake it, `syncProblem`'s no longer do.
    set({ syncProblem: "no longer read" });
    expect(calls).toBe(2);
    set({ query: "read now" });
    expect(calls).toBe(3);
    // A selector reading the store through `get()` or spreading it hears every change.
    whole.read(() => get().clock);
    wholeCalls = 0;
    set({ perf: "anything · 1ms" });
    expect(wholeCalls).toBe(1);
    whole.read((s) => Object.keys({ ...s }).length);
    set({ perf: "anything · 2ms" });
    expect(wholeCalls).toBe(2);
  } finally {
    stop();
    stopWhole();
    set({ mine: before.mine, query: before.query, syncProblem: before.syncProblem, perf: before.perf });
  }
});

test("personal issue edits, comments, creation and deletion undo without losing issue details", async () => {
  const { get, set, ME } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit, redoEdit } = await import("./undo-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  Object.assign(ME, { id: "me", name: "Me" });
  const board: Board = {
    id: 1,
    name: "Personal",
    columns: [
      { name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
      { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] },
    ],
  };
  set({ boards: [board], issues: new Map(), full: new Map() });
  navigate({ board: 1 });
  const key = actions.create("Personal test", {
    status: "done",
    description: "Description",
    assignee: ME,
    priority: "High",
    labels: ["test"],
    due: "2026-12-01",
    estimate: 5,
  })!;
  expect(get().issues.get(key)).toMatchObject({
    status: "done",
    priority: "High",
    labels: ["test"],
    assignee: ME,
    due: "2026-12-01",
    estimate: 5,
  });
  expect(get().issues.get(key)?.resolved).toBeString();
  expect(get().full.get(key)?.fields.description).toMatchObject({
    content: [{ content: [{ text: "Description" }] }],
  });
  actions.status(key, "todo");
  expect(get().issues.get(key)?.resolved).toBeNull();
  undoEdit();
  expect(get().issues.get(key)?.status).toBe("done");
  redoEdit();
  expect(get().issues.get(key)?.status).toBe("todo");
  actions.comment(key, "A local comment");
  expect(get().full.get(key)?.fields.comment?.total).toBe(1);
  undoEdit();
  expect(get().full.get(key)?.fields.comment?.total).toBe(0);
  expect(get().issues.get(key)?.comments).toBe(0);
  redoEdit();
  expect(get().full.get(key)?.fields.comment?.total).toBe(1);
  actions.remove(key);
  expect(get().issues.has(key)).toBe(false);
  undoEdit();
  expect(get().issues.get(key)?.summary).toBe("Personal test");
  expect(get().full.get(key)?.fields.comment?.total).toBe(1);
  // Make a copy opens the composer prefilled; the copy exists only once it is saved.
  const count = get().issues.size;
  actions.duplicate(key);
  expect(get().issues.size).toBe(count);
  expect(get().overlay).toBe("create");
  expect(get().draft).toMatchObject({
    title: "Personal test (copy)",
    copy: true,
    labels: ["test"],
  });
  const copy = actions.create(get().draft.title!, get().draft)!;
  expect(get().issues.get(copy)?.summary).toBe("Personal test (copy)");
  expect(get().issues.get(copy)).not.toHaveProperty("copy");
  expect(get().issues.get(copy)?.labels).toEqual(["test"]);
  expect(get().full.get(copy)?.fields.comment?.total).toBe(0);
  undoEdit();
  expect(get().issues.has(copy)).toBe(false);
  actions.patch(key, { priority: "Low" });
  expect(get().redoCount).toBe(0);
  const target = actions.create("Related target")!;
  actions.relate(key, target, "blocked");
  expect(get().issues.get(key)?.relations).toEqual([{ key: target, kind: "blocked" }]);
  expect(get().issues.get(target)?.relations).toEqual([{ key, kind: "blocking" }]);
  undoEdit();
  expect(get().issues.get(key)?.relations).toBeUndefined();
  expect(get().issues.get(target)?.relations).toBeUndefined();
  redoEdit();
  actions.relate(key, target, "blocked", true);
  expect(get().issues.get(key)?.relations).toEqual([]);
  expect(get().issues.get(target)?.relations).toEqual([]);
  actions.patch(target, { parent: key });
  actions.relate(key, target, "related");
  // Marking an existing relation again changes nothing and logs nothing.
  const logged = get().issues.get(key)?.activity?.length;
  actions.relate(key, target, "related");
  expect(get().issues.get(key)?.relations).toEqual([{ key: target, kind: "related" }]);
  expect(get().issues.get(key)?.activity?.length).toBe(logged);
  // BJ-15: Change to… on a Jira link to an issue outside the mirror keeps the title and status Jira sent with it, and
  // Activity names the removed link by Jira's phrase.
  const outside = { summary: "Made-up outside issue", status: { name: "In Progress", category: "indeterminate" } };
  actions.patch(key, {
    relations: [
      ...get().issues.get(key)!.relations!,
      { key: "OUT-1", kind: "inward:Problem/Incident", label: "is caused by", issue: outside },
    ],
  });
  actions.changeRelation(key, "OUT-1", "inward:Problem/Incident", "blocked");
  expect(get().issues.get(key)?.relations?.find((r) => r.key === "OUT-1")).toEqual({
    key: "OUT-1",
    kind: "blocked",
    issue: outside,
  });
  expect(
    get().issues.get(key)?.activity?.find((e) => e.field === "relation" && e.after === null)?.before,
  ).toEqual({ key: "OUT-1", kind: "inward:Problem/Incident", label: "is caused by" });
  actions.remove(key);
  expect(get().issues.get(target)?.parent).toBeUndefined();
  expect(get().issues.get(target)?.relations).toEqual([]);
  undoEdit();
  expect(get().issues.get(target)?.parent).toBe(key);
  expect(get().issues.get(target)?.relations).toEqual([{ key, kind: "related" }]);
  actions.patch(target, { parent: undefined });
  const beforeDrop = get().issues.get(target)!;
  actions.drop(target, 1, [
    { by: "status", id: "Done" },
    { by: "assignee", id: ME.id },
  ]);
  expect(get().issues.get(target)).toMatchObject({ status: "done", assignee: ME });
  undoEdit();
  expect(get().issues.get(target)?.status).toBe(beforeDrop.status);
  expect(get().issues.get(target)?.assignee).toBe(beforeDrop.assignee);
  actions.drop(target, 1, [
    { by: "priority", id: "High" },
    { by: "label", id: "ui" },
    { by: "label", id: "ui" },
  ]);
  expect(get().issues.get(target)?.priority).toBe("High");
  expect(get().issues.get(target)?.labels).toEqual(["ui"]);
  actions.drop(target, 1, [{ by: "parent", id: key }]);
  actions.drop(key, 1, [{ by: "parent", id: target }]);
  expect(get().issues.get(key)?.parent).toBeUndefined();
  actions.drop(target, 2, [{ by: "status", id: "Done" }]);
  expect(get().issues.get(target)?.status).toBe(beforeDrop.status);
});

test("cards dropped together onto another column undo in one step (board drop, real undo history)", async () => {
  const { get, set } = await import("./store");
  const { actions, record } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const { dropAll } = await import("../routes/board-drop");
  const { navigate } = await import("../features/navigation/app-navigation");
  const board: Board = {
    id: 1,
    name: "Personal",
    columns: [
      { name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
      { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] },
    ],
  };
  set({ boards: [board], issues: new Map(), full: new Map() });
  navigate({ board: 1 });
  const keys = [actions.create("Drop one", { status: "todo" })!, actions.create("Drop two", { status: "todo" })!];
  const steps = get().undoCount;
  dropAll(
    keys.map((key) => ({ key })),
    ({ key }) => actions.drop(key, 1, [{ by: "status", id: "Done" }]),
    record,
  );
  expect(keys.map((key) => get().issues.get(key)?.status)).toEqual(["done", "done"]);
  expect(get().undoCount).toBe(steps + 1);
  undoEdit();
  expect(keys.map((key) => get().issues.get(key)?.status)).toEqual(["todo", "todo"]);
});

test("failed issue details expose an error and can be retried", async () => {
  const { get, set } = await import("./store");
  const { loadFull } = await import("./server-data");
  const key = "REMOTE-1",
    template = [...get().issues.values()][0]!;
  const full = new Map(get().full);
  full.delete(key);
  set({ full, issues: new Map(get().issues).set(key, { ...template, key }) });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(
      async () => new Response("unavailable", { status: 503 }),
      original,
    );
    await loadFull(key);
    expect(get().fullErrors.get(key)).toContain("Could not load issue details");
    expect(get().full.has(key)).toBe(false);
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({ key, fields: { description: null, comment: { comments: [], total: 0 } } }),
      original,
    );
    await loadFull(key);
    expect(get().full.has(key)).toBe(true);
    expect(get().fullErrors.get(key)).toBe("");
  } finally {
    globalThis.fetch = original;
  }
});

test("browser history restores issue selection without pushing another navigation", async () => {
  const { get } = await import("./store");
  const { load } = await import("./app-load");
  const { navigate } = await import("../features/navigation/app-navigation");
  const issues = [...get().issues.values()],
    boards = get().boards;
  const [first, second] = issues;
  const originalFetch = globalThis.fetch;
  fresh("/?board=1");
  try {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) =>
        Response.json(
          String(input) === "/api/client"
            ? { site: "https://example.atlassian.net", user: { id: "me", name: "Me" } }
            : String(input) === "/api/boards"
              ? boards
              : String(input).startsWith("/api/views") ? [] : String(input) === "/api/issues"
                ? issues
                : { entries: {}, progress: { total: 0, pending: 0, completed: 0, errors: 0 } },
        ),
      originalFetch,
    );
    await load();
    await settle();
    navigate({ selected: first!.key, panel: true, view: "page" });
    navigate({ selected: second!.key });
    expect(entries()).toBe(3);
    await travel(-1);
    expect(get().selected).toBe(first!.key);
    expect(get().panel).toBe(true);
    expect(get().view).toBe("page");
    expect(entries()).toBe(3);
    await travel(1);
    expect(get().selected).toBe(second!.key);
    navigate({ panel: false });
    expect(new URLSearchParams(router.history.location.search).has("issue")).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the Epics page is a list of its own: its address, an epic opened over it, Back to it, a reload and a board leaving it", async () => {
  const { get } = await import("./store");
  const { navigate } = await import("../features/navigation/app-navigation");
  const board = get().boards[0]!,
    key = [...get().issues.keys()][0]!;
  navigate({ inbox: true, selected: null, panel: false });
  navigate({ epics: true, selected: null, panel: false });
  expect(address()).toBe("/epics");
  expect([get().epics, get().inbox, get().mine]).toEqual([true, false, false]);
  navigate({ board: board.id, epics: true, selected: key, panel: true, view: "page" });
  expect(router.history.location.pathname).toBe(`/issue/${key}`);
  expect(router.history.location.state.over).toEqual({ to: "epics" });
  await travel(-1);
  expect(address()).toBe("/epics");
  expect([get().epics, get().panel]).toEqual([true, false]);
  await visit("/epics");
  expect(get().epics).toBe(true);
  navigate({ board: board.id, selected: null, panel: false });
  expect(get().epics).toBe(false);
  expect(address()).toStartWith(`/board/${board.id}/`);
  navigate({ epics: true, selected: null, panel: false });
  navigate({ mine: true, selected: null, panel: false });
  expect([get().epics, get().mine]).toEqual([false, true]);
});

test("an issue page opened cold reads the issue's record alongside the app's load, as Linear's PageDataPreloader", async () => {
  const { get } = await import("./store");
  const { load } = await import("./app-load");
  const { loadFull } = await import("./server-data");
  const { markStale } = await import("./local-edits");
  const issues = [...get().issues.values()],
    boards = get().boards;
  const key = issues.find((issue) => !issue.key.includes("-NEW"))!.key;
  const description = {
    type: "doc" as const,
    version: 1 as const,
    content: [{ type: "paragraph", content: [{ type: "text", text: "Preloaded" }] }],
  };
  const requests: string[] = [];
  let reads = 0;
  const originalFetch = globalThis.fetch,
    path = location.pathname;
  fresh(`/issue/${key}`);
  location.pathname = `/issue/${key}`;
  try {
    globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
      const url = String(input);
      requests.push(url);
      if (url === `/api/issues/${key}`) {
        reads++;
        return Response.json({ key, fields: { description, comment: { comments: [], total: 0 } } });
      }
      // The mirror's list is slow, so the record arrives while the app still loads.
      if (url === "/api/issues") await Bun.sleep(20);
      return Response.json(
        url === "/api/client"
          ? { site: "https://example.atlassian.net", user: { id: "me", name: "Me" } }
          : url === "/api/boards"
            ? boards
            : url.startsWith("/api/views") ? [] : url === "/api/issues"
              ? issues
              : { entries: {}, progress: { total: 0, pending: 0, completed: 0, errors: 0 } },
      );
    }, originalFetch);
    await load();
    // Asked first, before the account or the mirror.
    expect(requests[0]).toBe(`/api/issues/${key}`);
    // The issue screen's own read takes it instead of asking again.
    await settle();
    await loadFull(key);
    expect(get().full.get(key)?.fields.description).toEqual(description);
    expect(reads).toBe(1);
    // A later read asks Jira again: the preloaded answer is used once.
    markStale(key);
    await loadFull(key);
    expect(reads).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
    location.pathname = path;
  }
});

test("I7: local comments can be rich, edited and deleted, each step undoable; other authors remain read-only", async () => {
  const { get, set, ME } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  const board: Board = {
    id: 7,
    name: "Comments",
    columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }],
  };
  set({ boards: [...get().boards, board] });
  navigate({ board: 7 });
  const key = actions.create("Commented")!;
  const doc = (text: string) => ({
    type: "doc" as const,
    version: 1 as const,
    content: [
      { type: "paragraph", content: [{ type: "text", text, marks: [{ type: "strong" }] }] },
    ],
  });
  expect(actions.comment(key, doc("  "))).toBe(false);
  expect(actions.comment(key, doc("First"))).toBe(true);
  const id = get().full.get(key)!.fields.comment!.comments![0]!.id;
  const { visibleComments } = await import("@lira/shared/comment-thread");
  const comments = () =>
    visibleComments(
      get().full.get(key)!.fields.comment?.comments ?? [],
      get().issues.get(key)?.commentStates,
    );
  expect(get().full.get(key)!.fields.comment!.comments![0]!.body.content![0]!.content![0]!.marks).toEqual([
    { type: "strong" },
  ]);
  actions.editComment(key, id, doc("Edited"));
  expect(comments()[0]!.body.content![0]!.content![0]!.text).toBe("Edited");
  undoEdit();
  expect(comments()[0]!.body.content![0]!.content![0]!.text).toBe("First");
  actions.deleteComment(key, id);
  expect(comments()).toHaveLength(0);
  expect(get().issues.get(key)!.comments).toBe(0);
  undoEdit();
  expect(comments().map((c) => c.id)).toEqual([id]);
  const full = get().full.get(key)!;
  set({
    full: new Map(get().full).set(key, {
      ...full,
      fields: {
        ...full.fields,
        comment: {
          comments: [
            ...(full.fields.comment?.comments ?? []),
            { id: "10001", created: "2026-11-06T10:00:00Z", body: doc("Jira") },
          ],
          total: 2,
        },
      },
    }),
  });
  actions.editComment(key, "10001", doc("Changed"));
  actions.deleteComment(key, "10001");
  expect(get().full.get(key)!.fields.comment!.comments!.at(-1)!.body.content![0]!.content![0]!.text).toBe(
    "Jira",
  );
  expect(get().issues.get(key)?.commentStates?.["10001"]).toBeUndefined();
  expect(comments().some((c) => c.id === "10001")).toBe(true);
  expect(comments().find((c) => c.id === "10001")?.body).toEqual(doc("Jira"));
  expect(actions.comment(key, doc("Reply"), id)).toBe(true);
  const replyId = get().full.get(key)!.fields.comment!.comments!.at(-1)!.id;
  // Jira threads are one level deep: a reply to a reply joins the root's thread.
  expect(actions.comment(key, doc("Reply to a reply"), replyId)).toBe(true);
  expect(get().full.get(key)!.fields.comment!.comments!.at(-1)!.parentId).toBe(id);
  actions.deleteComment(key, id);
  expect(actions.comment(key, doc("Reply to deleted root"), id)).toBe(false);
  void ME;
});

test("R4: autosaved description edits within a minute make one history entry", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const key = actions.create("Described")!;
  for (const text of ["one", "two", "three"]) actions.description(key, text);
  expect(get().issues.get(key)!.description).toBe("three");
  expect(get().issues.get(key)!.descriptionHistory?.length).toBe(1);
});

test("a description saved as it already is, its keys in another order, is no edit and sends nothing", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const key = actions.create("Unchanged description")!;
  actions.description(key, {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text: "Steps", marks: [{ type: "strong" }] }] }],
  });
  const undo = get().undoCount;
  // The editor writes keys in its own order; the document is the one Jira holds.
  actions.description(key, {
    content: [{ content: [{ marks: [{ type: "strong" }], text: "Steps", type: "text" }], type: "paragraph" }],
    version: 1,
    type: "doc",
  });
  expect(get().undoCount).toBe(undo);
});

test("restoring a description keeps the version it replaces, without duplicating the newest entry", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const key = actions.create("Restored")!,
    texts = () =>
      get()
        .issues.get(key)!
        .descriptionHistory!.map((e) => e.text);
  actions.description(key, "one");
  actions.description(key, "two");
  expect(texts()).toEqual([""]);
  actions.description(key, "one", true);
  expect(texts()).toEqual(["", "two"]);
  expect(get().issues.get(key)!.description).toBe("one");
  actions.description(key, "two", true);
  expect(texts()).toEqual(["", "two", "one"]);
  actions.description(key, "one", true);
  expect(texts()).toEqual(["", "two", "one", "two"]);
  actions.description(key, "three");
  actions.description(key, "three-b", true);
  expect(texts()).toEqual(["", "two", "one", "two", "three"]);
  // Edited back to the newest saved version: restoring away from it adds no duplicate.
  actions.description(key, "three");
  actions.description(key, "one", true);
  expect(texts()).toEqual(["", "two", "one", "two", "three"]);
});

test("undoing a reschedule cannot deliver an older reminder again", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const key = actions.create("Reminder history")!,
    now = Date.now;
  try {
    const first = new Date(now() + 3600000).toISOString(),
      second = new Date(now() + 7200000).toISOString();
    actions.remind(key, first);
    actions.remind(key, second);
    Date.now = () => Date.parse(second) + 1;
    actions.deliverReminder(key);
    undoEdit();
    expect(get().issues.get(key)?.reminder).toEqual({ at: first, delivered: true });
  } finally {
    Date.now = now;
  }
});

/** The browser's Notification, as much as a reminder uses of it; `permission` is the user's standing answer. */
function fakeNotifications(permission: NotificationPermission) {
  const shown: { title: string; body?: string; tag?: string; click: () => void }[] = [];
  let asked = 0;
  class FakeNotification {
    static permission = permission;
    static requestPermission = async () => (asked++, FakeNotification.permission);
    onclick: ((event: { preventDefault: () => void }) => void) | null = null;
    constructor(title: string, options: NotificationOptions = {}) {
      shown.push({ title, body: options.body, tag: options.tag, click: () => this.onclick?.({ preventDefault: () => {} }) });
    }
    close() {}
  }
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
  return {
    shown,
    asked: () => asked,
    answer: (next: NotificationPermission) => (FakeNotification.permission = next),
    restore: () => delete (globalThis as { Notification?: unknown }).Notification,
  };
}

test("a due reminder lands in the inbox unread and fires one desktop notification that opens the issue", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { deliverReminder } = await import("../features/reminders/reminder-delivery");
  const { inbox } = await import("../features/inbox/inbox");
  const { navigate } = await import("../features/navigation/app-navigation");
  const browser = fakeNotifications("granted"),
    key = actions.create("Call the vendor")!,
    now = Date.now;
  let focused = 0;
  Object.assign(window, { focus: () => focused++ });
  try {
    const at = new Date(now() + 3600000).toISOString();
    actions.remind(key, at);
    Date.now = () => Date.parse(at) + 1;
    deliverReminder(key);
    await Bun.sleep(1);
    const row = inbox.itemsOf().find((r) => r.key === key)!;
    expect(row).toMatchObject({ kind: "reminder", unread: true, title: "Call the vendor", time: at, message: "You asked to be reminded about this issue" });
    expect(get().issues.get(key)?.reminder).toEqual({ at, delivered: true });
    expect(browser.shown.map(({ click: _, ...note }) => note)).toEqual([
      // The tag is scoped to the workspace's namespace so two Jira sites can't replace each other's notification.
      { title: `${key} Call the vendor`, body: "You asked to be reminded about this issue", tag: `${get().namespace}:${row.id}` },
    ]);
    // Granted before, so setting the reminder had nothing to ask.
    expect(browser.asked()).toBe(0);

    navigate({ selected: null, panel: false });
    browser.shown[0]!.click();
    expect(focused).toBe(1);
    expect(get()).toMatchObject({ selected: key, panel: true });

    // Its timer firing again finds it delivered, and another tab that delivered the same one finds its row here.
    deliverReminder(key);
    expect(inbox.addReminder(row)).toBe(false);
    await Bun.sleep(1);
    expect(inbox.itemsOf().filter((r) => r.key === key)).toHaveLength(1);
    expect(browser.shown).toHaveLength(1);
  } finally {
    Date.now = now;
    browser.restore();
  }
});

test("a reminder without notification permission still lands in the inbox, and a document's opens the document", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { deliverReminder } = await import("../features/reminders/reminder-delivery");
  const { inbox } = await import("../features/inbox/inbox");
  const browser = fakeNotifications("denied"),
    key = actions.create("Write the spec")!,
    now = Date.now;
  try {
    actions.resource(key, { id: "doc-r", kind: "document", title: "Spec", url: "", updated: new Date().toISOString() } as never);
    const at = new Date(now() + 3600000).toISOString();
    actions.remind(key, at, "doc-r");
    Date.now = () => Date.parse(at) + 1;
    deliverReminder(key, "doc-r");
    await Bun.sleep(1);
    expect(browser.shown).toEqual([]);
    expect(inbox.itemsOf().find((r) => r.key === key)).toMatchObject({
      kind: "reminder",
      unread: true,
      document: "doc-r",
      title: "Spec",
      message: "You asked to be reminded about this document",
    });
    expect(get().issues.get(key)?.resources?.[0]?.reminder).toEqual({ at, delivered: true });
  } finally {
    Date.now = now;
    browser.restore();
  }
});

test("setting a reminder asks for notification permission only while the browser has no answer", async () => {
  const { actions } = await import("./issue-actions");
  const browser = fakeNotifications("default"),
    key = actions.create("Ask once")!,
    at = () => new Date(Date.now() + 3600000).toISOString();
  try {
    actions.remind(key, at());
    expect(browser.asked()).toBe(1);
    actions.remind(key, null);
    expect(browser.asked()).toBe(1);
    browser.answer("denied");
    actions.remind(key, at());
    browser.answer("granted");
    actions.remind(key, at());
    expect(browser.asked()).toBe(1);
  } finally {
    browser.restore();
  }
});

test("marking a duplicate links it and closes it into the canceled status as one undo step", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit, redoEdit } = await import("./undo-actions");
  const board: Board = {
    id: 71,
    name: "Workflow with Canceled",
    columns: [
      { name: "Todo", statuses: [{ id: "d-todo", name: "To Do", category: "new" }] },
      { name: "Done", statuses: [{ id: "d-done", name: "Done", category: "done" }, { id: "d-canceled", name: "Canceled", category: "done" }] },
    ],
  };
  set({ boards: [...get().boards, board] });
  const original = actions.create("Original", { board: 71 })!,
    dupe = actions.create("Reported again", { board: 71 })!;
  actions.markDuplicate(dupe, original);
  expect(get().issues.get(dupe)).toMatchObject({ status: "d-canceled", relations: [{ key: original, kind: "duplicate" }] });
  expect(get().issues.get(dupe)?.resolved).toBeString();
  expect(get().issues.get(original)).toMatchObject({ status: "d-todo", relations: [{ key: dupe, kind: "duplicated" }] });
  expect(latestNotification()).toEqual({ text: "Issue merged", detail: `${original} Original` });

  undoEdit();
  expect(get().issues.get(dupe)).toMatchObject({ status: "d-todo", resolved: null });
  expect(get().issues.get(dupe)?.relations ?? []).toEqual([]);
  expect(get().issues.get(original)?.relations ?? []).toEqual([]);
  redoEdit();
  expect(get().issues.get(dupe)).toMatchObject({ status: "d-canceled", relations: [{ key: original, kind: "duplicate" }] });

  // Linear's `ECn`: a duplicate of a duplicate is a duplicate of the issue that one duplicates.
  const third = actions.create("Reported a third time", { board: 71 })!;
  actions.markDuplicate(third, dupe);
  expect(get().issues.get(third)).toMatchObject({ status: "d-canceled", relations: [{ key: original, kind: "duplicate" }] });

  const fourth = actions.create("Related at first", { board: 71 })!;
  actions.relate(fourth, original, "related");
  actions.changeRelation(fourth, original, "related", "duplicate");
  expect(get().issues.get(fourth)).toMatchObject({ status: "d-canceled", relations: [{ key: original, kind: "duplicate" }] });
  undoEdit();
  expect(get().issues.get(fourth)).toMatchObject({ status: "d-todo", relations: [{ key: original, kind: "related" }] });
});

test("a workflow with no canceled status keeps the duplicate's status, never Done, and says so", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const board: Board = {
    id: 72,
    name: "Workflow without Canceled",
    columns: [
      { name: "Todo", statuses: [{ id: "n-todo", name: "To Do", category: "new" }] },
      { name: "Done", statuses: [{ id: "n-done", name: "Done", category: "done" }] },
    ],
  };
  set({ boards: [...get().boards, board] });
  const original = actions.create("Original", { board: 72 })!,
    dupe = actions.create("Reported again", { board: 72 })!;
  actions.markDuplicate(dupe, original);
  expect(get().issues.get(dupe)).toMatchObject({ status: "n-todo", resolved: null, relations: [{ key: original, kind: "duplicate" }] });
  expect(latestNotification()).toEqual({
    text: "Marked as duplicate, status unchanged",
    detail: `This space has no Duplicate or Canceled status to move ${dupe} to.`,
  });
  undoEdit();
  expect(get().issues.get(dupe)?.relations ?? []).toEqual([]);
  expect(get().issues.get(dupe)?.status).toBe("n-todo");
});

test("document version checkpoints and personal settings undo independently", async () => {
  const { get, ME } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit, redoEdit } = await import("./undo-actions");
  const key = actions.create("Document versions")!,
    body = (text: string) => ({
      type: "doc" as const,
      version: 1 as const,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
  actions.resource(key, {
    id: "document-version-test",
    kind: "document",
    title: "First title",
    body: body("First body"),
    updated: "2000-01-01T00:00:00Z",
    owner: ME,
    editedBy: ME,
  });
  actions.editResource(
    key,
    "document-version-test",
    { title: "Second title", body: body("Second body") },
    "session",
  );
  const read = () => get().issues.get(key)!.resources![0]!;
  expect(read().history).toEqual([
    { title: "First title", body: body("First body"), at: "2000-01-01T00:00:00Z", author: ME },
  ]);
  actions.editResource(
    key,
    "document-version-test",
    { body: body("Second body continued") },
    "session",
  );
  expect(read().history).toHaveLength(1);
  const updated = read().updated;
  actions.documentProperties(key, "document-version-test", {
    owner: { id: "alex", name: "Alex" },
    showAuthors: true,
    subscribers: [ME],
    icon: { name: "calendar", color: "#2d9cdb" },
  });
  expect(read()).toMatchObject({ owner: { name: "Alex" }, showAuthors: true, updated });
  undoEdit();
  expect(read().owner).toEqual(ME);
  expect(read().title).toBe("Second title");
  redoEdit();
  expect(read().owner?.name).toBe("Alex");
});

test("restoring a document version keeps the replaced version even inside the one-minute window, without duplicates", async () => {
  const { get, ME } = await import("./store");
  const { actions } = await import("./issue-actions");
  const key = actions.create("Document restore")!,
    body = (text: string) => ({
      type: "doc" as const,
      version: 1 as const,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
  actions.resource(key, {
    id: "document-restore-test",
    kind: "document",
    title: "Doc",
    body: body("v1"),
    updated: "2000-01-01T00:00:00Z",
    owner: ME,
    editedBy: ME,
  });
  const read = () => get().issues.get(key)!.resources![0]!,
    texts = () => read().history!.map((v) => JSON.stringify(v.body).match(/"text":"([^"]*)"/)?.[1]);
  actions.editResource(key, "document-restore-test", { body: body("v1 v2") }, "session");
  expect(texts()).toEqual(["v1"]);
  actions.editResource(
    key,
    "document-restore-test",
    { title: "Doc", body: body("v1") },
    undefined,
    true,
  );
  expect(texts()).toEqual(["v1", "v1 v2"]);
  expect(JSON.stringify(read().body)).toContain('"v1"');
  actions.editResource(
    key,
    "document-restore-test",
    { title: "Doc", body: body("v1 v2") },
    undefined,
    true,
  );
  expect(texts()).toEqual(["v1", "v1 v2", "v1"]);
  actions.editResource(
    key,
    "document-restore-test",
    { title: "Doc", body: body("v1") },
    undefined,
    true,
  );
  expect(texts()).toEqual(["v1", "v1 v2", "v1", "v1 v2"]);
});

test("a restore never adds a version identical to the newest saved one", async () => {
  const { get, ME } = await import("./store");
  const { actions } = await import("./issue-actions");
  const key = actions.create("Document restore dedupe")!,
    body = (text: string) => ({
      type: "doc" as const,
      version: 1 as const,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
  actions.resource(key, {
    id: "document-dedupe-test",
    kind: "document",
    title: "Doc",
    body: body("v1"),
    updated: "2000-01-01T00:00:00Z",
    owner: ME,
    editedBy: ME,
  });
  const read = () => get().issues.get(key)!.resources![0]!;
  actions.editResource(key, "document-dedupe-test", { body: body("draft") }, "s");
  actions.editResource(key, "document-dedupe-test", { body: body("v1") }, "s");
  expect(read().history).toHaveLength(1);
  actions.editResource(
    key,
    "document-dedupe-test",
    { title: "Doc", body: body("other") },
    undefined,
    true,
  );
  expect(read().history).toHaveLength(1);
});

test("image crops and comment counts undo and redo without changing the description", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit, redoEdit } = await import("./undo-actions");
  const { commentCount } = await import("../features/media/media-edits");
  const key = actions.create("Image edits", { description: "Original description" })!;
  const original = get().full.get(key)?.fields.description;
  const crop = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 };
  actions.mediaEdit(key, "media-id", { crop });
  const comments = [
    { id: "review", text: "Image review", author: "Me", at: "2026-11-07T00:00:00Z" },
  ];
  actions.mediaEdit(key, "media-id", { crop, comments });
  expect(commentCount(get().issues.get(key)!)).toBe(1);
  undoEdit();
  expect(get().issues.get(key)?.mediaEdits?.["media-id"]).toEqual({ crop });
  expect(get().issues.get(key)?.comments).toBe(0);
  undoEdit();
  expect(get().issues.get(key)?.mediaEdits).toBeUndefined();
  redoEdit();
  redoEdit();
  expect(get().issues.get(key)?.mediaEdits?.["media-id"]).toEqual({ crop, comments });
  expect(commentCount(get().issues.get(key)!)).toBe(1);
  expect(get().issues.get(key)?.comments).toBe(0);
  expect(get().full.get(key)?.fields.description).toEqual(original);
});

test("B5: creating stays on the board with a toast, Create more toasts too, and undoing the create closes it", async () => {
  const { get } = await import("./store");
  const { getFocus } = await import("../lib/focus-store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  navigate({ panel: false, selected: null });
  toasts.dismissAll();
  const key = actions.create("Toasted")!;
  expect(get().panel).toBe(false);
  expect(get().selected).toBeNull();
  expect(getFocus().active).toEqual({ surface: "board", id: key });
  expect(latestNotification()).toEqual({ text: "Issue created", key });
  expect(hasConfirmation()).toBe(true);
  toasts.dismissAll();
  const more = actions.create("Created with more", {}, true)!;
  expect(latestNotification()).toEqual({ text: "Issue created", key: more });
  undoEdit();
  expect(get().issues.has(more)).toBe(false);
  expect(latestNotification()).toBeUndefined();
});
test("deleting a sub-issue keeps its open parent; with Jira writes it asks in the app first", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  const parent = actions.create("Parent")!,
    child = actions.create("Child", { parent })!;
  navigate({ selected: parent, panel: true });
  const realFetch = globalThis.fetch;
  // The confirmed delete is sent; answer it here so no real request is left in flight for later tests.
  globalThis.fetch = (async () =>
    Response.json({ created: {}, others: [], issue: null })) as unknown as typeof fetch;
  set({ writable: true });
  try {
    const before = get().issues;
    actions.remove(parent);
    expect(get().deleting).toBe(parent);
    expect(get().issues).toBe(before);
    expect(get().pendingWrites).toBe(0);
    set({ deleting: null }); // Escape/cancel only clears the request.
    expect(get().issues.has(parent)).toBe(true);
    actions.remove(child);
    expect(get().deleting).toBe(child);
    expect(get().issues.has(child)).toBe(true);
    set({ deleting: null });
    actions.remove(child, true);
    for (let i = 0; i < 50 && get().pendingWrites; i++) await Bun.sleep(10);
  } finally {
    set({ writable: false });
    globalThis.fetch = realFetch;
  }
  expect(get().issues.has(child)).toBe(false);
  expect(get().selected).toBe(parent);
  expect(get().panel).toBe(true);
});
test("3.4: on a Jira-writable site each property edit shows at once as its own row, even when it undoes an earlier one", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { visibleActivity } = await import("../features/issue/issue-activity");
  const key = actions.create("Priority round trip", { priority: "Medium" })!;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ created: {}, others: [], issue: null })) as unknown as typeof fetch;
  set({ writable: true });
  try {
    actions.patch(key, { priority: "High" });
    actions.patch(key, { priority: "Medium" });
    for (let i = 0; i < 50 && get().pendingWrites; i++) await Bun.sleep(10);
  } finally {
    set({ writable: false });
    globalThis.fetch = realFetch;
  }
  // Jira logs both writes; folding the second into the first would hide both until Jira's history is read again.
  expect(
    visibleActivity(get().issues.get(key)?.activity ?? [])
      .filter((event) => event.field === "priority")
      .map((event) => [event.before, event.after]),
  ).toEqual([
    ["Medium", "High"],
    ["High", "Medium"],
  ]);
});
test("deleting a document keeps attachments that another document still shows", async () => {
  const { get, set, ME } = await import("./store");
  const { actions } = await import("./issue-actions");
  const key = actions.create("Shared media")!,
    media = (id: string) => ({
      type: "doc" as const,
      version: 1 as const,
      content: [{ type: "mediaSingle", content: [{ type: "media", attrs: { id, type: "file" } }] }],
    });
  set({
    issues: new Map(get().issues).set(key, {
      ...get().issues.get(key)!,
      attachments: [
        { id: "shared", name: "shared.png", type: "image/png", size: 1, url: "" },
        { id: "own", name: "own.png", type: "image/png", size: 1, url: "" },
      ],
    }),
  });
  actions.resource(key, {
    id: "original",
    kind: "document",
    title: "Original",
    body: { ...media("shared"), content: [...media("shared").content, ...media("own").content] },
    updated: "2000-01-01T00:00:00Z",
    owner: ME,
  });
  actions.resource(key, {
    id: "copy",
    kind: "document",
    title: "Copy",
    body: media("shared"),
    updated: "2000-01-01T00:00:00Z",
    owner: ME,
  });
  actions.removeResource(key, "original");
  expect(
    get()
      .issues.get(key)!
      .attachments!.map((a) => a.id),
  ).toEqual(["shared"]);
});

test("Jira's remote links become link resources: a writable site takes Jira's set, a read-only one only adds", async () => {
  const { withJiraLinks } = await import("./local-edits");
  const doc = { id: "d", kind: "document" as const, title: "Doc", updated: "" },
    link = (url: string, title: string) => ({
      id: url,
      kind: "link" as const,
      url,
      title,
      updated: "",
    });
  const local = [doc, link("https://a", "A"), link("https://gone", "Gone")],
    jira = [
      { url: "https://a", title: "A2" },
      { url: "https://new", title: "New" },
    ];
  const shown = (r: any[] | undefined) => r!.map((x) => `${x.kind}:${x.url ?? x.id}:${x.title}`);
  expect(shown(withJiraLinks(local, jira, true))).toEqual([
    "document:d:Doc",
    "link:https://a:A2",
    "link:https://new:New",
  ]);
  expect(shown(withJiraLinks(local, jira, false))).toEqual([
    "document:d:Doc",
    "link:https://a:A2",
    "link:https://gone:Gone",
    "link:https://new:New",
  ]);
  expect(withJiraLinks(local, undefined, true)).toBe(local);
  // Jira's /remotelink endpoint carries no timestamp or author, so hydrated links must never fabricate `created`
  // (which would otherwise render a fake "<me> linked ... · just now" row in Activity).
  const hydrated = withJiraLinks(local, jira, true)?.find((r) => r.url === "https://new");
  expect(hydrated?.created).toBeUndefined();
});

test("R1-D71: adding a URL the issue already has reports it instead of adding it again", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const issue = {
    key: "D71-1",
    boards: [1],
    summary: "Links",
    status: "todo",
    assignee: null,
    labels: [],
    comments: 0,
    updated: "",
    resolved: null,
  };
  set({ issues: new Map(get().issues).set(issue.key, issue) });
  const link = { kind: "link" as const, title: "A", url: "https://a.test/", updated: "" };
  expect(actions.resource(issue.key, { ...link, id: "1" })).toBe(true);
  expect(actions.resource(issue.key, { ...link, id: "2" })).toBe(false);
  expect(
    get()
      .issues.get(issue.key)!
      .resources!.map((r) => r.id),
  ).toEqual(["1"]);
});

test("R1-D101: deleting an issue sends no link removals for the issues it was linked to", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const sent: { key: string; ops: any[] }[] = [],
    realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = decodeURIComponent(String(input).match(/\/api\/issues\/([^/]+)\/ops$/)?.[1] ?? "");
    const { ops } = JSON.parse(String(init?.body));
    sent.push({ key, ops });
    return Response.json({
      key,
      created: {},
      others: [],
      issue: ops[0]?.op === "delete" ? null : get().issues.get(key),
    });
  }) as typeof fetch;
  try {
    const issue = (key: string, related: string) => ({
      key,
      boards: [1],
      summary: key,
      status: "todo",
      assignee: null,
      labels: [],
      comments: 0,
      updated: "",
      resolved: null,
      relations: [{ key: related, kind: "related" }],
    });
    set({
      writable: true,
      issues: new Map(get().issues)
        .set("DEL-1", issue("DEL-1", "DEL-2"))
        .set("DEL-2", issue("DEL-2", "DEL-1")),
    });
    actions.remove("DEL-1", true);
    for (let i = 0; i < 50 && get().pendingWrites; i++) await Bun.sleep(10);
    expect(sent).toEqual([{ key: "DEL-1", ops: [{ op: "delete" }] }]);
  } finally {
    set({ writable: false });
    globalThis.fetch = realFetch;
  }
});

test("R2-palette-shortcuts-D3: a timed action that posts its own message, such as a refused edit, keeps it", async () => {
  const { timed, get, set } = await import("./store");
  // After the frame and timeout `timed` posts in: equal-delay timers run in order, so this never races it under load.
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
  // An earlier test's timed message lands first, not mid-test.
  await frame();
  timed("edit KAN-1", () => set({ perf: "Local editing is paused until saved data is available" }));
  await frame();
  expect(get().perf).toBe("Local editing is paused until saved data is available");
  timed("edit KAN-1", () => {});
  await frame();
  expect(get().perf).toStartWith("edit KAN-1 · ");
});

test("sync review 4: learning a new issue's Jira key keeps the edits made on both its keys", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { learnKeys } = await import("./jira-sync");
  const key = actions.create("Mine")!;
  // The poll brought the issue under its Jira key before this tab learnt the move, and the user edited that copy.
  set({
    issues: new Map(get().issues).set("TEST-77", {
      ...get().issues.get(key)!,
      key: "TEST-77",
      summary: "Jira's",
      priority: "Normal",
    }),
  });
  actions.patch("TEST-77", { priority: "Highest" });
  learnKeys({ [key]: "TEST-77" });
  expect(get().issues.has(key)).toBe(false);
  expect(get().issues.get("TEST-77")).toMatchObject({ summary: "Mine", priority: "Highest" });
});

test("sync review 7: an undo made while Restore reads Jira's version is not discarded by the Restore", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const issue = { ...[...get().issues.values()][0]!, key: "TEST-91", priority: "Low" };
  set({ issues: new Map(get().issues).set("TEST-91", issue) });
  actions.patch("TEST-91", { priority: "High" });
  actions.patch("TEST-91", { priority: "Highest" });
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string) => {
    await answered;
    return Response.json(
      String(input).endsWith("/api/issues") ? [issue] : { key: "TEST-91", fields: {} },
    );
  }) as any;
  try {
    const restoring = actions.restoreJira("TEST-91");
    await Bun.sleep(5);
    undoEdit();
    answer();
    await restoring;
    expect(get().issues.get("TEST-91")?.priority).toBe("High");
    expect(latestNotification()?.text).toBe("Didn't restore TEST-91");
  } finally {
    globalThis.fetch = previous;
  }
});

test("sync review 2: a tab never mints a new-issue number another tab of the browser has", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { LocalDatabase, localDataName } = await import("./local-data");
  expect(get().namespace).toBeTruthy();
  // Another tab of this browser takes numbers from the same saved data while this one creates issues.
  const other = await LocalDatabase.open(localDataName(get().namespace, get().writable));
  const theirs = new Set<number>(),
    mine: number[] = [];
  try {
    for (let i = 0; i < 60; i++) {
      if (i % 20 === 0) {
        const first = await other.reserve(50);
        for (let n = first; n < first + 50; n++) theirs.add(n);
      }
      mine.push(Number(actions.create(`N${i}`)!.match(/-NEW(\d+)$/)![1]));
      await Bun.sleep(1);
    }
  } finally {
    other.close();
  }
  expect(new Set(mine).size).toBe(60);
  expect(mine.filter((n) => theirs.has(n))).toEqual([]);
});

/** A stand-in for the server's write route: records each request; `reply` shapes (or holds) Jira's answer. */
async function fakeJiraWrites(
  reply: (key: string, body: any) => Promise<object> | object = () => ({}),
) {
  const { get } = await import("./store");
  const sent: { key: string; ops: any[]; settle?: boolean }[] = [],
    realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = decodeURIComponent(String(input).match(/\/api\/issues\/([^/]+)\/ops$/)?.[1] ?? "");
    const body = JSON.parse(String(init?.body));
    sent.push({ key, ops: body.ops, ...("settle" in body ? { settle: body.settle } : {}) });
    return Response.json({
      key,
      created: {},
      others: [],
      issue: get().issues.get(key),
      ...(await reply(key, body)),
    });
  }) as typeof fetch;
  const settled = async () => {
    for (let i = 0; i < 200 && get().pendingWrites; i++) await Bun.sleep(10);
  };
  return { sent, settled, restore: () => void (globalThis.fetch = realFetch) };
}
const writableIssue = (key: string, extra: object = {}) => ({
  key,
  boards: [1],
  summary: key,
  status: "todo",
  priority: "Low",
  assignee: null,
  labels: [],
  comments: 0,
  updated: "",
  resolved: null,
  ...extra,
});

test("opening saved views and changing their overlay never writes board preferences", async () => {
  const { get, set } = await import("./store");
  const { openSavedView, navigate } = await import("../features/navigation/app-navigation");
  const { setRule } = await import("../features/views/view-settings");
  const { viewSettings, effectiveSettings } = await import("../features/views/view-settings");
  const { defaultPreferences } = await import("@lira/shared/view-model");
  const p = defaultPreferences();
  const view = {id:"identity-test",board:1,kind:"custom" as const,name:"Identity",description:"",icon:"filter",color:"gray",filters:{...p.filters,children:[{id:"saved",field:"status" as const,op:"is" as const,values:["todo"]}]},display:{...p.display,openIn:"page" as const},hidden:{},collapsed:{},order:{},createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  set({preferences:{1:p}, savedViews:[view]});
  const before = JSON.stringify(get().preferences);
  openSavedView(view);
  expect(get().activeViewId).toBe(view.id);
  expect(viewSettings(1).filters.children).toHaveLength(0);
  expect(effectiveSettings(1).filters.children).toHaveLength(1);
  setRule(1,{id:"temp",field:"labels",op:"is",values:["urgent"]});
  expect(JSON.stringify(get().preferences)).toBe(before);
  expect(effectiveSettings(1).filters.children).toHaveLength(2);
  const second = {...view,id:"second-identity",display:{...view.display,layout:"list" as const}};
  set({savedViews:[view,second]});
  openSavedView(second);
  expect(get().activeViewId).toBe(second.id);
  expect(get().overlayFilters.children).toHaveLength(0);
  expect(JSON.stringify(get().preferences)).toBe(before);
  navigate({board:1});
  expect(get().activeViewId).toBeNull();
  expect(JSON.stringify(get().preferences)).toBe(before);
});

const viewFixture = async (patch: Record<string, unknown> = {}) => {
  const { defaultPreferences } = await import("@lira/shared/view-model");
  const p = defaultPreferences();
  const at = new Date().toISOString();
  return {id:"v-source",board:1,kind:"custom" as const,name:"Source",description:"",icon:"filter",color:"gray",filters:{...p.filters,children:[{id:"saved",field:"status" as const,op:"is" as const,values:["todo"]}]},display:p.display,hidden:{},collapsed:{},order:{},createdAt:at,updatedAt:at,...patch};
};
const withFetch = async (respond: (url: string, init?: RequestInit) => unknown, run: () => Promise<void>) => {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => Response.json(respond(String(input), init)), original);
  try { await run(); } finally { globalThis.fetch = original; }
};

test("BJ-128: Save to this view refuses an overlay the saved base excludes", async () => {
  const { get, set } = await import("./store");
  const { openSavedView, setOverlay } = await import("../features/navigation/app-navigation");
  const { saveOverlayToView } = await import("../features/navigation/app-navigation");
  const view = await viewFixture();
  set({ savedViews: [view] });
  openSavedView(view);
  setOverlay({ id: "overlay", join: "and", children: [{ id: "o", field: "status", op: "is", values: ["progress"] }] });
  let writes = 0;
  await withFetch(() => (writes++, view), async () => {
    await expect(saveOverlayToView()).rejects.toThrow("Cannot merge these filters into the view");
  });
  expect(writes).toBe(0);
  expect(get().savedViews[0]!.filters).toEqual(view.filters);
  expect(get().overlayFilters.children).toHaveLength(1);
});

test("BJ-132: a new custom view starts as a list with details open; a tab keeps the board layout", async () => {
  const { get, set } = await import("./store");
  const { navigate, openSavedView } = await import("../features/navigation/app-navigation");
  const { createViewDraft } = await import("../features/views/saved-views");
  const { createSavedView } = await import("../features/views/saved-views");
  const { setDisplay } = await import("../features/views/view-settings");
  navigate({ board: 1 });
  setDisplay(1, { layout: "board" });
  set({ details: false });
  expect(createViewDraft("tab").display.layout).toBe("board");
  const draft = createViewDraft("custom");
  expect(draft.display.layout).toBe("list");
  await withFetch((_url, init) => ({ ...JSON.parse(String(init?.body)), id: "fresh", createdAt: "", updatedAt: "" }), async () => {
    await createSavedView({ ...draft, name: "Fresh" });
  });
  openSavedView("fresh");
  expect(get().details).toBe(true);
  navigate({ board: 1 });
  expect(get().details).toBe(false);
});

test("BJ-142: a custom view remembers its details panel; boards keep their own", async () => {
  const { get, set } = await import("./store");
  const { navigate, openSavedView } = await import("../features/navigation/app-navigation");
  const view = await viewFixture({ id: "details-view" });
  set({ savedViews: [view] });
  navigate({ board: 1 });
  set({ details: false });
  openSavedView(view);
  expect(get().details).toBe(false);
  set({ details: true });
  navigate({ board: 1 });
  expect(get().details).toBe(false);
  openSavedView(view);
  expect(get().details).toBe(true);
  set({ details: false });
  navigate({ board: 1 });
  set({ details: true });
  openSavedView(view);
  expect(get().details).toBe(false);
  navigate({ board: 1 });
  expect(get().details).toBe(true);
});

test("BJ-142: deleting the active view lands on the board's All issues", async () => {
  const { get, set } = await import("./store");
  const { navigate, openSavedView } = await import("../features/navigation/app-navigation");
  const { deleteSavedView } = await import("../features/navigation/app-navigation");
  const { viewSettings } = await import("../features/views/view-settings");
  const view = await viewFixture({ id: "doomed", scope: "active" as const });
  set({ savedViews: [view] });
  navigate({ board: 1, scope: "backlog" });
  openSavedView(view);
  await withFetch(() => ({}), () => deleteSavedView(view.id));
  expect(get().activeViewId).toBeNull();
  expect(get().savedViews).toHaveLength(0);
  expect(viewSettings(1).scope).toBe("all");
  expect(router.history.location.pathname).toBe("/board/1/all");
});

test("BJ-133: Cancel on a duplicate draft returns to the source view", async () => {
  const { get, set } = await import("./store");
  const { openSavedView, beginViewEditor, discardViewEditor } = await import("../features/navigation/app-navigation");
  const { duplicateViewDraft } = await import("../features/views/saved-views");
  const view = await viewFixture();
  set({ savedViews: [view] });
  openSavedView(view);
  beginViewEditor(duplicateViewDraft(view.id));
  expect(get().activeViewId).toBeNull();
  discardViewEditor();
  expect(get().editorDraft).toBeNull();
  expect(get().activeViewId).toBe(view.id);
});

test("BJ-137: the view address is /view/<slug>-<id> and follows a rename", async () => {
  const { set } = await import("./store");
  const { openSavedView } = await import("../features/navigation/app-navigation");
  const { savedViewData } = await import("../features/views/saved-views");
  const view = await viewFixture({ id: "8f1c", name: "My Triage!" });
  set({ savedViews: [view] });
  openSavedView(view);
  expect(router.history.location.pathname).toBe("/view/my-triage-8f1c");
  await withFetch(() => ({ ...view, name: "Bugs only" }), async () => {
    await savedViewData.update(view.id, { name: "Bugs only" });
  });
  expect(router.history.location.pathname).toBe("/view/bugs-only-8f1c");
});

test("view settings: removing a rule on a saved view edits only its overlay", async () => {
  const { get, set } = await import("./store");
  const { navigate, openSavedView } = await import("../features/navigation/app-navigation");
  const { setRule, updateRule } = await import("../features/views/view-settings");
  const { viewSettings, effectiveSettings } = await import("../features/views/view-settings");
  const view = await viewFixture({ id: "overlay-remove" });
  set({ savedViews: [view] });
  navigate({ board: 1 });
  const before = JSON.stringify(get().preferences);
  openSavedView(view);
  setRule(1, { id: "a", field: "labels", op: "is", values: ["urgent"] });
  setRule(1, { id: "b", field: "priority", op: "is", values: ["High"] });
  updateRule(1, "a", null);
  expect(get().overlayFilters.children.map((c) => c.id)).toEqual(["b"]);
  expect(viewSettings(1).filters.children.map((c) => c.id)).toEqual(["b"]);
  expect(effectiveSettings(1).filters.children.map((c) => ("field" in c ? c.field : ""))).toEqual(["status", "priority"]);
  expect(get().savedViews[0]!.filters).toEqual(view.filters);
  expect(JSON.stringify(get().preferences)).toBe(before);
});

test("view settings: clear on a saved view keeps its base filter", async () => {
  const { get, set } = await import("./store");
  const { navigate, openSavedView } = await import("../features/navigation/app-navigation");
  const { clearFilters, setRule } = await import("../features/views/view-settings");
  const { effectiveSettings } = await import("../features/views/view-settings");
  const view = await viewFixture({ id: "overlay-clear" });
  set({ savedViews: [view] });
  navigate({ board: 1 });
  openSavedView(view);
  setRule(1, { id: "a", field: "labels", op: "is", values: ["urgent"] });
  clearFilters(1);
  expect(get().overlayFilters.children).toHaveLength(0);
  expect(get().savedViews[0]!.filters).toEqual(view.filters);
  expect(effectiveSettings(1).filters.children.map((c) => c.id)).toEqual(["saved"]);
});

test("a saved view's own rules are not chips in the page's filter bar", async () => {
  const { get, set } = await import("./store");
  const { openSavedView } = await import("../features/navigation/app-navigation");
  const { effectiveViewSettings } = await import("./store");
  const { filterBarFilters, filterBarChips, setRule } = await import("../features/views/view-settings");
  const view = await viewFixture({ id: "bar" });
  set({ savedViews: [view] });
  openSavedView(view);
  // The list still narrows by the view's rule, the way Linear's view does...
  expect(effectiveViewSettings(get(), 1).filters.children.map((c) => c.id)).toEqual(["saved"]);
  const chips = () => filterBarChips(filterBarFilters(get(), 1)).map((c) => c.id);
  // ...but Linear draws that rule only in the view's editor, under its card: the view at rest has no filter bar.
  expect(chips()).toEqual([]);
  // The bar holds the page's own temporary filter, and only it.
  setRule(1, { id: "temp", field: "labels", op: "is", values: ["qa-list"] });
  expect(chips()).toEqual(["temp"]);
  expect(get().savedViews[0]!.filters).toEqual(view.filters);
});

test("a view's editor bar holds the draft's rules and leaves the saved view alone", async () => {
  const { get, set } = await import("./store");
  const { beginViewEditor, discardViewEditor, openSavedView } = await import("../features/navigation/app-navigation");
  const { editViewDraft } = await import("../features/views/saved-views");
  const { filterBarFilters, filterBarChips, setRule } = await import("../features/views/view-settings");
  const view = await viewFixture({ id: "editor-bar" });
  set({ savedViews: [view] });
  openSavedView(view);
  beginViewEditor(editViewDraft(view.id));
  const chips = () => filterBarChips(filterBarFilters(get(), 1)).map((c) => c.id);
  expect(chips()).toEqual(["saved"]);
  setRule(1, { id: "draft", field: "labels", op: "is", values: ["qa-list"] });
  expect(chips()).toEqual(["saved", "draft"]);
  expect(get().savedViews[0]!.filters).toEqual(view.filters);
  discardViewEditor();
});

test("the toolbar counts the page's temporary filters, not a saved view's rules", async () => {
  const { get, set } = await import("./store");
  const { beginViewEditor, discardViewEditor, openSavedView, setOverlay } = await import(
    "../features/navigation/app-navigation"
  );
  const { editViewDraft } = await import("../features/views/saved-views");
  const { filterBarCount, setRule } = await import("../features/views/view-settings");
  const view = await viewFixture({ id: "count-bar" });
  set({ savedViews: [view] });
  openSavedView(view);
  // Linear's view at rest says "Add filter" though its rule narrows the list.
  expect(filterBarCount(get(), 1)).toBe(0);
  setRule(1, { id: "temp", field: "labels", op: "is", values: ["qa-list"] });
  expect(filterBarCount(get(), 1)).toBe(1);
  setOverlay({ id: "overlay", join: "and", children: [] });
  // The editor's chips are the view's own draft, which its toolbar does not count either.
  beginViewEditor(editViewDraft(view.id));
  expect(filterBarCount(get(), 1)).toBe(0);
  discardViewEditor();
});

test("qa-list-5: a filter menu counts among the saved view's own filters too", async () => {
  const { get, set } = await import("./store");
  const { openSavedView } = await import("../features/navigation/app-navigation");
  const { countSettings, setRule, viewSettings } = await import("../features/views/view-settings");
  const { selectIssues } = await import("@lira/shared/view-model");
  const board: Board = {
    id: 1,
    name: "Counts",
    columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }],
  };
  const issue = (key: string, labels: string[]) => ({
    key, boards: [1], summary: key, status: "todo", labels,
    assignee: null, comments: 0, updated: "", resolved: null,
  });
  const issues = new Map(
    [
      issue("A-1", ["qa-list"]),
      issue("A-2", ["qa-list"]),
      issue("A-3", []),
    ].map((i) => [i.key, i]),
  );
  const view = await viewFixture({
    id: "counts",
    filters: {
      id: "root",
      join: "and",
      children: [{ id: "saved", field: "labels", op: "is", values: ["qa-list"] }],
    },
  });
  set({ boards: [board], issues, savedViews: [view] });
  openSavedView(view);
  setRule(1, { id: "temp", field: "labels", op: "is", values: ["qa-list"] });
  const settings = countSettings(viewSettings(1), view.filters, get().overlayFilters, "temp");
  expect(selectIssues([...issues.values()], board, settings, false, "", "me").map((i) => i.key)).toEqual(["A-1", "A-2"]);
});

test("view settings: an edit in the view editor goes to the draft", async () => {
  const { get, set } = await import("./store");
  const { navigate, beginViewEditor, discardViewEditor } = await import("../features/navigation/app-navigation");
  const { createViewDraft } = await import("../features/views/saved-views");
  const { setRule, setDisplay, clearFilters } = await import("../features/views/view-settings");
  const { viewSettings } = await import("../features/views/view-settings");
  navigate({ board: 1 });
  set({ savedViews: [] });
  const before = JSON.stringify(get().preferences);
  beginViewEditor(createViewDraft("custom", 1));
  setRule(1, { id: "a", field: "labels", op: "is", values: ["urgent"] });
  setDisplay(1, { layout: "board" });
  expect(get().editorDraft!.filters.children.map((c) => c.id)).toEqual(["a"]);
  expect(get().editorDraft!.display.layout).toBe("board");
  expect(viewSettings(1).filters.children.map((c) => c.id)).toEqual(["a"]);
  clearFilters(1);
  expect(get().editorDraft!.filters.children).toHaveLength(0);
  expect(JSON.stringify(get().preferences)).toBe(before);
  discardViewEditor();
});

// Characterization of screen navigation: what each step shows, which address it leaves and which history entries exist.
const navigationFixture = async () => {
  const store = await import("./store");
  const { defaultPreferences } = await import("@lira/shared/view-model");
  const columns = [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }];
  const template = [...store.get().issues.values()][0]!;
  const issues = new Map(store.get().issues);
  for (const [key, board] of [["NAV-1", 1], ["NAV-2", 1], ["NAV-3", 2]] as const)
    issues.set(key, { ...template, key, boards: [board], parent: undefined });
  store.set({
    boards: [{ id: 1, name: "Personal", columns }, { id: 2, name: "Second", columns }],
    issues,
    preferences: { 1: defaultPreferences(), 2: defaultPreferences() },
    savedViews: [],
  });
  await visit("/?board=1");
  session.clear();
  const trace = () => {
    const s = store.get();
    return {
      address: address(),
      entries: at() + "/" + entries(),
      board: s.board,
      view: s.view,
      selected: s.selected,
      panel: s.panel,
      document: s.document,
      inbox: s.inbox,
      mine: s.mine,
      activeViewId: s.activeViewId,
      overlayFilters: s.overlayFilters.children.length,
      draft: s.editorDraft ? `${s.editorDraft.name || "new"}:${s.editorDraft.display.openIn}` : null,
      boardOpenIn: `${s.preferences[1]?.display.openIn}/${s.preferences[2]?.display.openIn}`,
    };
  };
  return {
    ...store,
    ...(await import("../features/views/saved-views")),
    ...(await import("../features/views/saved-views")),
    ...(await import("../features/navigation/app-navigation")),
    trace,
  };
};
const savedView = async (patch: Record<string, unknown>) => {
  const v = await viewFixture(patch);
  return { ...v, display: { ...v.display, ...(patch.display as object) } };
};
const recordRequests = () => {
  const original = globalThis.fetch,
    requests: string[] = [];
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${String(input)} ${init?.body ?? ""}`);
    return String(input).startsWith("/api/views/")
      ? Response.json({ ...JSON.parse(String(init?.body ?? "{}")), id: String(input).split("/").pop() })
      : Response.json({});
  }, original);
  return { requests, restore: () => (globalThis.fetch = original) };
};

test("navigation: back and forward restore each screen without adding entries", async () => {
  const { navigate, openSavedView, set, get, trace } = await navigationFixture();
  const view = await savedView({ id: "nav-view", name: "Nav view", board: 2 });
  set({ savedViews: [view] });
  const steps = [trace()];
  navigate({ selected: "NAV-1", panel: true });
  steps.push(trace());
  navigate({ board: 2, selected: null, panel: false });
  steps.push(trace());
  openSavedView(view);
  steps.push(trace());
  navigate({ inbox: true, selected: null, panel: false });
  steps.push(trace());
  await travel(-1);
  steps.push(trace());
  await travel(-1);
  steps.push(trace());
  await travel(-1);
  steps.push(trace());
  await travel(1);
  steps.push(trace());
  await travel(1);
  steps.push(trace());
  expect(get().activeViewId).toBe(view.id);
  expect(steps).toMatchInlineSnapshot(`
    [
      {
        "activeViewId": null,
        "address": "/board/1/all",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "1/1",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all?issue=NAV-1",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/3",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": "nav-view",
        "address": "/view/nav-view-nav-view",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "4/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/inbox",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "5/5",
        "inbox": true,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": "nav-view",
        "address": "/view/nav-view-nav-view",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "4/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all?issue=NAV-1",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "2/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": "nav-view",
        "address": "/view/nav-view-nav-view",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "4/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
    ]
  `);
});

test("navigation: Back restores an issue page's trail; a reload of its entry starts afresh, as Linear's breadcrumb store", async () => {
  const { navigate, get } = await navigationFixture();
  navigate({ selected: "NAV-1", panel: true });
  navigate({ view: "page" });
  navigate({ selected: "NAV-2", trail: { parent: "NAV-1" } });
  await settle();
  const { key: _key, __TSR_key: _entry, __TSR_index: _index, ...state } = router.history.location.state;
  expect([address(), get().trail, state.trail]).toEqual(["/issue/NAV-2", { path: ["NAV-1"] }, { path: ["NAV-1"] }]);
  navigate({ panel: false });
  expect(get().trail).toBeNull();
  await travel(-1);
  expect([address(), get().trail]).toEqual(["/issue/NAV-2", { path: ["NAV-1"] }]);
  // A reload: the same address and entry state, in an entry this page load never showed. Load starts navigation before the
  // router shows its first address, so "load hasn't finished" can't tell a reload from Back.
  await visit("/?board=1");
  router.history.push("/issue/NAV-2", state);
  await settle();
  expect([address(), get().selected, get().trail]).toEqual(["/issue/NAV-2", "NAV-2", null]);
  navigate({ view: "side", panel: false });
});

test("navigation: issues open beside the board or as a page, and the board remembers the choice", async () => {
  const { navigate, openIssuesIn, ui, trace } = await navigationFixture();
  const steps = [];
  navigate({ selected: "NAV-1", panel: true });
  steps.push(trace());
  openIssuesIn("page");
  steps.push(trace());
  ui.send({ type: "escape" });
  await Promise.resolve();
  steps.push(trace());
  navigate({ selected: "NAV-2", panel: true, document: "doc-1" });
  steps.push(trace());
  navigate({ selected: "NAV-1" });
  steps.push(trace());
  navigate({ board: 2 });
  steps.push(trace());
  openIssuesIn("side");
  steps.push(trace());
  await travel(-1);
  steps.push(trace());
  expect(steps).toMatchInlineSnapshot(`
    [
      {
        "activeViewId": null,
        "address": "/board/1/all?issue=NAV-1",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/issue/NAV-1",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "3/3",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "4/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/issue/NAV-2/document/doc-1",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": "doc-1",
        "draft": null,
        "entries": "5/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-2",
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/issue/NAV-1",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "6/6",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all?issue=NAV-1",
        "board": 2,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "7/7",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all?issue=NAV-1",
        "board": 2,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "7/7",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/issue/NAV-1",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "6/7",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "page",
      },
    ]
  `);
});

test("navigation: a one-off view is never stored as the browser's last way to open issues, which seeds new boards on load", async () => {
  const { navigate, openIssuesIn, get } = await navigationFixture();
  const { savedOpenIn } = await import("./browser-preferences");
  navigate({ selected: "NAV-1", panel: true });
  openIssuesIn("page");
  openIssuesIn("side");
  expect(savedOpenIn()).toBe("side");
  // The Inbox's or Enter's page shows the issue once: not stored.
  navigate({ selected: "NAV-2", view: "page" });
  expect([get().view, get().linkView, savedOpenIn()]).toEqual(["page", true, "side"]);
  navigate({ panel: false });
  // The user's own switch is.
  navigate({ selected: "NAV-1", panel: true });
  openIssuesIn("page");
  expect(savedOpenIn()).toBe("page");
  openIssuesIn("side");
  navigate({ panel: false });
});

test("navigation: a link's view opens that issue once and never becomes the board's preference", async () => {
  const { navigate, ui, trace } = await navigationFixture();
  const steps = [];
  await visit("/?board=1&issue=NAV-1&view=page");
  steps.push(trace());
  navigate({ selected: "NAV-2" });
  steps.push(trace());
  ui.send({ type: "escape" });
  steps.push(trace());
  navigate({ selected: "NAV-1", panel: true });
  steps.push(trace());
  await visit("/?board=2&issue=NAV-3&view=page");
  steps.push(trace());
  navigate({ view: "side" });
  steps.push(trace());
  navigate({ panel: false });
  await Promise.resolve();
  steps.push(trace());
  expect(steps).toMatchInlineSnapshot(`
    [
      {
        "activeViewId": null,
        "address": "/issue/NAV-1",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "1/1",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/issue/NAV-2",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-2",
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/3",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all?issue=NAV-1",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "4/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/issue/NAV-3",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "1/1",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-3",
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all?issue=NAV-3",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-3",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all",
        "board": 2,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/3",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": "NAV-3",
        "view": "side",
      },
    ]
  `);
});

test("navigation: changing how issues open inside a saved view stays unsaved until Save to view", async () => {
  const { navigate, openIssuesIn, openSavedView, set, get, trace } = await navigationFixture();
  const view = await savedView({ id: "open-in", name: "Open in", display: { openIn: "page" } });
  set({ savedViews: [view] });
  const { requests, restore } = recordRequests();
  const steps = [];
  try {
    await visit("/view/open-in-open-in?board=1");
    steps.push(trace());
    await visit("/view/open-in?board=1&issue=NAV-1&view=side");
    steps.push(trace());
    navigate({ panel: false });
    await Promise.resolve();
    steps.push(trace());
    // Opening the issue loads its details; nothing is saved.
    expect(requests.filter((r) => !r.startsWith("GET "))).toEqual([]);
    openSavedView(view);
    navigate({ selected: "NAV-1", panel: true });
    steps.push(trace());
    openIssuesIn("side");
    steps.push(trace());
    await Promise.resolve();
    expect(get().savedViews[0]!.display.openIn).toBe("page");
    expect(get().viewWorkingCopies[view.id]?.display?.openIn).toBe("side");
    openIssuesIn("side");
    steps.push(trace());
    await travel(-1);
    steps.push(trace());
    await Promise.resolve();
    expect(steps).toMatchInlineSnapshot(`
      [
        {
          "activeViewId": "open-in",
          "address": "/view/open-in-open-in",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "1/1",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": false,
          "selected": null,
          "view": "page",
        },
        {
          "activeViewId": "open-in",
          "address": "/view/open-in-open-in?issue=NAV-1",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "1/1",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": true,
          "selected": "NAV-1",
          "view": "side",
        },
        {
          "activeViewId": "open-in",
          "address": "/view/open-in-open-in",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "2/2",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": false,
          "selected": "NAV-1",
          "view": "page",
        },
        {
          "activeViewId": "open-in",
          "address": "/issue/NAV-1",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "3/3",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": true,
          "selected": "NAV-1",
          "view": "page",
        },
        {
          "activeViewId": "open-in",
          "address": "/view/open-in-open-in?issue=NAV-1",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "4/4",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": true,
          "selected": "NAV-1",
          "view": "side",
        },
        {
          "activeViewId": "open-in",
          "address": "/view/open-in-open-in?issue=NAV-1",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "4/4",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": true,
          "selected": "NAV-1",
          "view": "side",
        },
        {
          "activeViewId": "open-in",
          "address": "/issue/NAV-1",
          "board": 1,
          "boardOpenIn": "side/side",
          "document": null,
          "draft": null,
          "entries": "3/4",
          "inbox": false,
          "mine": false,
          "overlayFilters": 0,
          "panel": true,
          "selected": "NAV-1",
          "view": "page",
        },
      ]
    `);
    expect(requests.map((r) => r.replace(/,"(?!openIn)[a-zA-Z]+":(\[[^\]]*\]|"[^"]*"|[^,}]*)/g, ""))).toMatchInlineSnapshot(`
      [
        "GET /api/issues/NAV-1 ",
        "GET /api/issues/NAV-1 ",
      ]
    `);
  } finally {
    restore();
  }
});

test("navigation: switching or leaving a view shows that page's own filter, and the view's comes back with it; closing a menu forgets its target", async () => {
  const { navigate, openSavedView, setOverlay, set, get, ui, trace } = await navigationFixture();
  const first = await savedView({ id: "first", name: "First" }),
    second = await savedView({ id: "second", name: "Second" });
  set({ savedViews: [first, second] });
  const filters = { id: "overlay", join: "and" as const, children: [{ id: "o", field: "labels" as const, op: "is" as const, values: ["urgent"] }] };
  const steps = [];
  openSavedView(first);
  setOverlay(filters);
  steps.push(trace());
  openSavedView(second);
  steps.push(trace());
  await travel(-1);
  steps.push(trace());
  navigate({ board: 1 });
  steps.push(trace());
  openSavedView(first);
  // The view's temporary filter is kept, as Linear keeps each page's (`filter_2_<path>`): setting it again changes nothing.
  expect(get().overlayFilters).toEqual(filters);
  setOverlay(filters);
  navigate({ inbox: true });
  steps.push(trace());
  expect(steps).toMatchInlineSnapshot(`
    [
      {
        "activeViewId": "first",
        "address": "/view/first-first?filter=eyJ2IjoxLCJmaWx0ZXJzIjp7ImlkIjoib3ZlcmxheSIsImpvaW4iOiJhbmQiLCJjaGlsZHJlbiI6W3siaWQiOiJvIiwiZmllbGQiOiJsYWJlbHMiLCJvcCI6ImlzIiwidmFsdWVzIjpbInVyZ2VudCJdfV19fQ",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/3",
        "inbox": false,
        "mine": false,
        "overlayFilters": 1,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": "second",
        "address": "/view/second-second",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "4/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": "first",
        "address": "/view/first-first?filter=eyJ2IjoxLCJmaWx0ZXJzIjp7ImlkIjoib3ZlcmxheSIsImpvaW4iOiJhbmQiLCJjaGlsZHJlbiI6W3siaWQiOiJvIiwiZmllbGQiOiJsYWJlbHMiLCJvcCI6ImlzIiwidmFsdWVzIjpbInVyZ2VudCJdfV19fQ",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "3/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 1,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "4/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/inbox",
        "board": 1,
        "boardOpenIn": "side/side",
        "document": null,
        "draft": null,
        "entries": "6/6",
        "inbox": true,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
    ]
  `);
  ui.send({ type: "overlay.open", overlay: "options", target: "NAV-2", point: { x: 4, y: 5 } });
  expect([get().target, get().issueOptionsPoint]).toEqual(["NAV-2", { x: 4, y: 5 }]);
  ui.send({ type: "overlay.open", overlay: "status" });
  expect(get().target).toBe("NAV-2");
  ui.send({ type: "overlay.close" });
  expect([get().target, get().issueOptionsPoint]).toEqual([null, null]);
});

test("navigation: the view editor keeps its draft in the address across reload, takes display changes, and returns on cancel", async () => {
  const { navigate, openIssuesIn, beginViewEditor, createViewDraft, editViewDraft, discardViewEditor, set, get, trace } = await navigationFixture();
  // The address follows the screen only after the first load (app-navigation `startNavigation`); a test that opens this
  // file alone never ran one, so it starts navigation itself.
  (await import("../features/navigation/app-navigation")).startNavigation();
  const { setDisplay: changeDisplay } = await import("../features/views/view-settings");
  const view = await savedView({ id: "edited", name: "Edited", board: 2 });
  set({ savedViews: [view] });
  const steps = [];
  openIssuesIn("page");
  beginViewEditor(createViewDraft());
  steps.push(trace());
  changeDisplay(1, { layout: "board" });
  steps.push(trace());
  navigate({ selected: "NAV-1", panel: true });
  openIssuesIn("side");
  steps.push(trace());
  navigate({ panel: false });
  await Promise.resolve();
  const saved = session.get(`view-editor:${get().namespace}:/view/new`);
  expect(JSON.parse(saved!).display.layout).toBe("board");
  await visit("/view/new?board=1");
  steps.push(trace());
  expect(get().editorDraft?.display.layout).toBe("board");
  navigate({ board: 2, selected: null, panel: false });
  steps.push(trace());
  await travel(-1);
  steps.push(trace());
  expect(get().editorDraft).not.toBeNull();
  beginViewEditor(editViewDraft(view.id));
  steps.push(trace());
  expect(session.has(`view-editor:${get().namespace}:/view/edited-edited/edit`)).toBe(true);
  discardViewEditor();
  steps.push(trace());
  expect(session.has(`view-editor:${get().namespace}:/view/edited-edited/edit`)).toBe(false);
  beginViewEditor(createViewDraft());
  navigate({ board: 1 });
  steps.push(trace());
  expect(steps).toMatchInlineSnapshot(`
    [
      {
        "activeViewId": null,
        "address": "/view/new",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": "new:page",
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/view/new",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": "new:page",
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "page",
      },
      {
        "activeViewId": null,
        "address": "/view/new?issue=NAV-1",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": "new:side",
        "entries": "4/4",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": true,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/view/new",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": "new:side",
        "entries": "1/1",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": "NAV-1",
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/2/all",
        "board": 2,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/view/new",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": "new:side",
        "entries": "1/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/view/edited-edited/edit",
        "board": 2,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": "Edited:side",
        "entries": "2/2",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": "edited",
        "address": "/view/edited-edited",
        "board": 2,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "3/3",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "side",
      },
      {
        "activeViewId": null,
        "address": "/board/1/all",
        "board": 1,
        "boardOpenIn": "page/side",
        "document": null,
        "draft": null,
        "entries": "5/5",
        "inbox": false,
        "mine": false,
        "overlayFilters": 0,
        "panel": false,
        "selected": null,
        "view": "page",
      },
    ]
  `);
});

test("navigation: My issues pushes once and Back/Forward restore exact destinations across boards", async () => {
  const { navigate, get } = await navigationFixture();
  navigate({ mine: true, selected: null, panel: false });
  expect(address()).toBe("/my-issues");
  expect(entries()).toBe(2);
  navigate({ mine: true, selected: null, panel: false });
  expect(entries()).toBe(2);
  navigate({ board: 2, selected: null, panel: false });
  expect(address()).toBe("/board/2/all");
  await travel(-1);
  expect(address()).toBe("/my-issues");
  expect(get().mine).toBe(true);
  expect(entries()).toBe(3);
  await travel(-1);
  expect(address()).toBe("/board/1/all");
  expect(get().mine).toBe(false);
  await travel(1);
  expect(address()).toBe("/my-issues");
  await travel(1);
  expect(address()).toBe("/board/2/all");
  expect(get().mine).toBe(false);
  navigate({ mine: true });
  navigate({ board: 2 });
  expect(get().mine).toBe(false);
});

test("My issues selects assigned issues across boards and keeps their visible order after restoring", async () => {
  const { navigate, get, set, ME } = await navigationFixture();
  const { visibleOrder } = await import("@lira/shared/view-model");
  const issues = new Map(get().issues);
  for (const key of ["NAV-1", "NAV-3"]) issues.set(key, { ...issues.get(key)!, assignee: ME });
  issues.set("NAV-2", { ...issues.get("NAV-2")!, assignee: null });
  set({ issues });
  navigate({ mine: true, selected: null, panel: false });
  const keys = () => visibleOrder(get(), ME.id).flat().map(i => i.key);
  expect(keys()).toContain("NAV-1");
  expect(keys()).toContain("NAV-3");
  expect(keys()).not.toContain("NAV-2");
  const before = keys();
  expect(visibleOrder(get(), ME.id)).toBe(visibleOrder(get(), ME.id));
  navigate({ board: 2 });
  await travel(-1);
  expect(keys()).toEqual(before);
});

test("#3: a refused description and Keep mine send the description again, never the status or labels Jira already took", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { DESCRIPTION_CONFLICT } = await import("@lira/shared/jira-ops");
  const doc = (text: string) => ({
    type: "doc" as const,
    version: 1 as const,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
  const key = "PH-1",
    sent: any[][] = [],
    realFetch = globalThis.fetch;
  // Jira's copy: what each write leaves there. The first description save meets someone else's text.
  let jira = { key, boards: [1], summary: key, status: "todo", assignee: null, labels: [] as string[], comments: 0, updated: "", resolved: null },
    description = doc("theirs"),
    refuse = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith(`/api/issues/${key}/ops`)) return realFetch(input, init);
    const { ops } = JSON.parse(String(init?.body));
    sent.push(ops);
    const fields = ops.find((op: any) => op.op === "fields")?.fields;
    if (fields?.description && refuse) {
      refuse = false;
      return Response.json(
        { error: DESCRIPTION_CONFLICT, key, created: {}, others: [], issue: jira, full: { key, fields: { description } } },
        { status: 422 },
      );
    }
    for (const op of ops)
      if (op.op === "status") jira = { ...jira, status: op.status };
      else if (op.op === "fields" && op.fields.labelEdits) jira = { ...jira, labels: [...jira.labels, ...op.fields.labelEdits.add] };
      else if (op.op === "fields" && op.fields.labels) jira = { ...jira, labels: op.fields.labels };
    if (fields?.description) description = fields.description;
    return Response.json({ key, created: {}, others: [], issue: jira, full: { key, fields: { description } } });
  }) as typeof fetch;
  const settled = async () => {
    for (let i = 0; i < 100 && get().pendingWrites; i++) await Bun.sleep(10);
  };
  try {
    set({
      writable: true,
      issues: new Map(get().issues).set(key, { ...jira }),
      full: new Map(get().full).set(key, { key, fields: { description: doc("mine") } } as any),
    });
    actions.patch(key, { status: "doing", labels: ["qa"] });
    await settled();
    actions.description(key, doc("mine, edited"));
    await settled();
    expect(get().full.get(key)?.descriptionError).toBe(DESCRIPTION_CONFLICT);
    // Keep mine.
    actions.description(key, doc("mine, edited"));
    await settled();
    const kinds = sent.flat().map((op) => (op.op === "fields" ? Object.keys(op.fields).sort().join("+") : op.op));
    expect(kinds.filter((kind) => kind === "status")).toHaveLength(1);
    expect(kinds.filter((kind) => kind.includes("label"))).toHaveLength(1);
    expect(sent.at(-1)).toEqual([
      {
        op: "fields",
        fields: {
          description: doc("mine, edited"),
          descriptionBase: "theirs",
          descriptionBaseDigest: expect.any(String),
        },
      },
    ]);
    expect(description).toEqual(doc("mine, edited"));
  } finally {
    set({ writable: false });
    globalThis.fetch = realFetch;
  }
});

test("hiding, collapsing or ordering groups inside a saved view stays local until explicitly saved", async () => {
  const { get, set } = await import("./store");
  const { openSavedView, navigate } = await import("../features/navigation/app-navigation");
  const { hideGroup, setGroupOrder, showGroup, toggleCollapsed } = await import("../features/views/view-settings");
  const { effectiveSettings } = await import("../features/views/view-settings");
  const { defaultPreferences } = await import("@lira/shared/view-model");
  const p = defaultPreferences();
  const at = new Date().toISOString();
  const view = {id:"hidden-test",board:1,kind:"tab" as const,name:"Hidden",description:"",icon:"filter",color:"gray",filters:p.filters,display:p.display,hidden:{},collapsed:{},order:{},createdAt:at,updatedAt:at};
  set({preferences:{1:p}, savedViews:[view]});
  const before = JSON.stringify(get().preferences);
  const puts: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const patch = JSON.parse(String(init?.body));
    puts.push(patch);
    return Response.json({ ...get().savedViews.find((v) => v.id === view.id), ...patch });
  }) as typeof fetch;
  const saved = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  try {
    openSavedView(view);
    hideGroup(1, "Todo");
    expect(effectiveSettings(1).hidden).toEqual({ status: ["Todo"] });
    await saved();
    toggleCollapsed(1, ["Done"]);
    await saved();
    expect(puts).toEqual([]);
    expect(get().savedViews[0]).toMatchObject({ hidden: {}, collapsed: {} });
    expect(get().viewWorkingCopies[view.id]).toMatchObject({ hidden: { status: ["Todo"] }, collapsed: { status: ["Done"] } });
    expect(JSON.stringify(get().preferences)).toBe(before);
    // The board's own settings keep nothing hidden; the view keeps its hidden column when opened again.
    navigate({ board: 1 });
    expect(effectiveSettings(1).hidden).toEqual({});
    openSavedView(get().savedViews[0]!);
    expect(effectiveSettings(1).hidden).toEqual({ status: ["Todo"] });
    showGroup(1, "Todo");
    await saved();
    expect(effectiveSettings(1).hidden).toEqual({ status: [] });
    // Group ordering is the view's too, keeping stored groups no longer on screen after the dropped order.
    setGroupOrder(1, ["Done", "Todo"]);
    setGroupOrder(1, ["Todo", "Done", "Doing"]);
    await saved();
    expect(effectiveSettings(1).order).toEqual({ status: ["Todo", "Done", "Doing"] });
    expect(get().savedViews[0]).toMatchObject({ order: {} });
    expect(puts).toEqual([]);
    const { saveOverlayToView } = await import("../features/navigation/app-navigation");
    await saveOverlayToView();
    expect(get().savedViews[0]).toMatchObject({ order: { status: ["Todo", "Done", "Doing"] } });
    expect(puts).toHaveLength(1);
    expect(JSON.stringify(get().preferences)).toBe(before);
  } finally {
    globalThis.fetch = realFetch;
    navigate({ board: 1 });
    set({ savedViews: [] });
  }
});

test("a write reply reports a Jira deletion once, when it removes an issue", async () => {
  const { get, set } = await import("./store");
  const { adoptJira } = await import("./local-edits");
  const board: Board = { id: 1, name: "B", columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }] };
  const issue = { key: "GONE-1", boards: [1], summary: "Gone", status: "todo", assignee: null, labels: [], comments: 0, updated: "", resolved: null };
  set({ boards: [board], issues: new Map([[issue.key, issue]]), full: new Map(), writable: true });
  expect(adoptJira(issue.key, { issue: null }, false)).toBe(issue.key);
  expect(get().issues.has(issue.key)).toBe(false);
  expect(adoptJira(issue.key, { issue: null }, false)).toBeUndefined();
  set({ writable: false });
});

test("deleting a parent locally drops its sub-issue draft and pruneSubIssueDrafts removes orphaned drafts only", async () => {
  const { set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { cancelWrites } = await import("./jira-sync");
  const { pruneSubIssueDrafts, subIssueDraftKey } = await import("../features/issue/sub-issue-draft");
  const board: Board = { id: 1, name: "B", columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }] };
  const live = { key: "LIVE-1", boards: [1], summary: "Live", status: "todo", assignee: null, labels: [], comments: 0, updated: "", resolved: null };
  const doomed = { key: "DEL-1", boards: [1], summary: "Doomed", status: "todo", assignee: null, labels: [], comments: 0, updated: "", resolved: null };
  set({ boards: [board], issues: new Map([[live.key, live], [doomed.key, doomed]]), full: new Map(), writable: true, namespace: "ns-del" });
  const liveDraft = subIssueDraftKey("ns-del", live.key);
  const doomedDraft = subIssueDraftKey("ns-del", doomed.key);
  const orphanDraft = subIssueDraftKey("ns-del", "GONE-99");
  localStorage.setItem(liveDraft, JSON.stringify({ title: "Keep" }));
  localStorage.setItem(doomedDraft, JSON.stringify({ title: "Drop on remove" }));
  localStorage.setItem(orphanDraft, JSON.stringify({ title: "Drop on load" }));

  actions.remove(doomed.key, true);
  cancelWrites(doomed.key);
  expect(localStorage.getItem(doomedDraft)).toBeNull();
  expect(localStorage.getItem(liveDraft)).not.toBeNull();

  pruneSubIssueDrafts("ns-del", new Map([[live.key, live]]));
  expect(localStorage.getItem(orphanDraft)).toBeNull();
  expect(localStorage.getItem(liveDraft)).not.toBeNull();

  localStorage.removeItem(liveDraft);
  set({ writable: false, namespace: "" });
});

test("R3-relations-D8: removing a Jira link resource leaves no bare-URL row while Jira deletes it", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { issueResources } = await import("@lira/shared/issue-resource");
  const key = actions.create("Linked page")!,
    url = "https://example.test/spec";
  set({
    issues: new Map(get().issues).set(key, {
      ...get().issues.get(key)!,
      links: [url],
      resources: [{ id: "spec", kind: "link", title: "Spec", url, updated: "2000-01-01T00:00:00Z" }],
    }),
  });
  actions.removeResource(key, "spec");
  expect(issueResources(get().issues.get(key)!).map((r) => r.url)).toEqual([]);
});

/** A board with a started (In Progress) column, the automations set to `automations`, and a clean-up for the stored preference. */
async function autoAssignSetup(automations: object) {
  const { get, set, ME } = await import("./store");
  const { automationsKey } = await import("./browser-preferences");
  const { navigate, ui } = await import("../features/navigation/app-navigation");
  Object.assign(ME, { id: "me", name: "Me" });
  const board: Board = {
    id: 1,
    name: "Personal",
    columns: [
      { name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] },
      { name: "Doing", statuses: [{ id: "doing", name: "In Progress", category: "indeterminate" }] },
      { name: "Done", statuses: [{ id: "done", name: "Done", category: "done" }] },
    ],
  };
  set({ boards: [board], issues: new Map(), full: new Map() });
  navigate({ board: 1 });
  localStorage.setItem(automationsKey(), JSON.stringify(automations));
  return {
    assignee: (key: string) => get().issues.get(key)?.assignee ?? null,
    done: () => {
      localStorage.removeItem(automationsKey());
      ui.send({ type: "overlay.close" });
    },
  };
}

test("C16: both automations are off by default: nothing is assigned on create or start", async () => {
  const { actions } = await import("./issue-actions");
  const t = await autoAssignSetup({});
  try {
    const plain = actions.create("Plain")!;
    expect(t.assignee(plain)).toBeNull();
    actions.status(plain, "doing");
    expect(t.assignee(plain)).toBeNull();
  } finally {
    t.done();
  }
});

test("C16: Auto-assign to self assigns a new issue to you unless No assignee or a person was chosen, composer included", async () => {
  const { get } = await import("./store");
  const { actions, beginCreate } = await import("./issue-actions");
  const t = await autoAssignSetup({ autoAssignToSelf: true });
  try {
    expect(t.assignee(actions.create("Mine")!)).toMatchObject({ id: "me" });
    expect(t.assignee(actions.create("Nobody", { assignee: null })!)).toBeNull();
    expect(t.assignee(actions.create("Ann's", { assignee: { id: "ann", name: "Ann" } })!)).toMatchObject({ id: "ann" });
    // The composer opens with you in its assignee chip; a draft that says "No assignee" keeps it.
    beginCreate();
    expect(get().draft.assignee).toMatchObject({ id: "me" });
    beginCreate({ assignee: null });
    expect(get().draft.assignee).toBeNull();
    // It never assigns on a move.
    const todo = actions.create("Todo", { assignee: null })!;
    actions.status(todo, "doing");
    expect(t.assignee(todo)).toBeNull();
  } finally {
    t.done();
  }
});

test("C16: On move to started status assigns an unassigned issue to you, in the same undo step as the move", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const t = await autoAssignSetup({ assignToSelfWhenStarted: true });
  try {
    expect(t.assignee(actions.create("Not on create")!)).toBeNull();
    const started = actions.create("Start me")!;
    // Not started (to do, done) assigns no one.
    actions.status(started, "done");
    expect(t.assignee(started)).toBeNull();
    actions.status(started, "todo");
    actions.status(started, "doing");
    expect(get().issues.get(started)).toMatchObject({ status: "doing", assignee: { id: "me" } });
    undoEdit();
    expect(get().issues.get(started)).toMatchObject({ status: "todo", assignee: null });
    // An assigned issue keeps its assignee.
    const anns = actions.create("Ann's", { assignee: { id: "ann", name: "Ann" } })!;
    actions.status(anns, "doing");
    expect(t.assignee(anns)).toMatchObject({ id: "ann" });
  } finally {
    t.done();
  }
});

test("C16: a drag into a started column assigns you, unless the same drop picks No assignee", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const t = await autoAssignSetup({ assignToSelfWhenStarted: true });
  try {
    const dragged = actions.create("Dragged")!;
    actions.drop(dragged, 1, [{ by: "status", id: "Doing" }]);
    expect(t.assignee(dragged)).toMatchObject({ id: "me" });
    for (const groups of [
      [{ by: "status", id: "Doing" }, { by: "assignee", id: "$none" }],
      [{ by: "assignee", id: "$none" }, { by: "status", id: "Doing" }],
    ] as const) {
      const key = actions.create("Dragged to nobody")!;
      actions.drop(key, 1, [...groups]);
      expect(get().issues.get(key)).toMatchObject({ status: "doing", assignee: null });
    }
  } finally {
    t.done();
  }
});

test("Branch copy automation moves an unstarted issue to started, composes with assignToSelfWhenStarted in one undo step, and honors Alt bypass", async () => {
  const { get } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const { copyIssue } = await import("../features/issue/issue-copy");
  const written: string[] = [];
  const previousClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void written.push(text) },
  });
  const t = await autoAssignSetup({ startIssueOnGitBranchCopy: true, assignToSelfWhenStarted: true });
  try {
    const key = actions.create("Branch automation issue")!;
    const issue = get().issues.get(key)!;
    // Alt/Option bypass copies branch name without changing status or assignee.
    await copyIssue("git branch name", issue, "http://localhost/issue/" + key, { bypassSideEffects: true });
    expect(written.at(-1)).toContain(key.toLowerCase());
    expect(get().issues.get(key)).toMatchObject({ status: "todo", assignee: null });

    // Normal branch copy starts work and assigns to self in one undoable edit.
    await copyIssue("git branch name", get().issues.get(key)!);
    expect(get().issues.get(key)).toMatchObject({ status: "doing", assignee: { id: "me" } });
    undoEdit();
    expect(get().issues.get(key)).toMatchObject({ status: "todo", assignee: null });

    // Already done issues are untouched.
    actions.status(key, "done");
    await copyIssue("git branch name", get().issues.get(key)!);
    expect(get().issues.get(key)).toMatchObject({ status: "done", assignee: null });
  } finally {
    t.done();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: previousClipboard });
  }
});

test("BJ-232: every way of making a sub-issue starts from the parent's sub-issue defaults (status by the parent's state type, its priority)", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  const { newSubIssueDraft } = await import("../features/issue/sub-issue-draft");
  const board: Board = {
    id: 23,
    name: "Sub-issue defaults",
    columns: [
      { name: "Backlog", statuses: [{ id: "bl", name: "Backlog", category: "new" }] },
      { name: "Todo", statuses: [{ id: "td", name: "To Do", category: "new" }] },
      { name: "Doing", statuses: [{ id: "dg", name: "In Progress", category: "indeterminate" }] },
    ],
  };
  set({ boards: [...get().boards, board] });
  navigate({ board: 23 });
  // The composer's pending sub-issues: made with the new parent, under its status and priority.
  const parent = actions.create("Parent in progress", { board: 23, status: "dg", priority: "High", subIssues: ["Pending child"] }, true)!;
  const child = [...get().issues.values()].find((i) => i.summary === "Pending child")!;
  expect(child).toMatchObject({ parent, status: "td", priority: "High" });
  // ⌘⇧O's composer and New sub-issue from comment open with the same draft.
  set({ issues: new Map(get().issues).set(parent, { ...get().issues.get(parent)!, status: "bl" }) });
  expect(newSubIssueDraft(get().issues.get(parent)!)).toMatchObject({ parent, status: "bl", priority: "High" });
});

test("Ship should-fix: with Jira writes, Issue created shows once Jira has created the issue, never beside a refused create", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { navigate, ui } = await import("../features/navigation/app-navigation");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const jira = await fakeJiraWrites(async (key, body) => {
    if (body.ops[0]?.fields?.summary === "Refused here") return { error: "Issue type is required.", issue: undefined };
    await gate;
    return { key: "MADE-8", created: { [key]: "MADE-8" }, issue: { ...get().issues.get(key)!, key: "MADE-8" } };
  });
  try {
    set({ writable: true });
    navigate({ board: 1 });
    const before = latestNotification();
    actions.create("Confirmed by Jira");
    await Bun.sleep(5);
    expect(latestNotification()).toBe(before);
    release();
    await jira.settled();
    expect(latestNotification()).toEqual({ text: "Issue created", key: "MADE-8" });
    const refused = actions.create("Refused here")!;
    await jira.settled();
    expect(latestNotification()?.text).toBe("Jira did not save the change to " + jira.sent.at(-1)!.key);
    const created = toasts.all().flatMap((t) => {
      const notice = (t.content as { props?: { notice?: { text: string; key?: string } } }).props?.notice;
      return notice?.text === "Issue created" ? [notice.key] : [];
    });
    expect(created).toContain("MADE-8");
    expect(created).not.toContain(refused);
  } finally {
    // The refused create reopened the composer with what was typed.
    ui.send({ type: "overlay.close" });
    set({ writable: false, writeError: null });
    jira.restore();
  }
});

test("Ship should-fix: an empty board creates in its own Jira project, with that project's default type", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  const board: Board = {
    id: 94,
    name: "Empty",
    columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }],
    project: { key: "EMP", name: "Empty project" },
  };
  const options = get().options;
  set({ boards: [...get().boards, board], options: { ...options, types: { ...options.types, EMP: [{ name: "Story", hierarchyLevel: 0 }, { name: "Epic", hierarchyLevel: 1 }] } } });
  try {
    navigate({ board: 94 });
    const key = actions.create("First on an empty board")!;
    expect(key).toMatch(/^EMP-NEW\d+$/);
    expect(get().issues.get(key)).toMatchObject({ project: { key: "EMP", name: "Empty project" }, type: "Story" });
  } finally {
    set({ options });
  }
});

test("BJ-348: an inline sub-issue shows the type Jira creates (a standard issue's sub-task type, Task under an epic), not Task until Jira answers", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { navigate } = await import("../features/navigation/app-navigation");
  const { newSubIssueDraft } = await import("../features/issue/sub-issue-draft");
  const board: Board = {
    id: 95,
    name: "Typed",
    columns: [{ name: "Todo", statuses: [{ id: "todo", name: "Todo", category: "new" }] }],
    project: { key: "TYP", name: "Typed project" },
  };
  const options = get().options;
  set({
    boards: [...get().boards, board],
    options: {
      ...options,
      types: {
        ...options.types,
        TYP: [
          { name: "Story", hierarchyLevel: 0 },
          { name: "Task", hierarchyLevel: 0 },
          { name: "Epic", hierarchyLevel: 1 },
          { name: "Sub-task", hierarchyLevel: -1 },
        ],
      },
    },
  });
  try {
    navigate({ board: 95 });
    const story = actions.create("Standard parent", { type: "Story" })!,
      epic = actions.create("Epic parent", { type: "Epic" })!;
    // Jira's hierarchy binds only a writable site; the create itself stays local here.
    set({ writable: true });
    const draft = newSubIssueDraft(get().issues.get(story)!);
    expect(newSubIssueDraft(get().issues.get(epic)!).type).toBe("Task");
    set({ writable: false });
    // The inline composer's create: newSubIssueDraft's properties, nothing else.
    const child = actions.create("Inline child", draft, true)!;
    expect(get().issues.get(child)).toMatchObject({ parent: story, type: "Sub-task" });
  } finally {
    set({ options, writable: false });
  }
});

test("BJ-352: a refused write whose answer lacks Jira's copy leaves nothing to send again, and rolls back once a copy lands", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { savedChanges, hasLocalJiraChanges } = await import("./local-edits");
  let readable = false;
  // The write is refused and the server's read of Jira's copy fails; the tab's read again fails too, until `readable`.
  const jira = await fakeJiraWrites((key, body) =>
    body.ops.length
      ? { error: "Priority is locked.", issue: undefined, unsettled: [key] }
      : readable
        ? { issue: writableIssue(key) }
        : { error: "Jira didn't answer.", issue: undefined },
  );
  const owned = (key: string) => savedChanges().filter((c) => c.key === key).flatMap((c) => c.issueFields);
  try {
    set({ writable: true, issues: new Map(get().issues).set("RB-7", writableIssue("RB-7")).set("RB-8", writableIssue("RB-8")) });
    actions.patch("RB-7", { priority: "High" });
    await jira.settled();
    await Bun.sleep(20);
    // Nothing of the refused edit is the tab's to send any more: a reload replays only fields still owned here.
    expect(owned("RB-7")).not.toContain("priority");
    expect(hasLocalJiraChanges("RB-7")).toBe(false);
    expect(get().writeError).toEqual({ key: "RB-7", text: "Priority is locked." });
    expect(jira.sent.filter((s) => s.key === "RB-7" && s.ops.length)).toHaveLength(1);
    // With the copy readable, the tab's read again rolls the refused value back, as an answer carrying it would have.
    readable = true;
    actions.patch("RB-8", { priority: "High" });
    await jira.settled();
    await Bun.sleep(20);
    expect(get().issues.get("RB-8")?.priority).toBe("Low");
    expect(owned("RB-8")).not.toContain("priority");
  } finally {
    set({ writable: false, writeError: null });
    jira.restore();
  }
});

test("BJ-352: an edit made after a refusal without Jira's copy is never rolled back as refused by the copy read meanwhile", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  let openRead!: () => void, openWrite!: () => void;
  const readGate = new Promise<void>((resolve) => (openRead = resolve)),
    writeGate = new Promise<void>((resolve) => (openWrite = resolve));
  let writes = 0;
  // Write 1 is refused without a copy; the tab's read again waits on `readGate`; write 2 (the new edit) waits on `writeGate`.
  const jira = await fakeJiraWrites(async (key, body) => {
    if (!body.ops.length) return readGate.then(() => ({ issue: writableIssue(key) }));
    if (++writes === 1) return { error: "Priority is locked.", issue: undefined, unsettled: [key] };
    await writeGate;
    return { issue: writableIssue(key, { priority: "Medium" }) };
  });
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5);
  };
  try {
    set({ writable: true, issues: new Map(get().issues).set("RB-9", writableIssue("RB-9")) });
    actions.patch("RB-9", { priority: "High" });
    await until(() => jira.sent.some((s) => s.key === "RB-9" && !s.ops.length));
    actions.patch("RB-9", { priority: "Medium" });
    await until(() => writes === 2);
    // Jira's copy, read for the refused write, lands while the new edit's write is still out: the new edit stays.
    openRead();
    await Bun.sleep(30);
    expect(get().issues.get("RB-9")?.priority).toBe("Medium");
    openWrite();
    await jira.settled();
    expect(get().issues.get("RB-9")?.priority).toBe("Medium");
  } finally {
    set({ writable: false, writeError: null });
    jira.restore();
  }
});

test("BJ-354: an issue opened by key that no board holds opens here once the mirror keeps it; Jira's 404 is not found, a failed read is an error", async () => {
  const { get } = await import("./store");
  const { openIssueByKey, linkedIssueKey } = await import("../features/navigation/app-navigation");
  const { routeNotFound } = await import("../routes/tree");
  const realFetch = globalThis.fetch,
    asked: string[] = [];
  let kept = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url === "/api/issues/OFF-9") {
      kept = true;
      return Response.json({ key: "OFF-9", fields: { comment: { comments: [], total: 0 } } });
    }
    if (url === "/api/issues/GONE-1") return Response.json({ error: "not found" }, { status: 404 });
    if (url === "/api/issues/DOWN-1") return Response.json({ error: "Could not read" }, { status: 503 });
    if (url === "/api/properties")
      return Response.json({
        entries: kept ? { "OFF-9": { ...writableIssue("OFF-9"), boards: [] } } : {},
        progress: { total: 0, pending: 0, completed: 0, errors: 0 },
      });
    return Response.json({});
  }) as typeof fetch;
  try {
    await visit(`/board/${get().boards[0]!.id}/all`);
    expect(get().issues.has("OFF-9")).toBe(false);
    // A relation pill, a crumb, a link in Jira content: each opens by key, and the route keeps the issue first.
    expect(linkedIssueKey(`${get().site}/browse/OFF-9`)).toBe("OFF-9");
    openIssueByKey("OFF-9");
    // Kept first: the screen never selects an issue the tab doesn't have.
    expect(get().selected).not.toBe("OFF-9");
    await settle();
    expect(asked).toContain("/api/issues/OFF-9");
    expect([get().selected, get().panel]).toEqual(["OFF-9", true]);
    expect(address()).toContain("OFF-9");
    // Jira has no such issue, or hides it from this account: not found.
    openIssueByKey("GONE-1");
    await settle();
    expect(routeNotFound(router.state.matches)).toBe(true);
    // Jira couldn't be reached: the route's error (with Try again), never "not found".
    openIssueByKey("DOWN-1");
    await settle();
    expect(routeNotFound(router.state.matches)).toBe(false);
    expect(router.state.matches.some((m) => m.status === "error")).toBe(true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a property delta preserves local edits and untouched issues and rejects a late response", async () => {
  const { applyPropertyPoll } = await import("./server-data");
  const { get, set } = await import("./store");
  const { forgetIssue, markCreated, patchIssue } = await import("./local-edits");
  const before = get();
  const edited = writableIssue("DELTA-1");
  const untouched = writableIssue("DELTA-2");
  const deleted = writableIssue("DELTA-3");
  const held = writableIssue("DELTA-4");
  const sync = { errors: [], syncing: [] };
  const progress = { total: 2, pending: 0, completed: 2, errors: 0 };
  try {
    set({ issues: new Map([edited, untouched, deleted, held].map((issue) => [issue.key, issue])), writable: true, mirrorRevision: 10, propertySync: progress });
    patchIssue(edited.key, { priority: "High" });
    markCreated(held.key);
    applyPropertyPoll({
      kind: "delta", revision: 12, progress, sync, removed: [deleted.key, held.key],
      entries: { [edited.key]: { ...edited, summary: "From Jira", priority: "Low" } },
    });
    expect(get().mirrorRevision).toBe(12);
    expect(get().issues.get(edited.key)).toMatchObject({ summary: "From Jira", priority: "High" });
    expect(get().issues.get(untouched.key)).toBe(untouched);
    expect(get().issues.get(held.key)).toBe(held);
    expect(get().issues.has(deleted.key)).toBe(false);

    const accepted = get();
    applyPropertyPoll({ kind: "unchanged", revision: 12, progress, sync });
    applyPropertyPoll({
      kind: "snapshot", revision: 11, progress, sync: { errors: ["Outdated"], syncing: [] },
      entries: { [deleted.key]: deleted },
    });
    expect(get()).toBe(accepted);
  } finally {
    forgetIssue(edited.key);
    forgetIssue(held.key);
    const { issues, writable, mirrorRevision, propertySync, syncProblem, firstSync, syncingBoards } = before;
    set({ issues, writable, mirrorRevision, propertySync, syncProblem, firstSync, syncingBoards });
  }
});

test("qa-board-1: a board-list refresh never moves the tab's cursor past an issue it did not get", async () => {
  const { get, set } = await import("./store");
  const { applyMirrorUpdate, applyPropertyPoll } = await import("./server-data");
  const whole = get();
  const board: Board = {
    id: 2,
    name: "KAN board",
    columns: [{ name: "To Do", statuses: [{ id: "todo", name: "To Do", category: "new" }] }],
  };
  // Another person's new issue, on the board this tab already knows, and a sprint that changed on the same board.
  const fresh = { ...writableIssue("FRESH-9"), boards: [board.id] };
  const progress = { total: 1, pending: 0, completed: 1, errors: 0 };
  const sync = { errors: [] as string[], syncing: [] };
  const sprint = { id: 99, originBoardId: board.id, name: "A sprint", state: "closed" as const };
  try {
    set({ boards: [{ ...board, sprints: [] }], issues: new Map(), mirrorRevision: 10 });
    // The board list changed (a sprint closed), so the tab reads the whole mirror at revision 12.
    applyMirrorUpdate({ source: "boards", boards: [{ ...board, sprints: [sprint] }], issues: [fresh], revision: 12 });
    // That read adds only what a board the tab lacked holds, so the card is still missing.
    expect(get().issues.has("FRESH-9")).toBe(false);
    // The next property poll sends what the tab's cursor has not passed: the card appears, with no reload.
    applyPropertyPoll(
      get().mirrorRevision < 12
        ? { kind: "delta", revision: 12, entries: { "FRESH-9": fresh }, removed: [], progress, sync }
        : { kind: "unchanged", revision: 12, progress, sync },
    );
    expect(get().issues.has("FRESH-9")).toBe(true);
  } finally {
    const { boards, issues, mirrorRevision, preferences } = whole;
    set({ boards, issues, mirrorRevision, preferences });
  }
});

test("v-sync-R1: a board-list refresh leaves the cursor before a row it kept its own copy of", async () => {
  const { get, set } = await import("./store");
  const { applyMirrorUpdate, applyPropertyPoll } = await import("./server-data");
  const whole = get();
  const board: Board = {
    id: 3,
    name: "KAN board",
    columns: [{ name: "To Do", statuses: [{ id: "todo", name: "To Do", category: "new" }] }],
  };
  // Another person renamed a card on the board this tab already knows, while the tab was hidden and its stream's frames
  // went to a leader that could not reach it: the tab's row is still the old title at revision 5.
  const before = { ...writableIssue("KAN-433"), boards: [board.id], summary: "Old title" };
  const renamed = { ...before, summary: "New title", updated: "2026-12-11T08:05:32.000Z" };
  const progress = { total: 1, pending: 0, completed: 1, errors: 0 };
  const sync = { errors: [] as string[], syncing: [] };
  try {
    set({ boards: [{ ...board, sprints: [] }], issues: new Map([[before.key, before]]), mirrorRevision: 5 });
    // A sprint's catalog changed, so the tab reads the board list and the whole mirror at revision 9.
    applyMirrorUpdate({ source: "boards", boards: [{ ...board, sprints: [] }], issues: [renamed], revision: 9 });
    // That read adds only what a board the tab lacked holds: the card it already shows keeps its own copy.
    expect(get().issues.get(before.key)?.summary).toBe("Old title");
    // The next property poll sends every change after the tab's cursor. The title must arrive without a reload.
    applyPropertyPoll(
      get().mirrorRevision < 9
        ? { kind: "delta", revision: 9, entries: { [before.key]: renamed }, removed: [], progress, sync }
        : { kind: "unchanged", revision: 9, progress, sync },
    );
    expect(get().issues.get(before.key)?.summary).toBe("New title");
  } finally {
    const { boards, issues, mirrorRevision, preferences } = whole;
    set({ boards, issues, mirrorRevision, preferences });
  }
});

test("qa-planning-4: the Sprints catalog takes the app's own Complete sprint, with no push needed", async () => {
  const { get, set } = await import("./store");
  const { queueSprintWrite } = await import("./browser-outbox");
  // The app's boot wires the outbox's answers to the mirror; a tab that sent a write has it.
  await import("./jira-sync");
  const whole = get();
  const board: Board = {
    id: 34,
    name: "SPR board",
    columns: [{ name: "To Do", statuses: [{ id: "todo", name: "To Do", category: "new" }] }],
  };
  const sprint = { id: 7, originBoardId: board.id, name: "Sprint to close", state: "active" as const };
  const closed = { ...sprint, state: "closed" as const };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/boards/${board.id}/sprints`) return Response.json({ key: `sprint-board-${board.id}`, created: {}, others: [] });
    if (url === "/api/boards") return Response.json([{ ...board, sprints: [closed] }]);
    if (url === "/api/issues") return Response.json([]);
    return Response.json({});
  }) as typeof fetch;
  const settled = async () => {
    for (let i = 0; i < 200 && get().pendingWrites; i++) await Bun.sleep(5);
  };
  try {
    set({ boards: [{ ...board, sprints: [sprint] }], writable: true });
    queueSprintWrite(board.id, { action: "complete", id: 7, destination: { kind: "backlog" } });
    await settled();
    expect(get().boards[0]?.sprints?.[0]?.state).toBe("closed");
  } finally {
    globalThis.fetch = realFetch;
    const { boards, writable } = whole;
    set({ boards, writable });
  }
});

test("qa-planning-4: a boards read that cannot read the issue list still updates the Sprint's catalog", async () => {
  const { get, set } = await import("./store");
  const { refreshBoards } = await import("./server-data");
  const whole = get();
  const board: Board = {
    id: 34,
    name: "SPR board",
    columns: [{ name: "To Do", statuses: [{ id: "todo", name: "To Do", category: "new" }] }],
  };
  const sprint = { id: 7, originBoardId: board.id, name: "Sprint to close", state: "active" as const };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/boards") return Response.json([{ ...board, sprints: [{ ...sprint, state: "closed" }] }]);
    if (url === "/api/issues") return Response.json({ error: "Could not read the mirror." }, { status: 503 });
    return Response.json({});
  }) as typeof fetch;
  try {
    set({ boards: [{ ...board, sprints: [sprint] }] });
    await refreshBoards().catch(() => {});
    expect(get().boards[0]?.sprints?.[0]?.state).toBe("closed");
  } finally {
    globalThis.fetch = realFetch;
    set({ boards: whole.boards });
  }
});

test("a full issue read overtaken by an SSE update cannot restore the old description", async () => {
  const { applySseDelta, loadFull } = await import("./server-data");
  const { forgetIssue, resetLocalEdits } = await import("./local-edits");
  const { get, set } = await import("./store");
  const { issues, full, mirrorRevision, propertySync, fullErrors } = get();
  const issue = { ...writableIssue("SSE-FULL-1"), updated: "2026-01-01T00:00:00.000Z" };
  const updated = "2026-01-02T00:00:00.000Z";
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalFetch = globalThis.fetch;
  let reads = 0;
  try {
    resetLocalEdits();
    set({ issues: new Map([[issue.key, issue]]), mirrorRevision: 1 });
    globalThis.fetch = Object.assign(async () => {
      if (++reads === 1) {
        started.resolve();
        await release.promise;
        return Response.json({ key: issue.key, fields: { updated: issue.updated, description: "Old description" } });
      }
      return Response.json({ key: issue.key, fields: { updated, description: "Live description" } });
    }, originalFetch);
    const pending = loadFull(issue.key);
    await started.promise;
    const applied = applySseDelta({
      kind: "delta", prevRevision: 1, revision: 2, progress: propertySync,
      sync: { errors: [], syncing: [] }, removed: [],
      entries: { [issue.key]: { ...issue, updated, description: "Live description" } },
    });
    release.resolve();
    await pending;
    expect(applied).toBe("applied");
    expect(reads).toBe(2);
    expect(get().issues.get(issue.key)?.description).toBe("Live description");
    expect(get().full.get(issue.key)?.fields.description).toBe("Live description");
  } finally {
    globalThis.fetch = originalFetch;
    forgetIssue(issue.key);
    set({ issues, full, mirrorRevision, propertySync, fullErrors });
  }
});

test("late boot search text hydrates only issues whose live properties have not arrived", async () => {
  const { applyPropertyPoll } = await import("./server-data");
  const { forgetIssue, mergeBootSearchText } = await import("./local-edits");
  const { get, set } = await import("./store");
  const { issues, mirrorRevision, propertySync, searchTextStatus } = get();
  const current = writableIssue("SEARCH-1");
  const bootOnly = writableIssue("SEARCH-2");
  try {
    set({ issues: new Map([[current.key, current], [bootOnly.key, bootOnly]]), mirrorRevision: 1 });
    applyPropertyPoll({
      kind: "delta", revision: 2, progress: propertySync, sync: { errors: [], syncing: [] }, removed: [],
      entries: { [current.key]: { ...current, description: undefined, commentText: "Current Jira comment" } },
    });
    mergeBootSearchText(new Map([
      [current.key, ["Cleared description", "Outdated comment"]],
      [bootOnly.key, ["Boot description", "Boot comment"]],
    ]));
    expect(get().issues.get(current.key)).toMatchObject({ description: undefined, commentText: "Current Jira comment" });
    expect(get().issues.get(bootOnly.key)).toMatchObject({ description: "Boot description", commentText: "Boot comment" });
    expect(get().searchTextStatus).toBe("ready");
  } finally {
    forgetIssue(current.key);
    set({ issues, mirrorRevision, propertySync, searchTextStatus });
  }
});

test("a property row without a description carries no search text, so it neither clears nor blocks the deferred text", async () => {
  const { applyPropertyPoll } = await import("./server-data");
  const { forgetIssue, mergeBootSearchText } = await import("./local-edits");
  const { get, set } = await import("./store");
  const { issues, mirrorRevision, propertySync, searchTextStatus } = get();
  const issue = writableIssue("SEARCH-3");
  expect("description" in issue || "commentText" in issue).toBe(false);
  const poll = (revision: number) =>
    applyPropertyPoll({
      kind: "delta", revision, progress: propertySync, sync: { errors: [], syncing: [] }, removed: [],
      entries: { [issue.key]: { ...issue, summary: `Renamed ${revision}` } },
    });
  try {
    set({ issues: new Map([[issue.key, issue]]), mirrorRevision: 1 });
    poll(2);
    mergeBootSearchText(new Map([[issue.key, ["Deferred description", "Deferred comment"]]]));
    poll(3);
    expect(get().issues.get(issue.key)).toMatchObject({
      summary: "Renamed 3",
      description: "Deferred description",
      commentText: "Deferred comment",
    });
  } finally {
    forgetIssue(issue.key);
    set({ issues, mirrorRevision, propertySync, searchTextStatus });
  }
});

test("SSE delta applies contiguous updates directly, flags gaps, and disables steady-state timer while connected", async () => {
  const { applyPropertyPoll, applySseDelta, pollDelay } = await import("./server-data");
  const { get, set } = await import("./store");
  const before = get();
  const issue = writableIssue("SSE-1");
  const sync = { errors: [], syncing: [] };
  const progress = { total: 1, pending: 0, completed: 1, errors: 0 };
  try {
    expect(pollDelay(false, 0, true)).toBe(false);
    expect(pollDelay(false, 2, true)).toBe(3000);
    expect(pollDelay(false, 0, false)).toBe(30000);
    expect(pollDelay(true, 0, true)).toBe(10000);

    set({ issues: new Map([[issue.key, issue]]), mirrorRevision: 0, propertySync: progress });
    applyPropertyPoll({ kind: "snapshot", revision: 20, progress, sync, entries: { [issue.key]: issue } });
    expect(
      applySseDelta({
        kind: "delta",
        prevRevision: 20,
        revision: 21,
        progress,
        sync,
        removed: [],
        entries: { [issue.key]: { ...issue, summary: "Pushed via SSE" } },
      }),
    ).toBe("applied");
    expect(get().mirrorRevision).toBe(21);
    expect(get().issues.get(issue.key)?.summary).toBe("Pushed via SSE");

    expect(
      applySseDelta({
        kind: "delta",
        prevRevision: 23,
        revision: 24,
        progress,
        sync,
        removed: [],
        entries: {},
      }),
    ).toBe("gap");

    expect(
      applySseDelta({
        kind: "unchanged",
        prevRevision: 19,
        revision: 20,
        progress,
        sync,
      }),
    ).toBe("stale");
  } finally {
    const { issues, mirrorRevision, propertySync, syncProblem, firstSync, syncingBoards } = before;
    set({ issues, mirrorRevision, propertySync, syncProblem, firstSync, syncingBoards });
  }
});

test("boot batches fill missing issues without reverting saved edits or resurrecting deletions", async () => {
  const { get, set } = await import("./store");
  const { adoptJira, forgetIssue, installChanges, mergeBootRemainder } = await import("./local-edits");
  const before = get().issues;
  const edited = writableIssue("BOOT-EDIT");
  const deleted = writableIssue("BOOT-DELETED");
  const confirmed = writableIssue("BOOT-CONFIRMED");
  const remaining = writableIssue("BOOT-REMAINING");
  const remote = new Map([edited, deleted, confirmed].map((issue) => [issue.key, issue]));
  const local = new Map(remote);
  try {
    installChanges([
      { key: edited.key, issue: { ...edited, priority: "High" }, issueFields: ["priority"], fullFields: [], created: false },
      { key: deleted.key, issue: null, issueFields: [], fullFields: [], created: false },
    ], local, new Map(), remote, true);
    set({ issues: local });
    adoptJira(confirmed.key, { issue: null, created: {}, others: [] }, false);
    const filled = mergeBootRemainder([edited, deleted, confirmed, remaining]);
    expect(filled.get(edited.key)?.priority).toBe("High");
    expect(filled.has(deleted.key)).toBe(false);
    expect(filled.has(confirmed.key)).toBe(false);
    expect(filled.get(remaining.key)).toEqual(remaining);
  } finally {
    forgetIssue(edited.key);
    forgetIssue(deleted.key);
    set({ issues: before });
  }
});

test("every issue is an issue: a drop into a Parent group follows Jira's hierarchy, not the parent's type name", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ created: {}, others: [], issue: null })) as unknown as typeof fetch;
  const project = { key: "HIER", name: "Hier" };
  const options = get().options;
  set({
    writable: true,
    options: {
      ...options,
      types: { HIER: [{ name: "Spike", hierarchyLevel: 0 }, { name: "Bug", hierarchyLevel: 0 }, { name: "Sub-task", hierarchyLevel: -1 }] },
    },
    issues: new Map(
      [
        writableIssue("HIER-1", { type: "Spike", level: 0, project }),
        writableIssue("HIER-2", { type: "Bug", level: 0, project }),
        writableIssue("HIER-3", { type: "Sub-task", level: -1, project }),
      ].map((i) => [i.key, i as any]),
    ),
  });
  try {
    actions.drop("HIER-2", 1, [{ by: "parent", id: "HIER-1" }]);
    actions.drop("HIER-3", 1, [{ by: "parent", id: "HIER-1" }]);
    expect(get().issues.get("HIER-2")?.parent).toBeUndefined();
    expect(get().issues.get("HIER-3")?.parent).toBe("HIER-1");
    for (let i = 0; i < 50 && get().pendingWrites; i++) await Bun.sleep(10);
  } finally {
    set({ writable: false, options });
    globalThis.fetch = realFetch;
  }
});

test("saved page filters migrate legacy board filters only while the page key is missing", async () => {
  const { automationsKey, scopePreferences, savedPageFilters } = await import("./browser-preferences");
  const previousScope = automationsKey().slice("lira:automations:v1:".length);
  const scope = "storage-compatibility";
  const viewsKey = `lira:views:v1:${scope}`;
  const pageKey = `lira:page-filters:v1:${scope}`;
  const ownerKey = "lira:preferences-owner";
  const previousOwner = localStorage.getItem(ownerKey);
  const filter: FilterGroup = { id: "group", join: "and", children: [{ id: "rule", field: "priority", op: "is", values: ["High"] }] };
  scopePreferences(scope);
  try {
    localStorage.setItem(viewsKey, JSON.stringify({ 77: { scope: "active", filters: filter } }));
    expect(savedPageFilters()).toEqual({ "board/77/active": filter });

    localStorage.setItem(pageKey, "null");
    expect(savedPageFilters()).toEqual({});

    localStorage.setItem(pageKey, "broken");
    expect(savedPageFilters()).toEqual({});

    localStorage.setItem(pageKey, JSON.stringify({ "board/77/all": filter }));
    expect(savedPageFilters()).toEqual({ "board/77/all": filter });
  } finally {
    localStorage.removeItem(pageKey);
    localStorage.removeItem(viewsKey);
    scopePreferences(previousScope);
    if (previousOwner === null) localStorage.removeItem(ownerKey);
    else localStorage.setItem(ownerKey, previousOwner);
  }
});

test("a property poll clears omitted Jira fields and keeps browser edits", async () => {
  const { get, set } = await import("./store");
  const { forgetIssue, mergeProperties, patchIssue } = await import("./local-edits");
  const key = "POLL-1";
  const issue = { ...writableIssue(key), priority: "Low", statusSince: "2026-01-01" };
  const { issues: previous } = get();
  set({ issues: new Map([[key, issue]]) });
  try {
    patchIssue(key, { summary: "Edited in this browser" });
    const { priority: _priority, statusSince: _statusSince, ...mirrored } = issue;
    const { issues } = mergeProperties({ [key]: { ...mirrored, errors: ["Watcher list unavailable"] } });
    const merged = issues?.get(key);
    expect(merged?.summary).toBe("Edited in this browser");
    expect(merged?.priority).toBeUndefined();
    expect(merged?.statusSince).toBe(issue.statusSince);
    expect(merged).not.toHaveProperty("errors");
  } finally {
    forgetIssue(key);
    set({ issues: previous });
  }
});

test("opening a slim issue keeps the issues map stable until boot search text arrives", async () => {
  const { get, set } = await import("./store");
  const { forgetIssue, mergeFull, mergeBootSearchText } = await import("./local-edits");
  const { textToAdf } = await import("@lira/shared/document");
  const key = "FULL-SLIM-1";
  const issue = writableIssue(key);
  const { issues, full, searchTextStatus } = get();
  const slimIssues = new Map([[key, issue]]);
  const description = textToAdf("Rich description");
  try {
    set({ issues: slimIssues, full: new Map(), searchTextStatus: "idle" });
    for (const remotelinks of [undefined, []]) {
      mergeFull(key, { key, fields: { description, comment: { comments: [], total: 0 } }, remotelinks });
      expect(get().issues).toBe(slimIssues);
      expect(get().issues.get(key)).toBe(issue);
      expect(get().issues.get(key)).not.toHaveProperty("resources");
      expect(get().issues.get(key)).not.toHaveProperty("description");
      expect(get().full.get(key)?.fields.description).toEqual(description);
    }
    mergeBootSearchText(new Map([[key, ["Rich description", "Searchable comment"]]]));
    expect(get().issues.get(key)).toMatchObject({ description: "Rich description", commentText: "Searchable comment" });
    expect(get().searchTextStatus).toBe("ready");
    expect(get().full.get(key)?.fields.description).toEqual(description);
  } finally {
    forgetIssue(key);
    set({ issues, full, searchTextStatus });
  }
});

test("mergeFull still projects loaded descriptions, comment counts and changed resources", async () => {
  const { get, set } = await import("./store");
  const { forgetIssue, mergeFull } = await import("./local-edits");
  const { textToAdf } = await import("@lira/shared/document");
  const key = "FULL-PROJECT-1";
  const { issues, full, searchTextStatus, writable } = get();
  try {
    for (const status of ["idle", "loading", "ready", "unavailable"] as const) {
      const issue = writableIssue(key, status === "idle" ? { description: "Existing text" } : {});
      set({ issues: new Map([[key, issue]]), searchTextStatus: status, writable: true });
      mergeFull(key, {
        key,
        fields: { description: textToAdf("Updated text"), comment: { comments: [], total: 2 } },
        remotelinks: [{ url: "https://example.com/spec", title: "Spec" }],
      });
      expect(get().issues.get(key)).toMatchObject({
        description: "Updated text",
        comments: 2,
        resources: [{ kind: "link", url: "https://example.com/spec", title: "Spec" }],
      });
    }
  } finally {
    forgetIssue(key);
    set({ issues, full, searchTextStatus, writable });
  }
});

test("mergeFull preserves null descriptionBase across refreshes and counts comments when total is omitted", async () => {
  const { get, set } = await import("./store");
  const { forgetIssue, mergeFull, patchFields } = await import("./local-edits");
  const { textToAdf } = await import("@lira/shared/document");
  const key = "FULL-1";
  const issue = writableIssue(key);
  const { issues: prevIssues, full: prevFull } = get();
  set({
    issues: new Map([[key, issue]]),
    full: new Map([[key, { key, fields: { description: null, comment: { comments: [] } } }]]),
  });
  try {
    patchFields(key, () => ({ description: textToAdf("Added from empty") }));
    expect(get().full.get(key)?.descriptionBase).toBeNull();

    mergeFull(key, {
      key,
      fields: {
        description: textToAdf("Server text"),
        comment: {
          comments: [
            { id: "c-1", created: "2026-11-20T10:00:00Z", body: textToAdf("One") },
          ],
        },
        customfield_10016: 5,
      },
    });
    const merged = get().full.get(key);
    expect(merged?.fields.description).toEqual(textToAdf("Added from empty"));
    expect(merged?.descriptionBase).toBeNull();
    expect(merged?.fields.customfield_10016).toBe(5);
    expect(get().issues.get(key)?.comments).toBe(1);
  } finally {
    forgetIssue(key);
    set({ issues: prevIssues, full: prevFull });
  }
});

test("writable undo reverts only the field changed by that edit, keeping newer remote Jira fields intact", async () => {
  const { get, set } = await import("./store");
  const { actions } = await import("./issue-actions");
  const { undoEdit } = await import("./undo-actions");
  const { forgetIssue } = await import("./local-edits");
  const key = "UNDO-1";
  const base = { ...[...get().issues.values()][0]!, key, priority: "Low", labels: ["alpha"] };
  const prevIssues = get().issues;
  const realFetch = globalThis.fetch;
  const gate = Promise.withResolvers<Response>();
  globalThis.fetch = (async () => gate.promise) as unknown as typeof fetch;
  set({ issues: new Map(prevIssues).set(key, base), writable: true });
  try {
    actions.patch(key, { priority: "High" });
    // Remote Jira added a label before the user undoes the priority change.
    set({
      issues: new Map(get().issues).set(key, {
        ...get().issues.get(key)!,
        labels: ["alpha", "remote-added"],
      }),
    });
    undoEdit();
    expect(get().issues.get(key)?.priority).toBe("Low");
    expect(get().issues.get(key)?.labels).toEqual(["alpha", "remote-added"]);
    gate.resolve(Response.json({ created: {}, others: [], issue: null }));
    for (let i = 0; i < 50 && get().pendingWrites; i++) await Bun.sleep(10);
  } finally {
    forgetIssue(key);
    set({ issues: prevIssues, writable: false });
    globalThis.fetch = realFetch;
  }
});

test("historyOptions.placeholderData keeps only the same issue's history across stamp updates", async () => {
  const { historyOptions } = await import("./issue-history-query");
  const sample = [{ id: "h-1", at: "2026-11-20T10:00:00Z", actor: null, items: [] }];
  const opts = historyOptions("APP-1", "2026-11-20T11:00:00Z");
  expect(opts.placeholderData(sample, { queryKey: ["history", "APP-1", "2026-11-20T10:00:00Z"] } as never)).toEqual(sample);
  expect(opts.placeholderData(sample, { queryKey: ["history", "APP-2", "2026-11-20T10:00:00Z"] } as never)).toBeUndefined();
});

test("reopenComposer shelves an existing local draft before opening the refused create draft", async () => {
  const { get, set } = await import("./store");
  const { ui } = await import("../features/navigation/app-navigation");
  const { reopenComposer } = await import("../features/issue/refused-create");
  const { localDraftKey, parseSavedDrafts, savedDraftsKey, writeLocalDraft } = await import(
    "../features/issue/composer-local-draft"
  );
  const { readStored } = await import("../lib/browser-storage");
  const { normalizeDocument } = await import("@lira/shared/document");
  const prevNs = get().namespace;
  const ns = prevNs || "test-ns";
  set({ namespace: ns });
  ui.send({ type: "overlay.close" });
  writeLocalDraft(ns, {
    fields: { title: "Earlier in-progress draft" },
    title: "Earlier in-progress draft",
    description: normalizeDocument(""),
    labels: [],
    attachments: [],
    more: false,
  });
  try {
    reopenComposer({ title: "Refused create" });
    expect(get().overlay).toBe("create");
    expect(get().draft.title).toBe("Refused create");
    const shelved = readStored(savedDraftsKey(ns), parseSavedDrafts, []);
    expect(shelved.some((d) => d.title === "Earlier in-progress draft")).toBe(true);
  } finally {
    localStorage.removeItem(localDraftKey(ns));
    localStorage.removeItem(savedDraftsKey(ns));
    ui.send({ type: "overlay.close" });
    set({ namespace: prevNs });
  }
});

test("space shortcut slots use the sidebar order for the current instance", async () => {
  const { spaceAtSlot } = await import("../features/navigation/sidebar-order");
  const boards = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, name: String(i + 1), columns: [] }));
  const namespace = "slot-test";
  const key = `lira:sidebar-order:v1:${namespace}:spaces`;
  localStorage.setItem(key, JSON.stringify(boards.map(b => String(b.id)).reverse()));
  try {
    expect(boards.map((_, i) => spaceAtSlot({ namespace, boards }, i)?.id)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(spaceAtSlot({ namespace: "other-slot-test", boards }, 0)?.id).toBe(1);
  } finally {
    localStorage.removeItem(key);
  }
});

test("saved view Reset clears persisted working settings, and a refused Save retains the changes", async () => {
  const { get, set } = await import("./store");
  const { openSavedView, saveOverlayToView, setOverlay, navigate } = await import("../features/navigation/app-navigation");
  const { hideGroup, resetSavedView, setDisplay, viewSettings } = await import("../features/views/view-settings");
  const { savedViewWorkingCopies } = await import("./browser-preferences");
  const { hasSavedViewChanges } = await import("@lira/shared/saved-view-model");
  const view = await viewFixture({ id: "explicit-save" });
  set({ savedViews: [view], viewWorkingCopies: {} });
  openSavedView(view);
  setDisplay(1, { layout: "list", ordering: "title" });
  hideGroup(1, "done");
  setOverlay({ id: "overlay", join: "and", children: [{ id: "priority", field: "priority", op: "is", values: ["High"] }] });
  expect(savedViewWorkingCopies()[view.id]?.display?.ordering).toBe("title");
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => new Response("Refused", { status: 503 }), original);
  try {
    await expect(saveOverlayToView()).rejects.toThrow();
    expect(get().savedViews[0]).toEqual(view);
    expect(hasSavedViewChanges(view, get().effectiveViewPreferences!)).toBe(true);
    expect(viewSettings(1).display.ordering).toBe("title");
    resetSavedView();
    expect(viewSettings(1).display).toEqual(view.display);
    expect(viewSettings(1).hidden).toEqual(view.hidden);
    expect(get().overlayFilters.children).toHaveLength(0);
    expect(hasSavedViewChanges(view, get().effectiveViewPreferences!)).toBe(false);
    expect(savedViewWorkingCopies()[view.id]).toBeUndefined();
    setDisplay(1, { ordering: "priority" });
    expect(viewSettings(1).display.ordering).toBe("priority");
    expect(get().savedViews[0]!.display.ordering).toBe(view.display.ordering);
  } finally {
    globalThis.fetch = original;
    navigate({ board: 1 });
    set({ savedViews: [], viewWorkingCopies: {} });
  }
});

test("a sprint dialog's submit queues one command, so a double click never makes two sprints", async () => {
  const { get, set } = await import("./store");
  // The app connects the outbox's effects when jira-sync loads; this test run alone must too.
  await import("./jira-sync");
  const { queueSprintWrite } = await import("./browser-outbox");
  const original = globalThis.fetch,
    sent: unknown[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/api/boards/34/sprints")) {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ key: "sprint-board-34" });
    }
    return new Response(null, { status: 204 });
  }, original) as typeof fetch;
  try {
    // One id per dialog: the same submit reaching the queue twice is the same command (qa-planning-1).
    const client = "submit-1",
      command = { action: "create" as const, details: { name: "QA sprint", goal: "" } };
    queueSprintWrite(34, command, client);
    queueSprintWrite(34, command, client);
    for (let i = 0; i < 100 && (get().pendingWrites || !sent.length); i++) await Bun.sleep(10);
    expect(sent).toHaveLength(1);
  } finally {
    globalThis.fetch = original;
    set({ pendingWrites: 0 });
  }
});

test("finishing a saved draft shelves the composer's own draft instead of destroying it", async () => {
  const { shelveComposerDraft, savedDraftsKey, localDraftKey, readLocalDraft, writeLocalDraft, parseSavedDrafts } =
    await import("../features/issue/composer-local-draft");
  const { writeStored } = await import("./stored-state");
  const { readStored } = await import("../lib/browser-storage");
  const { normalizeDocument } = await import("@lira/shared/document");
  const ns = "qa-finish-draft",
    shelf = () => readStored(savedDraftsKey(ns), parseSavedDrafts, []),
    draft = (title: string, saved?: string) => ({
      fields: { title },
      title,
      description: normalizeDocument(""),
      labels: [],
      attachments: [],
      more: false,
      ...(saved ? { saved } : {}),
    });
  writeLocalDraft(ns, draft("DRAFT TWO"));
  writeStored(savedDraftsKey(ns), [{ id: "one", title: "DRAFT ONE", fields: { title: "DRAFT ONE" } }], "could not save");
  try {
    const shelved = shelveComposerDraft(ns, draft("DRAFT TWO"), { id: "one", title: "DRAFT ONE", fields: { title: "DRAFT ONE" } });
    expect(shelved?.title).toBe("DRAFT TWO");
    expect(shelf().map((d) => d.title).sort()).toEqual(["DRAFT ONE", "DRAFT TWO"]);
    expect(readLocalDraft(ns)).toBeUndefined();
    // Finishing the draft the composer already holds shelves nothing.
    expect(shelveComposerDraft(ns, draft("DRAFT ONE", "one"), { id: "one", title: "DRAFT ONE", fields: {} })).toBeUndefined();
  } finally {
    localStorage.removeItem(savedDraftsKey(ns));
    localStorage.removeItem(localDraftKey(ns));
  }
});
test("Enter opens the issue where the list says (Open issues in), as a click on its row does", async () => {
  const { get, set, navigate } = await navigationFixture();
  const { runShortcut } = await import("../features/navigation/shortcuts");
  const { focusItem, resetFocusStore } = await import("../lib/focus-store");
  resetFocusStore();
  set({ preferences: { 1: defaultPreferences(), 2: defaultPreferences() } });
  navigate({ board: 1, selected: null, panel: false });
  focusItem({ surface: "board", id: "NAV-1" }, "step");
  runShortcut("open");
  expect([get().panel, get().selected, get().view]).toEqual([true, "NAV-1", "side"]);
  navigate({ board: 1, selected: null, panel: false });
  resetFocusStore();
});

test("J with nothing selected lands on the issue opened last, as Linear restores its row", async () => {
  const { get, navigate } = await navigationFixture();
  const { runShortcut } = await import("../features/navigation/shortcuts");
  const { getFocus, resetFocusStore } = await import("../lib/focus-store");
  resetFocusStore();
  navigate({ board: 1, selected: null, panel: false });
  const recent = `lira:recent-issues:v1:${get().namespace}`;
  localStorage.setItem(recent, JSON.stringify(["NAV-2"]));
  // The Sprints page's rows are stepped first by `move`; with no page on screen it reads an empty document.
  const hadDocument = "document" in globalThis;
  if (!hadDocument) {
    Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelectorAll: () => [], activeElement: null } });
    Object.defineProperty(globalThis, "Element", { configurable: true, value: function Element() {} });
  }
  try {
    runShortcut("down");
    expect(getFocus().active).toEqual({ surface: "board", id: "NAV-2" });
  } finally {
    if (!hadDocument) {
      Object.defineProperty(globalThis, "document", { configurable: true, value: undefined });
      Object.defineProperty(globalThis, "Element", { configurable: true, value: undefined });
    }
    localStorage.removeItem(recent);
    resetFocusStore();
  }
});

test("another window's board tab never switches the one the address names", async () => {
  const { get } = await navigationFixture();
  const { addressScopedPreferences } = await import("../features/navigation/app-navigation");
  await visit("/board/1/backlog");
  const remote = { 1: { ...defaultPreferences(), scope: "sprints" as const } };
  expect(get().preferences[1]!.scope).toBe("backlog");
  expect(addressScopedPreferences(remote)[1]!.scope).toBe("backlog");
  // An issue page opened on its own names no list, so the shared preferences arrive as they are.
  await visit("/issue/NAV-2");
  expect(addressScopedPreferences(remote)[1]!.scope).toBe("sprints");
});
