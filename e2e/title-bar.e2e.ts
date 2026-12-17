import { expect, test } from "./app";
import { fakeMacShell } from "./desktop-shell";

const region = (locator: import("@playwright/test").Locator) =>
  locator.evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region"));

test("a browser tab keeps the plain sidebar: no title-bar row", async ({ page, app }) => {
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Go back" })).toHaveCount(0);
});

test("the macOS window's title bar: the sidebar row and page header drag it, and its arrows walk history", async ({ page, app }) => {
  await fakeMacShell(page);
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  const sidebar = page.getByRole("navigation", { name: "Main navigation" });
  const back = sidebar.getByRole("button", { name: "Go back" });
  const forward = sidebar.getByRole("button", { name: "Go forward" });
  await expect(back).toHaveCount(1);

  // The row and the header drag the window; what is clickable in them does not.
  expect(await region(page.locator(".title-bar-row"))).toBe("drag");
  expect(await region(page.locator("[data-page-header]").first())).toBe("drag");
  expect(await region(back)).toBe("no-drag");
  expect(await region(page.locator("[data-page-header] button").first())).toBe("no-drag");

  const board = page.url();
  await sidebar.getByRole("link", { name: "Inbox" }).click();
  await expect(page).not.toHaveURL(board);
  const inbox = page.url();
  await back.click();
  await expect(page).toHaveURL(board);
  await forward.click();
  await expect(page).toHaveURL(inbox);

  // A hidden sidebar leaves room for the traffic lights before the header's first control.
  await page.keyboard.press("Escape");
  await page.locator("body").click({ position: { x: 600, y: 400 } });
  await page.keyboard.press("[");
  const toggle = page.locator("[data-sidebar-toggle]");
  await expect(toggle).toBeVisible();
  expect((await toggle.boundingBox())!.x).toBeGreaterThanOrEqual(72);
});

test("the macOS window's Settings page: Back to app starts below the traffic lights, whose strip drags the window", async ({ page, app }) => {
  // Settings is a full page only in a narrow window (Linear's modal above 880px); the rail shows beside it below 768px.
  await page.setViewportSize({ width: 740, height: 800 });
  await fakeMacShell(page);
  await app.seed();
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  const settings = page.getByRole("dialog", { name: "Preferences" });
  const back = settings.getByRole("button", { name: "Back to app" });
  await expect(back).toBeVisible();
  // The traffic lights sit 23px down (apps/desktop/src/main.ts); Back to app starts under the 44px strip that holds them.
  expect((await back.boundingBox())!.y).toBeGreaterThanOrEqual(44);
  const strip = await page
    .locator(".settings-sidebar")
    .evaluate((el) => [getComputedStyle(el, "::before").height, getComputedStyle(el, "::before").getPropertyValue("-webkit-app-region")]);
  expect(strip).toEqual(["44px", "drag"]);
  await back.click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
});
