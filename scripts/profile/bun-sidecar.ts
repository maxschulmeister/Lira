import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const directory = process.env.LIRA_STARTUP_PROFILE_DIR;
if (directory) {
  const out = join(directory, "server");
  mkdirSync(out, { recursive: true });
  const file = join(out, "process-metrics.jsonl");
  const sample = () => {
    const unixMs = Date.now();
    const cpu = process.cpuUsage();
    appendFileSync(file, JSON.stringify({
      unixMs,
      pid: process.pid,
      rssBytes: process.memoryUsage.rss(),
      cpuUserMicros: cpu.user,
      cpuSystemMicros: cpu.system,
      cumulativeCpuSeconds: (cpu.user + cpu.system) / 1_000_000,
    }) + "\n");
  };
  let timer: ReturnType<typeof setTimeout>;
  const schedule = () => {
    timer = setTimeout(() => {
      sample();
      schedule();
    }, 1000 - Date.now() % 1000);
    timer.unref();
  };
  sample();
  schedule();
  process.once("exit", () => clearTimeout(timer));
}

// Preloaded into the dev sidecar (`bun --preload`) only by `bun run profile:startup`. Bun's --cpu-prof writes its
// profile when the process exits normally, and the shell stops its sidecar with SIGTERM, which would otherwise kill the
// server before the profile reaches disk. Turn the shell's stop signals into a normal exit.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.once(signal, () => process.exit(0));
}
