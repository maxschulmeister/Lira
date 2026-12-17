import { join, resolve } from "node:path";

const INSTANCE_NAME_RE = /^\w[\w.-]*$/;

export function isValidInstanceName(name: string): boolean {
  return INSTANCE_NAME_RE.test(name);
}

/** The profile folder a source script runs on. A bare word is refused, so a typo never makes a folder in the repo. */
export function instanceFolder(target: string): string {
  if (!target.includes("/")) throw new Error(`"${target}" isn't a folder path: give one with a "/", e.g. ./${target} or ~/${target}.`);
  return resolve(target);
}

/** A profile's durable folder (settings, user.db) and rebuildable cache folder. `default` is the app root itself. */
export function profileDirectories(dataRoot: string, cacheRoot: string, id: string) {
  return id === "default"
    ? { dataDir: dataRoot, cacheDir: cacheRoot }
    : { dataDir: join(dataRoot, "profiles", id), cacheDir: join(cacheRoot, "profiles", id) };
}
