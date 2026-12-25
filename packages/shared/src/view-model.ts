import { compareNatural, compareText } from "./compare";
import { type Board, type Issue, type IssueDraft, type Sprint } from "./issue-model";

import { personIssues, type PersonTab } from "./people";
import { statusById } from "./board-catalog";
import { priorityLabel, priorityRank } from "./priority";
import { epicName, epicOf, hierarchyLevel, lookupIn, parentOf, type IssueLookup } from "./epics";
import { isBoardBucket, issuesForBoard, issuesList, onBoard } from "./board-membership";
import { includesIssueField, indexedIssueText, issueDescription } from "./issue-search-text";

export type Grouping =
  | "none"
  | "status"
  | "category"
  | "assignee"
  | "project"
  | "priority"
  | "label"
  | "parent"
  | "type"
  | "milestone"
  | "sprint";
export type Ordering =
  | "manual"
  | "title"
  | "status"
  | "priority"
  | "assignee"
  | "updated"
  | "created"
  | "due"
  | "links"
  | "statusAge"
  | "estimate";
export type Property =
  | "id"
  | "status"
  | "assignee"
  | "creator"
  | "priority"
  | "project"
  | "due"
  | "labels"
  | "links"
  | "created"
  | "updated"
  | "type"
  | "milestone"
  | "statusAge"
  | "pullRequests"
  | "sprint";
export type Field =
  | "status"
  | "assignee"
  | "creator"
  | "priority"
  | "labels"
  | "project"
  | "type"
  | "parent"
  | "relations"
  | "created"
  | "updated"
  | "due"
  | "resolved"
  | "content"
  | "links"
  | "milestone"
  | "sprint"
  | "watchers"
  | "statusAge"
  | "pullRequests"
  | "started"
  | "estimate"
  | "projectStatus"
  | "projectPriority"
  | "projectLabels"
  | "projectLead";
export type Operator =
  | "is"
  | "isNot"
  | "contains"
  | "notContains"
  | "before"
  | "after"
  | "within"
  | "next"
  | "empty"
  | "notEmpty"
  | "gt"
  | "lt"
  | "isAll"
  | "notAll";
export type Rule = { id: string; field: Field; op: Operator; values: string[] };
export type FilterGroup = { id: string; join: "and" | "or"; children: (Rule | FilterGroup)[] };
export type Display = {
  layout: "board" | "list";
  columns: Grouping;
  rows: Grouping;
  ordering: Ordering;
  descending: boolean;
  completedRecency: boolean;
  completedIssues: "all" | "day" | "week" | "twoWeeks" | "month" | "none";
  subIssues: boolean;
  emptyGroups: boolean;
  nested: "matching" | "all" | "none";
  properties: Property[];
  openIn: "side" | "page";
};
export type Scope = "all" | "active" | "backlog" | "sprints" | `sprint-${number}`;
const BOARD_SCOPES = ["all", "active", "backlog", "sprints"] as const;
export const sprintScope = (id: number): `sprint-${number}` => `sprint-${id}`;
export const isSprintScope = (value: unknown): value is `sprint-${number}` =>
  typeof value === "string" && /^sprint-[1-9]\d*$/.test(value);
export const isScope = (value: unknown): value is Scope => BOARD_SCOPES.some((scope) => scope === value) || isSprintScope(value);
export const sprintForScope = (board: Board, scope: Scope) =>
  isSprintScope(scope) ? board.sprints?.find(({ id }) => sprintScope(id) === scope) : undefined;

export function issueSprint(issue: Pick<Issue, "sprintIds">, catalog: readonly Sprint[] | undefined) {
  return catalog?.find((sprint) => sprint.state !== "closed" && issue.sprintIds?.includes(sprint.id));
}

export function boardEstimate(issue: Issue, board: Board): number | undefined {
  return board.estimation ? issue.estimatesByField?.[board.estimation.fieldId] : undefined;
}

/** Backlog planning has one ranked section per future sprint and one for unplanned work. The same preferences give the same
 *  object back, so `boardView`'s cache (and every store selector reading it) holds across renders. */
const planning = new WeakMap<Preferences, Preferences>();
export function sprintPreferences(board: Board, prefs: Preferences): Preferences {
  if (!board.sprints || prefs.scope !== "backlog") return prefs;
  let planned = planning.get(prefs);
  if (!planned) {
    planned = {
      ...prefs,
      display: { ...prefs.display, layout: "list", columns: "sprint", rows: "none", ordering: "manual",
        descending: false, completedRecency: false, emptyGroups: true, nested: "none" },
    };
    planning.set(prefs, planned);
  }
  return planned;
}
/** Group ids per column grouping: the hidden or collapsed groups of each grouping (Linear's `hiddenColumns`), or its
 *  group order (Linear's `columnOrderBoard`). */
export type GroupIds = Record<string, string[]>;
export type Preferences = {
  display: Display;
  filters: FilterGroup;
  scope: Scope;
  hidden: GroupIds;
  collapsed: GroupIds;
  /** The parents whose sub-issues a list keeps closed, by key: a local display preference, never written to Jira. */
  closedParents: string[];
  /** The Group ordering panel's order per grouping: a local display preference, never written to Jira. */
  order: GroupIds;
};
export const GROUPINGS: [Grouping, string][] = [
  ["none", "No grouping"],
  ["status", "Status"],
  ["category", "Status type"],
  ["assignee", "Assignee"],
  ["project", "Epic"],
  ["priority", "Priority"],
  ["label", "Label"],
  ["parent", "Parent issue"],
  ["type", "Issue type"],
  ["milestone", "Milestone"],
  ["sprint", "Sprint"],
];
export const ORDERINGS: [Ordering, string][] = [
  ["manual", "Manual"],
  ["title", "Title"],
  ["status", "Status"],
  ["priority", "Priority"],
  ["assignee", "Assignee"],
  ["updated", "Updated"],
  ["created", "Created"],
  ["due", "Due date"],
  ["links", "Link count"],
  ["statusAge", "Time in status"],
];
export const PROPERTIES: [Property, string][] = [
  ["id", "ID"],
  ["status", "Status"],
  ["assignee", "Assignee"],
  // Linear's Display properties list Creator right after Assignee (live).
  ["creator", "Creator"],
  ["priority", "Priority"],
  ["project", "Epic"],
  ["due", "Due date"],
  ["labels", "Labels"],
  ["links", "Links"],
  ["created", "Created"],
  ["updated", "Updated"],
  ["type", "Issue type"],
];
export const FIELDS: [Field, string][] = [
  ["status", "Status"],
  ["assignee", "Assignee"],
  ["creator", "Creator"],
  ["priority", "Priority"],
  ["labels", "Labels"],
  ["relations", "Relations"],
  ["created", "Created date"],
  ["updated", "Updated date"],
  ["due", "Due date"],
  ["resolved", "Completed date"],
  ["project", "Epic"],
  ["content", "Content"],
  ["links", "Links"],
  ["type", "Issue type"],
  ["parent", "Parent issue"],
];
PROPERTIES.push(
  ["milestone", "Milestone"],
  ["sprint", "Sprint"],
  ["statusAge", "Time in status"],
  ["pullRequests", "Pull requests"],
);
FIELDS.push(
  ["milestone", "Milestone"],
  ["sprint", "Sprint"],
  ["watchers", "Subscribers"],
  ["started", "Started date"],
  ["statusAge", "Time in current status"],
  ["pullRequests", "Pull requests"],
);
ORDERINGS.push(["estimate", "Estimate"]);
FIELDS.push(["estimate", "Estimate"]);
// Linear's Project properties (`gZt`), read off the issue's epic: its status, priority, labels and assignee as lead.
FIELDS.push(
  ["projectStatus", "Epic status"],
  ["projectPriority", "Epic priority"],
  ["projectLabels", "Epic labels"],
  ["projectLead", "Epic lead"],
);
/** One label per id across every menu: pick rows from a shared table (ORDERINGS, PROPERTIES) instead of retyping labels. */
export function pickLabels<T extends string, K extends T>(
  table: readonly (readonly [T, string])[],
  ids: readonly K[],
): [K, string][] {
  return ids.map((id) => {
    const row = table.find(([key]) => key === id);
    if (!row) throw new Error(`No label for ${id}`);
    return [id, row[1]];
  });
}
export const OPERATORS: [Operator, string][] = [
  ["is", "is"],
  ["isNot", "is not"],
  ["contains", "contains"],
  ["notContains", "does not contain"],
  ["before", "before"],
  ["after", "after"],
  ["within", "in the last days"],
  ["next", "in the next days"],
  ["empty", "is empty"],
  ["notEmpty", "is not empty"],
];
export const isDate = (field: Field) =>
  ["created", "updated", "due", "resolved", "started"].includes(field);
OPERATORS.push(["gt", "greater than"], ["lt", "less than"], ["isAll", "include all of"], ["notAll", "exclude if all"]);
/** Whether any of a board's issues (every board's, with no `board`) carries an estimate. Linear offers its estimate options
 * only where estimation is on (`team.estimationEnabled`); a Jira board says so only through its issues: a Kanban board has
 * no story points. Kept per issue map, so a selector reading it on every store change scans each map once. */
const estimated = new WeakMap<ReadonlyMap<string, Issue>, Map<number | undefined, boolean>>();
export function hasEstimates(issues: ReadonlyMap<string, Issue>, board?: number): boolean {
  let known = estimated.get(issues);
  if (!known) estimated.set(issues, (known = new Map()));
  let found = known.get(board);
  if (found === undefined) {
    found = false;
    for (const i of issues.values()) if (i.estimate !== undefined && (board === undefined || onBoard(i, board))) { found = true; break; }
    known.set(board, found);
  }
  return found;
}
export const isNumeric = (field: Field) =>
  field === "statusAge" || field === "pullRequests" || field === "estimate";
/** Linear's `collection` fields (FilterBlockHelper): an issue has several values, so a rule asks for any or all of them. */
const isCollection = (field: Field) =>
  field === "labels" || field === "watchers" || field === "projectLabels";
/** Linear's operators per kind: choices are/aren't one of a list, text contains, dates and numbers compare. Status and type are never empty.
 *  `count` is how many values the rule has: collections offer their all-of operators only for several (pass Infinity for every operator). */
export const operatorsFor = (field: Field, count = 1): [Operator, string][] => {
  const ops: Operator[] = isNumeric(field)
    ? [
        "is",
        "isNot",
        "gt",
        "lt",
        ...(field === "statusAge" ? [] : (["empty", "notEmpty"] as const)),
      ]
    : isDate(field)
      ? ["is", "isNot", "before", "after", "within", "next", "empty", "notEmpty"]
      : field === "content"
        ? ["contains", "notContains"]
        : field === "links"
          ? ["contains", "notContains", "empty", "notEmpty"]
          : isCollection(field) && count > 1
            ? ["isAll", "is", "isNot", "notAll", "empty", "notEmpty"]
            : [
                "is",
                "isNot",
                // Jira always sets a status and an issue type.
                ...(field === "status" || field === "type" ? [] : (["empty", "notEmpty"] as const)),
              ];
  // Linear lists a collection's several-value operators in its own order; every other list keeps OPERATORS' order.
  const ordered = ops.includes("isAll") ? ops : OPERATORS.map(([op]) => op).filter((op) => ops.includes(op));
  return ordered.map((op) => [op, operatorLabel(field, op, count)]);
};
/** Linear's operator wording (FilterBlockHelper `J`), by field kind and value count: "is any of" for several values; a collection
 *  "include"s ("Labels include ui") and with several values reads "include any of", "include all of", "exclude if any of" or "exclude if all". */
export function operatorLabel(field: Field, op: Operator, count: number) {
  const many = count > 1;
  const plain = OPERATORS.find(([o]) => o === op)?.[1] ?? op;
  if (isNumeric(field) || isDate(field) || field === "content" || field === "links") return plain;
  if (isCollection(field))
    return op === "is"
      ? many ? "include any of" : "include"
      : op === "isAll"
        ? many ? "include all of" : "include"
        : op === "isNot"
          ? many ? "exclude if any of" : "do not include"
          : plain;
  return op === "is" && many ? "is any of" : plain;
}
/** A value filter's two operators everywhere but issue views (inbox, search): Linear's `equalValue` compare options
 *  (FilterBlockHelper `J`): "is", "is any of" for several values, and "is not". */
export type EqualOperator = "is" | "isNot";
export const equalOperators = (count: number): [EqualOperator, string][] => [
  ["is", count > 1 ? "is any of" : "is"],
  ["isNot", "is not"],
];
/** Display settings equal, ignoring the order properties were toggled in. */
export const sameDisplay = (a: Display, b: Display) =>
  JSON.stringify({ ...a, properties: [...a.properties].sort() }) ===
  JSON.stringify({ ...b, properties: [...b.properties].sort() });
/** What "Save my default" stores and Reset restores: display options plus hidden groups and group order (Linear keeps all
 *  three in the same view preferences; collapsed groups stay per user). */
export type DisplayDefault = Pick<Preferences, "display" | "hidden" | "order">;
export const defaultDisplayBaseline = (): DisplayDefault => ({
  display: defaultDisplay(),
  hidden: {},
  order: {},
});
/** Accepts both current `{ display, hidden, order }` defaults and legacy `Display`-only records. */
export function parseDisplayDefault(raw: unknown): DisplayDefault {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const parsed = "display" in record ? parsePreferences(record) : parsePreferences({ display: record });
    return { display: parsed.display, hidden: parsed.hidden, order: parsed.order };
  }
  return defaultDisplayBaseline();
}
const asDisplayDefault = (baseline: Display | DisplayDefault): DisplayDefault =>
  "display" in baseline ? baseline : { display: baseline, hidden: {}, order: {} };
const sameSet = (a: string[] = [], b: string[] = []) => {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
};
const sameList = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((v, i) => v === b[i]);
/**
 * Linear's `hasUserChanges` (`userPreferencesHaveNoEffect`): whether anything Reset clears differs from `baseline`, so the
 * toolbar's dot and the Reset footer show. That is the display against `baseline.display`, plus the current grouping's
 * hidden groups (`hiddenColumns`/`hiddenGroupsList`) and group order (`columnOrderBoard`/`columnOrderList`), which Linear
 * keeps among the same view preferences. Collapsed groups are not view preferences (Linear keeps them per user).
 */
export const hasDisplayChanges = (
  prefs: Pick<Preferences, "display" | "hidden" | "order">,
  baseline: Display | DisplayDefault,
) => {
  const base = asDisplayDefault(baseline);
  const by = prefs.display.columns;
  return (
    !sameDisplay(prefs.display, base.display) ||
    !sameSet(prefs.hidden[by], base.hidden[by]) ||
    !sameList(prefs.order[by], base.order[by])
  );
};
/** Linear's `disregardSettings` → `clearPreferencesOrDelete`: `preferences = {}`, every user preference at once. The display,
 *  hidden groups, and group order return to `baseline`; collapsed groups stay. */
export const resetDisplayPreferences = (baseline: Display | DisplayDefault): DisplayDefault => {
  const base = asDisplayDefault(baseline);
  return {
    display: structuredClone(base.display),
    hidden: structuredClone(base.hidden),
    order: structuredClone(base.order),
  };
};
export const newId = () => crypto.randomUUID();
export const defaultDisplay = (): Display => ({
  layout: "board",
  columns: "status",
  rows: "none",
  ordering: "manual",
  descending: false,
  completedRecency: false,
  completedIssues: "all",
  subIssues: true,
  emptyGroups: false,
  nested: "matching",
  // The user's default columns, in order (2026-12-11): ID, Type, Status, Assignee, Priority, Labels, Epic, Due date, Sprint,
  // Created. Jira's Issue type stays, right after ID. Sprint is Linear's Cycle, shown only on a board that has sprints.
  properties: ["id", "type", "status", "assignee", "priority", "labels", "project", "due", "sprint", "created"],
  openIn: "side",
});

export const defaultPreferences = (): Preferences => ({
  display: defaultDisplay(),
  filters: { id: "root", join: "and", children: [] },
  scope: "all",
  hidden: {},
  collapsed: {},
  closedParents: [],
  order: {},
});

/** Linear's toggle-all (Collapse all / Expand all, ⌥-click on a group's chevron, ⌥T: `toggleCollapsedItemKey(key, true)`, the
 *  TOGGLE_ITEMS `toggleAllGroups` case of startup-root `Bit`): every group takes the opposite of `ref`'s current state, whatever
 *  state the other groups are in. Returns the grouping's new collapsed ids. */
export function collapseAllFrom(collapsed: readonly string[], groups: readonly string[], ref: string): string[] {
  return collapsed.includes(ref)
    ? collapsed.filter((id) => !groups.includes(id))
    : [...new Set([...collapsed, ...groups])];
}

/** Stored hidden or collapsed groups: unknown groupings and non-string ids drop; anything else reads as none. */
export const parseGroupIds = (saved: unknown): GroupIds =>
  saved && typeof saved === "object" && !Array.isArray(saved)
    ? Object.fromEntries(
        Object.entries(saved)
          .filter((e): e is [string, unknown[]] => GROUPINGS.some(([id]) => id === e[0]) && Array.isArray(e[1]))
          .map(([g, v]) => [g, v.filter((id): id is string => typeof id === "string")]),
      )
    : {};

/** Treat saved settings as versioned input. Invalid or stale values fall back independently. */
export function parsePreferences(value: unknown): Preferences {
  const base = defaultPreferences();
  if (!value || typeof value !== "object") return base;
  if ("scope" in value && isScope(value.scope)) base.scope = value.scope;
  base.hidden = parseGroupIds((value as Preferences).hidden);
  base.collapsed = parseGroupIds((value as Preferences).collapsed);
  base.order = parseGroupIds((value as Preferences).order);
  const closed: unknown = (value as Preferences).closedParents;
  if (Array.isArray(closed)) base.closedParents = [...new Set(closed.filter((key): key is string => typeof key === "string"))];
  const d = (value as Preferences).display;
  if (d && typeof d === "object") {
    for (const key of [
      "completedRecency",
      "subIssues",
      "emptyGroups",
      "descending",
    ] as const)
      if (typeof d[key] === "boolean") base.display[key] = d[key];
    for (const key of ["columns", "rows"] as const)
      if (GROUPINGS.some(([v]) => v === d[key])) base.display[key] = d[key];
    if (["all", "day", "week", "twoWeeks", "month", "none"].includes(d.completedIssues)) base.display.completedIssues = d.completedIssues;
    if (ORDERINGS.some(([v]) => v === d.ordering)) base.display.ordering = d.ordering;
    if (["board", "list"].includes(d.layout)) base.display.layout = d.layout;
    if (["side", "page"].includes(d.openIn)) base.display.openIn = d.openIn;
    if (["matching", "all", "none"].includes(d.nested)) base.display.nested = d.nested;
    if (Array.isArray(d.properties))
      base.display.properties = [
        ...new Set(d.properties.filter((p) => PROPERTIES.some(([v]) => v === p))),
      ];
  }
  const parseGroup = (v: any, depth = 0): FilterGroup => ({
    id: typeof v?.id === "string" ? v.id : newId(),
    // An emptied "Match any" would silently OR the next plain filters.
    join: v?.join === "or" && v.children?.length ? "or" : "and",
    children:
      depth > 5 || !Array.isArray(v?.children)
        ? []
        : v.children.slice(0, 50).flatMap((c: any): (Rule | FilterGroup)[] => {
            if (c && Array.isArray(c.children)) return [parseGroup(c, depth + 1)];
            if (
              !c ||
              !FIELDS.some(([f]) => f === c.field) ||
              !operatorsFor(c.field).some(([op]) => op === c.op) ||
              !Array.isArray(c.values)
            )
              return [];
            return [
              {
                id: typeof c.id === "string" ? c.id : newId(),
                field: c.field,
                op: c.op,
                values: c.values.filter((v: any) => typeof v === "string"),
              },
            ];
          }),
  });
  base.filters = parseGroup((value as Preferences).filters);
  return base;
}

/** The issue's epic (its project), from `issues`. */
const epicIn = (i: Issue, issues: Issue[]) => {
  const lookup = lookupIn(issues),
    key = epicOf(i, lookup);
  return key ? lookup(key) : undefined;
};
const parents = new WeakMap<readonly Issue[], Set<string>>();
/** The keys some issue in `issues` names as its parent, built once per list: a Relations pass asks it for every issue, where a
 *  scan per issue made the pass quadratic. */
export function parentKeys(issues: readonly Issue[]): Set<string> {
  let keys = parents.get(issues);
  if (!keys) {
    keys = new Set();
    for (const x of issues) if (x.parent) keys.add(x.parent);
    parents.set(issues, keys);
  }
  return keys;
}
export function valuesFor(i: Issue, field: Field, issues: Issue[]): string[] {
  switch (field) {
    case "status":
      return [i.status];
    case "assignee":
      return i.assignee ? [i.assignee.id] : [];
    case "creator":
      return i.creator ? [i.creator.id] : [];
    case "labels":
      return i.labels;
    case "project": {
      const epic = epicOf(i, lookupIn(issues));
      return epic ? [epic] : [];
    }
    case "type":
      return i.type ? [i.type] : [];
    case "priority":
      return i.priority ? [i.priority] : [];
    case "parent": {
      const parent = parentOf(i, lookupIn(issues));
      return parent ? [parent] : [];
    }
    case "relations":
      // Parent and sub-issue mean parent issues only: an epic's issues are its project's (shared/epics.ts parentOf).
      return [
        ...(parentOf(i, lookupIn(issues)) ? ["child"] : []),
        ...(hierarchyLevel(i) < 1 && parentKeys(issues).has(i.key) ? ["parent"] : []),
        ...(i.relations?.length ? ["related"] : []),
        ...(i.relations ?? []).map((r) => r.kind),
      ];
    case "content":
      return [`${i.key} ${i.summary} ${issueDescription(i)}`];
    case "links": // description links, Jira web links, and link resources
      return [
        ...new Set([
          ...(i.links ?? []),
          ...(i.resources ?? []).flatMap((r) => (r.kind === "link" && r.url ? [r.url] : [])),
        ]),
      ];
    case "created":
      return i.created ? [i.created] : [];
    case "updated":
      return [i.updated];
    case "resolved":
      return i.resolved ? [i.resolved] : [];
    case "due":
      return i.due ? [i.due] : [];
    case "milestone":
      return i.milestones?.map((v) => v.id) ?? [];
    case "sprint":
      return i.sprintIds?.map(String) ?? [];
    case "watchers":
      return i.watchers?.map((u) => u.id) ?? [];
    case "started":
      return i.started ? [i.started] : [];
    case "statusAge":
      return i.statusSince ? [i.statusSince] : [];
    case "pullRequests": // "is empty": no pull requests
      return i.prCount ? [String(i.prCount)] : [];
    case "estimate":
      return i.estimate === undefined ? [] : [String(i.estimate)];
    case "projectStatus": {
      const status = epicIn(i, issues)?.status;
      return status ? [status] : [];
    }
    case "projectPriority": {
      const priority = epicIn(i, issues)?.priority;
      return priority ? [priority] : [];
    }
    case "projectLabels":
      return epicIn(i, issues)?.labels ?? [];
    case "projectLead": {
      const lead = epicIn(i, issues)?.assignee;
      return lead ? [lead.id] : [];
    }
  }
}

export function matchesRule(
  i: Issue,
  r: Rule,
  issues: Issue[],
  me: string,
  now = Date.now(),
): boolean {
  if (r.field === "watchers" && !i.watchersComplete) return false;
  const actual = valuesFor(i, r.field, issues);
  if (r.op === "empty") return !actual.length;
  if (r.op === "notEmpty") return !!actual.length;
  if (!r.values.length) return true; // unfinished rule in the editor
  const values = r.values.map((v) => (v === "$me" ? me : v));
  if (isNumeric(r.field)) {
    const actualNumber =
      r.field === "statusAge"
        ? i.statusSince
          ? (now - Date.parse(i.statusSince)) / 864e5
          : NaN
        : r.field === "estimate"
          ? (i.estimate ?? NaN)
          : // Jira leaves the Development field off an issue with no pull requests: that is 0, as "is empty" already reads it.
            (i.prCount ?? 0);
    const wanted = Number(values[0]);
    if (!Number.isFinite(actualNumber) || !Number.isFinite(wanted) || wanted < 0) return false;
    return r.op === "gt"
      ? actualNumber > wanted
      : r.op === "lt"
        ? actualNumber < wanted
        : r.op === "isNot"
          ? actualNumber !== wanted
          : actualNumber === wanted;
  }
  if (isDate(r.field) || r.field === "started") {
    // A date-only value (due) is that local day, as the wanted day is; UTC would shift it a day west of Greenwich.
    const raw = actual[0] ?? "",
      date = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00` : raw);
    if (!Number.isFinite(date)) return r.op === "isNot";
    const day = (t: number) => new Date(t).toLocaleDateString("en-CA");
    if (r.op === "within" || r.op === "next") {
      const n = Number(values[0]);
      if (!Number.isFinite(n) || n < 0) return false;
      return r.op === "within"
        ? date <= now && date >= now - n * 864e5
        : date >= now && date <= now + n * 864e5;
    }
    // "P0D" is today, kept relative like Linear's `dueDate lt P0D` so a saved Overdue filter stays overdue.
    const wanted = values[0] === "P0D" ? new Date(now).setHours(0, 0, 0, 0) : Date.parse(`${values[0]}T00:00:00`);
    if (!Number.isFinite(wanted)) return false;
    if (r.op === "before") return date < wanted;
    if (r.op === "after") return date >= wanted + 864e5;
    const same = day(date) === day(wanted);
    return r.op === "isNot" ? !same : same;
  }
  const has = (v: string) =>
    v === "$none"
      ? !actual.length
      : actual.some((a) =>
          ["contains", "notContains"].includes(r.op)
            ? a.toLowerCase().includes(v.toLowerCase())
            : a === v,
        );
  if (r.op === "isAll" || r.op === "notAll") return values.every(has) === (r.op === "isAll");
  const hit = values.some(has);
  return ["isNot", "notContains"].includes(r.op) ? !hit : hit;
}

/**
 * How many of `issues` match `{ field, op: "is", values: [value] }` for every value at once: what `matchesRule` gives value by
 * value, in one pass over the issues instead of one per value (a picker counting 1,000 labels over 1,000 issues made a million
 * rule checks per open). "$none" counts issues with no value and "$me" those holding `me`. Dates and numbers compare rather than
 * match, so those fields count value by value.
 */
export function valueCounts(
  issues: readonly Issue[],
  field: Field,
  universe: Issue[],
  me: string,
  now = Date.now(),
): (value: string) => number {
  if (isNumeric(field) || isDate(field))
    return (value) =>
      issues.filter((i) => matchesRule(i, { id: "count", field, op: "is", values: [value] }, universe, me, now)).length;
  const counts = new Map<string, number>();
  let none = 0;
  for (const i of issues) {
    // matchesRule: an issue whose watchers aren't all loaded matches no watchers rule, "$none" included.
    if (field === "watchers" && !i.watchersComplete) continue;
    const actual = valuesFor(i, field, universe);
    if (!actual.length) none++;
    for (const value of new Set(actual)) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return (value) => (value === "$none" ? none : (counts.get(value === "$me" ? me : value) ?? 0));
}

/** Cached O(1) status/column lookup per immutable `Board` object. */
type BoardIndex = {
  colByStatus: Map<string, Board["columns"][number]>;
  colIndexByStatus: Map<string, number>;
  categoryByStatus: Map<string, string>;
  backlogStatuses: Set<string>;
  doneStatuses: Set<string>;
};
const boardIndexes = new WeakMap<Board, BoardIndex>();
function boardIndex(board: Board): BoardIndex {
  const cached = boardIndexes.get(board);
  if (cached) return cached;
  const colByStatus = new Map<string, Board["columns"][number]>();
  const colIndexByStatus = new Map<string, number>();
  const categoryByStatus = new Map<string, string>();
  const backlogStatuses = new Set<string>();
  const doneStatuses = new Set<string>();
  for (let idx = 0; idx < board.columns.length; idx++) {
    const c = board.columns[idx]!;
    const colBacklog = /backlog/i.test(c.name);
    for (const s of c.statuses) {
      if (!colByStatus.has(s.id)) {
        colByStatus.set(s.id, c);
        colIndexByStatus.set(s.id, idx);
        categoryByStatus.set(s.id, s.category);
      }
      if (colBacklog || /backlog/i.test(s.name)) backlogStatuses.add(s.id);
      if (s.category === "done") doneStatuses.add(s.id);
    }
  }
  const index: BoardIndex = { colByStatus, colIndexByStatus, categoryByStatus, backlogStatuses, doneStatuses };
  boardIndexes.set(board, index);
  return index;
}

const isActiveFilterNode = (c: Rule | FilterGroup): boolean =>
  "children" in c
    ? c.children.some(isActiveFilterNode)
    : c.op === "empty" || c.op === "notEmpty" || c.values.length > 0;

export function matchesFilters(
  i: Issue,
  group: FilterGroup,
  issues: Issue[],
  me: string,
  now = Date.now(),
): boolean {
  const children = group.children.filter(isActiveFilterNode);
  if (!children.length) return true;
  const match = (c: Rule | FilterGroup): boolean =>
    "children" in c ? matchesFilters(i, c, issues, me, now) : matchesRule(i, c, issues, me, now);
  return group.join === "or" ? children.some(match) : children.every(match);
}

export const hasContentFilter = (group: FilterGroup): boolean =>
  group.children.some((rule) => "children" in rule ? hasContentFilter(rule) : rule.field === "content" && rule.values.length > 0);

export type Bucket = {
  id: string;
  name: string;
  status?: { name: string; category: string };
  issues: Issue[];
  statusIds?: string[];
};
function groupValues(
  i: Issue,
  by: Grouping,
  board: Board,
  lookup: IssueLookup,
): { id: string; name: string }[] {
  switch (by) {
    case "none":
      return [{ id: "all", name: "All issues" }];
    case "status": {
      const c = boardIndex(board).colByStatus.get(i.status);
      return [{ id: c?.name ?? "Other", name: c?.name ?? "Other" }];
    }
    case "category": {
      const key = statusById(board, i.status)?.category ?? "new";
      return [
        {
          id: key,
          name:
            (
              { new: "Unstarted", indeterminate: "Started", done: "Completed" } as Record<
                string,
                string
              >
            )[key] ?? key,
        },
      ];
    }
    case "assignee":
      return [{ id: i.assignee?.id ?? "$none", name: i.assignee?.name ?? "No assignee" }];
    case "project": {
      const epic = epicOf(i, lookup);
      return [epic ? { id: epic, name: epicName(epic, lookup) } : { id: "$none", name: "No epic" }];
    }
    case "priority":
      return [{ id: i.priority ?? "$none", name: priorityLabel(i.priority ?? "No priority") }];
    case "type":
      return [{ id: i.type ?? "$none", name: i.type ?? "No type" }];
    case "parent": {
      const parent = parentOf(i, lookup);
      return [{ id: parent ?? "$none", name: parent ?? "No parent" }];
    }
    case "label":
      return i.labels.length
        ? i.labels.map((l) => ({ id: l, name: l }))
        : [{ id: "$none", name: "No labels" }];
    case "sprint": {
      const sprint = issueSprint(i, board.sprints) ?? board.sprints?.findLast(({ id }) => i.sprintIds?.includes(id));
      return [sprint ? { id: String(sprint.id), name: sprint.name } : { id: "$none", name: "No sprint" }];
    }
    case "milestone":
      return i.milestones?.length
        ? i.milestones.map((m) => ({ id: m.id, name: m.name }))
        : [{ id: "$none", name: "No milestone" }];
  }
}

/** A parent shows as "KEY Title" when its issue is known, like Linear. */
export const parentName = (key: string, issues: readonly Issue[] | IssueLookup) => {
  // A key lookup (one index per list), not a scan of every issue for every parent.
  const summary = (typeof issues === "function" ? issues : lookupIn(issues))(key)?.summary;
  return summary ? `${key} ${summary}` : key;
};

/** `order` is the Group ordering panel's stored order for this grouping (see orderGroups). `lookup` finds an issue's epic
 *  for the Project grouping, from the universe unless the caller holds more (a lane's issues don't hold their epics). */
/** Whether some issue's status is in none of the board's columns, cached per board partition (which never changes once
 *  handed out). */
const unknownStatus = new WeakMap<readonly Issue[], WeakMap<Board, boolean>>();
function hasUnknownStatus(universe: readonly Issue[], board: Board, known: ReadonlyMap<string, unknown>): boolean {
  const cacheable = isBoardBucket(universe, board.id);
  let byBoard = cacheable ? unknownStatus.get(universe) : undefined;
  const cached = byBoard?.get(board);
  if (cached !== undefined) return cached;
  let found = false;
  for (let n = 0; n < universe.length; n++)
    if (!known.has(universe[n]!.status)) {
      found = true;
      break;
    }
  if (!cacheable) return found;
  if (!byBoard) unknownStatus.set(universe, (byBoard = new WeakMap()));
  byBoard.set(board, found);
  return found;
}

export function buckets(
  items: Issue[],
  by: Grouping,
  board: Board,
  universe = items,
  order: readonly string[] = [],
  lookup?: IssueLookup,
): Bucket[] {
  if (by === "none") return [{ id: "all", name: "All issues", issues: items }];
  if (by === "status") {
    const map = new Map<string, Bucket>();
    const byStatusId = new Map<string, Bucket>();
    for (const c of board.columns) {
      const b: Bucket = {
        id: c.name,
        name: c.name,
        status: { name: c.name, category: c.statuses[0]?.category ?? "new" },
        statusIds: c.statuses.map((s) => s.id),
        issues: [],
      };
      map.set(c.name, b);
      for (const s of c.statuses) if (!byStatusId.has(s.id)) byStatusId.set(s.id, b);
    }
    let other: Bucket | undefined;
    if (hasUnknownStatus(universe, board, byStatusId)) {
      other = { id: "Other", name: "Other", issues: [] };
      map.set("Other", other);
    }
    for (const i of items) {
      const bucket = byStatusId.get(i.status) ?? other;
      bucket?.issues.push(i);
    }
    return orderGroups([...map.values()], order);
  }
  const resolvedLookup = lookup ?? (by === "project" || by === "parent" ? lookupIn(universe) : () => undefined);
  const map = new Map<string, Bucket>();
  for (const i of universe)
    for (const v of groupValues(i, by, board, resolvedLookup))
      if (!map.has(v.id)) map.set(v.id, { ...v, issues: [] });
  for (const i of items)
    for (const v of groupValues(i, by, board, resolvedLookup)) map.get(v.id)?.issues.push(i);
  if (by === "parent")
    for (const b of map.values()) if (b.id !== "$none") b.name = parentName(b.id, resolvedLookup);
  const result = [...map.values()];
  if (by === "sprint") return orderGroups(result, order);
  if (by === "priority") result.sort((a, b) => priorityRank(a.name) - priorityRank(b.name));
  else if (by !== "category")
    result.sort((a, b) =>
      a.id === "$none" ? 1 : b.id === "$none" ? -1 : compareText(a.name, b.name),
    );
  return orderGroups(result, order);
}

/** Linear's `Tat`: groups with a fixed natural order (priority, like its dates and cycles) cannot be custom-ordered, so
 *  Linear shows no Group ordering for them. No grouping has no groups to order. */
export const canOrderGroups = (by: Grouping) => by !== "none" && by !== "priority" && by !== "sprint";

/**
 * Linear's `Nat`: the groups the stored order names take the slots those groups hold in the default order, in the stored
 * order; every other group (one created since) keeps its default slot. Stored ids with no group are skipped.
 */
export function orderGroups<T extends { id: string }>(groups: T[], stored: readonly string[]): T[] {
  const named = new Map(groups.map((g) => [g.id, g]));
  const picked = [...new Set(stored)].flatMap((id) => named.get(id) ?? []);
  if (!picked.length) return groups;
  const moved = new Set(picked);
  let next = 0;
  return groups.map((g) => (moved.has(g) ? picked[next++]! : g));
}

/** The order after dragging `id` onto `target`'s slot in `ids` (every group, in shown order): it lands before the target
 *  when moving up and after it when moving down, as a sortable list's drop does. */
export function moveGroup(ids: readonly string[], id: string, target: string): string[] {
  const from = ids.indexOf(id),
    to = ids.indexOf(target);
  if (from < 0 || to < 0 || from === to) return [...ids];
  const out = ids.filter((x) => x !== id);
  out.splice(to, 0, id);
  return out;
}

/** What to store for a new order: every current group in it, then the stored ids of groups not on the board now (another
 *  tab's columns, a label nobody uses yet), so they keep their place once they are back (Linear's `Hat`). */
export const storedGroupOrder = (order: readonly string[], stored: readonly string[]): string[] => [
  ...order,
  ...stored.filter((id) => !order.includes(id)),
];

/** A board's groups split for display: hidden are those the user hid, and empty ones unless Show empty groups is on. */
export function groupVisibility(columns: Bucket[], prefs: Preferences) {
  const hiddenIds = prefs.hidden[prefs.display.columns] ?? [];
  const isHidden = (c: Bucket) => hiddenIds.includes(c.id) || (!prefs.display.emptyGroups && !c.issues.length);
  return { hiddenIds, show: columns.filter((c) => !isHidden(c)), hidden: columns.filter(isHidden) };
}

/** The groups a board or list draws. While the zero state shows (a page's own empty state, "No issues matching the
 * filters", a saved view's "No matching issues"), Linear's IssueList draws only its empty placeholder (IssueList `df`: no
 * visible row and none hidden), so no empty group, Hidden groups strip or Hidden columns list (BJ-331). A page with no
 * issue at all draws its empty state in their place too, My issues included (BJ-336). The Group ordering panel still
 * takes groupVisibility's split. */
export function drawnGroups<T extends { show: Bucket[]; hidden: Bucket[] }>(groups: T, zeroState: boolean): T {
  return zeroState ? { ...groups, show: [], hidden: [] } : groups;
}

/** A rank that sorts (by code unit) after `a` and before `b`; no `b` means "at the end". */
// ponytail: ranks grow a character when dropped repeatedly into the same gap; rebalance if that ever matters.
export function rankBetween(a = "", b?: string): string {
  let out = "";
  for (let i = 0; ; i++) {
    const lo = i < a.length ? a.charCodeAt(i) : 31,
      hi = b === undefined || i >= b.length ? 127 : b.charCodeAt(i);
    const mid = (lo + hi) >> 1;
    if (mid > lo && mid > 32) return out + String.fromCharCode(mid); // never end on " ", or nothing could go before it
    const c = Math.max(lo, 32);
    out += String.fromCharCode(c);
    if (c < hi) b = undefined;
  }
}

/** `mine` keeps my assigned issues; on the personal page, the open person's tab instead (people.ts). */
export function selectIssues(
  all: Issue[],
  board: Board,
  prefs: Preferences,
  mine: boolean | ((i: Issue) => boolean),
  query: string,
  me: string,
  now = Date.now(),
  acrossBoards = false,
  lookup?: IssueLookup,
  filterContext: Issue[] = all,
): Issue[] {
  return boardIssues(all, board, prefs, mine, query, me, now, acrossBoards, lookup, filterContext).visible;
}

/** One pass over the issues for a board: `visible`, the issues it lists in display order, and `eligible`, every issue its
 *  filters, scope and search keep before the display options (Show sub-issues, Completed issues) narrow them, unordered. */
export function boardIssues(
  all: Issue[],
  board: Board,
  prefs: Preferences,
  mine: boolean | ((i: Issue) => boolean),
  query: string,
  me: string,
  now = Date.now(),
  acrossBoards = false,
  lookup?: IssueLookup,
  filterContext: Issue[] = all,
): { visible: Issue[]; eligible: Issue[] } {
  const eligible = matchingIssues(all, board, prefs, mine, query, me, now, acrossBoards, filterContext);
  const d = prefs.display;
  const shown =
    d.subIssues && d.completedIssues === "all"
      ? eligible.slice()
      : eligible.filter(displayedBy(all, board, d, now, lookup));
  return { visible: sortIssues(shown, board, d), eligible };
}

/** Whether the display options list an issue: "Show sub-issues" hides parent issues' children only (an issue in an epic is
 *  in a project, not a sub-issue), and Completed issues keeps Done ones by how recently they closed. */
function displayedBy(all: Issue[], board: Board, d: Display, now: number, providedLookup?: IssueLookup) {
  const lookup = d.subIssues ? undefined : (providedLookup ?? lookupIn(all));
  const { doneStatuses } = boardIndex(board);
  const cutoff =
    d.completedIssues === "all" || d.completedIssues === "none"
      ? 0
      : now - ({ day: 1, week: 7, twoWeeks: 14, month: 30 }[d.completedIssues] ?? 0) * 86400000;
  return (i: Issue) =>
    (d.subIssues || !parentOf(i, lookup!)) &&
    (!doneStatuses.has(i.status) ||
      d.completedIssues === "all" ||
      (d.completedIssues !== "none" && Date.parse(i.resolved ?? i.statusSince ?? "") >= cutoff));
}

/** The issues a board's filters, scope, search and `mine` keep, in mirror order: the display options aside. */
function matchingIssues(
  all: Issue[],
  board: Board,
  prefs: Preferences,
  mine: boolean | ((i: Issue) => boolean),
  query: string,
  me: string,
  now: number,
  acrossBoards: boolean,
  filterContext: Issue[] = all,
): Issue[] {
  const q = query.trim().toLowerCase();
  const hasFilters = prefs.filters.children.some(isActiveFilterNode);
  const scope = prefs.scope;
  // `all` is already this board's partition: no issue needs asking whether the board holds it.
  const scoped = !acrossBoards && isBoardBucket(all, board.id);
  if (scope === "all" && !hasFilters && !q && !mine) {
    if (scoped) return all.slice();
    if (acrossBoards) return all.filter((i) => i.boards.length > 0);
  }
  const { backlogStatuses, doneStatuses } = boardIndex(board);
  const scrum = board.sprints !== undefined;
  const scopedSprint = sprintForScope(board, scope);
  const sprintDone = scrum && scope === "backlog" ? new Set(board.columns.at(-1)?.statuses.map(({ id }) => id)) : undefined;
  const sprintStates = scrum ? new Map(board.sprints?.map(({ id, state }) => [id, state])) : undefined;
  const mineFn = typeof mine === "function" ? mine : null;
  const out: Issue[] = [];
  for (let idx = 0; idx < all.length; idx++) {
    const i = all[idx]!;
    if (acrossBoards ? i.boards.length === 0 : !scoped && !onBoard(i, board.id)) continue;
    if (isSprintScope(scope)) {
      if (!scopedSprint || !i.sprintIds?.includes(scopedSprint.id)) continue;
    } else if (scope === "sprints") {
      continue;
    } else if (scrum && scope !== "all") {
      const states = i.sprintIds?.map((id) => sprintStates?.get(id)) ?? [];
      if (scope === "active" && !states.includes("active")) continue;
      if (scope === "backlog" && (states.includes("active") || (!states.includes("future") && sprintDone?.has(i.status)))) continue;
    } else if (scope === "backlog") {
      if (!backlogStatuses.has(i.status)) continue;
    } else if (scope === "active") {
      if (backlogStatuses.has(i.status) || doneStatuses.has(i.status)) continue;
    }
    if (mineFn ? !mineFn(i) : mine && i.assignee?.id !== me) continue;
    if (q && !includesIssueField(indexedIssueText(i), q)) continue;
    if (hasFilters && !matchesFilters(i, prefs.filters, filterContext, me, now)) continue;
    out.push(i);
  }
  return out;
}

type Compare = (a: Issue, b: Issue) => number;
const byKey: Compare = (a, b) => compareNatural(a.key, b.key);

/** The display ordering's comparator, chosen once per sort rather than per comparison; ties fall back to the issue key. */
function issueComparator(board: Board, d: Display): Compare {
  const sign = d.descending ? -1 : 1;
  const by =
    (cmp: Compare): Compare =>
    (a, b) =>
      sign * cmp(a, b) || byKey(a, b);
  switch (d.ordering) {
    case "manual": // ranks compare by code unit, like Jira's LexoRank
      return (a, b) => {
        const x = a.rank ?? "",
          y = b.rank ?? "";
        return (x < y ? -sign : x > y ? sign : 0) || byKey(a, b);
      };
    case "updated":
      return (a, b) => sign * compareText(b.updated, a.updated) || byKey(a, b);
    case "created":
      return (a, b) => sign * compareText(b.created ?? "", a.created ?? "") || byKey(a, b);
    case "title":
      return by((a, b) => compareText(a.summary, b.summary));
    case "status": {
      const { colIndexByStatus } = boardIndex(board);
      return by((a, b) => (colIndexByStatus.get(a.status) ?? -1) - (colIndexByStatus.get(b.status) ?? -1));
    }
    case "priority":
      return by((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
    case "assignee":
      return by((a, b) => compareText(a.assignee?.name ?? "~", b.assignee?.name ?? "~"));
    case "links":
      return by((a, b) => (b.links?.length ?? 0) - (a.links?.length ?? 0));
    case "due": {
      const ranked = by((a, b) => compareText(a.due!, b.due!));
      return (a, b) => (!a.due || !b.due ? (a.due ? -1 : b.due ? 1 : byKey(a, b)) : ranked(a, b));
    }
    case "statusAge": {
      const ranked = by((a, b) => compareText(a.statusSince!, b.statusSince!));
      return (a, b) => (!a.statusSince || !b.statusSince ? (a.statusSince ? -1 : b.statusSince ? 1 : 0) : ranked(a, b));
    }
    case "estimate": {
      const ranked = by((a, b) => a.estimate! - b.estimate!);
      return (a, b) =>
        a.estimate === undefined || b.estimate === undefined
          ? a.estimate === undefined
            ? b.estimate === undefined
              ? 0
              : 1
            : -1
          : ranked(a, b);
    }
    default:
      return byKey;
  }
}

/** Sorts `items` in place by the display's ordering, Done issues last-completed first with Completed recency. */
function sortIssues(items: Issue[], board: Board, d: Display): Issue[] {
  items.sort(issueComparator(board, d));
  if (d.completedRecency) {
    const { doneStatuses } = boardIndex(board);
    // Jira workflows that never set a resolution leave `resolved` empty; entering Done is then the completion time.
    const completed = (i: Issue) => i.resolved ?? i.statusSince ?? "";
    // Done issues keep the slots the ordering gave them, refilled newest-completed first; mixing
    // recency into the comparator only for Done pairs made the sort non-transitive (R2-D2).
    const slots: number[] = [];
    for (let n = 0; n < items.length; n++) if (doneStatuses.has(items[n]!.status)) slots.push(n);
    if (slots.length > 1) {
      const done = slots
        .map((n) => items[n]!)
        .sort((a, b) => compareText(completed(b), completed(a)));
      for (let k = 0; k < slots.length; k++) items[slots[k]!] = done[k]!;
    }
  }
  return items;
}

/** Whether a status column can hold issues in this tab: Active never lists Backlog or Done columns, even as hidden. */
export function columnInScope(column: Board["columns"][number] | undefined, scope: Scope): boolean {
  if (!column || (scope !== "active" && scope !== "backlog")) return true;
  const backlog =
    /backlog/i.test(column.name) ||
    (!!column.statuses.length && column.statuses.every((s) => /backlog/i.test(s.name)));
  return scope === "backlog"
    ? backlog
    : !backlog && column.statuses.some((s) => s.category !== "done");
}
export function isBacklog(issue: Pick<Issue, "status">, board: Board): boolean {
  return boardIndex(board).backlogStatuses.has(issue.status);
}

export function updateFilter(
  group: FilterGroup,
  id: string,
  patch: Partial<Rule & FilterGroup> | null,
): FilterGroup {
  if (group.id === id)
    return patch ? { ...group, ...patch } : { ...group, join: "and", children: [] };
  const children = group.children.flatMap((c) =>
    c.id === id
      ? patch
        ? [{ ...c, ...patch } as Rule | FilterGroup]
        : []
      : ["children" in c ? updateFilter(c, id, patch) : c],
  );
  // Removing the last rule also drops "Match any", so later filters don't silently OR.
  return { ...group, children, ...(!patch && !children.length ? { join: "and" as const } : {}) };
}
export const filterCount = (g: FilterGroup): number =>
  g.children.reduce((n, c) => n + ("children" in c ? filterCount(c) : 1), 0);

/** Label groups can repeat a card; issue-page stepping visits each issue once. */
const navCache = new WeakMap<Issue[][], Issue[]>();
export const navigationIssues = (columns: Issue[][]): Issue[] => {
  const cached = navCache.get(columns);
  if (cached) return cached;
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (let c = 0; c < columns.length; c++) {
    const col = columns[c]!;
    for (let i = 0; i < col.length; i++) {
      const issue = col[i]!;
      if (!seen.has(issue.key)) {
        seen.add(issue.key);
        out.push(issue);
      }
    }
  }
  navCache.set(columns, out);
  return out;
};

/** Where `key` sits in the stepper's list, or none when the list can't be stepped: Linear's `jf` (IssueList) hides the whole
 *  position-and-arrows control when the issue isn't in its siblings or there's only one (`if(i<0||r.length<=1)return null`). */
export function listPosition(issues: readonly Issue[], key: string): { index: number; total: number } | undefined {
  const index = issues.findIndex((i) => i.key === key);
  return index < 0 || issues.length <= 1 ? undefined : { index, total: issues.length };
}

/** A board's groups as columns: status columns outside the scope drop out. `universe` is the board's issues. */
export function boardColumns(
  visible: Issue[],
  board: Board,
  prefs: Preferences,
  universe: Issue[],
): Bucket[] {
  const d = prefs.display;
  if (board.sprints && prefs.scope === "backlog") {
    const future = board.sprints.filter(({ state }) => state === "future");
    const byId = new Map(future.map((sprint) => [sprint.id, { id: String(sprint.id), name: sprint.name, issues: [] as Issue[] }]));
    const backlog = { id: "$none", name: "Backlog", issues: [] as Issue[] };
    for (const issue of visible) {
      const section = issue.sprintIds?.map((id) => byId.get(id)).find(Boolean);
      (section ?? backlog).issues.push(issue);
    }
    return [...byId.values(), backlog];
  }
  const groups = buckets(visible, d.columns, board, universe, canOrderGroups(d.columns) ? prefs.order[d.columns] : []);
  if (d.columns !== "status" || board.sprints !== undefined || (prefs.scope !== "active" && prefs.scope !== "backlog"))
    return groups;
  const byName = new Map(board.columns.map((c) => [c.name, c]));
  return groups.filter((c) => columnInScope(byName.get(c.id), prefs.scope));
}

/** A board's cards per swimlane and column (`[lane][column]`): each column's issues that are also in the lane.
 *  With no swimlanes the one lane holds every visible issue, so each cell is its column. */
export function boardCells(columns: Bucket[], lanes: Bucket[]): Issue[][][] {
  return lanes.map((lane) => {
    const inLane = new Set(lane.issues);
    return columns.map((c) => c.issues.filter((i) => inLane.has(i)));
  });
}

/** What the "hidden by filters" feedback compares against: the count without temporary filters, search or the My
 *  issues toggle (a saved view keeps its own filters), and whether any of those temporary narrowings is on. */
export function resultsFeedback(
  all: Issue[],
  board: Board,
  prefs: Preferences,
  view: { board: number; filters: FilterGroup } | null,
  temporary: { overlay: FilterGroup; query: string; mine: boolean },
  /** The personal page's person filter, or false off it. */
  personal: false | ((i: Issue) => boolean),
  me: string,
  now = Date.now(),
  visibleCount?: number,
  lookup?: IssueLookup,
  filterContext: Issue[] = all,
): { baseline: number; temporary: boolean } {
  const filters = view && view.board === board.id ? view.filters : defaultPreferences().filters;
  const baseMine = personal;
  const hasTemporary =
    !!temporary.overlay.children.length || !!temporary.query || (temporary.mine && !baseMine);
  return {
    baseline:
      !hasTemporary && visibleCount !== undefined && !filterCount(prefs.filters) && !filterCount(filters)
        ? visibleCount
        : countIssues(all, board, { ...prefs, filters }, baseMine, "", me, now, !!personal, lookup, filterContext),
    temporary: hasTemporary,
  };
}

/** A view's shown groups bucketed once: a list's non-empty rows per group, or a board's swimlanes and cards per lane and column.
 *  `universe` (the board's issues) names each lane's project. */
export function groupLayout(shown: Bucket[], visible: Issue[], board: Board, d: Display, universe = visible) {
  if (d.layout !== "list" && d.rows === "none") {
    return {
      rows: [{ id: "all", name: "All issues", issues: visible }] as Bucket[],
      cells: [shown.map((c) => c.issues)],
      sections: [] as Bucket[][],
    };
  }
  const lookup = d.rows === "project" || d.rows === "parent" ? lookupIn(universe) : undefined;
  if (d.layout === "list")
    return {
      rows: [] as Bucket[],
      cells: [] as Issue[][][],
      sections: shown.map((c) =>
        buckets(c.issues, d.rows, board, c.issues, [], lookup).filter((r) => r.issues.length),
      ),
    };
  const rows = buckets(visible, d.rows, board, visible, [], lookup);
  return { rows, cells: boardCells(shown, rows), sections: [] as Bucket[][] };
}

/** The on-screen order of a laid-out view, one array per column: a list is one column of its rows (nested sub-issues
 *  included), a board its cards row by row. A list's collapsed groups drop out; a card a label grouping repeats in a column is visited once. */
export function layoutOrder(
  shown: Bucket[],
  layout: ReturnType<typeof groupLayout>,
  prefs: Preferences,
  universe: Issue[],
  board: Board,
  /** A list's rows per shown group and section (listSections), when the caller already built them. */
  listed = listSections(layout, prefs, universe, board),
): Issue[][] {
  const d = prefs.display,
    collapsed = prefs.collapsed[d.columns] ?? [];
  if (d.layout !== "list" && d.rows === "none" && d.columns !== "label" && d.columns !== "milestone") {
    return shown.map((c) => c.issues);
  }
  const order =
    d.layout === "list"
      ? [
          shown.flatMap((c, i) =>
            collapsed.includes(c.id) ? [] : listed[i]!.flatMap((rows) => rows.map((row) => row.issue)),
          ),
        ]
      : shown.map((_, c) => layout.cells.flatMap((lane) => lane[c]!));
  return order.map((c) => [...new Map(c.map((i) => [i.key, i])).values()]);
}

/** A list's rows per shown group and per section within it, nested sub-issues included: what it draws and J/K steps through. */
export function listSections(layout: ReturnType<typeof groupLayout>, prefs: Preferences, universe: Issue[], board: Board) {
  const d = prefs.display;
  const mode = d.subIssues ? d.nested : "none";
  // The universe is in mirror order: sub-issues taken from it take the list's order, as the groups' own issues have. Every section
  // reads the same ones, so they are gathered once.
  const children = mode === "all" ? childrenOf(universe, universe) : undefined;
  if (children) {
    const compare = issueComparator(board, d);
    for (const group of children.values()) group.sort(compare);
  }
  return layout.sections.map((sections) => sections.map((r) => listRows(r.issues, universe, mode, prefs.closedParents, children)));
}

/** The store fields the active board's visible issues depend on. */
export type OrderState = {
  boards: Board[];
  issues: Map<string, Issue>;
  board: number;
  preferences: Record<number, Preferences>;
  /** The open saved view's settings with its temporary filters, or the view editor's draft. */
  effectiveViewPreferences: Preferences | null;
  savedViews: { id: string }[];
  activeViewId: string | null;
  mine: boolean;
  person?: string | null;
  personTab?: PersonTab;
  query: string;
  inbox?: boolean;
  editorDraft?: unknown;
};
const noPreferences = defaultPreferences();
/** The few most recently laid-out views, newest last, so switching back to a recent board reuses its layout. */
const VIEW_CACHE_SIZE = 4;
const recentViews: { inputs: unknown[]; view: BoardView }[] = [];
/** The active board as it is laid out: its effective settings, every group in shown order (hidden ones included), and the
 *  visible groups' issues in on-screen order. Memoised on its inputs, so a store selector can return it. */
type BoardView = { board: Board; prefs: Preferences; columns: Bucket[]; order: Issue[][] };
export function boardView(state: OrderState, me: string): BoardView | undefined {
  const personal = state.mine && !state.activeViewId && !state.editorDraft && !state.inbox;
  const current = state.boards.find((b) => b.id === state.board);
  if (!current) return undefined;
  const board = personal ? myIssuesBoard(state.boards, current) : current;
  const rawPrefs = state.effectiveViewPreferences ?? state.preferences[personal ? 0 : board.id] ?? noPreferences,
    prefs = personal && rawPrefs.scope !== "all" ? { ...rawPrefs, scope: "all" as const } : sprintPreferences(board, rawPrefs),
    mine = state.mine,
    who = personal ? personIssues(state.person ?? me, state.personTab ?? "assigned", me) : mine,
    inputs = [state.issues, board, prefs, mine, state.query, me, state.person, state.personTab];
  const hit = recentViews.findIndex((entry) => entry.inputs.every((x, i) => x === inputs[i]));
  if (hit >= 0) {
    const entry = recentViews[hit]!;
    if (hit !== recentViews.length - 1) recentViews.push(...recentViews.splice(hit, 1));
    return entry.view;
  }
  const universe = personal ? issuesList(state.issues) : issuesForBoard(state.issues, board.id),
    lookup: IssueLookup = (key) => state.issues.get(key),
    filterContext = !personal && filterCount(prefs.filters) > 0 ? issuesList(state.issues) : universe,
    visible = selectIssues(universe, board, prefs, who, state.query, me, Date.now(), personal, lookup, filterContext),
    hidden = prefs.hidden[prefs.display.columns] ?? [],
    columns = boardColumns(visible, board, prefs, universe),
    shown = columns.filter((c) => !hidden.includes(c.id)),
    order = layoutOrder(shown, groupLayout(shown, visible, board, prefs.display, universe), prefs, universe, board);
  const view = { board, prefs, columns, order };
  // A view of older issues can never match again; dropping it keeps an old issues Map from staying alive.
  for (let n = recentViews.length - 1; n >= 0; n--) if (recentViews[n]!.inputs[0] !== state.issues) recentViews.splice(n, 1);
  recentViews.push({ inputs, view });
  if (recentViews.length > VIEW_CACHE_SIZE) recentViews.shift();
  return view;
}
/** The active board's issues in on-screen order, as the board shows them: J/K, ←/→ and the issue page's stepper all follow it. */
export const visibleOrder = (state: OrderState, me: string): Issue[][] => boardView(state, me)?.order ?? [];

/** The group a card in `key`'s group moves to by Move left/right (Linear's `Rvr`/`zvr`): the nearest one in `direction` that the
 *  board shows, skipping hidden groups and, unless Show empty groups is on, empty ones (Linear's `Gvr`); none at the edge. */
export function groupStep(columns: Bucket[], prefs: Preferences, key: string, direction: number): Bucket | undefined {
  const at = columns.findIndex((c) => c.issues.some((i) => i.key === key));
  if (at < 0) return undefined;
  const shown = new Set(groupVisibility(columns, prefs).show);
  for (let i = at + direction; i >= 0 && i < columns.length; i += direction)
    if (shown.has(columns[i]!)) return columns[i];
  return undefined;
}

export function draftForGroup(
  by: Grouping,
  id: string,
  board: Board,
  issues: Issue[],
  scope: Scope,
): IssueDraft {
  switch (by) {
    case "status":
      return { status: board.columns.find((c) => c.name === id)?.statuses[0]?.id };
    case "category": {
      const status = board.columns
        .filter((c) => scope !== "active" || !/backlog/i.test(c.name))
        .flatMap((c) => c.statuses)
        .find((s) => s.category === id && (scope !== "active" || !/backlog/i.test(s.name)));
      return status ? { status: status.id } : {};
    }
    case "assignee":
      return { assignee: issues.find((i) => i.assignee?.id === id)?.assignee ?? null };
    case "priority":
      return { priority: id === "$none" ? "" : id };
    case "project": // the epic is the issue's Jira parent; its Jira project stays the board's
      return id === "$none" ? {} : { parent: id };
    case "label":
      return { labels: id === "$none" ? [] : [id] };
    case "milestone": {
      const milestone = issues.flatMap((i) => i.milestones ?? []).find((m) => m.id === id);
      return { milestones: milestone ? [milestone] : [] };
    }
    case "parent":
      return { parent: id === "$none" ? undefined : id };
    case "type":
      return { type: id === "$none" ? undefined : id };
    case "sprint": {
      const sprint = board.sprints?.find((sprint) => String(sprint.id) === id && sprint.state !== "closed");
      return { sprintIds: sprint ? [sprint.id] : [] };
    }
    case "none":
      return {};
  }
}

export function statusDuration(since: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60000));
  return minutes < 1
    ? "<1m"
    : minutes < 60
      ? `${minutes}m`
      : minutes < 1440
        ? `${Math.floor(minutes / 60)}h`
        : `${Math.floor(minutes / 1440)}d`;
}

/** The sub-issues among `issues` by their parent's key. An epic's issues are its project's, so they never nest under it (parentOf). */
function childrenOf(issues: Issue[], universe: Issue[]): Map<string, Issue[]> {
  const lookup = lookupIn(universe);
  const children = new Map<string, Issue[]>();
  for (const issue of issues) {
    const parent = parentOf(issue, lookup);
    if (!parent) continue;
    const group = children.get(parent);
    if (group) group.push(issue);
    else children.set(parent, [issue]);
  }
  return children;
}

/** `children` says whether an issue with nested rows shows them; one without any has none. */
type ListRow = { issue: Issue; depth: number; children?: "open" | "closed" };
/** The rendered list order is also the keyboard order, including revealed nonmatching children. The sub-issues under a `closed`
 *  parent, at every depth, leave both. */
export function listRows(
  items: Issue[],
  universe: Issue[],
  mode: Display["nested"],
  closed: readonly string[] = [],
  given?: ReadonlyMap<string, Issue[]>,
): ListRow[] {
  if (mode === "none") return items.map((issue) => ({ issue, depth: 0 }));
  const lookup = lookupIn(universe);
  const children = given ?? childrenOf(mode === "all" ? universe : items, universe);
  const keys = new Set(items.map((i) => i.key));
  const seen = new Set<string>();
  const rows: ListRow[] = [];
  const shut = new Set(closed);
  const visit = (issue: Issue, depth: number, hidden: boolean) => {
    if (seen.has(issue.key)) return;
    seen.add(issue.key);
    const row: ListRow = { issue, depth: Math.min(depth, 8) };
    if (!hidden) rows.push(row);
    const under = (children.get(issue.key) ?? []).filter((child) => !seen.has(child.key));
    if (under.length) row.children = shut.has(issue.key) ? "closed" : "open";
    for (const child of under) visit(child, depth + 1, hidden || row.children === "closed");
  };
  for (const issue of items) {
    const parent = parentOf(issue, lookup);
    if (!parent || !keys.has(parent)) visit(issue, 0, false);
  }
  items.forEach((i) => visit(i, 0, false)); // malformed parent cycles remain visible once
  return rows;
}

/** The keys of the rows nested under `key`'s, at every depth: what closing it takes out of the list. */
export function keysUnder(rows: readonly { key: string; depth: number }[], key: string): string[] {
  const at = rows.findIndex((row) => row.key === key);
  if (at < 0) return [];
  const end = rows.findIndex((row, i) => i > at && row.depth <= rows[at]!.depth);
  return rows.slice(at + 1, end < 0 ? undefined : end).map((row) => row.key);
}

const personalBoards = new WeakMap<Board[], Map<Board, Board>>();
/** My issues uses all mirrored workflows, while issue actions still use each issue's own board. */
export function myIssuesBoard(boards: Board[], board: Board): Board {
  let cache = personalBoards.get(boards);
  if (!cache) personalBoards.set(boards, cache = new Map());
  const cached = cache.get(board);
  if (cached) return cached;
  const columns: Board["columns"] = [];
  for (const b of boards) for (const column of b.columns) {
    const existing = columns.find(c => c.name === column.name);
    if (!existing) columns.push({ ...column, statuses: [...column.statuses] });
    else for (const status of column.statuses)
      if (!existing.statuses.some(s => s.id === status.id)) existing.statuses.push(status);
  }
  const result = { ...board, name: "My issues", columns };
  cache.set(board, result);
  return result;
}

/** Count unique matching issues suppressed by display settings; filters and scope stay intact. */
export function displayHiddenCount(all: Issue[], board: Board, prefs: Preferences, mine: boolean | ((i: Issue) => boolean), query: string, me: string, now = Date.now(), acrossBoards = false): number {
  const { visible, eligible } = boardIssues(all, board, prefs, mine, query, me, now, acrossBoards);
  return hiddenByDisplay(eligible, groupVisibility(boardColumns(visible, board, prefs, all), prefs).show);
}

/** How many of the `eligible` issues (boardIssues) the `shown` groups leave out: what the display options hide. */
export function hiddenByDisplay(eligible: readonly Issue[], shown: readonly Bucket[]): number {
  const keys = new Set<string>();
  for (let c = 0; c < shown.length; c++) {
    const items = shown[c]!.issues;
    for (let j = 0; j < items.length; j++) keys.add(items[j]!.key);
  }
  if (keys.size === eligible.length) return 0;
  let hidden = 0;
  for (let i = 0; i < eligible.length; i++) if (!keys.has(eligible[i]!.key)) hidden++;
  return hidden;
}

/** How many issues a board would list with these settings, without ordering them. */
export function countIssues(
  all: Issue[],
  board: Board,
  prefs: Preferences,
  mine: boolean | ((i: Issue) => boolean),
  query: string,
  me: string,
  now = Date.now(),
  acrossBoards = false,
  lookup?: IssueLookup,
  filterContext: Issue[] = all,
): number {
  const eligible = matchingIssues(all, board, prefs, mine, query, me, now, acrossBoards, filterContext);
  if (prefs.display.subIssues && prefs.display.completedIssues === "all") return eligible.length;
  return eligible.filter(displayedBy(all, board, prefs.display, now, lookup)).length;
}

/** lodash `truncate(text, { length, omission: "…" })`, as Linear cuts a title or a comment: the omission counts toward the
 *  length. */
export const truncate = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
