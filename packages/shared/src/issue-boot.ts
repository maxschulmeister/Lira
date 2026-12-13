import type { Issue } from "./issue-model";

export const ISSUE_STREAM_TYPE = "application/x-ndjson";
export const ISSUE_BATCH_SIZE = 512;
/** Viewport-first cap for the initial boot frame: enough cards per status column to fill the screen immediately. */
export const INITIAL_BOOT_PER_STATUS = 15;
export const INITIAL_BOOT_MAX = 80;

export type IssueBootFrame =
  | { kind: "initial"; total: number; issues: Issue[] }
  | { kind: "batch"; issues: Issue[] };
