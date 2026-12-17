import { COMMENT_TAG, issuePath, readers, restJira, type IssueState, type Jira, type Rest } from "./jira";

/** The only site the sandbox journeys run on: the personal sandbox, safe to write. Never a work site. */
const SANDBOX_HOST = "cloudsairaj.atlassian.net";
/** Board 1 on the sandbox holds this issue; every sandbox journey changes it and puts it back. */
export const SANDBOX_BOARD = 1;
const SANDBOX_ISSUE = "SAM1-8";

export type SandboxAuth = { site: string; email: string; token: string };

/** The sandbox account, from SANDBOX_JIRA_EMAIL and SANDBOX_JIRA_TOKEN, in CI and locally alike: a test run never reads
 *  the login keychain. The site is fixed, so the journeys can't reach any other. */
export function sandboxAuth(): SandboxAuth {
  const email = process.env.SANDBOX_JIRA_EMAIL?.trim();
  const token = process.env.SANDBOX_JIRA_TOKEN?.trim();
  if (!email || !token) throw new Error("E2E_JIRA=sandbox needs SANDBOX_JIRA_EMAIL and SANDBOX_JIRA_TOKEN, the sandbox account's email and API token");
  return { site: `https://${SANDBOX_HOST}`, email, token };
}

type Saved = IssueState & { rank: { before: string | null; after: string | null } };

async function saved(rest: Rest, read: (key: string) => Promise<IssueState>, key: string): Promise<Saved> {
  const project = key.split("-")[0]!;
  const [state, order] = await Promise.all([
    read(key),
    rest(`/rest/api/3/search/jql?jql=${encodeURIComponent(`project = ${project} ORDER BY Rank ASC`)}&fields=summary&maxResults=100`),
  ]);
  const keys: string[] = order.issues.map((issue: any) => issue.key);
  const at = keys.indexOf(key);
  return { ...state, rank: { before: keys[at - 1] ?? null, after: keys[at + 1] ?? null } };
}

/** Puts `key` back to `was`: only what differs, so an untouched issue gets no write. */
async function putBack(rest: Rest, read: (key: string) => Promise<IssueState>, key: string, was: Saved) {
  const now = await saved(rest, read, key);
  const known = new Set(was.comments.map((comment) => comment.id));
  for (const comment of now.comments)
    if (!known.has(comment.id) && comment.text.startsWith(COMMENT_TAG))
      await rest(`${issuePath(key)}/comment/${comment.id}`, { method: "DELETE" });
  const fields: Record<string, unknown> = {};
  if (now.summary !== was.summary) fields.summary = was.summary;
  if (now.priority?.id !== was.priority?.id) {
    if (!was.priority) throw new Error(`${key}: Jira can't clear a priority, so its empty priority can't be put back`);
    fields.priority = { id: was.priority.id };
  }
  if (Object.keys(fields).length) await rest(issuePath(key), { method: "PUT", body: JSON.stringify({ fields }) });
  if (now.status.id !== was.status.id) {
    const { transitions } = await rest(`${issuePath(key)}/transitions`);
    const back = transitions.find((transition: any) => transition.to.id === was.status.id);
    if (!back) throw new Error(`${key}: no transition back to ${was.status.name}`);
    await rest(`${issuePath(key)}/transitions`, { method: "POST", body: JSON.stringify({ transition: { id: back.id } }) });
  }
  // Another issue may move a neighbour; the issue itself moved only when neither neighbour is still beside it.
  if (now.rank.before !== was.rank.before && now.rank.after !== was.rank.after) {
    const anchor = was.rank.before ? { rankAfterIssue: was.rank.before } : { rankBeforeIssue: was.rank.after };
    await rest("/rest/agile/1.0/issue/rank", { method: "PUT", body: JSON.stringify({ issues: [key], ...anchor }) });
  }
}

const same = (a: Saved, b: Saved) =>
  a.summary === b.summary &&
  a.priority?.id === b.priority?.id &&
  a.status.id === b.status.id &&
  a.comments.map((comment) => comment.id).join() === b.comments.map((comment) => comment.id).join() &&
  (a.rank.before === b.rank.before || a.rank.after === b.rank.after);

/** The sandbox as a journey's Jira, and `restore`, which puts the journey's issue back as it was when this was called.
 *  Writes from the test side go only to that issue. */
export async function sandboxJira(auth: SandboxAuth): Promise<{ jira: Jira; restore(): Promise<void> }> {
  const any = restJira(auth.site, auth.email, auth.token);
  const rest: Rest = (path, init = {}) => {
    const write = (init.method ?? "GET") !== "GET" && !path.startsWith("/rest/api/3/search/");
    const own = path === issuePath(SANDBOX_ISSUE) || path.startsWith(`${issuePath(SANDBOX_ISSUE)}/`) ||
      (path === "/rest/agile/1.0/issue/rank" && JSON.parse(String(init.body)).issues.join() === SANDBOX_ISSUE);
    if (write && !own) throw new Error(`refusing to write ${init.method} ${path}: the sandbox journeys change only ${SANDBOX_ISSUE}`);
    return any(path, init);
  };
  const read = readers(rest, () => SANDBOX_ISSUE);
  const was = await saved(rest, read.now, SANDBOX_ISSUE);
  const unavailable = () => Promise.reject(new Error("the sandbox can't be taken offline; this journey runs on the fake Jira only"));
  return {
    jira: { ...read, offline: unavailable, online: unavailable },
    async restore() {
      // A write the app sent just before it stopped can still land: put back again until Jira stays put.
      for (let attempt = 0; attempt < 10; attempt++) {
        await putBack(rest, read.now, SANDBOX_ISSUE, was);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (same(await saved(rest, read.now, SANDBOX_ISSUE), was)) return;
      }
      throw new Error(`${SANDBOX_ISSUE} would not go back to how it was`);
    },
  };
}
