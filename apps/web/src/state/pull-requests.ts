import { fetchApi } from "../lib/profile";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { QueryObserver } from "@tanstack/query-core";
import type { Issue } from "@lira/shared/issue-model";
import { pullRequestStatusIn, type PullRequest } from "@lira/shared/pull-requests";
import { get, queryClient, useStore } from "./store";

type PullRequestIssue = Pick<Issue, "key" | "prCount" | "prStatus" | "prNumber">;
const queryScope = ["pull-requests"] as const;
const pullRequestKey = (issue: PullRequestIssue) =>
  [...queryScope, issue.key, issue.prCount ?? 0, issue.prStatus ?? "", issue.prNumber ?? ""] as const;
type PullRequestKey = ReturnType<typeof pullRequestKey>;
/** The issue's count and state are part of the key: when the mirror reports a pull request opened, reviewed or merged (from Jira or
 *  GitHub), the badge, card and menu read the list again instead of showing the old one for five minutes. */
const pullRequestQuery = (issue: PullRequestIssue, enabled = true) => ({
  queryKey: pullRequestKey(issue),
  queryFn: async (): Promise<PullRequest[]> => {
    const response = await fetchApi(`/api/issues/${encodeURIComponent(issue.key)}/pull-requests`);
    if (!response.ok) throw new Error("Could not read the pull requests.");
    return response.json();
  },
  enabled,
  staleTime: 5 * 60_000,
  retry: false,
});
/** The issue's pull requests from Jira's development panel and GitHub: one read per issue every five minutes, or when its count or
 *  state changes, shared by its badge, card and menu. */
export const fetchPullRequests = (issue: PullRequestIssue) => queryClient.fetchQuery(pullRequestQuery(get().issues.get(issue.key) ?? issue));
export const prefetchPullRequests = (issue: PullRequestIssue) => queryClient.prefetchQuery(pullRequestQuery(get().issues.get(issue.key) ?? issue));

/** `read`: whether mounting reads them (a single PR's badge needs its number, the issue's sidebar its list); otherwise this only
 *  shows what a hover or click read. */
export function usePullRequests(issue: PullRequestIssue, read = true) {
  const current = useStore((s) => s.issues.get(issue.key)) ?? issue;
  const { key, prCount, prStatus, prNumber } = current;
  const options = useMemo(() => pullRequestQuery({ key, prCount, prStatus, prNumber }, read), [key, prCount, prStatus, prNumber, read]);
  const [observer] = useState(
    () => new QueryObserver<PullRequest[], Error, PullRequest[], PullRequest[], PullRequestKey>(queryClient, options),
  );
  useEffect(() => observer.setOptions(options), [observer, options]);
  const subscribe = useCallback((changed: () => void) => observer.subscribe(changed), [observer]);
  useSyncExternalStore(subscribe, () => observer.getCurrentResult());
  return observer.getOptimisticResult(queryClient.defaultQueryOptions<PullRequest[], Error, PullRequest[], PullRequest[], PullRequestKey>(options));
}

const subscribeToCache = (changed: () => void) => queryClient.getQueryCache().subscribe(changed);
export function usePullRequestStatus(url: string) {
  const status = () => {
    const lists = queryClient.getQueriesData<PullRequest[]>({ queryKey: queryScope })
      .filter(([key]) => {
        const issue = typeof key[1] === "string" ? get().issues.get(key[1]) : undefined;
        return issue && pullRequestKey(issue).every((part, i) => part === key[i]);
      })
      .sort(([a], [b]) => (queryClient.getQueryState(b)?.dataUpdatedAt ?? 0) - (queryClient.getQueryState(a)?.dataUpdatedAt ?? 0));
    return pullRequestStatusIn(lists, url);
  };
  return useSyncExternalStore(subscribeToCache, status, status);
}
