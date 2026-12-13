import { DueIcon, ProgressRing } from "../../components/icons";
import { shortDate } from "../../lib/due-date";
import type { MilestoneSummary } from "@lira/shared/milestones";
import { progressOf } from "@lira/shared/progress";

/**
 * A milestone group's header line, read-only: its release date (Jira's `releaseDate`, Linear's target date) with the due-date
 * calendar, plain once released, then the share of its issues done as Linear's milestone rows write it ("N% of M", mini,
 * labelMuted, tabular figures). "No milestone" shows its progress alone.
 */
export function MilestoneSummaryText({ summary }: { summary: MilestoneSummary }) {
  const progress = progressOf(summary),
    version = summary.version,
    release = version?.releaseDate;
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs font-[450] text-fg-3 tabular-nums" data-milestone-summary="">
      {release ? (
        <span
          className="flex items-center gap-1"
          title={`${version?.released ? "Released" : "Release date"} ${shortDate(release)}`}
          data-milestone-release={release}
        >
          <DueIcon due={version?.released ? null : release} />
          {shortDate(release)}
        </span>
      ) : null}
      <span className="flex items-center gap-1.5" data-milestone-progress={progress.percent}>
        <ProgressRing value={progress.value} />
        {progress.percent} of {progress.total}
      </span>
    </span>
  );
}
