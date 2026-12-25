import type { CSSProperties } from "react";
import { statusTint } from "./icons";

/** A list group's band: 36px, on its status's tint, or a neutral one for a group without a status. Spread `groupBand` with it. The fill
 *  is see-through, so a sticky band needs an opaque layer under it. */
export const GROUP_BAND = "flex h-9 items-center gap-2.5 rounded-md bg-(--band-fill) px-2 text-[12px] font-medium text-(--band-text)";
export function groupBand(status?: Parameters<typeof statusTint>[0]): CSSProperties {
  const { fill, text } = status ? statusTint(status) : { fill: "var(--neutral-tint)", text: "var(--fg)" };
  return { "--band-fill": fill, "--band-text": text } as CSSProperties;
}
