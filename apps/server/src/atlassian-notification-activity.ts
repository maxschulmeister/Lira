import { mapNote, notificationSource, type InboxFeed, type InboxNote } from "@lira/shared/inbox-model";
import type { NotificationCoverage, NotificationObservation } from "@lira/shared/notification-activity";

/** What the activity page says about Confluence. The bell both sources are read from is Jira's, so a site with no Confluence
 *  would count as covered; its own wiki API is asked instead, and a refusal is said in words (D6). */
export async function confluenceCoverage(
  read: (path: string) => Promise<unknown>,
): Promise<Pick<NotificationCoverage, "status" | "detail">> {
  try {
    await read("/wiki/api/v2/spaces?limit=1");
    return { status: "connected", detail: "Shared Atlassian bell. Email-only events are outside this feed." };
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 401 || status === 403)
      return {
        status: "unavailable",
        detail: `This account has no Confluence access (Jira answered ${status}), so no Confluence notification can arrive.`,
      };
    if (status === 404)
      return { status: "unavailable", detail: "This site has no Confluence, so no Confluence notification can arrive." };
    return { status: "degraded", detail: "Couldn't check whether this site has Confluence." };
  }
}

export function groupActivity(
  { source, thread, title, url }: Pick<NotificationObservation, "source" | "thread" | "title" | "url">,
  notes: readonly InboxNote[],
): NotificationObservation[] {
  return notes.map((note) => ({
    source,
    id: note.id,
    thread,
    occurredAt: note.time,
    title,
    actor: note.actor?.name ?? "",
    message: note.message,
    preview: note.preview,
    url: note.link || url,
    kind: note.kind,
  }));
}

export function feedActivity(
  items: InboxFeed["items"],
  groups: readonly { groupId?: string; headNotification?: unknown }[],
  notesByGroup: (id: string) => readonly unknown[],
): NotificationObservation[] {
  const byGroup = new Map(items.map((item) => [item.id, item]));
  return groups.flatMap((group) => {
    const item = group.groupId && byGroup.get(group.groupId);
    const head = mapNote(group.headNotification);
    if (!head || !item) return [];
    const notes = notesByGroup(item.id).flatMap((raw) => {
      const note = mapNote(raw);
      return note && note.id !== head.id ? [note] : [];
    });
    return groupActivity({
      source: notificationSource(item),
      thread: item.id,
      title: item.title,
      url: item.url,
    }, [...notes.reverse(), head]);
  });
}
