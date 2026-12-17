import type { Page } from "@playwright/test";
import { COMMENT_TAG } from "./jira";
import { card, expect, issueTitle, openBoard, openIssue, RESEND, retitle, runId, saveStatus, test } from "./app";

test("a title and a priority set in the issue view reach Jira and survive a reload", { tag: "@sandbox" }, async ({ page, jira }) => {
  const was = await jira.subject(1);
  if (!was.priority) throw new Error(`${was.key} has no priority: give it one in Jira first, since Jira can't clear one`);
  const title = `${was.summary} (renamed ${runId()})`;
  const priority = was.priority.name === "High" ? "Low" : "High";
  await openIssue(page, was.key, was.summary, was.status.name);

  await retitle(page, title);
  await page.getByRole("button", { name: was.priority.name, exact: true }).click();
  await page.getByRole("dialog", { name: "Set priority" }).getByRole("menuitem", { name: new RegExp(`^${priority}( |$)`) }).click();

  await expect(page.getByRole("button", { name: priority, exact: true })).toBeVisible();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect
    .poll(async () => {
      const now = await jira.now(was.key);
      return { summary: now.summary, priority: now.priority?.name };
    }, RESEND)
    .toEqual({ summary: title, priority });

  await page.reload();
  await expect(issueTitle(page)).toHaveValue(title);
  await expect(page.getByRole("button", { name: priority, exact: true })).toBeVisible();
});

test("dragging a card to another column transitions the issue in Jira", { tag: "@sandbox" }, async ({ page, jira }) => {
  const was = await jira.subject(2);
  const to = was.status.name === "In Progress" ? "To Do" : "In Progress";
  const from = await openBoard(page, was.key, was.summary, was.status.name);

  await from.getByText(was.summary, { exact: true }).dragTo(page.getByRole("grid", { name: to }).getByRole("row").first());

  await expect(card(page, was.key, was.summary, to)).toBeVisible();
  await expect(from).toHaveCount(0);
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect.poll(async () => (await jira.now(was.key)).status.name, RESEND).toBe(to);
  expect(await jira.changes(was.key)).toContainEqual({ field: "status", from: was.status.name, to });

  await page.reload();
  await expect(card(page, was.key, was.summary, to)).toBeVisible();
  await expect(from).toHaveCount(0);
});

/** The Activity thread holding `text`. */
const thread = (page: Page, text: string) => page.getByRole("listitem").filter({ hasText: text });

test("a comment added, edited and deleted in the app is added, edited and deleted in Jira", { tag: "@sandbox" }, async ({ page, jira }) => {
  const was = await jira.subject(3);
  const id = runId();
  const added = `${COMMENT_TAG} ${id} first look`;
  const edited = `${COMMENT_TAG} ${id} second look`;
  const ours = async () => (await jira.comments(was.key)).filter((comment) => comment.text.includes(id));
  await openIssue(page, was.key, was.summary, was.status.name);

  await page.getByRole("textbox", { name: "Leave a comment…" }).fill(added);
  await page.getByRole("button", { name: "Submit comment" }).click();
  await expect(thread(page, added)).toBeVisible();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect.poll(async () => (await ours()).map((comment) => comment.text), RESEND).toEqual([added]);
  const commentId = (await ours())[0]!.id;

  await thread(page, added).hover();
  await thread(page, added).getByRole("button", { name: "Comment options" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await page.getByRole("textbox", { name: "Edit comment" }).fill(edited);
  await page.getByRole("button", { name: "Save comment" }).click();
  await expect(thread(page, edited)).toBeVisible();
  await expect(page.getByText(added)).toHaveCount(0);
  await expect.poll(ours, RESEND).toEqual([{ id: commentId, text: edited }]);

  await thread(page, edited).hover();
  await thread(page, edited).getByRole("button", { name: "Comment options" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText(edited)).toHaveCount(0);
  await expect.poll(ours, RESEND).toEqual([]);

  await page.reload();
  await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
  await expect(page.getByText(id)).toHaveCount(0);
});

// Fake Jira only: the sandbox can't be taken off the network.
test("a title changed while Jira is unreachable reaches Jira once it is back, exactly once", async ({ page, jira }) => {
  const was = await jira.subject(4);
  await openIssue(page, was.key, was.summary, was.status.name);

  await jira.offline();
  await retitle(page, "Written offline");
  await expect(saveStatus(page)).not.toHaveText("Saved to Jira");
  await expect(card(page, was.key, "Written offline", was.status.name)).toBeVisible();

  await jira.online();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  await expect.poll(async () => (await jira.now(was.key)).summary, RESEND).toBe("Written offline");

  // A resend would only show once the title has moved on: a teammate renames the issue in Jira, and the app must
  // follow it, not put its own copy back, even after a reload replays whatever it still holds as unsent.
  await jira.renameInJira(was.key, "Renamed by a teammate");
  await expect(issueTitle(page)).toHaveValue("Renamed by a teammate", RESEND);
  await page.reload();
  await expect(issueTitle(page)).toHaveValue("Renamed by a teammate");
  // Longer than the app's 5 s resend, so a stray resend would have landed by now.
  await page.waitForTimeout(6_000);
  expect((await jira.changes(was.key)).filter((change) => change.field === "summary")).toEqual([
    { field: "summary", from: was.summary, to: "Written offline" },
    { field: "summary", from: "Written offline", to: "Renamed by a teammate" },
  ]);
});
