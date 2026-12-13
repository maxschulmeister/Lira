import type { Issue } from "@lira/shared/issue-model";
import type { LocalEdit, LocalState } from "./local-data";
import { queueSave } from "./local-database";
import { set } from "./store";

const undo: LocalEdit[] = [],
  redo: LocalEdit[] = [];
/** This tab across reloads (sessionStorage is per tab), so its undo history survives a reload and never reaches another tab.
 *  ponytail: a duplicated tab copies sessionStorage and shares the history; mint a new id on `pageshow` duplicates if that matters. */
const undoTab = (() => {
  try {
    return (sessionStorage["lira:undo-tab"] ??= crypto.randomUUID()) as string;
  } catch {
    return crypto.randomUUID();
  }
})();

/** Takes this tab's steps from the saved data. Returns the counts to show. */
export function loadHistory(local: Pick<LocalState, "undo" | "redo">) {
  undo.splice(0, undo.length, ...local.undo.filter((e) => e.tab === undoTab));
  redo.splice(0, redo.length, ...local.redo.filter((e) => e.tab === undoTab));
  return { undoCount: undo.length, redoCount: redo.length };
}
/** The steps to save. */
export const savedHistory = () => ({ undo: [...undo], redo: [...redo] });
/** Rewrites every step, e.g. when Jira gives a created issue or comment its id. */
export function rewriteHistory(fn: (edits: LocalEdit[]) => LocalEdit[]) {
  for (const list of [undo, redo]) list.splice(0, list.length, ...fn(list));
}
/** Updates the issue in every step's snapshots with a fact that is not an edit (a delivered reminder, a link preview). */
export function rewriteHistoricIssue(key: string, fn: (issue: Issue) => Issue) {
  for (const edit of [...undo, ...redo])
    for (const entry of [...edit.before, ...edit.after])
      if (entry.issue?.key === key) entry.issue = fn(entry.issue);
}
/** Drops the newest step if it is `label` (an edit that can't be undone after all). */
export function forgetLastEdit(label: string) {
  if (undo.at(-1)?.label !== label) return;
  undo.pop();
  set({ undoCount: undo.length });
  queueSave();
}
let lastEditGroup: string | undefined;

export function recordHistoryStep(step: Omit<LocalEdit, "tab">, group?: string) {
  const previous = undo.at(-1);
  if (
    group &&
    group === lastEditGroup &&
    previous &&
    JSON.stringify(previous.keys) === JSON.stringify(step.keys)
  )
    previous.after = step.after;
  else
    undo.push({ tab: undoTab, ...step });
  lastEditGroup = group;
  if (undo.length > 100) undo.shift();
  redo.length = 0;
  set({ undoCount: undo.length, redoCount: 0 });
  queueSave();
}

export function stopGroupingEdits() {
  lastEditGroup = undefined;
}

type Direction = "undo" | "redo";
export function takeHistoryStep(direction: Direction) {
  const stack = direction === "undo" ? undo : redo;
  const edit = stack.pop();
  return edit && { edit, remaining: stack.length };
}

export function finishHistoryStep(direction: Direction, edit: LocalEdit) {
  (direction === "undo" ? redo : undo).push(edit);
  return { undoCount: undo.length, redoCount: redo.length };
}
