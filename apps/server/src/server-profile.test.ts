import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openServerProfile } from "./server-profile";

const previous = {
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_TOKEN: process.env.JIRA_TOKEN,
};

beforeEach(() => {
  delete process.env.JIRA_EMAIL;
  delete process.env.JIRA_TOKEN;
});

afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("a named profile ignores the shell's Jira credentials", async () => {
  process.env.JIRA_EMAIL = "shell@team.com";
  process.env.JIRA_TOKEN = "shell-secret";
  const home = mkdtempSync(join(tmpdir(), "lira-profile-"));
  try {
    const named = await openServerProfile("personal", home, join(home, "cache"), { NODE_ENV: "production" });
    expect(named.envToken()).toBeUndefined();
    expect(named.defaults()).toMatchObject({ email: "", hasToken: false });

    const defaultProfile = await openServerProfile("default", home, join(home, "cache"), process.env);
    expect(defaultProfile.envToken()).toBe("shell-secret");
    expect(defaultProfile.defaults()).toMatchObject({ email: "shell@team.com", hasToken: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("setup persists a fake credential across a fresh process with private permissions", async () => {
  const home = mkdtempSync(join(tmpdir(), "lira-setup-restart-"));
  try {
    const profile = await openServerProfile("default", home, home, {});
    expect(profile.configured()).toBe(false);
    await profile.saveSetup({ email: "fake@example.test", token: "fake-setup-token" }, {
      site: "https://sandbox.atlassian.net", boards: [7], writes: false,
    });
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { openServerProfile } from ${JSON.stringify(join(import.meta.dir, "server-profile.ts"))};
      import { statSync } from "node:fs";
      const root = ${JSON.stringify(home)};
      const profile = await openServerProfile("default", root, root, {});
      if (!profile.configured() || profile.envToken() !== "fake-setup-token") throw Error("setup did not survive restart");
      if ((statSync(root + "/secrets").mode & 0o777) !== 0o700) throw Error("directory mode");
      if ((statSync(root + "/secrets/jira-credential.json").mode & 0o777) !== 0o600) throw Error("file mode");
      console.log("PASS: setup survives fresh process; directory 0700; credential file 0600");
    `], { env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text();
    const errors = await new Response(child.stderr).text();
    expect(await child.exited, errors).toBe(0);
    expect(output).toContain("PASS: setup survives fresh process; directory 0700; credential file 0600");
    console.log(output.trim());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
