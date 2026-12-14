import { expect, test } from "./app";
import { fakeMacShell } from "./desktop-shell";

test("the desktop app keeps Lira in the background only after the user confirms, and turns it off in one step", async ({ page, app }) => {
  const shell = await fakeMacShell(page);
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  const settings = page.getByRole("dialog", { name: "Preferences" });
  const toggle = settings.getByRole("switch", { name: "Keep Lira running in the background" });
  const row = settings.getByText("Keep Lira running in the background", { exact: true });
  await expect(toggle).not.toBeChecked();

  // Cancel leaves it off and asks nothing of the app.
  await row.click();
  const confirm = page.getByRole("dialog", { name: "Keep Lira running in the background?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(toggle).not.toBeChecked();
  expect(await shell.calls()).toEqual([]);

  // Escape closes only the confirmation: Preferences stays open, the switch keeps focus, and it is still off.
  await row.click();
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(toggle).toBeFocused();
  await expect(toggle).not.toBeChecked();
  expect(await shell.calls()).toEqual([]);

  // Confirming installs the service once.
  await row.click();
  await page.getByRole("dialog", { name: "Keep Lira running in the background?" }).getByRole("button", { name: "Keep running" }).click();
  await expect(toggle).toBeChecked();
  expect(await shell.calls()).toEqual(["background:on"]);

  // One step on: turning it off needs no confirmation, and no dialog is left behind.
  await row.click();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByRole("dialog", { name: "Keep Lira running in the background?" })).toHaveCount(0);
  expect(await shell.calls()).toEqual(["background:on", "background:off"]);
});

test("in a browser, Preferences has no background setting", async ({ page, app }) => {
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  const settings = page.getByRole("dialog", { name: "Preferences" });
  await expect(settings.getByRole("heading", { name: "Automations and workflows" })).toBeVisible();
  await expect(settings.getByText("Desktop application")).toHaveCount(0);
});
