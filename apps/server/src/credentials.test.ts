import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  credentialProfileKey,
  credentialsLocation,
  deleteCredentials,
  readCredentials,
  saveCredentials,
  setCredentialStoreHooks,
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

