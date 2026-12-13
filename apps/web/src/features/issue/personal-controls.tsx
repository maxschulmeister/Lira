import { issueSprint } from "@localboard/shared/view-model";
import { NO_SPRINT } from "@localboard/shared/sprint-model";
import { compareText } from "@localboard/shared/compare";
import { EntityIdentifier } from "../../components/entity-identifier";
import { type Board, type Issue, type IssueDraft, type JiraOptions, type User } from "@localboard/shared/issue-model";
import { EmptyState } from "../../components/empty-state";
import { typedResourceURL } from "@localboard/shared/issue-resource";
import { alreadyLinked } from "@localboard/shared/relations";
import { useStoredState, writeStored } from "../../state/stored-state";
import { adfToText } from "../../state/document-text";
import { showNotification, uploadFailed } from "../../state/app-notifications";
import { Text } from "../../components/text";
import { IssuePeek } from "./issue-peek";
import { IssueDescriptionHistory } from "./description-history";
import { Tabs } from "../../components/tabs";
import { CountBadge } from "../../components/count-badge";
import { Shortcut, Keycap } from "../../components/keycap";
import { ConfirmDialog, Dialog, DIALOG } from "../../components/dialog";
import { TextInput, NO_AUTOFILL } from "../../components/field";
import { Button, IconButton } from "../../components/button";
import { createSubIssue, issueMenuEntries, type IssueMenuDialog } from "./issue-menu";
import { anchorsField, type PropertyFocus } from "./picker-anchor";
import { statusOf } from "./sub-issue-model";
import { attachmentSplit } from "./issue-attachments";
import { parentInProject, switchBoard } from "./composer-draft";
import { TITLE_MAX } from "@localboard/shared/issue-title";
import { useTitleLimit } from "../editor/title-limit";
import { draftEligible, parseSavedDrafts, readLocalDraft, resumeDraft, savedDraftsKey, shelveComposerDraft, useComposerLocalDraft, type SavedComposerDraft } from "./composer-local-draft";
import { shortDate } from "../../lib/due-date";
import { useHotkey } from "@tanstack/react-hotkeys";
import { createContext, use, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ComposerEditor } from "../editor/rich-editor-loader";
import { COMPOSER_TITLE, focusEditorAt, titleKeyDown } from "../editor/title-flow";
import { MediaView } from "../media/media-loader";
import { normalizeDocument, documentHasMedia } from "@localboard/shared/document";
import { Icon, PriorityIcon, RelationIcon, StatusIcon, TypeDot } from "../../components/icons";
import { Switch } from "../../components/switch";
import {
  canHaveChildren,
  canHaveSubIssues,
  canParent,
  childTypes,
  defaultChildType,
  defaultIssueType,
  matchRank,
  needsParent,
  typeChoices,
} from "@localboard/shared/issue-properties";
import { Avatar } from "../../components/avatar";
import { Menu } from "../../components/menu";
import { LIMIT_HEIGHT } from "../../components/menu-geometry";
import {
  StatusMenu,
  AssigneeMenu,
  PriorityMenu,
  TypeMenu,
  LabelsMenu,
  ProjectMenu,
  MilestoneMenu,
  SprintMenu,
  EstimateMenu,
  DueMenu,
} from "./property-menu";
import { usePeople, get, set, useStore, issueBoardId, issueBoard, sprintBoardFor, estimationBoardFor } from "../../state/store";
import { actions, beginCreate, keepComposerFiles } from "../../state/issue-actions";
import { addBoard, fetchAvailableBoards, removeBoard } from "../../state/server-data";
import { filterAvailableBoards, type AvailableBoard } from "@localboard/shared/available-board";
import { SpaceIcon } from "../../components/space-icon";
import { GridLoader, Skeleton } from "../../components/loader";
import { JIRA_MESSAGES } from "@localboard/shared/jira-trips";
import { recordJiraMessage } from "../navigation/jira-trips";
import { navigate, ui } from "../navigation/app-navigation";
import {
  buckets,
  newId,
  type Display,
  type Field,
  type Grouping,
} from "@localboard/shared/view-model";
import { clearPriorityRow, statuses, projectChoices } from "@localboard/shared/board-catalog";
import { canNest, epicLocked, epicOf, epicPatch, isEpic, parentOf } from "@localboard/shared/epics";
import { setDisplay, setOnlyRule, updateRule, useViewSettings } from "../views/view-settings";

export { MenuSurface as Modal } from "../../components/menu-surface";
import { MenuSurface as Modal } from "../../components/menu-surface";
import { CommandTarget } from "../../components/command-menu";
import { IssueResources, ResourceForm } from "./issue-resources";
import { ReactionPicker, ReactionPill } from "../comments/reactions";
import { PropertyPill } from "../../components/pill-select";
import { ActionMenu, joinGroups, type ActionEntry } from "../../components/action-menu";
import { kept, post, run as runCommand, useCommand } from "../navigation/commands";
import { boardIssues } from "../../state/board-issues";
import { sharesBoard } from "@localboard/shared/board-membership";

const NO_FILES: NonNullable<Issue["attachments"]> = [];
/** Linear's composer relation chip ("1 blocked", startup-root `yZn`/`hZn`): it opens "Open blocked issues", the pending
 *  relation's issue under its heading, which opens the issue or, from its × button, drops the relation before creating. */
const PENDING_RELATION = {
  blocked: ["blocked", "Open blocked issues", "Blocked by"],
  blocking: ["blocking", "Open blocking issues", "Blocks"],
  related: ["related", "Open related issues", "Related"],
  parent: ["sub-issue", "Open sub-issues", "Sub-issues"],
} as const;
function PendingRelation({ related, remove }: { related: NonNullable<IssueDraft["related"]>; remove: () => void }) {
  const issue = useStore((s) => s.issues.get(related.key)),
    boards = useStore((s) => s.boards);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [chip, title, heading] = PENDING_RELATION[related.kind];
  return (
    <>
      <Button
        data-pending-relation
        variant="secondary"
        size="small"
        icon={<RelationIcon kind={related.kind} />}
        title={title}
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(e.currentTarget)}
      >
        1 {chip}
      </Button>
      {anchor && (
        <Modal label={title} anchor={anchor} close={() => setAnchor(null)} fit>
          <Menu width={347}>
            <Menu.List>
              <Menu.Group heading={heading}>
                <Menu.Item
                  value={related.key}
                  icon={issue && <StatusIcon status={statusOf(boards, issue)} />}
                  hint={
                    <IconButton
                      type="button"
                      tabIndex={-1}
                      label="Remove relation"
                      onClick={(e) => {
                        e.stopPropagation();
                        // The chip goes with the relation, so focus moves on to the next chip, as removing a relation
                        // pill does on the issue, instead of falling back out of the dialog to what opened it (R3-create-D8).
                        let next = anchor.nextElementSibling;
                        while (next && !(next instanceof HTMLButtonElement)) next = next.nextElementSibling;
                        setAnchor(null);
                        remove();
                        requestAnimationFrame(() => (next as HTMLElement | null)?.focus());
                      }}
                    >
                      <Icon name="close" size={12} />
                    </IconButton>
                  }
                  onSelect={() => {
                    setAnchor(null);
                    if (issue) navigate({ board: issueBoardId(issue), selected: issue.key, panel: true, view: get().view });
                  }}
                >
                  <EntityIdentifier className="mr-2 text-[var(--menu-fg-3)]">{related.key}</EntityIdentifier>
                  {issue?.summary}
                </Menu.Item>
              </Menu.Group>
            </Menu.List>
          </Menu>
        </Modal>
      )}
    </>
  );
}

/** The Jira projects board `id` creates in, read when the composer moves to it. */
const boardProjects = (id: number) =>
  projectChoices(
    boardIssues(get().issues, id),
    get().boards.find((b) => b.id === id),
  );

export function CreateIssue() {
  const boards = useStore(s => s.boards);
  const currentBoard = useStore(s => s.board);
  const all = useStore((s) => s.issues);
  const initial = useStore((s) => s.draft);
  const account = useStore(s => s.namespace);
  // The draft this browser kept (a reload, a closed tab, a minimized composer) comes back unless the opener brought its own.
  const [start] = useState(() => resumeDraft(initial, readLocalDraft(account), boards.map((b) => b.id)));
  const [chosen, setDraft] = useState<IssueDraft>(start.fields);
  const board = boards.find(b => b.id === (chosen.board ?? currentBoard))!;
  const [title, setTitle] = useState(start.title);
  const [description, setDescription] = useState(start.description);
  const [draftIndex, setDraftIndex] = useState(0);
  const [labels, setLabels] = useState(start.labels.join(", "));
  const [more, setMore] = useState(start.more);
  const [expanded, setExpanded] = useState(false);
  useCommand("create-expanded", () => {
    setExpanded(true);
    return true;
  });
  const [attachments, setAttachments] = useState<Issue["attachments"]>(start.attachments);
  const [filesBusy, setFilesBusy] = useState(false);
  const [saved, setSaved] = useStoredState<SavedComposerDraft[]>(savedDraftsKey(account), parseSavedDrafts, [], "Could not save drafts locally");
  // The saved draft being finished: kept with the local draft, so a reload still knows which one to take off the list.
  const [savedId, setSavedId] = useState<string | null>(start.saved ?? null);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [linkInput, setLinkInput] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);

  const titleRef = useRef<HTMLInputElement>(null);
  const titleLimit = useTitleLimit();
  // Not a <form>: Linear's composer submits only from ⌘↵ and Create issue. A form made Enter in any side field (a link,
  // a pending sub-issue) submit the issue, and nested the custom due date's form, whose Save reloaded the page (R3-create-D1, D3).
  const composerRef = useRef<HTMLDivElement>(null);
  // Where focus goes back to when the link field closes (Linear's Add link… dialog returns it to what opened it).
  const linkReturn = useRef<HTMLElement | null>(null);
  const issues = boardIssues(all, board.id);
  const projects = projectChoices(issues, board);
  // Never a parent Jira would refuse: one from another Jira project goes, or brings the issue to its project (BJ-257).
  const draft = parentInProject(chosen, projects, (key) => all.get(key));
  const options = useStore((s) => s.options),
    writable = useStore((s) => s.writable);
  // Create related › Parent issue: only a type one level above the source's in Jira's hierarchy can be its parent (a Task's is an Epic).
  const source =
      draft.related?.kind === "parent" ? all.get(draft.related.key) : undefined,
    jiraTypes = options.types?.[draft.project?.key ?? projects[0]?.key ?? ""];
  const sourceLevel = jiraTypes?.find(
    (t) => t.name === source?.type,
  )?.hierarchyLevel;
  const parentTypes =
    source && sourceLevel !== undefined
      ? jiraTypes!
          .filter((t) => t.hierarchyLevel === sourceLevel + 1)
          .map((t) => t.name)
      : undefined;
  const project = draft.project ?? projects[0],
    parentIssue = draft.parent ? all.get(draft.parent) : undefined;
  const noParentType =
    parentTypes?.length === 0
      ? `Jira has no issue type above ${source!.type}, so ${source!.key} can't have a parent.`
      : parentIssue && !canHaveChildren(get(), parentIssue)
        ? `Jira has no issue type below ${parentIssue.type}, so ${parentIssue.key} can't have sub-issues.`
        : "";
  // A sub-issue takes a type one level below its parent; any other new issue can't be a Subtask, which needs a parent. The
  // project's own types when Jira's list is known, its default first, so a project without Task never gets one.
  const types =
    parentTypes ??
    (parentIssue && childTypes(get(), parentIssue)) ??
    [
      ...new Set([
        defaultIssueType(jiraTypes),
        ...(jiraTypes
          ? jiraTypes.filter((t) => t.hierarchyLevel >= 0).map((t) => t.name)
          : issues.flatMap((i) => (i.type ? [i.type] : []))),
      ]),
    ].filter((type) => draft.parent || !needsParent(get(), { type, project }));
  // Under a parent, the type Jira creates there unless one is picked (BJ-348), as newSubIssueDraft gives.
  const preferred = draft.type ?? (parentIssue && defaultChildType(get(), parentIssue));
  const type = preferred && types.includes(preferred) ? preferred : (types[0] ?? "Task");
  const labelList = useMemo(() => labels.split(",").map((l) => l.trim()).filter(Boolean), [labels]);
  // What the draft holds: the board and type as shown, so it comes back on the same board with the same type.
  const sprint = issueSprint(draft, board.sprints);
  const estimateUnit = board.estimation?.name.toLowerCase();
  const estimateText = draft.estimate == null || !estimateUnit ? undefined
    : `${draft.estimate} ${draft.estimate === 1 ? estimateUnit.replace(/s$/, "") : estimateUnit}`;
  const fields = useMemo(() => ({ ...draft, board: board.id, type }), [draft, board.id, type]);
  // A copy isn't a draft of your own: it keeps nothing, and cancelling it leaves the kept draft as it was.
  const localDraft = useComposerLocalDraft(account, !initial.copy, {
    fields,
    title,
    description,
    labels: labelList,
    attachments: attachments ?? NO_FILES,
    more,
    saved: savedId ?? undefined,
  });
  const closeNow = () => ui.send({ type: "overlay.close" });
  const hasContent = !!title.trim() || !!adfToText(description).trim() || !!attachments?.length || documentHasMedia(description) || !!draft.resources?.length || !!draft.subIssues?.some(t => t.trim());
  const close = () => hasContent && !initial.copy ? setConfirmClose(true) : closeNow();
  // Linear's backdrop press minimizes (`handleMinimize` → `setLocalDraft`): a draft worth keeping closes without asking and
  // comes back with the next C; anything else closes as Escape does.
  const minimize = () => (!initial.copy && draftEligible(title, description) ? closeNow() : close());
  const saveDraft = () => {
    const id = savedId ?? crypto.randomUUID();
    const next = [...saved.filter(d => d.id !== id), { id, title, fields: { ...fields, title, descriptionDoc: description, attachments, labels: labelList } }];
    if (!writeStored(savedDraftsKey(account), next, "Could not save drafts locally")) return;
    setSaved(next);
    localDraft.clear();
    closeNow();
  };
  // One id per draft, read from this render: a second submit before React re-renders (a double click) makes no second issue.
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- Memo invalidation follows draft identity or relation inputs; render-local helpers would invalidate every render.
  const submission = useMemo(() => crypto.randomUUID(), [draftIndex]);
  const submit = () => {
    if (!title.trim() || filesBusy || noParentType || (draft.subIssues?.some(t => t.trim()) && !canHaveSubIssues(get(), { type, project }))) return;
    const { fromSelection, suggestedAssignees: _suggested, suggestedEpics: _epics, ...fields } = draft;
    const key = actions.create(
      title,
      {
        ...fields,
        submission,
        type,
        ...(draft.priority === "" ? { priority: undefined } : {}),
        descriptionDoc: description,
        attachments,
        labels: [
          ...new Set(
            labels
              .split(",")
              .map((l) => l.trim())
              .filter(Boolean),
          ),
        ],
      },
      more,
    );
    if (key) {
      if (fromSelection) runCommand("issue-from-selection", { id: fromSelection, key });
      if (savedId) setSaved(saved.filter(d => d.id !== savedId));
      setSavedId(null);
      localDraft.clear();
    }
    if (key && more) {
      setTitle("");
      setDescription(normalizeDocument(""));
      setDraftIndex((n) => n + 1);
      setAttachments([]);
      setDraft(d => ({ ...d, subIssues: [], resources: [] }));
      titleRef.current?.focus();
    }
  };
  useHotkey("Mod+Enter", () => submit(), {
    target: composerRef,
    capture: true,
    ignoreInputs: false,
  });
  // Linear's composer actions run with focus in a field (`runWithInputFocus`): ⌃L Add link… (`cK`), ⌘⇧O Add sub-issue (`hJn`).
  const subIssuesAllowed = canHaveSubIssues(get(), { type, project });
  const [focusSub, setFocusSub] = useState(-1);
  const addSubIssue = () => {
    setFocusSub(draft.subIssues?.length ?? 0);
    setDraft((d) => ({ ...d, subIssues: [...(d.subIssues ?? []), ""] }));
  };
  const openLink = () => {
    linkReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setLinkInput("");
  };
  const closeLink = () => {
    setLinkInput(null);
    requestAnimationFrame(() => (linkReturn.current?.isConnected ? linkReturn.current : titleRef.current)?.focus());
  };
  const addLink = () => {
    // A bare domain becomes https, as the issue's Add link does (Linear accepts `example.com/page`).
    const url = linkInput !== null && typedResourceURL(linkInput);
    if (!url) return;
    setDraft((d) => ({ ...d, resources: [...(d.resources ?? []), { id: crypto.randomUUID(), kind: "link", title: url, url, updated: new Date().toISOString() }] }));
    closeLink();
  };
  useHotkey("Control+L", openLink, { target: composerRef, capture: true, ignoreInputs: false });
  useHotkey("Mod+Shift+O", () => subIssuesAllowed && addSubIssue(), { target: composerRef, capture: true, ignoreInputs: false });
  // Linear's drafts list: finishing one puts it in the composer, and what the composer already held is shelved, not lost.
  const finishSavedDraft = (item: SavedComposerDraft) => {
    const own = { fields, title, description, labels: labelList, attachments: attachments ?? NO_FILES, more, saved: savedId ?? undefined },
      shelved = shelveComposerDraft(account, own, item);
    if (shelved) setSaved([...saved.filter(d => d.id !== shelved.id), shelved]);
    localDraft.clear();
    setDraft(item.fields);
    setTitle(item.title);
    setDescription(normalizeDocument(item.fields.descriptionDoc));
    setAttachments(item.fields.attachments ?? []);
    setLabels(item.fields.labels?.join(", ") ?? "");
    setSavedId(item.id);
    setDraftIndex(n => n + 1);
    setDraftsOpen(false);
  };
  if (draftsOpen) return <Dialog label="Saved drafts" close={() => setDraftsOpen(false)}>
    <Dialog.Header><Dialog.Title>Saved drafts</Dialog.Title><Dialog.Close /></Dialog.Header>
    <Dialog.Body>
      {saved.length ? saved.map(item => <div key={item.id} className="flex items-center gap-2">
        <Button variant="secondary" onClick={() => finishSavedDraft(item)}>Finish {item.title || "Untitled issue"}</Button>
        <IconButton label={`Delete draft ${item.title || "Untitled issue"}`} onClick={() => setSaved(saved.filter(d => d.id !== item.id))}><Icon name="trash" /></IconButton>
      </div>) : <EmptyState title="No saved drafts" />}
    </Dialog.Body>
  </Dialog>;
  // Linear's has-changes alert (`getHasChangesBehaviorOnCancel`): "Save to drafts?", Save, and Discard as the reject button.
  if (confirmClose) return <ConfirmDialog
    title="Save to drafts?"
    description="You can finish this issue later from your drafts."
    confirmLabel="Save"
    tone="primary"
    confirmDisabled={filesBusy}
    reject={{ label: "Discard", onReject: () => { if (savedId) setSaved(saved.filter(d => d.id !== savedId)); localDraft.clear(); closeNow(); } }}
    onConfirm={saveDraft}
    close={() => setConfirmClose(false)}
  />;
  const statusId = draft.status ?? board.columns[0]?.statuses[0]?.id ?? "";
  const status = statuses(board).find((s) => s.id === statusId);
  // A sub-issue composer, opened as one or resumed from one. An epic is never a parent issue here, picked as the draft's Epic or
  // opened from the epic's Sub-issues section (BJ-280): it shows once, as the Epic pill.
  const openedParent = start.fields.parent,
    openedParentIssue = openedParent ? all.get(openedParent) : undefined;
  const subIssueOf =
    openedParent && !(openedParentIssue && isEpic(openedParentIssue)) && (openedParent === initial.parent || openedParentIssue)
      ? openedParent
      : undefined;
  // The composer's project is its epic, the new issue's Jira parent; a sub-issue's follows its parent (shared/epics.ts).
  const draftEpic = parentIssue && isEpic(parentIssue) ? parentIssue : undefined;
  const epicPill = !epicLocked({ type }) && (!draft.parent || draftEpic);
  // Linear's "…" after the chips (More actions): what the modal can add besides properties.
  const extraActions: ActionEntry[] = [
    ...(subIssuesAllowed
      ? [{ name: "Add sub-issue", icon: "plus" as const, shortcut: "Mod+Shift+O", run: addSubIssue }]
      : []),
    { name: "Add link…", icon: "link", shortcut: "Control+L", run: openLink },
  ];
  // Linear's composer shows copied media in the description; the list holds only files the description doesn't show,
  // as the issue's attachment list does (attachmentSplit), so a copied comment image isn't drawn twice (R3-comments-D6).
  const listed = attachmentSplit({ attachments }, { description }).visible;
  return (
    <Dialog
      label="Create issue"
      close={close}
      dismiss={minimize}
      width={expanded ? Math.max(DIALOG.WIDTH, window.innerWidth - 48) : DIALOG.WIDTH}
    >
      <Attachments attachments={attachments} listed={listed} onChange={setAttachments} onBusy={setFilesBusy}>
      <div ref={composerRef} className="create-issue">
        {/* Linear's fast-create header (`Rr`, a `b8` row): 12px all round, the controls 12px clear of the breadcrumb. */}
        <div className="create-issue-header">
          <Text variant="mini" color="muted" wrap="truncate" className="flex flex-1 items-center gap-1.5">
            <PropertyPill
              label="Space"
              current={board.name}
              value={board.name}
              icon={<Icon name="board" size={14} />}
              menu={ComposerBoardMenu}
              menuProps={{ boards, value: board.id, onChange: (to: number) => setDraft((d) => switchBoard(d, board.id, to, (key) => get().issues.get(key), boardProjects(to))) }}
            />
            <Icon name="chevron" size={10} />
            <Text variant="mini" color="inherit" className="text-fg">
              {subIssueOf ? `Sub-issue of ${subIssueOf}` : "New issue"}
            </Text>
          </Text>
          {/* `Hr.rightHandContainer`: 12px clear of the breadcrumb, 6px between controls. */}
          <div className="create-issue-header-actions">
          {saved.length > 0 && (
            <Button type="button" variant="borderless" size="small" onClick={() => setDraftsOpen(true)}>
              Saved drafts ({saved.length})
            </Button>
          )}
          <IconButton
            type="button"
            label={expanded ? "Collapse editor" : "Expand editor"}
            onClick={() => setExpanded(!expanded)}
            variant="borderless"
            size="medium"
            // Linear's fast-create header controls are 32px square (`Hr`): 12px padding + 32 = the 56px header.
            className="size-8"
          >
            <Icon name="expand" />
          </IconButton>
          <Dialog.Close className="size-8" />
          </div>
        </div>
        {/* Linear's body (`$.body`, 0 6px) around the issue editor (`$.issueEditor`, 0 12px): title and description 18px in. */}
        <div className="create-issue-body">
        {/* Linear's fast-create title (dQ, size regular): borderless, 18px semibold. */}
        <input
          {...NO_AUTOFILL}
          ref={titleRef}
          autoFocus
          aria-label="Issue title"
          {...titleLimit.props}
          className="create-issue-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={titleKeyDown(COMPOSER_TITLE, (at) =>
            focusEditorAt(document.getElementById("create-description"), at),
          )}
          placeholder="Issue title"
        />
        {titleLimit.message}
        <ComposerEditor
          key={draftIndex}
          id="create-description"
          placeholder="Add description…"
          previousInput={{ element: () => titleRef.current, arrows: COMPOSER_TITLE.arrows }}
          initial={description}
          onChange={setDescription}
          attachments={attachments}
          expanded={expanded}
          tabLeaves
        />
        </div>
        {/* One row of chips, as Linear's: it scrolls sideways rather than wrapping. Its theme is the dialog's elevated once
            more, as Linear's chips paint (BJ-222, control-tokens.css). */}
        <div className="create-issue-properties ui-hide-scrollbars" data-create-properties data-elevation="dialog-raised">
          {draft.related && (
            <PendingRelation related={draft.related} remove={() => setDraft(({ related: _related, ...rest }) => rest)} />
          )}
          <PropertyPill
            label="Status"
            current={status?.name ?? ""}
            value={status?.name ?? ""}
            icon={status && <StatusIcon status={status} />}
            menu={StatusMenu}
            menuProps={{
              board,
              value: statusId,
              onChange: (status: string) => setDraft({ ...draft, status }),
            }}
          />
          <PropertyPill
            label="Priority"
            current={draft.priority || (writable ? "Default priority" : "Normal")}
            value={draft.priority || (writable ? undefined : "Normal")}
            icon={<PriorityIcon name={draft.priority || (writable ? undefined : "Normal")} />}
            menu={PriorityMenu}
            menuProps={{
              board,
              value: draft.priority ?? (writable ? "" : "Normal"),
              empty: writable ? "Default priority" : "No priority",
              onChange: (priority: string) => setDraft({ ...draft, priority }),
            }}
          />
          <PropertyPill
            label="Assignee"
            current={draft.assignee?.name ?? "Unassigned"}
            value={draft.assignee?.name}
            icon={<Avatar user={draft.assignee ?? null} size={14} />}
            menu={AssigneeMenu}
            menuProps={{
              board,
              value: draft.assignee ?? null,
              suggested: draft.suggestedAssignees,
              onChange: (assignee: User | null) =>
                setDraft({ ...draft, assignee }),
            }}
          />
          {epicPill && (
            <PropertyPill
              label="Epic"
              current={draftEpic?.summary ?? "No epic"}
              value={draftEpic?.summary}
              icon={<Icon name="layers" size={14} />}
              menu={ProjectMenu}
              menuProps={{
                board,
                project: project?.key,
                value: draftEpic?.key ?? null,
                suggested: draft.suggestedEpics,
                onChange: (epic: string | null) => setDraft({ ...draft, ...epicPatch(epic) }),
              }}
            />
          )}
          <PropertyPill
            label="Labels"
            current={labels || "No labels"}
            value={labels || undefined}
            icon={<Icon name="label" size={14} />}
            menu={LabelsMenu}
            menuProps={{
              board,
              value: labelList,
              onChange: (value: string[]) => setLabels(value.join(", ")),
            }}
          />
          <PropertyPill
            label="Issue type"
            current={type}
            value={type}
            icon={<TypeDot type={type} />}
            menu={TypeMenu}
            menuProps={{
              board,
              value: type,
              choices: types,
              onChange: (type: string) => setDraft({ ...draft, type }),
            }}
          />
          {board.sprints && (
            <PropertyPill label="Sprint" current={sprint?.name ?? NO_SPRINT}
              value={sprint?.name} icon={<Icon name={sprint ? "cycle" : "cycle-none"} size={14} />}
              menu={SprintMenu} menuProps={{ board, value: sprint?.id ?? null,
                onChange: (id: number | null) => setDraft({ ...draft, sprintIds: id === null ? [] : [id] }) }} />
          )}
          {board.estimation && (
            <PropertyPill label="Estimate"
              current={estimateText ?? "No estimate"}
              value={estimateText}
              icon={<Icon name="estimate" size={14} />}
              menu={EstimateMenu}
              menuProps={{ board, value: draft.estimate ?? null,
                onChange: (estimate: number | null) => setDraft({ ...draft, estimate: estimate ?? undefined }) }} />
          )}
          <PropertyPill
            label="Milestone"
            current={draft.milestones?.[0]?.name ?? "No milestone"}
            value={draft.milestones?.[0]?.name}
            icon={<Icon name="flag" size={14} />}
            menu={MilestoneMenu}
            menuProps={{
              board,
              project: project?.key,
              value: draft.milestones ?? [],
              onChange: (milestones: NonNullable<Issue["milestones"]>) =>
                setDraft({ ...draft, milestones }),
            }}
          />
          <PropertyPill
            label="Due date"
            current={draft.due ? shortDate(draft.due, undefined, true) : "No due date"}
            value={draft.due ? shortDate(draft.due, undefined, true) : undefined}
            icon={<Icon name="calendar" size={14} />}
            menu={DueMenu}
            menuProps={{
              board,
              value: draft.due ?? null,
              onChange: (due: string | null) => setDraft({ ...draft, due }),
            }}
          />
          <ComposerMore entries={extraActions} />
        </div>
        <div className="create-issue-extras">
        {/* Text has no semantic danger color; keep the validation alert styling. */}
        {noParentType && (
          <p role="alert" className="mt-3 text-[12px] text-danger">
            {noParentType}
          </p>
        )}
        {draft.subIssues?.map((summary, index) => <div key={index} className="mt-2 flex items-center gap-2"><TextInput
          // A row added from More actions or ⌘⇧O takes focus, as Linear's new sub-issue editor does.
          autoFocus={index === focusSub}
          maxLength={TITLE_MAX}
          aria-label={`Pending sub-issue ${index + 1}`}
          value={summary}
          onChange={e => setDraft(d => ({ ...d, subIssues: d.subIssues?.map((title, i) => i === index ? e.target.value : title) }))}
          // Enter moves on to the next row, or starts one after a titled last row; it never submits the issue (R3-create-D3).
          onKeyDown={e => {
            if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            const next = composerRef.current?.querySelector<HTMLInputElement>(`[aria-label="Pending sub-issue ${index + 2}"]`);
            if (next) next.focus();
            else if (summary.trim()) addSubIssue();
          }}
          placeholder="Sub-issue title"
        /><IconButton type="button" label={`Remove pending sub-issue ${index + 1}`} onClick={() => setDraft(d => ({ ...d, subIssues: d.subIssues?.filter((_, i) => i !== index) }))}><Icon name="close" /></IconButton></div>)}
        {linkInput !== null && <div className="mt-2 flex items-center gap-2"><TextInput
          autoFocus
          aria-label="New issue link URL"
          value={linkInput}
          onChange={e => setLinkInput(e.target.value)}
          // Enter adds the link, as the Add link button (Linear's Add link… dialog confirms on Enter); never the issue (R3-create-D3).
          onKeyDown={e => {
            if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            addLink();
          }}
          placeholder="https://"
        /><Button type="button" variant="secondary" size="medium" disabled={!typedResourceURL(linkInput)} onClick={addLink}>Add link</Button><Button type="button" variant="borderless" size="medium" onClick={closeLink}>Cancel link</Button></div>}
        {draft.resources?.map(resource => <div key={resource.id} className="mt-2 flex items-center gap-2"><Text variant="mini">{resource.title}</Text><IconButton type="button" label={`Remove link ${resource.title}`} onClick={() => setDraft(d => ({ ...d, resources: d.resources?.filter(r => r.id !== resource.id) }))}><Icon name="close" /></IconButton></div>)}
        <Attachments.List />
        </div>
        {/* Linear's footer (`Si`): 0 12px 12px, the paperclip (secondary, medium) at the left 18px clear of Create more
            (small switch) and Create issue at the right. */}
        <div className="create-issue-footer">
          <span>
            <Attachments.Button />
          </span>
          <div className="flex items-center gap-3">
          <Switch size="small" isSelected={more} onChange={setMore} className="flex items-center gap-1.5" title="Create more issues">
            <Switch.Indicator />
            <Text variant="mini" color="inherit">
              Create more
            </Text>
          </Switch>
          {/* A plain button: the composer has no form to submit, so the click itself creates the issue. */}
          <Button
            type="button"
            onClick={submit}
            disabled={!title.trim() || filesBusy || !!noParentType}
            variant="primary"
            size="medium"
          >
            {initial.copy ? "Save copy" : "Create issue"}
          </Button>
          </div>
        </div>
      </div>
      </Attachments>
    </Dialog>
  );
}

/** Linear's "…" after the composer chips (More actions, secondary small): what the modal adds besides properties. */
function ComposerMore({ entries }: { entries: ActionEntry[] }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <IconButton
        label="More actions"
        variant="secondary"
        size="small"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <Icon name="dots" />
      </IconButton>
      {anchor && <ActionMenu label="More actions" anchor={anchor} entries={entries} close={() => setAnchor(null)} />}
    </>
  );
}

/** The types `issue` can change to, for the type menu and Issue options. */
const issueTypes = (issue: Issue, options: JiraOptions, issues: Issue[]) =>
  typeChoices(
    issue.type,
    options.types?.[issue.project?.key ?? ""],
    issues.flatMap((i) =>
      sharesBoard(i, issue) && i.type && i.project?.key === issue.project?.key
        ? [i.type]
        : [],
    ),
  );
export type IssueField =
  | "status"
  | "assignee"
  | "priority"
  | "type"
  | "labels"
  | "project"
  | "milestone"
  | "sprint"
  | "estimate"
  | "due";
type IssueMenuProps = {
  issue: Issue;
  anchor: HTMLElement | null;
  close: () => void;
};
const issueFieldMenus = {
  status: IssueStatusMenu,
  assignee: IssueAssigneeMenu,
  priority: IssuePriorityMenu,
  type: IssueTypeMenu,
  labels: IssueLabelsMenu,
  project: IssueProjectMenu,
  milestone: IssueMilestoneMenu,
  sprint: IssueSprintMenu,
  estimate: IssueEstimateMenu,
  due: IssueDueMenu,
};
/** The open issue's property button a picker opens beside: the focused label chip for labels, else its `prop-<field>` row.
 *  Any other target (a shortcut over a board card, list row or sub-issue row) has none, and Linear opens its command menu. */
function propertyButton(field: IssueField, key: string): HTMLElement | null {
  const s = get();
  if (!s.panel || s.document || s.selected !== key) return null;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const button =
    (focused && anchorsField(field, focusOf(focused)) ? focused : null) ??
    document.getElementById(`prop-${field}`);
  return button?.getClientRects().length ? button : null;
}
/** What a focused element is to the properties: a label chip, or the field whose `prop-<field>` row it is. */
function focusOf(element: HTMLElement): PropertyFocus {
  return {
    labelChip: !!element.closest("[data-label-chip]"),
    row: element.id.startsWith("prop-") ? element.id.slice("prop-".length) : null,
  };
}
/** Route before mounting the adapter so only the selected field subscribes. Beside `anchor` (a property button that opened it) or
 *  the open issue's property button; otherwise Linear's command menu on the issue (ISSUE-11). */
export function PropertyPicker({
  issue,
  field,
  anchor: trigger,
  close: done,
}: {
  issue: Issue;
  field: IssueField;
  anchor?: HTMLElement;
  close?: () => void;
}) {
  const [anchor] = useState(() => trigger ?? propertyButton(field, issue.key));
  const FieldMenu = issueFieldMenus[field];
  const menu = (
    <FieldMenu
      issue={issue}
      anchor={anchor}
      close={done ?? (() => ui.send({ type: "overlay.close" }))}
    />
  );
  return anchor ? menu : <CommandTarget issue={issue}>{menu}</CommandTarget>;
}

function IssueStatusMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => issueBoard(issue, s));
  const props = { board, anchor, close };
  return (
    <StatusMenu
      {...props}
      value={issue.status}
      onChange={(status) => actions.status(issue.key, status)}
    />
  );
}

function IssueAssigneeMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => issueBoard(issue, s));
  const props = { board, anchor, close };
  return (
    <AssigneeMenu
      {...props}
      value={issue.assignee ?? null}
      onChange={(assignee) => actions.assign(issue.key, assignee)}
    />
  );
}

function IssuePriorityMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => issueBoard(issue, s));
  const writable = useStore((s) => s.writable);
  const props = { board, anchor, close };
  const patch = (value: Partial<Issue>) => actions.patch(issue.key, value);
  return (
    <PriorityMenu
      {...props}
      empty={clearPriorityRow(writable)}
      value={issue.priority ?? ""}
      onChange={(priority) => patch({ priority: priority || undefined })}
    />
  );
}

function IssueTypeMenu({ issue, anchor, close }: IssueMenuProps) {
  const all = useStore((s) => s.issues);
  const options = useStore((s) => s.options);
  const board = useStore((s) => issueBoard(issue, s));
  const props = { board, anchor, close };
  const patch = (value: Partial<Issue>) => actions.patch(issue.key, value);
  return (
    <TypeMenu
      {...props}
      value={issue.type ?? ""}
      choices={issueTypes(issue, options, [...all.values()])}
      onChange={(type) => {
        if (type !== issue.type) patch({ type });
      }}
    />
  );
}

function IssueLabelsMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => issueBoard(issue, s));
  const props = { board, anchor, close };
  const patch = (value: Partial<Issue>) => actions.patch(issue.key, value);
  return (
    <LabelsMenu
      {...props}
      value={issue.labels}
      onChange={(labels) => patch({ labels })}
    />
  );
}

/** The issue's project is its epic, set through its Jira parent; its Jira project never changes (shared/epics.ts). */
function IssueProjectMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => issueBoard(issue, s));
  const epic = useStore((s) => epicOf(issue, (key) => s.issues.get(key)));
  return (
    <ProjectMenu
      board={board}
      anchor={anchor}
      close={close}
      project={issue.project?.key}
      value={epic ?? null}
      onChange={(next) => {
        // Defence in depth: the triggers hide for an epic or a sub-issue, and Jira would refuse the parent anyway.
        if (!epicLocked(issue, (key) => get().issues.get(key)) && next !== (epic ?? null)) actions.patch(issue.key, epicPatch(next));
      }}
    />
  );
}

function IssueSprintMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => sprintBoardFor(issue, s));
  if (!board) return null;
  return <SprintMenu board={board} anchor={anchor} close={close} value={issueSprint(issue, board.sprints)?.id ?? null}
    onChange={(id) => actions.sprint(issue.key, board, id)} />;
}

function IssueEstimateMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => estimationBoardFor(issue, s));
  if (!board?.estimation) return null;
  return <EstimateMenu board={board} anchor={anchor} close={close} value={issue.estimatesByField?.[board.estimation.fieldId] ?? null}
    onChange={(value) => actions.estimate(issue.key, board, value)} />;
}

function IssueMilestoneMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = useStore((s) => issueBoard(issue, s));
  const props = { board, anchor, close };
  const patch = (value: Partial<Issue>) => actions.patch(issue.key, value);
  return (
    <MilestoneMenu
      {...props}
      project={issue.project?.key}
      value={issue.milestones ?? []}
      onChange={(milestones) => patch({ milestones })}
    />
  );
}

function IssueDueMenu({ issue, anchor, close }: IssueMenuProps) {
  const board = undefined;
  const props = { board, anchor, close };
  const patch = (value: Partial<Issue>) => actions.patch(issue.key, value);
  return (
    <DueMenu
      {...props}
      value={issue.due ?? null}
      onChange={(due) => patch({ due })}
    />
  );
}

export function BoardDetails({
  board,
  issues,
  header,
}: {
  board: Board;
  issues: Issue[];
  /** A sprint board's sprint blocks, above the breakdown tabs. */
  header?: ReactNode;
}) {
  const [tab, setTab] = useState<Grouping>("assignee");
  const { filters } = useViewSettings(board.id);
  const tabs: [Grouping, string][] = [
    ["assignee", "Assignees"],
    ["label", "Labels"],
    ["priority", "Priority"],
    ["project", "Epics"],
  ];
  return (
    <aside
      aria-label="Board details"
      className="w-[300px] shrink-0 overflow-y-auto border-l border-line p-3"
    >
      {header}
      <Tabs value={tab} onValueChange={(value) => setTab(value as Grouping)}>
        <Tabs.List aria-label="Board summary" className="mb-4">
          {tabs.map(([id, label]) => (
            <Tabs.Tab key={id} value={id}>
              {label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs>
      {buckets(issues, tab, board, issues)
        .filter((g) => g.issues.length)
        .map((group) => {
          const field: Field = tab === "label" ? "labels" : (tab as Field);
          // Like Linear, a bucket filters the view, and clicking it again clears that filter.
          const active = filters.children.find(
            (c) =>
              "field" in c &&
              c.field === field &&
              c.op === "is" &&
              c.values.length === 1 &&
              c.values[0] === group.id,
          );
          return (
            <Button
              key={group.id}
              aria-pressed={!!active}
              title={active ? "Clear filter" : undefined}
              onClick={() =>
                active
                  ? updateRule(board.id, active.id, null)
                  : setOnlyRule(board.id, {
                      id: newId(),
                      field,
                      op: "is",
                      values: [group.id],
                    })
              }
              variant="borderless"
              size="medium"
              className="mb-1 w-full justify-start gap-2"
            >
              <span className="flex-1 truncate">{group.name}</span>
              <CountBadge background="filled">{group.issues.length}</CountBadge>
            </Button>
          );
        })}
      {/* This sidebar empty hint is inline copy, not a viewport EmptyState. */}
      {!issues.length && (
        <Text as="p" variant="small" color="muted">
          No issues in this view.
        </Text>
      )}
    </aside>
  );
}

/**
 * A board column's or list group's menu, one builder for the header's ⋯ and its right-click.
 * Board column (Linear's IssueList `qu`, whose `actions` and `contextualActions` are one list): Select all in column (when it has
 * issues), Hide column, ┄ Order completed by recency (completed groups, `vo`).
 * List group (useListContextualActions `h`): Collapse/Expand, Collapse all/Expand all (ListCell `toggleAllGroupsAction`),
 * ┄ Select all in group, Hide group, ┄ Order completed by recency. Select all is left out while the group is collapsed.
 */
export function groupMenuEntries({
  unit,
  issues,
  hide,
  completed,
  display,
  collapse,
}: {
  unit: "column" | "group";
  issues: Issue[];
  hide: () => void;
  completed: boolean;
  display: Display;
  /** List groups only: the group's own toggle, and the toggle that gives every group the opposite of this one's state. */
  collapse?: { collapsed: boolean; toggle: () => void; toggleAll: () => void };
}): ActionEntry[] {
  const selectable = issues.length > 0 && !collapse?.collapsed;
  return joinGroups(
    collapse
      ? [
          { name: collapse.collapsed ? "Expand" : "Collapse", run: collapse.toggle },
          // Linear's `$t` (ListCell): "Expand all" while this group is collapsed, whatever the other groups are.
          { name: collapse.collapsed ? "Expand all" : "Collapse all", run: collapse.toggleAll },
        ]
      : [],
    [
      ...(selectable
        ? [{ name: `Select all in ${unit}`, run: () => set({ columnSelection: new Set(issues.map((issue) => issue.key)) }) }]
        : []),
      { name: `Hide ${unit}`, run: hide },
    ],
    completed
      ? [
          {
            name: "Order completed by recency",
            selected: display.completedRecency,
            run: () => setDisplay(get().board, { completedRecency: !display.completedRecency }),
          },
        ]
      : [],
  );
}

/** A column header's ⋯; `entries` is read when it opens, as the header's right-click reads it. */
export function GroupMenu({ name, entries }: { name: string; entries: () => ActionEntry[] }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <div className="ml-auto">
      <IconButton
        label={`Options for ${name}`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(e) => {
          setAnchor(anchor ? null : e.currentTarget);
        }}
        variant="borderless"
        size="small"
      >
        <Icon name="dots" />
      </IconButton>
      {anchor && (
        <ActionMenu
          label={`Column ${name}`}
          anchor={anchor}
          entries={entries()}
          close={() => setAnchor(null)}
        />
      )}
    </div>
  );
}

/** Where an issue menu's "…" entries go: link, pull request and history open inside Issue options, the rest their own overlay. */
export const openIssueDialog = (issue: Issue) => (kind: IssueMenuDialog) => {
  if (kind === "link" || kind === "pull-request" || kind === "history") {
    post("issue-options-start", kind);
    ui.send({ type: "overlay.open", overlay: "options", target: issue.key });
  } else if (kind !== "rename")
    ui.send({ type: "overlay.open", overlay: kind === "assignee" ? "assign" : kind, target: issue.key });
};
export function IssueOptions({ issue }: { issue: Issue }) {
  const close = () => ui.send({ type: "overlay.close" });
  const point = useStore((s) => s.issueOptionsPoint),
    [view, setView] = useState(() => kept("issue-options-start"));
  useCommand("issue-options-start", (start) => {
    if (start === "reminder" || start === "due") return;
    setView(start);
    return true;
  });
  const historyOpen = view === "history";
  const linkOpen = view === "link" || view === "pull-request";
  const resourceKind = view === "pull-request" ? "pull-request" : "link";
  // One dialog for both ways in, as Linear's (`Xz` → `sJt`): Jira's versions and this app's kept revisions together.
  if (historyOpen) return <IssueDescriptionHistory issue={issue} close={close} />;
  if (linkOpen)
    return <ResourceForm issue={issue} kind={resourceKind} close={close} />;
  const entries = issueMenuEntries(issue, {
    close,
    presentation: point ? "row" : "detail",
    openDialog: openIssueDialog(issue),
  });
  return (
    <ActionMenu
      anchor={point ? undefined : document.getElementById("issue-options")}
      point={point ?? undefined}
      entries={entries}
      label="Issue options"
      close={close}
    />
  );
}

const AttachmentsContext = createContext<{
  attachments: NonNullable<Issue["attachments"]>;
  listed: NonNullable<Issue["attachments"]>;
  onChange: (files: NonNullable<Issue["attachments"]>) => void;
  pick: () => void;
  busy: boolean;
  attach: RefObject<HTMLButtonElement | null>;
} | null>(null);
const useAttachments = () => {
  const context = use(AttachmentsContext);
  if (!context) throw new Error("Attachments parts need an <Attachments> around them.");
  return context;
};

/** The create form's attachments: chosen files are saved locally. The provider owns the file input and its state; the form
 *  places `Attachments.Button` (Linear's paperclip) and `Attachments.List` where its layout wants them. */
function AttachmentsRoot({
  attachments = [],
  listed,
  onChange,
  onBusy,
  children,
}: {
  attachments: Issue["attachments"];
  /** The files the list shows, when the owner draws some of them elsewhere (copied media in the description). */
  listed?: NonNullable<Issue["attachments"]>;
  onChange: (files: NonNullable<Issue["attachments"]>) => void;
  onBusy?: (busy: boolean) => void;
  children: ReactNode;
}) {
  const file = useRef<HTMLInputElement>(null),
    attach = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <AttachmentsContext value={{ attachments, listed: listed ?? attachments, onChange, busy, attach, pick: () => file.current?.click() }}>
      {/* Native file selection is outside the text-field primitive family. */}
      <input
        ref={file}
        type="file"
        multiple
        aria-label="Choose attachments"
        className="hidden"
        onChange={async (e) => {
          const input = e.currentTarget,
            selected = [...(input.files ?? [])];
          const addFiles = async (filesToAdd: File[]) => {
            setBusy(true);
            onBusy?.(true);
            try {
              const files = await keepComposerFiles(filesToAdd);
              onChange([...attachments, ...files]);
            } catch (error) {
              showNotification(uploadFailed(error));
            } finally {
              setBusy(false);
              onBusy?.(false);
            }
          };
          input.value = "";
          await addFiles(selected);
        }}
      />
      {children}
    </AttachmentsContext>
  );
}
function AttachButton() {
  const { pick, busy, attach } = useAttachments();
  return (
    <IconButton
      ref={attach}
      label="Attach images, files, or videos"
      tooltip={busy ? "Saving file…" : undefined}
      disabled={busy}
      variant="secondary"
      size="medium"
      onClick={pick}
    >
      <Icon name="paperclip" />
    </IconButton>
  );
}
function AttachmentsBody() {
  const { attachments, listed, onChange, attach } = useAttachments();
  // Removing from the shown list keeps the files drawn elsewhere.
  const hidden = attachments.filter((a) => !listed.includes(a));
  return (
    <Text as="div" variant="mini" color="inherit">
      <AttachmentList attachments={listed} onChange={(files) => onChange([...hidden, ...files])} attachButton={attach} />
    </Text>
  );
}
export const Attachments = Object.assign(AttachmentsRoot, { Button: AttachButton, List: AttachmentsBody });

/** Attached files, each with a remove button that returns focus to the owner's attach button. */
function AttachmentList({
  attachments,
  onChange,
  issueKey,
  attachButton,
}: {
  attachments: NonNullable<Issue["attachments"]>;
  onChange: (files: NonNullable<Issue["attachments"]>) => void;
  issueKey?: string;
  attachButton: RefObject<HTMLButtonElement | null>;
}) {
  return attachments.map((a) => (
    <div key={a.id} className="relative mt-2">
      <MediaView
        node={{ type: "media", attrs: { id: a.id, type: "file" } }}
        issueKey={issueKey}
        attachments={attachments}
      />
      <IconButton
        type="button"
        label={`Remove attachment ${a.name}`}
        onClick={() => {
          onChange(attachments.filter((f) => f.id !== a.id));
          // Focus returns to the attach button, as after removing a resource, not to <body>.
          requestAnimationFrame(() => attachButton.current?.focus());
        }}
        variant="borderless"
        size="medium"
        className="absolute right-1 -top-2 z-10"
      >
        <Icon name="close" />
      </IconButton>
    </div>
  ));
}

export function PersonalIssueDetails({ issue, children }: { issue: Issue; children: ReactNode }) {
  const [reactionAnchor, setReactionAnchor] = useState<HTMLElement | null>(
    null,
  );
  const toggleReaction = (emoji: string) =>
    actions.patch(issue.key, {
      reactions: issue.reactions?.includes(emoji)
        ? issue.reactions.filter((r) => r !== emoji)
        : [...(issue.reactions ?? []), emoji],
    });
  const full = useStore((s) => s.full.get(issue.key));
  const attach = useRef<HTMLButtonElement>(null);
  const { visible, embedded } = attachmentSplit(issue, full?.fields);
  return (
    <Text className="mt-2.5 space-y-3" as="div" variant="mini" color="inherit">
      {/* Linear (RAJ-52): 26px below the last paragraph (the description surface's 16px bottom padding, then 10px), 6px left of the text and 16px above the sub-issues header, reaction pills 8px apart, then the round add-reaction and attach buttons. */}
      {/* The pills keep Linear's chip geometry; add and attach are Jx (borderless/medium IconButton), 28px round. */}
      <div data-reactions className="-ml-1.5 flex flex-wrap items-center">
        <div className="flex flex-wrap items-center gap-2 empty:hidden [&:not(:empty)]:mr-2">
          {issue.reactions?.map((emoji) => (
            <ReactionPill key={emoji} emoji={emoji} onRemove={() => toggleReaction(emoji)} />
          ))}
        </div>
        <IconButton
          label="Add reaction"
          aria-expanded={!!reactionAnchor}
          onClick={(e) => setReactionAnchor(e.currentTarget)}
        >
          <Icon name="smile" size={14} />
        </IconButton>
        <IconButton
          ref={attach}
          label="Attach images, files, or videos"
          onClick={() =>
            document
              .getElementById("description")
              ?.closest(".rich-editor")
              ?.querySelector<HTMLInputElement>("input[type=file]")
              ?.click()
          }
        >
          <Icon name="paperclip" size={14} />
        </IconButton>
      </div>
      {reactionAnchor && (
        <ReactionPicker
          anchor={reactionAnchor}
          close={() => setReactionAnchor(null)}
          choose={toggleReaction}
        />
      )}
      {/* The paperclip above attaches through the description editor; this is only the list. */}
      <Text className="mt-3" as="div" variant="mini" color="inherit">
        <AttachmentList
          issueKey={issue.key}
          attachButton={attach}
          attachments={visible}
          onChange={(attachments) =>
            actions.patch(issue.key, {
              attachments: [...embedded, ...attachments],
            })
          }
        />
      </Text>

      {children}
      <IssueResources issue={issue} />
    </Text>
  );
}

export function Subscribers({ issue }: { issue: Issue }) {
  const people = usePeople(issue.watchers);
  const watching = (user: User) =>
    !!issue.watchers?.some((u) => u.id === user.id);
  // Linear's subscribers menu: a multi-select people menu that stays open while you toggle.
  return (
    <Modal
      label="Change subscribers"
      anchorId="issue-subscribers"
      fit
      close={() => ui.send({ type: "overlay.close" })}
    >
      <Menu>
        <Menu.Input
          autoFocus
          aria-label="Change subscribers"
          placeholder="Change subscribers…"
        />
        <Menu.List maxHeight={LIMIT_HEIGHT}>
          <Menu.Empty>No people found</Menu.Empty>
          {people.map((user) => (
            <Menu.Item
              key={user.id}
              value={`${user.name} ${user.id}`}
              checkbox={watching(user)}
              icon={<Avatar user={user} size={16} />}
              hint={issue.assignee?.id === user.id ? "Assignee" : undefined}
              onSelect={() =>
                actions.patch(issue.key, {
                  watchers: watching(user)
                    ? (issue.watchers ?? []).filter((u) => u.id !== user.id)
                    : [...(issue.watchers ?? []), user],
                })
              }
            >
              {user.name}
            </Menu.Item>
          ))}
        </Menu.List>
      </Menu>
    </Modal>
  );
}

/** Linear's "Mark as" command menu (RAJ-52): the kind comes from the menu item, so there is no type picker; its placeholder, Create row and Enter hint follow the kind. */
const MARK: Record<
  string,
  {
    placeholder: string;
    enter: string;
    create?: string;
    draft?: "related" | "blocked" | "blocking";
  }
> = {
  related: {
    placeholder: "Search for issue to reference…",
    enter: "Mark as related",
    create: "Create new issue related to",
    draft: "related",
  },
  blocked: {
    placeholder: "Search for issue to mark blocked by…",
    enter: "Mark as blocked by",
    create: "Create new issue blocking",
    draft: "blocking",
  },
  blocking: {
    placeholder: "Search for issue to mark as blocked by {key}…",
    enter: "Mark as blocking",
    create: "Create new issue blocked by",
    draft: "blocked",
  },
  duplicate: {
    placeholder: "Search for issue to mark as duplicate of…",
    enter: "Select",
  },
  parent: {
    placeholder: "Search for issue to set as a parent…",
    enter: "Set as parent",
  },
  child: {
    placeholder: "Search for issue to add as a sub-issue…",
    enter: "Add as sub-issue",
  },
};
/** Linear's mark-as pickers list 3 recent issues (startup-root sX = 3, and 3 for duplicate). */
const MARK_RECENT = new Set(["related", "blocked", "blocking", "duplicate"]);
export function Relations({ issue }: { issue: Issue }) {
  const all = useStore((s) => s.issues),
    boards = useStore((s) => s.boards);
  const [query, setQuery] = useState(""),
    [selected, setSelected] = useState(""),
    [peek, setPeek] = useState(false);
  const kind = useStore((s) => s.relation);
  const close = () => ui.send({ type: "overlay.close" });
  const mark = MARK[kind] ?? MARK.related!;
  // Linear's mark-as pickers (startup-root mI): an issue the link would repeat stays out of the 3 recent ones, and a search
  // lists it disabled with the reason (R3-relations-D6). "Related issues" offers this issue's related ones first.
  // ponytail: "Recent" is most recently updated; Linear uses recently viewed.
  const disabled = alreadyLinked(issue.relations, kind);
  const linked = new Set<string>();
  const lookup = (key: string) => all.get(key);
  if (kind === "parent" || kind === "child")
    for (const i of all.values())
      if (parentOf(i, lookup) === issue.key || i.key === parentOf(issue, lookup)) linked.add(i.key);
  // Jira takes a parent only one hierarchy level up in the same project; best match first, so Enter never picks a partial match over an exact one.
  // Parent and sub-issue are parent issues only: an epic is a project, set with Project, so it is never offered here (canNest).
  const fits = (i: Issue) =>
    i.key !== issue.key &&
    !linked.has(i.key) &&
    (!!query || !disabled.has(i.key)) &&
    matchRank(query, i) >= 0 &&
    (kind === "parent"
      ? canNest(i, issue) && canParent(get(), i, issue)
      : kind === "child"
        ? canNest(issue, i) && canParent(get(), issue, i)
        : true);
  const ranked = (list: Issue[]) =>
    list
      .map((i) => [matchRank(query, i), i] as const)
      .sort(([a, x], [b, y]) => a - b || compareText(y.updated, x.updated))
      .map(([, i]) => i);
  const relatedIssues = ["blocked", "blocking", "duplicate"].includes(kind)
    ? ranked(
        (issue.relations ?? [])
          .filter((r) => r.kind === "related")
          .map((r) => all.get(r.key))
          .filter((i): i is Issue => !!i && fits(i)),
      )
    : [];
  const recent = useMemo(
    () =>
      ranked(
        [...all.values()].filter((i) => fits(i) && !relatedIssues.includes(i)),
      ).slice(0, query ? 40 : MARK_RECENT.has(kind) ? 3 : 8),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Memo invalidation follows draft identity or relation inputs; render-local helpers would invalidate every render.
    [all, query, kind, issue],
  );
  // The menu highlights the first row as the query changes, so the group holding the best match goes first.
  const relatedFirst =
    !recent[0] ||
    (!!relatedIssues[0] &&
      matchRank(query, relatedIssues[0]) <= matchRank(query, recent[0]));
  const add = (target: Issue) => {
    if (kind === "parent") {
      let ancestor: Issue | undefined = target;
      const seen = new Set([issue.key]);
      while (ancestor) {
        if (seen.has(ancestor.key)) {
          set({ perf: "A parent cannot be its own descendant" });
          return;
        }
        seen.add(ancestor.key);
        ancestor = ancestor.parent ? all.get(ancestor.parent) : undefined;
      }
      if (!canNest(target, issue)) return;
      actions.patch(issue.key, { parent: target.key });
    } else if (kind === "child") {
      for (
        let ancestor: Issue | undefined = issue;
        ancestor;
        ancestor = ancestor.parent ? all.get(ancestor.parent) : undefined
      )
        if (ancestor.key === target.key) {
          set({ perf: "A parent cannot be its own descendant" });
          return;
        }
      if (!canNest(issue, target)) return;
      actions.patch(target.key, { parent: issue.key });
    } else if (kind === "duplicate") actions.markDuplicate(issue.key, target.key);
    else actions.relate(issue.key, target.key, kind);
    close();
  };
  const create =
    mark.create && !query
      ? () => {
          close();
          beginCreate({
            related: { key: issue.key, kind: mark.draft! },
            project: issue.project,
          });
        }
      : kind === "child" && !query && canHaveSubIssues(get(), issue)
        ? () => {
            close();
            createSubIssue(issue);
          }
        : null;
  // Linear's command-menu footer (BJ-53): → Quick look peeks the highlighted issue beside the list, ← closes it, and
  // ⌥↵ More actions opens that issue's row menu. Both are this menu's own keys, like ↵, so they stay out of the registry.
  const candidate = all.get(selected.replace(/^related:/, ""));
  // Linear's onOpenNestedCommandMenu: the actions open over this menu, Esc comes back to it, and running one closes both.
  const [nested, setNested] = useState<{ issue: Issue; point?: { x: number; y: number } } | null>(null);
  const moreActions = (target: Issue) => {
    const rect = document.querySelector(".menu-item[data-focused]")?.getBoundingClientRect();
    setNested({ issue: target, point: rect ? { x: rect.right - 200, y: rect.top } : undefined });
  };
  const closingAll = (entries: ActionEntry[]): ActionEntry[] =>
    entries.map((entry) => ({
      ...entry,
      children: entry.children && closingAll(entry.children),
      run: entry.run && (() => (close(), entry.run!())),
    }));
  const row = (i: Issue, group: string) => (
    <Menu.Item
      key={`${group}${i.key}`}
      value={group === "related" ? `related:${i.key}` : i.key}
      onSelect={() => add(i)}
      icon={<StatusIcon status={statusOf(boards, i)} />}
      disabled={disabled.has(i.key)}
      hint={disabled.get(i.key)}
    >
      <EntityIdentifier className="mr-2 text-[var(--menu-fg-3)]">{i.key}</EntityIdentifier>
      <span className="truncate text-[var(--menu-fg)]">{i.summary}</span>
    </Menu.Item>
  );
  const relatedGroup = relatedIssues.length > 0 && (
    <Menu.Group heading="Related issues">
      {relatedIssues.map((i) => row(i, "related"))}
    </Menu.Group>
  );
  return (
    <>
    {/* Command-style relations retain MenuSurface: Dialog has no command placement variant. */}
    <Modal label="Issue relations" close={close} command width={peek ? 720 + 415 : 720}>
      <Menu
        filter="none"
        search={query}
        onSearchChange={(value) => {
          setQuery(value);
          setPeek(false);
        }}
        width="auto"
        value={selected}
        onValueChange={setSelected}
        data-kind={kind}
        className="flex min-h-0 flex-col"
        // Capture: the menu's own ArrowRight (open a submenu) and Enter come after.
        onKeyDownCapture={(e) => {
          const input = e.target as HTMLInputElement;
          if (e.key === "Enter" && e.altKey && candidate) {
            e.preventDefault();
            moreActions(candidate);
          } else if (
            e.key === "ArrowRight" &&
            candidate &&
            !peek &&
            input.selectionStart === input.value?.length
          ) {
            e.preventDefault();
            setPeek(true);
          } else if (e.key === "ArrowLeft" && peek) {
            e.preventDefault();
            setPeek(false);
          }
        }}
      >
        <div className="px-1.5 pt-1.5">
          <Menu.Input
            autoFocus
            aria-label="Find related issue"
            placeholder={mark.placeholder.replace("{key}", issue.key)}
            className="h-10 w-full rounded-xl bg-transparent px-3 text-[13px] text-[var(--menu-fg)] outline-none placeholder:text-[var(--menu-placeholder)]"
          />
        </div>
        <div className="flex min-h-0">
        <div className="min-w-0 flex-1">
        <Menu.List>
          {relatedFirst && relatedGroup}
          {recent.length > 0 &&
            (kind === "parent" && !query ? (
              recent.map((i) => row(i, "recent"))
            ) : (
              <Menu.Group heading={query ? "Issues" : "Recent"}>
                {recent.map((i) => row(i, "recent"))}
              </Menu.Group>
            ))}
          {!relatedFirst && relatedGroup}
          {create && (
            <Menu.Group heading="Create">
              <Menu.Item value="create" onSelect={create}>
                <Icon name="plus" size={16} />
                <span className="flex-1 truncate text-[var(--menu-fg)]">
                  {kind === "child"
                    ? "Add sub-issue…"
                    : `${mark.create} ${issue.key}…`}
                </span>
                {kind === "child" && <Shortcut keys="Mod+Shift+O" />}
              </Menu.Item>
            </Menu.Group>
          )}
          <Menu.Empty>No matching issues</Menu.Empty>
        </Menu.List>
        </div>
        {peek && candidate && <IssuePeek issue={candidate} className="border-l border-[var(--menu-line)]" />}
        </div>
        <div className="mark-footer">
          <span>
            <Keycap size="small">↵</Keycap>
            {selected === "create" ? "Select" : mark.enter}
          </span>
          {candidate && (
            <div className="ml-auto flex">
              <Button variant="borderless" size="small" onClick={() => moreActions(candidate)}>
                <Shortcut keys="Alt+Enter" size="small" /> More actions
              </Button>
              {peek ? (
                <Button variant="borderless" size="small" onClick={() => setPeek(false)}>
                  <Shortcut keys="ArrowLeft" size="small" /> Close
                </Button>
              ) : (
                <Button variant="borderless" size="small" onClick={() => setPeek(true)}>
                  Quick look <Shortcut keys="ArrowRight" size="small" />
                </Button>
              )}
            </div>
          )}
        </div>
      </Menu>
    </Modal>
    {/* A sibling, not a child: the relations menu's capture-phase keys (⌥↵, →, ←) must not see the nested menu's. */}
    {nested && (
      <ActionMenu
        label="More actions"
        point={nested.point}
        close={() => setNested(null)}
        entries={closingAll(
          issueMenuEntries(nested.issue, { close, presentation: "row", openDialog: openIssueDialog(nested.issue) }),
        )}
      />
    )}
    </>
  );
}

const BOARD_URL_RE = /^https?:/i;
const BOARD_ID_RE = /^\d+$/;
// Fixed row skeleton widths match real board names & metadata so rows never jump on load.
const SPACE_SKELETON_ROWS = [
  { name: "54%", meta: "34%" },
  { name: "68%", meta: "28%" },
  { name: "46%", meta: "40%" },
  { name: "62%", meta: "32%" },
  { name: "50%", meta: "36%" },
] as const;

/** Linear's "add team", for Jira boards: browse/search Jira boards directly or paste a board link or ID; the board mirrors and opens without a reload. */
export function AddBoard() {
  const sidebarBoards = useStore((s) => s.boards);
  const canRemove = sidebarBoards.length > 1;
  const [value, setValue] = useState(""),
    [busy, setBusy] = useState(false),
    [addingId, setAddingId] = useState<number | null>(null),
    [removingId, setRemovingId] = useState<number | null>(null),
    [error, setError] = useState(""),
    [boards, setBoards] = useState<AvailableBoard[] | null>(null),
    [partial, setPartial] = useState(false),
    [remoteResult, setRemoteResult] = useState<{ query: string; boards: AvailableBoard[] } | null>(null),
    [listError, setListError] = useState(""),
    [reloadKey, setReloadKey] = useState(0),
    [activeIndex, setActiveIndex] = useState(0);
  const close = () => ui.send({ type: "overlay.close" });
  const fallbackTripRecorded = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchAvailableBoards({ refresh: reloadKey > 0, signal: controller.signal }).then(
      (result) => {
        setBoards(result.boards);
        setPartial(result.partial);
        setListError("");
      },
      (err) => {
        if (controller.signal.aborted) return;
        setBoards([]);
        setListError(err instanceof Error ? err.message : "Could not load Jira boards.");
        if (!fallbackTripRecorded.current) {
          fallbackTripRecorded.current = true;
          recordJiraMessage("board-address");
        }
      },
    );
    return () => controller.abort();
  }, [reloadKey]);

  const trimmed = value.trim();
  const looksLikeUrl = BOARD_URL_RE.test(trimmed);
  const looksLikeDirectInput = looksLikeUrl || BOARD_ID_RE.test(trimmed);
  const needsRemoteSearch = partial && !looksLikeUrl && trimmed.length >= 2;
  const remoteMatches = needsRemoteSearch && remoteResult?.query === trimmed ? remoteResult.boards : null;
  const searching = needsRemoteSearch && remoteMatches === null;

  // On huge Jira sites where the initial listing was capped (`partial`), query Jira server-side as the user types.
  useEffect(() => {
    if (!needsRemoteSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchAvailableBoards({ name: trimmed, signal: controller.signal }).then(
        (result) => {
          setRemoteResult({ query: trimmed, boards: result.boards });
        },
        () => {
          if (!controller.signal.aborted) setRemoteResult({ query: trimmed, boards: [] });
        },
      );
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [needsRemoteSearch, trimmed]);

  const visibleBoards = useMemo(() => {
    if (looksLikeUrl) return [];
    if (remoteMatches) return remoteMatches;
    return boards ? filterAvailableBoards(boards, trimmed) : [];
  }, [boards, remoteMatches, looksLikeUrl, trimmed]);

  const clampedIndex = visibleBoards.length ? Math.min(activeIndex, visibleBoards.length - 1) : -1;

  const submitBoard = async (input: string, boardId?: number) => {
    if (busy) return;
    setBusy(true);
    setAddingId(boardId ?? null);
    setError("");
    try {
      const { id, message } = await addBoard(input);
      close();
      navigate({ board: id, selected: null, panel: false });
      showNotification({ text: message });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes(JIRA_MESSAGES["board-address"].phrase) && !fallbackTripRecorded.current) {
        fallbackTripRecorded.current = true;
        recordJiraMessage("board-address");
      }
      setError(message);
    } finally {
      setBusy(false);
      setAddingId(null);
    }
  };

  const selectBoard = (board: AvailableBoard) => {
    if (busy) return;
    if (board.added) {
      close();
      navigate({ board: board.id, selected: null, panel: false });
      return;
    }
    void submitBoard(String(board.id), board.id);
  };

  const handleRemoveBoard = async (board: AvailableBoard) => {
    if (busy || !canRemove) return;
    setBusy(true);
    setRemovingId(board.id);
    setError("");
    try {
      await removeBoard(board.id);
      setBoards((prev) => prev?.map((b) => (b.id === board.id ? { ...b, added: false } : b)) ?? prev);
      setRemoteResult((prev) =>
        prev ? { ...prev, boards: prev.boards.map((b) => (b.id === board.id ? { ...b, added: false } : b)) } : prev,
      );
      showNotification({ text: `Removed ${board.name}`, detail: "Add it again from Add board." });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setRemovingId(null);
    }
  };

  const loading = boards === null && !listError;

  return (
    <Dialog label="Add board" close={close} width={480}>
      <Dialog.Header>
        <Dialog.Title>Add board</Dialog.Title>
        <Dialog.Close />
      </Dialog.Header>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (looksLikeUrl) {
            void submitBoard(trimmed);
            return;
          }
          const picked = clampedIndex >= 0 ? visibleBoards[clampedIndex] : undefined;
          if (picked && !BOARD_ID_RE.test(trimmed)) {
            selectBoard(picked);
            return;
          }
          if (trimmed) void submitBoard(trimmed);
        }}
      >
        <Dialog.Body className="pt-0">
          <div className="relative">
            <TextInput
              autoFocus
              aria-label="Search boards or paste a Jira board link or ID"
              placeholder="Search boards, or paste a Jira board link or ID"
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setActiveIndex(0);
                if (error) setError("");
              }}
              onKeyDown={(e) => {
                if (!visibleBoards.length) return;
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex((i) => (i + 1) % visibleBoards.length);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex((i) => (i - 1 + visibleBoards.length) % visibleBoards.length);
                }
              }}
              className={`w-full ${loading || searching ? "pr-8" : ""}`}
            />
            {(loading || searching) && (
              <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-fg-3">
                <GridLoader variant="scope" size="small" />
              </span>
            )}
          </div>

          {!looksLikeUrl && (
            <div className="mt-2 overflow-hidden rounded-[6px] border border-line bg-panel/40">
              {loading ? (
                <div role="status" aria-busy className="p-1">
                  <span className="sr-only">Loading Jira boards…</span>
                  {SPACE_SKELETON_ROWS.map((row, index) => (
                    <div key={index} className="flex items-center gap-2.5 px-2.5 py-2">
                      <Skeleton width={20} height={20} rounded={4} className="shrink-0" />
                      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <Skeleton width={row.name} height={12} />
                        <Skeleton width={row.meta} height={9} />
                      </div>
                    </div>
                  ))}
                </div>
              ) : listError ? (
                <div className="flex flex-col gap-2 px-3 py-3">
                  <Text as="p" variant="mini" color="muted">
                    {listError} {JIRA_MESSAGES["board-address"].phrase}
                  </Text>
                  <div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="small"
                      disabled={busy}
                      onClick={() => {
                        setListError("");
                        setBoards(null);
                        setReloadKey((k) => k + 1);
                      }}
                    >
                      Retry
                    </Button>
                  </div>
                </div>
              ) : visibleBoards.length > 0 ? (
                <div
                  role="listbox"
                  aria-label="Jira boards"
                  className="max-h-[280px] overflow-y-auto p-1"
                >
                  {visibleBoards.map((board, index) => {
                    const active = index === clampedIndex;
                    const adding = addingId === board.id;
                    const removing = removingId === board.id;
                    const showProjectName =
                      board.projectName && board.projectName.toLowerCase() !== board.name.toLowerCase();
                    const meta = [
                      board.projectKey,
                      showProjectName
                        ? board.projectName
                        : board.type
                          ? board.type.charAt(0).toUpperCase() + board.type.slice(1)
                          : undefined,
                      `#${board.id}`,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <div
                        key={board.id}
                        role="option"
                        aria-selected={active}
                        data-active={active || undefined}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => selectBoard(board)}
                        className={`group flex w-full cursor-pointer items-center gap-2.5 rounded-[5px] px-2.5 py-2 text-left transition-colors hover:bg-sel data-[active=true]:bg-sel ${busy ? "pointer-events-none opacity-60" : ""}`}
                      >
                        <SpaceIcon name={board.name} size={20} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-fg">
                            {board.name}
                          </span>
                          <span className="block truncate text-[11px] text-fg-3">
                            {meta}
                          </span>
                        </span>
                        {adding ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-fg-2">
                            <GridLoader variant="pong" size="small" />
                            <span>Syncing…</span>
                          </span>
                        ) : removing ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-fg-2">
                            <GridLoader variant="pong" size="small" />
                            <span>Removing…</span>
                          </span>
                        ) : board.added ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5">
                            <span className="inline-flex items-center gap-1 text-[11px] text-fg-3">
                              <Icon name="check" size={12} /> Added
                            </span>
                            {canRemove && (
                              <button
                                type="button"
                                aria-label={`Remove ${board.name}`}
                                disabled={busy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRemoveBoard(board);
                                }}
                                className="rounded-[4px] px-1.5 py-0.5 text-[11px] text-fg-3 opacity-0 transition-all hover:bg-red-500/15 hover:text-red-500 group-hover:opacity-100 group-data-[active=true]:opacity-100 focus-visible:opacity-100"
                              >
                                Remove
                              </button>
                            )}
                          </span>
                        ) : (
                          <span className="shrink-0 text-[11px] text-fg-3 opacity-0 transition-opacity group-hover:opacity-100 group-data-[active=true]:opacity-100">
                            Add
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 px-3 py-6 text-fg-3">
                  {searching && <GridLoader variant="scope" size="small" />}
                  <Text variant="mini" color="muted">
                    {searching
                      ? "Searching Jira…"
                      : trimmed
                        ? `No boards matching "${trimmed}".`
                        : "No Jira boards found for this account."}
                  </Text>
                </div>
              )}
            </div>
          )}

          {/* Text has no semantic error color; keep the validation alert styling. */}
          {error ? (
            <p role="alert" className="mt-2 text-[12px] text-red-500">
              {error}
            </p>
          ) : looksLikeUrl ? (
            <Text className="mt-2" as="p" variant="mini" color="muted">
              Press Add board to connect this Jira board. LocalBoard only reads it.
            </Text>
          ) : partial && !listError ? (
            <Text className="mt-2" as="p" variant="mini" color="muted">
              Type a name to search all boards on your Jira site, or paste a board link.
            </Text>
          ) : !listError ? (
            <Text className="mt-2" as="p" variant="mini" color="muted">
              Pick any board to add it to your sidebar, or paste a Jira board link.
            </Text>
          ) : null}
        </Dialog.Body>
        <Dialog.Footer>
          <Button
            type="button"
            onClick={close}
            variant="borderless"
            size="medium"
          >
            Cancel
          </Button>
          {looksLikeDirectInput && (
            <Button
              disabled={!trimmed || busy}
              type="submit"
              variant="primary"
              size="medium"
              icon={busy ? <GridLoader variant="pong" size="small" /> : undefined}
            >
              {busy ? "Syncing…" : "Add board"}
            </Button>
          )}
        </Dialog.Footer>
      </form>
    </Dialog>
  );
}

function ComposerBoardMenu({ boards, value, onChange, anchor, close }: { boards: Board[]; value: number; onChange: (board: number) => void; anchor: HTMLElement | null; close: () => void }) {
 return <Modal label="Choose space" anchor={anchor} close={close} fit><Menu><Menu.Input autoFocus aria-label="Choose space" /><Menu.List>{boards.map(board => <Menu.Item key={board.id} value={board.name} checked={board.id === value} onSelect={() => { onChange(board.id); close(); }}>{board.name}</Menu.Item>)}</Menu.List></Menu></Modal>;
}
