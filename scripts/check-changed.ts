// Adapted from pingdotgg/t3code@2306a1f2 scripts/check-changed.ts
/**
 * Runs the fast checks for this branch's changes: lint of the changed files, typecheck and build of the affected
 * workspace packages and their dependents (Turborepo, cached), typecheck of changed root scripts, the tests beside or
 * importing the changed modules, and the TLA+ models when a modelled file changed. CI still runs the full suites.
 *
 *   bun run check:changed                  compare against the closest merge base with any remote's main
 *   bun run check:changed <ref>            compare against the merge base with <ref> (HEAD: only uncommitted work)
 *   bun run check:changed --plan           print the affected packages and steps, run nothing
 *   bun run check:changed --compact        only print failing/timed-out step output plus the summary
 *   bun run check:changed --no-cache       ignore the last-pass cache and run Turborepo with --force
 *   bun run check:changed --concurrency 1  run the steps one at a time (also CHECK_CHANGED_CONCURRENCY)
 *   bun run check:changed --timeout 600    seconds before a step is killed (also CHECK_CHANGED_TIMEOUT; default 900)
 *
 * Uncommitted and untracked files count. A file belongs to the workspace package whose directory holds it (dependencies
 * and devDependencies on `workspace:*` give the graph); anything else belongs to the root. Repo-wide inputs (lockfile,
 * tsconfig, lint config, …) affect every package. A rerun on exactly the inputs of the last passing run prints that
 * run's summary.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const GiB = 1024 ** 3;
export const ROOT_OWNER = "//";
const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /\.test\.[cm]?[jt]sx?$/;

/** Changes that need no checks. */
const INERT = [/^docs\//, /^\.(agents|claude|raj)\//, /^[^/]+\.md$/, /^LICENSE$/, /^THIRD_PARTY_NOTICES$/, /(^|\/)AGENTS\.md$/];
/** Repo-wide inputs: every package is affected, and lint and the root typecheck run in full. */
const RUNS_EVERYTHING = [/^package\.json$/, /^bun\.lock$/, /^tsconfig\.json$/, /^bunfig\.toml$/, /^bun-env\.d\.ts$/, /^\.oxlintrc\.json$/, /^turbo\.json$/, /^patches\//, /^lint\//];
/** Root files a package builds from or imports by relative path (turbo.json declares the same inputs). */
const EXTRA_OWNERS: Array<[RegExp, string[]]> = [
  [/^build\.ts$/, ["@lira/web"]],
  [/^scripts\/(search-benchmark|fixtures\/search)\.ts$/, ["@lira/web"]],
  [/^scripts\/(build-binary|licenses|mock-update-server)\.ts$/, ["@lira/desktop"]],
];
/** Files the TLA+ models (scripts/verify-models.ts) describe; changing one reruns them with their bug replays. */
const MODEL_INPUTS = [
  /^specs\//,
  /^scripts\/verify-models\.ts$/,
  /(^|\/)(outbox|local-edits|local-data|jira-sync|server-data|draft-uploads|jira-media|jira-writes|inbox-store|inbox|write-journal|write-ledger|lazy-loadable|media-loader|error-boundary)\.tsx?$/,
];

export type WorkspacePackage = { name: string; dir: string; deps: string[]; scripts: Record<string, string>; exports: Record<string, string> };

export function readWorkspace(repo = root): WorkspacePackage[] {
  const manifest = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { workspaces: { packages: string[] } | string[] };
  const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : manifest.workspaces.packages;
  const dirs = patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return existsSync(join(repo, parent)) ? readdirSync(join(repo, parent)).map((entry) => `${parent}/${entry}`) : [];
  }).filter((dir) => existsSync(join(repo, dir, "package.json"))).sort();
  return dirs.map((dir) => {
    const pkg = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8"));
    const deps = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })
      .filter(([, version]) => String(version).startsWith("workspace:")).map(([name]) => name).sort();
    const exports = typeof pkg.exports === "object" && pkg.exports ? pkg.exports : {};
    return { name: pkg.name, dir, deps, scripts: pkg.scripts ?? {}, exports };
  });
}

export type Decision = {
  /** Workspace packages owning a changed file, plus everything that depends on them. */
  affected: string[];
  /** A repo-wide input changed. */
  everything: boolean;
  /** Changed files outside every workspace package. */
  rootFiles: string[];
  /** Changed files that need no checks. */
  inert: string[];
};

export function decide(files: string[], packages: WorkspacePackage[]): Decision {
  const owners = new Set<string>();
  const rootFiles: string[] = [];
  const inert: string[] = [];
  let everything = false;
  for (const file of files) {
    if (INERT.some((pattern) => pattern.test(file))) {
      inert.push(file);
      continue;
    }
    if (RUNS_EVERYTHING.some((pattern) => pattern.test(file))) everything = true;
    for (const [pattern, names] of EXTRA_OWNERS) if (pattern.test(file)) names.forEach((name) => owners.add(name));
    const owner = packages.filter((pkg) => file.startsWith(`${pkg.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (owner) owners.add(owner.name);
    else rootFiles.push(file);
  }
  if (everything) packages.forEach((pkg) => owners.add(pkg.name));
  // Dependents, transitively: a package is affected when anything it depends on is.
  const affected = new Set(owners);
  for (let grew = true; grew;) {
    grew = false;
    for (const pkg of packages) {
      if (!affected.has(pkg.name) && pkg.deps.some((dep) => affected.has(dep))) {
        affected.add(pkg.name);
        grew = true;
      }
    }
  }
  return { affected: [...affected].filter((name) => packages.some((pkg) => pkg.name === name)).sort(), everything, rootFiles, inert };
}

/** A package's command, run by Bun: its node_modules/.bin wrapper is a Node script, and Node need not be installed. */
const bin = (name: string) => [process.execPath, join(root, "node_modules/.bin", name)];
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Test files to run: changed tests, tests beside a changed module (foo.ts → foo.test.ts), and tests in affected packages
 *  (or the root) that import a changed module by its package export or by a relative path. Not the whole import graph:
 *  one shared module reaches most of the app, and CI runs the full suites. */
export function selectTests(options: { files: string[]; packages: WorkspacePackage[]; affected: string[]; listFiles: (dir: string) => string[] }): string[] {
  const { files, packages, affected, listFiles } = options;
  const code = files.filter((file) => CODE.test(file) && existsSync(join(root, file)));
  const tests = new Set(code.filter((file) => TEST.test(file)));
  for (const file of code) {
    const dir = dirname(file);
    const prefix = `${basename(file).replace(CODE, "")}.`;
    for (const entry of readdirSync(join(root, dir))) {
      if (entry.startsWith(prefix) && TEST.test(entry)) tests.add(dir === "." ? entry : `${dir}/${entry}`);
    }
  }
  const sources = code.filter((file) => !TEST.test(file));
  const specifiers: string[] = [];
  const relatives = new Map<string, string[]>();
  for (const file of sources) {
    const owner = packages.find((pkg) => file.startsWith(`${pkg.dir}/`));
    if (!owner) continue;
    for (const [subpath, target] of Object.entries(owner.exports)) {
      if (typeof target === "string" && join(owner.dir, target) === file) specifiers.push(`${owner.name}/${subpath.replace(/^\.\//, "")}`);
    }
    relatives.set(owner.dir, [...(relatives.get(owner.dir) ?? []), basename(file).replace(CODE, "")]);
  }
  const scanned = [...packages.filter((pkg) => affected.includes(pkg.name)).map((pkg) => pkg.dir), ROOT_OWNER];
  if (specifiers.length || relatives.size) {
    const byPackage = specifiers.map((specifier) => new RegExp(`["']${escapeRegExp(specifier)}["']`));
    for (const dir of scanned) {
      const local = (relatives.get(dir) ?? []).map((name) => new RegExp(`["']\\.{1,2}/(?:[^"']*/)?${escapeRegExp(name)}(?:\\.[cm]?[jt]sx?)?["']`));
      const patterns = [...byPackage, ...local];
      if (!patterns.length) continue;
      for (const test of listFiles(dir).filter((file) => TEST.test(file))) {
        const text = readFileSync(join(root, test), "utf8");
        if (patterns.some((pattern) => pattern.test(text))) tests.add(test);
      }
    }
  }
  return [...tests].filter((file) => !file.startsWith("e2e/")).sort();
}

// --- Running steps (T3's runSteps: a budget of parallel slots, output printed as each step finishes) ---

export type Outcome = "pass" | "FAIL" | "TIMEOUT";
type Step = { name: string; command: string[]; weight?: number };
type StepResult = { name: string; outcome: Outcome; seconds: number; output: string };

export const defaultConcurrency = (cores: number, bytes: number) => Math.max(1, Math.min(Math.floor(cores / 2), Math.floor(bytes / (6 * GiB))));

/** Process groups of running steps, stopped with this script on Ctrl-C or a kill. */
const running = new Set<number>();
let interrupted = false;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => {
    interrupted = true;
    for (const pid of running) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }
    process.exit(code);
  });
}

async function runStep(step: Step, timeoutSeconds: number): Promise<StepResult> {
  const started = performance.now();
  // Its own process group, so a timeout stops everything the step started (turbo's children included).
  const proc = Bun.spawn(step.command, {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1", ...(process.stdout.isTTY ? { FORCE_COLOR: "1" } : {}) },
  });
  running.add(proc.pid);
  if (interrupted) process.kill(-proc.pid, "SIGKILL");
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
  }, timeoutSeconds * 1000);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  running.delete(proc.pid);
  return {
    name: step.name,
    outcome: timedOut ? "TIMEOUT" : code === 0 ? "pass" : "FAIL",
    seconds: (performance.now() - started) / 1000,
    output: `${stdout}${stderr}`.trimEnd(),
  };
}

async function runSteps(steps: Step[], options: { concurrency: number; timeoutSeconds: number; compact: boolean }): Promise<StepResult[]> {
  let free = options.concurrency;
  const waiting: Array<() => void> = [];
  // Steps claim slots in order, so a light step never starves a heavier one queued ahead of it.
  let admission = Promise.resolve();
  const acquire = (weight: number) => {
    const turn = admission.then(() => new Promise<void>((ready) => {
      const take = () => {
        if (free < weight) return void waiting.push(take);
        free -= weight;
        ready();
      };
      take();
    }));
    admission = turn;
    return turn;
  };
  const release = (weight: number) => {
    free += weight;
    waiting.splice(0).forEach((wake) => wake());
  };
  return Promise.all(steps.map(async (step) => {
    const weight = Math.min(step.weight ?? 1, options.concurrency);
    await acquire(weight);
    try {
      const result = await runStep(step, options.timeoutSeconds);
      const mark = result.outcome === "pass" ? "✓" : "✗";
      console.log(`\n${mark} ${result.name} (${result.seconds.toFixed(1)}s) $ ${step.command.join(" ")}`);
      if (result.output && (!options.compact || result.outcome !== "pass")) console.log(result.output);
      return result;
    } finally {
      release(weight);
    }
  }));
}

// --- Git ---

function git(args: string[]): Buffer {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString().trim()}`);
  return run.stdout;
}
const gitLines = (args: string[]) => git(args).toString().split("\n").filter(Boolean);

function comparisonBase(explicitRef: string | undefined): { ref: string; base: string } {
  const candidates = explicitRef ? [{ ref: explicitRef, rev: explicitRef }] : gitLines(["remote"]).map((name) => ({ ref: `${name}/main`, rev: `refs/remotes/${name}/main` }));
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    let base: string;
    try {
      base = git(["merge-base", "HEAD", rev]).toString().trim();
    } catch {
      continue;
    }
    const ahead = Number(git(["rev-list", "--count", `${base}..HEAD`]).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) throw new Error(`check:changed: no merge base with ${candidates.map(({ ref }) => ref).join(", ") || "a remote main"}. Run git fetch or pass a ref.`);
  return closest;
}

function listFilesUnder(dir: string): string[] {
  const scope = dir === ROOT_OWNER ? [] : ["--", dir];
  const files = gitLines(["ls-files", "--cached", "--others", "--exclude-standard", ...scope]);
  // The root scan covers only files outside every workspace package.
  return dir === ROOT_OWNER ? files.filter((file) => !/^(apps|packages)\//.test(file)) : files;
}

// --- Main ---

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

function positiveInt(flag: string, env: string, fallback: number): number {
  const raw = option(flag) ?? process.env[env];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`check:changed: ${option(flag) !== undefined ? flag : env} must be a positive integer.`);
  return value;
}

async function main(): Promise<boolean> {
  const args = process.argv.slice(2);
  const valueFlags = new Set(["--concurrency", "--timeout"]);
  const positional = args.filter((arg, index) => !arg.startsWith("--") && !valueFlags.has(args[index - 1] ?? ""));
  const plan = args.includes("--plan");
  const compact = args.includes("--compact");
  const noCache = args.includes("--no-cache");
  const concurrency = positiveInt("--concurrency", "CHECK_CHANGED_CONCURRENCY", defaultConcurrency(availableParallelism(), totalmem()));
  const timeoutSeconds = positiveInt("--timeout", "CHECK_CHANGED_TIMEOUT", 900);

  const { ref, base } = comparisonBase(positional[0]);
  // --no-renames lists a rename as its old and new path.
  const changed = () => gitLines(["diff", "--name-only", "--no-renames", base, "--"]);
  const untracked = () => gitLines(["ls-files", "--others", "--exclude-standard"]);
  const files = [...new Set([...changed(), ...untracked()])].sort();
  if (files.length === 0) {
    console.log(`check:changed: no changes since ${base.slice(0, 12)} (${ref}).`);
    return true;
  }

  // The cache key: the diff, the bytes of every changed or untracked file, the lockfile and the tools.
  const snapshot = () => {
    const hash = createHash("sha256");
    hash.update(`${Bun.version}\0${base}\0${process.env.CI ?? ""}\0`);
    hash.update(git(["diff", "--binary", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"]));
    for (const file of [...new Set([...changed(), ...untracked(), "bun.lock"])].sort()) {
      hash.update(`\0${file}\0`);
      const path = join(root, file);
      if (existsSync(path) && statSync(path).isFile()) hash.update(readFileSync(path));
    }
    return hash.digest("hex");
  };
  const key = snapshot();
  const cachePath = join(root, "node_modules/.cache/check-changed.json");
  if (!plan && !noCache) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8")) as { key: string; summary: string[] };
      if (cached.key === key) {
        console.log("Nothing changed since the last passing run.\n");
        for (const line of cached.summary) console.log(line);
        console.log("  cache: hit");
        return true;
      }
    } catch {}
  }

  const packages = readWorkspace();
  const decision = decide(files, packages);
  const present = files.filter((file) => existsSync(join(root, file)) && !decision.inert.includes(file));
  const code = present.filter((file) => CODE.test(file));
  const rootCode = code.filter((file) => decision.rootFiles.includes(file));
  const tests = selectTests({ files: present, packages, affected: decision.affected, listFiles: listFilesUnder });
  const runModels = files.some((file) => MODEL_INPUTS.some((pattern) => pattern.test(file)));
  const filters = (task: string) => decision.affected
    .filter((name) => packages.find((pkg) => pkg.name === name)?.scripts[task])
    .flatMap((name) => [`--filter=${name}`]);
  const turbo = (task: string) => {
    const scoped = filters(task);
    return scoped.length ? [[...bin("turbo"), "run", task, ...scoped, `--concurrency=${concurrency}`, ...(noCache ? ["--force"] : [])]] : [];
  };

  const steps: Step[] = [
    ...(decision.everything
      ? [{ name: "lint (all)", command: [process.execPath, "run", "lint"] }]
      : code.length ? [{ name: `lint (${code.length} files)`, command: [...bin("oxlint"), "--deny-warnings", "--report-unused-disable-directives", "--no-error-on-unmatched-pattern", ...code] }] : []),
    ...turbo("typecheck").map((command) => ({ name: `typecheck (${filters("typecheck").length} packages)`, command, weight: Math.min(concurrency, filters("typecheck").length) })),
    ...(decision.everything
      ? [{ name: "typecheck (root, all)", command: [process.execPath, "run", "typecheck"] }]
      : rootCode.length ? [{ name: `typecheck (${rootCode.length} root files)`, command: [process.execPath, "check", "--no-script", ...rootCode] }] : []),
    ...turbo("build").map((command) => ({ name: `build (${filters("build").length} packages)`, command })),
    ...(tests.length ? [{ name: `test (${tests.length} files)`, command: [process.execPath, "test", ...tests.map((file) => `./${file}`)] }] : []),
    ...(runModels ? [{ name: "models", command: [process.execPath, "scripts/verify-models.ts", "--prove-bugs"] }] : []),
  ];

  console.log(`check:changed: ${files.length} files since ${base.slice(0, 12)} (${ref})`);
  console.log(`  affected packages: ${decision.affected.join(", ") || "none"}${decision.everything ? " (a repo-wide input changed)" : ""}`);
  if (decision.rootFiles.length) console.log(`  root files: ${decision.rootFiles.length}`);
  if (tests.length) console.log(`  tests: ${tests.join(" ")}`);
  if (plan) {
    console.log("  steps:");
    for (const step of steps) console.log(`    ${step.name}: ${step.command.map((part) => part.replace(`${root}/`, "")).join(" ")}`);
    return true;
  }
  if (steps.length === 0) {
    console.log("  nothing to check");
    return true;
  }

  const results = await runSteps(steps, { concurrency, timeoutSeconds, compact });
  const summary = ["check:changed summary"];
  for (const result of results) summary.push(`  ${result.outcome}  ${result.name}  ${result.seconds.toFixed(1)}s`);
  if (results.some((result) => result.outcome === "TIMEOUT")) {
    summary.push(`  TIMEOUT: ran past ${timeoutSeconds}s and was killed; this is not a check failure. Raise --timeout or lower --concurrency.`);
  }
  summary.push(`  CI also runs: the full test suite, the full typecheck and lint, and the TLA+ models${runModels ? "" : " (not run here: no modelled file changed)"}`);
  console.log(`\n${summary.join("\n")}`);
  if (results.some((result) => result.outcome !== "pass")) return false;

  // Recompute after a passing run, so edits made during it are never cached as passing.
  if (snapshot() !== key) {
    console.log("  pass not cached: files changed during the run");
    return true;
  }
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const temp = `${cachePath}.${process.pid}`;
    writeFileSync(temp, JSON.stringify({ key, summary }));
    renameSync(temp, cachePath);
    console.log("  cache: updated");
  } catch (error) {
    console.warn(`  pass not cached: ${error instanceof Error ? error.message : String(error)}`);
  }
  return true;
}

if (import.meta.main) {
  try {
    // exitCode, not process.exit(): piped stdout is asynchronous and would be cut off.
    if (!(await main())) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
