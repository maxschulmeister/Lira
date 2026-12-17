import { card, expect, openBoard, saveStatus, test } from "./app";

// Fake Jira only: a created issue can't be taken back off the sandbox.
test("c opens a new issue, and creating it puts it on the board and in Jira", async ({ page, jira }) => {
  await openBoard(page, "E2E-1", "Example task 1", "To Do");

  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "Create issue" });
  await dialog.getByRole("textbox", { name: "Issue title" }).fill("Plan the journeys");
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(dialog).toHaveCount(0);

  await expect(card(page, "E2E-7", "Plan the journeys", "To Do")).toBeVisible();
  await expect(saveStatus(page)).toHaveText("Saved to Jira");
  expect((await jira.now("E2E-7")).summary).toBe("Plan the journeys");

  await page.reload();
  await expect(card(page, "E2E-7", "Plan the journeys", "To Do")).toBeVisible();
});
