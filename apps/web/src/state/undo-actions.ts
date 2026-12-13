import { copyIssueField, isIssueField } from "@lira/shared/issue-model";
import { navigate, ui } from "../features/navigation/app-navigation";
import { dismissNotificationsWithout } from "./app-notifications";
import { send } from "./jira-sync";
import { currentKey, hasPendingWrite } from "./browser-outbox";
import type { LocalEdit, Snapshot } from "./local-data";
import { queueSave } from "./local-database";
import { countEdit, isLocalIssue, markStale, restoreSnapshots, snapshot } from "./local-edits";
import { get, set } from "./store";
import { finishHistoryStep, stopGroupingEdits, takeHistoryStep } from "./undo-history";

function restore(edit: LocalEdit, snapshots: Snapshot[]) {
  stopGroupingEdits();
  const [from, to] =
    snapshots === edit.before ? [edit.after, edit.before] : [edit.before, edit.after];
  const current = edit.keys.map(snapshot);
  if (get().writable)
    snapshots = edit.keys.map((key, index) => {
      const target = snapshots[index]!,
        now = current[index]!,
        before = edit.before[index]!,
        after = edit.after[index]!;
      if (!target.issue || !now.issue) return target;
      const changed = (a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined, field: string) =>
        JSON.stringify(a?.[field]) !== JSON.stringify(b?.[field]);
      const issue = { ...now.issue };
      for (const field of new Set([
        ...Object.keys(before.issue ?? {}),
        ...Object.keys(after.issue ?? {}),
      ]))
        if (isIssueField(field) && changed(before.issue, after.issue, field))
          copyIssueField(issue, target.issue, field);
      const full =
        now.full && target.full ? { ...now.full, fields: { ...now.full.fields } } : target.full;
      // Comment edits and deletes live in commentStates; once Jira has them, undo needs the comment list back too.
      const commentEdit = changed(before.issue, after.issue, "commentStates");
      if (full && now.full)
        for (const field of new Set([
          ...Object.keys(before.full?.fields ?? {}),
          ...Object.keys(after.full?.fields ?? {}),
        ]))
          if (
            changed(before.full?.fields, after.full?.fields, field) ||
            (field === "comment" && commentEdit)
          )
            full.fields[field] = target.full!.fields[field];
      return { ...target, issue, full };
    });
  for (const key of edit.keys)
    try {
      const prefix = `lira:resource-draft:${get().namespace}:${key}:`;
      for (const name of Object.keys(localStorage))
        if (name.startsWith(prefix)) localStorage.removeItem(name);
    } catch {}

  for (const key of edit.keys) countEdit(key);
  restoreSnapshots(edit.keys, snapshots);
  ui.send({ type: "overlay.close" });
  send(edit.keys.map((key, index) => [key, from[index]!, to[index]!]));
  for (const key of edit.keys)
    if (get().issues.has(key) && !isLocalIssue(key) && !hasPendingWrite(key)) markStale(key);
  const { selected, issues } = get();
  if (selected && !issues.has(selected)) navigate({ selected: null, panel: false });
}
/** Jira can't restore a deleted issue; undo or redo would only create a copy under a new key. Issues made here (PREFIX-NEWn) can be re-created. */
function revivesJiraIssue(edit: LocalEdit, target: Snapshot[]) {
  const source = target === edit.before ? edit.after : edit.before;
  return (
    get().writable &&
    edit.keys.some(
      (key, index) => target[index]?.issue && !source[index]?.issue && !/-NEW\d+$/.test(key),
    )
  );
}
export function undoEdit() {
  const step = takeHistoryStep("undo");
  if (!step) return;
  const { edit, remaining } = step;
  if (revivesJiraIssue(edit, edit.before)) {
    set({
      undoCount: remaining,
      perf: `Can't undo ${edit.label}: Jira can't restore deleted issues.`,
    });
    queueSave();
    return;
  }
  restore(edit, edit.before);
  set({ ...finishHistoryStep("undo", edit), perf: `Undid ${edit.label}` });
  // Undoing a create removes the issue its toast offers to open.
  dismissNotificationsWithout((key) => get().issues.has(currentKey(key)));
  queueSave();
}
export function redoEdit() {
  const step = takeHistoryStep("redo");
  if (!step) return;
  const { edit, remaining } = step;
  if (revivesJiraIssue(edit, edit.after)) {
    set({
      redoCount: remaining,
      perf: `Can't redo ${edit.label}: Jira can't restore a deleted issue; create it again to get a new key.`,
    });
    queueSave();
    return;
  }
  restore(edit, edit.after);
  set({ ...finishHistoryStep("redo", edit), perf: `Redid ${edit.label}` });
  queueSave();
}
