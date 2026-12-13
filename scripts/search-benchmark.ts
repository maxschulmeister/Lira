import type { Database } from "bun:sqlite";
import { matchIssues, matchesSearchFilters } from "@lira/web/features/navigation/issue-search";
import type { Issue } from "@lira/shared/issue-model";
import { parseQuery, shorthandKey, type SearchOrdering } from "@lira/shared/issue-search-query";
import { matchRank } from "@lira/shared/search-rank";
import { searchFixture, searchQueries } from "./fixtures/search";

// The pre-index matcher, kept here to check exact result and ranking parity.
export function scanIssues(issues: Map<string, Issue>, q: string, ordering: SearchOrdering = "relevance"): Issue[] {
  const { phrases, words, people } = parseQuery(q);
  const terms = [...phrases, ...words];
  const exact = shorthandKey(q) ?? q.trim().toUpperCase();
  const rank = (i: Issue) => {
    if (ordering !== "relevance") return 0;
    const title = matchRank(i.summary, terms.join(" "));
    return i.key === exact ? -1 : title < 0 ? 6 : title;
  };
  const date = (i: Issue) => ordering === "createdAt" ? (i.created ?? "") : i.updated;
  return [...issues.values()]
    .filter((i) => {
      if (i.key === exact) return true;
      if (!people.every((p) => i.assignee &&
        (i.assignee.id.toLowerCase().startsWith(p) || i.assignee.name.toLowerCase().split(/\s+/).some((word) => word.startsWith(p)))))
        return false;
      const text = terms.length ? `${i.key} ${i.summary}\n${i.description ?? ""}\n${i.commentText ?? ""}`.toLowerCase() : "";
      return terms.every((term) => text.includes(term));
    })
    .map((i) => [rank(i), i] as const)
    .sort(([ra, a], [rb, b]) => ra - rb || (date(a) < date(b) ? 1 : -1))
    .slice(0, 50)
    .map(([, i]) => i);
}

export function queryCases(rows: Issue[]) {
  const all = new Map(rows.map((issue) => [issue.key, issue]));
  return searchQueries.map(({ q, filters, ordering }) => ({
    q, filters, ordering,
    issues: filters
      ? new Map([...all].filter(([, issue]) => matchesSearchFilters(issue, filters, (i) => i.status.charAt(0).toUpperCase() + i.status.slice(1), (key) => all.get(key))))
      : all,
  }));
}

function ftsSearch(rows: Issue[], db: Database) {
  db.run("CREATE VIRTUAL TABLE search USING fts5(text, content='', tokenize='trigram case_sensitive 1')");
  const insert = db.prepare("INSERT INTO search(rowid, text) VALUES (?, ?)");
  db.transaction(() => {
    for (let id = 0; id < rows.length; id++) {
      const i = rows[id]!;
      insert.run(id + 1, `${i.key} ${i.summary}\n${i.description ?? ""}\n${i.commentText ?? ""}`.toLowerCase());
    }
  })();
  const lookup = db.prepare<{ rowid: number }, [string]>("SELECT rowid FROM search WHERE search MATCH ? ORDER BY rowid");
  const ids = new Map(rows.map(({ key }, id) => [key, id + 1]));
  return ({ q, ordering, issues }: ReturnType<typeof queryCases>[number]) => {
    const { phrases, words } = parseQuery(q);
    // FTS5 trigrams need at least three characters. Use the exact JS matcher for short terms,
    // JS/SQLite text differences, and as a final check of all query terms and ranking.
    const indexed = [...phrases, ...words].filter((term) => /^[\x20-\x7e]{3,}$/.test(term));
    if (!indexed.length) return matchIssues(issues, q, ordering);
    const expression = indexed.map((term) => `"${term.replaceAll('"', '""')}"`).join(" AND ");
    const hits = lookup.all(expression).map(({ rowid }) => rowid);
    const exact = ids.get(shorthandKey(q) ?? q.trim().toUpperCase());
    if (exact !== undefined && !hits.includes(exact)) {
      hits.push(exact);
      hits.sort((a, b) => a - b);
    }
    const candidates = new Map<string, Issue>();
    for (const id of hits) {
      const issue = rows[id - 1]!;
      if (issues.has(issue.key)) candidates.set(issue.key, issue);
    }
    return matchIssues(candidates, q, ordering);
  };
}

function stats(samples: number[]) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]!;
  return { min: sorted[0], median: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}

if (import.meta.main) {
  const { Database } = await import("bun:sqlite");
  const rows = searchFixture();
  const cases = queryCases(rows);
  const db = new Database(":memory:");
  const started = performance.now();
  const fts = ftsSearch(rows, db);
  const ftsBuildMs = performance.now() - started;
  const all = new Map(rows.map((issue) => [issue.key, issue]));
  const beforeWarm = performance.now();
  matchIssues(all, "quasar boundary");
  console.log({ issues: rows.length, textBytes: rows.reduce((n, row) => n + Buffer.byteLength(`${row.description}${row.commentText}`), 0),
    ftsBuildMs, coldMemoryQueryMs: performance.now() - beforeWarm });
  const strategies = [
    { name: "scan", run: ({ issues, q, ordering }: typeof cases[number]) => scanIssues(issues, q, ordering), samples: [] as number[] },
    { name: "memory", run: ({ issues, q, ordering }: typeof cases[number]) => matchIssues(issues, q, ordering), samples: [] as number[] },
    { name: "fts5", run: fts, samples: [] as number[] },
  ];
  const expected = cases.map(({ issues, q, ordering }) => scanIssues(issues, q, ordering).map(({ key }) => key).join(" "));
  for (let round = -2; round < 7; round++) {
    for (const [index, query] of cases.entries()) {
      for (let offset = 0; offset < strategies.length; offset++) {
        const strategy = strategies[(round + 2 + index + offset) % strategies.length]!;
        const start = performance.now();
        const result = strategy.run(query);
        const elapsed = performance.now() - start;
        if (result.map(({ key }) => key).join(" ") !== expected[index]) throw new Error(`${strategy.name} disagreed on ${query.q}`);
        if (round >= 0) strategy.samples.push(elapsed);
      }
    }
  }
  console.table(strategies.map(({ name, samples }) => ({ name, samples: samples.length, ...stats(samples) })));
  db.close();
}
