import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installAppLauncher, installService, removeOrphanService, removeService, uninstallService } from "./service-install";
import { currentRuntimeVersion, installRuntime, runtimePaths } from "./service-runtime";
import { launchdController, serviceLabel, type ServiceController, type ServiceDefinition } from "./cli/service";

test("both installers share an idempotent runtime, repairs preserve data, and uninstall removes only owned files", async () => {
  const root = mkdtempSync(join(tmpdir(), "lira-service-"));
  try {
    const appRoot = join(root, "data");
    const source = join(root, "bundled");
    writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const bundle = join(root, "Lira.app");
    mkdirSync(bundle);
    const shim = join(root, "bin", "lira");
    let definition: ServiceDefinition | undefined;
    let running = false;
    const controller: ServiceController = {
      status: () => ({ installed: !!definition, running }),
      install: (next, { start }) => { definition = next; running = start; },
      restart: () => { running = true; },
      uninstall: () => { definition = undefined; running = false; },
    };
    const common = { appRoot, source, version: "0.0.1", explicitHome: appRoot, controller };
    await installService({ ...common, installer: { kind: "app", path: bundle } });
    expect(currentRuntimeVersion(appRoot)).toBe("0.0.1");
    expect(definition?.executable).toBe(runtimePaths(appRoot).executable);
    const pointerTime = statSync(runtimePaths(appRoot).current).mtimeMs;
    await installService({ ...common, installer: { kind: "cli", path: shim } });
    expect(statSync(runtimePaths(appRoot).current).mtimeMs).toBe(pointerTime);
    expect(readFileSync(shim, "utf8")).toContain("runtime/current/lira");
    await Promise.all([installRuntime({ ...common, version: "0.0.2" }), installRuntime({ ...common, version: "0.0.1" })]);
    expect(currentRuntimeVersion(appRoot)).toBe("0.0.2");
    expect(readlinkSync(runtimePaths(appRoot).current)).toBe("versions/0.0.2");
    expect(existsSync(join(runtimePaths(appRoot).versions, "0.0.1", "lira"))).toBe(true);
    writeFileSync(join(appRoot, "user.db"), "fake user data");
    const removal = { appRoot, explicitHome: appRoot, cacheRoot: appRoot, preferences: [], controller };
    expect(await removeOrphanService(removal)).toBe(false);
    await uninstallService({ ...removal, deleteData: false });
    expect(existsSync(shim)).toBe(false);
    expect(existsSync(runtimePaths(appRoot).runtime)).toBe(false);
    expect(readFileSync(join(appRoot, "user.db"), "utf8")).toBe("fake user data");
    await installService({ ...common, installer: { kind: "app", path: bundle } });
    rmSync(bundle, { recursive: true });
    expect(await removeOrphanService(removal)).toBe(true);
    expect(existsSync(join(appRoot, "user.db"))).toBe(true);
    await uninstallService({ ...removal, deleteData: true });
    expect(existsSync(appRoot)).toBe(false);
    await uninstallService({ ...removal, cacheRoot: join(root, "missing-cache"), deleteData: true });
    expect(existsSync(appRoot)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("turning the background service off removes it and its runtime, keeps the data, and repeats safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "lira-service-"));
  try {
    const appRoot = join(root, "data");
    const source = join(root, "bundled");
    writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const bundle = join(root, "Lira.app");
    mkdirSync(bundle);
    let installed = false;
    const controller: ServiceController = {
      status: () => ({ installed, running: installed }),
      install: () => { installed = true; },
      restart: () => {},
      uninstall: () => { installed = false; },
    };
    await installService({ appRoot, source, version: "0.0.1", explicitHome: appRoot, controller, installer: { kind: "app", path: bundle } });
    writeFileSync(join(appRoot, "user.db"), "fake user data");
    await removeService({ appRoot, explicitHome: appRoot, controller });
    expect(installed).toBe(false);
    expect(existsSync(runtimePaths(appRoot).runtime)).toBe(false);
    expect(readFileSync(join(appRoot, "user.db"), "utf8")).toBe("fake user data");
    await removeService({ appRoot, explicitHome: appRoot, controller });
    expect(readFileSync(join(appRoot, "user.db"), "utf8")).toBe("fake user data");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the app's lira command follows the bundle, never replaces a user's own command, and uninstall removes it", async () => {
  const root = mkdtempSync(join(tmpdir(), "lira-launcher-"));
  try {
    const appRoot = join(root, "data");
    mkdirSync(appRoot);
    const launcher = join(root, "bin", "lira");
    installAppLauncher(launcher, "/Applications/Lira.app/Contents/Resources/lira");
    expect(readFileSync(launcher, "utf8")).toContain("/Applications/Lira.app/Contents/Resources/lira");
    installAppLauncher(launcher, "/Users/me/Applications/Lira.app/Contents/Resources/lira");
    expect(readFileSync(launcher, "utf8")).toContain("/Users/me/Applications/Lira.app/Contents/Resources/lira");
    const removal = { appRoot, cacheRoot: appRoot, preferences: [], deleteData: false,
      controller: { status: () => ({ installed: false, running: false }), install: () => {}, restart: () => {}, uninstall: () => {} } };
    await uninstallService({ ...removal, launcher });
    expect(existsSync(launcher)).toBe(false);
    writeFileSync(launcher, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    expect(() => installAppLauncher(launcher, "/Applications/Lira.app/Contents/Resources/lira")).toThrow();
    await uninstallService({ ...removal, launcher });
    expect(readFileSync(launcher, "utf8")).toContain("echo mine");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("reopening with a running service avoids redundant launchctl calls while preserving repair", async () => {
  const root = mkdtempSync(join(tmpdir(), "lira-launchd-"));
  try {
    const appRoot = join(root, "data"), source = join(root, "binary"), fake = join(root, "launchctl"), calls = join(root, "calls");
    writeFileSync(source, "fixture");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$1" >> "$LIRA_TEST_CALLS"\nif [ "$1" = bootout ]; then exit 1; fi\nif [ "$1" = print ]; then printf 'pid = 12345\\n'; fi\n`, { mode: 0o755 });
    const previous = process.env.LIRA_TEST_CALLS;
    process.env.LIRA_TEST_CALLS = calls;
    try {
      const controller = launchdController({ homeDir: root, env: { LIRA_TEST_LAUNCHCTL: fake } });
      const input = { appRoot, source, version: "0.0.1", explicitHome: appRoot, controller,
        installer: { kind: "app" as const, path: join(root, "Lira.app") }, runningPid: 12345, runningVersion: "0.0.1" };
      await installService(input);
      const plist = join(root, "Library", "LaunchAgents", `${serviceLabel(appRoot)}.plist`);
      const associated = readFileSync(plist, "utf8");
      expect(associated).toContain("<key>AssociatedBundleIdentifiers</key><array><string>com.lira.app</string></array>");
      writeFileSync(plist, associated.replace("  <key>AssociatedBundleIdentifiers</key><array><string>com.lira.app</string></array>\n", ""));
      await installService(input);
      expect(readFileSync(plist, "utf8")).toBe(associated);
      writeFileSync(calls, "");
      await installService(input);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["print"]);
      writeFileSync(calls, "");
      controller.install({ label: serviceLabel(appRoot), executable: runtimePaths(appRoot).executable,
        appHome: appRoot, logFile: join(runtimePaths(appRoot).runtime, "service.log") }, { start: true });
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["print", "kickstart"]);
    } finally {
      if (previous === undefined) delete process.env.LIRA_TEST_CALLS;
      else process.env.LIRA_TEST_CALLS = previous;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
