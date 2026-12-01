// v4 markets on the site: the proof fee a commit sends, what a ticket gives up if its own price goes unproven, where the
// market's next price proof stands and when the page offers to post it from the visitor's wallet, the burn panel's
// figures, and the house rules behind them. Pure, so the ticket, the market page, the data layer and the tests share
// them. Every number comes from @sagitta/sdk's constants (the contracts' own) or the API's fields, never typed here.
import {
  BPS,
  BURN_OPEN_S,
  BURN_PERIOD_S,
  burnGrid,
  commitSecondOf,
  FORFEIT_BPS,
  forfeitOf,
  GAP,
  MAX_WAIT,
  PROOF_WINDOW,
  type Consts,
  PLACEHOLDER_PARAMS,
  redeemForfeit,
} from "@sagitta/sdk";
import type { MarketView, ProofView, Side } from "../data/types";
import { pct } from "./format";

/** A v4 market: its prices are proven slot0 values of past seconds, and each commit pays a proof fee. */
export const isV4 = (v: Pick<MarketView, "v4">): boolean => !!v.v4;

/** A v4 market's settlement constants: its own (MarketView.consts, the SDK's settleConsts of the chain view) when the
 *  chain was read, else core.md §12's (the SDK's PLACEHOLDER_PARAMS). Every market kind's estimates use them (lib/quote.ts). */
export function v4Consts(v: Pick<MarketView, "consts">): Consts {
  const c = v.consts;
  if (c) return { virtualShares: BigInt(c.virtualShares), virtualAssets: BigInt(c.virtualAssets), dust: BigInt(c.dust), minLiveSupply: BigInt(c.minLiveSupply) };
  const p = PLACEHOLDER_PARAMS;
  return { virtualShares: p.virtualShares, virtualAssets: p.virtualAssets, dust: p.dust, minLiveSupply: p.minLiveSupply };
}

/** The proof window in minutes: a second's price can be proven until it is this old. */
export const PROOF_WINDOW_MIN = PROOF_WINDOW / 60;
/** The forfeit of a ticket whose own price goes unproven, as a percent of its principal (beside its proof fee). */
export const FORFEIT_PCT = (Number(FORFEIT_BPS) * 100) / Number(BPS);
/** Misses at most this many hours apart join one loss run. */
export const LOSS_GAP_H = GAP / 3600;
/** A loss run that lasts this many days freezes the market. */
export const MAX_WAIT_DAYS = Number(MAX_WAIT) / 86_400;

/** The proof fee a commit on `v` sends now: the listing's fee, 0 on a frozen market and on every other kind. */
export function proofFeeNow(v: Pick<MarketView, "v4" | "status">): bigint {
  return v.v4 && v.status !== "frozen" ? BigInt(v.v4.proofFee) : 0n;
}

/** A fee share as both the full page and Simple print it: whole percents from 10%, one decimal from 1%, else two. */
export const sharePct = (x: number) => pct(x, x >= 0.1 ? 0 : x >= 0.01 ? 1 : 2);

/** The fee as a share of the trade it rides on (0.016 is 1.6%); null when there is no trade to compare it with. */
export function feeShare(fee: bigint, trade: bigint): number | null {
  return trade > 0n ? Number(fee) / Number(trade) : null;
}

/** What a mint of `gross` gives to the burn if its own price goes unproven: ceil(2%) of the gross plus its fee. */
export function mintForfeit(gross: bigint, fee: bigint): bigint | null {
  try {
    return forfeitOf(gross, fee);
  } catch {
    return null;
  }
}

/**
 * What a cash-out of `shares` of `side` gives to the burn if its own price goes unproven: ceil(2%) of its shares sold at
 * the NAV, on the market's own constants (v4Consts), plus its fee. An older epoch's ticket gives `units`: its slice
 * carried into current shares (the market's previewConvert). The SDK's mirror of the Market.
 */
export function redeemForfeitEth(v: Pick<MarketView, "side" | "consts">, side: Side, shares: bigint, fee: bigint, units?: bigint): bigint | null {
  try {
    const s = v.side[side];
    const k = v4Consts(v);
    return redeemForfeit({ shares, supply: BigInt(s.supply), pot: BigInt(s.pot), fee, virtualShares: k.virtualShares, virtualAssets: k.virtualAssets, dust: k.dust, ...(units !== undefined ? { units } : {}) }).ethToBurn;
  } catch {
    return null;
  }
}

/**
 * Where the market's next price proof stands. idle: no ticket waits; running: the second isn't over; waiting: it is
 * over and unproven, with its window open; posted: proven; closed: its window closed unproven.
 */
export type ProofPhase = "idle" | "running" | "waiting" | "posted" | "closed";

export function proofPhase(p: ProofView | null | undefined, now: number): ProofPhase {
  if (!p || p.nextTarget === null) return "idle";
  if (p.posted) return "posted";
  if (now < p.nextTarget + 1) return "running";
  if (p.postBy !== null && now >= p.postBy) return "closed";
  return "waiting";
}

/** The page offers "Post price proof" once a due second has gone this long unproven: the site's own prover is late. */
export const SELF_PROVE_AFTER_S = 5;
/** ...and stops this long before the window closes, leaving time to fetch, sign and land the post. */
export const SELF_PROVE_MARGIN_S = 5;

/** Whether the page offers to post the next price proof from the visitor's wallet now. */
export function canSelfProve(v: Pick<MarketView, "v4" | "proof" | "status">, now: number): boolean {
  const p = v.proof;
  if (!v.v4 || !p || p.nextTarget === null || p.posted || p.postBy === null || v.status === "frozen") return false;
  return now >= p.nextTarget + SELF_PROVE_AFTER_S && now < p.postBy - SELF_PROVE_MARGIN_S;
}

/** Burn windows: the first BURN_OPEN_S seconds of every BURN_PERIOD_S. */
export const BURN_PERIOD = Number(BURN_PERIOD_S);
export const BURN_OPEN = Number(BURN_OPEN_S);

/** The window a burn second falls in: its opening second (a multiple of the period). */
export const windowStart = (t: number) => t - (((t % BURN_PERIOD) + BURN_PERIOD) % BURN_PERIOD);

/**
 * The burn window to show at `now`, from the API's nextBurnWindow: that second while it is still ahead, or while its
 * window is open now; once that window has closed (the figure is stale), the next window's start.
 */
export function shownWindow(nextWindow: number, now: number): { at: number; open: boolean } {
  if (nextWindow > now) return { at: nextWindow, open: false };
  if (now - windowStart(now) < BURN_OPEN) return { at: Math.max(nextWindow, windowStart(now)), open: true };
  return { at: windowStart(now) + BURN_PERIOD, open: false };
}

/**
 * The last second a ticket can commit and still fill before the burn of the window opening at `start`: a ticket fills
 * at the price of the second after its commit, and the window's own grid second (start − 1) is the last before it.
 */
export function lastCommitBefore(start: number): number {
  return commitSecondOf(Number(burnGrid(BigInt(start) / BURN_PERIOD_S)));
}

/** How many seconds before a window opens a commit must land to fill before its burn. */
export const exitLead = (start: number) => start - lastCommitBefore(start);

/** A percent the panel prints: two decimals under 1 (0.30%), whole above (26%). */
export const pctText = (x: number) => `${x < 1 ? x.toFixed(2) : Math.round(x).toString()}%`;

/** A clock time on the visitor's clock, to the second: 14:03:27. */
export const clockAt = (ts: number) =>
  new Date(ts * 1000).toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
