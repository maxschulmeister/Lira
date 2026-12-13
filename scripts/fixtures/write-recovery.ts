/** Process-crash test host. All persistence is in the test's temporary directory; the only upstream is fake Jira. */
import { Database } from "bun:sqlite";
import { createJiraWrites } from "@lira/server/jira-writes";
import { JiraError, type JiraRequest } from "@lira/server/jira";
import { createWriteJournal, type WriteSubmission } from "@lira/server/write-journal";
import { writeLedger } from "@lira/server/write-ledger";

const db = new Database(process.env.RECOVERY_DB!);
db.run("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
const jira: JiraRequest = async (path, init = {}) => {
  const response = await fetch(process.env.RECOVERY_JIRA + path, init);
  if (!response.ok) throw new JiraError(init.method ?? "GET", path, response.status, await response.text());
  return response.status === 204 ? undefined : response.json();
};
const writes = createJiraWrites({ jira, ledger: writeLedger(db), estimates: () => [], refresh: async () => null, workflowPlace: () => undefined });
const journal = createWriteJournal({ db, scope: "synthetic", canWrite: () => process.env.RECOVERY_HELD !== "1", retryMs: 20,
  execute: async (input, bytes) => input.kind === "ops"
    ? writes.applyOps(input.key, input.ops, input.board, false, input.resend)
    : writes.uploadAttachment(input.key, new File([new Uint8Array(bytes ?? [])], input.name, { type: input.type }), input.client),
});
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  const url = new URL(req.url);
  if (req.method === "POST") {
    const body: { id: string; input: WriteSubmission; bytes?: number[] } = await req.json();
    return Response.json(journal.submit(body.id, body.input, body.bytes ? new Uint8Array(body.bytes) : null), { status: 202 });
  }
  return Response.json(journal.status(url.pathname.slice(1)) ?? null);
} });
process.stdout.write(`${server.port}\n`);
