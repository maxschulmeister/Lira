import { useNotificationOptions } from "../features/inbox/notification-options";
import { openSettings } from "../features/navigation/settings-nav";
import { appPath } from "../lib/profile";
import { compareText } from "@lira/shared/compare";
import { NotificationActivityScreen } from "../features/inbox/notification-activity";
import { type Issue } from "@lira/shared/issue-model";
/** Linear's Inbox over Jira's in-app notifications. Read state goes to Jira; delete and snooze stay in this browser, because Jira's notification API has neither. */
import { useEffect, useRef, useState, type Ref } from "react";
import { ActionMenu, type ActionEntry } from "../components/action-menu";
import { Avatar } from "../components/avatar";
import { Button, ButtonLink, IconButton } from "../components/button";
import { CountBadge } from "../components/count-badge";
import { EmptyState, LoadingState } from "../components/empty-state";
import { FutureTimeStep } from "../features/reminders/future-time-step";
import { FilterBar, FilterBlock, openedBy, valueIcons, type OpenedBy } from "../components/filter-block";
import { FilterOperatorMenu } from "../features/filters/filter-operator-menu";
import { plural } from "../features/filters/property-filter";
import { equalOperators } from "@lira/shared/view-model";
import { FindField } from "../components/find-field";
import { Tabs } from "../components/tabs";
import { Text } from "../components/text";
import { Icon, PriorityIcon, StatusIcon, TypeDot, type IconName } from "../components/icons";
import { FILTER_FIELDS, filterOperator, withOperator, withoutFilter, describe, emptyInbox, groupSummary, rowLabel, feedCategory, hasFilters, missingIssueNote, needsWholeFeed, notificationSource, shortAgo, statusChange, type FilterField, type InboxItem, type InboxView, snoozeMarks, type SnoozeMarks } from "@lira/shared/inbox-model";
import { CommentCard, InboxGroupUpdates } from "../features/inbox/inbox-group";
import { NoteSentence } from "../features/inbox/note-sentence";
import { InboxRichPane } from "../features/inbox/inbox-rich-pane";
import { rememberCommentBody } from "../features/inbox/inbox-context-query";
import { findSiblingPageBundles, isThirdPartyAssignment } from "@lira/shared/inbox-context";
import { TIME_PLACEHOLDER, TimeOptionRows } from "../features/time-options/time-option-rows";
import { snoozedFor } from "@lira/shared/time-options";
import { SnoozedLine, UnsnoozedMark } from "../features/inbox/snooze-marks";
import { fullTime } from "../features/issue/issue-dates";
import { dueLabel } from "../lib/due-date";
import { copyIssue, type CopyKind } from "../features/issue/issue-copy";
import { Menu } from "../components/menu";
import { MenuSurface } from "../components/menu-surface";
import { ConfirmDialog } from "../components/dialog";
import { hotkeyOf, runShortcut } from "../features/navigation/shortcuts";
import { focusNode, useCommand } from "../features/navigation/commands";
import { registerFocusable, useFocusSurface } from "../components/focus-dom";
import { shortcutTitle } from "../components/keycap";
import { get, isWatching, useStore, issueBoardId } from "../state/store";
import { preloadOnHover, ui } from "../features/navigation/app-navigation";
import { openTab } from "../features/navigation/jira-trips";
import { historyWarmer } from "../state/server-data";
import { SidebarToggle } from "../features/navigation/breadcrumbs";
import { useRouterState } from "@tanstack/react-router";
import { toggleFavorite } from "../features/navigation/favorites";

import { changeView, toggleFilter, clearFilters, selectRow, toggleRead, markAllRead, deleteRow, deleteAll, openSnooze, snoozeMenu, snoozeRow, unsnoozeRow, targetRows, uncheck, checkRow, checkTo, keepChecked, showTab, inbox, statusOf, ROW_PARAM, useKeptOutcome, useFeed, useSelected, useChecked, useView, useShownView, useFind, openFind, setFind, closeFind, useLocal, useReminders, orderOf, facets, itemsOf, clearUnseen, useConfirmation } from "../features/inbox/inbox";
import { InboxIssuePane, NARROW_INBOX_PANE } from "./issue-view";
import { firstKey } from "../state/browser-outbox";
import { Unreachable } from "../state/jira-media";
import { SelectRow, Toggle, ViewOptions } from "../components/display-options";

/** The shared copy path, with the mirrored issue when there is one; a row outside the mirror has its key and title. */
const copyRow = (item: InboxItem, kind: CopyKind) =>
  copyIssue(kind, get().issues.get(item.key) ?? ({ key: item.key, summary: item.title } as Issue), item.url);

function useInboxOrder() {
  const v = useShownView();
  const { data } = useFeed(feedCategory(v));
  const own = useLocal();
  const selected = useSelected();
  useReminders();
  return useStore((s) => orderOf(data, own, v, s.clock, selected, s.issues));
}
function useSelectedRow() {
  const selected = useSelected();
  return useInboxOrder().rows.find((row) => row.id === selected);
}
// --- UI ---

const KIND_ICON: Partial<Record<InboxItem["kind"], IconName>> = {
  mentioned: "at",
  comment: "comment",
  reaction: "smile",
  assigned: "user",
  unassigned: "user",
  status: "status",
  updated: "pencil",
  created: "file",
};

function Actor({ item }: { item: InboxItem }) {
  const mentionsMe = !!item.enrichment?.mentionsMe;
  const icon = mentionsMe ? "at" : KIND_ICON[item.kind];
  return (
    <span className="relative mt-3 size-8 shrink-0">
      {item.actor ? (
        <Avatar user={{ id: item.actor.name, ...item.actor }} size={32} />
      ) : (
        <span className="grid size-8 place-items-center rounded-full bg-sel text-[12px] text-fg-2">
          <Icon name="bell" />
        </span>
      )}
      {icon && (
        <span className={`absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full bg-panel [&_svg]:size-2.5 ${mentionsMe ? "text-(--editor-link)" : "text-fg-2"}`}>
          <Icon name={icon} size={10} />
        </span>
      )}
    </span>
  );
}

export function Row({
  item,
  selected,
  checked = false,
  now,
  snoozedUntil,
  unsnoozedAt,
  menuOpen = false,
  siblingCount = 0,
  onMenu,
  onCheck,
}: {
  item: InboxItem;
  selected: boolean;
  /** Picked, with others or alone, for an action on all of them. */
  checked?: boolean;
  now: number;
  /** Its context menu is open: Linear keeps the row's hover background meanwhile (checked live, 2026-11-16). */
  menuOpen?: boolean;
  /** Extra sibling pages bundled under this created-page row (e.g. 3 VP-3524 inventory pages). */
  siblingCount?: number;
  onMenu: (item: InboxItem, point: { x: number; y: number }) => void;
  /** ⇧⌘-click checks the row beside the others; shift-click checks everything up to it (`range`). */
  onCheck: (item: InboxItem, range: boolean) => void;
} & SnoozeMarks) {
  const issue = useStore((s) => s.issues.get(item.key));
  const status = issue && statusOf(issue.key);
  const dueText = issue && dueLabel(issue.due, new Date(now));
  const enrichment = item.enrichment;
  // Linear BDn: `f || n ? oY.titlePrimary : oY.titleMuted` (bright when unread OR active/selected; uniform muted when read).
  const ink = item.unread || selected ? "title" : "muted";
  const summary = groupSummary(item);
  const transition = item.kind === "status" ? statusChange(item) : null;
  const [named, setNamed] = useState<string>();
  useEffect(() => {
    if (item.key && item.commentId && item.preview && (item.kind === "comment" || item.kind === "mentioned")) {
      rememberCommentBody(item.key, item.commentId, item.preview);
    }
  }, [item.key, item.commentId, item.preview, item.kind]);
  const richSubtitle = enrichment?.summaryLine;
  const effectiveNamed = richSubtitle ?? named;
  const isConfluence = !item.key && notificationSource(item) === "Confluence";
  return (
    <a
      ref={(node) => registerFocusable({ surface: "inbox", id: item.id, issueKey: item.key || undefined }, node)}
      href={item.link || item.url}
      data-trip="inbox-row"
      data-inbox-row={item.id}
      data-issue-key={item.key || undefined}
      data-unread={item.unread || undefined}
      data-checked={checked || undefined}
      aria-current={selected || undefined}
      data-menu={menuOpen || undefined}
      aria-label={`${checked ? "Selected. " : ""}${rowLabel(item, status?.name, effectiveNamed)}`}
      onMouseDown={(e) => {
        // Checking a row neither selects the page's text up to it nor moves focus off the open one.
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => {
        const mod = e.metaKey || e.ctrlKey;
        // ⌘-click is the link's own: a new tab (Linear's `ListCell`, live).
        if (mod && !e.shiftKey) return;
        e.preventDefault();
        if (e.shiftKey) return onCheck(item, !mod);
        uncheck();
        selectRow(item);
      }}
      onPointerEnter={(e) => issue && preloadOnHover({ board: issueBoardId(issue), selected: issue.key, panel: true, inbox: true }, { x: e.clientX, y: e.clientY })}
      onPointerMove={(e) => issue && preloadOnHover({ board: issueBoardId(issue), selected: issue.key, panel: true, inbox: true }, { x: e.clientX, y: e.clientY })}
      onPointerLeave={() => preloadOnHover(null)}
      onKeyDown={(e) => {
        // A clicked row keeps focus, and Enter on a link would click it again: open it in the pane, as the Enter shortcut does
        // (Linear's list gets no opener in split view, `ListCell` `Gt`; Enter never leaves the inbox).
        if (
          e.key !== "Enter" ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        selectRow(item);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(item, { x: e.clientX, y: e.clientY });
      }}
      className={`group/row relative mx-2 flex gap-3 rounded-lg px-2 ${snoozedUntil ? "h-[77px]" : "h-[55px]"} ${checked ? "bg-accent/20" : selected ? "bg-sel" : "hover:bg-(--row-hover) data-menu:bg-(--row-hover)"}`}
    >
      <Actor item={item} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-2.5">
        <span className="flex min-w-0 items-center">
          {/* Jira issue type dot on the left; Confluence pages keep titles flush and show Linear's document icon in topRight. */}
          {!isConfluence && (issue?.type || item.issueType) && (
            <span className="mr-1.5 grid shrink-0 place-items-center">
              <TypeDot type={issue?.type || item.issueType} />
            </span>
          )}
          {item.key && (
            <Text variant={item.unread ? "smallPlus" : "small"} color={ink} className="mr-1.5 shrink-0 tabular-nums">
              {item.key}
            </Text>
          )}
          <Text variant="smallPlus" color={ink} wrap="truncate">
            {item.title}
          </Text>
          <span className="ml-auto flex shrink-0 items-center gap-[5px] pl-1.5">
            {item.unread && (
              <span
                data-unread-dot
                className="size-2 rounded-full bg-accent transition-opacity duration-150 ease-[ease] group-hover/row:opacity-0"
                aria-hidden
              />
            )}
            {/* Linear BDn topRight: StatusIcon for issues, Document icon for Confluence pages. The row's hover toolbar
                (its delete button) sits over this corner, so the marks fade out under it. */}
            {status || item.status ? (
              <span
                title={status?.name ?? item.status}
                data-inbox-status
                className="transition-opacity duration-150 ease-[ease] group-hover/row:opacity-0"
              >
                <StatusIcon status={status ?? { name: item.status, category: "" }} />
              </span>
            ) : isConfluence ? (
              <span
                title="Confluence page"
                className="grid size-[14px] place-items-center text-fg-3 transition-opacity duration-150 ease-[ease] group-hover/row:opacity-0"
              >
                <Icon name="file" size={14} />
              </span>
            ) : null}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5">
          <Text variant="mini" color="muted" wrap="truncate" title={transition ? `${transition.from} → ${transition.to}` : richSubtitle}>
            {/* Server-seeded summary arrives pre-enriched so clicking a row never shifts the left sidebar. */}
            {richSubtitle ? (
              <>
                {richSubtitle}
                {enrichment?.mentionsMe && <span className="ml-1 font-medium text-(--editor-link)">· cc you</span>}
              </>
            ) : (
              <NoteSentence note={item} issueKey={issue ? item.key : ""} head={item.head} fallback={describe({ ...item, replied: !!enrichment?.reply })} onText={setNamed} />
            )}
          </Text>
          {/* Linear monochrome right-side metadata: muted count + tabular timestamp, zero loud pills. */}
          {siblingCount > 1 ? (
            <Text variant="mini" color="muted" className="shrink-0 tabular-nums">
              +{siblingCount - 1} pages
            </Text>
          ) : summary ? (
            <Text variant="mini" color="muted" className="shrink-0 tabular-nums" title={summary} data-inbox-more>
              +{item.count - 1}
            </Text>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {unsnoozedAt && <UnsnoozedMark at={unsnoozedAt} now={now} />}
            {dueText && (
              <>
                <Text variant="mini" color={ink} numeric="tabular" className="shrink-0" data-inbox-due>
                  {dueText}
                </Text>
                {/* A faint middot keeps the due label from reading as part of the age beside it ("Overdue 1d"). */}
                <span aria-hidden className="text-fg-4">
                  ·
                </span>
              </>
            )}
            <Text variant="mini" color="muted" className="tabular-nums">
              <time dateTime={item.time} title={fullTime(item.time)}>
                {shortAgo(item.time, now)}
              </time>
            </Text>
          </span>
        </span>
        {snoozedUntil && <SnoozedLine until={snoozedUntil} now={now} />}
      </span>
      {/* Linear's row toolbar (`se`, InboxActionControls): the delete button alone, over the row's top-right corner on
          hover. It takes no space, so a hover never shifts the row, and clicking it deletes the notification, not the row. */}
      <button
        type="button"
        aria-label="Delete notification"
        title="Delete notification"
        data-inbox-row-delete
        className="absolute top-1.5 right-3 hidden size-6 place-items-center rounded-full text-fg-3 transition-[color,background-color] duration-150 ease-[ease] hover:bg-(--control-tertiary-hover) hover:text-fg group-hover/row:grid"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          deleteRow([item]);
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <Icon name="notification-delete" size={16} />
      </button>
    </a>
  );
}

const UNSNOOZE = "Unsnooze notification";
/** Linear's snooze sub-actions (`pEn.subActions`): on a snoozed row, "Unsnooze notification" leads with its "Snoozed for 2d" and a
 *  divider; then the time rows every time menu shares. One component for the H menu and the row menu's Snooze…. */
function SnoozeRows({
  items,
  query,
  close,
  onCustom,
}: {
  items: InboxItem[];
  query: string;
  close: () => void;
  onCustom: () => void;
}) {
  const own = useLocal(),
    now = useStore((s) => s.clock),
    snoozed = items.filter((item) => (own[item.head]?.snoozed ?? 0) > now),
    // A search keeps Unsnooze only while it names it, as Linear's menu scores it (its typed times skip scoring).
    named = !query || UNSNOOZE.toLowerCase().includes(query.trim().toLowerCase());
  return (
    <>
      {snoozed.length > 0 && named && (
        <>
          <Menu.Item
            value={UNSNOOZE}
            icon={<Icon name="clock" />}
            hint={items.length === 1 ? snoozedFor(own[items[0]!.head]!.snoozed!, now) : undefined}
            onSelect={() => {
              close();
              unsnoozeRow(snoozed);
            }}
          >
            {UNSNOOZE}
          </Menu.Item>
          <Menu.Divider />
        </>
      )}
      <TimeOptionRows
        query={query}
        onPick={(at) => {
          close();
          snoozeRow(Date.parse(at), items);
        }}
        onCustom={onCustom}
      />
    </>
  );
}

const COPY: [CopyKind, string][] = [
  ["ID", "copy-id"],
  ["URL", "copy-url"],
  ["title", "copy-title"],
  ["title as link", "copy-link"],
];
/** Linear's row menu: read state, delete, snooze, favorite and copy. Favorite needs the issue in the mirror. Several checked rows
 *  share the first three, with both read states while they differ (Linear, 3 Sep 2026); U does the first one listed. */
function rowEntries(items: InboxItem[], close: () => void): ActionEntry[] {
  const unread = items.filter((i) => i.unread),
    read = items.filter((i) => !i.unread);
  const shared: ActionEntry[] = [
    ...(unread.length
      ? [{ name: "Mark as read", icon: "check" as const, shortcut: hotkeyOf("inbox-read"), run: () => toggleRead(unread) }]
      : []),
    ...(read.length
      ? [
          {
            name: "Mark as unread",
            icon: "check" as const,
            shortcut: unread.length ? undefined : hotkeyOf("inbox-read"),
            run: () => toggleRead(read),
          },
        ]
      : []),
    {
      name: items.length > 1 ? "Delete notifications" : "Delete notification",
      icon: "trash",
      shortcut: hotkeyOf("inbox-backspace"),
      run: () => deleteRow(items),
    },
    {
      // Linear's contextual name (`pEn.name`: "Snooze…"), its search placeholder, and its typed times.
      name: "Snooze…",
      icon: "clock",
      shortcut: hotkeyOf("inbox-snooze"),
      placeholder: TIME_PLACEHOLDER,
      hoistFrom: Infinity,
      rows: (query) => (
        <SnoozeRows
          items={items}
          query={query}
          close={close}
          onCustom={() => {
            close();
            openSnooze({ items, step: "custom" });
          }}
        />
      ),
    },
  ];
  if (items.length > 1) return shared;
  const item = items[0]!,
    mirrored = get().issues.has(item.key),
    favorite = get().favorites.includes(item.key);
  return [
    ...shared,
    ...(mirrored
      ? [
          {
            name: favorite ? "Remove from favorites" : "Favorite",
            icon: (favorite ? "starred" : "star") as IconName,
            shortcut: hotkeyOf("favorite"),
            divider: true,
            run: () => toggleFavorite(item.key),
          },
        ]
      : []),
    {
      name: "Copy",
      icon: "copy",
      divider: !mirrored,
      children: COPY.map(([kind, id]) => ({
        name: `Copy ${kind}`,
        shortcut: hotkeyOf(id),
        run: () => void copyRow(item, kind),
      })),
    },
  ];
}

const FIELD_ICON: Record<FilterField, IconName> = {
  type: "bell",
  from: "user",
  project: "layers",
  priority: "priority",
  statusType: "status",
};
// A notification type's icon, the one its rows' actor badge shows (KIND_ICON); Linear's own subscription glyph is a bell here.
const TYPE_ICON: Record<string, IconName> = {
  Assignments: "user",
  Mentions: "at",
  "Comments and replies": "comment",
  Reactions: "smile",
  "Status changes": "status",
  Subscriptions: "bell",
  "Reminders and deadlines": "clock",
};
// A Linear status type drawn with the Jira status look that stands for it (statusType in inbox-model). Triage has no icon here.
const STATUS_TYPE_LOOK: Record<string, { name: string; category: string }> = {
  Backlog: { name: "Backlog", category: "new" },
  Unstarted: { name: "", category: "new" },
  Started: { name: "", category: "indeterminate" },
  Completed: { name: "", category: "done" },
  Canceled: { name: "Canceled", category: "done" },
  Duplicate: { name: "Canceled", category: "done" },
};
/** One filter value's icon in its block (Linear's imageForValues): the person's avatar (Jira's own rows a bell, as their rows),
 *  the type's, the priority's and the status type's; spaces have none. */
function filterValueIcon(field: FilterField, value: string, base: InboxItem[]) {
  if (field === "from") {
    if (value === "Jira") return <Icon name="bell" size={14} />;
    const actor = base.find((r) => r.actor?.name === value)?.actor;
    const user = actor ? { id: actor.name, ...actor } : (get().options.users.find((u) => u.name === value) ?? { id: value, name: value });
    return <Avatar user={user} size={14} />;
  }
  if (field === "type") return TYPE_ICON[value] && <Icon name={TYPE_ICON[value]} size={14} />;
  if (field === "priority") return <PriorityIcon name={value} />;
  if (field === "statusType") return STATUS_TYPE_LOOK[value] && <StatusIcon status={STATUS_TYPE_LOOK[value]} />;
  return undefined;
}
const ORDER: Partial<Record<FilterField, string[]>> = {
  priority: ["No priority", "Urgent", "High", "Medium", "Low"],
  statusType: [
    "Triage",
    "Backlog",
    "Unstarted",
    "Started",
    "Completed",
    "Canceled",
    "Duplicate",
  ],
};
/** Linear's filter menu: a submenu per field listing the values the rows have, with their counts; picking one toggles it. */
function filterEntries(base: InboxItem[], v: InboxView): ActionEntry[] {
  return FILTER_FIELDS.map(([field, name]) => {
    const counts = new Map<string, number>();
    for (const r of base) {
      const value = facets(r)[field];
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    for (const value of v.filters[field] ?? [])
      counts.set(value, counts.get(value) ?? 0);
    const universe = field === "type" ? ["Assignments", "Mentions", "Comments and replies", "Reactions", "Status changes", "Subscriptions", "Reminders and deadlines"]
      : field === "from" ? get().options.users.map((u) => u.name)
      : field === "project" ? [...get().issues.values()].flatMap((i) => i.project ? [i.project.name] : [])
      : ORDER[field] ?? [];
    for (const value of universe) if (!counts.has(value)) counts.set(value, 0);
    const order = ORDER[field];
    const values = [...counts.keys()].sort((a, b) =>
      order ? order.indexOf(a) - order.indexOf(b) : compareText(a, b),
    );
    return {
      name,
      icon: FIELD_ICON[field],
      children: values.map((value) => ({
        name: value,
        checkbox: !!v.filters[field]?.includes(value),
        matchCount: counts.get(value),
        // Linear shows no count for a value nothing matches.
        hint: counts.get(value) ? `${counts.get(value)} notification${counts.get(value) === 1 ? "" : "s"}` : undefined,
        run: () => toggleFilter(field, value),
      })),
    };
  });
}

/** The H menu (and the pane's snooze button): Linear's snooze action on the row. A key names its search "Snooze notification
 *  until…" (`keyboardInvoked`); otherwise it reads Linear's "Try: 4 pm, 2 days, in 5 weeks…". */
function SnoozeMenu({ close }: { close: () => void }) {
  const [{ items, step, invoked }] = useState(snoozeMenu),
    [custom, setCustom] = useState(step === "custom"),
    [query, setQuery] = useState("");
  return (
    // This command surface also hosts a searchable menu; Dialog would replace its command focus behavior.
    <MenuSurface
      label="Snooze notification until…"
      command
      width={360}
      close={close}
    >
      {custom ? (
        <FutureTimeStep
          label="Snooze until"
          submitLabel="Snooze"
          errorMessage="Choose a future snooze time"
          onBack={() => setCustom(false)}
          onPick={(at) => {
            close();
            snoozeRow(Date.parse(at), items);
          }}
        />
      ) : (
        // Linear's snooze options are an action menu (IB): the first choice is highlighted, arrows move, typing filters.
        <Menu filter="none" search={query} onSearchChange={setQuery}>
          <Menu.Input
            autoFocus
            aria-label="Snooze time"
            placeholder={invoked === "keyboard" ? "Snooze notification until…" : TIME_PLACEHOLDER}
          />
          <Menu.List>
            <SnoozeRows items={items} query={query} close={close} onCustom={() => setCustom(true)} />
          </Menu.List>
        </Menu>
      )}
    </MenuSurface>
  );
}

/**
 * Linear keeps display controls in their own panel, separate from notification action menus: the shared ViewOptions
 * popover, under the button's start edge as Linear places it in a list pane with a right slot.
 */
function InboxDisplayOptions({ close }: { close: () => void }) {
  const v = useView();
  const [trigger] = useState(() => ({ current: document.getElementById("inbox-display") }));
  return (
    <ViewOptions.Popover label="Display options" trigger={trigger} placement="bottom-left" close={close}>
      <ViewOptions.Content>
        <Toggle
          label="Enable priority inbox"
          value={v.priorityInbox}
          onChange={() => changeView({ priorityInbox: !v.priorityInbox })}
        />
        <SelectRow
          label="Group unreads by"
          value={v.grouping}
          options={[
            ["none", "No grouping"],
            ["focus", "Focus"],
          ]}
          onChange={(value) =>
            changeView({ grouping: value as InboxView["grouping"] })
          }
        />
        <SelectRow
          label="Ordering"
          value={v.ordering}
          options={[
            ["newest", "Newest"],
            ["oldest", "Oldest"],
            ["priority", "Priority"],
          ]}
          onChange={(value) =>
            changeView({ ordering: value as InboxView["ordering"] })
          }
        />
        <Toggle
          label="Show snoozed"
          value={v.showSnoozed}
          onChange={() => changeView({ showSnoozed: !v.showSnoozed })}
        />
        <Toggle
          label="Show unread first"
          value={v.unreadFirst}
          onChange={() => changeView({ unreadFirst: !v.unreadFirst })}
        />
      </ViewOptions.Content>
    </ViewOptions.Popover>
  );
}

/**
 * Linear's Settings › Notifications › Push notifications › Desktop (`Q3`: the channel's "Enable desktop notifications", "Only
 * deliver priority notifications" while the priority inbox is on, then its General notifications), in the same view-options
 * panel as Display options. Only the categories Jira's bell can fill are listed. Turning it on asks the browser.
 */
function DesktopNotificationOptions({ close }: { close: () => void }) {
  const options = useNotificationOptions();
  const [trigger] = useState(() => ({ current: document.getElementById("inbox-actions") }));
  return (
    <ViewOptions.Popover label="Desktop notifications" trigger={trigger} placement="bottom-left" close={close}>
      <ViewOptions.Content>
        {options.desktop.map((row, index) => (
          <div key={row.label}>
            <Toggle {...row} />
            {index === 0 && options.enabled && (
              <div className="flex items-center justify-between py-1">
                <span className="text-[12px] text-fg-3">Verify OS banners</span>
                <Button variant="secondary" size="small" onClick={options.sendTest}>Send test</Button>
              </div>
            )}
          </div>
        ))}
      </ViewOptions.Content>
      <ViewOptions.Content>
        <ViewOptions.SectionLabel>General notifications</ViewOptions.SectionLabel>
        {options.categories.map((row) => <Toggle key={row.label} {...row} />)}
      </ViewOptions.Content>
      <ViewOptions.Content>
        <Button variant="borderless" size="small" onClick={() => openSettings("notifications")}>
          Notification settings
        </Button>
      </ViewOptions.Content>
    </ViewOptions.Popover>
  );
}

/** Linear's confirmation (`gi`) for Delete all, Delete all read and Delete all completed, in place of the browser's
 *  `confirm()` (R3-inbox-D6). */
function DeleteAllConfirm() {
  const ask = useConfirmation();
  if (!ask) return null;
  return (
    <ConfirmDialog
      title={ask.title}
      description={ask.description}
      confirmLabel="Delete all"
      onConfirm={() => ask.answer(true)}
      close={() => ask.answer(false)}
    />
  );
}

/** Linear's inbox Filter (CORE-17): left-aligned under its button with the "Add Filter…" search showing; each field's values are
 *  checkbox rows that keep the menu open. Read once, as it opens. */
function FilterMenu({ entries, close }: { entries: ActionEntry[]; close: () => void }) {
  const [anchor] = useState(() => document.getElementById("inbox-filter"));
  return <ActionMenu label="Filter" anchor={anchor} placeholder="Add Filter…" entries={entries} close={close} />;
}

function Menus({ base }: { base: InboxItem[] }) {
  const overlay = useStore((s) => s.overlay);

  const site = useStore((s) => s.site);
  const v = useView();
  const close = () => ui.send({ type: "overlay.close" });
  if (overlay === "inbox-actions")
    return (
      <ActionMenu
        label="Notification actions"
        anchor={document.getElementById("inbox-actions")}
        entries={[
          {
            name: "Mark all as read",
            shortcut: hotkeyOf("inbox-read-all"),
            run: () => void markAllRead(),
          },
          { name: "Delete all", run: () => deleteAll("all") },
          {
            name: "Delete all read",
            shortcut: hotkeyOf("inbox-delete-read"),
            run: () => deleteAll("read"),
          },
          { name: "Delete all completed", run: () => deleteAll("completed") },
          {
            name: "Desktop notifications",
            run: () => ui.send({ type: "overlay.open", overlay: "inbox-push" }),
          },
          {
            name: "Notification activity",
            run: () => window.location.assign(appPath("/inbox?activity=1")),
          },
          // Jira's own notification settings (email and the like); Lira's desktop ones are in Settings › Notifications.
          {
            name: "Go to settings",
            run: () => openTab(`${site}/jira/settings/personal/notifications`, "notification-settings"),
          },
        ]}
        close={close}
      />
    );
  if (overlay === "inbox-filter")
    return <FilterMenu entries={filterEntries(base, v)} close={close} />;
  if (overlay === "inbox-display") return <InboxDisplayOptions close={close} />;
  if (overlay === "inbox-push") return <DesktopNotificationOptions close={close} />;
  return null;
}

const closeOverlay = () => ui.send({ type: "overlay.close" });
/** The snooze menu (H, and the header's Snooze notification), wherever the notification's actions show: beside the list, and on
 *  the issue page opened from it (Linear's `HEn`), whose route has no list. */
export function InboxSnooze() {
  const open = useStore((s) => s.overlay === "snooze");
  return open ? <SnoozeMenu close={closeOverlay} /> : null;
}

/** Linear's inbox filter panel (ContentViewSubheader `S`, modelType "notification"): the shared FilterBar, its blocks and "+",
 *  with no side; Linear's inbox has no Clear or Save there. Operator and value segments open their menus, × removes one. */
function InboxFilterBar({ v, base }: { v: InboxView; base: InboxItem[] }) {
  const [edit, setEdit] = useState<{
    field: FilterField;
    segment: "operator" | "value" | "add";
    anchor: HTMLElement;
    openedBy: OpenedBy;
  } | null>(null);
  const active = FILTER_FIELDS.filter(([field]) => v.filters[field]?.length);
  if (!active.length) return null;
  const close = () => setEdit(null);
  const entries = edit && edit.segment !== "operator" ? filterEntries(base, v) : [];
  const name = (field: FilterField) => FILTER_FIELDS.find(([f]) => f === field)![1];
  return (
    <FilterBar label="Active filters" className="mt-2">
      <FilterBar.Blocks>
        {active.map(([field, fieldName]) => {
          const values = v.filters[field]!;
          const open = edit?.field === field ? edit.segment : null;
          const editing = (segment: "operator" | "value") => (anchor: HTMLElement, openedBy: OpenedBy) =>
            setEdit({ field, segment, anchor, openedBy });
          return (
            <FilterBlock key={field} data-inbox-chip={field} onRemove={() => changeView(withoutFilter(v, field))}>
              <FilterBlock.Field>{fieldName}</FilterBlock.Field>
              <FilterBlock.Operator
                label={`${fieldName} operator`}
                expanded={open === "operator"}
                onOpen={editing("operator")}
              >
                {equalOperators(values.length).find(([op]) => op === filterOperator(v, field))![1]}
              </FilterBlock.Operator>
              <FilterBlock.Value
                label={`${fieldName} value`}
                expanded={open === "value"}
                title={values.length > 1 ? values.join(", ") : undefined}
                icons={valueIcons(
                  values.map((value) => filterValueIcon(field, value, base)),
                  field === "priority" ? "single" : "each",
                )}
                onOpen={editing("value")}
              >
                {values.length > 1 ? `${values.length} ${plural(fieldName.toLowerCase())}` : values[0]}
              </FilterBlock.Value>
              <FilterBlock.Remove label={`Remove ${fieldName} filter`} />
            </FilterBlock>
          );
        })}
        <IconButton
          label="Add another filter"
          variant="borderless"
          size="small"
          className="ui-filter-add"
          aria-expanded={edit?.segment === "add"}
          onClick={(event) =>
            setEdit({ field: active[0]![0], segment: "add", anchor: event.currentTarget, openedBy: openedBy(event) })
          }
        >
          <Icon name="plus" />
        </IconButton>
      </FilterBar.Blocks>
      {edit?.segment === "add" && (
        <ActionMenu label="Filter" anchor={edit.anchor} placeholder="Add Filter…" entries={entries} close={close} />
      )}
      {edit?.segment === "value" && (
        <ActionMenu
          label={name(edit.field)}
          anchor={edit.anchor}
          placeholder={name(edit.field)}
          entries={entries.find((e) => e.name === name(edit.field))?.children ?? []}
          close={close}
        />
      )}
      {edit?.segment === "operator" && (
        <MenuSurface label={`${name(edit.field)} operator`} anchor={edit.anchor} fit width={248} close={close}>
          <FilterOperatorMenu
            name={name(edit.field)}
            current={filterOperator(v, edit.field)}
            operators={equalOperators(v.filters[edit.field]?.length ?? 1)}
            openedBy={edit.openedBy}
            pick={(op) => {
              changeView(withOperator(v, edit.field, op));
              close();
            }}
          />
        </MenuSurface>
      )}
    </FilterBar>
  );
}

/** Linear's inbox find (Inbox `qt`). In the priority inbox it takes the tabs' place as "Find in inbox…" with a Close button,
 *  and the find looks through both tabs: the container grows into the row (`Jt.facetRowSearch`: flex-grow 1, no max-width)
 *  and the input is 32px, 6px round, on bgBorderThin with a labelFaint placeholder (`Jt.searchInput`). Otherwise it is
 *  ContentViewHeaderInlineSearch with no placeholder of its own, so "Find in view…": 160px at most, floating over the
 *  header's right end (top 6px, right 4px, z-index 10, over the buttons), with a Clear button while it holds text. */
function InboxFind({ ref, place }: { ref: Ref<HTMLInputElement>; place: "tabs" | "header" }) {
  const term = useFind().term;
  const tabs = place === "tabs";
  return (
    <FindField
      ref={ref}
      placeholder={tabs ? "Find in inbox…" : "Find in view…"}
      defaultValue={term}
      onValueChange={setFind}
      onClose={closeFind}
      className={tabs ? "ml-1 min-w-0 max-w-none flex-1" : "absolute top-1.5 right-1 z-10 w-[160px]"}
      inputClassName={tabs ? "h-8 rounded-[6px] border-(--bg-border) placeholder:text-fg-4" : undefined}
    >
      {tabs ? <FindField.Close /> : <FindField.Clear />}
    </FindField>
  );
}

/** The list pane: Linear's 400px column with its own 44px header. Older pages load as the end of the list scrolls into view. */
export function InboxList() {
  const v = useView();
  const category = feedCategory(useShownView());
  const feed = useFeed(category);
  const {
    data,
    error,
    isPending,
    isFetching,
    refetch,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  } = feed;
  const { data: all } = useFeed("all");
  const selected = useSelected();
  const checked = useChecked();
  const now = useStore((s) => s.clock);
  const own = useLocal();
  const items = itemsOf(data);
  // Filters and grouping read mirrored issues: a store change re-renders the list only when its rows change.
  const { base, groups, rows, loading } = useInboxOrder();
  const [showNoise, setShowNoise] = useState(false);
  const siblingBundles = findSiblingPageBundles(rows);
  const foldedSiblings = new Set<string>();
  for (const [, list] of siblingBundles) {
    for (const extra of list.slice(1)) foldedSiblings.add(extra.id);
  }
  const isSuppressedRow = (item: InboxItem) => {
    if (showNoise || item.id === selected) return false;
    if (foldedSiblings.has(item.id)) return true;
    if (item.enrichment?.suppressedReason) return true;
    if (item.category === "watching" && item.count === 1 && isThirdPartyAssignment(item)) return true;
    return false;
  };
  const suppressedCount = rows.filter(isSuppressedRow).length;
  const visibleRowIds = groups.flatMap((group) => group.rows.filter((item) => !isSuppressedRow(item)).map((item) => item.id));
  useFocusSurface("inbox", visibleRowIds, { active: true, shown: true });
  useEffect(() => keepChecked(visibleRowIds), [visibleRowIds]);
  const [menu, setMenu] = useState<{
    items: InboxItem[];
    point: { x: number; y: number };
  } | null>(null);
  const list = useRef<HTMLDivElement>(null),
    end = useRef<HTMLDivElement>(null),
    findRef = useRef<HTMLInputElement>(null);
  const find = useFind(),
    findShown = find.open || !!find.term;
  // ⌘F opens the field, or takes focus back to it with its term selected (Linear's focusSearchAction).
  useCommand("focus-find", () => {
    openFind();
    const taken = focusNode(findRef.current);
    if (taken) findRef.current!.select();
    return taken;
  });
  // The find goes with the inbox: it opens empty on the next visit, as Linear's resets on a fresh one.
  useEffect(() => closeFind, []);
  const unseen = all?.pages[0]?.unseen ?? 0;
  useEffect(() => {
    if (unseen) void clearUnseen();
  }, [unseen]);
  const pages = data?.pages.length ?? 0;
  // An order other than Jira's sorts the whole feed, so its pages all load first (D12).
  const whole = needsWholeFeed(v);
  useEffect(() => {
    if (whole) void inbox.loadAll(category);
    // A Retry after a failed page brings back no new page: the drain starts again once the error clears.
  }, [whole, category, pages, error]);
  // Unread-only shows every unread row Jira counts, as Linear's feed does: older pages keep loading while an unread group has
  // no row yet (D11). Filters and the find narrow the list, so there is nothing for the badge to match there.
  const allUnreads = v.unreadOnly && category === "all" && !hasFilters(v) && !find.term;
  useEffect(() => {
    if (allUnreads) void inbox.loadUnread(category);
  }, [allUnreads, category, pages, error]);
  // A reload keeps the open issue, or a row outside the mirror, in the URL: select its row again, so U, E and H act on it.
  // Read from the location: the Shell hosts the inbox (tree.tsx `InboxHost`), outside any route match `useSearch` needs.
  const rowParam = useRouterState({ select: (s) => (s.location.search as Record<string, string | undefined>)[ROW_PARAM] });
  const issueKey = useStore((s) => (s.inbox ? s.selected : null)),
    rowId = issueKey
      ? null
      : (rowParam ?? null);
  const known = items.some((r) =>
    issueKey ? r.key === issueKey : r.id === rowId,
  );
  useEffect(() => {
    if (inbox.selected() || (!issueKey && !rowId)) return;
    const row = rows.find((r) =>
      issueKey ? r.key === issueKey : r.id === rowId,
    );
    if (row) {
      inbox.restoreSelection(row.id);
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Re-select the issue when its mirror row becomes available, or when an order that waits for the whole feed shows its rows.
  }, [issueKey, rowId, known, loading]);
  useEffect(() => {
    if (!end.current || !hasNextPage) return;
    // A fresh observer reports at once, so a short or fully filtered page keeps loading while the end stays in view. A page
    // read the list is already making is joined rather than restarted, and the observer is rebuilt when a read settles, so
    // a read a write cancelled (`cancelReads`) is asked for again instead of leaving the list waiting (D2).
    const observer = new IntersectionObserver(
      ([entry]) => entry?.isIntersecting && void fetchNextPage({ cancelRefetch: false }),
      { root: list.current, rootMargin: "200px" },
    );
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [hasNextPage, isFetching, fetchNextPage, pages]);
  // The selected notification's issue opens in the pane, which reads its history; j moves to the next row's, so that one's
  // history is read ahead, once the selection rests.
  const selectedIndex = rows.findIndex((row) => row.id === selected);
  const nextIssue = selectedIndex >= 0 ? rows[selectedIndex + 1]?.key : undefined;
  const nextKey = useStore((s) => nextIssue && s.issues.has(nextIssue) ? nextIssue : undefined);
  useEffect(() => {
    if (nextKey) historyWarmer.warmSoon(nextKey);
  }, [nextKey]);
  // Linear's filtered empty state (Inbox `Bt`): what the filters and the find hide, and a way to clear them.
  const hidden = base.length - rows.length,
    empty = emptyInbox(hidden, v.unreadOnly);
  // Boolean selectors: another overlay opening elsewhere must not re-render the list.
  const actionsOpen = useStore((s) => s.overlay === "inbox-actions"),
    filterOpen = useStore((s) => s.overlay === "inbox-filter"),
    displayOpen = useStore((s) => s.overlay === "inbox-display");
  return (
    <section
      aria-label="Inbox"
      className="inbox-pane flex w-[400px] shrink-0 flex-col border-r-[0.5px] border-frame max-md:w-full"
    >
      <header className="relative flex h-11 shrink-0 items-center gap-1 border-b-[0.5px] border-frame px-2">
        <SidebarToggle />
        <Text as="h2" variant="smallPlus" color="base" className="px-2.5">
          Inbox
        </Text>
        <IconButton
          id="inbox-actions"
          label="Notification actions"
          aria-expanded={actionsOpen}
          onClick={() =>
            ui.send({ type: "overlay.open", overlay: "inbox-actions" })
          }
        >
          <Icon name="dots" />
        </IconButton>
        {v.priorityInbox && findShown ? (
          <InboxFind ref={findRef} place="tabs" />
        ) : v.priorityInbox ? (
          <Tabs
            value={v.tab}
            onValueChange={(tab) => showTab(tab as InboxView["tab"])}
          >
            <Tabs.List aria-label="Priority inbox" className="ml-1">
              <Tabs.Tab value="direct" title={shortcutTitle("Priority", hotkeyOf("inbox-priority"))}>
                Priority
              </Tabs.Tab>
              <Tabs.Tab value="watching" title={shortcutTitle("Other", hotkeyOf("inbox-other"))}>
                Other
              </Tabs.Tab>
            </Tabs.List>
          </Tabs>
        ) : null}
        {/* Linear's tab slot grows (Odi `L7.tabs`): the priority find fills the row up to the buttons on its own. */}
        {!(v.priorityInbox && findShown) && <span className="flex-1" />}
        <IconButton
          label={v.unreadOnly ? "Show read" : "Show unreads only"}
          aria-pressed={v.unreadOnly}
          onClick={() => changeView({ unreadOnly: !v.unreadOnly })}
        >
          <Icon name="inbox" />
        </IconButton>
        <IconButton
          id="inbox-filter"
          label="Add filter"
          tooltip="Filter"
          shortcut={hotkeyOf("filter")}
          aria-expanded={filterOpen}
          aria-pressed={hasFilters(v)}
          onClick={() =>
            ui.send({ type: "overlay.open", overlay: "inbox-filter" })
          }
        >
          <Icon name="filter" />
        </IconButton>
        <IconButton
          id="inbox-display"
          label="Display options"
          aria-expanded={displayOpen}
          onClick={() =>
            ui.send({ type: "overlay.open", overlay: "inbox-display" })
          }
        >
          <Icon name="display" />
        </IconButton>
        <FindField.Presence open={findShown && !v.priorityInbox}>
          <InboxFind ref={findRef} place="header" />
        </FindField.Presence>
      </header>
      <InboxFilterBar v={v} base={base} />
      <div
        ref={list}
        role="list"
        data-scroll-restoration-id="inbox-list"
        className="ui-scroll-stable min-h-0 flex-1 overflow-y-auto py-1.5"
      >
        {groups.map((group) => {
          const shownRows = group.rows.filter((item) => !isSuppressedRow(item));
          if (!shownRows.length) return null;
          return [
            group.label && (
              <Text
                as="div"
                variant="miniPlus"
                color="muted"
                key={`group-${group.label}`}
                data-inbox-group={group.label}
                className="flex gap-1.5 px-4 pt-3 pb-1"
              >
                {group.label}
                <CountBadge>{shownRows.length}</CountBadge>
              </Text>
            ),
            ...shownRows.map((item) => (
              <Row
                key={item.id}
                item={item}
                selected={item.id === selected}
                checked={checked.has(item.id)}
                now={now}
                {...snoozeMarks(item, own[item.head], now)}
                menuOpen={!!menu?.items.some((i) => i.id === item.id)}
                siblingCount={siblingBundles.get(item.id)?.length ?? 0}
                onMenu={(item, point) => setMenu({ items: checked.has(item.id) ? targetRows() : [item], point })}
                onCheck={(item, range) => (range ? checkTo(item.id, visibleRowIds) : checkRow(item.id))}
              />
            )),
          ];
        })}
        {(suppressedCount > 0 || showNoise) && (
          <div
            data-inbox-noise-bar
            className="mx-3 mt-2 mb-1 flex items-center justify-between gap-2 rounded-md border border-dashed border-line-2 bg-sel/35 px-2.5 py-1.5 text-[11.5px] text-fg-3"
          >
            <span>
              {showNoise
                ? "Showing low-signal & bundled updates"
                : `${suppressedCount} low-signal or bundled update${suppressedCount === 1 ? "" : "s"} hidden`}
            </span>
            <button
              type="button"
              className="font-medium text-fg-2 hover:text-fg"
              onClick={() => setShowNoise((v) => !v)}
            >
              {showNoise ? "Hide" : "Show"}
            </button>
          </div>
        )}
        {!rows.length &&
          (error ? (
            <EmptyState
              role={error instanceof Unreachable ? "alert" : "status"}
              className="h-full"
              title={error instanceof Unreachable ? "Network error" : error.message}
              actions={
                <Button
                  variant="secondary"
                  size="medium"
                  onClick={() => void refetch()}
                >
                  Retry
                </Button>
              }
            >
              {error instanceof Unreachable && <p>Something might be wrong with your internet connection.</p>}
            </EmptyState>
          ) : isPending || loading ? (
            <LoadingState className="h-full">
              Loading notifications…
            </LoadingState>
          ) : (
            <EmptyState
              role="status"
              className="h-full"
              title={empty.title}
              actions={
                empty.action === "clear" ? (
                  <Button
                    variant="muted"
                    size="small"
                    icon={<Icon name="x" size={12} />}
                    onClick={() => {
                      clearFilters();
                      closeFind();
                    }}
                  >
                    Clear Filters
                  </Button>
                ) : empty.action === "show-all" ? (
                  <Button variant="muted" size="normal" onClick={() => changeView({ unreadOnly: false })}>
                    Show all notifications
                  </Button>
                ) : null
              }
            >
              {hidden > 0 && (
                <Text variant="mini" color="muted" data-inbox-hidden>
                  <Text variant="miniPlus" color="base">
                    {hidden} notification{hidden === 1 ? "" : "s"}
                  </Text>{" "}
                  hidden by filters
                </Text>
              )}
            </EmptyState>
          ))}
        {rows.length > 0 && isFetchingNextPage && (
          <LoadingState variant="down" className="py-2">
            Loading older notifications…
          </LoadingState>
        )}
        <div ref={end} data-inbox-end aria-hidden className="h-px" />
      </div>
      <Menus base={base} />
      <InboxSnooze />
      <DeleteAllConfirm />
      {menu && (
        <ActionMenu
          label="Notification options"
          point={menu.point}
          entries={rowEntries(menu.items, () => setMenu(null))}
          close={() => setMenu(null)}
        />
      )}
    </section>
  );
}

/** Linear's notification actions in the open issue's header, while the inbox is open. */
function InboxIssueActions() {
  const row = useSelectedRow();
  // Linear leads with the subscription toggle when the notification has an issue (BJ-47); null when it isn't mirrored.
  const subscribed = useStore((s) => {
    const issue = row && s.issues.get(row.key);
    return issue ? isWatching(issue) : null;
  });
  if (!row) return null;
  return (
    <>
      {subscribed !== null && (
        <IconButton
          label={subscribed ? "Unsubscribe from issue" : "Subscribe to issue"}
          shortcut={hotkeyOf("subscribe")}
          onClick={() => runShortcut("subscribe", row.key)}
        >
          <Icon name="bell" />
        </IconButton>
      )}
      <IconButton
        label="Snooze notification"
        shortcut={hotkeyOf("inbox-snooze")}
        onClick={() => openSnooze({ items: [row] })}
      >
        <Icon name="clock" />
      </IconButton>
      <IconButton
        label="Delete notification"
        shortcut={hotkeyOf("inbox-backspace")}
        onClick={() => deleteRow([row])}
      >
        <Icon name="trash" />
      </IconButton>
    </>
  );
}

/** The inbox: the notification list, and the open issue (or the selected notification) beside it, at `/inbox` and at an issue's
 *  address opened in its pane (tree.tsx `InboxHost`). */
export function InboxScreen() {
  const open = useStore((s) => (s.panel && s.selected ? s.issues.get(s.selected) : undefined));
  const activity = useRouterState({
    select: (state) => state.location.pathname === "/inbox" &&
      new URLSearchParams(state.location.searchStr).get("activity") === "1",
  });
  if (activity) return <NotificationActivityScreen />;
  return (
    <>
      <InboxList />
      {open ? (
        <InboxIssuePane
          key={firstKey(open.key)}
          issue={open}
          notificationActions={<InboxIssueActions />}
        />
      ) : (
        <InboxPane />
      )}
    </>
  );
}
/** The right pane when no issue is open: Linear's empty state, or the notification itself when its issue is not in the mirror. A
 *  mirrored row's issue that isn't open (Escape, Back) leaves the empty state (D1). */
export function InboxPane() {
  const row = useSelectedRow();
  const mirrored = useStore((s) => !!row && s.issues.has(row.key));
  if (row && !mirrored) {
    const source = notificationSource(row);
    const copyButtons = row.key ? COPY.slice(0, 2) : COPY.slice(1, 2);
    return (
      <div className={`flex min-w-0 flex-1 flex-col ${NARROW_INBOX_PANE}`}>
        <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-3">
          <Text variant="mini" color="muted">
            {row.key || row.space || source}
          </Text>
          <InboxIssueActions />
          {copyButtons.map(([kind, id]) => (
            <IconButton
              key={kind}
              label={row.key ? `Copy issue ${kind}` : `Copy ${kind}`}
              shortcut={hotkeyOf(id)}
              onClick={() => void copyRow(row, kind)}
            >
              <Icon name={kind === "URL" ? "link" : "copy"} />
            </IconButton>
          ))}
          <span className="flex-1" />
          <ButtonLink variant="link" size="small" href={row.link || row.url} target="_blank" rel="noreferrer" data-trip="inbox-open-in-jira">
            Open in {source} <Icon name="external" />
          </ButtonLink>
        </div>
        {/* Linear's pane is the notification's document or issue itself, a page that scrolls (Inbox `documentId` → DocumentInboxView). */}
        <div className="ui-scroll-stable min-h-0 flex-1 overflow-y-auto">
          <InboxNotification row={row} />
        </div>
      </div>
    );
  }
  return <InboxEmptyPane />;
}

/** The pane with no notification selected: Linear's `Bt` (Inbox.Dwc57oAi.js). Not the shared EmptyState, which is Linear's
 *  ViewEmptyState, whose icon wrapper is `justify-content: flex-start` (left-aligned): `Bt` is a centred flex column
 *  (`G auto center column gap 24`) holding the tray (in a 105×100 Suspense box) and one smallPlus labelMuted line, so the
 *  tray and the line share one centre. The line reads "No notification selected" whatever the unread count, as Linear's. */
export function InboxEmptyPane() {
  return (
    <div className="inbox-empty relative flex min-w-0 flex-1 flex-col items-center justify-center max-md:hidden">
      <div data-inbox-empty className="flex flex-auto flex-col items-center justify-center gap-6">
        <svg
          className="shrink-0 text-fg-3"
          width="105"
          height="100"
          viewBox="0 0 105 100"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden
        >
          <path d="M12 58 24 12a8 8 0 0 1 8-6h41a8 8 0 0 1 8 6l12 46v28a8 8 0 0 1-8 8H20a8 8 0 0 1-8-8z" />
          <path d="M12 58h24l5 9h23l5-9h24" />
        </svg>
        <Text as="h2" variant="smallPlus" color="muted">
          No notification selected
        </Text>
      </div>
    </div>
  );
}

/** A notification whose issue is not in the mirror, in the pane: its issue, Jira's sentence, the comment (whole, as the grouped
 *  cards here), the group's earlier updates and why the issue isn't here. */
export function InboxNotification({ row }: { row: InboxItem }) {
  const outcome = useKeptOutcome(row.key);
  const { rows } = useInboxOrder();
  const siblingPages = findSiblingPageBundles(rows).get(row.id) ?? [];
  return (
    <div className="w-full max-w-[820px] px-8 py-7" data-inbox-notification-pane>
      <Text as="h1" variant="title2">
        {row.title}
      </Text>
      <Text as="p" variant="small" color="muted" className="mt-1">
        {[row.issueType, row.key || row.space, row.status, row.category === "watching" ? "Watching" : "Direct"].filter(Boolean).join(" · ")}
      </Text>
      <Text as="p" variant="small" color="base" className="mt-3">
        <NoteSentence note={row} issueKey={row.key} head={row.head} fallback={describe({ ...row, preview: "", replied: !!row.enrichment?.reply })} />{" "}
        <time dateTime={row.time} title={fullTime(row.time)} className="text-fg-3">
          {shortAgo(row.time)}
        </time>
      </Text>
      {row.preview && !row.enrichment?.commentDeleted ? (
        <CommentCard href={row.link || undefined} whole className="mt-3">
          {row.preview}
        </CommentCard>
      ) : row.enrichment?.commentDeleted ? (
        <Text as="p" variant="small" color="muted" className="mt-3" data-comment-deleted>
          This comment was deleted.
        </Text>
      ) : null}
      <InboxRichPane row={row} siblingPages={siblingPages} />
      <div className="mt-4">
        <InboxGroupUpdates key={row.id} row={row} mirrored={false} />
      </div>
      {row.key && (
        <Text as="p" variant="mini" color="muted" className="mt-4">
          {missingIssueNote(outcome)}
        </Text>
      )}
    </div>
  );
}
