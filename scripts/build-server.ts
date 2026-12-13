/** Bundles a server and the HTML it imports, with the React Compiler on: `bun scripts/build-server.ts [entry] [outdir]`.
 *  Defaults to the app server (apps/server/src/index.ts → dist/app); scripts/fixture-server.ts builds the same way.
 *  Run the output from the repo root: Bun.serve resolves the bundled HTML's files from the cwd, so they are named with
 *  `outdir` in their path rather than relative to it. */
import tailwind from "bun-plugin-tailwind";
import { rm } from "node:fs/promises";
import path from "node:path";

const [entry = "apps/server/src/index.ts", out = "dist/app"] = process.argv.slice(2);
const outdir = path.relative(".", out);
await rm(outdir, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: [entry],
  outdir: ".",
  naming: {
    entry: `${outdir}/[name].[ext]`,
    chunk: `${outdir}/[name]-[hash].[ext]`,
    asset: `${outdir}/[name]-[hash].[ext]`,
  },
  publicPath: "/",
  splitting: true,
  target: "bun",
  reactCompiler: true,
  plugins: [tailwind],
  minify: process.env.BUILD_MINIFY !== "0",
  // A built server is a release: test seams (the fake legacy key store) are compiled out.
  define: { "process.env.NODE_ENV": JSON.stringify("production"), "process.env.LIRA_BUILD_FLAVOR": JSON.stringify("release") },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
// `publicPath` makes chunk imports "/dist/app/x.js": a URL for the browser, but an absolute file path for the
// server. Point the server's own chunks (everything its entry reaches) back at their sibling files.
const escapedOutdir = outdir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const serverImport = new RegExp(`(from\\s*|import\\s*\\(?\\s*)"/${escapedOutdir}/([^"]+)"`, "g");
const seen = new Set<string>();
for (const queue = [path.basename(entry).replace(/\.[^.]+$/, ".js")]; queue.length; ) {
  const name = queue.pop()!;
  if (seen.has(name)) continue;
  seen.add(name);
  const file = Bun.file(path.join(outdir, name));
  const code = await file.text();
  await Bun.write(file, code.replace(serverImport, (_, lead, chunk) => (queue.push(chunk), `${lead}"./${chunk}"`)));
}
