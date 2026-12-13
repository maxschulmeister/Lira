import { fetchApi } from "../lib/profile";
import { AsyncQueuer, Debouncer } from "@tanstack/pacer";
import { QueryObserver, type Query, type QueryClient, type QueryObserverResult } from "@tanstack/query-core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { queryClient } from "./store";
import type { HistoryEntry } from "@lira/shared/jira-history";
import { isAppKey } from "@lira/shared/jira-ops";

export type HistoryKey = readonly ["history", string, string];
export const historyOptions = (key: string, stamp: string | undefined) => ({
  queryKey: ["history", key, stamp ?? ""] as const,
  queryFn: async (): Promise<HistoryEntry[]> => {
    const response = await fetchApi(`/api/issues/${encodeURIComponent(key)}/history`);
    if (!response.ok) throw new Error("Could not load the issue's Jira history");
    return response.json();
  },
  // An issue made here (PREFIX-NEWn) has no Jira changelog until Jira keys it: nothing to ask for (R3 history storm).
  enabled: !isAppKey(key),
  // A key Jira has just given can reach the mirror a moment later: ask a few more times, backing off, then stop. A failed
  // read is not asked again by the next subscriber; only a new `updated` (a new query) reads again.
  retry: 3,
  retryOnMount: false,
  placeholderData: (previous: HistoryEntry[] | undefined, query?: Query<HistoryEntry[], Error, HistoryEntry[], HistoryKey>) =>
    query?.queryKey[1] === key ? previous : undefined,
  staleTime: Infinity,
});

/**
 * Reads an issue's Jira history before it opens, so its Activity shows at once instead of under the loading fallback
 * (activity-loading.tsx). Linear never waits here: its route loader runs on hover (`sst` → the issue route's loader with
 * `type: "hover"`, startup-root) and hydrates from data already in the client. Jira's changelog is one request per issue, so a
 * warm goes into the same Query entry the open reads (`historyOptions`), behind a small queue: at most `concurrency` reads at
 * once, newest intent first, never one already held, in flight or failed.
 */
export type HistoryWarmer = {
  /** Reads `key`'s history now (through the queue) unless it is held, reading, or failed before. */
  warm: (key: string) => Promise<void>;
  /** `warm` once the selection has rested (j/k held down never fires on every step). */
  warmSoon: (key: string) => void;
};

type Deps = {
  client: QueryClient;
  /** Loads the issue's details; the history's cache key is their Jira `updated`, as the open reads it. */
  loadDetails: (key: string) => Promise<unknown>;
  /** The details' Jira `updated`, once they are here. */
  stampOf: (key: string) => string | undefined;
  /** Reads at once. Two leave the browser's other connections to the open's own reads. */
  concurrency?: number;
  /** Intents waiting beyond this are dropped oldest first: a long sweep never queues ahead of where the pointer rests. */
  maxPending?: number;
  /** How long the selection rests before `warmSoon` reads (Linear's hover sample, `tst.interval`). */
  selectionWait?: number;
};

type Target = { key: string; stamp: string };
const id = (t: Target) => `${t.key}\n${t.stamp}`;

export function createHistoryWarmer({ client, loadDetails, stampOf, concurrency = 2, maxPending = 4, selectionWait = 100 }: Deps): HistoryWarmer {
  // A warm that failed is never tried again this session: the open does its own read, with its own retries.
  const failed = new Set<string>();
  const queryOf = (t: Target) => client.getQueryCache().find({ queryKey: historyOptions(t.key, t.stamp).queryKey, exact: true });
  /** Held, reading, or once failed: nothing to warm. An entry with an error has no data and counts as stale, so prefetching it
   *  would read it again on every hover. */
  const settled = (t: Target) => {
    if (failed.has(id(t))) return true;
    const state = queryOf(t)?.state;
    return !!state && (state.data !== undefined || state.fetchStatus !== "idle" || state.status === "error");
  };
  const queue = new AsyncQueuer<Target>(
    async (t) => {
      if (settled(t)) return;
      // The open's own options, so an open that joins this read gets the same retries and the same entry.
      await client.prefetchQuery(historyOptions(t.key, t.stamp));
      const query = queryOf(t);
      if (query?.state.status !== "error") return;
      failed.add(id(t));
      // An errored entry stays errored for the open (`retryOnMount: false`): with nobody showing it, drop it so the open reads.
      if (!query.getObserversCount()) client.removeQueries({ queryKey: query.queryKey, exact: true });
    },
    { concurrency, getItemsFrom: "back", throwOnError: false },
  );
  async function warm(key: string) {
    if (isAppKey(key)) return;
    await loadDetails(key);
    const stamp = stampOf(key);
    // No details (Jira refused them): the open shows no Activity to wait for.
    if (stamp === undefined) return;
    const target = { key, stamp };
    if (settled(target) || queue.peekAllItems().some((t) => id(t) === id(target))) return;
    while (queue.peekPendingItems().length >= maxPending) queue.getNextItem("front");
    queue.addItem(target);
    // Pacer's queue fills free slots only on its own tick, which stays pending while any read runs: without this, a second
    // warm waits for the first to finish. `stop` clears the pending tick and `start` fills the free slots now.
    if (queue.peekActiveItems().length < concurrency) {
      queue.stop();
      queue.start();
    }
  }
  const soon = new Debouncer((key: string) => void warm(key), { wait: selectionWait });
  return { warm, warmSoon: (key) => soon.maybeExecute(key) };
}

const NONE: readonly HistoryEntry[] = [];
type HistoryObserver = QueryObserver<HistoryEntry[], Error, HistoryEntry[], HistoryEntry[], HistoryKey>;
/** Jira's history is still on its first read for this issue: no entries yet, none from an earlier `updated`, and no failed try.
 *  Linear holds the Activity until its comments and history are there (`IssueCommentsAndHistoryShouldBeLazyLoaded` inside a
 *  SuspenseObserver); a read that failed once, an issue made here (never read) and a paused read show what the app has. */
export const historyPending = (result: Pick<QueryObserverResult, "status" | "fetchStatus" | "failureCount">) =>
  result.status === "pending" && result.fetchStatus === "fetching" && result.failureCount === 0;

/** The issue's whole Jira changelog, loaded after the details so it never holds up their first paint (BJ-13). Empty until it
 *  arrives, or if Jira refuses it; `stamp` is Jira's `updated`, so a change in Jira reads it again. `pending` is
 *  `historyPending` for this key in this render, so a pane that moves to another issue never reads the last issue's state. */
export function useIssueHistoryState(key: string, stamp: string | undefined): { entries: readonly HistoryEntry[]; pending: boolean } {
  const [observer] = useState(
    (): HistoryObserver => new QueryObserver<HistoryEntry[], Error, HistoryEntry[], HistoryEntry[], HistoryKey>(queryClient, historyOptions(key, stamp)),
  );
  useEffect(() => observer.setOptions(historyOptions(key, stamp)), [observer, key, stamp]);
  // Stable: a new subscribe each render would resubscribe the observer on every render, and each subscribe of a failed
  // read fetched it again (hundreds of 404s a second for an unsaved issue).
  const subscribe = useCallback((changed: () => void) => observer.subscribe(changed), [observer]);
  useSyncExternalStore(subscribe, () => observer.getCurrentResult());
  return historyView(observer, queryClient, key, stamp);
}

/** As TanStack's own useBaseQuery: a render reads the result for its own key and stamp, which the effect hands the observer
 *  only after the commit. */
export function historyView(observer: HistoryObserver, client: QueryClient, key: string, stamp: string | undefined) {
  const result = observer.getOptimisticResult({
    ...client.defaultQueryOptions<HistoryEntry[], Error, HistoryEntry[], HistoryEntry[], HistoryKey>(historyOptions(key, stamp)),
    _optimisticResults: "optimistic",
  });
  return { entries: result.data ?? NONE, pending: historyPending(result) };
}

export const useIssueHistory = (key: string, stamp: string | undefined): readonly HistoryEntry[] =>
  useIssueHistoryState(key, stamp).entries;
