/**
 * Compiles lira (CLI + server + bundled React/Tailwind web app) into a single self-contained native executable.
 * Usage:
 *   bun scripts/build-binary.ts [--target bun-darwin-arm64] [--out dist/bin/lira] [--test] [--aot] [--version 0.2.0]
 * `--test` keeps test seams (the fake legacy key store, the fake launchctl) that a release build compiles out.
 * `--aot` uses Bun's native-only AOT compiler (about half the size, faster cold start). The desktop sidecar, which is
 *   only built on its own platform, uses it; the cross-compiled CLI release targets stay on the JIT runtime.
 * `--version` stamps a version other than package.json's (fixture release feeds).
 */
import tailwind from "bun-plugin-tailwind";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

type CompileTarget = Exclude<Bun.BuildConfig["compile"], boolean | string | undefined>["target"];

let aot = false;
let target: CompileTarget | undefined;
let outfile = "dist/bin/lira";
let flavor: "release" | "test" = "release";
let version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--target" && args[i + 1]) target = args[++i] as CompileTarget;
  else if (arg.startsWith("--target=")) target = arg.slice("--target=".length) as CompileTarget;
  else if (arg === "--out" && args[i + 1]) outfile = args[++i]!;
  else if (arg.startsWith("--out=")) outfile = arg.slice("--out=".length);
  else if (arg === "--aot") aot = true;
  else if (arg === "--test") flavor = "test";
  else if (arg === "--version" && args[i + 1]) version = args[++i]!;
  else if (arg.startsWith("--version=")) version = arg.slice("--version=".length);
}

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Invalid --version "${version}".`);
if (aot && target && target !== `bun-${process.platform}-${process.arch}`) {
  throw new Error("--aot only supports the current platform; omit --target or use the native target.");
}
mkdirSync(path.dirname(outfile), { recursive: true });

const t0 = Date.now();
const result = await Bun.build({
  entrypoints: ["apps/server/src/cli/index.ts"],
  compile: { ...(target ? { target } : {}), outfile, autoloadDotenv: false, ...(aot ? { aot: true } : {}) },
  plugins: [tailwind],
  reactCompiler: true,
  minify: true,
  check: true,
  throw: false,
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    "process.env.LIRA_BUILD_FLAVOR": JSON.stringify(flavor),
    "process.env.LIRA_BUILD_VERSION": JSON.stringify(version),
  },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const bytes = statSync(outfile).size;
console.log(
  `Built ${outfile} v${version}${flavor === "test" ? " [test]" : ""} (${(bytes / 1024 / 1024).toFixed(1)} MB)${target ? ` for ${target}` : ""} in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
);
