// Sagitta's math kernel in BigInt. Every function here is bit-exact with its Solidity twin in
// contracts/src/core/lib/{KeepMath,NavMath,FeeMath,TwapMath,FeedMath}.sol, and `expWad` and `lnWad` are bit-exact
// with Solady 0.1.26's FixedPointMathLib. FeedMath covers Chainlink ticks, maturity and steps.
// The vectors in contracts/test/vectors/math.json (written by scripts/gen-vectors.ts and
// checked against a 60-digit Python reference) pin both sides; the Pool class's maturity is pinned with the
// memecoin pool readings in contracts/test/vectors/relayed.json ("pool"), so math.json keeps its two classes.
//
// Units are the Solidity ones: wei, share base units, 1e18-scaled ticks ("wad"). A call that reverts on chain throws
// `MathRevert` carrying the Solidity error's name. An argument outside its Solidity type throws `RangeError`.

/** 1e18: fixed-point one. */
export const WAD = 10n ** 18n;

/** ln(1.0001) × 1e18, rounded down; the spec's constant. It sits 3.36e-15 (relative) below the true value. */
export const LN_1_0001_WAD = 99_995_000_333_308n;

/** `expWad(x)` is 0 for every `x <= -EXP_ZERO_WAD`, so a keep factor whose exponent reaches it is 0. */
export const EXP_ZERO_WAD = 41_446_531_673_892_822_313n;

/** `expWad(x)` reverts with `ExpOverflow` for every `x >= EXP_OVERFLOW_WAD`. */
export const EXP_OVERFLOW_WAD = 135_305_999_368_893_231_589n;

/** Uniswap's tick bound: every tick, and so every TWAP, lies in [-MAX_TICK, MAX_TICK]. */
export const MAX_TICK = 887_272n;

/** MAX_TICK as a 1e18-scaled tick. */
export const MAX_TICK_WAD = MAX_TICK * WAD;

/** Basis-point denominator. */
export const BPS = 10_000n;
/** Mint and redeem fee: 4% of the filled gross (mint) or of the payout (redeem). */
export const FEE_BPS = 400n;
/** Burn share of a fee without a referrer. */
export const BURN_BPS = 3_000n;
/** Burn share of a mint fee with a referrer. */
export const BURN_WITH_REFERRER_BPS = 2_000n;
/** Bounty share of a fee: the executor bounty, with the rest accrued to burn. */
export const BOUNTY_BPS = 1_000n;
/** Referrer share of a mint fee with a referrer. */
export const REFERRER_BPS = 1_000n;
/** Share of the pots' cut (mech) that moves to the other pot when that pot is the smaller one (Pool and Feed), and the
 *  most it can be on V4's ramp (V4-22, `fundingRamp`). */
export const FUNDING_BPS = 9_000n;

const UINT256_MAX = (1n << 256n) - 1n;
const UINT128_MAX = (1n << 128n) - 1n;

/** Solidity's checked-arithmetic panic: `Panic(0x11)`. */
export const PANIC_ARITHMETIC = "Panic(0x11)";

/** Thrown where the Solidity twin reverts; `reason` names the Solidity error. */
export class MathRevert extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`reverted: ${reason}`);
    this.name = "MathRevert";
    this.reason = reason;
  }
}

function uint(name: string, v: bigint, bits = 256): bigint {
  if (v < 0n || v >= 1n << BigInt(bits)) throw new RangeError(`${name} is not a uint${bits}: ${v}`);
  return v;
}

function int(name: string, v: bigint, bits = 256): bigint {
  const half = 1n << BigInt(bits - 1);
  if (v < -half || v >= half) throw new RangeError(`${name} is not an int${bits}: ${v}`);
  return v;
}

/** Checked uint256 addition, as Solidity 0.8 compiles `a + b`. */
function add(a: bigint, b: bigint): bigint {
  const r = a + b;
  if (r > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  return r;
}

/** Checked uint256 subtraction, as Solidity 0.8 compiles `a - b`. */
function sub(a: bigint, b: bigint): bigint {
  if (b > a) throw new MathRevert(PANIC_ARITHMETIC);
  return a - b;
}

/** Checked uint256 multiplication, as Solidity 0.8 compiles `a * b`. */
function mul(a: bigint, b: bigint): bigint {
  const r = a * b;
  if (r > UINT256_MAX) throw new MathRevert(PANIC_ARITHMETIC);
  return r;
}

/** Solady `saturatingMul`: min(2^256 - 1, a * b). */
function saturatingMul(a: bigint, b: bigint): bigint {
  const r = a * b;
  return r > UINT256_MAX ? UINT256_MAX : r;
}

/** Solady `fullMulDiv`: floor(x * y / d) at full precision. Reverts when d is 0 or the result exceeds uint256. */
export function fullMulDiv(x: bigint, y: bigint, d: bigint): bigint {
  uint("x", x);
  uint("y", y);
  uint("d", d);
  if (d === 0n) throw new MathRevert("FullMulDivFailed");
  const z = (x * y) / d;
  if (z > UINT256_MAX) throw new MathRevert("FullMulDivFailed");
  return z;
}

/** Solady `fullMulDivUp`: ceil(x * y / d) at full precision. Reverts when d is 0 or the result exceeds uint256. */
export function fullMulDivUp(x: bigint, y: bigint, d: bigint): bigint {
  uint("x", x);
  uint("y", y);
  uint("d", d);
  if (d === 0n) throw new MathRevert("FullMulDivFailed");
  const p = x * y;
  const z = p / d + (p % d === 0n ? 0n : 1n);
  if (z > UINT256_MAX) throw new MathRevert("FullMulDivFailed");
  return z;
}

// ---------------------------------------------------------------------------------------------------------------
// expWad: Solady 0.1.26 FixedPointMathLib.expWad, transcribed operation by operation.
//
// Solidity semantics mirrored here:
//   - `unchecked` int256 arithmetic wraps modulo 2^256 (BigInt.asIntN(256, ...) after every operation);
//   - signed `/` and assembly `sdiv` truncate toward zero, like BigInt `/` (sdiv by 0 yields 0 in the EVM);
//   - signed `>>` is an arithmetic shift (rounds toward -infinity), like BigInt `>>`;
//   - the final `uint256(r) * C >> uint256(195 - k)` is unsigned: wrap to uint256, logical shift, reinterpret as int256.
// Domain: 0 for x <= -41446531673892822313; reverts ExpOverflow for x >= 135305999368893231589.
// ---------------------------------------------------------------------------------------------------------------

const i256 = (v: bigint) => BigInt.asIntN(256, v);
const u256 = (v: bigint) => BigInt.asUintN(256, v);

/** EVM `sdiv`: truncating signed division, 0 when the divisor is 0. */
function sdiv(a: bigint, b: bigint): bigint {
  return b === 0n ? 0n : i256(a / b);
}

/**
 * exp(x / 1e18) × 1e18 for a 1e18-scaled x, bit-exact with Solady's `expWad` (an approximation, monotonically
 * increasing). Returns 0 for x <= -EXP_ZERO_WAD and throws `MathRevert("ExpOverflow")` for x >= EXP_OVERFLOW_WAD.
 */
export function expWad(x: bigint): bigint {
  int("x", x);
  if (x <= -EXP_ZERO_WAD) return 0n;
  if (x >= EXP_OVERFLOW_WAD) throw new MathRevert("ExpOverflow");

  // x / 1e18 * 2^96, as (x << 78) / 5^18.
  x = sdiv(i256(x << 78n), 3814697265625n);

  // k = round(x / ln 2); x = x - k ln 2.
  const k = i256(sdiv(i256(x << 96n), 54916777467707473351141471128n) + (1n << 95n)) >> 96n;
  x = i256(x - i256(k * 54916777467707473351141471128n));

  // (6, 7)-term rational approximation; p is monic and stays in the 2^192 basis.
  let y = i256(x + 1346386616545796478920950773328n);
  y = i256((i256(y * x) >> 96n) + 57155421227552351082224309758442n);
  let p = i256(i256(y + x) - 94201549194550492254356042504812n);
  p = i256((i256(p * y) >> 96n) + 28719021644029726153956944680412240n);
  p = i256(i256(p * x) + (4385272521454847904659076985693276n << 96n));

  let q = i256(x - 2855989394907223263936484059900n);
  q = i256((i256(q * x) >> 96n) + 50020603652535783019961831881945n);
  q = i256((i256(q * x) >> 96n) - 533845033583426703283633433725380n);
  q = i256((i256(q * x) >> 96n) + 3604857256930695427073651918091429n);
  q = i256((i256(q * x) >> 96n) - 14423608567350463180887372962807573n);
  q = i256((i256(q * x) >> 96n) + 26449188498355588339934803723976023n);

  const r = sdiv(p, q);

  // r * scale * 2^k * 1e18 / 2^96, through a 2^213 basis: (uint256(r) * C) >> uint256(195 - k).
  const shift = u256(195n - k);
  const scaled = u256(u256(r) * 3822833074963236453042738258902158003155416615667n);
  return i256(shift >= 256n ? 0n : scaled >> shift);
}

// ---------------------------------------------------------------------------------------------------------------
// lnWad: Solady 0.1.26 FixedPointMathLib.lnWad, transcribed operation by operation.
//
// Beyond expWad's rules: `lt`, `shl`, `shr`, `byte`, `and`, `or` and `xor` act on the word as a uint256;
// `shl`/`shr` by 256 or more give 0; `byte(i, w)` is w's i-th byte from the most significant end; `mul`, `add` and
// `sub` wrap modulo 2^256 (i256 after each); `sar` is an arithmetic shift. Domain: x > 0, else `LnWadUndefined`.
// ---------------------------------------------------------------------------------------------------------------

/** EVM `shr(s, v)` on a uint256 word. */
function shr(s: bigint, v: bigint): bigint {
  return s >= 256n ? 0n : u256(v) >> s;
}

/** EVM `lt(a, b)`: 1 when a < b as uint256 words. */
function lt(a: bigint, b: bigint): bigint {
  return u256(a) < u256(b) ? 1n : 0n;
}

/**
 * ln(x / 1e18) × 1e18 for a 1e18-scaled x, bit-exact with Solady's `lnWad` (an approximation, monotonically
 * increasing). Throws `MathRevert("LnWadUndefined")` for x <= 0.
 */
export function lnWad(x: bigint): bigint {
  int("x", x);
  // Solady computes r from the word first and reverts afterwards; the order changes no result.
  if (x <= 0n) throw new MathRevert("LnWadUndefined");
  const w = u256(x);

  // r = 255 ^ log2(x): the top bits by bisection, the low 3 through a lookup.
  let r = lt(0xffffffffffffffffffffffffffffffffn, w) << 7n;
  r |= lt(0xffffffffffffffffn, shr(r, w)) << 6n;
  r |= lt(0xffffffffn, shr(r, w)) << 5n;
  r |= lt(0xffffn, shr(r, w)) << 4n;
  r |= lt(0xffn, shr(r, w)) << 3n;
  const i = shr(shr(r, w), 0x8421084210842108cc6318c6db6d54ben) & 0x1fn;
  const table = 0xf8f9f9faf9fdfafbf9fdfcfdfafbfcfef9fafdfafcfcfbfefafafcfbffffffffn;
  r ^= (table >> (8n * (31n - i))) & 0xffn;

  // Reduce x to (1, 2) × 2^96.
  const v = shr(159n, u256(w << r));

  // (8, 8)-term rational approximation; p is monic and stays in the 2^192 basis.
  let p = i256(3273285459638523848632254066296n + v);
  p = i256(i256(p * v) >> 96n);
  p = i256(24828157081833163892658089445524n + p);
  p = i256(i256(p * v) >> 96n);
  p = i256(43456485725739037958740375743393n + p);
  p = i256(i256(p * v) >> 96n);
  p = i256(p - 11111509109440967052023855526967n);
  p = i256((i256(p * v) >> 96n) - 45023709667254063763336534515857n);
  p = i256((i256(p * v) >> 96n) - 14706773417378608786704636184526n);
  p = i256(i256(p * v) - i256(795164235651350426258249787498n << 96n));

  let q = i256(5573035233440673466300451813936n + v);
  q = i256(71694874799317883764090561454958n + (i256(v * q) >> 96n));
  q = i256(283447036172924575727196451306956n + (i256(v * q) >> 96n));
  q = i256(401686690394027663651624208769553n + (i256(v * q) >> 96n));
  q = i256(204048457590392012362485061816622n + (i256(v * q) >> 96n));
  q = i256(31853899698501571402653359427138n + (i256(v * q) >> 96n));
  q = i256(909429971244387300277376558375n + (i256(v * q) >> 96n));

  // p / q, times the scale factor, plus k · ln 2 and ln(2^96 / 1e18), all in a 5^18 · 2^192 basis; then to wad.
  p = sdiv(p, q);
  p = i256(1677202110996718588342820967067443963516166n * p);
  p = i256(i256(16597577552685614221487285958193947469193820559219878177908093499208371n * i256(159n - r)) + p);
  p = i256(600920179829731861736702779321621459595472258049074101567377883020018308n + p);
  return p >> 174n;
}

// ---------------------------------------------------------------------------------------------------------------
// KeepMath
// ---------------------------------------------------------------------------------------------------------------

/**
 * Share of the losing pot it keeps after a TWAP move of `dTickWad` (|Δtick| × 1e18) at leverage `leverage`, as a wad:
 * expWad(-(leverage × dTickWad × LN_1_0001_WAD / 1e18)), i.e. 1.0001^(-L·|Δ|).
 *
 * The exponent is rounded down and saturates, so the function is total: any exponent at or past EXP_ZERO_WAD keeps 0.
 * Error against the exact 1e18 · 1.0001^(-L·|Δ|): at most 1 wei plus 3.4e-15 · y relative, where
 * y = L·|Δ|·ln(1.0001) <= 41.45 (the LN_1_0001_WAD truncation; it makes the keep slightly larger than exact).
 */
export function keepWad(leverage: bigint, dTickWad: bigint): bigint {
  uint("leverage", leverage);
  uint("dTickWad", dTickWad);
  const y = saturatingMul(saturatingMul(leverage, dTickWad), LN_1_0001_WAD) / WAD;
  if (y >= EXP_ZERO_WAD) return 0n;
  return expWad(-y);
}

/**
 * What the losing pot pays: floor(loserPot × (1e18 - keep) / 1e18), capped so the loser keeps at least `dust`.
 * A pot at or below `dust` pays nothing; a keep at or above 1e18 pays nothing. Never reverts.
 */
export function lossPayment(loserPot: bigint, keep: bigint, dust: bigint): bigint {
  uint("loserPot", loserPot);
  uint("keep", keep);
  uint("dust", dust);
  if (loserPot <= dust || keep >= WAD) return 0n;
  const payment = fullMulDiv(loserPot, WAD - keep, WAD);
  const maxPayment = loserPot - dust;
  return payment > maxPayment ? maxPayment : payment;
}

// ---------------------------------------------------------------------------------------------------------------
// NavMath. NAV = (pot + A) / (supply + V) with virtual shares V and virtual assets A = NAV0 · V.
// ---------------------------------------------------------------------------------------------------------------

/** Shares a net deposit buys at NAV, rounded down: floor(net × (supply + V) / (pot + A)). */
export function sharesForMint(
  net: bigint,
  pot: bigint,
  supply: bigint,
  virtualShares: bigint,
  virtualAssets: bigint,
): bigint {
  uint("net", net);
  uint("pot", pot);
  uint("supply", supply);
  uint("virtualShares", virtualShares);
  uint("virtualAssets", virtualAssets);
  return fullMulDiv(net, add(supply, virtualShares), add(pot, virtualAssets));
}

/**
 * Gross ETH that `shares` redeem for at NAV, rounded down: floor(shares × (pot + A) / (supply + V)).
 * Once the pot has fallen below its virtual backing (pot · V < supply · A) this can exceed `pot` by less than A;
 * the Market caps the payout.
 */
export function ethForRedeem(
  shares: bigint,
  pot: bigint,
  supply: bigint,
  virtualShares: bigint,
  virtualAssets: bigint,
): bigint {
  uint("shares", shares);
  uint("pot", pot);
  uint("supply", supply);
  uint("virtualShares", virtualShares);
  uint("virtualAssets", virtualAssets);
  return fullMulDiv(shares, add(pot, virtualAssets), add(supply, virtualShares));
}

/** NAV per share as a wad, rounded down: floor((pot + A) × 1e18 / (supply + V)). For views and quotes only. */
export function navWad(pot: bigint, supply: bigint, virtualShares: bigint, virtualAssets: bigint): bigint {
  uint("pot", pot);
  uint("supply", supply);
  uint("virtualShares", virtualShares);
  uint("virtualAssets", virtualAssets);
  return fullMulDiv(add(pot, virtualAssets), WAD, add(supply, virtualShares));
}

/** navE36's one (NavMath.E36): wei per share base unit at 36 decimals. */
export const E36 = 10n ** 36n;

/**
 * NavMath.navE36 (fix round 4, epochs): NAV per share at 36 decimals, rounded down: floor((pot + A) × 1e36 /
 * (supply + V)). The Market's views, previews and Executed events carry it; a wad read 0 on a crushed pot over a
 * supply near the 2^127 roll threshold.
 */
export function navE36(pot: bigint, supply: bigint, virtualShares: bigint, virtualAssets: bigint): bigint {
  uint("pot", pot);
  uint("supply", supply);
  uint("virtualShares", virtualShares);
  uint("virtualAssets", virtualAssets);
  return fullMulDiv(add(pot, virtualAssets), E36, add(supply, virtualShares));
}

// ---------------------------------------------------------------------------------------------------------------
// FeeMath
// ---------------------------------------------------------------------------------------------------------------

/**
 * Where one mint's or one redemption's fee goes. fee = toOwn + toOther + burn + bounty + referrer exactly, and
 * net = amount - fee. Mint: net buys shares. Redeem: net is paid to the recipient.
 */
export interface Split {
  /** 4% of the amount, rounded up. */
  fee: bigint;
  /** amount - fee. */
  net: bigint;
  /** Mech share kept by the side's own pot (mech - toOther). */
  toOwn: bigint;
  /** Funding share moved to the other pot: 90% of mech, rounded down, when that pot is the smaller one (V4: settleMint
   *  and settleRedeem replace it with `fundingRamp`'s, V4-22). */
  toOther: bigint;
  /** Accrued for the BurnVault: 30% of the fee, or 20% with a referrer, rounded down. */
  burn: bigint;
  /** The ticket's bounty share: 10% of the fee, rounded down. The executor gets min(fixed, bounty). */
  bounty: bigint;
  /** Owed to the referrer: 10% of a mint fee with a referrer, rounded down; 0 otherwise. */
  referrer: bigint;
}

/** The 4% fee on `amount`, rounded up (toward the pots). */
export function feeOf(amount: bigint): bigint {
  return fullMulDivUp(uint("amount", amount), FEE_BPS, BPS);
}

function fundingShare(mech: bigint, ownAfter: bigint, otherPot: bigint, otherLive: boolean): bigint {
  return otherLive && otherPot < ownAfter ? fullMulDiv(mech, FUNDING_BPS, BPS) : 0n;
}

/**
 * FeeMath.fundingRamp (V4-22): a V4 market's funding share, floor(mech × 0.9 × clamp((2·own − other) / (own + other),
 * 0, 1)), before the receiving side's participation. The whole 90% moves at own ≥ 2·other (the switch's value
 * exactly), none at own ≤ other / 2, and 45% at even pots. `ownAfter` is the own pot after the mint or redemption with
 * all of mech still in it. One ticket moves a later ticket's share by at most 0.675 times its own share of the pots
 * (I51). Pool and Feed keep mintSplit's and redeemSplit's smaller-pot switch. Reverts with Panic(0x11) where the
 * Solidity twin's checked `mech · 9` or `(own + other) · 10` would.
 */
export function fundingRamp(mech: bigint, ownAfter: bigint, otherPot: bigint): bigint {
  uint("mech", mech);
  uint("ownAfter", ownAfter);
  uint("otherPot", otherPot);
  let n: bigint;
  if (ownAfter > otherPot) {
    const lead = ownAfter - otherPot;
    // own ≥ 2·other: the whole 90%
    if (lead >= otherPot) return fullMulDiv(mech, FUNDING_BPS, BPS);
    n = ownAfter + lead;
  } else {
    const lag = otherPot - ownAfter;
    // own ≤ other / 2 (both pots empty included): none
    if (lag >= ownAfter) return 0n;
    n = ownAfter - lag;
  }
  return fullMulDiv(mul(mech, 9n), n, mul(add(ownAfter, otherPot), 10n));
}

/**
 * Splits the fee on a mint's filled gross `fill` into side `own`. Burn, bounty and referrer shares round down and
 * the pots' cut (mech) takes the rounding dust. The funding decision reads the post-mint pots before any funding
 * moves: 90% of mech goes to the other pot when `otherLive` and otherPot < ownPot + net + mech; otherwise all of
 * mech stays. Shares are then priced at the side's NAV after its `toOwn` credit.
 */
export function mintSplit(
  fill: bigint,
  ownPot: bigint,
  otherPot: bigint,
  hasReferrer: boolean,
  otherLive: boolean,
): Split {
  uint("fill", fill);
  uint("ownPot", ownPot);
  uint("otherPot", otherPot);
  const fee = feeOf(fill);
  const net = fill - fee;
  const burn = fullMulDiv(fee, hasReferrer ? BURN_WITH_REFERRER_BPS : BURN_BPS, BPS);
  const bounty = fullMulDiv(fee, BOUNTY_BPS, BPS);
  const referrer = hasReferrer ? fullMulDiv(fee, REFERRER_BPS, BPS) : 0n;
  const mech = fee - burn - bounty - referrer;
  const ownAfter = add(ownPot, net + mech);
  const toOther = fundingShare(mech, ownAfter, otherPot, otherLive);
  return { fee, net, toOwn: mech - toOther, toOther, burn, bounty, referrer };
}

/**
 * Splits the fee on a redemption's gross `payout` from side `own`. No referrer share. The own pot pays
 * payout - mech; the funding rule compares otherPot with ownPot + mech - payout (reverts with Panic(0x11) when
 * the pot cannot cover payout - mech).
 */
export function redeemSplit(payout: bigint, ownPot: bigint, otherPot: bigint, otherLive: boolean): Split {
  uint("payout", payout);
  uint("ownPot", ownPot);
  uint("otherPot", otherPot);
  const fee = feeOf(payout);
  const net = payout - fee;
  const burn = fullMulDiv(fee, BURN_BPS, BPS);
  const bounty = fullMulDiv(fee, BOUNTY_BPS, BPS);
  const mech = fee - burn - bounty;
  const ownAfter = sub(add(ownPot, mech), payout);
  const toOther = fundingShare(mech, ownAfter, otherPot, otherLive);
  return { fee, net, toOwn: mech - toOther, toOther, burn, bounty, referrer: 0n };
}

/**
 * Gross-based cap fill. `headroom` is how much more net the side's pot may take. When the whole gross fits
 * (gross - fee(gross) <= headroom) it all fills. Otherwise the fill is the smallest gross whose net is exactly
 * `headroom`, ceil(headroom × 10000 / 9600), and the rest is refunded fee-free. fill + refund = gross. Never reverts.
 */
export function capFill(gross: bigint, headroom: bigint): { fill: bigint; refund: bigint } {
  uint("gross", gross);
  uint("headroom", headroom);
  if (gross - feeOf(gross) <= headroom) return { fill: gross, refund: 0n };
  const fill = fullMulDivUp(headroom, BPS, BPS - FEE_BPS);
  return { fill, refund: gross - fill };
}

/** Executor bounty for one executed ticket: min(fixedBounty, that ticket's own bounty share). Refunds pass 0. */
export function executorBounty(fixedBounty: bigint, bountyShare: bigint): bigint {
  uint("fixedBounty", fixedBounty);
  uint("bountyShare", bountyShare);
  return fixedBounty < bountyShare ? fixedBounty : bountyShare;
}

// ---------------------------------------------------------------------------------------------------------------
// TwapMath (Uniswap V3 observations)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Mean tick over a window as a 1e18-scaled tick, rounded toward negative infinity (as Uniswap's OracleLibrary
 * rounds its mean tick). Cumulatives subtract modulo 2^56 and timestamps modulo 2^32, as Uniswap V3 does.
 * Exact: twap = floor(Δcumulative × 1e18 / Δt). Throws `MathRevert("EmptyWindow")` when Δt is 0.
 */
export function twapWad(
  startTickCumulative: bigint,
  endTickCumulative: bigint,
  startTs: bigint,
  endTs: bigint,
): bigint {
  int("startTickCumulative", startTickCumulative, 56);
  int("endTickCumulative", endTickCumulative, 56);
  uint("startTs", startTs, 32);
  uint("endTs", endTs, 32);
  const dTick = BigInt.asIntN(56, endTickCumulative - startTickCumulative);
  const dt = BigInt.asUintN(32, endTs - startTs);
  if (dt === 0n) throw new MathRevert("EmptyWindow");
  const n = dTick * WAD;
  const q = n / dt;
  return n < 0n && n % dt !== 0n ? q - 1n : q;
}

/**
 * Harmonic-mean in-range liquidity over a window, from the window's length `dt` (seconds) and the change in
 * `secondsPerLiquidityCumulativeX128` (taken modulo 2^160 by the caller): floor(dt × 2^128 / Δ), capped at
 * uint128 max. Returns 0 when Δ is 0, which no real window produces (each V3 write adds at least its elapsed
 * seconds). V3 floors each write, so the result can exceed the true harmonic mean by a relative (writes / Δ),
 * negligible unless L nears 2^128; a constant L <= 2^64 comes back exactly from one write and within 1 across many.
 */
export function harmonicLiquidity(dt: bigint, dSecondsPerLiquidityX128: bigint): bigint {
  uint("dt", dt, 32);
  uint("dSecondsPerLiquidityX128", dSecondsPerLiquidityX128, 160);
  if (dSecondsPerLiquidityX128 === 0n) return 0n;
  const liquidity = (dt << 128n) / dSecondsPerLiquidityX128;
  return liquidity > UINT128_MAX ? UINT128_MAX : liquidity;
}

/**
 * Quote-side virtual reserve of `liquidity` at the 1e18-scaled tick `twapTickWad`: L·√P when the quote is token1,
 * L/√P when it is token0, with √P = 1.0001^(tick/2) = exp(tick · ln(1.0001) / 2).
 *
 * Computed as L × expWad(m) / 1e18 when the exponent is non-negative and L × 1e18 / expWad(m) when it is negative,
 * m = |tick| · LN_1_0001_WAD / 2e18 rounded down, so expWad always runs on a non-negative argument and keeps full
 * relative precision across the tick range (a direct expWad(-m) would lose every digit past |tick| ≈ 829,000).
 * Rounded down. Error against the exact L · 1.0001^(±tick/2): at most
 * 1 wei plus (3.4e-15 · m + 3e-18) relative, where m <= 44.4; under 2e-13 relative everywhere.
 * Throws `MathRevert("TickOutOfRange")` when |twapTickWad| > MAX_TICK_WAD.
 */
export function virtualQuoteReserve(liquidity: bigint, twapTickWad: bigint, quoteIsToken1: boolean): bigint {
  uint("liquidity", liquidity, 128);
  int("twapTickWad", twapTickWad);
  if (twapTickWad > MAX_TICK_WAD || twapTickWad < -MAX_TICK_WAD) throw new MathRevert("TickOutOfRange");
  const s = quoteIsToken1 ? twapTickWad : -twapTickWad;
  const m = ((s < 0n ? -s : s) * LN_1_0001_WAD) / (2n * WAD);
  const e = expWad(m);
  return s >= 0n ? fullMulDiv(liquidity, e, WAD) : fullMulDiv(liquidity, WAD, e);
}

// ---------------------------------------------------------------------------------------------------------------
// FeedMath (Chainlink rounds as readings; core.md v2 §4.3, §4.5). Total: nothing here reverts on chain.
// ---------------------------------------------------------------------------------------------------------------

/**
 * IMarket.FeedClass: Crypto feeds trade 24/7; Equity24x5 feeds close nightly and over weekends; Pool is a memecoin's
 * relayed pool reading, whose rounds mature at POOL_LAG.
 */
export const FeedClass = { Crypto: 0, Equity24x5: 1, Pool: 2 } as const;
export type FeedClass = (typeof FeedClass)[keyof typeof FeedClass];

/** Equity24x5: a round observed more than this long (23 h) after the last valid one ends a closure. */
export const MAX_SILENCE = 82_800n;
/** A round matures only tickets committed more than this long (60 s) before its observation time. */
export const FEED_LAG = 60n;
/**
 * A Pool-class feed's lag (FeedMath.POOL_LAG, 15 s): its round for time T is the mean of the marks T − 10, T − 5 and T,
 * and matures only tickets committed more than 15 s before T (relayed.ts poolTargetOf).
 */
export const POOL_LAG = 15n;
/** A move of at least this many ticks (1.0001^2000 = 1.22139) applies without paying. */
export const MAX_STEP_TICK_WAD = 2_000n * WAD;
/** Answers must lie in (0, ANSWER_BOUND). */
export const ANSWER_BOUND = 1n << 191n;
/** Feeds with more decimals are invalid. */
export const MAX_DECIMALS = 18n;

/**
 * A Chainlink answer as a 1e18-scaled tick: lnWad(answer × 10^(18 - decimals)) × 1e18 / LN_1_0001_WAD, the division
 * truncating toward zero (Solidity's signed `/`). `ok` only when 0 < answer < 2^191, decimals <= 18 and
 * |tick| <= MAX_TICK_WAD; bad inputs return { ok: false, tick: 0 } and an out-of-range tick { ok: false, tick }.
 */
export function feedTickWad(answer: bigint, decimals: bigint): { ok: boolean; tick: bigint } {
  int("answer", answer);
  uint("decimals", decimals);
  if (answer <= 0n || answer >= ANSWER_BOUND || decimals > MAX_DECIMALS) return { ok: false, tick: 0n };
  const tick = (lnWad(answer * 10n ** (MAX_DECIMALS - decimals)) * WAD) / LN_1_0001_WAD;
  return { ok: tick <= MAX_TICK_WAD && tick >= -MAX_TICK_WAD, tick };
}

/**
 * The time a round matures tickets at (a ticket matures once its commitTime is below it): obs - FEED_LAG, except on
 * an Equity24x5 feed when obs - lastObs > MAX_SILENCE, where it is lastObs - FEED_LAG, and on a Pool-class feed, where it
 * is obs - POOL_LAG. Floors at 0 (FixedPointMathLib.zeroFloorSub).
 */
export function maturityTime(feedClass: FeedClass, obs: bigint, lastObs: bigint): bigint {
  if (feedClass !== FeedClass.Crypto && feedClass !== FeedClass.Equity24x5 && feedClass !== FeedClass.Pool) {
    throw new RangeError(`feedClass is not an IMarket.FeedClass: ${feedClass}`);
  }
  uint("obs", obs);
  uint("lastObs", lastObs);
  const closure = feedClass === FeedClass.Equity24x5 && obs > lastObs && obs - lastObs > MAX_SILENCE;
  const base = closure ? lastObs : obs;
  const lag = feedClass === FeedClass.Pool ? POOL_LAG : FEED_LAG;
  return base > lag ? base - lag : 0n;
}

/** Whether a move (new tick minus last, 1e18-scaled) is a step: |du| >= MAX_STEP_TICK_WAD. A step applies unpaid. */
export function isStep(du: bigint): boolean {
  int("du", du);
  return du >= MAX_STEP_TICK_WAD || du <= -MAX_STEP_TICK_WAD;
}
