import type { CSSProperties } from "react";
import { statusTint, type StatusLook } from "./icons";

/** The sides of a scroller of rows: 10px, less the scrollbar's room at the right. */
export const LIST_GUTTER = "ui-scroll-stable pr-[max(0px,calc(10px-var(--scrollbar-width)))] pl-2.5";
/** The line under a row, 8px in from its ends; the last row has none. The row is `relative`. */
export const ROW_SEPARATOR =
  "after:pointer-events-none after:absolute after:inset-x-2 after:bottom-0 after:h-px after:bg-row-line last:after:hidden";

/** A list group's band: 36px, on its status's tint, or a neutral one for a group without a status. Spread `groupBand` with it. The fill
 *  is see-through, so a sticky band needs an opaque layer under it. */
export const GROUP_BAND = "flex h-9 items-center gap-2.5 rounded-md bg-(--band-fill) px-2 text-[12px] font-medium text-(--band-text)";
export function groupBand(status?: StatusLook): CSSProperties {
  const { fill, text } = status ? statusTint(status) : { fill: "var(--neutral-tint)", text: "var(--fg)" };
  return { "--band-fill": fill, "--band-text": text } as CSSProperties;
}
