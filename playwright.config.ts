import { defineConfig } from "@playwright/test";

/** User journeys on the real Lira server and web build (`bun run test:e2e`). Each test gets its own server, app home and
 *  Jira (e2e/app.ts): an in-memory fake by default, the personal sandbox site with `E2E_JIRA=sandbox`. */
const sandbox = process.env.E2E_JIRA === "sandbox";

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  // Only the journeys that write to Jira run on the sandbox; the rest never leave the app.
  grep: sandbox ? /@sandbox/ : undefined,
  globalSetup: "./e2e/build.ts",
  outputDir: "dist/e2e-results",
  // The sandbox's issues are shared, so its journeys take turns.
  workers: sandbox ? 1 : undefined,
  fullyParallel: !sandbox,
  retries: 0,
  timeout: sandbox ? 120_000 : 30_000,
  expect: { timeout: sandbox ? 30_000 : 10_000 },
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    viewport: { width: 1440, height: 900 },
    // A sandbox run keeps no traces or screenshots: they would hold the sandbox account's pages.
    trace: sandbox ? "off" : "retain-on-failure",
    screenshot: sandbox ? "off" : "only-on-failure",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
