import { card, expect, openBoard, RESEND, runId, test } from "./app";

test("a teammate's rename in Jira shows on the open board without a reload", { tag: "@sandbox" }, async ({ page, jira }) => {
  const was = await jira.subject(5);
  const row = await openBoard(page, was.key, was.summary, was.status.name);
  const renamed = `${was.summary} (teammate ${runId()})`;

  await jira.renameInJira(was.key, renamed);

  await expect(card(page, was.key, renamed, was.status.name)).toBeVisible(RESEND);
  await expect(row).toHaveCount(0);
});
