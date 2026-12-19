import { type IssueDraft } from "@lira/shared/issue-model";
/**
 * The screen reducer and lira state machines. The XState machines can be pasted into https://stately.ai/viz.
 * Debug: run `localStorage.setItem("lira:debug","machines")` and reload. The console then logs
 * every event and the state it leads to, and `window.machines` holds the running actors.
 *
 *   ui       transitions for the screen snapshot stored in store.ts (navigation, Escape, overlays, and toolbar).
 *   app      loading the mirror: idle → loading → ready | failed, retry with load
 *   storage  saving local edits: loading → saved ⇄ saving → failed; blocked while read-only
 *   sync     polling Jira properties: fetching → waiting (3s warming, 30s idle, 10s after an error) → fetching
 *   detail   one per issue: idle → loading → loaded | failed
 *   autosave one per description editor: clean → dirty → commit after 600ms of quiet or on flush (blur, unmount)
 *
 * Machines only decide what happens next. The work they trigger (fetching, saving) is passed in by store.ts with
 * `machine.provide(...)`, so these definitions stay free of I/O and can be tested on their own.
 */
import { assign, fromPromise, setup, type InspectionEvent } from "xstate";
import type { AdfDocument } from "@lira/shared/document";
import type { Overlay, View } from "./store";

export type Toolbar = "display" | "filter" | "add-filter" | "advanced";
/** The fields controlled by screen events. */
export type UiContext = {
  board: number;
  view: View;
  selected: string | null;
  /** The selected issue is open, beside the board or as a page. */
  panel: boolean;
  document: string | null;
  mine: boolean;
  /** The Inbox is the main view instead of the board. */
  inbox: boolean;
  sidebarHidden: boolean;
  query: string;
  overlay: Overlay;
  toolbar: Toolbar | null;
  /** The issue the open menu acts on (a sub-issue row, a right-clicked card); null means the selected issue. Cleared with the overlay. */
  target: string | null;
  /** Where a right-click on a card or list row opened Issue options; null opens it under its button. */
  issueOptionsPoint: { x: number; y: number } | null;
  draft: IssueDraft;
  /** Relation operation owned by the open overlay. */
  relation: string;
};
export type UiEvent =
  /** Shows where navigation.ts moved you. A new board resets its search and draft, and closes the toolbar. */
  | ({ type: "navigate" } & Partial<
      Pick<UiContext, "board" | "view" | "selected" | "panel" | "document" | "inbox" | "mine">
    >)
  /** Escape with nothing on top: close the issue, else clear the search, else drop the selection. */
  | { type: "escape" }
  | { type: "sidebar.toggle" }
  | { type: "mine.set"; mine: boolean }
  | { type: "query.set"; query: string }
  | {
      type: "overlay.open";
      overlay: NonNullable<Overlay>;
      draft?: IssueDraft;
      target?: string | null;
      point?: { x: number; y: number };
      kind?: string;
    }
  | { type: "overlay.close" }
  /** ⌘K: opens the palette, or closes it when it is the open overlay. */
  | { type: "palette.toggle" }
  | { type: "toolbar.open"; toolbar: Toolbar }
  | { type: "toolbar.toggle"; toolbar: Toolbar }
  | { type: "toolbar.close" };

const closed = { overlay: null, target: null, issueOptionsPoint: null } as const;

export function transitionUi(context: UiContext, event: UiEvent): Partial<UiContext> {
  const next = uiPatch(context, event);
  const { overlay, document, panel, view, toolbar } = { ...context, ...next };
  return toolbar && (overlay || document || (panel && view === "page")) ? { ...next, toolbar: null } : next;
}

function uiPatch(context: UiContext, event: UiEvent): Partial<UiContext> {
  switch (event.type) {
    case "navigate": {
      const { type: _, ...screen } = event;
      const changed = (screen.board !== undefined && screen.board !== context.board) ||
        (screen.mine !== undefined && screen.mine !== context.mine);
      return changed ? { ...screen, query: "", draft: {}, toolbar: null } : screen;
    }
    case "escape":
      if (context.document) return { document: null };
      if (context.panel) return { panel: false, selected: null };
      if (context.query) return { query: "" };
      return {};
    case "sidebar.toggle":
      return { sidebarHidden: !context.sidebarHidden };
    case "mine.set":
      return { mine: event.mine, inbox: false };
    case "query.set":
      return { query: event.query };
    case "overlay.open":
      return {
        overlay: event.overlay,
        relation: event.kind ?? "related",
        ...(event.draft && { draft: event.draft }),
        ...(event.target !== undefined && { target: event.target }),
        ...(event.point && { issueOptionsPoint: event.point }),
      };
    case "overlay.close":
      return closed;
    case "palette.toggle":
      return context.overlay === "palette" ? closed : { overlay: "palette" };
    case "toolbar.open":
      return { toolbar: event.toolbar };
    case "toolbar.toggle":
      return { toolbar: context.toolbar === event.toolbar ? null : event.toolbar };
    case "toolbar.close":
      return { toolbar: null };
  }
}

/** `load` runs the whole mirror load; store.ts provides it. */
/** Loading retries on its own with backoff (1 s, 2 s, 4 s … up to 30 s), so a server that comes back is picked up without a click (sync D4). */
export const LOAD_RETRY_MS = (attempt: number) => Math.min(30_000, 1000 * 2 ** attempt);
/** How often the boot screen re-reads a first sync's progress. */
export const SYNC_WAIT_MS = 2000;
export type WaitReason = false | "syncing" | "migrating";
/** Thrown by a load that must wait (the first sync is still reading the boards, or a local DB migration is running):
 *  not an error, re-checked every SYNC_WAIT_MS. */
export class StillSyncing extends Error {
  readonly reason: "syncing" | "migrating";
  constructor(message: string, reason: "syncing" | "migrating" = "syncing") {
    super(message);
    this.reason = reason;
  }
}
export const appMachine = setup({
  types: {} as {
    /** `error`: the last failed load's reason, kept while a retry runs so the boot screen never empties (BJ-277); `waiting`:
     *  why it is waiting (StillSyncing). Both clear once a load succeeds. */
    context: { error: string; attempt: number; waiting: WaitReason };
    /** `deadline`: how long this load's boot reads may wait; a test shortens it, the app leaves it to app-load's default. */
    events: { type: "load"; deadline?: number } | { type: "reload" };
  },
  actors: { load: fromPromise<void, { deadline?: number } | undefined>(async () => {}) },
  delays: {
    retry: ({ context }) => (context.waiting ? SYNC_WAIT_MS : LOAD_RETRY_MS(context.attempt - 1)),
  },
}).createMachine({
  id: "app",
  initial: "idle",
  context: { error: "", attempt: 0, waiting: false },
  states: {
    idle: { on: { load: "loading" } },
    loading: {
      invoke: {
        src: "load",
        input: ({ event }) => (event.type === "load" ? { deadline: event.deadline } : undefined),
        onDone: { target: "ready", actions: assign({ attempt: 0, error: "", waiting: false }) },
        onError: {
          target: "failed",
          actions: assign({
            waiting: ({ event }) => (event.error instanceof StillSyncing ? event.error.reason : false),
            attempt: ({ context, event }) =>
              event.error instanceof StillSyncing ? 0 : context.attempt + 1,
            error: ({ event }) =>
              // fetch's own error: the request never got an answer.
              event.error instanceof TypeError
                ? "Can't reach the Lira server."
                : event.error instanceof Error
                  ? event.error.message
                  : "Could not load the Jira mirror.",
          }),
        },
      },
    },
    ready: { on: { reload: "loading" } },
    failed: { after: { retry: "loading" }, on: { load: "loading", reload: "loading" } },
  },
});

/** `save` writes the latest local snapshot; edits made while it runs trigger one more save. */
export const storageMachine = setup({
  types: {} as {
    context: { message?: string; recovered?: boolean; dirty: boolean };
    events:
      | { type: "opened"; message?: string; recovered?: boolean }
      | { type: "blocked"; message: string }
      | { type: "change" }
      | { type: "dismiss" };
  },
  actors: { save: fromPromise<void>(async () => {}) },
}).createMachine({
  id: "storage",
  initial: "loading",
  context: { dirty: false },
  // Loading the app opens the database again, whatever state storage was in.
  on: {
    opened: {
      target: ".saved",
      actions: assign(({ event }) => ({
        message: event.message,
        recovered: event.recovered,
        dirty: false,
      })),
    },
    blocked: {
      target: ".blocked",
      actions: assign(({ event }) => ({
        message: event.message,
        recovered: undefined,
        dirty: false,
      })),
    },
    /** Hides the "some data needed recovery" notice. */
    dismiss: { actions: assign({ recovered: undefined }) },
  },
  states: {
    loading: {},
    saved: { on: { change: "saving" } },
    saving: {
      entry: assign({ dirty: false }),
      invoke: {
        src: "save",
        onDone: [
          { guard: ({ context }) => context.dirty, target: "saving", reenter: true },
          {
            target: "saved",
            actions: assign(({ context }) => ({
              message: context.recovered ? context.message : undefined,
            })),
          },
        ],
        onError: {
          target: "failed",
          actions: assign(({ event }) => ({
            recovered: undefined,
            message:
              event.error instanceof Error
                ? event.error.message
                : "Local changes could not be saved. Keep this tab open and retry.",
          })),
        },
      },
      on: { change: { actions: assign({ dirty: true }) } },
    },
    /** A save failed; the edits are still unsaved, and the next change or a retry saves again. */
    failed: { on: { change: "saving" } },
    /** Saved data could not be read or uses a newer version; editing stays paused until a reload opens it. */
    blocked: {},
  },
});

/** One per description editor. `keepDraft` stores each change for reload recovery; `commit` saves the document. */
export const autosaveMachine = setup({
  types: {} as {
    context: { doc: AdfDocument | null };
    events: { type: "change"; doc: AdfDocument } | { type: "flush" };
  },
  actions: { keepDraft: (_, _doc: AdfDocument) => {}, commit: (_, _doc: AdfDocument | null) => {} },
}).createMachine({
  id: "autosave",
  initial: "clean",
  context: { doc: null },
  states: {
    clean: {
      on: {
        change: {
          target: "dirty",
          actions: [
            assign({ doc: ({ event }) => event.doc }),
            { type: "keepDraft", params: ({ event }) => event.doc },
          ],
        },
      },
    },
    dirty: {
      after: {
        600: {
          target: "clean",
          actions: [
            { type: "commit", params: ({ context }) => context.doc },
            assign({ doc: null }),
          ],
        },
      },
      on: {
        change: {
          target: "dirty",
          reenter: true,
          actions: [
            assign({ doc: ({ event }) => event.doc }),
            { type: "keepDraft", params: ({ event }) => event.doc },
          ],
        },
        flush: {
          target: "clean",
          actions: [
            { type: "commit", params: ({ context }) => context.doc },
            assign({ doc: null }),
          ],
        },
      },
    },
  },
});

let debugging = false;
try {
  debugging = localStorage.getItem("lira:debug") === "machines";
} catch {
  /* no storage, no logging */
}
/** Pass as `inspect` to createActor; logs each event and resulting state when debugging is on. */
export function inspector(name: string) {
  return debugging
    ? (e: InspectionEvent) => {
        if (e.type === "@xstate.snapshot" && "value" in e.snapshot)
          console.debug(`[${name}] ${e.event.type} →`, JSON.stringify(e.snapshot.value));
      }
    : undefined;
}
