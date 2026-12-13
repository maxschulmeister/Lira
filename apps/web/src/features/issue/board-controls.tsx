import { issueSprint } from "@localboard/shared/view-model";
import { type Board, type Issue, type JiraOptions } from "@localboard/shared/issue-model";
import { sharesBoard } from "@localboard/shared/board-membership";
import { useState, type ReactNode } from "react";
import { Text } from "../../components/text";
import { Tabs } from "../../components/tabs";
import { CountBadge } from "../../components/count-badge";
import { Button, IconButton } from "../../components/button";
import { Icon } from "../../components/icons";
import { typeChoices } from "@localboard/shared/issue-properties";
import { clearPriorityRow } from "@localboard/shared/board-catalog";
import { epicLocked, epicOf, epicPatch } from "@localboard/shared/epics";
import { buckets, newId, type Display, type Field, type Grouping } from "@localboard/shared/view-model";
import { setDisplay, setOnlyRule, updateRule, useViewSettings } from "../views/view-settings";
import { CommandTarget } from "../../components/command-menu";
import { ActionMenu, joinGroups, type ActionEntry } from "../../components/action-menu";
import { anchorsField, type PropertyFocus } from "./picker-anchor";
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
import { get, set, useStore, issueBoard, sprintBoardFor, estimationBoardFor } from "../../state/store";
import { actions } from "../../state/issue-actions";
import { ui } from "../navigation/app-navigation";
import { post } from "../navigation/commands";
import type { IssueMenuDialog } from "./issue-menu";

/** The types `issue` can change to, for the type menu and Issue options. */
export const issueTypes = (issue: Issue, options: JiraOptions, issues: Issue[]) =>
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
