import { expect, test } from "./app";

test.use({ firstRun: true });

test("a first install connects to Jira, opens the board, and is still connected after a restart", async ({ page, site, lira }) => {
  await page.goto("/");
  await expect(page.getByText("Connect your Jira Cloud account to get started.")).toBeVisible();

  await page.getByLabel("Jira site").fill(site.site);
  await page.getByLabel("Atlassian email").fill(site.email);
  await page.getByLabel("Jira API token").fill("not-the-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toContainText("401");

  await page.getByLabel("Jira API token").fill(site.token);
  await page.getByRole("button", { name: "Continue" }).click();
  const kanban = page.getByRole("listbox", { name: "Jira boards" }).getByRole("option", { name: /^Example board / });
  await expect(page.getByRole("button", { name: "Launch Lira" })).toBeDisabled();
  await kanban.click();
  await expect(kanban).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: /^Keep API token in: / })).toHaveAccessibleName("Keep API token in: Private file");
  await page.getByRole("button", { name: "Launch Lira" }).click();

  const todo = page.getByRole("grid", { name: "To Do" });
  await expect(todo.getByRole("row", { name: "E2E-1 Example task 1" })).toBeVisible();

  // Quitting and reopening reads the saved account back: nothing in the environment holds it.
  await lira.restart();
  await page.goto("/board/1/all");
  await expect(todo.getByRole("row", { name: "E2E-1 Example task 1" })).toBeVisible();
  await expect(page.getByText("Connect your Jira Cloud account to get started.")).toHaveCount(0);
});
