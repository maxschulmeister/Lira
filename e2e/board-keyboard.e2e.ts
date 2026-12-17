import type { Page } from "@playwright/test";
import { expect, issueTitle, test } from "./app";

/** The board's one selected row and one focus ring, by the row's name. */
async function expectOnlySelected(page: Page, name: string) {
  const selected = page.locator("[data-selected='true']");
  await expect(selected).toHaveCount(1);
  await expect(selected).toHaveAccessibleName(new RegExp(`^${name}`));
  await expect(page.locator("[data-focus-visible='true']")).toHaveCount(1);
}

test("j and k move one selection, Enter opens the issue, Escape comes back to it, and j carries on from there", async ({ page }) => {
  await page.goto("/board/1/all");
  await expect(page.getByRole("grid", { name: "To Do" }).getByRole("row").first()).toBeVisible();

  await page.keyboard.press("j");
  await expectOnlySelected(page, "E2E-1");
  await page.keyboard.press("j");
  await expectOnlySelected(page, "E2E-2");
  await page.keyboard.press("k");
  await expectOnlySelected(page, "E2E-1");

  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/[?&]issue=E2E-1$/);
  await expect(issueTitle(page)).toHaveValue("Example task 1");

  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/board\/1\/all$/);
  await expectOnlySelected(page, "E2E-1");

  await page.keyboard.press("j");
  await expectOnlySelected(page, "E2E-2");
});
