import { expect, test } from "./app";

test("unconfigured server opens Setup Wizard, validates Jira credentials, picks spaces, and launches straight into the board", async ({
  page,
  app,
}) => {
  await app.seed({ needsSetup: true });

  await expect(page.getByRole("heading", { name: "Lira" })).toBeVisible();
  await expect(page.getByText("Connect your Jira Cloud account to get started.")).toBeVisible();

  const siteInput = page.getByLabel("Jira site");
  const emailInput = page.getByLabel("Atlassian email");
  const tokenInput = page.getByLabel("Jira API token");

  // Wrong token surfaces an inline error and stays on Step 1.
  await siteInput.fill("example.atlassian.net");
  await emailInput.fill("dev@example.com");
  await tokenInput.fill("bad-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toContainText("rejected your email and API token (401)");

  // Valid token connects and advances to Step 2 with searchable Jira spaces.
  await tokenInput.fill("good-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Connected to example.atlassian.net")).toBeVisible();

  const list = page.getByRole("listbox", { name: "Jira boards" });
  await expect(list.getByRole("option", { name: /Browser audit/i })).toBeVisible();
  await expect(list.getByRole("option", { name: /Second board/i })).toBeVisible();

  // Filter and select both boards.
  await page.getByRole("textbox", { name: "Search boards or paste a Jira board link or ID" }).fill("TEST2");
  await expect(list.getByRole("option")).toHaveCount(1);
  await list.getByRole("option", { name: /Second board/i }).click();
  await expect(page.getByText("1 board selected")).toBeVisible();

  // The fixture reports no keychain: the token can only go to the private file.
  const storage = page.getByRole("button", { name: /^Keep API token in: / });
  await expect(storage).toHaveAccessibleName("Keep API token in: Private file");
  await expect(storage).toBeDisabled();
  await expect(page.getByText("Plain text in a file only your user account can read.")).toBeVisible();

  // Launch transitions straight into the live board with no page reload.
  await page.getByRole("button", { name: "Launch Lira" }).click();
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Second board" }),
  ).toBeVisible();
  await expect(page.getByRole("contentinfo")).toContainText("Edits write to Jira");
});

test("a setup screen left open in a second tab moves on once setup finishes in the first, with no error", async ({
  page,
  app,
}) => {
  await app.seed({ needsSetup: true });
  const second = await page.context().newPage();
  await second.goto(page.url());
  await expect(second.getByText("Connect your Jira Cloud account to get started.")).toBeVisible();

  // Both tabs reach the space picker; the first one launches.
  for (const tab of [page, second]) {
    await tab.getByLabel("Jira site").fill("example.atlassian.net");
    await tab.getByLabel("Atlassian email").fill("dev@example.com");
    await tab.getByLabel("Jira API token").fill("good-token");
    await tab.getByRole("button", { name: "Continue" }).click();
    await tab.getByRole("listbox", { name: "Jira boards" }).getByRole("option", { name: /Second board/i }).click();
  }
  await page.getByRole("button", { name: "Launch Lira" }).click();
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();

  // The stale tab's Launch lands on the board instead of a raw 404 error.
  await second.getByRole("button", { name: "Launch Lira" }).click();
  await expect(second.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();
  await expect(second.getByRole("alert")).toHaveCount(0);
  // One step past: the board works (the sidebar lists the chosen space).
  await expect(
    second.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Second board" }),
  ).toBeVisible();
  await second.close();
});

test("an idle setup screen in another tab leaves setup by itself when setup finishes elsewhere", async ({ page, app }) => {
  await app.seed({ needsSetup: true });
  const second = await page.context().newPage();
  await second.goto(page.url());
  await expect(second.getByText("Connect your Jira Cloud account to get started.")).toBeVisible();

  await page.getByLabel("Jira site").fill("example.atlassian.net");
  await page.getByLabel("Atlassian email").fill("dev@example.com");
  await page.getByLabel("Jira API token").fill("good-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("listbox", { name: "Jira boards" }).getByRole("option", { name: /Second board/i }).click();
  await page.getByRole("button", { name: "Launch Lira" }).click();
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();

  // Untouched, the second tab notices within its next status check.
  await second.bringToFront();
  await expect(second.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible({ timeout: 10_000 });
  await expect(second.getByText("Connect your Jira Cloud account to get started.")).toHaveCount(0);
  await second.close();
});

test("setup offers the system keychain where the server has one, and sends the chosen store", async ({ page, app }) => {
  await app.seed({ needsSetup: true });
  // The fixture has no keychain; report one the way a server run by bun does (silent, so it is the default).
  const stores = { credentialStore: "keychain", recommendedStore: "keychain", keychainAvailable: true, keychainPromptsOnUpdate: false };
  for (const path of ["**/api/client", "**/api/setup/status"]) {
    await page.route(path, async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      await route.fulfill({ response, json: body.needsSetup ? { ...body, ...stores } : body });
    });
  }
  await page.route("**/api/boot", (route) => route.fulfill({ status: 404, body: "" }));
  let sentStore: unknown;
  await page.route("**/api/setup/complete", async (route) => {
    sentStore = (route.request().postDataJSON() as { credentialStore?: unknown }).credentialStore;
    await route.continue();
  });
  await page.reload();

  await page.getByLabel("Jira site").fill("example.atlassian.net");
  await page.getByLabel("Atlassian email").fill("dev@example.com");
  await page.getByLabel("Jira API token").fill("good-token");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("listbox", { name: "Jira boards" }).getByRole("option", { name: /Second board/i }).click();

  const storage = page.getByRole("button", { name: /^Keep API token in: / });
  await expect(storage).toHaveAccessibleName("Keep API token in: System keychain");
  await expect(page.getByText("Encrypted by your system keychain.")).toBeVisible();
  await storage.click();
  const choices = page.getByRole("listbox", { name: "Keep API token in" });
  await expect(choices.getByRole("option")).toHaveText(["System keychain", "Private file"]);
  await choices.getByRole("option", { name: "Private file" }).click();
  await expect(storage).toHaveAccessibleName("Keep API token in: Private file");
  await expect(storage).toBeFocused();
  await expect(page.getByText("Plain text in a file only your user account can read.")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("setup-token-storage.png") });

  // One step past: Launch sends the chosen store and lands on the board.
  await page.getByRole("button", { name: "Launch Lira" }).click();
  await expect(page.getByRole("grid", { name: "Todo" }).getByRole("row").first()).toBeVisible();
  expect(sentStore).toBe("file");
});
