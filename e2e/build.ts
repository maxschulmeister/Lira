import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

/** Builds the server and web app once, the way a release does, to dist/e2e. Every test runs its own copy of that build. */
export default function build() {
  const built = spawnSync("bun", ["scripts/build-server.ts", "apps/server/src/index.ts", "dist/e2e"], {
    cwd: resolve(import.meta.dirname, ".."),
    stdio: "inherit",
  });
  if (built.status !== 0) throw new Error("The e2e server build failed.");
}
