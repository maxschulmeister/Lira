import { startOrDiscover } from "./launcher";
import { readSavedPort, resolveInstancePaths } from "./cli/env";
import { DEFAULT_PORT, portNumber } from "./config";

const paths = resolveInstancePaths();
const pinned = portNumber(Number(process.env.PORT));
const { url, kind } = await startOrDiscover({
  paths, port: pinned ?? readSavedPort(paths.appRoot) ?? DEFAULT_PORT,
  fallback: pinned === undefined, profileId: "default", development: process.env.NODE_ENV !== "production",
});
if (kind === "attached") console.log(`lira is already running on ${url}`);
