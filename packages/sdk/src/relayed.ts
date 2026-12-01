// Relayed rounds off chain: the EIP-712 Post a RelayedFeed takes (contracts/src/relay/RelayedFeed.sol), the flags a
// round carries, a source's Solana account as the feed's `source`, the signatures packed as post() takes them, the
// round's storage word, and the deterministic price text → answer rule the signer, the keeper and the watchdog share.
// Every relayed Elysium market prices from a RelayedFeed whose rounds the signer set signs (docs/decisions.md, "Prices"):
// a stock token's Jupiter price, a copied round of one of the 13 Chainlink feeds on Solana, or a memecoin's pool reading
// (a Pump.fun coin's PumpSwap pool on Solana, a Pons coin's Uniswap v4 pool on Robinhood Chain: the pool kernel below).
//
// A stock answer is floor(price × 1e18) at 18 decimals, computed from Jupiter's price literal as a ratio of integers
// (never through a float), so two signers, or a signer and the watchdog, reading the same answer sign the same bytes.
// FeedMath.tickWad of that answer equals the tick of the price literal itself (decimalTickWad) bit for bit, the tick the
// Solana line's stock readings carried. A copied Chainlink round keeps its own answer and decimals. The HYPE/USD display
// feed (no market reads it) takes floor(mid × 1e8) of Hyperliquid's HYPE mid, on the cadence `hypeRoundDue` states. A
// pool round's answer is the geometric mean of three marks' prices, by the kernel's bit-exact expWad.
// Platform-free: viem and @sagitta/config only.

import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { POOL_FEED_DECIMALS } from "@sagitta/config/origins";
import { type Address, type Hex, bytesToHex, encodeAbiParameters, getAddress, hashTypedData, hexToBytes, keccak256, toHex } from "viem";
import { base58Encode, pubkeyBytes } from "./base58";
import { expWad, FEED_LAG, FeedClass, feedTickWad, isStep, LN_1_0001_WAD, lnWad, MAX_TICK, MAX_TICK_WAD, POOL_LAG, WAD } from "./math";

export { poolSource } from "@sagitta/config/origins";

/** RelayedFeed's EIP-712 domain: name and version (the chain id and the feed's address complete it). */
export const RELAYED_FEED_DOMAIN = { name: "Sagitta RelayedFeed", version: "1" } as const;

/** The signed struct: one round and the poster it names (RelayedFeed.POST_TYPEHASH). */
export const POST_TYPES = {
  Post: [
    { name: "answer", type: "int256" },
    { name: "observedAt", type: "uint32" },
    { name: "ref", type: "uint56" },
    { name: "flags", type: "uint8" },
    { name: "poster", type: "address" },
  ],
} as const;

export const POST_TYPEHASH: Hex = keccak256(toHex("Post(int256 answer,uint32 observedAt,uint56 ref,uint8 flags,address poster)"));

/**
 * The flags a round carries (FeedReading.CLOSURE and STEP, the fifth reply word): CLOSURE on the first stock reading
 * after an issuer's closure (it pays its move and matures nothing new), STEP on a round whose move the market applies
 * unpaid once it is 2,000 ticks or more (a stock reading across a corporate action the price did not absorb; a copied
 * Chainlink round that follows the last posted one with no price-moving round skipped).
 */
export const READING_FLAGS = { CLOSURE: 1, STEP: 2 } as const;

/** A feed class as IMarket.FeedClass numbers it, or a RangeError: the previews below need the market's own class. */
function feedClassOf(feedClass: FeedClass): FeedClass {
  if (feedClass !== FeedClass.Crypto && feedClass !== FeedClass.Equity24x5 && feedClass !== FeedClass.Pool) {
    throw new RangeError(`feedClass is not an IMarket.FeedClass: ${String(feedClass)}`);
  }
  return feedClass;
}

/**
 * The flag rule as the chain applies it to a relayed round (docs/decisions.md, "Flags"), for any off-chain preview of a
 * fill or a move, on a market of class `feedClass` (its config().feedClass; required, since a Pool market previewed as
 * another class would be read 45 s late and by flags it ignores). FeedReading.next gives the round the maturity time
 * obs − FEED_LAG (FeedMath.maturityTime's Crypto class, for a Crypto or an Equity24x5 feed alike: the flags replace the
 * Equity24x5 silence rule), never below 0, or the market's last time when it carries CLOSURE (it pays its move and
 * matures nothing new). On a Pool-class feed (a memecoin's pool reading) the time is obs − POOL_LAG and the flags are not
 * read (the signers set none on pool rounds). math.ts keeps the kernel's own rules, as FeedMath does;
 * contracts/test/vectors/relayed.json pins these to the contracts (`flagRule`, and `pool.times` for the Pool class).
 */
export function relayedTime(obs: bigint, lastTime: bigint, flags: number, feedClass: FeedClass): bigint {
  if (feedClassOf(feedClass) === FeedClass.Pool) return obs > POOL_LAG ? obs - POOL_LAG : 0n;
  if (flags & READING_FLAGS.CLOSURE) return lastTime;
  return obs > FEED_LAG ? obs - FEED_LAG : 0n;
}

/**
 * Whether a relayed round's move applies unpaid (MarketCore._apply) on a market of class `feedClass` (required): flagged
 * STEP and a step's size (isStep). Never on a Pool-class feed, whose rounds' flags are not read: every move pays.
 */
export function unpaidStep(flags: number, du: bigint, feedClass: FeedClass): boolean {
  if (feedClassOf(feedClass) === FeedClass.Pool) return false;
  return (flags & READING_FLAGS.STEP) !== 0 && isStep(du);
}

/** RelayedFeed.POST_WINDOW: a round lands at most this many seconds after its observation. */
export const POST_WINDOW = 60n;
/** Stock answers' decimals. */
export const STOCK_DECIMALS = 18;
/** The largest answer a round holds (int128's max). */
export const MAX_ANSWER = (1n << 127n) - 1n;
const U32_MAX = (1n << 32n) - 1n;
const U56_MAX = (1n << 56n) - 1n;

/** One round as the signers sign it, on one feed and one chain, for one poster. */
export interface RelayedPost {
  /** The RelayedFeed (the domain's verifyingContract). */
  readonly feed: Address;
  readonly chainId: number | bigint;
  /** Positive, at most int128's max, at the feed's decimals. */
  readonly answer: bigint;
  /** Unix seconds: a stock reading's Jupiter blockId block time, a copied round's timestamp. */
  readonly observedAt: number | bigint;
  /** The Jupiter blockId of a stock reading, the Chainlink round id of a copied round. */
  readonly ref: bigint;
  readonly flags: number;
  /** The caller of post(): the signature lands only from it. */
  readonly poster: Address;
}

/** Why a round could not be posted as it stands (RelayedFeed's own checks on its fields), or null. */
export function postProblem(p: Pick<RelayedPost, "answer" | "observedAt" | "ref" | "flags">): string | null {
  if (p.answer <= 0n || p.answer > MAX_ANSWER) return `answer ${p.answer} is not in (0, int128 max]`;
  const t = BigInt(p.observedAt);
  if (t <= 0n || t > U32_MAX) return `observedAt ${t} is not a uint32 time`;
  if (p.ref < 0n || p.ref > U56_MAX) return `ref ${p.ref} is not a uint56`;
  if (!Number.isInteger(p.flags) || p.flags < 0 || p.flags > 255) return `flags ${p.flags} is not a uint8`;
  return null;
}

/** The EIP-712 digest the signers sign for one round (RelayedFeed.postDigest). Throws RangeError on a field out of range. */
export function postDigest(p: RelayedPost): Hex {
  const why = postProblem(p);
  if (why) throw new RangeError(why);
  return hashTypedData({
    domain: { ...RELAYED_FEED_DOMAIN, chainId: BigInt(p.chainId), verifyingContract: getAddress(p.feed) },
    types: POST_TYPES,
    primaryType: "Post",
    message: { answer: p.answer, observedAt: Number(p.observedAt), ref: p.ref, flags: p.flags, poster: getAddress(p.poster) },
  });
}

/** One signer's signature of a digest: 65 bytes, r ‖ s ‖ v. */
export interface RoundSignature {
  readonly signer: Address;
  readonly signature: Hex;
}

/**
 * The `sigs` post() takes: each signature 65 bytes (r ‖ s ‖ v), concatenated in strictly ascending signer order, as
 * SignerSet.verify reads them. Throws RangeError on a repeated signer or a signature of another length.
 */
export function packSignatures(sigs: readonly RoundSignature[]): Hex {
  if (!sigs.length) throw new RangeError("a round needs at least one signature");
  const sorted = [...sigs].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : BigInt(a.signer) > BigInt(b.signer) ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) if (BigInt(sorted[i]!.signer) === BigInt(sorted[i - 1]!.signer)) throw new RangeError(`signer ${sorted[i]!.signer} signs twice`);
  const parts = sorted.map((s) => {
    const b = hexToBytes(s.signature);
    if (b.length !== 65) throw new RangeError(`a signature is 65 bytes, not ${b.length}`);
    return b;
  });
  const out = new Uint8Array(65 * parts.length);
  parts.forEach((b, i) => out.set(b, 65 * i));
  return bytesToHex(out);
}

/** The 65-byte signatures in `sigs`, in order. Throws RangeError when its length is not a multiple of 65. */
export function unpackSignatures(sigs: Hex): Hex[] {
  const b = hexToBytes(sigs);
  if (!b.length || b.length % 65 !== 0) throw new RangeError(`sigs is ${b.length} bytes, not a multiple of 65`);
  return Array.from({ length: b.length / 65 }, (_, i) => bytesToHex(b.subarray(65 * i, 65 * (i + 1))));
}

// ---------------------------------------------------------------------------------------------------------------
// Sources, round ids and the stored round
// ---------------------------------------------------------------------------------------------------------------

/** A source's Solana account (a stock token's mint, a Chainlink feed account) as the feed's `source` (bytes32). */
export function sourceOf(account: string): Hex {
  return bytesToHex(pubkeyBytes(account));
}

/** A feed's `source` back to its Solana account. */
export function accountOfSource(source: Hex): string {
  const b = hexToBytes(source);
  if (b.length !== 32) throw new RangeError(`a source is 32 bytes, not ${b.length}`);
  return base58Encode(b);
}

/** A round's proxy id: phase 1, as RelayedFeed numbers them ((1 << 64) | n). */
export const roundIdOf = (n: bigint): bigint => (1n << 64n) | n;
/** A proxy id's round number (its low 64 bits). */
export const roundNumberOf = (id: bigint): bigint => id & ((1n << 64n) - 1n);

/**
 * RelayedFeed's storage slot of `_rounds` (description at 0, the latest round number at 1): a round's ref has no getter,
 * so the signer reads it from the round's word. contracts/test/unit/RelayedVectors.t.sol pins the layout.
 */
export const ROUNDS_SLOT = 2n;

/** The storage slot holding round `n`'s word. */
export const roundSlotOf = (n: bigint): Hex => keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [n, ROUNDS_SLOT]));

/** A round as its storage word packs it (RelayedFeed.Round: answer, observedAt, postedAt, ref, flags, low bits first). */
export interface StoredRound {
  readonly answer: bigint;
  readonly observedAt: number;
  readonly postedAt: number;
  readonly ref: bigint;
  readonly flags: number;
}

export function decodeStoredRound(word: Hex | bigint): StoredRound {
  const w = typeof word === "bigint" ? word : BigInt(word);
  return {
    answer: BigInt.asIntN(128, w & ((1n << 128n) - 1n)),
    observedAt: Number((w >> 128n) & U32_MAX),
    postedAt: Number((w >> 160n) & U32_MAX),
    ref: (w >> 192n) & U56_MAX,
    flags: Number((w >> 248n) & 255n),
  };
}

export function encodeStoredRound(r: StoredRound): Hex {
  const w = BigInt.asUintN(128, r.answer) | (BigInt(r.observedAt) << 128n) | (BigInt(r.postedAt) << 160n) | (r.ref << 192n) | (BigInt(r.flags) << 248n);
  return toHex(w, { size: 32 });
}

// ---------------------------------------------------------------------------------------------------------------
// Prices as answers and ticks
// ---------------------------------------------------------------------------------------------------------------

/**
 * lnWad(10e18): ln(10) × 1e18 by the same bit-exact function, so every scaling below is deterministic. Computed on first
 * use, not at load: a call at load keeps lnWad (whose constants' digits hold the Robinhood testnet's chain id)
 * in every bundle that imports the SDK, and the CLI's bundle check refuses that marker.
 */
let ln10: bigint | null = null;
const ln10Wad = (): bigint => (ln10 ??= lnWad(10n * WAD));

/**
 * ln(num / den) × 1e18 by Solady's lnWad: directly when num·1e18/den ≥ 1, else scaled up by 10^18 steps (at most 4,
 * which reaches 10^-90) less 18·ln 10 each. Null for a ratio no tick can carry.
 */
function lnRatioWad(num: bigint, den: bigint): bigint | null {
  if (num <= 0n || den <= 0n) return null;
  let scale = 0n;
  let x = (num * WAD) / den;
  while (x === 0n && scale < 72n) {
    scale += 18n;
    x = (num * WAD * 10n ** scale) / den;
  }
  if (x === 0n || x >= 1n << 255n) return null;
  return lnWad(x) - scale * ln10Wad();
}

/** A 1e18-scaled tick from an ln, truncating toward zero (Solidity's signed `/`, as feedTickWad); null past the bound. */
function tickOfLn(lnW: bigint | null): bigint | null {
  if (lnW === null) return null;
  const tick = (lnW * WAD) / LN_1_0001_WAD;
  return tick > MAX_TICK_WAD || tick < -MAX_TICK_WAD ? null : tick;
}

/** The tick of a price num/den, or null when it has none in range. */
export function priceTickWad(num: bigint, den: bigint): bigint | null {
  return tickOfLn(lnRatioWad(num, den));
}

/**
 * A decimal literal as Jupiter's JSON writes it ("412.13", "0.0000123", "1.2e-7") as a ratio of integers, exactly, with
 * no floating point: two signers reading the same answer get the same ratio. Null for anything else.
 */
export function decimalRatio(literal: string): { readonly num: bigint; readonly den: bigint } | null {
  const m = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(literal.trim());
  if (!m) return null;
  const frac = m[2] ?? "";
  const exp = Number(m[3] ?? "0") - frac.length;
  const digits = BigInt(`${m[1]}${frac}`);
  if (digits === 0n) return null;
  return exp >= 0 ? { num: digits * 10n ** BigInt(exp), den: 1n } : { num: digits, den: 10n ** BigInt(-exp) };
}

/** A decimal price literal's tick (a stock reading: Jupiter's `usdPricePrescaled`), or null. */
export function decimalTickWad(literal: string): bigint | null {
  const r = decimalRatio(literal);
  return r ? priceTickWad(r.num, r.den) : null;
}

/**
 * floor(price × 10^decimals) of a decimal price literal, as an integer and never through a float. Null when the literal
 * is not a decimal, or its answer is 0 or above int128's max (no round can hold it).
 */
export function decimalAnswer(literal: string, decimals: number): bigint | null {
  const r = decimalRatio(literal);
  if (!r || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  const a = (r.num * 10n ** BigInt(decimals)) / r.den;
  return a > 0n && a <= MAX_ANSWER ? a : null;
}

/**
 * A stock reading's answer: floor(price × 1e18) of Jupiter's price literal, as an integer and never through a float.
 * Null when the literal is not a decimal, or its answer is 0 or above int128's max (no round can hold it).
 */
export function priceAnswer(literal: string): bigint | null {
  return decimalAnswer(literal, STOCK_DECIMALS);
}

// ---------------------------------------------------------------------------------------------------------------
// The HYPE/USD display feed
// ---------------------------------------------------------------------------------------------------------------

/** A feed's source named by a label instead of a Solana account (the HYPE/USD feed's): keccak256 of its UTF-8 bytes. */
export const labelSource = (label: string): Hex => keccak256(toHex(label));

/**
 * The HYPE/USD display feed (docs/decisions.md, "HYPE/USD"): its source word (LaunchConfig.HYPE_USD_SOURCE), decimals
 * and description, as the deploy gives them to the SignerSet's deployFeed.
 */
export const HYPE_USD = {
  source: labelSource(ELYSIUM_HYPE_USD.sourceLabel),
  decimals: ELYSIUM_HYPE_USD.decimals,
  description: ELYSIUM_HYPE_USD.description,
} as const;

/** A HYPE mid literal (Hyperliquid's allMids) as a HYPE/USD answer: floor(mid × 1e8), in integers. */
export function hypeAnswer(mid: string): bigint | null {
  return decimalAnswer(mid, ELYSIUM_HYPE_USD.decimals);
}

/** How far `answer` is from `last`, in basis points of `last`, rounded down (0 for a nonpositive `last`). */
export function moveBps(last: bigint, answer: bigint): bigint {
  if (last <= 0n) return 0n;
  const d = answer > last ? answer - last : last - answer;
  return (d * 10_000n) / last;
}

/**
 * Whether a HYPE/USD round is due (the cadence: docs/decisions.md, "HYPE/USD"): always for the feed's first round; else
 * once its answer has moved at least `moveBps` (50) from the last posted answer, or once its observation is `heartbeatS`
 * (3,600 s) after the last posted observation. `why` says which, or why not.
 */
export function hypeRoundDue(last: { answer: bigint; observedAt: number } | null, next: { answer: bigint; observedAt: number }): { due: boolean; why: string } {
  if (!last) return { due: true, why: "the feed's first round" };
  const moved = moveBps(last.answer, next.answer);
  if (moved >= BigInt(ELYSIUM_HYPE_USD.moveBps)) return { due: true, why: `the mid moved ${moved} bps from the last posted answer` };
  const beat = last.observedAt + ELYSIUM_HYPE_USD.heartbeatS;
  if (next.observedAt >= beat) return { due: true, why: `${ELYSIUM_HYPE_USD.heartbeatS} s since the last posted observation` };
  return { due: false, why: `the mid moved ${moved} bps from the last posted answer (a round at ${ELYSIUM_HYPE_USD.moveBps}), and the hourly round comes at ${beat}` };
}

/** An answer's tick at `decimals` (FeedMath.tickWad), or null when it gives no valid tick. */
export function answerTickWad(answer: bigint, decimals: number): bigint | null {
  const t = feedTickWad(answer, BigInt(decimals));
  return t.ok ? t.tick : null;
}

/** A tick back to a price, as a float for display and logs only (never for anything signed). */
export function tickPrice(tickWad: bigint): number {
  return Math.pow(1.0001, Number(tickWad) / Number(WAD));
}

// ---------------------------------------------------------------------------------------------------------------
// Memecoin pool readings (docs/params-elysium.md, "Memecoins": the reading rule the owner signed off on 2026-12-01)
// ---------------------------------------------------------------------------------------------------------------
//
// A Pump.fun or Pons coin's pool feed (the Pool class, 18 decimals, "STEM / SOL" or "STEM / ETH") posts a round for each
// time T on the 5 s grid: the mean of three marks m_k = T − 10, T − 5, T, each the coin's price in its quote at m_k, the
// pool's price after the last final origin-chain transaction at or before it (never live state, rule zero):
// - Pump.fun (PumpSwap, Solana): (quote vault + virtual quote reserve) ÷ base vault, the Solana line's pumpswapPrice, in
//   raw units (lamports per raw unit of the coin), as priceTickWad reads a ratio (pumpswapTickWad);
// - Pons (Robinhood Chain): the slot0 of the last block at or before m_k, proven; ETH is currency0, so the coin's price
//   in ETH is 1.0001^−tick (ponsTickWad).
// meanTickWad is Σ tickWad_k ÷ 3, truncated toward zero, and the answer expWad(meanTickWad × ln 1.0001), a geometric
// mean at 18 decimals (tickAnswer); the round is observed at T, its ref the origin slot or block of mark T, its flags 0.
// The answer is the coin's price in its quote, so a Feed market on it (upOnRise) rises with the coin; in raw units, so a
// Pump.fun coin's 6 decimals against wrapped SOL's 9 make it 1,000 times the price per whole coin (poolPrice). A ticket
// committed at c rides the round at T = ceil5(c + 16) (poolTargetOf): its first mark lies at least 6 s after the commit.
// contracts/test/vectors/relayed.json ("pool") pins every step to the contracts: FeedMath.tickWad for a ratio's tick,
// Solidity's signed division for the mean, Solady's expWad for the answer, FeedMath.maturityTime for each class.

/** The marks' grid in seconds: a pool round's time T and each of its marks are multiples of it. */
export const POOL_GRID_S = 5;
/** Marks per pool round: T − 10, T − 5 and T. */
export const POOL_MARKS = 3;
/** The averaging window in seconds: three marks on the 5 s grid. */
export const POOL_WINDOW_S = POOL_MARKS * POOL_GRID_S;
/** A pool round's decimals (Registry.POOL_FEED_DECIMALS): its answer is the coin's price in its quote × 1e18. */
export const POOL_DECIMALS = POOL_FEED_DECIMALS;

function wholeSeconds(name: string, t: number): number {
  if (!Number.isSafeInteger(t) || t < 0) throw new RangeError(`${name} ${t} is not a time in whole seconds`);
  return t;
}

/** The first grid time at or after `t` (unix seconds): ceil5(t). */
export function ceilGrid(t: number): number {
  const r = wholeSeconds("t", t) % POOL_GRID_S;
  return r === 0 ? t : t + POOL_GRID_S - r;
}

/** A pool round's marks: T − 10, T − 5 and T. Throws RangeError for a T off the 5 s grid or below the window. */
export function poolMarks(T: number): [number, number, number] {
  wholeSeconds("T", T);
  if (T % POOL_GRID_S !== 0) throw new RangeError(`a pool round's time is a multiple of ${POOL_GRID_S} s, not ${T}`);
  if (T < (POOL_MARKS - 1) * POOL_GRID_S) throw new RangeError(`a pool round at ${T} has no window`);
  return [T - 2 * POOL_GRID_S, T - POOL_GRID_S, T];
}

/**
 * The round a ticket committed at `commitTime` rides on a pool feed: T = ceil5(c + 16), the first grid time whose round
 * matures it (FeedMath.maturityTime's Pool class: T − POOL_LAG > c), so its first mark, T − 10, lies at least 6 s after
 * the commit: past the signer's 3 s clock gate and the origin's whole-second block times, so no committer knows a mark
 * it rides.
 */
export function poolTargetOf(commitTime: number): number {
  return ceilGrid(wholeSeconds("commitTime", commitTime) + Number(POOL_LAG) + 1);
}

/**
 * A Pons mark's tick (Robinhood Chain): slot0's tick at the mark. Native ETH (address 0) is currency0 of every listed Pons
 * pool, so slot0 prices the coin per ETH and the coin's price in ETH is 1.0001^−tick: −tick × 1e18. Throws RangeError for
 * a tick past Uniswap's bound.
 */
export function ponsTickWad(tick: number): bigint {
  if (!Number.isSafeInteger(tick) || tick > Number(MAX_TICK) || tick < -Number(MAX_TICK)) throw new RangeError(`${tick} is not a Uniswap tick`);
  return BigInt(-tick) * WAD;
}

/**
 * A Pump.fun mark's tick (PumpSwap, Solana): the venue rule's (quote vault + virtual quote reserve) ÷ base vault, quote
 * per base in raw units, by priceTickWad; null for a ratio no tick can carry. FeedMath.tickWad(floor(quote × 1e18 ÷ base),
 * 18) is the same tick wherever that floor is at least 1.
 */
export function pumpswapTickWad(quote: bigint, base: bigint): bigint | null {
  return priceTickWad(quote, base);
}

/** The mean of marks' 1e18-scaled ticks, truncated toward zero as Solidity's signed `/` truncates. */
export function meanTickWad(ticks: readonly bigint[]): bigint {
  if (!ticks.length) throw new RangeError("no marks to average");
  return ticks.reduce((a, b) => a + b, 0n) / BigInt(ticks.length);
}

/**
 * A tick's price at 18 decimals, by the kernel's bit-exact expWad: expWad(tickWad × LN_1_0001_WAD ÷ 1e18), the product
 * divided toward zero as Solidity's signed `/` divides. It is 0 below −414,486.04 ticks (a price under 1e-18) and above
 * int128's max past +465,854.89 (the shared vectors' `pool.bounds` give both edges to the wei), so a round's answer is
 * checked with postProblem. Throws RangeError past the tick bound.
 */
export function tickAnswer(tickWad: bigint): bigint {
  if (tickWad > MAX_TICK_WAD || tickWad < -MAX_TICK_WAD) throw new RangeError(`${tickWad} is past the tick bound`);
  return expWad((tickWad * LN_1_0001_WAD) / WAD);
}

/** One mark of a pool round, as the signer reads it from the origin chain. */
export interface PoolMark {
  /** The mark's time m_k, unix seconds. */
  readonly m: number;
  /** The coin's price in its quote at m_k as a 1e18-scaled tick (pumpswapTickWad, ponsTickWad); null when unpriced. */
  readonly tickWad: bigint | null;
  /** The origin slot (Solana) or block (Robinhood Chain) the mark was read at. */
  readonly ref: bigint;
}

/** A pool round as the signers sign it (observedAt T, ref mark T's, flags 0) with the mean behind its answer, or why none. */
export type PoolReading =
  | { readonly answer: bigint; readonly observedAt: number; readonly ref: bigint; readonly flags: 0; readonly meanTickWad: bigint }
  | { readonly refused: string };

/**
 * The round at `T` from its three marks, in order: the answer of their mean tick, observed at T, with the last mark's
 * ref and no flags. Refused when T is off the grid, the marks are not T − 10, T − 5 and T, a mark has no price or a tick
 * past the bound, or the answer is one no round can hold (0, or above int128's max).
 */
export function poolReading(T: number, marks: readonly PoolMark[]): PoolReading {
  let want: [number, number, number];
  try {
    want = poolMarks(T);
  } catch (e) {
    return { refused: (e as Error).message };
  }
  if (marks.length !== POOL_MARKS || marks.some((x, k) => x.m !== want[k])) {
    return { refused: `a round at ${T} reads the marks ${want.join(", ")}, not ${marks.map((x) => x.m).join(", ") || "none"}` };
  }
  const ticks: bigint[] = [];
  for (const x of marks) {
    if (x.tickWad === null) return { refused: `the mark at ${x.m} has no price` };
    if (x.tickWad > MAX_TICK_WAD || x.tickWad < -MAX_TICK_WAD) return { refused: `the mark at ${x.m} has a tick past the bound: ${x.tickWad}` };
    ticks.push(x.tickWad);
  }
  const mean = meanTickWad(ticks);
  const round = { answer: tickAnswer(mean), observedAt: T, ref: marks[POOL_MARKS - 1]!.ref, flags: 0 as const };
  const why = postProblem(round);
  return why ? { refused: why } : { ...round, meanTickWad: mean };
}

/**
 * A pool round's answer as the coin's price per whole coin in its quote, for display only (a float, never signed): the
 * answer is the raw-unit price × 1e18, so it scales by 10^(the coin's decimals − the quote's): a Pump.fun coin's 6 against
 * wrapped SOL's 9, a Pons coin's own against ETH's 18.
 */
export function poolPrice(answer: bigint, coinDecimals: number, quoteDecimals: number): number {
  return (Number(answer) / 1e18) * 10 ** (coinDecimals - quoteDecimals);
}
