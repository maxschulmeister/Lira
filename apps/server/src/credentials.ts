import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CredentialStoreInfo, CredentialStoreKind } from "@lira/shared/credential-store";
import { createSecretStore, type SecretStoreHooks } from "./secret-store";

/** The Jira account's secret pair. It is never written to SQLite, JSON responses, exports, logs or browser storage. */
export type Credentials = { email: string; token: string };

/**
 * Where a profile keeps its pair: the OS keychain (`Bun.secrets`: macOS Keychain, Windows Credential Manager, libsecret)
 * or the private record under `secrets/`. The choice is the profile's non-secret `credentialStore` setting; a profile
 * without one predates the choice and keeps its record.
 */
export type { CredentialStoreInfo, CredentialStoreKind };
export const CREDENTIAL_STORES: readonly CredentialStoreKind[] = ["keychain", "file"];

type CredentialRecord = Credentials & { version: 1; savedAt: string };

const SECRETS_DIR = "secrets";
const RECORD = "jira-credential";
const KEYCHAIN_SERVICE = "Lira";

/** Stable id for a profile folder: its record lives under `<profileKey>/secrets/`, its keychain item is named by it. */
export function credentialProfileKey(profileDir: string): string {
  return resolve(profileDir);
}

export function credentialStoreKind(value: unknown): CredentialStoreKind | undefined {
  return value === "keychain" || value === "file" ? value : undefined;
}

/** The profile's saved choice, read from its own `settings.json`; no choice means the record it always had. */
export function profileCredentialStore(profileKey: string): CredentialStoreKind {
  try {
    const settings = JSON.parse(readFileSync(join(profileKey, "settings.json"), "utf8")) as { credentialStore?: unknown };
    return credentialStoreKind(settings.credentialStore) ?? "file";
  } catch {
    return "file";
  }
}

/** Where this profile's pair lives, for `lira status` (never the secret itself). */
export function credentialsLocation(profileKey: string, kind = profileCredentialStore(profileKey)): string {
  return kind === "keychain" ? `system keychain (${KEYCHAIN_SERVICE})` : join(profileKey, SECRETS_DIR, `${RECORD}.json`);
}

export type Keychain = {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<boolean>;
};

/** Tests never reach the login keychain: under `bun test` the default is an in-memory one. */
function memoryKeychain(): Keychain {
  const items = new Map<string, string>();
  const id = (o: { service: string; name: string }) => `${o.service}\0${o.name}`;
  return {
    get: async (o) => items.get(id(o)) ?? null,
    set: async (o) => void items.set(id(o), o.value),
    delete: async (o) => items.delete(id(o)),
  };
}

/** `LIRA_KEYCHAIN=off` keeps disposable servers (dev:desktop, smoke runs) away from the login keychain. */
const systemKeychain = (): Keychain | null =>
  process.env.LIRA_KEYCHAIN !== "off" && typeof Bun !== "undefined" && typeof Bun.secrets?.get === "function"
    ? Bun.secrets
    : null;

let keychainOverride: Keychain | null | undefined = process.env.NODE_ENV === "test" ? memoryKeychain() : undefined;
/** Test seam: a fake keychain, or `null` for a system without one. */
export function setKeychainForTests(keychain: Keychain | null): void {
  keychainOverride = keychain;
}
const keychain = () => (keychainOverride !== undefined ? keychainOverride : systemKeychain());

/** Whether this system offers an OS keychain at all. */
export function keychainAvailable(): boolean {
  return keychain() !== null;
}

/** A standalone `bun build --compile` binary serves its entry from Bun's embedded filesystem. */
const compiledBinary = () => typeof Bun !== "undefined" && /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(Bun.main);

/**
 * macOS ties a keychain item to the reading executable's Apple Team ID, or, without one, to its exact build. The
 * compiled release is signed without a Team ID, so it would ask for the login password after each update. A server
 * run by the `bun` executable (source, or the bundle `bun start` builds) carries Oven's Team ID and stays silent.
 */
export function keychainPromptsOnUpdate(): boolean {
  return process.platform === "darwin" && compiledBinary();
}

/** What setup offers first: the keychain where it stays silent, else the record. */
export function recommendedCredentialStore(): CredentialStoreKind {
  return keychainAvailable() && !keychainPromptsOnUpdate() ? "keychain" : "file";
}

/** What setup and Preferences show about token storage; never the secret. */
export function credentialStoreInfo(
  current: CredentialStoreKind,
  tokenFromEnvironment = false,
  profileKey?: string,
): CredentialStoreInfo {
  const file = profileKey ? credentialsLocation(profileKey, "file") : "";
  return {
    ...(current === "keychain" && file && existsSync(file) ? { plaintextCopy: file } : {}),
    credentialStore: current,
    recommendedStore: recommendedCredentialStore(),
    keychainAvailable: keychainAvailable(),
    keychainPromptsOnUpdate: keychainPromptsOnUpdate(),
    tokenFromEnvironment,
  };
}

/** Names the store and the step only; a cause can quote the item name but never the secret. */
export class CredentialStoreError extends Error {
  constructor(kind: CredentialStoreKind, step: "read" | "save" | "remove", options?: { cause?: unknown }) {
    const where = kind === "keychain" ? "the system keychain" : "the private credential file";
    super(
      step === "save" && kind === "keychain"
        ? `Could not save the Jira token to ${where}. Choose "Private file" instead.`
        : `Could not ${step} the Jira token ${step === "save" ? "to" : "from"} ${where}.`,
      options,
    );
    this.name = "CredentialStoreError";
  }
}

let storeHooks: SecretStoreHooks = {};
/** Test seam for the interrupted-write checks. */
export function setCredentialStoreHooks(hooks: SecretStoreHooks): void {
  storeHooks = hooks;
}
const fileStore = (profileKey: string) => createSecretStore(join(profileKey, SECRETS_DIR), storeHooks);

// The owning server is the only writer of a profile's pair (its app-root lock); this chain orders its own writes.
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

function decode(bytes: string): Credentials | null {
  try {
    const parsed = JSON.parse(bytes) as Partial<CredentialRecord>;
    return parsed.version === 1 ? fromFields(parsed.email, parsed.token) : null;
  } catch {
    return null;
  }
}

function encode(pair: Credentials): string {
  const record: CredentialRecord = { version: 1, ...pair, savedAt: new Date().toISOString() };
  return JSON.stringify(record);
}

const item = (profileKey: string) => ({ service: KEYCHAIN_SERVICE, name: profileKey });

function requireKeychain(step: "read" | "save" | "remove"): Keychain {
  const found = keychain();
  if (!found) throw new CredentialStoreError("keychain", step, { cause: new Error("No system keychain on this computer.") });
  return found;
}

async function readFrom(profileKey: string, kind: CredentialStoreKind): Promise<Credentials | null> {
  if (kind === "file") {
    const bytes = await fileStore(profileKey).get(RECORD);
    return bytes ? decode(new TextDecoder().decode(bytes)) : null;
  }
  try {
    const value = await requireKeychain("read").get(item(profileKey));
    return value ? decode(value) : null;
  } catch (cause) {
    if (cause instanceof CredentialStoreError) throw cause;
    throw new CredentialStoreError("keychain", "read", { cause });
  }
}

async function writeTo(profileKey: string, kind: CredentialStoreKind, pair: Credentials): Promise<void> {
  if (kind === "file") {
    await fileStore(profileKey).set(RECORD, new TextEncoder().encode(encode(pair)));
    return;
  }
  try {
    await requireKeychain("save").set({ ...item(profileKey), value: encode(pair) });
  } catch (cause) {
    if (cause instanceof CredentialStoreError) throw cause;
    throw new CredentialStoreError("keychain", "save", { cause });
  }
  const back = await readFrom(profileKey, "keychain");
  if (!back || back.email !== pair.email || back.token !== pair.token) throw new CredentialStoreError("keychain", "save");
}

async function removeFrom(profileKey: string, kind: CredentialStoreKind): Promise<void> {
  if (kind === "file") return fileStore(profileKey).remove(RECORD);
  try {
    await requireKeychain("remove").delete(item(profileKey));
  } catch (cause) {
    if (cause instanceof CredentialStoreError) throw cause;
    throw new CredentialStoreError("keychain", "remove", { cause });
  }
}

/** The profile's injected environment wins (headless and CI), then its chosen store. */
export async function readCredentials(
  profileKey: string,
  env: NodeJS.ProcessEnv,
  kind = profileCredentialStore(profileKey),
): Promise<Credentials | null> {
  return fromEnvironment(env) ?? readFrom(profileKey, kind);
}

/** Writes the pair to the profile's chosen store. */
export function saveCredentials(
  profileKey: string,
  credentials: Credentials,
  kind = profileCredentialStore(profileKey),
): Promise<void> {
  const pair = fromFields(credentials.email, credentials.token);
  if (!pair) return Promise.reject(new Error("A Jira credential needs an email and an API token."));
  return serialized(profileKey, () => writeTo(profileKey, kind, pair));
}

/** Removes the pair from one store. */
export function deleteCredentials(profileKey: string, kind = profileCredentialStore(profileKey)): Promise<void> {
  return serialized(profileKey, () => removeFrom(profileKey, kind));
}

/**
 * Moves the stored pair: write the new store and read it back, run `commit` (which records the new choice), and only
 * then remove the old copy. Any failure before `commit` returns leaves the old store untouched and still in use.
 */
export function moveCredentials(
  profileKey: string,
  from: CredentialStoreKind,
  to: CredentialStoreKind,
  commit: () => Promise<void>,
): Promise<void> {
  return serialized(profileKey, async () => {
    const pair = await readFrom(profileKey, from);
    if (!pair) throw new Error("There is no saved Jira token to move. Paste a new API token first.");
    if (from === to) return;
    await writeTo(profileKey, to, pair);
    try {
      await commit();
    } catch (cause) {
      await removeFrom(profileKey, to).catch(() => {});
      throw cause;
    }
    // The choice already points at the new store, so a failed removal does not undo the move; Preferences reports the
    // plain-text copy left behind (`credentialStoreInfo`) so it is never silent.
    await removeFrom(profileKey, from).catch((error: unknown) => {
      console.error(`[credentials] ${error instanceof Error ? error.message : "Could not remove the old Jira token copy."}`);
    });
  });
}

/** True when the profile's chosen store holds a record, even an unreadable one (environment ignored). */
export async function hasStoredCredentials(profileKey: string): Promise<boolean> {
  const kind = profileCredentialStore(profileKey);
  if (kind === "file") return (await fileStore(profileKey).get(RECORD).catch(() => null)) !== null;
  return (await keychain()?.get(item(profileKey)).catch(() => null)) != null;
}
