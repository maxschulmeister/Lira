import { DESKTOP_BOOTSTRAP_FD } from "@lira/contracts/desktop-bootstrap";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSavedPort, resolveInstancePaths } from "./env";
import { DEFAULT_PORT, portNumber } from "../config";
import { discoverServer, profileURL, startOrDiscover } from "../launcher";
import { SERVER_VERSION } from "../version";
import { ensureService, installService, removeOrphanService, uninstallService } from "../service-install";

export const CLI_VERSION = SERVER_VERSION;
export type ParsedCli = { command: "launch" | "uninstall" | "help" | "version" };
export function parseCliArgs(argv: readonly string[]): ParsedCli {
  if (!argv.length) return { command: "launch" };
  if (argv.length === 1) {
    if (argv[0] === "--help" || argv[0] === "-h") return { command: "help" };
    if (argv[0] === "--version" || argv[0] === "-v") return { command: "version" };
    if (argv[0] === "uninstall") return { command: "uninstall" };
  }
  throw new Error("Unknown command or option. Run lira --help for usage.");
}

export function usage() {
  return `lira v${CLI_VERSION} — Linear-speed UI for Jira Cloud\n\nUsage:\n  lira             Open Lira\n  lira uninstall   Uninstall Lira\n\nOptions:\n  -h, --help             Show help\n  -v, --version          Show version\n`;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--bootstrap-fd") {
    if (args.length !== 2 || args[1] !== String(DESKTOP_BOOTSTRAP_FD)) throw new Error("Invalid desktop bootstrap descriptor.");
    const { runDesktopSidecar } = await import("../desktop-sidecar");
    return runDesktopSidecar();
  }
  const paths = resolveInstancePaths();
  const explicitHome = process.env.LIRA_HOME?.trim() ? paths.appRoot : undefined;
  const port = portNumber(Number(process.env.PORT)) ?? readSavedPort(paths.appRoot) ?? DEFAULT_PORT;
  // The copy inside Lira.app, which the app's `lira` command runs: it opens the app instead of installing a service.
  const appBundle = process.platform === "darwin" ? /^(.+\.app)\/Contents\/Resources\/lira$/.exec(process.execPath)?.[1] : undefined;
  const removal = { appRoot: paths.appRoot, explicitHome, cacheRoot: paths.cacheRoot,
    preferences: [], ...(appBundle ? { launcher: join(homedir(), ".local", "bin", "lira") } : {}) };
  if (args.length === 1 && args[0] === "--install-entry") {
    const source = process.env.LIRA_INSTALL_SOURCE;
    const installer = process.env.LIRA_INSTALL_CLI;
    if (!source || !installer) throw new Error("Missing installer context.");
    const existing = await discoverServer(paths.appRoot, port);
    await installService({ appRoot: paths.appRoot, explicitHome, source, version: SERVER_VERSION,
      ...(existing.status === "running" && existing.readiness ? { runningPid: existing.readiness.owner.pid, runningVersion: existing.readiness.version } : {}), installer: { kind: "cli", path: installer } });
    return;
  }
  if (args.length === 1 && args[0] === "--cleanup-entry") {
    await new Promise((done) => setTimeout(done, 500));
    await removeOrphanService(removal);
    const cleanup = process.env.LIRA_CLEANUP_TEMP;
    if (cleanup) {
      const { rmSync } = await import("node:fs");
      const { dirname, basename } = await import("node:path");
      if (dirname(process.execPath) === cleanup && basename(cleanup).startsWith("lira-cleanup-")) rmSync(cleanup, { recursive: true, force: true });
    }
    return;
  }
  if (args.length === 1 && args[0] === "--service-entry") {
    const { hasInstaller } = await import("../service-runtime");
    if (!hasInstaller(paths.appRoot)) {
      const { spawn } = await import("node:child_process");
      const { copyFileSync, mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const helper = join(mkdtempSync(join(tmpdir(), "lira-cleanup-")), "lira");
      copyFileSync(process.execPath, helper);
      const child = spawn(helper, ["--cleanup-entry"], { detached: true, stdio: "ignore", env: { ...process.env, LIRA_CLEANUP_TEMP: (await import("node:path")).dirname(helper) } });
      child.unref();
      return;
    }
    // Like the app and the CLI, the service moves past a port another program holds instead of failing at every restart.
    const result = await startOrDiscover({ paths, port, fallback: !process.env.PORT?.trim(), profileId: "default" });
    if (result.kind === "owned") {
      const { createServerUpdates } = await import("../server-updates");
      createServerUpdates({ appRoot: paths.appRoot, version: SERVER_VERSION, exit: () => { void result.stop().then(() => process.exit(75)); } }).start();
    }
    return;
  }
  const parsed = parseCliArgs(args);
  if (parsed.command === "help") return console.log(usage());
  if (parsed.command === "version") return console.log(`lira v${CLI_VERSION}`);
  if (parsed.command === "uninstall") {
    if (!process.stdin.isTTY) throw new Error("Run lira uninstall in a terminal to confirm removal.");
    if (!/^y(es)?$/i.test(prompt("Uninstall Lira? [y/N]")?.trim() ?? "")) return;
    const deleteData = /^y(es)?$/i.test(prompt("Also delete my data? [y/N]")?.trim() ?? "");
    const { quitDesktopApp } = await import("./app");
    await quitDesktopApp(paths.appRoot);
    await uninstallService({ ...removal, deleteData });
    return console.log("Lira uninstalled.");
  }
  let existing = await discoverServer(paths.appRoot, port);
  if (existing.status !== "running" && appBundle) {
    Bun.spawn(["open", appBundle], { stdout: "ignore", stderr: "ignore" }).unref();
    return;
  }
  if (existing.status !== "running") {
    const { installRuntime } = await import("../service-runtime");
    await installRuntime({ appRoot: paths.appRoot, source: process.execPath, version: SERVER_VERSION });
    ensureService({ appRoot: paths.appRoot, explicitHome });
    for (let i = 0; i < 100; i++) {
      existing = await discoverServer(paths.appRoot, port);
      if (existing.status === "running") break;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  if (existing.status !== "running") throw new Error("Lira could not open. Run the installer again to repair it.");
  const url = profileURL(existing, "default");
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  Bun.spawn([command, url], { stdout: "ignore", stderr: "ignore" }).unref();
}

if (import.meta.main) void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
