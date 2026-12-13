import { expect, test } from "./app";
import type { Page } from "@playwright/test";

/**
 * A dropdown's position is decided when it opens, not by how tall it is at the moment. Filtering a
 * picker's search rebuilds its list, and a menu whose top is worked out from its own height slid up or
 * down the window as the list shrank (Lira's labels menu, which its report calls out for every
 * dropdown). These journeys type into pickers and require the whole menu, its left and its top alike,
 * to stay put.
 */

/** Enough labels that the picker is cut by the window and its list changes size on every keystroke. */
const LABELS = [
  ...Array.from({ length: 40 }, (_, i) => `alpha-label-${String(i).padStart(2, "0")}`),
  ...Array.from({ length: 10 }, (_, i) => `aisdlc-${String(i).padStart(2, "0")}`),
  "ai-sdlc",
  "ai-sdlc-check",
];

async function openIssue(page: Page, key: string, title: string) {
  await page
    .getByRole("grid", { name: "Todo" })
    .getByRole("row", { name: `${key} ${title}`, exact: true })
    .getByText(title, { exact: true })
    .click();
  const titleBox = page.getByRole("textbox", { name: "Issue title" });
  await expect(titleBox).toHaveValue(title);
  await titleBox.hover();
  return page.getByRole("complementary").filter({ has: titleBox });
}

/** Where a menu and its search row are, and how big the menu is: the things filtering must not move. */
type Box = {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  inputLeft: number;
  inputTop: number;
};

async function placed(menu: ReturnType<Page["getByRole"]>): Promise<Box> {
  const box = await menu.boundingBox();
  const input = await menu.locator("input").first().boundingBox();
  if (!box || !input) throw new Error("The menu is not laid out");
  return {
    left: Math.round(box.x),
    top: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
    right: Math.round(box.x + box.width),
    bottom: Math.round(box.y + box.height),
    inputLeft: Math.round(input.x),
    inputTop: Math.round(input.y),
  };
}

/** Every edge an open menu must hold: its own, and its search row's. */
function expectHeld(now: Box, opened: Box, when: string) {
  expect(Math.abs(now.left - opened.left), `menu left ${when}`).toBeLessThanOrEqual(1);
  expect(Math.abs(now.top - opened.top), `menu top ${when}`).toBeLessThanOrEqual(1);
  expect(Math.abs(now.inputLeft - opened.inputLeft), `search row left ${when}`).toBeLessThanOrEqual(1);
  expect(Math.abs(now.inputTop - opened.inputTop), `search row top ${when}`).toBeLessThanOrEqual(1);
}

test("25 a picker's menu and its search stay where they opened while the list filters", async ({ page, app }) => {
  // A short window, so the picker's list is cut by the window's edge and its height changes most on typing.
  await page.setViewportSize({ width: 1440, height: 700 });
  await app.seed({ writable: true, jiraEdits: true, catalog: { priorities: [], labels: LABELS, users: [], versions: [] } });
  await openIssue(page, "TEST-4", "Browser fixture 4");
  await page.keyboard.press("l");

  const menu = page.getByRole("dialog", { name: "Change labels" });
  await expect(menu).toBeVisible();
  const opened = await placed(menu);

  let previous = opened;
  for (const query of ["a", "ai", "ais", "aisd"]) {
    await page.keyboard.type(query.at(-1)!);
    await expect(menu.locator("input").first()).toHaveValue(query);
    const now = await placed(menu);
    expectHeld(now, opened, `after "${query}"`);
    previous = now;
  }
  // The list really did change size, so the checks above were made against a moving menu.
  expect(Math.abs(previous.height - opened.height)).toBeGreaterThan(15);
  // The menu is still whole: inside the window, its list cut at the bottom edge rather than moved off it.
  const height = await page.evaluate(() => innerHeight);
  expect(previous.bottom).toBeLessThanOrEqual(height - 11);

  // Clearing the filter grows the list back: the menu still does not move (the report's jump happened when it grew).
  for (let back = 0; back < 4; back++) await page.keyboard.press("Backspace");
  await expect(menu.locator("input").first()).toHaveValue("");
  expectHeld(await placed(menu), opened, "once the filter is cleared");
  await expect(page.locator('[data-surface="menu"]')).toHaveCount(1);

  // Escape still closes it and hands focus back to the page.
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("25 a picker's menu holds its whole box while a label is toggled, cut and filtered", async ({ page, app }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await app.seed({ writable: true, jiraEdits: true, catalog: { priorities: [], labels: LABELS, users: [], versions: [] } });
  const detail = await openIssue(page, "TEST-4", "Browser fixture 4");
  // No labels on the issue, so its first one replaces the Properties row the menu opens from: the
  // recording's jump, where the picker landed over the issue title instead of beside that row.
  await app.changeInJira({ key: "TEST-4", labels: [] });
  const pill = detail.locator("#prop-labels");
  await expect(pill).toHaveAttribute("title", /^Add labels/);
  await pill.click();

  const menu = page.getByRole("dialog", { name: "Change labels" });
  const search = menu.locator("input").first();
  await expect(menu).toBeVisible();
  const opened = await placed(menu);
  const anchor = await detail.locator("#prop-labels").elementHandle();
  expect(anchor).not.toBeNull();
  // Beside the row it opened from, never over the issue's title.
  expect(opened.left).toBeLessThan((await anchor!.boundingBox())!.x);

  await page.keyboard.type("tes");
  await expect(search).toHaveValue("tes");
  expectHeld(await placed(menu), opened, 'after "tes"');

  // Select the whole search and cut it, the recording's ⌘A ⌘X: nothing about the menu may move.
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+x");
  await expect(search).toHaveValue("");
  expectHeld(await placed(menu), opened, "after select-all and cut");

  // Toggle the label on with ⇧↩, which leaves the menu open. The Properties row becomes a chip plus a
  // "+", so the element the menu was anchored to is gone; the menu must not move with it.
  await page.keyboard.type("test");
  await expect(search).toHaveValue("test");
  await page.keyboard.press("Shift+Enter");
  await expect(menu.locator('[role="menuitemcheckbox"][aria-checked="true"]').first()).toBeVisible();
  expect(await anchor!.evaluate((node) => node.isConnected)).toBe(false);
  expectHeld(await placed(menu), opened, "after toggling the first label on");

  // A name no label matches: the list is the single "Create new label" row, the picker's narrow state.
  await page.keyboard.type("zzz");
  await expect(menu.getByText('Create new label: "testzzz"')).toBeVisible();
  const narrow = await placed(menu);
  expectHeld(narrow, opened, "with only Create new label left");
  // Both edges of the picker, and the row beside it, hold: these pickers keep the width their search row gives them, and the edge
  // beside the row is the one pinned should a row widen it (Linear: 207 -> 223 wide with its right edge held at 1431).
  expect(Math.abs(narrow.right - opened.right), "menu right edge").toBeLessThanOrEqual(1);
  // The list really did change size, so the box above held against a moving menu.
  expect(Math.abs(narrow.height - opened.height)).toBeGreaterThan(15);
  await expect(page.locator('[data-surface="menu"]')).toHaveCount(1);

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("25 the status picker keeps its place while its search filters the list", async ({ page, app }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await app.seed({ writable: true, jiraEdits: true });
  const detail = await openIssue(page, "TEST-4", "Browser fixture 4");
  await detail.getByRole("button", { name: "Todo", exact: true }).hover();
  await page.keyboard.press("s");

  const menu = page.getByRole("dialog", { name: "Change status" });
  const search = menu.locator("input").first();
  await expect(menu).toBeVisible();
  const opened = await placed(menu);
  for (const [query, key] of [
    ["d", "d"],
    ["do", "o"],
    ["doi", "i"],
  ] as const) {
    await page.keyboard.type(key);
    await expect(search).toHaveValue(query);
    expectHeld(await placed(menu), opened, `after "${query}"`);
  }
  // The same ⌘A ⌘X as the label picker, on a picker whose rows stay whole.
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+x");
  await expect(search).toHaveValue("");
  expectHeld(await placed(menu), opened, "after select-all and cut");
  await expect(page.locator('[data-surface="menu"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});
