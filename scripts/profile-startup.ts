// Adapted from pingdotgg/t3code@2306a1f2 scripts/profile-startup.mjs
/**
 * `bun run profile:startup [--seconds 20] [--issues 1] [--out <dir>]`: one `bun run dev:desktop` start on its disposable home and
 * synthetic Jira, recorded for `--seconds`, then stopped. Writes under dist/profiles/<timestamp>/ (gitignored):
 *   server/server.cpuprofile        the Bun sidecar (bun --cpu-prof), from launch until the shell stops it
 *   electron/main-<pid>.cpuprofile  Electron's main process (node:inspector, scripts/profile/electron-main.cjs)
 *   electron/trace.json             Chromium's startup trace of the shell: browser, renderer and GPU processes
 *   electron/process-metrics.jsonl  per-process working sets and cumulative CPU, sampled on wall-clock seconds
 *   server/process-metrics.jsonl    sidecar RSS and cumulative CPU on the same wall-clock cadence
 *   summary.json                    the hottest frames of each profile and the processes in the trace
 * Open a .cpuprofile in Chrome DevTools (Performance → Load profile) or speedscope, and trace.json in Perfetto.
 * T3 injects a Node preload into every process; Node's inspector cannot profile Bun, so the sidecar uses Bun's own
 * profiler and only Electron's main process takes the preload.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");

type CpuProfileNode = { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] };
type CpuProfile = { nodes: CpuProfileNode[]; samples: number[]; timeDeltas: number[]; startTime: number; endTime: number };
export type FrameSamples = { frame: string; samples: number };
export type ProfileSummary = { file: string; samples: number; durationMs: number; top: FrameSamples[] };
type TraceEvent = { ph?: string; name?: string; pid?: number; args?: { name?: string } };

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

/** Self samples per call frame, hottest first, skipping the profiler's idle/program/GC buckets. Counted in samples, not
 *  time deltas: JSC's profiler records only while JS runs, so the delta after a sample can span a long idle gap. */
export function summarizeCpuProfile(file: string, count = 10): ProfileSummary {
  const profile = JSON.parse(readFileSync(file, "utf8")) as CpuProfile;
  if (!Array.isArray(profile.nodes) || !Array.isArray(profile.samples) || !Array.isArray(profile.timeDeltas)) {
    throw new Error(`${file} is not a V8/JSC CPU profile.`);
  }
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map<string, number>();
  for (const id of profile.samples) {
    const frame = nodes.get(id)?.callFrame;
    if (!frame || ["(idle)", "(program)", "(garbage collector)", "(root)"].includes(frame.functionName)) continue;
    const where = frame.url ? `${frame.url.replace(`file://${repo}/`, "").replace(`${repo}/`, "")}:${frame.lineNumber + 1}` : "(native)";
    const key = `${frame.functionName || "(anonymous)"} ${where}`;
    self.set(key, (self.get(key) ?? 0) + 1);
  }
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, count).map(([frame, samples]) => ({ frame, samples }));
  return { file, samples: profile.samples.length, durationMs: Math.round((profile.endTime - profile.startTime) / 1000), top };
}

/** Event count and process names of a Chrome trace (JSON object or array form). */
export function summarizeTrace(file: string): { file: string; events: number; processes: string[] } {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { traceEvents?: TraceEvent[] } | TraceEvent[];
  const events = Array.isArray(parsed) ? parsed : parsed.traceEvents ?? [];
  const processes = [...new Set(events.filter((event) => event.ph === "M" && event.name === "process_name").map((event) => event.args?.name ?? "?"))].sort();
  return { file, events: events.length, processes };
}

const parses = (file: string) => {
  try {
    JSON.parse(readFileSync(file, "utf8"));
    return true;
  } catch {
    return false;
  }
};

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`profile:startup timed out waiting for ${what}.`);
    await Bun.sleep(250);
  }
}

export async function profileStartup(options: { seconds: number; out: string; issues?: number }): Promise<string> {
  const { seconds, out, issues = 1 } = options;
  if (!Number.isSafeInteger(issues) || issues < 1) throw new Error("--issues must be a positive safe integer.");
  for (const producer of ["electron", "server"]) {
    const directory = join(out, producer);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "process-metrics.jsonl"), "");
  }
  console.log(`[profile-startup] recording ${seconds}s of a dev:desktop start into ${out}`);
  const runner = Bun.spawn([process.execPath, "--no-env-file", join(repo, "scripts/dev-desktop.ts"), "--issues", String(issues)], {
    cwd: repo,
    env: { ...process.env, LIRA_STARTUP_PROFILE_DIR: out, LIRA_STARTUP_PROFILE_SECONDS: String(seconds) },
    stdout: "inherit",
    stderr: "inherit",
  });
  const stop = () => runner.kill("SIGINT");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const electron = join(out, "electron");
    const mainProfile = () => existsSync(electron) && readdirSync(electron).some((name) => /^main-\d+\.cpuprofile$/.test(name));
    // Chromium writes the trace once the duration ends; wait until it is complete JSON, never a half-written file.
    await until(() => {
      if (runner.exitCode !== null) throw new Error(`dev:desktop exited (code ${runner.exitCode}) before the profiles were written.`);
      return mainProfile() && parses(join(electron, "trace.json"));
    }, (seconds + 120) * 1000, "the Electron profiles");
  } finally {
    stop();
    await runner.exited;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  // The sidecar writes its profile as it exits, after the shell stops it.
  await until(() => existsSync(join(out, "server", "server.cpuprofile")), 15_000, "the Bun sidecar profile");

  const profiles = [join(out, "server", "server.cpuprofile"), ...readdirSync(join(out, "electron"))
    .filter((name) => name.endsWith(".cpuprofile")).map((name) => join(out, "electron", name))];
  const summary = {
    seconds,
    issues,
    processMetrics: {
      electron: "electron/process-metrics.jsonl",
      server: "server/process-metrics.jsonl",
      intervalMs: 1000,
      timestamp: "unixMs is the actual wall-clock sample time; timers target whole Unix seconds",
      memory: "Bytes per process. Working sets and RSS include shared pages; do not sum as physical memory.",
      cpu: "cumulativeCpuSeconds is lifetime user + system CPU time; null means unavailable",
    },
    cpuProfiles: profiles.map((file) => ({ ...summarizeCpuProfile(file), file: relative(out, file) })),
    trace: { ...summarizeTrace(join(out, "electron", "trace.json")), file: "electron/trace.json" },
  };
  writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  for (const profile of summary.cpuProfiles) {
    console.log(`\n${profile.file}: ${profile.samples} samples over ${profile.durationMs} ms; top self samples:`);
    for (const { frame, samples } of profile.top.slice(0, 5)) console.log(`  ${String(samples).padStart(6)}  ${frame}`);
  }
  console.log(`\n${summary.trace.file}: ${summary.trace.events} events from ${summary.trace.processes.join(", ")}`);
  console.log(`\n[profile-startup] wrote ${out}`);
  return out;
}

if (import.meta.main) {
  const seconds = Number(flag("--seconds") ?? 20);
  if (!Number.isFinite(seconds) || seconds < 3 || seconds > 300) throw new Error("--seconds must be between 3 and 300.");
  const stamp = new Date().toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
  const out = resolve(flag("--out") ?? join(repo, "dist", "profiles", stamp));
  const issues = process.argv.includes("--issues") ? Number(flag("--issues")) : 1;
  await profileStartup({ seconds, out, issues });
}
