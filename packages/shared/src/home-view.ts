import { isPersonTab, type PersonTab } from "./people";
import { isScope, type Scope } from "./view-model";

/**
 * Linear's "Default home view" preference (`X3.general.defaultHomeView` in startup-entry.Dt5YDWdY.js), adapted to
 * lira's routes with "Last visited" as the default so existing launch behavior is preserved until changed.
 */
export type DefaultHomeView = "last-visited" | "inbox" | "my-issues" | "all-issues" | "active-issues" | "epics";

export const DEFAULT_HOME_VIEW: DefaultHomeView = "last-visited";

export const HOME_VIEW_LABEL = {
  name: "Default home view",
  description: "Select which view to display when launching Lira",
} as const;

export const HOME_VIEW_OPTIONS = [
  { value: "last-visited", name: "Last visited" },
  { value: "inbox", name: "Inbox" },
  { value: "my-issues", name: "My issues" },
  { value: "all-issues", name: "All issues" },
  { value: "active-issues", name: "Active issues" },
  { value: "epics", name: "Epics" },
] as const satisfies readonly { value: DefaultHomeView; name: string }[];

const VALID_HOME_VIEWS = new Set<string>(HOME_VIEW_OPTIONS.map((o) => o.value));

export function parseHomeView(raw: unknown): DefaultHomeView {
  return typeof raw === "string" && VALID_HOME_VIEWS.has(raw) ? (raw as DefaultHomeView) : DEFAULT_HOME_VIEW;
}

export type LastVisitedPlace =
  | { to: "board"; board: number; scope: Scope }
  | { to: "view"; id: string }
  | { to: "person"; tab: PersonTab }
  | { to: "inbox" }
  | { to: "epics" };

export function parseLastVisited(raw: unknown): LastVisitedPlace | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  switch (v.to) {
    case "inbox":
      return { to: "inbox" };
    case "epics":
      return { to: "epics" };
    case "person":
      return { to: "person", tab: isPersonTab(typeof v.tab === "string" ? v.tab : undefined) ? (v.tab as PersonTab) : "assigned" };
    case "view":
      return typeof v.id === "string" && v.id ? { to: "view", id: v.id } : null;
    case "board":
      return typeof v.board === "number" && Number.isFinite(v.board) && isScope(v.scope)
        ? { to: "board", board: v.board, scope: v.scope }
        : null;
    default:
      return null;
  }
}

export type ResolvedHomePlace =
  | { to: "board"; board: number; scope: Scope }
  | { to: "view"; id: string }
  | { to: "person"; person: null; tab: PersonTab }
  | { to: "inbox" }
  | { to: "epics" };

/** Resolves the configured default home view to a valid destination for root `/`. */
export function resolveHomePlace(
  pref: DefaultHomeView,
  env: {
    lastBoard: number;
    scope: (board: number) => Scope;
    hasBoard: (board: number) => boolean;
    hasView: (id: string) => boolean;
    lastVisited: LastVisitedPlace | null;
  },
): ResolvedHomePlace {
  switch (pref) {
    case "inbox":
      return { to: "inbox" };
    case "epics":
      return { to: "epics" };
    case "my-issues":
      return { to: "person", person: null, tab: "assigned" };
    case "all-issues":
      return { to: "board", board: env.lastBoard, scope: "all" };
    case "active-issues":
      return { to: "board", board: env.lastBoard, scope: "active" };
    case "last-visited": {
      const last = env.lastVisited;
      if (last) {
        if (last.to === "inbox") return { to: "inbox" };
        if (last.to === "epics") return { to: "epics" };
        if (last.to === "person") return { to: "person", person: null, tab: last.tab };
        if (last.to === "view" && env.hasView(last.id)) return { to: "view", id: last.id };
        if (last.to === "board" && env.hasBoard(last.board))
          return { to: "board", board: last.board, scope: last.scope };
      }
      return { to: "board", board: env.lastBoard, scope: env.scope(env.lastBoard) };
    }
  }
}
