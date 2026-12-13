import { describe, expect, test } from "bun:test";
import { createInboxContextService } from "./inbox-context";
import type { InboxItem } from "@lira/shared/inbox-model";

const adf = (text: string) => ({
  type: "doc",
  version: 1,
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

/** Jira's detail read for TEST-1: the user's comment, then the reply whose parent is that comment. */
const detail = JSON.stringify({
  fields: {
    status: { name: "To Do", statusCategory: { key: "new" } },
    comment: {
      total: 2,
      comments: [
        { id: "10100", author: { accountId: "me", displayName: "Me" }, created: "2026-12-10T10:00:00Z", body: adf("Can you check this?") },
        { id: "10101", author: { accountId: "sam", displayName: "Sam" }, created: "2026-12-10T11:00:00Z", body: adf("On it now") },
      ],
    },
  },
});

const item = (overrides: Partial<InboxItem> = {}): InboxItem =>
  ({
    id: "ari:cloud:jira:fixture:issue/1",
    head: "n1",
    key: "TEST-1",
    title: "Browser fixture",
    url: "https://example.atlassian.net/browse/TEST-1",
    issueType: "Task",
    time: "2026-12-10T11:00:00Z",
    category: "direct",
    count: 1,
    others: [],
    actor: { name: "Sam" },
    kind: "comment",
    message: "Sam commented on a task",
    preview: "On it now",
    status: "To Do",
    link: "https://example.atlassian.net/browse/TEST-1?focusedCommentId=10101#comment-10101",
    commentId: "10101",
    unread: true,
    ...overrides,
  }) as InboxItem;

function service(comment: unknown, store?: { put: (id: string, head: string, row: unknown) => void }) {
  const reads: string[] = [];
  return {
    reads,
    context: createInboxContextService({
      read: async <T,>(path: string) => {
        reads.push(path);
        return comment as T;
      },
      clientInfo: async () => ({ user: { id: "me", name: "Me" } }),
      store: store as never,
      issueDetail: async () => detail,
      issueHistory: async () => JSON.stringify([]),
      issuePullRequests: async () => [],
    }),
  };
}

describe("inbox context", () => {
  test("reads the one comment a notification is about to learn it answers the user's comment", async () => {
    const { context, reads } = service({ id: "10101", parentId: 10100 });
    const ctx = await context.resolve(item(), [], undefined, false);
    expect(reads).toEqual(["/rest/api/3/issue/TEST-1/comment/10101"]);
    expect(ctx).toMatchObject({ kind: "jira", reply: { actor: "Sam", author: "Me", toYou: true, comment: "Can you check this?" } });
  });

  test("seeds the row with the reply, so the row reads 'replied' before any read", async () => {
    const seeded: Record<string, unknown> = {};
    const { context } = service({ id: "10101", parentId: 10100 }, { put: (id, head, row) => void (seeded[`${id}/${head}`] = row) });
    await context.resolve(item(), [], undefined, false);
    expect(seeded["ari:cloud:jira:fixture:issue/1/n1"]).toMatchObject({ reply: { toYou: true, author: "Me" } });
  });

  test("a comment that answers nothing seeds no reply", async () => {
    const { context } = service({ id: "10101" });
    const ctx = await context.resolve(item(), [], undefined, false);
    expect(ctx).toMatchObject({ kind: "jira" });
    expect((ctx as { reply?: unknown }).reply).toBeUndefined();
  });
});
