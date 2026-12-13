import type { User } from "@lira/shared/issue-model";
import { jiraUser } from "@lira/shared/person-name";
import type { jira as jiraRequest } from "./jira";

export type JiraPerson = { accountType?: string; active?: boolean };

export function selectableJiraPeople(rows: readonly JiraPerson[]): User[] {
  return rows.filter((row) => row.accountType === "atlassian" && row.active !== false).map(jiraUser);
}

/** People to @mention: those Jira lets see the issue (user/viewissue/search), as its own mention picker offers. That search returns no one for an empty
 * query, so a bare "@" lists the issue's assignable people; without an issue (a new one), anyone on the site. Apps and deactivated accounts are left out. */
export async function searchMentionPeople(jira: typeof jiraRequest, query: string, issue?: string): Promise<User[]> {
  const params = new URLSearchParams({
    query,
    maxResults: "20",
    ...(issue ? { issueKey: issue } : {}),
  });
  const search = (kind: string) => jira<JiraPerson[]>(`/rest/api/3/user/${kind}?${params}`);
  const found = issue
    ? await search(query ? "viewissue/search" : "assignable/search").catch(() => {
        params.delete("issueKey");
        return search("search");
      })
    : await search("search");
  return selectableJiraPeople(found);
}
