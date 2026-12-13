import { type Full, type FullDescription, type Issue, type CommentState } from "./issue-model";
import { descriptionBaseText, documentDigest, textToAdf, type AdfDocument } from "./document";
import { inwardKind, outwardKind } from "./relations";
import type { IssueComment } from "./comment-thread";
import { rankOp } from "./board-rank";

/** `labels` sets the whole list (create); `labelEdits` adds and removes single labels so others' labels survive. */
type Fields = {
  summary?: string;
  description?: FullDescription;
  /** The text the description edit started from; the server refuses the edit when Jira's text has changed since (someone else's edit). */
  descriptionBase?: string;
  /** Structural digest of the base description so formatting-only and media-only remote changes also trigger a conflict. */
  descriptionBaseDigest?: string;
  priority?: string | null;
  assignee?: string | null;
  labels?: string[];
  labelEdits?: { add: string[]; remove: string[] };
  due?: string | null;
  parent?: string | null;
  milestones?: string[];
  estimate?: number | null;
  type?: string;
  project?: string | null;
};
/** One Jira change. The client derives these from an edit's before and after state; the server runs them. */
export type SprintDetails = { name: string; goal: string; startDate?: string; endDate?: string };
export type SprintDestination = { kind: "backlog" } | { kind: "sprint"; id: number } | { kind: "new"; name: string };
export type SprintCommand =
  | { action: "create"; details: SprintDetails }
  | { action: "edit"; id: number; details: SprintDetails }
  | { action: "start"; id: number; startDate: string; endDate: string }
  | { action: "complete"; id: number; destination: SprintDestination }
  | { action: "delete"; id: number };
export type SprintWrite = { op: "sprint.manage"; board: number; command: SprintCommand; client: string };
export const sprintWriteKey = (board: number) => `sprint-board-${board}`;
export const sprintBoardOfWrite = (key: string) => {
  const id = /^sprint-board-([1-9]\d*)$/.exec(key)?.[1];
  return id ? Number(id) : undefined;
};

export type Op =
  | { op: "fields"; fields: Fields }
  | { op: "status"; status: string }
  | { op: "sprint"; sprint: number | null }
  /** A board's estimation field (story points), written through Jira's agile estimation API: company-managed projects keep
   *  the field off the edit screen, where `PUT /issue` refuses it. The server finds the board that estimates with `field`. */
  | { op: "estimate"; field: string; value: number | null }
  | SprintWrite
  | { op: "watcher"; id: string; add: boolean }
  | { op: "attachment.add"; id: string; name: string }
  | { op: "attachment.delete"; id: string }
  | { op: "rank"; after?: string; before?: string }
  /** `client` names this one submit, so a replay (another tab, a reload, a retry) gets the issue the first send made. */
  | { op: "create"; fields: Fields & { status?: string }; client?: string }
  | { op: "delete" }
  /** `ref` is the app's id for the new comment; the server answers with Jira's id for it. `client` names this one comment, so a replay gets the comment the first send made. */
  | { op: "comment"; ref: string; body: AdfDocument; parentId?: string; client?: string }
  | { op: "comment.edit"; id: string; body: AdfDocument }
  | { op: "comment.delete"; id: string }
  | { op: "link"; target: string; kind: string; remove?: boolean }
  /** A link resource, kept in Jira as a remote ("web") link keyed by its URL. */
  | { op: "weblink"; url: string; title: string; remove?: boolean };

export type Side = { issue?: Issue; full?: Full };
/** The server's answer when Jira's description changed since the edit started; the editor then asks which version to keep. */
export const DESCRIPTION_CONFLICT =
  "Someone changed the description in Jira while you were editing it. Pick a version in the description.";
/** Comment property where replies made before Jira had threads kept their parent; read-only now. */
export const THREAD_PROPERTY = "lira";
/** Jira's numeric reply parent as the app's string id; else the parent an older app reply kept in its property. */
export function threadParent({ properties, parentId, ...c }: any) {
  const parent =
    parentId ?? properties?.find((p: any) => p.key === THREAD_PROPERTY)?.value?.parentId;
  return typeof parent === "string" || typeof parent === "number"
    ? { ...c, parentId: String(parent) }
    : c;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Issue fields that live in Jira. Everything else on an Issue is local (reminders, resources, activity...). */
export const JIRA_ISSUE_FIELDS = [
  "summary",
  "description",
  "status",
  "priority",
  "assignee",
  "labels",
  "due",
  "parent",
  "milestones",
  "sprintIds",
  "estimate",
  "estimatesByField",
  "type",
  "typeIcon",
  "project",
  "rank",
  // Lives with `rank`: Jira's answer to the drop's write clears it, so a later rank change never reuses it.
  "rankAnchor",
  "resolved",
  "watchers",
  "watchersComplete",
  "attachments",
  "statusSince",
  "started",
  "updated",
  "relations",
  "comments",
] as const;

function fieldChanges(a: Issue, b: Issue): Fields {
  const fields: Fields = {};
  if (a.summary !== b.summary) fields.summary = b.summary;
  if ((a.priority ?? null) !== (b.priority ?? null)) fields.priority = b.priority ?? null;
  if ((a.assignee?.id ?? null) !== (b.assignee?.id ?? null))
    fields.assignee = b.assignee?.id ?? null;
  if (!same([...a.labels].sort(), [...b.labels].sort())) fields.labels = b.labels;
  if ((a.due ?? null) !== (b.due ?? null)) fields.due = b.due ?? null;
  if ((a.parent ?? null) !== (b.parent ?? null)) fields.parent = b.parent ?? null;
  if (
    !same(
      (a.milestones ?? []).map((m) => m.id).sort(),
      (b.milestones ?? []).map((m) => m.id).sort(),
    )
  )
    fields.milestones = (b.milestones ?? []).map((m) => m.id);
  if ((a.estimate ?? null) !== (b.estimate ?? null)) fields.estimate = b.estimate ?? null;
  if (a.type !== b.type && b.type) fields.type = b.type;
  if ((a.project?.key ?? null) !== (b.project?.key ?? null))
    fields.project = b.project?.key ?? null;
  return fields;
}

const relationId = (r: { key: string; kind: string }) => `${r.kind} ${r.key}`;
/** relate() edits both issues; only one side sends the Jira link. */
function sendsLink(key: string, r: { key: string; kind: string }, issues: Map<string, Issue>) {
  if (outwardKind(r.kind)) return true;
  if (inwardKind(r.kind)) return !issues.has(r.key);
  return key < r.key || !issues.has(r.key);
}
function linkOps(
  key: string,
  a: Issue["relations"] = [],
  b: Issue["relations"] = [],
  issues: Map<string, Issue>,
): Op[] {
  const before = new Set(a.map(relationId)),
    after = new Set(b.map(relationId));
  return [
    ...b
      .filter((r) => !before.has(relationId(r)) && sendsLink(key, r, issues))
      .map((r) => ({ op: "link" as const, target: r.key, kind: r.kind })),
    ...a
      .filter((r) => !after.has(relationId(r)) && sendsLink(key, r, issues))
      .map((r) => ({ op: "link" as const, target: r.key, kind: r.kind, remove: true })),
  ];
}

type Resources = Issue["resources"];
function webLinkOps(a: Resources = [], b: Resources = []): Op[] {
  const urls = (list: NonNullable<Resources>) =>
    new Map(list.filter((r) => r.kind !== "document" && r.url).map((r) => [r.url!, r]));
  const before = urls(a),
    after = urls(b);
  return [
    ...[...after]
      .filter(([url, r]) => before.get(url)?.title !== r.title)
      .map(([url, r]): Op => ({ op: "weblink", url, title: r.title })),
    ...[...before.keys()]
      .filter((url) => !after.has(url))
      .map((url): Op => ({ op: "weblink", url, title: before.get(url)!.title, remove: true })),
  ];
}

function commentOps(before: Side, after: Side): Op[] {
  if (!after.full) return [];
  const listA: IssueComment[] = before.full?.fields.comment?.comments ?? [],
    listB: IssueComment[] = after.full.fields.comment?.comments ?? [];
  const statesA: Record<string, CommentState> = before.issue?.commentStates ?? {},
    statesB: Record<string, CommentState> = after.issue?.commentStates ?? {};
  const inA = new Map(listA.map((c) => [c.id, c])),
    inB = new Map(listB.map((c) => [c.id, c]));
  const ops: Op[] = [];
  const create = (c: IssueComment) =>
    ops.push({
      op: "comment",
      ref: c.id,
      body: statesB[c.id]?.body ?? c.body,
      ...(c.parentId ? { parentId: c.parentId } : {}),
      ...(c.created ? { client: `${c.id}@${c.created}` } : {}),
    });
  for (const c of listB) {
    const sa = statesA[c.id],
      sb = statesB[c.id];
    if (!inA.has(c.id)) {
      if (!sb?.deleted) create(c);
      continue;
    }
    if (sb?.deleted && !sa?.deleted) ops.push({ op: "comment.delete", id: c.id });
    else if (sa?.deleted && !sb?.deleted) create(c);
    else if (!sb?.deleted && !same(sa?.body ?? inA.get(c.id)!.body, sb?.body ?? c.body))
      ops.push({ op: "comment.edit", id: c.id, body: sb?.body ?? c.body });
  }
  for (const c of listA)
    if (!inB.has(c.id) && !statesA[c.id]?.deleted) ops.push({ op: "comment.delete", id: c.id });
  return ops;
}

/** Image thread comments are real Jira comments; only their place on the image (mediaEdits) stays local. */
function imageCommentOps(a: Issue | undefined, b: Issue): Op[] {
  const list = (issue?: Issue) =>
    new Map(
      Object.values(issue?.mediaEdits ?? {})
        .flatMap((edit) => edit.comments ?? [])
        .map((c) => [c.id, c]),
    );
  const before = list(a),
    after = list(b),
    ops: Op[] = [];
  for (const [id, c] of after) {
    const old = before.get(id);
    if (!old)
      ops.push({
        op: "comment",
        ref: id,
        body: textToAdf(c.text),
        ...(c.at ? { client: `${id}@${c.at}` } : {}),
      });
    else if (old.text !== c.text) ops.push({ op: "comment.edit", id, body: textToAdf(c.text) });
  }
  for (const id of before.keys()) if (!after.has(id)) ops.push({ op: "comment.delete", id });
  return ops;
}

/** The Jira ops that turn `before` into `after` for one issue. `issues` supplies rank neighbours and linked issues. */
export function opsFor(before: Side, after: Side, issues: Map<string, Issue>): Op[] {
  const a = before.issue,
    b = after.issue;
  if (!b) return a ? [{ op: "delete" }] : [];
  if (!a) {
    const blank: Issue = {
      ...b,
      summary: "",
      priority: undefined,
      assignee: null,
      labels: [],
      due: null,
      parent: undefined,
      milestones: [],
      estimate: undefined,
      type: undefined,
      project: null,
    };
    const { project: _, ...fields } = fieldChanges(blank, b),
      description = after.full?.fields.description;
    return [
      {
        op: "create",
        fields: {
          ...fields,
          project: b.project?.key ?? null,
          status: b.status,
          ...(typeof description === "object" && description?.content?.length ? { description } : {}),
        },
        ...(b.created ? { client: `${b.key}@${b.created}` } : {}),
      },
      ...(b.sprintIds?.length ? [{ op: "sprint" as const, sprint: b.sprintIds[0]! }] : []),
      ...(b.attachments ?? []).map((file): Op => ({
        op: "attachment.add",
        id: file.id,
        name: file.name,
      })),
      ...linkOps(b.key, [], b.relations, issues),
      ...webLinkOps([], b.resources),
      ...commentOps({}, after),
      ...imageCommentOps(undefined, b),
    ];
  }
  const { labels, ...changed } = fieldChanges(a, b),
    ops: Op[] = [];
  const fields: Fields = labels
    ? {
        ...changed,
        labelEdits: {
          add: b.labels.filter((l) => !a.labels.includes(l)),
          remove: a.labels.filter((l) => !b.labels.includes(l)),
        },
      }
    : changed;
  const da = before.full?.fields.description,
    db = after.full?.fields.description;
  if (after.full && db !== undefined && !same(da, db)) {
    fields.description = db;
    // Unknown on replay after a reload (the base wasn't kept): sent unchecked, as before.
    if (da !== undefined) {
      fields.descriptionBase = descriptionBaseText(da);
      fields.descriptionBaseDigest = documentDigest(da);
    }
  }
  if (Object.keys(fields).length) ops.push({ op: "fields", fields });
  if (a.status !== b.status) ops.push({ op: "status", status: b.status });
  if (!same(a.sprintIds ?? [], b.sprintIds ?? [])) {
    const destination = b.sprintIds?.find((id) => !a.sprintIds?.includes(id)) ?? null;
    ops.push({ op: "sprint", sprint: destination });
  }
  for (const field of new Set([...Object.keys(a.estimatesByField ?? {}), ...Object.keys(b.estimatesByField ?? {})])) {
    const value = b.estimatesByField?.[field] ?? null;
    if ((a.estimatesByField?.[field] ?? null) !== value) ops.push({ op: "estimate", field, value });
  }
  if (b.rank !== undefined && a.rank !== b.rank) {
    const anchor = rankOp(a, b, issues);
    if (anchor) ops.push({ op: "rank", ...anchor });
  }
  for (const user of b.watchers ?? [])
    if (!a.watchers?.some((u) => u.id === user.id))
      ops.push({ op: "watcher", id: user.id, add: true });
  for (const user of a.watchers ?? [])
    if (!b.watchers?.some((u) => u.id === user.id))
      ops.push({ op: "watcher", id: user.id, add: false });
  for (const file of b.attachments ?? [])
    if (!a.attachments?.some((f) => f.id === file.id))
      ops.push({ op: "attachment.add", id: file.id, name: file.name });
  for (const file of a.attachments ?? [])
    if (!b.attachments?.some((f) => f.id === file.id))
      ops.push({ op: "attachment.delete", id: file.id });
  ops.push(
    ...linkOps(b.key, a.relations, b.relations, issues),
    ...webLinkOps(a.resources, b.resources),
    ...commentOps(before, after),
    ...imageCommentOps(a, b),
  );
  return ops;
}

/** Appends later ops for the same issue. Field edits fold into one; the last status and rank win; the rest keep their order. */
export function mergeOps(first: Op[], second: Op[]): Op[] {
  const out = [...first];
  for (const op of second) {
    // An upload and its undo cancel out; a watcher's last add or remove wins.
    if (op.op === "attachment.add" || op.op === "attachment.delete") {
      const inverse = out.findIndex(
        (o) =>
          (o.op === "attachment.add" || o.op === "attachment.delete") &&
          o.id === op.id &&
          o.op !== op.op,
      );
      if (inverse >= 0) {
        out.splice(inverse, 1);
        continue;
      }
    }
    // A link and its undo cancel out too: a job's links run at once on the server, so a remove sent beside the add it
    // undoes reads the links before that add lands and leaves both in Jira (R3-relations-D1, Change to… + undo + redo).
    if (op.op === "link") {
      const inverse = out.findIndex(
        (o) =>
          o.op === "link" && o.target === op.target && o.kind === op.kind && !o.remove !== !op.remove,
      );
      if (inverse >= 0) {
        out.splice(inverse, 1);
        continue;
      }
    }
    const index =
      op.op === "watcher"
        ? out.findIndex((o) => o.op === "watcher" && o.id === op.id)
        : ["fields", "status", "rank"].includes(op.op)
          ? out.findIndex((o) => o.op === op.op)
          : -1;
    if (index < 0) out.push(op);
    else if (op.op === "fields") {
      const first = (out[index] as typeof op).fields,
        a = first.labelEdits,
        b = op.fields.labelEdits;
      const labelEdits =
        a && b
          ? {
              add: [...new Set([...a.add.filter((l) => !b.remove.includes(l)), ...b.add])],
              remove: [...new Set([...a.remove.filter((l) => !b.add.includes(l)), ...b.remove])],
            }
          : (b ?? a);
      out[index] = {
        op: "fields",
        fields: {
          ...first,
          ...op.fields,
          // Merged edits started from the first one's text, which is what Jira still has.
          ...(first.descriptionBase !== undefined
            ? { descriptionBase: first.descriptionBase }
            : {}),
          ...(first.descriptionBaseDigest !== undefined
            ? { descriptionBaseDigest: first.descriptionBaseDigest }
            : {}),
          ...(labelEdits ? { labelEdits } : {}),
        },
      };
    } else out[index] = op;
  }
  return out;
}

/** Swaps comment ids only where a comment id can sit, so a Jira comment id never rewrites an equal status, version or attachment id. */
export function renameCommentIds<T>(value: T, ids: Map<string, string>): T {
  if (!ids.size) return value;
  const walk = (v: any, at?: string): any => {
    if (Array.isArray(v)) return v.map((x) => walk(x, at === "comments" ? "comment" : undefined));
    if (!v || typeof v !== "object") return v;
    const comment = at === "comment" || (typeof v.op === "string" && v.op.startsWith("comment")),
      out: any = {};
    for (const [k, x] of Object.entries(v)) {
      if (at === "commentStates") out[ids.get(k) ?? k] = walk(x, k);
      else
        out[k] =
          comment && ["id", "ref", "parentId"].includes(k) && typeof x === "string"
            ? (ids.get(x) ?? x)
            : walk(x, k);
    }
    return out;
  };
  return walk(value);
}

/** An issue key this app made (PREFIX-NEWn) that Jira hasn't keyed yet. */
export const isAppKey = (key: string) => /-NEW\d+$/.test(key);
const BROWSE = /\/browse\/([^/?#]+)$/;
/** Swaps app issue keys (PREFIX-NEWn, unique by shape) for Jira's once Jira has assigned them, also at the end of an issue's
 *  /browse/ URL: a description's reference to an issue made from its text (BJ-69). */
export function renameIds<T>(value: T, ids: Map<string, string>): T {
  if (!ids.size) return value;
  return JSON.parse(JSON.stringify(value), (_, v) => {
    if (typeof v !== "string") return v;
    if (ids.has(v)) return ids.get(v);
    const key = BROWSE.exec(v)?.[1];
    return key && ids.has(key) ? v.replace(BROWSE, `/browse/${ids.get(key)}`) : v;
  });
}
/** Whether `value` names the app key `key`, as a value of its own or as an issue's /browse/ URL; renameIds swaps both. */
export const namesKey = (value: unknown, key: string) => {
  const json = JSON.stringify(value);
  return json.includes(`"${key}"`) || json.includes(`/browse/${key}"`);
};
