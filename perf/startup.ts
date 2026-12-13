import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import tailwind from "bun-plugin-tailwind";
import { ensureElectron } from "../apps/desktop/scripts/electron";
import { configureCacheDatabase, issueStore } from "../apps/server/src/issue-store";
import { propertyFeed } from "../apps/server/src/property-feed";
import { ISSUE_STREAM_TYPE } from "@localboard/shared/issue-boot";
import { columnInScope, isBacklog } from "@localboard/shared/view-model";
import type { Board } from "@localboard/shared/issue-model";

const args = process.argv.slice(2);
const many = args.includes("--many-boards") || !args.includes("--two-boards");
const runsArg = args.find((a) => a.startsWith("--runs="));
const runs = runsArg ? Number(runsArg.split("=")[1]) : 5;
const routeArg = args.find((a) => a.startsWith("--route="));
const route = routeArg ? routeArg.split("=")[1]! : "/board/1/all";
const count = Number(args.find((arg) => !arg.startsWith("--")) ?? 50_000);

if (!Number.isSafeInteger(count) || count < 100) throw Error("Expected at least 100 issues");
if (!Number.isSafeInteger(runs) || runs < 1 || runs > 20) throw Error("Expected --runs between 1 and 20");

const columns = ["Todo", "Doing", "Review", "Done"].map((name, i) => ({
  name,
  statuses: [{ id: String(i), name, category: (["new", "indeterminate", "indeterminate", "done"] as const)[i]! }],
}));
const boardCount = many ? 12 : 2;
const boards: Board[] = Array.from({ length: boardCount }, (_, i) => ({
  id: i + 1,
  name: `Board ${i + 1}`,
  columns,
}));
const boardIds = boards.map((b) => b.id);
const prefixFor = (board: number) => (many ? `TEAM${board}-` : board === 1 ? "ONE-" : "TWO-");
const user = (i: number) => ({ id: String(i), name: `Member ${i}` });
const updated = "2026-01-01T00:00:00Z";

function seedDatabase(dbPath: string) {
  const t0 = performance.now();
  const db = new Database(dbPath);
  configureCacheDatabase(db);
  const store = issueStore(db);
  store.setRevisionBoards(boardIds);
  const insertIssue = db.query(
    "INSERT INTO issues (key, slim, full, description, comment_text) VALUES ($key, $slim, $full, $description, $comment_text)",
  );
  const insertMember = db.query("INSERT INTO issue_boards (key, board, seen) VALUES ($key, $board, $seen)");
  const seen = Date.now();
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const board = 1 + (i % boardCount);
      const n = Math.floor(i / boardCount);
      const key = `${prefixFor(board)}${n + 1}`;
      const slim = JSON.stringify({
        key,
        summary: `Review release notes for ${key}`,
        status: String(n % 4),
        rank: String(n).padStart(10, "0"),
        type: "Task",
        labels: [`area-${n % 150}`, `team-${n % 23}`],
        priority: ["High", "Medium", "Low"][n % 3],
        assignee: user(n % 200),
        creator: user((n * 7) % 200),
        comments: 0,
        links: [],
        created: updated,
        updated,
        resolved: n % 4 === 3 ? updated : null,
      });
      insertIssue.run({ key, slim, full: "{}", description: `Notes for ${key}`, comment_text: "" });
      insertMember.run({ key, board, seen });
    }
  })();
  // Advance revision once cleanly after bulk seed.
  db.run("UPDATE mirror_revision SET revision = 2, min_revision = 2 WHERE id = 1");
  console.error(`[startup] Seeded SQLite cache.db (${count.toLocaleString()} issues, ${boardCount} boards) in ${Math.round(performance.now() - t0)} ms`);
  return { db, store };
}

const dir = mkdtempSync(join(tmpdir(), "localboard-startup-"));
const webDir = join(dir, "web");
const userDataDir = join(dir, "userData");
const dbPath = join(dir, "cache.db");

let db: Database | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;

try {
  console.error(`[startup] Building production renderer bundle...`);
  const build = await Bun.build({
    entrypoints: ["apps/web/src/index.html"],
    target: "browser",
    publicPath: "/",
    outdir: webDir,
    minify: true,
    reactCompiler: true,
    plugins: [tailwind],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!build.success) throw new AggregateError(build.logs, "Renderer build failed");

  const seeded = seedDatabase(dbPath);
  db = seeded.db;
  const feed = propertyFeed({
    store: seeded.store,
    read: (fn) => fn(),
    boards: () => boardIds,
    pending: () => 0,
    sync: () => ({ errors: [], syncing: [] }),
  });

  const bootPayload = {
    client: { site: "https://bench.invalid", user: user(1), writable: false },
    boards,
    views: [],
    userState: {},
  };

  let lastServerFirstFrameMs = 0;

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/api/boot") return Response.json(bootPayload, { headers: { "Cache-Control": "no-store" } });
      if (path === "/api/client") return Response.json(bootPayload.client);
      if (path === "/api/boards") return Response.json(boards);
      if (path === "/api/views") return Response.json([]);
      if (path === "/api/user-state") return Response.json({});
      if (path === "/api/profiles") return Response.json({ profiles: [] });
      if (path === "/api/options") return Response.json({ priorities: [], users: [], labels: [], versions: {} });
      if (path === "/api/updates") return Response.json({ status: "idle", currentVersion: "test" });
      if (path === "/api/inbox") return Response.json({ items: [], unseen: 0, unread: [], writable: false });
      if (path === "/api/search") return Response.json([]);
      if (path === "/api/search-text") {
        const key = url.searchParams.get("key");
        if (key !== null) return Response.json({ [key]: [`Notes for ${key}`, ""] });
        return Response.json({});
      }
      if (path === "/api/events") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: hello\ndata: 2\n\n"));
            },
          }),
          { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } },
        );
      }
      if (path === "/api/properties") {
        return Response.json({
          kind: "unchanged",
          revision: 2,
          sync: { errors: [], syncing: [] },
          progress: { total: count, completed: count, pending: 0, errors: 0 },
        });
      }
      if (path === "/api/issues") {
        const tReq = performance.now();
        const params = url.searchParams;
        if (params.get("stream") === "1") {
          const board = boards.find(({ id }) => id === Number(params.get("board")));
          const scope = params.get("scope");
          if (board && (scope === "all" || scope === "active" || scope === "backlog")) {
            const hidden = new Set(params.getAll("hide"));
            const statuses = new Map<string, boolean>();
            for (const column of board.columns) {
              const shown = columnInScope(column, scope) && !hidden.has(column.name);
              for (const status of column.statuses) {
                if (statuses.has(status.id)) continue;
                const backlog = isBacklog({ status: status.id }, board);
                statuses.set(
                  status.id,
                  shown && (scope === "all" || (scope === "backlog" ? backlog : !backlog && status.category !== "done")),
                );
              }
            }
            const { revision, frames } = feed.streamIssues({
              board: board.id,
              visible: (status) => statuses.get(status) ?? (scope !== "backlog" && !hidden.has("Other")),
              keys: new Set(params.getAll("key")),
            });
            const encoder = new TextEncoder();
            let firstSent = false;
            return new Response(
              new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const frame = frames.next();
                  if (frame.done) {
                    controller.close();
                  } else {
                    const encoded = encoder.encode(frame.value);
                    if (!firstSent) {
                      firstSent = true;
                      lastServerFirstFrameMs = +(performance.now() - tReq).toFixed(1);
                    }
                    controller.enqueue(encoded);
                    await Bun.sleep(0);
                  }
                },
              }),
              {
                headers: {
                  "Content-Type": ISSUE_STREAM_TYPE,
                  "Cache-Control": "no-store",
                  "X-Mirror-Revision": String(revision),
                },
              },
            );
          }
        }
        const { body, revision } = feed.issues();
        lastServerFirstFrameMs = +(performance.now() - tReq).toFixed(1);
        return new Response(body, {
          headers: { "Content-Type": "application/json", "X-Mirror-Revision": String(revision) },
        });
      }
      if (path.startsWith("/api/issues/")) {
        const [, , , key, part] = path.split("/");
        return Response.json(
          part
            ? []
            : {
                key,
                fields: {
                  updated,
                  comment: { total: 0, comments: [] },
                  description: {
                    type: "doc",
                    version: 1,
                    content: [{ type: "paragraph", content: [{ type: "text", text: `Notes for ${key}` }] }],
                  },
                },
              },
        );
      }
      return new Response(null, { status: 404 });
    },
  });

  const apiBase = `http://127.0.0.1:${server.port}`;
  const electron = await ensureElectron();

  type RunResult = {
    electronReadyMs: number;
    windowShowMs: number;
    firstTicketMs: number;
    interactiveMs: number;
    clickDeltaMs: number;
    serverFirstFrameMs: number;
    initialCount: number;
    bootResMs: number;
    issuesResMs: number;
    hydratedMs: number;
  };

  async function runOne(label: string, coldServerCache: boolean): Promise<RunResult> {
    if (coldServerCache) {
      // Simulate daemon > 2s idle between Cmd+Q and relaunch by invalidating expired cache.
      feed.configure();
    }
    const spawnEpoch = Date.now();
    const child = Bun.spawn(
      [electron, join(import.meta.dir, "startup.cjs"), webDir, userDataDir, apiBase, route, String(count), String(spawnEpoch)],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    const out = await new Response(child.stdout).text();
    const code = await child.exited;
    if (code !== 0) throw new Error(`Electron startup run (${label}) failed with exit code ${code}`);
    const line = out.trim().split("\n").findLast((l) => l.startsWith("{"));
    if (!line) throw new Error(`No JSON output from startup.cjs (${label}): ${out}`);
    const parsed = JSON.parse(line) as RunResult;
    parsed.serverFirstFrameMs = lastServerFirstFrameMs;
    console.error(
      `[startup] ${label.padEnd(10)} ready=${parsed.electronReadyMs}ms | show=${parsed.windowShowMs}ms | firstTicket=${parsed.firstTicketMs}ms | interactive=${parsed.interactiveMs}ms (click=${parsed.clickDeltaMs}ms) | server1st=${parsed.serverFirstFrameMs}ms | initIssues=${parsed.initialCount} | hydrated=${parsed.hydratedMs}ms`,
    );
    return parsed;
  }

  console.error(`[startup] Running warmup launch to prime V8 codeCache + IndexedDB...`);
  await runOne("warmup", false);

  const results: RunResult[] = [];
  for (let i = 1; i <= runs; i++) {
    // Wait briefly so Electron fully exits before next Cmd+Q relaunch measurement.
    await Bun.sleep(250);
    results.push(await runOne(`run ${i}/${runs}`, i === 1));
  }

  const stat = (pick: (r: RunResult) => number) => {
    const sorted = results.map(pick).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid]! : +((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(1);
    return { medianMs: median, minMs: sorted[0]!, maxMs: sorted.at(-1)! };
  };

  const summary = {
    issues: count,
    boards: boardCount,
    route,
    runs,
    electronReady: stat((r) => r.electronReadyMs),
    windowShow: stat((r) => r.windowShowMs),
    firstTicket: stat((r) => r.firstTicketMs),
    interactive: stat((r) => r.interactiveMs),
    clickDelta: stat((r) => r.clickDeltaMs),
    serverFirstFrame: stat((r) => r.serverFirstFrameMs),
    hydrated: stat((r) => r.hydratedMs),
    results,
  };
  console.error(
    `\n[startup] SUMMARY (median of ${runs} Cmd+Q relaunches, ${count.toLocaleString()} issues, ${boardCount} boards):` +
      `\n          firstTicket = ${summary.firstTicket.medianMs} ms (min ${summary.firstTicket.minMs}, max ${summary.firstTicket.maxMs})` +
      `\n          interactive = ${summary.interactive.medianMs} ms (min ${summary.interactive.minMs}, max ${summary.interactive.maxMs})` +
      `\n          target      = < 500 ms (${summary.interactive.medianMs < 500 ? "PASS" : "OVER by " + (summary.interactive.medianMs - 500).toFixed(1) + " ms"})`,
  );
  console.log(JSON.stringify(summary, null, 2));
} finally {
  server?.stop(true);
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
