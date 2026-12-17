import { expect, test } from "./app";
import { fakeMacShell } from "./desktop-shell";

test("the app menu's Settings… (⌘,) opens Preferences, and the board keeps one focus after Escape", async ({ page, app }) => {
  const shell = await fakeMacShell(page);
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  const settings = page.getByRole("dialog", { name: "Preferences" });

  // An open command menu keeps the keys, as it does for G then S.
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Search issues and commands" });
  await expect(palette).toBeVisible();
  await shell.openSettings();
  await expect(settings).toHaveCount(0);
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);

  await shell.openSettings();
  await expect(settings).toBeVisible();
  // Pressing it again with Preferences open changes nothing.
  await shell.openSettings();
  await expect(settings).toHaveCount(1);

  // One step on: Escape closes it and j selects exactly one row.
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await page.keyboard.press("j");
  await expect(page.locator("[data-selected='true']")).toHaveCount(1);
  await expect(page.locator("[data-focus-visible='true']")).toHaveCount(1);
});
