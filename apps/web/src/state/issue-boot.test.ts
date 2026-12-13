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
