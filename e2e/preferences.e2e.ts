import { expect, test } from "./app";

test.use({ deviceScaleFactor: 2 });

const mod = process.platform === "darwin" ? "Meta" : "Control";

test("Preferences: theme override, default home view, and branch copy starts work", async ({ page, app, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.emulateMedia({ colorScheme: "light" });
  await app.seed({ writable: true, jiraEdits: true });

  const todoCol = page.getByRole("grid", { name: "Todo" });
  const doingCol = page.getByRole("grid", { name: "Doing" });
  const card1 = todoCol.getByRole("row", { name: "TEST-1 Rich browser fixture", exact: true });
  await expect(card1).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // Open Preferences with G then S and verify Linear section headings.
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  const dialog = page.getByRole("dialog", { name: "Preferences" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "General" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Workflows" })).toBeVisible();

  // 1. Interface theme override (Appearance, as in Linear): Light OS overridden to Dark, persists across reload without flash.
  await dialog.getByRole("button", { name: "Appearance", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Interface and theme" })).toBeVisible();
  await dialog.getByRole("button", { name: /^Interface theme:/ }).click();
  await page.getByRole("option", { name: "Dark", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await dialog.getByRole("button", { name: "General", exact: true }).click();

  // 2. Default home view: Inbox.
  await dialog.getByRole("button", { name: /^Default home view:/ }).click();
  await page.getByRole("option", { name: "Inbox", exact: true }).click();

  // 3. Automations: enable "On git branch copy, move issue to started status" and "On move to started status, assign to yourself".
  const branchSwitch = dialog.getByRole("switch", { name: "On git branch copy, move issue to started status" });
  const assignSwitch = dialog.getByRole("switch", { name: "On move to started status, assign to yourself" });
  await expect(branchSwitch).not.toBeChecked();
  await dialog.getByText("On git branch copy, move issue to started status", { exact: true }).click();
  await dialog.getByText("On move to started status, assign to yourself", { exact: true }).click();
  await expect(branchSwitch).toBeChecked();
  await expect(assignSwitch).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Verify theme persists and root / redirects to Inbox (default home view).
  await page.goto(new URL("/", page.url()).href);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByRole("region", { name: "Inbox" })).toBeVisible();

  // Verify explicit deep link is NOT hijacked by default home view.
  await page.goto(new URL("/issue/TEST-2", page.url()).href);
  await expect(page).toHaveURL(/\/issue\/TEST-2$/);
  await expect(page.getByRole("textbox", { name: "Issue title" })).toHaveValue("Browser fixture 2");

  // Navigate back to the board to test branch copy + Alt bypass on unassigned TEST-1.
  await page.goto(new URL("/board/1/all", page.url()).href);
  await expect(card1).toBeVisible();

  // Select TEST-1 and copy branch with Alt bypass (Alt+Shift+Mod+.) -> stays in Todo, unassigned.
  await page.keyboard.press("j");
  await expect(card1).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press(`${mod}+Shift+Alt+Period`);
  await expect(page.getByText("Branch name copied to clipboard.")).toBeVisible();
  await expect(todoCol.getByRole("row", { name: "TEST-1 Rich browser fixture", exact: true })).toBeVisible();

  // Copy branch normally (Mod+Shift+.) -> moves TEST-1 to Doing and assigns to self.
  await page.keyboard.press(`${mod}+Shift+Period`);
  await expect(doingCol.getByRole("row", { name: "TEST-1 Rich browser fixture", exact: true })).toBeVisible();
  await expect.poll(async () => (await app.jiraIssue("TEST-1")).issue.status).toBe("doing");
  await expect.poll(async () => (await app.jiraIssue("TEST-1")).issue.assignee?.id).toBeTruthy();

  // Switch Interface theme back to System preference and confirm OS media changes update data-theme live.
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Appearance", exact: true }).click();
  await dialog.getByRole("button", { name: /^Interface theme:/ }).click();
  await page.getByRole("option", { name: "System preference", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("Settings: Linear's Preferences modal over the app, entry points, and Jira token update", async ({ page, app }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  let updatedToken = "";
  await page.route("**/api/auth/token", async (route) => {
    if (route.request().method() === "POST") {
      updatedToken = route.request().postDataJSON().token;
      await route.fulfill({ json: { ok: true, tokenUpdatedAt: new Date().toISOString() } });
    } else {
      await route.fulfill({ json: {
        site: "https://fixture.atlassian.net",
        email: "alex@example.com",
        tokenUpdatedAt: "2026-01-01T00:00:00Z",
        tokenPage: "https://id.atlassian.com/manage-profile/security/api-tokens",
      } });
    }
  });
  await app.seed({ syncErrors: ["Jira rejected the API token (401)."] });
  await page.getByRole("button", { name: "Workspace menu", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Settings/ }).click();
  const settings = page.getByRole("dialog", { name: "Preferences", exact: true });
  await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeVisible();
  // Linear's modal at 1440 × 900: 1020 wide, centred, 10vh down and 70vh tall, the dialog surface over the board.
  expect(await settings.boundingBox()).toEqual({ x: 210, y: 90, width: 1020, height: 630 });
  await expect(settings.locator("main")).toHaveCSS("background-color", "lch(9.232 0.85 272)");
  await expect(page.getByRole("grid", { name: "Todo" })).toBeAttached();
  await page.screenshot({ path: ".raj/tmp/settings-parity/lira-after.png", scale: "css" });
  await settings.getByRole("button", { name: "Jira connection", exact: true }).click();
  await expect(settings.getByRole("link", { name: "Open Jira" })).toHaveAttribute("href", "https://fixture.atlassian.net");
  await expect(settings.getByText("alex@example.com")).toBeVisible();
  await settings.getByRole("textbox", { name: "New Jira API token" }).fill("fixture-replacement-token");
  await settings.getByRole("button", { name: "Update token", exact: true }).click();
  await expect(settings.getByRole("status")).toHaveText("API token updated. Sync resumed.");
  expect(updatedToken).toBe("fixture-replacement-token");
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settings).toHaveCount(0);
  for (const query of ["Settings", "Preferences"]) {
    await page.keyboard.press(`${mod}+k`);
    await page.getByRole("textbox", { name: "Search issues and commands", exact: true }).fill(query);
    await page.getByRole("menuitem", { name: /^Preferences/ }).click();
    await expect(settings.getByRole("heading", { name: "General", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
  }
  await page.getByRole("contentinfo").getByRole("button", { name: "Update token", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Jira connection", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
});

test("Settings › GitHub says whether pull requests can be read from GitHub, and how to fix it", async ({ page, app }) => {
  let status: object = { state: "missing" };
  let checks = 0;
  await page.route("**/api/github", (route) => {
    checks++;
    return route.fulfill({ json: status });
  });
  await app.seed({});
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  const settings = page.getByRole("dialog", { name: "Preferences", exact: true });
  await settings.getByRole("button", { name: "GitHub", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible();
  await expect(settings.getByText("Not connected", { exact: true })).toBeVisible();
  await expect(settings.locator("code", { hasText: "gh auth login" })).toBeVisible();
  expect(checks).toBe(1);

  // Signed in since: "Check again" reads it fresh and names the account.
  status = { state: "connected", account: "octo-work", source: "gh" };
  await settings.getByRole("button", { name: "Check again", exact: true }).click();
  await expect(settings.getByText("Connected as octo-work", { exact: true })).toBeVisible();
  await expect(settings.locator("code", { hasText: "gh auth switch" })).toBeVisible();
  await expect(settings.getByText("Not connected", { exact: true })).toHaveCount(0);
  expect(checks).toBe(2);

  // The next step: Close leaves Settings.
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  await expect(settings).toHaveCount(0);
});

test("at Linear's compact width Settings is a full page, and turns into the modal once the window is wider", async ({ page, app }) => {
  await page.setViewportSize({ width: 860, height: 800 });
  await app.seed({});
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  const settings = page.getByRole("dialog", { name: "Preferences", exact: true });
  expect(await settings.boundingBox()).toEqual({ x: 0, y: 0, width: 860, height: 800 });
  await expect(settings.getByRole("button", { name: "Settings menu" })).toBeVisible();

  // One step on: widening the window keeps Settings open as Linear's modal, and Escape closes it to the board.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(settings.getByRole("button", { name: "Close", exact: true })).toBeVisible();
  expect((await settings.boundingBox())!.width).toBe(1020);
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(page.locator("[data-selected='true']")).toHaveCount(1);
  await expect(page.locator("[data-focus-visible='true']")).toHaveCount(1);
});
