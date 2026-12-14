import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Identifies an app root, including when opened through a symlink. A root that does not exist yet (a first launch)
 * is identified by its resolved path: nothing can be running from it, and the desktop app creates it before serving.
 */
export function appRootIdentity(appRoot: string): string {
  let path: string;
  try {
    path = realpathSync.native(appRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    path = resolve(appRoot);
  }
  return createHash("sha256").update(path).digest("hex");
}
