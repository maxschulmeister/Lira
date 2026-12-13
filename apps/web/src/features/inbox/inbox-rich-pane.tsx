/**
 * Rich notification content components for Lira Inbox:
 * - Confluence Page Updated: section-grouped inline diffs, keyed table cell deltas, code diffs, media/macro tokens, no-op notices
 * - Confluence Inline Comments: batched Q&A sweep table (bursts) + anchor-quote Q&A cards + resolved auto-collapse
 * - Confluence Replies, Mentions & AI Runs: quoted-parent replies, @you vs @other triage, atomic AI workflow run cards
 * - Confluence Page Created & Shared: lead excerpt, H2 outline chips, [NEEDS INPUT] detector, sibling-page bundles, share note
 * - Jira Status / Field Changes / Mentions / Reactions / Comment Edits: net-change milestone cards, field-diff tables, answered/live triage, word diffs
 */
import { useState } from "react";
import { Button } from "../../components/button";
import { GridLoader } from "../../components/loader";
import { Text } from "../../components/text";
import { activityTime, fullTime } from "../issue/issue-dates";
import type { DiffHunk, SectionDiff, WordSpan } from "@lira/shared/confluence-diff";
import {
  parseActorAttribution,
  type ConfluenceAiRun,
  type ConfluenceContext,
  type ConfluenceFooterThread,
  type ConfluenceInlineThread,
  type JiraContext,
  type JiraFieldDiff,
  type StateBadge,
  type StateTone,
} from "@lira/shared/inbox-context";
import { notificationSource, type InboxItem } from "@lira/shared/inbox-model";
import { useInboxContext } from "./inbox-context-query";

const TONE_CLASS: Record<StateTone, string> = {
  ok: "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
  warn: "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
  accent: "border-accent/35 bg-accent/14 text-(--editor-link)",
  bad: "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-400",
  muted: "border-line-2 bg-sel/60 text-fg-3",
};

export function StatePill({ badge, className = "" }: { badge: StateBadge; className?: string }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10.5px] leading-tight font-medium border ${TONE_CLASS[badge.tone]} ${className}`}
    >
      {badge.label}
    </span>
  );
}

function WordDiff({ spans }: { spans: readonly WordSpan[] }) {
  return (
    <>
      {spans.map((s, i) =>
        s.kind === "del" ? (
          <del
            key={i}
            className="rounded-xs bg-rose-500/18 px-0.5 text-rose-700 line-through decoration-rose-500/70 dark:text-rose-300"
          >
            {s.text}
          </del>
        ) : s.kind === "add" ? (
          <ins
            key={i}
            className="rounded-xs bg-emerald-500/18 px-0.5 text-emerald-800 no-underline dark:text-emerald-300"
          >
            {s.text}
          </ins>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}

function DiffHunkView({ hunk }: { hunk: DiffHunk }) {
  if (hunk.nodeKind === "tableRow" && hunk.kind === "modified" && hunk.cells?.length) {
    const changed = hunk.cells.filter((c) => c.changed);
    const idCol = hunk.cells[0];
    return (
      <div className="border-l-2 border-amber-500/70 px-2.5 py-1.5 text-[12px]">
        {idCol && (
          <div className="mb-1 font-mono text-[11px] font-medium text-fg">
            {idCol.after || idCol.before || hunk.rowKey}
          </div>
        )}
        <div className="flex flex-col gap-1">
          {changed.map((c, idx) => (
            <div key={idx} className="flex flex-wrap items-baseline gap-1.5 text-[11.5px]">
              <span className="text-fg-3">{c.column}:</span>
              {c.before && (
                <del className="rounded-xs bg-rose-500/16 px-1 text-rose-700 line-through dark:text-rose-300">
                  {c.before}
                </del>
              )}
              <span className="text-fg-4">→</span>
              {c.after && (
                <ins className="rounded-xs bg-emerald-500/16 px-1 text-emerald-800 no-underline dark:text-emerald-300">
                  {c.after}
                </ins>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (hunk.nodeKind === "codeBlock") {
    return (
      <div className="border-l-2 border-amber-500/70 bg-col/50 px-2.5 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap break-words">
        {hunk.codeLang && <div className="mb-0.5 text-[10px] uppercase text-fg-4">{hunk.codeLang}</div>}
        {hunk.words ? (
          <WordDiff spans={hunk.words} />
        ) : hunk.kind === "added" ? (
          <span className="text-emerald-700 dark:text-emerald-300">+ {hunk.after}</span>
        ) : (
          <span className="text-rose-700 line-through dark:text-rose-300">- {hunk.before}</span>
        )}
      </div>
    );
  }

  if (hunk.kind === "added") {
    return (
      <div className="border-l-2 border-emerald-500/80 bg-emerald-500/8 px-2.5 py-1.5 text-[12px] text-fg">
        <span className="mr-1 font-mono text-emerald-600 dark:text-emerald-400">+</span>
        {hunk.after}
      </div>
    );
  }
  if (hunk.kind === "removed") {
    return (
      <div className="border-l-2 border-rose-500/80 bg-rose-500/8 px-2.5 py-1.5 text-[12px] text-fg-2 line-through decoration-rose-500/60">
        <span className="mr-1 font-mono text-rose-600 no-underline dark:text-rose-400">−</span>
        {hunk.before}
      </div>
    );
  }
  return (
    <div className="border-l-2 border-amber-500/75 px-2.5 py-1.5 text-[12px] text-fg">
      {hunk.words ? <WordDiff spans={hunk.words} /> : hunk.after}
    </div>
  );
}

function SectionDiffBlock({ section }: { section: SectionDiff }) {
  const counts = [
    section.added ? `+${section.added}` : "",
    section.modified ? `~${section.modified}` : "",
    section.removed ? `−${section.removed}` : "",
  ].filter(Boolean);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="font-medium text-fg-2">§ {section.section}</span>
        <span className="font-mono text-[10.5px] text-fg-3">{counts.join(" · ")}</span>
      </div>
      <div className="divide-y divide-line overflow-hidden rounded-md border border-line bg-card/60">
        {section.hunks.map((hunk, idx) => (
          <DiffHunkView key={idx} hunk={hunk} />
        ))}
      </div>
    </div>
  );
}

function ConfluenceEditDiffCard({ ctx, item }: { ctx: ConfluenceContext; item: InboxItem }) {
  const diff = ctx.editDiff;
  const [expanded, setExpanded] = useState(false);
  if (!diff) return null;
  const { actor, viaClaude } = parseActorAttribution(item.actor?.name, item.message);

  if (diff.changeKind === "noop-metadata") {
    return (
      <div
        data-inbox-diff-noop
        className="rounded-lg border border-dashed border-line-2 bg-sel/35 px-3.5 py-2.5 text-[12px] text-fg-3"
      >
        <div className="flex items-center justify-between gap-2">
          <strong className="font-medium text-fg-2">No visible page changes</strong>
          <StatePill badge={{ label: `v${diff.fromVersion} → v${diff.toVersion} · No-op`, tone: "muted" }} />
        </div>
        <p className="mt-1">
          {actor} saved without changing text, formatting, or media (internal link metadata only).
        </p>
      </div>
    );
  }

  if (diff.changeKind === "formatting-only") {
    return (
      <div className="rounded-lg border border-line bg-card/70 px-3.5 py-2.5 text-[12px] text-fg-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="font-medium text-fg">Formatting or layout updated</strong>
          <StatePill badge={{ label: `v${diff.fromVersion} → v${diff.toVersion}`, tone: "muted" }} />
        </div>
        <p className="mt-1 text-fg-3">No wording, tables, or images changed in this edit.</p>
      </div>
    );
  }

  if (diff.changeKind === "attachments-only") {
    return (
      <div className="rounded-lg border border-line bg-card/70 px-3.5 py-2.5 text-[12px] text-fg-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="font-medium text-fg">Attachments updated</strong>
          <StatePill badge={{ label: `v${diff.fromVersion} → v${diff.toVersion}`, tone: "ok" }} />
        </div>
        <p className="mt-1 text-fg-3">{diff.attachmentsChanged.join(", ")}</p>
      </div>
    );
  }

  const maxSections = expanded ? diff.sections.length : 3;
  const visibleSections = diff.sections.slice(0, maxSections).map((sec) => ({
    ...sec,
    hunks: expanded ? sec.hunks : sec.hunks.slice(0, 4),
  }));
  const shownHunks = visibleSections.reduce((n, s) => n + s.hunks.length, 0);
  const remaining = diff.totalHunks - shownHunks;

  return (
    <section
      data-inbox-confluence-diff
      className="flex flex-col gap-2.5 rounded-lg border border-line bg-card/50 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
          <strong className="font-medium text-fg">{actor}</strong>
          {viaClaude && <StatePill badge={{ label: "via Claude", tone: "muted" }} />}
          <span className="text-fg-3">
            edited {diff.sections.length} section{diff.sections.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatePill
            badge={{
              label:
                diff.editsCombined > 1
                  ? `v${diff.fromVersion}→v${diff.toVersion} · ${diff.editsCombined} edits combined${diff.windowMinutes ? ` (${diff.windowMinutes}m)` : ""}`
                  : `v${diff.fromVersion}→v${diff.toVersion}`,
              tone: "ok",
            }}
          />
          {diff.editedSince > 0 ? (
            <StatePill badge={{ label: `Edited ${diff.editedSince}× since (now v${diff.latestVersion})`, tone: "warn" }} />
          ) : (
            <StatePill badge={{ label: `Latest v${diff.latestVersion}`, tone: "muted" }} />
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3">
        {visibleSections.map((sec) => (
          <SectionDiffBlock key={sec.section} section={sec} />
        ))}
      </div>

      {remaining > 0 && !expanded && (
        <Button variant="muted" size="small" className="self-start" onClick={() => setExpanded(true)}>
          Show {remaining} more change{remaining === 1 ? "" : "s"}
        </Button>
      )}
      {expanded && diff.totalHunks > 4 && (
        <Button variant="muted" size="small" className="self-start" onClick={() => setExpanded(false)}>
          Collapse diff
        </Button>
      )}
    </section>
  );
}

function ResolvedInlineRow({ thread }: { thread: ConfluenceInlineThread }) {
  const [open, setOpen] = useState(false);
  const outcome = thread.replies[thread.replies.length - 1]?.body ?? thread.body;
  return (
    <div className="rounded-md border border-line bg-sel/25 px-3 py-2 text-[12px]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="min-w-0 flex-1 truncate text-left text-fg-2 hover:text-fg"
          onClick={() => setOpen((v) => !v)}
        >
          <span className="font-medium text-fg-2">"{thread.selection.slice(0, 60)}{thread.selection.length > 60 ? "…" : ""}"</span>
          <span className="ml-1.5 text-fg-3">→ {outcome.slice(0, 80)}{outcome.length > 80 ? "…" : ""}</span>
        </button>
        <StatePill badge={{ label: "Resolved", tone: "ok" }} />
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-1.5 border-t border-line pt-2 text-[11.5px] text-fg-2">
          <div>
            <strong>{thread.author}:</strong> {thread.body}
          </div>
          {thread.replies.map((r) => (
            <div key={r.id} className="pl-2.5 border-l border-line-2">
              <strong>{r.author}:</strong> {r.body}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ConfluenceInlineSection({ threads }: { threads: readonly ConfluenceInlineThread[] }) {
  const [showAllSweep, setShowAllSweep] = useState(false);
  if (!threads.length) return null;

  const openThreads = threads.filter((t) => t.resolutionStatus !== "resolved");
  const resolvedThreads = threads.filter((t) => t.resolutionStatus === "resolved");

  // Batched Review Sweep (Mockup 2 Idea C): 3+ open inline threads become one scannable Q&A table
  if (openThreads.length >= 3) {
    const shown = showAllSweep ? openThreads : openThreads.slice(0, 5);
    const mentionsCount = openThreads.filter((t) => t.mentionsMe).length;
    return (
      <section data-inbox-inline-sweep className="flex flex-col gap-2 rounded-lg border border-line bg-card/50 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[12px] font-medium text-fg">
            {openThreads.length} open inline comments
            {mentionsCount > 0 && <span className="ml-1.5 text-(--editor-link)">· {mentionsCount} mention{mentionsCount === 1 ? "s" : ""} you</span>}
          </div>
          <StatePill badge={{ label: "Batched Q&A sweep", tone: mentionsCount ? "accent" : "warn" }} />
        </div>
        <div className="flex flex-col gap-1.5">
          {shown.map((t) => (
            <div
              key={t.id}
              className={`grid grid-cols-1 gap-1.5 rounded-md border border-line bg-panel/60 px-2.5 py-2 text-[12px] sm:grid-cols-[1.15fr_1fr_auto] sm:items-start ${t.mentionsMe ? "border-l-2 border-l-accent" : ""}`}
            >
              <div className="text-fg-3">
                <span className="text-[10.5px] uppercase text-fg-4">Anchor: </span>
                "{t.selection || "Highlighted text"}"
              </div>
              <div className="text-fg">
                <strong className="font-medium">{t.author}:</strong> {t.body}
                {t.replies.length > 0 && (
                  <span className="ml-1 text-[11px] text-fg-3">(+{t.replies.length} repl{t.replies.length === 1 ? "y" : "ies"})</span>
                )}
              </div>
              <StatePill
                badge={
                  t.mentionsMe
                    ? { label: "Mentions you", tone: "accent" }
                    : t.mentionsOthers.length
                      ? { label: `→ @${t.mentionsOthers[0]}`, tone: "muted" }
                      : { label: "Open", tone: "warn" }
                }
              />
            </div>
          ))}
        </div>
        {openThreads.length > 5 && (
          <Button variant="muted" size="small" className="self-start" onClick={() => setShowAllSweep((v) => !v)}>
            {showAllSweep ? "Show fewer" : `Show ${openThreads.length - 5} more inline comments`}
          </Button>
        )}
        {resolvedThreads.length > 0 && (
          <div className="mt-1 flex flex-col gap-1">
            {resolvedThreads.slice(0, 3).map((t) => (
              <ResolvedInlineRow key={t.id} thread={t} />
            ))}
          </div>
        )}
      </section>
    );
  }

  // Single / small number of inline threads (Mockup 2 Idea B + Idea D)
  return (
    <section data-inbox-inline-threads className="flex flex-col gap-2">
      {openThreads.map((t) => {
        const middleCount = Math.max(0, t.replies.length - 2);
        const tailReplies = middleCount > 0 ? t.replies.slice(-2) : t.replies;
        return (
          <div key={t.id} className="flex flex-col gap-2 rounded-lg border border-line bg-card/50 p-3.5 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-fg-3">Inline comment thread</span>
              <div className="flex items-center gap-1.5">
                {t.mentionsMe && <StatePill badge={{ label: "Mentions you", tone: "accent" }} />}
                <StatePill badge={{ label: "Open on Confluence", tone: "warn" }} />
              </div>
            </div>
            {t.selection && (
              <blockquote className="rounded-r-md border-l-2 border-amber-500/80 bg-amber-500/8 px-2.5 py-1.5 text-fg">
                "{t.selection}"
              </blockquote>
            )}
            <div className="flex flex-col gap-1.5 border-l border-line-2 pl-2.5">
              <div>
                <strong className="font-medium text-fg">{t.author}</strong>{" "}
                {t.createdAt && <span className="text-[11px] text-fg-3">{activityTime(t.createdAt)}</span>}
                <div className="text-fg-2">{t.body}</div>
              </div>
              {middleCount > 0 && (
                <div className="text-[11px] text-fg-3">
                  ··· {middleCount} earlier repl{middleCount === 1 ? "y" : "ies"} ···
                </div>
              )}
              {tailReplies.map((r) => (
                <div key={r.id}>
                  <strong className="font-medium text-fg">{r.author}</strong>{" "}
                  {r.createdAt && <span className="text-[11px] text-fg-3">{activityTime(r.createdAt)}</span>}
                  <div className="text-fg-2">{r.body}</div>
                </div>
              ))}
            </div>
          </div>
        );
      })}
      {resolvedThreads.slice(0, 4).map((t) => (
        <ResolvedInlineRow key={t.id} thread={t} />
      ))}
    </section>
  );
}

function ConfluenceAiRunsSection({ runs }: { runs: readonly ConfluenceAiRun[] }) {
  if (!runs.length) return null;
  return (
    <section data-inbox-ai-runs className="flex flex-col gap-2">
      {runs.slice(0, 3).map((run) => (
        <div key={run.id} className="rounded-lg border border-line bg-card/50 p-3 text-[12px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <strong className="font-medium text-fg">{run.agentName}</strong>
              <span className="text-fg-3">run by {run.runBy}</span>
              {run.durationSeconds !== undefined && (
                <span className="text-[11px] text-fg-3">
                  · {run.durationSeconds >= 60 ? `${Math.floor(run.durationSeconds / 60)}m ${run.durationSeconds % 60}s` : `${run.durationSeconds}s`}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {run.foldedCommentIds.length > 0 && (
                <StatePill badge={{ label: `"working on it" folded`, tone: "muted" }} />
              )}
              <StatePill
                badge={
                  run.status === "done"
                    ? { label: "Done", tone: "ok" }
                    : run.status === "blocked"
                      ? { label: "Blocked", tone: "bad" }
                      : { label: "Working", tone: "warn" }
                }
              />
            </div>
          </div>
          <p className="mt-1.5 text-fg-2">{run.summary}</p>
          {run.jiraKeys.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {run.jiraKeys.map((k) => (
                <span key={k} className="rounded border border-line-2 bg-sel/50 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-2">
                  {k}
                </span>
              ))}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

function ConfluenceFooterRepliesSection({ threads }: { threads: readonly ConfluenceFooterThread[] }) {
  const interesting = threads.filter((t) => t.parentBody || t.mentionsMe || t.mentionsOthers.length > 0);
  if (!interesting.length) return null;
  return (
    <section data-inbox-footer-replies className="flex flex-col gap-2">
      {interesting.slice(0, 4).map((t) => (
        <div
          key={t.id}
          className={`rounded-lg border border-line bg-card/50 p-3 text-[12px] ${t.mentionsMe ? "border-l-2 border-l-accent" : ""}`}
        >
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-fg">{t.author}</span>
            <div className="flex items-center gap-1.5">
              {t.mentionsMe && <StatePill badge={{ label: "Mentions you", tone: "accent" }} />}
              {!t.mentionsMe && t.mentionsOthers.length > 0 && (
                <StatePill badge={{ label: `For @${t.mentionsOthers[0]}`, tone: "muted" }} />
              )}
            </div>
          </div>
          {t.parentBody && (
            <div className="mb-1.5 rounded border-l-2 border-line-3 bg-col/50 px-2.5 py-1 text-[11.5px] text-fg-3">
              <strong className="font-medium text-fg-2">Replying to {t.parentAuthor ?? "earlier comment"}:</strong>{" "}
              "{t.parentBody.slice(0, 140)}{t.parentBody.length > 140 ? "…" : ""}"
            </div>
          )}
          <div className="text-fg-2">{t.body}</div>
        </div>
      ))}
    </section>
  );
}

function ConfluenceOutlineSection({
  ctx,
  siblingPages,
}: {
  ctx: ConfluenceContext;
  siblingPages: readonly InboxItem[];
}) {
  if (!ctx.outline && !ctx.shareNote && siblingPages.length <= 1) return null;
  const o = ctx.outline;
  return (
    <section data-inbox-page-outline className="flex flex-col gap-2.5 rounded-lg border border-line bg-card/50 p-3.5 text-[12px]">
      {ctx.shareNote && (
        <div className="rounded border-l-2 border-accent bg-accent/10 px-2.5 py-1.5 text-fg">
          <strong className="font-medium">Share note:</strong> "{ctx.shareNote}"
        </div>
      )}
      {o && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-fg">Page overview</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {o.pageStatus && (
                <StatePill
                  badge={{
                    label: `Status: ${o.pageStatus}`,
                    tone: /verified|done|approved/i.test(o.pageStatus) ? "ok" : "muted",
                  }}
                />
              )}
              {ctx.latestVersion !== undefined && <StatePill badge={{ label: `v${ctx.latestVersion}`, tone: "muted" }} />}
              {ctx.openInlineCount ? <StatePill badge={{ label: `${ctx.openInlineCount} open inline`, tone: "warn" }} /> : null}
            </div>
          </div>
          {o.lead && <p className="text-fg-2">{o.lead}</p>}
          {o.headings.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {o.headings.map((h, i) => (
                <span key={i} className="rounded border border-line bg-sel/50 px-2 py-0.5 text-[11px] text-fg-2">
                  § {h}
                </span>
              ))}
            </div>
          )}
          {(o.jiraKeys.length > 0 || o.needsInput.length > 0 || o.codeBlockCount > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-3">
              {o.jiraKeys.map((k) => (
                <span key={k} className="rounded border border-line-2 px-1.5 py-0.5 font-mono text-fg-2">
                  {k}
                </span>
              ))}
              {o.tableCount > 0 && <span>{o.tableCount} table{o.tableCount === 1 ? "" : "s"}</span>}
              {o.codeBlockCount > 0 && <span>{o.codeBlockCount} code block{o.codeBlockCount === 1 ? "" : "s"}</span>}
              {o.needsInput.length > 0 && (
                <StatePill badge={{ label: `${o.needsInput.length} needs input`, tone: "warn" }} />
              )}
            </div>
          )}
        </>
      )}
      {siblingPages.length > 1 && (
        <div className="border-t border-line pt-2">
          <div className="mb-1 text-[11px] font-medium text-fg-3">
            Created in the same batch ({siblingPages.length} pages):
          </div>
          <ul className="flex flex-col gap-1">
            {siblingPages.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-2 text-[11.5px]">
                <a
                  href={p.url}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate text-fg-2 hover:text-fg hover:underline"
                >
                  {p.title}
                </a>
                <span className="shrink-0 text-fg-4">{activityTime(p.time)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function FieldDiffTable({ diffs }: { diffs: readonly JiraFieldDiff[] }) {
  return (
    <table className="mt-1.5 w-full border-collapse text-[11.5px]">
      <thead>
        <tr className="border-b border-line text-left text-[10.5px] text-fg-3">
          <th className="py-1 pr-2 font-medium">Field</th>
          <th className="py-1 pr-2 font-medium">Before</th>
          <th className="py-1 pr-2 font-medium">After</th>
          <th className="py-1 font-medium">When</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-line">
        {diffs.slice(0, 10).map((d, i) => (
          <tr key={i} className={d.netZero ? "opacity-65" : undefined}>
            <td className="py-1 pr-2 font-medium text-fg-2">{d.field}</td>
            <td className="py-1 pr-2 text-fg-3">{d.before}</td>
            <td className="py-1 pr-2 text-fg">{d.after}</td>
            <td className="py-1 text-fg-3" title={fullTime(d.at)}>
              {d.actor} · {activityTime(d.at)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Rich Jira notification summary: the block a mirrored issue opened from Inbox reserves before its context lands, and the
 *  whole card in an unmirrored notification's document. Every row that can arrive after paint (pull requests, files, the
 *  field-change list) lives in the top line, so the read cannot change the card's height under the issue. */
export function JiraRichCard({ ctx }: { ctx: JiraContext }) {
  // Folded: the table is the read's, and one that opened itself would move the issue as it arrived.
  const [showDiffs, setShowDiffs] = useState(false);
  const badge =
    ctx.stateBadge ?? (ctx.currentStatus ? { label: ctx.currentStatus, tone: ctx.settled ? "ok" : "muted" } : undefined);
  const chips = [
    ...(badge ? [badge.label] : []),
    ...ctx.prs.map((pr) => `${pr.number} ${pr.status}`),
    ...(ctx.reactionEmoji ? [`Reacted ${ctx.reactionEmoji}`] : []),
    ...(ctx.attachmentsAdded > 0 ? [`+${ctx.attachmentsAdded} file${ctx.attachmentsAdded === 1 ? "" : "s"}`] : []),
    ...ctx.addedChildren.map((k) => `+ ${k}`),
  ];
  const hasContent =
    chips.length > 0 ||
    !!ctx.suppressedReason ||
    !!ctx.mention ||
    !!ctx.reply ||
    !!ctx.milestone ||
    !!ctx.commentDiff ||
    ctx.fieldDiffs.length > 0;
  if (!hasContent) return null;

  return (
    <section
      data-inbox-jira-context
      className="mt-3 flex flex-col gap-2 rounded-lg border border-line bg-card/55 p-3.5 text-[12px]"
    >
      {/* One line, always: more chips only clip, and the field-change toggle sits at its end, so neither moves the issue. */}
      <div className="flex items-center gap-2">
        <div className="inbox-context-chips flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" title={chips.join(" · ")}>
          {badge && <StatePill badge={badge} />}
          {ctx.prs.map((pr) => (
            <StatePill
              key={pr.number}
              badge={{
                label: `${pr.number} ${pr.status}`,
                tone: /merged/i.test(pr.status) ? "ok" : /open/i.test(pr.status) ? "accent" : "muted",
              }}
            />
          ))}
          {ctx.reactionEmoji && <StatePill badge={{ label: `Reacted ${ctx.reactionEmoji}`, tone: "muted" }} />}
          {ctx.attachmentsAdded > 0 && (
            <StatePill badge={{ label: `+${ctx.attachmentsAdded} file${ctx.attachmentsAdded === 1 ? "" : "s"}`, tone: "muted" }} />
          )}
          {ctx.addedChildren.map((k) => (
            <StatePill key={k} badge={{ label: `+ ${k}`, tone: "accent" }} />
          ))}
        </div>
        <div className="flex min-w-0 items-center gap-2 whitespace-nowrap">
          {ctx.fieldDiffs.length > 0 && (
            <button
              type="button"
              className="shrink-0 text-[11px] font-medium text-fg-3 hover:text-fg"
              aria-expanded={showDiffs}
              onClick={() => setShowDiffs((v) => !v)}
            >
              {showDiffs ? "▾ Hide" : "▸ Show"} {ctx.fieldDiffs.length} field change{ctx.fieldDiffs.length === 1 ? "" : "s"}
            </button>
          )}
          {ctx.actionHint && (
            <span className="min-w-0 truncate text-[11px] text-fg-3" title={ctx.actionHint}>
              {ctx.actionHint}
            </span>
          )}
        </div>
      </div>

      {ctx.suppressedReason && (
        <div className="text-fg-3">
          <strong className="font-medium text-fg-2">Low-signal update:</strong> {ctx.suppressedReason}
        </div>
      )}

      {ctx.mention && (
        <div className="rounded border-l-2 border-accent bg-accent/8 px-2.5 py-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <strong className="font-medium text-fg">{ctx.mention.actor} mentioned you</strong>
            <span className="text-[11px] text-fg-3">
              {ctx.mention.repliedByMe ? "You replied" : ctx.mention.issueSettled ? "Issue settled" : "Awaiting reply"}
            </span>
          </div>
          {ctx.mention.comment && <p className="mt-1 text-fg-2">{ctx.mention.comment}</p>}
        </div>
      )}

      {ctx.reply && (
        <div className="rounded border-l-2 border-line bg-col/40 px-2.5 py-1.5">
          <strong className="font-medium text-fg">
            {ctx.reply.actor} replied to {ctx.reply.toYou ? "your comment" : ctx.reply.author ? `${ctx.reply.author}'s comment` : "a comment"}
          </strong>
          {ctx.reply.comment && <p className="mt-1 text-fg-2 line-clamp-3">"{ctx.reply.comment}"</p>}
        </div>
      )}

      {ctx.milestone && !ctx.suppressedReason && (ctx.milestone.fromStatus || ctx.milestone.comment) && (
        <div className="flex flex-col gap-1">
          {ctx.milestone.fromStatus && ctx.milestone.toStatus && (
            <div className="flex flex-wrap items-center gap-1.5">
              <strong className="font-medium text-fg">{ctx.milestone.actor}</strong>
              <span className="text-fg-3">moved</span>
              <del className="rounded-xs bg-rose-500/15 px-1 text-rose-700 line-through dark:text-rose-300">
                {ctx.milestone.fromStatus}
              </del>
              <span className="text-fg-4">→</span>
              <ins className="rounded-xs bg-emerald-500/15 px-1 text-emerald-800 no-underline dark:text-emerald-300">
                {ctx.milestone.toStatus}
              </ins>
              {ctx.milestone.resolution && <span className="text-[11px] text-fg-3">({ctx.milestone.resolution})</span>}
            </div>
          )}
          {ctx.milestone.comment && <p className="text-fg-2 line-clamp-3">"{ctx.milestone.comment}"</p>}
        </div>
      )}

      {ctx.commentDiff && (
        <div className="rounded border border-line bg-col/40 px-2.5 py-1.5">
          <div className="mb-0.5 text-[11px] text-fg-3">{ctx.commentDiff.actor} edited comment:</div>
          <div className="text-fg-2">
            <WordDiff spans={ctx.commentDiff.words} />
          </div>
        </div>
      )}

      {showDiffs && ctx.fieldDiffs.length > 0 && <FieldDiffTable diffs={ctx.fieldDiffs} />}
    </section>
  );
}

/** Mounted inside InboxNotification (Confluence pages & unmirrored Jira issues). */
export function InboxRichPane({
  row,
  siblingPages = [],
}: {
  row: InboxItem;
  siblingPages?: readonly InboxItem[];
}) {
  const { data: ctx, isPending } = useInboxContext(row);
  const isConf = notificationSource(row) === "Confluence";

  if (isPending && isConf) {
    return (
      <div className="mt-3 flex items-center gap-2 text-fg-3">
        <GridLoader variant="outlines" size="tiny" />
        <Text variant="mini" color="muted">
          Loading Confluence diff &amp; threads…
        </Text>
      </div>
    );
  }

  if (!ctx) return null;

  if (ctx.kind === "jira") {
    return <JiraRichCard ctx={ctx} />;
  }

  if (!ctx.available && siblingPages.length <= 1) return null;

  return (
    <div className="mt-3 flex flex-col gap-3">
      <ConfluenceEditDiffCard ctx={ctx} item={row} />
      <ConfluenceInlineSection threads={ctx.inlineThreads} />
      <ConfluenceAiRunsSection runs={ctx.aiRuns} />
      <ConfluenceFooterRepliesSection threads={ctx.footerThreads} />
      <ConfluenceOutlineSection ctx={ctx} siblingPages={siblingPages} />
    </div>
  );
}
