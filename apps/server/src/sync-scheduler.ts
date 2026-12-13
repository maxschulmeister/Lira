import type { PullRequest } from "@lira/shared/pull-requests";

/** How often each background read runs while a visible tab is connected (`active`) and while none is (`idle`: hidden tabs or none). */
export type Cadence = { active: number; idle: number };
export const cadence = (c: Cadence, active: boolean) => (active ? c.active : c.idle);

/** Every background Jira and GitHub read's timing, in one place: the mirror's loops read `SYNC_POLICY`, and the call-budget
 *  simulator (sync-simulator.ts) runs the same loops under it and under `LEGACY_POLICY`, the timings before calls were halved. */
export type SyncPolicy = {
  /** Board incremental sync with a visible tab: steps up on quiet cycles, back to the first on a change or heat. The last step plus
   *  one cycle's requests bounds how late a change made in Jira reaches the board (≤ 60s). */
  boardBackoffMs: readonly number[];
  /** Board incremental sync with no visible tab. A tab turning visible wakes it at once. */
  boardIdleMs: number;
  /** The board backoff step a remote change sends a board back to (a write or a tab turning visible sends it to the first). */
  boardChangedStep: number;
  /** Each board backs off on its own changes, not every board on any board's. */
  perBoardBackoff: boolean;
  /** InboxPulse with a visible tab: steps up while the inbox is quiet, back to the first when it moves or a tab turns visible. */
  inboxBackoffMs: readonly number[];
  /** InboxPulse with only hidden tabs: still under a minute, for desktop notifications. */
  inboxHiddenMs: number;
  /** InboxPulse with no tab: keeps the inbox cache warm. */
  inboxIdleMs: number;
  /** Deleted-issue count probe, per board. */
  probeMs: Cadence;
  /** Jira development-index probe (which board issues link pull requests), per board. */
  prProbeMs: Cadence;
  /** GitHub GraphQL search for changed pull requests. */
  githubPollMs: Cadence;
  /** How long a manually linked pull request's GitHub read stays fresh, by its state. Merged is final. */
  manualPrTtlMs: { merged: number; declined: number; other: number };
  /** Open issue `fields=updated` check backoff. */
  openIssueBackoffMs: readonly number[];
  /** Open issue `/remotelink` read cadence (Jira doesn't move `updated` when a web link is added). */
  remoteLinkCadenceMs: number;
  /** An open issue a board holds reads its own `fields=updated` only at the slowest backoff step: the board's sync reads it as fast,
   *  and the slow read still catches what the board can't (the issue deleted, or moved off the board). */
  openIssueTrustsBoard: boolean;
  /** A tab connecting within this long after the last one left (an issue panel switch reopens the event stream) only heats its
   *  open issue, not the boards or the inbox. 0: every visible connect heats the boards. */
  reconnectGraceMs: number;
  /** The first visible tab after none wakes InboxPulse too, off its hidden or no-tab cadence. */
  returnWakesInbox: boolean;
  /** Enrichment re-reads an issue updated in the last 15 minutes (web links added right after an edit): the gap since its last
   *  read grows with the issue's age, from `min` to `max`. */
  recentRecheckMs: { min: number; max: number };
  /** That re-read is its web links alone (`/remotelink`), not its watchers and status history too. */
  recentRecheckLinksOnly: boolean;
};

/** The timings before calls were halved, kept for the simulator's before/after comparison. */
export const LEGACY_POLICY: SyncPolicy = {
  boardBackoffMs: [5_000, 10_000, 20_000, 45_000, 60_000],
  boardIdleMs: 120_000,
  boardChangedStep: 0,
  perBoardBackoff: false,
  inboxBackoffMs: [10_000],
  inboxHiddenMs: 10_000,
  inboxIdleMs: 60_000,
  probeMs: { active: 120_000, idle: 120_000 },
  prProbeMs: { active: 120_000, idle: 120_000 },
  githubPollMs: { active: 30_000, idle: 30_000 },
  manualPrTtlMs: { merged: 60_000, declined: 60_000, other: 60_000 },
  openIssueBackoffMs: [5_000, 10_000, 20_000, 45_000],
  remoteLinkCadenceMs: 60_000,
  openIssueTrustsBoard: false,
  reconnectGraceMs: 0,
  returnWakesInbox: false,
  recentRecheckMs: { min: 60_000, max: 60_000 },
  recentRecheckLinksOnly: false,
};

export const SYNC_POLICY: SyncPolicy = {
  boardBackoffMs: [5_000, 10_000, 20_000, 35_000, 50_000],
  boardIdleMs: 300_000,
  boardChangedStep: 1,
  perBoardBackoff: true,
  inboxBackoffMs: [10_000, 15_000],
  inboxHiddenMs: 15_000,
  inboxIdleMs: 300_000,
  probeMs: { active: 300_000, idle: 900_000 },
  prProbeMs: { active: 300_000, idle: 900_000 },
  githubPollMs: { active: 120_000, idle: 600_000 },
  manualPrTtlMs: { merged: Infinity, declined: 6 * 3600_000, other: 300_000 },
  openIssueBackoffMs: [5_000, 10_000, 20_000, 45_000],
  remoteLinkCadenceMs: 180_000,
  openIssueTrustsBoard: true,
  reconnectGraceMs: 10_000,
  returnWakesInbox: true,
  recentRecheckMs: { min: 60_000, max: 180_000 },
  recentRecheckLinksOnly: true,
};

export type JiraCallKind = "board" | "openIssue" | "remoteLink" | "probe" | "prProbe" | "inbox";

/** InboxPulse's wait: the visible-tab backoff, the hidden-tab cadence, or the no-tab one. */
export const inboxDelay = (
  policy: SyncPolicy,
  backoff: ReturnType<typeof createBackoff>,
  clients: { any: boolean; active: boolean },
) => (clients.active ? backoff.delay(true) : clients.any ? policy.inboxHiddenMs : policy.inboxIdleMs);

/** Whether a visible tab connecting heats the boards: a tab turning visible does, an issue panel switch (the same tab's event
 *  stream reopening within the grace) doesn't. */
export const connectHeats = (policy: SyncPolicy, at: { hadActive: boolean; lastActiveGoneAt: number; now: number }) =>
  policy.reconnectGraceMs === 0 || (!at.hadActive && at.now - at.lastActiveGoneAt >= policy.reconnectGraceMs);
/** Whether a tab connecting wakes InboxPulse: the first tab after none, unless it's one reconnecting within the grace. */
export const connectWakesInbox = (policy: SyncPolicy, at: { hadClients: boolean; lastClientGoneAt: number; now: number }) =>
  !at.hadClients && (policy.reconnectGraceMs === 0 || at.now - at.lastClientGoneAt >= policy.reconnectGraceMs);

/** How long a manual pull request's GitHub read stays fresh. */
export const manualPrTtl = (policy: SyncPolicy, status: PullRequest["status"] | undefined) =>
  status === "merged" ? policy.manualPrTtlMs.merged : status === "declined" ? policy.manualPrTtlMs.declined : policy.manualPrTtlMs.other;

/** Recently updated issues (within this long) have their enrichment re-read on `recentRecheckMs`. */
export const RECENT_WINDOW_MS = 15 * 60_000;
/** Whether an issue Jira updated at `updated` and enrichment last read at `synced` is due again: its gap grows with its age. */
export function recentlyTouchedDue(policy: SyncPolicy, updated: number, synced: number, now: number) {
  const age = synced - updated;
  if (age >= RECENT_WINDOW_MS) return false;
  const gap = Math.min(policy.recentRecheckMs.max, Math.max(policy.recentRecheckMs.min, age));
  return now - synced > gap;
}

/** Adaptive backoff timer: fast right after writes, focus, or remote changes; steps up when nothing moves. */
export function createBackoff(steps: readonly number[], idleMs: number, changedStep = 0) {
  let index = 0;
  return {
    heat() {
      index = 0;
    },
    onResult(changed: boolean) {
      index = changed ? Math.min(index, changedStep) : Math.min(index + 1, steps.length - 1);
    },
    delay(active: boolean) {
      return active ? (steps[index] ?? steps[steps.length - 1] ?? idleMs) : idleMs;
    },
    step() {
      return index;
    },
  };
}

/** When each board's incremental sync is next due. With `perBoardBackoff` each board steps up and resets on its own changes;
 *  without, every board shares one backoff and syncs together. */
export function createBoardSchedule(policy: SyncPolicy, now: () => number = () => Date.now()) {
  const entries = new Map<number, { backoff: ReturnType<typeof createBackoff>; nextAt: number; recordedAt: number }>();
  const entry = (board: number) => {
    const id = policy.perBoardBackoff ? board : 0;
    let found = entries.get(id);
    if (!found)
      entries.set(id, (found = {
        backoff: createBackoff(policy.boardBackoffMs, policy.boardIdleMs, policy.boardChangedStep),
        nextAt: 0,
        recordedAt: 0,
      }));
    return found;
  };
  return {
    /** The boards due now. */
    due: (boards: readonly number[]) => boards.filter((board) => entry(board).nextAt <= now()),
    /** Each synced board's outcome, and when it is next due. */
    record(results: readonly (readonly [board: number, changed: boolean])[], active: boolean) {
      const changed = new Map<ReturnType<typeof entry>, boolean>();
      for (const [board, moved] of results) changed.set(entry(board), (changed.get(entry(board)) ?? false) || moved);
      for (const [e, moved] of changed) {
        e.backoff.onResult(moved);
        e.recordedAt = now();
        e.nextAt = e.recordedAt + e.backoff.delay(active);
      }
    },
    /** A visible tab is back without heating (it left only for a moment): each board is due when it would have been had the tab
     *  stayed, not on the no-tab delay a sync that ended meanwhile set. */
    activate() {
      for (const e of entries.values()) e.nextAt = Math.min(e.nextAt, Math.max(now(), e.recordedAt + e.backoff.delay(true)));
    },
    /** Back to the first step on every board: due now when `immediate`, else once the current wait ends. */
    heat(immediate: boolean) {
      for (const e of entries.values()) {
        e.backoff.heat();
        if (immediate) e.nextAt = now();
      }
    },
    msUntilNext(boards: readonly number[]) {
      const next = Math.min(...boards.map((board) => entry(board).nextAt));
      return Number.isFinite(next) ? Math.max(0, next - now()) : policy.boardIdleMs;
    },
    /** The next board's wait, for the sync stats. */
    delay(boards: readonly number[], active: boolean) {
      return Math.min(...boards.map((board) => entry(board).backoff.delay(active)));
    },
  };
}

type OpenIssueEntry = {
  step: number;
  nextCheckAt: number;
  nextRemoteLinksAt: number;
  /** When the issue's own `fields=updated` read is due (`readDue`): never more than the slowest step after the last one. */
  nextReadAt: number;
};

/** Per-issue adaptive schedule for open detail panels: backs off when `updated` is quiet and throttles `/remotelink` reads. A
 *  check that skips the issue's own read (a board's sync reads it) still makes it due within the slowest step. */
export function createOpenIssueSchedule(
  now: () => number = () => Date.now(),
  steps: readonly number[] = SYNC_POLICY.openIssueBackoffMs,
  remoteLinkCadenceMs = SYNC_POLICY.remoteLinkCadenceMs,
) {
  const entries = new Map<string, OpenIssueEntry>();
  const slowest = steps[steps.length - 1] ?? 45_000;

  function syncOpen(openKeys: ReadonlySet<string>) {
    const t = now();
    for (const key of entries.keys()) {
      if (!openKeys.has(key)) entries.delete(key);
    }
    for (const key of openKeys) {
      if (!entries.has(key)) {
        // Opening an issue already reads details + remote links via `details.read`, so remote links wait a full cadence.
        // Its first check reads the issue from Jira, and runs at once: an issue Jira no longer has (deleted there, or moved
        // off every board) leaves the mirror a moment after it opens rather than one step later (D1).
        entries.set(key, {
          step: 0,
          nextCheckAt: t,
          nextRemoteLinksAt: t + remoteLinkCadenceMs,
          nextReadAt: t,
        });
      }
    }
  }

  return {
    syncOpen,
    due(openKeys: ReadonlySet<string>) {
      syncOpen(openKeys);
      const t = now();
      const ready: { key: string; checkRemoteLinks: boolean; readDue: boolean }[] = [];
      for (const [key, entry] of entries) {
        if (entry.nextCheckAt <= t) {
          ready.push({ key, checkRemoteLinks: entry.nextRemoteLinksAt <= t, readDue: entry.nextReadAt <= t });
        }
      }
      return ready;
    },
    /** `read`: the check read the issue's `updated` from Jira (not only the mirror's). */
    record(key: string, changed: boolean, checkedRemoteLinks: boolean, read = true) {
      const entry = entries.get(key);
      if (!entry) return;
      const t = now();
      entry.step = changed ? 0 : Math.min(entry.step + 1, steps.length - 1);
      if (read) entry.nextReadAt = t + slowest;
      entry.nextCheckAt = Math.min(t + (steps[entry.step] ?? slowest), entry.nextReadAt);
      if (checkedRemoteLinks) entry.nextRemoteLinksAt = t + remoteLinkCadenceMs;
    },
    heat(key?: string, immediate = false) {
      const t = now();
      const at = immediate ? t : t + (steps[0] ?? 5_000);
      if (key !== undefined) {
        const entry = entries.get(key);
        if (!entry) return;
        entry.step = 0;
        entry.nextCheckAt = Math.min(at, entry.nextReadAt);
        return;
      }
      for (const entry of entries.values()) {
        entry.step = 0;
        entry.nextCheckAt = Math.min(at, entry.nextReadAt);
      }
    },
    msUntilNext(openKeys: ReadonlySet<string>, maxWaitMs = 60_000) {
      syncOpen(openKeys);
      if (!entries.size) return maxWaitMs;
      const t = now();
      let earliest = Infinity;
      for (const entry of entries.values()) {
        if (entry.nextCheckAt < earliest) earliest = entry.nextCheckAt;
      }
      return Math.max(250, Math.min(maxWaitMs, earliest - t));
    },
  };
}

/** Lightweight rolling telemetry for measuring Jira pull rates and SSE push efficiency. */
export function createSyncTelemetry(now: () => number = () => Date.now()) {
  const startedAt = now();
  const jiraTotal: Record<JiraCallKind, number> = {
    board: 0,
    openIssue: 0,
    remoteLink: 0,
    probe: 0,
    prProbe: 0,
    inbox: 0,
  };
  const recent: { at: number; kind: JiraCallKind }[] = [];
  let sseDeltaPushes = 0;
  let sseFallbackPings = 0;
  let httpPropertyPolls = 0;
  let bootCacheHits = 0;
  let bootCacheMisses = 0;

  function prune(t: number) {
    const cutoff = t - 60_000;
    while (recent.length && recent[0]!.at < cutoff) recent.shift();
  }

  return {
    recordJira(kind: JiraCallKind) {
      const t = now();
      jiraTotal[kind]++;
      recent.push({ at: t, kind });
      prune(t);
    },
    recordSseDelta() {
      sseDeltaPushes++;
    },
    recordSseFallback() {
      sseFallbackPings++;
    },
    recordHttpPoll() {
      httpPropertyPolls++;
    },
    recordBootCache(hit: boolean) {
      if (hit) bootCacheHits++;
      else bootCacheMisses++;
    },
    snapshot(extra: { boardDelayMs: number; activeClients: number; openIssues: number }) {
      const t = now();
      prune(t);
      const lastMinuteByKind: Record<JiraCallKind, number> = {
        board: 0,
        openIssue: 0,
        remoteLink: 0,
        probe: 0,
        prProbe: 0,
        inbox: 0,
      };
      for (const item of recent) lastMinuteByKind[item.kind]++;
      return {
        uptimeSeconds: Math.round((t - startedAt) / 1000),
        jiraRequestsLastMinute: recent.length,
        jiraRequestsLastMinuteByKind: lastMinuteByKind,
        jiraRequestsTotal: { ...jiraTotal },
        hop1: {
          sseDeltaPushes,
          sseFallbackPings,
          httpPropertyPolls,
          bootCacheHits,
          bootCacheMisses,
        },
        scheduler: extra,
      };
    },
  };
}
