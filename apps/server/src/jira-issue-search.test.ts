import { expect, test } from "bun:test";
import { parseIssueSearch, type IssueSearchQuery } from "@lira/shared/issue-search-query";
import { searchJql } from "./jira-issue-search";

const query = (patch: Partial<IssueSearchQuery>): IssueSearchQuery => ({ q: "", filters: [], ordering: "relevance", ...patch });
const build = (patch: Partial<IssueSearchQuery>) => searchJql(query(patch), new Map([["1", "101"]]), []);

test("Jira receives key and phrase matches, with filters joined by AND", () => {
  expect(build({ q: "ab12" })).toBe('(key = "AB-12" OR (text ~ "\\"ab12\\""))');
  expect(build({
    q: '"release plan"',
    ordering: "createdAt",
    filters: [
      { field: "board", values: ["1"] },
      { field: "assignee", op: "isNot", values: ["id:42"] },
      { field: "epic", values: ["TEST-1"] },
      { field: "type", values: ["Bug", "Task"] },
    ],
  })).toBe([
    'text ~ "\\"release plan\\""',
    'filter IN ("101")',
    '(assignee NOT IN ("id:42") OR assignee IS EMPTY)',
    '(key IN ("TEST-1") OR parent IN ("TEST-1") OR parentEpic IN ("TEST-1"))',
    'issuetype IN ("Bug", "Task") ORDER BY created DESC',
  ].join(" AND "));
});

test("user text and filter values stay inside quoted JQL literals", () => {
  const q = '"release \\ checklist"';
  const label = 'Room "A" \\ East';
  const jql = build({ q, filters: [{ field: "labels", values: [label] }] });
  const quoted = /"(?:[^"\\]|\\.)*"/g;
  const literals = [...jql!.matchAll(quoted)].map(([value]) => JSON.parse(value));
  expect(literals.map((value, index) => index === 0 ? JSON.parse(value) : value)).toEqual(["release \\ checklist", label]);
});

test("empty and unknown positive scopes never produce an unbounded Jira search", () => {
  expect(build({})).toBeUndefined();
  expect(build({ q: "release", filters: [{ field: "board", values: ["99"] }] })).toBeUndefined();
  expect(searchJql(query({ q: "@unknown" }), new Map(), [[]])).toBeUndefined();
  expect(parseIssueSearch(new URLSearchParams({ filters: '[{"field":"type","values":["Bug"],"op":"maybe"}]' }))).toBeNull();
});
