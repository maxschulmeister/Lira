import { ISSUE_BATCH_SIZE, ISSUE_STREAM_TYPE, type IssueBootFrame } from "@localboard/shared/issue-boot";
import type { ResolvedHomePlace } from "@localboard/shared/home-view";
import type { Board, Issue } from "@localboard/shared/issue-model";
import type { Preferences } from "@localboard/shared/view-model";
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
    return { kind: frame.kind, total: frame.total, issues: internAll(issues) };
  if (frame.kind === "batch" && issues.length > 0 && issues.length <= ISSUE_BATCH_SIZE)
    return { kind: frame.kind, issues: internAll(issues) };
  throw new Error("Invalid issue stream frame");
}

async function* frames(body: ReadableStream<Uint8Array>) {
  let pending = "";
  const decoder = new TextDecoder();
  const reader = body.getReader();
  try {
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

export async function readIssueBoot(response: Response) {
  const revision = Number(response.headers.get("X-Mirror-Revision"));
  if (!response.headers.get("Content-Type")?.startsWith(ISSUE_STREAM_TYPE)) {
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error("Invalid issue list");
    const issues = data as Issue[];
    for (let i = 0; i < issues.length; i++) internIssue(issues[i]!);
    return { kind: "list", issues, revision: Number.isSafeInteger(revision) && revision > 0 ? revision : 0 } as const;
  }
  if (!response.body || !Number.isSafeInteger(revision) || revision <= 0) throw new Error("Missing issue stream revision");
  const stream = frames(response.body);
  const first = await stream.next();
  if (first.done || first.value.kind !== "initial") {
    await stream.return();
    throw new Error("Missing initial issue stream frame");
  }
  const { issues, total } = first.value;
  return {
    kind: "stream", issues, revision,
    async remaining() {
      const keys = new Set(issues.map((issue) => issue.key));
      const rest: Issue[] = [];
      let sliceStart = performance.now();
      for await (const frame of stream) {
        if (frame.kind !== "batch") throw new Error("Unexpected initial issue stream frame");
        for (const issue of frame.issues) {
          if (keys.has(issue.key)) throw new Error("Duplicate issue in boot stream");
          keys.add(issue.key);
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
