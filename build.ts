import tailwind from "bun-plugin-tailwind";
import { rm } from "node:fs/promises";
import path from "node:path";

const outdir = path.join(process.cwd(), "apps/web/dist");
const check = process.argv.includes("--check");
await rm(outdir, { recursive: true, force: true });

const entrypoints = ["apps/web/src/index.html"];

const result = await Bun.build({
  entrypoints,
  outdir,
  publicPath: "/",
  plugins: [tailwind],
  reactCompiler: true,
  minify: true,
  splitting: true,
  target: "browser",
  sourcemap: "linked",
  check,
  throw: false,
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

for (const output of result.outputs) {
  console.log(
    ` ${path.relative(process.cwd(), output.path)}  ${(output.size / 1024).toFixed(1)} KB`,
  );
}
