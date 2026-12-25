import { memo, type MouseEvent, type ReactNode } from "react";
import { registerFocusable } from "../../components/focus-dom";
import { Avatar } from "../../components/avatar";
import { IconMenuButton } from "../../components/badge";
import { EntityIdentifier } from "../../components/entity-identifier";
import { GROUP_BAND, groupBand, LIST_GUTTER, ROW_SEPARATOR } from "../../components/group-band";
import { DueIcon, Icon, PriorityIcon, ProgressRing, StatusIcon, TypeDot } from "../../components/icons";
import { StatusLozenge } from "../../components/status-lozenge";
import { SectionDisclosure } from "../../components/section-disclosure";
import { PropertyPicker, type IssueField } from "../issue/personal-controls";
import { AppLink } from "../navigation/app-link";
import { ui } from "../navigation/app-navigation";
import { shortDate } from "../../lib/due-date";
import { issueBoardId } from "../../state/store";
import type { Issue } from "@lira/shared/issue-model";
import { progressOf } from "@lira/shared/progress";
import type { EpicDisplay } from "./epic-display";
import type { EpicGroup, EpicRow } from "./epic-rows";

type SortColumn = "name" | "priority" | "due" | "status";
type Column = { name: string; width: number; sort?: SortColumn };
const NAME_COLUMN: Column = { name: "Name", width: 180, sort: "name" };

function listColumns(properties: EpicDisplay["properties"]): Column[] {
  const columns = [NAME_COLUMN];
  if (properties.includes("priority")) columns.push({ name: "Priority", width: 64, sort: "priority" });
  if (properties.includes("lead")) columns.push({ name: "Lead", width: 44 });
  if (properties.includes("due")) columns.push({ name: "Target date", width: 108, sort: "due" });
  if (properties.includes("issues")) columns.push({ name: "Issues", width: 56 });
  if (properties.includes("status")) columns.push({ name: "Status", width: 156, sort: "status" });
  return columns;
}

const LIST_GRID = "grid items-center gap-3 px-2";

function openOptions(event: MouseEvent, key: string) {
  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
  event.preventDefault();
  ui.send({ type: "overlay.open", overlay: "options", target: key, point: { x: event.clientX, y: event.clientY } });
}

export function EpicCollection({
  groups,
  display,
  collapsed,
  toggleGroup,
  orderBy,
  highlighted,
}: {
  groups: EpicGroup[];
  display: EpicDisplay;
  collapsed: ReadonlySet<string>;
  toggleGroup: (key: string) => void;
  orderBy: (column: SortColumn) => void;
  highlighted: string | null;
}) {
  const board = display.layout === "board";
  const columns = listColumns(display.properties);
  const gridTemplateColumns = columns
    .map((column, index) => index === 0 ? `minmax(${column.width}px, 1fr)` : `${column.width}px`)
    .join(" ");
  const minWidth = columns.reduce((sum, column) => sum + column.width, 16 + 12 * (columns.length - 1));
  // Status groups wear their status, as a board's columns and a list's group headers do.
  const statusOf = (group: EpicGroup) => (display.grouping === "status" || (board && display.grouping === "none") ? group.rows[0]?.status : undefined);
  const item = (row: EpicRow) => (
    <EpicItem
      key={row.epic.key}
      row={row}
      highlighted={row.epic.key === highlighted}
      card={board}
      gridTemplateColumns={gridTemplateColumns}
      properties={display.properties}
    />
  );
  if (board) {
    return (
      <div className="flex min-h-0 flex-1 overflow-auto pl-1.5" aria-label="Epics board" role="region">
        {groups.map((group) => {
          const status = statusOf(group);
          return (
            <section key={group.value} className="board-column flex w-[348px] shrink-0 flex-col" aria-label={group.label} data-epic-column={group.label}>
              <h3 className="board-column-heading flex h-[46px] shrink-0 items-center gap-2 px-3 text-[13px] font-medium text-fg">
                {status ? <StatusLozenge status={status} name={group.label} /> : <span className="truncate">{group.label}</span>}
                <span className="text-fg-3">{group.rows.length}</span>
              </h3>
              <div role="list" aria-label={group.label} className="flex min-h-0 flex-col gap-2 overflow-y-auto px-3 pt-1 pb-3">
                {group.rows.map(item)}
              </div>
            </section>
          );
        })}
      </div>
    );
  }
  return (
    <div className={`${LIST_GUTTER} flex-1 overflow-auto pb-2`}>
      <div
        role="group"
        aria-label="Epic columns"
        className={`${LIST_GRID} sticky top-0 z-10 h-9 border-b border-row-line bg-panel text-xs font-medium text-fg-3`}
        style={{ gridTemplateColumns, minWidth }}
      >
        {columns.map(({ name, sort }) => {
          const active = sort === display.ordering;
          return sort ? (
            <button
              key={name}
              type="button"
              aria-label={`Order by ${name}`}
              aria-pressed={active}
              title={active ? (display.descending ? "Descending" : "Ascending") : undefined}
              onClick={() => orderBy(sort)}
              className="flex w-fit items-center gap-0.5 rounded-[4px] px-1.5 py-1 -ml-1.5 hover:bg-hover-tint hover:text-fg"
            >
              {name}
              {active && <Icon name={display.descending ? "arrow-down" : "arrow-up"} size={12} />}
            </button>
          ) : <span key={name}>{name}</span>;
        })}
      </div>
      <div role="list" aria-label="Epics" className="flex flex-col pt-0.5" style={{ minWidth }}>
        {display.grouping === "none" ? groups.flatMap((group) => group.rows.map(item)) : groups.map((group) => {
          const status = statusOf(group);
          return (
            <div role="group" key={group.value} data-epic-group={group.label} className="mt-2.5 [&+&]:mt-4">
              <SectionDisclosure expanded={!collapsed.has(group.value)} onExpandedChange={() => toggleGroup(group.value)}>
                <div className={`${GROUP_BAND} mb-0.5 gap-1 px-1 [&_button]:text-inherit`} style={groupBand(status)}>
                  <SectionDisclosure.Trigger label={group.label} icon={status && <StatusIcon status={status} />} />
                  <span>{group.rows.length}</span>
                </div>
                <SectionDisclosure.Panel>{group.rows.map(item)}</SectionDisclosure.Panel>
              </SectionDisclosure>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** One epic's row or card. Memoised: j/k moving the highlight re-renders only the two epics it leaves and reaches. */
const EpicItem = memo(function EpicItem({
  row,
  highlighted,
  card,
  gridTemplateColumns,
  properties,
}: {
  row: EpicRow;
  highlighted: boolean;
  card: boolean;
  gridTemplateColumns: string;
  properties: EpicDisplay["properties"];
}) {
  const key = row.epic.key;
  return (
    <div
      role="listitem"
      data-epic-row={key}
      data-selected={highlighted || undefined}
      onContextMenu={(event) => openOptions(event, key)}
      className={card
        ? "group relative flex shrink-0 flex-col gap-2.5 rounded-lg bg-card p-3 text-[13px] text-fg shadow-(--card-shadow) hover:bg-card-hover data-selected:bg-card data-selected:bg-[linear-gradient(var(--selected),var(--selected))]"
        : `group relative ${LIST_GRID} min-h-9 rounded-md text-[13px] text-fg ${ROW_SEPARATOR} hover:bg-hover-tint data-selected:bg-selected`}
      style={card ? undefined : { gridTemplateColumns }}
    >
      <EpicLink row={row} properties={properties} card={card} />
      <EpicProperties row={row} properties={properties} card={card} />
    </div>
  );
});

function EpicLink({
  row: { epic, milestones },
  card,
  properties,
}: {
  row: EpicRow;
  card: boolean;
  properties: EpicDisplay["properties"];
}) {
  const milestone = milestones[0];
  return (
    <AppLink
      ref={(node) => registerFocusable({ surface: "epics", id: epic.key }, node)}
      to={{ board: issueBoardId(epic), epics: true, selected: epic.key, panel: true, view: "page", trail: null }}
      className={`flex min-w-0 gap-1.5 rounded-sm outline-none after:absolute after:inset-0 focus-visible:after:outline-1 focus-visible:after:-outline-offset-1 focus-visible:after:outline-accent ${card ? "after:rounded-lg" : "after:rounded-md"} ${card ? "flex-col items-start" : "items-center gap-3"}`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <TypeDot type={epic.type ?? "Epic"} />
        <span className="truncate font-medium">{epic.summary}</span>
      </span>
      {(properties.includes("id") || (properties.includes("milestone") && milestone)) && (
        <span className={`relative z-[1] flex items-center gap-2 text-xs ${properties.includes("milestone") && milestone ? "min-w-0" : "shrink-0"}`}>
          {properties.includes("id") && (
            <EntityIdentifier className="shrink-0 text-fg-3">{epic.key}</EntityIdentifier>
          )}
          {properties.includes("milestone") && milestone && (
            <span
              data-epic-milestones={milestones.length}
              className="flex min-w-0 max-w-48 items-center gap-1.5 text-xs text-fg-3"
              title={milestones.map(({ name, progress }) => `${name} · ${progressOf(progress).percent} · ${progress.done} of ${progress.total} issues complete`).join("\n")}
            >
              <span className="flex shrink-0"><Icon name="milestone" /></span>
              <span className="truncate">{milestone.name}</span>
              {milestones.length > 1 && <span className="shrink-0">+{milestones.length - 1}</span>}
            </span>
          )}
        </span>
      )}
    </AppLink>
  );
}

function EpicField({ epic, field, label, title, children }: {
  epic: Issue;
  field: IssueField;
  label: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <IconMenuButton
      aria-label={`${label} on ${epic.key}`}
      title={title}
      className="relative z-[1] w-fit min-w-6 max-w-full justify-start rounded px-1.5 py-1 -ml-1.5 text-xs text-fg-2 hover:bg-hover-tint"
      menu={PropertyPicker}
      menuProps={{ issue: epic, field }}
    >
      {children}
    </IconMenuButton>
  );
}

function EpicProperties({ row: { epic, status, progress }, properties, card }: {
  row: EpicRow;
  properties: EpicDisplay["properties"];
  card: boolean;
}) {
  const shown = progressOf(progress);
  const showStatus = properties.includes("status");
  const showIssues = properties.includes("issues");
  const controls = (
    <>
      {properties.includes("priority") && (
        <EpicField epic={epic} field="priority" label="Priority" title={epic.priority ? `Priority: ${epic.priority}` : "No priority"}>
          <PriorityIcon name={epic.priority} />
        </EpicField>
      )}
      {properties.includes("lead") && (
        <EpicField epic={epic} field="assignee" label="Lead" title={epic.assignee ? `Lead: ${epic.assignee.name}` : "No lead"}>
          <Avatar user={epic.assignee} size={18} />
        </EpicField>
      )}
      {properties.includes("due") && (
        <EpicField epic={epic} field="due" label="Target date" title={epic.due ? shortDate(epic.due) : "Set target date"}>
          <span className="flex items-center gap-1 whitespace-nowrap" data-epic-due={epic.due ?? undefined}>
            {epic.due ? (
              <><DueIcon due={epic.due} resolved={epic.resolved} />{shortDate(epic.due)}</>
            ) : <span className="text-fg-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"><Icon name="calendar" /></span>}
          </span>
        </EpicField>
      )}
      {showIssues && (
        <span className="text-xs text-fg-2 tabular-nums" title={`${progress.done} of ${shown.total} issues complete`}>
          {shown.total}
        </span>
      )}
      {showStatus && (
        <EpicField epic={epic} field="status" label="Status" title={status?.name ?? "Set status"}>
          <span className="flex min-w-0 items-center gap-1.5">
            {status ? <StatusIcon status={status} /> : <Icon name="status" />}
            <span className="truncate">{status?.name ?? "Unknown"}</span>
            {showIssues && (
              <span className="flex shrink-0 items-center gap-1 text-fg-3 tabular-nums" data-epic-progress={shown.percent}>
                <ProgressRing value={shown.value} />
                {shown.percent}
              </span>
            )}
          </span>
        </EpicField>
      )}
    </>
  );
  const hasControls = showStatus || showIssues || properties.some((p) => p === "priority" || p === "lead" || p === "due");
  return card && hasControls
    ? <div className="flex flex-wrap items-center gap-x-2 gap-y-1">{controls}</div>
    : controls;
}
