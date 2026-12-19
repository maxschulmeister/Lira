import type { Issue, Status, User } from "@lira/shared/issue-model";

const MAX_OBJECT_POOL = 2048;
const MAX_STRING_POOL = 4096;
const MAX_LABELS_POOL = 4096;
const EMPTY_STRINGS: string[] = [];
const EMPTY_NUMBERS: number[] = [];
const EMPTY_USERS: User[] = [];

const stringPool = new Map<string, string>();
const userByIdPool = new Map<string, User>();
const userPool = new Map<string, User>();
const projectByKeyPool = new Map<string, { key: string; name: string }>();
const projectPool = new Map<string, { key: string; name: string }>();
const statusByIdPool = new Map<string, Status>();
const statusPool = new Map<string, Status>();
const singleBoardPool = new Map<number, number[]>();
const boardsPool = new Map<string, number[]>();
const singleLabelPool = new Map<string, string[]>();
const pairLabelPool = new Map<string, Map<string, string[]>>();
let pairLabelCount = 0;
const labelsPool = new Map<string, string[]>();
const singleWatcherPool = new Map<User, User[]>();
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
  const byId = userByIdPool.get(user.id);
  if (byId !== undefined) {
    if (byId.name === user.name && byId.avatar === user.avatar) return byId;
    return intern(userPool, `${user.id}\0${user.name}\0${user.avatar ?? ""}`, user);
  }
  if (userByIdPool.size < MAX_OBJECT_POOL) userByIdPool.set(user.id, user);
  return user;
}

function internProject(project: { key: string; name: string }): { key: string; name: string } {
  const byKey = projectByKeyPool.get(project.key);
  if (byKey !== undefined) {
    if (byKey.name === project.name) return byKey;
    return intern(projectPool, `${project.key}\0${project.name}`, project);
  }
  if (projectByKeyPool.size < MAX_OBJECT_POOL) projectByKeyPool.set(project.key, project);
  return project;
}

function internStatus(status: Status): Status {
  const byId = statusByIdPool.get(status.id);
  if (byId !== undefined) {
    if (byId.name === status.name && byId.category === status.category) return byId;
    return intern(statusPool, `${status.id}\0${status.name}\0${status.category}`, status);
  }
  if (statusByIdPool.size < MAX_OBJECT_POOL) statusByIdPool.set(status.id, status);
  return status;
}

function internBoards(boards: number[]): number[] {
  const len = boards.length;
  if (len === 0) return EMPTY_NUMBERS;
  if (len === 1) {
    const id = boards[0]!;
    const existing = singleBoardPool.get(id);
    if (existing !== undefined) return existing;
    if (singleBoardPool.size < MAX_OBJECT_POOL) singleBoardPool.set(id, boards);
    return boards;
  }
  return intern(boardsPool, boards.join(","), boards);
}

function internLabels(labels: string[]): string[] {
  const len = labels.length;
  if (len === 0) return EMPTY_STRINGS;
  for (let i = 0; i < len; i++) {
    const interned = internString(labels[i]!);
    if (interned !== labels[i]) labels[i] = interned;
  }
  if (len === 1) {
    const first = labels[0]!;
    const existing = singleLabelPool.get(first);
    if (existing !== undefined) return existing;
    if (singleLabelPool.size < MAX_LABELS_POOL) singleLabelPool.set(first, labels);
    return labels;
  }
  if (len === 2) {
    const first = labels[0]!;
    const second = labels[1]!;
    let inner = pairLabelPool.get(first);
    if (inner !== undefined) {
      const existing = inner.get(second);
      if (existing !== undefined) return existing;
      if (pairLabelCount < MAX_LABELS_POOL) {
        inner.set(second, labels);
        pairLabelCount++;
      }
      return labels;
    }
    if (pairLabelCount < MAX_LABELS_POOL) {
      inner = new Map<string, string[]>();
      inner.set(second, labels);
      pairLabelPool.set(first, inner);
      pairLabelCount++;
    }
    return labels;
  }
  if (len > 4) return labels;
  return intern(labelsPool, labels.join("\0"), labels, MAX_LABELS_POOL);
}

function internWatchers(watchers: User[]): User[] {
  const len = watchers.length;
  if (len === 0) return EMPTY_USERS;
  if (len === 1) {
    const first = internUser(watchers[0]!);
    const existing = singleWatcherPool.get(first);
    if (existing !== undefined) return existing;
    if (first !== watchers[0]) watchers[0] = first;
    if (singleWatcherPool.size < MAX_OBJECT_POOL) singleWatcherPool.set(first, watchers);
    return watchers;
  }
  for (let i = 0; i < len; i++) {
    const interned = internUser(watchers[i]!);
    if (interned !== watchers[i]) watchers[i] = interned;
  }
  if (len > 3) return watchers;
  const key = watchers.map((u) => `${u.id}\0${u.name}\0${u.avatar ?? ""}`).join("\x01");
  return intern(watchersPool, key, watchers);
}

function isEmptyRecord(record: Record<string, unknown>): boolean {
  for (const _ in record) return false;
  return true;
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
  if (issue.project) issue.project = internProject(issue.project);
  if (issue.jiraStatus) issue.jiraStatus = internStatus(issue.jiraStatus);
  if (Array.isArray(issue.watchers)) issue.watchers = internWatchers(issue.watchers);
  if (Array.isArray(issue.links) && !issue.links.length) issue.links = EMPTY_STRINGS;
  if (Array.isArray(issue.remoteLinks) && !issue.remoteLinks.length) issue.remoteLinks = EMPTY_STRINGS;
  // Avoid `delete` on hot Issue objects so V8 keeps fast hidden-class shapes instead of slow dictionary mode.
  if (Array.isArray(issue.attachments) && !issue.attachments.length) issue.attachments = undefined;
  if (Array.isArray(issue.milestones) && !issue.milestones.length) issue.milestones = undefined;
  if (Array.isArray(issue.relations) && !issue.relations.length) issue.relations = undefined;
  if (issue.linkTitles && isEmptyRecord(issue.linkTitles)) issue.linkTitles = undefined;
  if (issue.watching === false) issue.watching = undefined;
  if (issue.due === null) issue.due = undefined;
  return issue;
}
