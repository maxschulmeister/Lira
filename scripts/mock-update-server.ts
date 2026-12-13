// Adapted from pingdotgg/t3code@2306a1f2 scripts/mock-update-server.ts
/**
 * `bun scripts/mock-update-server.ts`: a loopback update feed for testing the desktop updater. It serves the files of one
 * release directory (default `release-mock/` at the repo root, or LIRA_DESKTOP_MOCK_UPDATE_SERVER_ROOT) on
 * 127.0.0.1 at LIRA_DESKTOP_MOCK_UPDATE_SERVER_PORT (default: one the OS picks, printed on start). Point a packaged
 * app at it with LIRA_DESKTOP_MOCK_UPDATES=1 and the same port variable; stage the release there with
 * `bun scripts/stage-release.ts` (latest-mac.yml, the ZIP it names and their blockmaps).
 *
 * Only existing regular files under the root are served; anything else, a path escaping the root or a symlink out of
 * it is a 404. Single byte ranges are honoured (electron-updater's resumed and differential downloads); a multi-range
 * request gets the whole file, which makes electron-updater fall back to a full download.
 */
import { realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

/** The installed Lira's port window, the user's 6000, and T3's default (often taken by other dev servers). */
const RESERVED_PORTS = new Set([6000, 3000, 4800, ...Array.from({ length: 10 }, (_, i) => 4747 + i)]);

export type MockUpdateRequest = { path: string; status: number; range?: string };

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/");
}

/** The real path of the file a request names, or undefined when it is not a servable file under the root. */
export function resolveMockFile(rootRealPath: string, requestPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath.split("?", 1)[0] ?? "/");
  } catch {
    return undefined;
  }
  if (!decoded || decoded.includes("\0")) return undefined;
  const candidate = resolve(rootRealPath, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  if (!inside(rootRealPath, candidate)) return undefined;
  try {
    const real = realpathSync(candidate);
    return inside(rootRealPath, real) && statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

function byteRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | undefined {
  const match = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return undefined;
  const [, from = "", to = ""] = match;
  if (!from && !to) return undefined;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start > end || start >= size ? "unsatisfiable" : { start, end };
}

export function startMockUpdateServer(options: { root: string; port?: number; log?: (request: MockUpdateRequest) => void }) {
  const rootRealPath = realpathSync(resolve(options.root));
  const port = options.port ?? 0;
  if (RESERVED_PORTS.has(port)) throw new Error(`Port ${port} is reserved (4747–4756, 4800, 6000, 3000); pick another or 0.`);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      const url = new URL(request.url);
      const reply = (status: number, response: Response, range?: string) => {
        options.log?.({ path: url.pathname, status, ...(range ? { range } : {}) });
        return response;
      };
      if (request.method !== "GET" && request.method !== "HEAD") return reply(405, new Response("Method Not Allowed", { status: 405 }));
      const file = resolveMockFile(rootRealPath, url.pathname);
      if (!file) return reply(404, new Response("Not Found", { status: 404 }));
      const body = Bun.file(file);
      const size = body.size;
      const rangeHeader = request.headers.get("range");
      const range = rangeHeader && !rangeHeader.includes(",") ? byteRange(rangeHeader, size) : undefined;
      if (range === "unsatisfiable") {
        return reply(416, new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } }), rangeHeader ?? undefined);
      }
      if (range) {
        return reply(206, new Response(body.slice(range.start, range.end + 1), {
          status: 206,
          headers: { "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Accept-Ranges": "bytes", "Content-Type": "application/octet-stream" },
        }), rangeHeader ?? undefined);
      }
      return reply(200, new Response(body, { headers: { "Accept-Ranges": "bytes", "Content-Length": String(size) } }), rangeHeader ?? undefined);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, port: Number(server.port), root: rootRealPath, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const rawPort = process.env.LIRA_DESKTOP_MOCK_UPDATE_SERVER_PORT?.trim();
  const port = rawPort ? Number(rawPort) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("LIRA_DESKTOP_MOCK_UPDATE_SERVER_PORT must be a port number.");
  const root = process.env.LIRA_DESKTOP_MOCK_UPDATE_SERVER_ROOT?.trim() || resolve(import.meta.dir, "..", "release-mock");
  const server = startMockUpdateServer({
    root,
    port,
    log: (request) => console.log(`${request.status} ${request.path}${request.range ? ` (${request.range})` : ""}`),
  });
  console.log(`Mock update feed for ${server.root} on ${server.url}`);
  console.log(`Launch the packaged app with LIRA_DESKTOP_MOCK_UPDATES=1 LIRA_DESKTOP_MOCK_UPDATE_SERVER_PORT=${server.port}`);
}
