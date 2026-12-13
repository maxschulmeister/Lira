import { join, resolve } from "node:path";
import { createSecretStore, type SecretStoreHooks } from "./secret-store";

/** The Jira account's secret pair. It is never written to SQLite, JSON responses, exports, logs or browser storage. */
export type Credentials = { email: string; token: string };

type CredentialRecord = Credentials & { version: 1; savedAt: string };

const SECRETS_DIR = "secrets";
const RECORD = "jira-credential";

/** Stable id for a profile folder; its private record lives under `<profileKey>/secrets/`. */
export function credentialProfileKey(profileDir: string): string {
  return resolve(profileDir);
}

/** Where this profile's record lives, for `lira status` (never the secret itself). */
export function credentialsLocation(profileKey: string): string {
  return join(profileKey, SECRETS_DIR, `${RECORD}.json`);
}

let storeHooks: SecretStoreHooks = {};
/** Test seam for the interrupted-write checks. */
export function setCredentialStoreHooks(hooks: SecretStoreHooks): void {
  storeHooks = hooks;
}
const store = (profileKey: string) => createSecretStore(join(profileKey, SECRETS_DIR), storeHooks);

// The owning server is the only writer of a profile's record (its app-root lock); this chain orders its own writes.
const chains = new Map<string, Promise<unknown>>();
function serialized<T>(profileKey: string, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(profileKey) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  const tail = next.catch(() => {});
  chains.set(profileKey, tail);
  void tail.then(() => {
    if (chains.get(profileKey) === tail) chains.delete(profileKey);
  });
  return next;
}

function fromFields(email: unknown, token: unknown): Credentials | null {
  return typeof email === "string" && email.trim() && typeof token === "string" && token.trim()
    ? { email: email.trim(), token: token.trim() }
    : null;
}

function fromEnvironment(env: NodeJS.ProcessEnv): Credentials | null {
  return fromFields(env.JIRA_EMAIL, env.JIRA_TOKEN);
}

async function readRecord(profileKey: string): Promise<CredentialRecord | null> {
  const bytes = await store(profileKey).get(RECORD);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<CredentialRecord>;
    const pair = parsed.version === 1 ? fromFields(parsed.email, parsed.token) : null;
    return pair ? { ...parsed, ...pair, version: 1, savedAt: String(parsed.savedAt ?? "") } : null;
  } catch {
    return null;
  }
}

async function writeRecord(profileKey: string, record: CredentialRecord): Promise<void> {
  await store(profileKey).set(RECORD, new TextEncoder().encode(JSON.stringify(record)));
}

/**
 * The profile's injected environment wins (headless and CI), then its private record.
 */
export async function readCredentials(profileKey: string, env: NodeJS.ProcessEnv): Promise<Credentials | null> {
  const fromEnv = fromEnvironment(env);
  if (fromEnv) return fromEnv;
  const record = await readRecord(profileKey);
  return record ? { email: record.email, token: record.token } : null;
}

/** Writes the pair to the profile's private record. */
export function saveCredentials(profileKey: string, credentials: Credentials): Promise<void> {
  const pair = fromFields(credentials.email, credentials.token);
  if (!pair) return Promise.reject(new Error("A Jira credential needs an email and an API token."));
  return serialized(profileKey, async () => {
    await writeRecord(profileKey, {
      version: 1,
      ...pair,
      savedAt: new Date().toISOString(),
    });
  });
}

/** Removes the private record. */
export function deleteCredentials(profileKey: string): Promise<void> {
  return serialized(profileKey, () => store(profileKey).remove(RECORD));
}

