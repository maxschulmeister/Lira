import type { Server } from "bun";
import index from "@lira/web/index.html";
import { createMirror } from "./mirror";
import type { ServerProfile } from "./server-profile";
import { fetchPreview } from "./link-preview";
import { remoteImage } from "./remote-image";
import { createJiraWrites, uploadFailure } from "./jira-writes";
import { createJiraClient } from "./jira";
import { createJiraBoardCatalog } from "./jira-boards";
import { createJiraIssueSearch } from "./jira-issue-search";
import { searchMentionPeople } from "./jira-people";
import { createNotifications, NoAnswer } from "./notifications";
import { confluenceCoverage, groupActivity } from "./atlassian-notification-activity";
import { createInboxContextService } from "./inbox-context";
import { createRuntimeRoutes, type IssueAttachmentFallback } from "./runtime-routes";
import { connectJiraAccount } from "./setup-service";
import { TOKEN_PAGE } from "./jira-problem";
import { credentialStoreInfo } from "./credentials";
import { tripLog } from "./trip-log";
import type { ServerLifetime } from "./server-lifetime";

/** How long what the activity page says about Confluence is trusted before it is asked again. */
const CONFLUENCE_CHECK_MS = 60_000;

/** Starts the Jira mirror and inbox prefetch, then returns the full configured route table for `Bun.serve`. */
export async function startRuntime(
  profile: ServerProfile,
  getServer: () => Server<undefined>,
  lifetime: ServerLifetime,
) {
  const configuration = profile.configuration();
  const auth = () => profile.configuration();
  const canWrite = () => profile.writable(configuration.site);
  const jira = createJiraClient(auth, canWrite);
  const inbox = createNotifications({ auth, canWrite, track: lifetime.track });
  const mirror = createMirror({
    configuration,
    jira,
    cacheFile: profile.cacheFile,
    userFile: profile.userFile,
    saveAddedBoard: profile.saveAddedBoard,
    unseenChanged: inbox.unseenChanged,
    lifetime,
  });
  const { applyOps, uploadAttachment } = createJiraWrites({
    jira,
    estimates: mirror.estimates,
    ledger: mirror.ledger,
    refresh: mirror.refresh,
    workflowPlace: mirror.workflowPlace,
    sprintBoard: (id) => !!mirror.boards().find((board) => board.id === id)?.sprints,
    sprintsChanged: mirror.sprintsChanged,
    estimationBoard: (key, field) => {
      const held = mirror.boardsOf(key);
      const boards = mirror.boards().filter((board) => board.estimation?.fieldId === field);
      return (boards.find(({ id }) => held.includes(id)) ?? boards[0])?.id;
    },
  });
  /** What the activity page says about Confluence: its own wiki API, asked when the page is read, at most once a minute. The
   *  bell is Jira's, so a site with no Confluence must say so rather than count as covered (D6). */
  let confluenceCheckedAt = 0,
    confluenceCheck: Promise<void> | undefined;
  function checkCoverage(): Promise<void> {
    if (confluenceCheck) return confluenceCheck;
    if (Date.now() - confluenceCheckedAt < CONFLUENCE_CHECK_MS) return Promise.resolve();
    confluenceCheckedAt = Date.now();
    const pending = confluenceCoverage((path) => jira(path))
      .then(({ status, detail }) => mirror.notificationActivity.check("Confluence", status, detail))
      .catch(() => {})
      .finally(() => {
        if (confluenceCheck === pending) confluenceCheck = undefined;
      });
    return (confluenceCheck = pending);
  }
  inbox.setInboxActivityObserver(
    (events) => {
      mirror.notificationActivity.observe(events);
      mirror.notificationActivity.check("Jira", "connected", "Shared Atlassian bell. Email-only events are outside this feed.");
      void checkCoverage();
    },
    (id, notes) => {
      const context = mirror.notificationActivity.groupContext(id);
      if (context) mirror.notificationActivity.observe(groupActivity(context, notes));
    },
  );
  // Field discovery, then the poll loops; the API serves only once the mirror can project issues.
  await mirror.start();
  // The inbox's first page is read now, so the first browser to open it has rows at once (R4-inbox-D5).
  inbox.refreshKept();
  const availableBoards = createJiraBoardCatalog({
    read: jira,
    configuredBoards: () => mirror.BOARDS,
  });
  const inboxContext = createInboxContextService({
    read: jira,
    clientInfo: mirror.clientInfo,
    store: mirror.inboxEnrichment,
    issueDetail: mirror.issue,
    issueHistory: mirror.history,
    issuePullRequests: mirror.pullRequests,
    track: lifetime.track,
  });
  // Warm SQLite row enrichments once the server's initial kept inbox page lands, so first paint has zero click-shift.
  lifetime.track(inbox.firstPage().then((page) => inboxContext.warmInBackground(page.items)).catch(() => {}));

  return createRuntimeRoutes({
    index,
    site: () => configuration.site,
    canWrite,
    disableTimeout: (req) => getServer().timeout(req, 0),
    availableBoards,
    authToken: {
      info: () => {
        const current = profile.configuration();
        return {
          site: current.site,
          email: current.email,
          tokenUpdatedAt: profile.currentSettings().tokenUpdatedAt,
          tokenPage: TOKEN_PAGE,
          ...credentialStoreInfo(profile.credentialStore(), profile.tokenFromEnvironment(), profile.credentialProfileKey),
        };
      },
      rotate: async (token: string) => {
        const current = profile.configuration();
        const connected = await connectJiraAccount({ site: current.site, email: current.email, token });
        const { tokenUpdatedAt } = await profile.saveToken(token);
        inbox.refreshKept();
        return { user: connected.user, tokenUpdatedAt };
      },
      switchStore: (store) => profile.switchCredentialStore(store),
    },
    searchMentionPeople: (query, issue) => searchMentionPeople(jira, query, issue),
    fetchPreview,
    remoteImage,
    tripLog: tripLog(() => profile.tripsFile),
    views: mirror.views,
    userData: mirror.userData,
    writeDb: mirror.userData.db,
    writeScope: JSON.stringify({ site: configuration.site, email: configuration.email }),
    onStop: lifetime.onStop,
    boards: {
      list: mirror.boards,
      add: mirror.addBoard,
      remove: mirror.removeBoard,
      has: (id) => mirror.BOARDS.includes(id),
    },
    events: {
      watch: mirror.watch,
    },
    clientInfo: async () => ({ ...(await mirror.clientInfo()), profileId: profile.id }),
    syncHealth: mirror.syncHealth,
    migration: mirror.migration,
    syncStats: mirror.syncStats,
    inbox: {
      activity: mirror.notificationActivity,
      checkCoverage,
      keptFirstPage: (kind) => {
        const page = inbox.keptFirstPage(kind);
        return page ? inboxContext.decorateFeed(page) : undefined;
      },
      feed: async (kind, after) => inboxContext.decorateFeed(await inbox.feed(kind, after)),
      firstPage: async (kind) => {
        return inbox.firstPage(kind).then(inboxContext.decorateFeed).catch((error: unknown) => {
          mirror.notificationActivity.check("Jira", "degraded", "The shared Atlassian bell could not be read.");
          throw error;
        });
      },
      group: inbox.group,
      writing: inbox.writing,
      mark: inbox.mark,
      readAll: inbox.readAll,
      clearUnseen: inbox.clearUnseen,
      version: inbox.inboxVersion,
      isNoAnswer: (error) => error instanceof NoAnswer,
      context: inboxContext.resolve,
    },
    issues: {
      list: mirror.issues,
      stream: mirror.streamIssues,
      searchText: mirror.searchText,
      ftsSearch: mirror.ftsSearch,
      search: createJiraIssueSearch({ read: jira, configuredBoards: () => mirror.BOARDS }),
      detail: mirror.issue,
      pullRequests: mirror.pullRequests,
      history: mirror.history,
      properties: mirror.properties,
      options: mirror.options,
      applyOps,
      uploadAttachment,
      uploadFailure,
      readIssueAttachments: (key) =>
        jira<IssueAttachmentFallback>(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=attachment`),
      uploadRecord: (client) => mirror.ledger.made(`upload:${client}`),
      media: mirror.media,
    },
    avatar: mirror.avatar,
    favicon: mirror.favicon,
    smartLinkDetails: mirror.smartLinkDetails,
  });
}
