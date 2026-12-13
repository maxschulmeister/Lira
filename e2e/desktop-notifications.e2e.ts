import { existsSync } from "node:fs";
import { chromium, type Page } from "@playwright/test";
import { expect, test, type App } from "./app";

// `chrome-headless-shell` always denies Notification permission even after `grantPermissions(["notifications"])`.
// Use full headless Chromium (CI) or installed Chrome (macOS) so the real Notification permission & Service Worker path runs.
const channel = process.env.E2E_CHANNEL
  ? undefined
  : existsSync(chromium.executablePath())
    ? "chromium"
    : existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
      ? "chrome"
      : "chromium";
if (channel) test.use({ channel });

type ShownNotification = {
  title: string;
  body: string;
  tag: string;
  key?: string;
  data?: { item?: { id: string; key: string; link?: string }; target?: string };
  scriptURL?: string | null;
  swState?: string | null;
  error?: string | null;
};

const nav = (page: Page) => page.getByRole("navigation", { name: "Main navigation" });
const inboxLink = (page: Page) => nav(page).getByRole("link", { name: /^Inbox/ });
const boardLink = (page: Page) => nav(page).getByRole("link", { name: "Browser audit" });
const inboxRow = (page: Page, state: "Read" | "Unread", key: string) =>
  page.getByRole("region", { name: "Inbox" }).getByRole("link", { name: new RegExp(`^${state} ${key} `) });

/** Installs a non-blocking spy on the real `ServiceWorkerRegistration.prototype.showNotification`
 *  so we verify every call reaches the active `/sw.js` Service Worker while still executing the real browser API. */
async function installSwNotificationSpy(page: Page) {
  await page.addInitScript(() => {
    const log: ShownNotification[] = [];
    (window as unknown as { swNotificationsLog: ShownNotification[] }).swNotificationsLog = log;
    const proto = globalThis.ServiceWorkerRegistration?.prototype;
    if (!proto || typeof proto.showNotification !== "function") return;
    const orig = proto.showNotification;
    proto.showNotification = async function (this: ServiceWorkerRegistration, title: string, options?: NotificationOptions) {
      const entry: ShownNotification = {
        title,
        body: options?.body ?? "",
        tag: options?.tag ?? "",
        key: (options?.data as { item?: { key?: string } } | undefined)?.item?.key,
        data: options?.data as ShownNotification["data"],
        scriptURL: this.active?.scriptURL ?? null,
        swState: this.active?.state ?? null,
        error: null,
      };
      try {
        await orig.call(this, title, options);
      } catch (err) {
        entry.error = err instanceof Error ? err.message : String(err);
        log.push(entry);
        throw err;
      }
      log.push(entry);
    };
  });
}

/** Reads the current `/sw.js` Service Worker registration state (without hanging on `.ready`). */
async function serviceWorkerState(page: Page) {
  return page.evaluate(async () => {
    const regs = await navigator.serviceWorker.getRegistrations();
    const reg = regs[0];
    return {
      isSecureContext: window.isSecureContext,
      permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
      count: regs.length,
      scriptURL: reg?.active?.scriptURL ?? reg?.installing?.scriptURL ?? reg?.waiting?.scriptURL ?? null,
      state: reg?.active?.state ?? reg?.installing?.state ?? reg?.waiting?.state ?? null,
      scope: reg?.scope ?? null,
    };
  });
}

/** Reads every notification shown through the active Service Worker (`ServiceWorkerRegistration.prototype.showNotification`). */
async function swNotifications(page: Page): Promise<ShownNotification[]> {
  return page.evaluate(() => [
    ...((window as unknown as { swNotificationsLog?: ShownNotification[] }).swNotificationsLog ?? []),
  ]);
}

/** Clears the recorded SW notification spy list and closes any active SW notifications. */
async function clearSwNotifications(page: Page) {
  await page.evaluate(async () => {
    const w = window as unknown as { swNotificationsLog?: ShownNotification[] };
    if (w.swNotificationsLog) w.swNotificationsLog.length = 0;
    const reg = await navigator.serviceWorker.ready;
    for (const n of await reg.getNotifications()) n.close();
  });
}

/** Grants browser notifications permission, seeds the fixture, enables desktop notifications via UI, and verifies `/sw.js`. */
async function setupDesktopNotifications(page: Page, app: App, fixtureUrl: string) {
  await installSwNotificationSpy(page);
  await page.context().grantPermissions(["notifications"]);
  await app.seed({ writable: true });
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();
  await expect(inboxLink(page)).toHaveAccessibleName("Inbox 5");

  // Confirm /sw.js registers cleanly and becomes active once permission is granted.
  await expect
    .poll(() => serviceWorkerState(page), { timeout: 5_000 })
    .toMatchObject({
      isSecureContext: true,
      permission: "granted",
      scriptURL: `${fixtureUrl}/sw.js`,
      state: "activated",
    });

  // Enable desktop notifications through the Inbox actions menu, just as a user does.
  await inboxLink(page).click();
  await expect(inboxRow(page, "Unread", "TEST-1")).toBeVisible();
  await page.getByRole("button", { name: "Notification actions" }).click();
  await page.getByRole("menuitem", { name: "Desktop notifications" }).click();
  const toggle = page.getByRole("switch", { name: "Enable desktop notifications" });
  await expect(toggle).not.toBeChecked();
  await page.getByText("Enable desktop notifications", { exact: true }).click();
  await expect(toggle).toBeChecked();

  // Enabling desktop notifications immediately fires a confirmation notification through the Service Worker.
  await expect
    .poll(() => swNotifications(page), { timeout: 10_000 })
    .toContainEqual(
      expect.objectContaining({
        title: "Lira",
        body: "Desktop notifications are enabled.",
      }),
    );

  // Also verify "Send test" delivers through the worker channel.
  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText("Test notification sent (worker)")).toBeVisible();
  await expect
    .poll(() => swNotifications(page), { timeout: 10_000 })
    .toContainEqual(
      expect.objectContaining({
        title: "Lira",
        body: "Desktop notifications are working.",
      }),
    );

  // Close popover and clear test/confirmation notifications before asserting live Jira pushes.
  await page.keyboard.press("Escape");
  await clearSwNotifications(page);
  await expect.poll(() => swNotifications(page)).toEqual([]);
}

/** Opens Inbox → Notification actions → Desktop notifications, as a user does. */
async function openPushPanel(page: Page) {
  await inboxLink(page).click();
  await page.getByRole("button", { name: "Notification actions" }).click();
  await page.getByRole("menuitem", { name: "Desktop notifications" }).click();
  await expect(page.getByRole("switch", { name: "Enable desktop notifications" })).toBeVisible();
}

/**
 * Turns the page's Notification API into one that has not asked yet (`default`), and counts every ask: Chrome's own
 * state cannot be reset from a page, and the granted path is otherwise only reachable through a prompt.
 */
async function askOnce(page: Page, answer: NotificationPermission | "reject") {
  await page.evaluate((answer) => {
    const w = window as unknown as { asks: number; granted: boolean; active: boolean | null };
    w.asks = 0;
    w.granted = false;
    w.active = null;
    Object.defineProperty(Notification, "permission", {
      configurable: true,
      get: () => (w.granted ? "granted" : "default"),
    });
    Notification.requestPermission = async () => {
      w.asks++;
      w.active = navigator.userActivation?.isActive ?? null;
      if (answer === "reject") throw new TypeError("Notification permission can only be requested from a user gesture");
      w.granted = true;
      return answer as NotificationPermission;
    };
  }, answer);
}

const asked = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { asks: number; active: boolean | null };
    return { asks: w.asks, active: w.active };
  });

test("the desktop notifications switch asks the browser from the click and turns on once granted", async ({ page, app }) => {
  await app.seed({ writable: true });
  await openPushPanel(page);
  const toggle = page.getByRole("switch", { name: "Enable desktop notifications" });
  await expect(toggle).not.toBeChecked();
  await askOnce(page, "granted");

  // The row's label takes the click, as Linear's whole switch row does.
  await page.getByText("Enable desktop notifications", { exact: true }).click();
  await expect.poll(() => asked(page)).toEqual({ asks: 1, active: true });
  await expect(toggle).toBeChecked();
  // Granted is visible: the switch is on, the test row it unlocks appears, and the choice persisted.
  await expect(page.getByRole("button", { name: "Send test" })).toBeVisible();
  expect(await page.evaluate(() => Object.entries(localStorage).some(([k, v]) =>
    k.startsWith("lira:inbox-push:v1:") && v.includes('"enabled":true')))).toBe(true);
});

test("when the browser refuses to ask, the panel says so instead of doing nothing", async ({ page, app }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await app.seed({ writable: true });
  await openPushPanel(page);
  const toggle = page.getByRole("switch", { name: "Enable desktop notifications" });
  await askOnce(page, "reject");

  await page.getByText("Enable desktop notifications", { exact: true }).click();
  await expect(page.getByText("Error subscribing")).toBeVisible();
  await expect(toggle).not.toBeChecked();
  expect(errors, "a refused ask is handled, not thrown at the page").toEqual([]);
  // One step past: the panel still works and still explains itself on a second try.
  await page.getByText("Enable desktop notifications", { exact: true }).click();
  await expect.poll(() => asked(page)).toEqual({ asks: 2, active: true });
  await expect(page.getByText("Error subscribing")).toBeVisible();
});

test("desktop notifications fire via Service Worker when focused on a board (Case A)", async ({ page, app, fixtureUrl }) => {
  await setupDesktopNotifications(page, app, fixtureUrl);

  // Navigate away from Inbox to a board while keeping this tab focused.
  await boardLink(page).click();
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();
  expect(await page.evaluate(() => ({ visibility: document.visibilityState, focused: document.hasFocus() }))).toEqual({
    visibility: "visible",
    focused: true,
  });

  // Deliver a live @-mention comment notification via fixture SSE "inbox".
  await app.pushInbox({
    n: 7,
    key: "TEST-7",
    title: "Notification pipeline",
    type: "mentioned",
    message: "Priya mentioned you in a comment",
    comment: "Can you verify this ships cleanly?",
    commentId: "20201",
  });

  await expect
    .poll(() => swNotifications(page), { timeout: 30_000 })
    .toContainEqual(
      expect.objectContaining({
        title: "TEST-7 Notification pipeline",
        body: "Priya mentioned you in a comment: Can you verify this ships cleanly?",
        tag: expect.stringMatching(/:fixture-7-0$/),
        key: "TEST-7",
        scriptURL: `${fixtureUrl}/sw.js`,
        swState: "activated",
        error: null,
      }),
    );
  await expect(inboxLink(page)).toHaveAccessibleName("Inbox 6");
  await inboxLink(page).click();
  await page.getByRole("button", { name: "Notification actions" }).click();
  const actionSearch = page.getByRole("textbox", { name: "Find notification actions" });
  await actionSearch.fill("Notification activity");
  await actionSearch.press("Enter");
  await expect(page.getByRole("heading", { name: "Notification activity" })).toBeVisible();
  const event = page.getByRole("listitem").filter({ hasText: "Can you verify this ships cleanly?" });
  await expect(event).toContainText("desktop submitted");
  await expect(event.getByRole("link")).toHaveAttribute("href", /focusedCommentId=20201/);
});

test("desktop notifications still fire via Service Worker when the tab is hidden in the background (Case B)", async ({
  page,
  context,
  app,
  fixtureUrl,
}) => {
  await setupDesktopNotifications(page, app, fixtureUrl);

  // Even if the user left the tab on Inbox, switching to another tab puts it in the background (hidden).
  // In headless Chromium each newPage is its own top-level window, so we also trigger the real visibilitychange
  // transition to "hidden" so server-data.ts reconnects SSE with `?hidden=1` just as a background tab does.
  const hiddenSse = page.waitForRequest((req) => req.url().includes("/api/events?hidden=1"));
  const backgroundTab = await context.newPage();
  await backgroundTab.goto("about:blank");
  await backgroundTab.bringToFront();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await hiddenSse;
  expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");

  // Deliver a live @-mention notification while the app tab is in the background.
  await app.pushInbox({
    n: 8,
    key: "TEST-8",
    title: "Background tab alert",
    type: "mentioned",
    message: "Alex mentioned you in a comment",
    comment: "Ping while you are in another tab",
    commentId: "20202",
  });

  await expect
    .poll(() => swNotifications(page), { timeout: 30_000 })
    .toContainEqual(
      expect.objectContaining({
        title: "TEST-8 Background tab alert",
        body: "Alex mentioned you in a comment: Ping while you are in another tab",
        tag: expect.stringMatching(/:fixture-8-0$/),
        key: "TEST-8",
        scriptURL: `${fixtureUrl}/sw.js`,
        swState: "activated",
        error: null,
      }),
    );

  await backgroundTab.close();
});

test("desktop notifications also fire when the focused tab shows Inbox", async ({
  page,
  app,
  fixtureUrl,
}) => {
  await setupDesktopNotifications(page, app, fixtureUrl);

  // Confirm we are actively focused on Inbox.
  await expect(inboxRow(page, "Unread", "TEST-1")).toBeVisible();
  expect(await page.evaluate(() => ({ visibility: document.visibilityState, focused: document.hasFocus() }))).toEqual({
    visibility: "visible",
    focused: true,
  });

  // Deliver a live @-mention notification while staring at Inbox.
  await app.pushInbox({
    n: 10,
    key: "TEST-10",
    title: "Already viewing inbox",
    type: "mentioned",
    message: "Sam mentioned you in a comment",
    comment: "Please check the spec",
    commentId: "20203",
  });

  // The inbox list updates live, proving SSE + feed refetch completed.
  await expect(inboxRow(page, "Unread", "TEST-10")).toBeVisible({ timeout: 10_000 });
  await expect(inboxLink(page)).toHaveAccessibleName("Inbox 6");

  await expect.poll(() => swNotifications(page)).toEqual([
    expect.objectContaining({
      tag: expect.stringMatching(/:fixture-10-0$/),
      body: "Sam mentioned you in a comment: Please check the spec",
      error: null,
    }),
  ]);
});

test("reopening shows one summary for activity received while Lira was away", async ({
  page, app, context, fixtureUrl,
}) => {
  await setupDesktopNotifications(page, app, fixtureUrl);
  await expect.poll(() => page.evaluate(() =>
    Object.keys(localStorage).some((key) => key.startsWith("lira:inbox-presence:v1:")),
  )).toBe(true);
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith("lira:inbox-presence:v1:"));
    if (key) localStorage.setItem(key, JSON.stringify(Date.now() - 60_000));
  });
  await page.close();
  await app.pushInbox({
    n: 10,
    key: "TEST-10",
    title: "While Lira was closed",
    type: "mentioned",
    actor: "Sam",
    message: "Sam mentioned you in a comment",
    comment: "Catch this after reopening",
  });

  const reopened = await context.newPage();
  await installSwNotificationSpy(reopened);
  const submitted = reopened.waitForResponse((response) =>
    response.url().endsWith("/api/inbox/catch-up") && response.request().method() === "POST",
  );
  await reopened.goto(fixtureUrl);
  await expect.poll(() => swNotifications(reopened)).toEqual([
    expect.objectContaining({ title: "1 update while you were away", error: null }),
  ]);
  expect((await submitted).status()).toBe(204);
  await reopened.reload();
  await inboxLink(reopened).click();
  await expect(inboxRow(reopened, "Unread", "TEST-10")).toBeVisible();
  expect(await swNotifications(reopened)).toEqual([]);
});

test("clicking a Confluence page's desktop notification opens it in the Inbox, never on Confluence", async ({
  page,
  app,
  fixtureUrl,
}) => {
  await setupDesktopNotifications(page, app, fixtureUrl);
  await boardLink(page).click();
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();

  await app.pushInbox({
    n: 9001,
    key: "",
    title: "",
    message: "Rin updated your page",
    page: true,
  });

  // The worker's click handler opens `data.target` in the browser when it is set: a page notification carries none.
  const shown = async () => (await swNotifications(page)).find((n) => n.body.includes("updated your page"))?.data;
  await expect.poll(async () => (await shown())?.item?.link, { timeout: 30_000 }).toContain("/wiki/spaces/FX/pages/9001");
  const data = (await shown())!;
  expect(data.target).toBeUndefined();

  // The worker posts the click to this window (sw.js "open-push"), which opens the row here.
  const pages = page.context().pages().length;
  await page.evaluate((item) => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "open-push", item } }));
  }, data.item);
  await expect(page).toHaveURL(new RegExp(`^${fixtureUrl}/inbox`));
  const selected = page.locator("[data-inbox-row][aria-current='true']");
  await expect(selected).toHaveCount(1);
  await expect(selected).toContainText("Made-up design notes");
  expect(page.context().pages()).toHaveLength(pages);

  // One step past the click: J moves on to the next row, and one row stays selected.
  await page.keyboard.press("j");
  await expect(selected).toHaveCount(1);
  await expect(selected).not.toContainText("Made-up design notes");
});
