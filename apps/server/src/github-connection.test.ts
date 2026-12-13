import { describe, expect, test } from "bun:test";
import { gitHubConnection, gitHubToken } from "./github-pull-requests";
import { readLoginShellPath, userPathRefresher, type Run } from "./login-shell";

const BARE = "/usr/bin:/bin:/usr/sbin:/sbin";
const MISE = "/Users/me/.local/share/mise/installs/gh/bin";

/** A Mac where `gh` lives where only the interactive login shell puts it (mise, Homebrew), and Lira runs on launchd's bare
 *  PATH, as the background service does. `gh` answers only when the PATH it's run with reaches it. */
function mac({ shell = true, signedIn = true }: { shell?: boolean; signedIn?: boolean } = {}) {
  const calls: string[][] = [];
  const exec: Run = async (command, env) => {
    calls.push(command);
    if (command[1] === "-ilc")
      return shell ? { exitCode: 0, stdout: `Last login: today\n\n__LIRA_PATH__${MISE}:${BARE}__LIRA_PATH__\n` } : { exitCode: 1, stdout: "" };
    if (command[0] === "gh") {
      if (!env?.PATH?.split(":").includes(MISE)) return { exitCode: 127, stdout: "" };
      return signedIn ? { exitCode: 0, stdout: "gho_secret\n" } : { exitCode: 1, stdout: "" };
    }
    return { exitCode: 127, stdout: "" };
  };
  return { exec, calls };
}
const user = (status: number, body: unknown = {}) => async () => new Response(JSON.stringify(body), { status });

describe("the user's PATH", () => {
  test("reads the login shell's PATH out of whatever else its profile prints", async () => {
    expect(await readLoginShellPath({ SHELL: "/bin/zsh" }, mac().exec)).toBe(`${MISE}:${BARE}`);
  });

  test("puts the login shell's PATH ahead of the inherited one, once per window", async () => {
    const env: Record<string, string> = { SHELL: "/bin/zsh", PATH: `${BARE}:/opt/extra` };
    const { exec, calls } = mac();
    let now = 0;
    const refresh = userPathRefresher(env, exec, () => now);
    await refresh();
    await refresh();
    expect(env.PATH).toBe(`${MISE}:${BARE}:/opt/extra`);
    expect(calls.filter((c) => c[1] === "-ilc")).toHaveLength(1);
    now = 60_000;
    await refresh();
    expect(calls.filter((c) => c[1] === "-ilc").length).toBeGreaterThan(1);
  });
});

describe("GitHub connection", () => {
  test("the service finds gh on the user's PATH and says whose account it reads", async () => {
    const env: Record<string, string> = { SHELL: "/bin/zsh", PATH: BARE };
    const { exec } = mac();
    const ports = { env, exec, refreshPath: userPathRefresher(env, exec), fetchUser: user(200, { login: "octo-work" }) };
    expect(await gitHubConnection(ports)).toEqual({ state: "connected", account: "octo-work", source: "gh" });
    expect(await gitHubToken(ports)).toBe("gho_secret");
  });

  test("no gh anywhere: missing, and no token", async () => {
    const env: Record<string, string> = { PATH: BARE };
    const { exec } = mac({ shell: false });
    const ports = { env, exec, refreshPath: userPathRefresher(env, exec) };
    expect(await gitHubConnection(ports)).toEqual({ state: "missing" });
    expect(await gitHubToken(ports)).toBeUndefined();
  });

  test("gh signed out", async () => {
    const env: Record<string, string> = { SHELL: "/bin/zsh", PATH: BARE };
    const { exec } = mac({ signedIn: false });
    expect(await gitHubConnection({ env, exec, refreshPath: userPathRefresher(env, exec) })).toEqual({ state: "signed-out" });
  });

  test("GITHUB_TOKEN wins without running anything; GitHub refusing it says so", async () => {
    const { exec, calls } = mac();
    const env = { GITHUB_TOKEN: " ghp_env " };
    expect(await gitHubConnection({ env, exec, fetchUser: user(401) })).toEqual({ state: "rejected", source: "GITHUB_TOKEN" });
    expect(await gitHubToken({ env, exec })).toBe("ghp_env");
    expect(calls).toEqual([]);
  });

  test("GitHub not answering is unreachable, not signed out", async () => {
    const fetchUser = async () => {
      throw new Error("offline");
    };
    expect(await gitHubConnection({ env: { GITHUB_TOKEN: "t" }, fetchUser })).toEqual({ state: "unreachable", source: "GITHUB_TOKEN" });
  });
});
