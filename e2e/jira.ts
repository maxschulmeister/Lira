import type { FakeJiraInfo } from "./fake-jira";

export type Named = { id: string; name: string };
export type Comment = { id: string; text: string };
/** One changelog item: a field and what it went from and to. */
export type Change = { field: string; from: string | null; to: string | null };
/** What the journeys can change on an issue, as Jira holds it. */
export type IssueState = { summary: string; status: Named; priority: Named | null; comments: Comment[] };
export type Subject = IssueState & { key: string };

/** Every comment a journey writes starts with this, so putting the sandbox back deletes only those. */
export const COMMENT_TAG = "[e2e]";

/** The Jira a journey runs against, read back over its own REST API, so a journey never knows which one it got. */
export type Jira = {
  /** The issue journey number `n` may change, as Jira holds it now. Its changelog counts from here. */
  subject(n: number): Promise<Subject>;
  /** The issue as Jira holds it now. */
  now(key: string): Promise<IssueState>;
  comments(key: string): Promise<Comment[]>;
  /** The changelog items Jira recorded on the issue since `subject` read it, oldest first. */
  changes(key: string): Promise<Change[]>;
  /** A teammate renames the issue in Jira itself, not through the app. */
  renameInJira(key: string, summary: string): Promise<void>;
  /** A teammate sets the issue's labels in Jira itself. */
  labelInJira(key: string, labels: string[]): Promise<void>;
  /** Takes the site off the network until `online()` (the fake only). */
  offline(): Promise<void>;
  online(): Promise<void>;
};

/** The plain text of an ADF node. */
const plain = (node: any): string => node?.text ?? (node?.content ?? []).map(plain).join("");

export type Rest = <T = any>(path: string, init?: RequestInit) => Promise<T>;

export function restJira(base: string, email: string, token: string): Rest {
  return async function rest<T = any>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(base + path, {
      ...init,
      headers: {
        Authorization: `Basic ${btoa(`${email}:${token}`)}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Jira ${init.method ?? "GET"} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  };
}

export const issuePath = (key: string) => `/rest/api/3/issue/${encodeURIComponent(key)}`;

/** Everything a journey reads, over the REST paths any Jira Cloud site answers. `keyFor` names journey n's issue. */
export function readers(rest: Rest, keyFor: (n: number) => string) {
  const baseline = new Map<string, number>();
  const comments = async (key: string): Promise<Comment[]> =>
    (await rest(`${issuePath(key)}/comment?maxResults=100`)).comments.map((c: any) => ({ id: String(c.id), text: plain(c.body) }));
  const now = async (key: string): Promise<IssueState> => {
    const [{ fields }, list] = await Promise.all([rest(`${issuePath(key)}?fields=summary,priority,status`), comments(key)]);
    return {
      summary: fields.summary,
      status: { id: fields.status.id, name: fields.status.name },
      priority: fields.priority ? { id: fields.priority.id, name: fields.priority.name } : null,
      comments: list,
    };
  };
  return {
    comments,
    now,
    async subject(n: number): Promise<Subject> {
      const key = keyFor(n);
      baseline.set(key, (await rest(`${issuePath(key)}/changelog?maxResults=1`)).total);
      return { key, ...(await now(key)) };
    },
    async changes(key: string): Promise<Change[]> {
      const items: Change[] = [];
      for (let startAt = baseline.get(key) ?? 0, last = false; !last; ) {
        const page = await rest(`${issuePath(key)}/changelog?startAt=${startAt}&maxResults=100`);
        for (const history of page.values)
          for (const item of history.items) items.push({ field: item.field, from: item.fromString, to: item.toString });
        startAt += page.values.length;
        last = page.isLast || !page.values.length;
      }
      return items;
    },
    async renameInJira(key: string, summary: string) {
      await rest(issuePath(key), { method: "PUT", body: JSON.stringify({ fields: { summary } }) });
    },
    async labelInJira(key: string, labels: string[]) {
      await rest(issuePath(key), { method: "PUT", body: JSON.stringify({ fields: { labels } }) });
    },
  };
}

export function fakeJira(fake: FakeJiraInfo): Jira {
  const control = (what: string) => fetch(`${fake.api}/__fake/${what}`).then(() => undefined);
  return {
    ...readers(restJira(fake.api, fake.email, fake.token), (n) => `E2E-${n}`),
    offline: () => control("offline"),
    online: () => control("online"),
  };
}
