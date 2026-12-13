import { expect, test } from "bun:test";
import type { Issue } from "@lira/shared/issue-model";
import { copyEntries } from "./issue-menu";

const issue = (extra: Partial<Issue> = {}): Issue => ({
  key: "KAN-1",
  summary: "A card",
  boards: [1],
  status: "To do",
  assignee: null,
  labels: [],
  comments: 0,
  updated: "2026-12-01T00:00:00.000Z",
  resolved: null,
  ...extra,
});

// Live Linear 2026-12-11: its Copy submenu rows read ID, URL, Title, Title as link, Issue as Markdown, Everything as
// Markdown, …: the parent already says "Copy", so the rows don't repeat it.
test("the Copy submenu's rows don't repeat 'Copy'", () => {
  const names = copyEntries(issue()).map((entry) => entry.name);
  expect(names.slice(0, 6)).toEqual([
    "ID",
    "URL",
    "Title",
    "Title as link",
    "Issue as Markdown",
    "Everything as Markdown",
  ]);
  // ⌥ still spells Linear's contextual names, which do say Copy.
  expect(copyEntries(issue())[0]!.altName).toBe("Copy ID as link");
});
