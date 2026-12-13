import type { Page } from "@playwright/test";
import { expect, test } from "./app";
import { percentile, readDataset } from "./speed";
import { searchFixture } from "../scripts/fixtures/search";
import { queryCases, scanIssues } from "../scripts/search-benchmark";
import { shorthandKey, SEARCH_FILTER_FIELDS, SEARCH_ORDERINGS } from "@localboard/shared/issue-search-query";

const palette = (page: Page) => page.getByRole("dialog", { name: "Search issues and commands" });
const title = (page: Page) => page.getByRole("textbox", { name: "Issue title" });
const column = (page: Page, name: string, key: string, summary: string) =>
  page.getByRole("grid", { name }).getByRole("row", { name: `${key} ${summary}`, exact: true });

/** Opens ⌘K once the board has loaded (a key pressed before then goes to the page). */
async function openPalette(page: Page) {
  await expect(column(page, "Todo", "TEST-1", "Rich browser fixture")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette(page)).toBeVisible();
  return palette(page).getByRole("textbox", { name: "Search issues and commands" });
}

test("49. changing the open issue's status from ⌘K moves it and writes the status to Jira", async ({ page, app }) => {
  await app.seed({ writable: true });
  await column(page, "Todo", "TEST-2", "Browser fixture 2").getByText("Browser fixture 2", { exact: true }).click();
  await expect(title(page)).toHaveValue("Browser fixture 2");
  await openPalette(page);

  await palette(page).getByRole("menuitem", { name: "Change status…", exact: true }).click();
  await palette(page).getByRole("menuitem", { name: /^Doing\b/ }).click();

  await expect(palette(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Doing", exact: true })).toBeVisible();
  await expect(column(page, "Doing", "TEST-2", "Browser fixture 2")).toBeVisible();
  await expect(column(page, "Todo", "TEST-2", "Browser fixture 2")).toHaveCount(0);
  await expect.poll(app.jiraWrites).toEqual([{ key: "TEST-2", ops: [{ op: "status", status: "doing" }] }]);
  expect((await app.jiraIssue("TEST-2")).issue.status).toBe("doing");

  await page.reload();
  await expect(title(page)).toHaveValue("Browser fixture 2");
  await expect(page.getByRole("button", { name: "Doing", exact: true })).toBeVisible();
  await expect(column(page, "Doing", "TEST-2", "Browser fixture 2")).toBeVisible();
  await expect(column(page, "Todo", "TEST-2", "Browser fixture 2")).toHaveCount(0);
});

test("50. ⌘K finds an issue by words from its title or by its key, and opens it", async ({ page, app }) => {
  await app.seed();
  const search = await openPalette(page);

  await search.fill("fixture 5");
  const results = palette(page).getByRole("menuitem");
  await expect(results).toHaveCount(1);
  await expect(results).toHaveText(/^TEST-5\s*Browser fixture 5/);
  await results.click();
  await expect(palette(page)).toHaveCount(0);
  await expect(title(page)).toHaveValue("Browser fixture 5");

  await page.keyboard.press("Escape");
  await expect(title(page)).toHaveCount(0);
  await openPalette(page);
  await search.fill("TEST-6");
  await expect(results.first()).toHaveText(/^TEST-6\s*Browser fixture 6/);
  await search.press("Enter");
  await expect(palette(page)).toHaveCount(0);
  await expect(title(page)).toHaveValue("Browser fixture 6");
});

test("51. a Jira issue link pasted into ⌘K puts that issue first, and Enter opens it", async ({ page, app }) => {
  await app.seed();
  const search = await openPalette(page);
  const results = palette(page).getByRole("menuitem");

  // Another Jira site's link names no issue here, even when the key matches one.
  await search.fill("https://partner.atlassian.net/browse/TEST-5");
  await expect(results).toHaveText(["No issues found for this link"]);

  await search.fill("https://example.atlassian.net/browse/TEST-5");
  await expect(results.first()).toHaveText(/^TEST-5\s*Browser fixture 5/);
  await search.press("Enter");
  await expect(palette(page)).toHaveCount(0);
  await expect(title(page)).toHaveValue("Browser fixture 5");
  expect(new URL(page.url()).searchParams.get("issue")).toBe("TEST-5");
});

async function openSearch(page: Page) {
  await expect(column(page, "Todo", "TEST-1", "Rich browser fixture")).toBeVisible();
  await page.keyboard.press("/");
  const dialog = page.getByRole("dialog", { name: "Search issues" });
  await expect(dialog).toBeVisible();
  return { dialog, search: dialog.getByRole("textbox", { name: "Search issues" }) };
}

test("Search Jira lists unmirrored issues once and keeps one only when opened", async ({ page, app }) => {
  await app.seed({ remoteSearchIssues: true });
  const { dialog, search } = await openSearch(page);
  await search.fill("browser fixture");
  const local = dialog.getByRole("menuitem", { name: "TEST-2 Browser fixture 2", exact: true });
  const remote = dialog.getByRole("menuitem", { name: /^FAR-1 Browser fixture outside the mirror/ });
  await expect(local).toBeVisible();
  await expect(remote).toBeVisible();
  await expect(local).toHaveCount(1);
  expect((await app.requests()).some(({ path }) => path.startsWith("/rest/api/3/search/jql?"))).toBe(true);

  await search.press("Alt+ArrowDown");
  await search.press("ArrowUp");
  await expect(dialog.locator(".menu-item[data-focused]")).toContainText("FAR-1");
  await search.press("ArrowRight");
  await expect(dialog.getByRole("complementary", { name: "Quick look" })).toContainText("A release checklist kept in Jira.");
  expect((await app.requests()).some(({ path }) => path === "/api/issues/FAR-1")).toBe(false);
  await search.press("ArrowLeft");
  await search.press("Enter");
  await expect(title(page)).toHaveValue("Browser fixture outside the mirror");
  expect((await app.requests()).some(({ path }) => path === "/api/issues/FAR-1")).toBe(true);
});

test("Search filters narrow local and Jira results together", async ({ page, app }) => {
  await app.seed({ remoteSearchIssues: true, epics: true });
  const { dialog, search } = await openSearch(page);
  await search.fill("browser fixture");
  await expect(dialog.getByRole("menuitem", { name: /FAR-2/ })).toBeVisible();

  async function filter(field: string, value: string) {
    await dialog.getByRole("button", { name: /^(Filter|Add another filter)$/ }).click();
    await page.getByRole("menuitem", { name: field, exact: true }).click();
    await page.getByRole("menuitem", { name: value, exact: true }).click();
  }
  await filter("Assignee", "Alex");
  await filter("Epic", "Fixture epic");
  await filter("Type", "Task");
  await expect(dialog.getByRole("button", { name: "Assignee value" })).toContainText("Alex");
  await expect(dialog.getByRole("button", { name: "Epic value" })).toContainText("Fixture epic");
  await expect(dialog.getByRole("button", { name: "Type value" })).toContainText("Task");
  await expect(dialog.getByRole("menuitem", { name: /TEST-2 Browser fixture 2/ })).toBeVisible();
  await expect(dialog.getByRole("menuitem", { name: /FAR-1/ })).toBeVisible();
  await expect(dialog.getByRole("menuitem", { name: /FAR-2|TEST-3/ })).toHaveCount(0);

  const calls = (await app.requests()).filter(({ path }) => path.startsWith("/rest/api/3/search/jql?"));
  const jql = new URL(calls.at(-1)!.path, "http://localhost").searchParams.get("jql");
  expect(jql).toContain('assignee IN ("alex")');
  expect(jql).toContain('parent IN ("TEST-7")');
  expect(jql).toContain('issuetype IN ("Task")');
});

test("Quick look respects the search caret and More actions returns to the palette on Escape", async ({ page, app }) => {
  await app.seed();
  for (const opener of [openPalette, async (page: Page) => (await openSearch(page)).search]) {
    const search = await opener(page);
    await search.fill("fixture 5");
    await search.evaluate((node) => { if (node instanceof HTMLInputElement) node.setSelectionRange(2, 2); });
    await search.press("ArrowRight");
    const peek = page.getByRole("complementary", { name: "Quick look" });
    await expect(peek).toHaveCount(0);
    await search.evaluate((node) => { if (node instanceof HTMLInputElement) node.setSelectionRange(node.value.length, node.value.length); });
    await search.press("ArrowRight");
    await expect(peek).toContainText("Browser fixture 5");
    await search.press("Alt+Enter");
    await expect(page.getByRole("dialog", { name: "More actions" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "More actions" })).toHaveCount(0);
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(peek).toHaveCount(0);
    // Live Linear dismisses the whole palette when Escape is pressed with quick look open.
    await expect(search).toHaveCount(0);
  }
});

test("Local Search stays usable while Jira is loading and when Jira fails", async ({ page, app }) => {
  await app.seed();
  const { dialog, search } = await openSearch(page);
  const failed = Promise.withResolvers<void>();
  await page.route("**/api/search?*", async (route) => {
    await failed.promise;
    await route.abort();
  });
  await search.fill("fixture 5");
  const result = dialog.getByRole("menuitem", { name: /TEST-5 Browser fixture 5/ });
  try {
    await expect(result).toBeVisible();
    await expect(dialog.getByText("Searching Jira…")).toBeVisible();
  } finally {
    failed.resolve();
  }
  await expect(dialog.getByText("Jira search is unavailable")).toBeVisible();
  await result.click();
  await expect(title(page)).toHaveValue("Browser fixture 5");
});

test("Search and Find in view include deferred issue descriptions and comments", async ({ page, app }) => {
  const release = Promise.withResolvers<void>();
  await page.route("**/api/search-text", async (route) => {
    await release.promise;
    await route.fulfill({ json: { "TEST-2": ["Deferred description", "Deferred comment"] } });
  });
  await page.route("**/api/search?*", (route) => route.abort());
  await app.seed();
  // Jira holds the text the held search-text answer serves, so a full read of TEST-2 (a result's preview) agrees with it.
  await app.changeInJira({ key: "TEST-2", description: "Deferred description", comment: { body: "Deferred comment" }, unseen: true });
  const { dialog, search } = await openSearch(page);
  try {
    await search.fill("deferred comment");
    await expect(dialog.getByText("Loading descriptions and comments…")).toBeVisible();
  } finally {
    release.resolve();
  }
  await expect(dialog.getByRole("menuitem", { name: "TEST-2 Browser fixture 2" })).toBeVisible();
  await search.fill("deferred description");
  await expect(dialog.getByRole("menuitem", { name: "TEST-2 Browser fixture 2" })).toBeVisible();

  await search.press("Escape");
  // The live-matched exit keeps the dialog modal until its 200ms fade completes.
  await expect(dialog).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("searchbox", { name: "Find in view…" }).fill("deferred comment");
  await expect(column(page, "Todo", "TEST-2", "Browser fixture 2")).toBeVisible();
  await expect(column(page, "Todo", "TEST-1", "Rich browser fixture")).toHaveCount(0);
});

test("Search stays current when Jira edits, adds and deletes an issue", async ({ page, app }) => {
  const connected = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/events");
  await app.seed({ writable: true });
  await connected;
  await page.route("**/api/search?*", (route) => route.fulfill({ json: [] }));
  const { dialog, search } = await openSearch(page);
  const issue = (key: string) => dialog.locator(`[role=menuitem][data-value="${key}"]`);
  await search.fill("browser fixture 2");
  await expect(issue("TEST-2")).toBeVisible();

  await app.changeInJira({ key: "TEST-2", summary: "New deployment checklist" });
  await expect(issue("TEST-2")).toHaveCount(0);
  await search.fill("deployment checklist");
  await expect(issue("TEST-2")).toBeVisible();

  await app.changeInJira({ key: "TEST-40", summary: "Staging deployment checklist" });
  await expect(issue("TEST-40")).toBeVisible();
  await app.changeInJira({ key: "TEST-40", delete: true });
  await expect(issue("TEST-40")).toHaveCount(0);
});

test("Search commits results for 50 queries on 3,100 issues across two boards", async ({ page, app, fixtureUrl }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(5_000);
  const rows = searchFixture();
  const queries = queryCases(rows);
  await page.route("**/api/search?*", (route) => route.fulfill({ json: [] }));
  await app.seed({ searchCorpus: true });
  const data = await readDataset(fixtureUrl);
  expect(data.boards.map(({ keys }) => keys.length)).toEqual([1550, 1550]);
  await expect(page.getByRole("grid").getByRole("row").first()).toBeVisible();

  await page.keyboard.press("ControlOrMeta+k");
  const commands = palette(page).getByRole("textbox");
  for (const [query, key] of [["quasar boundary", "OPS-1467"], ["zephyr_41", "PLAT-803"]]) {
    await commands.fill(query!);
    await expect(palette(page).locator(`[data-value="${key}"]`)).toBeVisible();
  }
  await commands.press("Escape");
  await expect(palette(page)).toHaveCount(0);
  await page.keyboard.press("/");
  const dialog = page.getByRole("dialog", { name: "Search issues" });
  const search = dialog.getByRole("textbox", { name: "Search issues" });

  const samples: number[] = [];
  for (const { q, ordering, issues, filters } of queries) {
    for (const filter of filters ?? []) {
      const label = SEARCH_FILTER_FIELDS.find(([field]) => field === filter.field)![1];
      for (const value of filter.values) {
        await dialog.getByRole("button", { name: /^(Filter|Add another filter)$/ }).click();
        await page.getByRole("menuitem", { name: label, exact: true }).click();
        if (filter.field === "epic") {
          await page.getByRole("textbox", { name: "Find epic" }).fill(rows.find(({ key }) => key === value)!.summary);
        }
        const valueLabel = filter.field === "assignee"
          ? rows.find(({ assignee }) => assignee?.id === value)?.assignee?.name
          : filter.field === "board" ? "Second board"
            : filter.field === "epic" ? rows.find(({ key }) => key === value)?.summary : value;
        await page.getByRole("menuitem", { name: valueLabel, exact: true }).click();
      }
      if (filter.op === "isNot") {
        await dialog.getByRole("button", { name: `${label} operator` }).click();
        await page.getByRole("menuitem", { name: "is not", exact: true }).click();
      }
    }
    if (ordering) {
      await dialog.getByRole("button", { name: /Ordering/ }).click();
      await page.getByRole("option", { name: SEARCH_ORDERINGS.find(([key]) => key === ordering)![1] }).click();
    }

    const named = shorthandKey(q);
    const lifted = named && issues.has(named) ? named : undefined;
    const result = scanIssues(issues, q, ordering).filter(({ key }) => key !== lifted);
    const heading = result.length ? `Issues (${result.length === 50 ? "top 50" : result.length})` : null;
    await search.fill(q ? q.slice(0, -1) : "z");
    const ready = await page.evaluate(({ q, heading, key }) => {
      const dialog = document.querySelector('[role=dialog][aria-label="Search issues"]');
      const input = dialog?.querySelector<HTMLInputElement>('input[aria-label="Search issues"]');
      const list = dialog?.querySelector(".menu-list");
      if (!input || !list) throw new Error("Search UI is unavailable");
      const done = () => {
        const titles = [...list.querySelectorAll(".menu-group-header")];
        const group = titles.find((title) => title.textContent?.startsWith("Issues ("));
        return input.value === q && (heading === null ? !group : group?.textContent === heading) &&
          (!key || !!list.querySelector(`[data-value="${key}"]`));
      };
      let observer: MutationObserver | undefined;
      let event: Event | undefined;
      let frame: number | undefined;
      let resolve: (value: number) => void;
      const sample = new Promise<number>((done) => { resolve = done; });
      const check = () => {
        if (!event || !done()) return;
        observer?.disconnect();
        if (frame !== undefined) cancelAnimationFrame(frame);
        resolve(performance.now() - event.timeStamp);
      };
      input.addEventListener("input", (e) => {
        if (!e.isTrusted) return;
        event = e;
        observer = new MutationObserver(check);
        observer.observe(list, { childList: true, subtree: true, characterData: true, attributes: true });
        frame = requestAnimationFrame(check);
      }, { once: true });
      window.addEventListener("input", () => queueMicrotask(check), { once: true });
      Object.assign(window, { searchLatencySample: sample });
      return !done();
    }, { q, heading, key: lifted ?? result[0]?.key });
    expect(ready, q).toBe(true);
    if (q) await page.keyboard.insertText(q.at(-1)!);
    else await search.press("Backspace");
    samples.push(await page.evaluate((query) => Promise.race([
      Reflect.get(window, "searchLatencySample") as Promise<number>,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error(`Search never rendered: ${query}`)), 2_000)),
    ]), q));
    for (const filter of filters ?? []) {
      const label = SEARCH_FILTER_FIELDS.find(([field]) => field === filter.field)![1];
      await dialog.getByRole("button", { name: `Remove ${label} filter` }).click();
    }
  }
  expect(samples).toHaveLength(50);
  const stats = { min: Math.min(...samples), median: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: Math.max(...samples) };
  console.log("Search input to DOM commit (ms)", stats);
  await test.info().attach("search-latency", { body: JSON.stringify({ stats, samples }), contentType: "application/json" });
});
