// Depth measures for tiers and caps (docs/design/core.md §5.5, §5.5a, §5.8 on feat/core-interfaces).
//
// `bandLiquidity` is a backtest model of DepthWindow.bandLiquidity, which has no packages/sdk mirror yet (it lands
// in P1.1 with shared vectors): the tick-weighted prefix-average minimum of the live liquidity profile, both ways,
// from both anchors (T, the newest TWAP's tick, and τ, the newest stored write's tick), times KAPPA. Its quote
// conversion is the sdk's `virtualQuoteReserve`. The floor is the raw minimum of point and band depths over 4-hour
// buckets (current + 6 earlier, 24–28 h), with the newest point's depth carried in.

import { virtualQuoteReserve, WAD } from "@sagitta/sdk";

export const BAND = 1_100;
export const CENTER_SLACK = 137;
export const KAPPA_WAD = 946_487_750_617_709_900n;
export const BUCKET = 4 * 3600;
export const BUCKETS = 7;
export const BAND_MAX_AGE = 4 * 3600;
export const MIN_TICK = -887_272;
export const MAX_TICK = 887_272;
const DEPTH_MAX = (1n << 96n) - 1n;

export type Profile = {
  /** The live tick and the in-range liquidity there. */
  tick: number;
  liquidity: bigint;
  /** Initialized ticks (ascending) with their liquidityNet. */
  ticks: [number, bigint][];
};

export type BandResult =
  | { ok: true; lband: bigint; depth: bigint }
  | { ok: false; reason: "OutsideBand" | "OffCenter" | "BadProfile" };

/**
 * Liquidity on each segment of [lo, hi): returns segment starts (ascending) and the liquidity on [start_i, start_i+1).
 * Uses Uniswap's crossing rule from the live tick: crossing an initialized tick n upward adds liquidityNet(n);
 * crossing it downward subtracts it.
 */
export function segments(p: Profile, lo: number, hi: number): { starts: number[]; values: bigint[] } | null {
  const ticks = p.ticks;
  // Index of the largest initialized tick ≤ live tick.
  let k = -1;
  for (let i = 0; i < ticks.length; i++) if (ticks[i]![0] <= p.tick) k = i;
  const up: [number, bigint][] = [];
  let x = p.liquidity;
  for (let i = k + 1; i < ticks.length; i++) {
    const [n, net] = ticks[i]!;
    if (n >= hi) break;
    x += net;
    if (x < 0n) return null;
    up.push([n, x]);
  }
  const down: [number, bigint][] = [];
  x = p.liquidity;
  for (let i = k; i >= 0; i--) {
    const [n, net] = ticks[i]!;
    if (n <= lo) break;
    x -= net;
    if (x < 0n) return null;
    down.push([n, x]); // [previous initialized tick, n) holds x
  }
  // Assemble ascending segments. The lowest segment starts at lo.
  const starts: number[] = [];
  const values: bigint[] = [];
  // Segments below the live segment: down list is descending by n; the value applies BELOW n.
  // Walking down: [down[j+1].n, down[j].n) holds down[j].x; below the last, [lo, down[last].n) holds down[last].x.
  for (let j = down.length - 1; j >= 0; j--) {
    const start = j === down.length - 1 ? lo : down[j + 1]![0];
    starts.push(start);
    values.push(down[j]![1]);
  }
  // The live segment: from the largest initialized tick ≤ live tick that is > lo (or lo), to the first crossing up.
  starts.push(down.length ? down[0]![0] : lo);
  values.push(p.liquidity);
  for (const [n, v] of up) {
    starts.push(n);
    values.push(v);
  }
  return { starts, values };
}

/**
 * min over segment ends x of Σ_{t∈[a,x)} L(t)/(x − a) (upward from anchor a) and Σ_{t∈[x,a)} L(t)/(a − x)
 * (downward), floor division, over [lo, hi).
 */
export function prefixMin(seg: { starts: number[]; values: bigint[] }, a: number, lo: number, hi: number): bigint {
  const { starts, values } = seg;
  const n = starts.length;
  const end = (i: number) => (i + 1 < n ? starts[i + 1]! : hi);
  let best: bigint | null = null;
  // Upward from a.
  let sum = 0n;
  for (let i = 0; i < n; i++) {
    const s = Math.max(starts[i]!, a);
    const e = end(i);
    if (e <= s) continue;
    sum += values[i]! * BigInt(e - s);
    const avg = sum / BigInt(e - a);
    if (best === null || avg < best) best = avg;
  }
  // Downward from a.
  sum = 0n;
  for (let i = n - 1; i >= 0; i--) {
    const s = starts[i]!;
    const e = Math.min(end(i), a);
    if (e <= s) continue;
    sum += values[i]! * BigInt(e - s);
    const avg = sum / BigInt(a - s);
    if (best === null || avg < best) best = avg;
  }
  return best ?? 0n;
}

/** One band sample (sampleDepth's reduction). T: the newest point's tick; tau: the newest write's tick. */
export function bandSample(p: Profile, T: number, tau: number, quoteIsToken0: boolean): BandResult {
  const lo = Math.max(T - BAND, MIN_TICK);
  const hi = Math.min(T + BAND, MAX_TICK);
  if (p.tick < lo || p.tick >= hi || tau < lo || tau >= hi) return { ok: false, reason: "OutsideBand" };
  if (Math.abs(p.tick - T) > CENTER_SLACK || Math.abs(tau - T) > CENTER_SLACK) return { ok: false, reason: "OffCenter" };
  const seg = segments(p, lo, hi);
  if (!seg) return { ok: false, reason: "BadProfile" };
  const m1 = prefixMin(seg, T, lo, hi);
  const m2 = prefixMin(seg, tau, lo, hi);
  const lmin = m1 < m2 ? m1 : m2;
  let lband = (lmin * KAPPA_WAD) / WAD;
  if (lband > (1n << 128n) - 1n) lband = (1n << 128n) - 1n;
  const vq = virtualQuoteReserve(lband, BigInt(T) * WAD, !quoteIsToken0);
  return { ok: true, lband, depth: vq > DEPTH_MAX ? DEPTH_MAX : vq };
}

/** DepthWindow's 4 h × 7 buckets: raw minima of point and band depths (in a common unit, e.g. ETH). */
export class DepthWindow {
  private readonly pointMin = new Map<number, number>();
  private readonly bandMin = new Map<number, number>();
  historyStart = 0;
  bandHistoryStart = 0;
  lastBandTime = 0;
  lastPointDepth = Number.POSITIVE_INFINITY;

  recordPoint(t: number, depth: number, windowStart: number): void {
    if (this.historyStart === 0) this.historyStart = windowStart;
    const b = Math.floor(t / BUCKET);
    const m = this.pointMin.get(b);
    if (m === undefined || depth < m) this.pointMin.set(b, depth);
    this.lastPointDepth = depth;
  }

  recordBand(t: number, depth: number): void {
    const b = Math.floor(t / BUCKET);
    const m = this.bandMin.get(b);
    if (m === undefined || depth < m) this.bandMin.set(b, depth);
    this.lastBandTime = t;
    if (this.bandHistoryStart === 0) this.bandHistoryStart = t;
  }

  /** The floor at `now`: 0 when not covered (under 24 h of points or band samples, or no band sample in 4 h). */
  floor(now: number): { floor: number; covered: boolean; pointMin: number; bandMin: number } {
    const nb = Math.floor(now / BUCKET);
    let pm = this.lastPointDepth;
    let bm = Number.POSITIVE_INFINITY;
    for (let k = 0; k < BUCKETS; k++) {
      const p = this.pointMin.get(nb - k);
      if (p !== undefined && p < pm) pm = p;
      const b = this.bandMin.get(nb - k);
      if (b !== undefined && b < bm) bm = b;
    }
    const covered =
      this.historyStart !== 0 &&
      this.historyStart + 86_400 <= now &&
      this.bandHistoryStart !== 0 &&
      this.bandHistoryStart + 86_400 <= now &&
      now <= this.lastBandTime + BAND_MAX_AGE;
    const m = Math.min(pm, bm);
    return { floor: covered ? m : 0, covered, pointMin: pm, bandMin: bm };
  }
}

/** Placeholder tiers (spec p.11): proven ETH depth → leverage. Returns 0 below the C floor (stays WARMING). */
export function tierOf(depthEth: number, floors: readonly [number, number, number] = [100, 25, 4]): 0 | 1 | 2 | 3 {
  if (depthEth >= floors[0]) return 1;
  if (depthEth >= floors[1]) return 2;
  if (depthEth >= floors[2]) return 3;
  return 0;
}

export const LEVERAGE = [0, 100, 25, 10] as const;
