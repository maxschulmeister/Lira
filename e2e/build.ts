import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

/** Builds the server and web app once to dist/e2e. E2E_BINARY uses an existing standalone binary instead. */
export default function build() {
  if (process.env.E2E_BINARY) return;
  const built = spawnSync("bun", ["scripts/build-server.ts", "apps/server/src/index.ts", "dist/e2e"], {
    cwd: resolve(import.meta.dirname, ".."),
    stdio: "inherit",
  });
  if (built.status !== 0) throw new Error("The e2e server build failed.");
}
