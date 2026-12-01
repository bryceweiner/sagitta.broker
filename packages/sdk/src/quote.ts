// potQuote: what the pot pays for n shares. There is no curve, and a commit carries no minimum. A ticket fills at the
// NAV of its own
// reading, the first after the commit, so a quote is indicative and the reading's move can still change it.
//
// These are the contract previews (Market.previewMint, previewRedeem, previewConvert, accountSnapshot's payout)
// computed locally from a MarketView, so the board can quote without a round trip. A V4 market (kind 2) settles with
// continuous participation (V4-21) and the funding ramp (V4-22), as its previews do; a state without `kind` quotes the binary rule. They compose market.ts's
// settleMint, settleRedeem and carry, which the shared vectors (contracts/test/vectors/math.json) pin bit-exact to
// SettleMath; quote.test.ts replays those vectors through these functions. Read the previews on chain (views.ts) when a
// quote must match storage at a given block.

import type { Address } from "viem";
import { ZERO_ADDRESS } from "./context";
import { type Book, carry, settleMint, settleRedeem, MintOutcome } from "./market";
import { ethForRedeem } from "./math";
import { otherSide, type Side } from "./names";
import { type EpochInfo, type MarketView, type MintPreview, type RedeemPreview, MarketStatus, isContinuous, settleConsts } from "./views";

/** What a quote reads of a market. A MarketView has it all; without `kind` the market quotes as Pool or Feed. */
export type QuoteState = Pick<MarketView, "status" | "pot" | "supply" | "epoch" | "params" | "minRedeem"> & {
  readonly gate?: MarketView["gate"];
  readonly kind?: MarketView["kind"];
};

const MAX_EPOCH = 0xffff_ffff;

/** Side `side`'s book, own side first (Market._book). */
export function bookOf(v: Pick<QuoteState, "pot" | "supply">, side: Side): Book {
  const o = otherSide(side);
  return { ownPot: v.pot[side], otherPot: v.pot[o], ownSupply: v.supply[side], otherSupply: v.supply[o] };
}

/**
 * Market.previewMint, locally. `referrer` is the recipient's bound referrer (it earns part of the fee), and `open`
 * the mint gate (default: the view's gate, else open); a market that is not Active never takes a mint.
 */
export function quoteMint(v: QuoteState, side: Side, gross: bigint, o: { readonly referrer?: Address; readonly open?: boolean } = {}): MintPreview {
  const referrer = o.referrer ?? ZERO_ADDRESS;
  const m = settleMint(gross, bookOf(v, side), referrer !== ZERO_ADDRESS, settleConsts(v), isContinuous(v));
  const e = v.epoch[side];
  const p = {
    open: (o.open ?? v.gate?.open ?? true) && v.status === MarketStatus.Active,
    fee: 0n,
    net: 0n,
    shares: 0n,
    navE36: m.navE36,
    referrer,
    revives: false,
    belowLive: m.outcome === MintOutcome.BelowLive,
    zeroShares: m.outcome === MintOutcome.ZeroShares,
    supplyCap: m.outcome === MintOutcome.SupplyCap,
    rolls: false,
    epoch: e,
  };
  if (m.outcome === MintOutcome.Fill && m.rolls && e === MAX_EPOCH) {
    p.supplyCap = true;
  } else if (m.outcome === MintOutcome.Fill) {
    p.fee = m.split.fee;
    p.net = m.split.net;
    p.shares = m.shares;
    p.revives = m.revives;
    p.rolls = m.rolls;
    if (m.rolls) p.epoch = e + 1;
  }
  return p;
}

/** Market.previewRedeem, locally: `shares` of the current epoch at the current NAV. Zero for 0 or above the supply. */
export function quoteRedeem(v: QuoteState, side: Side, shares: bigint): RedeemPreview {
  const b = bookOf(v, side);
  if (shares === 0n || shares > b.ownSupply) return { gross: 0n, fee: 0n, payout: 0n, navE36: 0n, meetsMinimum: false };
  const k = settleConsts(v);
  const frozen = v.status === MarketStatus.Frozen;
  const r = settleRedeem(shares, b, frozen, k, isContinuous(v));
  return {
    gross: r.gross,
    fee: r.split.fee,
    payout: r.split.net,
    navE36: r.navE36,
    meetsMinimum: frozen || ethForRedeem(shares, b.ownPot, b.ownSupply, k.virtualShares, k.virtualAssets) >= v.minRedeem,
  };
}

/**
 * Market.previewConvert, locally: `amount` tokens of epoch `from` in the current epoch's units, through each later
 * closed epoch's pool (`epochs`: the side's EpochInfo, 0 through current, as readEpochs returns them). Every hop rounds
 * down; the current epoch converts to itself.
 */
export function quoteConvert(epochs: readonly Pick<EpochInfo, "rest" | "claim">[], from: number, amount: bigint): bigint {
  const cur = epochs.length - 1;
  if (!Number.isInteger(from) || from < 0 || from > cur) throw new RangeError(`epoch ${from} is not in 0..${cur} (BadEpoch)`);
  let x = amount;
  for (let e = from; e < cur && x !== 0n; e++) x = carry(x, epochs[e]!.rest, epochs[e]!.claim);
  return x;
}

/**
 * What an exit of `shares` tokens of epoch `epoch` pays now: commitRedeemEpoch's value, which is what convert-then-redeem
 * pays (core.md §5.12). For the current epoch it is quoteRedeem.
 */
export function quoteExit(v: QuoteState, epochs: readonly Pick<EpochInfo, "rest" | "claim">[], side: Side, epoch: number, shares: bigint): RedeemPreview & { readonly units: bigint } {
  const units = epoch === v.epoch[side] ? shares : quoteConvert(epochs, epoch, shares);
  return { ...quoteRedeem(v, side, units), units };
}

/** What the pot pays for `shares` now, net of the 4% fee, or null when it pays nothing. */
export function potQuote(v: QuoteState, side: Side, shares: bigint): { readonly gross: bigint; readonly fee: bigint; readonly payout: bigint } | null {
  const q = quoteRedeem(v, side, shares);
  return q.gross === 0n ? null : { gross: q.gross, fee: q.fee, payout: q.payout };
}
