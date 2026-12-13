/**
 * Read-only Confluence REST v2 enrichment for Lira Inbox notifications.
 * Fetches page versions (combining consecutive same-author edits), ADF diffs,
 * inline comments (with anchor selections + resolution status + replies),
 * footer comment parent chains, and created-page outlines.
 *
 * Strictly GET-only: works on both read-only (:4747) and writable instances.
 */
import {
  confluencePageIdOf,
  diffConfluenceAdf,
  extractPageOutline,
  inlineAdfText,
  scanCommentMentions,
} from "@lira/shared/confluence-diff";
import {
  buildConfluenceAiRuns,
  parseActorAttribution,
  type ConfluenceCommentReply,
  type ConfluenceContext,
  type ConfluenceFooterThread,
  type ConfluenceInlineThread,
  type StateBadge,
} from "@lira/shared/inbox-context";
import type { InboxItem, InboxNote } from "@lira/shared/inbox-model";

export type ConfluenceRead = <T = any>(path: string) => Promise<T>;

type VersionEntry = {
  number: number;
  message?: string;
  authorId?: string;
  createdAt?: string;
  ncsStepVersion?: string;
};

type PageBody = {
  id: string;
  title?: string;
  parentId?: string;
  version?: VersionEntry;
  body?: { atlas_doc_format?: { value?: string } };
};

type RawComment = {
  id: string;
  status?: string;
  resolutionStatus?: string;
  resolutionLastModifiedDate?: string;
  parentCommentId?: string;
  version?: { authorId?: string; createdAt?: string };
  createdAt?: string;
  authorId?: string;
  properties?: { inlineOriginalSelection?: string };
  body?: { atlas_doc_format?: { value?: string } };
};

type CacheEntry<T> = { at: number; value: T };

const TTL_MS = 2 * 60_000;
const UNAVAILABLE_BACKOFF_MS = 15 * 60_000;
const CONSECUTIVE_EDIT_WINDOW_MS = 15 * 60_000;

export function createConfluenceContextService(rawRead: ConfluenceRead) {
  let unavailableUntil = 0;
  const read: ConfluenceRead = async <T = any>(path: string): Promise<T> => {
    if (Date.now() < unavailableUntil) throw new Error("Confluence unavailable");
    try {
      return await rawRead<T>(path);
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "status" in error
          ? Number((error as { status: unknown }).status)
          : 0;
      // Back off on 403/404 so Jira Cloud sites without Confluence degrade silently without retry storms.
      if (status === 403 || status === 404) unavailableUntil = Date.now() + UNAVAILABLE_BACKOFF_MS;
      throw error;
    }
  };
  const versionBodyCache = new Map<string, PageBody>();
  const versionsCache = new Map<string, CacheEntry<VersionEntry[]>>();
  const inlineCache = new Map<string, CacheEntry<RawComment[]>>();
  const footerCache = new Map<string, CacheEntry<RawComment[]>>();
  const repliesCache = new Map<string, CacheEntry<RawComment[]>>();
  const userCache = new Map<string, string>();
  const inflight = new Map<string, Promise<unknown>>();

  const dedupe = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const existing = inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  async function cached<T>(map: Map<string, CacheEntry<T>>, key: string, fn: () => Promise<T>): Promise<T> {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    const value = await dedupe(key, fn);
    map.set(key, { at: Date.now(), value });
    return value;
  }

  async function getPageVersion(pageId: string, version?: number): Promise<PageBody> {
    if (version !== undefined) {
      const k = `${pageId}:v${version}`;
      const hit = versionBodyCache.get(k);
      if (hit) return hit;
      const body = await dedupe(k, () =>
        read<PageBody>(`/wiki/api/v2/pages/${encodeURIComponent(pageId)}?version=${version}&body-format=atlas_doc_format`),
      );
      versionBodyCache.set(k, body);
      if (versionBodyCache.size > 160) {
        const oldest = versionBodyCache.keys().next().value;
        if (oldest) versionBodyCache.delete(oldest);
      }
      return body;
    }
    return dedupe(`${pageId}:latest`, () =>
      read<PageBody>(`/wiki/api/v2/pages/${encodeURIComponent(pageId)}?body-format=atlas_doc_format`),
    );
  }

  async function getVersions(pageId: string): Promise<VersionEntry[]> {
    return cached(versionsCache, `versions:${pageId}`, async () => {
      const res = await read<{ results?: VersionEntry[] }>(
        `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/versions?limit=25&sort=-modified-date`,
      );
      return (res.results ?? []).sort((a, b) => b.number - a.number);
    });
  }

  async function getInlineComments(pageId: string): Promise<RawComment[]> {
    return cached(inlineCache, `inline:${pageId}`, async () => {
      const res = await read<{ results?: RawComment[] }>(
        `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/inline-comments?body-format=atlas_doc_format&limit=50`,
      );
      return res.results ?? [];
    });
  }

  async function getInlineReplies(commentId: string): Promise<RawComment[]> {
    return cached(repliesCache, `ireplies:${commentId}`, async () => {
      const res = await read<{ results?: RawComment[] }>(
        `/wiki/api/v2/inline-comments/${encodeURIComponent(commentId)}/children?body-format=atlas_doc_format&limit=25`,
      );
      return res.results ?? [];
    });
  }

  async function getFooterComments(pageId: string): Promise<RawComment[]> {
    return cached(footerCache, `footer:${pageId}`, async () => {
      const res = await read<{ results?: RawComment[] }>(
        `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/footer-comments?body-format=atlas_doc_format&limit=50`,
      );
      return res.results ?? [];
    });
  }

  async function getAttachmentsNear(pageId: string, aroundIso?: string): Promise<string[]> {
    try {
      const res = await read<{ results?: { title?: string; version?: { createdAt?: string } }[] }>(
        `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/attachments?limit=25`,
      );
      const target = aroundIso ? Date.parse(aroundIso) : NaN;
      return (res.results ?? [])
        .filter((a) => {
          if (!Number.isFinite(target)) return false;
          const t = Date.parse(a.version?.createdAt ?? "");
          return Number.isFinite(t) && Math.abs(t - target) <= 15 * 60_000;
        })
        .map((a) => a.title ?? "attachment");
    } catch {
      return [];
    }
  }

  async function resolveUsers(accountIds: Iterable<string>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const missing: string[] = [];
    for (const id of accountIds) {
      if (!id) continue;
      const hit = userCache.get(id);
      if (hit) out[id] = hit;
      else if (!missing.includes(id)) missing.push(id);
    }
    await Promise.all(
      missing.slice(0, 12).map(async (id) => {
        try {
          const u = await read<{ displayName?: string; publicName?: string }>(
            `/wiki/rest/api/user?accountId=${encodeURIComponent(id)}`,
          );
          const name = u.displayName || u.publicName || id;
          userCache.set(id, name);
          out[id] = name;
        } catch {
          out[id] = id;
        }
      }),
    );
    return out;
  }

  /** Picks the version range `(vBefore, vAfter)` matching the notification time and combines consecutive edits by the same author. */
  function pickVersionRun(versions: VersionEntry[], noteTimeIso: string) {
    if (!versions.length) return null;
    const targetMs = Date.parse(noteTimeIso);
    // Find version closest to (and <= target + 2m) the notification timestamp, else newest.
    let idx = 0;
    if (Number.isFinite(targetMs)) {
      let bestDist = Infinity;
      versions.forEach((v, i) => {
        const ms = Date.parse(v.createdAt ?? "");
        if (!Number.isFinite(ms)) return;
        const dist = Math.abs(targetMs - ms);
        if (dist < bestDist) {
          bestDist = dist;
          idx = i;
        }
      });
    }
    const after = versions[idx]!;
    let startIdx = idx;
    while (startIdx + 1 < versions.length) {
      const prev = versions[startIdx + 1]!;
      const cur = versions[startIdx]!;
      if (!after.authorId || prev.authorId !== after.authorId) break;
      const dt = Math.abs(Date.parse(cur.createdAt ?? "") - Date.parse(prev.createdAt ?? ""));
      if (!Number.isFinite(dt) || dt > CONSECUTIVE_EDIT_WINDOW_MS) break;
      startIdx++;
    }
    const oldestInRun = versions[startIdx]!;
    const before = versions[startIdx + 1];
    const fromVersion = before ? before.number : Math.max(1, oldestInRun.number - 1);
    const editsCombined = startIdx - idx + 1;
    const windowMs = Math.max(0, Date.parse(after.createdAt ?? "") - Date.parse(oldestInRun.createdAt ?? ""));
    return {
      fromVersion,
      toVersion: after.number,
      latestVersion: versions[0]!.number,
      editsCombined,
      windowMinutes: Math.round(windowMs / 60_000),
      beforeStepVersion: before?.ncsStepVersion ?? null,
      afterStepVersion: after.ncsStepVersion ?? null,
      afterCreatedAt: after.createdAt,
    };
  }

  async function enrich(
    item: InboxItem,
    notes: readonly InboxNote[],
    currentUserAccountId?: string,
  ): Promise<ConfluenceContext> {
    const pageId = confluencePageIdOf(item.url || item.link);
    const { runs: aiRuns, foldedCommentIds } = buildConfluenceAiRuns(notes);
    if (!pageId) {
      return {
        kind: "confluence",
        available: false,
        pageId: "",
        inlineThreads: [],
        footerThreads: [],
        aiRuns,
        foldedCommentIds,
        mentionsMe: false,
      };
    }

    const allNotes = notes.length
      ? notes
      : [
          {
            id: item.head,
            actor: item.actor,
            kind: item.kind,
            message: item.message,
            preview: item.preview,
            time: item.time,
            status: item.status,
            link: item.link,
            commentId: item.commentId,
            unread: item.unread,
          },
        ];

    const hasUpdate = item.kind === "updated" || allNotes.some((n) => n.kind === "updated");
    const hasComments =
      item.kind === "comment" ||
      item.kind === "mentioned" ||
      allNotes.some((n) => n.kind === "comment" || n.kind === "mentioned");
    const hasCreated = item.kind === "created" || allNotes.some((n) => n.kind === "created");
    const isShared = /\bshared\b/i.test(item.message);

    try {
      const [versions, inlineRaw, footerRaw] = await Promise.all([
        hasUpdate || hasCreated || isShared ? getVersions(pageId).catch(() => [] as VersionEntry[]) : Promise.resolve([]),
        hasComments || hasCreated || isShared ? getInlineComments(pageId).catch(() => [] as RawComment[]) : Promise.resolve([]),
        hasComments ? getFooterComments(pageId).catch(() => [] as RawComment[]) : Promise.resolve([]),
      ]);

      // 1. Page Edit Diff (combining consecutive same-author versions)
      let editDiff: ConfluenceContext["editDiff"];
      let latestBody: PageBody | undefined;
      if (hasUpdate && versions.length >= 2) {
        const updateNote = allNotes.find((n) => n.kind === "updated") ?? item;
        const run = pickVersionRun(versions, updateNote.time);
        if (run && run.toVersion > run.fromVersion) {
          const [beforeBody, afterBody] = await Promise.all([
            getPageVersion(pageId, run.fromVersion),
            getPageVersion(pageId, run.toVersion),
          ]);
          if (run.toVersion === run.latestVersion) latestBody = afterBody;
          let attachmentsChanged: string[] = [];
          const prelim = diffConfluenceAdf({
            beforeAdf: beforeBody.body?.atlas_doc_format?.value,
            afterAdf: afterBody.body?.atlas_doc_format?.value,
            fromVersion: run.fromVersion,
            toVersion: run.toVersion,
            latestVersion: run.latestVersion,
            editsCombined: run.editsCombined,
            windowMinutes: run.windowMinutes,
            beforeStepVersion: beforeBody.version?.ncsStepVersion ?? run.beforeStepVersion,
            afterStepVersion: afterBody.version?.ncsStepVersion ?? run.afterStepVersion,
          });
          if (prelim.totalHunks === 0 && prelim.changeKind !== "noop-metadata") {
            attachmentsChanged = await getAttachmentsNear(pageId, run.afterCreatedAt);
            editDiff = attachmentsChanged.length
              ? diffConfluenceAdf({
                  beforeAdf: beforeBody.body?.atlas_doc_format?.value,
                  afterAdf: afterBody.body?.atlas_doc_format?.value,
                  fromVersion: run.fromVersion,
                  toVersion: run.toVersion,
                  latestVersion: run.latestVersion,
                  editsCombined: run.editsCombined,
                  windowMinutes: run.windowMinutes,
                  beforeStepVersion: beforeBody.version?.ncsStepVersion ?? run.beforeStepVersion,
                  afterStepVersion: afterBody.version?.ncsStepVersion ?? run.afterStepVersion,
                  attachmentsChanged,
                })
              : prelim;
          } else {
            editDiff = prelim;
          }
        }
      }

      // 2. Outline for created / shared pages (or latest page metadata)
      let outline: ConfluenceContext["outline"];
      if (hasCreated || isShared) {
        latestBody = latestBody ?? (await getPageVersion(pageId).catch(() => undefined));
        if (latestBody?.body?.atlas_doc_format?.value) {
          outline = extractPageOutline(latestBody.body.atlas_doc_format.value, currentUserAccountId);
        }
      } else if (latestBody?.body?.atlas_doc_format?.value) {
        const meta = extractPageOutline(latestBody.body.atlas_doc_format.value, currentUserAccountId);
        if (meta.pageStatus) outline = meta;
      }

      // 3. Inline comments + replies (for threads referenced by notifications or open recent threads)
      const notifiedIds = new Set(allNotes.map((n) => n.commentId).filter(Boolean));
      const candidateInline = inlineRaw
        .filter((c) => notifiedIds.has(String(c.id)) || c.resolutionStatus !== "resolved" || inlineRaw.length <= 20)
        .slice(0, 20);
      const replyLists = await Promise.all(
        candidateInline.slice(0, 10).map((c) => getInlineReplies(String(c.id)).catch(() => [] as RawComment[])),
      );

      // Collect authorIds to resolve
      const accountIds = new Set<string>();
      const addAuthor = (c: RawComment) => {
        const id = c.version?.authorId ?? c.authorId;
        if (id) accountIds.add(id);
      };
      candidateInline.forEach(addAuthor);
      replyLists.forEach((list) => list.forEach(addAuthor));
      footerRaw.forEach(addAuthor);
      const users = await resolveUsers(accountIds);

      const inlineThreads: ConfluenceInlineThread[] = candidateInline.map((c, idx) => {
        const adf = c.body?.atlas_doc_format?.value;
        const authorId = c.version?.authorId ?? c.authorId ?? "";
        const mentions = scanCommentMentions(adf, currentUserAccountId, users);
        const rawReplies = replyLists[idx] ?? [];
        const replies: ConfluenceCommentReply[] = rawReplies.map((r) => {
          const rAdf = r.body?.atlas_doc_format?.value;
          const rAuthorId = r.version?.authorId ?? r.authorId ?? "";
          const rMentions = scanCommentMentions(rAdf, currentUserAccountId, users);
          const rText = inlineAdfText(rAdf ? JSON.parse(rAdf) : null, users);
          return {
            id: String(r.id),
            author: users[rAuthorId] ?? "Someone",
            body: rText,
            createdAt: r.version?.createdAt ?? r.createdAt ?? "",
            mentionsMe: rMentions.mentionsMe,
            mentionsOthers: rMentions.mentionsOthers,
            isBot: /^(?:Architect|PM|QA|SRE|Dev)\s+Agent\b/i.test(rText),
          };
        });
        return {
          id: String(c.id),
          selection: c.properties?.inlineOriginalSelection ?? "",
          resolutionStatus: c.resolutionStatus === "resolved" ? "resolved" : "open",
          ...(c.resolutionLastModifiedDate ? { resolvedAt: c.resolutionLastModifiedDate } : {}),
          author: users[authorId] ?? "Someone",
          body: inlineAdfText(adf ? JSON.parse(adf) : null, users),
          createdAt: c.version?.createdAt ?? c.createdAt ?? "",
          mentionsMe: mentions.mentionsMe || replies.some((r) => r.mentionsMe),
          mentionsOthers: mentions.mentionsOthers,
          replies,
        };
      });

      // Rank inline threads: mentionsMe first, then matching notified commentIds, then open, then newest.
      inlineThreads.sort((a, b) => {
        const aMe = a.mentionsMe ? 1 : 0, bMe = b.mentionsMe ? 1 : 0;
        if (aMe !== bMe) return bMe - aMe;
        const aHit = notifiedIds.has(a.id) || a.replies.some((r) => notifiedIds.has(r.id)) ? 1 : 0;
        const bHit = notifiedIds.has(b.id) || b.replies.some((r) => notifiedIds.has(r.id)) ? 1 : 0;
        if (aHit !== bHit) return bHit - aHit;
        const aOpen = a.resolutionStatus === "open" ? 1 : 0, bOpen = b.resolutionStatus === "open" ? 1 : 0;
        if (aOpen !== bOpen) return bOpen - aOpen;
        return Date.parse(b.createdAt) - Date.parse(a.createdAt);
      });

      // 4. Footer comment parent chains (excluding folded "working on it" comments)
      const foldedSet = new Set(foldedCommentIds);
      const footerById = new Map(footerRaw.map((c) => [String(c.id), c]));
      const footerThreads: ConfluenceFooterThread[] = footerRaw
        .filter((c) => !foldedSet.has(String(c.id)) && (notifiedIds.size === 0 || notifiedIds.has(String(c.id))))
        .slice(0, 12)
        .map((c) => {
          const adf = c.body?.atlas_doc_format?.value;
          const authorId = c.version?.authorId ?? c.authorId ?? "";
          const mentions = scanCommentMentions(adf, currentUserAccountId, users);
          const body = inlineAdfText(adf ? JSON.parse(adf) : null, users);
          const parent = c.parentCommentId ? footerById.get(String(c.parentCommentId)) : undefined;
          const parentAdf = parent?.body?.atlas_doc_format?.value;
          const parentAuthorId = parent?.version?.authorId ?? parent?.authorId ?? "";
          return {
            id: String(c.id),
            ...(parent
              ? {
                  parentAuthor: users[parentAuthorId] ?? "Someone",
                  parentBody: inlineAdfText(parentAdf ? JSON.parse(parentAdf) : null, users),
                }
              : {}),
            author: users[authorId] ?? "Someone",
            body,
            createdAt: c.version?.createdAt ?? c.createdAt ?? "",
            mentionsMe: mentions.mentionsMe,
            mentionsOthers: mentions.mentionsOthers,
            isBot: /^(?:Architect|PM|QA|SRE|Dev)\s+Agent\b/i.test(body),
          };
        });

      const mentionsMe =
        inlineThreads.some((t) => t.mentionsMe) ||
        footerThreads.some((t) => t.mentionsMe) ||
        !!outline?.mentionsMe;
      const openInlineCount = inlineRaw.filter((c) => c.resolutionStatus !== "resolved").length;
      const latestVersion = versions[0]?.number ?? latestBody?.version?.number;

      // 5. Build crisp Linear-style left-row summaryLine, live stateBadge, actionHint, and suppression
      const { actor } = parseActorAttribution(item.actor?.name, item.message);
      const firstName = actor.split(/\s+/)[0] || actor;
      let summaryLine: string | undefined;
      let stateBadge: StateBadge | undefined;
      let actionHint: string | undefined;
      let suppressedReason: string | undefined;

      if (editDiff) {
        if (editDiff.changeKind === "noop-metadata") {
          summaryLine = editDiff.summaryLine;
          suppressedReason = "Metadata-only Confluence save (no visible change)";
          stateBadge = { label: "No-op", tone: "muted" };
          actionHint = "No text, formatting, or media changed.";
        } else if (editDiff.editedSince > 0) {
          summaryLine = `${firstName} ${editDiff.summaryLine}`;
          stateBadge = { label: `Edited ${editDiff.editedSince}× since`, tone: "warn" };
          actionHint = `Currently at v${editDiff.latestVersion}.`;
        } else {
          summaryLine = `${firstName} ${editDiff.summaryLine}`;
          stateBadge = {
            label:
              editDiff.editsCombined > 1
                ? `v${editDiff.fromVersion}→v${editDiff.toVersion} · ${editDiff.editsCombined} edits`
                : `v${editDiff.fromVersion}→v${editDiff.toVersion}`,
            tone: "ok",
          };
          actionHint = /\byour page\b/i.test(item.message) ? "Your page was updated — review diff." : undefined;
        }
      } else if (inlineThreads.length > 0 && item.kind === "comment") {
        const allResolved = inlineThreads.every((t) => t.resolutionStatus === "resolved");
        if (inlineThreads.length >= 3) {
          summaryLine = `${firstName} answered ${inlineThreads.length} questions`;
        } else {
          const top = inlineThreads[0]!;
          summaryLine = top.selection
            ? `${firstName} on "${top.selection.slice(0, 34)}${top.selection.length > 34 ? "…" : ""}": ${top.body.slice(0, 44)}`
            : `${firstName}: ${top.body.slice(0, 70)}`;
        }
        stateBadge = mentionsMe
          ? { label: "Mentions you", tone: "accent" }
          : allResolved
            ? { label: "Resolved", tone: "ok" }
            : { label: `${openInlineCount} open`, tone: "warn" };
        actionHint = mentionsMe
          ? "You were mentioned in an inline comment."
          : allResolved
            ? "Thread resolved — no action needed."
            : "Open inline thread.";
      } else if (aiRuns.length > 0) {
        const topRun = aiRuns[0]!;
        summaryLine = `${topRun.agentName}: ${topRun.summary.slice(0, 72)}`;
        stateBadge =
          topRun.status === "done"
            ? { label: "Done", tone: "ok" }
            : topRun.status === "blocked"
              ? { label: "Blocked", tone: "bad" }
              : { label: "Running", tone: "warn" };
      } else if (outline) {
        summaryLine = outline.headings.length
          ? `${firstName} created page · ${outline.headings.slice(0, 2).join(", ")}`
          : outline.lead.slice(0, 80) || undefined;
        if (outline.pageStatus) {
          stateBadge = {
            label: outline.pageStatus,
            tone: /verified|done|approved/i.test(outline.pageStatus) ? "ok" : "muted",
          };
        } else if (outline.needsInput.length) {
          stateBadge = { label: `${outline.needsInput.length} needs input`, tone: "warn" };
        }
      }

      return {
        kind: "confluence",
        available: !!(editDiff || inlineThreads.length || footerThreads.length || aiRuns.length || outline),
        pageId,
        ...(latestBody?.parentId ? { parentId: latestBody.parentId } : {}),
        ...(latestVersion !== undefined ? { latestVersion } : {}),
        ...(outline?.pageStatus ? { pageStatus: outline.pageStatus } : {}),
        openInlineCount,
        ...(editDiff ? { editDiff } : {}),
        inlineThreads,
        footerThreads,
        aiRuns,
        foldedCommentIds,
        ...(outline ? { outline } : {}),
        ...(isShared && item.preview ? { shareNote: item.preview } : {}),
        mentionsMe,
        ...(summaryLine ? { summaryLine } : {}),
        ...(stateBadge ? { stateBadge } : {}),
        ...(actionHint ? { actionHint } : {}),
        ...(suppressedReason ? { suppressedReason } : {}),
      };
    } catch {
      return {
        kind: "confluence",
        available: false,
        pageId,
        inlineThreads: [],
        footerThreads: [],
        aiRuns,
        foldedCommentIds,
        mentionsMe: false,
      };
    }
  }

  return { enrich };
}
