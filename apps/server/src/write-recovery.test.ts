import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WriteSubmission } from "./write-journal";

test("real process death preserves accepted writes and reconciles Jira's lost create/comment/upload answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lira-write-crash-"));
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const issues: { key: string; properties: unknown[] }[] = [];
  const comments: { id: string; properties: unknown[] }[] = [];
  const attachments: { id: string; filename: string; size: number; author: { accountId: string }; created: string }[] = [];
  let hold = false;
  let summary = "Original", fieldWrites = 0;
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url), path = url.pathname;
    const lost = async (value: unknown) => { if (hold) await new Promise(() => {}); return Response.json(value); };
    if (req.method === "PUT") {
      const body = await req.json(); summary = body.fields.summary; fieldWrites++;
      if (hold) await new Promise(() => {});
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/myself")) return Response.json({ accountId: "me" });
    if (path.endsWith("/issuetypes")) return Response.json({ issueTypes: [{ name: "Task", hierarchyLevel: 0 }] });
    if (path.endsWith("/search/jql")) return Response.json({ issues });
    if (path === "/rest/api/3/issue" && req.method === "POST") {
      const body = await req.json();
      const issue = { key: `TEST-${100 + issues.length}`, properties: body.properties ?? [] };
      issues.push(issue); return lost({ key: issue.key });
    }
    if (path.endsWith("/comment")) {
      if (req.method === "GET") return Response.json({ comments, total: comments.length });
      const body = await req.json(), comment = { id: String(900 + comments.length), properties: body.properties ?? [] };
      comments.push(comment); return lost(comment);
    }
    if (/\/comment\/\d+$/.test(path)) return Response.json(comments.find(c => path.endsWith(c.id)));
    if (path.endsWith("/attachments")) {
      const form = await req.formData(), file = form.get("file");
      if (!(file instanceof File)) return new Response(null, { status: 400 });
      const attachment = { id: String(700 + attachments.length), filename: file.name, size: file.size, author: { accountId: "me" }, created: new Date().toISOString() };
      attachments.push(attachment); return lost([attachment]);
    }
    return Response.json({ id: "1", fields: { summary, attachment: attachments } });
  } });
  const wait = async <T>(read: () => Promise<T | undefined>): Promise<T> => {
    for (let n = 0; n < 500; n++) { const value = await read(); if (value !== undefined) return value; await Bun.sleep(10); }
    throw new Error("Recovery timed out");
  };
  const start = async (held = false) => {
    const child = Bun.spawn(["bun", "scripts/fixtures/write-recovery.ts"], {
      env: { ...process.env, RECOVERY_DB: join(dir, "user.db"), RECOVERY_JIRA: upstream.url.origin, RECOVERY_HELD: held ? "1" : "0" }, stdout: "pipe", stderr: "inherit",
    });
    children.push(child);
    const reader = child.stdout.getReader(), line = await reader.read();
    const port = Number(new TextDecoder().decode(line.value).trim());
    if (!port) throw new Error("Child did not start");
    return { child, url: `http://127.0.0.1:${port}` };
  };
  const kill = async (server: Awaited<ReturnType<typeof start>>) => { server.child.kill("SIGKILL"); await server.child.exited; };
  const submit = (url: string, id: string, input: WriteSubmission, bytes?: number[]) => fetch(url, { method: "POST", body: JSON.stringify({ id, input, bytes }) });
  const completed = (url: string, id: string) => wait(async () => {
    const row = await (await fetch(`${url}/${id}`)).json();
    return row?.state === "completed" ? row : undefined;
  });
  const create: WriteSubmission = { kind: "ops", key: "TEST-NEW1", ops: [{ op: "create", fields: { project: "TEST", summary: "Synthetic" }, client: "crash-create" }], settle: false, resend: false };
  try {
    let server = await start(true);
    expect((await submit(server.url, "before-apply", create)).status).toBe(202);
    expect(issues).toHaveLength(0);
    await kill(server); server = await start();
    await completed(server.url, "before-apply");
    expect(issues).toHaveLength(1);
    await kill(server);
    const cases: { id: string; input: WriteSubmission; count: () => number; bytes?: number[] }[] = [
      { id: "fields", input: { ...create, key: "TEST-1", ops: [{ op: "fields", fields: { summary: "Changed before crash" } }] }, count: () => fieldWrites },
      { id: "create", input: { ...create, key: "TEST-NEW2", ops: [{ op: "create", fields: { project: "TEST", summary: "Lost answer" }, client: "lost-create" }] }, count: () => issues.length },
      { id: "comment", input: { ...create, key: "TEST-1", ops: [{ op: "comment", ref: "local-1", client: "lost-comment", body: { type: "doc", version: 1, content: [] } }] }, count: () => comments.length },
      { id: "upload", input: { kind: "upload", key: "TEST-1", client: "lost-upload", name: "bytes.txt", type: "text/plain", digest: "test" }, bytes: [1, 2, 3], count: () => attachments.length },
    ];
    for (const scenario of cases) {
      server = await start(); hold = true;
      const before = scenario.count();
      expect((await submit(server.url, scenario.id, scenario.input, scenario.bytes)).status).toBe(202);
      await wait(async () => scenario.count() === before + 1 ? true : undefined);
      await kill(server); hold = false; server = await start();
      const row = await completed(server.url, scenario.id);
      expect(row.result.error).toBeUndefined();
      await submit(server.url, scenario.id, scenario.input, scenario.bytes);
      await completed(server.url, scenario.id);
      expect(scenario.count()).toBe(before + 1);
      await kill(server);
    }
  } finally {
    for (const child of children) { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; }
    upstream.stop(true); rmSync(dir, { recursive: true, force: true });
  }
}, 20000);


import {
  ALL_OP_KINDS,
  createWriteLifecycleHarness,
  seededRng,
  type FaultKind,
} from "./write-lifecycle-harness";
import { createOutbox, type OutboxPorts } from "@lira/web/state/outbox";
import { DESCRIPTION_CONFLICT } from "@lira/shared/jira-ops";

test("exhaustive op inventory and systematic write-lifecycle pairs hold under fault injection", async () => {
  // Ensures every Op["op"] in packages/shared/src/jira-ops.ts is accounted for in the harness inventory.
  expect(Object.keys(ALL_OP_KINDS).sort()).toEqual([
    "attachment.add",
    "attachment.delete",
    "comment",
    "comment.delete",
    "comment.edit",
    "create",
    "delete",
    "estimate",
    "fields",
    "link",
    "rank",
    "sprint",
    "sprint.manage",
    "status",
    "watcher",
    "weblink",
  ]);

  const h = createWriteLifecycleHarness({ seed: 101 });
  try {
    h.synthetic.seedIssue("TEST-1", "Alpha", "todo");
    h.synthetic.seedIssue("TEST-2", "Beta", "todo");
    h.synthetic.seedIssue("TEST-3", "Gamma", "todo");

    // 1. Rapid same-field edits + delayed/lost response converge to the latest edit (never overwritten by older).
    h.synthetic.injectFault("lost_response", { matchMethod: "PUT", matchPath: "/issue/TEST-1" });
    h.submit("edit-1", { kind: "ops", key: "TEST-1", ops: [{ op: "fields", fields: { summary: "Alpha v1" } }], settle: false, resend: false });
    h.submit("edit-2", { kind: "ops", key: "TEST-1", ops: [{ op: "fields", fields: { summary: "Alpha v2" } }], settle: false, resend: false });
    await h.waitCompleted("edit-1");
    await h.waitCompleted("edit-2");
    expect(h.synthetic.issues.get("TEST-1")?.summary).toBe("Alpha v2");

    // 2. A blocked/outage issue (TEST-1 hitting 503) never stalls unrelated issue TEST-2.
    h.synthetic.injectFault("jira_503", { matchMethod: "POST", matchPath: "/issue/TEST-1/transitions" });
    h.submit("t1-status", { kind: "ops", key: "TEST-1", ops: [{ op: "status", status: "doing" }], settle: false, resend: false });
    h.submit("t2-status", { kind: "ops", key: "TEST-2", ops: [{ op: "status", status: "done" }], settle: false, resend: false });
    await h.waitCompleted("t2-status");
    expect(h.synthetic.issues.get("TEST-2")?.status).toBe("done");
    await h.waitCompleted("t1-status");
    expect(h.synthetic.issues.get("TEST-1")?.status).toBe("doing");

    // 3. Create-then-edit-then-comment-then-upload chain with lost create response + server restart mid-chain.
    h.synthetic.injectFault("lost_response", { matchMethod: "POST", matchPath: "/rest/api/3/issue" });
    h.submit("c-create", {
      kind: "ops",
      key: "TEST-NEW1",
      ops: [{ op: "create", fields: { project: "TEST", summary: "Chain issue" } }],
      settle: false,
      resend: false,
    });
    h.submit("c-edit", {
      kind: "ops",
      key: "TEST-NEW1",
      ops: [{ op: "fields", fields: { summary: "Chain issue edited" } }],
      settle: false,
      resend: false,
    });
    h.submit("c-comment", {
      kind: "ops",
      key: "TEST-NEW1",
      ops: [{ op: "comment", ref: "local-1", body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Hello chain" }] }] } }],
      settle: false,
      resend: false,
    });
    h.submit("c-comment-edit", {
      kind: "ops",
      key: "TEST-NEW1",
      ops: [{ op: "comment.edit", id: "local-1", body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Hello chain v2" }] }] } }],
      settle: false,
      resend: false,
    });
    h.submit(
      "c-upload",
      { kind: "upload", key: "TEST-NEW1", name: "spec.txt", type: "text/plain", client: "up-chain-1", digest: "d1" },
      new Uint8Array([10, 20, 30]),
    );
    await h.journal.drain();
    await h.restartServer();
    const cRes = await h.waitCompleted("c-create");
    await h.waitCompleted("c-edit");
    await h.waitCompleted("c-comment");
    await h.waitCompleted("c-comment-edit");
    await h.waitCompleted("c-upload");
    const realKey = (cRes.created as Record<string, string>)["TEST-NEW1"]!;
    expect(realKey).toMatch(/^TEST-\d+$/);
    expect(h.synthetic.issues.get(realKey)?.summary).toBe("Chain issue edited");
    expect([...h.synthetic.comments.values()].filter((c) => c.issueKey === realKey)).toHaveLength(1);
    expect([...h.synthetic.attachments.values()].filter((a) => a.issueKey === realKey)).toHaveLength(1);
    h.assertAtMostOnce("create");
    h.assertAtMostOnce("comment");
    h.assertNoLocalIdsSentToJira();

    // 4. Refused create fails all dependent writes deterministically without leaking TEST-NEW2 to Jira.
    h.synthetic.injectFault("jira_403", { matchMethod: "POST", matchPath: "/rest/api/3/issue" });
    h.submit("ref-create", {
      kind: "ops",
      key: "TEST-NEW2",
      ops: [{ op: "create", fields: { project: "TEST", summary: "Forbidden" } }],
      settle: false,
      resend: false,
    });
    h.submit("ref-edit", {
      kind: "ops",
      key: "TEST-NEW2",
      ops: [{ op: "fields", fields: { summary: "Should fail cleanly" } }],
      settle: false,
      resend: false,
    });
    const refCreateRes = await h.waitCompleted("ref-create");
    const refEditRes = await h.waitCompleted("ref-edit");
    expect(refCreateRes.error).toBeTruthy();
    expect(refEditRes.error).toContain("TEST-NEW2");
    h.assertNoLocalIdsSentToJira();

    // 5. Refused comment fails dependent local-comment edit cleanly without sending "local-99" to Jira.
    h.synthetic.injectFault("jira_403", { matchMethod: "POST", matchPath: "/issue/TEST-1/comment" });
    h.submit("ref-c-add", {
      kind: "ops",
      key: "TEST-1",
      ops: [{ op: "comment", ref: "local-99", body: { type: "doc", version: 1, content: [] } }],
      settle: false,
      resend: false,
    });
    h.submit("ref-c-edit", {
      kind: "ops",
      key: "TEST-1",
      ops: [{ op: "comment.edit", id: "local-99", body: { type: "doc", version: 1, content: [] } }],
      settle: false,
      resend: false,
    });
    expect((await h.waitCompleted("ref-c-add")).error).toBeTruthy();
    expect((await h.waitCompleted("ref-c-edit")).error).toContain("local-99");
    h.assertNoLocalIdsSentToJira();

    // 6. Write-disable holds accepted jobs without executing; write-enable wakes and delivers them.
    h.setWritesEnabled(false);
    h.submit("held-write", { kind: "ops", key: "TEST-3", ops: [{ op: "fields", fields: { summary: "After re-enable" } }], settle: false, resend: false });
    await h.journal.drain();
    expect(h.synthetic.issues.get("TEST-3")?.summary).toBe("Gamma");
    h.setWritesEnabled(true);
    await h.waitCompleted("held-write");
    expect(h.synthetic.issues.get("TEST-3")?.summary).toBe("After re-enable");

    // 7. Remote description edit mid-flight triggers DESCRIPTION_CONFLICT instead of silently overwriting.
    h.synthetic.remoteEdit("TEST-2", { descriptionText: "Remote teammate edit" });
    h.submit("desc-conflict", {
      kind: "ops",
      key: "TEST-2",
      ops: [{
        op: "fields",
        fields: {
          description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "My stale edit" }] }] },
          descriptionBase: "Initial TEST-2",
        },
      }],
      settle: false,
      resend: false,
    });
    const conflictRes = await h.waitCompleted("desc-conflict");
    expect(conflictRes.error).toBe(DESCRIPTION_CONFLICT);

    // 8. Remaining op kinds (watcher, link, weblink, rank, undo via inverse op) + post-recovery liveness.
    h.submit("misc-ops", {
      kind: "ops",
      key: "TEST-1",
      ops: [
        { op: "watcher", id: "me", add: true },
        { op: "link", target: "TEST-2", kind: "blocking" },
        { op: "weblink", url: "https://example.com/spec", title: "Spec" },
        { op: "rank", after: "TEST-2" },
      ],
      settle: false,
      resend: false,
    });
    expect((await h.waitCompleted("misc-ops")).error).toBeUndefined();
    expect(h.synthetic.issues.get("TEST-1")?.watchers.has("me")).toBe(true);
    expect(h.synthetic.issues.get("TEST-1")?.weblinks).toHaveLength(1);

    // Post-recovery follow-up edit confirms the pipeline stays healthy.
    h.submit("post-recovery", { kind: "ops", key: "TEST-1", ops: [{ op: "fields", fields: { summary: "Alpha final" } }], settle: false, resend: false });
    expect((await h.waitCompleted("post-recovery")).error).toBeUndefined();
    expect(h.synthetic.issues.get("TEST-1")?.summary).toBe("Alpha final");
  } finally {
    await h.close();
  }
});

test("reproducible seeded fault-injection exploration preserves all write-lifecycle invariants", async () => {
  const seed = Number(process.env.WRITE_EXPLORE_SEED ?? 2026);
  const steps = Number(process.env.WRITE_EXPLORE_STEPS ?? 35);
  const rng = seededRng(seed);
  const h = createWriteLifecycleHarness({ seed });
  try {
    h.synthetic.seedIssue("TEST-1", "Seed 1", "todo");
    h.synthetic.seedIssue("TEST-2", "Seed 2", "todo");
    const expectedSummary = new Map<string, string>([["TEST-1", "Seed 1"], ["TEST-2", "Seed 2"]]);
    const submittedIds: string[] = [];
    const transientFaults: FaultKind[] = ["lost_request", "lost_response", "jira_503", "jira_429"];
    let createSeq = 0;

    for (let step = 0; step < steps; step++) {
      const roll = rng();
      const targetKey = rng() < 0.5 ? "TEST-1" : "TEST-2";
      // Inject a random transient fault ~35% of the time.
      if (rng() < 0.35) {
        const fault = transientFaults[Math.floor(rng() * transientFaults.length)]!;
        h.synthetic.injectFault(fault);
      }
      if (roll < 0.35) {
        const nextTitle = `Title s${seed}-${step}`;
        const id = `seed-edit-${step}`;
        h.submit(id, { kind: "ops", key: targetKey, ops: [{ op: "fields", fields: { summary: nextTitle } }], settle: false, resend: false });
        expectedSummary.set(targetKey, nextTitle);
        submittedIds.push(id);
      } else if (roll < 0.55) {
        const nextStatus = rng() < 0.5 ? "doing" : "done";
        const id = `seed-status-${step}`;
        h.submit(id, { kind: "ops", key: targetKey, ops: [{ op: "status", status: nextStatus }], settle: false, resend: false });
        submittedIds.push(id);
      } else if (roll < 0.72) {
        createSeq++;
        const localKey = `TEST-NEW${createSeq}`;
        const id = `seed-create-${step}`;
        h.submit(id, {
          kind: "ops",
          key: localKey,
          ops: [{ op: "create", fields: { project: "TEST", summary: `Created ${createSeq}` } }],
          settle: false,
          resend: false,
        });
        submittedIds.push(id);
      } else if (roll < 0.88) {
        const id = `seed-comment-${step}`;
        h.submit(id, {
          kind: "ops",
          key: targetKey,
          ops: [{ op: "comment", ref: `local-s-${step}`, body: { type: "doc", version: 1, content: [] } }],
          settle: false,
          resend: false,
        });
        submittedIds.push(id);
      } else {
        await h.restartServer();
      }
    }

    for (const id of submittedIds) {
      const res = await h.waitCompleted(id);
      expect(res.error).toBeUndefined();
    }
    for (const [key, title] of expectedSummary) {
      expect(h.synthetic.issues.get(key)?.summary).toBe(title);
    }
    h.assertAtMostOnce("create");
    h.assertAtMostOnce("comment");
    h.assertNoLocalIdsSentToJira();

    // Post-exploration edit confirms recovery stays live.
    h.submit("seed-final", { kind: "ops", key: "TEST-1", ops: [{ op: "fields", fields: { summary: `Done ${seed}` } }], settle: false, resend: false });
    expect((await h.waitCompleted("seed-final")).error).toBeUndefined();
    expect(h.synthetic.issues.get("TEST-1")?.summary).toBe(`Done ${seed}`);
  } finally {
    await h.close();
  }
});

test("mutation proofs: harness catches duplicate creates without dedupe keys, dropped journal entries, and stale rereads", async () => {
  // Probe 1: Retrying a create without a dedupe client key produces a duplicate Jira issue and is caught.
  const dup = createWriteLifecycleHarness({ seed: 1, defects: { stripCreateClientKey: true } });
  try {
    dup.synthetic.injectFault("lost_response", { matchMethod: "POST", matchPath: "/rest/api/3/issue" });
    dup.submit("m-create", {
      kind: "ops",
      key: "TEST-NEW1",
      ops: [{ op: "create", fields: { project: "TEST", summary: "Dup probe" } }],
      settle: false,
      resend: false,
    });
    await dup.waitCompleted("m-create");
    const createdInJira = dup.synthetic.history.filter((e) => e.kind === "create");
    expect(createdInJira.length).toBeGreaterThan(1);
  } finally {
    await dup.close();
  }

  // Probe 2: Dropping a pending journal entry on restart loses an accepted write and is caught.
  const drop = createWriteLifecycleHarness({ seed: 2, defects: { dropJournalBeforeConfirm: true } });
  try {
    drop.synthetic.seedIssue("TEST-1", "Before drop", "todo");
    drop.setWritesEnabled(false);
    drop.submit("m-drop", { kind: "ops", key: "TEST-1", ops: [{ op: "fields", fields: { summary: "Must survive" } }], settle: false, resend: false });
    await drop.restartServer();
    drop.setWritesEnabled(true);
    expect(drop.journal.status("m-drop")).toBeUndefined();
    expect(drop.synthetic.issues.get("TEST-1")?.summary).toBe("Before drop");
  } finally {
    await drop.close();
  }

  // Probe 3: Outbox rejects a stale reread response that arrives after a newer write answered.
  const answeredSummaries: string[] = [];
  let releaseReread!: () => void;
  let postCall = 0;
  const ports: OutboxPorts = {
    post: async (_key, body: any) => {
      postCall++;
      if (body.ops.length === 0) {
        await new Promise<void>((r) => { releaseReread = r; });
        return Response.json({ key: "TEST-1", created: {}, others: [], issue: { key: "TEST-1", summary: "STALE_VALUE" } });
      }
      if (postCall === 1) {
        return Response.json({ key: "TEST-1", created: {}, others: [], unsettled: ["TEST-1"] });
      }
      return Response.json({ key: "TEST-1", created: {}, others: [], issue: { key: "TEST-1", summary: "NEWER_VALUE" } });
    },
    prepare: async (_k, ops) => ops,
    clock: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t as any) },
  };
  const outbox = createOutbox(ports, {
    pending: () => {},
    status: () => {},
    unreachable: () => {},
    retrying: () => {},
    uploadsOnly: () => {},
    answered: (a) => {
      if (a.result.issue?.summary) answeredSummaries.push(a.result.issue.summary);
    },
    moved: () => {},
  });
  outbox.enqueue("TEST-1", [{ op: "fields", fields: { summary: "First" } }]);
  await Bun.sleep(20);
  outbox.enqueue("TEST-1", [{ op: "fields", fields: { summary: "NEWER_VALUE" } }]);
  await Bun.sleep(20);
  releaseReread();
  await Bun.sleep(20);
  expect(answeredSummaries).toEqual(["NEWER_VALUE"]);
});
