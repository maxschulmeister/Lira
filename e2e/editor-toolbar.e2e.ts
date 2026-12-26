import type { Page } from "@playwright/test";
import { expect, openIssue, test } from "./app";

const toolbar = (page: Page) => page.getByRole("toolbar", { name: "Description formatting" });

/** Types `text` as the description's first line and selects its last word. */
async function selectTyped(page: Page, text: string) {
  await openIssue(page, "E2E-1", "Example task 1", "To Do");
  const description = page.getByRole("textbox", { name: "Issue description" });
  await description.click();
  await page.keyboard.type(text);
  for (let i = 0; i < "words".length; i++) await page.keyboard.press("Shift+ArrowLeft");
  await expect(toolbar(page)).toBeVisible();
  return description;
}

/** Presses the page at a point, as a mouse does: Playwright's click waits for a disabled button to be enabled. */
async function pressAt(page: Page, box: { x: number; y: number } | null, dx: number, dy: number) {
  await page.mouse.click(box!.x + dx, box!.y + dy);
}

// A disabled button gets no mousedown, so a press on one used to blur the editor and take the toolbar away.
for (const [where, typed, button] of [
  ["Text style in a list", "- some words", /^Text style/],
  ["List in a heading", "# some words", "List"],
] as const)
  test(`pressing the disabled ${where} keeps the toolbar and the selection`, async ({ page }) => {
    const description = await selectTyped(page, typed);
    const disabled = toolbar(page).getByRole("button", { name: button });
    await expect(disabled).toBeDisabled();

    await pressAt(page, await disabled.boundingBox(), 12, 12);
    await expect(description).toBeFocused();
    await expect(toolbar(page)).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);

    // The selection is still live: the next press formats it.
    await toolbar(page).getByRole("button", { name: "Bold" }).click();
    await expect(description.locator("strong")).toHaveText("words");
  });

test("pressing the toolbar between its buttons keeps it, and Text style still styles the selection", async ({ page }) => {
  const description = await selectTyped(page, "some words");
  await pressAt(page, await toolbar(page).boundingBox(), 100, 2);
  await expect(description).toBeFocused();
  await expect(toolbar(page)).toBeVisible();

  await toolbar(page).getByRole("button", { name: /^Text style/ }).click();
  await page.getByRole("menu").getByText("Heading 2").click();
  await expect(description.locator("h2")).toHaveText("some words");
  await expect(description).toBeFocused();
  await expect(toolbar(page)).toBeVisible();
});
