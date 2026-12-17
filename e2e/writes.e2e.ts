import type { Page } from "@playwright/test";
import { card, expect, issueTitle, openBoard, openIssue, RESEND, retitle, saveStatus, test } from "./app";

test("a title and a priority set in the issue view reach Jira and survive a reload", async ({ page, jira }) => {
  await openIssue(page, "E2E-1", "Example task 1", "To Do");

  await retitle(page, "Example task 1, renamed");
  await page.getByRole("button", { name: "Medium", exact: true }).click();
  await page.getByRole("dialog", { name: "Set priority" }).getByRole("menuitem", { name: /^High( |$)/ }).click();

  await expect(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect
    .poll(async () => {
      const now = await jira.now("E2E-1");
      return { summary: now.summary, priority: now.priority?.name };
    })
    .toEqual({ summary: "Example task 1, renamed", priority: "High" });

  await page.reload();
  await expect(issueTitle(page)).toHaveValue("Example task 1, renamed");
  await expect(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
});

test("dragging a card to another column transitions the issue in Jira", async ({ page, jira }) => {
  const from = await openBoard(page, "E2E-2", "Example task 2", "To Do");

  await from.getByText("Example task 2", { exact: true }).dragTo(page.getByRole("grid", { name: "In Progress" }).getByRole("row").first());

  await expect(card(page, "E2E-2", "Example task 2", "In Progress")).toBeVisible();
  await expect(from).toHaveCount(0);
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect.poll(async () => (await jira.now("E2E-2")).status.name).toBe("In Progress");
  expect(await jira.changes("E2E-2")).toContainEqual({ field: "status", from: "To Do", to: "In Progress" });

  await page.reload();
  await expect(card(page, "E2E-2", "Example task 2", "In Progress")).toBeVisible();
  await expect(from).toHaveCount(0);
});

/** The Activity thread holding `text`. */
const thread = (page: Page, text: string) => page.getByRole("listitem").filter({ hasText: text });

test("a comment added, edited and deleted in the app is added, edited and deleted in Jira", async ({ page, jira }) => {
  await openIssue(page, "E2E-3", "Example task 3", "To Do");

  await page.getByRole("textbox", { name: "Leave a comment…" }).fill("First look");
  await page.getByRole("button", { name: "Submit comment" }).click();
  await expect(thread(page, "First look")).toBeVisible();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect.poll(async () => (await jira.comments("E2E-3")).map((c) => c.text), RESEND).toEqual(["First look"]);
  const { id } = (await jira.comments("E2E-3"))[0]!;

  await thread(page, "First look").hover();
  await thread(page, "First look").getByRole("button", { name: "Comment options" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("textbox", { name: "Edit comment" }).fill("Second look");
  await page.getByRole("button", { name: "Save comment" }).click();
  await expect(thread(page, "Second look")).toBeVisible();
  await expect(page.getByText("First look")).toHaveCount(0);
  await expect.poll(() => jira.comments("E2E-3"), RESEND).toEqual([{ id, text: "Second look" }]);

  await thread(page, "Second look").hover();
  await thread(page, "Second look").getByRole("button", { name: "Comment options" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("Second look")).toHaveCount(0);
  await expect.poll(() => jira.comments("E2E-3"), RESEND).toEqual([]);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
  await expect(page.getByText("Second look")).toHaveCount(0);
});

test("a title changed while Jira is unreachable reaches Jira once it is back, exactly once", async ({ page, jira }) => {
  await openIssue(page, "E2E-4", "Example task 4", "To Do");

  await jira.offline();
  await retitle(page, "Written offline");
  await expect(saveStatus(page)).not.toHaveText("Saved to Jira");
  await expect(card(page, "E2E-4", "Written offline", "To Do")).toBeVisible();

  await jira.online();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect.poll(async () => (await jira.now("E2E-4")).summary, RESEND).toBe("Written offline");

  // A resend would only show once the title has moved on: a teammate renames the issue in Jira, and the app must
  // follow it, not put its own copy back, even after a reload replays whatever it still holds as unsent.
  await jira.renameInJira("E2E-4", "Renamed by a teammate");
  await expect(issueTitle(page)).toHaveValue("Renamed by a teammate", RESEND);
  await page.reload();
  await expect(issueTitle(page)).toHaveValue("Renamed by a teammate");
  await page.waitForTimeout(6_000);
  expect((await jira.changes("E2E-4")).filter((change) => change.field === "summary")).toEqual([
    { field: "summary", from: "Example task 4", to: "Written offline" },
    { field: "summary", from: "Written offline", to: "Renamed by a teammate" },
  ]);
});
