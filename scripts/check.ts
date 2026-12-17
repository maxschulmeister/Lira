/** Every fast check at once: `bun run check:all` runs typecheck, lint, the unit tests, the TLA+ models (with their bug replays) and the user journeys
 *  side by side, prints each one's output as it finishes, and fails if any of them does. */
const STEPS: Array<[name: string, command: string[]]> = [
  ["typecheck", ["bun", "run", "typecheck"]],
  ["lint", ["bun", "run", "lint"]],
  ["test", ["bun", "test", "--parallel"]],
  ["models", ["bun", "scripts/verify-models.ts", "--prove-bugs"]],
  ["e2e", ["bun", "run", "test:e2e"]],
];

const started = performance.now();
const results = await Promise.all(
  STEPS.map(async ([name, command]) => {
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
  }),
);
console.log(`${((performance.now() - started) / 1000).toFixed(2)}s in all`);
process.exit(results.some((code) => code !== 0) ? 1 : 0);
