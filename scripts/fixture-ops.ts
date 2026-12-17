import { rankBetween } from "@lira/shared/view-model";

/**
 * Jira's rank PUT (`/rest/agile/1.0/issue/rank`, see apps/server/src/jira-writes.ts) for the fixture: the issue's new rank sits
 * right after `after` (`rankAfterIssue`) or right before `before` (`rankBeforeIssue`) among every other issue's rank, its own
 * left out. Undefined when the target has no rank, as Jira refuses that rank.
 */
export function rankFor(
  ranks: ReadonlyMap<string, string>,
  key: string,
  op: { after?: string; before?: string },
): string | undefined {
  const others = [...ranks].filter(([k]) => k !== key).map(([, rank]) => rank).sort();
  if (op.after !== undefined) {
    const after = ranks.get(op.after);
    return after === undefined ? undefined : rankBetween(after, others.find((rank) => rank > after));
  }
  if (op.before !== undefined) {
    const before = ranks.get(op.before);
    return before === undefined ? undefined : rankBetween(others.findLast((rank) => rank < before), before);
  }
  return undefined;
}

