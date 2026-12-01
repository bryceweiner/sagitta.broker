// The settlement of one mint and one redeem (a redeem's pro-rata gross, fee and funding share; the build
// plan's mint steps), and the Market clone's immutable args.
//
// Bit-exact with contracts/src/core/lib/SettleMath.sol and contracts/src/core/lib/MarketArgs.sol. The vectors
// `settleMint`, `settleRedeem`, `marketArgs` and, for V4 markets' continuous participation (V4-21) and funding ramp
// (V4-22), `settleMintV4`, `settleRedeemV4`, `participate` and `fundingRamp` in contracts/test/vectors/math.json pin
// both sides (written by scripts/gen-vectors.ts, checked against scripts/reference.py). Platform-free: no DOM, window
// or Node built-ins.

import {
  MathRevert,
  PANIC_ARITHMETIC,
  type Split,
  ethForRedeem,
  fullMulDiv,
  fundingRamp,
  mintSplit,
  navE36,
  redeemSplit,
  sharesForMint,
} from "./math";

// ---------------------------------------------------------------------------------------------------------------
// Market constants (contracts/src/core/Market.sol, core.md v2 §3.1)
// ---------------------------------------------------------------------------------------------------------------

/** The highest leverage a market clone may carry; every v2 listing carries exactly this. */
export const MAX_LEVERAGE = 100n;
/** A barrier with no maturing reading for this long freezes the market (Silent): 7 days. */
export const MAX_WAIT = 604_800n;
/** poke()'s ticket budget, and execute()'s cap. */
export const POKE_TICKETS = 16n;
export const MAX_TICKETS = 64n;
/** Source reads per call. */
export const MAX_READINGS = 32n;
/**
 * The roll threshold (SettleMath.MAX_SUPPLY, fix round 4): a side's supply never exceeds 2^127; a mint that would pass
 * it rolls the side to a new epoch first (core.md §5.12).
 */
export const MAX_SUPPLY = 1n << 127n;

const UINT256_MAX = (1n << 256n) - 1n;

function uint(name: string, v: bigint): bigint {
  if (v < 0n || v > UINT256_MAX) throw new RangeError(`${name} is not a uint256: ${v}`);
  return v;
}

function add(a: bigint, b: bigint): bigint {
  const r = a + b;
  if (r > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  return r;
}

function sub(a: bigint, b: bigint): bigint {
  if (b > a) throw new MathRevert(PANIC_ARITHMETIC);
  return a - b;
}

// ---------------------------------------------------------------------------------------------------------------
// SettleMath
// ---------------------------------------------------------------------------------------------------------------

/**
 * A mint's outcome. ZeroShares, SupplyCap and BelowLive equal IMarket.RefundReason's numbers (a whole refund).
 * SupplyCap is unreachable on the Market's domain since epochs (core.md §5.12): a mint past MAX_SUPPLY rolls instead.
 * BelowLive happens on Pool and Feed markets only: a V4 side short of MIN_LIVE_SUPPLY plays at reduced size (V4-21).
 */
export const MintOutcome = { Fill: 0, ZeroShares: 1, SupplyCap: 2, BelowLive: 3 } as const;
export type MintOutcome = (typeof MintOutcome)[keyof typeof MintOutcome];

/** A market's pots and supplies, the settled side first. */
export interface Book {
  ownPot: bigint;
  otherPot: bigint;
  ownSupply: bigint;
  otherSupply: bigint;
}

/** The Market implementation's constants: V, A, DUST and MIN_LIVE_SUPPLY. */
export interface Consts {
  virtualShares: bigint;
  virtualAssets: bigint;
  dust: bigint;
  minLiveSupply: bigint;
}

export interface SettledMint {
  outcome: MintOutcome;
  /** The fee split of the gross (meaningful when outcome is Fill; otherwise the whole gross is refunded). */
  split: Split;
  /** In the units of the epoch the fill lands in (the next one when `rolls`). */
  shares: bigint;
  /**
   * The side's NAV the shares are priced at, after its own-pot credit (before it on a revival; continuous: after the
   * part of it the side's participation gives the holders already there), at 36 decimals.
   */
  navE36: bigint;
  /**
   * Binary (Pool, Feed): the side was dead before the mint. Continuous (V4): the fill takes the side from below
   * MIN_LIVE_SUPPLY to it or above.
   */
  revives: boolean;
  /** The mint takes the side past MAX_SUPPLY, so it rolls the side to a new epoch first. */
  rolls: boolean;
  /**
   * When `rolls`: the side's supply in the new epoch's units, before the mint's shares: rollSupply of the price base
   * (the pot after the own-pot credit), floored at minLiveSupply (else 0).
   */
  rolledSupply: bigint;
  /**
   * Continuous (V4, V4-21): the part of the own cut the side does not keep at its participation after the fill,
   * ownerless, accrued to burn; 0 on Pool and Feed and on a side at or above MIN_LIVE_SUPPLY. fee = toOwn + toOther +
   * burn + bounty + referrer + mechToBurn.
   */
  mechToBurn: bigint;
}

export interface SettledRedeem {
  /** Pro-rata ETH for the shares, capped so the pot keeps DUST. */
  gross: bigint;
  /** fee = toOwn + toOther + burn + mechToBurn + bounty; split.net is the recipient's payout. */
  split: Split;
  /**
   * The pots' cut no live holder of the side would own: the side ends dead, or the market is Frozen. Continuous (V4):
   * the part of the cut the side does not keep at its participation after the fill (all of it when Frozen or emptied).
   */
  mechToBurn: bigint;
  /** An emptied side's residue above DUST, accrued to burn. */
  swept: bigint;
  navE36: bigint;
  liveBefore: boolean;
  liveAfter: boolean;
}

/**
 * SettleMath.participate (V4-21): `x` at a side's participation, ρ(s) = 0 for an empty side, else
 * min(1, (s + V) / (minLive + V)), rounded down. On a V4 market every move pays lossPayment at ρ(min supply), and every
 * fee part a ticket leaves in a side is at that side's ρ. Rounding: a move's floor leaves the remainder with the
 * loser's pot; a scaled funding share's floor leaves it in the own cut; the floor of the part a side keeps sends it to
 * burn with mechToBurn (at most a couple of wei a ticket).
 */
export function participate(x: bigint, s: bigint, virtualShares: bigint, minLive: bigint): bigint {
  uint("x", x);
  uint("s", s);
  if (s >= minLive) return x;
  if (s === 0n) return 0n;
  return fullMulDiv(x, add(s, virtualShares), add(minLive, virtualShares));
}

/**
 * SettleMath.mint: a mint of `gross` into a side (core.md §5.7). `continuous` is a V4 market's participation rule
 * (V4-21): the funding share, V4-22's ramp (`fundingRamp`) on the own pot after the mint, at the other side's ρ (the
 * rest stays in the own cut), the price base the pot plus the own
 * cut at the side's ρ before the fill, the cut kept at its ρ after the fill (the rest to mechToBurn), and no BelowLive.
 * Pool and Feed markets settle with `continuous` false, D-36's binary liveness.
 */
export function settleMint(gross: bigint, b: Book, referred: boolean, k: Consts, continuous = false): SettledMint {
  uint("gross", gross);
  for (const [n, v] of Object.entries(b)) uint(n, v);
  for (const [n, v] of Object.entries(k)) uint(n, v);
  const liveS = b.ownSupply >= k.minLiveSupply;
  const V = k.virtualShares;
  const M = k.minLiveSupply;
  // V4: no switch share here (V4-22's ramp sets the funding share below)
  const split = mintSplit(gross, b.ownPot, b.otherPot, referred, continuous ? false : b.otherSupply >= M);
  let base: bigint;
  if (continuous) {
    // V4-22: the ramp's share on the own pot after the mint (toOwn still holds all of mech; mintSplit checked this
    // sum), at the other side's ρ (an empty side's is 0); the rest stays in the own cut
    const own = b.ownPot + split.net + split.toOwn;
    const toOther = participate(fundingRamp(split.toOwn, own, b.otherPot), b.otherSupply, V, M);
    split.toOwn -= toOther;
    split.toOther = toOther;
    base = add(b.ownPot, participate(split.toOwn, b.ownSupply, V, M));
  } else {
    base = liveS ? add(b.ownPot, split.toOwn) : b.ownPot;
  }
  let supply = b.ownSupply;
  let shares = sharesForMint(split.net, base, supply, k.virtualShares, k.virtualAssets);
  let rolls = false;
  let rolledSupply = 0n;
  if (shares > sub(MAX_SUPPLY, supply)) {
    rolls = true;
    // sized on the price base, after the own-pot credit (P1 follow-up: it was the pot before it)
    supply = rollSupply(base, supply, k.virtualShares, k.virtualAssets);
    if (supply < k.minLiveSupply) supply = k.minLiveSupply;
    rolledSupply = supply;
    shares = sharesForMint(split.net, base, supply, k.virtualShares, k.virtualAssets);
  }
  const nav = navE36(base, supply, k.virtualShares, k.virtualAssets);
  let outcome: MintOutcome = MintOutcome.Fill;
  if (shares === 0n) outcome = MintOutcome.ZeroShares;
  else if (!continuous && !liveS && add(supply, shares) < k.minLiveSupply) outcome = MintOutcome.BelowLive;
  else if (supply > MAX_SUPPLY || shares > MAX_SUPPLY - supply) outcome = MintOutcome.SupplyCap;
  let revives = !liveS;
  let mechToBurn = 0n;
  if (continuous) {
    // at least the part priced in above: participation only grows with the fill's shares
    const kept = participate(split.toOwn, add(supply, shares), V, M);
    mechToBurn = split.toOwn - kept;
    split.toOwn = kept;
    revives = !liveS && add(supply, shares) >= M;
  }
  return { outcome, split, shares, navE36: nav, revives, rolls, rolledSupply, mechToBurn };
}

/**
 * SettleMath.rollSupply (fix round 4): a side's supply in a new epoch's units, every unit converting at NAV_old / NAV0
 * rounded down: floor(supply × (pot + A) × V / ((supply + V) × A)). settleMint passes the price base (the pot after
 * the rolling mint's own-pot credit), so the holders keep that credit within A + 1 wei.
 */
export function rollSupply(pot: bigint, supply: bigint, virtualShares: bigint, virtualAssets: bigint): bigint {
  uint("pot", pot);
  uint("supply", supply);
  uint("virtualShares", virtualShares);
  uint("virtualAssets", virtualAssets);
  const num = add(pot, virtualAssets) * virtualShares;
  const den = add(supply, virtualShares) * virtualAssets;
  if (num > UINT256_MAX || den > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  return fullMulDiv(supply, num, den);
}

/**
 * SettleMath.carry (fix round 4): one epoch hop of a conversion, floor(amount × claim / rest). The Market takes amount
 * off rest and the result off claim, so a closed epoch's hops sum to its claim exactly.
 */
export function carry(amount: bigint, rest: bigint, claim: bigint): bigint {
  uint("amount", amount);
  uint("rest", rest);
  uint("claim", claim);
  return fullMulDiv(amount, claim, rest);
}

/** A closed epoch's conversion pool: its units outstanding and their remaining claim in the next epoch's units. */
export interface EpochPool {
  rest: bigint;
  claim: bigint;
}

/**
 * The Market's convert arithmetic over pools[e], pools[e + 1], ...: hop by hop, stopping at 0. Returns the shares and
 * the pools as the conversion leaves them (the inputs are not modified). Throws when an amount exceeds its pool's rest.
 */
export function convertThrough(amount: bigint, pools: readonly EpochPool[]): { shares: bigint; pools: EpochPool[] } {
  const out = pools.map((p) => ({ ...p }));
  let x = amount;
  for (const p of out) {
    if (x === 0n) break;
    if (x > p.rest) throw new MathRevert(PANIC_ARITHMETIC);
    const y = carry(x, p.rest, p.claim);
    p.rest -= x;
    p.claim -= y;
    x = y;
  }
  return { shares: x, pools: out };
}

/**
 * SettleMath.redeem: a redeem of `shares` from a side (core.md §5.8), with V2F-20 (no reroute: a side left dead keeps
 * no pots' cut) and V2F-03 (a Frozen market keeps none either, so every frozen exit gets NAV less 4%). `continuous`
 * (V4, V4-21): the side keeps its cut at its participation after the fill (none when Frozen or emptied), the funding
 * share of that (V4-22's ramp on the own pot after the redeem) is also at the other side's participation, and the rest
 * of the cut is mechToBurn.
 */
export function settleRedeem(shares: bigint, b: Book, frozen: boolean, k: Consts, continuous = false): SettledRedeem {
  uint("shares", shares);
  for (const [n, v] of Object.entries(b)) uint(n, v);
  for (const [n, v] of Object.entries(k)) uint(n, v);
  const left = sub(b.ownSupply, shares);
  const liveBefore = b.ownSupply >= k.minLiveSupply;
  const liveAfter = left >= k.minLiveSupply;
  const nav = navE36(b.ownPot, b.ownSupply, k.virtualShares, k.virtualAssets);
  let gross = ethForRedeem(shares, b.ownPot, b.ownSupply, k.virtualShares, k.virtualAssets);
  const cap = sub(b.ownPot, k.dust);
  if (gross > cap) gross = cap;
  let split: Split;
  let mechToBurn = 0n;
  if (continuous) {
    const V = k.virtualShares;
    const M = k.minLiveSupply;
    // V4-21's call, as SettleMath keeps it: its switch share is replaced by the ramp's below
    split = redeemSplit(gross, b.ownPot, b.otherPot, !frozen && left !== 0n && b.otherSupply !== 0n);
    const mech = split.toOwn + split.toOther;
    const kept = frozen ? 0n : participate(mech, left, V, M);
    // V4-22: the ramp's share on the own pot after the redeem (redeemSplit checked it), none when Frozen, at the side's
    // ρ after the fill and then the other side's (an emptied or empty side's is 0)
    const toOther = frozen
      ? 0n
      : participate(participate(fundingRamp(mech, b.ownPot + mech - gross, b.otherPot), left, V, M), b.otherSupply, V, M);
    split.toOwn = kept - toOther;
    split.toOther = toOther;
    mechToBurn = mech - kept;
  } else {
    const keeps = liveAfter && !frozen;
    split = redeemSplit(gross, b.ownPot, b.otherPot, keeps && b.otherSupply >= k.minLiveSupply);
    if (!keeps) {
      mechToBurn = split.toOwn;
      split.toOwn = 0n;
    }
  }
  let swept = 0n;
  if (shares === b.ownSupply) {
    const potAfter = b.ownPot - gross + split.toOwn;
    if (potAfter > k.dust) swept = potAfter - k.dust;
  }
  return { gross, split, mechToBurn, swept, navE36: nav, liveBefore, liveAfter };
}

// ---------------------------------------------------------------------------------------------------------------
// MarketArgs: the clone's immutable args, 163 bytes packed big-endian (core.md §3.1, leverage, the V4 proof fee, quote)
// ---------------------------------------------------------------------------------------------------------------

export type Hex = `0x${string}`;

/** IMarket.Config, as `config()` reports it. kind: 0 Pool, 1 Feed, 2 V4; feedClass: 0 Crypto, 1 Equity24x5. */
export interface MarketConfig {
  factory: Hex;
  kind: 0 | 1 | 2;
  source: Hex;
  coin: Hex;
  upToken: Hex;
  downToken: Hex;
  upOnRise: boolean;
  feedClass: 0 | 1;
  minRedeem: bigint;
  execBountyCap: bigint;
  pushStipend: bigint;
  version: bigint;
  /** V4: the proof fee each commit pays (Registry.proofFee() at listing); 0 (or omitted) on Pool and Feed. */
  proofFee?: bigint;
  /** The asset the source prices the coin in: WETH (Pool), native ETH = 0x0 (V4), 0x0 (Feed); 0x0 when omitted. */
  quote?: Hex;
}

export const MARKET_ARGS_LENGTH = 163;

function word(name: string, v: bigint, bytes: number): string {
  if (v < 0n || v >= 1n << BigInt(8 * bytes)) throw new RangeError(`${name} does not fit ${bytes} bytes: ${v}`);
  return v.toString(16).padStart(2 * bytes, "0");
}

function address(name: string, a: Hex): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new RangeError(`${name} is not an address: ${a}`);
  return a.slice(2).toLowerCase();
}

/** MarketArgs.encode: the args the factory clones the Market with (and the SDK hashes to predict its address). */
export function encodeMarketArgs(c: MarketConfig, leverage: bigint): Hex {
  const hex =
    address("factory", c.factory) +
    address("source", c.source) +
    address("upToken", c.upToken) +
    address("downToken", c.downToken) +
    address("coin", c.coin) +
    word("kind", BigInt(c.kind), 1) +
    word("upOnRise", c.upOnRise ? 1n : 0n, 1) +
    word("feedClass", BigInt(c.feedClass), 1) +
    word("minRedeem", c.minRedeem, 12) +
    word("execBountyCap", c.execBountyCap, 12) +
    word("pushStipend", c.pushStipend, 4) +
    word("version", c.version, 2) +
    word("leverage", leverage, 2) +
    word("proofFee", c.proofFee ?? 0n, 8) +
    address("quote", c.quote ?? "0x0000000000000000000000000000000000000000");
  return `0x${hex}`;
}
