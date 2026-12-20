import { copyFileSync } from "node:fs";
import { join, resolve } from "node:path";

const desktop = resolve(import.meta.dir, "..");
const repo = resolve(desktop, "../..");

export type DesktopFlavor = "release" | "test";

/** `test` bakes in a shell that refuses to run without a disposable home, user data and port (apps/desktop/src/main.ts).
 *  `version` is the one the package stamps everywhere (default: package.json's). */
export async function buildDesktopShell(
  outdir: string,
  flavor: DesktopFlavor = "release",
  version?: string,
  options?: { check?: boolean },
): Promise<void> {
  const result = await Bun.build({
    entrypoints: ["main.ts", "preload.ts"].map((file) => join(desktop, "src", file)),
    outdir,
    naming: "[name].cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
    check: options?.check,
    throw: false,
    define: {
      "process.env.LIRA_DESKTOP_FLAVOR": JSON.stringify(flavor),
      "process.env.LIRA_BUILD_FLAVOR": JSON.stringify(flavor),
      ...(version ? { "process.env.LIRA_DESKTOP_VERSION": JSON.stringify(version) } : {}),
    },
  });
  if (!result.success) {
    const details = result.logs.map((log) =>
      log.position ? `${log.position.file}:${log.position.line}:${log.position.column} ${log.message}` : String(log),
    );
    throw new Error(details.join("\n"));
  }
  // The amber dock icon an unpacked (development) shell shows; packages carry icons/icon.icns instead.
  copyFileSync(join(desktop, "icons", "dev-icon.png"), join(outdir, "dev-icon.png"));
}

if (import.meta.main) {
  const flavor: DesktopFlavor = process.argv.includes("--test") ? "test" : "release";
  const outdir = join(desktop, "dist");
  await buildDesktopShell(outdir, flavor);
  const sidecar = join(outdir, "resources", process.platform === "win32" ? "lira.exe" : "lira");
  const build = Bun.spawn([process.execPath, "scripts/build-binary.ts", "--aot", "--out", sidecar, ...(flavor === "test" ? ["--test"] : [])], {
    cwd: repo, stdout: "inherit", stderr: "inherit",
  });
  if (await build.exited !== 0) process.exitCode = 1;
}
