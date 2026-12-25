import { card, expect, issueTitle, RESEND, saveStatus, test } from "./app";

test.use({ boards: [2] });

// Fake Jira only: completing a sprint can't be undone on the sandbox.
test("an issue moved into the active sprint shows there, and completing the sprint carries it to the next one", async ({ page, jira }) => {
  await page.goto("/board/2/all");
  await card(page, "E2E-4", "Example task 4", "To Do").getByText("Example task 4", { exact: true }).click();
  await expect(issueTitle(page)).toHaveValue("Example task 4");

  await page.getByRole("button", { name: "Add to sprint", exact: true }).click();
  await page.getByRole("dialog", { name: "Move to sprint" }).getByRole("menuitem", { name: /^Sprint 1/ }).click();
  await expect(saveStatus(page)).toHaveText("Saved to Jira", RESEND);
  expect(await jira.changes("E2E-4")).toContainEqual({ field: "Sprint", from: null, to: "Sprint 1" });

  await page.goto("/board/2/active");
  await expect(card(page, "E2E-4", "Example task 4", "To Do")).toBeVisible();

  await page.getByRole("button", { name: "Options for Sprint 1" }).first().click();
  await page.getByRole("menuitem", { name: "Complete sprint" }).click();
  const complete = page.getByRole("dialog", { name: "Complete sprint" });
  await expect(complete).toContainText("0 completed issues and 3 open issues");
  await complete.getByRole("button", { name: "Move open issues to: Backlog" }).click();
  await page.getByRole("listbox", { name: "Move open issues to: Backlog" }).getByRole("option", { name: "Sprint 2" }).click();
  await expect(complete.getByRole("button", { name: "Move open issues to: Sprint 2" })).toBeVisible();
  await complete.getByRole("button", { name: "Complete sprint" }).click();
  await expect(complete).toHaveCount(0);

  await expect(page.getByText("No active sprints.")).toBeVisible(RESEND);
  await expect.poll(async () => (await jira.changes("E2E-4")).at(-1), RESEND).toEqual({ field: "Sprint", from: "Sprint 1", to: "Sprint 2" });

  await page.reload();
  await expect(page.getByText("No active sprints.")).toBeVisible();
});
