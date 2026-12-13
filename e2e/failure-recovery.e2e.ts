import { expect, test } from "./app";

test("Jira search failure explains why and recovers via interactive Retry row", async ({ page, app }) => {
  await app.seed();
  let shouldFail = true;
  await page.route("**/api/search?*", async (route) => {
    if (shouldFail) {
      await route.fulfill({ status: 503, json: { error: "Jira search timed out. Try again." } });
      return;
    }
    await route.fulfill({
      status: 200,
      json: [
        {
          key: "REM-42",
          summary: "Remote billing ticket",
          status: "Todo",
          type: "Task",
          priority: "Medium",
          assignee: null,
          labels: [],
          updated: "2026-12-06T00:00:00.000Z",
          created: "2026-12-06T00:00:00.000Z",
          boards: [],
        },
      ],
    });
  });

  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-1 Rich browser fixture", exact: true })).toBeVisible();
  await page.keyboard.press("/");
  const dialog = page.getByRole("dialog", { name: "Search" });
  await expect(dialog).toBeVisible();
  const search = dialog.getByRole("textbox").first();
  await search.fill("fixture 5");

  // Local result stays usable while Jira search reports why it failed and offers Retry.
  await expect(dialog.getByRole("menuitem", { name: /TEST-5 Browser fixture 5/ })).toBeVisible();
  const retryRow = dialog.getByRole("menuitem", { name: /Jira search is unavailable.*timed out.*Retry/i });
  await expect(retryRow).toBeVisible();

  // Unblock Jira search and click the interactive Retry row without retyping.
  shouldFail = false;
  await retryRow.click();
  await expect(dialog.getByRole("menuitem", { name: /REM-42 Remote billing ticket/ })).toBeVisible();
});

test("Server unreachable during edit keeps work locally and recovers immediately via Retry now and reload", async ({ page, app }) => {
  await app.seed({ writable: true, jiraEdits: true });
  await page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-2 Browser fixture 2", exact: true }).getByText("Browser fixture 2", { exact: true }).click();
  const titleInput = page.getByRole("textbox", { name: "Issue title", exact: true });
  await expect(titleInput).toHaveValue("Browser fixture 2");

  let blockOps = true;
  await page.route("**/api/issues/*/ops", async (route) => {
    if (blockOps) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await titleInput.fill("Recovered after server hiccup");
  await titleInput.press("Tab");

  const saveStatus = page.getByRole("status", { name: "Jira save status" });
  await expect(saveStatus).toContainText("Can't reach the Lira server. Your edits are kept locally — retrying…");
  const retryNow = saveStatus.getByRole("button", { name: "Retry now" });
  await expect(retryNow).toBeVisible();

  blockOps = false;
  await retryNow.click();
  await expect(saveStatus).toHaveText("Saved to Jira");
  expect((await app.jiraIssue("TEST-2")).issue.summary).toBe("Recovered after server hiccup");

  // Confirm the recovered edit persists across a full reload.
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Issue title", exact: true })).toHaveValue("Recovered after server hiccup");
});

test("Non-conflict description refusal keeps edits in the editor and recovers via one-click Try again", async ({ page, app }) => {
  await app.seed({ writable: true, jiraEdits: true });
  await page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-2 Browser fixture 2", exact: true }).getByText("Browser fixture 2", { exact: true }).click();
  const editor = page.locator("#description");
  await expect(editor).toBeVisible();

  await app.refuse(["description"], "Jira temporarily blocked description updates.");
  await editor.click();
  await page.keyboard.type("Kept across refusal");
  await page.keyboard.press("Tab");

  const alert = page.locator(".issue-description").getByRole("alert");
  await expect(alert).toContainText("Jira temporarily blocked description updates");
  await expect(alert).toContainText("Your edits are kept here");
  const tryAgain = alert.getByRole("button", { name: "Try again" });
  await expect(tryAgain).toBeVisible();

  // Clear the refusal and click Try again without making a dummy keystroke.
  await app.refuse([], "");
  await tryAgain.click();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("status", { name: "Jira save status" })).toHaveText("Saved to Jira");
  await expect(editor).toContainText("Kept across refusal");
});

test("Issue details load failure shows the underlying reason and recovers via Retry", async ({ page, app }) => {
  await app.seed();
  let failFull = true;
  await page.route("**/api/issues/TEST-2", async (route) => {
    if (failFull && route.request().method() === "GET") {
      await route.fulfill({ status: 503, json: { error: "Jira is temporarily unavailable." } });
      return;
    }
    await route.continue();
  });

  await page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-2 Browser fixture 2", exact: true }).getByText("Browser fixture 2", { exact: true }).click();
  const status = page.locator(".issue-description").getByRole("status");
  await expect(status).toContainText("Could not load issue details: Jira is temporarily unavailable.");

  failFull = false;
  await status.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator("#description")).toBeVisible();
});
