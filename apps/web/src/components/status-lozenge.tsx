import type { CSSProperties } from "react";
import { StatusIcon, statusTint } from "./icons";

type Status = { name: string; category: string };

/** The colours a `.ui-lozenge` paints for a status, for a control that wears the lozenge itself (the issue's status button). */
export function lozengeStyle(status: Status): CSSProperties {
  const { fill, text } = statusTint(status);
  return { "--lozenge-fill": fill, "--lozenge-text": text } as CSSProperties;
}

/** A status as its icon and name on the status's tint: a board column's heading. */
export function StatusLozenge({ status }: { status: Status }) {
  return (
    <span className="ui-lozenge" style={lozengeStyle(status)}>
      <StatusIcon status={status} />
      <span className="truncate">{status.name}</span>
    </span>
  );
}
