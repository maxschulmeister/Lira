import { expect, test } from "bun:test";
import { NOTIFICATION_SW } from "./runtime-routes";
import { parsePushTarget, PUSH_TARGET_PARAM } from "@lira/shared/inbox-push";

type FakeClient = {
  url: string;
  focused: boolean;
  messages: unknown[];
  focusedCount: number;
};

const client = (url: string, focused = false): FakeClient => ({
  url,
  focused,
  messages: [],
  focusedCount: 0,
});

const ORIGIN = "http://127.0.0.1:4747";

/** The exact target a click put into the URL it opened, read the way the freshly-opened page reads it. */
function openedTarget(url: string) {
  const hash = new URL(url, ORIGIN).hash.replace(/^#/, "");
  return parsePushTarget(new URLSearchParams(hash).get(PUSH_TARGET_PARAM));
}

/** Boots the notification-only worker against fake windows. Exposes `notificationclick` so a test can click a
 *  notification; the opened URL is the whole hand-off, so no pull from the worker is needed. */
function boot(clients: FakeClient[]) {
  let onClick: ((event: unknown) => void) | undefined;
  const opened: string[] = [];
  const self = {
    addEventListener(type: string, handler: (event: unknown) => void) {
      if (type === "notificationclick") onClick = handler;
    },
    clients: {
      matchAll: async () =>
        clients.map((window) => ({
          url: window.url,
          focused: window.focused,
          postMessage: (message: unknown) => window.messages.push(message),
          focus: async () => {
            window.focusedCount += 1;
            return null;
          },
        })),
      openWindow: async (url: string) => {
        opened.push(url);
        return null;
      },
    },
    location: { origin: ORIGIN },
  };
  new Function("self", NOTIFICATION_SW)(self);
  return {
    opened,
    /** Clicks a notification; `work` settles when the click's `waitUntil` work has run. */
    click(data: unknown) {
      let work: Promise<unknown> | undefined;
      onClick!({
        notification: { close() {}, data },
        waitUntil: (promise: Promise<unknown>) => {
          work = promise;
        },
      });
      return { work: work!, opened };
    },
  };
}

test("a click opens the window showing the profile that raised the notification", async () => {
  const work = client(`${ORIGIN}/board/1/all`, true);
  const personal = client(`${ORIGIN}/p/personal/inbox`);
  const item = { id: "n-1", key: "TEST-1" };

  const { work: done } = boot([work, personal]).click({ item, profile: "personal", path: "/p/personal" });
  await done;

  expect(work.messages).toEqual([]);
  expect(personal.messages).toEqual([{ type: "open-push", item, profile: "personal" }]);
  expect(personal.focusedCount).toBe(1);
});

test("a cold click puts the exact issue, comment and page in the URL it opens", async () => {
  const work = client(`${ORIGIN}/board/1/all`, true);
  const item = {
    id: "n-1",
    key: "TEST-1",
    head: "n-1",
    unread: true,
    commentId: "20201",
    document: "page-1",
    title: "A title the URL need not carry",
    preview: "A comment the URL need not carry",
  };

  const sw = boot([work]);
  const clicked = sw.click({ item, profile: "personal", path: "/p/personal" });
  await clicked.work;

  // The window that opens is the profile's Inbox, with the target in its URL rather than in the worker's memory.
  expect(sw.opened).toHaveLength(1);
  expect(sw.opened[0]).toMatch(/^\/p\/personal\/inbox#push=/);
  expect(openedTarget(sw.opened[0]!)).toEqual({
    id: "n-1",
    key: "TEST-1",
    head: "n-1",
    commentId: "20201",
    document: "page-1",
    unread: true,
  });
  expect(sw.opened[0]).not.toContain("A title the URL need not carry");
  expect(work.messages).toEqual([]);
});

test("two clicks for the same profile stay two distinct targets instead of overwriting one another", async () => {
  const work = client(`${ORIGIN}/board/1/all`, true);
  const sw = boot([work]);
  const first = sw.click({ item: { id: "n-1", key: "TEST-1" }, profile: "personal", path: "/p/personal" });
  const second = sw.click({ item: { id: "n-2", key: "TEST-2" }, profile: "personal", path: "/p/personal" });
  await Promise.all([first.work, second.work]);

  expect(sw.opened).toHaveLength(2);
  expect(sw.opened.map(openedTarget)).toEqual([
    { id: "n-1", key: "TEST-1" },
    { id: "n-2", key: "TEST-2" },
  ]);
});

test("a click after the worker restarted still opens its exact target, because the URL holds it", async () => {
  const work = client(`${ORIGIN}/board/1/all`, true);
  const item = { id: "n-9", key: "TEST-9", head: "n-9", commentId: "90901" };

  const before = boot([work]);
  await before.click({ item, profile: "personal", path: "/p/personal" }).work;
  const opened = before.opened[0]!;

  // The worker that handled the click is gone (its memory with it). A fresh worker, and the page the URL opened,
  // still resolve the same exact target from the URL alone.
  const restarted = boot([work]);
  await restarted.click({ item, profile: "personal", path: "/p/personal" }).work;
  expect(restarted.opened).toEqual([opened]);
  expect(openedTarget(opened)).toEqual({ id: "n-9", key: "TEST-9", head: "n-9", commentId: "90901" });
});

test("a click does not post to a window still opening another push, so the second click is not lost", async () => {
  const loading = client(`${ORIGIN}/p/personal/inbox#push=%7B%22id%22%3A%22n-1%22%2C%22key%22%3A%22TEST-1%22%7D`, true);
  const sw = boot([loading]);
  await sw.click({ item: { id: "n-2", key: "TEST-2" }, profile: "personal", path: "/p/personal" }).work;

  expect(loading.messages).toEqual([]);
  expect(loading.focusedCount).toBe(0);
  expect(openedTarget(sw.opened[0]!)).toEqual({ id: "n-2", key: "TEST-2" });
});

test("the default profile's click does not land in an isolated profile's window", async () => {
  const work = client(`${ORIGIN}/board/1/all`);
  const personal = client(`${ORIGIN}/p/personal/inbox`, true);
  const { work: done } = boot([personal, work]).click({ item: { id: "n-1", key: "TEST-1" }, profile: "default", path: "" });
  await done;

  expect(work.messages).toHaveLength(1);
  expect(personal.messages).toEqual([]);
});

test("an external target opens in the browser, whatever profile is showing", async () => {
  const target = "https://example.atlassian.net/wiki/spaces/ENG/pages/1";
  const { work: done, opened } = boot([client(`${ORIGIN}/p/personal/inbox`, true)]).click({
    target,
    item: { id: "n-1" },
    profile: "personal",
  });
  await done;

  expect(opened).toEqual([target]);
});

test("a non-http target never leaves the app, even with no window on its profile", async () => {
  const sw = boot([client(`${ORIGIN}/board/1/all`, true)]);
  const clicked = sw.click({
    target: "javascript:alert(1)",
    item: { id: "n-1", key: "TEST-1" },
    profile: "personal",
    path: "/p/personal",
  });
  await clicked.work;

  // The javascript: target is refused; the item falls through to the profile's Inbox hand-off, not an external open.
  expect(sw.opened).toHaveLength(1);
  expect(openedTarget(sw.opened[0]!)).toEqual({ id: "n-1", key: "TEST-1" });
});

test("a click with no profile data falls back to the default profile's window", async () => {
  const work = client(`${ORIGIN}/board/1/all`);
  const { work: done } = boot([work]).click({ item: { id: "n-1", key: "TEST-1" } });
  await done;

  expect(work.messages).toHaveLength(1);
});
