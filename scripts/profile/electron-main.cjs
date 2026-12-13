// Adapted from pingdotgg/t3code@2306a1f2 scripts/profile-startup.mjs
// Electron main-process CPU profile for `bun run profile:startup`. scripts/dev-desktop.ts loads it with
// NODE_OPTIONS="--require <this file>" only while LIRA_STARTUP_PROFILE_DIR is set. Electron's renderers and the Bun
// sidecar inherit the variable too, so it profiles only Electron's main ("browser") process.
"use strict";
const fs = require("node:fs");
const inspector = require("node:inspector");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const directory = process.env.LIRA_STARTUP_PROFILE_DIR;
if (directory && process.versions.electron && process.type === "browser") {
  const out = path.join(directory, "electron");
  fs.mkdirSync(out, { recursive: true });
  const seconds = Number(process.env.LIRA_STARTUP_PROFILE_SECONDS) || 20;
  const session = new inspector.Session();
  session.connect();
  session.post("Profiler.setSamplingInterval", { interval: 1000 });
  session.post("Profiler.enable");
  const startedUnixMs = performance.timeOrigin + performance.now();
  session.post("Profiler.start");
  let app;
  const metricsFile = path.join(out, "process-metrics.jsonl");
  let metricsTimer;
  const sampleMetrics = () => {
    const unixMs = Date.now();
    const processes = app.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      name: metric.name,
      serviceName: metric.serviceName,
      creationTimeUnixMs: metric.creationTime,
      workingSetBytes: metric.memory.workingSetSize * 1024,
      cumulativeCpuSeconds: metric.cpu.cumulativeCPUUsage ?? null,
    }));
    fs.appendFileSync(metricsFile, JSON.stringify({ unixMs, processes }) + "\n");
  };
  const scheduleMetrics = () => {
    metricsTimer = setTimeout(() => {
      sampleMetrics();
      scheduleMetrics();
    }, 1000 - Date.now() % 1000);
    metricsTimer.unref();
  };
  let finished = false;
  // NODE_OPTIONS preloads run before Electron installs its module loader.
  setImmediate(async () => {
    app = require("electron").app;
    await app.whenReady();
    if (finished) return;
    sampleMetrics();
    scheduleMetrics();
  });
  const finish = (reason) => {
    if (finished) return;
    finished = true;
    clearTimeout(metricsTimer);
    // An in-process inspector session answers synchronously, so this also works from an "exit" listener.
    session.post("Profiler.stop", (error, result) => {
      if (!error) fs.writeFileSync(path.join(out, `main-${process.pid}.cpuprofile`), JSON.stringify(result.profile));
      fs.writeFileSync(path.join(out, `main-${process.pid}.process.json`), JSON.stringify({
        pid: process.pid,
        electron: process.versions.electron,
        node: process.versions.node,
        entry: process.argv.find((arg) => arg.endsWith(".cjs")),
        startedUnixMs,
        stoppedUnixMs: performance.timeOrigin + performance.now(),
        reason,
        error: error ? String(error) : undefined,
        cpu: process.cpuUsage(),
        memory: process.memoryUsage(),
      }, null, 2));
      session.disconnect();
    });
  };
  // Bound the capture without keeping the app alive.
  setTimeout(() => finish("duration"), seconds * 1000).unref();
  process.once("exit", () => finish("exit"));
}
