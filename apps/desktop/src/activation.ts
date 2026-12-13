// Adapted from pingdotgg/t3code@2306a1f2 apps/desktop/src/app/DesktopAppActivation.ts
import { randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { chmod, link, lstat, mkdir, rename, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  DESKTOP_ACTIVATION_MAX_BYTES,
  DESKTOP_ACTIVATION_PROTOCOL_VERSION,
  parseDesktopActivationRequest,
  type DesktopActivationAddress,
  type DesktopActivationRequest,
  type DesktopActivationResponse,
} from "@lira/contracts/desktop-activation";

export type ActivationServer = { close(): Promise<void> };

function invalid(requestId: string, message: string): DesktopActivationResponse {
  return { version: DESKTOP_ACTIVATION_PROTOCOL_VERSION, requestId, ok: false, code: "invalid-request", message };
}

/** Creates (or tightens) the socket folder: a real directory, this user's, mode 0700. Returns whether it was created. */
async function preparePrivateDirectory(directory: string, userId: number): Promise<boolean> {
  const created = await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`${directory} is not a directory.`);
  if (stat.uid !== userId) throw new Error(`${directory} is owned by another user.`);
  await chmod(directory, 0o700);
  return created !== undefined;
}

async function inodeAt(path: string): Promise<number | null> {
  try {
    return (await lstat(path)).ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const closeServer = (server: Server) => new Promise<void>((done) => server.close(() => done()));

/**
 * Listens on the app root's activation socket: one JSON line in, one JSON line out. The socket is bound at a staging
 * path, made 0600 and then renamed into place, so it is never reachable with looser permissions; closing removes it
 * only while it is still this app's (another app may have taken the path over).
 */
export async function startActivationServer(input: {
  address: DesktopActivationAddress;
  userId: number;
  handle: (request: DesktopActivationRequest) => DesktopActivationResponse | Promise<DesktopActivationResponse>;
  onError: (error: unknown) => void;
}): Promise<ActivationServer> {
  const sockets = new Set<Socket>();
  const onConnection = (socket: Socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.setTimeout(5_000, () => socket.destroy());
    let buffer = "";
    let handled = false;
    const finish = (response: DesktopActivationResponse) => {
      if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
    };
    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > DESKTOP_ACTIVATION_MAX_BYTES) {
        handled = true;
        return finish(invalid("invalid-request", "The request is too large."));
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        return finish(invalid("invalid-request", "The request is not valid JSON."));
      }
      const request = parseDesktopActivationRequest(parsed);
      if (!request) return finish(invalid("invalid-request", "The request is invalid."));
      void Promise.resolve().then(() => input.handle(request)).then(finish, () => {
        finish({ version: DESKTOP_ACTIVATION_PROTOCOL_VERSION, requestId: request.requestId, ok: false, code: "unavailable", message: "Lira could not open its window." });
      });
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  };

  const listen = (path: string) => new Promise<Server>((resolve, reject) => {
    const server = createServer(onConnection);
    server.once("error", reject);
    server.listen(path, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });

  const { address, directory } = input.address;
  const bind = async (mode: "take-over" | "claim-free") => {
    const staging = join(directory, `${randomBytes(6).toString("hex")}.tmp`);
    const server = await listen(staging);
    try {
      await chmod(staging, 0o600);
      const inode = await inodeAt(staging);
      if (mode === "take-over") {
        await rename(staging, address);
      } else {
        // A hard link fails when the path exists, so a live socket of another app is never replaced.
        await link(staging, address);
        await unlink(staging);
      }
      return { server, inode };
    } catch (error) {
      await closeServer(server);
      await unlink(staging).catch(() => {});
      throw error;
    }
  };

  await preparePrivateDirectory(directory, input.userId);
  let { server, inode } = await bind("take-over");
  let closed = false;
  let watcher: FSWatcher | undefined;
  let pending = Promise.resolve();

  // Temp cleaners can delete the socket while the app runs; put it back, unless another app took the path.
  const reclaimOnce = async () => {
    if (closed || (await inodeAt(address)) !== null) return;
    if (await preparePrivateDirectory(directory, input.userId)) watchDirectory();
    const next = await bind("claim-free").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return null;
      throw error;
    });
    if (!next) return;
    const previous = server;
    ({ server, inode } = next);
    void closeServer(previous);
  };
  const reclaim = () => {
    pending = pending.then(reclaimOnce).catch(input.onError);
    return pending;
  };
  const watchDirectory = () => {
    watcher?.close();
    try {
      watcher = watch(directory, { persistent: false }, () => void reclaim());
      watcher.on("error", input.onError);
    } catch (error) {
      input.onError(error);
    }
  };
  watchDirectory();

  return {
    close: async () => {
      if (closed) return;
      closed = true;
      await pending;
      watcher?.close();
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      if (inode !== null && (await inodeAt(address)) === inode) await unlink(address).catch(() => {});
    },
  };
}
