import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAppRoot, defaultCacheRoot, parseEnvText, resolveInstancePaths } from "./env";
import { parseCliArgs } from "./index";
import { listenerPort } from "../launcher";
import { serverIdentity } from "../server-ownership";
import { DEFAULT_PORT } from "../config";
import { appRootIdentity } from "@lira/contracts/app-root";
import { parseServerReadiness, READINESS_PATH, READINESS_PROTOCOL } from "@lira/contracts/readiness";
import { SERVER_VERSION } from "../version";

describe("CLI env & instance paths", () => {
  test("uses one app root for durable data and a sibling cache root", () => {
    expect(defaultAppRoot("/Users/alice", {}, "darwin")).toBe(
      "/Users/alice/Library/Application Support/Lira",
    );
    expect(defaultCacheRoot("/Users/alice", {}, "darwin")).toBe("/Users/alice/Library/Caches/Lira");
    expect(defaultAppRoot("/home/alice", {}, "linux")).toBe("/home/alice/.local/share/lira");
    expect(defaultCacheRoot("/home/alice", {}, "linux")).toBe("/home/alice/.cache/lira");
    expect(defaultAppRoot("/home/alice", { XDG_DATA_HOME: "/tmp/data" }, "linux")).toBe(
      "/tmp/data/lira",
    );
    expect(defaultCacheRoot("/home/alice", { XDG_CACHE_HOME: "/tmp/cache" }, "linux")).toBe(
      "/tmp/cache/lira",
    );

    const paths = resolveInstancePaths({ homeDir: "/Users/alice", env: {}, platform: "darwin" });
    expect(paths.instance).toBe("default");
    expect(paths.appRoot).toBe("/Users/alice/Library/Application Support/Lira");
    expect(paths.cacheRoot).toBe("/Users/alice/Library/Caches/Lira");
    expect(paths.instanceDir).toBe("/Users/alice/Library/Application Support/Lira");
    expect(paths.cacheDir).toBe("/Users/alice/Library/Caches/Lira");
    expect(paths.cacheFile).toBe("/Users/alice/Library/Caches/Lira/cache.db");
    expect(paths.tripsFile).toBe("/Users/alice/Library/Caches/Lira/trips.jsonl");
    expect(paths.userFile).toBe("/Users/alice/Library/Application Support/Lira/user.db");

    const work = resolveInstancePaths({ instance: "work", homeDir: "/Users/alice", env: {}, platform: "darwin" });
    expect(work.instanceDir).toBe("/Users/alice/Library/Application Support/Lira/profiles/work");
    expect(work.cacheDir).toBe("/Users/alice/Library/Caches/Lira/profiles/work");
    expect(work.userFile).toBe("/Users/alice/Library/Application Support/Lira/profiles/work/user.db");

    // LIRA_HOME (or an explicit home) keeps durable data and cache together in that folder.
    const explicit = resolveInstancePaths({ home: "/tmp/bj-test", env: { LIRA_HOME: "/tmp/other" } });
    expect(explicit.appRoot).toBe("/tmp/bj-test");
    expect(explicit.instanceDir).toBe("/tmp/bj-test");
    expect(explicit.cacheDir).toBe("/tmp/bj-test");
    expect(explicit.cacheFile).toBe("/tmp/bj-test/cache.db");
    expect(explicit.userFile).toBe("/tmp/bj-test/user.db");

    const envHome = resolveInstancePaths({ env: { LIRA_HOME: "/tmp/bj-env" } });
    expect(envHome.appRoot).toBe("/tmp/bj-env");
    expect(envHome.instanceDir).toBe("/tmp/bj-env");
  });

  test("parseEnvText handles quotes, export prefixes, and comments", () => {
    const parsed = parseEnvText(`
      # comment
      JIRA_EMAIL="alex@team.com"
      export JIRA_TOKEN='secret-tok'
      PLAIN=hello # inline comment
    `);
    expect(parsed).toEqual({
      JIRA_EMAIL: "alex@team.com",
      JIRA_TOKEN: "secret-tok",
      PLAIN: "hello",
    });
  });
});

describe("CLI argument parsing", () => {
  test("the public surface is open, uninstall, help and version", () => {
    expect(DEFAULT_PORT).toBe(4747);
    expect(parseCliArgs([])).toEqual({ command: "launch" });
    expect(parseCliArgs(["uninstall"])).toEqual({ command: "uninstall" });
    expect(parseCliArgs(["--help"])).toEqual({ command: "help" });
    expect(parseCliArgs(["--version"])).toEqual({ command: "version" });
    for (const command of ["start", "serve", "status", "open", "app", "update", "service", "help", "version", "bogus"]) {
      expect(() => parseCliArgs([command])).toThrow("Unknown command");
    }
  });
});

async function runCliArgs(home: string, ...args: string[]) {
  const portIndex = args.indexOf("--port");
  const instanceIndex = args.indexOf("--instance");
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { startOrDiscover } from ${JSON.stringify(join(import.meta.dir, "../launcher.ts"))};
    import { resolveInstancePaths, readSavedPort } from ${JSON.stringify(join(import.meta.dir, "env.ts"))};
    const paths = resolveInstancePaths({ home: ${JSON.stringify(home)} });
    const result = await startOrDiscover({ paths, port: ${portIndex >= 0 ? Number(args[portIndex + 1]) : 'readSavedPort(paths.appRoot) ?? 4747'}, fallback: false, profileId: ${JSON.stringify(instanceIndex >= 0 ? args[instanceIndex + 1] : 'default')} });
    if (result.kind === "attached") console.log("lira is already running on " + result.url);
  `], { env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function runCli(home: string, port: number, ...args: string[]) {
  return runCliArgs(home, "--port", String(port), ...args);
}

/** Records a listener in the app root's listener.sqlite, as a running CLI would. */
function recordListener(home: string, port: number) {
  const db = new Database(join(home, "listener.sqlite"));
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS listener (port INTEGER NOT NULL, pid INTEGER NOT NULL, server_id TEXT NOT NULL, started_at INTEGER NOT NULL)",
    );
    db.exec("DELETE FROM listener");
    db.query("INSERT INTO listener (port, pid, server_id, started_at) VALUES (?, ?, ?, ?)").run(
      port,
      process.pid,
      serverIdentity(home),
      Date.now(),
    );
  } finally {
    db.close();
  }
}

describe("CLI listener discovery", () => {
  test("uses the app home's listener and selects an existing profile for start and status", async () => {
    const home = mkdtempSync(join(tmpdir(), "bj-cli-discovery-"));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/api/profiles": () => Response.json({
          serverId: String(Bun.hash(home)),
          profiles: [{ id: "default", label: "Default" }, { id: "personal", label: "Personal" }],
        }),
        "/api/p/personal/client": () => Response.json({ needsSetup: true }),
      },
      fetch: () => new Response(null, { status: 404 }),
    });
    try {
      const port = Number(server.url.port);
      const started = await runCli(home, port, "start", "--no-open", "--instance", "personal");
      expect(started.exitCode).toBe(0);
      expect(started.stdout).toContain(`lira is already running on ${server.url.origin}/p/personal`);

      const missing = await runCli(home, port, "start", "--no-open", "--instance", "missing");
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain('Profile "missing" does not exist. Available profiles: default, personal.');
    } finally {
      await server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("rejects foreign 503 responses and a Lira listener for another home", async () => {
    const home = mkdtempSync(join(tmpdir(), "bj-cli-foreign-"));
    let unavailable = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => unavailable
        ? Response.json({ error: "temporarily unavailable" }, { status: 503 })
        : Response.json({ serverId: "another-home", profiles: [{ id: "default", label: "Default" }] }),
    });
    try {
      const port = Number(server.url.port);
      const started = await runCli(home, port, "start", "--no-open");
      expect(started.exitCode).toBe(1);
      expect(started.stderr).toContain("already in use by another process");

      unavailable = false;
      const open = await runCli(home, port, "open");
      expect(open.exitCode).toBe(1);
      expect(open.stderr).toContain("already in use by another process");
    } finally {
      await server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("CLI listener table", () => {
  test("reads a real listener table and treats an old user_version database as empty", () => {
    const home = mkdtempSync(join(tmpdir(), "bj-cli-listener-"));
    const db = new Database(join(home, "listener.sqlite"));
    try {
      db.exec("PRAGMA user_version = 4748");
      expect(listenerPort(db)).toBeUndefined();

      db.exec(
        "CREATE TABLE listener (port INTEGER NOT NULL, pid INTEGER NOT NULL, server_id TEXT NOT NULL, started_at INTEGER NOT NULL)",
      );
      db.query("INSERT INTO listener (port, pid, server_id, started_at) VALUES (?, ?, ?, ?)").run(
        4753,
        process.pid,
        serverIdentity(home),
        Date.now(),
      );
      expect(listenerPort(db)).toBe(4753);
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("attaches to the listener recorded in the table when no port is given", async () => {
    const home = mkdtempSync(join(tmpdir(), "bj-cli-attach-"));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        "/api/profiles": () => Response.json({
          serverId: serverIdentity(home),
          profiles: [{ id: "default", label: "Default" }, { id: "personal", label: "Personal" }],
        }),
        "/api/p/personal/client": () => Response.json({ needsSetup: true }),
      },
      fetch: () => new Response(null, { status: 404 }),
    });
    try {
      recordListener(home, Number(server.url.port));

      const started = await runCliArgs(home, "start", "--no-open", "--instance", "personal");
      expect(started.exitCode).toBe(0);
      expect(started.stdout).toContain(`lira is already running on ${server.url.origin}/p/personal`);

    } finally {
      await server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("source and installed launchers concurrently discover one existing owner without opening another runtime", async () => {
  const home = mkdtempSync(join(tmpdir(), "lira-shared-start-"));
  const owner = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({
    serverId: String(Bun.hash(home)), profiles: [{ id: "default", label: "Fixture" }],
  }) });
  await Bun.write(join(home, "settings.json"), JSON.stringify({ port: owner.port }));
  const children = [
    Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/index.ts"], { env: { PATH: process.env.PATH, HOME: home, LIRA_HOME: home, NODE_ENV: "development", PORT: "" }, stdout: "pipe", stderr: "pipe" }),
    Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/index.ts"], { env: { PATH: process.env.PATH, HOME: home, LIRA_HOME: home, PORT: "" }, stdout: "pipe", stderr: "pipe" }),
  ];
  try {
    expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0]);
    for (const child of children) expect(await new Response(child.stdout).text()).toContain(`already running on http://127.0.0.1:${owner.port}`);
    expect(await Bun.file(join(home, "user.db")).exists()).toBe(false);
    expect(await Bun.file(join(home, "cache.db")).exists()).toBe(false);
  } finally {
    for (const child of children) if (child.exitCode === null) { child.kill(); await child.exited; }
    owner.stop(true); rmSync(home, { recursive: true, force: true });
  }
}, 10000);

test("simultaneous fresh source and CLI launches bind one server for the same home", async () => {
  const home = mkdtempSync(join(tmpdir(), "lira-one-owner-"));
  const reserves = [0, 0].map(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }));
  const [sourcePort, cliPort] = reserves.map((server) => server.port);
  await Promise.all(reserves.map((server) => server.stop(true)));
  const env = { PATH: process.env.PATH, HOME: home, LIRA_HOME: home };
  const children = [
    Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/index.ts"], { env: { ...env, PORT: String(sourcePort), NODE_ENV: "development" }, stdout: "pipe", stderr: "pipe" }),
    Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/index.ts"], { env: { ...env, PORT: String(cliPort) }, stdout: "pipe", stderr: "pipe" }),
  ];
  const output = ["", ""];
  const readers = children.map(async (child, index) => {
    for await (const chunk of child.stdout) output[index] += new TextDecoder().decode(chunk);
  });
  try {
    for (let n = 0; n < 500 && !output.some(text => text.includes("already running")); n++) await Bun.sleep(10);
    expect(output.filter(text => text.includes("lira on http://"))).toHaveLength(1);
    const ownerIndex = output.findIndex((line) => line.includes("lira on http://"));
    const origin = `http://127.0.0.1:${ownerIndex === 0 ? sourcePort : cliPort}`;
    const unusedPort = ownerIndex === 0 ? cliPort : sourcePort;
    expect(output.filter((line) => line.includes(`already running on ${origin}`))).toHaveLength(1);
    expect(await (await fetch(`${origin}/api/client`)).json()).toMatchObject({ needsSetup: true });

    const response = await fetch(`${origin}${READINESS_PATH}`);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const readiness = parseServerReadiness(await response.json());
    expect(readiness).toMatchObject({
      protocol: READINESS_PROTOCOL,
      url: origin,
      appRootId: appRootIdentity(home),
      version: SERVER_VERSION,
      owner: { pid: children[ownerIndex]?.pid, kind: "cli" },
    });
    expect(parseServerReadiness({ ...readiness, protocol: READINESS_PROTOCOL + 1 })).toBeUndefined();
    expect(parseServerReadiness({ ...readiness, url: "http://example.com:5000" })).toBeUndefined();

    const alias = join(home, "alias");
    symlinkSync(home, alias, "dir");
    const attached = await runCli(alias, unusedPort!, "start", "--no-open");
    expect(attached.exitCode).toBe(0);
    expect(attached.stdout).toContain(`already running on ${origin}`);
    const profiles = await (await fetch(`${origin}/api/profiles`)).json();
    expect(profiles).toMatchObject({ serverId: serverIdentity(home), profiles: [{ id: "default" }] });
    expect(await fetch(`http://127.0.0.1:${unusedPort}`).catch(() => undefined)).toBeUndefined();
  } finally {
    for (const child of children) { if (child.exitCode === null) child.kill(); await child.exited; }
    await Promise.all(readers);
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

test("a home held by a live owner blocks a fresh launch with no listener to attach to", async () => {
  const home = mkdtempSync(join(tmpdir(), "lira-held-owner-"));
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(reservation.url.port);
  await reservation.stop(true);
  const lock = new Database(join(home, "server-owner.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const attempt = await runCli(home, port, "start", "--no-open");
    expect(attempt.exitCode).toBe(1);
    expect(attempt.stderr).toContain("already owns");
    expect(await fetch(`http://127.0.0.1:${port}`).catch(() => undefined)).toBeUndefined();
  } finally {
    lock.close();
    rmSync(home, { recursive: true, force: true });
  }
});
