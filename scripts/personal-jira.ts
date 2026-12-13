/** Sandbox Jira helper shared by `verify-better-jira`'s `verify.sh` and the real-Jira suite (`e2e/journeys.real.ts`).
 *    bun scripts/personal-jira.ts get <path>                    read-only GET on its REST API, prints JSON
 *    bun scripts/personal-jira.ts serve <port> <cache> <dist>   builds this checkout to <dist> and runs it in production on the
 *                                                               personal sandbox instance, on <port> with its own <cache>
 *  Configure via the dev server's personal profile (or `REAL_JIRA_HOME` and optional `REAL_JIRA_SITE` pin).
 *  Credentials are read from the credential store into this process only: never printed, never exported.
 *  Runs under Node (Playwright) and Bun. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveInstancePaths } from "@lira/server/cli/env";
import { jiraAuth, siteURL, type JiraAuth } from "@lira/server/config";
import { credentialProfileKey, readCredentials } from "@lira/server/credentials";
import { DEV_HOME } from "./dev-home";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
/** The dev server's sandbox profile: `personal` when the dev home has one, else its default profile (the dev server's only
 *  workspace is the personal sandbox). `personalAuth` refuses the work Jira either way. */
const devProfile = (instance: string) => resolveInstancePaths({ instance, home: DEV_HOME }).instanceDir;
export const PERSONAL = process.env.REAL_JIRA_HOME
  ? path.resolve(process.env.REAL_JIRA_HOME)
  : existsSync(path.join(devProfile("personal"), "settings.json")) ? devProfile("personal") : devProfile("default");
const WORK_SITES = new Set(["contentstack.atlassian.net"]);

function readPersonalSettings(): Record<string, any> {
  const settingsPath = path.join(PERSONAL, "settings.json");
  if (!existsSync(settingsPath)) return {};
  return JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, any>;
}

function resolveSandboxSite(): string {
  if (process.env.REAL_JIRA_SITE?.trim()) return siteURL(process.env.REAL_JIRA_SITE.trim());
  try {
    const settings = readPersonalSettings();
    if (settings.site) return siteURL(settings.site);
  } catch {}
  return "";
}

export const SITE = resolveSandboxSite();
const RESERVED_PORTS = new Set([4747, 4800, 3002, 3003, 6000]);

/** The personal sandbox instance's site and credentials. Throws if `REAL_JIRA_SITE` is pinned and does not match. */
export async function personalAuth(): Promise<JiraAuth> {
  const settings = readPersonalSettings();
  // Only this instance's own store: the shell's JIRA_EMAIL/JIRA_TOKEN belong to the default account.
  const stored = await readCredentials(credentialProfileKey(PERSONAL), {});
  const auth = jiraAuth(
    { JIRA_URL: SITE, JIRA_EMAIL: stored?.email, JIRA_TOKEN: stored?.token },
    settings,
  );
  const pinned = process.env.REAL_JIRA_SITE?.trim() ? siteURL(process.env.REAL_JIRA_SITE.trim()) : SITE;
  if (WORK_SITES.has(new URL(auth.site).hostname)) throw new Error("refusing: that profile is the work Jira, which is read-only");
  if (!pinned || auth.site !== pinned) {
    throw new Error(`refusing: personal instance is on ${new URL(auth.site).hostname}, expected ${pinned || "REAL_JIRA_SITE"}`);
  }
  return auth;
}

/** One REST call to the personal sandbox Jira, answering its JSON (null for an empty answer). Throws on a non-2xx answer. */
export async function personalJira<T = any>(apiPath: string, init: RequestInit = {}): Promise<T> {
  const { site, email, token } = await personalAuth();
  const response = await fetch(site + apiPath, {
    ...init,
    headers: {
      Authorization: `Basic ${btoa(`${email}:${token}`)}`,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Jira ${init.method ?? "GET"} ${apiPath} answered ${response.status}: ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function serve(port: number, cache: string, dist: string) {
  if (!Number.isSafeInteger(port) || RESERVED_PORTS.has(port)) throw new Error(`port ${port} is reserved`);
  const { site, email, token } = await personalAuth();
  // Its own app root, so it never attaches to the dev server that owns the sandbox profile. Credentials reach the child through
  // its env only; the settings name the sandbox's boards.
  const settings = readPersonalSettings();
  const added = Object.values((settings.addedBoards ?? {}) as Record<string, number[]>).flat();
  const home = path.resolve(REPO_ROOT, `${dist}-home`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ site, boards: [...new Set([...(settings.boards ?? []), ...added])], writes: true }));
  const { JIRA_URL: _url, JIRA_EMAIL: _email, JIRA_TOKEN: _token, ...shell } = process.env;
  const child = spawn("bun", ["scripts/instance.ts", "start", home], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: {
      ...shell,
      JIRA_URL: site,
      JIRA_EMAIL: email,
      JIRA_TOKEN: token,
      PORT: String(port),
      JIRA_WRITES: site,
      JIRA_CACHE: cache,
      LIRA_DIST: dist,
      JIRA_TRIPS: path.resolve(REPO_ROOT, dist, "trips.jsonl"),
    },
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  child.on("exit", (code) => process.exit(code ?? 1));
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "get" && args[0]) console.log(JSON.stringify(await personalJira(args[0]), null, 1));
    else if (command === "serve" && args.length === 3) await serve(Number(args[0]), args[1]!, args[2]!);
    else throw new Error("usage: bun scripts/personal-jira.ts get <path> | serve <port> <cache> <dist>");
  } catch (error) {
    console.error(`personal-jira: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
