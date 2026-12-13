import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import tailwind from "bun-plugin-tailwind";
import { ensureElectron } from "../apps/desktop/scripts/electron";

const args = process.argv.slice(2);
const explore = args.includes("--explore");
const stress = args.includes("--stress");
const many = args.includes("--many-boards");
const memory = args.includes("--memory");
const count = Number(args.find(arg => !arg.startsWith("--")) ?? 50_000);
if (many && stress) throw Error("Choose either --many-boards or --stress");
if (stress && (explore || count < 402)) throw Error("Stress mode needs at least 402 tickets and cannot run with --explore");
if (!Number.isSafeInteger(count) || count < 100) throw Error("Expected at least 100 tickets");
const dir = mkdtempSync(join(tmpdir(), "localboard-perf-"));
try {
  if (memory) console.error(`[memory] Building renderer bundle...`);
  const build = await Bun.build({
    entrypoints: ["apps/web/src/index.html"], target: "browser", publicPath: "/", outdir: dir,
    minify: true, reactCompiler: true, plugins: [tailwind],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!build.success) throw new AggregateError(build.logs, "Renderer build failed");
  if (memory) console.error(`[memory] Launching Electron (${count.toLocaleString()} issues, ${many ? 12 : 2} boards)...`);
  const electron = await ensureElectron();
  const child = Bun.spawn([
    electron, join(import.meta.dir, "desktop.cjs"), dir, String(count),
    ...(many ? ["--many-boards"] : []),
    ...(memory ? ["--memory"] : []),
    ...(explore ? ["--explore"] : stress ? ["--stress"] : []),
  ], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    stdout: "inherit", stderr: "inherit",
  });
  process.exitCode = await child.exited;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
