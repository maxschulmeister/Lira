import { test as base, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { FakeJiraInfo } from "./fake-jira";
import { fakeJira, type Jira } from "./jira";

export { expect };

const repo = resolve(import.meta.dirname, "..");
const READINESS_PATH = "/.well-known/lira/readiness";

/** A free loopback port outside the installed app's window (4747–4756), the dev server (4800) and 6000. */
async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((done, fail) => {
      const probe = createServer();
      probe.once("error", fail);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => (typeof address === "object" && address ? done(address.port) : fail(new Error("no port"))));
      });
    });
    if (port !== 6000 && port !== 4800 && (port < 4747 || port > 4756)) return port;
  }
}

/** Starts `command` and resolves with it and its first stdout line. */
function firstLine(child: ChildProcess, what: string): Promise<string> {
  return new Promise((done, fail) => {
    createInterface({ input: child.stdout! }).once("line", done);
    child.once("exit", (code) => fail(new Error(`${what} exited (${code}) before it was ready`)));
  });
}

function stop(child: ChildProcess | undefined) {
  if (child?.exitCode === null) child.kill("SIGTERM");
  return new Promise<void>((done) => (child?.exitCode !== null ? done() : child.once("exit", () => done())));
}

export type Lira = {
  /** Where the app answers. */
  url: string;
  /** Restarts the server on the same home, as quitting and reopening the app does. */
  restart(): Promise<void>;
};

type Options = {
  /** Start on an empty app home with no Jira account, as a first install does. */
  firstRun: boolean;
};

/** Every test gets its own fake Jira, app home and Lira server, built by e2e/build.ts. After the test it reports any Jira
 *  request the fake had no answer for, so a gap in the fake shows up next to the journey that hit it. */
export const test = base.extend<Options & { lira: Lira; jira: Jira; fake: FakeJiraInfo }>({
  firstRun: [false, { option: true }],

  // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this pattern; this one has none.
  fake: async ({}, use, testInfo) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "lira-e2e-jira-"));
    const child = spawn("bun", ["e2e/fake-jira.ts", root], { cwd: repo, stdio: ["ignore", "pipe", "inherit"] });
    const info = JSON.parse(await firstLine(child, "the fake Jira")) as FakeJiraInfo;
    await use(info);
    const missed = (await (await fetch(`${info.api}/__fake/missed`)).json()) as string[];
    if (missed.length) testInfo.annotations.push({ type: "fake Jira had no answer for", description: [...new Set(missed)].join(", ") });
    await stop(child);
    rmSync(root, { recursive: true, force: true });
  },

  jira: async ({ fake }, use) => {
    await use(fakeJira(fake));
  },

  lira: async ({ fake, firstRun }, use, testInfo) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "lira-e2e-"));
    const home = join(root, "home");
    mkdirSync(join(root, "gh"), { recursive: true });
    if (!firstRun) {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "settings.json"), JSON.stringify({ site: fake.site, boards: [1], writes: true }));
    }
    const port = await freePort();
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      LIRA_HOME: home,
      LIRA_KEYCHAIN: "off",
      PORT: String(port),
      NODE_ENV: "production",
      NODE_EXTRA_CA_CERTS: fake.caFile,
      GITHUB_PR_SOURCES: "off",
      GH_CONFIG_DIR: join(root, "gh"),
      ...(firstRun ? {} : { JIRA_EMAIL: fake.email, JIRA_TOKEN: fake.token }),
    };
    const log: string[] = [];
    let server: ChildProcess | undefined;
    const start = async () => {
      server = spawn("bun", ["dist/e2e/index.js"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
      for (const stream of [server.stdout!, server.stderr!]) stream.on("data", (chunk) => log.push(String(chunk)));
      const url = `http://127.0.0.1:${port}`;
      for (const deadline = Date.now() + 20_000; ; ) {
        if (server.exitCode !== null) throw new Error(`Lira exited (${server.exitCode}):\n${log.join("")}`);
        const ready = await fetch(url + READINESS_PATH).then((r) => r.ok, () => false);
        if (ready) return;
        if (Date.now() > deadline) throw new Error(`Lira did not answer on ${url}:\n${log.join("")}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    await start();
    await use({
      url: `http://127.0.0.1:${port}`,
      restart: async () => {
        await stop(server);
        await start();
      },
    });
    await stop(server);
    if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach("server log", { body: log.join("") });
    rmSync(root, { recursive: true, force: true });
  },

  baseURL: async ({ lira }, use) => {
    await use(lira.url);
  },
});

export const saveStatus = (page: Page) => page.getByRole("status", { name: "Jira save status" });
export const issueTitle = (page: Page) => page.getByRole("textbox", { name: "Issue title" });
/** A card on the board, in the column named for its status. */
export const card = (page: Page, key: string, title: string, column: string) =>
  page.getByRole("grid", { name: column }).getByRole("row", { name: `${key} ${title}`, exact: true });

/** Opens the board's All issues view and answers the card for `key`. */
export async function openBoard(page: Page, key: string, title: string, column: string) {
  await page.goto("/board/1/all");
  const row = card(page, key, title, column);
  await expect(row).toBeVisible();
  return row;
}

export async function openIssue(page: Page, key: string, title: string, column: string) {
  await (await openBoard(page, key, title, column)).getByText(title, { exact: true }).click();
  await expect(issueTitle(page)).toHaveValue(title);
}

/** Types a new title in the open issue and leaves the field, which saves it. */
export async function retitle(page: Page, title: string) {
  await issueTitle(page).fill(title);
  await issueTitle(page).press("Tab");
}

/** The app resends a failed write after 5 s (apps/web/src/state/outbox.ts), and a comment delete waits out a 10 s undo. */
export const RESEND = { timeout: 20_000 };
