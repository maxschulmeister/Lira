// Adapted from pingdotgg/t3code@2306a1f2 apps/server/src/cli/service.ts and apps/server/src/serviceLauncher.ts (macOS launchd only)
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The optional background service: a launchd user agent that runs a pinned runtime version's `lira serve`.
 * It names the versioned executable, not the launcher, so a KeepAlive respawn after a declined restart keeps the
 * running version. launchd re-reads the plist only at bootstrap, so rewriting it is the "update later" path.
 * Linux (systemd) and Windows (Task Scheduler) are not implemented yet.
 */
const LABEL = "com.lira.service";
const TEST_LAUNCHCTL_ENV = "LIRA_TEST_LAUNCHCTL";
// Release builds compile the test seam out; a test or source build fails closed without the fake.
const testSeamAllowed = process.env.LIRA_BUILD_FLAVOR !== "release";

export type ServiceDefinition = {
  label: string;
  executable: string;
  /** Embedded only for an explicit app home; a default install resolves its roots the usual way. */
  appHome?: string;
  logFile: string;
};

/** One label per app root: the default root keeps the plain label, an explicit home gets a hashed suffix. */
export function serviceLabel(explicitHomeId?: string): string {
  return explicitHomeId ? `${LABEL}.${createHash("sha256").update(explicitHomeId).digest("hex").slice(0, 12)}` : LABEL;
}

export function servicePlistPath(label: string, homeDir: string = homedir()): string {
  return join(homeDir, "Library", "LaunchAgents", `${label}.plist`);
}

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");

export function renderServicePlist(definition: ServiceDefinition): string {
  const string = (value: string) => `<string>${xml(value)}</string>`;
  const environment: Array<[string, string]> = [["PATH", "/usr/bin:/bin:/usr/sbin:/sbin"]];
  if (definition.appHome) environment.push(["LIRA_HOME", definition.appHome]);
  if (testSeamAllowed) {
    for (const key of [TEST_LAUNCHCTL_ENV, "LIRA_RELEASE_BASE_URL", "PORT", "HOME"]) {
      const value = process.env[key];
      if (value) environment.push([key, value]);
    }
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${string(definition.label)}`,
    "  <key>AssociatedBundleIdentifiers</key><array><string>com.lira.app</string></array>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    ${string(definition.executable)}`,
    `    ${string("--service-entry")}`,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...environment.map(([key, value]) => `    <key>${xml(key)}</key>${string(value)}`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    // A clean exit (another server already owns the root) is not restarted; a crash is.
    "  <key>KeepAlive</key>",
    "  <dict><key>SuccessfulExit</key><false/></dict>",
    "  <key>ProcessType</key><string>Background</string>",
    `  <key>StandardOutPath</key>${string(definition.logFile)}`,
    `  <key>StandardErrorPath</key>${string(definition.logFile)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** The executable a plist runs (the first ProgramArguments string), for status, update and prune. */
export function plistExecutable(plist: string): string | undefined {
  const raw = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  return raw?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

export type ServiceStatus = { installed: boolean; running: boolean; pid?: number; program?: string; plistProgram?: string };

export type ServiceController = {
  status(label: string): ServiceStatus;
  install(definition: ServiceDefinition, options: { start: boolean; alreadyRunning?: boolean }): void;
  restart(label: string): void;
  uninstall(label: string): void;
};

function launchctlPath(env: Record<string, string | undefined>): string {
  const fake = env[TEST_LAUNCHCTL_ENV]?.trim();
  if (testSeamAllowed) {
    if (!fake) throw new Error(`This Lira build only manages a background service through ${TEST_LAUNCHCTL_ENV}.`);
    return fake;
  }
  return "/bin/launchctl";
}

export function launchdController(options: { homeDir?: string; env?: Record<string, string | undefined> } = {}): ServiceController {
  if (process.platform === "linux") return systemdController(options);
  if (process.platform !== "darwin") throw new Error("This platform does not support the Lira background service.");
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const uid = process.getuid?.() ?? 0;
  const domain = `gui/${uid}`;
  const launchctl = (...args: string[]) => {
    const child = spawnSync(launchctlPath(env), args, { encoding: "utf8" });
    return { code: child.status ?? 1, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
  };
  const plistFor = (label: string) => servicePlistPath(label, homeDir);
  const bootstrap = (label: string) => {
    const result = launchctl("bootstrap", domain, plistFor(label));
    if (result.code !== 0) throw new Error(`launchctl could not start ${label}: ${result.stderr.trim() || `exit ${result.code}`}`);
  };
  // launchd may still be stopping the old process when bootout returns; a new `serve` that met the dying owner would
  // attach to it and exit cleanly, which KeepAlive never restarts. Wait until the job is gone.
  const bootout = (label: string) => {
    if (launchctl("bootout", `${domain}/${label}`).code !== 0) return;
    for (let i = 0; i < 100 && launchctl("print", `${domain}/${label}`).code === 0; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  };

  return {
    status(label) {
      const plistPath = plistFor(label);
      const installed = existsSync(plistPath);
      const plistProgram = installed ? plistExecutable(readFileSync(plistPath, "utf8")) : undefined;
      const printed = launchctl("print", `${domain}/${label}`);
      if (printed.code !== 0) return { installed, running: false, plistProgram };
      const pid = Number(/^\s*pid = (\d+)\s*$/m.exec(printed.stdout)?.[1]) || undefined;
      const program = /^\s*program = (.+?)\s*$/m.exec(printed.stdout)?.[1];
      return { installed, running: pid !== undefined, pid, program, plistProgram };
    },
    install(definition, { start, alreadyRunning }) {
      const plistPath = plistFor(definition.label);
      mkdirSync(dirname(plistPath), { recursive: true });
      mkdirSync(dirname(definition.logFile), { recursive: true });
      const content = renderServicePlist(definition);
      const same = existsSync(plistPath) && readFileSync(plistPath, "utf8") === content;
      if (same) {
        if (start && alreadyRunning) return;
        if (start && launchctl("print", `${domain}/${definition.label}`).code !== 0) bootstrap(definition.label);
        else if (start) launchctl("kickstart", `${domain}/${definition.label}`);
        return;
      }
      const staging = `${plistPath}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(staging, content, { mode: 0o644 });
      renameSync(staging, plistPath);
      if (!start) return;
      bootout(definition.label);
      bootstrap(definition.label);
    },
    restart(label) {
      bootout(label);
      bootstrap(label);
    },
    uninstall(label) {
      bootout(label);
      rmSync(plistFor(label), { force: true });
    },
  };
}


function systemdController(options: { homeDir?: string; env?: Record<string, string | undefined> }): ServiceController {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const directory = join(home, ".config", "systemd", "user");
  const unit = (label: string) => `${label}.service`;
  const path = (label: string) => join(directory, unit(label));
  const run = (...args: string[]) => {
    const result = spawnSync("systemctl", ["--user", ...args], { env, encoding: "utf8" });
    return { code: result.status ?? 1, out: result.stdout ?? "", error: result.stderr ?? "" };
  };
  return {
    status(label) {
      const result = run("show", unit(label), "--property=MainPID", "--value");
      const pid = Number(result.out.trim());
      return { installed: existsSync(path(label)), running: result.code === 0 && pid > 0, ...(pid > 0 ? { pid } : {}) };
    },
    install(definition, { start }) {
      const quote = (value: string) => '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%") + '"';
      const content = ["[Unit]", "Description=Lira", "[Service]", `ExecStart=${quote(definition.executable)} --service-entry`,
        ...(definition.appHome ? [`Environment=${quote("LIRA_HOME=" + definition.appHome)}`] : []),
        "Restart=on-failure", "RestartSec=1", "[Install]", "WantedBy=default.target", ""].join("\n");
      mkdirSync(directory, { recursive: true });
      if (!existsSync(path(definition.label)) || readFileSync(path(definition.label), "utf8") !== content) {
        writeFileSync(path(definition.label), content);
        if (run("daemon-reload").code !== 0) throw new Error("Could not register Lira with the user service manager.");
      }
      if (start && run("enable", "--now", unit(definition.label)).code !== 0) throw new Error("Could not start Lira's user service.");
    },
    restart(label) { if (run("restart", unit(label)).code !== 0) throw new Error("Could not reopen Lira."); },
    uninstall(label) { run("disable", "--now", unit(label)); rmSync(path(label), { force: true }); run("daemon-reload"); },
  };
}
