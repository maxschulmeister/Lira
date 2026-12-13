import { expect, test } from "./app";
import type { InboxContext } from "@lira/shared/inbox-context";

const inboxLink = (page: import("@playwright/test").Page) =>
  page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: /^Inbox/ });

test("rich inbox content renders Confluence section diffs, inline Q&A sweep, AI runs, and Jira milestone banners", async ({ page, app }) => {
  const contexts: Record<string, InboxContext> = {
    "ari:cloud:confluence:fixture:page/9001": {
      kind: "confluence",
      available: true,
      pageId: "9001",
      latestVersion: 20,
      openInlineCount: 3,
      mentionsMe: true,
      summaryLine: "Edited 2 sections (Requirements, Implementation Approach)",
      stateBadge: { label: "v18→v20 · 2 edits", tone: "ok" },
      editDiff: {
        fromVersion: 18,
        toVersion: 20,
        latestVersion: 20,
        editsCombined: 2,
        windowMinutes: 4,
        editedSince: 0,
        changeKind: "content",
        totalHunks: 2,
        attachmentsChanged: [],
        summaryLine: "Edited 2 sections (Requirements, Implementation Approach)",
        sections: [
          {
            section: "Requirements",
            added: 1,
            removed: 0,
            modified: 0,
            hunks: [
              {
                kind: "added",
                nodeKind: "listItem",
                section: "Requirements",
                after: "• R8. Every preview iframe loads only an http or https src.",
              },
            ],
          },
          {
            section: "Implementation Approach",
            added: 0,
            removed: 0,
            modified: 1,
            hunks: [
              {
                kind: "modified",
                nodeKind: "tableRow",
                section: "Implementation Approach",
                rowKey: "live-preview-sdk",
                cells: [
                  { column: "Repo", before: "live-preview-sdk", after: "live-preview-sdk", changed: false },
                  { column: "Status", before: "[NOT YET]", after: "[IN REVIEW] #693", changed: true },
                ],
              },
            ],
          },
        ],
      },
      inlineThreads: [
        {
          id: "ic-1",
          selection: "Does a GitHub Packages copy exist?",
          resolutionStatus: "open",
          author: "Alex",
          body: "Yes, releasing latest from main. cc @You",
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          mentionsMe: true,
          mentionsOthers: [],
          replies: [],
        },
        {
          id: "ic-2",
          selection: "Who owns the Heap projects?",
          resolutionStatus: "open",
          author: "Alex",
          body: "DevOps owns these.",
          createdAt: new Date(Date.now() - 120_000).toISOString(),
          mentionsMe: false,
          mentionsOthers: ["Sam"],
          replies: [],
        },
        {
          id: "ic-3",
          selection: "Sanity stack names per env?",
          resolutionStatus: "open",
          author: "Alex",
          body: "Configured in CI.",
          createdAt: new Date(Date.now() - 180_000).toISOString(),
          mentionsMe: false,
          mentionsOthers: [],
          replies: [],
        },
      ],
      footerThreads: [],
      aiRuns: [
        {
          id: "ai-1",
          agentName: "Architect Agent",
          runBy: "Alex",
          startedAt: new Date(Date.now() - 300_000).toISOString(),
          finishedAt: new Date(Date.now() - 60_000).toISOString(),
          durationSeconds: 240,
          status: "done",
          summary: "Created epic FIX-900 with FIX-901",
          jiraKeys: ["FIX-900", "FIX-901"],
          foldedCommentIds: ["c-working"],
        },
      ],
      foldedCommentIds: ["c-working"],
    },
    "ari:cloud:jira:fixture:issue/1": {
      kind: "jira",
      key: "TEST-1",
      currentStatus: "Ready to Deploy",
      currentStatusCategory: "done",
      settled: true,
      prs: [{ number: "#3038", status: "merged" }],
      netStatusDelta: { from: "In Progress", to: "Ready to Deploy" },
      fieldDiffs: [
        { field: "Labels", before: "agent-working", after: "+agent-working → -agent-working (net 0)", actor: "Bot", at: new Date().toISOString(), netZero: true },
      ],
      attachmentsAdded: 2,
      addedChildren: ["TEST-99"],
      milestone: {
        actor: "Sam",
        at: new Date().toISOString(),
        fromStatus: "In Progress",
        toStatus: "Ready to Deploy",
        comment: "Fixed in PR #3038 and verified locally.",
        attachmentsAdded: 2,
        addedLinks: ["TEST-99"],
        mergedCount: 3,
      },
      summaryLine: "Status updated by Sam · +2 files",
      stateBadge: { label: "Ready to Deploy · PR merged", tone: "ok" },
      actionHint: "Settled — no action needed.",
      suppressedNoteIds: [],
      commentDeleted: false,
    },
  };

  await page.route("**/api/inbox", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const json = (await res.json()) as { items?: any[] };
    if (Array.isArray(json.items)) {
      json.items = json.items.map((it) =>
        it.id === "ari:cloud:confluence:fixture:page/9001"
          ? {
              ...it,
              enrichment: {
                summaryLine: "Alex edited Requirements and Implementation Approach",
                mentionsMe: true,
              },
            }
          : it,
      );
    }
    await route.fulfill({ response: res, body: JSON.stringify(json) });
  });

  await page.route("**/api/inbox/context", async (route) => {
    const body = route.request().postDataJSON() as { item?: { id?: string } } | null;
    const hit = body?.item?.id ? contexts[body.item.id] : undefined;
    if (hit) await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(hit) });
    else await route.fulfill({ status: 204 });
  });

  await app.seed({ inboxPage: 3 });
  await inboxLink(page).click();

  // 1. Left row arrives pre-enriched (server-seeded) with clean monochrome subtitle + accent "cc you" and zero pills
  const confRow = page.getByRole("region", { name: "Inbox" }).getByRole("link", { name: /Made-up design notes/ });
  await expect(confRow).toContainText("Alex edited Requirements and Implementation Approach");
  await expect(confRow).toContainText("· cc you");
  const textBeforeClick = await confRow.innerText();

  // 2. Selecting the Confluence page renders the rich right pane left-aligned WITHOUT mutating the left-sidebar row
  await confRow.click();
  const confPane = page.locator("[data-inbox-notification-pane]");
  await expect(confPane).toBeVisible();
  await expect(page.locator("[data-inbox-confluence-diff]")).toContainText("§ Requirements");
  await expect(page.locator("[data-inbox-confluence-diff]")).toContainText("R8. Every preview iframe loads only an http or https src.");
  await expect(page.locator("[data-inbox-confluence-diff]")).toContainText("[IN REVIEW] #693");
  await expect(page.locator("[data-inbox-inline-sweep]")).toContainText("3 open inline comments");
  await expect(page.locator("[data-inbox-inline-sweep]")).toContainText("Mentions you");
  await expect(page.locator("[data-inbox-ai-runs]")).toContainText("FIX-900");
  expect(await confRow.innerText()).toBe(textBeforeClick);
  const inboxBox = (await page.getByRole("region", { name: "Inbox" }).boundingBox())!;
  const confBox = (await confPane.boundingBox())!;
  // Left-aligned inside the right pane (no mx-auto centering gap).
  expect(confBox.x - (inboxBox.x + inboxBox.width)).toBeLessThan(20);

  // 3. Selecting a mirrored Jira issue opens the clean Linear-style Issue view with no custom banner above the title
  await page.getByRole("region", { name: "Inbox" }).getByRole("link", { name: /TEST-1 / }).click();
  await expect(page.getByRole("textbox", { name: "Issue title" })).toHaveValue("Rich browser fixture");
  await expect(page.locator("[data-inbox-jira-context]")).toHaveCount(0);
});
