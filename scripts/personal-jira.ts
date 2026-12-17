/** REST calls to the personal sandbox Jira, for `verify-better-jira`'s `jira-get.ts`.
 *  Configure via the dev server's personal profile (or `REAL_JIRA_HOME` and optional `REAL_JIRA_SITE` pin).
 *  Credentials are read from the credential store into this process only: never printed, never exported. */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveInstancePaths } from "@lira/server/cli/env";
import { jiraAuth, siteURL, type JiraAuth } from "@lira/server/config";
import { credentialProfileKey, readCredentials } from "@lira/server/credentials";
import { DEV_HOME } from "./dev-home";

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

