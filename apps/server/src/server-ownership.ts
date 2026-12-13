// Adapted from pingdotgg/t3code@2306a1f2 apps/server/src/serverOwnership.ts
import { Database } from "bun:sqlite";
import { join, resolve } from "node:path";

export class ServerAlreadyRunningError extends Error {
  constructor(appRoot: string) {
    super(`A Lira server already owns ${appRoot} and did not answer discovery. Stop that server or use a separate app home.`);
    this.name = "ServerAlreadyRunningError";
  }
}

/** The OS releases the transaction on process exit, including SIGKILL. Never unlink the lock file. */
export function acquireServerOwnership(appRoot: string): Database {
  const db = new Database(join(appRoot, "server-owner.sqlite"), { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") {
      throw new ServerAlreadyRunningError(appRoot);
    }
    throw error;
  }
}

/** Identity used by the original CLI and /api/profiles. Keep the path spelling and hash stable. */
export const serverIdentity = (appRoot: string) => String(Bun.hash(resolve(appRoot)));
