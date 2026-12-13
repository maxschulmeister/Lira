import { issueAttachments } from "@lira/shared/attachment-media";
import { pullRequestSummary } from "@lira/shared/issue-properties";
import { linkRelation } from "@lira/shared/relations";
import { smartLink } from "@lira/shared/smart-link";
import { jiraUser } from "@lira/shared/person-name";
import type { Issue, SlimField } from "@lira/shared/issue-model";
import type { PropertyRow } from "./issue-store";
import { sprintIds } from "./jira-sprints";

/** Pure: raw Jira records in, the app's issue and property shapes out. No I/O. */

/** A Jira account as the app shows it (shared with the client, so a nameless account renders the same everywhere). */
export { jiraUser };

/** Jira's `/watchers` answer; the list is incomplete when Jira's permissions hide some watchers. */
export function watcherList(w: { watchers?: any[]; watchCount?: number }) {
  const watchers = (w.watchers ?? []).map(jiraUser);
  return { watchers, watchersComplete: watchers.length === w.watchCount };
}

/** Jira's `/remotelink` answer as the property cache keeps it: the web links' URLs, and the title Jira gives each one where it
 *  is more than the URL, which the card's link badge and hover card show (Linear's link card `gt` titles a link by its title). */
export function remoteLinkData(links: any[]): RemoteLinks {
  const linked = links.filter((l) => typeof l.object?.url === "string");
  return {
    remoteLinks: linked.map((l) => l.object.url),
    linkTitles: Object.fromEntries(
      linked.flatMap((l) => (l.object.title?.trim() && l.object.title !== l.object.url ? [[l.object.url, l.object.title]] : [])),
    ),
  };
}
export type RemoteLinks = { remoteLinks: string[]; linkTitles: Record<string, string> };

/**
 * The projection for one Jira site. Custom field IDs differ per site, so rank and story points are found in the site's
 * `/rest/api/3/field` list by type and name; without that list (Jira unreachable) Jira Cloud's usual IDs stand in.
 */
export function issueProjection(siteFields: any[] | null, boardEstimates: ReadonlySet<string> = new Set()) {
  const sprint: string | undefined = siteFields?.find((f) => f.schema?.custom === "com.pyxis.greenhopper.jira:gh-sprint")?.id;
  const rank: string =
    siteFields?.find((f) => f.schema?.custom === "com.pyxis.greenhopper.jira:gh-lexo-rank")?.id ??
    "customfield_10022";
  const estimates: string[] = siteFields
    ? siteFields
        .filter((f) => /^story points?( estimate)?$/i.test(f.name))
        .sort((a, b) => a.name.length - b.name.length)
        .map((f) => f.id)
    : ["customfield_10023", "customfield_10016"];
  return {
    /** Story point field IDs, the preferred one first. */
    estimates,
    sprint,
    /** Jira's `fields=` list for every issue read the mirror stores: what `slim` reads, plus the detail's description and comments. */
    get fields() {
      const custom = new Set([rank, ...estimates, ...boardEstimates, ...(sprint ? [sprint] : [])]);
      return [
        "summary,status,issuetype,priority,assignee,reporter,creator,created,updated,resolutiondate,statuscategorychangedate,duedate,project,issuelinks,labels,parent,description,comment,fixVersions,watches,attachment,customfield_10000",
        ...custom,
      ].join(",");
    },
    /** What the board and search need for every issue; the rich description and comments stay in the raw record. Which boards
     *  hold it is the mirror's to say (issue-store.ts), not the record's. */
    slim(i: any) {
      const f = i.fields;
      const text = (n: any): string =>
        typeof n === "string" ? n : [n?.text ?? "", ...(n?.content ?? []).map(text)].join(" ");
      const links = new Set<string>();
      // A link to a Jira issue is a mention of it, not a resource: Linear lists none for one (#18).
      const link = (url: string) => {
        if (smartLink(url)?.kind !== "issue") links.add(url);
      };
      const collectLinks = (n: any) => {
        for (const m of n?.marks ?? []) if (m.type === "link" && m.attrs?.href) link(m.attrs.href);
        if (n?.type === "inlineCard" && n.attrs?.url) link(n.attrs.url);
        for (const child of n?.content ?? []) collectLinks(child);
      };
      collectLinks(f.description);
      for (const url of text(f.description).match(/https?:\/\/[^\s<>"\]|)]+/g) ?? []) link(url);
      const creator = f.creator ?? f.reporter;
      const prs = pullRequestSummary(f.customfield_10000);
      const attachments = issueAttachments(i);
      const milestones = f.fixVersions?.map((v: any) => ({ id: v.id, name: v.name }));
      const linkList = [...links];
      const points = [...boardEstimates].flatMap((id) => typeof f[id] === "number" ? [[id, f[id]]] : []);
      const relations = (f.issuelinks ?? []).flatMap((link: any) => linkRelation(link) ?? []);
      return {
        key: i.key,
        summary: f.summary,
        status: f.status.id,
        jiraStatus: f.status.name
          ? { id: f.status.id, name: f.status.name, category: f.status.statusCategory?.key ?? "new" }
          : undefined,
        type: f.issuetype?.name,
        typeIcon: f.issuetype?.iconUrl,
        priority: f.priority?.name,
        assignee: f.assignee && jiraUser(f.assignee),
        labels: f.labels,
        attachments: attachments.length ? attachments : undefined,
        parent: f.parent?.key,
        level: f.issuetype?.hierarchyLevel,
        parentLevel: f.parent?.fields?.issuetype?.hierarchyLevel,
        rank: f[rank] ?? undefined,
        comments: f.comment?.total ?? 0,
        updated: f.updated,
        // Workflows that set no resolution leave resolutiondate empty; entering Done is the completion time then.
        resolved:
          f.resolutiondate ??
          (f.status?.statusCategory?.key === "done" ? f.statuscategorychangedate : null) ??
          null,
        created: f.created,
        creator: creator ? jiraUser(creator) : null,
        due: f.duedate ?? undefined,
        watching: f.watches?.isWatching === true ? true : undefined,
        project: f.project
          ? { key: f.project.key, name: f.project.name }
          : { key: i.key.split("-")[0], name: i.key.split("-")[0] },
        description: text(f.description),
        /** Every comment's text, for search only (BJ-27); absent without comments. */
        commentText: (f.comment?.comments ?? []).map((c: any) => text(c.body)).join("\n").trim() || undefined,
        milestones: milestones?.length ? milestones : undefined,
        prCount: prs?.count,
        prStatus: prs?.status,
        estimatesByField: points.length ? Object.fromEntries(points) : undefined,
        sprintIds: sprint ? sprintIds(f[sprint]) : undefined,
        estimate: estimates.map((id) => f[id]).find((v) => typeof v === "number"),
        links: linkList.length ? linkList : undefined,
        relations: relations.length ? relations : undefined,
        // Exactly the mirrored fields: a tab clears one a row leaves out (shared/issue-model.ts `MIRRORED_ISSUE_FIELDS`, BJ-394).
      } satisfies Record<SlimField, unknown>;
    },
  };
}
export type IssueProjection = ReturnType<typeof issueProjection>;
/** Bump when `slim`'s output changes: the mirror re-projects every stored issue on its next start. */
export const SLIM_VERSION = "17";

/** The optional fields persisted by the enrichment worker. */
export type PropertyEnrichment = Partial<
  Pick<Issue, "status" | "statusSince" | "started" | "watchers" | "watchersComplete"> & RemoteLinks
> & { errors?: string[] };

/**
 * An issue's properties for the mirror feed: the whole slim row (so edits made directly in Jira reach open clients),
 * and what enrichment stored, when that was stored for the issue's current revision.
 */
export function projectProperty(row: PropertyRow) {
  const slim: Issue = JSON.parse(row.slim);
  const fresh = row.source_updated === slim.updated;
  const data: PropertyEnrichment = fresh && row.data ? JSON.parse(row.data) : {};
  const { remoteLinks = [], linkTitles, ...extra } = data;
  const links = [...new Set([...(slim.links ?? []), ...remoteLinks])];
  const hasLinkTitles = linkTitles && Object.keys(linkTitles).length > 0;
  const entry: Issue & { errors?: string[] } = {
    ...slim,
    ...extra,
    ...(row.description !== undefined ? { description: row.description } : {}),
    ...(row.comment_text ? { commentText: row.comment_text } : {}),
    ...(hasLinkTitles ? { linkTitles } : {}),
    ...(remoteLinks.length ? { remoteLinks } : {}),
    links,
  };
  return { entry, status: !fresh ? "pending" : data.errors?.length ? "error" : "complete" } as const;
}
