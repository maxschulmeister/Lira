/**
 * `bun run preview:desktop [--skip-build] [--fresh] [--trace] [--writable]`
 *
 * Builds the exact packaged desktop `.app` (`Lira Test.app`, identical ASAR + compiled sidecar to release)
 * and launches it against an isolated, read-only snapshot of your local prod Lira cache & settings.
 *
 * Safety guarantees:
 * - Never touches your running prod app on :4747, its LaunchAgent, its Keychain, or its files.
 * - Uses an isolated ephemeral port (away from 4747–4756, 4800, 6000) and owns its own sidecar (exits on Cmd+Q).
 * - Forces `writes: false` in the copied settings.json by default so Jira is strictly read-only (pass `--writable` to override).
 * - Keeps the preview home & Electron userData between runs so you can test real `Cmd+Q` -> relaunch with `--skip-build`.
 * - Pass `--fresh` to wipe and re-snapshot from your current prod cache.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { defaultAppRoot, defaultCacheRoot } from "@lira/server/cli/env";
import { desktopVersion, packageDesktop } from "../apps/desktop/scripts/package";

const repo = resolve(import.meta.dir, "..");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--skip-build");
const fresh = args.has("--fresh");
const trace = args.has("--trace");
const writable = args.has("--writable");

const previewRoot = join(homedir(), "Library", "Caches", "Lira-preview");
const previewHome = join(previewRoot, "home");
const previewUserData = join(previewRoot, "userData");
const previewOut = join(repo, "apps", "desktop", "release", "preview");
const appBundle = join(previewOut, "mac-arm64", "Lira Test.app");
const appExecutable = join(appBundle, "Contents", "MacOS", "Lira Test");

const forbidden = (port: number) => port === 6000 || port === 4800 || (port >= 4747 && port <= 4756);
function isolatedPort(): number {
  for (;;) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = Number(probe.port);
    probe.stop(true);
    if (port > 1024 && port <= 65500 && !forbidden(port)) return port;
  }
}

function copyIfExists(src: string, dst: string) {
  if (!existsSync(src)) return;
  cpSync(src, dst, { recursive: true, force: true });
}

function sanitizeSettings(file: string, allowWrites: boolean) {
  if (!existsSync(file)) return;
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete data.port;
    if (!allowWrites) data.writes = false;
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  } catch (error) {
    console.error(`[preview] Warning: could not sanitize ${file}:`, error);
  }
}

function snapshotProdData() {
  const prodApp = defaultAppRoot();
  const prodCache = defaultCacheRoot();
  if (!existsSync(prodApp)) {
    throw new Error(`No Lira data found at ${prodApp}.`);
  }
  console.error(`[preview] Snapshotting prod data into ${previewHome} (${writable ? "WRITABLE" : "read-only"})...`);
  rmSync(previewHome, { recursive: true, force: true });
  mkdirSync(previewHome, { recursive: true });

  // Copy durable files (settings, user.db, secrets, profiles) without runtime lock/port/service files.
  for (const name of ["settings.json", "user.db", "user.db-wal", "user.db-shm", "secrets"]) {
    copyIfExists(join(prodApp, name), join(previewHome, name));
  }
  // Copy rebuildable cache (cache.db + WAL) into previewHome (LIRA_HOME overrides both appRoot and cacheRoot).
  for (const name of ["cache.db", "cache.db-wal", "cache.db-shm"]) {
    copyIfExists(join(prodCache, name), join(previewHome, name));
  }
  sanitizeSettings(join(previewHome, "settings.json"), writable);

  // Copy any additional profiles (`profiles/<id>`).
  const prodProfiles = join(prodApp, "profiles");
  if (existsSync(prodProfiles)) {
    for (const entry of readdirSync(prodProfiles, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dstProfile = join(previewHome, "profiles", entry.name);
      mkdirSync(dstProfile, { recursive: true });
      for (const name of ["settings.json", "user.db", "user.db-wal", "user.db-shm", "secrets"]) {
        copyIfExists(join(prodProfiles, entry.name, name), join(dstProfile, name));
      }
      for (const name of ["cache.db", "cache.db-wal", "cache.db-shm"]) {
        copyIfExists(join(prodCache, "profiles", entry.name, name), join(dstProfile, name));
      }
      sanitizeSettings(join(dstProfile, "settings.json"), writable);
    }
  }
}

if (fresh || !existsSync(join(previewHome, "settings.json"))) {
  snapshotProdData();
} else {
  console.error(`[preview] Reusing existing snapshot in ${previewHome} (pass --fresh to re-copy from prod).`);
}

if (fresh) {
  rmSync(previewUserData, { recursive: true, force: true });
}
mkdirSync(previewUserData, { recursive: true });

if (!skipBuild || !existsSync(appExecutable)) {
  const version = desktopVersion();
  console.error(`[preview] Packaging Lira Test.app (v${version}, release ASAR + compiled sidecar)...`);
  await packageDesktop({
    version,
    flavor: "test",
    output: previewOut,
    sidecar: true,
    target: "dir",
  });
} else {
  console.error(`[preview] Reusing packaged ${appBundle} (--skip-build).`);
}

const port = isolatedPort();
console.error(`[preview] Launching Lira Test.app on isolated port ${port} (${writable ? "WRITABLE" : "read-only"})...`);
console.error(`[preview] Quit with Cmd+Q; re-run with \`bun run preview:desktop --skip-build\` to test Cmd+Q -> relaunch.`);

const child = Bun.spawn([appExecutable], {
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: undefined,
    LIRA_HOME: previewHome,
    // The preview's profile folder differs from prod's, so prod's keychain item is not its own; never touch it.
    LIRA_KEYCHAIN: "off",
    LIRA_DESKTOP_USER_DATA: previewUserData,
    LIRA_TEST_OWN_SIDECAR: "1",
    LIRA_DISABLE_AUTO_UPDATE: "1",
    PORT: String(port),
    ...(trace ? { LIRA_TRACE_STARTUP: "1" } : {}),
  },
  stdout: "inherit",
  stderr: "inherit",
});

process.exitCode = await child.exited;
