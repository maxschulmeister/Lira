import { expect, test } from "bun:test";
import { covers, flowOf, offsetsOf, rangeFor, windowOf } from "./virtual-grid-list";

/** The per-item prefix sums the offsets used to be, for checking the compact form against. */
function prefix(keys: readonly string[], heights: ReadonlyMap<string, number>, estimate: number) {
  const result = [0];
  for (let i = 0; i < keys.length; i++) result.push(result[i]! + (heights.get(keys[i]!) ?? estimate));
  return result;
}
function bruteWindow(offsets: readonly number[], top: number, bottom: number): [number, number] {
  const count = offsets.length - 1;
  let start = 0;
  while (start < count && offsets[start + 1]! < top) start++;
  let end = start;
  while (end < count && offsets[end]! < bottom) end++;
  return [start, end];
}

const keys = Array.from({ length: 500 }, (_, i) => `K-${i}`);

test("offsets of an unmeasured list are the estimate per item, with no array behind them", () => {
  const offsets = offsetsOf(keys, new Map(), 40);
  expect(offsets.count).toBe(500);
  expect(offsets.total).toBe(20_000);
  expect(offsets.at(0)).toBe(0);
  expect(offsets.at(137)).toBe(137 * 40);
  expect(windowOf(offsets, 0, 1000)).toEqual([0, 25]);
  expect(windowOf(offsets, 10_000, 10_400)).toEqual(bruteWindow(prefix(keys, new Map(), 40), 10_000, 10_400));
});

test("offsets with measured rows match per-item prefix sums, and window, range and flow read them the same", () => {
  const heights = new Map<string, number>([["K-3", 90], ["K-4", 12], ["K-250", 300], ["K-499", 1], ["gone", 500], ["K-10", 40]]);
  const offsets = offsetsOf(keys, heights, 40);
  const sums = prefix(keys, heights, 40);
  expect(offsets.total).toBe(sums.at(-1)!);
  for (let i = 0; i <= keys.length; i++) expect(offsets.at(i)).toBe(sums[i]!);
  for (const [top, bottom] of [[-100, 50], [0, 1000], [130, 131], [9_990, 10_600], [19_000, 40_000], [50_000, 60_000]] as const)
    expect(windowOf(offsets, top, bottom)).toEqual(bruteWindow(sums, top, bottom));
  const view = { top: 5_000, bottom: 5_800 };
  const range = rangeFor(offsets, null, view, null);
  expect(covers(offsets, range, view)).toBe(true);
  expect(rangeFor(offsets, range, { top: 5_010, bottom: 5_810 }, 5_000)).toEqual(range);
  const { rows, tail } = flowOf(offsets, [2, 3, 260]);
  expect(rows).toEqual([{ index: 2, gap: sums[2]! }, { index: 3, gap: 0 }, { index: 260, gap: sums[260]! - sums[4]! }]);
  expect(tail).toBe(sums.at(-1)! - sums[261]!);
});
