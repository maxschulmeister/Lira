import { expect, test } from "./app";
import { fakeMacShell } from "./desktop-shell";

const mod = process.platform === "darwin" ? "Meta" : "Control";

/** ⌘K, type, Enter: the palette closes and the command runs. */
async function checkFromCommandMenu(page: import("@playwright/test").Page, query = "check for updates") {
  await page.keyboard.press(`${mod}+k`);
  const palette = page.getByRole("dialog", { name: "Search issues and commands" });
  await palette.getByRole("textbox", { name: "Search issues and commands" }).fill(query);
  await expect(palette.getByRole("menuitem").first()).toHaveText(/Check for updates/);
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
}

test("⌘K's Check for updates answers in a toast, and its Update installs what it found", async ({ page, app }) => {
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  const toasts = page.getByRole("region", { name: /^Notifications/ });

  await checkFromCommandMenu(page);
  await expect(toasts.getByText("Lira is up to date")).toBeVisible();
  await expect(toasts.getByText("You have the newest version, 1.0.0.")).toBeVisible();

  // A release lands: "update" finds the command too, and the toast offers the version.
  await app.release("1.1.0");
  await checkFromCommandMenu(page, "update");
  await expect(toasts.getByText("Update available")).toBeVisible();
  await expect(toasts.getByText("Lira 1.1.0 is available.")).toBeVisible();

  // One step on: the toast's Update installs it, as the sidebar pill shows, and the board keeps one focus.
  await toasts.getByRole("button", { name: "Update", exact: true }).click();
  await expect(page.locator(".sidebar-update")).toHaveText(/Updating…/);
  await page.keyboard.press("j");
  await expect(page.locator("[data-selected='true']")).toHaveCount(1);
});

test("in the desktop app, ⌘K's Check for updates asks the app's updater, and the toast downloads what it found", async ({ page, app }) => {
  const shell = await fakeMacShell(page);
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();

  await checkFromCommandMenu(page);
  await expect.poll(shell.calls).toEqual(["check"]);
  // The updater answers the check the user asked for with its new state.
  await shell.pushUpdate({ userCheck: 1, status: "available", availableVersion: "1.1.0" });
  const toasts = page.getByRole("region", { name: /^Notifications/ });
  await expect(toasts.getByText("Lira 1.1.0 is available.")).toBeVisible();
  await toasts.getByRole("button", { name: "Download", exact: true }).click();
  expect(await shell.calls()).toEqual(["check", "download"]);
});
