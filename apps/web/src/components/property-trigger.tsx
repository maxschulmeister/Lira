import type { ComponentProps } from "react";

/**
 * Linear's DetailButton (`v`/`y`/`C` in DetailButton.B6DQogHG.js): the property pill in an issue's sidebar, 28px, icon
 * 6px in, label 6px after it, muted while the property is empty. property-trigger.css spells these out. (A composer's chips
 * are Linear's secondary small button instead: pill-select.tsx's PropertyPill.)
 */
export const PROPERTY_TRIGGER = {
  detail: { HEIGHT: 28, PADDING_LEFT: 6, PADDING_RIGHT: 10, GAP: 6, ICON: 16, FONT_SIZE: 13, FONT_WEIGHT: 500 },
  HIT_AREA: { TOP: 4, RIGHT: 4, BOTTOM: 4, LEFT: 8 },
} as const;

/**
 * The button that opens a property's picker. The picker, its data and its handlers stay with the caller; this owns
 * the pill. `state="empty"` mutes it ("Set priority"); an open menu shows through `aria-expanded`.
 */
function PropertyTriggerRoot({
  state,
  type = "button",
  className = "",
  ...props
}: { state: "empty" | "value" } & ComponentProps<"button">) {
  return (
    <button
      type={type}
      data-state={state}
      className={`ui-property-trigger ${className}`}
      {...props}
    />
  );
}

/** The same pill as a link: a row that goes somewhere rather than opening a picker (Linear's DetailButton rendered `as` a link, e.g.
 *  an issue sidebar's pull request row, `pg`). */
function PropertyTriggerLink({ className = "", ...props }: ComponentProps<"a">) {
  return <a data-state="value" className={`ui-property-trigger ${className}`} {...props} />;
}

const slot = (name: string) =>
  function Slot({ className = "", ...props }: ComponentProps<"span">) {
    return <span className={`ui-property-trigger-${name} ${className}`} {...props} />;
  };

export const PropertyTrigger = Object.assign(PropertyTriggerRoot, {
  Link: PropertyTriggerLink,
  /** The status/priority/avatar glyph, centred in a 16px box (14px on rows). */
  Icon: slot("icon"),
  /** The value or placeholder, truncated. */
  Label: slot("label"),
  /** Anything after the label: a count, a caret. */
  Trailing: slot("trailing"),
});
