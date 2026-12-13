/**
 * Seeds a disposable app home the way an older Lira left it (old-cache.sql), with a Jira credential in the profile's
 * private record, for `bun run smoke:desktop`. The site is made up and never answers: the board must come from the
 * migrated cache alone.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialProfileKey, saveCredentials } from "@lira/server/credentials";

export const LAUNCH_ISSUE_KEY = "LCH-1";
export const LAUNCH_ISSUE_TITLE = "Kept from an older Lira";
export const LAUNCH_DONE_TITLE = "Finished before the upgrade";
export const LAUNCH_RECEIPT_CLIENT = "launch-fixture-client";

export async function seedOldHome(home: string, options: { site: string; port: number }): Promise<void> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "settings.json"), `${JSON.stringify({ site: options.site, boards: [1], port: options.port }, null, 2)}\n`);
  const db = new Database(join(home, "cache.db"), { create: true });
  try {
    db.exec(readFileSync(join(import.meta.dir, "old-cache.sql"), "utf8"));
  } finally {
    db.close();
  }
  await saveCredentials(credentialProfileKey(home), { email: "launch@example.test", token: "fixture-launch-token" });
}

export type MigratedHome = {
  issueColumns: string[];
  memberships: Array<{ key: string; board: number }>;
  slimText: number;
  metaKeys: string[];
  fields: string | undefined;
  receipts: string[];
  viewImports: string[];
};

/** What the server made of the old cache; read after the app quits. */
export function readMigratedHome(home: string): MigratedHome {
  const cache = new Database(join(home, "cache.db"), { readonly: true });
  const user = new Database(join(home, "user.db"), { readonly: true });
  try {
    return {
      issueColumns: cache.query<{ name: string }, []>("SELECT name FROM pragma_table_info('issues')").all().map((row) => row.name),
      memberships: cache.query<{ key: string; board: number }, []>("SELECT key, board FROM issue_boards ORDER BY key").all(),
      slimText: cache.query<{ n: number }, []>(
        "SELECT count(*) AS n FROM issues WHERE json_type(slim, '$.description') IS NOT NULL OR json_type(slim, '$.commentText') IS NOT NULL",
      ).get()!.n,
      metaKeys: cache.query<{ k: string }, []>("SELECT k FROM meta ORDER BY k").all().map((row) => row.k),
      fields: cache.query<{ v: string }, []>("SELECT v FROM meta WHERE k = 'fields:1'").get()?.v,
      receipts: user.query<{ client: string }, []>("SELECT client FROM created_issues").all().map((row) => row.client),
      viewImports: user.query<{ namespace: string }, []>("SELECT namespace FROM view_imports").all().map((row) => row.namespace),
    };
  } finally {
    cache.close();
    user.close();
  }
}
