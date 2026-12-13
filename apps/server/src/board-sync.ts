import type { Board } from "@lira/shared/issue-model";
import type { SyncHealth } from "@lira/shared/property-poll";
import type { IssueStore } from "./issue-store";

type BoardIssue = { key: string; fields: { updated?: string } };

/** Incremental reads overlap. Already-current members only need their membership timestamp advanced. */
export function saveBoardPage<T extends BoardIssue>(
  store: Pick<IssueStore, "see" | "updated"> & { saveContent: (raw: T) => void },
  issues: readonly T[],
  { board, seen, skipUnchanged }: { board: number; seen: number; skipUnchanged: boolean },
) {
  const changed: string[] = [];
  for (const issue of issues) {
    const joined = store.see(issue.key, board, seen);
    const updated = store.updated(issue.key);
    const incoming = issue.fields.updated ?? "";
    if (!joined && skipUnchanged && updated && updated === incoming) continue;
    // Jira's search index can lag a newer issue read. The upsert keeps the newer content.
    if (joined || updated < incoming) changed.push(issue.key);
    store.saveContent(issue);
  }
  return changed;
}

/** A board's columns as the app shows them: Jira's board configuration with each status's name and category. */
export type BoardColumns = Pick<Board, "id" | "name" | "columns" | "project" | "estimation">;
export type Progress = { loaded: number; total: number };

/**
 * One full read of a board (mirror.ts `fullSync`). The first page and the board's columns are read together, and the board is
 * `shown` as soon as both are in, so a teammate's first sync opens the app on the first hundred issues instead of after every
 * one, as Linear renders the app while it is still bootstrapping ("Still setting up your workspace", startup-root).
 *
 * When `priorityFirstPage` is provided (used on a board's first sync), it reads the most recently active non-Done issues first
 * so the user lands directly on their active work with minimal layout shift while the full board streams in behind it.
 * The remaining pages are read `parallel` at a time, each `saved` as it lands, with `progress` counting them. Resolves once
 * every page is saved; a page that fails rejects it, and the next full sync reads the board again.
 */
export async function readWholeBoard({
  page,
  priorityFirstPage,
  columns,
  save,
  shown,
  landed,
  pageSize,
  parallel,
}: {
  page: (startAt: number) => Promise<{ issues: unknown[]; total: number }>;
  /** Optional first-sync fast page (e.g. non-Done ordered by updated DESC) shown immediately before streaming all pages. */
  priorityFirstPage?: () => Promise<{ issues: unknown[]; total: number }>;
  columns: () => Promise<BoardColumns>;
  save: (issues: any[]) => void;
  shown: (columns: BoardColumns, progress: Progress) => void;
  landed?: (progress: Progress) => void;
  pageSize: number;
  parallel: number;
}): Promise<Progress> {
  if (priorityFirstPage) {
    const [priority, config] = await Promise.all([
      priorityFirstPage().catch(() => ({ issues: [], total: 0 })),
      columns(),
    ]);
    let fullStart = 0;
    let total = priority.total;
    const progress: Progress = { loaded: priority.issues.length, total: Math.max(priority.issues.length, total) };
    if (priority.issues.length > 0) {
      save(priority.issues);
      shown(config, progress);
    } else {
      const first = await page(0);
      save(first.issues);
      total = first.total;
      progress.loaded = first.issues.length;
      progress.total = first.total;
      shown(config, progress);
      fullStart = pageSize;
    }

    if (fullStart === 0) {
      const firstFull = await page(0);
      save(firstFull.issues);
      total = firstFull.total;
      progress.total = Math.max(firstFull.total, progress.loaded);
      progress.loaded = Math.min(progress.total, Math.max(progress.loaded, firstFull.issues.length));
      landed?.(progress);
      fullStart = pageSize;
    }

    const starts: number[] = [];
    for (let s = fullStart; s < total; s += pageSize) starts.push(s);
    await Promise.all(
      Array.from({ length: parallel }, async () => {
        for (let s; (s = starts.shift()) !== undefined; ) {
          const { issues } = await page(s);
          save(issues);
          progress.loaded = Math.min(progress.total, progress.loaded + issues.length);
          landed?.(progress);
        }
      }),
    );
    progress.loaded = total;
    progress.total = total;
    return progress;
  }

  const [first, config] = await Promise.all([page(0), columns()]);
  save(first.issues);
  const progress = { loaded: first.issues.length, total: first.total };
  shown(config, progress);
  const starts: number[] = [];
  for (let s = pageSize; s < first.total; s += pageSize) starts.push(s);
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      for (let s; (s = starts.shift()) !== undefined; ) {
        const { issues } = await page(s);
        save(issues);
        progress.loaded += issues.length;
        landed?.(progress);
      }
    }),
  );
  return progress;
}

/** Per board: why its last sync failed (in words) and, while a full sync reads it, how far that has got. */
export type BoardSyncState = { id: number; error?: string; progress?: Progress };
/** What the app shows about syncing (`/api/sync`, and the `sync` on every property poll): why Jira can't be read, one line per
 *  distinct reason, and the boards on their first read with how far each has got. A board shows after its first page, so a
 *  first read is one the board has never finished (`read`), not one whose columns are missing. */
export const syncHealthOf = (states: readonly BoardSyncState[], read: (board: number) => boolean): SyncHealth => ({
  errors: [...new Set(states.flatMap((b) => (b.error ? [b.error] : [])))],
  syncing: states.flatMap((b) => (b.progress && !read(b.id) ? [{ board: b.id, ...b.progress }] : [])),
});
