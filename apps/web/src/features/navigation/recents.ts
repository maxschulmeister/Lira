import { useEffect } from "react";
import { get, useStore } from "../../state/store";
import { writeStored } from "../../state/stored-state";
import { readStored } from "../../lib/browser-storage";

/** Linear's recency registry: issues opened and searches run in this browser, newest first, per Jira account. */
type Kind = "issues" | "searches";
const LIMIT: Record<Kind, number> = { issues: 20, searches: 5 };
const strings = (raw: unknown) =>
  Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
const storageKey = (kind: Kind) => `lira:recent-${kind}:v1:${get().namespace}`;
const read = (kind: Kind) => readStored(storageKey(kind), strings, []);
const push = (kind: Kind, value: string) =>
  writeStored(storageKey(kind), [value, ...read(kind).filter((v) => v !== value)].slice(0, LIMIT[kind]));

/** Issue keys, most recently opened first. */
export const recentIssues = () => read("issues");
/**
 * Recent keys as the issues they name, newest first, at most `limit`, leaving out `skip` and keys with no issue. A key opened
 * before Jira gave the issue its own (`KAN-NEW1`, then `KAN-313`) names the same issue as that key: it is listed once
 * (R3-views-filters-D-9).
 */
export function resolveRecents<T extends { key: string }>(
  keys: string[],
  find: (key: string) => T | undefined,
  skip: string | null,
  limit: number,
): T[] {
  const seen = new Set<string>(),
    out: T[] = [];
  for (const key of keys) {
    const issue = find(key);
    if (!issue || issue.key === skip || seen.has(issue.key)) continue;
    seen.add(issue.key);
    if (out.push(issue) === limit) break;
  }
  return out;
}
export const recentSearches = () => read("searches");
export const recordSearch = (query: string) => {
  if (query.trim()) push("searches", query.trim());
};
/** Records every issue that opens, beside the board or as a page. */
export function useRecordVisits() {
  const open = useStore((s) => (s.panel ? s.selected : null));
  useEffect(() => {
    if (open) push("issues", open);
  }, [open]);
}
