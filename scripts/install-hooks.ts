/**
 * `bun run hooks:install [--uninstall]`: a git pre-commit hook in this repository that runs `bun run check:staged`
 * (scripts/check-staged.ts). Opt-in, repo-local (git's own hooks directory, or core.hooksPath when the repo sets one),
 * and it never replaces a hook it did not write. jj never runs git hooks; jj users run `bun run check:changed`.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const MARKER = "# lira: scripts/install-hooks.ts";
const HOOK = `#!/bin/sh
${MARKER}
# Lints the staged files (scripts/check-staged.ts). Skip once with git commit --no-verify; remove with
# bun run hooks:install --uninstall.
exec bun --no-env-file scripts/check-staged.ts
`;

const run = Bun.spawnSync(["git", "rev-parse", "--git-path", "hooks"], { cwd: root, stdout: "pipe", stderr: "pipe" });
if (run.exitCode !== 0) throw new Error(`Not a git checkout: ${run.stderr.toString().trim()}`);
const relativeHooks = run.stdout.toString().trim();
const hooks = isAbsolute(relativeHooks) ? relativeHooks : join(root, relativeHooks);
const hook = join(hooks, "pre-commit");
const ours = existsSync(hook) && readFileSync(hook, "utf8").includes(MARKER);

if (process.argv.includes("--uninstall")) {
  if (ours) {
    rmSync(hook);
    console.log(`Removed ${hook}.`);
  } else {
    console.log(existsSync(hook) ? `${hook} was not installed by Lira; left it alone.` : "No Lira pre-commit hook installed.");
  }
} else if (existsSync(hook) && !ours) {
  console.error(`${hook} already exists and was not written by Lira; left it alone. Add \`bun run check:staged\` to it yourself.`);
  process.exitCode = 1;
} else {
  mkdirSync(hooks, { recursive: true });
  writeFileSync(hook, HOOK);
  chmodSync(hook, 0o755);
  console.log(`Installed ${hook}: commits now lint their staged files.`);
  if (existsSync(join(root, ".jj"))) console.log("This checkout also uses jj, which never runs git hooks: run `bun run check:changed` before `jj commit`.");
}
