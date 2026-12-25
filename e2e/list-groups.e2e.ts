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

test("the strip is right again after the window shrank while an issue covered the list", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto("/board/1/all");
  await expect(page.getByRole("grid", { name: "To Do" }).getByRole("row").first()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+b");
  await expect(page.getByRole("button", { name: "Collapse Done" })).toBeInViewport();

  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByRole("button", { name: "Collapse Done" })).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 260 });
  await page.goBack();
  await expect(page.getByRole("navigation", { name: "Groups further down" }).getByRole("button", { name: /^Go to / })).toHaveText([/^In Progress/, /^Done/]);
});

test("selecting an issue that two label groups show leaves the list where it is", async ({ page, jira }) => {
  await jira.labelInJira("E2E-1", ["alpha", "beta"]);
  for (const n of [2, 3, 4, 5, 6]) await jira.labelInJira(`E2E-${n}`, ["alpha"]);
  await page.goto("/board/1/all");
  await expect(page.getByRole("grid", { name: "To Do" }).getByRole("row").first()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+b");
  await page.getByRole("button", { name: "Display options" }).click();
  await page.getByRole("button", { name: "Grouping: Status", exact: true }).click();
  await page.getByRole("option", { name: "Label" }).click();
  await page.keyboard.press("Escape");
  const copies = page.getByRole("row", { name: /^E2E-1 / });
  await expect(copies).toHaveCount(2);

  await page.keyboard.press("j");
  await expect(copies.first()).toHaveAttribute("data-selected", "true");
  await expect(page.locator("[data-selected='true']")).toHaveCount(1);
  expect(await page.locator("[data-scroll-restoration-id='board-1']").evaluate((list) => list.scrollTop)).toBe(0);
});
