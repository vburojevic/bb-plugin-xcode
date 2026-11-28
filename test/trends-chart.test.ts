import { describe, expect, it } from "vitest";

import { formatDuration } from "../src/duration";
import {
  areaPath,
  monotonePath,
  niceDurationTicks,
  niceIntegerTicks,
  pickXTickIndices,
  roundedBarPath,
} from "../app/trends-chart";

describe("trends SVG chart helpers", () => {
  it("computes human-friendly whole-second duration ticks with unique formatted labels", () => {
    expect(niceDurationTicks(0)).toEqual({
      max: 1_000,
      ticks: [0, 1_000],
    });
    expect(niceDurationTicks(450)).toEqual({
      max: 1_000,
      ticks: [0, 1_000],
    });
    const mid = niceDurationTicks(42_000, 4);
    expect(mid.max).toBe(45_000);
    expect(mid.ticks).toEqual([0, 15_000, 30_000, 45_000]);

    for (const sample of [0, 250, 999, 1_500, 3_500, 42_000, 195_000, 3_700_000]) {
      const { max, ticks } = niceDurationTicks(sample, 4);
      expect(max).toBeGreaterThanOrEqual(sample);
      expect(ticks[0]).toBe(0);
      expect(ticks[ticks.length - 1]).toBe(max);
      const labels = ticks.map((ms) => formatDuration(ms));
      expect(new Set(labels).size).toBe(labels.length);
    }
  });

  it("computes integer-only count ticks", () => {
    expect(niceIntegerTicks(0)).toEqual({ max: 1, ticks: [0, 1] });
    const small = niceIntegerTicks(3, 4);
    expect(small.ticks.every((t) => Number.isInteger(t))).toBe(true);
    expect(small.ticks).toEqual([0, 1, 2, 3]);

    const larger = niceIntegerTicks(37, 4);
    expect(larger.ticks).toEqual([0, 10, 20, 30, 40]);
  });

  it("picks non-overlapping X tick indices across sizes", () => {
    expect(pickXTickIndices(0, 300)).toEqual([]);
    expect(pickXTickIndices(1, 300)).toEqual([0]);
    expect(pickXTickIndices(4, 300, 56)).toEqual([0, 1, 2, 3]);

    const dense = pickXTickIndices(100, 300, 60);
    expect(dense[0]).toBe(0);
    expect(dense[dense.length - 1]).toBe(99);
    expect(dense.length).toBeLessThanOrEqual(7);
  });

  it("builds monotone cubic paths and closed area paths cleanly", () => {
    expect(monotonePath([])).toBe("");
    expect(monotonePath([{ x: 10, y: 20 }])).toBe("M 10 20");
    expect(
      monotonePath([
        { x: 0, y: 100 },
        { x: 50, y: 50 },
      ]),
    ).toBe("M 0 100 L 50 50");

    const pts = [
      { x: 0, y: 100 },
      { x: 25, y: 100 },
      { x: 50, y: 10 },
      { x: 75, y: 100 },
      { x: 100, y: 100 },
    ];
    const line = monotonePath(pts);
    expect(line).toMatch(/^M 0 100 C /);
    expect(line.endsWith("100 100")).toBe(true);

    const area = areaPath(line, pts, 120);
    expect(area.endsWith("L 100 120 L 0 120 Z")).toBe(true);
  });

  it("renders selectively rounded bar paths and rejects zero or non-finite geometry", () => {
    expect(roundedBarPath(0, 0, 10, 0)).toBe("");
    expect(roundedBarPath(0, 0, Number.NaN, 10)).toBe("");
    expect(roundedBarPath(0, 0, 10, Number.POSITIVE_INFINITY)).toBe("");
    const path = roundedBarPath(10, 20, 16, 40, { tl: 2, tr: 2 });
    expect(path.startsWith("M 12 20")).toBe(true);
    expect(path.endsWith("Z")).toBe(true);
  });
});
