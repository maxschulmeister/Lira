// Adapted from pingdotgg/t3code@2306a1f2 packages/shared/src/desktopAppControl.ts and the DesktopAppActivation contracts
import { join } from "node:path";
import { appRootIdentity } from "./app-root";

/** `lira app` asks the desktop app that owns an app root to open or focus its window over this socket. */
export const DESKTOP_ACTIVATION_PROTOCOL_VERSION = 1;
export const DESKTOP_ACTIVATION_MAX_BYTES = 64 * 1024;

export type DesktopActivationRequest = {
  version: typeof DESKTOP_ACTIVATION_PROTOCOL_VERSION;
  requestId: string;
  type: "activate" | "quit";
  /** {@link appRootIdentity} of the root the caller means; a desktop app serving another root refuses. */
  appRootId: string;
  /** An app route to open, e.g. `/p/personal`; omitted to just bring the window forward. */
  route?: string;
};

export type DesktopActivationErrorCode = "invalid-request" | "wrong-root" | "unavailable";

export type DesktopActivationResponse =
  | { version: typeof DESKTOP_ACTIVATION_PROTOCOL_VERSION; requestId: string; ok: true }
  | { version: typeof DESKTOP_ACTIVATION_PROTOCOL_VERSION; requestId: string; ok: false; code: DesktopActivationErrorCode; message: string };

export type DesktopActivationAddress = {
  /** The socket path. */
  address: string;
  /** Its private (0700, owned by this user) directory. */
  directory: string;
};

const ROUTE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?#-]*$/;

/**
 * One socket per app root, hashed so the path stays under the Unix socket limit. Like T3 it lives in a per-user folder
 * under the temp directory rather than in the app root: an app root under a long path (any disposable home in
 * /private/var/folders) would overflow the 103-byte limit. The desktop app and the CLI must share TMPDIR, as they do
 * for one macOS login.
 */
export function resolveDesktopActivationAddress(input: {
  appRoot: string;
  tempDir: string;
  userId: number;
  platform: NodeJS.Platform;
}): DesktopActivationAddress {
  const name = `${appRootIdentity(input.appRoot).slice(0, 24)}.sock`;
  const maxBytes = input.platform === "linux" ? 107 : 103;
  let directory = join(input.tempDir, `lira-${input.userId}`);
  if (Buffer.byteLength(join(directory, name)) > maxBytes) directory = join("/tmp", `lira-${input.userId}`);
  return { address: join(directory, name), directory };
}

export function parseDesktopActivationRequest(value: unknown): DesktopActivationRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { version, requestId, type, appRootId, route } = value as Record<string, unknown>;
  if (version !== DESKTOP_ACTIVATION_PROTOCOL_VERSION || (type !== "activate" && type !== "quit")) return undefined;
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 128) return undefined;
  if (typeof appRootId !== "string" || !/^[0-9a-f]{64}$/.test(appRootId)) return undefined;
  if (route !== undefined && (typeof route !== "string" || route.length > 2048 || !ROUTE.test(route) || route.startsWith("//"))) {
    return undefined;
  }
  return { version, requestId, type, appRootId, ...(route === undefined ? {} : { route }) };
}

export function parseDesktopActivationResponse(value: unknown): DesktopActivationResponse | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { version, requestId, ok, code, message } = value as Record<string, unknown>;
  if (version !== DESKTOP_ACTIVATION_PROTOCOL_VERSION || typeof requestId !== "string") return undefined;
  if (ok === true) return { version, requestId, ok };
  if (ok === false && (code === "invalid-request" || code === "wrong-root" || code === "unavailable") && typeof message === "string") {
    return { version, requestId, ok, code, message };
  }
  return undefined;
}
