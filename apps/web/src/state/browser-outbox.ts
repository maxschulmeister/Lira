import { pollWriteReceipt, fetchWriteEndpoint } from "@lira/shared/write-transport";
import { readStored } from "../lib/browser-storage";
import { apiURL, fetchApi, profileKey } from "../lib/profile";
import { prepareOps, uploadingIn } from "./jira-media";
import { createOutbox, type OutboxEvents } from "./outbox";
import { sprintBoardOfWrite, sprintWriteKey, type Op, type SprintCommand, type SprintWrite } from "@lira/shared/jira-ops";
import { get, set } from "./store";
import { forgetWriteReceipt, rememberWriteReceipt, writeReceiptIds, writeStatusURL } from "./write-receipts";

const tabId = crypto.randomUUID();
type IssueWriteEffects = Pick<OutboxEvents, "uploadsOnly" | "answered" | "moved"> & {
  /** The board list changed for a reason the tab knows: its own sprint write answered (qa-planning-4). */
  boardsChanged?: () => void;
};
let issueEffects: IssueWriteEffects & { beforeRecovered: (answer: import("./outbox").Answer) => Promise<void> };
const recovering = new Map<string, string>();
const sprintQueuePrefix = () => `${profileKey("lira-sprint-write")}:`;
const sprintQueueItem = (id: string) => sprintQueuePrefix() + id;
function stagedSprints(): SprintWrite[] {
  try {
    const prefix = sprintQueuePrefix();
    return Object.keys(localStorage).filter(key => key.startsWith(prefix)).flatMap((key) => {
      const write = readStored<SprintWrite | null>(key, (value) => value as SprintWrite | null, null);
      return write?.op === "sprint.manage" && key === sprintQueueItem(write.client) ? [write] : [];
    });
  } catch {
    return [];
  }
}

const UNREACHABLE = "Can't reach the Lira server. Your edits are kept locally — retrying…";
const writes = createOutbox(
  {
    post: (key, body, accepted, progress) => {
      const id = "requestId" in body && typeof body.requestId === "string" ? body.requestId : undefined;
      if (id) rememberWriteReceipt(id);
      if (id && "accepted" in body && body.accepted === true) {
        accepted?.();
        return pollWriteReceipt(writeStatusURL(id), fetch, progress);
      }
      const board = sprintBoardOfWrite(key);
      const url = board === undefined ? `/api/issues/${encodeURIComponent(key)}/ops` : `/api/boards/${board}/sprints`;
      return fetchWriteEndpoint(apiURL(url), {
        method: "POST", headers: { "Content-Type": "application/json", ...(id ? { "X-Lira-Write-Id": id } : {}) },
        body: JSON.stringify(body),
      }, fetch, accepted, progress);
    },
    prepare: (key, ops) => prepareOps(key, ops),
    uploading: (ops) => uploadingIn(ops),
    clock: {
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },

  },
  {
    pending: (count) => set({ pendingWrites: count }),
    status: (perf) => set({ perf }),
    // The save status carries it in the error colour while the write retries, and drops it once the server answers (R3-chrome-D1).
    unreachable: (key) => {
      if (key) set({ writeError: { key, text: UNREACHABLE, retrying: true } });
      else if (get().writeError?.text === UNREACHABLE) set({ writeError: null });
    },
    retrying: (key, text, shown) =>
      set({
        perf: text,
        ...(shown ? { writeError: { key, text, retrying: true } } : {}),
      }),
    uploadsOnly: (key) => issueEffects.uploadsOnly(key),
    answered: async (answer) => {
      if (answer.ops[0]?.op === "sprint.manage") {
        if (answer.requestId) {
          try { localStorage.removeItem(sprintQueueItem(answer.requestId)); } catch {}
          forgetWriteReceipt(answer.requestId);
        }
        const text = answer.result.error;
        set({
          pendingWrites: writes.pending(),
          ...(text ? { writeError: { key: "Sprint", text } }
            : get().writeError?.key === "Sprint" ? { writeError: null } : {}),
        });
        // Its own result, not a push: the server may not read Jira's new sprint state in time to notify (qa-planning-4).
        issueEffects.boardsChanged?.();
        return;
      }
      if (answer.requestId && recovering.delete(answer.requestId) &&
        ![...recovering.values()].some(key => writes.currentKey(key) === writes.currentKey(answer.key)))
        await issueEffects.beforeRecovered(answer);
      issueEffects.answered(answer);
    },
    moved: (from, to) => issueEffects.moved(from, to),
  },
);

// A queued write waiting on an unreachable server goes as soon as the browser is back online, not at its next 5 s try (R3-chrome-D2).
if (typeof addEventListener === "function") addEventListener("online", () => {
  writes.retryNow();
});

export function connectBrowserOutbox(effects: typeof issueEffects) {
  issueEffects = effects;
  return {
    writes,
    async recoverWrites() {
      const keys = new Set<string>();
      // Receipts contain no operations. Reopen the server's immutable request even when its response was lost on reload.
      for (const id of writeReceiptIds()) {
        const response = await fetchApi(`/api/writes/${encodeURIComponent(id)}/request`);
        if (response.status === 404) { forgetWriteReceipt(id); continue; }
        if (!response.ok) throw new Error("Could not recover saved Jira writes.");
        const input: { kind: string; key: string; ops?: Op[]; board?: number } = await response.json();
        if (input.kind === "ops" && input.ops) {
          if (input.ops[0]?.op !== "sprint.manage") {
            keys.add(input.key);
            recovering.set(id, input.key);
          }
          writes.restore(id, input.key, input.ops, input.board);
        }
      }
      for (const op of stagedSprints()) writes.stage(op.client, sprintWriteKey(op.board), [op]);
      return keys;
    },

  };
}

export const {
  currentKey,
  firstKey,
  has: hasPendingWrite,
  holdsDelete: holdsCommentDelete,
  holdsDeletes: holdsCommentDeletes,
  creating: creatingIssue,
  retryNow: retryWritesNow,
} = writes;

export const draftEditorId = () => tabId;

export function queueSprintWrite(board: number, command: SprintCommand, client: string = crypto.randomUUID()) {
  const op: SprintWrite = { op: "sprint.manage", board, command, client };
  // Until the local server accepts the command, the outbox can resend it with the same request ID after reload.
  try { localStorage.setItem(sprintQueueItem(client), JSON.stringify(op)); } catch {}
  // One command per `client`: a submit that reaches here twice (a double click on a closing dialog) is the first one.
  writes.stage(client, sprintWriteKey(board), [op]);
  writes.flush();
}
