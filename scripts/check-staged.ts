// Adapted from pingdotgg/t3code@2306a1f2 vite.config.ts (the `staged` checks behind its pre-commit hook)
/**
 * The pre-commit check (`bun run hooks:install` installs it; `bun run check:staged` runs it by hand): lint the staged
 * version of every staged JS/TS file, the way CI's lint will see it. Files are read from the git index, not the working
 * tree, so a partly staged file is checked as it will be committed. Typecheck, tests and the rest stay in
 * `bun run check:changed` and CI; the hook has to stay fast enough to leave on.
 *
 * jj has no index and never runs git hooks: in a jj checkout run `bun run check:changed` before `jj commit`.
 */
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const CODE = /\.[cm]?[jt]sx?$/;

const git = (args: string[]) => {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString().trim()}`);
  return run.stdout.toString();
};

const staged = git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]).split("\0").filter((file) => CODE.test(file));
if (staged.length === 0) {
  console.log("check:staged: no staged JS/TS files.");
  process.exit(0);
}

// A copy of the index's version of each staged file, laid out like the repo so path-based lint rules still apply, with
// the lint config and the local rule plugin as staged too, and the installed packages beside them.
const config = git(["ls-files", "-z", "--", ".oxlintrc.json", "lint"]).split("\0").filter(Boolean);
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "lira-staged-"));
try {
  git(["checkout-index", `--prefix=${scratch}/`, "--", ...new Set([...staged, ...config])]);
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"));
  // Bun runs oxlint's Node launcher, so the hook works without Node installed.
  const lint = Bun.spawnSync([process.execPath, join(root, "node_modules/.bin/oxlint"), "--deny-warnings", "--report-unused-disable-directives", "--no-error-on-unmatched-pattern", ...staged], {
    cwd: scratch,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (lint.exitCode !== 0) {
    console.error(`check:staged: lint failed on the staged files above. Fix them, or commit with --no-verify to skip.`);
    process.exitCode = 1;
  } else {
    console.log(`check:staged: ${staged.length} staged file${staged.length === 1 ? "" : "s"} lint clean.`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
