import {
  filterAvailableBoards,
  sortAvailableBoards,
  type AvailableBoard,
  type AvailableBoardsResult,
} from "@lira/shared/available-board";

export type JiraRead = (path: string) => Promise<unknown>;

type RawJiraBoard = {
  id?: number;
  name?: string;
  type?: string;
  location?: {
    projectKey?: string;
    projectName?: string;
    key?: string;
    name?: string;
  };
};

type RawBoardPage = {
  values?: RawJiraBoard[];
  isLast?: boolean;
};

const PAGE_SIZE = 50;
const BROWSER_BROWSE_MAX_PAGES = 6;
const BROWSER_SEARCH_MAX_PAGES = 4;
const CATALOG_TTL_MS = 60_000;

/**
 * Lists boards visible to this Jira account via `/rest/agile/1.0/board`.
 * When `maxPages` is set and Jira reports further pages, returns `partial: true` so callers can fall back to server-side `?name=` search.
 */
export async function listJiraBoards(
  read: JiraRead,
  options: { name?: string; maxPages?: number } = {},
): Promise<AvailableBoardsResult> {
  const name = options.name?.trim() || "";
  const maxPages = options.maxPages ?? Infinity;
  const byId = new Map<number, AvailableBoard>();
  let partial = false;

  for (let pageIndex = 0, startAt = 0; ; pageIndex++, startAt += PAGE_SIZE) {
    const query = new URLSearchParams({ maxResults: String(PAGE_SIZE), startAt: String(startAt) });
    if (name) query.set("name", name);
    const page = (await read(`/rest/agile/1.0/board?${query.toString()}`)) as RawBoardPage;
    const values = page.values ?? [];
    for (const raw of values) {
      const id = Number(raw.id);
      if (!Number.isSafeInteger(id) || id < 1) continue;
      const projectKey = raw.location?.projectKey ?? raw.location?.key;
      const projectName = raw.location?.projectName ?? raw.location?.name;
      byId.set(id, {
        id,
        name: String(raw.name ?? `Board ${id}`),
        ...(typeof raw.type === "string" && raw.type ? { type: raw.type } : {}),
        ...(typeof projectKey === "string" && projectKey ? { projectKey } : {}),
        ...(typeof projectName === "string" && projectName ? { projectName } : {}),
      });
    }
    const done = page.isLast !== false || values.length < PAGE_SIZE;
    if (done) break;
    if (pageIndex + 1 >= maxPages) {
      partial = true;
      break;
    }
  }

  return { boards: sortAvailableBoards([...byId.values()]), partial };
}

export function listBrowserJiraBoards(
  read: JiraRead,
  options: { name?: string } = {},
): Promise<AvailableBoardsResult> {
  const name = options.name?.trim() || "";
  return listJiraBoards(read, {
    name,
    maxPages: name ? BROWSER_SEARCH_MAX_PAGES : BROWSER_BROWSE_MAX_PAGES,
  });
}

export function createJiraBoardCatalog({
  read,
  configuredBoards,
  ttlMs = CATALOG_TTL_MS,
  now = Date.now,
}: {
  read: JiraRead;
  configuredBoards: () => readonly number[];
  ttlMs?: number;
  now?: () => number;
}) {
  let cached: { fetchedAt: number; result: AvailableBoardsResult } | null = null;
  let inFlight: Promise<AvailableBoardsResult> | null = null;

  const markAdded = (result: AvailableBoardsResult): AvailableBoardsResult => {
    const added = new Set(configuredBoards());
    return {
      partial: result.partial,
      boards: result.boards.map((board) => ({ ...board, added: added.has(board.id) })),
    };
  };

  return async function availableBoards(
    options: { name?: string; refresh?: boolean } = {},
  ): Promise<AvailableBoardsResult> {
    const name = options.name?.trim() || "";
    const fresh = !options.refresh && cached !== null && now() - cached.fetchedAt < ttlMs;
    if (name) {
      if (fresh && cached && !cached.result.partial) {
        return markAdded({
          boards: filterAvailableBoards(cached.result.boards, name),
          partial: false,
        });
      }
      return markAdded(await listBrowserJiraBoards(read, { name }));
    }
    if (fresh && cached) return markAdded(cached.result);
    if (!inFlight) {
      inFlight = listBrowserJiraBoards(read)
        .then((result) => {
          cached = { fetchedAt: now(), result };
          return result;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return markAdded(await inFlight);
  };
}
