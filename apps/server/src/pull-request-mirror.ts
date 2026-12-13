import type { Database } from "bun:sqlite";
import type { IssueProjection } from "./issue-projection";
import type { IssueStore } from "./issue-store";
import type { jira as jiraRequest } from "./jira";
import { linkedPullRequests, pullRequestNumbers, readPullRequests } from "./pull-requests";
import { gitHubPullRequests, GitHubPaused, readGitHubPullRequest, type GitHubOptions } from "./github-pull-requests";
import {
  parseGitHubPullRequestUrl,
  pullRequestFromLink,
  reconcilePullRequests,
  singlePullRequestNumber,
  withGitHubPullRequests,
  withPullRequestNumber,
  type PullRequest,
} from "@lira/shared/pull-requests";
import { manualPrTtl, SYNC_POLICY, type SyncPolicy } from "./sync-scheduler";

type PullRequestMirrorOptions = {
  db: Database;
  store: Pick<IssueStore, "boardsOf" | "replaceSlim" | "rowsOn" | "rowsByKeys">;
  jira: typeof jiraRequest;
  projectIssue: IssueProjection["slim"];
  meta: Parameters<typeof linkedPullRequests>[0];
  /** The development-index probe's and GitHub poll's current cadence (longer with no visible tab). */
  cadence?: () => { prProbeMs: number; githubPollMs: number };
  policy?: SyncPolicy;
  githubOptions: GitHubOptions;
  notify: () => void;
  onProbe?: () => void;
  track?: (work: Promise<unknown>) => void;
};

export function createPullRequestMirror({
  db, store, jira, projectIssue, meta, githubOptions, notify, onProbe, track, policy = SYNC_POLICY,
  cadence = () => ({ prProbeMs: policy.prProbeMs.active, githubPollMs: policy.githubPollMs.active }),
}: PullRequestMirrorOptions) {
  /** Which issues have pull requests, by Jira's development index; the Development field each issue carries lags it. */
  const linkedPrs = linkedPullRequests(meta);
  /** The pull requests GitHub links to Jira keys (branch name, title, or description after a magic word), for organisations Jira's
   *  GitHub app doesn't cover. */
  const github = gitHubPullRequests(db, githubOptions);
  /** The pull request URLs Jira's development panel lists, per issue, read where GitHub links the same issue, so a pull request both
   *  link counts once. */
  const jiraPrUrls = new Map<string, string[]>();
  /** Live GitHub metadata cached for manually linked PR URLs (from Jira remote links), keyed by canonical PR URL. A merged one is
   *  never read again (`manualPrTtl`). */
  const manualPrCache = new Map<string, { pr: PullRequest; at: number }>();
  /** Manually linked GitHub PR URLs stored on the issue in `issue_properties` (remote links), split by source trust:
   *  `hydrated` entries carry live GitHub metadata; `fallback` entries are synthetic placeholders built from raw URLs. */
  function manualPullRequestsFor(key: string): { hydrated: PullRequest[]; fallback: PullRequest[] } {
    let raw: string | undefined;
    try {
      raw = db.query<{ data: string }, [string]>("SELECT data FROM issue_properties WHERE key = ?").get(key)?.data;
    } catch {
      return { hydrated: [], fallback: [] };
    }
    if (!raw) return { hydrated: [], fallback: [] };
    const data = JSON.parse(raw) as { remoteLinks?: string[]; linkTitles?: Record<string, string> };
    const hydrated: PullRequest[] = [];
    const fallback: PullRequest[] = [];
    const seen = new Set<string>();
    for (const url of data.remoteLinks ?? []) {
      const entry = pullRequestFromLink(url, data.linkTitles?.[url]);
      if (!entry || seen.has(entry.url)) continue;
      seen.add(entry.url);
      const cached = manualPrCache.get(entry.url)?.pr;
      if (cached) hydrated.push(cached);
      else fallback.push(entry);
    }
    return { hydrated, fallback };
  }
  /** The number of each issue's one pull request by Jira's development detail, for its badge's first paint. */
  const prNumbers = pullRequestNumbers(db);
  /** An issue's pull requests by Jira alone: its Development field, with the development index's say on whether it has any. */
  const jiraSlimOf = (raw: unknown, boards: number[]) => linkedPrs.apply(projectIssue(raw), boards);
  /** An issue as the board and search read it: Jira's pull requests, with GitHub's and manually linked PRs added, and the one pull request's number
   *  (GitHub's, else Jira's detail's) in the same row as the count, so one board update brings both. `boards` hold it (pull
   *  request links are read per board). */
  const slimOf = (raw: unknown, boards: number[]) => {
    const slim = jiraSlimOf(raw, boards),
      manual = manualPullRequestsFor(slim.key),
      fromGitHub = reconcilePullRequests({
        github: [...manual.hydrated, ...github.forKey(slim.key)],
        fallback: manual.fallback,
      });
    return withPullRequestNumber(
      withGitHubPullRequests(slim, fromGitHub, jiraPrUrls.get(slim.key)),
      fromGitHub,
      prNumbers.apply(slim.key, slim),
    );
  };

  function reprojectPullRequests(rows: { key: string; slim: string; full: string }[]) {
    let changed = false;
    db.transaction(() => {
      for (const row of rows) {
        // From the stored Jira record, so an issue the index links again gets the field's own count and state back.
        const slim = JSON.parse(row.slim),
          next = slimOf(JSON.parse(row.full), store.boardsOf(row.key));
        if (next.prCount === slim.prCount && next.prStatus === slim.prStatus && next.prNumber === slim.prNumber) continue;
        store.replaceSlim(row.key, { ...slim, prCount: next.prCount, prStatus: next.prStatus, prNumber: next.prNumber });
        changed = true;
      }
    })();
    return changed;
  }
  const prsProbed = new Map<number, number>();
  /** Re-reads which of the board's issues Jira's development index links pull requests to, on the probe's cadence, and re-projects
   *  the issues whose answer changed. Linking a pull request leaves an issue's `updated` alone, so the sync never re-reads it, and
   *  its Development field can say none. Returns whether any issue changed. */
  async function syncLinkedPullRequests(board: number) {
    if (Date.now() - (prsProbed.get(board) ?? 0) < cadence().prProbeMs) return false;
    prsProbed.set(board, Date.now());
    onProbe?.();
    const keys = await linkedPrs.refresh(jira, board);
    const rows = store
      .rowsOn(board)
      .filter((row) => !keys || keys.includes(row.key));
    return reprojectPullRequests(rows);
  }

  /** Jira panels read per GitHub poll for issues both sources link. */
  const OVERLAP_READS = 5;
  /** Reads Jira's pull request URLs for issues GitHub links that Jira links too, a few per poll, so their count is the union. */
  async function readOverlaps() {
    const keys = store.rowsByKeys(github.keys().filter((key) => !jiraPrUrls.has(key)))
      .filter((row) => jiraSlimOf(JSON.parse(row.full), store.boardsOf(row.key)).prCount)
      .slice(0, OVERLAP_READS);
    for (const row of keys) jiraPrUrls.set(row.key, (await readPullRequests(jira, row.key)).map((pr) => pr.url));
    return reprojectPullRequests(keys);
  }

  /** Jira development details read per poll for the number of an issue's one pull request. */
  const NUMBER_READS = 5;
  /** After a detail read fails, that issue waits this long, and every other one a minute (Jira refusing or rate limiting). */
  const NUMBER_RETRY_MS = 10 * 60_000,
    NUMBER_PAUSE_MS = 60_000;
  /** With nothing due at the last look and no board change since, the issues are looked over again only this often. */
  const NUMBER_IDLE_MS = 30_000;
  const numberFailed = new Map<string, number>();
  let numbersBusy = false,
    numbersPaused = 0,
    numbersIdleSince = 0;
  /** Reads Jira's development detail for a few issues with one pull request whose number neither GitHub nor an earlier read gave
   *  (or whose Jira count or state moved since), beside the board loop and never holding it up, then re-projects them and tells open
   *  tabs. Until it lands the badge keeps the number's room (card-badges.tsx). Reads only. */
  function readPullRequestNumbers(boardsChanged: boolean) {
    const now = Date.now();
    if (numbersBusy || now < numbersPaused || (!boardsChanged && now - numbersIdleSince < NUMBER_IDLE_MS)) return;
    const due = db
      .query<{ key: string; status: string | null }, []>(
        "SELECT key, json_extract(slim, '$.prStatus') AS status FROM issues WHERE json_extract(slim, '$.prCount') = 1",
      )
      .all()
      // GitHub names its own pull request's number; with none from GitHub the row's count and state are Jira's alone.
      .filter(({ key }) => !github.forKey(key).length && now - (numberFailed.get(key) ?? 0) > NUMBER_RETRY_MS)
      .map(({ key, status }) => ({ key, jira: { prCount: 1, prStatus: (status ?? undefined) as PullRequest["status"] | undefined } }))
      .filter(({ key, jira }) => prNumbers.stale(key, jira))
      .slice(0, NUMBER_READS);
    if (!due.length) return void (numbersIdleSince = now);
    numbersIdleSince = 0;
    numbersBusy = true;
    const read = (async () => {
      for (const { key, jira: at } of due) {
        try {
          prNumbers.set(key, at, singlePullRequestNumber(await readPullRequests(jira, key)));
        } catch (e) {
          numberFailed.set(key, Date.now());
          numbersPaused = Date.now() + NUMBER_PAUSE_MS;
          console.error(`[prs] ${key}:`, String((e as Error)?.message ?? e).slice(0, 200));
          break;
        }
      }
      if (reprojectPullRequests(store.rowsByKeys(due.map((d) => d.key)))) notify();
    })().finally(() => (numbersBusy = false));
    track?.(read);
  }

  /** Max manually linked GitHub PRs refreshed per background GitHub poll. */
  const MANUAL_PR_BATCH = 10;
  /** Refreshes live GitHub status (open/merged/closed/draft) for manually linked PR remote links in the background so card
   *  badges update to merged/closed without waiting for someone to open the issue detail panel. */
  async function syncManualPullRequests() {
    if (!githubOptions.client) return false;
    let rows: { key: string; data: string }[];
    try {
      rows = db
        .query<{ key: string; data: string }, []>("SELECT key, data FROM issue_properties WHERE data LIKE '%/pull/%'")
        .all();
    } catch {
      return false;
    }
    const now = Date.now();
    const dirty = new Set<string>();
    let reads = 0;
    for (const row of rows) {
      if (reads >= MANUAL_PR_BATCH) break;
      const knownUrls = new Set(github.forKey(row.key).map((pr) => pr.url));
      const data = JSON.parse(row.data) as { remoteLinks?: string[]; linkTitles?: Record<string, string> };
      for (const url of data.remoteLinks ?? []) {
        if (reads >= MANUAL_PR_BATCH) break;
        const fallback = pullRequestFromLink(url, data.linkTitles?.[url]);
        if (!fallback || knownUrls.has(fallback.url)) continue;
        const cached = manualPrCache.get(fallback.url);
        if (cached && now - cached.at < manualPrTtl(policy, cached.pr.status)) continue;
        const parsed = parseGitHubPullRequestUrl(fallback.url);
        if (!parsed) continue;
        reads++;
        const live = await readGitHubPullRequest(githubOptions.client, parsed.owner, parsed.repo, parsed.number).catch(
          () => null,
        );
        if (live) {
          manualPrCache.set(fallback.url, { pr: live, at: Date.now() });
          dirty.add(row.key);
        }
      }
    }
    return dirty.size ? reprojectPullRequests(store.rowsByKeys([...dirty])) : false;
  }

  let githubPolled = 0,
    githubBusy = false,
    /** The last poll's error, logged once until the source reads again (no token, or GitHub's rate limit spent). */
    githubError = "";
  /** Reads GitHub's changed pull requests on the policy's cadence, beside the board loop and never holding it up (the first poll reads
   *  the backfill window), then re-projects the issues whose pull requests changed and tells open tabs. */
  function syncGitHub() {
    if (githubBusy || Date.now() - githubPolled < cadence().githubPollMs) return;
    githubBusy = true;
    githubPolled = Date.now();
    const read = github
      .refresh()
      .then(async (keys) => {
        githubError = "";
        if (keys.length) console.log(`[github] pull requests changed on ${keys.length} keys`);
        const changed = reprojectPullRequests(store.rowsByKeys(keys));
        const manualChanged = await syncManualPullRequests();
        if ((await readOverlaps()) || changed || manualChanged) notify();
      })
      .catch((e) => {
        const message = e instanceof GitHubPaused ? "paused" : String(e?.message ?? e).slice(0, 200);
        if (message !== githubError) console.error("[github]", e instanceof GitHubPaused ? e.message : message);
        githubError = message;
      })
      .finally(() => (githubBusy = false));
    track?.(read);
  }

  /** The issue's pull requests from Jira's development panel, GitHub, and manually linked PR remote links, one per URL, read when
   *  a card's pull request badge or sidebar asks. Jira's list also settles the issue's count where both link the same pull request. */
  async function pullRequests(key: string) {
    const fromGitHub = github.forKey(key);
    const manual = manualPullRequestsFor(key);
    // Jira's count and state as they were when the detail was asked for: the number read is stored for them.
    const [row] = store.rowsByKeys([key]);
    const at = row && jiraSlimOf(JSON.parse(row.full), store.boardsOf(key));
    const fromJira = await readPullRequests(jira, key).catch((error) => {
      if (!fromGitHub.length && !manual.hydrated.length && !manual.fallback.length) throw error;
      return undefined;
    });
    const knownUrls = new Set([...(fromJira ?? []), ...fromGitHub].map((pr) => pr.url));
    const manualLive: PullRequest[] = [];
    const manualFallback: PullRequest[] = [];
    let manualChanged = false;
    for (const entry of [...manual.hydrated, ...manual.fallback]) {
      if (knownUrls.has(entry.url)) continue;
      const cached = manualPrCache.get(entry.url);
      if (cached && Date.now() - cached.at < manualPrTtl(policy, cached.pr.status)) {
        manualLive.push(cached.pr);
        continue;
      }
      const parsed = parseGitHubPullRequestUrl(entry.url);
      const live = parsed && githubOptions.client
        ? await readGitHubPullRequest(githubOptions.client, parsed.owner, parsed.repo, parsed.number).catch(() => null)
        : null;
      if (live) {
        manualPrCache.set(entry.url, { pr: live, at: Date.now() });
        manualLive.push(live);
        manualChanged = true;
      } else if (cached) {
        manualLive.push(cached.pr);
      } else {
        manualFallback.push(entry);
      }
    }
    const extra = reconcilePullRequests({
      github: [...manualLive, ...fromGitHub],
      fallback: manualFallback,
    });
    if (fromJira || manualChanged) {
      if (fromJira && extra.length) jiraPrUrls.set(key, fromJira.map((pr) => pr.url));
      if (fromJira && at) prNumbers.set(key, at, singlePullRequestNumber(fromJira));
      if (reprojectPullRequests(store.rowsByKeys([key]))) notify();
    }
    return reconcilePullRequests({
      github: [...manualLive, ...fromGitHub],
      jira: fromJira,
      fallback: manualFallback,
    });
  }

  function reprojectKey(key: string) {
    if (reprojectPullRequests(store.rowsByKeys([key]))) notify();
  }

  return {
    project: slimOf,
    refreshBoard: syncLinkedPullRequests,
    reprojectKey,
    read: pullRequests,
    poll(boardsChanged: boolean) {
      syncGitHub();
      readPullRequestNumbers(boardsChanged);
    },
  };
}
