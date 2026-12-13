import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { parseServerReadiness, type ServerReadiness } from "./readiness";

export const DESKTOP_BOOTSTRAP_FD = 3;

export type DesktopBootstrap = {
  home?: string;
  port?: number;
  development: boolean;
};

export type DesktopBootstrapReply =
  | { kind: "owned" | "attached"; readiness: ServerReadiness }
  | { kind: "legacy" };

export function parseDesktopBootstrap(value: unknown): DesktopBootstrap {
  if (!value || typeof value !== "object" ||
    !("development" in value) || typeof value.development !== "boolean") {
    throw new Error("Invalid desktop bootstrap.");
  }
  const home = "home" in value ? value.home : undefined;
  const port = "port" in value ? value.port : undefined;
  if ((home !== undefined && (typeof home !== "string" || !home.trim())) ||
    (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535))) {
    throw new Error("Invalid desktop bootstrap.");
  }
  return { home, port, development: value.development };
}

export function parseDesktopBootstrapReply(value: unknown): DesktopBootstrapReply {
  if (value && typeof value === "object" && "kind" in value) {
    if (value.kind === "legacy") return { kind: "legacy" };
    if ((value.kind === "owned" || value.kind === "attached") && "readiness" in value) {
      const readiness = parseServerReadiness(value.readiness);
      if (readiness) return { kind: value.kind, readiness };
    }
  }
  throw new Error("Invalid reply from the Lira server.");
}

export function readDesktopMessage(stream: Readable, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let text = "";
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onError = (error: unknown) => { cleanup(); reject(error); };
    const onEnd = () => onError(new Error("The Lira startup pipe closed before sending a message."));
    const onAbort = () => onError(signal.reason);
    const onData = (chunk: Buffer) => {
      text += decoder.write(chunk);
      if (text.length > 16_384) return onError(new Error("The Lira startup message is too large."));
      const end = text.indexOf("\n");
      if (end === -1) return;
      cleanup();
      try {
        const value: unknown = JSON.parse(text.slice(0, end));
        resolve(value);
      } catch {
        reject(new Error("The Lira startup message is invalid JSON."));
      }
    };
    stream.on("data", onData);
    stream.once("error", onError);
    stream.once("end", onEnd);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
