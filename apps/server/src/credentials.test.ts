import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  credentialProfileKey,
  credentialsLocation,
  deleteCredentials,
  hasStoredCredentials,
  moveCredentials,
  profileCredentialStore,
  readCredentials,
  saveCredentials,
  setCredentialStoreHooks,
  setKeychainForTests,
  type Keychain,
} from "./credentials";
import { createSecretStore } from "./secret-store";

const savedEnv = { JIRA_EMAIL: process.env.JIRA_EMAIL, JIRA_TOKEN: process.env.JIRA_TOKEN };
beforeAll(() => {
  delete process.env.JIRA_EMAIL;
  delete process.env.JIRA_TOKEN;
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
});
afterEach(() => {
  setCredentialStoreHooks({});
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(prefix = "lira-credentials-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
const profile = () => credentialProfileKey(tempDir());
const mode = (path: string) => statSync(path).mode & 0o777;

describe("private credential record", () => {
  test("round-trips as a versioned record in a 0700 directory with a 0600 file", async () => {
    const key = profile();
    expect(await readCredentials(key, {})).toBeNull();
    await saveCredentials(key, { email: "alex@team.example", token: "record-secret" });
    expect(await readCredentials(key, {})).toEqual({ email: "alex@team.example", token: "record-secret" });
    expect(credentialsLocation(key)).toBe(join(key, "secrets", "jira-credential.json"));
    expect(mode(join(key, "secrets"))).toBe(0o700);
    expect(mode(credentialsLocation(key))).toBe(0o600);
    expect(JSON.parse(readFileSync(credentialsLocation(key), "utf8"))).toMatchObject({ version: 1, email: "alex@team.example" });
    expect(readdirSync(join(key, "secrets"))).toEqual(["jira-credential.json"]);

    await deleteCredentials(key);
    expect(await readCredentials(key, {})).toBeNull();
  });

  test("the profile's injected environment wins over its record", async () => {
    const key = profile();
    await saveCredentials(key, { email: "saved@team.example", token: "saved-secret" });
    expect(await readCredentials(key, { JIRA_EMAIL: "env@team.example", JIRA_TOKEN: "env-secret" }))
      .toEqual({ email: "env@team.example", token: "env-secret" });
    // Half an environment pair is not a credential; the record still serves.
    expect(await readCredentials(key, { JIRA_TOKEN: "env-only" })).toEqual({ email: "saved@team.example", token: "saved-secret" });
  });

  test("profiles are isolated", async () => {
    const root = tempDir();
    const work = credentialProfileKey(root);
    const personal = credentialProfileKey(join(root, "profiles", "personal"));
    await saveCredentials(work, { email: "work@team.example", token: "work-secret" });
    expect(await readCredentials(personal, {})).toBeNull();
    await saveCredentials(personal, { email: "me@home.example", token: "personal-secret" });
    expect(await readCredentials(work, {})).toEqual({ email: "work@team.example", token: "work-secret" });
    expect(await readCredentials(personal, {})).toEqual({ email: "me@home.example", token: "personal-secret" });
  });

  test("concurrent rotations are serialized and leave one whole record", async () => {
    const key = profile();
    await Promise.all(Array.from({ length: 20 }, (_, index) => saveCredentials(key, { email: "a@team.example", token: `token-${index}` })));
    expect(await readCredentials(key, {})).toEqual({ email: "a@team.example", token: "token-19" });
    expect(readdirSync(join(key, "secrets"))).toEqual(["jira-credential.json"]);
  });

  test("an interrupted write before its rename leaves the previous credential usable", async () => {
    const key = profile();
    await saveCredentials(key, { email: "a@team.example", token: "previous" });
    setCredentialStoreHooks({ beforeRename: () => { throw new Error("interrupted"); } });
    await expect(saveCredentials(key, { email: "a@team.example", token: "next" })).rejects.toThrow("Failed to persist secret jira-credential");
    expect(await readCredentials(key, {})).toEqual({ email: "a@team.example", token: "previous" });
    expect(readdirSync(join(key, "secrets"))).toEqual(["jira-credential.json"]);
    setCredentialStoreHooks({});
    await saveCredentials(key, { email: "a@team.example", token: "next" });
    expect(await readCredentials(key, {})).toEqual({ email: "a@team.example", token: "next" });
  });

  test("a process killed between temp write and rename leaves the previous credential, and the next write sweeps the temp", async () => {
    const key = profile();
    await saveCredentials(key, { email: "a@team.example", token: "previous" });
    const marker = join(tempDir(), "paused");
    const script = `
      import { saveCredentials, setCredentialStoreHooks } from ${JSON.stringify(resolve(import.meta.dir, "credentials.ts"))};
      setCredentialStoreHooks({ beforeRename: async () => { await Bun.write(${JSON.stringify(marker)}, "1"); await new Promise(() => {}); } });
      await saveCredentials(${JSON.stringify(key)}, { email: "a@team.example", token: "never-committed" });
    `;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], { stdout: "ignore", stderr: "ignore", env: { PATH: process.env.PATH } });
    for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(25);
    expect(existsSync(marker)).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    expect(await readCredentials(key, {})).toEqual({ email: "a@team.example", token: "previous" });
    expect(readdirSync(join(key, "secrets")).filter((name) => name.endsWith(".tmp"))).toHaveLength(1);
    await saveCredentials(key, { email: "a@team.example", token: "after-crash" });
    expect(await readCredentials(key, {})).toEqual({ email: "a@team.example", token: "after-crash" });
    expect(readdirSync(join(key, "secrets"))).toEqual(["jira-credential.json"]);
  });

  test("a secret name cannot leave its directory", async () => {
    const store = createSecretStore(tempDir());
    await expect(store.set("../escape", new Uint8Array([1]))).rejects.toThrow("Refused");
    await expect(store.get("a/b")).rejects.toThrow("Refused");
  });
});


function fakeKeychain(options: { failSet?: boolean } = {}) {
  const items = new Map<string, string>();
  const keychain: Keychain = {
    get: async ({ service, name }) => items.get(`${service}/${name}`) ?? null,
    set: async ({ service, name, value }) => {
      if (options.failSet) throw new Error("User canceled the operation.");
      items.set(`${service}/${name}`, value);
    },
    delete: async ({ service, name }) => items.delete(`${service}/${name}`),
  };
  return { keychain, items };
}
const chooseStore = (key: string, credentialStore: string) =>
  writeFileSync(join(key, "settings.json"), JSON.stringify({ credentialStore }));

describe("credential store choice", () => {
  afterEach(() => setKeychainForTests(fakeKeychain().keychain));

  test("a profile without a choice keeps its private file", async () => {
    const key = profile();
    expect(profileCredentialStore(key)).toBe("file");
    chooseStore(key, "nonsense");
    expect(profileCredentialStore(key)).toBe("file");
  });

  test("the keychain store keeps the pair out of the profile folder", async () => {
    const { keychain, items } = fakeKeychain();
    setKeychainForTests(keychain);
    const key = profile();
    chooseStore(key, "keychain");
    await saveCredentials(key, { email: "alex@team.example", token: "keychain-secret" });
    expect(await readCredentials(key, {})).toEqual({ email: "alex@team.example", token: "keychain-secret" });
    expect(existsSync(join(key, "secrets"))).toBe(false);
    expect([...items.keys()]).toEqual([`Lira/${key}`]);
    expect(credentialsLocation(key)).toBe("system keychain (Lira)");
    expect(await hasStoredCredentials(key)).toBe(true);
    await deleteCredentials(key);
    expect(items.size).toBe(0);
  });

  test("keychain items are per profile", async () => {
    setKeychainForTests(fakeKeychain().keychain);
    const a = profile();
    const b = profile();
    chooseStore(a, "keychain");
    chooseStore(b, "keychain");
    await saveCredentials(a, { email: "a@team.example", token: "a-secret" });
    expect(await readCredentials(b, {})).toBeNull();
  });

  test("a refused keychain save names the store, never the token, and offers the file", async () => {
    setKeychainForTests(fakeKeychain({ failSet: true }).keychain);
    const key = profile();
    const error = await saveCredentials(key, { email: "a@team.example", token: "refused-secret" }, "keychain").catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Private file");
    expect((error as Error).message).not.toContain("refused-secret");
  });

  test("a system without a keychain refuses the keychain store", async () => {
    setKeychainForTests(null);
    const key = profile();
    await expect(saveCredentials(key, { email: "a@team.example", token: "t" }, "keychain")).rejects.toThrow("system keychain");
  });

  test("moving file → keychain writes, commits, then removes the plain-text record", async () => {
    const { keychain, items } = fakeKeychain();
    setKeychainForTests(keychain);
    const key = profile();
    await saveCredentials(key, { email: "alex@team.example", token: "move-secret" }, "file");
    let committed = false;
    await moveCredentials(key, "file", "keychain", async () => {
      // The new copy exists and the old one is still there when the choice is recorded.
      expect(items.size).toBe(1);
      expect(existsSync(credentialsLocation(key, "file"))).toBe(true);
      committed = true;
    });
    expect(committed).toBe(true);
    expect(existsSync(credentialsLocation(key, "file"))).toBe(false);
    expect(await readCredentials(key, {}, "keychain")).toEqual({ email: "alex@team.example", token: "move-secret" });
  });

  test("a move whose commit fails keeps the old store and drops the new copy", async () => {
    const { keychain, items } = fakeKeychain();
    setKeychainForTests(keychain);
    const key = profile();
    await saveCredentials(key, { email: "alex@team.example", token: "kept-secret" }, "file");
    await expect(moveCredentials(key, "file", "keychain", async () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(items.size).toBe(0);
    expect(await readCredentials(key, {}, "file")).toEqual({ email: "alex@team.example", token: "kept-secret" });
  });

  test("a move whose keychain save fails leaves the file in place", async () => {
    setKeychainForTests(fakeKeychain({ failSet: true }).keychain);
    const key = profile();
    await saveCredentials(key, { email: "alex@team.example", token: "kept-secret" }, "file");
    await expect(moveCredentials(key, "file", "keychain", async () => {})).rejects.toThrow("Private file");
    expect(await readCredentials(key, {}, "file")).toEqual({ email: "alex@team.example", token: "kept-secret" });
  });

  test("moving with nothing saved explains what to do", async () => {
    const key = profile();
    await expect(moveCredentials(key, "file", "keychain", async () => {})).rejects.toThrow("no saved Jira token");
  });
});

describe("plain-text copy left behind", () => {
  afterEach(() => setKeychainForTests(fakeKeychain().keychain));

  test("a failed record removal after a move is reported, not silent", async () => {
    setKeychainForTests(fakeKeychain().keychain);
    const key = profile();
    await saveCredentials(key, { email: "alex@team.example", token: "left-secret" }, "file");
    const { chmodSync } = await import("node:fs");
    chmodSync(join(key, "secrets"), 0o500);
    try {
      await moveCredentials(key, "file", "keychain", async () => chooseStore(key, "keychain"));
      expect(await readCredentials(key, {})).toEqual({ email: "alex@team.example", token: "left-secret" });
      const { credentialStoreInfo } = await import("./credentials");
      expect(credentialStoreInfo("keychain", false, key).plaintextCopy).toBe(credentialsLocation(key, "file"));
    } finally {
      chmodSync(join(key, "secrets"), 0o700);
    }
    await deleteCredentials(key, "file");
    const { credentialStoreInfo } = await import("./credentials");
    expect(credentialStoreInfo("keychain", false, key).plaintextCopy).toBeUndefined();
  });
});
