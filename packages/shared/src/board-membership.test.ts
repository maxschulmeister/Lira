import { describe, expect, test } from "bun:test";
import type { Issue } from "./issue-model";
import { issuesForBoard, updateIssueMap } from "./board-membership";

const issue = (key: string, boards: number[], summary = key): Issue =>
  ({ key, boards, summary, status: "1", updated: "2026-01-01T00:00:00.000Z" }) as Issue;

function workspace() {
  const issues = new Map<string, Issue>();
  for (const i of [
    issue("A-1", [1]),
    issue("A-2", [1]),
    issue("B-1", [2]),
    issue("B-2", [2]),
    issue("S-1", [1, 2]),
    issue("C-1", [3]),
  ])
    issues.set(i.key, i);
  // Partition once, as a rendered board would.
  issuesForBoard(issues, 1);
  return issues;
}

const keys = (list: Issue[]) => list.map((i) => i.key);

describe("updateIssueMap", () => {
  test("an edit on one board leaves every other board's array identical", () => {
    const prev = workspace();
    const board2 = issuesForBoard(prev, 2),
      board3 = issuesForBoard(prev, 3);
    const edited = { ...prev.get("A-1")!, summary: "edited" };
    const next = updateIssueMap(prev, [["A-1", edited]]);

    expect(next).not.toBe(prev);
    expect(prev.get("A-1")!.summary).toBe("A-1");
    expect(next.get("A-1")).toBe(edited);
    expect(issuesForBoard(next, 2)).toBe(board2);
    expect(issuesForBoard(next, 3)).toBe(board3);
    const board1 = issuesForBoard(next, 1);
    expect(board1).not.toBe(issuesForBoard(prev, 1));
    expect(keys(board1)).toEqual(["A-1", "A-2", "S-1"]);
    expect(board1[0]).toBe(edited);
  });

  test("an issue on two boards updates both and keeps its place", () => {
    const prev = workspace();
    const board3 = issuesForBoard(prev, 3);
    const edited = { ...prev.get("S-1")!, summary: "shared" };
    const next = updateIssueMap(prev, [["S-1", edited]]);
    expect(issuesForBoard(next, 1)[2]).toBe(edited);
    expect(issuesForBoard(next, 2)[2]).toBe(edited);
    expect(issuesForBoard(next, 3)).toBe(board3);
  });

  test("moving between boards, adding and deleting issues match a fresh partition", () => {
    const prev = workspace();
    const board3 = issuesForBoard(prev, 3);
    const moved = { ...prev.get("A-2")!, boards: [2] },
      added = issue("A-9", [1]),
      fresh = issue("D-1", [4]);
    const next = updateIssueMap(prev, [["A-2", moved], ["A-9", added], ["D-1", fresh]], ["B-1"]);

    expect(keys(issuesForBoard(next, 1))).toEqual(["A-1", "S-1", "A-9"]);
    expect(keys(issuesForBoard(next, 2))).toEqual(["B-2", "S-1", "A-2"]);
    expect(issuesForBoard(next, 3)).toBe(board3);
    expect(keys(issuesForBoard(next, 4))).toEqual(["D-1"]);
    expect(next.has("B-1")).toBe(false);

    // The same Map partitioned from scratch holds the same issues per board.
    const rebuilt = new Map(next);
    for (const board of [1, 2, 3, 4])
      expect(new Set(issuesForBoard(next, board))).toEqual(new Set(issuesForBoard(rebuilt, board)));
  });

  test("a board's last issue leaving empties it", () => {
    const prev = workspace();
    const next = updateIssueMap(prev, [], ["C-1"]);
    expect(issuesForBoard(next, 3)).toEqual([]);
  });

  test("before any partition, it only builds the new Map", () => {
    const prev = new Map([["A-1", issue("A-1", [1])]]);
    const next = updateIssueMap(prev, [["A-2", issue("A-2", [1])]]);
    expect(keys(issuesForBoard(next, 1))).toEqual(["A-1", "A-2"]);
    expect(prev.size).toBe(1);
  });
});
