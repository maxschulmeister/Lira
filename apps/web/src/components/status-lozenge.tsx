import type { CSSProperties } from "react";
import { StatusIcon, statusTint, type StatusLook } from "./icons";

/** The colours a `.ui-lozenge` paints for a status, for a control that wears the lozenge itself (the issue's status button). */
export function lozengeStyle(status: StatusLook): CSSProperties {
  const { fill, text } = statusTint(status);
  return { "--lozenge-fill": fill, "--lozenge-text": text } as CSSProperties;
}

/** A status on its tint: its icon, then `name`, the board column's, which can differ from the status's own. */
export function StatusLozenge({ status, name = status.name }: { status: StatusLook; name?: string }) {
  return (
    <span className="ui-lozenge" style={lozengeStyle(status)}>
      <StatusIcon status={status} />
      <span className="truncate">{name}</span>
    </span>
  );
}
