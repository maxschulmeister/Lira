import { onDraftFlush } from "../../state/draft-flush";
import { Debouncer } from "@tanstack/pacer";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { type Issue, type IssueDraft } from "@lira/shared/issue-model";
import { documentHasMedia, normalizeDocument, type AdfDocument } from "@lira/shared/document";
import { adfToText } from "../../state/document-text";
import { onStoredChange, writeStored } from "../../state/stored-state";
import { readStored } from "../../lib/browser-storage";
import { switchBoard } from "./composer-draft";

/**
 * The create composer's local draft: everything in it (title, description, every property, pending sub-issues and links,
 * attached files, Create more), kept in this browser so a reload, a crash or a closed tab loses nothing. Linear's
 * `Dot("CreateIssue")` (startup-root) keeps the same: one draft per user under `CreateIssue_<userId>__DRAFT__` in
 * localStorage, its Create more and sub-issues beside it (`setLocalDraftMeta`), merged back into the composer when it next
 * opens (`applyLocalDraft` → `applyDraftValues` → `mergeInto`). The synced "Save to drafts" list is a different thing
 * (Linear's IssueDraft models; here `composer-drafts:v1`); this is the single unsaved one.
 */
export type ComposerLocalDraft = {
  fields: IssueDraft;
  title: string;
  description: AdfDocument;
  labels: string[];
  attachments: NonNullable<Issue["attachments"]>;
  /** Linear's draft meta `createMore`. */
  more: boolean;
  /** The saved draft (the drafts list) this one finishes, as Linear's local draft keeps the IssueDraft it edits: creating
   *  the issue or discarding takes that saved draft off the list, after a reload too (BJ-274). */
  saved?: string;
};

/** One per account, as Linear's `draftName` is `<name>_<userId>`. */
export const localDraftKey = (namespace: string) => `lira:create-issue-draft:v1:${namespace}`;

/** How long after the last change the draft is written; a reload or close in between flushes it at once. */
export const SAVE_WAIT = 400;

/** What a composer was opened with that is never part of a draft: a submit id, the editor waiting on a selection, suggestions
 *  from the view's filters, the copy flag. */
const TRANSIENT = ["submission", "fromSelection", "suggestedAssignees", "suggestedEpics", "copy"] as const;
function persistable(fields: IssueDraft): IssueDraft {
  const kept = { ...fields };
  for (const key of TRANSIENT) delete kept[key];
  return kept;
}

/**
 * Linear keeps a draft only when it holds something worth finishing (`W.eligibleForDraft`, startup-entry): a title of 3+
 * characters, a description of 3+ characters, or any title with any description. Properties alone are not a draft.
 */
export function draftEligible(title: string, description: AdfDocument): boolean {
  const name = title.trim(),
    text = adfToText(description).trim(),
    hasDescription = !!text || documentHasMedia(description);
  return name.length >= 3 || text.length >= 3 || (!!name && hasDescription);
}

function parse(raw: unknown): ComposerLocalDraft | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const d = raw as Partial<ComposerLocalDraft>;
  if (!d.fields || typeof d.fields !== "object" || typeof d.title !== "string") return undefined;
  return {
    fields: persistable(d.fields),
    title: d.title,
    description: normalizeDocument(d.description),
    labels: Array.isArray(d.labels) ? d.labels.filter((l): l is string => typeof l === "string") : [],
    attachments: Array.isArray(d.attachments) ? d.attachments : [],
    more: d.more === true,
    ...(typeof d.saved === "string" ? { saved: d.saved } : {}),
  };
}

export function readLocalDraft(namespace: string): ComposerLocalDraft | undefined {
  return readStored(localDraftKey(namespace), parse, undefined);
}

/** Writes the draft, or removes it once it no longer holds anything worth keeping (the composer emptied, an issue created). */
export function writeLocalDraft(namespace: string, draft: ComposerLocalDraft | undefined) {
  const keep = draft && draftEligible(draft.title, draft.description);
  const written = writeStored(
    localDraftKey(namespace),
    keep ? { ...draft, fields: persistable(draft.fields) } : undefined,
    "Could not keep the issue draft locally",
  );
  draftChanged.dispatchEvent(new Event("change"));
  return written;
}

/** The drafts list ("Saved drafts (n)"), per account. */
export type SavedComposerDraft = { id: string; title: string; fields: IssueDraft };
export const savedDraftsKey = (namespace: string) => `lira:composer-drafts:v1:${namespace}`;
export const parseSavedDrafts = (raw: unknown): SavedComposerDraft[] =>
  Array.isArray(raw)
    ? raw.filter((d) => d && typeof d.id === "string" && typeof d.title === "string" && d.fields && typeof d.fields === "object")
    : [];
/** Writes `local` into the drafts list under the saved draft it edits (or a new id), and clears the kept draft. */
function shelf(namespace: string, local: ComposerLocalDraft): SavedComposerDraft | undefined {
  const id = local.saved ?? crypto.randomUUID(),
    entry: SavedComposerDraft = {
      id,
      title: local.title,
      fields: {
        ...persistable(local.fields),
        title: local.title,
        descriptionDoc: local.description,
        attachments: local.attachments,
        labels: local.labels,
      },
    },
    saved = readStored(savedDraftsKey(namespace), parseSavedDrafts, []);
  if (
    !writeStored(
      savedDraftsKey(namespace),
      [...saved.filter((d) => d.id !== id), entry],
      "Could not save drafts locally",
    )
  )
    return;
  writeLocalDraft(namespace, undefined);
  return entry;
}

/** Moves the kept draft to the drafts list, as Save to drafts does, before the composer opens with something else. */
export function shelveLocalDraft(namespace: string) {
  const local = readLocalDraft(namespace);
  if (!local) return;
  return shelf(namespace, local);
}

/**
 * Shelves the composer's own draft before a saved one takes its place ("Finish <draft>"), so finishing one draft never
 * destroys unsaved work (qa-create-search-1). Nothing is shelved for the draft already in the composer, or an empty one.
 */
export function shelveComposerDraft(
  namespace: string,
  own: ComposerLocalDraft,
  target: SavedComposerDraft,
) {
  if (own.saved === target.id || !draftEligible(own.title, own.description)) return;
  return shelf(namespace, own);
}

/** Told of every write in this tab; another tab's write comes as the browser's storage event. */
const draftChanged = new EventTarget();

/** What New issue says while C would bring a kept draft back. */
export const RESUME_EDITING = "Resume editing";

/** Whether a draft is kept for the next C: Linear's `fastCreateStates.issue.hasLocalDraft`. */
export const hasLocalDraft = (namespace: string) => readStored(localDraftKey(namespace), (raw) => raw !== null, false);

/**
 * `hasLocalDraft`, kept current: what tells the user C resumes a draft rather than starting one. Linear's ⌘K New issue then
 * reads "Resume editing" (`FAST_CREATE_ISSUE.detail`) and its sidebar create button carries a dot and that name (BJ-273).
 */
export function useHasLocalDraft(namespace: string) {
  const subscribe = useCallback(
    (changed: () => void) => {
      draftChanged.addEventListener("change", changed);
      const offOtherTabs = onStoredChange(localDraftKey(namespace), changed);
      return () => {
        draftChanged.removeEventListener("change", changed);
        offOtherTabs();
      };
    },
    [namespace],
  );
  const read = () => hasLocalDraft(namespace);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * What a composer opens with. An opener that brings content of its own (a copy, a create Jira refused, text from a selection
 * or a comment) opens as given. Otherwise the stored draft comes back over what the opener set, its values winning field by
 * field as Linear's `mergeInto` does; a board that is gone falls back to the opener's, without that board's statuses, people,
 * epic and versions (`switchBoard`).
 */
export function resumeDraft(
  initial: IssueDraft,
  stored: ComposerLocalDraft | undefined,
  boards: readonly number[],
): ComposerLocalDraft {
  const own: ComposerLocalDraft = {
    fields: initial,
    title: initial.title ?? "",
    description: normalizeDocument(initial.descriptionDoc ?? initial.description ?? ""),
    labels: initial.labels ?? [],
    attachments: initial.attachments ?? [],
    more: false,
  };
  if (!stored || seeded(initial)) return own;
  const board = stored.fields.board;
  if (board === undefined || boards.includes(board)) return { ...stored, fields: { ...initial, ...stored.fields } };
  const { board: _gone, ...rest } = switchBoard(stored.fields, board, -1);
  return { ...stored, fields: { ...initial, ...rest } };
}

/** An opener that filled in the title or description itself: its content is the draft. */
export function seeded(initial: IssueDraft): boolean {
  return !!initial.copy || initial.title !== undefined || initial.descriptionDoc !== undefined || initial.description !== undefined;
}

/**
 * The composer's writer: `save` writes the latest draft `SAVE_WAIT` after the last call (TanStack Pacer), `flush` writes a
 * pending one now (a reload, the composer closing), `clear` drops the draft and anything pending (an issue created, the draft
 * saved to the drafts list, or discarded); a later `save` writes again.
 */
export function localDraftWriter(namespace: string) {
  let latest: ComposerLocalDraft | undefined;
  let checkpoint: ReturnType<typeof setTimeout> | undefined;
  const cancelCheckpoint = () => {
    clearTimeout(checkpoint);
    checkpoint = undefined;
  };
  const debouncer = new Debouncer(() => {
    cancelCheckpoint();
    writeLocalDraft(namespace, latest);
  }, { wait: SAVE_WAIT });
  return {
    save(next: ComposerLocalDraft) {
      latest = next;
      debouncer.maybeExecute();
      // Continuous typing never reaches the trailing debounce.
      checkpoint ??= setTimeout(() => debouncer.flush(), 2_000);
    },
    flush: () => debouncer.flush(),
    clear() {
      cancelCheckpoint();
      debouncer.cancel();
      latest = undefined;
      writeLocalDraft(namespace, undefined);
    },
  };
}

/**
 * Keeps the open composer's draft in localStorage: every change goes to the writer, and a pending write lands when the page
 * hides (a reload, a closed tab) or the composer closes. `enabled` false (a copy) writes nothing.
 */
export function useComposerLocalDraft(namespace: string, enabled: boolean, draft: ComposerLocalDraft) {
  const [writer] = useState(() => localDraftWriter(namespace));
  const { fields, title, description, labels, attachments, more, saved } = draft;
  useEffect(() => {
    if (enabled) writer.save({ fields, title, description, labels, attachments, more, saved });
  }, [writer, enabled, fields, title, description, labels, attachments, more, saved]);
  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = onDraftFlush(writer.flush);
    const onVisibility = () => {
      if (document.hidden) writer.flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", writer.flush);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", writer.flush);
      writer.flush();
    };
  }, [writer, enabled]);
  return writer;
}
