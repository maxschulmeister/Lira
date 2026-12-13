import type { User } from "@lira/shared/issue-model";
import { jiraUser } from "@lira/shared/person-name";

export function createClientProfile({
  site,
  jira,
  meta,
}: {
  site: string;
  jira: (path: string) => Promise<unknown>;
  meta: {
    get: (key: string) => string | undefined;
    set: (key: string, value: string) => void;
  };
}) {
  let pending: Promise<User> | undefined;

  async function load(): Promise<User> {
    try {
      const raw = await jira("/rest/api/3/myself");
      const profile = jiraUser(raw);
      if (!profile.id) throw new Error("Jira did not return an account ID");
      meta.set("profile", JSON.stringify(profile));
      return profile;
    } catch (error) {
      const cached = meta.get("profile");
      if (cached) return JSON.parse(cached) as User;
      throw error;
    }
  }

  return async function clientInfo() {
    const user = await (pending ??= load().catch((error) => {
      pending = undefined;
      throw error;
    }));
    return { site, user, namespace: `${site}/${user.id}` };
  };
}
