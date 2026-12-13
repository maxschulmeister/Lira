/** Runs one copy of lira: `bun scripts/instance.ts <start|dev|setup> <name|path> [setup args]`.
 *  An instance is a folder holding everything one Jira site and account needs: `settings.json` (site, boards, the edits
 *  switch), `user.db` and `cache.db`; its Jira token lives in its private `secrets/` record.
 *  A name is `instances/<name>`; anything with a `/` is a folder path.
 *  `start` builds the instance to `dist/<folder name>` and runs it in production; `dev` restarts its backend on source changes; `setup`
 *  makes the folder and connects it to Jira. The shell's env still lands on top, so `PORT=3031 bun start personal` moves
 *  the port. `LIRA_DIST` moves the build, so a second copy of an instance doesn't overwrite the one already running. */
import { mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { repoInstanceHome } from "@lira/server/instance-files";

const COMMANDS = ["start", "dev", "setup"] as const;
type Command = (typeof COMMANDS)[number];

const [command, target, ...rest] = process.argv.slice(2);
const root = path.resolve(import.meta.dir, "..");
const instances = path.join(root, "instances");
const isFolder = (folder: string) => statSync(folder, { throwIfNoEntry: false })?.isDirectory() ?? false;

function fail(problem: string): never {
  const names = (() => {
    try {
      return readdirSync(instances, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  })();
  console.error(
    `${problem}\n\nUsage: bun start <name>, bun run dev <name>, bun run setup <name>, where <name> is a folder in instances/ or a path to one.\n` +
      (names.length
        ? `Instances: ${names.join(", ")}`
        : "No instances yet: bun run setup <name> makes instances/<name> and connects it to your Jira."),
  );
  process.exit(1);
}

if (!COMMANDS.includes(command as Command)) fail(`Unknown command "${command ?? ""}".`);
if (!target) fail("Name the instance to run.");
let home: string;
try {
  home = repoInstanceHome(root, target);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
if (command === "setup") mkdirSync(home, { recursive: true });
else if (!isFolder(home)) fail(`There is no instance at ${path.relative(root, home) || home}.`);

const env = { ...process.env, LIRA_HOME: home };
const out = process.env.LIRA_DIST || path.join("dist", path.basename(home));

/** Runs `args` from the repo root, passing Ctrl+C and kill on to it; resolves to its exit code. */
async function run(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn(args, { cwd: root, env: { ...env, ...extra }, stdio: ["inherit", "inherit", "inherit"] });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
  return child.exited;
}

const code =
  command === "start"
    ? (await run([process.execPath, "scripts/build-server.ts", "apps/server/src/index.ts", out])) ||
      (await run([process.execPath, path.join(out, "index.js")], { NODE_ENV: "production" }))
    : command === "dev"
      ? await run([process.execPath, "--watch", "apps/server/src/index.ts"], { NODE_ENV: "development" })
      : await run([process.execPath, "scripts/setup.ts", ...rest]);
process.exit(code);
