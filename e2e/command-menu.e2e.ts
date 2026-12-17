import { expect, issueTitle, openBoard, test } from "./app";

test("⌘K finds an issue by words in its title and opens it", async ({ page }) => {
  await openBoard(page, "E2E-1", "Example task 1", "To Do");
  const menu = page.getByRole("dialog", { name: "Search issues and commands" });

  await page.keyboard.press("ControlOrMeta+k");
  await menu.getByRole("textbox", { name: "Search issues and commands" }).fill("task 3");
  await menu.getByRole("menuitem", { name: /^E2E-3 Example task 3/ }).click();

  await expect(menu).toHaveCount(0);
  await expect(page).toHaveURL(/[?&]issue=E2E-3$/);
  await expect(issueTitle(page)).toHaveValue("Example task 3");
});
