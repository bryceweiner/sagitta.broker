// The BurnVault's spend and floor (core.md §7.2): `burn_meme`'s 5% bound (MAX_BURN_SHARE_BPS), with the spend fixed
// by formula instead of chosen by the caller, and a floor below a stored-data price source's quote. Every function is
// bit-exact with its Solidity twin in contracts/src/core/lib/BurnMath.sol; the vectors in
// contracts/test/vectors/burn.json (written by scripts/gen-burn-vectors.ts and checked against
// scripts/burn_reference.py) pin both.
//
// Units are wei and token base units. A call that reverts on chain throws `MathRevert` with the Solidity error's
// name; an argument outside uint256 throws `RangeError`.

import { BPS, MathRevert, PANIC_ARITHMETIC } from "./math";

/** The largest share of the vault's balance one buyAndBurn spends: 5%. */
export const MAX_SPEND_BPS = 500n;
/** The BurnVault constructor's bounds on FLOOR_DISCOUNT_BPS. */
export const MIN_FLOOR_DISCOUNT_BPS = 100n;
export const MAX_FLOOR_DISCOUNT_BPS = 3_000n;
/** The least time between two buyAndBurn calls, in seconds. */
export const BURN_COOLDOWN_SECS = 60n;
/** Where the burner sends the bought tokens; the vault checks this account's balance gain. */
export const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD" as const;

const UINT256_MAX = (1n << 256n) - 1n;

function uint256(name: string, v: bigint): bigint {
  if (v < 0n || v > UINT256_MAX) throw new RangeError(`${name} is not a uint256: ${v}`);
  return v;
}

/** The ETH one buyAndBurn spends: min(floor(balance · 5%), maxSpend). `BurnMath.spendOf`. */
export function spendOf(balance: bigint, maxSpend: bigint): bigint {
  uint256("balance", balance);
  uint256("maxSpend", maxSpend);
  const share = (balance * MAX_SPEND_BPS) / BPS;
  return share < maxSpend ? share : maxSpend;
}

/**
 * What buyAndBurn would spend now: min(5% of the free balance, maxSpend), the free balance being what the vault holds
 * less the grid fees it owes (totalOwed), floored at 0. `BurnVault.previewSpend`. A burn credits its unpaid grid
 * readings first (out of the free balance), and reverts NothingToSpend when its spend would be less than them.
 */
export function previewSpend(balance: bigint, totalOwed: bigint, maxSpend: bigint): bigint {
  uint256("totalOwed", totalOwed);
  return spendOf(uint256("balance", balance) > totalOwed ? balance - totalOwed : 0n, maxSpend);
}

/**
 * The vault's own floor: floor(tokensAtPrice · (BPS − discountBps) / BPS). `BurnMath.floorOutOf`. Throws
 * `MathRevert("Panic(0x11)")` when discountBps > BPS, as Solidity's checked subtraction reverts.
 */
export function floorOutOf(tokensAtPrice: bigint, discountBps: bigint): bigint {
  uint256("tokensAtPrice", tokensAtPrice);
  uint256("discountBps", discountBps);
  if (discountBps > BPS) throw new MathRevert(PANIC_ARITHMETIC);
  return (tokensAtPrice * (BPS - discountBps)) / BPS;
}

/** The least DEAD must gain: max(the vault's floor, the burner's minOut). `BurnMath.minOutOf`. */
export function minOutOf(floorOut: bigint, burnerMinOut: bigint): bigint {
  uint256("floorOut", floorOut);
  uint256("burnerMinOut", burnerMinOut);
  return floorOut > burnerMinOut ? floorOut : burnerMinOut;
}

// ───────────────────────────── the v4 burn (C3; core.md §7.2a, V4-11) ─────────────────────────────
// New code. The mirrors of BurnVault's window arithmetic (nextBurnWindow), V4BurnPrice's four-reading floor
// (tokensAt, burnTokensFor) and V4Burner's price limit and minOut (burnLimit, burnerMinOut), bit-exact with
// contracts/src/core/BurnVault.sol, contracts/src/v4/V4BurnPrice.sol and contracts/src/v4/V4Burner.sol. burn.json's
// tokensAt, burnTokensFor, burnLimit and nextBurnWindow sections pin them (contracts/test/unit/V4BurnVectors.t.sol
// replays them against the real contracts).

/** Burns run only in the first BURN_OPEN seconds of each BURN_PERIOD (BurnVault). */
export const BURN_PERIOD_S = 600n;
export const BURN_OPEN_S = 10n;
/** V4BurnPrice: the anchor (median of the three grid readings before the fresh one) less 10%. */
export const ANCHOR_SLACK_BPS = 1_000n;
/** V4Burner: the swap's sqrtP may fall at most 15 bps from the higher of the proven fresh price and the live sqrtP. */
export const MOVE_BPS = 15n;
/** V4Burner: minOut allows 3% for impact and drift, besides the hook's skim. */
export const ALLOW_BPS = 300n;
/** v4-core TickMath.MIN_SQRT_PRICE (the limit's floor is one above it). */
export const MIN_SQRT_PRICE = 4_295_128_739n;

const Q96 = 1n << 96n;

/** FixedPointMathLib.fullMulDiv: floor(a · b / d), reverting FullMulDivFailed when it does not fit uint256 (d > 0). */
function fullMulDiv(a: bigint, b: bigint, d: bigint): bigint {
  const r = (a * b) / d;
  if (r > UINT256_MAX) throw new MathRevert("FullMulDivFailed()");
  return r;
}

/** V4BurnPrice.grid(j) = j·600 - 1: the second before window j opens, whose reading the burn of window j needs. */
export function burnGrid(j: bigint): bigint {
  uint256("j", j);
  if (j * BURN_PERIOD_S === 0n) throw new MathRevert(PANIC_ARITHMETIC);
  return j * BURN_PERIOD_S - 1n;
}

/** The four grid seconds a burn at `now` needs, freshest first: grid(k), grid(k - 1), grid(k - 2), grid(k - 3), k = now / 600. */
export function burnGridSeconds(now: bigint): readonly [bigint, bigint, bigint, bigint] {
  const k = uint256("now", now) / BURN_PERIOD_S;
  return [burnGrid(k), burnGrid(k - 1n), burnGrid(k - 2n), burnGrid(k - 3n)];
}

/** V4BurnPrice.tokensAt: what ethIn buys at sqrtPriceX96 sqrtP, ethIn · sqrtP² / 2^192, two floored fullMulDivs. */
export function tokensAt(ethIn: bigint, sqrtP: bigint): bigint {
  uint256("ethIn", ethIn);
  uint256("sqrtP", sqrtP);
  return fullMulDiv(fullMulDiv(ethIn, sqrtP, Q96), sqrtP, Q96);
}

/** The median of three (V4BurnPrice._median). */
export function median3(a: bigint, b: bigint, c: bigint): bigint {
  if (a > b) [a, b] = [b, a];
  if (b > c) b = c;
  return a > b ? a : b;
}

/** V4BurnPrice.freshSqrtP: the lower of grid(k)'s and grid(k - 1)'s sqrtP, the fresh term's pair and the limit's proven term. */
export function freshSqrtP(sp0: bigint, sp1: bigint): bigint {
  return sp0 < sp1 ? sp0 : sp1;
}

export type BurnFloor = {
  /** V4BurnPrice.tokensFor(ethIn): max(tFresh, tAnchor), before the vault's FLOOR_DISCOUNT_BPS. */
  readonly tokens: bigint;
  /** min(t(grid k), t(grid k - 1)). */
  readonly fresh: bigint;
  /** t(median(grid k - 1, k - 2, k - 3)) · 90%. */
  readonly anchor: bigint;
  /** freshSqrtP(sp0, sp1). */
  readonly freshSqrtP: bigint;
};

/**
 * V4BurnPrice.tokensFor from the four grid readings' sqrtPriceX96, freshest first (sp0 = grid k): the fresh term
 * min(t0, t1), so one held sell push across grid(k) cannot veto a window, and the median of the three before it less
 * ANCHOR_SLACK_BPS, so loosening the floor needs held buy pushes across two of them.
 */
export function burnTokensFor(ethIn: bigint, sp0: bigint, sp1: bigint, sp2: bigint, sp3: bigint): BurnFloor {
  const t0 = tokensAt(ethIn, sp0);
  const t1 = tokensAt(ethIn, sp1);
  const fresh = t0 < t1 ? t0 : t1;
  const tm = tokensAt(ethIn, median3(sp1, sp2, sp3));
  const scaled = tm * (BPS - ANCHOR_SLACK_BPS);
  if (scaled > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  const anchor = scaled / BPS;
  return { tokens: fresh > anchor ? fresh : anchor, fresh, anchor, freshSqrtP: freshSqrtP(sp0, sp1) };
}

/**
 * V4Burner's swap limit: MOVE_BPS below the higher (the tighter, as buying with ETH lowers sqrtP) of the proven fresh
 * sqrtP (freshSqrtP(sp0, sp1)) and the pool's live sqrtP, never at or below MIN_SQRT_PRICE. The live value only
 * tightens it (rule zero's reading). Both inputs are uint160.
 */
export function burnLimit(proven: bigint, live: bigint): bigint {
  const max160 = (1n << 160n) - 1n;
  if (proven < 0n || proven > max160) throw new RangeError(`proven is not a uint160: ${proven}`);
  if (live < 0n || live > max160) throw new RangeError(`live is not a uint160: ${live}`);
  const l = ((live > proven ? live : proven) * (BPS - MOVE_BPS)) / BPS;
  return l > MIN_SQRT_PRICE ? l : MIN_SQRT_PRICE + 1n;
}

/** V4Burner.burn skips the window (reverts Partial(0, ethIn)) when the live sqrtP is at or below the limit already. */
export function burnSkips(limit: bigint, live: bigint): boolean {
  return limit >= live;
}

/** V4Burner.minOut: the price source's quote less the hook's skim (fee + creator tax, bps) and ALLOW_BPS. */
export function burnerMinOut(tokensFor: bigint, skimBps: bigint): bigint {
  uint256("tokensFor", tokensFor);
  if (skimBps < 0n || skimBps + ALLOW_BPS >= BPS) throw new RangeError(`skimBps out of range: ${skimBps}`);
  const p = tokensFor * (BPS - skimBps - ALLOW_BPS);
  if (p > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  return p / BPS;
}

/** BurnVault: a burn may run only while now % 600 < 10. */
export function inBurnWindow(now: bigint): boolean {
  return uint256("now", now) % BURN_PERIOD_S < BURN_OPEN_S;
}

/**
 * BurnVault.nextBurnWindow: the earliest second at or after now inside a window that the 60 s cooldown since lastBurnAt
 * allows (now itself while a window is open and the cooldown is over).
 */
export function nextBurnWindow(now: bigint, lastBurnAt: bigint): bigint {
  uint256("now", now);
  if (lastBurnAt < 0n || lastBurnAt >= 1n << 40n) throw new RangeError(`lastBurnAt is not a uint40: ${lastBurnAt}`);
  let opensAt = lastBurnAt + BURN_COOLDOWN_SECS;
  if (opensAt < now) opensAt = now;
  if (opensAt % BURN_PERIOD_S >= BURN_OPEN_S) {
    if (opensAt - (opensAt % BURN_PERIOD_S) + BURN_PERIOD_S > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
    opensAt = opensAt - (opensAt % BURN_PERIOD_S) + BURN_PERIOD_S;
  }
  return opensAt;
}

/**
 * The most a burn moves the price and what that move pays at `leverage`: the swap's sqrtP falls at most MOVE_BPS, so the
 * price at most 1 - (1 - 0.0015)² ≈ 0.30%, and the side that loses on a rise pays 1 - 1.0001^(-L·|Δtick|) of its pot,
 * which is 1 - (1 - 0.0015)^(2L): about 26% of the DOWN pot at 100×. Display figures (floats), as the market page shows.
 */
export function burnMoveCap(leverage = 100): { readonly movePct: number; readonly payPct: number } {
  const r = 1 - Number(MOVE_BPS) / 10_000;
  return { movePct: (1 - r * r) * 100, payPct: (1 - r ** (2 * leverage)) * 100 };
}
