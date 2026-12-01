// What a mint is worth after a price move, from the pots alone. Every step is the kernel in math.ts (bit-exact with
// the Solidity libraries), composed in the order docs/design/core.md §4.5-4.7 (feat/core-interfaces) gives the
// Market: a move pays 1 − 1.0001^(−L·|Δtick|) of the losing pot (keepWad, lossPayment), a mint settles as
// market.ts's settleMint (SettleMath.mint: the fee split, the price, the pots), a redeem pays NAV less 4%
// (ethForRedeem, feeOf). On a V4 market (`continuous`, V4-21) the move pays at participation ρ(min supply), the
// mint's fee parts follow each side's ρ, and its funding share is V4-22's ramp. A rise and a fall are both read
// exactly, in integer ticks.
// Re-check the composition against Market.sol when P1.2 lands, and read the market's own parameters instead of
// PLACEHOLDER_PARAMS once its ABI exists.

import { MintOutcome, participate, settleMint } from "./market";
import { WAD, ethForRedeem, feeOf, keepWad, lossPayment, type Split } from "./math";
import { DOWN, LEVERAGE, SIDES, UP, otherSide, type Side } from "./names";

/** The market immutables the kernel needs. */
export interface KernelParams {
  /** Leverage L. */
  leverage: bigint;
  /** A losing pot always keeps at least DUST. */
  dust: bigint;
  /** Virtual shares V and virtual assets A: NAV = (pot + A) / (supply + V). */
  virtualShares: bigint;
  virtualAssets: bigint;
  /**
   * Pool and Feed: a side with less real supply is dead, it neither pays nor receives a move or a funding share. V4
   * (`continuous`): it plays at reduced size, participation (supply + V) / (MIN_LIVE_SUPPLY + V), and only an empty
   * side stops.
   */
  minLiveSupply: bigint;
  /**
   * The market settles with continuous participation (V4 markets, V4-21; views.ts kernelParams sets it from the
   * market's kind). Omitted or false: D-36's binary liveness (Pool and Feed).
   */
  continuous?: boolean;
}

/**
 * Placeholders until the core contracts land: L = LEVERAGE, the fixed 100× (owner, 2026-11-04), and P0.5's
 * recommendation for the rest (docs/params.md on research/backtest: DUST = V = A = 1e9, MIN_LIVE_SUPPLY = 1e12).
 */
export const PLACEHOLDER_PARAMS: KernelParams = {
  leverage: BigInt(LEVERAGE),
  dust: 1_000_000_000n,
  virtualShares: 1_000_000_000n,
  virtualAssets: 1_000_000_000n,
  minLiveSupply: 1_000_000_000_000n,
};

/** A market's two pots, [UP, DOWN]. */
export interface Pots {
  /** ETH in each pot, wei. */
  pot: readonly [bigint, bigint];
  /** Real share supply of each side, base units, including shares held in custody for pending redeems. */
  supply: readonly [bigint, bigint];
}

function set<T>(pair: readonly [T, T], side: Side, value: T): [T, T] {
  return side === UP ? [value, pair[1]] : [pair[0], value];
}

const ratio = (a: bigint, b: bigint) => Number(a) / Number(b);

const LN_1_0001 = Math.log1p(0.0001);

/**
 * The 1e18-scaled tick move for a price move by `move`, a fraction (0.01 is +1%), signed so that a rise is positive.
 * A rise is the UP direction for every market: the Market orients ticks so that UP wins when the coin's price rises.
 * Exact to the double's precision, which is all a typed-in move carries.
 */
export function moveTicks(move: number): bigint {
  if (!Number.isFinite(move) || move <= -1) throw new RangeError(`a move is a finite fraction above −1: ${move}`);
  return BigInt(Math.round((Math.log1p(move) / LN_1_0001) * 1e18));
}

/** True when the side's real supply reaches MIN_LIVE_SUPPLY (IMarket.isLive; on V4, full participation). */
export function isLive(p: Pots, params: KernelParams, side: Side): boolean {
  return p.supply[side] >= params.minLiveSupply;
}

/**
 * What fraction of a full move the market's readings pay now, as a WAD (1e18 is 100%). Pool and Feed: 1e18 while both
 * sides are live, else 0. V4 (V4-21): ρ of the smaller side, rounded down: 0 when a side is empty, else
 * min(1, (min supply + V) / (MIN_LIVE_SUPPLY + V)). The app shows "moves pay at x%" below 1e18 on a V4 market.
 */
export function participationWad(p: Pots, params: KernelParams): bigint {
  const sMin = p.supply[UP] < p.supply[DOWN] ? p.supply[UP] : p.supply[DOWN];
  if (!params.continuous) return sMin >= params.minLiveSupply ? WAD : 0n;
  return participate(WAD, sMin, params.virtualShares, params.minLiveSupply);
}

/**
 * The Market's `_apply`: for a tick move `du` (UP-positive, 1e18-scaled) the losing pot pays
 * lossPayment(pot, keepWad(L, |du|), DUST) to the winner, provided both sides are live (Pool, Feed); on a V4 market
 * (`continuous`) at participation ρ(min supply), rounded down, while neither side is empty. Conserves the pots' sum.
 */
export function applyMove(p: Pots, params: KernelParams, du: bigint): { pots: Pots; paid: bigint; winner: Side | null } {
  const sMin = p.supply[UP] < p.supply[DOWN] ? p.supply[UP] : p.supply[DOWN];
  const plays = params.continuous ? sMin !== 0n : sMin >= params.minLiveSupply;
  if (du === 0n || !plays) return { pots: p, paid: 0n, winner: null };
  const winner: Side = du > 0n ? UP : DOWN;
  const loser = otherSide(winner);
  let paid = lossPayment(p.pot[loser], keepWad(params.leverage, du < 0n ? -du : du), params.dust);
  if (params.continuous) paid = participate(paid, sMin, params.virtualShares, params.minLiveSupply);
  const pot = set(set(p.pot, loser, p.pot[loser] - paid), winner, p.pot[winner] + paid);
  return { pots: { pot, supply: p.supply }, paid, winner };
}

/** A simulated mint: its shares and the pots after it, or why the Market would refund it. */
export type MintResult =
  | { ok: true; pots: Pots; shares: bigint; split: Split; mechToBurn: bigint }
  | { ok: false; reason: "ZeroShares" | "BelowLive" | "SupplyCap" };

/**
 * The Market's `_execMint`, through market.ts's settleMint (SettleMath.mint, bit-exact): the 4% fee splits by
 * mintSplit (the funding rule reads the post-mint pots: 90% to a smaller other pot, or on a V4 market V4-22's ramp,
 * `fundingRamp`), shares are priced at NAV after the side's own mech credit
 * (before it when the side is being revived; V4: after the part of it the side's participation gives its holders),
 * and both pots are credited. On a V4 market the side keeps its cut at its participation after the fill, the rest
 * burns (mechToBurn), and a side short of MIN_LIVE_SUPPLY never refunds BelowLive. A fill that rolls the side reports
 * its shares and supply in the new epoch's units.
 */
export function simulateMint(p: Pots, params: KernelParams, side: Side, gross: bigint, referred = false): MintResult {
  const o = otherSide(side);
  const b = { ownPot: p.pot[side], otherPot: p.pot[o], ownSupply: p.supply[side], otherSupply: p.supply[o] };
  const k = { virtualShares: params.virtualShares, virtualAssets: params.virtualAssets, dust: params.dust, minLiveSupply: params.minLiveSupply };
  const m = settleMint(gross, b, referred, k, params.continuous ?? false);
  if (m.outcome === MintOutcome.ZeroShares) return { ok: false, reason: "ZeroShares" };
  if (m.outcome === MintOutcome.BelowLive) return { ok: false, reason: "BelowLive" };
  if (m.outcome === MintOutcome.SupplyCap) return { ok: false, reason: "SupplyCap" };
  const f = m.split;
  const pot = set(set(p.pot, side, p.pot[side] + f.toOwn + f.net), o, p.pot[o] + f.toOther);
  const supply = set(p.supply, side, (m.rolls ? m.rolledSupply : p.supply[side]) + m.shares);
  return { ok: true, pots: { pot, supply }, shares: m.shares, split: f, mechToBurn: m.mechToBurn };
}

/** What a redeem of `shares` pays at the current NAV (the Market's `_execRedeem`, as the redeemer sees it). */
export interface RedeemQuote {
  /** shares × NAV, clamped so the pot keeps DUST. */
  gross: bigint;
  /** 4% of gross, rounded up. */
  fee: bigint;
  /** What the recipient is paid. */
  net: bigint;
}

export function redeemQuote(p: Pots, params: KernelParams, side: Side, shares: bigint): RedeemQuote {
  if (shares < 0n || shares > p.supply[side]) throw new RangeError(`shares must be within the side's supply: ${shares}`);
  const pot = p.pot[side];
  const nav = ethForRedeem(shares, pot, p.supply[side], params.virtualShares, params.virtualAssets);
  const room = pot > params.dust ? pot - params.dust : 0n;
  const gross = nav < room ? nav : room;
  const fee = feeOf(gross);
  return { gross, fee, net: gross - fee };
}

/** The ETH `shares` of `side` redeem for now, net of the 4% fee. */
export function exitValue(p: Pots, params: KernelParams, side: Side, shares: bigint): bigint {
  return redeemQuote(p, params, side, shares).net;
}

/**
 * "Pays if right": L × other pot / own pot. Infinite when the own pot is empty and the
 * other is not, NaN when both are.
 */
export function leverageNow(own: bigint, other: bigint, leverage: bigint = PLACEHOLDER_PARAMS.leverage): number {
  if (own > 0n) return ratio(leverage * other, own);
  return other > 0n ? Infinity : Number.NaN;
}

/**
 * What a price move of size |move| does to a side's NAV: the fraction it gains when the price moves its way (a rise
 * for UP, a fall for DOWN) and the fraction it loses when the price moves the other way (LevNow's "A 0.1% move: +X%
 * your way · −9.5% not"). The two moves are read exactly, so a fall counts its own ticks. 0 while either side is dead
 * (V4: empty), and scaled by participation below MIN_LIVE_SUPPLY on V4.
 * |move| must be below 1: a fall of 100% has no tick count, so it throws RangeError.
 */
export function moveImpact(p: Pots, params: KernelParams, side: Side, move: number): { win: number; lose: number } {
  const m = Math.abs(move);
  const rise = moveTicks(m);
  const fall = moveTicks(-m);
  const nav = p.pot[side] + params.virtualAssets;
  return {
    win: ratio(applyMove(p, params, side === UP ? rise : fall).paid, nav),
    lose: ratio(applyMove(p, params, side === UP ? fall : rise).paid, nav),
  };
}

/** One cell of the what-if table: what the shares redeem for after the move. */
export interface WhatIfCell {
  /** Net ETH out after the move, both 4% fees paid. */
  value: bigint;
  /** value − gross. */
  pnl: bigint;
  /** value / gross − 1. */
  ret: number;
}

export interface WhatIfRow {
  /** The coin's price move, a fraction: 0.01 is +1%. */
  move: number;
  /** The move as a short signed percent: "+1%", "0%", "−0.5%". */
  label: string;
  /** [UP, DOWN]; null where that side's mint would be refunded. */
  cells: readonly [WhatIfCell | null, WhatIfCell | null];
}

/** The what-if table for one amount, one column per side (the way the two big buttons read). */
export interface WhatIf {
  gross: bigint;
  /** "You get": shares each side's mint would buy, null where it would be refunded. */
  shares: readonly [bigint | null, bigint | null];
  /** "Pays if right": each side's leverage after its own mint. */
  leverage: readonly [number, number];
  rows: WhatIfRow[];
}

/** The default rows: +1%, flat, −1%. */
export const DEFAULT_MOVES: readonly number[] = [0.01, 0, -0.01];

function moveLabel(move: number): string {
  const s = (Math.abs(move) * 100).toFixed(4).replace(/\.?0+$/, "");
  return s === "0" ? "0%" : `${move < 0 ? "−" : "+"}${s}%`;
}

/**
 * What minting `gross` wei into each side is worth after each move in `moves`. Each column
 * mints into the pots as they stand (after `pending`, a tick move already under way that the fill reading will pay),
 * applies the move, and redeems the shares at the NAV that follows. Fees in and out are both counted.
 */
export function whatIf(
  p: Pots,
  params: KernelParams,
  gross: bigint,
  opts: { moves?: readonly number[]; referred?: boolean; pending?: bigint } = {},
): WhatIf {
  if (gross <= 0n) throw new RangeError(`gross must be positive: ${gross}`);
  const start = opts.pending ? applyMove(p, params, opts.pending).pots : p;
  const mints = SIDES.map((s) => simulateMint(start, params, s, gross, opts.referred)) as [MintResult, MintResult];
  const leverage = SIDES.map((s) => {
    const r = mints[s];
    const pots = r.ok ? r.pots : start;
    return leverageNow(pots.pot[s], pots.pot[otherSide(s)], params.leverage);
  }) as [number, number];
  const rows = (opts.moves ?? DEFAULT_MOVES).map((move): WhatIfRow => {
    const du = moveTicks(move);
    const cells = SIDES.map((s): WhatIfCell | null => {
      const r = mints[s];
      if (!r.ok) return null;
      const value = exitValue(applyMove(r.pots, params, du).pots, params, s, r.shares);
      return { value, pnl: value - gross, ret: ratio(value, gross) - 1 };
    }) as [WhatIfCell | null, WhatIfCell | null];
    return { move, label: moveLabel(move), cells };
  });
  return { gross, shares: [mints[UP].ok ? mints[UP].shares : null, mints[DOWN].ok ? mints[DOWN].shares : null], leverage, rows };
}
