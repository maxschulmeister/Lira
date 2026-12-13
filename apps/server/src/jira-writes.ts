import { moveSprintIssues, runSprintCommand } from "./jira-sprint-writes";
import { jiraSprint, readSprints } from "./jira-sprints";
import { sprintWriteKey, type SprintWrite, type SprintDetails } from "@lira/shared/jira-ops";
import { JiraError, type JiraRequest } from "./jira";
import type { createMirror } from "./mirror";
import type { WriteLedger } from "./write-ledger";
import { DESCRIPTION_CONFLICT, renameCommentIds, type Op } from "@lira/shared/jira-ops";
import { descriptionBases, documentDigest } from "@lira/shared/document";
import { inwardKind, jiraLinkType, LINEAR_TYPES } from "@lira/shared/relations";
import { TITLE_MAX, TITLE_TOO_LONG } from "@lira/shared/issue-title";
import { defaultIssueType } from "@lira/shared/issue-properties";
import { JIRA_MESSAGES } from "@lira/shared/jira-trips";

const at = (key: string) => `/rest/api/3/issue/${encodeURIComponent(key)}`;

type Fields = Extract<Op, { op: "fields" }>["fields"];
/** Jira field payload for edited or created fields. */
function fieldPayload(fields: Fields, estimates: () => string[]) {
  const out: Record<string, unknown> = {};
  // Every title field stops at the limit; a title that got past one anyway is refused here, before Jira sees it (BJ-270).
  if (fields.summary !== undefined && fields.summary.length > TITLE_MAX) throw new UserError(TITLE_TOO_LONG);
  if (fields.summary !== undefined) out.summary = fields.summary;
  if (fields.description !== undefined) out.description = fields.description;
  if (fields.priority !== undefined)
    out.priority = fields.priority ? { name: fields.priority } : null;
  if (fields.assignee !== undefined)
    out.assignee = fields.assignee ? { accountId: fields.assignee } : null;
  if (fields.labels !== undefined) out.labels = fields.labels;
  if (fields.due !== undefined) out.duedate = fields.due;
  if (fields.parent !== undefined) out.parent = fields.parent ? { key: fields.parent } : null;
  if (fields.milestones !== undefined) out.fixVersions = fields.milestones.map((id) => ({ id }));
  if (fields.type !== undefined) out.issuetype = { name: fields.type };
  if (fields.estimate !== undefined) {
    const [field] = estimates();
    if (!field) throw new UserError("This Jira site has no story points field.");
    out[field] = fields.estimate;
  }
  return out;
}

export class UserError extends Error {}
const PRIORITY_REQUIRED = "Jira keeps a priority on every saved issue. Pick one instead of clearing it.";

/** `from` blocks/duplicates/relates to `to`: Jira shows the outward description on the inward issue's side. */
const linkEnds = (key: string, target: string, kind: string) =>
  inwardKind(kind)
    ? { outward: target, inward: key }
    : { outward: key, inward: target };

type Place = { project: string; type: string; status: string };
const placeKey = (place: Place) => `${place.project} ${place.type} ${place.status}`;
const MOVED_FRESH = 10_000;

type Context = {
  key: string;
  created: Record<string, string>;
  touched: Set<string>;
  warning?: string;
  /** An earlier send of these ops may have reached Jira: a resend, or a replayed create. */
  replay?: boolean;
};

/** The entity property a create carries its client id in, so a send whose answer was lost can be found in Jira. */
const TAG = "lira";
const tag = (client: string | undefined) =>
  client ? { properties: [{ key: TAG, value: { client } }] } : {};
const tagged = (properties: any, client: string) =>
  Array.isArray(properties)
    ? properties.some((p) => p?.key === TAG && p.value?.client === client)
    : properties?.[TAG]?.client === client;
/**
 * Jira's search index trails a create, sometimes by minutes: an issue intent younger than this that search can't find
 * is not taken as absent. The write answers "retry later" and the tab sends it again, rather than create a second issue.
 */
export const SEARCH_WAIT_MS = 5 * 60_000;
/** Sent again later: what an earlier send made can't be told yet. */
export class RetryLater extends Error {}

/** Jira refused it outright (not a lost answer, a timeout or a rate limit): nothing was made. */
const refusedOutright = (e: unknown) =>
  e instanceof UserError ||
  (e instanceof JiraError &&
    e.status >= 400 &&
    e.status < 500 &&
    e.status !== 408 &&
    e.status !== 429);
type Made = { id: string; replay: boolean; data?: any; found: boolean };
type Intent = NonNullable<ReturnType<WriteLedger["made"]>>;

type JiraAttachmentRow = {
  id: string | number;
  filename?: string;
  mimeType?: string;
  size?: number;
  created: string;
  author?: { accountId?: string };
};
type JiraIssueLinkRow = {
  id: string;
  type: { name: string };
  outwardIssue?: { key: string };
  inwardIssue?: { key: string };
};

/**
 * What the upload route answers when an upload failed: Jira's refusal (nothing was attached), or `retry` when Jira may have
 * the file (no answer in time, a 5xx, a cut connection). The tab sends the same upload again, and the ledger gives back what
 * the first send made, as a write's resend does (applyOps).
 */
export function uploadFailure(e: unknown): { error: string; retry?: true } {
  if (refusedOutright(e)) return { error: e instanceof JiraError ? e.reason : (e as UserError).message };
  console.error("[upload]", String(e).slice(0, 300));
  return { error: "Jira didn't answer.", retry: true };
}
/** An attachment as Jira names it. */
export type JiraAttachment = { id: string | number; filename: string; mimeType: string; size: number };

/** A field's value as the create payload shapes it, from Jira's copy or from a payload, for comparing the two. */
function comparable(field: string, value: any): unknown {
  // Empty is empty however it's spelt: Jira answers [] for no labels or fix versions, a payload leaves them out.
  if (value === null || value === undefined || (Array.isArray(value) && !value.length))
    return undefined;
  if (field === "description") return typeof value === "string" ? value : value.content?.length ? adfShape(value) : undefined;
  if (field === "priority" || field === "issuetype") return value.name;
  if (field === "assignee") return value.accountId;
  if (field === "parent") return value.key;
  if (field === "fixVersions") return value.map((v: any) => String(v.id)).sort();
  if (field === "labels") return [...value].sort();
  return value;
}
/** A document's structure, text, marks, link URLs and media ids, without the ids and empty values Jira adds or drops. */
function adfShape(node: any): unknown {
  if (Array.isArray(node)) {
    const list = node.map(adfShape).filter((child) => child !== undefined);
    return list.length ? list : undefined;
  }
  if (node === null || typeof node !== "object") return node ?? undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(node).sort()) {
    if (key === "localId" || key === "version" || key.startsWith("__")) continue;
    const value = adfShape(node[key]);
    if (value !== undefined && !(typeof value === "object" && !Object.keys(value as object).length))
      out[key] = value;
  }
  return out;
}
const sameValue = (field: string, a: unknown, b: unknown) =>
  JSON.stringify(comparable(field, a)) === JSON.stringify(comparable(field, b));

/** How long a write's answer waits for Jira's fresh copy once Jira has the write. */
export const SETTLE_WAIT = 2000;
/** What a write did; `retry`: send the same ops again later (an earlier send's outcome can't be told yet); `unsettled`: the
 *  issues whose fresh copy wasn't read in time, for the tab to read again; `gone`: other issues Jira no longer has (sub-issues
 *  deleted with their parent). */
export type Written = {
  error?: string;
  retry?: boolean;
  unsettled?: string[];
  key: string;
  created: Record<string, string>;
  others: any[];
  gone?: string[];
  issue?: any;
  full?: any;
};
const fastReturn = (ops: Op[]) =>
  ops.length > 0 &&
  ops.every(
    (op) =>
      op.op === "status" ||
      (op.op === "fields" && op.fields.description === undefined) ||
      op.op === "watcher" ||
      op.op === "rank" ||
      op.op === "link" ||
      op.op === "weblink" ||
      op.op === "attachment.delete",
  );

type JiraWritesDependencies = Pick<ReturnType<typeof createMirror>, "refresh" | "workflowPlace"> & {
  jira: JiraRequest;
  estimates: () => string[];
  ledger: WriteLedger;
  sprintBoard?: (id: number) => boolean;
  sprintsChanged?: (id: number) => Promise<void>;
  /** The board that estimates `key` with `field` (its configuration's estimation field), for Jira's estimation API. */
  estimationBoard?: (key: string, field: string) => number | undefined;
};

export function createJiraWrites({
  jira,
  estimates,
  ledger,
  refresh,
  workflowPlace,
  sprintBoard,
  sprintsChanged,
  estimationBoard,
}: JiraWritesDependencies) {
  let linkTypes: Promise<{ name: string; inward: string; outward: string }[]> | undefined;
  /** Jira's link type for an app relation kind; a type missing from the cached list is looked up once more. */
  async function linkType(kind: string, fresh = false): Promise<{ name: string; inward: string; outward: string }> {
    const types = await (linkTypes ??= jira<{ issueLinkTypes: any[] }>(
      "/rest/api/3/issueLinkType",
    ).then(
      (r) => r.issueLinkTypes,
      (e) => {
        linkTypes = undefined;
        throw e;
      },
    ));
    // A Jira link type Linear has no kind for is named in the kind itself; Linear's kinds use the site's matching type.
    const named = jiraLinkType(kind),
      linear = LINEAR_TYPES.find((t) => t.outward === kind || t.inward === kind) ?? LINEAR_TYPES[2];
    const type = types.find((t) => (named ? t.name === named : linear.pattern.test(t.name)));
    if (!type && !fresh) {
      linkTypes = undefined;
      return linkType(kind, true);
    }
    if (!type) throw new UserError(`This Jira site has no link type for "${kind}".`);
    return type;
  }

  /**
   * Jira answers 200 to an estimation write and drops the value when the field isn't on the issue type's screen (the changelog
   * still logs it, the issue never reads it back). Trusting that answer loses the number the person just set.
   */
  async function keptEstimate(key: string, field: string, value: number | null) {
    const kept = (await jira<{ fields?: Record<string, unknown> }>(`${at(key)}?fields=${field}`)).fields?.[field];
    if ((typeof kept === "number" ? kept : null) !== value) throw new UserError(`Jira didn't keep ${key}'s estimate.`);
  }

  /** Sub-issues of a standard issue must use the project's subtask type. */
  async function typeFor(project: string, type: string | undefined, parent: string | undefined) {
    const readMeta = () =>
      jira<{ issueTypes: any[] }>(`/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`);
    // No type named: the project's default (Task when it has one), never a type the project lacks.
    if (!parent) return type ?? defaultIssueType((await readMeta()).issueTypes);
    // Both reads at once: a child create waits one Jira round trip here, not two (R2-create-D2).
    const meta = readMeta();
    meta.catch(() => {});
    const parentType = (await jira(`${at(parent)}?fields=issuetype`)).fields.issuetype;
    const { issueTypes } = await meta;
    // Under an epic or above, any type a level down; a sub-task type (Jira names it "Subtask" or "Sub-task") takes the default.
    if (parentType.hierarchyLevel > 0)
      return type && !issueTypes.find((t) => t.name === type)?.subtask ? type : defaultIssueType(issueTypes);
    const subtask = issueTypes.find((t) => t.subtask);
    if (!subtask) throw new UserError(`Project ${project} has no sub-task issue type.`);
    return subtask.name as string;
  }

  /** The transitions Jira listed out of each status, by workflow (its project and issue type) and status. */
  const transitionsFrom = new Map<string, { id: string; to: { id: string } }[]>();
  /** Where a transition sent from here left each issue, and when: the mirror's copy lags the write until the tab reads it
   *  again (well inside `MOVED_FRESH`), so a change made soon after goes from where Jira has the issue. */
  const movedTo = new Map<string, { place: Place; at: number }>();
  async function transition(key: string, status: string, replay = false) {
    const post = async (id: string, from: Place) => {
      await jira(`${at(key)}/transitions`, { method: "POST", body: JSON.stringify({ transition: { id } }) });
      movedTo.set(key, { place: { ...from, status }, at: Date.now() });
    };
    // A first send goes from where the issue was last seen, by the transition Jira listed from there before: the one round
    // trip Jira's own page makes. Within one workflow a transition leads only to its own status, so a stale status costs a
    // refusal, which reads Jira's transitions again below (or, for a global transition, a move to the status Jira already
    // has). A resend reads first: the earlier send may have landed.
    const moved = movedTo.get(key),
      place = replay ? undefined : moved && Date.now() - moved.at < MOVED_FRESH ? moved.place : workflowPlace(key);
    const known = place && place.status !== status && transitionsFrom.get(placeKey(place))?.find((t) => t.to.id === status);
    if (known)
      try {
        return await post(known.id, place);
      } catch (e) {
        if (!(e instanceof JiraError && e.status >= 400 && e.status < 500)) throw e;
        transitionsFrom.delete(placeKey(place));
        movedTo.delete(key);
      }
    // Both reads at once (R2-create-D2).
    const [current, { transitions }] = await Promise.all([
      jira<{ fields: { status: { id: string }; project: { id: string }; issuetype: { id: string } } }>(
        `${at(key)}?fields=status,project,issuetype`,
      ),
      jira<{ transitions: { id: string; to: { id: string } }[] }>(`${at(key)}/transitions`),
    ]);
    const { status: from, project, issuetype } = current.fields,
      here = { project: project.id, type: issuetype.id, status: from.id };
    transitionsFrom.set(placeKey(here), transitions);
    if (from.id === status) return void movedTo.set(key, { place: here, at: Date.now() });
    const found = transitions.find((t) => t.to.id === status);
    if (!found)
      throw new UserError(
        "Jira's workflow has no transition from the current status to that status.",
      );
    await post(found.id, here);
  }

  /** Whether Jira still has the thing at `path`. */
  const stillThere = (path: string) =>
    jira(path).then(
      () => true,
      (e) => {
        if (e instanceof JiraError && e.status === 404) return false;
        throw e;
      },
    );

  let me: Promise<string> | undefined;
  const myself = () =>
    (me ??= jira<{ accountId: string }>("/rest/api/3/myself").then(
      (r) => r.accountId,
      (e) => {
        me = undefined;
        throw e;
      },
    ));

  const making = new Map<string, Promise<unknown>>();
  /**
   * Jira's creates (issue, comment, attachment) have no idempotency key, so what `client` made is kept, and a replay
   * (another tab, a reload, a retry after a lost answer) gets it back while `exists` says Jira still has it. The intent,
   * with `data` (what the send starts from), is recorded before the send: if the answer never came, `find` looks for what
   * the send made before sending again. Sends of one client run one at a time, so two at once never both create
   * (R2-create-D1, sync D1).
   */
  function once(
    client: string | undefined,
    exists: (id: string) => Promise<boolean>,
    make: () => Promise<string>,
    find: (intent: Intent) => Promise<{ id: string; found?: boolean } | undefined>,
    data?: () => unknown,
  ): Promise<Made> {
    if (!client) return make().then((id) => ({ id, replay: false, found: false }));
    const turn = (making.get(client) ?? Promise.resolve())
      .catch(() => {})
      .then(async (): Promise<Made> => {
        const known = ledger.made(client);
        if (known?.key && (await exists(known.key)))
          return { id: known.key, replay: true, data: known.data, found: known.found };
        if (known && !known.key) {
          const hit = await find(known);
          if (hit) {
            ledger.remember(client, hit.id, hit.found);
            return { id: hit.id, replay: true, data: known.data, found: !!hit.found };
          }
        }
        const start = await data?.();
        ledger.intend(client, start);
        try {
          const id = await make();
          ledger.remember(client, id);
          return { id, replay: false, data: start, found: false };
        } catch (e) {
          if (refusedOutright(e)) ledger.forget(client);
          throw e;
        }
      });
    making.set(client, turn);
    void turn.finally(() => making.get(client) === turn && making.delete(client)).catch(() => {});
    return turn;
  }

  async function manageSprint(op: SprintWrite) {
    if (!sprintBoard?.(op.board)) throw new UserError("This board does not support sprints.");
    const path = "/rest/agile/1.0/sprint";
    const create = async ({ name, goal, startDate, endDate }: SprintDetails) => {
      const ledgerId = `sprint:${op.client}`;
      const hash = new Bun.CryptoHasher("sha256").update(ledgerId).digest("hex").slice(0, 24);
      const marker = `Lira ${hash}`;
      const made = await once(
        ledgerId,
        (id) => stillThere(`${path}/${id}`),
        async () => {
          // Jira's create accepts no idempotency key. A unique initial goal reconciles a lost answer before setting the requested goal.
          const sprint = await jira<unknown>(path, { method: "POST", body: JSON.stringify({ name, startDate, endDate, goal: marker, originBoardId: op.board }) });
          return String(jiraSprint(sprint).id);
        },
        async ({ at: since }) => {
          const existing = (await readSprints(jira, op.board))?.find((sprint) => sprint.originBoardId === op.board && sprint.goal === marker);
          if (existing) return { id: String(existing.id) };
          if (Date.now() - since < SEARCH_WAIT_MS) throw new RetryLater("Waiting for Jira to confirm whether it created the sprint.");
        },
      );
      const saved = made.replay ? await jira<unknown>(`${path}/${made.id}`).then(jiraSprint) : undefined;
      if (!saved || saved.goal === marker)
        await jira(`${path}/${made.id}`, { method: "POST", body: JSON.stringify({ goal }) });
      return Number(made.id);
    };
    await runSprintCommand({
      jira, board: op.board, command: op.command, create,
      refuse: (message) => { throw new UserError(message); },
    });
    await sprintsChanged?.(op.board);
  }

  /**
   * Uploads a file to the issue once per `client` (the app's id for the file), so a resend after a lost answer doesn't
   * attach it twice. Jira keeps no properties on attachments, so the intent keeps the issue's attachment ids from before
   * the send: a lost answer is matched to a file this account attached since, of the same name and size, that no other
   * upload owns. Such a match is marked `found`: it may be the user's own file, so cleanup never deletes it.
   */
  async function uploadAttachment(
    key: string,
    file: File,
    client?: string,
  ): Promise<{ id: string; found: boolean; attachment?: JiraAttachment; issueId?: string }> {
    // Jira's answer to the send names the attachment, and the issue read before it gives the issue's id, so the tab's
    // answer needs no read after the send (BJ-233). A replay has neither and reads the issue then.
    let issueId: string | undefined, sent: JiraAttachment | undefined;
    const attachments = async (): Promise<JiraAttachmentRow[]> => {
      const issue = await jira<{ id?: string | number; fields: { attachment?: JiraAttachmentRow[] } }>(
        `${at(key)}?fields=attachment`,
      );
      issueId = issue.id ? String(issue.id) : undefined;
      return issue.fields.attachment ?? [];
    };
    const ledgerClient = client && `upload:${client}`;
    const made = await once(
      ledgerClient,
      async (id) => (await attachments()).some((a) => String(a.id) === id),
      async () => {
        const body = new FormData();
        body.append("file", file, file.name);
        const [attachment] = await jira(`${at(key)}/attachments`, { method: "POST", body });
        sent = attachment;
        return String(attachment.id);
      },
      async ({ data: before }) => {
        // An older build's intent has no list to tell new files from old ones: upload again rather than guess.
        if (!Array.isArray(before)) return undefined;
        const account = await myself();
        const match = (await attachments())
          .filter(
            (a) =>
              !before.includes(String(a.id)) &&
              !ledger.owned("upload:", String(a.id), ledgerClient!) &&
              a.author?.accountId === account &&
              a.filename === file.name &&
              Number(a.size) === file.size,
          )
          .sort((a, b) => Date.parse(a.created) - Date.parse(b.created))[0];
        return match && { id: String(match.id), found: true };
      },
      async () => (await attachments()).map((a) => String(a.id)),
    );
    return made.replay || !sent
      ? { id: made.id, found: made.found }
      : { id: made.id, found: made.found, attachment: sent, issueId };
  }

  /** Every comment on the issue, page by page. */
  async function allComments(key: string) {
    const comments: any[] = [];
    for (let startAt = 0; ;) {
      const page = await jira<{ comments?: any[]; total?: number }>(
        `${at(key)}/comment?expand=properties&startAt=${startAt}&maxResults=100`,
      );
      comments.push(...(page.comments ?? []));
      startAt += page.comments?.length ?? 0;
      if (!page.comments?.length || startAt >= (page.total ?? 0)) return comments;
    }
  }
  /** The issue this client's create made, by its tag: every page of the project's issues this user created since the intent. */
  async function taggedIssue(project: string, client: string, since: number) {
    const minutes = Math.ceil((Date.now() - since) / 60_000) + 2;
    let nextPageToken: string | undefined;
    do {
      const page = await jira<{ issues?: any[]; nextPageToken?: string }>("/rest/api/3/search/jql", {
        method: "POST",
        body: JSON.stringify({
          jql: `project = "${project}" AND creator = currentUser() AND created >= -${minutes}m`,
          fields: ["summary"],
          properties: [TAG],
          maxResults: 100,
          ...(nextPageToken ? { nextPageToken } : {}),
        }),
      });
      const hit = page.issues?.find((i) => tagged(i.properties, client));
      if (hit) return hit.key as string;
      nextPageToken = page.nextPageToken;
    } while (nextPageToken);
  }

  /**
   * A replayed create: the first send made the issue, but its answer was lost and the issue was edited since. Sends the
   * fields edited or cleared since that send (`sent`), unless Jira's copy of one changed too: Jira's newer value wins
   * then, as a description edit made from an older text does (DESCRIPTION_CONFLICT).
   */
  async function catchUp(key: string, fields: Record<string, unknown>, sent: any) {
    // An older build's intent has no record of what was sent: nothing to tell edits from Jira's values.
    if (!sent) return;
    // A field the create leaves out is empty now: one the send had was cleared since (sync review 3-3).
    const edited = [...new Set([...Object.keys(fields), ...Object.keys(sent)])].filter(
      (field) =>
        !["project", "issuetype"].includes(field) && !sameValue(field, fields[field], sent[field]),
    );
    if (!edited.length) return;
    const current = (await jira(`${at(key)}?fields=${edited.join(",")}`)).fields ?? {};
    const update = Object.fromEntries(
      edited
        .filter((field) => sameValue(field, current[field], sent[field]))
        .map((field) => [field, fields[field] ?? (Array.isArray(sent[field]) ? [] : null)])
        // Jira refuses a cleared priority on a saved issue, and would refuse the other edits with it.
        .filter(([field, value]) => !(field === "priority" && value === null)),
    );
    if (Object.keys(update).length)
      await jira(at(key), { method: "PUT", body: JSON.stringify({ fields: update }) });
    // A description Jira changed (or rewrote past recognising) isn't overwritten, nor is the edit dropped: the editor keeps
    // it beside Jira's and asks which to keep (BJ-20).
    if (edited.includes("description") && !("description" in update))
      throw new UserError(DESCRIPTION_CONFLICT);
  }
  async function run(ctx: Context, op: Op) {
    const key = ctx.key;
    switch (op.op) {
      case "fields": {
        if (op.fields.project !== undefined)
          throw new UserError("Jira's API cannot move an issue to another project.");
        // Jira refuses to clear a saved issue's priority; refuse here, before any write, whatever the client sent (R3 G10).
        if (op.fields.priority === null) throw new UserError(PRIORITY_REQUIRED);
        const { labelEdits, descriptionBase, descriptionBaseDigest, ...rest } = op.fields,
          fields = fieldPayload(rest, estimates);
        let edits = labelEdits;
        let observed: Record<string, unknown> | undefined;
        if (ctx.replay) {
          const names = [...Object.keys(fields), ...(labelEdits ? ["labels"] : [])];
          const current = names.length ? (await jira<{ fields?: Record<string, unknown> }>(`${at(key)}?fields=${names.join(",")}`)).fields ?? {} : {};
          observed = current;
          for (const field of Object.keys(fields)) if (sameValue(field, current[field], fields[field])) delete fields[field];
          if (labelEdits) {
            const labels = Array.isArray(current.labels) ? current.labels : [];
            edits = { add: labelEdits.add.filter(label => !labels.includes(label)), remove: labelEdits.remove.filter(label => labels.includes(label)) };
          }
          if (!Object.keys(fields).length && !edits?.add.length && !edits?.remove.length) return;
        }
        // An already-applied replay is settled above, before comparing its old description base.
        if ((descriptionBase !== undefined || descriptionBaseDigest !== undefined) && Object.hasOwn(fields, "description")) {
          const current = observed?.description ?? (await jira(`${at(key)}?fields=description`)).fields?.description,
            squash = (text: string) => text.replace(/\s+/g, " ").trim();
          if (descriptionBase !== undefined && !descriptionBases(current).some((text) => squash(text) === squash(descriptionBase)))
            throw new UserError(DESCRIPTION_CONFLICT);
          // Structural digest catches formatting-only, link-only, table-only, and media-only remote changes.
          if (descriptionBaseDigest !== undefined && current && typeof current === "object" && documentDigest(current) !== descriptionBaseDigest)
            throw new UserError(DESCRIPTION_CONFLICT);
        }
        // Single adds and removes, so labels someone else added meanwhile survive.
        const update = edits && {
          labels: [
            ...edits.add.map((add) => ({ add })),
            ...edits.remove.map((remove) => ({ remove })),
          ],
        };
        // Jira refuses a type in another workflow or hierarchy (Subtask ↔ Task); only Jira's Move can do that.
        const refused = (reason: string) =>
          new UserError(
            `Jira won't change ${key} to ${rest.type}: ${reason} ${JIRA_MESSAGES["move-in-jira"].phrase}`,
          );
        if (Object.keys(fields).length || update?.labels.length)
          await jira(at(key), {
            method: "PUT",
            body: JSON.stringify({ fields, ...(update?.labels.length ? { update } : {}) }),
          }).catch((e) => {
            let reason: string | undefined;
            try {
              if (e instanceof JiraError) reason = JSON.parse(e.body).errors?.issuetype;
            } catch {}
            throw reason ? refused(reason) : e;
          });
        // Jira answers 204 yet keeps the old type for a name it doesn't know.
        if (rest.type) {
          // Another type may follow another workflow.
          movedTo.delete(key);
          const now = (await jira(`${at(key)}?fields=issuetype`)).fields.issuetype?.name;
          if (now !== rest.type) throw refused(`Jira kept it as ${now}.`);
        }
        return;
      }
      case "sprint":
        await moveSprintIssues(jira, [key], op.sprint);
        return;
      case "estimate": {
        const board = estimationBoard?.(key, op.field);
        if (board === undefined) throw new UserError(`${key} is not on a board that estimates with this field.`);
        // Jira's body is a string ("8.0"); an empty value clears the estimate.
        await jira(`/rest/agile/1.0/issue/${encodeURIComponent(key)}/estimation?boardId=${board}`, {
          method: "PUT",
          body: JSON.stringify({ value: op.value === null ? "" : String(op.value) }),
        });
        await keptEstimate(key, op.field, op.value);
        return;
      }
      case "sprint.manage":
        if (key !== sprintWriteKey(op.board)) throw new UserError("Invalid sprint request.");
        return manageSprint(op);
      case "status":
        return transition(key, op.status, ctx.replay);
      case "watcher": {
        await jira(`${at(key)}/watchers${op.add ? "" : `?accountId=${encodeURIComponent(op.id)}`}`, {
          method: op.add ? "POST" : "DELETE",
          ...(op.add ? { body: JSON.stringify(op.id) } : {}),
        });
        return;
      }
      case "attachment.delete": {
        const issue = await jira(`${at(key)}?fields=attachment`);
        if (!issue.fields.attachment?.some((a: any) => String(a.id) === op.id)) return;
        await jira(`/rest/api/3/attachment/${encodeURIComponent(op.id)}`, { method: "DELETE" });
        return;
      }
      case "attachment.add":
        throw new UserError("Upload the attachment before sending this change.");
      case "rank": {
        await jira("/rest/agile/1.0/issue/rank", {
          method: "PUT",
          body: JSON.stringify({
            issues: [key],
            ...(op.after ? { rankAfterIssue: op.after } : { rankBeforeIssue: op.before }),
          }),
        });
        return;
      }
      case "create": {
        const { project, status, ...rest } = op.fields;
        if (!project) throw new UserError("Choose a project before creating the issue.");
        const fields: Record<string, unknown> = {
          ...fieldPayload(rest, estimates),
          project: { key: project },
          issuetype: { name: await typeFor(project, rest.type, rest.parent ?? undefined) },
        };
        // The create sends no empty fields; a replay compares with them, so a clear made since goes to Jira.
        const sent = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null));
        const made = await once(
          op.client,
          (known) => stillThere(`${at(known)}?fields=summary`),
          async () =>
            (
              await jira<{ key: string }>("/rest/api/3/issue", {
                method: "POST",
                body: JSON.stringify({ fields: sent, ...tag(op.client) }),
              })
            ).key,
          async ({ at: since }) => {
            const hit = await taggedIssue(project, op.client!, since);
            if (hit) return { id: hit };
            // Not in search yet: Jira's index may still be behind. Only an intent this old counts as never made.
            if (Date.now() - since < SEARCH_WAIT_MS)
              throw new RetryLater(
                "Jira hasn't confirmed whether an earlier send created this issue yet. It will be sent again shortly.",
              );
          },
          () => sent,
        );
        ctx.created[key] = made.id;
        ctx.key = made.id;
        if (made.replay) {
          ctx.replay = true;
          // A field Jira refuses doesn't keep the job's later steps (status, comments, links) from going.
          await catchUp(made.id, fields, made.data).catch((e) => {
            if (!(e instanceof JiraError && e.status === 400) && !(e instanceof UserError)) throw e;
            ctx.warning = `Jira didn't take the edits made to ${made.id} since it was created: ${e instanceof JiraError ? e.reason : e.message}`;
          });
        }
        if (status)
          await transition(made.id, status, ctx.replay).catch((e) => {
            ctx.warning = `Created ${made.id}, but Jira could not move it to the chosen status: ${e instanceof JiraError ? e.reason : e.message}`;
          });
        // An issue Jira made but dropped the estimate from keeps the number nowhere; say so rather than let it vanish.
        const estimateField = rest.estimate !== undefined && rest.estimate !== null ? estimates()[0] : undefined;
        if (estimateField && !ctx.warning)
          await keptEstimate(made.id, estimateField, rest.estimate!).catch(() => {
            ctx.warning = `Created ${made.id}, but Jira didn't keep its estimate.`;
          });
        return;
      }
      case "delete": {
        // Already gone (deleted in Jira, or by an earlier write): nothing left to do.
        const found = await jira(`${at(key)}?fields=subtasks`).catch((e) => {
          if (e instanceof JiraError && e.status === 404) return null;
          throw e;
        });
        if (!found) return;
        const { subtasks = [] } = found.fields;
        await jira(`${at(key)}?deleteSubtasks=true`, { method: "DELETE" });
        for (const subtask of subtasks) ctx.touched.add(subtask.key);
        return;
      }
      case "comment": {
        // Jira's native reply thread. A parent that never reached Jira, or is gone with no replies left, can't hold one: the reply then posts as a comment rather than being lost.
        const post = (parentId?: string) =>
          jira<{ id: string }>(`${at(key)}/comment`, {
            method: "POST",
            body: JSON.stringify({
              body: op.body,
              ...(parentId ? { parentId: Number(parentId) } : {}),
              ...tag(op.client),
            }),
          });
        const parent = op.parentId && /^\d+$/.test(op.parentId) ? op.parentId : undefined;
        // A resend whose first send reached Jira (the tab closed or lost the answer) gets that comment back (sync D1).
        const comment = await once(
          op.client && `comment:${op.client}`,
          (id) => stillThere(`${at(key)}/comment/${encodeURIComponent(id)}`),
          async () =>
            String(
              (
                await post(parent).catch((e) => {
                  if (
                    parent &&
                    e instanceof JiraError &&
                    e.status === 400 &&
                    /parent comment/i.test(e.body)
                  )
                    return post();
                  throw e;
                })
              ).id,
            ),
          async () => {
            const hit = (await allComments(key)).find((c) => tagged(c.properties, op.client!));
            return hit && { id: String(hit.id) };
          },
        );
        ctx.created[op.ref] = comment.id;
        return;
      }
      case "comment.edit": {
        await jira(`${at(key)}/comment/${encodeURIComponent(op.id)}`, {
          method: "PUT",
          body: JSON.stringify({ body: op.body }),
        });
        return;
      }
      case "comment.delete": {
        await jira(`${at(key)}/comment/${encodeURIComponent(op.id)}`, { method: "DELETE" }).catch(
          (e) => {
            if (!(e instanceof JiraError && e.status === 404)) throw e;
          },
        );
        return;
      }
      case "weblink": {
        // Matched by URL, not globalId: a link added in Jira's UI has another globalId, so a resend would duplicate it (R1-D1).
        const title = op.title || op.url,
          links = (await jira<any[]>(`${at(key)}/remotelink`)).filter(
            (l) => l.object?.url === op.url,
          );
        if (op.remove) {
          for (const link of links)
            await jira(`${at(key)}/remotelink/${encodeURIComponent(link.id)}`, {
              method: "DELETE",
            }).catch((e) => {
              if (!(e instanceof JiraError && e.status === 404)) throw e;
            });
          return;
        }
        if (links.some((l) => (l.object.title || l.object.url) === title)) return;
        const [link] = links;
        await jira(`${at(key)}/remotelink${link ? `/${encodeURIComponent(link.id)}` : ""}`, {
          method: link ? "PUT" : "POST",
          body: JSON.stringify(
            link
              ? {
                  ...(link.globalId ? { globalId: link.globalId } : {}),
                  object: { ...link.object, title },
                }
              : { globalId: op.url, object: { url: op.url, title } },
          ),
        });
        return;
      }
      case "link": {
        const ends = linkEnds(key, op.target, op.kind);
        ctx.touched.add(op.target);
        // A remove reads the issue's links alongside the link type, not after it (R2-issue-fields-D13).
        const read = op.remove
          ? jira<{ fields: { issuelinks?: JiraIssueLinkRow[] } }>(`${at(key)}?fields=issuelinks`)
          : undefined;
        read?.catch(() => {});
        const type = await linkType(op.kind);
        if (!op.remove) {
          // A resent job (an earlier send's answer was lost) or a replayed create may have linked it already.
          if (ctx.replay) {
            const links =
              (await jira<{ fields: { issuelinks?: JiraIssueLinkRow[] } }>(`${at(key)}?fields=issuelinks`)).fields
                .issuelinks ?? [];
            if (
              links.some(
                (l) =>
                  l.type.name === type.name && (l.outwardIssue ?? l.inwardIssue)?.key === op.target,
              )
            )
              return;
          }
          await jira("/rest/api/3/issueLink", {
            method: "POST",
            body: JSON.stringify({
              type: { name: type.name },
              outwardIssue: { key: ends.inward },
              inwardIssue: { key: ends.outward },
            }),
          });
          return;
        }
        const links = (await read!).fields.issuelinks ?? [];
        const outwardFromKey = ends.outward === key;
        const link =
          links.find(
            (l) =>
              l.type.name === type.name &&
              (outwardFromKey ? l.outwardIssue?.key === op.target : l.inwardIssue?.key === op.target),
          ) ??
          links.find(
            (l) => l.type.name === type.name && (l.outwardIssue ?? l.inwardIssue)?.key === op.target,
          );
        if (link)
          await jira(`/rest/api/3/issueLink/${encodeURIComponent(link.id)}`, { method: "DELETE" });
        return;
      }
      default:
        throw new UserError(
          `Lira does not know how to send "${(op as { op?: string }).op}" to Jira.`,
        );
    }
  }

  /**
   * Applies a client's ops in order, then returns Jira's fresh copy of the issue (and of linked issues) either way.
   * `settle: false` skips re-reading the issue itself, for a client that has a later write for it queued (R2-create-D2).
   */
  async function applyOps(
    key: string,
    ops: Op[],
    board?: number,
    settle = true,
    resend = false,
  ): Promise<Written> {
    const ctx: Context = { key, created: {}, touched: new Set(), replay: resend };
    let error: string | undefined;
    // A later op in this job may name a comment an earlier op just created.
    const independent = (op?: Op) => op?.op === "link" || op?.op === "weblink";
    try {
      for (let i = 0; i < ops.length;) {
        // A run of links doesn't depend on itself: send it at once (R1-D101).
        let end = i + 1;
        if (independent(ops[i])) while (independent(ops[end])) end++;
        const comments = new Map(Object.entries(ctx.created).filter(([from]) => from !== key));
        const results = await Promise.allSettled(
          ops.slice(i, end).map((op) => run(ctx, renameCommentIds(op, comments))),
        );
        const failed = results.find((r) => r.status === "rejected");
        if (failed) throw failed.reason;
        i = end;
      }
    } catch (e) {
      // Anything short of a definite refusal (a lost answer, a 5xx, a timeout) may have reached Jira: the same job, with the
      // same client ids, is sent again and reconciled, never dropped and resubmitted as new (sync review 3-1).
      if (!refusedOutright(e)) {
        console.error("[write]", ctx.key, String(e).slice(0, 300));
        return {
          error:
            e instanceof RetryLater
              ? e.message
              : "Jira didn't answer. The change will be sent again shortly.",
          retry: true,
          key,
          created: {},
          others: [],
        };
      }
      error = e instanceof JiraError ? e.reason : (e as UserError).message;
    }
    if (ops[0]?.op === "sprint.manage") return { error, key, created: {}, others: [] };
    error ??= ctx.warning;
    // Property, status, watcher, rank, link and attachment-delete writes already have the optimistic state in the tab:
    // answer once Jira accepts the write and let the tab read Jira's copy apart from its queue (R3-palette-shortcuts-D7).
    // Descriptions, creates, deletes, comments and refused writes still read Jira's copy before answering.
    if (!error && fastReturn(ops)) {
      const unsettled = [...(settle ? [ctx.key] : []), ...ctx.touched];
      return {
        key: ctx.key,
        created: ctx.created,
        others: [],
        ...(unsettled.length ? { unsettled } : {}),
      };
    }
    const reads = Promise.all([
      // The board places only a new issue (issue-store.ts `claim`): an edit to an issue no board holds must not put it on one.
      settle ? refresh(ctx.key, ops.some((op) => op.op === "create") ? board : undefined).catch(() => undefined) : undefined,
      ...[...ctx.touched].map((other) => refresh(other).catch(() => undefined)),
    ]);
    // Jira has the write: a slow read of its copy (a rate limit, a slow Jira) doesn't keep the tab saying "Sending". The read
    // goes on and lands in the mirror; the tab reads the copy again apart from its queue (R3-palette-shortcuts-D7). A refused
    // write, or a bare read (no ops), waits for the copy it rolls back to.
    const settled =
      ops.length && !error
        ? await Promise.race([reads, new Promise<undefined>((r) => setTimeout(r, SETTLE_WAIT))])
        : await reads;
    if (!settled)
      return {
        key: ctx.key,
        created: ctx.created,
        others: [],
        unsettled: [...(settle ? [ctx.key] : []), ...ctx.touched],
      };
    const [fresh, ...touched] = settled;
    const others = touched.flatMap((r) => (r ? [r.issue] : []));
    const gone = [...ctx.touched].filter((_, i) => touched[i] === null);
    // A copy that couldn't be read is read again by the tab, as a slow one is, refused write or not: a refusal settles the same
    // way with or without it, and rolls back once it lands (BJ-352).
    const unread = [...(settle && fresh === undefined ? [ctx.key] : []), ...[...ctx.touched].filter((_, i) => touched[i] === undefined)];
    return {
      error,
      key: ctx.key,
      created: ctx.created,
      others,
      ...(gone.length ? { gone } : {}),
      ...(fresh === undefined ? {} : { issue: fresh?.issue ?? null, full: fresh?.full ?? null }),
      ...(unread.length ? { unsettled: unread } : {}),
    };
  }

  return { applyOps, uploadAttachment };
}
