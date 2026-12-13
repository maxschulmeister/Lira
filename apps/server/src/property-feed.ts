import type { PropertyEntries, PropertyPoll, PropertyProgress, SyncHealth } from "@localboard/shared/property-poll";
import { INITIAL_BOOT_MAX, INITIAL_BOOT_PER_STATUS, ISSUE_BATCH_SIZE } from "@localboard/shared/issue-boot";
import { projectProperty } from "./issue-projection";
import type { IssueStore } from "./issue-store";

type BootSelection = { board: number; visible: (status: string) => boolean; keys: ReadonlySet<string> };
type SnapshotRow = ReturnType<IssueStore["propertyRows"]>[number];
type BootRow = {
  key: string;
  boards: number[];
  value:
    | { kind: "row"; row: SnapshotRow }
    | { kind: "json"; json: string; status: string };
};
type IssueList = { revision: number; body: string };

/** Keep the revision-keyed boot snapshot warm across Cmd+Q relaunches (invalidated immediately on any revision bump). */
const BOOT_CACHE_TTL_MS = 60_000;

const STATUS_JSON = /"status":"([^"\\]*)"/;

function bootIssue(row: BootRow) {
  if (row.value.kind === "row") {
    const raw = row.value.row;
    // Fast path: unenriched row whose slim JSON already carries `links` and a plain status string needs no parse/re-stringify.
    if (raw.data === null && raw.description === undefined && !raw.comment_text && raw.slim.includes('"links":')) {
      const m = STATUS_JSON.exec(raw.slim);
      if (m) {
        row.value = { kind: "json", json: raw.slim, status: m[1]! };
        return row.value;
      }
    }
    const { entry } = projectProperty(raw);
    const { errors: _errors, description: _description, commentText: _comments, ...issue } = entry;
    row.value = { kind: "json", json: JSON.stringify(issue), status: issue.status };
  }
  return row.value;
}

/** Revision and rows are read together in one SQLite snapshot. Progress is aggregated directly in SQLite. */
export function propertyFeed(
  { store, read, boards, pending, sync, onBootCache, bootCacheTtlMs = BOOT_CACHE_TTL_MS }: {
    store: IssueStore;
    read: <T>(run: () => T) => T;
    boards: () => readonly number[];
    pending: () => number;
    sync: () => SyncHealth;
    onBootCache?: (hit: boolean) => void;
    bootCacheTtlMs?: number;
  },
) {
  let cachedBoot: { revision: number; rows: BootRow[]; list?: IssueList } | undefined;
  let bootTimer: ReturnType<typeof setTimeout> | undefined;
  let cachedProgress: { revision: number; counts: PropertyProgress } | undefined;

  function clearBootCache() {
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = undefined;
    }
    cachedBoot = undefined;
  }

  function touchBootCache() {
    if (bootTimer) clearTimeout(bootTimer);
    if (bootCacheTtlMs <= 0) return;
    bootTimer = setTimeout(() => {
      bootTimer = undefined;
      cachedBoot = undefined;
    }, bootCacheTtlMs);
    bootTimer.unref?.();
  }

  function progress(revision: number): PropertyProgress {
    if (cachedProgress?.revision !== revision) {
      cachedProgress = { revision, counts: store.propertyProgress(boards()) };
    }
    const { total, pending: unenriched, completed, errors } = cachedProgress.counts;
    return { total, pending: Math.max(pending(), unenriched), completed, errors };
  }

  function snapshot(): PropertyEntries {
    const entries: PropertyEntries = Object.create(null);
    for (const row of store.propertyRowsWithText(boards())) {
      entries[row.key] = projectProperty(row).entry;
    }
    return entries;
  }

  const boot = () => read(() => {
    const { revision } = store.revision();
    if (cachedBoot?.revision === revision) {
      touchBootCache();
      onBootCache?.(true);
      return cachedBoot;
    }
    const rows: BootRow[] = store.propertyRows(boards()).map((row) => ({
      key: row.key, boards: row.boards, value: { kind: "row", row },
    }));
    cachedBoot = { revision, rows };
    touchBootCache();
    onBootCache?.(false);
    return cachedBoot;
  });

  return {
    configure() {
      clearBootCache();
      cachedProgress = undefined;
      store.setRevisionBoards(boards());
    },
    revision: () => store.revision().revision,
    issues(): IssueList {
      const current = boot();
      if (current.list) return current.list;
      const issues = current.rows.map((row) => bootIssue(row).json);
      return current.list = { revision: current.revision, body: `[${issues.join(",")}]` };
    },
    streamIssues({ board, visible, keys }: BootSelection) {
      const { revision, rows } = boot();
      function* frames() {
        const first: string[] = [];
        const boardRest: BootRow[] = [];
        const otherRest: BootRow[] = [];
        const perStatus = new Map<string, number>();
        let visibleCount = 0;
        for (const row of rows) {
          if (keys.has(row.key)) {
            first.push(bootIssue(row).json);
            continue;
          }
          if (row.boards.includes(board)) {
            if (visibleCount < INITIAL_BOOT_MAX) {
              const projected = bootIssue(row);
              if (visible(projected.status)) {
                const seen = perStatus.get(projected.status) ?? 0;
                if (seen < INITIAL_BOOT_PER_STATUS) {
                  perStatus.set(projected.status, seen + 1);
                  visibleCount++;
                  first.push(projected.json);
                  continue;
                }
              }
            }
            boardRest.push(row);
          } else {
            otherRest.push(row);
          }
        }
        yield `{"kind":"initial","total":${rows.length},"issues":[${first.join(",")}]}\n`;
        const rest = boardRest.length ? [...boardRest, ...otherRest] : otherRest;
        for (let offset = 0; offset < rest.length; offset += ISSUE_BATCH_SIZE) {
          const batch = rest.slice(offset, offset + ISSUE_BATCH_SIZE).map((row) => bootIssue(row).json);
          yield `{"kind":"batch","issues":[${batch.join(",")}]}\n`;
        }
      }
      return { revision, frames: frames() };
    },
    poll: (after = 0): PropertyPoll => read(() => {
      const { revision, minRevision } = store.revision();
      const health = sync();
      if (!Number.isSafeInteger(after) || after < minRevision || after > revision) {
        const entries = snapshot();
        return { kind: "snapshot", revision, entries, progress: progress(revision), sync: health };
      }
      if (after === revision)
        return { kind: "unchanged", revision, progress: progress(revision), sync: health };
      const entries: PropertyEntries = Object.create(null);
      const removed: string[] = [];
      for (const { key, row } of store.propertyChanges(boards(), after)) {
        if (row) entries[key] = projectProperty(row).entry;
        else removed.push(key);
      }
      return { kind: "delta", revision, entries, removed, progress: progress(revision), sync: health };
    }),
  };
}
