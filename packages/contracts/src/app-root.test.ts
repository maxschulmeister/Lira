import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appRootIdentity } from "./app-root";

test("a missing app root (first launch) still has an identity, and keeps it once created", () => {
  const base = mkdtempSync(join(tmpdir(), "lira-app-root-"));
  try {
    // Under a real path, as the desktop app's own root is (Application Support has no symlinks).
    const root = join(realpathSync(base), "Lira");
    const before = appRootIdentity(root);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    mkdirSync(root);
    expect(appRootIdentity(root)).toBe(before);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
