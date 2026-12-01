// The chart's line (lib/chart.ts): the box's display samples once it sends any, led by the applied readings from before
// them; the applied readings alone before that; a window inside a stretch of one price still draws across.
import { describe, expect, test } from "bun:test";
import type { MarketView, Pt } from "../data/types";
import { chartLine, windowed } from "./chart";

const view = (series: Pt[], samples?: Pt[]) => ({ oracle: { series, ...(samples ? { samples } : {}) } }) as unknown as Pick<MarketView, "oracle">;
const pt = (ts: number, price: number): Pt => ({ ts, price });

describe("chartLine", () => {
  test("no samples: the applied readings, as before", () => {
    const series = [pt(100, 1), pt(200, 2)];
    expect(chartLine(view(series))).toEqual({ line: series, applied: series, sampled: false });
    expect(chartLine(view(series, []))).toMatchObject({ line: series, sampled: false });
  });

  test("samples: the applied readings before the first sample, then the samples; every applied reading kept to mark", () => {
    const series = [pt(100, 1), pt(200, 2), pt(330, 2.5)];
    const samples = [pt(300, 2.4), pt(315, 2.45), pt(345, 2.6)];
    const c = chartLine(view(series, samples));
    expect(c.sampled).toBe(true);
    expect(c.line).toEqual([pt(100, 1), pt(200, 2), ...samples]);
    expect(c.applied).toEqual(series);
  });

  test("a lone sample still draws (no applied reading yet); bad points are left out", () => {
    expect(chartLine(view([], [pt(500, 3)])).line).toEqual([pt(499, 3), pt(500, 3)]);
    expect(chartLine(view([pt(1, Number.NaN)], [pt(2, 0), pt(3, 4), pt(4, 5)])).line).toEqual([pt(3, 4), pt(4, 5)]);
  });
});

describe("windowed", () => {
  test("led by the price that held at the window's start", () => {
    const line = [pt(0, 1), pt(1000, 1), pt(1900, 2), pt(1990, 3)];
    expect(windowed(line, 1500)).toEqual([pt(1500, 1), pt(1900, 2), pt(1990, 3)]);
    expect(windowed(line, 1950)).toEqual([pt(1950, 2), pt(1990, 3)]);
    expect(windowed(line, 0)).toEqual(line);
  });
});
