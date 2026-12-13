import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AvailableBoard, AvailableBoardsResult } from "@lira/shared/available-board";
import { boardFromInput, boardIDs, siteURL, type LocalSettings } from "./config";
import { JiraError } from "./jira";
import { listBrowserJiraBoards } from "./jira-boards";
import { TOKEN_PAGE } from "./jira-problem";
import { answersAsJiraSite, readSetupBoard, setupReader, type SetupFetch } from "./setup-reader";
import { instanceHome, readSettingsSync, reloadLocalSettings, settingsPath } from "./server-config";
import { credentialProfileKey, deleteCredentials, profileCredentialStore, saveCredentials } from "./credentials";

export type SetupConnectResult = {
  site: string;
  user: { id: string; name: string; avatar?: string };
  boards: AvailableBoard[];
  partial: boolean;
};

/** Accepts `team.atlassian.net`, `https://team.atlassian.net`, or a pasted Jira board URL and returns its validated origin. */
export function normalizeSiteInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Enter your Jira Cloud site (e.g. https://your-team.atlassian.net).");
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Enter a valid Jira Cloud site URL (e.g. https://your-team.atlassian.net).");
  }
  if (parsed.protocol !== "https:") throw new Error("Jira site URL must use https://.");
  if (parsed.username || parsed.password) throw new Error("Jira site URL must not include credentials.");
  return siteURL(parsed.origin);
}

async function rejectedCredentials(site: string, fetchImpl: SetupFetch): Promise<Error> {
  const host = new URL(site).host;
  const isJira = await answersAsJiraSite(site, fetchImpl);
  return new Error(
    isJira
      ? `${host} rejected your email and API token (401). Use the email you sign in to Jira with, and an API token from ${TOKEN_PAGE}, not your password.`
      : `Jira rejected your email and API token (401), and ${host} doesn't answer as a Jira Cloud site. Check the site address first (https://your-team.atlassian.net).`,
  );
}

/** Validates Jira Cloud credentials against `/rest/api/3/myself` and lists boards visible to this account. */
export async function connectJiraAccount(
  input: { site: string; email: string; token: string },
  fetchImpl: SetupFetch = fetch,
): Promise<SetupConnectResult> {
  const site = normalizeSiteInput(input.site);
  const email = input.email.trim();
  const token = input.token.trim();
  if (!email || !email.includes("@")) throw new Error("Enter the email you sign in to Jira with.");
  if (!token) throw new Error(`Paste your Jira API token (create one at ${TOKEN_PAGE}).`);

  const read = setupReader({ site, email, token }, fetchImpl);
  const profile = await read<{
    accountId?: string;
    displayName?: string;
    avatarUrls?: Record<string, string>;
  }>("/rest/api/3/myself").catch(async (error: Error) => {
    if ((error.cause as JiraError | undefined)?.status === 401) throw await rejectedCredentials(site, fetchImpl);
    throw error;
  });
  if (!profile.accountId) {
    throw new Error(`${new URL(site).host} answered without an account. Check that the email and token are for this site.`);
  }

  const { boards, partial } = await listBrowserJiraBoards((path) => read(path));
  return {
    site,
    user: {
      id: profile.accountId,
      name: profile.displayName ?? email,
      avatar: profile.avatarUrls?.["48x48"] ?? profile.avatarUrls?.["32x32"],
    },
    boards,
    partial,
  };
}

/** Server-side Jira board search during setup for large orgs where initial listing was capped (`partial`). */
export async function searchSetupBoards(
  input: { site: string; email: string; token: string; name: string },
  fetchImpl: SetupFetch = fetch,
): Promise<AvailableBoardsResult> {
  const site = normalizeSiteInput(input.site);
  const email = input.email.trim();
  const token = input.token.trim();
  if (!email || !token) throw new Error("Connect your Jira account first.");
  const read = setupReader({ site, email, token }, fetchImpl);
  return listBrowserJiraBoards((path) => read(path), { name: input.name });
}

/** Parses and verifies every chosen board ID or pasted Jira board link against Jira before saving setup. */
export async function verifySetupBoards(
  input: { site: string; email: string; token: string; boards: (number | string)[] },
  fetchImpl: SetupFetch = fetch,
): Promise<number[]> {
  const site = normalizeSiteInput(input.site);
  const email = input.email.trim();
  const token = input.token.trim();
  if (!email || !token) throw new Error("Connect your Jira account first.");
  const parsed = input.boards.map((entry) =>
    typeof entry === "number" ? entry : boardFromInput(entry, site),
  );
  if (!parsed.length) throw new Error("Pick at least one Jira space to continue.");
  const ids = boardIDs(parsed);
  const read = setupReader({ site, email, token }, fetchImpl);
  for (const id of ids) await readSetupBoard(read, id);
  return ids;
}

/**
 * Saves the Jira account's email and token to the store `settings.credentialStore` names (the OS keychain, or the
 * private record under `secrets/`, 0700/0600) and non-secret settings to `<home>/settings.json`, then reloads in-memory
 * env & `localSettings`. A pair left in the store the profile used before is removed only after both are saved.
 */
export async function saveInstanceSetup(
  credentials: { email: string; token: string },
  settings: LocalSettings,
  home?: string,
) {
  const targetHome = home ?? instanceHome();
  await mkdir(targetHome, { recursive: true });
  const profileKey = credentialProfileKey(targetHome);
  const previousStore = profileCredentialStore(profileKey);
  const store = settings.credentialStore ?? previousStore;
  await saveCredentials(profileKey, credentials, store);

  const settingsFile = home ? join(targetHome, "settings.json") : settingsPath();
  // Keep the port this app root already bound: setup only saves the Jira account, not where the server listens.
  const storedPort = settings.port ?? readSettingsSync(targetHome).port;
  const chosen: LocalSettings = { ...settings, credentialStore: store };
  const next = storedPort === undefined ? chosen : { ...chosen, port: storedPort };
  await Bun.write(settingsFile, JSON.stringify(next, null, 2) + "\n");
  if (previousStore !== store) {
    await deleteCredentials(profileKey, previousStore).catch((error: unknown) => {
      console.error(`[setup] ${error instanceof Error ? error.message : "Could not remove the old Jira token copy."}`);
    });
  }

  if (!home || targetHome === process.env.LIRA_HOME) {
    process.env.JIRA_EMAIL = credentials.email;
    process.env.JIRA_TOKEN = credentials.token;
    delete process.env.JIRA_URL;
    delete process.env.JIRA_BOARDS;
    reloadLocalSettings(next);
  }
}
