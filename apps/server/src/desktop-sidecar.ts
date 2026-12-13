// Adapted from pingdotgg/t3code@2306a1f2 apps/server/src/bootstrap.ts
import { createReadStream, writeFileSync } from "node:fs";
import {
  DESKTOP_BOOTSTRAP_FD,
  parseDesktopBootstrap,
  readDesktopMessage,
  type DesktopBootstrapReply,
} from "@lira/contracts/desktop-bootstrap";
import { readSavedPort, resolveInstancePaths } from "./cli/env";
import { DEFAULT_PORT } from "./config";
import { startOrDiscover } from "./launcher";

export async function runDesktopSidecar(): Promise<void> {
  const fd = DESKTOP_BOOTSTRAP_FD;
  const pipe = createReadStream("", { fd, autoClose: false });
  const bootstrap = await readDesktopMessage(pipe, AbortSignal.timeout(10_000));
  const { home, port, development } = parseDesktopBootstrap(bootstrap);

  // The pipe remains open for the owned sidecar, including while the server is starting.
  pipe.once("end", () => process.exit(0));
  pipe.once("error", () => process.exit(1));

  const paths = resolveInstancePaths({ home });
  const result = await startOrDiscover({
    paths,
    port: port ?? readSavedPort(paths.appRoot) ?? DEFAULT_PORT,
    fallback: port === undefined,
    profileId: "default",
    development,
    ownerKind: "desktop",
  });
  const reply: DesktopBootstrapReply = result.readiness
    ? { kind: result.kind, readiness: result.readiness }
    : { kind: "legacy" };
  writeFileSync(fd, JSON.stringify(reply) + "\n");
  if (result.kind === "attached") pipe.destroy();
}
