import { expect, test } from "bun:test";
import { documentDigest, descriptionBaseText, mediaIdSwapOnly, type AdfDocument } from "@lira/shared/document";
import { DESCRIPTION_CONFLICT, opsFor } from "@lira/shared/jira-ops";
import { descriptionSession } from "@lira/web/features/issue/description-session";
import { createWriteLifecycleHarness } from "./write-lifecycle-harness";

test("descriptionSession and server conflict detection catch formatting-only and media-only remote changes", async () => {
  const baseDoc: AdfDocument = {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
  };
  const remoteFormatted: AdfDocument = {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world", marks: [{ type: "strong" }] }] }],
  };
  const remoteMedia: AdfDocument = {
    type: "doc",
    version: 1,
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello world" }] },
      { type: "mediaSingle", attrs: { layout: "center" }, content: [{ type: "media", attrs: { id: "m-remote", type: "file", collection: "" } }] },
    ],
  };
  const localDraftFormatted: AdfDocument = {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world", marks: [{ type: "em" }] }] }],
  };

  // 1. Client descriptionSession detects formatting-only remote change while dirty.
  const store = new Map<string, string>();
  let written: AdfDocument | undefined;
  const session = descriptionSession(
    { key: "TEST-1", namespace: "ns", stored: JSON.stringify(baseDoc) },
    {
      storage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => void store.set(k, v),
        removeItem: (k) => void store.delete(k),
      },
      read: () => remoteFormatted,
      refused: () => false,
      write: (_k, doc) => { written = doc; },
      discard: () => {},
      persist: async () => {},
      currentKey: (k) => k,
    },
  );
  session.edit(localDraftFormatted);
  session.observe(JSON.stringify(remoteFormatted), true);
  expect(session.getSnapshot().conflict).toBe(true);
  // While conflicted, flush must NOT overwrite remoteFormatted.
  session.flush();
  expect(written).toBeUndefined();

  // 2. Client recover() preserves a formatting-only draft after reload instead of discarding it.
  const store2 = new Map<string, string>();
  store2.set("lira:description-draft:ns:TEST-2", JSON.stringify({ doc: localDraftFormatted, base: JSON.stringify(baseDoc) }));
  let recoveredDoc: AdfDocument | undefined;
  const session2 = descriptionSession(
    { key: "TEST-2", namespace: "ns", stored: "" },
    {
      storage: {
        getItem: (k) => store2.get(k) ?? null,
        setItem: (k, v) => void store2.set(k, v),
        removeItem: (k) => void store2.delete(k),
      },
      read: () => baseDoc,
      refused: () => false,
      write: (_k, doc) => { recoveredDoc = doc; },
      discard: () => {},
      persist: async () => {},
      currentKey: (k) => k,
    },
  );
  session2.recover(JSON.stringify(baseDoc));
  expect(recoveredDoc).toEqual(localDraftFormatted);

  // 3. mediaIdSwapOnly ignores local -> Jira attachment ID swap without triggering false conflicts.
  const localMediaDoc: AdfDocument = {
    type: "doc",
    version: 1,
    content: [
      { type: "mediaSingle", attrs: { layout: "center" }, content: [{ type: "media", attrs: { id: "local-1", type: "file", collection: "local" } }] },
    ],
  };
  const jiraMediaDoc: AdfDocument = {
    type: "doc",
    version: 1,
    content: [
      { type: "mediaSingle", attrs: { layout: "center" }, content: [{ type: "media", attrs: { id: "uuid-99", type: "file", collection: "" } }] },
    ],
  };
  expect(mediaIdSwapOnly(localMediaDoc, jiraMediaDoc)).toBe(true);
  expect(mediaIdSwapOnly(baseDoc, remoteMedia)).toBe(false);

  // 4. Server jira-writes rejects formatting-only and media-only remote conflicts via descriptionBaseDigest.
  const h = createWriteLifecycleHarness({ seed: 7 });
  try {
    h.synthetic.seedIssue("TEST-1", "Doc conflict", "todo");
    h.synthetic.issues.get("TEST-1")!.description = remoteFormatted;
    const ops = opsFor(
      { issue: { key: "TEST-1", summary: "Doc conflict", status: "todo", labels: [], boards: [1], rank: "a", updated: "" } as any, full: { key: "TEST-1", fields: { description: baseDoc } } as any },
      { issue: { key: "TEST-1", summary: "Doc conflict", status: "todo", labels: [], boards: [1], rank: "a", updated: "" } as any, full: { key: "TEST-1", fields: { description: localDraftFormatted } } as any },
      new Map(),
    );
    h.submit("fmt-conflict", { kind: "ops", key: "TEST-1", ops, settle: false, resend: false });
    expect((await h.waitCompleted("fmt-conflict")).error).toBe(DESCRIPTION_CONFLICT);

    h.synthetic.issues.get("TEST-1")!.description = remoteMedia;
    h.submit("media-conflict", {
      kind: "ops",
      key: "TEST-1",
      ops: [{ op: "fields", fields: { description: localDraftFormatted, descriptionBase: "Hello world", descriptionBaseDigest: documentDigest(baseDoc) } }],
      settle: false,
      resend: false,
    });
    expect((await h.waitCompleted("media-conflict")).error).toBe(DESCRIPTION_CONFLICT);
  } finally {
    await h.close();
  }
});

test("a description Jira stored in its own form is not a conflict with our own write", async () => {
  // Jira rewrites a mention's display text and access level, and drops an empty text node: the copy of a burst Jira holds
  // is not byte-identical to the one the app sent. The next burst starts from the app's copy, so the base must be compared
  // in a form both sides agree on (qa-issue-3: the app refused its own follow-up burst and Jira kept the first one).
  const mention = (attrs: Record<string, unknown>) => ({
    type: "doc" as const, version: 1 as const, content: [{
      type: "paragraph",
      content: [
        { type: "text", text: "see " },
        { type: "mention", attrs },
      ],
    }],
  });
  const sent = mention({ id: "712020:24845b2c-b9e5-4864-854e-5003d0bd4f7d", text: "@Sairaj Chouhan" });
  const storedByJira = mention({ id: "712020:24845b2c-b9e5-4864-854e-5003d0bd4f7d", text: "@Sairaj Chouhan", accessLevel: "" });
  const tailed = {
    type: "doc" as const, version: 1 as const,
    content: [...sent.content, { type: "paragraph", content: [{ type: "text", text: "tailed" }] }],
  };
  const emptyNode = { type: "doc" as const, version: 1 as const, content: [{ type: "paragraph", content: [{ type: "text", text: "body" }, { type: "text", text: "" }] }] };
  const dropped = { type: "doc" as const, version: 1 as const, content: [{ type: "paragraph", content: [{ type: "text", text: "body" }] }] };
  const h = createWriteLifecycleHarness({ seed: 11 });
  const burst = async (name: string, jiraCopy: unknown, next: AdfDocument, base: unknown) => {
    h.synthetic.issues.get("TEST-3")!.description = jiraCopy;
    h.submit(name, {
      kind: "ops",
      key: "TEST-3",
      ops: [{ op: "fields", fields: { description: next, descriptionBase: descriptionBaseText(base), descriptionBaseDigest: documentDigest(base) } }],
      settle: false,
      resend: false,
    });
    expect((await h.waitCompleted(name)).error).toBeUndefined();
    expect(h.synthetic.issues.get("TEST-3")!.description).toEqual(next);
  };
  try {
    h.synthetic.seedIssue("TEST-3", "Mention doc", "todo");
    await burst("own-mention", storedByJira, tailed, sent);
    await burst("own-empty-text", dropped, dropped, emptyNode);
  } finally {
    await h.close();
  }
});
