// Push pricing on a V3 tick profile (spec pp. 10–11, core.md §4.6a and §5.5a): the quote that moves a pool's price by
// δ (Uniswap's segment math across initialized ticks) and the share of the losing pot a held push wins.

import type { PoolMeta } from "./state";

const LN = Math.log(1.0001);

/** The pair bound on pots (core.md D-52): pot[Up] + pot[Down] ≤ k·c·R/L. */
export const K_POT = 2 + 1 / 40;

/** Push sizes priced at every state: 2 ticks (the linear limit, where most hours' best push sits) to 2%. */
export const PUSH_DELTAS = [0.0002, 0.0005, 0.001, 0.005, 0.01, 0.02] as const;
/** Legs per state: each δ up, then down. */
export const N_LEGS = PUSH_DELTAS.length * 2;

/** Ticks a δ move spans (coin price × (1 + δ) or ÷ (1 + δ)). */
export const ticksFor = (delta: number) => Math.log(1 + delta) / LN;

/** Share of the losing pot paid when the TWAP moves `ticks` at leverage L (spec p.3). */
export const payoutFraction = (L: number, ticks: number) => 1 - 1.0001 ** (-L * ticks);

export type PushProfile = { tick: number; sqrtPriceX96: string | bigint; liquidity: string | bigint; ticks: [number, string | bigint][] };

/**
 * Raw token amounts to move the pool's tick by `dTick` (positive: up) from the sampled state, with no fee.
 * Liquidity is walked across initialized ticks by Uniswap's crossing rule.
 */
export function swapToTick(p: PushProfile, dTick: number): { amount0: number; amount1: number; reached: boolean } {
  let s = Number(BigInt(p.sqrtPriceX96)) / 2 ** 96;
  const target = s * Math.sqrt(1.0001 ** dTick);
  let L = Number(BigInt(p.liquidity));
  const ticks = p.ticks.map(([t, n]) => [t, Number(BigInt(n))] as const);
  let a0 = 0;
  let a1 = 0;
  if (dTick > 0) {
    let i = ticks.findIndex(([t]) => t > p.tick);
    if (i < 0) i = ticks.length;
    while (true) {
      const next = i < ticks.length ? Math.sqrt(1.0001 ** ticks[i]![0]) : Number.POSITIVE_INFINITY;
      const b = Math.min(next, target);
      a1 += L * (b - s);
      a0 += L * (1 / s - 1 / b);
      s = b;
      if (b >= target) return { amount0: -a0, amount1: a1, reached: true };
      if (i >= ticks.length) return { amount0: -a0, amount1: a1, reached: false };
      L += ticks[i]![1];
      i++;
    }
  }
  let i = -1;
  for (let j = 0; j < ticks.length; j++) if (ticks[j]![0] <= p.tick) i = j;
  while (true) {
    const next = i >= 0 ? Math.sqrt(1.0001 ** ticks[i]![0]) : 0;
    const b = Math.max(next, target);
    a0 += L * (1 / b - 1 / s);
    a1 += L * (s - b);
    s = b;
    if (b <= target) return { amount0: a0, amount1: -a1, reached: true };
    if (i < 0) return { amount0: a0, amount1: -a1, reached: false };
    L -= ticks[i]![1];
    i--;
  }
}

/** Quote amount (raw units) that changes hands in a coin-price push of δ, up or down; null if the profile runs out. */
export function pushQuote(p: PushProfile, meta: Pick<PoolMeta, "quoteIsToken0">, delta: number, up: boolean): number | null {
  const t = ticksFor(delta);
  const coinIsToken0 = !meta.quoteIsToken0;
  // Coin price up = tick up when the coin is token0, tick down when it is token1.
  const dTick = (up ? 1 : -1) * (coinIsToken0 ? t : -t);
  const r = swapToTick(p, dTick);
  if (!r.reached) return null;
  return Math.abs(meta.quoteIsToken0 ? r.amount0 : r.amount1);
}

/** Every leg's push quote at one state (raw quote units; NaN where the profile runs out). */
export function pushLegs(p: PushProfile, meta: Pick<PoolMeta, "quoteIsToken0">): Float64Array {
  const out = new Float64Array(N_LEGS);
  // Convert the profile once; swapToTick's walk is the same for every leg.
  const q: PushProfile = { tick: p.tick, sqrtPriceX96: p.sqrtPriceX96, liquidity: p.liquidity, ticks: p.ticks };
  PUSH_DELTAS.forEach((d, j) => {
    out[2 * j] = pushQuote(q, meta, d, true) ?? Number.NaN;
    out[2 * j + 1] = pushQuote(q, meta, d, false) ?? Number.NaN;
  });
  return out;
}
