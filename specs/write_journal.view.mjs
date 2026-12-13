export const title = "Lira accepted write recovery";
export const state = v => ({
  Storage: v.durable ? v.done ? "Completed" : "Durable, pending" : "Not accepted",
  Client: v.acked ? "Acknowledged" : "Waiting for acknowledgement",
  Worker: v.phase,
  Jira: `${v.mutations} mutations`,
  Upload: v.bytes ? "Bytes retained" : "No bytes",
});
export const step = action => ({
  Commit: "commit request and bytes", Ack: "acknowledge client", Start: "record send intent or reconcile",
  JiraApplies: "Jira applies mutation", Complete: "save result, release bytes", Crash: "process dies", Idle: "no work",
}[action] ?? action);
export const group = v => v.mutations > 1 || (v.acked && !v.durable) || (v.durable && !v.done && !v.bytes) ? "error" : v.done ? "done" : "active";
export const colors = { active: "blue", done: "teal", error: "pink" };
