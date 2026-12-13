/** What the fixture server (scripts/fixture-server.ts) accepts on its control endpoints, shared with the e2e harness. */
import type { Op } from "@lira/shared/jira-ops";
import type { PullRequest } from "@lira/shared/pull-requests";

/** `POST /__fixture`: resets the fake Jira. Every field left out resets to its default. */
/** A catalog fix version: its name, or its name with the dates and state Jira lists it with. */
export type FixtureVersion =
  | string
  | { name: string; description?: string; startDate?: string; releaseDate?: string; released?: boolean; archived?: boolean };
export type FixtureSettings = Partial<{
  serverWrites: boolean;
  sprints: boolean | "available";
  /** Jira accepts writes and uploads; without it every op answers 405 and none is recorded. */
  writable: boolean;
  /** Jira keeps field edits (summary, priority, assignee, labels, due, milestones), so the mirror reads them back. */
  jiraEdits: boolean;
  /** Issue keys whose Jira rank field is null in the mirror. */
  unrankedIssues: string[];
  /** Jira keeps comments posted, edited and deleted from the app. */
  jiraComments: boolean;
  /** Jira accepts new issues. */
  createSuccess: boolean;
  /** Jira refuses ops of these kinds ("fields", "comment", "create", "weblink"...), fields ops naming these fields
   *  ("summary", "parent"), or "upload" for attachment uploads, with `refuseText`. */
  refuse: string[];
  refuseText: string;
  clientFailures: number;
  detailFailures: number;
  syncErrors: string[];
  syncingReads: number;
  streaming: number;
  includeMedia: boolean;
  mediaInComment: boolean;
  mediaFailure: number;
  contentFailure: number;
  unmappedMedia: boolean;
  mediaDelay: number;
  mediaVariant: string;
  threadedComments: boolean;
  distinctCreator: boolean;
  subtask: boolean;
  epics: boolean;
  remoteSearchIssues: boolean;
  crossLinks: boolean;
  bulk: number;
  bulkVariety: number;
  /** Two boards with 3,100 issues, long descriptions, and comment threads for search timing. */
  searchCorpus: boolean;
  /** VB-shaped 7-column Kanban board seeded with this many realistic issues (e.g. 3100) and saved views. */
  vbBoard: number;
  sharedBoards: boolean;
  /** `GET /api/boards/available` answers 503 so tests can exercise the paste-a-link fallback. */
  availableBoardsFailure: boolean;
  /** Boots the fixture in unconfigured setup mode until `POST /api/setup/complete` finishes. */
  needsSetup: boolean;
  history: Record<string, unknown[]>;
  historyDelay: number;
  smartLinks: boolean;
  pullRequests: boolean;
  pullRequestDelay: number;
  /** The site's catalog in `/api/options`, beyond the values the issues hold. `versions` are project TEST's fix versions
   *  (Linear's milestones), with ids "10000", "10001"... in order: a name, or a name with Jira's version dates. */
  catalog: Partial<{ priorities: string[]; labels: string[]; users: string[]; versions: FixtureVersion[] }>;
  /** Issues already on fix versions, by key: the catalog's version names. */
  milestones: Record<string, string[]>;
  inboxExtra: number;
  inboxExtraUnread: boolean;
  inboxRichOutside: boolean;
  /** A Confluence page row first in the feed, read, whose group folds this many comments, replies and edits. */
  inboxPage: number;
  inboxFail: boolean;
  /** The next this many inbox writes answer 503 `retry`, as the server does when Jira gave no answer (nothing changes). */
  inboxNoAnswer: number;
  inboxDelay: number;
  inboxWriteDelays: number[];
}>;

/** `POST /__fixture/refuse`: turns Jira's refusals on or off mid-test (see `refuse` above). */
export type Refusal = { refuse?: string[]; refuseText?: string };

/** `POST /__fixture/retry`: the next `count` op sends answer 503 `retry`, as the server does when Jira didn't answer.
 *  `applied`: Jira made the change anyway and only its answer was lost, so the resend must not make it twice.
 *  `uploads`: the next `count` uploads instead (applied: Jira attached the file). */
export type Unanswered = { count: number; applied?: boolean; uploads?: boolean };

/**
 * `POST /__fixture/jira`: someone changes an issue in Jira, and the server tells open tabs ("changed"), as its poll does.
 * An unknown `key` with a `summary` is a new issue made in Jira. Answers `{ commentId }` when it added a comment.
 */
export type JiraChange = {
  key: string;
  summary?: string;
  /** A status id: "backlog", "todo", "doing", "review" or "done". */
  status?: string;
  priority?: string;
  /** A person id ("alex", "priya", "audit-me"), or null to unassign. */
  assignee?: string | null;
  labels?: string[];
  /** Jira's due date as its field holds it ("2026-12-20"), or null to clear it. */
  due?: string | null;
  /** Plain text (blank lines split paragraphs) or an ADF document. */
  description?: string | object;
  /** A comment someone else posts in Jira; `author` defaults to "Alex". */
  comment?: { body: string; author?: string };
  /** Deletes the comment with this id. */
  deleteComment?: string;
  /** Deletes the issue (and its subtasks) in Jira. */
  delete?: boolean;
  /** The server hasn't polled the change yet: open tabs aren't told, so an edit they make starts from the old copy. */
  unseen?: boolean;
};

/** `POST /__fixture/inbox`: a new notification lands in Jira's bell as its issue's group head. */
export type InboxPush = {
  n: number;
  key: string;
  title: string;
  type?: string;
  message: string;
  category?: "direct" | "watching";
  read?: boolean;
  /** Who acted, when not the message's first word. */
  actor?: string;
  comment?: string;
  commentId?: string;
  /** A Confluence page notification (no work item key) instead of an issue's. */
  page?: boolean;
};

/** `POST /__fixture/pull-request`: updates a pull request's status (e.g. merged on GitHub) and tells open tabs ("changed"). */
export type PullRequestChange = {
  key: string;
  /** Which PR URL to update (defaults to the issue's first PR). */
  url?: string;
  status: PullRequest["status"];
  /** Also attach the PR URL as a manual remote link on the issue (exercises fallback-link precedence). */
  manualLink?: boolean;
};

/** One write the app sent to Jira: the ops for one issue, as `GET /__fixture` lists them. */
export type JiraWrite = { key: string; ops: Op[] };
/** One API request the fixture answered, as `GET /__fixture` lists them (not saved views, events, avatars or board edits).
 *  `body` is the JSON the app sent, kept for inbox writes and issue ops. */
export type FixtureRequest = { method: string; path: string; status: number; body?: unknown };
/** One file Jira received from the app, as `GET /__fixture` lists them. */
export type FixtureUpload = { key: string; id: string; mediaId: string; name: string; type: string; size: number; client?: string };
