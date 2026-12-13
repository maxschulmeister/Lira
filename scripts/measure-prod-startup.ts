/**
 * `bun run perf:prod-startup [--runs=5] [--app=/Applications/LocalBoard.app] [--keep-open]`
 *
 * Repeatedly launches and cleanly quits your installed LocalBoard.app with `LOCALBOARD_TRACE_STARTUP=1`
 * to measure true wall-clock `Cmd+Q` -> relaunch startup speed on your real workspace.
 *
 * Measures per run (from process spawn t=0):
 *   electronReady, backendReady, windowCreate, windowShow, firstTicket (wall-clock & process uptime),
 *   renderer elapsed ms, and `/api/boot` + `/api/issues` resource timings.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const runsArg = args.find((a) => a.startsWith("--runs="));
const runs = runsArg ? Number(runsArg.split("=")[1]) : 5;
const appArg = args.find((a) => a.startsWith("--app="));
const appPath = appArg ? appArg.split("=")[1]! : "/Applications/LocalBoard.app";
const outArg = args.find((a) => a.startsWith("--out="));
const stamp = new Date().toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
const outPath = resolve(outArg ? outArg.split("=")[1]! : join(import.meta.dir, "..", ".raj", "tmp", `prod-startup-${stamp}.json`));
const keepOpen = args.includes("--keep-open");

if (!Number.isSafeInteger(runs) || runs < 1 || runs > 20) {
  throw new Error("Expected --runs between 1 and 20.");
}

const executable = appPath.endsWith(".app")
  ? join(appPath, "Contents", "MacOS", appPath.includes("LocalBoard Test") ? "LocalBoard Test" : "LocalBoard")
  : appPath;

if (!existsSync(executable)) {
  throw new Error(`LocalBoard executable not found at ${executable}`);
}

type ResourceTiming = { stage: string; start: number; end: number };
type RawTraceLine = { wallMs: number; line: string };
type RunMetrics = {
  run: string;
  spawnEpoch: number;
  mainLoadedMs: number;
  electronReadyMs: number;
  backendReadyMs: number;
  windowCreateMs: number;
  windowShowMs: number;
  firstTicketWallMs: number;
  firstTicketUptimeMs: number;
  rendererMs: number;
  bootMs: number;
  issuesMs: number;
  resources: ResourceTiming[];
  rawLines: RawTraceLine[];
};

async function quitExisting() {
  const appName = appPath.includes("LocalBoard Test") ? "LocalBoard Test" : "LocalBoard";
  const proc = Bun.spawn(["osascript", "-e", `tell application "${appName}" to quit`], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
  await Bun.sleep(600);
}

async function runOnce(label: string, quitAfter: boolean): Promise<RunMetrics> {
  const spawnEpoch = Date.now();
  const child = Bun.spawn([executable], {
    env: { ...process.env, LOCALBOARD_TRACE_STARTUP: "1" },
    stdout: "ignore",
    stderr: "pipe",
  });

  const metrics: RunMetrics = {
    run: label,
    spawnEpoch,
    mainLoadedMs: 0,
    electronReadyMs: 0,
    backendReadyMs: 0,
    windowCreateMs: 0,
    windowShowMs: 0,
    firstTicketWallMs: 0,
    firstTicketUptimeMs: 0,
    rendererMs: 0,
    bootMs: 0,
    issuesMs: 0,
    resources: [],
    rawLines: [],
  };

  let gotFirstTicket = false;
  const deadline = setTimeout(() => {
    if (!gotFirstTicket) child.kill("SIGTERM");
  }, 30_000);

  const decoder = new TextDecoder();
  const reader = child.stderr.getReader();
  let pending = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let idx = pending.indexOf("\n");
      while (idx !== -1) {
        const line = pending.slice(0, idx).trim();
        pending = pending.slice(idx + 1);
        idx = pending.indexOf("\n");

        if (!line.startsWith("[startup] ")) continue;
        const wallMs = Date.now() - spawnEpoch;
        metrics.rawLines.push({ wallMs, line });
        const msMatch = /(\d+)ms$/.exec(line);
        const uptimeMs = msMatch ? Number(msMatch[1]) : wallMs;

        if (line.startsWith("[startup] main-loaded ")) metrics.mainLoadedMs = wallMs;
        else if (line.startsWith("[startup] electron-ready ")) metrics.electronReadyMs = wallMs;
        else if (line.startsWith("[startup] backend-ready ")) metrics.backendReadyMs = wallMs;
        else if (line.startsWith("[startup] window-create ")) metrics.windowCreateMs = wallMs;
        else if (line.startsWith("[startup] window-ready-to-show ")) metrics.windowShowMs = wallMs;
        else if (line.startsWith("[startup] first-ticket ")) {
          gotFirstTicket = true;
          metrics.firstTicketWallMs = wallMs;
          metrics.firstTicketUptimeMs = uptimeMs;
          const renMatch = /renderer=(\d+)ms/.exec(line);
          if (renMatch) metrics.rendererMs = Number(renMatch[1]);
          const resMatch = /resources=(\[.*\])\s+\d+ms$/.exec(line);
          if (resMatch) {
            try {
              const list = JSON.parse(resMatch[1]!) as ResourceTiming[];
              metrics.resources = list;
              const boot = list.find((r) => r.stage === "boot");
              const issues = list.find((r) => r.stage === "issues");
              if (boot) metrics.bootMs = boot.end - boot.start;
              if (issues) metrics.issuesMs = issues.end - issues.start;
            } catch {}
          }
          clearTimeout(deadline);
          if (quitAfter) {
            await Bun.sleep(300);
            child.kill("SIGTERM");
          } else {
            await reader.cancel().catch(() => {});
            child.unref();
            console.error(
              `[prod-startup] ${label.padEnd(8)} ready=${metrics.electronReadyMs}ms | backend=${metrics.backendReadyMs}ms | show=${metrics.windowShowMs}ms | firstTicket=${metrics.firstTicketWallMs}ms (renderer=${metrics.rendererMs}ms) | boot=${metrics.bootMs}ms | issues=${metrics.issuesMs}ms`,
            );
            return metrics;
          }
        }
      }
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }

  await child.exited;
  if (!gotFirstTicket) {
    throw new Error(`Run (${label}) exited before painting first ticket.`);
  }
  console.error(
    `[prod-startup] ${label.padEnd(8)} ready=${metrics.electronReadyMs}ms | backend=${metrics.backendReadyMs}ms | show=${metrics.windowShowMs}ms | firstTicket=${metrics.firstTicketWallMs}ms (renderer=${metrics.rendererMs}ms) | boot=${metrics.bootMs}ms | issues=${metrics.issuesMs}ms`,
  );
  return metrics;
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : +((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(1);
  return { medianMs: median, minMs: sorted[0]!, maxMs: sorted.at(-1)! };
}

console.error(`[prod-startup] Quitting any running instance of ${appPath}...`);
await quitExisting();

console.error(`[prod-startup] Measuring ${runs} Cmd+Q -> relaunch cycles on ${executable}...`);
const results: RunMetrics[] = [];
for (let i = 1; i <= runs; i++) {
  const isLast = i === runs;
  results.push(await runOnce(`run ${i}/${runs}`, !(keepOpen && isLast)));
  if (!isLast) await Bun.sleep(500);
}

const summary = {
  app: appPath,
  runs,
  electronReady: summarize(results.map((r) => r.electronReadyMs)),
  backendReady: summarize(results.map((r) => r.backendReadyMs)),
  windowShow: summarize(results.map((r) => r.windowShowMs)),
  firstTicket: summarize(results.map((r) => r.firstTicketWallMs)),
  renderer: summarize(results.map((r) => r.rendererMs)),
  bootApi: summarize(results.map((r) => r.bootMs)),
  issuesApi: summarize(results.map((r) => r.issuesMs)),
  results,
};

const json = JSON.stringify(summary, null, 2) + "\n";
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, json);

console.error(
  `\n[prod-startup] SUMMARY (median of ${runs} launches):` +
    `\n               electronReady = ${summary.electronReady.medianMs} ms (min ${summary.electronReady.minMs}, max ${summary.electronReady.maxMs})` +
    `\n               backendReady  = ${summary.backendReady.medianMs} ms (min ${summary.backendReady.minMs}, max ${summary.backendReady.maxMs})` +
    `\n               windowShow    = ${summary.windowShow.medianMs} ms (min ${summary.windowShow.minMs}, max ${summary.windowShow.maxMs})` +
    `\n               firstTicket   = ${summary.firstTicket.medianMs} ms (min ${summary.firstTicket.minMs}, max ${summary.firstTicket.maxMs})` +
    `\n               renderer      = ${summary.renderer.medianMs} ms (boot=${summary.bootApi.medianMs}ms, issues=${summary.issuesApi.medianMs}ms)` +
    `\n               raw saved     = ${outPath}`,
);
console.log(json);
