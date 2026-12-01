// Pot simulation on the exact Market rules for applying points (docs/design/core.md §4.5): on each Valid point the
// loser pays lossPayment(pot, keepWad(L, |Δ|), DUST) to the winner, Δ = twapWad − lastTwapWad, UP wins when the coin
// rises against its quote; a dead side (supply below MIN_LIVE_SUPPLY) neither pays nor receives. All arithmetic is
// packages/sdk's KeepMath and NavMath.

import {
  ethForRedeem,
  keepWad,
  lossPayment,
  mintSplit,
  navWad,
  redeemSplit,
  sharesForMint,
  twapWad,
  WAD,
} from "@sagitta/sdk";

/** core.md §3.1's example: V = A = DUST = 1e9 (NAV0 = 1), MIN_LIVE_SUPPLY = 1e3·V. */
export const DEFAULTS = { dust: 1_000_000_000n, V: 1_000_000_000n, A: 1_000_000_000n, minLive: 1_000_000_000_000n };

export type PotParams = {
  leverage: bigint;
  coinIsToken0: boolean;
  dust: bigint;
  V: bigint;
  A: bigint;
  minLive: bigint;
};

export type Pots = { up: bigint; down: bigint; supplyUp: bigint; supplyDown: bigint; lastTwap: bigint };

/** keepWad memoised per |Δ| (one cache per leverage). */
export class KeepCache {
  private readonly m = new Map<bigint, bigint>();
  constructor(readonly leverage: bigint) {}
  get(absDu: bigint): bigint {
    let k = this.m.get(absDu);
    if (k === undefined) {
      k = keepWad(this.leverage, absDu);
      if (this.m.size < 2_000_000) this.m.set(absDu, k);
    }
    return k;
  }
}

/** Applies one Valid point (core.md `_applyMove`); returns the payment (positive: DOWN paid UP). */
export function applyPoint(s: Pots, twap: bigint, p: PotParams, keeps: KeepCache): bigint {
  const d = twap - s.lastTwap;
  const du = p.coinIsToken0 ? d : -d;
  let paid = 0n;
  if (du !== 0n && s.supplyUp >= p.minLive && s.supplyDown >= p.minLive) {
    const keep = keeps.get(du < 0n ? -du : du);
    if (du > 0n) {
      paid = lossPayment(s.down, keep, p.dust);
      s.down -= paid;
      s.up += paid;
    } else {
      paid = lossPayment(s.up, keep, p.dust);
      s.up -= paid;
      s.down += paid;
      paid = -paid;
    }
  }
  s.lastTwap = twap;
  return paid;
}

/** Balanced seed: each pot `pot` wei with supply = pot shares, so NAV = (pot + A)/(supply + V) = 1 when V = A. */
export function balanced(pot: bigint, lastTwap: bigint): Pots {
  return { up: pot, down: pot, supplyUp: pot, supplyDown: pot, lastTwap };
}

export const navOf = (pot: bigint, supply: bigint, p: PotParams): number =>
  Number(navWad(pot, supply, p.V, p.A)) / Number(WAD);

/**
 * Minimal view of the replay's compressed point series (ascending g). A kept point stands for its whole identical-TWAP
 * run: g is the run's last grid time and g0, when present, its first.
 */
export type PointSeries = { n: number; g: Float64Array; dTc: Float64Array; g0?: Float64Array };

const twapCache = new Map<number, bigint>();
/** The sdk's twapWad(0, dTc, 0, W) for W = 60 (a point's TWAP), memoised. */
export function twapOf(dTc: number): bigint {
  let t = twapCache.get(dTc);
  if (t === undefined) {
    t = twapWad(0n, BigInt(dTc), 0n, 60n);
    if (twapCache.size < 4_000_000) twapCache.set(dTc, t);
  }
  return t;
}

/**
 * The TWAP in force at start time t, whose first later kept point has index i0: that point's own TWAP when its run
 * already started at or before t (g0 ≤ t), else the previous point's; with no point before t, point 0's (a compressed
 * run carries its TWAP back to the run's first grid time).
 */
function anchorTwap(pts: PointSeries, i0: number, t?: number): bigint {
  if (t !== undefined && pts.g0 && i0 < pts.n && pts.g0[i0]! <= t) return twapOf(pts.dTc[i0]!);
  return twapOf(pts.dTc[Math.max(0, i0 - 1)]!);
}

function firstAfter(pts: PointSeries, t: number): number {
  let lo = 0;
  let hi = pts.n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts.g[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Zero-flow run: both pots seeded at 1 ETH at `from` (anchored on the newest point at or before it), then only moves.
 * Isolates the move rule: how fast ETH changes hands and how often a side is crushed at this leverage.
 */
/** Per-point keeper outcome: apply normally, re-anchor (RingLag: lastTwap set, nothing paid), or never seen. */
export const APPLY = 0;
export const REANCHOR = 1;
export const SKIPPED = 2;

export function zeroFlow(
  pts: PointSeries,
  from: number,
  to: number,
  p: PotParams,
  keeps: KeepCache,
  trace?: number[],
  mask?: Uint8Array,
): ZeroFlowStats {
  const ONE = WAD;
  const i0 = firstAfter(pts, from);
  if (pts.n === 0) throw new Error("no points");
  const s = balanced(ONE, anchorTwap(pts, i0));
  const total = 2 * Number(ONE);
  let turnover = 0;
  let moves = 0;
  let points = 0;
  let minUp = s.up;
  let minDown = s.down;
  let hours = 0;
  let crushedHours = 0;
  let balancedHours = 0;
  let crushes = 0;
  let armed = true;
  let nextHour = from + 3600;
  const tick = () => {
    const share = Number(s.up) / total;
    const small = Math.min(share, 1 - share);
    trace?.push(share);
    hours++;
    if (small < 0.01) crushedHours++;
    if (share >= 0.1 && share <= 0.9) balancedHours++;
  };
  for (let i = i0; i < pts.n && pts.g[i]! <= to; i++) {
    while (pts.g[i]! > nextHour) {
      tick();
      nextHour += 3600;
    }
    const m = mask?.[i] ?? APPLY;
    if (m === SKIPPED) continue;
    if (m === REANCHOR) {
      s.lastTwap = twapOf(pts.dTc[i]!);
      continue;
    }
    const paid = applyPoint(s, twapOf(pts.dTc[i]!), p, keeps);
    points++;
    if (paid !== 0n) {
      moves++;
      turnover += Math.abs(Number(paid));
      if (s.up < minUp) minUp = s.up;
      if (s.down < minDown) minDown = s.down;
      const share = Number(s.up) / total;
      const small = Math.min(share, 1 - share);
      if (armed && small < 0.01) {
        crushes++;
        armed = false;
      } else if (!armed && small > 0.1) armed = true;
    }
  }
  while (nextHour <= to) {
    tick();
    nextHour += 3600;
  }
  const days = (to - from) / 86_400;
  return {
    points,
    movesPaid: moves,
    turnoverPerDay: turnover / total / days,
    crushedHours: crushedHours / Math.max(1, hours),
    crushes,
    balancedHours: balancedHours / Math.max(1, hours),
    finalUpShare: Number(s.up) / total,
    minLog10NavUp: Math.log10(navOf(minUp, ONE, p)),
    minLog10NavDown: Math.log10(navOf(minDown, ONE, p)),
    days,
  };
}

/**
 * Balanced-window returns: for each window [t, t + span), seed both pots at 1 ETH anchored on the newest point at or
 * before t, apply the window's points, and return UP's pot change (DOWN's is the negative: moves conserve the sum).
 */
export function balancedReturns(
  pts: PointSeries,
  starts: number[],
  span: number,
  p: PotParams,
  keeps: KeepCache,
): number[] {
  const out: number[] = [];
  for (const t of starts) {
    const i0 = firstAfter(pts, t);
    if (pts.n === 0) continue;
    const s = balanced(WAD, anchorTwap(pts, i0));
    for (let i = i0; i < pts.n && pts.g[i]! <= t + span; i++) applyPoint(s, twapOf(pts.dTc[i]!), p, keeps);
    out.push(Number(s.up) / Number(WAD) - 1);
  }
  return out;
}

/**
 * One holder's round trip with every fee, on the Market's execution rules (core.md §4.6, §4.7): commit a mint of
 * `gross` into `side` at t; it executes at the NAV right after the point at g*(t) (maturityGrid); hold; commit the
 * redeem at t + hold; it executes right after g*(t + hold). Both pots start at 1 ETH, anchored on the newest point at
 * or before t. Returns net ETH out / gross ETH in − 1.
 */
export function roundTrip(
  pts: PointSeries,
  t: number,
  hold: number,
  side: "up" | "down",
  gross: bigint,
  p: PotParams,
  keeps: KeepCache,
  maturity: (c: number) => number,
): number | null {
  const i0 = firstAfter(pts, t);
  if (pts.n === 0) return null;
  const s = balanced(WAD, anchorTwap(pts, i0, t));
  let i = i0;
  // A ticket maturing at g* executes right after the point at g*. Compression keeps a run's last point, which carries
  // g*'s TWAP whenever g* falls inside the run, so advance through the first kept point with g ≥ g* (inclusive).
  const advanceTo = (gStar: number): boolean => {
    // Both tickets can mature inside one kept run: the point already applied then carries g*'s TWAP.
    if (i > i0 && pts.g[i - 1]! >= gStar) return true;
    while (i < pts.n) {
      const g = pts.g[i]!;
      applyPoint(s, twapOf(pts.dTc[i]!), p, keeps);
      i++;
      if (g >= gStar) return true;
    }
    return false;
  };
  const own = () => (side === "up" ? s.up : s.down);
  const other = () => (side === "up" ? s.down : s.up);
  const setPots = (o: bigint, x: bigint) => {
    if (side === "up") [s.up, s.down] = [o, x];
    else [s.down, s.up] = [o, x];
  };
  const supply = () => (side === "up" ? s.supplyUp : s.supplyDown);
  const setSupply = (v: bigint) => {
    if (side === "up") s.supplyUp = v;
    else s.supplyDown = v;
  };
  // Mint executes after the maturing point; both sides are live.
  if (!advanceTo(maturity(t))) return null;
  const f = mintSplit(gross, own(), other(), false, true);
  const shares = sharesForMint(f.net, own() + f.toOwn, supply(), p.V, p.A);
  setPots(own() + f.toOwn + f.net, other() + f.toOther);
  setSupply(supply() + shares);
  // Redeem executes after the point that matures the redeem commit.
  if (!advanceTo(maturity(t + hold))) return null;
  const owed = ethForRedeem(shares, own(), supply(), p.V, p.A);
  const cap = own() - p.dust;
  const out = owed < cap ? owed : cap;
  const otherSupply = side === "up" ? s.supplyDown : s.supplyUp;
  const r = redeemSplit(out, own(), other(), otherSupply >= p.minLive && supply() - shares >= p.minLive);
  setPots(own() - out + r.toOwn, other() + r.toOther);
  setSupply(supply() - shares);
  return Number(r.net) / Number(gross) - 1;
}

export type ZeroFlowStats = {
  points: number;
  movesPaid: number;
  /** Σ|paid| / (sum of pots), per day. */
  turnoverPerDay: number;
  /** Share of hours in which the smaller pot held under 1% of the total. */
  crushedHours: number;
  /** Times the smaller pot fell under 1% of the total after having been above 10%. */
  crushes: number;
  /** Share of hours with the UP share inside [0.1, 0.9]. */
  balancedHours: number;
  finalUpShare: number;
  /** log10 of the lowest NAV each side reached (NAV0 = 1). */
  minLog10NavUp: number;
  minLog10NavDown: number;
  days: number;
};
