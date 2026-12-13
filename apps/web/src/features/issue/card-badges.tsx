/** The board card's and list row's link, pull request and sub-issue badges (Linear's `mt`, `mhn`). */
import { useRef, useState } from "react";
import { Avatar } from "../../components/avatar";
import { Badge } from "../../components/badge";
import { Text } from "../../components/text";
import { HoverCard, MoreList } from "../../components/hover-card";
import { GridLoader } from "../../components/loader";
import { Icon, PullRequestStatusIcon, ReviewStatusIcon } from "../../components/icons";
import { SiteIcon } from "../../components/link-icon";
import { ActionMenu, ContextMenu, type ActionEntry } from "../../components/action-menu";
import { hotkeyOf } from "../navigation/shortcuts";
import { COPY_FAILED, showNotification } from "../../state/app-notifications";
import { get, useStore } from "../../state/store";
import { countRender } from "../../lib/render-counts";
import { useCommand } from "../navigation/commands";
import { fetchPullRequests, prefetchPullRequests, usePullRequests } from "../../state/pull-requests";
import type { Issue } from "@lira/shared/issue-model";
import {
  leadingStatus,
  linkedPullRequestEntries,
  pullRequestBadgeText,
  pullRequestDescription,
  pullRequestStatusText,
  reconcilePullRequests,
  reviewDecision,
  type PullRequest,
} from "@lira/shared/pull-requests";
import { externalTitle, linkBadgeText } from "@lira/shared/smart-link";
import { SubIssueProgressButton } from "../../components/sub-issue-progress-button";
import { shortcutTitle } from "../../components/keycap";
import { IssueHoverCard } from "./issue-hover-card";
import { ChildrenMenu, openSubIssue } from "./sub-issue-menu";
import { childrenByParent, subIssueCount } from "./sub-issue-model";
import { copyText as writeText } from "../../lib/clipboard";
import { openTab } from "../navigation/jira-trips";

const openExternal = (url: string) => openTab(url, "card-link", "noopener,noreferrer");

// ——— Links (Linear `mt`, "Open link…" `ht`, card `gt`) ———

type Link = { url: string; title: string; subtitle: string; origin?: string };
/** A link as its badge, card and menu name it: Jira's title when the web link has one (Linear's link card `gt` shows the
 *  attachment's title), else a name read from the URL. */
export const linkOf = (url: string, title?: string): Link => {
  if (!URL.canParse(url)) return { url, title: title ?? url, subtitle: url };
  const parsed = new URL(url);
  return { url, title: title ?? externalTitle(parsed), subtitle: url, origin: parsed.origin };
};
const LinkImage = ({ link }: { link: Link }) => <SiteIcon url={link.url} />;

/** Linear's link card (`gt`): up to five links, each its icon, its title (opens it) and a muted subtitle of two lines at most. */
function LinksCard({ links }: { links: Link[] }) {
  return (
    <MoreList items={links} max={5}>
      {(shown) =>
        shown.map((link, index) => (
          <div key={link.url} className="flex flex-col gap-2.5">
            <div className="flex max-w-[320px] items-start gap-3">
              <span className="mt-px">
                <LinkImage link={link} />
              </span>
              <div className="flex min-w-0 flex-col items-start gap-2">
                <a href={link.url} target="_blank" rel="noreferrer" className="max-w-[300px] truncate text-[13px] font-medium text-fg" data-trip="card-link">
                  {link.title}
                </a>
                <span className="line-clamp-2 text-[13px] break-all text-fg-3">{link.subtitle}</span>
              </div>
            </div>
            {index < shown.length - 1 && <div className="h-px bg-[var(--menu-line)]" />}
          </div>
        ))
      }
    </MoreList>
  );
}

/** Linear's link badges (`mt`): under three links, one badge each (its icon and short name) that opens it; from three, one count
 *  badge, with the links' icon when they share a source, that opens "Open link…" listing them. Hover shows the links' card. */
export function LinkBadges({ issue }: { issue: Issue }) {
  const links = (issue.links ?? []).map((url) => linkOf(url, issue.linkTitles?.[url]));
  if (!links.length) return null;
  if (links.length < 3)
    return links.map((link) => (
      <HoverCard key={link.url} label="Link" content={<LinksCard links={[link]} />}>
        <Badge.Link href={link.url} aria-label={`Open link ${link.title} on ${issue.key}`} data-trip="card-link">
          <Badge.Icon>
            <LinkImage link={link} />
          </Badge.Icon>
          <Badge.Text>{linkBadgeText(link.url)}</Badge.Text>
        </Badge.Link>
      </HoverCard>
    ));
  const shared = links.every((l) => l.origin && l.origin === links[0]!.origin);
  const entries: ActionEntry[] = links.map((link) => ({
    name: link.title,
    hint: link.subtitle.length > 80 ? `${link.subtitle.slice(0, 77)}...` : link.subtitle,
    image: <LinkImage link={link} />,
    run: () => openExternal(link.url),
  }));
  return (
    <HoverCard label="Links" content={<LinksCard links={links} />}>
      <Badge.Menu aria-label={`Links on ${issue.key}`} menu={ActionMenu} menuProps={{ label: "Open link…", entries }}>
        <Badge.Icon>{shared ? <LinkImage link={links[0]!} /> : <Icon name="link" />}</Badge.Icon>
        <Badge.Text>{links.length}</Badge.Text>
      </Badge.Menu>
    </HoverCard>
  );
}

// ——— Pull requests (Linear `mhn`, action "Go to linked pull request…" `xpn`, card `Vhn`) ———

const PullRequestIcon = ({ pr }: { pr: PullRequest }) => <PullRequestStatusIcon status={pr.status} />;

/** Linear's trailing author (`Khn`): the pull request's creator as a `tiny` (16px) avatar at the end of its card's title and its
 *  row, their GitHub picture (`I$t`, `authorAvatar`), their initial while it loads or when there is none, named by `aria-label`.
 *  Linear's first branch, a Linear user the PR is attributed to (`Ext` → `Bxt`), has no Jira counterpart: no GitHub login maps
 *  to a Jira account. */
const PullRequestAuthor = ({ pr }: { pr: PullRequest }) =>
  pr.author ? (
    <span role="img" aria-label={pr.author} className="flex shrink-0 items-center" data-pull-request-author={pr.author}>
      <Avatar user={{ id: pr.author, name: pr.author, avatar: pr.authorAvatar }} size={16} title={null} />
    </span>
  ) : null;

/** The time a pull request's "Merged 3d ago" counts to: read at render, and the app's minute clock renders it again, as Linear's
 *  status (`qhn`) re-reads it on its own clock (`ms(3e4)`). */
function usePullRequestNow() {
  const clock = useStore((s) => s.clock);
  // oxlint-disable-next-line react/purity -- read at render; `clock` re-renders it each minute.
  return Math.max(clock, Date.now());
}

/** Linear's PR row (`Whn`), one per pull request in the card of several: the status icon (its status as the native tooltip), the
 *  title over a muted line of the identifier and status (`pullRequestDescription`), the author at the end. It opens the pull
 *  request. */
function PullRequestRow({ pr }: { pr: PullRequest }) {
  const now = usePullRequestNow();
  return (
    <a href={pr.url} target="_blank" rel="noreferrer" className="flex w-full min-w-0 items-center gap-2" data-pull-request={pr.number}>
      <span className="flex items-center" title={pullRequestStatusText(pr, now)}>
        <PullRequestIcon pr={pr} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Text variant="smallPlus" color="base" wrap="truncate">
          {pr.title}
        </Text>
        <Text variant="mini" color="muted" wrap="truncate">
          {pullRequestDescription(pr, now)}
        </Text>
      </span>
      <PullRequestAuthor pr={pr} />
    </a>
  );
}

/** Linear's pull request card (`PK` → `Hhn`): the status icon beside the title (three lines at most, it opens the pull request) over
 *  the repository and number, the author at the end; under them the status without reviews ("Merged 3d ago" once merged or
 *  closed) and, when a reviewer answered, the review's mark. */
export function PullRequestCard({ pr }: { pr: PullRequest }) {
  const review = reviewDecision(pr);
  const now = usePullRequestNow();
  return (
    <div className="flex max-w-[320px] min-w-0 flex-col gap-2 py-1" data-pull-request-card={pr.number}>
      <a href={pr.url} target="_blank" rel="noreferrer" className="flex min-w-0 items-start gap-2 rounded-[4px]">
        <PullRequestStatusIcon status={pr.status} size={16} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <Text variant="smallPlus" color="base" lines={3}>
            {pr.title}
          </Text>
          {(pr.repo || pr.number) && (
            <Text variant="mini" color="muted">
              {pr.repo}
              {pr.number}
            </Text>
          )}
        </span>
        <PullRequestAuthor pr={pr} />
      </a>
      <div className="flex items-end gap-2">
        <Text variant="small" color="muted" wrap="nowrap" className="flex-1">
          {pullRequestStatusText(pr, now, { reviews: false })}
        </Text>
        {review && <ReviewStatusIcon status={review.status} label={review.label} size="small" />}
      </div>
    </div>
  );
}

/** Linear's badge card (`Vhn`): one pull request is its card (`PK`), as the issue sidebar's row shows it; several are rows (`Whn`),
 *  three and "Show N more". */
export function PullRequestsCardContent({ prs }: { prs: PullRequest[] }) {
  if (prs.length === 1) return <PullRequestCard pr={prs[0]!} />;
  return <MoreList items={prs} max={3}>{(shown) => shown.map((pr) => <PullRequestRow key={pr.url} pr={pr} />)}</MoreList>;
}

/** The badge's hover: the issue's pull requests as Linear's `Vhn` shows them, once read. */
function PullRequestsCard({ issue }: { issue: Issue }) {
  const { data, isError } = usePullRequests(issue);
  const linked = linkedPullRequestEntries(issue);
  const merged = reconcilePullRequests({ server: data, fallback: linked });
  if (isError && !merged.length) return <span className="text-fg-3">Could not read the pull requests.</span>;
  if (!data && !merged.length)
    return (
      <span className="inline-flex items-center gap-1.5 text-fg-3">
        <GridLoader variant="outlines" size="tiny" />
        <span>Loading pull requests…</span>
      </span>
    );
  if (!merged.length) return <span className="text-fg-3">No linked pull requests.</span>;
  return <PullRequestsCardContent prs={merged} />;
}

const pullRequestEntries = (prs: PullRequest[]): ActionEntry[] =>
  prs.map((pr) => ({
    name: pr.title,
    hint: `${pr.repo ?? ""}${pr.number}`,
    image: <PullRequestIcon pr={pr} />,
    run: () => openExternal(pr.url),
  }));
/** Linear's "Go to linked pull request…" (`xpn`, immediatelyExecuteSingularSubAction): one pull request opens; several list. */
const goToPullRequestsLabel = (count: number) => `Go to linked pull ${count === 1 ? "request" : "requests"}…`;

/** Copies `text` with Linear's info toast: `title` over the copied text. */
async function copyText(text: string, title: string, icon?: "copy") {
  try {
    await writeText(text);
    showNotification({ text: title, detail: text, icon });
  } catch {
    showNotification(COPY_FAILED);
  }
}

/** Linear's pull request menu (`lhn` with hideDisplayPreference) as far as Jira's read-only development data goes: "Open in GitHub"
 *  (`rhn`), then the Copy submenu (`chn`: the review tool's URL, then the source and target branch names, `bK` and `lmn`). Linear's
 *  other rows act on its own review entity or write to the provider (Open in Linear, Edit, Change link type, draft, merge, close,
 *  auto-merge, Unlink), which Jira can't. */
export function pullRequestActions(pr: PullRequest): ActionEntry[] {
  const image = <LinkImage link={linkOf(pr.url)} />;
  // ⇧⌘. is `bK`'s own shortcut: Linear binds it to the same keys as the issue's "Copy git branch name" (`SX`, which yields when a
  // pull request is the target). Nothing here makes a pull request a key target, and an open action menu runs no global key
  // (open-action-menus.ts), so the hint is display-only, as Linear's is inside this menu.
  const branches: ActionEntry[] = [
    ...(pr.branch
      ? [{ name: "Copy branch name", icon: "branch", shortcut: hotkeyOf("copy-branch"), run: () => void copyText(pr.branch!, "Branch name copied to clipboard", "copy") } as const]
      : []),
    ...(pr.target ? [{ name: "Copy target branch name", icon: "branch", run: () => void copyText(pr.target!, "Branch name copied to clipboard", "copy") } as const] : []),
  ];
  return [
    { name: `Open in ${pr.tool ?? "source"}`, image, run: () => openExternal(pr.url) },
    {
      name: "Copy",
      icon: "copy",
      divider: true,
      search: "hidden",
      children: [
        { name: pr.tool ? `Copy ${pr.tool} URL` : "Copy URL", image, run: () => void copyText(pr.url, "URL copied to clipboard") },
        ...branches.map((entry, index) => (index === 0 ? { ...entry, divider: true } : entry)),
      ],
    },
  ];
}

/** Whether a pull request badge reads the issue's list as it mounts: only for one pull request whose number (or state, for an issue
 *  Jira's development index links but its Development field doesn't count) didn't come with the issue. Every other badge draws
 *  from the issue alone, as Linear's `mhn` draws from the models it holds, and reads the list on hover, click or menu. */
export const hasPullRequests = (issue: Pick<Issue, "prCount" | "resources" | "remoteLinks" | "linkTitles">) =>
  !!issue.prCount || linkedPullRequestEntries(issue).length > 0;

export const pullRequestBadgeReads = (issue: Pick<Issue, "prCount" | "prNumber" | "prStatus">) =>
  issue.prCount === 1 && (!issue.prNumber || !issue.prStatus);

/** Linear's pull request badge (`mhn`): one PR shows its status icon and number ("#7"); several show the icon of the first status in
 *  Linear's order and "N PRs". The count, Jira's summary state and the one PR's number (`prNumber`) come with the issue, so the
 *  first paint is the final one. An issue whose number the server hasn't read yet reads the list as the badge mounts, holding the
 *  number's room meanwhile (`PullRequestNumberRoom`). A click runs "Go to linked pull request…",
 *  which opens the one pull request or lists them below the badge (board `bottom-left`, list `bottom-right`); ⇧→ on the card does
 *  the same. Hover shows the card. One pull request's badge opens Linear's pull request menu on right-click, at the pointer, in place
 *  of the card's issue menu (`wO` with `lhn`); several leave the right-click to the card. */
export function PullRequestBadge({ issue, layout }: { issue: Issue; layout: "board" | "list" }) {
  countRender("PullRequestBadge", issue.key);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const linked = linkedPullRequestEntries(issue);
  const { data, isError } = usePullRequests(issue, pullRequestBadgeReads(issue) || linked.length > 0);
  const merged = reconcilePullRequests({ server: data, fallback: linked });
  const go = async (target: HTMLElement) => {
    const fetched = await fetchPullRequests(issue).catch(() => []);
    const prs = reconcilePullRequests({ server: fetched, fallback: linked });
    if (prs.length === 1) openExternal(prs[0]!.url);
    else setAnchor(target);
  };
  // ⇧→ on this card or row: the badge's own menu, so it opens where a click would open it.
  const button = useRef<HTMLButtonElement>(null);
  useCommand("open-pull-requests", (key) => {
    if (key !== issue.key || !button.current) return;
    void go(button.current);
    return true;
  });
  const count = merged.length || (issue.prCount ?? 0);
  const number = issue.prNumber ?? (merged.length === 1 ? merged[0]?.number : undefined);
  const text = pullRequestBadgeText(count, number);
  const room = count === 1 && !number && !data && !isError;
  const badge = (
    <HoverCard label="Pull requests" content={<PullRequestsCard issue={issue} />}>
      <Badge.Button
        ref={button}
        aria-label={`Pull requests on ${issue.key}`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onPointerEnter={() => void prefetchPullRequests(issue)}
        onClick={(e) => (anchor ? setAnchor(null) : void go(e.currentTarget))}
      >
        <Badge.Icon>
          <PullRequestStatusIcon
            status={data?.length ? leadingStatus(merged) : (issue.prStatus ?? (merged.length ? leadingStatus(merged) : undefined))}
          />
        </Badge.Icon>
        {text ? <Badge.Text>{text}</Badge.Text> : room ? <PullRequestNumberRoom /> : null}
      </Badge.Button>
    </HoverCard>
  );
  return (
    <>
      {count === 1 ? (
        <ContextMenu
          label="Pull request options"
          // Opened before the list arrives, the menu shows "Loading…" and takes the rows when it lands (keptRows).
          entries={() => (merged[0] ? pullRequestActions(merged[0]) : [{ name: data ? "No linked pull requests" : "Loading pull requests…" }])}
        >
          {badge}
        </ContextMenu>
      ) : (
        badge
      )}
      {anchor && (
        <ActionMenu
          anchor={anchor}
          align={layout === "list" ? "end" : undefined}
          label={goToPullRequestsLabel(count)}
          entries={merged.length ? pullRequestEntries(merged) : [{ name: data ? "No linked pull requests" : "Loading pull requests…" }]}
          close={() => setAnchor(null)}
        />
      )}
    </>
  );
}

/** Holds the room a pull request number ("#2965") takes while the badge reads it, unseen. Without it the badge draws icon-only, then
 *  widens when the number lands: on a board card that can push the badge onto a second row and move every card below. Held from
 *  the first paint, the badge wraps (or not) once. Only an issue the server hasn't read the number for yet draws it; Linear has no
 *  such state, as its badge always holds the pull request model. */
const PullRequestNumberRoom = () => (
  <Badge.Text aria-hidden data-placeholder="">
    #0000
  </Badge.Text>
);

// ——— Sub-issues (Linear's board card `wd` in IssueList, list row `at` in issueWidgetFieldPreferences) ———

/**
 * Linear's sub-issue badge, on every issue with sub-issues (no display property turns it off): the progress ring and "done/total",
 * the sub-issues its Sub-issues section lists (`subIssueCount`, so an epic counts its issues). A card counts its direct sub-issues
 * (`t.children`), a row every level below (`t.descendants`). A click is "Open sub-issue…" (`c_r`): a lone sub-issue opens, otherwise
 * (or from the keyboard) the menu of the direct sub-issues opens under the badge. With one sub-issue its hover is that issue's card
 * (Linear's `Ir` titled "Sub-issue"); with more, the action's name and ⌘⇧↓ as the tooltip.
 */
export function SubIssueBadge({ issue, layout }: { issue: Issue; layout: "board" | "list" }) {
  countRender("SubIssueBadge", issue.key);
  const scope = layout === "board" ? "children" : "descendants";
  const done = useStore((s) => subIssueCount(s.issues, s.boards, issue.key, scope)?.done ?? -1);
  const total = useStore((s) => subIssueCount(s.issues, s.boards, issue.key, scope)?.total ?? 0);
  // A count of one, at either depth, is one direct sub-issue; only subscribe to that single child when total === 1.
  const only = useStore((s) => (total === 1 ? childrenByParent(s.issues).get(issue.key)?.[0] : undefined));
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!total) return null;
  const badge = (
    <SubIssueProgressButton
      variant="badge"
      completed={done}
      total={total}
      aria-label={`Sub-issues of ${issue.key}: ${done} of ${total} done`}
      aria-haspopup="dialog"
      aria-expanded={!!anchor}
      title={only ? undefined : shortcutTitle("Open sub-issue…", hotkeyOf("child-open"))}
      onClick={(e) => {
        if (anchor) return setAnchor(null);
        // Linear opens a lone direct sub-issue on a click, and lists it when the keyboard pressed the badge (`keyboardInvoked`).
        const children = childrenByParent(get().issues).get(issue.key);
        if (children?.length === 1 && e.detail > 0) openSubIssue(children[0]!, issue.key);
        else setAnchor(e.currentTarget);
      }}
    />
  );
  return (
    <>
      {only ? (
        <IssueHoverCard relation={{ key: only.key, kind: "sub-issue" }} issue={only}>
          {badge}
        </IssueHoverCard>
      ) : (
        badge
      )}
      {anchor && <ChildrenMenu parent={issue} anchor={anchor} close={() => setAnchor(null)} />}
    </>
  );
}
