import { expect, test } from "./app";
import { ISSUE_STREAM_TYPE, type IssueBootFrame } from "@lira/shared/issue-boot";
import type { Issue } from "@lira/shared/issue-model";
import type { PropertyPoll } from "@lira/shared/property-poll";

const todoCard = (page: import("@playwright/test").Page) =>
  page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-2 Browser fixture 2", exact: true });

test("the first poll uses the boot revision and moving the board cursor keeps the same event stream", async ({ page, app }) => {
  const eventStreams: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/events") eventStreams.push(url.search);
  });
  await page.route((url) => url.pathname === "/api/issues", async (route) => {
    expect(new URL(route.request().url()).searchParams.get("stream")).toBe("1");
    const response = await route.fetch();
    const issues: Issue[] = await response.json();
    const frames: IssueBootFrame[] = [
      { kind: "initial", total: issues.length, issues: issues.filter((issue) => issue.key !== "TEST-6") },
      { kind: "batch", issues: issues.filter((issue) => issue.key === "TEST-6") },
    ];
    await route.fulfill({
      contentType: ISSUE_STREAM_TYPE,
      headers: { "X-Mirror-Revision": "7" },
      body: frames.map((frame) => JSON.stringify(frame) + "\n").join(""),
    });
  });
  const cursors: (string | null)[] = [];
  const meta = { progress: { total: 6, pending: 0, completed: 6, errors: 0 }, sync: { errors: [], syncing: [] } };
  let edited = false;
  await page.route("**/api/properties*", async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("after");
    cursors.push(cursor);
    if (edited && cursor === "7") {
      const snapshot = await route.fetch();
      const { entries } = await snapshot.json();
      await route.fulfill({ json: {
        kind: "delta", revision: 8, ...meta, entries: { "TEST-2": entries["TEST-2"] }, removed: [],
      } satisfies PropertyPoll });
    } else {
      await route.fulfill({ json: { kind: "unchanged", revision: edited ? 8 : 7, ...meta } satisfies PropertyPoll });
    }
  });
  await app.seed({ writable: true });
  await expect(todoCard(page)).toBeVisible();
  await expect.poll(() => cursors[0]).toBe("7");
  await expect(page.getByRole("row", { name: "TEST-6 Browser fixture 6" })).toBeVisible();
  await expect.poll(() => eventStreams).toEqual([""]);

  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect(todoCard(page)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("k");
  await expect(todoCard(page)).not.toHaveAttribute("aria-selected", "true");

  edited = true;
  await app.changeInJira({ key: "TEST-2", summary: "Updated by delta" });
  const changed = page.getByRole("row", { name: "TEST-2 Updated by delta", exact: true });
  await expect(changed).toBeVisible();
  await changed.getByText("Updated by delta", { exact: true }).click();
  await expect.poll(() => eventStreams).toEqual(["", "?issue=TEST-2"]);
});

test("an interrupted issue stream recovers the rest with a full property poll", async ({ page, app }) => {
  await page.route((url) => url.pathname === "/api/issues", async (route) => {
    const response = await route.fetch();
    const issues: Issue[] = await response.json();
    const first: IssueBootFrame = {
      kind: "initial", total: issues.length, issues: issues.filter((issue) => issue.key === "TEST-2"),
    };
    await route.fulfill({
      contentType: ISSUE_STREAM_TYPE,
      headers: { "X-Mirror-Revision": "7" },
      body: JSON.stringify(first) + "\n",
    });
  });
  const poll = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/properties");
  await app.seed({ writable: true });
  expect(new URL((await poll).url()).searchParams.get("after")).toBeNull();
  await expect(todoCard(page)).toBeVisible();
  await expect(page.getByRole("row", { name: "TEST-6 Browser fixture 6" })).toBeVisible();
});

test("2. when Jira data fails to load, an error screen explains it and Try again opens the app", async ({ page, app }) => {
  // Four failed loads: the first and the automatic retries 1, 2 and 4 s later. The next automatic retry is 8 s away, so a
  // board that shows well before then came from Try again.
  await app.seed({ clientFailures: 4 });
  const error = page.getByRole("alert").filter({ has: page.getByRole("heading", { name: "Couldn't load your Jira data" }) });
  await expect(error).toBeVisible();
  await expect(error).toContainText("Retrying automatically…");
  await expect
    .poll(async () => (await app.requests()).filter((r) => r.path === "/api/client" && r.status === 503).length, {
      timeout: 15_000,
    })
    .toBe(4);
  await expect(todoCard(page)).toHaveCount(0);

  await error.getByRole("button", { name: "Try again" }).click();

  await expect(todoCard(page)).toBeVisible({ timeout: 5_000 });
  await expect(error).toHaveCount(0);
});

test("3. a first sync shows Syncing your Jira boards with its progress, then the app opens by itself", async ({ page, app }) => {
  await app.seed({ syncingReads: 2 });
  const waiting = page.getByRole("status").filter({ has: page.getByRole("heading", { name: "Syncing your Jira boards" }) });
  await expect(waiting).toBeVisible();
  await expect(waiting).toContainText("Board 1: 300 of 900 issues");
  await expect(todoCard(page)).toHaveCount(0);

  await expect(todoCard(page)).toBeVisible({ timeout: 10_000 });
  await expect(waiting).toHaveCount(0);
});

test("4. the footer says when Jira or the lira server can't be reached", async ({ page, app }) => {
  const footerAlert = page.getByRole("contentinfo").getByRole("alert", { name: "Jira sync status" });

  await app.seed({ syncErrors: ["Jira rejected the API token."] });
  await expect(todoCard(page)).toBeVisible();
  await expect(footerAlert).toHaveText("Not syncing with Jira: Jira rejected the API token.");

  await app.seed();
  await expect(todoCard(page)).toBeVisible();
  await expect(footerAlert).toHaveCount(0);
  // The server goes away for the property poll only; the event stream stays up to make the poll run at once.
  await page.route("**/api/properties*", (route) => route.abort());
  await app.changeInJira({ key: "TEST-2", summary: "Changed while the server is down" });
  await expect(footerAlert).toHaveText(
    "Can't reach the Lira server. Your edits are kept locally until it reconnects.",
  );

  await page.unroute("**/api/properties*");
  await expect(footerAlert).toHaveCount(0, { timeout: 15_000 });
  await expect(
    page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-2 Changed while the server is down", exact: true }),
  ).toBeVisible();
});

test("5. a screen whose code can't load while offline shows a network error, not an out-of-date tab", async ({ page, app }) => {
  // The inbox's code is held until the browser is offline, then fails as a dropped connection does, as Linear's chunks fail
  // offline (startup-root `Rv`: "> Network error", with Reload).
  const INBOX_CHUNK = /\/inbox-[^/]*\.js$/;
  let dropped!: () => void;
  const offline = new Promise<void>((resolve) => (dropped = resolve));
  await page.route(INBOX_CHUNK, async (route) => (await offline, route.abort("internetdisconnected")));
  await app.seed();
  await expect(todoCard(page)).toBeVisible();
  await page.context().setOffline(true);
  dropped();

  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: /^Inbox/ }).click();

  const error = page.getByRole("alert").filter({ has: page.getByRole("heading", { name: "Network error" }) });
  await expect(error).toBeVisible();
  await expect(error).toContainText("Something might be wrong with your internet connection.");
  await expect(page.getByText("This tab is out of date")).toHaveCount(0);

  await page.context().setOffline(false);
  await page.unroute(INBOX_CHUNK);
  await error.getByRole("button", { name: "Reload" }).click();
  await expect(page.getByRole("region", { name: "Inbox" })).toBeVisible();
});

test("5b. a lazy overlay whose code fails offline does not loop and recovers cleanly back online", async ({ page, app }) => {
  const FILTER_CHUNK = /\/filter-menu-[^/]*\.js$/;
  let offline = false;
  let offlineRequests = 0;
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => (releaseHold = resolve));
  await page.route(FILTER_CHUNK, async (route) => {
    if (!offline) await hold;
    if (offline) {
      offlineRequests++;
      // Small delay exercises React 19's client Suspense retry timing against timer-based lazy resets.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await route.abort("internetdisconnected");
    } else {
      await route.continue();
    }
  });

  await app.seed();
  await expect(todoCard(page)).toBeVisible();

  await page.context().setOffline(true);
  offline = true;
  releaseHold();

  const filterButton = page.getByRole("button", { name: "Add filter" });
  await filterButton.click();

  // ErrorBoundary catches the offline rejection without looping and closes the popover with a toast.
  // Closing the popover returns focus to the trigger (which may fire one onFocus prefetch), so assert a small bound.
  const toast = page.getByRole("alert").filter({ hasText: "Something might be wrong with your internet connection." });
  await expect(toast).toBeVisible();
  await page.waitForTimeout(300);
  expect(offlineRequests).toBeLessThanOrEqual(4);

  // Back online, opening the filter menu loads and renders cleanly.
  offline = false;
  await page.context().setOffline(false);
  await filterButton.click();
  await expect(page.getByPlaceholder("Add Filter…")).toBeVisible();
});
