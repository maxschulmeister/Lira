import { expect, test } from "./app";

test.use({ viewport: { width: 1440, height: 260 } });

test("a list pins the status groups below it, and a click on one scrolls to it and takes it out", async ({ page }) => {
  await page.goto("/board/1/all");
  await expect(page.getByRole("grid", { name: "To Do" }).getByRole("row").first()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+b");

  const strip = page.getByRole("navigation", { name: "Groups further down" });
  await expect(strip.getByRole("button", { name: /^Go to / })).toHaveText([/^In Progress/, /^Done/]);
  // It repeats headers the list has, so j/k never step into it.
  await page.keyboard.press("j");
  await expect(page.locator("[data-selected='true']")).toHaveCount(1);
  await expect(strip.locator("[data-selected]")).toHaveCount(0);

  await strip.getByRole("button", { name: "Go to Done, 1 issue" }).click();
  await expect(page.getByRole("button", { name: "Collapse Done" })).toBeInViewport();
  await expect(strip).toHaveCount(0);
});
