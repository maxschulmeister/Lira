import type { Database } from "bun:sqlite";
import { attachmentGateway, jiraAttachmentReader, type AttachmentIssue } from "@lira/shared/attachment-media";
import { avatarProxy, type AvatarCache } from "@lira/shared/avatar-proxy";
import { faviconProxy } from "./favicon";
import { smartLinkCache } from "./smart-link";

const MAX_CACHED_IMAGES = 2000;

export function createMediaCaches({
  db,
  site,
  auth,
  readIssue,
  jira,
  maxImages = MAX_CACHED_IMAGES,
  now = Date.now,
}: {
  db: Database;
  site: string;
  auth: { site: string; email: string; token: string };
  readIssue: (key: string) => Promise<AttachmentIssue | undefined>;
  jira: <T = any>(path: string) => Promise<T>;
  maxImages?: number;
  now?: () => number;
}) {
  db.run("CREATE TABLE IF NOT EXISTS attachment_media (id TEXT PRIMARY KEY, media_id TEXT NOT NULL)");
  db.run(
    "CREATE TABLE IF NOT EXISTS avatars (url TEXT PRIMARY KEY, type TEXT NOT NULL, body BLOB NOT NULL, at INTEGER NOT NULL)",
  );

  /** Avatar images (and smart links' site icons), at most 512KB each; the newest `maxImages` are kept. */
  const imageCache: AvatarCache = {
    get: (url) =>
      db
        .query<{ type: string; body: Uint8Array; at: number }, [string]>(
          "SELECT type, body, at FROM avatars WHERE url = ?",
        )
        .get(url) ?? undefined,
    set: (url, type, body) => {
      db.query("INSERT OR REPLACE INTO avatars VALUES (?, ?, ?, ?)").run(url, type, body, now());
      db.query(
        "DELETE FROM avatars WHERE url NOT IN (SELECT url FROM avatars ORDER BY at DESC LIMIT ?)",
      ).run(maxImages);
    },
  };

  const avatar = avatarProxy({ site, auth, cache: imageCache });
  /** Smart links' site icons (BJ-16), beside the avatars. */
  const favicon = faviconProxy({ cache: imageCache, now });
  /** Smart links' issue and page titles on the configured site (BJ-16). */
  const smartLinkDetails = smartLinkCache(db, site, jira, now);
  const media = attachmentGateway({
    readIssue,
    read: jiraAttachmentReader(auth),
    lookup: (id) =>
      db
        .query<{ media_id: string }, [string]>("SELECT media_id FROM attachment_media WHERE id = ?")
        .get(id)?.media_id,
    remember: (id, mediaId) => {
      db.query("INSERT OR REPLACE INTO attachment_media VALUES (?,?)").run(id, mediaId);
    },
    now,
  });

  return { avatar, favicon, media, smartLinkDetails, imageCache };
}
