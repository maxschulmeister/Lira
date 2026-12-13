import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const ENTRY_ENV = "LIRA_E2E_FIXTURE_ENTRY";

export function fixtureServerEntry(): string {
  const entry = process.env[ENTRY_ENV];
  if (!entry) throw new Error("The Playwright fixture build has not been initialized");
  return entry;
}

/** Build once per Playwright run, with paths relative to the repo root for Bun's static routes. */
export default function setup() {
  const dir = mkdtempSync(".e2e-fixture-");
  const clean = () => rmSync(dir, { recursive: true, force: true });
  try {
    execFileSync("bun", ["scripts/build-server.ts", "scripts/fixture-server.ts", dir], {
      stdio: "inherit",
    });
  } catch (error) {
    clean();
    throw error;
  }
  process.env[ENTRY_ENV] = join(dir, "fixture-server.js");
  return () => {
    delete process.env[ENTRY_ENV];
    clean();
  };
}
