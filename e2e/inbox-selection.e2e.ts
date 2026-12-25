import type { Page } from "@playwright/test";
import type { InboxItem } from "../packages/shared/src/inbox-model";
import { expect, test } from "./app";

/** Five notifications outside the mirror, 1 and 2 unread, and every write the page sends. The fake Jira's feed is empty, so the
 *  app's own inbox endpoint answers here. */
async function inboxOf(page: Page) {
  const unread = new Set(["group-1", "group-2"]);
  const writes: { action: string; groups?: string[] }[] = [];
  const item = (n: number): InboxItem => ({
    id: `group-${n}`, head: `head-${n}`, key: `NOTE-${n}`, title: `Notification ${n}`,
    url: `https://example.invalid/browse/NOTE-${n}`, link: "", issueType: "Task", time: `2026-11-20T10:0${9 - n}:00.000Z`,
    category: "direct", count: 1, others: [], actor: null, kind: "comment", message: "commented", preview: "", status: "To Do",
    commentId: "", unread: unread.has(`group-${n}`),
  });
  await page.route(/\/api\/inbox(\?|$)/, async (route) => {
    if (route.request().method() === "POST") {
      const write = route.request().postDataJSON() as { action: string; groups?: string[] };
      writes.push(write);
      for (const id of write.groups ?? [])
        if (write.action === "read") unread.delete(id);
        else unread.add(id);
      return route.fulfill({ json: { groups: write.groups ?? [] } });
    }
    return route.fulfill({ json: {
      unseen: 0, items: [1, 2, 3, 4, 5].map(item), more: false, writable: true,
      unread: [...unread].map((id) => ({ id, head: id.replace("group", "head"), count: 1 })),
    } });
  });
  await page.goto("/inbox");
  await expect(page.locator("[data-inbox-row]")).toHaveCount(5);
  const ids = (selector: string) => page.locator(selector).evaluateAll((rows) => rows.map((r) => Number(r.getAttribute("data-inbox-row")!.slice(6))));
  return {
    writes,
    row: (n: number) => page.locator(`[data-inbox-row="group-${n}"]`),
    checked: (...rows: number[]) => expect.poll(() => ids("[data-checked]")).toEqual(rows),
    unread: (...rows: number[]) => expect.poll(() => ids("[data-inbox-row][data-unread]")).toEqual(rows),
  };
}

test("⌘A checks every notification, U marks them read then unread, and Escape lets go", async ({ page }) => {
  const inbox = await inboxOf(page);
  await page.keyboard.press("ControlOrMeta+a");
  await inbox.checked(1, 2, 3, 4, 5);
  await page.keyboard.press("u");
  await inbox.unread();
  await page.keyboard.press("u");
  await inbox.unread(1, 2, 3, 4, 5);
  await expect.poll(() => inbox.writes.filter((w) => w.groups)).toEqual([
    { action: "read", groups: ["group-1", "group-2"] },
    { action: "unread", groups: ["group-1", "group-2", "group-3", "group-4", "group-5"] },
  ]);
  await page.keyboard.press("Escape");
  await inbox.checked();
  await page.keyboard.press("j");
  await expect(page.locator("[data-inbox-row][aria-current]")).toHaveCount(1);
  await expect(inbox.row(1)).toHaveAttribute("aria-current", "true");
});

test("separate rows are checked with ⇧⌘-click, shift-click and X, and the menu acts on all of them", async ({ page, context }) => {
  const inbox = await inboxOf(page);
  await inbox.row(1).click({ modifiers: ["ControlOrMeta", "Shift"] });
  await inbox.row(3).click({ modifiers: ["ControlOrMeta", "Shift"] });
  await inbox.checked(1, 3);
  await inbox.row(5).click({ modifiers: ["Shift"] });
  await inbox.checked(1, 3, 4, 5);
  expect(await page.evaluate(() => String(getSelection()))).toBe("");
  expect(context.pages()).toHaveLength(1);

  // Read and unread rows are checked, so both are offered (Linear, 3 Sep 2026).
  await inbox.row(3).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Mark as read" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Mark as unread" }).click();
  await inbox.unread(1, 2, 3, 4, 5);

  // A plain click opens that row alone.
  await inbox.row(4).click();
  await inbox.checked();
  await expect(inbox.row(4)).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("x");
  await inbox.checked(4);
  await page.keyboard.press("Shift+ArrowUp");
  await inbox.checked(3, 4);
  await page.keyboard.press("Shift+ArrowDown");
  await inbox.checked(4);
});

test("a click, then a shift-click, checks every notification between them", async ({ page }) => {
  const inbox = await inboxOf(page);
  await inbox.row(2).click();
  await inbox.row(4).click({ modifiers: ["Shift"] });
  await inbox.checked(2, 3, 4);
  await inbox.row(1).click({ modifiers: ["Shift"] });
  await inbox.checked(1, 2);
  await expect(inbox.row(2)).toHaveAttribute("aria-current", "true");
});

test("⌘-click opens a notification in Jira in a new tab and checks nothing", async ({ page, context }) => {
  const inbox = await inboxOf(page);
  await context.route("https://example.invalid/**", (route) => route.fulfill({ body: "Jira" }));
  const opened = context.waitForEvent("page");
  await inbox.row(2).click({ modifiers: ["ControlOrMeta"] });
  await expect(await opened).toHaveURL("https://example.invalid/browse/NOTE-2");
  await inbox.checked();
  await expect(page).toHaveURL(/\/inbox$/);
});

test("the first ⇧⌘-click takes the open notification along", async ({ page }) => {
  const inbox = await inboxOf(page);
  await inbox.row(2).click();
  await inbox.row(4).click({ modifiers: ["ControlOrMeta", "Shift"] });
  await inbox.checked(2, 4);
  await inbox.row(2).click({ modifiers: ["ControlOrMeta", "Shift"] });
  await inbox.checked(4);
});

test("the open notification's own buttons leave the checked rows alone, and delete takes the checked ones", async ({ page }) => {
  const inbox = await inboxOf(page);
  await inbox.row(5).click();
  await inbox.row(1).click({ modifiers: ["ControlOrMeta", "Shift"] });
  await inbox.row(2).click({ modifiers: ["ControlOrMeta", "Shift"] });
  await page.locator("[data-inbox-notification-pane]").waitFor();
  await page.getByRole("button", { name: "Delete notification" }).last().click();
  await expect(page.locator("[data-inbox-row]")).toHaveCount(4);
  await inbox.checked(1, 2);
  await page.keyboard.press("Backspace");
  await expect(page.locator("[data-inbox-row]")).toHaveCount(2);
  await expect(page.getByText("Notifications deleted")).toBeVisible();
  await page.keyboard.press("z");
  await expect(page.locator("[data-inbox-row]")).toHaveCount(4);
});
