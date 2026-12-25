import { initialOf } from "@lira/shared/person-name";

const TILES = ["var(--tile-blue)", "var(--tile-purple)", "var(--tile-teal)"];

/** A board's tile: its initial in white on one of three colours, picked by its Jira board id so a board has one colour everywhere.
 *  `size` is the tile's side in px. */
export function SpaceIcon({ id, name, size = 16 }: { id: number; name: string; size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="grid shrink-0 place-items-center rounded-[4px] font-semibold text-white"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.5625), background: TILES[(id + TILES.length - 1) % TILES.length] }}
    >
      {initialOf(name)}
    </span>
  );
}
