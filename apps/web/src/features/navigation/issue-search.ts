import { adfToText } from "../../state/document-text";
import { type Issue } from "@lira/shared/issue-model";
import { matchRank } from "@lira/shared/search-rank";
import type { IssueResource } from "@lira/shared/issue-resource";
export { matchIssues, matchesSearchFilters } from "@lira/shared/issue-search";

import { parseQuery, type SearchFilter } from "@lira/shared/issue-search-query";

export { parseQuery, shorthandKey, SEARCH_ORDERINGS } from "@lira/shared/issue-search-query";
export type { SearchFilter, SearchOrdering } from "@lira/shared/issue-search-query";

export type DocumentMatch = { issue: Issue; resource: IssueResource };
/** Documents whose title or body holds every typed word and quoted phrase (every document for an empty query): title
 *  matches first, then the most recently updated (top 50). */
export function matchDocuments(issues: Map<string, Issue>, q: string, include: (issue: Issue) => boolean = () => true): DocumentMatch[] {
  const { phrases, words } = parseQuery(q);
  const terms = [...phrases, ...words];
  const documents: DocumentMatch[] = [];
  for (const issue of issues.values()) {
    if (!issue.resources || !include(issue)) continue;
    for (const resource of issue.resources)
      if (resource.kind === "document") documents.push({ issue, resource });
  }
  return documents
    .filter(({ resource }) => {
      const text = `${resource.title}\n${adfToText(resource.body)}`.toLowerCase();
      return terms.every((t) => text.includes(t));
    })
    .map((m) => [matchRank(m.resource.title, terms.join(" ")), m] as const)
    .map(([rank, m]) => [rank < 0 ? 6 : rank, m] as const)
    .sort(([ra, a], [rb, b]) => ra - rb || (a.resource.updated < b.resource.updated ? 1 : -1))
    .slice(0, 50)
    .map(([, m]) => m);
}

/** A pick in a filter's value menu: toggles `value`, keeping the filter's place and operator; its last value drops the filter. */
export function toggleSearchValue(filters: SearchFilter[], field: SearchFilter["field"], value: string): SearchFilter[] {
  const own = filters.find((f) => f.field === field);
  if (!own) return [...filters, { field, values: [value] }];
  const values = own.values.includes(value) ? own.values.filter((v) => v !== value) : [...own.values, value];
  return values.length
    ? filters.map((f) => (f === own ? { ...own, values } : f))
    : filters.filter((f) => f !== own);
}
export function distinctJiraHits<T extends Pick<Issue, "key">>(hits: T[], localKeys: Iterable<string>): T[] {
  const seen = new Set(localKeys);
  return hits.filter(({ key }) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
