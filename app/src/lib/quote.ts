// The ticket's estimates, with the contracts' own math from @sagitta/sdk. A ticket fills at the NAV right after the
// first reading made after its commit, and every reading already stored applies before it (an idle pool's commit pays
// the newest pair at once). So the estimates start from the pots after the pending reading, price the fill as if the
// next reading were flat, and the what-if rows move it by ±1% with the exponential keep factor. There are no curve
// paths (sell to curve, exit router, sell-back): Sagitta mints and redeems at NAV only.
// A V4 market (one carrying `v4`, lib/v4.ts isV4; V4-21) settles with continuous participation: a move pays at ρ of the smaller side, and a mint's fee
// parts follow each side's ρ, its funding share on V4-22's ramp, so its estimates take the SDK's settleMint with `continuous` (SettleMath, bit-exact), on
// the market's own V, A, DUST and MIN_LIVE_SUPPLY (MarketView.consts, from the chain view's settleConsts; core.md §12's
// values, the SDK's PLACEHOLDER_PARAMS, until the chain is read). Pool and Feed estimates keep D-36's binary rule, on the
// same constants: every market kind reads its own.
import { type Consts, ethForRedeem, keepWad, lossPayment, mintSplit, participate, redeemSplit, settleMint, sharesForMint, WAD } from "@sagitta/sdk";
import type { MarketView, Side } from "../data/types";
import { L } from "./params";
import { isV4, v4Consts } from "./v4";

/** A market's pots and supplies, [UP, DOWN], and its settlement constants `k`; `v4` (the same constants) when it settles
 *  with continuous participation (V4-21). */
type Book = { pots: [bigint, bigint]; supply: [bigint, bigint]; k: Consts; v4?: Consts };

/** A V4 market's settlement constants (lib/v4.ts): its own when the chain was read, else core.md §12's. */
export { v4Consts };
const LN = Math.log(1.0001);

/** No ticket is quoted above this (2^128 wei is about 3.4e20 HYPE): the SDK's checked math would revert past uint256,
 *  and a share link can carry any ?amt=. */
export const MAX_QUOTE = 1n << 128n;

/** The SDK reverts (MathRevert) where the contract would, and throws RangeError outside uint256: no quote, not a crash. */
function attempt<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

/** The pots after the pending reading is applied, which happens before any new ticket fills. */
export function bookAfterPending(v: MarketView): Book {
  const pots: [bigint, bigint] = [BigInt(v.side[0].pot), BigInt(v.side[1].pot)];
  const supply: [bigint, bigint] = [BigInt(v.side[0].supply), BigInt(v.side[1].supply)];
  if (v.pending) {
    const a = BigInt(v.pending.amount);
    pots[v.pending.payer] -= a;
    pots[(1 - v.pending.payer) as Side] += a;
  }
  const k = v4Consts(v);
  return isV4(v) ? { pots, supply, k, v4: k } : { pots, supply, k };
}

const live = (b: Book, s: Side) => b.supply[s] >= b.k.minLiveSupply;
const clone = (b: Book): Book => ({ pots: [b.pots[0], b.pots[1]], supply: [b.supply[0], b.supply[1]], k: b.k, ...(b.v4 ? { v4: b.v4 } : {}) });
const minSupply = (b: Book) => (b.supply[0] < b.supply[1] ? b.supply[0] : b.supply[1]);

/** One reading moving the price by `move` (0.01 is +1%): the losing pot pays the winner, as the Market does, and only
 *  while both sides are live (D-36); on a V4 market while neither side is empty, at the smaller side's participation
 *  (V4-21). */
export function applyMove(b: Book, move: number): Book {
  const out = clone(b);
  const plays = b.v4 ? minSupply(out) !== 0n : live(out, 0) && live(out, 1);
  if (move === 0 || !plays) return out;
  const dTick = Math.log(1 + move) / LN;
  const winner: Side = dTick > 0 ? 0 : 1;
  const loser = (1 - winner) as Side;
  const keep = keepWad(L, BigInt(Math.round(Math.abs(dTick) * 1e6)) * 10n ** 12n);
  let pay = lossPayment(out.pots[loser], keep, b.k.dust);
  if (b.v4) pay = participate(pay, minSupply(out), b.v4.virtualShares, b.v4.minLiveSupply);
  out.pots[loser] -= pay;
  out.pots[winner] += pay;
  return out;
}

export type MintQuote = { shares: bigint; fee: bigint; net: bigint; nav: number; after: Book };

/** A mint of `gross` wei into `side` at the post-pending NAV, with the 4% fee and its funding share. Null when the
 *  amount is out of range or the math would revert. A V4 market's mint settles through the SDK's settleMint with
 *  continuous participation (V4-21): its funding share on the ramp (V4-22), its fee parts at each side's ρ, the part of its own cut a side below the threshold
 *  does not keep burned, and no BelowLive refund. */
export function mintQuote(v: MarketView, side: Side, gross: bigint, hasReferrer: boolean): MintQuote | null {
  if (gross <= 0n || gross > MAX_QUOTE) return null;
  return attempt(() => {
    const b = clone(bookAfterPending(v));
    const other = (1 - side) as Side;
    if (b.v4) {
      const k = b.v4;
      const book = { ownPot: b.pots[side], otherPot: b.pots[other], ownSupply: b.supply[side], otherSupply: b.supply[other] };
      const m = settleMint(gross, book, hasReferrer, k, true);
      if (m.outcome !== 0) return null;
      b.pots[side] += m.split.toOwn + m.split.net;
      b.pots[other] += m.split.toOther;
      b.supply[side] = (m.rolls ? m.rolledSupply : b.supply[side]) + m.shares;
      return { shares: m.shares, fee: m.split.fee, net: m.split.net, nav: Number(b.pots[side] + k.virtualAssets) / Number(b.supply[side] + k.virtualShares), after: b };
    }
    const s = mintSplit(gross, b.pots[side], b.pots[other], hasReferrer, live(b, other));
    // a revival (a mint into a dead side) is priced before its own mech credit (D-37)
    const base = live(b, side) ? b.pots[side] + s.toOwn : b.pots[side];
    const shares = sharesForMint(s.net, base, b.supply[side], b.k.virtualShares, b.k.virtualAssets);
    b.pots[side] += s.toOwn + s.net;
    b.pots[other] += s.toOther;
    b.supply[side] += shares;
    return { shares, fee: s.fee, net: s.net, nav: Number(b.pots[side] + b.k.virtualAssets) / Number(b.supply[side] + b.k.virtualShares), after: b };
  });
}

/** What `shares` of `side` redeem for at NAV: the gross payout (never taking the pot below DUST), the 4% fee, and the
 *  HYPE paid out. Null when the amount is out of range or the math would revert. */
export function redeemQuote(b: Book, side: Side, shares: bigint): { payout: bigint; fee: bigint; net: bigint } | null {
  if (shares <= 0n || shares > MAX_QUOTE || b.supply[side] <= 0n) return null;
  return attempt(() => {
    const other = (1 - side) as Side;
    // every book carries the market's own constants
    const { dust, virtualShares: vs, virtualAssets: va } = b.k;
    const cap = b.pots[side] > dust ? b.pots[side] - dust : 0n;
    let payout = ethForRedeem(shares, b.pots[side], b.supply[side], vs, va);
    if (payout > cap) payout = cap;
    // funding moves only between live sides, so a redeem that leaves its side dead funds nothing; the payout and its
    // fee are the same on a V4 market, where the funding share follows participation (V4-21) and the ramp (V4-22) but
    // the payout does not
    const liveAfter = b.supply[side] - shares >= b.k.minLiveSupply;
    const s = redeemSplit(payout, b.pots[side], b.pots[other], live(b, other) && liveAfter);
    return { payout, fee: s.fee, net: s.net };
  });
}

/** The HYPE a fresh mint's shares would redeem for after one reading that moves the price by `move`. */
export function whatIf(q: MintQuote, side: Side, move: number): bigint {
  return attempt(() => redeemQuote(applyMove(q.after, move), side, q.shares)?.net ?? 0n) ?? 0n;
}

/** The share of its pot a side pays when the price moves `move` against it: 1 − 1.0001^(−100·|Δtick|). */
export function payShare(move: number): number {
  const dTick = Math.abs(Math.log(1 + move) / LN);
  return 1 - Number(keepWad(L, BigInt(Math.round(dTick * 1e6)) * 10n ** 12n)) / Number(WAD);
}
