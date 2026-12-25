/** An issue's pull requests in its sidebar, as Linear's issue view lists them (IssueDetailsPaneSidebar.DzwJjN1z.js: the sidebar `q_`
 *  opens with this section, `Cg`, its list `yg` and rows `pg`). Linear keeps them out of the resources under the description
 *  (that list filters `isPullRequest` out), so this is the issue view's only pull request list. */
import { ContextMenu } from "../../components/action-menu";
import { HoverCard } from "../../components/hover-card";
import { TOOLTIP_TIMING } from "../../components/tooltip-rules";
import { Icon, PullRequestStatusIcon, ReviewStatusIcon } from "../../components/icons";
import { PropertyTrigger } from "../../components/property-trigger";
import { Text } from "../../components/text";
import { useCollapsedState } from "../../lib/collapsed-state";
import type { Issue } from "@lira/shared/issue-model";
import {
  issuePullRequestOrder,
  linkedPullRequestEntries,
  pullRequestSections,
  reconcilePullRequests,
  reviewDecision,
  type PullRequest,
} from "@lira/shared/pull-requests";
import { PullRequestCard, pullRequestActions } from "./card-badges";
import { usePullRequests } from "../../state/pull-requests";
import { IssueDetailsSection, PropertyField, ShowMoreToggle } from "./issue-details-section";

/** The issue's "Pull requests" section: nothing until the issue has a pull request. When the mirror already knows `prCount > 0`
 *  while `/pull-requests` is still loading, reserves the exact `ui-property-trigger` row heights so `Properties` below never shifts. */
export function IssueDiffs({ issue }: { issue: Issue }) {
  const linked = linkedPullRequestEntries(issue);
  const expected = issue.prCount ?? 0;
  const { data, isPending } = usePullRequests(issue, expected > 0 || linked.length > 0);
  const prs = reconcilePullRequests({ server: data, fallback: linked });
  if (!prs.length) {
    if (!expected || !isPending) return null;
    const rows = Math.min(expected, 3);
    const more = expected - rows;
    return (
      <IssueDetailsSection name="Pull requests">
        <PropertyField field="pull-requests" name="Pull requests">
        <div className="w-full" data-pull-requests-loading>
          <div className="issue-pull-request-rows flex w-full flex-col gap-1">
            {Array.from({ length: rows }, (_, i) => (
              <div key={i} className="issue-pull-request-row">
                <span className="ui-property-trigger pointer-events-none" data-state="empty">
                  <PullRequestStatusIcon status={i === 0 ? (issue.prStatus ?? "open") : "open"} size={16} />
                  {i === 0 && issue.prNumber ? (
                    <Text variant="smallPlus" color="muted" wrap="truncate" className="issue-pull-request-title">
                      {issue.prNumber}
                    </Text>
                  ) : (
                    <span className="h-3 w-32 animate-pulse rounded bg-fg-3/15" aria-hidden />
                  )}
                </span>
              </div>
            ))}
          </div>
          {more > 0 && (
            <ShowMoreToggle expanded={false} onToggle={() => {}}>
              {`Show ${more} more`}
            </ShowMoreToggle>
          )}
        </div>
        </PropertyField>
      </IssueDetailsSection>
    );
  }
  return (
    <IssueDetailsSection name="Pull requests">
      <PropertyField field="pull-requests" name="Pull requests">
        <PullRequestList key={issue.key} prs={issuePullRequestOrder(prs)} collapseKey={`issue-diffs-${issue.key}`} />
      </PropertyField>
    </IssueDetailsSection>
  );
}

const Rows = ({ prs }: { prs: PullRequest[] }) => (
  <div className="issue-pull-request-rows flex w-full flex-col gap-1">
    {prs.map((pr) => (
      <IssuePullRequestRow key={pr.url} pr={pr} />
    ))}
  </div>
);

/** Rows a toggle shows, 4px under the ones above (Linear's `sx-1iorvi4`). */
const FoldedRows = ({ prs }: { prs: PullRequest[] }) => (
  <div className="pt-1">
    <Rows prs={prs} />
  </div>
);

/** Linear's sidebar list (`yg`): three rows, the rest under "Show N more"; closed ones apart under "N closed" from two
 *  (`pullRequestSections`). Both toggles start folded and are remembered for the session by `collapseKey` (`Jl`). */
export function PullRequestList({ prs, collapseKey }: { prs: PullRequest[]; collapseKey: string }) {
  const { shown, more, closed, closedFold } = pullRequestSections(prs);
  const [moreFolded, toggleMore] = useCollapsedState(collapseKey, true);
  const [closedFolded, toggleClosed] = useCollapsedState(`${collapseKey}-closed`, true);
  if (!shown.length) return null;
  return (
    <div className="w-full" data-pull-requests>
      <Rows prs={shown} />
      {more.length > 0 && (
        <>
          {!moreFolded && <FoldedRows prs={more} />}
          <ShowMoreToggle expanded={!moreFolded} onToggle={toggleMore}>
            {moreFolded ? `Show ${more.length} more` : "Show less"}
          </ShowMoreToggle>
        </>
      )}
      {closed.length > 0 && (
        <>
          {(!closedFold || !closedFolded) && <FoldedRows prs={closed} />}
          {closedFold && (
            <ShowMoreToggle expanded={!closedFolded} onToggle={toggleClosed}>
              {closedFolded ? `${closed.length} closed` : "Hide closed"}
            </ShowMoreToggle>
          )}
        </>
      )}
    </div>
  );
}

/** Linear's sidebar pull request row (`pg`): a DetailButton link with the status icon, the title, the review's mark while it is open
 *  (approved, changes requested; `mg`) and a chevron that shows on hover. It opens the pull request in a new tab (`navigationProps` for
 *  a review outside Linear); right-click is Linear's pull request menu (`Bl` = `lhn`); a 150ms rest shows its card on the left. */
/** IssueDetailsPaneSidebar's row tooltip: `transitionDelay: 150` beside `position: "left"`, `interactive: true`. */
export const PULL_REQUEST_ROW_CARD_DELAY = 150;
const PULL_REQUEST_ROW_CARD_TIMING = { ...TOOLTIP_TIMING.card, delay: PULL_REQUEST_ROW_CARD_DELAY };

export function IssuePullRequestRow({ pr }: { pr: PullRequest }) {
  const review = reviewDecision(pr);
  return (
    <div className="issue-pull-request-row" data-pull-request-row={pr.number || pr.url}>
      <ContextMenu label="Pull request options" entries={() => pullRequestActions(pr)}>
        <HoverCard label="Pull request" placement="left" timing={PULL_REQUEST_ROW_CARD_TIMING} content={<PullRequestCard pr={pr} />}>
          <PropertyTrigger.Link
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            aria-label={review ? `${pr.title}, ${review.label}` : pr.title}
          >
            <PullRequestStatusIcon status={pr.status} size={16} />
            <Text variant="smallPlus" color="base" wrap="truncate" className="issue-pull-request-title">
              {pr.title}
            </Text>
            {review && (
              <span className="issue-pull-request-review" aria-hidden>
                <ReviewStatusIcon status={review.status} size="small" />
              </span>
            )}
            {/* Linear's trailing chevron (`data-detail-button-trailing-icon`): shown while the row is hovered or focused. */}
            <span className="issue-pull-request-go" aria-hidden>
              <Icon name="chevron-right" size={14} />
            </span>
          </PropertyTrigger.Link>
        </HoverCard>
      </ContextMenu>
    </div>
  );
}
