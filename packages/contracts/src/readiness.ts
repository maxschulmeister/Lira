export const READINESS_PATH = "/.well-known/lira/readiness";
export const READINESS_PROTOCOL = 1;

export type ServerOwnerKind = "cli" | "desktop";

export type ServerReadiness = {
  protocol: typeof READINESS_PROTOCOL;
  url: string;
  appRootId: string;
  version: string;
  owner: { id: string; pid: number; kind: ServerOwnerKind };
};

export function parseServerReadiness(value: unknown): ServerReadiness | undefined {
  if (!value || typeof value !== "object" ||
    !("protocol" in value) || value.protocol !== READINESS_PROTOCOL ||
    !("url" in value) || typeof value.url !== "string" ||
    !("appRootId" in value) || typeof value.appRootId !== "string" || !/^[0-9a-f]{64}$/.test(value.appRootId) ||
    !("version" in value) || typeof value.version !== "string" || !value.version.trim() ||
    !("owner" in value) || !value.owner || typeof value.owner !== "object") return;

  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(value.url)?.[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || value.url !== `http://127.0.0.1:${port}`) return;

  const { owner } = value;
  if (!("id" in owner) || typeof owner.id !== "string" || !owner.id.trim() ||
    !("pid" in owner) || typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid) || owner.pid < 1 ||
    !("kind" in owner) || (owner.kind !== "cli" && owner.kind !== "desktop")) return;

  return {
    protocol: value.protocol,
    url: value.url,
    appRootId: value.appRootId,
    version: value.version,
    owner: { id: owner.id, pid: owner.pid, kind: owner.kind },
  };
}
