// Adapted from pingdotgg/t3code@2306a1f2 scripts/smoke-desktop-app.ts
/**
 * `bun run smoke:desktop [--dmg <file> | --executable <app>/Contents/MacOS/<name>] [--artifacts-dir <dir>]`
 *
 * Installs the packaged desktop app from its DMG (default: the newest in apps/desktop/release) into a temporary folder, or
 * takes an already unpacked executable, and launches it on a temporary home seeded the way an older Lira left it
 * (scripts/fixtures/desktop-launch). The app runs with PATH=/usr/bin:/bin, so no Bun or Node, an isolated HOME and
 * Electron user data, and a site that never answers: the board must come from the migrated cache. Over DevTools (an
 * OS-assigned port) it waits for the fixture issue, checks the desktop, sidecar and CLI versions agree, closes and reopens
 * the window on macOS, quits, and checks what the server migrated. On failure it saves a screenshot and the app's output.
 * It stops what it started and removes the temporary home.
 *
 * `--fresh` launches on an app home that does not exist yet, as a first install does, and checks setup opens.
 */
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseServerReadiness, READINESS_PATH, type ServerReadiness } from "@lira/contracts/readiness";
import { sidecarPath, verifySignatures } from "../apps/desktop/scripts/sign";
import { serviceLabel } from "../apps/server/src/cli/service";
import { Cdp, cdpTargets, until, type CdpTarget } from "./desktop-cdp";
import { LAUNCH_DONE_TITLE, LAUNCH_ISSUE_TITLE, LAUNCH_RECEIPT_CLIENT, readMigratedHome, seedOldHome } from "./fixtures/desktop-launch/seed";

const STEP_TIMEOUT_MS = 60_000;
const APP_PATH = "/usr/bin:/bin";
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const repo = resolve(import.meta.dir, "..");

const { values } = parseArgs({
  options: {
    dmg: { type: "string" },
    executable: { type: "string" },
    "artifacts-dir": { type: "string" },
    fresh: { type: "boolean" },
  },
});
const artifactsDir = resolve(values["artifacts-dir"] ?? join(repo, "apps", "desktop", "release", "launch-check"));

/** The default port, its fallbacks and 6000 belong to the installed Lira and the user. */
const forbidden = (port: number) => port === 6000 || port === 4800 || (port >= 4747 && port <= 4756);
function isolatedPort(range: number): number {
  for (;;) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = Number(probe.port);
    probe.stop(true);
    if (port + range <= 65535 && !Array.from({ length: range + 1 }, (_, i) => port + i).some(forbidden)) return port;
  }
}

function newestDmg(): string {
  const release = join(repo, "apps", "desktop", "release");
  const dmgs = existsSync(release) ? readdirSync(release).filter((name) => name.endsWith(".dmg")).map((name) => join(release, name)) : [];
  const newest = dmgs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!newest) throw new Error("No DMG in apps/desktop/release; run `bun run dist:desktop` first, or pass --dmg / --executable.");
  return newest;
}

function run(command: string[], label: string, env?: Record<string, string>): string {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe", ...(env ? { env } : {}) });
  if (result.exitCode !== 0) throw new Error(`${label} failed: ${result.stderr.toString().trim() || result.stdout.toString().trim()}`);
  return result.stdout.toString();
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "lira-desktop-launch-"));
const home = join(scratch, "app-home");
const userData = join(scratch, "electron-user-data");
const userHome = join(scratch, "user-home");
for (const dir of [userData, userHome, join(scratch, "gh")]) mkdirSync(dir, { recursive: true });

let step = "installing the app";
let output = "";
let mount: string | undefined;
let installed: string | undefined;
let child: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let sidecarPid: number | undefined;
let bundleId: string | undefined;
let preferencesExisted = true;
let preferencesFile: string | undefined;
// A site that never answers: connections are accepted and dropped, so nothing reaches a network.
const deadSite = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (socket) => void socket.end(), data: () => {} } });

try {
  let executable: string;
  if (values.executable) {
    executable = resolve(values.executable);
  } else {
    const dmg = resolve(values.dmg ?? newestDmg());
    mount = join(scratch, "dmg");
    run(["hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount, dmg], "Mounting the DMG");
    const bundle = readdirSync(mount).find((name) => name.endsWith(".app"));
    if (!bundle) throw new Error(`${dmg} holds no .app.`);
    installed = join(scratch, "Applications", bundle);
    mkdirSync(dirname(installed), { recursive: true });
    run(["ditto", join(mount, bundle), installed], "Copying the app out of the DMG");
    run(["hdiutil", "detach", mount], "Ejecting the DMG");
    mount = undefined;
    executable = join(installed, "Contents", "MacOS", bundle.replace(/\.app$/, ""));
    console.log(`Installed ${bundle} from ${dmg}`);
  }
  const bundle = process.platform === "darwin" ? resolve(executable, "../../..") : undefined;

  step = values.fresh ? "leaving the app home absent (first install)" : "seeding the old app home";
  const port = isolatedPort(10);
  if (!values.fresh) await seedOldHome(home, { site: `https://127.0.0.1:${deadSite.port}`, port });
  const env: Record<string, string> = {
    PATH: APP_PATH,
    HOME: userHome,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LIRA_HOME: home,
    LIRA_KEYCHAIN: "off",
    LIRA_DESKTOP_USER_DATA: userData,
    PORT: String(port),
    LIRA_DESKTOP_CLI_INSTALL: "0",
    LIRA_TEST_OWN_SIDECAR: "1",
    GITHUB_PR_SOURCES: "off",
    GH_CONFIG_DIR: join(scratch, "gh"),
    // A release build would otherwise ask GitHub Releases for updates 15 s after launch.
    LIRA_DISABLE_AUTO_UPDATE: "1",
  };
  // A release build does not fail closed without these: it would use the real app root, port and command folder.
  for (const key of ["LIRA_HOME", "LIRA_DESKTOP_USER_DATA"] as const) {
    if (!isAbsolute(env[key]!) || !env[key]!.startsWith(scratch)) throw new Error(`${key} must be inside ${scratch}.`);
  }
  for (const tool of ["bun", "node"]) {
    const found = Bun.which(tool, { PATH: APP_PATH });
    if (found) throw new Error(`${found} is on the app's PATH; the smoke check needs a PATH with no ${tool}.`);
  }

  // cfprefsd ignores HOME: Chromium's startup defaults land in the real ~/Library/Preferences under the bundle id.
  if (bundle) {
    bundleId = run(["plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", join(bundle, "Contents", "Info.plist")], "Reading Info.plist").trim();
    preferencesFile = join(homedir(), "Library", "Preferences", `${bundleId}.plist`);
    preferencesExisted = existsSync(preferencesFile);
  }

  step = "launching the app";
  child = Bun.spawn([executable, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"], {
    cwd: scratch, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const launched = child;
  let devtools: ((port: number) => void) | undefined;
  const debugPort = new Promise<number>((resolvePort, reject) => {
    devtools = resolvePort;
    void launched.exited.then((code) => reject(new Error(`The app exited (code ${code}) before DevTools opened.`)));
    setTimeout(() => reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS} ms.`)), STEP_TIMEOUT_MS).unref();
  });
  for (const stream of [launched.stdout, launched.stderr]) void (async () => {
    for await (const chunk of stream as ReadableStream<Uint8Array>) {
      output += new TextDecoder().decode(chunk);
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output);
      if (match) devtools?.(Number(match[1]));
    }
  })();
  const devtoolsPort = await debugPort;

  const page = () => until(async () => (await cdpTargets(devtoolsPort)).find((t: CdpTarget) => t.type === "page" && t.url.startsWith("lira://app")),
    STEP_TIMEOUT_MS, "the Lira window");
  const boardShown = async (target: Cdp) => {
    await until(() => target.evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(LAUNCH_ISSUE_TITLE)})`), STEP_TIMEOUT_MS, "the fixture issue on the board");
    return target.evaluate<string>("location.pathname");
  };
  const readiness = async (): Promise<ServerReadiness | undefined> => {
    try {
      const reply = await fetch(`http://127.0.0.1:${port}${READINESS_PATH}`, { signal: AbortSignal.timeout(1_000) });
      return reply.ok ? parseServerReadiness(await reply.json()) : undefined;
    } catch {
      return undefined;
    }
  };

  if (values.fresh) {
    step = "waiting for the setup screen on a first install";
    cdp = await Cdp.attach(await page());
    await until(() => cdp!.evaluate<boolean>(`document.body.innerText.includes("Connect your Jira Cloud account to get started.")`),
      STEP_TIMEOUT_MS, "the setup screen");
    if (!existsSync(home)) throw new Error(`The app did not create its home ${home}.`);
    sidecarPid = (await readiness())?.owner.pid;
    console.log("PASS a first install created its app home and opened setup");
    step = "quitting";
    cdp.close();
    cdp = undefined;
    child.kill("SIGTERM");
    const code = await Promise.race([child.exited, Bun.sleep(15_000).then(() => "timeout" as const)]);
    if (code !== 0) throw new Error(`The app quit with ${code}.`);
    console.log("Desktop first-install check passed.");
  } else {
  step = `waiting for "${LAUNCH_ISSUE_TITLE}" on the board`;
  cdp = await Cdp.attach(await page());
  const route = await boardShown(cdp);
  const served = await readiness();
  sidecarPid = served?.owner.pid;
  console.log(`PASS board rendered the migrated fixture issue at ${route} with PATH=${APP_PATH} (no bun, no node)`);

  step = "comparing the desktop, sidecar and CLI versions";
  const userAgent = await cdp.evaluate<string>("navigator.userAgent");
  const desktop = /\bLira\/(\S+)/.exec(userAgent)?.[1];
  const bridge = await cdp.evaluate<ServerReadiness>("window.desktopBridge.serverInfo()");
  const cli = bundle ? run([sidecarPath(bundle), "--version"], "lira --version", env).trim().replace(/^lira v/, "") : undefined;
  const plist = bundle
    ? run(["plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(bundle, "Contents", "Info.plist")], "Reading Info.plist").trim()
    : undefined;
  const versions = { desktop, bundle: plist, sidecar: bridge.version, readiness: served?.version, cli };
  const expected = plist ?? desktop;
  if (!expected || Object.values(versions).some((version) => version !== undefined && version !== expected) || !desktop) {
    throw new Error(`Versions disagree: ${JSON.stringify(versions)} (user agent: ${userAgent}).`);
  }
  console.log(`PASS one version everywhere: ${JSON.stringify(versions)}`);

  if (bundle) {
    step = "verifying the code signatures";
    const signatures = verifySignatures(bundle);
    console.log(`PASS codesign --verify --deep --strict: app ${signatures.app}; sidecar ${signatures.sidecar}`);
  }

  if (bundleId === "com.lira.app" && process.platform === "darwin") {
    step = "checking the background service app association";
    const plist = join(userHome, "Library", "LaunchAgents", `${serviceLabel(home)}.plist`);
    const association = run(["plutil", "-extract", "AssociatedBundleIdentifiers.0", "raw", "-o", "-", plist], "Reading the isolated service association").trim();
    if (association !== bundleId) throw new Error(`The background service names ${association}, not ${bundleId}.`);
    console.log(`PASS background service is associated with ${association}`);
  }

  if (process.platform === "darwin") {
    step = "closing the last window";
    const before = await until(readiness, 10_000, "the sidecar's readiness");
    await cdp.evaluate("window.close()").catch(() => {});
    cdp.close();
    await until(async () => !(await cdpTargets(devtoolsPort)).some((t) => t.type === "page" && t.url.startsWith("lira://app")), 10_000, "the window to close");
    await Bun.sleep(1_500);
    if (child.exitCode !== null) throw new Error(`The app quit (code ${child.exitCode}) when its last window closed.`);
    const during = await readiness();
    if (during?.owner.pid !== before.owner.pid) throw new Error("The sidecar stopped or changed while the window was closed.");
    const boards = await fetch(`http://127.0.0.1:${port}/api/boards`).then((reply) => reply.status);

    // A second launch with the same isolated env reaches `second-instance` → activate(), the function the Dock's reopen
    // calls. Not `open -a`: a release bundle that had died would be started again by LaunchServices with the real env.
    step = "reopening the window";
    const second = Bun.spawn([executable], { cwd: scratch, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const secondCode = await Promise.race([second.exited, Bun.sleep(15_000).then(() => "timeout" as const)]);
    if (secondCode !== 0) throw new Error(`The second launch did not hand over to the running app (${secondCode}).`);
    cdp = await Cdp.attach(await page());
    await boardShown(cdp);
    if ((await readiness())?.owner.pid !== before.owner.pid) throw new Error("Reopening the window started another sidecar.");
    console.log(`PASS closing the last window kept the app and sidecar ${before.owner.pid} running (/api/boards ${boards}); reopening showed the board again`);
  }

  step = "quitting";
  cdp.close();
  cdp = undefined;
  child.kill("SIGTERM");
  const code = await Promise.race([child.exited, Bun.sleep(15_000).then(() => "timeout" as const)]);
  if (code !== 0) throw new Error(`The app quit with ${code}.`);
  if (bundleId === "com.lira.app" && process.platform === "darwin") {
    if (!(await readiness())) throw new Error("The background service stopped when the app quit.");
    const stopped = Bun.spawnSync(["/bin/launchctl", "bootout", `gui/${process.getuid!()}/${serviceLabel(home)}`]);
    if (stopped.exitCode !== 0) throw new Error("Could not stop the isolated smoke-test service.");
  }
  if (sidecarPid !== undefined) await until(() => !alive(sidecarPid!), 10_000, `sidecar ${sidecarPid} to exit`);
  console.log(`PASS quit cleanly; isolated sidecar ${sidecarPid} stopped`);

  step = "checking the migrated databases";
  const migrated = readMigratedHome(home);
  const problems = [
    migrated.issueColumns.some((name) => name === "board" || name === "seen") && "issues still has board/seen",
    !migrated.issueColumns.includes("description") && "issues has no description column",
    JSON.stringify(migrated.memberships) !== JSON.stringify([{ key: "LCH-1", board: 1 }, { key: "LCH-2", board: 1 }]) &&
      `issue_boards is ${JSON.stringify(migrated.memberships)}`,
    migrated.slimText !== 0 && "description/commentText still inside slim",
    !migrated.metaKeys.includes("slim-version") && "rows were not re-projected",
    migrated.metaKeys.some((key) => key.startsWith("view-default:")) && "the orphaned view default is still there",
    !migrated.receipts.some((client) => client.endsWith(`|${LAUNCH_RECEIPT_CLIENT}`)) && "the created-issue receipt did not reach user.db",
    !migrated.viewImports.includes("launch-fixture") && "the view import did not reach user.db",
  ].filter(Boolean);
  if (problems.length) throw new Error(`The old cache did not migrate: ${problems.join("; ")}.`);
  const done = (() => {
    const db = new Database(join(home, "cache.db"), { readonly: true });
    try {
      return db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM issues WHERE json_extract(full, '$.fields.summary') = ?").get(LAUNCH_DONE_TITLE)!.n;
    } finally {
      db.close();
    }
  })();
  if (done !== 1) throw new Error("The fixture's second issue was lost.");
  console.log(`PASS the old cache migrated: ${JSON.stringify({ ...migrated, receipts: migrated.receipts.length })}`);
  console.log("Desktop launch check passed: the installed app opened the old home and showed its board.");
  }
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  console.error(error instanceof Error ? error.message : error);
  mkdirSync(artifactsDir, { recursive: true });
  if (cdp && !cdp.closed) {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, 10_000).catch(() => undefined) as { data?: string } | undefined;
    if (shot?.data) writeFileSync(join(artifactsDir, "window.png"), Buffer.from(shot.data, "base64"));
  }
  writeFileSync(join(artifactsDir, "app-output.log"), output);
  if (existsSync(join(home, "trips.jsonl"))) cpSync(join(home, "trips.jsonl"), join(artifactsDir, "trips.jsonl"));
  // The background service writes here, not to the app's output.
  if (existsSync(join(home, "runtime", "service.log"))) cpSync(join(home, "runtime", "service.log"), join(artifactsDir, "service.log"));
  console.error(`\nLast app output (saved in ${artifactsDir}):\n${output.split("\n").slice(-20).join("\n")}`);
  process.exitCode = 1;
} finally {
  cdp?.close();
  if (bundleId === "com.lira.app" && process.platform === "darwin")
    Bun.spawnSync(["/bin/launchctl", "bootout", `gui/${process.getuid!()}/${serviceLabel(home)}`], { stdout: "ignore", stderr: "ignore" });
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await Promise.race([child.exited, Bun.sleep(10_000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  if (sidecarPid !== undefined && alive(sidecarPid)) process.kill(sidecarPid, "SIGKILL");
  deadSite.stop(true);
  if (mount) Bun.spawnSync(["hdiutil", "detach", "-force", mount]);
  // Only a domain this run created is removed; an installed Lira's preferences stay.
  if (bundleId && preferencesFile && !preferencesExisted) {
    Bun.spawnSync(["defaults", "delete", bundleId], { stdout: "ignore", stderr: "ignore" });
    // `defaults delete` leaves an empty plist behind.
    rmSync(preferencesFile, { force: true });
  }
  // Launching registers the copy with LaunchServices; drop it before the folder goes.
  if (installed && existsSync(LSREGISTER)) Bun.spawnSync([LSREGISTER, "-u", installed]);
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
}
