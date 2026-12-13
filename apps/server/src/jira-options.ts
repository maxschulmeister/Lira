import type { JiraOptions, JiraVersion } from "@lira/shared/issue-model";
import { selectableJiraPeople, type JiraPerson } from "./jira-people";
import type { jira as jiraRequest } from "./jira";

const MAX_AGE_MS = 600_000;

/** A version's own fields, without Jira's links and counts. Archived versions stay, so issues still on one can name its dates;
 *  pickers leave them out (`milestoneChoices`). */
const versionOf = ({ id, name, description, startDate, releaseDate, released, archived }: JiraVersion): JiraVersion => ({
  id,
  name,
  ...(description ? { description } : {}),
  ...(startDate ? { startDate } : {}),
  ...(releaseDate ? { releaseDate } : {}),
  ...(released !== undefined ? { released } : {}),
  ...(archived !== undefined ? { archived } : {}),
});

export function createJiraOptions({
  jira, projectKeys, now = Date.now,
}: {
  jira: typeof jiraRequest;
  projectKeys: () => string[];
  now?: () => number;
}) {
  let cached: { at: number; value: Promise<JiraOptions> } | undefined;

  async function load(): Promise<JiraOptions> {
    const projects = [...new Set(projectKeys())];
    const [priorities, users, labels, versions, types] = await Promise.all([
      jira<JiraOptions["priorities"]>("/rest/api/3/priority"),
      projects.length
        ? jira<JiraPerson[]>(
            `/rest/api/3/user/assignable/multiProjectSearch?${new URLSearchParams({ projectKeys: projects.join(","), maxResults: "1000" })}`,
          )
        : [],
      jira<{ values: string[] }>("/rest/api/3/label?maxResults=1000").then(
        (r) => r.values,
        () => [],
      ),
      Promise.all(
        projects.map(
          async (key) =>
            [
              key,
              (
                await jira<JiraVersion[]>(`/rest/api/3/project/${encodeURIComponent(key)}/versions`).catch(
                  () => [],
                )
              ).map(versionOf),
            ] as const,
        ),
      ),
      // Each project's issue types and where they sit in Jira's hierarchy (Epic 1, Task 0, Subtask -1), so a new parent gets a type Jira accepts.
      Promise.all(
        projects.map(
          async (key) =>
            [
              key,
              (
                await jira<{ issueTypes: NonNullable<JiraOptions["types"]>[string] }>(
                  `/rest/api/3/issue/createmeta/${encodeURIComponent(key)}/issuetypes`,
                ).catch(() => ({ issueTypes: [] }))
              ).issueTypes.map((t) => ({ name: t.name, hierarchyLevel: t.hierarchyLevel })),
            ] as const,
        ),
      ),
    ]);
    return {
      priorities: priorities.map((p) => ({ id: p.id, name: p.name })),
      users: selectableJiraPeople(users),
      labels,
      versions: Object.fromEntries(versions),
      types: Object.fromEntries(types),
    };
  }

  /**
   * The cached catalogs, or a fresh read (`refresh`): a picker that opened now shows a version someone added in Jira since,
   * rather than waiting out the ten minutes.
   */
  return function options({ refresh = false }: { refresh?: boolean } = {}): Promise<JiraOptions> {
    if (!refresh && cached && now() - cached.at < MAX_AGE_MS) return cached.value;
    const value = load().catch((error) => {
      if (cached?.value === value) cached = undefined;
      throw error;
    });
    cached = { at: now(), value };
    return value;
  };
}
