import type { ComponentProps } from "react";

type Look = { variant?: "bordered" | "borderless" };

/** A label as a chip: a dot in the label's colour, then its name. Render `as="button"` when clicking it opens the labels picker. */
function LabelChipRoot({
  as = "span",
  variant = "bordered",
  className = "",
  ...props
}: Look & { as?: "span" | "button" } & ComponentProps<"button">) {
  const Tag = as as "button";
  return (
    <Tag
      type={as === "button" ? (props.type ?? "button") : undefined}
      data-variant={variant}
      className={`ui-label-chip ${className}`}
      {...props}
    />
  );
}

export const LabelChip = Object.assign(LabelChipRoot, {
  /** A 14px box for the dot or a label-group icon. */
  Icon: ({ className = "", ...props }: ComponentProps<"span">) => (
    <span aria-hidden className={`ui-label-chip-icon ${className}`} {...props} />
  ),
  /** The label's colour (`hue`), a 9px dot. */
  Dot: ({ color }: { color: string }) => (
    <span aria-hidden className="ui-label-chip-dot shrink-0" style={{ background: color }} />
  ),
  Text: ({ className = "", ...props }: ComponentProps<"span">) => (
    <span className={`ui-label-chip-text ${className}`} {...props} />
  ),
});
