import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { appRootIdentity } from "@lira/contracts/app-root";
import { parseServerReadiness, READINESS_PATH, type ServerOwnerKind, type ServerReadiness } from "@lira/contracts/readiness";
import type { InstancePaths } from "./cli/env";
import { canonicalOrigin } from "./canonical-origin";
import { portNumber } from "./config";
import { isValidInstanceName } from "./instance-files";
import { serverIdentity } from "./server-ownership";

type Profile = { id: string; label: string };
type RunningServer = { status: "running"; port: number; profiles: Profile[]; readiness?: ServerReadiness };
type ProbeResult = RunningServer | { status: "other" | "down"; port: number };

export type LaunchResult =
  | { kind: "owned"; url: string; readiness: ServerReadiness; stop(): Promise<void> }
  | { kind: "attached"; url: string; readiness?: ServerReadiness };

function isProfile(value: unknown): value is Profile {
  return typeof value === "object" && value !== null &&
    "id" in value && typeof value.id === "string" && isValidInstanceName(value.id) &&
    "label" in value && typeof value.label === "string";
}

function parseProfiles(value: unknown): { serverId: string; profiles: Profile[] } | undefined {
  if (typeof value === "object" && value !== null &&
    "serverId" in value && typeof value.serverId === "string" &&
    "profiles" in value && Array.isArray(value.profiles) && value.profiles.every(isProfile)) {
    return { serverId: value.serverId, profiles: value.profiles };
  }
}

function probeURL(url: string) {
  return fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1500) });
}

async function probeServer(port: number, appRoot: string): Promise<ProbeResult> {
  const origin = canonicalOrigin(port);
  let response: Response;
  try {
    response = await probeURL(`${origin}/api/profiles`);
  } catch (error) {
    return { status: error instanceof Error && error.name === "TimeoutError" ? "other" : "down", port };
  }
  const profiles = parseProfiles(response.ok ? await response.json().catch(() => null) : null);
  if (!profiles) return { status: "other", port };

  const reply = await probeURL(`${origin}${READINESS_PATH}`).catch(() => undefined);
  if (!reply) return { status: "other", port };
  const legacyPage = reply.status === 404 ||
    (reply.ok && reply.headers.get("content-type")?.startsWith("text/html"));
  const data: unknown = reply.ok && !legacyPage ? await reply.json().catch(() => null) : null;
  const readiness = parseServerReadiness(data);
  if (readiness) {
    if (readiness.url === origin && existsSync(appRoot) && readiness.appRootId === appRootIdentity(appRoot)) {
      return { status: "running", port, profiles: profiles.profiles, readiness };
    }
    return { status: "other", port };
  }

  const legacyCatchAll = data && typeof data === "object" && !("protocol" in data) &&
    parseProfiles(data)?.serverId === profiles.serverId;
  if ((legacyPage || legacyCatchAll) && profiles.serverId === serverIdentity(appRoot)) {
    return { status: "running", port, profiles: profiles.profiles };
  }
  return { status: "other", port };
}

export function profileURL(probe: RunningServer, id: string): string {
  if (!probe.profiles.some((profile) => profile.id === id)) {
    const available = probe.profiles.map((profile) => profile.id).join(", ");
    throw new Error(`Profile "${id}" does not exist. Available profiles: ${available || "none"}.`);
  }
  return `${canonicalOrigin(probe.port)}${id === "default" ? "" : `/p/${encodeURIComponent(id)}`}`;
}

/** A database with only the old `user_version` record counts as empty. */
export function listenerPort(db: Database | undefined): number | undefined {
  try {
    const row = db?.query<{ port: number }, []>(
      "SELECT port FROM listener ORDER BY started_at DESC, rowid DESC LIMIT 1",
    ).get();
    return portNumber(row?.port);
  } catch {
    return undefined;
  }
}

function recordListener(db: Database, appRoot: string, port: number): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS listener (port INTEGER NOT NULL, pid INTEGER NOT NULL, server_id TEXT NOT NULL, started_at INTEGER NOT NULL)",
  );
  db.exec("DELETE FROM listener");
  db.query("INSERT INTO listener (port, pid, server_id, started_at) VALUES (?, ?, ?, ?)").run(
    port,
    process.pid,
    serverIdentity(appRoot),
    Date.now(),
  );
}

export async function discoverServer(appRoot: string, port: number, listener?: Database): Promise<ProbeResult> {
  const path = join(appRoot, "listener.sqlite");
  using readonlyListener = !listener && existsSync(path) ? new Database(path, { readonly: true }) : undefined;
  const recordedPort = listenerPort(listener ?? readonlyListener);
  if (recordedPort !== undefined && recordedPort !== port) {
    const existing = await probeServer(recordedPort, appRoot);
    if (existing.status === "running") return existing;
  }
  return probeServer(port, appRoot);
}

export async function startOrDiscover({
  paths, port, fallback, profileId, development = false, ownerKind = "cli",
}: {
  paths: InstancePaths;
  port: number;
  fallback: boolean;
  profileId: string;
  development?: boolean;
  ownerKind?: ServerOwnerKind;
}): Promise<LaunchResult> {
  const root = paths.appRoot;
  mkdirSync(root, { recursive: true });
  using listener = new Database(join(root, "listener.sqlite"));
  // Older binaries use the same gate to serialize discovery, binding, and publication.
  listener.exec("PRAGMA busy_timeout = 30000");
  listener.exec("BEGIN IMMEDIATE");

  const existing = await discoverServer(root, port, listener);
  if (existing.status === "running") {
    const { readiness } = existing;
    return { kind: "attached", url: profileURL(existing, profileId), ...(readiness && { readiness }) };
  }
  if (existing.status === "other" && !fallback) {
    throw new Error(`Port ${port} is already in use by another process. Choose another port with --port.`);
  }

  mkdirSync(paths.cacheDir, { recursive: true });
  process.env.LIRA_HOME = root;
  process.env.PORT = String(port);
  process.env.NODE_ENV = development ? "development" : "production";
  if (!process.env.JIRA_CACHE) process.env.JIRA_CACHE = paths.cacheFile;
  if (!process.env.JIRA_TRIPS) process.env.JIRA_TRIPS = paths.tripsFile;

  const { startServer } = await import("./start");
  const server = await startServer({ port, fallback, ownerKind });
  try {
    const probe = await probeServer(server.port ?? port, root);
    if (probe.status !== "running" || probe.readiness?.owner.id !== server.readiness.owner.id) {
      throw new Error(`Could not verify the Lira server at ${server.url.origin}.`);
    }
    const url = profileURL(probe, profileId);
    recordListener(listener, root, probe.port);
    listener.exec("COMMIT");
    return { kind: "owned", url, readiness: probe.readiness, stop: () => server.stop(true) };
  } catch (error) {
    await server.stop(true);
    throw error;
  }
}
