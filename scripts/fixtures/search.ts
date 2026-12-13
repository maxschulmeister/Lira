import type { Issue } from "@lira/shared/issue-model";
import type { IssueSearchQuery } from "@lira/shared/issue-search-query";

const systems = [
  "webhook dispatcher", "search gateway", "billing pipeline", "account settings", "audit exporter",
  "mobile notifications", "release dashboard", "permissions editor", "identity provider", "design library",
];
const work = [
  "Investigate intermittent failures", "Improve retry behaviour", "Add a configuration option", "Review accessibility",
  "Document recovery steps", "Remove obsolete defaults", "Verify rollout metrics", "Prevent duplicate records",
  "Reduce cold start latency", "Fix unexpected rendering", "Update ownership rules",
];
const triggers = [
  "a workspace is restored from an older backup", "a customer changes their subscription mid-cycle",
  "a new deployment overlaps a background job", "the browser resumes after a network interruption",
  "an account has inherited access through two groups", "an administrator rotates the signing certificate",
  "a batch import encounters an already existing record", "a request arrives across a regional failover",
  "an operator restores a previously disabled integration", "an installation upgrades from the previous release",
  "a report is exported while the workspace is being renamed", "a project has a mixture of archived and open tasks",
  "the workspace uses a non-default locale",
];
const observations = [
  "The activity history shows a successful save but reopening the page restores the previous value.",
  "The staging trace contains a stale lease even after the worker reports handing the job back.",
  "Compare the initial request with the retry after the cursor expires. The second response has a different owner.",
  "The integration returns an empty result when the reconciliation worker has already acknowledged the event.",
  "Our rollout checklist calls for validating the affected permission across inherited roles and custom groups.",
  "The first request is accepted, then the next page fails with HTTP 429 and a retry-after header.",
  "The discrepancy only appears with accented translations, for example Öffnen and Café.",
];
const replies = [
  "I reproduced this on the staging workspace and captured a trace before and after reconnecting.",
  "The customer confirmed it stopped after refreshing. We still need to test the background job independently.",
  "Please keep the feature flag disabled until the canary has processed a full day of traffic.",
  "I tried the fix with a read-only role. The old notification is now cleared, including on a cold reload.",
  "The first rollout was rolled back. I attached the counters and the timestamps we saw in the on-call handoff.",
  "We should check whether the dead letter queue received the retries. That would account for the missing events.",
  "The workaround is to reopen settings after changing the connection. We have a separate task to update the docs.",
  "The customer tested the new build this morning. The signature mismatch is gone, but retries still need verification.",
  "This behaves differently with HTTP/2. Can someone check the same request against the older gateway?",
];
const people = [
  { id: "alex", name: "Alex Chen" },
  { id: "priya", name: "Priya Raman" },
  { id: "sam", name: "Sam Rivera" },
  { id: "morgan", name: "Morgan Park" },
];
const labels = ["observability", "customer-reported", "frontend", "reliability", "rollout", "accessibility"];
const statuses = ["Todo", "Doing", "Review", "Done"];
const pick = <T>(values: readonly T[], index: number) => values[index % values.length]!;

export function searchFixture(): Issue[] {
  return [1, 2].flatMap((board) => Array.from({ length: 1550 }, (_, offset): Issue => {
    const n = offset + 1;
    const project = board === 1 ? "PLAT" : "OPS";
    const system = pick(systems, n + board);
    const date = (days: number) => new Date(Date.UTC(2025, 0, days)).toISOString();
    const description = [
      `The ${system} reports inconsistent results when ${pick(triggers, n + board)}. The support ticket references incident ${board * 4200 + n}; check the workspace logs around the time of the report.`,
      `Reproduction\nOpen the configuration panel as a workspace administrator and save the existing defaults. Then repeat as a member with limited access. ${pick(observations, n)}`,
      `Acceptance criteria\nVerify a second save is idempotent after a restart. Record the outcome in the rollout checklist and capture the final response from the ${system}. ${pick(observations, n + work.length)}`,
      ...(n % 17 === 0 ? ["Follow-up\nConfirm the cursor reconciliation path with the staging support rotation."] : []),
      ...(board === 2 && n === 1467 ? ["The importer wraps the checksum at the quasar boundary."] : []),
    ].join("\n\n");
    const comments = n % 7 + 1;
    const commentText = Array.from({ length: comments }, (_, comment) =>
      `${pick(replies, n * 2 + comment)}\n\n${pick(observations, n + comment * 3)} Tracking this in follow-up ${project}-${n + comment + 2}.`,
    ).join("\n") + (board === 1 && n === 803 ? "\nThe midnight canary failed with code ZEPHYR_41." : "");
    const epic = Math.floor(offset / 125) * 125 + 1;
    return {
      key: `${project}-${n}`, boards: [board], summary: `${pick(work, n)} in the ${system}`,
      description, commentText, comments, status: pick(statuses, n).toLowerCase(),
      updated: date(n % 73 + board), created: date(n % 251), resolved: null,
      labels: [pick(labels, n), pick(labels, n + 2)], assignee: n % 9 ? pick(people, n) : null,
      type: n === epic ? "Epic" : n % 4 ? "Task" : "Bug", level: n === epic ? 1 : 0,
      ...(n === epic ? {} : { parent: `${project}-${epic}` }),
    };
  }));
}

type Query = Partial<Omit<IssueSearchQuery, "q">> & { q: string };
export const searchQueries: Query[] = [
  { q: "retry" }, { q: "billing" }, { q: "rendering" }, { q: "idempotent" }, { q: "reconciliation" },
  { q: "webhook retry" }, { q: "latency gateway" }, { q: "staging trace" }, { q: "permission settings" }, { q: "ACCESS workspace" },
  { q: '"cold start"' }, { q: '"feature flag"' }, { q: '"signature mismatch"' }, { q: '"dead letter queue" retries' },
  { q: '"stale lease' }, { q: '"customer confirmed"' }, { q: "café" }, { q: "öffnen" }, { q: "http/2" }, { q: "429" },
  { q: "w" }, { q: "we" }, { q: "web" }, { q: "webh" }, { q: "webho" }, { q: "webhook d" }, { q: "hook dis" },
  { q: "PLAT-803" }, { q: "ops1467" }, { q: "OPS 1467" }, { q: "plat-" }, { q: "OPS-9999" },
  { q: "quasar boundary" }, { q: "zephyr_41" }, { q: "checksum" }, { q: "certificate" }, { q: "rollback" },
  { q: "zzbogus" }, { q: '"never published protocol"' }, { q: "quasar zephyr" }, { q: "@priya" }, { q: "@ram retry" },
  { q: "@alex @priya" }, { q: "staging", filters: [{ field: "labels", values: ["observability"] }] },
  { q: "retry", filters: [{ field: "status", values: ["Review"] }] },
  { q: "canary", filters: [{ field: "assignee", values: ["morgan"] }, { field: "board", values: ["2"] }] },
  { q: "access", filters: [{ field: "labels", values: ["frontend"], op: "isNot" }, { field: "type", values: ["Task"] }] },
  { q: "request", filters: [{ field: "epic", values: ["OPS-126"] }] },
  { q: "save", ordering: "createdAt" }, { q: "", ordering: "updatedAt", filters: [{ field: "status", values: ["Doing"] }] },
];
