import { expect, test } from "bun:test";
import { ISSUE_STREAM_TYPE } from "@lira/shared/issue-boot";
import type { Issue } from "@lira/shared/issue-model";
import { defaultPreferences } from "@lira/shared/view-model";
import { issueBootPath, readIssueBoot } from "./issue-boot";

const row = (key: string): Issue => ({
  key, summary: "Prepare café", boards: [1], status: "todo",
  assignee: null, labels: [], comments: 0, updated: "2026-11-20", resolved: null,
});
const headers = { "Content-Type": ISSUE_STREAM_TYPE, "X-Mirror-Revision": "42" };
const start = JSON.stringify({ kind: "initial", total: 2, issues: [row("BOOT-1")] }) + "\n";
const batch = (key: string) => JSON.stringify({ kind: "batch", issues: [row(key)] }) + "\n";

test("the first frame can be read while the remainder is still pending", async () => {
  const { readable, writable } = new TransformStream<Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const opening = readIssueBoot(new Response(readable, { headers }));
  await writer.write(encoder.encode(start));
  const boot = await opening;
  expect(boot).toMatchObject({ kind: "stream", revision: 42, issues: [row("BOOT-1")] });
  if (boot.kind !== "stream") throw new Error("Expected streamed boot");
  const remaining = boot.remaining();
  const text = batch("BOOT-2");
  const split = encoder.encode(text.slice(0, text.indexOf("é"))).length + 1;
  const bytes = encoder.encode(text);
  await writer.write(bytes.slice(0, split));
  await writer.write(bytes.slice(split));
  await writer.close();
  expect(await remaining).toEqual([row("BOOT-2")]);
});

test.each([start, start + batch("BOOT-2").trimEnd(), start + batch("BOOT-1")])(
  "an incomplete or repeated boot row prevents accepting the cursor",
  async (body) => {
    const boot = await readIssueBoot(new Response(body, { headers }));
    if (boot.kind !== "stream") throw new Error("Expected streamed boot");
    await expect(boot.remaining()).rejects.toThrow("issue");
  },
);

test("the boot path follows the address or home board and includes the keys of saved edits", () => {
  const boards = [{ id: 1, name: "One", columns: [] }, { id: 2, name: "Two", columns: [] }];
  const prefs = { 1: { ...defaultPreferences(), hidden: { status: ["Done"] } } };
  const home = { to: "board", board: 1, scope: "active" } as const;
  const address = (path: string) => new URL(path, "http://localhost");
  const path = issueBootPath(address("/"), home, boards, prefs, ["KEPT-1", "KEPT-1"]);
  expect(path).toBe("/api/issues?stream=1&board=1&scope=active&hide=Done&key=KEPT-1");
  expect(issueBootPath(address("/board/2/backlog"), home, boards, prefs, [])).toBe("/api/issues?stream=1&board=2&scope=backlog");
  for (const nonBoard of ["/inbox", "/issue/KEPT-1", "/board/2/all?issue=KEPT-1", "/view/review", "/my-issues", "/epics"])
    expect(issueBootPath(address(nonBoard), home, boards, prefs, [])).toBeUndefined();
});

test("streaming and error validation match between Web Worker and inline fallback", async () => {
  const richRow = (key: string, labels: string[]): Issue => ({
    key,
    summary: `Prepare café ${key}`,
    boards: [1],
    status: "todo",
    assignee: { id: "u-1", name: "Alex", avatar: "https://example.test/a.png" },
    labels,
    project: { key: "BOOT", name: "Boot Project" },
    jiraStatus: { id: "10", name: "To Do", category: "new" },
    comments: 0,
    updated: "2026-11-20",
    resolved: null,
  });

  const payload =
    JSON.stringify({ kind: "initial", total: 4, issues: [richRow("BOOT-1", ["alpha"])] }) + "\n" +
    JSON.stringify({ kind: "batch", issues: [richRow("BOOT-2", ["alpha"]), richRow("BOOT-3", ["alpha", "beta"])] }) + "\n" +
    JSON.stringify({ kind: "batch", issues: [richRow("BOOT-4", ["alpha", "beta"])] }) + "\n";

  const runChunked = async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(payload);
    // Split mid-UTF-8 and with remainder bytes trailing the first newline in chunk 1.
    const firstNewline = bytes.indexOf(0x0a);
    const secondCafe = payload.indexOf("é", payload.indexOf("BOOT-2"));
    const split2 = encoder.encode(payload.slice(0, secondCafe)).length + 1;
    const { readable, writable } = new TransformStream<Uint8Array>();
    const writer = writable.getWriter();
    const opening = readIssueBoot(new Response(readable, { headers }));
    await writer.write(bytes.slice(0, firstNewline + 12));
    const boot = await opening;
    if (boot.kind !== "stream") throw new Error("Expected streamed boot");
    const restPromise = boot.remaining();
    await writer.write(bytes.slice(firstNewline + 12, split2));
    await writer.write(bytes.slice(split2));
    await writer.close();
    const rest = await restPromise;
    return { initial: boot.issues, rest };
  };

  const withWorker = await runChunked();

  const savedWorker = globalThis.Worker;
  try {
    (globalThis as { Worker?: typeof Worker }).Worker = undefined;
    const withoutWorker = await runChunked();
    expect(withoutWorker).toEqual(withWorker);

    // Verify interning shares references on single-board, 1/2-label, and user fast paths.
    const all = [...withoutWorker.initial, ...withoutWorker.rest];
    expect(all[0]!.boards).toBe(all[1]!.boards);
    expect(all[0]!.assignee).toBe(all[1]!.assignee);
    expect(all[0]!.labels).toBe(all[1]!.labels);
    expect(all[2]!.labels).toBe(all[3]!.labels);
    expect(all[0]!.project).toBe(all[1]!.project);
    expect(all[0]!.jiraStatus).toBe(all[1]!.jiraStatus);

    // Error parity on inline fallback.
    for (const bad of [start, start + batch("BOOT-2").trimEnd(), start + batch("BOOT-1")]) {
      const boot = await readIssueBoot(new Response(bad, { headers }));
      if (boot.kind !== "stream") throw new Error("Expected streamed boot");
      await expect(boot.remaining()).rejects.toThrow("issue");
    }
  } finally {
    globalThis.Worker = savedWorker;
  }
});

test("CSP-blocked Worker creation falls back cleanly to main-thread parsing for streams and large lists", async () => {
  const savedWorker = globalThis.Worker;
  const largeList = Array.from({ length: 450 }, (_, i) => ({
    ...row(`BIG-${i + 1}`),
    summary: `Large payload issue ${i + 1} ${"x".repeat(120)}`,
    assignee: { id: "u-2", name: "Sam" },
    labels: i % 2 === 0 ? ["frontend"] : ["frontend", "perf"],
  }));
  const listBody = JSON.stringify(largeList);
  expect(listBody.length).toBeGreaterThan(64 * 1024);

  // First parse large JSON list with real Worker (when available).
  const workerList = await readIssueBoot(
    new Response(listBody, { headers: { "Content-Type": "application/json", "X-Mirror-Revision": "9" } }),
  );
  expect(workerList.kind).toBe("list");
  expect(workerList.revision).toBe(9);
  expect(workerList.issues.length).toBe(largeList.length);
  expect(workerList.issues[0]!.boards).toBe(workerList.issues[1]!.boards);
  expect(workerList.issues[0]!.assignee).toBe(workerList.issues[1]!.assignee);

  try {
    // Simulate CSP blocking `new Worker(blobUrl)`.
    (globalThis as { Worker: unknown }).Worker = function BlockedWorker() {
      throw new Error("Blocked by CSP");
    };
    const fallbackList = await readIssueBoot(
      new Response(listBody, { headers: { "Content-Type": "application/json", "X-Mirror-Revision": "9" } }),
    );
    expect(fallbackList).toEqual(workerList);

    const streamBoot = await readIssueBoot(new Response(start + batch("BOOT-2"), { headers }));
    if (streamBoot.kind !== "stream") throw new Error("Expected streamed boot");
    expect(await streamBoot.remaining()).toEqual([row("BOOT-2")]);
  } finally {
    globalThis.Worker = savedWorker;
  }
});

test("worker is terminated and blob URL revoked in finally on both success and stream error", async () => {
  const RealWorker = globalThis.Worker;
  const realRevoke = URL.revokeObjectURL;
  let terminated = 0;
  let revoked = 0;

  class TrackedWorker extends RealWorker {
    override terminate() {
      terminated++;
      return super.terminate();
    }
  }

  try {
    (globalThis as { Worker: typeof Worker }).Worker = TrackedWorker as typeof Worker;
    URL.revokeObjectURL = (url: string) => {
      revoked++;
      return realRevoke.call(URL, url);
    };

    const ok = await readIssueBoot(new Response(start + batch("BOOT-2"), { headers }));
    if (ok.kind !== "stream") throw new Error("Expected streamed boot");
    expect(await ok.remaining()).toEqual([row("BOOT-2")]);
    expect(terminated).toBe(1);
    expect(revoked).toBe(1);

    const bad = await readIssueBoot(new Response(start + batch("BOOT-1"), { headers }));
    if (bad.kind !== "stream") throw new Error("Expected streamed boot");
    await expect(bad.remaining()).rejects.toThrow("Duplicate issue in boot stream");
    expect(terminated).toBe(2);
    expect(revoked).toBe(2);
  } finally {
    globalThis.Worker = RealWorker;
    URL.revokeObjectURL = realRevoke;
  }
});
