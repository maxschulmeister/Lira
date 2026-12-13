import { serve, type Server, type Serve } from "bun";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import index from "@lira/web/index.html";
import { localNavigationOnly, localOnly } from "@lira/shared/local-request";
import { appRootIdentity } from "@lira/contracts/app-root";
import { READINESS_PATH, READINESS_PROTOCOL, type ServerOwnerKind, type ServerReadiness } from "@lira/contracts/readiness";
import { canonicalOrigin, canonicalRedirect, withCanonicalHost } from "./canonical-origin";
import { portCandidates } from "./config";
import { configuredPort, instanceHome, loadLocalSettingsFromDisk, savePortSetting } from "./server-config";
import { profileDirectories } from "./instance-files";
import { openServerProfile, type ServerProfile } from "./server-profile";
import { resolveOpenLink } from "./open-link";
import { connectJiraAccount, searchSetupBoards, verifySetupBoards } from "./setup-service";
import { createSetupRoutes } from "./setup-routes";
import { startRuntime } from "./runtime";
import { acquireServerOwnership, serverIdentity } from "./server-ownership";
import { createServerLifetime, type ServerLifetime } from "./server-lifetime";
import { serverUpdates } from "./server-updates";
import { gitHubConnection } from "./github-pull-requests";
import { GITHUB_STATUS_PATH } from "@lira/contracts/github-status";
import { SERVER_VERSION } from "./version";

const validProfileId = /^[a-z0-9][a-z0-9-]{0,59}$/;
const missingApi = localOnly(() => new Response("Unknown Lira API or profile", { status: 404 }));

type StartOptions = { port?: number; fallback?: boolean; ownerKind?: ServerOwnerKind };

/** Starts the server with exclusive ownership of its app root. */
export async function startServer(options: StartOptions = {}) {
  const home = instanceHome();
  mkdirSync(home, { recursive: true });
  const lock = acquireServerOwnership(home);
  const lifetime = createServerLifetime();
  try {
    const server = await serveProfiles(home, options, lifetime);
    const stopHttp = server.stop.bind(server);
    let stopping: Promise<void> | undefined;
    server.stop = (closeActiveConnections) => stopping ??= (async () => {
      await stopHttp(closeActiveConnections);
      try {
        await lifetime.stop();
      } finally {
        lock.close();
      }
    })();
    return server;
  } catch (error) {
    try {
      await lifetime.stop();
    } finally {
      lock.close();
    }
    throw error;
  }
}

async function serveProfiles(home: string, options: StartOptions, lifetime: ServerLifetime) {
  loadLocalSettingsFromDisk();
  // The default profile's cache may point elsewhere (the CLI's platform cache root); named profiles live beside it.
  const cacheRoot = process.env.JIRA_CACHE ? dirname(resolve(process.env.JIRA_CACHE)) : home;
  const profileRoot = join(home, "profiles");
  const serverId = serverIdentity(home);
  const appRootId = appRootIdentity(home);
  const owner: ServerReadiness["owner"] = { id: randomUUID(), pid: process.pid, kind: options.ownerKind ?? "cli" };
  const profileEnv = {
    NODE_ENV: process.env.NODE_ENV,
    JIRA_WRITES: process.env.JIRA_WRITES === "off" ? "off" : undefined,
  };
  const profiles = new Map<string, ServerProfile>();
  type Routes = Awaited<ReturnType<typeof startRuntime>> | ReturnType<typeof createSetupRoutes<typeof index>>;
  const profileRoutes = new Map<string, Routes>();
  let server: Server<undefined>;
  let activePort = options.port ?? configuredPort();

  const readiness = (): ServerReadiness => ({
    protocol: READINESS_PROTOCOL,
    url: canonicalOrigin(activePort),
    appRootId,
    version: SERVER_VERSION,
    owner,
  });

  const routes = (): Serve.Routes<undefined, string> => {
    const all = {
      "/*": index,
      "/open": {
        GET: localNavigationOnly((req) =>
          resolveOpenLink(
            req,
            [...profiles.values()].map((profile) => ({ id: profile.id, site: profile.defaults().site })),
          ),
        ),
      },
      [READINESS_PATH]: {
        GET: localOnly(() => Response.json(readiness(), { headers: { "Cache-Control": "no-store" } })),
      },
      "/api/updates": {
        GET: localOnly(() => Response.json(serverUpdates()?.state ?? { status: "idle", currentVersion: SERVER_VERSION })),
        POST: localOnly(async () => {
          const updates = serverUpdates();
          if (!updates) return Response.json({ error: "Updates are unavailable in this build." }, { status: 409 });
          try { await updates.install(); return Response.json({ ok: true }); }
          catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Update failed." }, { status: 422 }); }
        }),
      },
      // Settings › About's "Check for updates": the hourly check, run now.
      "/api/updates/check": {
        POST: localOnly(async () => {
          const updates = serverUpdates();
          if (!updates) return Response.json({ error: "Updates are unavailable in this build." }, { status: 409 });
          try { await updates.check(); return Response.json(updates.state); }
          catch (error) { return Response.json({ error: error instanceof Error ? error.message : "Could not check for updates." }, { status: 502 }); }
        }),
      },
      // Settings' GitHub card: whether pull requests can be read from GitHub, and as whom.
      [GITHUB_STATUS_PATH]: {
        GET: localOnly(async () => Response.json(await gitHubConnection(), { headers: { "Cache-Control": "no-store" } })),
      },
      "/api/*": missingApi,
      "/api/profiles": {
        GET: localOnly(() => Response.json({
          serverId,
          profiles: [...profiles.values()].map(({ id, label }) => ({ id, label })),
        }, { headers: { "Cache-Control": "no-store" } })),
        POST: localOnly(addProfile),
      },
    };
    for (const [id, entries] of profileRoutes) {
      for (const [path, handler] of Object.entries(entries)) {
        if (path === "/*") continue;
        if (id === "default") Object.assign(all, { [path]: handler });
        if (path.startsWith("/api/")) {
          Object.assign(all, { [`/api/p/${id}${path.slice(4)}`]: handler });
        }
      }
    }
    return withCanonicalHost(all, () => activePort, lifetime.track);
  };

  const install = async (profile: ServerProfile) => {
    const setup = () => createSetupRoutes({
      index,
      profileId: profile.id,
      defaults: profile.defaults,
      envToken: profile.envToken,
      currentSettings: profile.currentSettings,
      connect: connectJiraAccount,
      searchBoards: searchSetupBoards,
      verifyBoards: verifySetupBoards,
      saveSetup: profile.saveSetup,
      reloadRuntime: async () => {
        profileRoutes.set(profile.id, await startRuntime(profile, () => server, lifetime));
        server.reload({ routes: routes() });
      },
    });
    if (!profile.configured()) {
      profileRoutes.set(profile.id, setup());
      return;
    }
    try {
      profileRoutes.set(profile.id, await startRuntime(profile, () => server, lifetime));
    } catch (error) {
      console.error(`[profile ${profile.id}] Could not start`, error);
      profileRoutes.set(profile.id, {
        ...setup(),
        "/api/client": localOnly(() => Response.json({
          profileId: profile.id,
          error: "Could not start this Jira profile. Check its connection and local data.",
        }, { status: 503 })),
      });
    }
  };

  async function addProfile(req: Request): Promise<Response> {
    const body: unknown = await req.json().catch(() => null);
    const name = body && typeof body === "object" && "name" in body && typeof body.name === "string"
      ? body.name.trim() : "";
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (name.length > 80 || !validProfileId.test(id)) {
      return Response.json({ error: "Enter a profile name with letters or numbers." }, { status: 422 });
    }
    if (profiles.has(id)) {
      return Response.json({ error: "A profile with that name already exists." }, { status: 409 });
    }
    const directory = join(profileRoot, id);
    await mkdir(profileRoot, { recursive: true, mode: 0o700 });
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
        return Response.json({ error: "A profile with that name already exists." }, { status: 409 });
      }
      throw error;
    }
    await Bun.write(join(directory, "settings.json"), JSON.stringify({ name }) + "\n");
    const cache = join(cacheRoot, "profiles", id);
    const profile = await openServerProfile(id, directory, cache, profileEnv);
    await install(profile);
    profiles.set(id, profile);
    server.reload({ routes: routes() });
    return Response.json({ id }, { status: 201 });
  }

  const defaultDirs = profileDirectories(home, cacheRoot, "default");
  profiles.set(
    "default",
    await openServerProfile("default", defaultDirs.dataDir, defaultDirs.cacheDir, process.env),
  );
  const directories = await readdir(profileRoot, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const directory of directories) {
    if (directory.isDirectory() && directory.name !== "default" && validProfileId.test(directory.name)) {
      const dirs = profileDirectories(home, cacheRoot, directory.name);
      profiles.set(
        directory.name,
        await openServerProfile(directory.name, dirs.dataDir, dirs.cacheDir, profileEnv),
      );
    }
  }
  await Promise.all([...profiles.values()].map(install));
  // Port 4747 (and the fixed window after it) is the default; an explicit port never moves on its own.
  const fallback = options.fallback ?? (options.port === undefined && !process.env.PORT);
  const candidates = fallback ? portCandidates(activePort) : [activePort];
  let started: Server<undefined> | undefined;
  for (const port of candidates) {
    try {
      started = serve({
        hostname: "127.0.0.1",
        port,
        idleTimeout: 60,
        routes: routes(),
        fetch: (req) => canonicalRedirect(req, listeningPort) ?? new Response("Not Found", { status: 404 }),
        development: process.env.NODE_ENV !== "production" && { hmr: true, console: true },
      });
      break;
    } catch (error) {
      if (!isAddressInUse(error)) throw error;
    }
  }
  if (!started) {
    throw new Error(`No free local port between ${candidates[0]} and ${candidates.at(-1)}.`);
  }
  server = started;
  const listeningPort = server.port ?? activePort;
  activePort = listeningPort;
  process.env.PORT = String(listeningPort);

  // Also answer IPv6 loopback so a `localhost` URL redirects instead of failing; optional when Bun or the OS refuses.
  let loopback: Server<undefined> | undefined;
  try {
    loopback = serve({
      hostname: "::1",
      port: listeningPort,
      idleTimeout: 60,
      fetch: (req) =>
        canonicalRedirect(req, listeningPort) ?? new Response("Not Found", { status: 404 }),
    });
  } catch {}

  const stopMain = server.stop.bind(server);
  server.stop = async (closeActiveConnections?: boolean) => {
    await Promise.all([stopMain(closeActiveConnections), loopback?.stop(closeActiveConnections)]);
  };

  // An explicit --port/PORT is for this run only; the default and fallback choices are remembered.
  try {
    if (fallback) await savePortSetting(listeningPort);
    console.log(`lira on ${server.url}`);
    return Object.assign(server, { readiness: readiness() });
  } catch (error) {
    await server.stop(true);
    throw error;
  }
}

function isAddressInUse(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? error.code : undefined;
  return code === "EADDRINUSE" || (error instanceof Error && /EADDRINUSE|address already in use/i.test(error.message));
}
