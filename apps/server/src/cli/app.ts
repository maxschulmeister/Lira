// Adapted from pingdotgg/t3code@2306a1f2 apps/server/src/cli/app.ts
import { existsSync, lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { appRootIdentity } from "@lira/contracts/app-root";
import {
  DESKTOP_ACTIVATION_MAX_BYTES,
  DESKTOP_ACTIVATION_PROTOCOL_VERSION,
  parseDesktopActivationResponse,
  resolveDesktopActivationAddress,
  type DesktopActivationAddress,
  type DesktopActivationRequest,
  type DesktopActivationResponse,
} from "@lira/contracts/desktop-activation";

const RESPONSE_TIMEOUT_MS = 17_000;
export const APP_UNREACHABLE = "Could not reach the Lira desktop app for this app home. Open the desktop app, then run `lira app` again. A running Lira server is not enough.";

function sendRequest(address: DesktopActivationAddress, userId: number, request: DesktopActivationRequest): Promise<DesktopActivationResponse> {
  // Only a private folder of this user's is trusted to hold the desktop app's socket.
  const folder = lstatSync(address.directory);
  if (!folder.isDirectory() || folder.uid !== userId || (folder.mode & 0o077) !== 0) {
    throw new Error("The desktop app socket folder is not private to this user.");
  }
  const socketInfo = lstatSync(address.address);
  if (!socketInfo.isSocket() || socketInfo.uid !== userId) throw new Error("The desktop app socket is not this user's.");
  return new Promise((resolve, reject) => {
    const socket = createConnection(address.address);
    socket.setEncoding("utf8");
    let buffer = "";
    let settled = false;
    const finish = (error: Error | undefined, response?: DesktopActivationResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(response!);
    };
    const timer = setTimeout(() => finish(new Error("The desktop app did not respond in time.")), RESPONSE_TIMEOUT_MS);
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > DESKTOP_ACTIVATION_MAX_BYTES) return finish(new Error("The desktop app response is too large."));
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        return finish(new Error("The desktop app response is not valid JSON."));
      }
      const response = parseDesktopActivationResponse(parsed);
      if (!response || response.requestId !== request.requestId) return finish(new Error("The desktop app response is invalid."));
      finish(undefined, response);
    });
    socket.once("error", (error) => finish(error));
    socket.once("end", () => finish(new Error("The desktop app closed the connection.")));
  });
}

/** `lira app`: opens or focuses the desktop window of the app that owns `appRoot` on this machine. */
export async function activateDesktopApp(input: { appRoot: string; route?: string }): Promise<void> {
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) {
    throw new Error("`lira app` only controls a desktop app on the same machine. It cannot run over SSH.");
  }
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error(`\`lira app\` is not supported on ${process.platform}.`);
  const userId = process.getuid!();
  let request: DesktopActivationRequest;
  let address: DesktopActivationAddress;
  try {
    request = {
      version: DESKTOP_ACTIVATION_PROTOCOL_VERSION,
      requestId: crypto.randomUUID(),
      type: "activate",
      appRootId: appRootIdentity(input.appRoot),
      ...(input.route ? { route: input.route } : {}),
    };
    address = resolveDesktopActivationAddress({ appRoot: input.appRoot, tempDir: tmpdir(), userId, platform: process.platform });
  } catch (error) {
    throw new Error(APP_UNREACHABLE, { cause: error });
  }
  let response: DesktopActivationResponse;
  try {
    response = await sendRequest(address, userId, request);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") throw new Error(APP_UNREACHABLE, { cause: error });
    throw new Error(`${APP_UNREACHABLE} (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
  if (!response.ok) throw new Error(`Lira could not open its window: ${response.message}`);
}


export async function quitDesktopApp(appRoot: string): Promise<void> {
  const userId = process.getuid!();
  const address = resolveDesktopActivationAddress({ appRoot, tempDir: tmpdir(), userId, platform: process.platform });
  if (!existsSync(address.address)) return;
  let response: DesktopActivationResponse;
  try {
    response = await sendRequest(address, userId, { version: DESKTOP_ACTIVATION_PROTOCOL_VERSION,
      requestId: crypto.randomUUID(), type: "quit", appRootId: appRootIdentity(appRoot) });
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) return;
    throw error;
  }
  if (!response.ok) throw new Error(response.message);
  for (let i = 0; i < 200; i++) {
    if (!existsSync(address.address)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("Close the Lira desktop app before uninstalling.");
}
