import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareVersions,
  launcherScript,
  ownsLauncher,
  pruneVersions,
  readLauncherTarget,
  releaseAsset,
  releaseFeed,
  runtimeLayout,
  runtimeOfExecutable,
  versionOfExecutable,
  writeLauncher,
} from "./runtime";
import { plistExecutable, renderServicePlist, serviceLabel, servicePlistPath } from "./service";

const scratch: string[] = [];
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lira-install-test-")));
  scratch.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeVersion(versionsDir: string, version: string) {
  mkdirSync(join(versionsDir, version), { recursive: true });
  const executable = join(versionsDir, version, "lira");
  writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(versionsDir, version, ".install-complete"), `${version}\n`);
  return executable;
}

describe("versioned runtime", () => {
  test("launcher scripts round-trip T3's exact two-line format, quotes included", () => {
    const dir = tempDir();
    const target = "/Users/o'neil/Library/Application Support/Lira/runtime/versions/0.2.0/lira";
    const launcher = join(dir, "lira");
    writeFileSync(launcher, launcherScript(target));
    expect(readFileSync(launcher, "utf8")).toBe(`#!/bin/sh\nexec '/Users/o'\\''neil/Library/Application Support/Lira/runtime/versions/0.2.0/lira' "$@"\n`);
    expect(readLauncherTarget(launcher)).toBe(target);
    writeFileSync(launcher, `${launcherScript(target)}echo edited\n`);
    expect(readLauncherTarget(launcher)).toBeUndefined();
  });

  test("only launchers into this runtime's versions are owned", () => {
    const root = tempDir();
    const layout = runtimeLayout(join(root, "runtime"));
    const executable = fakeVersion(layout.versionsDir, "0.1.0");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const ours = join(bin, "ours");
    writeLauncher(ours, executable);
    const link = join(bin, "link");
    symlinkSync(executable, link);
    const elsewhere = join(bin, "elsewhere");
    writeFileSync(elsewhere, launcherScript("/usr/local/bin/lira"));
    const nested = join(bin, "nested");
    writeFileSync(nested, launcherScript(join(layout.versionsDir, "0.1.0", "tools", "lira")));
    const user = join(bin, "user");
    writeFileSync(user, "#!/bin/sh\nexec lira-dev \"$@\"\n");
    chmodSync(user, 0o755);
    expect([ours, link, elsewhere, nested, user].map((launcher) => ownsLauncher(layout, launcher))).toEqual([true, true, false, false, false]);
    expect(versionOfExecutable(layout.versionsDir, join(layout.versionsDir, ".staging-x", "lira"))).toBeUndefined();
    expect(runtimeOfExecutable(executable)).toEqual({ layout, version: "0.1.0" });
    expect(runtimeOfExecutable("/Applications/Lira.app/Contents/Resources/lira")).toBeUndefined();
    // Uninstall deletes the runtime folder, so only `runtime/versions/<v>` with its completion record counts.
    const tools = join(root, "tools");
    expect(runtimeOfExecutable(fakeVersion(join(tools, "versions"), "1"))).toBeUndefined();
    const half = join(layout.versionsDir, "0.3.0");
    mkdirSync(half);
    writeFileSync(join(half, "lira"), "", { mode: 0o755 });
    expect(runtimeOfExecutable(join(half, "lira"))).toBeUndefined();
  });

  test("writeLauncher swaps the script in place and prune keeps what launchers and callers still use", () => {
    const root = tempDir();
    const layout = runtimeLayout(join(root, "runtime"));
    const v1 = fakeVersion(layout.versionsDir, "0.1.0");
    const v2 = fakeVersion(layout.versionsDir, "0.2.0");
    fakeVersion(layout.versionsDir, "0.0.9");
    fakeVersion(layout.versionsDir, "0.1.5");
    const launcher = join(root, "lira");
    writeLauncher(launcher, v1);
    writeFileSync(layout.launchersFile, `${launcher}\nrelative/ignored\n`);
    writeLauncher(launcher, v2);
    expect(readLauncherTarget(launcher)).toBe(v2);
    expect(pruneVersions(layout, ["0.1.5"]).sort()).toEqual(["0.0.9", "0.1.0"]);
  });

  test("versions, feed and asset names", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("v1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.0-nightly.1", "1.0.0")).toBe(-1);
    expect(releaseFeed({}).baseUrl).toBe("https://github.com/sairajchouhan/Lira/releases");
    expect(releaseFeed({ LIRA_RELEASE_BASE_URL: "http://127.0.0.1:9/feed/" }).baseUrl).toBe("http://127.0.0.1:9/feed");
    expect(releaseAsset("darwin", "arm64")).toBe("lira-darwin-arm64.tar.gz");
    expect(() => releaseAsset("win32", "x64")).toThrow(/no lira release/);
  });
});

describe("launchd service", () => {
  test("the plist pins a versioned executable, escapes XML and embeds only an explicit home", () => {
    const executable = "/Users/a&b/Library/Application Support/Lira/runtime/versions/0.2.0/lira";
    const plist = renderServicePlist({ label: serviceLabel(), executable, logFile: "/tmp/<log>.txt" });
    expect(plist).toContain("<key>Label</key><string>com.lira.service</string>");
    expect(plist).toContain("<key>AssociatedBundleIdentifiers</key><array><string>com.lira.app</string></array>");
    expect(plist).toContain("<string>/Users/a&amp;b/Library/Application Support/Lira/runtime/versions/0.2.0/lira</string>");
    expect(plist).toContain("<string>--service-entry</string>");
    expect(plist).toContain("<dict><key>SuccessfulExit</key><false/></dict>");
    expect(plist).toContain("<string>/tmp/&lt;log&gt;.txt</string>");
    expect(plist).not.toContain("LIRA_HOME");
    expect(plistExecutable(plist)).toBe(executable);
    const isolated = renderServicePlist({ label: serviceLabel("/tmp/home"), executable, appHome: "/tmp/home", logFile: "/tmp/l" });
    expect(isolated).toContain("<key>LIRA_HOME</key><string>/tmp/home</string>");
    expect(serviceLabel("/tmp/home")).toMatch(/^com\.lira\.service\.[0-9a-f]{12}$/);
    expect(serviceLabel("/tmp/home")).not.toBe(serviceLabel("/tmp/other"));
    expect(servicePlistPath("com.lira.service", "/Users/x")).toBe("/Users/x/Library/LaunchAgents/com.lira.service.plist");
  });

  test("plists parse with plutil on macOS", () => {
    if (process.platform !== "darwin") return;
    const dir = tempDir();
    const file = join(dir, "service.plist");
    writeFileSync(file, renderServicePlist({ label: serviceLabel(), executable: "/a & b/'q'/lira", appHome: "/h <x>", logFile: "/l" }));
    const read = (key: string) => Bun.spawnSync(["/usr/bin/plutil", "-extract", key, "raw", file]).stdout.toString().trim();
    expect(read("AssociatedBundleIdentifiers.0")).toBe("com.lira.app");
    expect(read("ProgramArguments.0")).toBe("/a & b/'q'/lira");
    expect(read("EnvironmentVariables.LIRA_HOME")).toBe("/h <x>");
    expect(Bun.spawnSync(["/usr/bin/plutil", "-lint", file]).exitCode).toBe(0);
  });
});
