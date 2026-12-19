import type { Board, Issue } from "./issue-model";

/**
 * Which boards an issue is on. In Jira an issue sits on every board whose filter holds it, so the mirror sends each issue with
 * all of them (server/issue-store.ts decides). Everything that asks "is this issue on that board" asks `onBoard`; everything
 * that needs one board for an issue (its statuses, where opening it goes) asks `boardFor`.
 */

/** Whether `board` holds the issue. */
export const onBoard = (issue: Pick<Issue, "boards">, board: number | undefined) =>
  board !== undefined && issue.boards.includes(board);

const listCache = new WeakMap<ReadonlyMap<string, Issue>, Issue[]>();
const boardBucketsCache = new WeakMap<ReadonlyMap<string, Issue>, Map<number, Issue[]>>();
const EMPTY_ISSUES: Issue[] = [];
/** The board each array `issuesForBoard` hands out holds, so a reader can skip asking every issue `onBoard`. */
const bucketBoards = new WeakMap<readonly Issue[], number>();

/** Whether `list` is exactly `board`'s issues as `issuesForBoard` partitioned them. */
export const isBoardBucket = (list: readonly Issue[], board: number) => bucketBoards.get(list) === board;

/** All issues as a single shared array cached per Map identity (avoids per-board `[...issues.values()]`). */
export function issuesList(issues: ReadonlyMap<string, Issue>): Issue[] {
  let list = listCache.get(issues);
  if (!list) {
    list = Array.from(issues.values());
    listCache.set(issues, list);
  }
  return list;
}

/** Issues belonging to `board`, partitioned once per `issues` Map so board switches scan O(N_board) instead of O(N_total). */
export function issuesForBoard(issues: ReadonlyMap<string, Issue>, board: number): Issue[] {
  let byBoard = boardBucketsCache.get(issues);
  if (!byBoard) {
    byBoard = new Map();
    for (const issue of issues.values()) {
      const boards = issue.boards;
      for (let i = 0; i < boards.length; i++) {
        const id = boards[i]!;
        let bucket = byBoard.get(id);
        if (!bucket) byBoard.set(id, (bucket = []));
        bucket.push(issue);
      }
    }
    for (const [id, bucket] of byBoard) bucketBoards.set(bucket, id);
    boardBucketsCache.set(issues, byBoard);
  }
  return byBoard.get(board) ?? EMPTY_ISSUES;
}

/** Past this many changed issues, patching each touched board costs more than partitioning once on the next read. */
const INCREMENTAL_LIMIT = 64;

/**
 * A new issues Map with `updates` set and `removals` deleted. When the old Map's boards were already partitioned, the new
 * Map's are filled in from them: a board no changed issue sits on (before or after) keeps its array by reference, and a
 * touched board gets a copy with only the changed issues swapped, so one edit never re-partitions every issue. An issue that
 * stays on a board keeps its place; one that joins a board goes last.
 */
export function updateIssueMap(
  prev: ReadonlyMap<string, Issue>,
  updates: Iterable<readonly [string, Issue]>,
  removals: Iterable<string> = [],
): Map<string, Issue> {
  const next = new Map(prev);
  const changes: [before: Issue | undefined, after: Issue | undefined][] = [];
  for (const [key, issue] of updates) {
    const before = next.get(key);
    next.set(key, issue);
    if (before !== issue) changes.push([before, issue]);
  }
  for (const key of removals) {
    const before = next.get(key);
    if (next.delete(key) && before) changes.push([before, undefined]);
  }
  const prevBuckets = boardBucketsCache.get(prev);
  if (prevBuckets && changes.length <= INCREMENTAL_LIMIT) boardBucketsCache.set(next, patchBuckets(prevBuckets, changes));
  return next;
}

function patchBuckets(prev: Map<number, Issue[]>, changes: [Issue | undefined, Issue | undefined][]): Map<number, Issue[]> {
  const byBoard = new Map(prev);
  const copied = new Set<number>();
  const bucket = (id: number) => {
    let list = byBoard.get(id);
    if (!copied.has(id)) {
      copied.add(id);
      byBoard.set(id, (list = list ? list.slice() : []));
      bucketBoards.set(list, id);
    }
    return list!;
  };
  const at = (list: Issue[], issue: Issue) => {
    const n = list.indexOf(issue);
    return n >= 0 ? n : list.findIndex((i) => i.key === issue.key);
  };
  for (const [before, after] of changes) {
    if (before)
      for (const id of before.boards) {
        const list = bucket(id),
          n = at(list, before);
        if (!after?.boards.includes(id)) {
          if (n >= 0) list.splice(n, 1);
        } else if (n >= 0) list[n] = after;
        else list.push(after);
      }
    if (after)
      for (const id of after.boards) if (!before?.boards.includes(id)) bucket(id).push(after);
  }
  for (const id of copied) if (!byBoard.get(id)!.length) byBoard.delete(id);
  return byBoard;
}

/** The one board an issue opens on and takes its statuses from: the board being viewed when that holds it, else the first that
 *  does in the sidebar's order, else (an issue no configured board holds, such as one only linked from a board issue) the board
 *  being viewed. */
export const boardFor = (issue: Pick<Issue, "boards"> | undefined, viewing: number) =>
  !issue || onBoard(issue, viewing) || !issue.boards.length ? viewing : issue.boards[0]!;

/** The board that stands for the issue's space when none holds it (an epic a board's filter leaves out): the first board
 *  whose Jira project is the issue's. Undefined when no configured board works in that project. */
export const projectBoard = (issue: Pick<Issue, "project">, boards: readonly Board[]) => {
  const key = issue.project?.key;
  return key ? boards.find((b) => b.project?.key === key) : undefined;
};

/** An issue as saved by an older build, with one `board`, read as the boards that hold it. */
export const withMembership = <T extends object>(issue: T): Omit<T, "board" | "boards"> & Pick<Issue, "boards"> => {
  const { board, boards, ...rest } = issue as T & { board?: unknown; boards?: unknown };
  if (Array.isArray(boards) && boards.every(Number.isFinite)) return { ...rest, boards: boards as number[] };
  return { ...rest, boards: Number.isFinite(board) ? [board as number] : [] };
};

/** Whether some board holds both issues. */
export const sharesBoard = (a: Pick<Issue, "boards">, b: Pick<Issue, "boards">) => a.boards.some((board) => b.boards.includes(board));

/**
 * The tab's issues after boards were added (`remote`: the server's issues, `known`: the boards the tab had) or `removed`. An
 * issue a new board holds arrives if the tab lacked it; one the tab has takes the server's boards (a shared issue joins the new
 * board, as it is on both); a removed board leaves every issue, and one no board holds any more leaves the tab. Other fields stay
 * the tab's own, with its local edits.
 */
export function rejoinBoards<T extends Pick<Issue, "key" | "boards">>(
  local: ReadonlyMap<string, T>,
  remote: readonly T[],
  known: ReadonlySet<number>,
  removed: ReadonlySet<number> = new Set(),
): Map<string, T> {
  const issues = new Map(local);
  for (const issue of remote) {
    const mine = issues.get(issue.key);
    if (!mine) {
      if (issue.boards.some((b) => !known.has(b))) issues.set(issue.key, issue);
    } else if (String(mine.boards) !== String(issue.boards)) issues.set(issue.key, { ...mine, boards: issue.boards });
  }
  if (removed.size)
    for (const [key, issue] of issues) {
      if (!issue.boards.some((b) => removed.has(b))) continue;
      const left = issue.boards.filter((b) => !removed.has(b));
      if (left.length) issues.set(key, { ...issue, boards: left });
      else issues.delete(key);
    }
  return issues;
}
