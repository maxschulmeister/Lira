import { replaceEqualDeep } from "@tanstack/query-core";
import { updateIssueMap } from "@lira/shared/board-membership";
import type { SearchText } from "@lira/shared/issue-search-text";
import {
  copyFullField,
  copyIssueField,
  FULL_EDITABLE_FIELDS,
  isFullEditableField,
  isIssueField,
  MIRRORED_ISSUE_FIELDS,
  pickFullFields,
  pickIssueFields,
  type CommentState,
  type Full,
  type FullEditableField,
  type FullFields,
  type Issue,
  type IssueField,
} from "@lira/shared/issue-model";
/**
 * Issue state and optimistic edits: what the store shows is Jira's copy with this browser's edits on top.
 *
 * This module alone knows which fields of an issue are edited here and not yet Jira's (the ledger below). It applies
 * local edits, lays every read from Jira (the property poll, a full record, a write's answer, the saved data at load)
 * under them, moves them when Jira assigns a created issue its key, and hands what must survive a reload to the saved
 * data. Callers never see the ledger: they ask questions (`isLocalIssue`, `hasLocalJiraChanges`) or say what happened.
 */
import type { PropertyEntries } from "@lira/shared/property-poll";
import { adfToText } from "./document-text";
import { visibleCommentTotal } from "@lira/shared/comment-thread";
import { normalizeDocument } from "@lira/shared/document";
import { rollbackActivity, recordActivity } from "../features/issue/issue-activity";
import { aliasAttachments, uploadedAttachments } from "./jira-media";
import { JIRA_ISSUE_FIELDS, namesKey, renameIds, type Op } from "@lira/shared/jira-ops";
import type { LocalChange, Snapshot } from "./local-data";
import type { WriteResult } from "./outbox";
import { get, ME, set } from "./store";
import { creatingIssue, hasPendingWrite, holdsCommentDelete, holdsCommentDeletes, draftEditorId } from "./browser-outbox";
import { queueSave } from "./local-database";
import { internIssue } from "./issue-intern";

const MAX_FULL_CACHE = 16;

function withBoundedFull(current: Map<string, Full>, key: string, full: Full, selected: string | null): Map<string, Full> {
  const next = new Map(current);
  next.delete(key);
  next.set(key, full);
  if (next.size <= MAX_FULL_CACHE) return next;
  for (const [candidate, value] of next) {
    if (next.size <= MAX_FULL_CACHE) break;
    if (
      candidate === key ||
      candidate === selected ||
      createdKeys.has(candidate) ||
      fullFields.get(candidate)?.size ||
      hasPendingWrite(candidate) ||
      value.descriptionRejected !== undefined
    )
      continue;
    next.delete(candidate);
  }
  return next;
}

const now = () => new Date().toISOString();
/** Issue fields (`Issue`) and record fields (`Full.fields`) edited here and not yet Jira's, per issue. */
const localFields = new Map<string, Set<IssueField>>(),
  fullFields = new Map<string, Set<FullEditableField>>();
/** Issues edited here (saved with the local data), and issues created here that Jira hasn't keyed yet. */
const changedKeys = new Set<string>(),
  createdKeys = new Set<string>();
/** Issues whose cached full record is older than Jira's: the next load reads it again. */
const needsFullRefresh = new Set<string>();
/** Local edits per issue in this tab, so a slow read can tell whether the issue was edited meanwhile. */
const editCounts = new Map<string, number>();
/** Issues whose live projection supplied search text (including an empty description). */
const withPropertyText = new Set<string>();
const heldEntries = new Set<string>(),
  heldRemovals = new Set<string>(),
  heldFullRefreshes = new Set<string>();

/** Once a local hold clears, re-read the mirror even if the revision has stayed the same. */
export function needsPropertySnapshot() {
  if (!creatingIssue())
    for (const key of heldEntries)
      if (get().issues.has(key) || !changedKeys.has(key)) return true;
  for (const key of heldRemovals)
    if (!createdKeys.has(key) && !hasPendingWrite(key)) return true;
  for (const key of heldFullRefreshes)
    if (!fullFields.get(key)?.size) return true;
  return false;
}

export function patchIssue(key: string, patch: Partial<Issue>) {
  refusals.delete(key);
  const state = get(),
    i = state.issues.get(key);
  if (i) {
    const prior = i.activity ?? [],
      activity = recordActivity(prior, i, patch, ME, now(), () => crypto.randomUUID(), state.writable ? "jira" : "local");
    if (activity !== prior) patch = { ...patch, activity: [...activity] };
    localFields.set(
      key,
      new Set([...(localFields.get(key) ?? []), ...Object.keys(patch).filter(isIssueField), "updated"]),
    );
    set({ issues: updateIssueMap(state.issues, [[key, { ...i, ...patch, updated: now() }]]) });
  }
}
/** Edits fields of the issue's full record (description, comments). */
export function patchFields(
  key: string,
  fn: (fields: FullFields) => Partial<Pick<FullFields, FullEditableField>>,
) {
  refusals.delete(key);
  const state = get(),
    f = state.full.get(key);
  if (f) {
    const patch = fn(f.fields),
      // The first unsent description edit remembers Jira's text it started from.
      base =
        "description" in patch && !fullFields.get(key)?.has("description")
          ? { descriptionBase: f.fields.description }
          : {};
    fullFields.set(
      key,
      new Set([...(fullFields.get(key) ?? []), ...Object.keys(patch).filter(isFullEditableField)]),
    );
    set({
      full: new Map(state.full).set(key, { ...f, ...base, fields: { ...f.fields, ...patch } }),
    });
  }
}
/** The issue was edited here: its change is saved with the local data. */
export const markChanged = (key: string) => void changedKeys.add(key);
/** Counts an edit (undo and redo included), so `editCount` tells a slow read it was overtaken. */
export const countEdit = (key: string) => void editCounts.set(key, (editCounts.get(key) ?? 0) + 1);
export const editCount = (key: string) => editCounts.get(key);
/** A new issue made here (PREFIX-NEWn), until Jira keys it. */
export const markCreated = (key: string) => void createdKeys.add(key);
export const isLocalIssue = (key: string) => createdKeys.has(key);
/** Whether the issue has edits Jira doesn't have yet, so restoring Jira's copy would change something. */
export const hasLocalJiraChanges = (key: string) =>
  [...(localFields.get(key) ?? [])].some((field) => JIRA_ISSUE_FIELDS.includes(field as never)) ||
  !!fullFields.get(key)?.size ||
  hasPendingWrite(key);
export function hasWorkspaceSearchEdits() {
  if (createdKeys.size || get().pendingWrites) return true;
  for (const key of localFields.keys()) if (hasLocalJiraChanges(key)) return true;
  for (const fields of fullFields.values()) if (fields.size) return true;
  return false;
}
export function clearLocalEdits(key: string) {
  localFields.set(key, new Set());
  fullFields.set(key, new Set());
  needsFullRefresh.delete(key);
}

export const snapshot = (key: string): Snapshot => ({
  issue: get().issues.get(key),
  full: get().full.get(key),
  issueFields: [...(localFields.get(key) ?? [])],
  fullFields: [...(fullFields.get(key) ?? [])],
});
/** Puts issues back as `snapshots` (one per key) describe them. */
export function restoreSnapshots(keys: string[], snapshots: Snapshot[]) {
  const issues = new Map(get().issues),
    full = new Map(get().full);
  keys.forEach((key, index) => {
    const snapshot = snapshots[index]!;
    refusals.delete(key);
    if (snapshot.issue) issues.set(key, snapshot.issue);
    else issues.delete(key);
    if (snapshot.full) full.set(key, snapshot.full);
    else full.delete(key);
    if (snapshot.issueFields) localFields.set(key, new Set(snapshot.issueFields));
    if (snapshot.fullFields) fullFields.set(key, new Set(snapshot.fullFields));
  });
  set({ issues, full });
}

// --- Reads from Jira ---

/** Jira's remote links as link resources. A writable site takes Jira's set (unless a write is queued); a read-only one only adds links it lacks. */
export function withJiraLinks(
  resources: Issue["resources"],
  links: { url: string; title: string }[] | undefined,
  replace: boolean,
): Issue["resources"] {
  if (!links) return resources;
  const list = resources ?? [];
  if (!links.length && !list.length) return resources;
  const jira = new Map(links.map((l) => [l.url, l])),
    have = new Set<string>();
  const kept = list.flatMap((r) => {
    if (r.kind === "document" || !r.url) return [r];
    const link = jira.get(r.url);
    if (!link) return replace ? [] : [r];
    have.add(r.url);
    return [{ ...r, title: link.title }];
  });
  const at = now();
  return [
    ...kept,
    ...links
      .filter((l) => !have.has(l.url))
      .map((l) => ({
        id: crypto.randomUUID(),
        kind: "link" as const,
        url: l.url,
        title: l.title,
        updated: at,
      })),
  ];
}

/**
 * Lays one property poll under the local edits. Returns the issues to show (undefined: nothing changed), issues Jira
 * deleted, and issues whose cached full record went stale (marked for a reload).
 */
export function mergeProperties(entries: PropertyEntries, authoritative = false) {
  heldEntries.clear();
  heldRemovals.clear();
  for (const key of heldFullRefreshes)
    if (!Object.hasOwn(entries, key)) heldFullRefreshes.delete(key);
  const removed = authoritative || Object.keys(entries).length
    ? [...get().issues.keys()].filter((key) => !Object.hasOwn(entries, key))
    : [];
  return mergePropertiesDelta(entries, removed);
}

export function mergePropertiesDelta(entries: PropertyEntries, removed: string[]) {
  const state = get();
  const updates: [string, Issue][] = [],
    removals: string[] = [];
  const stale: string[] = [],
    deleted: string[] = [];
  for (const [key, entry] of Object.entries(entries)) {
    const issue = state.issues.get(key);
    heldRemovals.delete(key);
    // The mirror's projection always sends a description (an empty one too). A row without one carries no search text, so it
    // neither clears the text nor stops the deferred search text from filling it in.
    const carriesText = "description" in entry;
    if (carriesText) withPropertyText.add(key);
    const { errors: _errors, ...extra } = entry;
    const patch: Partial<Issue> = extra;
    // The row is the mirror's whole projection: a mirrored field it no longer sends (a parent, priority or estimate cleared in
    // Jira, a pull request number not read for a new count) is gone, not kept from an earlier poll or the saved data (BJ-394).
    // Fields edited here stay (below); enrichment's and this browser's own fields are never in the list.
    if (issue)
      for (const field of MIRRORED_ISSUE_FIELDS)
        if (!(field in extra) && (carriesText || (field !== "description" && field !== "commentText"))) patch[field] = undefined;
    if (issue?.remoteLinks?.length && !("remoteLinks" in extra) && extra.links) {
      const kept = issue.remoteLinks.filter((url) => extra.links!.includes(url));
      patch.remoteLinks = kept.length ? kept : undefined;
    }
    // Read-only sites keep their local attachments; only a writable site's list comes from Jira.
    if (state.writable && extra.attachments)
      extra.attachments = aliasAttachments(key, extra.attachments, issue?.attachments);
    else delete extra.attachments;
    if (!issue) {
      // A new Jira issue, a board's next page on its first sync (BJ-338), or one kept on no board (BJ-341), in every tab:
      // local-only editing too. A missing key with a local change is a local delete (issue-actions `record` marks it), and
      // stays deleted. While a create is in flight its new key may arrive here first; the write's answer adds it with the
      // local fields intact.
      if (extra.key === key) {
        if (changedKeys.has(key) || creatingIssue()) heldEntries.add(key);
        else {
          heldEntries.delete(key);
          updates.push([key, internIssue(extra)]);
        }
      }
      continue;
    }
    heldEntries.delete(key);
    const refreshWasHeld = heldFullRefreshes.delete(key);
    // Edited in Jira: the cached description and comments are stale, so a later edit would overwrite Jira's newer text.
    if (state.writable && state.full.has(key) && extra.updated && (refreshWasHeld || extra.updated !== issue.updated)) {
      // With a local edit still unsent, look again once its write lands (the write's refresh notifies), or the change is never read (R2-D1).
      if (fullFields.get(key)?.size) {
        heldFullRefreshes.add(key);
      }
      else stale.push(key);
    }
    const local = localFields.get(key) ?? new Set();
    for (const field of local) delete patch[field];
    if (local.has("status")) {
      delete extra.statusSince;
      delete extra.started;
    }
    const next = replaceEqualDeep(issue, internIssue({ ...issue, ...extra }));
    if (next !== issue) updates.push([key, next]);
  }
  // Issues deleted in Jira, or moved off every board. Writes still in flight keep theirs.
  for (const key of removed) {
    heldEntries.delete(key);
    heldFullRefreshes.delete(key);
    if (state.writable) {
      withPropertyText.delete(key);
      if (createdKeys.has(key) || hasPendingWrite(key)) heldRemovals.add(key);
      else {
        heldRemovals.delete(key);
        if (!state.issues.has(key)) continue;
        // Gone from Jira, so its local overrides go too; a saved tombstone would otherwise send a delete after reload.
        removals.push(key);
        changedKeys.delete(key);

        localFields.delete(key);
        fullFields.delete(key);
        deleted.push(key);
      }
    }
  }
  for (const key of stale) needsFullRefresh.add(key);
  const issues = updates.length || removals.length ? updateIssueMap(state.issues, updates, removals) : undefined;
  return { issues, deleted, stale };
}

/** Whether the issue's full record must be read: never for an issue made here, else when missing, stale or `force`d. */
export const needsFull = (key: string, force = false) =>
  !createdKeys.has(key) && (!get().full.has(key) || needsFullRefresh.has(key) || force);
/** Reads the issue's full record again on its next load. */
export const markStale = (key: string) => void needsFullRefresh.add(key);

/** Lays an issue's Jira record under the local field edits and shows it. */
export function mergeFull(key: string, record: Full) {
  let full: Full = record;
  // A comment whose delete waits out the undo window (an undone add) stays hidden until Jira drops it.
  if (holdsCommentDeletes() && Array.isArray(full.fields.comment?.comments))
    full = {
      ...full,
      fields: {
        ...full.fields,
        comment: {
          ...full.fields.comment,
          comments: full.fields.comment.comments.filter((c) => !holdsCommentDelete(String(c.id))),
        },
      },
    };
  const state = get(),
    local = state.full.get(key);
  if (local)
    for (const field of fullFields.get(key) ?? []) {
      if (field === "comment") {
        const comments = [
          ...(full.fields.comment?.comments ?? []),
          ...(local.fields.comment?.comments ?? []).filter((c) =>
            String(c.id).startsWith("local-"),
          ),
        ];
        full = {
          ...full,
          fields: {
            ...full.fields,
            comment: { ...full.fields.comment, comments, total: comments.length },
          },
        };
      } else {
        const fields: FullFields = { ...full.fields };
        copyFullField(fields, local.fields, field);
        full = { ...full, fields };
      }
    }
  // A refused description, and the base of one still unsent, outlive Jira's copy.
  if (local?.descriptionRejected)
    full = {
      ...full,
      descriptionRejected: local.descriptionRejected,
      descriptionError: local.descriptionError,
    };
  if (local?.descriptionBase !== undefined && fullFields.get(key)?.has("description"))
    full = { ...full, descriptionBase: local.descriptionBase };
  needsFullRefresh.delete(key);
  const issue = state.issues.get(key);
  if (issue) {
    const resources = hasPendingWrite(key)
      ? issue.resources
      : withJiraLinks(issue.resources, full.remotelinks, state.writable);
    const candidate: Issue = {
      ...issue,
      ...(resources !== issue.resources ? { resources } : {}),
      ...(full.fields.comment
        ? {
            comments: visibleCommentTotal(
              full.fields.comment.total ?? (full.fields.comment.comments ?? []).length,
              full.fields.comment.comments ?? [],
              issue.commentStates,
            ),
          }
        : {}),
      ...(!localFields.get(key)?.has("description") &&
      (issue.description !== undefined || state.searchTextStatus !== "idle")
        ? { description: adfToText(full.fields.description) }
        : {}),
    };
    const next = replaceEqualDeep(issue, candidate);
    set({
      full: withBoundedFull(state.full, key, full, state.selected),
      ...(next !== issue ? { issues: updateIssueMap(state.issues, [[key, next]]) } : {}),
    });
  }
}

// --- Writes to Jira ---

/**
 * A change queued no write (nothing to send, or a redo that only cancelled a held comment delete): no answer will settle
 * it, so Jira's copy owns its Jira fields again (R2-comments-D1). Returns whether anything was released.
 */
export function releaseJiraFields(key: string) {
  if (
    createdKeys.has(key) ||
    !(fullFields.get(key)?.size || JIRA_ISSUE_FIELDS.some((field) => localFields.get(key)?.has(field)))
  )
    return false;
  fullFields.delete(key);
  for (const field of JIRA_ISSUE_FIELDS) localFields.get(key)?.delete(field);
  needsFullRefresh.add(key);
  return true;
}
/** The issue's only write was its uploads, which Jira now has. */
export const releaseAttachments = (key: string) => void localFields.get(key)?.delete("attachments");

/** Refusals whose answer came without Jira's copy (the server's read of it failed), with Jira's reason: the next copy read
 *  rolls the issue back as that answer would have (BJ-352). A new edit of the issue drops it: that edit's own write settles
 *  the issue, and a copy read meanwhile must not roll the new edit back as refused. */
const refusals = new Map<string, string>();
/**
 * A refused write settles the same way whether or not its answer carries Jira's copy (BJ-352). Without one, the edit's fields
 * go back to Jira's ownership now, so nothing is sent again on its own (a reload replays only fields still local); a refused
 * description stays held beside it, as with a copy (R2-D2); and the copy the outbox reads next (the answer's `unsettled`)
 * rolls the shown values back. A refused create goes with its issue instead (jira-sync `refused`).
 */
function settleRefusal(key: string, error: string, describes: boolean) {
  if (createdKeys.has(key)) return;
  refusals.set(key, error);
  const full = get().full.get(key),
    mine = full?.fields.description;
  releaseJiraFields(key);
  if (full && describes && mine !== undefined && !full.descriptionRejected)
    set({
      full: new Map(get().full).set(key, { ...full, descriptionBase: undefined, descriptionRejected: mine, descriptionError: error }),
    });

  queueSave();
}
const sameDocument = (a: unknown, b: unknown) =>
  JSON.stringify(normalizeDocument(a as never)) === JSON.stringify(normalizeDocument(b as never));

/** The last write Jira answered for each issue; a read started before that answer may predate the write. */
const answeredWrites = new Map<string, number>();
let answered = 0;
export const writeAnswerRevision = () => answered;
export const writesAnswered = (key: string) => answeredWrites.get(key) ?? 0;

/** A boot batch can fill holes in the initial snapshot. The live tab owns any issue it has since edited or deleted. */
export function mergeBootRemainder(rows: readonly Issue[]) {
  const issues = new Map(get().issues);
  for (const issue of rows)
    if (!issues.has(issue.key) && !changedKeys.has(issue.key) && !writesAnswered(issue.key))
      issues.set(issue.key, issue);
  return issues;
}

/** Boot issue rows omit search text. A property entry already provided authoritative text, including clears. */
export function mergeBootSearchText(entries: ReadonlyMap<string, SearchText>) {
  const state = get();
  let issues: Map<string, Issue> | undefined;
  for (const [key, [description, commentText]] of entries) {
    if (withPropertyText.has(key)) continue;
    const issue = state.issues.get(key);
    if (!issue || createdKeys.has(key)) continue;
    const fields = localFields.get(key);
    const desc = fields?.has("description") ? issue.description : issue.description ?? description;
    const comments = fields?.has("commentText") ? issue.commentText : issue.commentText ?? commentText;
    if (desc === issue.description && comments === issue.commentText) continue;
    (issues ??= new Map(state.issues)).set(key, { ...issue, description: desc, commentText: comments });
  }
  set({ ...(issues && { issues }), searchTextStatus: "ready" });
}

/** Takes Jira's copy of what Jira owns, once no later write for the issue waits. `force` rolls a failed write back; a refused
 *  write whose answer has no copy settles at once (`settleRefusal`) and rolls back with the next copy. Returns the key
 *  when this answer removes an issue from the store. */
export function adoptJira(
  key: string,
  result: WriteResult,
  force: boolean,
  created = new Map<string, string>(),
  describes = false,
): string | undefined {
  if (result.issue === undefined) {
    if (!result.error) answeredWrites.set(key, ++answered);
    if (force && result.error) settleRefusal(key, result.error, describes);
    return;
  }
  answeredWrites.set(key, ++answered);
  const refusal = refusals.get(key);
  if (refusal !== undefined) {
    refusals.delete(key);
    return adoptJira(key, { ...result, error: result.error ?? refusal }, true, created, describes);
  }
  if (!force && hasPendingWrite(key)) return;

  const state = get(),
    issue = state.issues.get(key);
  if (result.issue === null) {
    // Gone from Jira (deleted there, or by this write).
    if (issue && !createdKeys.has(key)) {
      set({ issues: updateIssueMap(state.issues, [], [key]) });
      return key;
    }
    return;
  }
  if (!issue) return;
  withPropertyText.add(key);
  if (result.full)
    result.issue.attachments = uploadedAttachments(key, result.full, issue.attachments);
  const local = localFields.get(key) ?? new Set<IssueField>(),
    fields: Partial<Issue> = {};
  // Status dates come from the next property poll; keep the optimistic ones until then.
  for (const field of JIRA_ISSUE_FIELDS) {
    if (field in result.issue) copyIssueField(fields, result.issue, field);
    else if (field !== "statusSince" && field !== "started") fields[field] = undefined;
    local.delete(field);
  }
  localFields.set(key, local);
  const next: Issue = { ...issue, ...fields, commentText: result.issue.commentText };
  // A rejected write's Activity entries go with it.
  if (result.error && issue.activity) {
    const activity = rollbackActivity(issue.activity, issue, fields, ME.id);
    if (activity !== issue.activity) next.activity = [...activity];
  }
  const full = state.full.get(key),
    patch: { issues?: Map<string, Issue>; full?: Map<string, Full> } = {};
  if (result.full?.remotelinks)
    next.resources = withJiraLinks(issue.resources, result.full.remotelinks, true);
  if (full && result.full) {
    for (const field of FULL_EDITABLE_FIELDS) fullFields.get(key)?.delete(field);
    const comment = result.full.fields?.comment,
      description = result.full.fields?.description,
      mine = full.fields.description;
    // Jira refused this description: keep it beside Jira's copy, so it's never silently lost, even unfocused or after a reload
    // (R2-D2, R2-D4). One held already (a refusal that came without a copy) stays unless Jira's copy turns out to have it.
    const refused = !!result.error && describes && mine !== undefined && !sameDocument(mine, description);
    const { descriptionRejected: held, descriptionError: heldError, ...rest } = full;
    const rejected = refused ? { descriptionRejected: mine, descriptionError: result.error } : held !== undefined && !sameDocument(held, description) ? { descriptionRejected: held, descriptionError: heldError } : {};
    patch.full = new Map(state.full).set(key, {
      ...rest,
      fields: { ...full.fields, description, comment },
      descriptionBase: undefined,
      ...rejected,
    });
    // Bodies and deletions now live in Jira; resolved, subscribed and reactions stay local.
    const states: Record<string, CommentState> = {};
    for (const [id, { body: _b, updated: _u, deleted, ...rest }] of Object.entries(
      issue.commentStates ?? {},
    )) {
      // A delete still held for undo has not reached Jira yet.
      const kept = holdsCommentDelete(id) ? { ...rest, deleted } : rest;
      if (Object.keys(kept).length) states[created.get(id) ?? id] = kept;
    }
    next.commentStates = states;
    next.comments = visibleCommentTotal(
      comment?.total ?? (comment?.comments ?? []).length,
      comment?.comments ?? [],
      states,
    );
  }
  patch.issues = updateIssueMap(state.issues, [[key, next]]);
  set(patch);
  queueSave();
}

/**
 * The issues and records with a created issue's app key replaced by Jira's key `to` everywhere, and its local edits
 * moved along. The caller shows them. The copy under the app key carries the local edits: it wins over one the poll
 * already brought under the Jira key, except for fields edited on that copy before this tab learnt the move (sync review 4).
 */
export function renameIssue(from: string, to: string) {
  const state = get(),
    ids = new Map([[from, to]]),
    mentions = (v: unknown) => namesKey(v, from);
  const issues = new Map<string, Issue>(),
    full = new Map<string, Full>();
  const editedIssue = (value: Issue, copy: Issue | undefined, fields?: Set<IssueField>): Issue =>
    copy && fields?.size ? { ...value, ...pickIssueFields(copy, fields) } : value;
  const editedFull = (value: Full, copy: Full | undefined, fields?: Set<FullEditableField>): Full =>
    copy && fields?.size ? { ...value, fields: { ...value.fields, ...pickFullFields(copy.fields, fields) } } : value;
  for (const [k, v] of state.issues)
    if (k !== to || !state.issues.has(from))
      issues.set(
        ids.get(k) ?? k,
        editedIssue(
          mentions(v) ? renameIds(v, ids) : v,
          k === from ? state.issues.get(to) : undefined,
          localFields.get(to),
        ),
      );
  for (const [k, v] of state.full)
    if (k !== to || !state.full.has(from))
      full.set(
        ids.get(k) ?? k,
        k === from
          ? editedFull(renameIds(v, ids), state.full.get(to), fullFields.get(to))
          : v,
      );
  const movedLocal = localFields.get(from);
  if (movedLocal) {
    localFields.delete(from);
    localFields.set(to, new Set([...movedLocal, ...(localFields.get(to) ?? [])]));
  }
  const movedFull = fullFields.get(from);
  if (movedFull) {
    fullFields.delete(from);
    fullFields.set(to, new Set([...movedFull, ...(fullFields.get(to) ?? [])]));
  }
  if (changedKeys.delete(from)) changedKeys.add(to);
  createdKeys.delete(from);
  withPropertyText.delete(from);
  return { issues, full };
}
/** Keeps local field ownership for ops still queued on `key` after a split create rekey, so polls, opens, and reloads
 *  never wipe or drop composer files and follow-up links while those uploads are still in flight. */
export function retainPendingOps(key: string, ops: Op[]) {
  if (!ops.length) return;
  const issueSet = new Set(localFields.get(key) ?? []);
  const fullSet = new Set(fullFields.get(key) ?? []);
  for (const op of ops) {
    if (op.op === "sprint") issueSet.add("sprintIds");
    else if (op.op === "estimate") issueSet.add("estimatesByField");
    else if (op.op === "attachment.add" || op.op === "attachment.delete") issueSet.add("attachments");
    else if (op.op === "link") issueSet.add("relations");
    else if (op.op === "weblink") issueSet.add("resources");
    else if (op.op === "comment" || op.op === "comment.edit" || op.op === "comment.delete") {
      fullSet.add("comment");
      issueSet.add("comments");
    } else if (op.op === "fields") {
      for (const field of Object.keys(op.fields)) {
        if (field === "description") {
          fullSet.add("description");
          issueSet.add("description");
        } else if (field === "labelEdits") issueSet.add("labels");
        else if (isIssueField(field)) issueSet.add(field);
      }
    }
  }
  if (issueSet.size) localFields.set(key, issueSet);
  if (fullSet.size) fullFields.set(key, fullSet);
  if (issueSet.size || fullSet.size) changedKeys.add(key);
}

/** Drops what is local about an issue that is gone (a create Jira refused). */
export function forgetIssue(key: string) {
  changedKeys.delete(key);
  createdKeys.delete(key);
  localFields.delete(key);
  fullFields.delete(key);
  refusals.delete(key);
}

export function resetLocalEdits() {
  changedKeys.clear();
  createdKeys.clear();
  localFields.clear();
  fullFields.clear();
  needsFullRefresh.clear();
  refusals.clear();
  withPropertyText.clear();
  heldEntries.clear();
  heldRemovals.clear();
  heldFullRefreshes.clear();
}
/**
 * Puts saved changes over Jira's copies (`inJira`) into `issues` and `full`. Returns the changes it took. With Jira writes,
 * a change for an issue Jira no longer has is dropped: the issue was deleted there.
 */
export function installChanges(
  changes: LocalChange[],
  issues: Map<string, Issue>,
  full: Map<string, Full>,
  inJira: ReadonlyMap<string, Issue>,
  writable: boolean,
) {
  return changes.filter((change) => {
    if (writable && !change.created && !inJira.has(change.key)) return false;
    // Older builds saved a link's preview as a local edit, which replayed the link to Jira on every load (R1-D1).
    if (
      writable &&
      !change.created &&
      !change.fullFields.length &&
      change.issueFields.every((f) => f === "resources" || f === "updated") &&
      change.issue?.resources?.every((r) => r.kind === "link")
    )
      return false;
    changedKeys.add(change.key);
    if (change.created) createdKeys.add(change.key);
    localFields.set(change.key, new Set(change.issueFields));
    fullFields.set(change.key, new Set(change.fullFields));
    if (change.issue === null) issues.delete(change.key);
    else if (change.created || !inJira.has(change.key)) issues.set(change.key, change.issue);
    else {
      const base = inJira.get(change.key)!;
      const patch: Partial<Issue> = pickIssueFields(change.issue, change.issueFields);
      if (
        change.full?.fields.comment &&
        (change.fullFields.includes("comment") || change.issue.commentStates)
      )
        patch.comments = visibleCommentTotal(
          base.comments +
            (change.full?.fields.comment?.comments ?? []).filter((c) =>
              String(c.id).startsWith("local-"),
            ).length,
          change.full?.fields.comment?.comments ?? [],
          change.issue.commentStates,
        );
      issues.set(change.key, { ...base, ...patch });
    }
    if (change.full) {
      full.set(change.key, change.full);
      if (!change.created) needsFullRefresh.add(change.key);
    }
    return true;
  });
}
/** The local changes to save: issues made here, deleted here, or with fields still local. */
export function savedChanges(): LocalChange[] {
  const state = get();
  return [...changedKeys]
    .filter(
      (key) =>
        createdKeys.has(key) ||
        !state.issues.has(key) ||
        localFields.get(key)?.size ||
        fullFields.get(key)?.size,
    )
    .map((key) => ({
      key,
      issue: state.issues.get(key) ?? null,
      full: state.full.get(key),
      issueFields: [...(localFields.get(key) ?? [])],
      fullFields: [...(fullFields.get(key) ?? [])],
      created: createdKeys.has(key),
      tab: draftEditorId(),
    }));
}
