import { expect, test } from "./app";
import type { RenderSnapshot } from "@lira/web/lib/render-counts";

const SEED = {
  writable: true,
  jiraEdits: true,
  subtask: true,
  epics: true,
  pullRequests: true,
  bulk: 20,
};

async function resetRenderCounts(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    window.renderCounter?.reset();
  });
}

async function readRenderCounts(page: import("@playwright/test").Page): Promise<RenderSnapshot> {
  return page.evaluate(() => {
    const snap = window.renderCounter?.snapshot();
    if (!snap) throw new Error("window.renderCounter is not installed");
    return snap;
  });
}

function keysOf(map: Record<string, number> | undefined): string[] {
  return Object.keys(map ?? {}).sort();
}

test.describe("render isolation (only what changed re-renders)", () => {
  test.beforeEach(async ({ page, app, fixtureUrl }) => {
    await app.seed(SEED);
    await page.goto(`${fixtureUrl}/board/1/all`);
    await expect(page.getByRole("grid", { name: "Todo" })).toBeVisible();
    await expect(page.getByRole("grid", { name: "Doing" })).toBeVisible();
    await expect(page.getByRole("grid", { name: "Done" })).toBeVisible();
    // Let initial layout, ResizeObserver height measurements, and idle effects settle.
    await page.waitForTimeout(300);
  });

  test("moving 1 card between columns re-renders only that card and the 2 columns it moves between", async ({ page }) => {
    const toCol = "Doing";

    // Select the first card via `j` so it becomes the active selection, then open the status picker with `s`.
    await page.keyboard.press("j");
    const picked = await page.evaluate(() => {
      const el = document.querySelector("[role=row][data-selected=true], [role=row][aria-selected=true]");
      const col = el?.closest<HTMLElement>("[data-board-column]")?.dataset.boardColumn ?? null;
      return { key: el?.getAttribute("data-key") ?? null, col };
    });
    expect(picked.key).toBeTruthy();
    expect(picked.col).toBeTruthy();
    const targetKey = picked.key!;
    const fromCol = picked.col!;
    expect(fromCol).not.toBe(toCol);

    await page.keyboard.press("s");
    const statusMenu = page.getByRole("dialog", { name: "Change status" });
    await expect(statusMenu).toBeVisible();

    // Start counting right before pressing digit 3 to move the card into Doing.
    await resetRenderCounts(page);
    await page.keyboard.press("3");

    // Wait for the card to appear in the target column.
    await expect(page.getByRole("grid", { name: toCol }).locator(`[data-key="${targetKey}"]`)).toBeVisible();
    // Allow any trailing microtasks / effects / store commits to flush.
    await page.waitForTimeout(150);

    const counts = await readRenderCounts(page);

    // Chrome & sidebar must not re-render at all.
    expect(counts.components.Shell ?? 0, "Shell should not re-render").toBe(0);
    expect(counts.components.Sidebar ?? 0, "Sidebar should not re-render").toBe(0);
    expect(counts.components.ViewFavorites ?? 0, "ViewFavorites should not re-render").toBe(0);
    expect(counts.components.BoardHeader ?? 0, "BoardHeader should not re-render").toBe(0);
    expect(counts.components.BoardBreadcrumbs ?? 0, "BoardBreadcrumbs should not re-render").toBe(0);

    // Only the 2 columns involved in the move may re-render.
    expect(keysOf(counts.byKey.ColumnView), "Only source and destination ColumnView should re-render").toEqual(
      [fromCol, toCol].sort(),
    );
    expect(keysOf(counts.byKey.ColumnHeading), "Only source and destination ColumnHeading should re-render").toEqual(
      [fromCol, toCol].sort(),
    );

    // Only the moved card may re-render (no untouched cards in any column, including source/dest).
    expect(keysOf(counts.byKey.BoardCard), "Only the moved BoardCard should re-render").toEqual([targetKey]);
    expect(keysOf(counts.byKey.SubIssueBadge), "Only the moved card's SubIssueBadge may re-render").toEqual(
      counts.byKey.SubIssueBadge?.[targetKey] ? [targetKey] : [],
    );
    expect(keysOf(counts.byKey.ProjectBadge), "Only the moved card's ProjectBadge may re-render").toEqual(
      counts.byKey.ProjectBadge?.[targetKey] ? [targetKey] : [],
    );
    expect(keysOf(counts.byKey.PullRequestBadge), "Only the moved card's PullRequestBadge may re-render").toEqual(
      counts.byKey.PullRequestBadge?.[targetKey] ? [targetKey] : [],
    );
  });

  test("single-card SSE delta (summary/priority change) re-renders only that card and zero columns", async ({ page, app }) => {
    const col = "Todo";
    const firstRow = page.getByRole("grid", { name: col }).locator("[role=row][data-key]").first();
    await expect(firstRow).toBeVisible();
    const targetKey = (await firstRow.getAttribute("data-key"))!;
    expect(targetKey).toBeTruthy();

    await resetRenderCounts(page);

    const updatedSummary = "SSE delta updated summary";
    await app.changeInJira({ key: targetKey, summary: updatedSummary, priority: "High" });

    // Wait for the card in the DOM to reflect the SSE delta, including its accessible row name.
    const row = page.getByRole("grid", { name: col }).locator(`[data-key="${targetKey}"]`);
    await expect(row).toContainText(updatedSummary);
    await expect(row).toHaveAttribute("aria-label", `${targetKey} ${updatedSummary}`);
    await page.waitForTimeout(150);

    const counts = await readRenderCounts(page);

    // Chrome & sidebar must not re-render at all.
    expect(counts.components.Shell ?? 0, "Shell should not re-render").toBe(0);
    expect(counts.components.Sidebar ?? 0, "Sidebar should not re-render").toBe(0);
    expect(counts.components.ViewFavorites ?? 0, "ViewFavorites should not re-render").toBe(0);
    expect(counts.components.BoardHeader ?? 0, "BoardHeader should not re-render").toBe(0);
    expect(counts.components.BoardBreadcrumbs ?? 0, "BoardBreadcrumbs should not re-render").toBe(0);

    // Count and order did not change: ZERO columns should re-render.
    expect(keysOf(counts.byKey.ColumnView), "No ColumnView should re-render for in-place SSE delta").toEqual([]);
    expect(keysOf(counts.byKey.ColumnHeading), "No ColumnHeading should re-render for in-place SSE delta").toEqual([]);

    // Only the updated card should re-render.
    expect(keysOf(counts.byKey.BoardCard), "Only the updated BoardCard should re-render").toEqual([targetKey]);
    expect(keysOf(counts.byKey.SubIssueBadge), "Only the updated card's SubIssueBadge may re-render").toEqual(
      counts.byKey.SubIssueBadge?.[targetKey] ? [targetKey] : [],
    );
    expect(keysOf(counts.byKey.ProjectBadge), "Only the updated card's ProjectBadge may re-render").toEqual(
      counts.byKey.ProjectBadge?.[targetKey] ? [targetKey] : [],
    );
    expect(keysOf(counts.byKey.PullRequestBadge), "Only the updated card's PullRequestBadge may re-render").toEqual(
      counts.byKey.PullRequestBadge?.[targetKey] ? [targetKey] : [],
    );
  });

  test("single-card SSE delta (status move) re-renders only that card and the 2 columns it moves between", async ({ page, app }) => {
    const fromCol = "Todo";
    const toCol = "Review";
    const firstRow = page.getByRole("grid", { name: fromCol }).locator("[role=row][data-key]").first();
    await expect(firstRow).toBeVisible();
    const targetKey = (await firstRow.getAttribute("data-key"))!;
    expect(targetKey).toBeTruthy();

    await resetRenderCounts(page);

    await app.changeInJira({ key: targetKey, status: "review" });

    await expect(page.getByRole("grid", { name: toCol }).locator(`[data-key="${targetKey}"]`)).toBeVisible();
    await page.waitForTimeout(150);

    const counts = await readRenderCounts(page);

    expect(counts.components.Shell ?? 0, "Shell should not re-render").toBe(0);
    expect(counts.components.Sidebar ?? 0, "Sidebar should not re-render").toBe(0);
    expect(counts.components.ViewFavorites ?? 0, "ViewFavorites should not re-render").toBe(0);
    expect(counts.components.BoardHeader ?? 0, "BoardHeader should not re-render").toBe(0);
    expect(counts.components.BoardBreadcrumbs ?? 0, "BoardBreadcrumbs should not re-render").toBe(0);

    expect(keysOf(counts.byKey.ColumnView), "Only source and destination ColumnView should re-render").toEqual(
      [fromCol, toCol].sort(),
    );
    expect(keysOf(counts.byKey.ColumnHeading), "Only source and destination ColumnHeading should re-render").toEqual(
      [fromCol, toCol].sort(),
    );
    expect(keysOf(counts.byKey.BoardCard), "Only the moved BoardCard should re-render").toEqual([targetKey]);
  });

  test("list layout: single-card SSE delta re-renders only that IssueRow and zero ListGroups", async ({ page, app }) => {
    await page.keyboard.press("ControlOrMeta+b");
    const col = "Todo";
    const firstRow = page.getByRole("grid", { name: col }).locator("[role=row][data-key]").first();
    await expect(firstRow).toBeVisible();
    const targetKey = (await firstRow.getAttribute("data-key"))!;
    expect(targetKey).toBeTruthy();
    await page.waitForTimeout(150);

    await resetRenderCounts(page);

    const updatedSummary = "List SSE delta updated summary";
    await app.changeInJira({ key: targetKey, summary: updatedSummary });

    const row = page.getByRole("grid", { name: col }).locator(`[data-key="${targetKey}"]`);
    await expect(row).toContainText(updatedSummary);
    await expect(row).toHaveAttribute("aria-label", `${targetKey} ${updatedSummary}`);
    await page.waitForTimeout(150);

    const counts = await readRenderCounts(page);

    expect(counts.components.Shell ?? 0, "Shell should not re-render").toBe(0);
    expect(counts.components.Sidebar ?? 0, "Sidebar should not re-render").toBe(0);
    expect(counts.components.ViewFavorites ?? 0, "ViewFavorites should not re-render").toBe(0);
    expect(counts.components.BoardHeader ?? 0, "BoardHeader should not re-render").toBe(0);
    expect(counts.components.BoardBreadcrumbs ?? 0, "BoardBreadcrumbs should not re-render").toBe(0);
    expect(keysOf(counts.byKey.ListGroup), "No ListGroup should re-render for in-place SSE delta").toEqual([]);
    expect(keysOf(counts.byKey.IssueRow), "Only the updated IssueRow should re-render").toEqual([targetKey]);
  });
});
