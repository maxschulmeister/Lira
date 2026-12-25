import { IssueHoverCard } from "../features/issue/issue-hover-card";
import { ActivityEntry, ActivityPropertyRow, LinkedTarget } from "../features/issue/activity-entry";
import { fullTime } from "../features/issue/issue-dates";
import { type FullFields, type Issue } from "@lira/shared/issue-model";
import { priorityLabel } from "@lira/shared/priority";
import { useLocation } from "@tanstack/react-router";
import { Group } from "react-aria-components";
import { pageURL, showAnchor } from "../features/navigation/app-navigation";
import { activityTime as ago } from "../features/issue/issue-dates";
import { DescriptionHistoryProvider } from "../features/issue/description-history";
import { jiraUser, useIssueCreation } from "../features/issue/use-issue-creation";
import { AutoResizingTextArea } from "../components/field";
import { DocumentLoadingState } from "../components/empty-state";
import { showNotification } from "../state/app-notifications";
/* oxlint-disable react/no-unstable-nested-components -- Comment heads and avatars are render callbacks supplied to the activity threads. */
import { FavoriteButton } from "../features/navigation/favorite-button";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { finishKeyboardAction } from "../lib/keyboard-timing";
import { type Attachment } from "@lira/shared/attachment-media";
import { ReminderControl } from "../features/reminders/reminders";
import { CommentThreads, useCommentDraft, useDraftFiles } from "../features/comments/comment-threads";
import {
  ACTIVITY_HIGHLIGHT_MS,
  matchActivityAnchor,
  matchUnreadActivityIds,
  revealCentred,
  useAnchorHighlight,
  useLocationAnchor,
  useNotificationReveal,
  useRevealRing,
  type HighlightPhase,
  type MatchableActivity,
} from "../features/comments/anchor-highlight";
import { ImageCommentCard } from "../features/media/image-thread";
import { linkTitle } from "@lira/shared/issue-resource";
import { activityEvents, type ActivityEvent, type Relation } from "../features/issue/issue-activity";
import { ActivityRun, type ActivityItem } from "../features/issue/activity-entry";
import { summaryItems } from "../features/issue/activity-collapse";
import { mergeHistory } from "../features/issue/jira-history";
import { useIssueHistoryState } from "../state/issue-history-query";
import { ActivityGate, useActivityReveal } from "../features/issue/activity-loading";
import { normalizeDocument } from "@lira/shared/document";
import { imageCommentIds } from "../features/media/media-edits";
import { DueIcon, Icon, PriorityIcon, StatusIcon, TypeDot, hue } from "../components/icons";
import { ME, get, useStore, isWatching, sprintBoardFor, statusOf } from "../state/store";
import { issueURL, jiraIssueURL } from "../features/issue/issue-urls";
import { LINEAR_RELATIONS, relationSections } from "@lira/shared/relations";
import { IssueKeyLink } from "../features/navigation/app-link";
import { actions, keepIssueFiles, uploadIssueFile } from "../state/issue-actions";
import { loadFull } from "../state/server-data";
import { currentKey, firstKey } from "../state/browser-outbox";
import { flushLocalChanges } from "../state/local-database";
import { navigate, openIssuesIn, ui } from "../features/navigation/app-navigation";
import { openSettings } from "../features/navigation/settings-nav";
import { listPosition, navigationIssues, visibleOrder } from "@lira/shared/view-model";
import { epicChanges, epicLocked, epicName, epicOf } from "@lira/shared/epics";
import { PersonalIssueDetails } from "../features/issue/personal-controls";
import { SubIssues, TitleParentLine } from "../features/issue/sub-issues";
import { Avatar } from "../components/avatar";
import { DocumentBodyEditor, CommentComposer } from "../features/editor/rich-editor-loader";
import { savedSendCommentOn } from "../state/browser-preferences";
import { submitsOnEnter } from "@lira/shared/send-comment";
import { useTitleLimit } from "../features/editor/title-limit";
import {
  EMPTY_TITLE_TOAST,
  focusEditorAt,
  titleKeyDown,
  titleOnLeave,
  type TitleFlow,
} from "../features/editor/title-flow";
import { hotkeyOf, runShortcut } from "../features/navigation/shortcuts";
import { shortcutTitle } from "../components/keycap";
import { post, useCommand, focusNode } from "../features/navigation/commands";
import { focusComposer } from "../features/navigation/composer-reveal";
import { inboxShown } from "../features/navigation/navigation";
import { useCommentsSeen, useIssueVisit } from "../features/inbox/issue-visit";
import { SplitPanel } from "../features/issue/split-panel";
import { descriptionNotice, descriptionSession, type DescriptionPorts } from "../features/issue/description-session";
import { shortDate } from "../lib/due-date";
import { IssueBreadcrumbs, PageHeader, PaneIssueTitle, useIssueCrumbs } from "../features/navigation/breadcrumbs";
import { stepIssues, type IssueCrumbs } from "../features/navigation/issue-trail";
import { Button, IconButton } from "../components/button";
import { ContextMenu, type ActionEntry } from "../components/action-menu";
import { copyIssue, copyIssueLink } from "../features/issue/issue-copy";
import { PropertyTrigger } from "../components/property-trigger";
import { LabelChip } from "../components/label-chip";
import { lozengeStyle } from "../components/status-lozenge";
import { Text } from "../components/text";
import { EntityIdentifier } from "../components/entity-identifier";
import { IssueDetailsSection, PropertyField } from "../features/issue/issue-details-section";
import { IssueDiffs } from "../features/issue/issue-pull-requests";
// Loaded with the page, as Linear's preview (PBe) is: a lazy viewer suspends, and React's Suspense throttle holds it ~300ms (BJ-233).
import { ImageViewer } from "../features/media/image-viewer";

// --- issue view: a full page, a side panel, or the inbox's pane; the route picks the frame ---

/** The `/issue/KEY-1` route: the open issue as a page. Opened from the inbox's pane, it shows only the issue's chrome and no
 *  stepper, as Linear's IssuePage reached from the inbox (no `InboxActionControls`; its counter is the issue list's, `jf`). In the
 *  pane itself (`issueOrigin`), the inbox shows the issue (tree.tsx `InboxHost`). */
export function IssueScreen() {
  const open = useStore((s) => (s.panel && s.selected && !s.document && !inboxShown(s) ? s.issues.get(s.selected) : undefined));
  const fromInbox = useStore((s) => s.inbox);
  if (!open) return null;
  return <IssuePage issue={open} navigation={fromInbox ? undefined : <PageStepper issue={open} />} />;
}

const closePanel = () => navigate({ panel: false });
const SIDE =
  "issue-detail flex flex-col bg-panel max-md:absolute max-md:inset-0 max-md:z-20 max-md:w-full";

/**
 * Below 1024px the inbox's pane takes the whole content area over the list, as Linear does with the issue it opens there
 * (a page, not a 131px column). The issue pane and the notification pane share this rule, so a window resized into the
 * width lands on the same layout as one loaded at it.
 */
export const NARROW_INBOX_PANE = "max-lg:absolute max-lg:inset-0 max-lg:z-20 max-lg:w-full max-lg:bg-panel";

/** The issue as a full page: breadcrumbs lead the header; `navigation` is the list stepper when it opened from one. */
export const IssuePage = memo(function IssuePage({ issue, navigation }: { issue: Issue; navigation?: ReactNode }) {
  const propertiesHidden = useStore((s) => s.issuePropertiesHidden);
  useLayoutEffect(() => {
    if (issue.key) finishKeyboardAction("open-issue");
  }, [issue.key]);
  return (
    <div className="issue-detail flex min-w-0 flex-1 flex-col" data-mode="page">
      <IssueHeader
        issue={issue}
        trailing={
          <>
            {navigation}
            <FrameControls switchTo="side" />
          </>
        }
      >
        <IssueBreadcrumbs issue={issue} />
      </IssueHeader>
      <IssueBody issue={issue} propertiesHidden={propertiesHidden} />
    </div>
  );
});
/** The issue beside the board in Linear's resizable split panel. */
export const IssueSidePanel = memo(function IssueSidePanel({ issue }: { issue: Issue }) {
  const propertiesHidden = useStore((s) => s.issuePropertiesHidden);
  useLayoutEffect(() => {
    if (issue.key) finishKeyboardAction("open-issue");
  }, [issue.key]);
  return (
    <SplitPanel className={SIDE} data-mode="side" onClose={closePanel}>
      <IssueHeader
        issue={issue}
        trailing={
          <>
            <Stepper issueKey={issue.key} />
            <FrameControls switchTo="page" />
          </>
        }
      >
        <IssueKey issue={issue} />
      </IssueHeader>
      <IssueBody issue={issue} propertiesHidden={propertiesHidden} />
    </SplitPanel>
  );
});
/** The issue filling the inbox's right pane: Linear's SplitIssueView. Its header leads with "KEY Title", which opens the issue's
 *  page (`Hh`), and ends with the notification's actions (`InboxActionControls`); no stepper, no layout switch, no close button
 *  (Escape closes it). The issue starts the body: `IssueInboxView` mounts no notification group. The properties show by width
 *  alone: the pane has no toggle (`]` does nothing there), so a board's hidden sidebar doesn't hide them here. */
export const InboxIssuePane = memo(function InboxIssuePane({
  issue,
  notificationActions,
}: {
  issue: Issue;
  notificationActions: ReactNode;
}) {
  return (
    <aside className={`${SIDE} ${NARROW_INBOX_PANE} min-w-0 flex-1`} data-mode="side">
      <IssueHeader issue={issue} trailing={notificationActions}>
        <PaneIssueTitle issue={issue} />
      </IssueHeader>
      <IssueBody issue={issue} />
    </aside>
  );
});

function IssueKey({ issue }: { issue: Issue }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <TypeDot type={issue.type} />
      <a
        className="text-fg-2 hover:text-fg"
        data-trip="issue-key"
        href={issueURL(issue)}
        target="_blank"
        rel="noreferrer"
      >
        <EntityIdentifier>{issue.key}</EntityIdentifier>
      </a>
    </span>
  );
}

/** The 44px bar: what leads it (`children`), favorite, Issue options and reminder, then the frame's `trailing` controls at the
 *  far end (a stepper and layout buttons, or the inbox's notification actions). */
function IssueHeader({ issue, trailing, children }: { issue: Issue; trailing?: ReactNode; children: ReactNode }) {
  const optionsOpen = useStore((s) => s.overlay === "options");
  return (
    <PageHeader className="issue-detail-header h-11! gap-1.5 pr-[17px]! text-[12px] text-fg-3">
      {children}
      <FavoriteButton id={issue.key} noun="issue" className="shrink-0" />
      <IconButton
        id="issue-options"
        label="Issue options"
        variant="muted"
        aria-expanded={optionsOpen}
        onClick={() => ui.send({ type: "overlay.open", overlay: "options" })}
      >
        <Icon name="dots" />
      </IconButton>
      <ReminderControl issue={issue} />
      <span className="flex-1" />
      {trailing}
    </PageHeader>
  );
}
/** The page's and the side panel's switch to the other layout, and close. */
const FrameControls = memo(function FrameControls({ switchTo }: { switchTo: "page" | "side" }) {
  return (
    <>
      <IconButton
        label={switchTo === "side" ? "Open in side panel" : "Open as full page"}
        variant="muted"
        onClick={() => openIssuesIn(switchTo)}
      >
        <Icon name={switchTo === "side" ? "side" : "expand"} />
      </IconButton>
      <IconButton label="Close" shortcut="Escape" variant="muted" onClick={closePanel}>
        <Icon name="close" />
      </IconButton>
    </>
  );
});

const COPY_ACTIONS = [
  ["copy-url", "Copy issue URL", "link"],
  ["copy-id", "Copy issue ID", "copy"],
  ["copy-branch", "Copy git branch name", "branch"],
] as const;
const CopyIssueToolbar = memo(function CopyIssueToolbar() {
  return (
    <Group aria-label="Copy issue" className="issue-copy-toolbar">
      {COPY_ACTIONS.map(([action, label, icon]) => (
        <IconButton
          key={action}
          label={label}
          shortcut={hotkeyOf(action)}
          variant="muted"
          onClick={() => runShortcut(action)}
        >
          <Icon name={icon} />
        </IconButton>
      ))}
    </Group>
  );
});
/** Every frame's body, one scroller: title with the copy buttons, properties and content in the detail grid. `propertiesHidden`:
 *  the frame's `]` toggle hid the properties sidebar (the page and side panel have one; the inbox's pane doesn't). */
function IssueBody({ issue, propertiesHidden = false }: { issue: Issue; propertiesHidden?: boolean }) {
  const f = useStore((s) => s.full.get(issue.key))?.fields;
  const identity = firstKey(issue.key);
  // Reading the issue reads its notifications, as Linear's issue view does (B6); the inbox's pane reads by its own rule.
  const body = useRef<HTMLDivElement>(null);
  const prevIdentity = useRef(identity);
  useLayoutEffect(() => {
    if (prevIdentity.current !== identity) {
      prevIdentity.current = identity;
      if (body.current) body.current.scrollTop = 0;
    }
  }, [identity]);
  useIssueVisit(issue.key, issue.comments);
  useCommentsSeen(issue.key, body);
  return (
    <div ref={body} className="issue-detail-body" data-scroll-restoration-id="issue-body">
      <div className="issue-detail-grid" data-properties-hidden={propertiesHidden || undefined}>
        <div className="issue-detail-title">
          <div className="flex items-start gap-4">
            <div className="min-w-0 flex-1">
              <Title key={issue.key} issue={issue} />
            </div>
            {/* A plain group: the page's one role=toolbar, with arrow keys, is the node toolbar. */}
            <CopyIssueToolbar />
          </div>
          <TitleParentLine issue={issue} />
        </div>
        {!propertiesHidden && (
          <div className="issue-detail-properties">
            <Properties issue={issue} />
          </div>
        )}
        <div className="issue-detail-content">
          <Description key={identity} issue={issue} />
          <PersonalIssueDetails key={identity} issue={issue}>
            <SubIssues key={issue.key} issue={issue} />
          </PersonalIssueDetails>
          <Activity key={identity} issue={issue} f={f} />
        </div>
      </div>
    </div>
  );
}

const lastListIndex = new WeakMap<readonly Issue[], number>();
function steppedListPosition(list: readonly Issue[], key: string): { index: number; total: number } | undefined {
  if (list.length <= 1) return undefined;
  const prev = lastListIndex.get(list);
  if (prev !== undefined && prev >= 0 && prev < list.length) {
    if (list[prev]?.key === key) return { index: prev, total: list.length };
    if (list[prev + 1]?.key === key) {
      lastListIndex.set(list, prev + 1);
      return { index: prev + 1, total: list.length };
    }
    if (list[prev - 1]?.key === key) {
      lastListIndex.set(list, prev - 1);
      return { index: prev - 1, total: list.length };
    }
  }
  const found = listPosition(list, key);
  if (found) lastListIndex.set(list, found.index);
  return found;
}

/** Linear shows position, then next and previous, within what the issue was opened from (`jf`): the visible view beside it or under
 *  its page, or the Sub-issues section its page was opened from; nothing when the issue isn't in it, it holds only this issue (see
 *  `listPosition`), or the page was reached directly (issue-trail.ts `stepIssues`). */
function Stepper({ issueKey, crumbs = null }: { issueKey: string; crumbs?: IssueCrumbs | null }) {
  const order = useStore((s) => visibleOrder(s, ME.id));
  const list = useMemo(() => stepIssues(crumbs, navigationIssues(order)), [crumbs, order]);
  const position = useMemo(() => steppedListPosition(list, issueKey), [list, issueKey]);
  if (!position) return null;
  const { index, total } = position;
  return (
    <div className="mr-1 flex items-center gap-0.5">
      <span aria-label="Issue position" className="mr-2 whitespace-nowrap tabular-nums text-fg-3 max-sm:hidden">
        {index + 1}
        <span className="text-fg-4"> / {total}</span>
      </span>
      <IconButton
        label="Next"
        shortcut="J"
        alternate="ArrowDown"
        variant="muted"
        disabled={index >= total - 1}
        onClick={() => runShortcut("down")}
      >
        <Icon name="down" />
      </IconButton>
      <IconButton label="Previous" shortcut="K" alternate="ArrowUp" variant="muted" disabled={index === 0} onClick={() => runShortcut("up")}>
        <Icon name="up" />
      </IconButton>
    </div>
  );
}
function PageStepper({ issue }: { issue: Issue }) {
  const crumbs = useIssueCrumbs(issue);
  return <Stepper issueKey={issue.key} crumbs={crumbs} />;
}

/** The issue view's title and description (Linear's `Oh`): Enter at the title's end opens a new line at the top of the
 *  description. The parent line between them keeps ← and → in the text (`Th` `l = !!t.parent…`). */
const issueTitleFlow = (issue: Issue): TitleFlow => ({
  enter: "new-line-at-end",
  arrows: issue.parent ? "up-down" : "all",
  escape: "title",
});
/** The issue body holding a title or description, so the peek and the page each find their own pair. */
const issueBodyOf = (node: Element | null | undefined) => node?.closest(".issue-detail-body");

/** A Jira-side rename shows at once unless the title is being edited; leaving it saves only typed text. */
function Title({ issue }: { issue: Issue }) {
  const ref = useRef<HTMLTextAreaElement>(null),
    start = useRef("");
  const [draft, setDraft] = useState<string | null>(null);
  const limit = useTitleLimit();
  useCommand("focus-title", (key) => {
    if (key !== issue.key) return;
    const node = ref.current;
    if (!node) return;
    node.focus();
    // Linear puts the caret at the end, so typing appends (R2-issue-fields-D6).
    node.setSelectionRange(node.value.length, node.value.length);
    return true;
  });
  return (
    <>
    <AutoResizingTextArea
      {...limit.props}
      appearance="heading"
      ref={ref}
      id="summary"
      aria-label="Issue title"
      key={issue.key}
      value={draft ?? issue.summary}
      onChange={e => setDraft(e.target.value)}
      rows={1}
      onFocus={(e) => { start.current = e.target.value; setDraft(e.target.value); }}
      onBlur={(e) => {
        const left = titleOnLeave(e.target.value, start.current);
        if (left.type === "empty") showNotification(EMPTY_TITLE_TOAST);
        else if (left.type === "save") actions.summary(issue.key, left.title);
        // Show the store's title: the saved edit, or the one before an emptied title.
        e.target.value = get().issues.get(issue.key)?.summary ?? issue.summary;
        setDraft(null);
      }}
      onKeyDown={(e) => {
        // Leaving the title, by Escape too, saves it (onBlur), as Linear's title saves on blur.
        titleKeyDown(issueTitleFlow(issue), (at) => {
          // While the editor loads, its stand-in has no id: focus it once it arrives, as ⌃⇧I does.
          if (!focusEditorAt(issueBodyOf(ref.current)?.querySelector<HTMLElement>("#description"), at))
            post("edit-description", issue.key);
        })(e);
      }}
      className="rounded-md"
    />
    {limit.message}
    </>
  );
}

/** A relation in the sidebar: its pill, a remove button on hover, and Linear's context menu (BJ-52): Change to…, Remove
 *  relation, Copy link. A Jira link kind Linear lacks changes to any of Linear's kinds. */
function RelationRow({ issueKey, relation }: { issueKey: string; relation: Relation }) {
  const { key: relatedKey, kind } = relation;
  const remove = () => {
    actions.relate(issueKey, relatedKey, kind, true);
    // Focus stays in the issue, as after removing a resource: the next relation, else Issue options.
    requestAnimationFrame(() =>
      (
        document.querySelector<HTMLElement>("[data-relation] a") ??
        document.getElementById("issue-options")
      )?.focus(),
    );
  };
  const entries = (): ActionEntry[] => {
    const related = get().issues.get(relatedKey);
    const items: ActionEntry[] = [
      {
        name: "Change to…",
        icon: "flag",
        children: LINEAR_RELATIONS.filter(([k]) => k !== kind).map(([to, name]) => ({
          name,
          run: () => actions.changeRelation(issueKey, relatedKey, kind, to),
        })),
      },
      { name: "Remove relation", icon: "close", run: remove },
    ];
    items.push({
        name: "Copy link",
        icon: "link",
        divider: true,
        run: () => void (related ? copyIssue("URL", related) : copyIssueLink(jiraIssueURL(relatedKey))),
      });
    return items;
  };
  return (
    <ContextMenu label="Relation options" entries={entries}>
      <div
        data-relation={`${kind}:${relatedKey}`}
        className="group/relation flex max-w-full items-center gap-2"
      >
        <RelatedIssue relation={relation} />
        <IconButton
          label="Remove relation"
          variant="borderless"
          size="small"
          className="opacity-0 group-hover/relation:opacity-100 focus-visible:opacity-100"
          onClick={remove}
        >
          <Icon name="close" />
        </IconButton>
      </div>
    </ContextMenu>
  );
}
/** A related issue's pill, like Linear's (IssueDetailsPaneSidebar: status icon, then title). It opens the issue here, held or
 *  not: Linear's relation is a lazy reference it hydrates (`relatedIssue.value`), and one the mirror doesn't hold is kept when
 *  opened (`navigate`, BJ-354). Its status and title are the mirror's, else what Jira sent with the link, else its key. */
function RelatedIssue({ relation }: { relation: Relation }) {
  const target = useStore((s) => s.issues.get(relation.key));
  const status = target ? statusOf(target) : relation.issue?.status;
  return (
    <IssueHoverCard relation={relation} issue={target} placement="left"><IssueKeyLink issueKey={relation.key} className="relation-pill">
      <span>{status && <StatusIcon status={status} />}</span>
      <span className="truncate">{target?.summary ?? relation.issue?.summary ?? relation.key}</span>
    </IssueKeyLink></IssueHoverCard>
  );
}
type PropertyOverlay =
  "status" | "assign" | "priority" | "type" | "labels" | "project" | "milestone" | "sprint" | "estimate" | "due";
/** A read-only property (Jira can't change it): the trigger's text and icon box without the button. */
const READ_ONLY =
  "property-read-only flex h-7 max-w-full items-center gap-1.5 rounded-md pr-2.5 pl-1.5 text-fg-2 [&>:first-child]:grid [&>:first-child]:size-4 [&>:first-child]:place-items-center";
/** Linear's DetailButton: with `overlay` it opens that menu, stays highlighted while it is open (Opus review 4), and its
 *  tooltip names the action and its key; without, it is read-only text. `children` is the value or placeholder. */
function PropertyPill({
  id,
  overlay,
  tip,
  title,
  state = "value",
  icon,
  lozenge,
  children,
}: {
  id: string;
  overlay?: PropertyOverlay;
  /** The status this pill draws as its lozenge. */
  lozenge?: Parameters<typeof lozengeStyle>[0];
  tip?: string;
  title?: string;
  state?: "empty" | "value";
  icon: ReactNode;
  children: ReactNode;
}) {
  const open = useStore((s) => !!overlay && s.overlay === overlay);
  if (!overlay)
    return (
      <span id={id} title={title} className={READ_ONLY}>
        <span>{icon}</span>
        <span className="truncate">{children}</span>
      </span>
    );
  return (
    <PropertyTrigger
      id={id}
      state={state}
      aria-expanded={open}
      title={tip ? shortcutTitle(tip, hotkeyOf(overlay)) : undefined}
      onClick={() => ui.send({ type: "overlay.open", overlay })}
      data-lozenge={!!lozenge || undefined}
      style={lozenge && lozengeStyle(lozenge)}
    >
      <PropertyTrigger.Icon>{icon}</PropertyTrigger.Icon>
      <PropertyTrigger.Label>{children}</PropertyTrigger.Label>
    </PropertyTrigger>
  );
}
/** Linear's project row, mapped to the issue's epic (shared/epics.ts): a standard issue picks it; an epic (its own project) and a
 *  sub-issue (its parent's) show it read-only, with why. The Jira project is never changed here. */
function ProjectProperty({ issue }: { issue: Issue }) {
  const epic = useStore((s) => epicOf(issue, (key) => s.issues.get(key)));
  const name = useStore((s) => (epic ? epicName(epic, (key) => s.issues.get(key)) : undefined));
  const locked = useStore((s) => epicLocked(issue, (key) => s.issues.get(key)));
  return locked ? (
    <PropertyPill id="prop-project" title={locked} icon={<Icon name="layers" />}>
      {name ?? "No epic"}
    </PropertyPill>
  ) : (
    <PropertyPill
      id="prop-project"
      overlay="project"
      tip={epic ? "Move to epic" : "Add to epic"}
      state={epic ? "value" : "empty"}
      icon={<Icon name="layers" />}
    >
      {name ?? "Add to epic"}
    </PropertyPill>
  );
}
function Properties({ issue }: { issue: Issue }) {
  const status = statusOf(issue);
  const sprintBoard = useStore((s) => sprintBoardFor(issue, s));
  const writable = useStore((s) => s.writable);
  const sprintHistory =
    sprintBoard?.sprints?.length && issue.sprintIds?.length
      ? sprintBoard.sprints.filter(({ id }) => issue.sprintIds!.includes(id))
      : undefined;
  const openSprint = sprintHistory?.find(({ state }) => state !== "closed");
  const closedSprints = sprintHistory?.filter(({ state }) => state === "closed");
  const estimation = sprintBoard?.estimation;
  const estimate = estimation && issue.estimatesByField?.[estimation.fieldId];
  // A project with fix versions offers the milestone even before this issue has one, as the composer's chip does.
  const options = useStore((s) => s.options);
  const milestone = issue.milestones?.map((m) => m.name).join(", ");
  const hasMilestone =
    !!milestone ||
    !!issue.milestones?.length ||
    (options.versions[issue.project?.key ?? ""] ?? []).some((m) => !m.archived);
  return (
    <div data-properties className="text-[13px] font-medium">
      {/* The rail opens with the pull requests, above Properties. The narrow layout puts the fields in its own order and shows each
          one's name instead of the section's (index.css). */}
      <IssueDiffs issue={issue} />
      <IssueDetailsSection name="Properties">
        <PropertyField field="summary">
        <PropertyPill
          id="prop-status"
          lozenge={status}
          overlay="status"
          tip="Change status"
          icon={status && <StatusIcon status={status} />}
        >
          {status?.name}
        </PropertyPill>
        <PropertyPill
          id="prop-priority"
          overlay="priority"
          tip={issue.priority ? "Change priority" : "Set priority"}
          state={issue.priority ? "value" : "empty"}
          icon={<PriorityIcon name={issue.priority} />}
        >
          {issue.priority ? priorityLabel(issue.priority) : "Set priority"}
        </PropertyPill>
        <PropertyPill
          id="prop-assignee"
          overlay="assign"
          tip="Assign to"
          state={issue.assignee ? "value" : "empty"}
          icon={<Avatar user={issue.assignee} size={16} />}
        >
          {issue.assignee?.name ?? "Assign"}
        </PropertyPill>
        </PropertyField>
        {issue.due && (
          <PropertyField field="due" name="Due date">
          <PropertyPill
            id="prop-due"
            overlay="due"
            tip="Change due date"
            icon={<DueIcon due={issue.due} resolved={issue.resolved} />}
          >
            {shortDate(issue.due, undefined, true)}
          </PropertyPill>
          </PropertyField>
        )}
        {/* Jira's past sprints follow the current one, read-only. */}
        {(sprintBoard || !!closedSprints?.length) && (
        <PropertyField field="sprint" name="Sprint">
        {sprintBoard && (
          <PropertyPill id="prop-sprint" overlay={writable ? "sprint" : undefined} tip={openSprint ? "Move to sprint" : "Add to sprint"}
            title={writable ? undefined : "Sprint"} state={openSprint ? "value" : "empty"}
            icon={<Icon name={openSprint ? "cycle" : "cycle-none"} />}>
            {openSprint?.name ?? "Add to sprint"}
          </PropertyPill>
        )}
        {closedSprints?.map((sprint) => (
          <PropertyPill key={sprint.id} id={`prop-sprint-${sprint.id}`} title="Completed sprint" icon={<Icon name="cycle" />}>
            <span className="text-fg-3">{sprint.name}</span>
          </PropertyPill>
        ))}
        </PropertyField>
        )}
        {estimation && (
          <PropertyField field="estimate" name="Estimate">
          <PropertyPill id="prop-estimate" overlay={writable ? "estimate" : undefined} tip={estimate === undefined ? "Set estimate" : "Change estimate"}
            title={writable ? undefined : estimation.name} state={estimate === undefined ? "empty" : "value"}
            icon={<Icon name={estimate === undefined ? "estimate-none" : "estimate"} />}>
            {estimate === undefined ? "Set estimate" : `${estimate} ${estimate === 1 ? estimation.name.toLowerCase().replace(/s$/, "") : estimation.name.toLowerCase()}`}
          </PropertyPill>
          </PropertyField>
        )}
      </IssueDetailsSection>
      {/* One chip per label, its dot and name, then a + button; clicking either opens the label menu beside it. */}
      <IssueDetailsSection name="Labels">
        <PropertyField field="labels" name="Labels">
        {issue.labels.length ? (
          <div className="prop-label-chips flex max-w-full flex-wrap items-center gap-1.5">
            {issue.labels.map((label) => (
              <LabelChip
                key={label}
                as="button"
                data-label-chip
                onClick={() => ui.send({ type: "overlay.open", overlay: "labels" })}
              >
                <LabelChip.Dot color={hue(label)!} />
                <LabelChip.Text>{label}</LabelChip.Text>
              </LabelChip>
            ))}
            <IconButton
              label="Add label"
              size="small"
              id="prop-labels"
              onClick={() => ui.send({ type: "overlay.open", overlay: "labels" })}
              appearance="label"
            >
              <Icon name="plus" size={14} />
            </IconButton>
          </div>
        ) : (
          <PropertyPill
            id="prop-labels"
            overlay="labels"
            tip="Add labels"
            state="empty"
            icon={<Icon name="label" />}
          >
            Add label
          </PropertyPill>
        )}
        </PropertyField>
      </IssueDetailsSection>
      <IssueDetailsSection name="Epic">
        <PropertyField field="epic" name="Epic">
          <ProjectProperty issue={issue} />
        </PropertyField>
        {hasMilestone ? (
          <PropertyField field="milestone" name="Milestone">
          <PropertyPill
            id="prop-milestone"
            overlay={writable ? "milestone" : undefined}
            tip={milestone ? "Change milestone" : "Set milestone"}
            title={writable ? undefined : "Milestone"}
            state={milestone ? "value" : "empty"}
            icon={<Icon name="flag" />}
          >
            {milestone ?? "Set milestone"}
          </PropertyPill>
          </PropertyField>
        ) : null}
      </IssueDetailsSection>
      {/* Jira's issue type has no Linear counterpart (Linear's 4th properties row is the cycle). The user's decision (2026-12-11)
          keeps it, below the Labels and Epic rows, so the properties a Linear user reads all day come first. */}
      <IssueDetailsSection name="Issue type">
        <PropertyField field="type" name="Issue type">
        <PropertyPill
          id="prop-type"
          overlay="type"
          tip="Change issue type"
          state={issue.type ? "value" : "empty"}
          icon={<TypeDot type={issue.type} />}
        >
          {issue.type ?? "Issue type"}
        </PropertyPill>
        </PropertyField>
      </IssueDetailsSection>
      {/* A section per relation kind, each related issue a pill (its status and title) with a remove button on hover: Linear's kinds in
          its order, then any other Jira link kind under Jira's own phrase ("Is caused by"). */}
      {issue.relations?.length
        ? relationSections(issue.relations).map(({ kind, heading, rows }) => (
            <IssueDetailsSection key={kind} name={heading}>
              <PropertyField field="relation" name={heading}>
                {rows.map((r) => (
                  <RelationRow key={r.key} issueKey={issue.key} relation={r} />
                ))}
              </PropertyField>
            </IssueDetailsSection>
          ))
        : null}
    </div>
  );
}

const descriptionPorts: DescriptionPorts = {
  storage: {
    getItem: (name) => localStorage.getItem(name),
    setItem: (name, value) => localStorage.setItem(name, value),
    removeItem: (name) => localStorage.removeItem(name),
  },
  read: (key) => get().full.get(key)?.fields.description,
  refused: (key) => {
    const f = get().full.get(key);
    return descriptionNotice(false, !!f?.descriptionRejected, f?.descriptionError).held;
  },
  write: (key, doc) => actions.description(key, doc),
  discard: (key, unsaved) => actions.discardDescription(key, unsaved),
  persist: flushLocalChanges,
  currentKey,
};

/** Edited in place like Linear: changes save 600ms after typing stops and on blur, so a reload never loses them. */
function Description({ issue }: { issue: Issue }) {
  const [focusRevision, setFocusRevision] = useState<number | null>(null);
  const focusObserver = useRef<MutationObserver | null>(null);
  useEffect(() => () => focusObserver.current?.disconnect(), []);
  useCommand("edit-description", (key) => {
    if (key !== issue.key) return;
    const editor = section.current?.querySelector<HTMLElement>("#description");
    setFocusRevision(session.getSnapshot().revision);
    focusObserver.current?.disconnect();
    if (editor) editor.focus();
    else if (section.current) {
      const observer = new MutationObserver(() => {
        if (focusNode(section.current?.querySelector<HTMLElement>("#description"))) observer.disconnect();
      });
      observer.observe(section.current, { childList: true, subtree: true });
      focusObserver.current = observer;
    }
    return true;
  });
  const f = useStore((s) => s.full.get(issue.key));
  const error = useStore((s) => s.fullErrors.get(issue.key));
  // A description Jira refused stays in the editor (beside Jira's copy in the store) until a version is picked or it is edited.
  const content = f ? (f.descriptionRejected ?? f.fields.description ?? "") : undefined;
  // Normalizing and serializing the whole document is only redone when Jira's copy (or the refused one) changes.
  const stored = useMemo(
    () => (content !== undefined ? JSON.stringify(normalizeDocument(content)) : ""),
    [content],
  );
  const section = useRef<HTMLElement>(null),
    [focused, setFocused] = useState(false);
  const [session] = useState(() =>
    descriptionSession({ key: issue.key, namespace: get().namespace, stored }, descriptionPorts),
  );
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot),
    { revision, draft, conflict } = snapshot;
  // Jira's text changed under unsaved typing; or Jira refused the save because someone else changed it. Saves wait until the person picks a version.
  const { held, message } = descriptionNotice(conflict, !!f?.descriptionRejected, f?.descriptionError);
  // Re-observed on focus changes too: a focused editor keeps its own text until it blurs.
  useEffect(() => {
    if (session.observe(stored, !!section.current?.contains(document.activeElement)))
      post("edit-description", issue.key);
  }, [stored, focused, snapshot, session, issue.key]);
  useEffect(() => {
    const restore = (event: Event) => {
      if ((event as CustomEvent<string>).detail === issue.key) session.restored();
    };
    addEventListener("jira-restored", restore);
    return () => removeEventListener("jira-restored", restore);
  }, [issue.key, session]);
  const resolve = (keep: boolean) => {
    session.resolve(keep);
    // Back to the editor, not the page: typing must not run board shortcuts (R2-D5).
    post("edit-description", issue.key);
  };
  const loaded = !!f;
  useEffect(() => {
    if (loaded) session.recover(stored);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Draft recovery follows the load transition, not each refreshed description.
  }, [loaded, session]);
  useEffect(() => () => session.flush(), [session]);
  return (
    <section
      ref={section}
      className="issue-description mt-[14px] leading-[1.6] text-fg-2"
      data-trip="description-link"
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      {message && (
        <div
          role="alert"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-line-2 bg-card px-3 py-2 text-[13px]"
        >
          <span className="mr-auto">{message}</span>
          <Button variant="secondary" size="small" onClick={() => resolve(false)}>
            Use Jira's version
          </Button>
          <Button size="small" onClick={() => resolve(true)}>
            {held ? "Keep mine" : "Try again"}
          </Button>
        </div>
      )}
      {!f ? (
        error ? (
          <Text as="p" role="status" variant="small" color="faint">
            {error.endsWith(".") ? error : `${error}.`}{" "}
            <Button variant="link" size="small" onClick={() => void loadFull(issue.key, true)}>
              Retry
            </Button>
            {/\b401\b|API token/i.test(error) && (
              <>
                {" · "}
                <Button variant="link" size="small" onClick={() => openSettings("connection")}>
                  Update token
                </Button>
              </>
            )}
          </Text>
        ) : <DocumentLoadingState />
      ) : (
        <DocumentBodyEditor
          key={revision}
          autoFocus={focusRevision === revision}
          id="description"
          scope={`${issue.key}:description`}
          onLateMedia={session.lateMedia}
          initial={draft ?? content}
          onFiles={keepIssueFiles}
          onUpload={(file, picked) => uploadIssueFile(issue.key, file, picked)}
          issueKey={issue.key}
          attachments={issue.attachments}
          placeholder="Add description…"
          previousInput={{
            element: () => issueBodyOf(section.current)?.querySelector<HTMLElement>("#summary") ?? null,
            arrows: issueTitleFlow(issue).arrows,
          }}
          onChange={session.edit}
          onBlur={session.flush}
        />
      )}
    </section>
  );
}

/** A timestamp that links to its own Activity entry: the compact time, the exact time as its tooltip. */
function Timestamp({ date, id }: { date: string; id: string }) {
  useLocation({ select: (location) => location.href });
  const url = pageURL(id);
  return (
    <a
      href={url}
      title={fullTime(date)}
      aria-label={fullTime(date)}
      data-tip="above"
      className="hover:text-fg-2 focus-visible:outline-offset-[-1px]"
    >
      <time dateTime={date}>{ago(date)}</time>
    </a>
  );
}
const timestamp = (date: string, id: string) => <Timestamp date={date} id={id} />;

/** One Activity entry other than a comment thread: an image's comment thread, a property row or an attached link. */
function ActivityEventItem({
  event,
  issue,
  unread,
  reveal,
  viewImage,
}: {
  event: ActivityEvent;
  issue: Issue;
  unread?: boolean;
  reveal?: { phase: HighlightPhase | undefined };
  viewImage: (mediaId: string, src: string | undefined) => void;
}) {
  const linkAnchor = event.kind === "link" ? `activity-${event.resource.id}` : "";
  const linkHighlight = useAnchorHighlight(linkAnchor, ACTIVITY_HIGHLIGHT_MS);
  if (event.kind === "image-thread") {
    const src = issue.attachments?.find((file) => file.id === event.id)?.url || event.edit.src;
    return (
      <ImageCommentCard
        comments={event.edit.comments}
        src={src}
        author={ME.name}
        me={<Avatar user={ME} size={18} />}
        head={(c) => (
          <>
            <Avatar user={ME} size={18} />
            <span className="font-medium text-fg">{c.author}</span>
            <Timestamp date={c.at} id={`image-comment-${c.id}`} />
          </>
        )}
        save={(comments) => actions.mediaEdit(issue.key, event.id, { ...event.edit, comments })}
        view={() => viewImage(event.id, event.edit.src)}
      />
    );
  }
  if (event.kind === "property") {
    const { row } = event;
    return (
      <ActivityPropertyRow row={row} issue={issue} unread={unread} reveal={reveal}>
        <Timestamp date={row.at} id={`activity-${row.id}`} />
      </ActivityPropertyRow>
    );
  }
  const { resource } = event;
  return (
    <ActivityEntry
      id={`activity-${resource.id}`}
      data-activity="link"
      highlight={reveal ? reveal.phase : linkHighlight}
      unread={unread}
      icon={<Avatar user={ME} size={14} />}
      time={<Timestamp date={resource.created} id={`activity-${resource.id}`} />}
    >
      <span className="font-medium">{ME.name}</span> linked <LinkedTarget title={linkTitle(resource)} url={resource.url} />
    </ActivityEntry>
  );
}

function Activity({ issue, f }: { issue: Issue; f: FullFields | undefined }) {
  const composerFiles = useDraftFiles(issue.key),
    draft = useCommentDraft(issue.key);
  // The account's "Send comments on…" preference, read when the composer opens (or this render re-reads it), so a change
  // in Preferences or another tab applies to the next composer, never mid-type.
  const submitOnEnter = submitsOnEnter(savedSendCommentOn());
  const subscribersRef = useRef<HTMLButtonElement>(null),
    // The section, not the comment box: the box mounts only once the Activity has loaded, and focus waits for that mount.
    commentRef = useRef<HTMLElement>(null);
  useCommand("change-subscribers", (key) => {
    if (key !== issue.key || !focusNode(subscribersRef.current)) return;
    // Opened after the focus, so the menu anchors on the button and hands focus back to it.
    ui.send({ type: "overlay.open", overlay: "subscribers" });
    return true;
  });
  const commentFocus = useRef<MutationObserver | null>(null);
  useEffect(() => () => commentFocus.current?.disconnect(), []);
  useCommand("focus-comment", (key) => {
    if (key !== issue.key || !commentRef.current) return;
    commentFocus.current?.disconnect();
    if (focusComposer(commentRef.current.querySelector<HTMLElement>("#comment"))) return true;
    // The lazy editor owns its DOM after it loads; observe that mount rather than polling frames.
    const observer = new MutationObserver(() => {
      if (focusComposer(commentRef.current?.querySelector<HTMLElement>("#comment"))) observer.disconnect();
    });
    observer.observe(commentRef.current, { childList: true, subtree: true });
    commentFocus.current = observer;
    return true;
  });
  // Jira's whole history arrives after the details (BJ-13). As Linear's, the Activity waits for it under its heading (the
  // fallback, activity-loading.tsx), then shows every row and the comment box at once; a failed read shows the app's own edits.
  const { entries: history, pending } = useIssueHistoryState(issue.key, f?.updated);
  const reveal = useActivityReveal(firstKey(issue.key), !f || pending);
  const loaded = reveal.ready && !!f;
  // Details Jira couldn't give: nothing to wait for (the description shows the error), so no caret blinking on forever.
  const detailsError = useStore((s) => s.fullErrors.get(issue.key));
  const detailsFailed = !f && !!detailsError;
  // Any other spot the address points at (an activity entry, an image's comments) centres once the issue shows, and on each
  // new link to it, as Linear's `oT(e, "center")`; comments ring and centre themselves (`useAnchorHighlight`). The router's
  // own hash scroll is off (tree.tsx): it aligned to the top, under the pane's copy bar (R4-inbox-D2).
  const { hash: anchor, entry } = useLocationAnchor();
  useEffect(() => {
    if (!loaded || !anchor || anchor.startsWith("comment-")) return;
    let id: string;
    try {
      id = decodeURIComponent(anchor);
    } catch {
      return;
    }
    const target = document.getElementById(id);
    if (target) revealCentred(target);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new link to the same spot (a new history entry) reveals it again.
  }, [loaded, anchor, entry]);
  const subscribed = isWatching(issue);
  /** An image comment whose image was removed from the description opens the image on its own. */
  const [viewing, setViewing] = useState<{ file: Attachment; external: boolean }>();
  const viewImage = (mediaId: string, src: string | undefined) => {
    const frame = document.querySelector<HTMLElement>(`[data-media-id="${CSS.escape(mediaId)}"]`);
    if (frame) {
      frame.scrollIntoView({ block: "center" });
      frame.dispatchEvent(new Event("show-image-comments"));
      return;
    }
    const file = issue.attachments?.find((file) => file.id === mediaId);
    const url = file?.url || src;
    if (url)
      setViewing({
        file: file ?? { id: mediaId, name: "Image", type: "image/png", size: 0, url },
        external: !file,
      });
  };
  const comments = f?.comment?.comments;
  // An epic set through Jira's parent link reads as Linear's project change, worded with Epic (BJ-262).
  const activity = useMemo(
    () => epicChanges(mergeHistory(issue.activity ?? [], history), issue, (key) => get().issues.get(key)),
    [issue, history],
  );
  const events = useMemo(
    () =>
      activityEvents(
        { ...issue, activity },
        // Linear groups only adjacent history entries, so a comment thread between two changes keeps them apart.
        (comments ?? []).flatMap((comment) => (comment.parentId ? [] : [comment.created])),
        ME,
      ),
    [issue, activity, comments],
  );
  // Linear's Activity starts with "created"; it opens the first run, so a long history folds after it.
  const creation = useIssueCreation(issue, f);
  const createdHighlight = useAnchorHighlight("issue-created", ACTIVITY_HIGHLIGHT_MS);
  const notificationReveal = useNotificationReveal(issue.key);
  const revealedSeq = useRef(0);
  const matchableEvents = useMemo<MatchableActivity[]>(
    () =>
      events.map((event) =>
        event.kind === "property"
          ? {
              id: event.id,
              at: event.at,
              actorName: event.row.actor.name,
              fields: [...event.row.events, ...event.row.chain].map((e) => e.field),
            }
          : { id: event.id, at: event.at, actorName: ME.name, fields: [event.kind] },
      ),
    [events],
  );
  // When opened from a non-comment Inbox/desktop notification (status, label, assignee, update), jump to and
  // highlight that exact Activity row once history is loaded — matching Linear's IssueCommentsAndHistory reveal.
  useEffect(() => {
    if (!loaded || !notificationReveal || notificationReveal.head.commentId) return;
    if (revealedSeq.current === notificationReveal.seq) return;
    revealedSeq.current = notificationReveal.seq;
    const targetAnchor = matchActivityAnchor(matchableEvents, notificationReveal.head, !!creation);
    if (targetAnchor) showAnchor(targetAnchor);
  }, [loaded, notificationReveal, matchableEvents, creation]);
  const unreadActivityIds = useMemo(() => {
    if (!notificationReveal) return null;
    // Rows a notification covers are highlighted only when there is more than one; a lone row keeps Linear's ring alone.
    const covered = matchUnreadActivityIds(matchableEvents, notificationReveal.unreadNotes);
    return covered.size > 1 ? covered : null;
  }, [notificationReveal, matchableEvents]);
  // A notification covering several entries holds one ring over all of them, as Linear rings the one history entry it is
  // about. The rows' own rings stay off then, so none draws a second rounded box inside the run's.
  const revealRing = useRevealRing(notificationReveal?.seq ?? 0, unreadActivityIds !== null);
  const items: ActivityItem[] = creation
    ? [
        {
          at: creation.at,
          anchor: "issue-created",
          summary: [],
          node: (
            <ActivityEntry
              key="issue-created"
              id="issue-created"
              highlight={createdHighlight}
              icon={<Avatar user={creation.actor} size={14} />}
              time={<Timestamp date={creation.at} id="issue-created" />}
            >
              <span className="font-medium">{creation.actor?.name}</span> created
            </ActivityEntry>
          ),
        },
        ...events.map((event) => ({
          at: event.at,
          anchor: `activity-${event.id}`,
          summary:
            event.kind === "property"
              ? summaryItems([...event.row.events, ...event.row.chain])
              : event.kind === "link"
                ? [{ action: "added" as const, value: "links", weight: 2 as const }]
                : [],
          node: (
            <ActivityEventItem
              key={event.id}
              event={event}
              issue={issue}
              unread={unreadActivityIds?.has(event.id)}
              reveal={unreadActivityIds?.has(event.id) ? { phase: revealRing } : undefined}
              viewImage={viewImage}
            />
          ),
        })),
      ]
    : [];
  const [editRequest, setEditRequest] = useState<{ commentId: string; seq: number } | null>(null);
  if (detailsFailed) return null;
  const imageComments = imageCommentIds(issue.mediaEdits);
  const threadComments = (f?.comment?.comments ?? []).filter((c: any) => !imageComments.has(c.id));
  return (
    <section ref={commentRef} className="issue-activity mt-4 pt-[18px]">
      {viewing && (
        <ImageViewer
          file={viewing.file}
          original={viewing.file}
          external={viewing.external}
          editable
          readReason=""
          issueKey={issue.key}
          close={() => setViewing(undefined)}
        />
      )}
      <div className="mb-[13px] flex h-8 items-center gap-3">
        <Text as="h3" variant="regularPlus" className="mr-auto">
          Activity
        </Text>
        <Button
          variant="muted"
          size="medium"
          className="issue-activity-subscribe"
          aria-label={subscribed ? "Unsubscribe from issue" : "Subscribe to issue"}
          tooltip={subscribed ? "Unsubscribe" : "Subscribe"}
          shortcut={hotkeyOf("subscribe")}
          onClick={() => runShortcut("subscribe")}
        >
          {subscribed ? "Unsubscribe" : "Subscribe"}
        </Button>
        {/* Not IconButton: an avatar stack (Linear's avatar group), not one icon. */}
        <button
          ref={subscribersRef}
          id="issue-subscribers"
          aria-label="Change subscribers"
          title={shortcutTitle("Change subscribers", hotkeyOf("subscribers"))}
          onClick={() => ui.send({ type: "overlay.open", overlay: "subscribers" })}
          className="flex min-w-6 items-center -space-x-1 rounded-full"
        >
          {issue.watchers?.length ? (
            issue.watchers.slice(0, 3).map((user) => <Avatar key={user.id} user={user} size={18} />)
          ) : (
            <Icon name="user" />
          )}
        </button>
      </div>
      <ActivityGate ready={loaded} fadeIn={reveal.waited}>
        <DescriptionHistoryProvider
          issueKey={issue.key}
          events={activity}
          created={creation}
          revisions={issue.descriptionHistory}
        >
          <ol className="issue-activity-list" data-trip="comment-link">
            <CommentThreads
              issue={issue}
              // Built before the gate decides, so the details may not be here yet.
              comments={threadComments}
              avatar={(c) => <Avatar user={jiraUser(c.author)} size={18} />}
              me={<Avatar user={ME} size={18} />}
              timestamp={timestamp}
              submitOnEnter={submitOnEnter}
              editRequest={editRequest}
              events={items}
              run={(run, place) => <ActivityRun key={run[0]!.anchor} events={run} place={place} />}
            />
          </ol>
        </DescriptionHistoryProvider>
        <div
          className="issue-activity-composer"
          data-trip="comment-link"
          onKeyDownCapture={(event) => {
            // Linear's `onEditPreviousComment`: ArrowUp in an empty comment box opens your last comment for editing.
            if (event.key !== "ArrowUp" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const editor = event.currentTarget.querySelector<HTMLElement>(".ProseMirror");
            if (!editor || editor.textContent?.trim() || editor.querySelector("img, [data-media-id]")) return;
            const lastMine = [...threadComments]
              .reverse()
              .find((c: any) => {
                if (c.author?.accountId !== ME.id || issue.commentStates?.[c.id]?.deleted) return false;
                const rootId = c.parentId ?? c.id;
                return !issue.commentStates?.[rootId]?.resolved;
              });
            if (!lastMine) return;
            event.preventDefault();
            event.stopPropagation();
            setEditRequest({ commentId: lastMine.id, seq: Date.now() });
          }}
        >
          {/* A new key clears the box after sending; autoFocus keeps the caret in it. */}
          <CommentComposer
            key={draft.key}
            initial={draft.initial}
            id="comment"
            scope={`${issue.key}:comment`}
            onLateMedia={draft.update}
            issueKey={issue.key}
            attachments={issue.attachments}
            onFiles={composerFiles.onFiles}
            onUpload={composerFiles.onUpload}
            label="Leave a comment…"
            placeholder="Leave a comment…"
            autoFocus={draft.autoFocus}
            submitOnEnter={submitOnEnter}
            saveLabel="Submit comment"
            onChange={(doc) => {
              composerFiles.changed(doc);
              draft.save(doc);
            }}
            onSave={(doc) => {
              if (actions.comment(issue.key, doc)) {
                composerFiles.sent(doc);
                draft.sent();
              }
            }}
          />
        </div>
      </ActivityGate>
    </section>
  );
}

// --- overlays: palette, pickers next to their property, create ---
