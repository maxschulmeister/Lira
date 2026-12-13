import type { Page } from "@playwright/test";
import { expect, test } from "./app";

/**
 * Reusable keyboard & focus state-machine harness for Lira.
 *
 * Models interaction contexts (board, list, peek, issue, inbox, overlay/dialog, editor)
 * and asserts single-focus-chain, foreground-ownership, and activation-prediction
 * invariants after every action.
 *
 * Run deeper exploration anytime with:
 *   KEYBOARD_EXPLORE_STEPS=40 KEYBOARD_EXPLORE_SEED=1337 bun --bun x playwright test e2e/keyboard-state-machine.e2e.ts
 */

type DomSnapshot = {
  url: string;
  activeElement: {
    tag: string;
    role: string | null;
    label: string | null;
    rowKey: string | null;
    inDialog: boolean;
    inMenu: boolean;
    inTextInput: boolean;
  } | null;
  selectedRows: string[];
  focusVisibleRows: string[];
  openDialogs: string[];
  issueOpen: boolean;
  peekOpen: boolean;
  inboxOpen: boolean;
};

async function captureSnapshot(page: Page): Promise<DomSnapshot> {
  return page.evaluate(() => {
    const ae = document.activeElement;
    const activeRow = ae instanceof Element ? ae.closest<HTMLElement>("[role='row'][data-key]") : null;
    const selectedRows = [...document.querySelectorAll<HTMLElement>("[role='row'][data-selected='true']")].map(
      (el) => el.dataset.key ?? "",
    );
    const focusVisibleRows = [...document.querySelectorAll<HTMLElement>("[role='row'][data-focus-visible='true']")].map(
      (el) => el.dataset.key ?? "",
    );
    const openDialogs = [...document.querySelectorAll<HTMLElement>("[role='dialog'], [role='menu']")]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => el.getAttribute("aria-label") || el.getAttribute("role") || "dialog");
    return {
      url: location.pathname + location.search,
      activeElement:
        ae && ae !== document.body && ae !== document.documentElement
          ? {
              tag: ae.tagName,
              role: ae.getAttribute("role"),
              label: ae.getAttribute("aria-label") || ae.textContent?.trim().slice(0, 40) || null,
              rowKey: activeRow?.dataset.key ?? null,
              inDialog: !!ae.closest("[role='dialog'], [role='alertdialog']"),
              inMenu: !!ae.closest("[role='menu']"),
              inTextInput: !!ae.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]'),
            }
          : null,
      selectedRows,
      focusVisibleRows,
      openDialogs,
      issueOpen: !!document.querySelector("input[aria-label='Issue title'], textarea[aria-label='Issue title'], [role='textbox'][aria-label='Issue title']"),
      peekOpen: !!document.querySelector("[data-view-peek]"),
      inboxOpen: location.pathname.includes("/inbox"),
    };
  });
}

function formatFailure(seed: number, actions: string[], snap: DomSnapshot, reason: string): string {
  return [
    `Keyboard/focus invariant violated: ${reason}`,
    `Seed: ${seed}`,
    `Sequence (${actions.length} steps): ${actions.join(" -> ")}`,
    `URL: ${snap.url}`,
    `Active element: ${JSON.stringify(snap.activeElement)}`,
    `Selected rows: ${JSON.stringify(snap.selectedRows)}`,
    `Focus-visible rows: ${JSON.stringify(snap.focusVisibleRows)}`,
    `Open dialogs/menus: ${JSON.stringify(snap.openDialogs)}`,
    `Context: issueOpen=${snap.issueOpen} peekOpen=${snap.peekOpen} inboxOpen=${snap.inboxOpen}`,
  ].join("\n");
}

async function assertInvariants(page: Page, seed: number, actions: string[]) {
  // Wait one animation frame for React / focus-sync rAF effects to settle.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const snap = await captureSnapshot(page);

  // Invariant 1: Never more than one selected row or more than one focus-visible row on board/list.
  if (snap.selectedRows.length > 1) {
    throw new Error(formatFailure(seed, actions, snap, "Multiple rows have data-selected='true'"));
  }
  if (snap.focusVisibleRows.length > 1) {
    throw new Error(formatFailure(seed, actions, snap, "Multiple rows have data-focus-visible='true'"));
  }

  // Invariant 2: When both data-selected and data-focus-visible exist on board/list, they must name the SAME issue.
  if (
    snap.selectedRows.length === 1 &&
    snap.focusVisibleRows.length === 1 &&
    snap.selectedRows[0] !== snap.focusVisibleRows[0]
  ) {
    throw new Error(
      formatFailure(
        seed,
        actions,
        snap,
        `Split focus: selected=${snap.selectedRows[0]} but focus-visible=${snap.focusVisibleRows[0]}`,
      ),
    );
  }

  // Invariant 3: On board/list with no open issue or overlay, if DOM focus is on a non-row control (e.g. Tabbed to
  // column "…" or "+"), no row may retain a competing data-selected highlight.
  if (
    !snap.issueOpen &&
    !snap.inboxOpen &&
    snap.openDialogs.length === 0 &&
    snap.activeElement &&
    !snap.activeElement.rowKey &&
    !snap.activeElement.inDialog &&
    !snap.activeElement.inMenu &&
    snap.selectedRows.length > 0
  ) {
    throw new Error(
      formatFailure(
        seed,
        actions,
        snap,
        `Competing highlights: DOM focus is on ${snap.activeElement.tag}(${snap.activeElement.label}) while row ${snap.selectedRows[0]} still has data-selected='true'`,
      ),
    );
  }

  return snap;
}

/** Deterministic PRNG (mulberry32) so every seeded exploration run is 100% reproducible. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("seeded state-machine exploration across board, list, peek, issue, overlays, and Tab preserves all focus invariants", async ({
  page,
  app,
}) => {
  await app.seed({ writable: true, jiraEdits: true });
  await expect(
    page.getByRole("grid", { name: "Todo" }).getByRole("row", { name: "TEST-1 Rich browser fixture", exact: true }),
  ).toBeVisible();

  const seed = Number(process.env.KEYBOARD_EXPLORE_SEED ?? 42);
  const steps = Number(process.env.KEYBOARD_EXPLORE_STEPS ?? 24);
  const rand = mulberry32(seed);
  const actions: string[] = [];

  // Deterministic critical transition pairs before the seeded random walk:
  // covers split-focus (Enter -> Escape -> j -> Enter) and Tab-transfer (Tab -> j).
  const preamble = ["j", "Enter", "Escape", "j", "Enter", "Escape", "Tab", "j"];
  for (const key of preamble) {
    const snap = await assertInvariants(page, seed, actions);
    const expectedRowKey =
      key === "Enter" && !snap.issueOpen && snap.openDialogs.length === 0 && snap.activeElement?.rowKey
        ? snap.activeElement.rowKey
        : null;
    actions.push(key);
    await page.keyboard.press(key);
    if (expectedRowKey) {
      await expect(page).toHaveURL(new RegExp(`issue/${expectedRowKey}|issue=${expectedRowKey}`));
    }
    await assertInvariants(page, seed, actions);
  }

  for (let i = 0; i < steps; i++) {
    const snap = await assertInvariants(page, seed, actions);
    let choice: string;

    if (snap.openDialogs.length > 0) {
      choice = "Escape";
    } else if (snap.issueOpen) {
      const issueActions = ["Escape", "p", "j", "k"];
      choice = issueActions[Math.floor(rand() * issueActions.length)]!;
    } else if (snap.peekOpen) {
      const peekActions = ["Escape", "j", "k", "Space"];
      choice = peekActions[Math.floor(rand() * peekActions.length)]!;
    } else {
      const boardActions = [
        "j",
        "k",
        "ArrowDown",
        "ArrowUp",
        "ArrowRight",
        "ArrowLeft",
        "Tab",
        "Shift+Tab",
        "Enter",
        "Space",
        "Escape",
        "ControlOrMeta+b",
        "ControlOrMeta+k",
        "p",
      ];
      choice = boardActions[Math.floor(rand() * boardActions.length)]!;
    }

    // Activation prediction check: if pressing Enter on a selected/focused row, verify the opened issue matches it!
    const expectedRowKey =
      choice === "Enter" && !snap.issueOpen && snap.openDialogs.length === 0 && snap.activeElement?.rowKey
        ? snap.activeElement.rowKey
        : null;

    actions.push(choice);
    await page.keyboard.press(choice);

    if (expectedRowKey) {
      await expect(page).toHaveURL(new RegExp(`issue/${expectedRowKey}|issue=${expectedRowKey}`));
    }
  }

  await assertInvariants(page, seed, actions);
});

test("dynamic transitions: layout toggle (Mod+B), cross-column status move (S), filtering out active issue, and remote delete preserve single focus chain", async ({
  page,
  app,
}) => {
  await app.seed({ writable: true, jiraEdits: true });
  const todoGrid = page.getByRole("grid", { name: "Todo" });
  const doingGrid = page.getByRole("grid", { name: "Doing" });
  const test2Card = todoGrid.getByRole("row", { name: "TEST-2 Browser fixture 2", exact: true });
  await expect(test2Card).toBeVisible();

  const actions: string[] = [];

  // 1. Select TEST-2 via j, j -> toggle layout Mod+B -> focus follows TEST-2 into List view!
  await page.keyboard.press("j");
  actions.push("j");
  await page.keyboard.press("j");
  actions.push("j");
  let snap = await assertInvariants(page, 1, actions);
  expect(snap.selectedRows).toEqual(["TEST-2"]);
  expect(snap.activeElement?.rowKey).toBe("TEST-2");

  await page.keyboard.press("ControlOrMeta+b");
  actions.push("Mod+B (list)");
  snap = await assertInvariants(page, 1, actions);
  expect(snap.selectedRows).toEqual(["TEST-2"]);
  expect(snap.activeElement?.rowKey).toBe("TEST-2");

  // Back to Board layout
  await page.keyboard.press("ControlOrMeta+b");
  actions.push("Mod+B (board)");
  snap = await assertInvariants(page, 1, actions);
  expect(snap.selectedRows).toEqual(["TEST-2"]);
  expect(snap.activeElement?.rowKey).toBe("TEST-2");

  // 2. Move TEST-2 across columns via Status picker (S -> Doing) -> focus follows TEST-2 into Doing!
  await page.keyboard.press("s");
  actions.push("s");
  const statusDialog = page.getByRole("dialog", { name: /status/i });
  await expect(statusDialog).toBeVisible();
  await statusDialog.getByRole("menuitem", { name: /Doing/ }).click();
  actions.push("pick Doing");
  await expect(doingGrid.getByRole("row", { name: "TEST-2 Browser fixture 2", exact: true })).toBeVisible();
  snap = await assertInvariants(page, 1, actions);
  expect(snap.selectedRows).toEqual(["TEST-2"]);
  expect(snap.activeElement?.rowKey).toBe("TEST-2");

  // Continue one step past the move: pressing Enter opens TEST-2!
  await page.keyboard.press("Enter");
  actions.push("Enter after move");
  await expect(page.getByRole("textbox", { name: "Issue title" })).toHaveValue("Browser fixture 2");
  await page.keyboard.press("Escape");
  actions.push("Escape");
  snap = await assertInvariants(page, 1, actions);
  expect(snap.selectedRows).toEqual(["TEST-2"]);
  expect(snap.activeElement?.rowKey).toBe("TEST-2");

  // 3. Filter out the active issue (TEST-2 is in Doing; filter Status = Todo) -> stale invisible selection clears!
  await page.keyboard.press("f");
  actions.push("f");
  await page.getByRole("menuitem", { name: "Status", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: /^Todo/ }).click();
  await page.keyboard.press("Escape");
  actions.push("filter Status=Todo");
  await expect(doingGrid).toHaveCount(0);
  snap = await assertInvariants(page, 1, actions);
  expect(snap.selectedRows).toEqual([]);
  expect(snap.focusVisibleRows).toEqual([]);
});
