// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/backend/DesktopBackendManager.ts
import { spawn } from "node:child_process";
import { recordDesktopPreferences, runtimePaths } from "@lira/server/service-runtime";
import { readSavedPort } from "@lira/server/cli/env";
import { ensureService, installService } from "@lira/server/service-install";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Duplex } from "node:stream";
import { appRootIdentity } from "@lira/contracts/app-root";
import {
  DESKTOP_BOOTSTRAP_FD,
  parseDesktopBootstrapReply,
  readDesktopMessage,
  type DesktopBootstrap,
} from "@lira/contracts/desktop-bootstrap";
import { parseServerReadiness, READINESS_PATH, type ServerReadiness } from "@lira/contracts/readiness";

export type DesktopBackend = {
  readiness: ServerReadiness;
  /** Whether this app started the listener (an owned sidecar) or attached to one the CLI already runs. */
  owned: boolean;
  /** Settles when an owned sidecar exits, for whatever reason; never settles for an attached listener. */
  exited: Promise<void>;
  /** Non-critical service bookkeeping deferred off the startup critical path when the daemon is already healthy. */
  deferredSetup?: () => Promise<void>;
  close(): Promise<void>;
};

export async function startBackend(options: {
  executable: string;
  args: string[];
  bootstrap: DesktopBootstrap;
  appRoot: string;
  version: string;
  signal: AbortSignal;
  packaged?: { bundle: string; explicitHome?: string; preferences: string[] };
}): Promise<DesktopBackend> {
  const { executable, args, bootstrap, appRoot, version, signal } = options;
  signal.throwIfAborted();
  if (!isAbsolute(executable)) throw new Error("The Lira server executable must have an absolute path.");

  if (options.packaged) {
    const probe = async () => {
      // The service moves to the next free port when another program holds the saved one, and saves its choice.
      const port = bootstrap.port ?? readSavedPort(appRoot) ?? 4747;
      const response = await fetch(`http://127.0.0.1:${port}${READINESS_PATH}`, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) }).catch(() => undefined);
      if (!response?.ok) return undefined;
      const ready = parseServerReadiness(await response.json());
      if (!ready || ready.appRootId !== appRootIdentity(appRoot)) throw new Error("The running Lira bridge is incompatible with this app.");
      return ready;
    };
    const previous = await probe();
    if (previous && previous.version === version) {
      const packaged = options.packaged;
      return {
        readiness: previous,
        owned: false,
        exited: new Promise<void>(() => {}),
        deferredSetup: async () => {
          await installService({
            appRoot,
            runningPid: previous.owner.pid,
            runningVersion: previous.version,
            source: executable,
            version,
            explicitHome: packaged.explicitHome,
            installer: { kind: "app", path: packaged.bundle },
          });
          recordDesktopPreferences(appRoot, packaged.preferences);
        },
        close: async () => {},
      };
    }
    const installed = await installService({ appRoot, runningPid: previous?.owner.pid, runningVersion: previous?.version, source: executable, version,
      explicitHome: options.packaged.explicitHome, installer: { kind: "app", path: options.packaged.bundle } });
    recordDesktopPreferences(appRoot, options.packaged.preferences);
    if (previous && !installed.restarted) return { readiness: previous, owned: false, exited: new Promise<void>(() => {}), close: async () => {} };
    ensureService({ appRoot, explicitHome: options.packaged.explicitHome });
    for (let i = 0; i < 300; i++) {
      signal.throwIfAborted();
      const ready = await probe();
      if (ready) return { readiness: ready, owned: false, exited: new Promise<void>(() => {}), close: async () => {} };
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`Lira's background service did not start within 30 seconds.${serviceLogTail(appRoot)}`);
  }

  const child = spawn(executable, [...args, "--bootstrap-fd", String(DESKTOP_BOOTSTRAP_FD)], {
    stdio: ["ignore", "inherit", "inherit", "pipe"],
  });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const pipe = child.stdio[DESKTOP_BOOTSTRAP_FD];
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    pipe?.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  })();

  try {
    if (!(pipe instanceof Duplex)) {
      child.on("error", () => {});
      throw new Error("Could not open the Lira desktop startup pipe.");
    }
    const failed = new AbortController();
    child.on("error", (error) => failed.abort(error));
    pipe.on("error", (error) => failed.abort(error));
    const startupSignal = AbortSignal.any([signal, failed.signal, AbortSignal.timeout(30_000)]);
    const response = readDesktopMessage(pipe, startupSignal);
    pipe.write(JSON.stringify(bootstrap) + "\n");
    const reply = parseDesktopBootstrapReply(await response);
    if (reply.kind === "legacy") {
      throw new Error("The running Lira bridge is incompatible with this desktop app.");
    }

    const expected = reply.readiness;
    if (expected.appRootId !== appRootIdentity(appRoot) ||
      (reply.kind === "owned" && (expected.owner.pid !== child.pid || expected.owner.kind !== "desktop"))) {
      throw new Error("The running Lira bridge is incompatible with this desktop app.");
    }
    const probe = await fetch(expected.url + READINESS_PATH, {
      redirect: "error",
      signal: AbortSignal.any([startupSignal, AbortSignal.timeout(3_000)]),
    });
    const ready = probe.ok ? parseServerReadiness(await probe.json()) : undefined;
    if (!ready || ready.url !== expected.url || ready.appRootId !== expected.appRootId ||
      ready.version !== expected.version || ready.owner.id !== expected.owner.id ||
      ready.owner.pid !== expected.owner.pid || ready.owner.kind !== expected.owner.kind) {
      throw new Error("The Lira server did not confirm desktop startup.");
    }

    if (reply.kind === "attached") {
      await close();
      return { readiness: ready, owned: false, exited: new Promise<void>(() => {}), close: async () => {} };
    }
    return { readiness: ready, owned: true, exited, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The service's own last words, from the log launchd writes for it; the app has no other view of its failure. */
function serviceLogTail(appRoot: string): string {
  try {
    const lines = readFileSync(join(runtimePaths(appRoot).runtime, "service.log"), "utf8").trim().split("\n").slice(-5).join("\n");
    return lines ? `\n\n${lines}` : "";
  } catch {
    return "";
  }
}
