import { expect, test } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("one installed runtime isolates Jira profiles and survives a restart", async ({ page, request, browser }) => {
  test.setTimeout(90_000);
  const bundle = mkdtempSync(".e2e-profiles-");
  const home = mkdtempSync(join(tmpdir(), "lira-profiles-"));
  const children: ReturnType<typeof spawn>[] = [];
  const start = async () => {
    const child = spawn("bun", [join(bundle, "profile-server.js")], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        LIRA_HOME: home,
        LIRA_KEYCHAIN: "off",
        NODE_ENV: "production",
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    children.push(child);
    let output = "";
    const origin = await new Promise<string>((resolve, reject) => {
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        const url = output.match(/lira on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        if (url) resolve(url);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Lira exited before startup (${code})`)));
    });
    return { origin, child, writes: () => [...output.matchAll(/FIXTURE_WRITE (\w+)/g)].map((match) => match[1]) };
  };
  const stop = (child: ReturnType<typeof spawn>) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill();
  });
  try {
    execFileSync("bun", ["scripts/build-server.ts", "e2e/profile-server.ts", bundle], { stdio: "inherit" });
    const { origin, child, writes } = await start();
    await page.goto(origin);
    await expect(page.getByRole("heading", { name: "Lira" })).toBeVisible();

    const setup = async (prefix: string, name: string, writes: boolean) => {
      const response = await request.post(`${origin}${prefix}/setup/complete`, {
        data: {
          site: `https://${name}.example.test`, email: `${name}@example.test`,
          token: `fixture-${name}`, boards: [1], writes,
        },
      });
      expect(response.ok(), await response.text()).toBeTruthy();
    };
    await setup("/api", "work", false);
    const created = await request.post(`${origin}/api/profiles`, { data: { name: "Personal" } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const personalApi = `/api/p/${id}`;
    await setup(personalApi, "personal", true);
    const client = async (prefix: string) => (await request.get(`${origin}${prefix}/client`)).json();
    expect(await client("/api")).toMatchObject({ profileId: "default", user: { name: "Work" }, writable: false });
    expect(await client(personalApi)).toMatchObject({ profileId: id, user: { name: "Personal" }, writable: true });
    expect((await request.get(`${origin}/api/p/missing/client`)).status()).toBe(404);

    await page.goto(origin);
    await expect(page.getByText("Work issue", { exact: true })).toBeVisible();
    const independent = await browser.newPage();
    try {
      await independent.goto(origin);
      await expect(independent.getByText("Work issue", { exact: true })).toBeVisible();
      // Linear's workspace menu: the name button opens it, Switch workspace lists the workspaces.
      await page.getByRole("button", { name: "Workspace menu" }).click();
      await page.getByRole("menuitem", { name: /Switch workspace/ }).click();
      await expect(page.getByRole("menuitem", { name: /Add an account/ })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      // O then W opens the list straight away.
      await page.locator("body").click({ position: { x: 5, y: 5 } });
      await page.keyboard.press("o");
      await page.keyboard.press("w");
      await page.getByRole("menuitem", { name: "Personal" }).click();
      await expect(page).toHaveURL(new RegExp(`/p/${id}(?:/|$)`));
      await expect(page.getByText("Personal issue", { exact: true })).toBeVisible();
      await expect(independent.getByText("Work issue", { exact: true })).toBeVisible();
    } finally {
      await independent.close();
    }

    const edit = { ops: [{ op: "fields", fields: { summary: "Personal edit" } }], settle: false };
    expect((await request.post(`${origin}/api/issues/TEST-1/ops`, { data: edit })).status()).toBe(403);
    const accepted = await request.post(`${origin}${personalApi}/issues/TEST-1/ops`, { data: edit, headers: { "X-Lira-Write-Id": "profile-write" } });
    expect(accepted.status()).toBe(202);
    expect((await request.get(`${origin}/api/writes/profile-write`)).status()).toBe(404);
    await expect.poll(async () => (await request.get(`${origin}${personalApi}/writes/profile-write`)).status()).toBe(200);
    await expect.poll(writes).toEqual(["Personal"]);

    await stop(child);
    const restarted = await start();
    const saved = await request.get(`${restarted.origin}/api/profiles`);
    expect(await saved.json()).toMatchObject({ profiles: [{ id: "default" }, { id }] });
    const after = await request.get(`${restarted.origin}${personalApi}/client`);
    expect(await after.json()).toMatchObject({ profileId: id, user: { name: "Personal" } });
    expect((await request.get(`${restarted.origin}${personalApi}/writes/profile-write`)).status()).toBe(200);
    expect((await request.post(`${restarted.origin}${personalApi}/issues/TEST-1/ops`, {
      data: edit, headers: { "X-Lira-Write-Id": "profile-write" },
    })).status()).toBe(202);
    expect((await request.get(`${restarted.origin}${personalApi}/writes/profile-write`)).status()).toBe(200);
    expect(restarted.writes()).toEqual([]);
  } finally {
    await Promise.all(children.map(stop));
    rmSync(bundle, { force: true, recursive: true });
    // A short-lived `gh` child may still write its state under HOME after the servers stop.
    rmSync(home, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  }
});
