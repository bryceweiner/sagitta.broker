// What a market's chart draws (owner, 2026-12-01). Rounds post only when a ticket needs one, so a market nobody trades
// keeps its applied readings still; the box samples each market's display price about every 15 s, and the chart draws
// those samples, with the applied readings marked on them. Before the box has any for a market, the chart draws the
// applied readings as before. The samples are a chart, never a price anything settles at: the mark, the move since the
// last reading and the tickets stay the readings'.
import type { MarketView, Pt } from "../data/types";

const clean = (ps: readonly Pt[] | undefined): Pt[] => (ps ?? []).filter((p) => Number.isFinite(p.ts) && Number.isFinite(p.price) && p.price > 0);

export interface ChartLine {
  /** The line, oldest first: the applied readings from before the first sample, then the samples. */
  readonly line: Pt[];
  /** The applied readings, oldest first (marked on the line once it is sampled). */
  readonly applied: Pt[];
  /** Whether the line is drawn from the display samples. */
  readonly sampled: boolean;
}

export function chartLine(v: Pick<MarketView, "oracle">): ChartLine {
  const applied = clean(v.oracle.series);
  const samples = clean(v.oracle.samples);
  if (!samples.length) return { line: applied, applied, sampled: false };
  const line = [...applied.filter((p) => p.ts < samples[0]!.ts), ...samples];
  // a lone sample (the first 15 s of a new market's samples) draws as a flat line through it
  return { line: line.length === 1 ? [{ ts: line[0]!.ts - 1, price: line[0]!.price }, line[0]!] : line, applied, sampled: true };
}

/**
 * The line from `from` on: its points at or after `from`, led by the price that held at `from` (the point before it),
 * so a window inside a stretch of one price still draws across. The whole line when it starts at or after `from`.
 */
export function windowed(line: readonly Pt[], from: number): Pt[] {
  const i = line.findIndex((p) => p.ts >= from);
  if (i === 0) return [...line];
  if (i < 0) return line.length ? [{ ts: from, price: line[line.length - 1]!.price }] : [];
  return [{ ts: from, price: line[i - 1]!.price }, ...line.slice(i)];
}
