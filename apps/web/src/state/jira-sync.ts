import { fetchApi } from "../lib/profile";
import { getIssueField, type Full, type Issue, type IssueDraft } from "@localboard/shared/issue-model";
import { normalizeDocument } from "@localboard/shared/document";
/** Converts optimistic edits to submissions and applies Jira results. The server owns accepted writes;
 * browser storage retains drafts, local-only data and undo. Reopening follows server receipts before replaying drafts. */
import type { LocalChange, LocalState } from "./local-data";
import { type Answer } from "./outbox";
import { connectBrowserOutbox } from "./browser-outbox";
import { aliasAttachments, settleUploads } from "./jira-media";
import { opsFor, namesKey, renameCommentIds, renameIds, type Op, type Side } from "@localboard/shared/jira-ops";
import { jiraCommentId } from "../features/media/media-edits";
import {
  adoptJira,
  forgetIssue,
  installChanges,
  releaseAttachments,
  releaseJiraFields,
  renameIssue,
  retainPendingOps,
  snapshot,
  savedChanges,
} from "./local-edits";
import { rewriteHistory } from "./undo-history";
import { jiraAnswered, rekeyNotification, showNotification } from "./app-notifications";
import { returnRejectedComment } from "../features/comments/rejected-comment";
import { removeFocusKey, renameFocusKey } from "../lib/focus-store";
import { navigate } from "../features/navigation/app-navigation";
import { openSettings } from "../features/navigation/settings-nav";
import { flushLocalChanges, queueSave } from "./local-database";
import { forgetWriteReceipt } from "./write-receipts";
import { get, set } from "./store";
import { forgetSelectionCreate } from "./selection-create";
import { refreshBoards } from "./server-data";

/** The URLs of an issue's Jira remote links, or undefined if they can't be read. */
async function jiraLinks(key: string) {
  try {
    const response = await fetchApi(`/api/issues/${encodeURIComponent(key)}`);
    if (!response.ok) return;
    const full: Full = await response.json();
    return new Set((full.remotelinks ?? []).map((l) => l.url));
  } catch {}
}

const { writes, recoverWrites } = connectBrowserOutbox({
  uploadsOnly: (key) => releaseAttachments(key),
  answered,
  beforeRecovered,
  // The app's own sprint write answered: read the board list again rather than wait for a push (qa-planning-4).
  boardsChanged: () => void refreshBoards().catch(() => {}),
  moved: (from, to) => {
    if (get().issues.has(from)) rekey(from, to);
  },

});
/** Compare retained drafts with a fresh server read after receipt recovery, rather than replaying accepted operations. */
async function beforeRecovered(answer: Answer) {
  const key = answer.result.key ?? answer.key;
  let response: Response;
  for (;;) {
    try {
      response = await fetchApi(`/api/issues/${encodeURIComponent(key)}/ops`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ops: [] }),
      });
      if (response.ok) break;
    } catch { /* The receipt and drafts remain available until the server can read Jira again. */ }
    set({ writeError: { key, text: "Saved to LocalBoard. Waiting to compare retained drafts with Jira…", retrying: true } });
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const remote: Answer["result"] = await response.json();
  const desired = snapshot(get().issues.has(answer.key) ? answer.key : key);
  if (!remote.issue || !desired.issue) return;
  const ids = new Map(Object.entries(answer.result.created ?? {}));
  const retained = renameCommentIds(renameIds(desired, ids), ids);
  const change = savedChanges().find(change => change.key === answer.key || change.key === key);
  const fields = Object.fromEntries((change?.issueFields ?? []).map(field => [field, getIssueField(retained.issue!, field)]));
  const originalComments = remote.full?.fields.comment?.comments ?? [];
  const localComments = retained.full?.fields.comment?.comments ?? [];
  const localById = new Map(localComments.map(comment => [comment.id, comment]));
  const after: Side = {
    issue: { ...remote.issue, ...fields, commentStates: retained.issue?.commentStates, mediaEdits: retained.issue?.mediaEdits },
    ...(remote.full ? { full: { ...remote.full, fields: {
      ...remote.full.fields,
      ...(change?.fullFields.includes("description") ? { description: retained.full?.fields.description } : {}),
      comment: { ...remote.full.fields.comment, comments: [
        ...originalComments.map(comment => localById.get(comment.id) ?? comment),
        ...localComments.filter(comment => !originalComments.some(remote => remote.id === comment.id) &&
          (comment.id.startsWith("local-") || retained.issue?.commentStates?.[comment.id]?.body)),
      ] },
    } } } : {}),
  };
  let ops = opsFor({ issue: remote.issue, ...(remote.full ? { full: remote.full } : {}) }, after, get().issues);
  // Accepted values belong to the server, including values Jira changed again since. Only newer drafts are submitted.
  const submitted = renameCommentIds(renameIds(answer.ops, ids), ids);
  ops = ops.flatMap((op): Op[] => {
    if (op.op === "fields") {
      const accepted = Object.assign({}, ...submitted.flatMap(old => old.op === "fields" || old.op === "create" ? [old.fields] : []));
      const fields = Object.fromEntries(Object.entries(op.fields).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(accepted[field])));
      if (!("description" in fields)) {
        delete fields.descriptionBase;
        delete fields.descriptionBaseDigest;
      }
      return Object.keys(fields).length ? [{ op: "fields", fields }] : [];
    }
    return submitted.some(old => JSON.stringify(old) === JSON.stringify(op)) ? [] : [op];
  });
  answer.result = { ...answer.result, ...remote, created: answer.result.created, error: answer.result.error, unsettled: remote.unsettled };
  writes.enqueue(answer.key, ops);
}
/** Image comments Jira already has; a replay re-sends only the rest. */
const jiraImageComments = (edits: Issue["mediaEdits"]) =>
  edits &&
  Object.fromEntries(
    Object.entries(edits).map(([id, edit]) => [
      id,
      { ...edit, comments: edit.comments?.filter((c) => jiraCommentId(c.id)) },
    ]),
  );
export function send(changes: [string, Side, Side][]) {
  if (!get().writable) return;
  // A change that queued no write (nothing to send, or a redo that only cancelled a held comment delete) gets no answer
  // for adopt() to settle, so its Jira fields would stay pinned over every refresh: Jira's copy owns them again (R2-comments-D1).
  for (const key of writes.queue(changes, get().issues))
    if (releaseJiraFields(key)) {

      queueSave();
    }
  writes.flush();
}
function applyJiraResult(...args: Parameters<typeof adoptJira>) {
  const deleted = adoptJira(...args);
  if (deleted !== undefined) syncEffects?.issuesDeleted([deleted]);
}
/** Applies Jira's answer to a write: new keys and comment ids, Jira's copy (or a rollback), and what to tell the user. */
function answered({ key: sent, ops, result, created, refused, describes, requestId }: Answer) {
  if (created.has(sent)) {
    forgetSelectionCreate(sent);
    rekey(sent, created.get(sent)!);
    jiraAnswered(sent, created.get(sent));
  }
  // A deleted issue (full null) takes its upload slots with it.
  if (result.full !== undefined && result.key) settleUploads(result.key, result.full);
  // New comment ids too, so undo and redo address the comment Jira now has.
  const comments = new Map([...created].filter(([from]) => from !== sent));
  if (comments.size) {
    rewriteHistory((edits) => renameCommentIds(edits, comments));
    // An image thread keeps its place on the image under the Jira comment id.
    const key = result.key ?? sent,
      issue = get().issues.get(key);
    if (issue?.mediaEdits) {
      set({
        issues: new Map(get().issues).set(key, {
          ...issue,
          mediaEdits: renameCommentIds(issue.mediaEdits, comments),
        }),
      });

      queueSave();
    }
  }
  // A rejected link or parent naming an issue created here leaves that issue in Jira on its own: say which.
  const orphans =
    ops[0]?.op === "create"
      ? []
      : [...new Set(Object.values(writes.keys()))].filter((created) =>
          JSON.stringify(ops).includes(`"${created}"`),
        );
  if (result.error) {
    const hasRejectedComment = ops.some((op) => op.op === "comment" && !created.has(op.ref));
    const safetyNote = refused
      ? "Your draft was restored in the composer."
      : hasRejectedComment
        ? "Your comment was kept in the composer."
        : describes
          ? "Your edits are kept in the editor."
          : "Reverted to Jira's current value.";
    const reason = result.error.endsWith(".") ? result.error : `${result.error}.`;
    const isAuth = /\b401\b|API token/i.test(result.error);
    showNotification({
      text: `Jira did not save the change to ${result.key ?? sent}`,
      detail: `${reason} ${safetyNote}${orphans.length ? ` ${orphans.join(", ")} was created in Jira, but not linked.` : ""}`,
      ...(isAuth ? { action: { label: "Update token", onClick: () => openSettings("connection") } } : {}),
      error: true,
    });
  }
  // A comment Jira refused goes back into its composer, so the text is never lost (R2-comments-D4).
  if (result.error)
    for (const op of ops)
      if (op.op === "comment" && !created.has(op.ref))
        returnRejectedComment({ key: result.key ?? sent, parentId: op.parentId, body: op.body });
  applyJiraResult(result.key ?? sent, result, !!result.error, created, describes);
  for (const other of result.others ?? [])
    applyJiraResult(other.key, { issue: other, error: result.error }, false, created);
  for (const gone of result.gone ?? []) applyJiraResult(gone, { issue: null }, false, created);
  if (refused) {
    syncEffects?.restoreSelection(sent);
    discard(sent);
  }
  const key = result.key ?? sent;
  if (requestId) {
    queueSave();
    void flushLocalChanges().then(() => forgetWriteReceipt(requestId));
  }
  set({
    pendingWrites: writes.pending(),
    ...(result.error
      ? { writeError: { key, text: result.error } }
      : get().writeError?.key === key || get().writeError?.key === sent
        ? { writeError: null }
        : {}),
  });
}
/** Drops an issue made here that Jira refused to create, so no ghost stays or is created again after reload (R1-D24). */
function discard(key: string, reopen = true) {
  const issue = get().issues.get(key),
    description = get().full.get(key)?.fields.description;
  const issues = new Map(get().issues),
    full = new Map(get().full);
  issues.delete(key);
  full.delete(key);
  forgetIssue(key);
  jiraAnswered(key);

  set({ issues, full });
  if (get().selected === key) navigate({ selected: null, panel: false });
  removeFocusKey(key);
  queueSave();
  // The composer comes back with what was typed, so a create Jira refuses loses nothing (R2-comments-D3), as Linear's
  // opens again on a failed submit (`restoreFailedSubmission`). Over another dialog, it comes back once that one closes.
  if (reopen && issue)
    syncEffects?.reopenComposer({
      title: issue.summary,
      descriptionDoc: description ? normalizeDocument(description) : undefined,
      attachments: issue.attachments,
      resources: issue.resources,
      status: issue.status,
      type: issue.type,
      priority: issue.priority,
      assignee: issue.assignee,
      labels: issue.labels,
      parent: issue.parent,
      project: issue.project,
      due: issue.due,
      milestones: issue.milestones,
      sprintIds: issue.sprintIds,
    });
}
export const dismissWriteError = () => set({ writeError: null });
/** A new issue's app key becomes Jira's key everywhere: issues, references, undo history and queued writes. */
function rekey(from: string, to: string) {
  const ids = new Map([[from, to]]),
    mentions = (v: unknown) => namesKey(v, from);
  const { issues, full } = renameIssue(from, to);

  const label = new RegExp(`${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\d)`, "g");
  rewriteHistory((edits) =>
    edits.map((edit) =>
      mentions(edit) ? { ...renameIds(edit, ids), label: edit.label.replace(label, to) } : edit,
    ),
  );
  writes.rename(from, to);
  retainPendingOps(to, writes.pendingOps(to));
  set({ issues, full });
  // Saved at once: other tabs wait for this move to send their edits of the issue (sync check 7).
  queueSave();
  rekeyNotification(from, to);
  if (get().selected === from) navigate({ selected: to });
  renameFocusKey(from, to);
}
/** Takes up key moves another tab saved for issues it created (app key → Jira key). Returns whether any was new. */
export const learnKeys = (keys?: Record<string, string>) => writes.learnKeys(keys);

/** The app key → Jira key moves to save. */
export const keyMoves = () => writes.keys();
/** Writes not yet sent, so leaving the page would lose them until the next load. */
export const unsentWrites = () => writes.unsent();
/** Drops the writes queued for `key` (Jira already has the version shown). */
export const cancelWrites = (key: string) => writes.cancel(key);

type SyncEffects = {
  issuesDeleted: (keys: string[]) => void;
  restoreSelection: (key: string) => void;
  reopenComposer: (draft: IssueDraft) => void;
};
let syncEffects: SyncEffects | undefined;

/** Puts retained drafts over the mirror and restores issue IDs. Call after resetLocalEdits, before showing issues. */
export function restartSync(
  local: Pick<LocalState, "changes" | "keys">,
  inJira: Map<string, Issue>,
  issues: Map<string, Issue>,
  full: Map<string, Full>,
  writable: boolean,
  effects: SyncEffects,
) {
  syncEffects = effects;
  installChanges(local.changes, issues, full, inJira, writable);
  writes.restoreKeys(local.keys);
}
/** Once the loaded issues are set and saving has started: sends again what Jira hasn't taken of `saved`. */
export async function resumeSync(saved: LocalChange[], boot: ReadonlyMap<string, Issue>) {
  let recoveredKeys = new Set<string>();
  if (get().writable) {
    try { recoveredKeys = await recoverWrites(); }
    catch (error) {
      showNotification({ text: error instanceof Error ? error.message : "Could not recover saved Jira writes. Reload to retry." });
      return;
    }
  }
  // Old browser data and not-yet-submitted drafts are preserved. Accepted operations are recovered by receipt.
  // An override for an issue Jira no longer has is not re-created; only issues made here are. Deletes are never replayed.
  const replay = async (inJira: ReadonlyMap<string, Issue>) =>
    send(
      await Promise.all(
        saved
          .filter(
            (change) =>
              !recoveredKeys.has(change.key) &&
              change.issue &&
              (change.created || inJira.has(change.key)),
          )
          .map(async (change): Promise<[string, Side, Side]> => {
            const after = snapshot(change.key),
              known = inJira.get(change.key),
              f = after.full;
            const full = f && {
              ...f,
              fields: {
                ...f.fields,
                description: change.fullFields.includes("description")
                  ? f.descriptionBase
                  : f.fields.description,
                comment: {
                  ...f.fields.comment,
                  comments: (f.fields.comment?.comments ?? []).filter(
                    (c) => !String(c.id).startsWith("local-"),
                  ),
                },
              },
            };
            // The mirror has no remote links: only links Jira lacks are sent again, and none are removed (R1-D1).
            const links =
              !change.created &&
              change.issueFields.includes("resources") &&
              after.issue?.resources?.some((r) => r.kind !== "document")
                ? await jiraLinks(change.key)
                : undefined;
            // Only fields still owned locally differ from Jira; the rest already match, so they send nothing.
            const remoteFields = Object.fromEntries(
              change.issueFields.map((field) => [
                field,
                field === "attachments"
                  ? aliasAttachments(change.key, known?.attachments ?? [])
                  : field === "mediaEdits"
                    ? jiraImageComments(after.issue?.mediaEdits)
                    : field === "resources"
                      ? after.issue?.resources?.filter(
                          (r) => r.kind === "document" || !r.url || !links || links.has(r.url),
                        )
                      : known
                        ? getIssueField(known, field)
                        : undefined,
              ]),
            );
            return [
              change.key,
              change.created
                ? {}
                : { issue: after.issue ? { ...after.issue, ...remoteFields } : known, full },
              after,
            ];
          }),
      ),
    );
  if (get().writable) { writes.flush(); await replay(boot); }
}
