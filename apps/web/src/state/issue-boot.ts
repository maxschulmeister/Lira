import { ISSUE_BATCH_SIZE, ISSUE_STREAM_TYPE, type IssueBootFrame } from "@lira/shared/issue-boot";
import type { ResolvedHomePlace } from "@lira/shared/home-view";
import type { Board, Issue } from "@lira/shared/issue-model";
import type { Preferences } from "@lira/shared/view-model";
import { internIssue } from "./issue-intern";
import { apiURL, routePath } from "../lib/profile";

export function issueBootPath(
  address: URL,
  home: ResolvedHomePlace,
  boards: readonly Board[],
  preferences: Readonly<Record<number, Preferences>>,
  keys: readonly string[],
): string | undefined {
  // Other screens can need any board's issues before resolving their first route (including old links).
  if (["board", "view", "mine", "inbox", "document", "issue"].some((key) => address.searchParams.has(key))) return;
  const path = routePath(address.pathname).replace(/\/$/, "");
  const explicit = /^\/(?:board|team)\/(\d+)(?:\/(all|active|backlog))?$/.exec(path);
  const board = explicit ? Number(explicit[1]) : !path && home.to === "board" ? home.board : undefined;
  if (board === undefined || !boards.some((candidate) => candidate.id === board)) return;
  const prefs = preferences[board];
  const scope = explicit ? explicit[2] ?? prefs?.scope ?? "all" : home.to === "board" ? home.scope : "all";
  const params = new URLSearchParams({ stream: "1", board: String(board), scope });
  for (const column of prefs?.display.columns === "status" ? prefs.hidden.status ?? [] : [])
    params.append("hide", column);
  // Saved edits need their Jira baseline before we can install or replay them, even on a different board.
  for (const key of new Set(keys)) params.append("key", key);
  const url = `/api/issues?${params}`;
  if (apiURL(url).length <= 4096) return url;
}

const WORKER_LIST_MIN_BYTES = 64 * 1024;
const MAX_WORKER_IN_FLIGHT = 8;

const WORKER_SOURCE = `
const BATCH_LIMIT = ${ISSUE_BATCH_SIZE};
const decoder = new TextDecoder();
let pending = "";

function isIssue(value) {
  return typeof value === "object" && value !== null &&
    "key" in value && typeof value.key === "string" &&
    "summary" in value && typeof value.summary === "string" &&
    "status" in value && typeof value.status === "string" &&
    "boards" in value && Array.isArray(value.boards) && value.boards.every(Number.isSafeInteger);
}

function parseFrame(line) {
  const frame = JSON.parse(line);
  if (typeof frame !== "object" || frame === null || !("kind" in frame) ||
      !("issues" in frame) || !Array.isArray(frame.issues))
    throw new Error("Invalid issue stream frame");
  const issues = frame.issues;
  if (issues.length > 0 && !isIssue(issues[0]))
    throw new Error("Invalid issue stream frame");
  if (frame.kind === "initial" && "total" in frame && typeof frame.total === "number" &&
      Number.isSafeInteger(frame.total) && frame.total >= issues.length)
    return { kind: frame.kind, total: frame.total, issues };
  if (frame.kind === "batch" && issues.length > 0 && issues.length <= BATCH_LIMIT)
    return { kind: frame.kind, issues };
  throw new Error("Invalid issue stream frame");
}

self.onmessage = (event) => {
  const msg = event.data;
  try {
    if (msg.type === "list") {
      const data = JSON.parse(new TextDecoder().decode(new Uint8Array(msg.buf)));
      if (!Array.isArray(data)) throw new Error("Invalid issue list");
      self.postMessage({ type: "list", issues: data });
      return;
    }
    if (msg.type === "chunk") {
      pending += decoder.decode(new Uint8Array(msg.buf), { stream: true });
      const frames = [];
      let start = 0;
      for (let end = pending.indexOf("\\n"); end !== -1; end = pending.indexOf("\\n", start)) {
        frames.push(parseFrame(pending.slice(start, end)));
        start = end + 1;
      }
      pending = pending.slice(start);
      self.postMessage({ type: "frames", frames });
      return;
    }
    if (msg.type === "end") {
      if (pending || decoder.decode()) throw new Error("Incomplete issue stream frame");
      self.postMessage({ type: "done" });
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
`;

type BootWorkerHandle = { worker: Worker; dispose: () => void };

type WorkerMessage =
  | { type: "list"; issues: Issue[] }
  | { type: "frames"; frames: IssueBootFrame[] }
  | { type: "done" }
  | { type: "error"; message: string };

function canUseWorker(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL?.createObjectURL === "function"
  );
}

function createBootWorker(): BootWorkerHandle | null {
  if (!canUseWorker()) return null;
  let url: string | undefined;
  try {
    url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
    const worker = new Worker(url);
    return {
      worker,
      dispose() {
        try {
          worker.terminate();
        } catch {}
        if (url !== undefined) {
          try {
            URL.revokeObjectURL(url);
          } catch {}
          url = undefined;
        }
      },
    };
  } catch {
    if (url !== undefined) {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    return null;
  }
}

function toTransferableBuffer(chunk: Uint8Array): ArrayBuffer {
  if (
    chunk.buffer instanceof ArrayBuffer &&
    chunk.byteOffset === 0 &&
    chunk.byteLength === chunk.buffer.byteLength
  ) {
    return chunk.buffer;
  }
  const copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy.buffer;
}

function concatBytes(parts: Uint8Array[], totalLength: number): Uint8Array {
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i]!, offset);
    offset += parts[i]!.byteLength;
  }
  return out;
}

function isIssue(value: unknown): value is Issue {
  return typeof value === "object" && value !== null &&
    "key" in value && typeof value.key === "string" &&
    "summary" in value && typeof value.summary === "string" &&
    "status" in value && typeof value.status === "string" &&
    "boards" in value && Array.isArray(value.boards) && value.boards.every(Number.isSafeInteger);
}

function internAll(list: Issue[]): Issue[] {
  for (let i = 0; i < list.length; i++) internIssue(list[i]!);
  return list;
}

function parseFrame(line: string): IssueBootFrame {
  const frame: unknown = JSON.parse(line);
  if (typeof frame !== "object" || frame === null || !("kind" in frame) ||
      !("issues" in frame) || !Array.isArray(frame.issues))
    throw new Error("Invalid issue stream frame");
  const issues = frame.issues as Issue[];
  if (issues.length > 0 && !isIssue(issues[0]))
    throw new Error("Invalid issue stream frame");
  if (frame.kind === "initial" && "total" in frame && typeof frame.total === "number" &&
      Number.isSafeInteger(frame.total) && frame.total >= issues.length)
    return { kind: frame.kind, total: frame.total, issues };
  if (frame.kind === "batch" && issues.length > 0 && issues.length <= ISSUE_BATCH_SIZE)
    return { kind: frame.kind, issues };
  throw new Error("Invalid issue stream frame");
}

function parseListBufferInline(buf: ArrayBuffer): Issue[] {
  const data: unknown = JSON.parse(new TextDecoder().decode(new Uint8Array(buf)));
  if (!Array.isArray(data)) throw new Error("Invalid issue list");
  return data as Issue[];
}

function parseListInWorker(worker: Worker, buf: ArrayBuffer): Promise<Issue[]> {
  return new Promise<Issue[]>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const msg = event.data;
      if (msg.type === "list") resolve(msg.issues);
      else if (msg.type === "error") reject(new Error(msg.message));
    };
    worker.onerror = (event) => {
      reject(new Error(event.message || "Issue boot worker failed"));
    };
    worker.postMessage({ type: "list", buf }, [buf]);
  });
}

async function readIssueList(response: Response): Promise<Issue[]> {
  if (!canUseWorker()) {
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error("Invalid issue list");
    return data as Issue[];
  }
  const buf = await response.arrayBuffer();
  if (buf.byteLength < WORKER_LIST_MIN_BYTES) return parseListBufferInline(buf);
  const handle = createBootWorker();
  if (!handle) return parseListBufferInline(buf);
  try {
    return await parseListInWorker(handle.worker, buf);
  } finally {
    handle.dispose();
  }
}

async function readFirstLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ line: string | null; remainder: Uint8Array | null }> {
  const parts: Uint8Array[] = [];
  let totalLength = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      if (totalLength === 0) return { line: null, remainder: null };
      throw new Error("Incomplete issue stream frame");
    }
    if (!value || value.byteLength === 0) continue;
    const nl = value.indexOf(0x0a);
    if (nl !== -1) {
      if (nl > 0) {
        parts.push(value.subarray(0, nl));
        totalLength += nl;
      }
      const line = new TextDecoder().decode(concatBytes(parts, totalLength));
      const remainder = nl + 1 < value.byteLength ? value.subarray(nl + 1) : null;
      return { line, remainder };
    }
    parts.push(value);
    totalLength += value.byteLength;
  }
}

async function* inlineFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  remainder: Uint8Array | null,
) {
  let pending = "";
  const decoder = new TextDecoder();
  try {
    if (remainder && remainder.byteLength > 0) {
      pending += decoder.decode(remainder, { stream: true });
      let start = 0;
      for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n", start)) {
        yield parseFrame(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n", start)) {
        yield parseFrame(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
    }
    if (pending || decoder.decode()) throw new Error("Incomplete issue stream frame");
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* workerFrames(
  handle: BootWorkerHandle,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  remainder: Uint8Array | null,
) {
  const { worker } = handle;
  const queue: IssueBootFrame[][] = [];
  let notify: (() => void) | null = null;
  let pumpNotify: (() => void) | null = null;
  let inFlight = 0;
  let finished = false;
  let aborted = false;
  let failed: Error | null = null;

  const wakeConsumer = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  const wakePump = () => {
    const fn = pumpNotify;
    pumpNotify = null;
    fn?.();
  };

  worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
    const msg = event.data;
    if (msg.type === "frames") {
      inFlight = Math.max(0, inFlight - 1);
      wakePump();
      if (msg.frames.length > 0) {
        queue.push(msg.frames);
        wakeConsumer();
      }
    } else if (msg.type === "done") {
      finished = true;
      wakeConsumer();
    } else if (msg.type === "error") {
      failed = new Error(msg.message);
      wakePump();
      wakeConsumer();
    }
  };
  worker.onerror = (event) => {
    failed = new Error(event.message || "Issue boot worker failed");
    wakePump();
    wakeConsumer();
  };

  const sendChunk = async (chunk: Uint8Array) => {
    for (;;) {
      if (inFlight < MAX_WORKER_IN_FLIGHT || failed || aborted) break;
      await new Promise<void>((resolve) => {
        pumpNotify = resolve;
      });
    }
    if (failed || aborted) return false;
    const buf = toTransferableBuffer(chunk);
    inFlight++;
    worker.postMessage({ type: "chunk", buf }, [buf]);
    return true;
  };

  const pump = async () => {
    try {
      if (remainder && remainder.byteLength > 0) {
        if (!(await sendChunk(remainder))) return;
      }
      for (;;) {
        if (failed || aborted) return;
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          if (!(await sendChunk(value))) return;
        }
      }
      if (!failed && !aborted) worker.postMessage({ type: "end" });
    } catch (error) {
      if (!aborted) {
        failed = error instanceof Error ? error : new Error(String(error));
        wakeConsumer();
      }
    }
  };

  const pumpPromise = pump();
  try {
    for (;;) {
      while (queue.length > 0) {
        const batch = queue.shift()!;
        for (let i = 0; i < batch.length; i++) yield batch[i]!;
      }
      if (failed) throw failed;
      if (finished) return;
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  } finally {
    aborted = true;
    wakePump();
    handle.dispose();
    await reader.cancel().catch(() => {});
    await pumpPromise.catch(() => {});
    reader.releaseLock();
  }
}

export async function readIssueBoot(response: Response) {
  const revision = Number(response.headers.get("X-Mirror-Revision"));
  if (!response.headers.get("Content-Type")?.startsWith(ISSUE_STREAM_TYPE)) {
    const issues = internAll(await readIssueList(response));
    return { kind: "list", issues, revision: Number.isSafeInteger(revision) && revision > 0 ? revision : 0 } as const;
  }
  if (!response.body || !Number.isSafeInteger(revision) || revision <= 0) throw new Error("Missing issue stream revision");
  const reader = response.body.getReader();
  let first: IssueBootFrame;
  let remainder: Uint8Array | null;
  try {
    const head = await readFirstLine(reader);
    if (head.line === null) throw new Error("Missing initial issue stream frame");
    first = parseFrame(head.line);
    if (first.kind !== "initial") throw new Error("Missing initial issue stream frame");
    remainder = head.remainder;
  } catch (error) {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
    throw error;
  }
  const issues = internAll(first.issues);
  const { total } = first;
  return {
    kind: "stream", issues, revision,
    async remaining() {
      const keys = new Set(issues.map((issue) => issue.key));
      const rest: Issue[] = [];
      let sliceStart = performance.now();
      const handle = createBootWorker();
      const stream = handle ? workerFrames(handle, reader, remainder) : inlineFrames(reader, remainder);
      for await (const frame of stream) {
        if (frame.kind !== "batch") throw new Error("Unexpected initial issue stream frame");
        for (let i = 0; i < frame.issues.length; i++) {
          const issue = frame.issues[i]!;
          if (keys.has(issue.key)) throw new Error("Duplicate issue in boot stream");
          keys.add(issue.key);
          internIssue(issue);
          rest.push(issue);
        }
        if (performance.now() - sliceStart >= 4) {
          await new Promise<void>((resolve) => setTimeout(resolve, 4));
          sliceStart = performance.now();
        }
      }
      if (keys.size !== total) throw new Error("Incomplete issue stream");
      return rest;
    },
  } as const;
}
