import type { ComponentProps } from "react";
import { Badge } from "./badge";
import { ProgressRing } from "./icons";

/**
 * Sub-issue progress: a 14px progress ring then "done/total", outlined instead of filled. `header` and `row` are the issue page's
 * parent line and sub-issue rows; `badge` is a board card's or list row's badge.
 */
export function SubIssueProgressButton({
  completed,
  total,
  variant,
  className = "",
  ...props
}: {
  completed: number;
  total: number;
  variant: "header" | "row" | "badge";
} & ComponentProps<"button">) {
  const ring = <ProgressRing value={total ? completed / total : 0} />;
  if (variant === "badge")
    return (
      <Badge.Button variant="outlined" data-sub-issue-progress="" className={className} {...props}>
        <Badge.Icon>{ring}</Badge.Icon>
        <Badge.Text>
          {completed}/{total}
        </Badge.Text>
      </Badge.Button>
    );
  return (
    <button type="button" className={`sub-issue-progress-button ${className}`} data-variant={variant} {...props}>
      <span className="sub-issue-progress-icon">{ring}</span>
      <span className="sub-issue-progress-count">{completed}/{total}</span>
    </button>
  );
}
