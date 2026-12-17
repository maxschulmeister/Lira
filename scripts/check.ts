/** Every check: `bun run check:all` runs typecheck, lint, the unit tests and the TLA+ models (with their bug replays) side by
 *  side, then the user journeys on their own, since Chromium and a server per journey would starve the timed unit tests.
 *  It prints each one's output as it finishes, and fails if any of them does. */
type Step = [name: string, command: string[]];
const FAST: Step[] = [
  ["typecheck", ["bun", "run", "typecheck"]],
  ["lint", ["bun", "run", "lint"]],
  ["test", ["bun", "test", "--parallel"]],
  ["models", ["bun", "scripts/verify-models.ts", "--prove-bugs"]],
];
const JOURNEYS: Step = ["e2e", ["bun", "run", "test:e2e"]];

const started = performance.now();
async function run([name, command]: Step) {
  const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env: { ...process.env, FORCE_COLOR: "1" } });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  console.log(`${code === 0 ? "✓" : "✗"} ${name} (${seconds}s)`);
  if (code !== 0) console.log(`${stdout}${stderr}`.trim());
  return code;
}
const results = [...(await Promise.all(FAST.map(run))), await run(JOURNEYS)];
console.log(`${((performance.now() - started) / 1000).toFixed(2)}s in all`);
process.exit(results.some((code) => code !== 0) ? 1 : 0);
