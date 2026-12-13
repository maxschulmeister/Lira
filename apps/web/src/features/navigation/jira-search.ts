import { fetchApi } from "../../lib/profile";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { Issue } from "@lira/shared/issue-model";
import type { IssueSearchQuery } from "@lira/shared/issue-search-query";
import { queryClient } from "../../state/store";

class JiraSearchError extends Error {
  constructor(
    message: string,
    readonly auth = false,
  ) {
    super(message);
  }
}

export type JiraSearch =
  | { status: "loading" }
  | { status: "unavailable"; reason: string; auth?: boolean; retry: () => void }
  | { status: "ready"; hits: Issue[] };

const searchKey = (request: string) => ["jira-search", request] as const;
const subscribe = (changed: () => void) => queryClient.getQueryCache().subscribe(changed);

async function runJiraSearch(request: string, signal?: AbortSignal): Promise<Issue[]> {
  let response: Response;
  try {
    response = await fetchApi(`/api/search?${request}`, { signal, cache: "no-store" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new JiraSearchError(
      !navigator.onLine
        ? "You're offline. Showing local results."
        : "Can't reach the Lira server. Showing local results.",
    );
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const message = typeof body.error === "string" && body.error.trim()
      ? body.error.trim()
      : response.status === 401
        ? "Your Jira API token expired or was refused."
        : "Jira search is temporarily unavailable.";
    throw new JiraSearchError(message, response.status === 401 || body.auth === true);
  }
  return response.json();
}

export function useJiraSearch({ q, filters, ordering }: IssueSearchQuery): JiraSearch | undefined {
  const request = q.trim() || filters.length
    ? String(new URLSearchParams({ q: q.trim(), filters: JSON.stringify(filters), ordering }))
    : "";
  const read = () => queryClient.getQueryState<Issue[], Error>(searchKey(request));
  const result = useSyncExternalStore(subscribe, read, read);

  const retry = useCallback(() => {
    if (!request) return;
    const queryKey = searchKey(request);
    void queryClient.fetchQuery({
      queryKey,
      staleTime: 0,
      gcTime: Infinity,
      queryFn: ({ signal }) => runJiraSearch(request, signal),
    }).catch(() => {});
  }, [request]);

  useEffect(() => {
    if (!request) return;
    const queryKey = searchKey(request);
    let timer: ReturnType<typeof setTimeout>;
    const search = () => void queryClient.prefetchQuery({
      queryKey,
      gcTime: Infinity,
      queryFn: ({ signal }) => runJiraSearch(request, signal),
    });
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(search, 250);
    };
    schedule();
    window.addEventListener("online", schedule);
    return () => {
      clearTimeout(timer);
      queryClient.removeQueries({ queryKey, exact: true });
      window.removeEventListener("online", schedule);
    };
  }, [request]);

  if (!request) return undefined;
  if (result?.fetchStatus === "fetching" || !result || result.status === "pending") return { status: "loading" };
  if (result.status === "error") {
    const err = result.error;
    return {
      status: "unavailable",
      reason: err instanceof Error && err.message ? err.message : "Jira search is temporarily unavailable.",
      auth: err instanceof JiraSearchError && err.auth,
      retry,
    };
  }
  return { status: "ready", hits: result.data ?? [] };
}
