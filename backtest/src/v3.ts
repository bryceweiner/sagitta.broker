// Uniswap V3 observation writes and the V3Adapter's grid points, rebuilt from pool events.
//
// The write rules are V3's (UniswapV3Pool.sol, Oracle.sol): a swap writes only when it changes the tick, recording
// the PRE-swap tick and the pre-swap in-range liquidity; a mint or burn writes only when its liquidity delta is
// nonzero and the position is in range (tickLower ≤ tick < tickUpper), recording the current tick and the liquidity
// before the change; `Oracle.write` returns early when the newest observation already has this block's timestamp,
// so a pool writes at most once per second. Between two writes the tick and the in-range liquidity are constant.
//
// The grid follows docs/design/core.md §5.1 and §5.3 (feat/core-interfaces): points on a G = 5 s unix-time grid,
// each with the window [g − W, g], W = 60 s; cumulatives at grid times are interpolated inside the stored pair that
// contains g (V3 `observeSingle`'s formula); a point exists once a stored write at or after g exists; runs of
// identical TWAP keep their last point with the run's lowest depth. Depth (D-55) is the window's time-weighted mean
// in-range liquidity as a quote-side virtual reserve. All kernel math is packages/sdk's (`twapWad`,
// `harmonicLiquidity` — over one stored pair it is core.md's `pairLiquidity` — and `virtualQuoteReserve`).

import { harmonicLiquidity, twapWad, virtualQuoteReserve, WAD } from "@sagitta/sdk";
import type { PoolEvent } from "./logs";

export const W = 60;
export const G = 5;
const Q160 = 1n << 160n;
const Q128 = 1n << 128n;
const UINT128_MAX = Q128 - 1n;
const DEPTH_MAX = (1n << 96n) - 1n;

export type Observation = { ts: number; tc: number; spl: bigint };

/** One stored write: the observation it stored and the tick and in-range liquidity of the interval it closed. */
export type Write = Observation & { tick: number; liquidity: bigint };

export type PoolInit = { tick: number; liquidity: bigint; sqrtPriceX96: bigint; obs: Observation };

/** Replays one pool's events with V3's exact write rules. */
export class PoolReplay {
  tick: number;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  last: Observation;
  writes = 0;
  swaps = 0;
  mints = 0;
  burns = 0;

  constructor(
    init: PoolInit,
    private readonly onWrite: (w: Write, prev: Observation) => void = () => {},
  ) {
    this.tick = init.tick;
    this.liquidity = init.liquidity;
    this.sqrtPriceX96 = init.sqrtPriceX96;
    this.last = { ...init.obs };
  }

  apply(ev: PoolEvent): void {
    if (ev.kind === 3) return; // Initialize seeds a replay; it never writes
    if (ev.kind === 0) {
      this.swaps++;
      if (ev.tick !== this.tick) this.write(ev.ts, this.tick, this.liquidity);
      this.tick = ev.tick;
      this.liquidity = ev.liquidity;
      this.sqrtPriceX96 = ev.sqrtPriceX96;
      return;
    }
    if (ev.kind === 1) this.mints++;
    else this.burns++;
    if (ev.amount === 0n) return; // a zero-liquidity burn (fee poke) never writes
    if (ev.tickLower <= this.tick && this.tick < ev.tickUpper) {
      this.write(ev.ts, this.tick, this.liquidity);
      this.liquidity = ev.kind === 1 ? this.liquidity + ev.amount : this.liquidity - ev.amount;
    }
  }

  /** Oracle.write + transform: once per timestamp; cumulatives advance by the interval's tick and 2^128/liquidity. */
  private write(ts: number, tick: number, liquidity: bigint): void {
    const prev = this.last;
    if (prev.ts === ts) return;
    const dt = ts - prev.ts;
    const spl = (prev.spl + (BigInt(dt) << 128n) / (liquidity > 0n ? liquidity : 1n)) % Q160;
    this.last = { ts, tc: prev.tc + tick * dt, spl };
    this.writes++;
    this.onWrite({ ...this.last, tick, liquidity }, prev);
  }
}

/** One grid point: window [g − W, g]. */
export type GridPoint = {
  g: number;
  /** tickCumulative(g) − tickCumulative(g − W). */
  dTc: number;
  /** Time-weighted mean in-range liquidity over the window. */
  meanLiquidity: bigint;
  /** Quote-side virtual reserve of meanLiquidity at the window's TWAP, raw quote units, saturated at 2^96 − 1. */
  depth: bigint;
  /** Timestamp of the stored write that first lets an update append this point. */
  reveal: number;
};

/**
 * Builds every grid point from consecutive stored writes. Feed it the anchor observation (the series start, where
 * liquidity-seconds start at 0), then each write in order.
 */
export class GridBuilder {
  private prev: Observation;
  private ls = 0n; // liquidity-seconds cumulative at prev.ts, wrapping uint160
  private nextGrid: number;
  private readonly ring = new Map<number, { tc: number; ls: bigint }>();
  /** The interval tick of the newest consumed pair (core.md's τ, the band's second anchor). */
  lastWriteTick: number | null = null;

  constructor(
    anchor: Observation,
    private readonly quoteIsToken0: boolean,
    private readonly emit: (p: GridPoint) => void,
    /** The grid step (core.md's G; OD-17 compares 5 s with 10 s). */
    readonly step: number = G,
  ) {
    this.prev = { ...anchor };
    this.nextGrid = anchor.ts - (anchor.ts % step) + step;
    if (anchor.ts % step === 0) this.ring.set(anchor.ts, { tc: anchor.tc, ls: 0n });
  }

  /** Consumes the pair (prev, o]. */
  push(o: Observation): void {
    const prev = this.prev;
    const dt = o.ts - prev.ts;
    if (dt <= 0) throw new Error(`writes out of order: ${prev.ts} then ${o.ts}`);
    const dTcPair = o.tc - prev.tc;
    if (dTcPair % dt !== 0) throw new Error(`pair tick is not an integer: ${dTcPair}/${dt}`);
    const tau = dTcPair / dt;
    const dSpl = (o.spl - prev.spl + Q160) % Q160;
    const lambda = dSpl === 0n ? 0n : harmonicLiquidity(BigInt(dt), dSpl);
    const step = this.step;
    for (let g = this.nextGrid; g <= o.ts; g += step) {
      const tcG = prev.tc + tau * (g - prev.ts);
      const lsG = (this.ls + lambda * BigInt(g - prev.ts)) % Q160;
      this.ring.set(g, { tc: tcG, ls: lsG });
      this.ring.delete(g - W - step);
      const start = this.ring.get(g - W);
      if (start) this.candidate(g, tcG - start.tc, (lsG - start.ls + Q160) % Q160, o.ts);
      this.nextGrid = g + step;
    }
    this.ls = (this.ls + lambda * BigInt(dt)) % Q160;
    this.prev = { ...o };
    this.lastWriteTick = tau;
  }

  private lastKey = "";
  private lastDepth = 0n;
  private lastMean = 0n;

  private candidate(g: number, dTc: number, dLs: bigint, reveal: number): void {
    let mean = dLs / BigInt(W);
    if (mean > UINT128_MAX) mean = UINT128_MAX;
    const key = `${dTc}:${mean}`;
    if (key !== this.lastKey) {
      const twap = twapWad(0n, BigInt(dTc), 0n, BigInt(W));
      const vq = virtualQuoteReserve(mean, twap, !this.quoteIsToken0);
      this.lastDepth = vq > DEPTH_MAX ? DEPTH_MAX : vq;
      this.lastMean = mean;
      this.lastKey = key;
    }
    this.emit({ g, dTc, meanLiquidity: this.lastMean, depth: this.lastDepth, reveal });
  }
}

/** The adapter's TWAP for a point, as a 1e18-scaled tick (floor toward −∞). */
export const pointTwapWad = (dTc: number): bigint => twapWad(0n, BigInt(dTc), 0n, BigInt(W));

/** floor(twapWad / 1e18): the point's tick (core.md's `lastTick`). */
export const pointTick = (dTc: number): number => {
  const t = pointTwapWad(dTc);
  const q = t / WAD;
  return Number(t < 0n && t % WAD !== 0n ? q - 1n : q);
};

/**
 * The first grid time whose window starts after a commit at clock c: g* = (⌊(c + W)/G⌋ + 1)·G (core.md §5.3,
 * "Maturity"). A ticket committed at c executes at the NAV right after the point at g* (or the last point of g*'s
 * identical run, which has the same NAV).
 */
export const maturityGrid = (c: number, step: number = G): number => (Math.floor((c + W) / step) + 1) * step;

/**
 * Grid steps V3Adapter.update spends on one stored pair (prevTs, ts] (core.md §5.3): every transition grid time
 * (g < prevTs + W, a window whose start is stored before the pair) and every grid time from gKeep on (checkpoints a
 * later window may start at, and the pair's last grid point); the constant middle is skipped. MAX_STEPS = 8 per call
 * bounds these steps, MAX_READS = 32 the observations read.
 */
export function stepsFor(prevTs: number, ts: number, step: number = G): number {
  const gKeep = ts - W - ((((ts - W) % step) + step) % step) + step;
  let n = 0;
  for (let g = prevTs - (((prevTs % step) + step) % step) + step; g <= ts; ) {
    if (!(g < prevTs + W) && g < gKeep) {
      g = gKeep;
      continue;
    }
    n++;
    g += step;
  }
  return n;
}

export const MAX_STEPS = 8;
export const MAX_READS = 32;

/**
 * The fewest update calls that consume a run of stored writes (consecutive pairs needing `steps[i]` grid steps):
 * each call makes one initial read, then reads one write per pair (at most MAX_READS in all) and spends at most
 * MAX_STEPS steps; a pair left unfinished is read again by the next call (its observation index does not advance).
 */
export function updateCalls(steps: ArrayLike<number>, from = 0, to = steps.length, maxSteps = MAX_STEPS): number {
  let calls = 0;
  let i = from;
  let left = i < to ? steps[i]! : 0;
  while (i < to) {
    calls++;
    let reads = 1;
    let used = 0;
    while (i < to && reads < MAX_READS) {
      reads++;
      if (left > 0 && used === maxSteps) break;
      const take = Math.min(left, maxSteps - used);
      used += take;
      left -= take;
      if (left > 0) break;
      i++;
      left = i < to ? steps[i]! : 0;
    }
  }
  return calls;
}

/** Compresses runs of identical dTc to their last point, carrying the run's lowest depth (core.md `_candidate`). */
export function compressRuns(points: GridPoint[]): GridPoint[] {
  const out: GridPoint[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && last.dTc === p.dTc) {
      out[out.length - 1] = { ...p, depth: last.depth < p.depth ? last.depth : p.depth };
    } else out.push(p);
  }
  return out;
}
