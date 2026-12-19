import type { Issue } from "./issue-model";

export type MigrationStatus = {
  label: string;
  completed: number;
  total: number;
};

export type SyncHealth = {
  errors: string[];
  syncing: { board: number; loaded: number; total: number }[];
  migrating?: MigrationStatus;
};

export type PropertyProgress = {
  total: number;
  pending: number;
  completed: number;
  errors: number;
};

export type PropertyEntries = Record<string, Issue & { errors?: string[] }>;

export type PropertyPoll = {
  revision: number;
  progress: PropertyProgress;
  sync: SyncHealth;
} & (
  | { kind: "snapshot"; entries: PropertyEntries }
  | { kind: "delta"; entries: PropertyEntries; removed: string[] }
  | { kind: "unchanged" }
);

/** Small mirror update pushed directly inside an SSE `delta` frame; `prevRevision` lets the client check continuity. */
export type SseDeltaPayload = Extract<PropertyPoll, { kind: "delta" | "unchanged" }> & {
  prevRevision: number;
};

/** Wire payload delivered over `/api/events`. */
export type ServerEvent = "changed" | "inbox" | "boards" | "views" | "user-state" | { event: "delta"; data: string };
