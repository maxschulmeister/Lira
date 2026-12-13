import type { Issue, Status, User } from "@localboard/shared/issue-model";

const MAX_OBJECT_POOL = 2048;
const MAX_STRING_POOL = 4096;
const MAX_LABELS_POOL = 4096;
const EMPTY_STRINGS: string[] = [];
const EMPTY_NUMBERS: number[] = [];
const EMPTY_USERS: User[] = [];

const stringPool = new Map<string, string>();
const userPool = new Map<string, User>();
const projectPool = new Map<string, { key: string; name: string }>();
const statusPool = new Map<string, Status>();
const boardsPool = new Map<string, number[]>();
const labelsPool = new Map<string, string[]>();
const watchersPool = new Map<string, User[]>();

function intern<T>(pool: Map<string, T>, key: string, value: T, max = MAX_OBJECT_POOL): T {
  const existing = pool.get(key);
  if (existing !== undefined) return existing;
  if (pool.size < max) pool.set(key, value);
  return value;
}

function internString(value: string): string {
  const existing = stringPool.get(value);
  if (existing !== undefined) return existing;
  if (stringPool.size < MAX_STRING_POOL) stringPool.set(value, value);
  return value;
}

function internUser(user: User): User {
  const key = `${user.id}\0${user.name}\0${user.avatar ?? ""}`;
  return intern(userPool, key, user);
}

function internBoards(boards: number[]): number[] {
  if (!boards.length) return EMPTY_NUMBERS;
  return intern(boardsPool, boards.join(","), boards);
}

function internLabels(labels: string[]): string[] {
  if (!labels.length) return EMPTY_STRINGS;
  for (let i = 0; i < labels.length; i++) labels[i] = internString(labels[i]!);
  if (labels.length > 4) return labels;
  return intern(labelsPool, labels.join("\0"), labels, MAX_LABELS_POOL);
}

function internWatchers(watchers: User[]): User[] {
  if (!watchers.length) return EMPTY_USERS;
  const interned = watchers.map(internUser);
  if (interned.length > 3) return interned;
  const key = interned.map((u) => `${u.id}\0${u.name}\0${u.avatar ?? ""}`).join("\x01");
  return intern(watchersPool, key, interned);
}

/**
 * Deduplicates repeated immutable sub-objects (`User`, `Project`, `jiraStatus`, `boards`, `labels`, `watchers`) and
 * repeated scalar strings (`status`, `type`, `priority`, timestamps) on an incoming server `Issue` so 50,000+ mirrored
 * cards share references and stay in V8 fast-properties mode instead of allocating duplicate objects and strings.
 */
export function internIssue(issue: Issue): Issue {
  if (issue.status) issue.status = internString(issue.status);
  if (issue.type) issue.type = internString(issue.type);
  if (issue.priority) issue.priority = internString(issue.priority);
  if (issue.created) issue.created = internString(issue.created);
  if (issue.updated) issue.updated = internString(issue.updated);
  if (issue.resolved) issue.resolved = internString(issue.resolved);
  if (issue.statusSince) issue.statusSince = internString(issue.statusSince);
  if (issue.started) issue.started = internString(issue.started);
  if (issue.due) issue.due = internString(issue.due);
  if (Array.isArray(issue.boards)) issue.boards = internBoards(issue.boards);
  if (Array.isArray(issue.labels)) issue.labels = internLabels(issue.labels);
  if (issue.assignee) issue.assignee = internUser(issue.assignee);
  if (issue.creator) issue.creator = internUser(issue.creator);
  if (issue.project) {
    const p = issue.project;
    issue.project = intern(projectPool, `${p.key}\0${p.name}`, p);
  }
  if (issue.jiraStatus) {
    const s = issue.jiraStatus;
    issue.jiraStatus = intern(statusPool, `${s.id}\0${s.name}\0${s.category}`, s);
  }
  if (Array.isArray(issue.watchers)) issue.watchers = internWatchers(issue.watchers);
  if (Array.isArray(issue.links) && !issue.links.length) issue.links = EMPTY_STRINGS;
  if (Array.isArray(issue.remoteLinks) && !issue.remoteLinks.length) issue.remoteLinks = EMPTY_STRINGS;
  // Avoid `delete` on hot Issue objects so V8 keeps fast hidden-class shapes instead of slow dictionary mode.
  if (Array.isArray(issue.attachments) && !issue.attachments.length) issue.attachments = undefined;
  if (Array.isArray(issue.milestones) && !issue.milestones.length) issue.milestones = undefined;
  if (Array.isArray(issue.relations) && !issue.relations.length) issue.relations = undefined;
  if (issue.linkTitles && !Object.keys(issue.linkTitles).length) issue.linkTitles = undefined;
  if (issue.watching === false) issue.watching = undefined;
  if (issue.due === null) issue.due = undefined;
  return issue;
}
