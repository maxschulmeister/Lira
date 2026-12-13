import { join } from "node:path";
import { configuration, withAddedBoard } from "./config";
import {
  credentialProfileKey,
  credentialStoreInfo,
  moveCredentials,
  recommendedCredentialStore,
  profileCredentialStore,
  readCredentials,
  saveCredentials,
  type CredentialStoreKind,
} from "./credentials";
import { canWrite } from "./jira";
import { readSettingsSync } from "./server-config";
import { saveInstanceSetup } from "./setup-service";
import { siteWorkspaceName } from "@lira/shared/workspace-name";

export async function openServerProfile(
  id: string,
  home: string,
  cacheDir: string,
  env: NodeJS.ProcessEnv = {},
) {
  const settingsPath = join(home, "settings.json");
  const cacheFile = env.JIRA_CACHE || join(cacheDir, "cache.db");
  const userFile = join(home, "user.db");
  const tripsFile = env.JIRA_TRIPS || join(cacheDir, "trips.jsonl");
  let settings = readSettingsSync(home);
  const profileKey = credentialProfileKey(home);
  const stored = await readCredentials(profileKey, env).catch((error: unknown) => {
    // A record this process cannot read leaves the profile in setup; the message names the step, never the secret.
    console.error(`[profile ${id}] ${error instanceof Error ? error.message : "Could not read the Jira credential."}`);
    return null;
  });
  const credentials: Record<string, string | undefined> = {
    ...env,
    ...(stored ? { JIRA_EMAIL: stored.email, JIRA_TOKEN: stored.token } : {}),
  };
  const getConfiguration = () => configuration(credentials, settings);

  return {
    id,
    cacheFile,
    userFile,
    tripsFile,
    get label() {
      return settings.name || (settings.site ? siteWorkspaceName(settings.site) : "") || (id === "default" ? "Default" : id);
    },
    configuration: getConfiguration,
    configured() {
      try {
        getConfiguration();
        return true;
      } catch {
        return false;
      }
    },
    writable: (site: string) => canWrite(site, settings, env),
    currentSettings: () => settings,
    envToken: () => credentials.JIRA_TOKEN,
    defaults: () => ({
      site: credentials.JIRA_URL || settings.site || "",
      email: credentials.JIRA_EMAIL || "",
      hasToken: Boolean(credentials.JIRA_TOKEN?.trim()),
      boards: settings.boards ?? [],
      writes: settings.writes !== false,
      // A new profile starts on the store that stays silent here; one already set up keeps its choice.
      ...credentialStoreInfo(settings.credentialStore ?? recommendedCredentialStore(), Boolean(env.JIRA_EMAIL?.trim() && env.JIRA_TOKEN?.trim())),
    }),
    async saveSetup(account: { email: string; token: string }, next: typeof settings) {
      await saveInstanceSetup(account, next, home);
      settings = next;
      credentials.JIRA_EMAIL = account.email;
      credentials.JIRA_TOKEN = account.token;
      delete credentials.JIRA_URL;
      delete credentials.JIRA_BOARDS;
    },
    async saveToken(token: string) {
      const current = getConfiguration();
      await saveCredentials(profileKey, { email: current.email, token });
      const file = Bun.file(settingsPath);
      const existing = (await file.exists()) ? await file.json() : {};
      const tokenUpdatedAt = new Date().toISOString();
      const saved = { ...existing, tokenUpdatedAt };
      await Bun.write(file, JSON.stringify(saved, null, 2) + "\n");
      settings = saved;
      credentials.JIRA_TOKEN = token;
      return { tokenUpdatedAt };
    },
    credentialProfileKey: profileKey,
    credentialStore: () => profileCredentialStore(profileKey),
    /** True when the running token comes from the injected environment, which wins over any store. */
    tokenFromEnvironment: () => Boolean(env.JIRA_EMAIL?.trim() && env.JIRA_TOKEN?.trim()),
    /** Moves the saved token to `to`, then records the choice; a failure leaves the old store in use. */
    async switchCredentialStore(to: CredentialStoreKind) {
      const from = profileCredentialStore(profileKey);
      if (from === to) return;
      await moveCredentials(profileKey, from, to, async () => {
        const file = Bun.file(settingsPath);
        const saved = { ...((await file.exists()) ? await file.json() : {}), credentialStore: to };
        await Bun.write(file, JSON.stringify(saved, null, 2) + "\n");
        settings = saved;
      });
    },
    async saveAddedBoard(board: number, edit = withAddedBoard) {
      const file = Bun.file(settingsPath);
      const saved = edit(await file.exists() ? await file.json() : {}, getConfiguration().site, board);
      await Bun.write(file, JSON.stringify(saved, null, 2) + "\n");
      settings = saved;
    },
  };
}

export type ServerProfile = Awaited<ReturnType<typeof openServerProfile>>;
