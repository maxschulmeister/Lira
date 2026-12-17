/**
 * A synthetic Jira Cloud site on loopback HTTPS for `bun run dev:desktop`. The app keeps its production Jira transport;
 * only the remote end is fake. Keys, names and text are made up.
 */
import { join } from "node:path";

export type DesktopJira = {
  /** The https site origin to save as the profile's `site`. */
  site: string;
  /** The self-signed certificate, for the child's NODE_EXTRA_CA_CERTS only. */
  caFile: string;
  email: string;
  token: string;
  /** Authenticated requests per accepted token. */
  tokensUsed: Map<string, number>;
  /** Attachment uploads Jira accepted, in order, with a SHA-256 of the bytes that arrived. */
  uploads: Array<{ key: string; name: string; size: number; sha256: string }>;
  /** Issue edits Jira accepted (`writes` only), in order. */
  edits: Array<{ key: string; fields: Record<string, unknown> }>;
  /** Takes the site off the network (connections refused) until `online()`; the port stays reserved for it. */
  offline(): Promise<void>;
  online(): void;
  stop(): Promise<void>;
};

export const SYNTHETIC_ISSUE_TITLE = "Synthetic desktop issue";
const EMAIL = "desktop@example.test";
const TOKEN = "fixture-desktop-token";

async function selfSignedCertificate(directory: string): Promise<{ cert: string; key: string }> {
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const openssl = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
    "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-keyout", key, "-out", cert,
  ], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  if (await openssl.exited !== 0) {
    throw new Error(`openssl could not create the fixture certificate:\n${await new Response(openssl.stderr).text()}`);
  }
  return { cert, key };
}

/** `issues` synthetic issues on one board; `writes` also accepts attachment uploads and summary edits (only ever into
 *  this fake). `tokens` are further API tokens it accepts for the same email (rotation checks); `tokensUsed` counts the
 *  authenticated requests per token. */
export async function startDesktopJira(
  directory: string,
  options: { issues?: number; writes?: boolean; tokens?: string[] } = {},
): Promise<DesktopJira> {
  const { cert, key } = await selfSignedCertificate(directory);
  const accepted = new Map([TOKEN, ...(options.tokens ?? [])].map((token) => [`Basic ${btoa(`${EMAIL}:${token}`)}`, token]));
  const tokensUsed = new Map<string, number>();
  const status = { id: "1", name: "To Do", statusCategory: { key: "new", name: "To Do" } };
  const board = { id: 1, name: "Synthetic board", location: { projectKey: "SYN", projectId: 1, name: "Synthetic" } };
  type Attachment = { id: string; filename: string; size: number; mimeType: string; created: string; author: { accountId: string } };
  const attachments = new Map<string, Attachment[]>();
  const uploads: DesktopJira["uploads"] = [];
  const edits: DesktopJira["edits"] = [];
  const contents = new Map<string, { bytes: Blob; type: string }>();
  const issues = Array.from({ length: options.issues ?? 1 }, (_, index) => ({
    id: String(index + 1), key: `SYN-${index + 1}`,
    fields: {
      summary: index === 0 ? SYNTHETIC_ISSUE_TITLE : `${SYNTHETIC_ISSUE_TITLE} ${index + 1}`,
      labels: [],
      watches: { watchCount: 0 },
      status,
      issuetype: { id: "1", name: "Task", hierarchyLevel: 0 },
      project: { id: "1", key: "SYN", name: "Synthetic" },
      updated: "2026-01-01T00:00:00.000Z",
      created: "2026-01-01T00:00:00.000Z",
    },
  }));
  const withAttachments = (issue: (typeof issues)[number]) =>
    ({ ...issue, fields: { ...issue.fields, attachment: attachments.get(issue.key) ?? [] } });

  const serve = (port: number) => Bun.serve({
    hostname: "127.0.0.1",
    port,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    async fetch(req) {
      const { pathname: path, searchParams } = new URL(req.url);
      if (path === "/_edge/tenant_info") return Response.json({});
      const token = accepted.get(req.headers.get("Authorization") ?? "");
      if (token === undefined) return new Response(null, { status: 401 });
      tokensUsed.set(token, (tokensUsed.get(token) ?? 0) + 1);
      const upload = /^\/rest\/api\/3\/issue\/(SYN-\d+)\/attachments$/.exec(path);
      if (options.writes && upload && req.method === "POST") {
        const file = (await req.formData()).get("file");
        if (!(file instanceof File)) return new Response(null, { status: 400 });
        const bytes = new Uint8Array(await file.arrayBuffer());
        const key = upload[1]!;
        const made: Attachment = {
          id: String(10_000 + uploads.length), filename: file.name, size: bytes.byteLength,
          mimeType: file.type || "application/octet-stream", created: new Date().toISOString(), author: { accountId: "1" },
        };
        attachments.set(key, [...(attachments.get(key) ?? []), made]);
        contents.set(made.id, { bytes: new Blob([bytes]), type: made.mimeType });
        uploads.push({ key, name: file.name, size: bytes.byteLength, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
        return Response.json([made]);
      }
      const edit = /^\/rest\/api\/3\/issue\/(SYN-\d+)$/.exec(path);
      const edited = edit && issues.find((candidate) => candidate.key === edit[1]);
      if (options.writes && edited && req.method === "PUT") {
        const body = await req.json() as { fields?: Record<string, unknown> };
        const fields = body.fields ?? {};
        if (typeof fields.summary === "string") edited.fields.summary = fields.summary;
        edited.fields.updated = new Date().toISOString();
        edits.push({ key: edited.key, fields });
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && path === "/rest/api/3/changelog/bulkfetch")
        return Response.json({ issueChangeLogs: [] });
      // Otherwise only GET reads are answered; anything else falls through to 404.
      if (req.method !== "GET") {
        console.error(`dev:desktop fixture has no ${req.method} ${path}`);
        return new Response(null, { status: 404 });
      }
      if (path === "/rest/api/3/myself") return Response.json({ accountId: "1", displayName: "Desktop Dev" });
      if (/^\/rest\/api\/3\/issue\/SYN-\d+\/remotelink$/.test(path)) return Response.json([]);
      if (path === "/rest/api/3/field") return Response.json([]);
      if (path === "/rest/api/3/status") return Response.json([status]);
      if (path === "/rest/agile/1.0/board") return Response.json({ values: [board], isLast: true });
      if (path === "/rest/agile/1.0/board/1") return Response.json(board);
      if (path === "/rest/agile/1.0/board/1/configuration") {
        return Response.json({ ...board, columnConfig: { columns: [{ name: status.name, statuses: [{ id: status.id }] }] } });
      }
      if (path === "/rest/agile/1.0/board/1/issue") {
        const startAt = Number(searchParams.get("startAt") ?? 0);
        const maxResults = Number(searchParams.get("maxResults") ?? 100);
        return Response.json({ startAt, maxResults, total: issues.length,
          issues: issues.slice(startAt, startAt + maxResults).map(withAttachments) });
      }
      const content = /^\/rest\/api\/3\/attachment\/content\/(\d+)$/.exec(path);
      const stored = content && contents.get(content[1]!);
      if (stored) return new Response(stored.bytes, { headers: { "Content-Type": stored.type } });
      const read = /^\/rest\/api\/3\/issue\/(SYN-\d+)$/.exec(path);
      const issue = read && issues.find((candidate) => candidate.key === read[1]);
      if (issue) return Response.json(withAttachments(issue));
      return new Response(null, { status: 404 });
    },
  });
  let server: ReturnType<typeof serve> | undefined = serve(0);
  const port = Number(server.port);

  return {
    site: `https://127.0.0.1:${port}`,
    caFile: cert,
    email: EMAIL,
    token: TOKEN,
    tokensUsed,
    uploads,
    edits,
    offline: async () => {
      await server?.stop(true);
      server = undefined;
    },
    online: () => {
      server ??= serve(port);
    },
    stop: async () => {
      await server?.stop(true);
      server = undefined;
    },
  };
}
