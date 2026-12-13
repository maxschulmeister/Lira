/** The user's own PATH, read from their login shell. The background service runs on launchd's bare PATH and the desktop app on
 *  Finder's, so a tool installed by Homebrew, mise or asdf (`gh`) resolves only once this has run. As T3 Code does: the shell
 *  runs interactive, where version managers activate, and its PATH goes ahead of the inherited one. */
import { existsSync } from "node:fs";
import { userInfo } from "node:os";

type Environment = Record<string, string | undefined>;
/** Runs a command; exit code 127 when it isn't found. */
export type Run = (command: string[], env?: Environment) => Promise<{ exitCode: number; stdout: string }>;

const MARK = "__LIRA_PATH__";
const TIMEOUT_MS = 5_000;
/** A re-read within this window reuses the last one: Settings' "Check again" can be pressed repeatedly. */
const FRESH_MS = 10_000;

export const run: Run = async (command, env = process.env) => {
  try {
    // Detached: a probe sharing the parent's terminal could be stopped by job control while the parent waits on it.
    const child = Bun.spawn(command, { env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: TIMEOUT_MS, detached: true });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { exitCode, stdout };
  } catch {
    return { exitCode: 127, stdout: "" };
  }
};

const loginShells = (env: Environment) => {
  let own: string | undefined;
  try {
    own = userInfo().shell ?? undefined;
  } catch {}
  return [...new Set([env.SHELL, own, process.platform === "linux" ? "/bin/bash" : "/bin/zsh"].filter((s): s is string => !!s?.trim()))];
};

export const mergePaths = (...paths: (string | undefined)[]) =>
  [...new Set(paths.flatMap((path) => path?.split(":") ?? []).filter(Boolean))].join(":");

/** The PATH the user's login shell prints, or undefined when no shell answers in time. */
export async function readLoginShellPath(env: Environment = process.env, exec: Run = run): Promise<string | undefined> {
  for (const shell of loginShells(env)) {
    const { exitCode, stdout } = await exec([shell, "-ilc", `printf '\\n${MARK}%s${MARK}\\n' "$PATH"`]);
    const path = exitCode === 0 ? stdout.split(MARK)[1]?.trim() : undefined;
    if (path) return path;
  }
  return undefined;
}

/** Where installers put command-line tools, for when no shell answers (a profile slower than the timeout). */
const fallbackDirs = (env: Environment) =>
  [process.platform === "darwin" ? "/opt/homebrew/bin" : "/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin", env.HOME && `${env.HOME}/.local/bin`]
    .filter((dir): dir is string => !!dir && existsSync(dir));

/** Puts the login shell's PATH ahead of `env`'s own, at most once per `FRESH_MS`, so a tool installed since the last read
 *  resolves. Failure leaves PATH as it was, plus the usual install folders. */
export function userPathRefresher(env: Environment = process.env, exec: Run = run, now = Date.now) {
  let last: { at: number; done: Promise<void> } | undefined;
  return (): Promise<void> => {
    if (process.platform === "win32") return Promise.resolve();
    if (last && now() - last.at < FRESH_MS) return last.done;
    const done = readLoginShellPath(env, exec).then((shellPath) => {
      env.PATH = shellPath ? mergePaths(shellPath, env.PATH) : mergePaths(env.PATH, ...fallbackDirs(env));
    });
    last = { at: now(), done };
    return done;
  };
}
/** This process's: every later spawn (`gh`) resolves on the PATH it sets. */
export const refreshUserPath = userPathRefresher();
