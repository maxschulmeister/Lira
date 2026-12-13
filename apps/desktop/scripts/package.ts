/**
 * `bun scripts/package.ts [--dist] [--test] [--version <semver>] [--out <dir>] [--skip-sidecar]`: an unpacked macOS arm64
 * LocalBoard.app from electron-builder.yml, and with `--dist` (`bun run dist:desktop`) its DMG and ZIP as well, plus the
 * update manifest (`latest-mac.yml`) and blockmaps electron-builder writes for the GitHub feed baked into the app
 * (scripts/release-channel.ts; a preview version has none). Nothing is published. The app is signed before either is
 * written (scripts/sign.ts: ad hoc, or a local test identity), and every build checks that the bundle and its sidecar
 * carry one version: package.json's, or `--version` for fixture feeds. Like T3's staged production tree, the app is staged outside the workspace with only the bundled
 * shell and the server binary, so no workspace node_modules reach the package. `--test` builds the fail-closed test
 * flavour (apps/desktop/src/main.ts) under its own bundle id and without URL types in Info.plist, so launching it never
 * registers an OS link handler.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Arch, build, Platform, type Configuration } from "electron-builder";
import { buildDesktopShell, type DesktopFlavor } from "./build";
import { ensureElectron } from "./electron";
import { writeLicenseReport } from "../../../scripts/licenses";
import { publishConfig, releaseDecision } from "./release-channel";
import { sidecarPath, verifySignatures } from "./sign";

const desktop = resolve(import.meta.dir, "..");
const repo = resolve(desktop, "../..");

/** `dir` is the unpacked app only; `dist` also writes the DMG and ZIP next to it. */
export type PackageTarget = "dir" | "dist";

/** The one version every part of a build carries: desktop (Info.plist, app.getVersion), sidecar and CLI. */
export const desktopVersion = () => (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;

/** Fails unless the bundle and its sidecar (also the `localboard` CLI) report `version`. */
export function verifyVersionStamp(app: string, version: string): { bundle: string; sidecar: string } {
  const plist = (key: string) =>
    Bun.spawnSync(["plutil", "-extract", key, "raw", "-o", "-", join(app, "Contents", "Info.plist")]).stdout.toString().trim();
  const bundle = plist("CFBundleShortVersionString");
  const isolated = { PATH: "/usr/bin:/bin", HOME: tmpdir(), LOCALBOARD_HOME: join(tmpdir(), "localboard-version-check") };
  const run = Bun.spawnSync([sidecarPath(app), "--version"], { env: isolated, stdout: "pipe", stderr: "pipe" });
  const sidecar = run.stdout.toString().trim();
  const problems = [
    bundle !== version && `Info.plist CFBundleShortVersionString is ${bundle || "missing"}`,
    plist("CFBundleVersion") !== version && `Info.plist CFBundleVersion is ${plist("CFBundleVersion") || "missing"}`,
    sidecar !== `localboard v${version}` && `the sidecar reports "${sidecar || run.stderr.toString().trim()}"`,
  ].filter(Boolean);
  if (problems.length) throw new Error(`Version stamp check failed (expected ${version}): ${problems.join("; ")}.`);
  return { bundle, sidecar };
}

export async function packageDesktop(options: {
  flavor: DesktopFlavor;
  output: string;
  sidecar: boolean;
  target?: PackageTarget;
  /** Defaults to package.json's. */
  version?: string;
}): Promise<string> {
  const dist = join(desktop, "dist");
  const sidecar = join(dist, "resources", "localboard");
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string; description: string; license: string };
  const version = options.version ?? manifest.version;
  const decision = releaseDecision(version);
  await buildDesktopShell(dist, options.flavor, version);
  const webBuild = Bun.spawn([process.execPath, "build.ts"], { cwd: repo, stdout: "inherit", stderr: "inherit" });
  if (await webBuild.exited !== 0) throw new Error("The LocalBoard web bundle did not build.");
  if (options.sidecar) {
    const flavorArgs = options.flavor === "test" ? ["--test"] : [];
    const compile = Bun.spawn([process.execPath, "scripts/build-binary.ts", "--out", sidecar, "--version", version, ...flavorArgs], { cwd: repo, stdout: "inherit", stderr: "inherit" });
    if (await compile.exited !== 0) throw new Error("The LocalBoard server binary did not build.");
  }
  const test = options.flavor === "test";
  const productName = test ? "LocalBoard Test" : "LocalBoard";
  const target = options.target ?? "dir";
  const stage = mkdtempSync(join(realpathSync(tmpdir()), "localboard-package-"));
  try {
    mkdirSync(join(stage, "dist", "resources"), { recursive: true });
    for (const file of ["main.cjs", "preload.cjs", "resources/localboard"]) copyFileSync(join(dist, file), join(stage, "dist", file));
    // Stage the built web assets (without sourcemaps) inside ASAR so Electron serves HTML/CSS/JS/fonts directly from disk.
    const webDist = join(repo, "apps", "web", "dist");
    const stagedWeb = join(stage, "dist", "web");
    mkdirSync(stagedWeb, { recursive: true });
    for (const entry of readdirSync(webDist, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.endsWith(".map")) {
        copyFileSync(join(webDist, entry.name), join(stagedWeb, entry.name));
      }
    }
    // Notices for everything the package ships (scripts/licenses.ts) and Electron's own Chromium/Node credits.
    const licenses = await writeLicenseReport(join(stage, "dist", "licenses"));
    if (licenses.problems.length) throw new Error(`License problems in distributed packages: ${licenses.problems.join("; ")}.`);
    writeFileSync(join(stage, "package.json"), JSON.stringify({
      name: "localboard-desktop", productName, version, description: manifest.description,
      license: manifest.license, author: "LocalBoard", main: "dist/main.cjs",
    }, null, 2));
    const base = Bun.YAML.parse(readFileSync(join(desktop, "electron-builder.yml"), "utf8")) as Configuration;
    const electron = await ensureElectron();
    copyFileSync(join(resolve(dirname(electron), "../../.."), "LICENSES.chromium.html"), join(stage, "dist", "licenses", "LICENSES.chromium.html"));
    const config: Configuration = {
      ...base,
      ...(test ? { appId: `${base.appId}.test`, productName, protocols: undefined } : {}),
      // Package the Electron already downloaded for development instead of fetching another copy.
      electronDist: resolve(dirname(electron), "../../.."),
      electronVersion: (JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")) as { devDependencies: { electron: string } }).devDependencies.electron,
      directories: { output: options.output },
      mac: { ...base.mac, icon: join(desktop, "icons", "icon.icns") },
      // No spaces: GitHub renames assets with spaces, which would break the manifest's file names.
      artifactName: `${productName.replace(/ /g, "-")}-\${version}-\${arch}.\${ext}`,
      // Signed here, before electron-builder writes the DMG and ZIP; `identity: null` disables automatic signing identity discovery.
      afterPack: join(desktop, "scripts", "sign.ts"),
      // The GitHub feed for app-update.yml and latest-mac.yml; `publish: "never"` below means nothing is uploaded. A test
      // package carries it too, so its manifests exist, but updates only from the local mock (apps/desktop/src/main.ts).
      publish: publishConfig(decision),
    };
    // A config file path (not an object) stops electron-builder merging in the auto-discovered electron-builder.yml.
    writeFileSync(join(stage, "electron-builder.json"), JSON.stringify(config, null, 2));
    process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    const targets = Platform.MAC.createTarget(target === "dist" ? ["dmg", "zip"] : "dir", Arch.arm64);
    await build({ projectDir: stage, config: join(stage, "electron-builder.json"), targets, publish: "never" });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const app = join(options.output, "mac-arm64", `${productName}.app`);
  verifySignatures(app);
  verifyVersionStamp(app, version);
  return app;
}

if (import.meta.main) {
  const outIndex = process.argv.indexOf("--out");
  const output = outIndex > 0 ? resolve(process.argv[outIndex + 1]!) : join(desktop, "release");
  const versionIndex = process.argv.indexOf("--version");
  const version = versionIndex > 0 ? process.argv[versionIndex + 1]!.replace(/^v/, "") : desktopVersion();
  const app = await packageDesktop({
    version,
    flavor: process.argv.includes("--test") ? "test" : "release",
    output,
    sidecar: !process.argv.includes("--skip-sidecar"),
    target: process.argv.includes("--dist") ? "dist" : "dir",
  });
  const signatures = verifySignatures(app);
  console.log(`${app}\n  version ${version}; signed ${signatures.app}; sidecar ${signatures.sidecar}`);
  if (process.argv.includes("--dist")) {
    for (const file of readdirSync(output).filter((name) => /\.(dmg|zip|blockmap|yml)$/.test(name))) console.log(join(output, file));
  }
}
