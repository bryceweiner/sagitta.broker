// Writes contracts/test/vectors/math.json, the shared vectors that pin src/math.ts and the Solidity math libraries
// (contracts/test/unit/MathVectors.t.sol replays them; src/math.test.ts replays them in TypeScript).
//
//   bun packages/sdk/scripts/gen-vectors.ts          (or: bun run --cwd packages/sdk vectors)
//
// The cases are deterministic: fixed edge cases plus a seeded generator. Before writing anything, every TypeScript
// result is checked against scripts/reference.py, an independent 60-digit Python reference run with `python3 -I`:
//   - integer functions must match the reference exactly, and revert exactly where it has no uint256 answer;
//   - exponential functions must sit within the documented error bounds below.
// Any failure exits non-zero and leaves the vectors untouched.

import * as M from "../src/math";
import * as K from "../src/market";

const OUT = `${import.meta.dir}/../../../contracts/test/vectors/math.json`;
const REFERENCE = `${import.meta.dir}/reference.py`;

const { WAD, LN_1_0001_WAD, EXP_ZERO_WAD, EXP_OVERFLOW_WAD, MAX_TICK_WAD } = M;
const UINT256_MAX = (1n << 256n) - 1n;
const INT256_MAX = (1n << 255n) - 1n;
const INT256_MIN = -(1n << 255n);
const UINT128_MAX = (1n << 128n) - 1n;
const UINT160_MAX = (1n << 160n) - 1n;
const INT56_MAX = (1n << 55n) - 1n;
const INT56_MIN = -(1n << 55n);
const UINT32_MAX = (1n << 32n) - 1n;
const E24 = 10n ** 24n;
/** ln(2) × 1e18, rounded down; used only to place cases on expWad's range-reduction boundaries. */
const LN2_WAD = 693_147_180_559_945_309n;
/** |Δtick| of a 1% move, floor(ln(1.01) / ln(1.0001) × 1e18). */
const ONE_PCT_TICKS_WAD = 99_508_283_614_192_134_455n;
/** The same move as f64 computes it (Math.log(1.01) / Math.log(1.0001)), as math.rs's keep_factor_l100 test does. */
const ONE_PCT_TICKS_WAD_F64 = 99_508_283_614_203_199_488n;

// ---------------------------------------------------------------------------------------------------------------
// Documented error bounds for the exponential functions (relative bounds in units of 1e-24).
// ---------------------------------------------------------------------------------------------------------------

/** expWad(x) against exp(x / 1e18) × 1e18: at most 1 wei plus 1e-18 relative (Solady's rational approximation). */
const EXP_ABS_WEI = 1n;
const EXP_REL_E24 = 1_000_000n;
/** LN_1_0001_WAD truncation: 3.36e-15 relative to ln(1.0001), so the exponent y is off by at most 3.4e-15 · y. */
const LN_TRUNC_REL_E24_PER_UNIT = 3_400_000_000n; // 3.4e-15 · 1e24 per unit of the exponent
/** lnWad(x) against ln(x / 1e18) × 1e18: at most 1 wei plus 1e-18 relative (Solady's rational approximation). */
const LN_ABS_WEI = 1n;
const LN_REL_E24 = 1_000_000n;
/**
 * feedTickWad against lnExact(P) × 1e18 / LN_1_0001_WAD (wad), in 1e-18 tick: lnWad's error times
 * 1e18 / LN_1_0001_WAD (about 10,000.5), plus 1 for the truncating division. lnWad stays below 136e18, so its
 * 1 wei + 1e-18 relative is at most 137 wei, and 137 × 10,000.5 + 1 < 1.4e6.
 */
const FEED_TICK_ABS = 1_400_000n;

// ---------------------------------------------------------------------------------------------------------------
// Deterministic randomness: SplitMix64 on BigInt.
// ---------------------------------------------------------------------------------------------------------------

const MASK64 = (1n << 64n) - 1n;
let seed = 0x5a9177an;
function next64(): bigint {
  seed = (seed + 0x9e3779b97f4a7c15n) & MASK64;
  let z = seed;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return z ^ (z >> 31n);
}
function bits(n: number): bigint {
  let r = 0n;
  for (let i = 0; i < n; i += 64) r = (r << 64n) | next64();
  return n === 0 ? 0n : r & ((1n << BigInt(n)) - 1n);
}
/** Uniform in [lo, hi]. */
function between(lo: bigint, hi: bigint): bigint {
  const span = hi - lo + 1n;
  return lo + (bits(span.toString(2).length + 64) % span);
}
/** A random bit length in [0, maxBits], then a uniform value of exactly that length: spreads over magnitudes. */
function magnitude(maxBits: number): bigint {
  const b = Number(between(0n, BigInt(maxBits)));
  return b === 0 ? 0n : (1n << BigInt(b - 1)) | bits(b - 1);
}
function pick<T>(xs: readonly T[]): T {
  return xs[Number(between(0n, BigInt(xs.length - 1)))]!;
}
function flip(): boolean {
  return (next64() & 1n) === 1n;
}
const abs = (v: bigint) => (v < 0n ? -v : v);
const s = (v: bigint) => v.toString();

// ---------------------------------------------------------------------------------------------------------------
// Running a case: TypeScript result or the Solidity error it mirrors.
// ---------------------------------------------------------------------------------------------------------------

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };
function run<T>(f: () => T): Outcome<T> {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof M.MathRevert) return { ok: false, reason: e.reason };
    throw e;
  }
}

type Vector = Record<string, string | boolean>;
interface Fn {
  /** JSON rows for contracts/test/vectors/math.json. */
  rows: Vector[];
  /** Arguments for the Python reference, one list per row (some functions send two requests). */
  ref: Record<string, (string | boolean)[][]>;
  /** Checks the rows against the reference results; returns failures. */
  check: (ref: Record<string, unknown[]>) => string[];
  /** Largest observed errors, for the log. */
  stats?: () => string;
}

const failures: string[] = [];
const fns: Record<string, Fn> = {};

/** |got × 1e24 − refE24| <= absWei × 1e24 + refE24 × relE24 / 1e24 + 1 (the reference is floored). */
function within(got: bigint, refE24: bigint, absWei: bigint, relE24: bigint): boolean {
  return abs(got * E24 - refE24) <= absWei * E24 + (refE24 * relE24) / E24 + 1n;
}
/** Error in wei and relative error (as a float, for logs). */
function err(got: bigint, refE24: bigint): { wei: number; rel: number } {
  const d = abs(got * E24 - refE24);
  return { wei: Number(d) / 1e24, rel: refE24 === 0n ? 0 : Number((d * 10n ** 30n) / refE24) / 1e30 };
}

// ---------------------------------------------------------------------------------------------------------------
// expWad
// ---------------------------------------------------------------------------------------------------------------
{
  const xs: bigint[] = [
    0n, 1n, -1n, WAD, -WAD, 2n * WAD, -2n * WAD, WAD / 2n, -WAD / 2n, 10n * WAD, -10n * WAD,
    INT256_MIN, INT256_MAX, -EXP_ZERO_WAD - 1n, -EXP_ZERO_WAD, -EXP_ZERO_WAD + 1n, -EXP_ZERO_WAD + 2n,
    EXP_OVERFLOW_WAD - 2n, EXP_OVERFLOW_WAD - 1n, EXP_OVERFLOW_WAD, EXP_OVERFLOW_WAD + 1n,
    -44n * WAD, 44n * WAD, 135n * WAD,
    // math.rs exp_matches_f64 points, as -y × 1e18
    ...[0n, 1_000_000_000n, 100_000_000_000_000n, 10n ** 16n, 3n * 10n ** 17n, 69n * 10n ** 16n, 7n * 10n ** 17n,
      WAD, 25n * 10n ** 17n, 5n * WAD, 10n * WAD, 20n * WAD, 40n * WAD].map((y) => -y),
    // the exponent extremes virtualQuoteReserve reaches: MAX_TICK × ln(1.0001) / 2
    (MAX_TICK_WAD * LN_1_0001_WAD) / (2n * WAD),
    -(MAX_TICK_WAD * LN_1_0001_WAD) / (2n * WAD),
  ];
  // Range-reduction boundaries: k = round(x / ln 2) steps at x = (k + 1/2) ln 2. Every boundary in the keep domain
  // (x <= 0), every 4th up to the reserve domain's 44.4, every 16th beyond.
  for (let k = -60n; k < 195n; k++) {
    const b = ((2n * k + 1n) * LN2_WAD) / 2n;
    if (b <= -EXP_ZERO_WAD || b >= EXP_OVERFLOW_WAD) continue;
    if (b > 0n && (b > 45n * WAD ? k % 16n !== 0n : k % 4n !== 0n)) continue;
    xs.push(b - 1n, b, b + 1n);
  }
  for (let i = 0; i < 70; i++) xs.push(-between(0n, EXP_ZERO_WAD + WAD)); // keep domain
  for (let i = 0; i < 30; i++) xs.push(between(0n, 45n * WAD)); // reserve domain
  for (let i = 0; i < 15; i++) xs.push(between(45n * WAD, EXP_OVERFLOW_WAD - 1n));
  for (let i = 0; i < 15; i++) xs.push(-magnitude(40)); // tiny exponents
  for (let i = 0; i < 5; i++) xs.push(between(EXP_OVERFLOW_WAD, INT256_MAX));

  let maxWei = 0; // over results up to 1e18 (x <= 0, the keep domain)
  let maxRel = 0; // over results of 1e30 and more
  const rows: Vector[] = [];
  const out: Outcome<bigint>[] = [];
  for (const x of xs) {
    const o = run(() => M.expWad(x));
    out.push(o);
    rows.push({ x: s(x), r: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason });
  }
  const refArgs = xs.map((x) => [s(x < -60n * WAD ? -60n * WAD : x > EXP_OVERFLOW_WAD ? EXP_OVERFLOW_WAD : x)]);
  fns.expWad = {
    rows,
    ref: { expWad: refArgs },
    check: (ref) => {
      const f: string[] = [];
      xs.forEach((x, i) => {
        const o = out[i]!;
        const shouldRevert = x >= EXP_OVERFLOW_WAD;
        if (!o.ok) {
          if (!shouldRevert || o.reason !== "ExpOverflow") f.push(`expWad(${x}) reverted ${o.reason}`);
          return;
        }
        if (shouldRevert) return void f.push(`expWad(${x}) did not revert`);
        if (x <= -EXP_ZERO_WAD) {
          if (o.value !== 0n) f.push(`expWad(${x}) = ${o.value}, want 0`);
          return;
        }
        const r = BigInt(ref.expWad![i] as string);
        const e = err(o.value, r);
        if (x <= 0n) maxWei = Math.max(maxWei, e.wei);
        if (r >= 10n ** 30n * E24) maxRel = Math.max(maxRel, e.rel);
        if (!within(o.value, r, EXP_ABS_WEI, EXP_REL_E24)) f.push(`expWad(${x}) = ${o.value}, exact ${r}e-24`);
      });
      return f;
    },
    stats: () => `x <= 0: max error ${maxWei.toFixed(3)} wei; results >= 1e30: max relative ${maxRel.toExponential(2)}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// keepWad
// ---------------------------------------------------------------------------------------------------------------
{
  const cases: [bigint, bigint][] = [];
  const ls = [0n, 1n, 10n, 25n, 100n];
  const ds = [0n, 1n, WAD, ONE_PCT_TICKS_WAD, 50n * WAD, 500n * WAD, 4_879n * WAD, 10n ** 22n, 10n ** 24n,
    MAX_TICK_WAD, 2n * MAX_TICK_WAD, UINT256_MAX];
  for (const l of ls) for (const d of ds) cases.push([l, d]);
  cases.push([100n, ONE_PCT_TICKS_WAD_F64], [100n, 2n * ONE_PCT_TICKS_WAD], [50n, ONE_PCT_TICKS_WAD]);
  // Where the exponent reaches EXP_ZERO_WAD (keep becomes 0), per leverage.
  for (const l of [1n, 10n, 25n, 100n, 1000n]) {
    const d0 = (EXP_ZERO_WAD * WAD + l * LN_1_0001_WAD - 1n) / (l * LN_1_0001_WAD);
    for (const d of [d0 - 2n, d0 - 1n, d0, d0 + 1n]) cases.push([l, d]);
  }
  // Saturating products.
  cases.push([1n << 255n, 2n], [1n << 128n, 1n << 128n], [UINT256_MAX, UINT256_MAX], [UINT256_MAX, 1n]);
  for (let i = 0; i < 220; i++) {
    const l = pick([1n, 10n, 25n, 50n, 100n, between(1n, 1000n)]);
    cases.push([l, flip() ? magnitude(84) : between(0n, 5_000n * WAD)]);
  }

  const out = cases.map(([l, d]) => M.keepWad(l, d));
  let maxSpec = 0;
  let maxTrue = 0;
  fns.keepWad = {
    rows: cases.map(([l, d], i) => ({ leverage: s(l), dTickWad: s(d), keep: s(out[i]!) })),
    ref: {
      // Exponents far past expWad's zero threshold need no reference: the keep is 0 there by construction.
      keepWadSpec: cases.map(([l, d]) => [s(l), s(l * d > 10n ** 40n ? 0n : d)]),
      keepWadTrue: cases.map(([l, d]) => [s(l), s(l * d > 10n ** 40n ? 0n : d)]),
    },
    check: (ref) => {
      const f: string[] = [];
      cases.forEach(([l, d], i) => {
        const got = out[i]!;
        const y = (l * d * LN_1_0001_WAD) / WAD; // the exact (unsaturated) exponent
        if (y >= EXP_ZERO_WAD) {
          if (got !== 0n) f.push(`keepWad(${l}, ${d}) = ${got}, want 0`);
          return;
        }
        if (got > WAD) f.push(`keepWad(${l}, ${d}) = ${got} > 1e18`);
        const spec = BigInt(ref.keepWadSpec![i] as string);
        const exact = BigInt(ref.keepWadTrue![i] as string);
        maxSpec = Math.max(maxSpec, err(got, spec).wei);
        if (exact >= 10n ** 9n * E24) maxTrue = Math.max(maxTrue, err(got, exact).rel);
        if (!within(got, spec, EXP_ABS_WEI, EXP_REL_E24)) f.push(`keepWad(${l}, ${d}) = ${got}, spec ${spec}e-24`);
        const rel = EXP_REL_E24 + (LN_TRUNC_REL_E24_PER_UNIT * y) / WAD;
        if (!within(got, exact, EXP_ABS_WEI, rel)) f.push(`keepWad(${l}, ${d}) = ${got}, exact ${exact}e-24`);
      });
      return f;
    },
    stats: () => `vs spec exponent max ${maxSpec.toFixed(3)} wei; vs exact 1.0001^-LΔ (keeps >= 1e9) max relative ${maxTrue.toExponential(2)}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// lossPayment
// ---------------------------------------------------------------------------------------------------------------
{
  const cases: [bigint, bigint, bigint][] = [[1_000_000n, WAD, 0n], [1_000_000n, 0n, 0n], [1_000_000n, WAD / 4n, 0n]];
  const pots = [0n, 1n, 999n, 10n ** 9n, 10n ** 9n + 1n, WAD, 10n ** 27n];
  const keeps = [0n, 1n, WAD / 4n, WAD / 2n, 369_711_212_329_120_495n, WAD - 1n, WAD, WAD + 1n, UINT256_MAX];
  for (const p of pots) for (const k of keeps) for (const d of [0n, 10n ** 9n]) cases.push([p, k, d]);
  for (let i = 0; i < 130; i++) {
    const pot = flip() ? magnitude(90) : between(0n, 10n ** 27n);
    const keep = pick([between(0n, WAD), M.keepWad(pick([10n, 25n, 100n]), magnitude(70)), 0n]);
    const dust = pick([0n, 1n, 1_000n, 10n ** 9n, pot === 0n ? 0n : between(0n, pot), pot]);
    cases.push([pot, keep, dust]);
  }
  const out = cases.map(([p, k, d]) => M.lossPayment(p, k, d));
  fns.lossPayment = {
    rows: cases.map(([p, k, d], i) => ({ loserPot: s(p), keep: s(k), dust: s(d), payment: s(out[i]!) })),
    ref: { lossPayment: cases.map((c) => c.map(s)) },
    check: (ref) =>
      cases.flatMap((c, i) => (s(out[i]!) === ref.lossPayment![i] ? [] : [`lossPayment(${c}) = ${out[i]}, ref ${ref.lossPayment![i]}`])),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// NAV: sharesForMint, ethForRedeem, navWad
// ---------------------------------------------------------------------------------------------------------------

/** A virtual pair (V, A): V virtual shares backed by A = NAV0 · V virtual wei. */
function virtualPair(): [bigint, bigint] {
  const v = pick([1n, 1_000n, 10n ** 6n, 10n ** 9n, 10n ** 12n, WAD]);
  const a = pick([v, v * 1_000n, v / 1_000n, 0n, between(1n, 10n ** 12n)]);
  return [v, a];
}
const navPots = [0n, 1n, 10n ** 9n, WAD, 10n ** 27n];
const navSupplies = [0n, 1n, WAD, 10n ** 27n, 10n ** 60n];

function exactCheck(name: string, args: bigint[][], out: Outcome<bigint>[], refKey = name) {
  return (ref: Record<string, unknown[]>) =>
    args.flatMap((a, i) => {
      const o = out[i]!;
      const r = ref[refKey]![i] as string | null;
      if (!o.ok) return r === null ? [] : [`${name}(${a}) reverted ${o.reason}, ref ${r}`];
      return r === s(o.value) ? [] : [`${name}(${a}) = ${o.value}, ref ${r}`];
    });
}

{
  const cases: bigint[][] = [];
  for (const pot of navPots)
    for (const supply of navSupplies) {
      const [v, a] = virtualPair();
      cases.push([pick([0n, 1n, WAD, magnitude(90)]), pot, supply, v, a]);
    }
  for (let i = 0; i < 200; i++) {
    const [v, a] = virtualPair();
    cases.push([magnitude(90), magnitude(90), pick([magnitude(90), magnitude(200)]), v, a]);
  }
  cases.push([WAD, 0n, 0n, 1n, 0n], [WAD, 0n, WAD, 1_000n, 0n]); // pot + A = 0: FullMulDivFailed
  cases.push([1n << 255n, 1n, 1n << 200n, 1n, 0n]); // result overflows uint256: FullMulDivFailed
  cases.push([WAD, UINT256_MAX, WAD, 1n, 1n], [WAD, WAD, UINT256_MAX, 1n, 1n]); // checked add: Panic(0x11)
  const out = cases.map((c) => run(() => M.sharesForMint(c[0]!, c[1]!, c[2]!, c[3]!, c[4]!)));
  fns.sharesForMint = {
    rows: cases.map((c, i) => {
      const o = out[i]!;
      return { net: s(c[0]!), pot: s(c[1]!), supply: s(c[2]!), virtualShares: s(c[3]!), virtualAssets: s(c[4]!),
        shares: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
    }),
    ref: { sharesForMint: cases.map((c) => c.map(s)) },
    check: exactCheck("sharesForMint", cases, out),
  };
}

{
  const cases: bigint[][] = [];
  for (const pot of navPots)
    for (const supply of navSupplies) {
      const [v, a] = virtualPair();
      cases.push([pick([0n, 1n, supply, supply / 2n, magnitude(90)]), pot, supply, v, a]);
    }
  for (let i = 0; i < 200; i++) {
    const [v, a] = virtualPair();
    const supply = pick([magnitude(90), magnitude(200)]);
    cases.push([pick([supply, between(0n, supply)]), magnitude(90), supply, v, a]);
  }
  // A pot that has fallen below its virtual backing: redeeming everything returns more than the pot (by < A).
  cases.push([10n ** 21n, 10n ** 9n, 10n ** 21n, 10n ** 18n, 10n ** 18n]);
  cases.push([WAD, WAD, 0n, 0n, 1n]); // supply + V = 0: FullMulDivFailed
  cases.push([UINT256_MAX, UINT256_MAX - 1n, 1n, 0n, 0n]); // result overflows uint256: FullMulDivFailed
  cases.push([WAD, UINT256_MAX, WAD, 1n, 1n], [WAD, WAD, UINT256_MAX, 1n, 1n]); // checked add: Panic(0x11)
  const out = cases.map((c) => run(() => M.ethForRedeem(c[0]!, c[1]!, c[2]!, c[3]!, c[4]!)));
  fns.ethForRedeem = {
    rows: cases.map((c, i) => {
      const o = out[i]!;
      return { shares: s(c[0]!), pot: s(c[1]!), supply: s(c[2]!), virtualShares: s(c[3]!), virtualAssets: s(c[4]!),
        eth: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
    }),
    ref: { ethForRedeem: cases.map((c) => c.map(s)) },
    check: exactCheck("ethForRedeem", cases, out),
  };
}

{
  const cases: bigint[][] = [];
  for (const pot of navPots)
    for (const supply of navSupplies) {
      const [v, a] = virtualPair();
      cases.push([pot, supply, v, a]);
    }
  for (let i = 0; i < 120; i++) {
    const [v, a] = virtualPair();
    cases.push([magnitude(90), pick([magnitude(90), magnitude(200)]), v, a]);
  }
  cases.push([WAD, 0n, 0n, 1n]); // supply + V = 0: FullMulDivFailed
  cases.push([1n << 250n, 0n, 1n, 0n]); // result overflows uint256: FullMulDivFailed
  cases.push([UINT256_MAX, 1n, 1n, 1n]); // checked add: Panic(0x11)
  const out = cases.map((c) => run(() => M.navWad(c[0]!, c[1]!, c[2]!, c[3]!)));
  fns.navWad = {
    rows: cases.map((c, i) => {
      const o = out[i]!;
      return { pot: s(c[0]!), supply: s(c[1]!), virtualShares: s(c[2]!), virtualAssets: s(c[3]!),
        nav: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
    }),
    ref: { navWad: cases.map((c) => c.map(s)) },
    check: exactCheck("navWad", cases, out),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fees: feeOf, mintSplit, redeemSplit, capFill, executorBounty
// ---------------------------------------------------------------------------------------------------------------
{
  const amounts: bigint[] = [];
  for (let a = 0n; a <= 60n; a++) amounts.push(a);
  for (const k of [3n, 4n, 40n, 4_000n, 10n ** 15n]) amounts.push(25n * k - 1n, 25n * k, 25n * k + 1n);
  amounts.push(WAD, 10n ** 27n, UINT256_MAX, UINT256_MAX - 1n);
  for (let i = 0; i < 40; i++) amounts.push(magnitude(100));
  const out = amounts.map((a) => M.feeOf(a));
  fns.feeOf = {
    rows: amounts.map((a, i) => ({ amount: s(a), fee: s(out[i]!) })),
    ref: { feeOf: amounts.map((a) => [s(a)]) },
    check: (ref) => amounts.flatMap((a, i) => (ref.feeOf![i] === s(out[i]!) ? [] : [`feeOf(${a}) = ${out[i]}, ref ${ref.feeOf![i]}`])),
  };
}

const smallAmounts = [0n, 1n, 2n, 24n, 25n, 26n, 49n, 50n, 51n, 99n, 100n, 101n, 249n, 250n, 251n, 10n ** 15n, WAD, 10n ** 27n];
const splitKeys = ["fee", "net", "toOwn", "toOther", "burn", "bounty", "referrer"] as const;
function splitRow(o: Outcome<M.Split>): Vector {
  const row: Vector = {};
  for (const k of splitKeys) row[k] = o.ok ? s(o.value[k]) : "0";
  row.reverts = o.ok ? "" : o.reason;
  return row;
}
function splitCheck(name: string, args: (bigint | boolean)[][], out: Outcome<M.Split>[]) {
  return (ref: Record<string, unknown[]>) =>
    args.flatMap((a, i) => {
      const o = out[i]!;
      const r = ref[name]![i] as Record<string, string> | null;
      if (!o.ok) return r === null ? [] : [`${name}(${a}) reverted ${o.reason}, ref ${JSON.stringify(r)}`];
      if (r === null) return [`${name}(${a}) did not revert`];
      const bad = splitKeys.filter((k) => r[k] !== s(o.value[k]));
      const sum = o.value.toOwn + o.value.toOther + o.value.burn + o.value.bounty + o.value.referrer;
      if (sum !== o.value.fee) bad.push("fee");
      return bad.length === 0 ? [] : [`${name}(${a}): ${bad.join(",")} differ: ${JSON.stringify(r)}`];
    });
}

{
  const cases: [bigint, bigint, bigint, boolean, boolean][] = [];
  for (const fill of smallAmounts)
    for (const [ref, live] of [[false, true], [true, true], [false, false], [true, false]] as const) {
      const own = pick([0n, 1n, WAD, magnitude(90)]);
      const split = M.mintSplit(fill, own, 0n, ref, true);
      const ownAfter = own + split.net + split.toOwn + split.toOther;
      // the other pot just below, at, and above the minted side's post-mint pot
      for (const other of [ownAfter - 1n, ownAfter, ownAfter + 1n, 0n, 10n ** 27n]) if (other >= 0n) cases.push([fill, own, other, ref, live]);
    }
  for (let i = 0; i < 150; i++) {
    const fill = pick([magnitude(90), between(0n, 10n ** 27n), between(0n, 1_000n)]);
    cases.push([fill, magnitude(90), magnitude(90), flip(), pick([true, true, true, false])]);
  }
  cases.push([100n, UINT256_MAX, 0n, false, true]); // the post-mint pot overflows: Panic(0x11)
  const out = cases.map((c) => run(() => M.mintSplit(...c)));
  fns.mintSplit = {
    rows: cases.map(([fill, own, other, ref, live], i) => ({
      fill: s(fill), ownPot: s(own), otherPot: s(other), hasReferrer: ref, otherLive: live, ...splitRow(out[i]!),
    })),
    ref: { mintSplit: cases.map(([f, o, t, r, l]) => [s(f), s(o), s(t), r, l]) },
    check: splitCheck("mintSplit", cases, out),
  };
}

{
  const cases: [bigint, bigint, bigint, boolean][] = [];
  for (const payout of smallAmounts)
    for (const live of [true, false]) {
      const fee = M.feeOf(payout);
      const mech = fee - (fee * 3_000n) / 10_000n - (fee * 1_000n) / 10_000n;
      const minPot = payout - mech; // the smallest pot that covers the redemption
      for (const own of [minPot, minPot + 1n, minPot + WAD, pick([10n ** 27n, magnitude(90) + minPot])]) {
        const ownAfter = own + mech - payout;
        for (const other of [ownAfter === 0n ? 0n : ownAfter - 1n, ownAfter, ownAfter + 1n]) cases.push([payout, own, other, live]);
      }
      if (minPot > 0n) cases.push([payout, minPot - 1n, 0n, live]); // pot cannot cover payout - mech: Panic(0x11)
    }
  for (let i = 0; i < 120; i++) {
    const own = pick([magnitude(90), between(0n, 10n ** 27n)]);
    cases.push([between(0n, own), own, magnitude(90), pick([true, true, true, false])]);
  }
  cases.push([1n, UINT256_MAX, 0n, true]); // ownPot + mech overflows: Panic(0x11)
  const out = cases.map((c) => run(() => M.redeemSplit(...c)));
  fns.redeemSplit = {
    rows: cases.map(([payout, own, other, live], i) => ({
      payout: s(payout), ownPot: s(own), otherPot: s(other), otherLive: live, ...splitRow(out[i]!),
    })),
    ref: { redeemSplit: cases.map(([p, o, t, l]) => [s(p), s(o), s(t), l]) },
    check: splitCheck("redeemSplit", cases, out),
  };
}

{
  const cases: [bigint, bigint][] = [];
  const grosses = [0n, 1n, 2n, 25n, 26n, 100n, 101n, 10n ** 15n, WAD, 10n ** 27n, UINT256_MAX];
  for (const g of grosses) {
    const net = g - M.feeOf(g);
    const hs = [0n, 1n, net === 0n ? 0n : net - 1n, net, net + 1n, g, UINT256_MAX, between(0n, net)];
    for (const h of hs) cases.push([g, h]);
  }
  for (let i = 0; i < 200; i++) {
    const g = pick([magnitude(90), between(0n, 10n ** 27n), between(0n, 10_000n)]);
    const net = g - M.feeOf(g);
    cases.push([g, pick([0n, between(0n, net), net, magnitude(90), UINT256_MAX])]); // full, partial, exact, any, empty
  }
  const out = cases.map(([g, h]) => M.capFill(g, h));
  fns.capFill = {
    rows: cases.map(([g, h], i) => ({ gross: s(g), headroom: s(h), fill: s(out[i]!.fill), refund: s(out[i]!.refund) })),
    ref: { capFill: cases.map((c) => c.map(s)) },
    check: (ref) =>
      cases.flatMap(([g, h], i) => {
        const r = ref.capFill![i] as { fill: string; refund: string };
        const o = out[i]!;
        return r.fill === s(o.fill) && r.refund === s(o.refund) ? [] : [`capFill(${g}, ${h}) = ${o.fill}/${o.refund}, ref ${JSON.stringify(r)}`];
      }),
  };
}

{
  const cases: [bigint, bigint][] = [];
  for (const fixed of [0n, 1n, 10n ** 14n, 10n ** 15n, 10n ** 16n])
    for (const share of [0n, 1n, 10n ** 14n, 10n ** 15n - 1n, 10n ** 15n, 10n ** 15n + 1n, 10n ** 17n]) cases.push([fixed, share]);
  for (let i = 0; i < 40; i++) cases.push([magnitude(64), M.mintSplit(magnitude(80), 0n, 0n, flip(), false).bounty]);
  const out = cases.map(([f, b]) => M.executorBounty(f, b));
  fns.executorBounty = {
    rows: cases.map(([f, b], i) => ({ fixedBounty: s(f), bountyShare: s(b), bounty: s(out[i]!) })),
    ref: { executorBounty: cases.map((c) => c.map(s)) },
    check: (ref) => cases.flatMap((c, i) => (ref.executorBounty![i] === s(out[i]!) ? [] : [`executorBounty(${c}) = ${out[i]}`])),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// TWAP and depth: twapWad, harmonicLiquidity, virtualQuoteReserve
// ---------------------------------------------------------------------------------------------------------------
{
  const wrap56 = (v: bigint) => BigInt.asIntN(56, v);
  const wrap32 = (v: bigint) => BigInt.asUintN(32, v);
  const cases: [bigint, bigint, bigint, bigint][] = [];
  const dts = [1n, 2n, 3n, 7n, 59n, 60n, 61n, 3_600n, 86_400n, UINT32_MAX];
  const ticks = [0n, 1n, -1n, 887_272n, -887_272n, 200n, -200n];
  for (const dt of dts)
    for (const tick of ticks) {
      const rem = dt === 1n ? 0n : between(-(dt - 1n), dt - 1n);
      const delta = tick * dt + rem;
      if (delta > INT56_MAX || delta < INT56_MIN) continue;
      const start = between(-(10n ** 12n), 10n ** 12n);
      const t0 = between(1_700_000_000n, 1_800_000_000n);
      cases.push([start, wrap56(start + delta), t0, wrap32(t0 + dt)]);
    }
  for (let i = 0; i < 150; i++) {
    const dt = pick([between(1n, 120n), between(1n, 86_400n), between(1n, UINT32_MAX)]);
    const delta = between(-887_272n * dt, 887_272n * dt);
    if (delta > INT56_MAX || delta < INT56_MIN) continue;
    const start = pick([between(INT56_MIN, INT56_MAX), between(-(10n ** 12n), 10n ** 12n)]);
    const t0 = between(0n, UINT32_MAX);
    cases.push([start, wrap56(start + delta), t0, wrap32(t0 + dt)]);
  }
  // Wrapping: cumulatives across int56's ends, timestamps across 2^32.
  cases.push([INT56_MAX - 100n, wrap56(INT56_MAX - 100n + 6_000n), 1_000n, 1_060n]);
  cases.push([INT56_MIN + 100n, wrap56(INT56_MIN + 100n - 6_001n), 1_000n, 1_060n]);
  cases.push([0n, 6_000n, UINT32_MAX - 29n, 30n]);
  cases.push([5n, -7n, UINT32_MAX, 59n]);
  cases.push([INT56_MAX, INT56_MIN, 0n, 1n], [INT56_MIN, INT56_MAX, 0n, 1n]); // a delta of +1 and -1 through the wrap
  cases.push([0n, INT56_MAX, 0n, 1n], [0n, INT56_MIN, 0n, 1n]);
  cases.push([123n, 456n, 7n, 7n], [0n, 0n, UINT32_MAX, UINT32_MAX]); // empty window: EmptyWindow
  const out = cases.map((c) => run(() => M.twapWad(...c)));
  fns.twapWad = {
    rows: cases.map(([a, b, c, d], i) => {
      const o = out[i]!;
      return { startTickCumulative: s(a), endTickCumulative: s(b), startTs: s(c), endTs: s(d),
        twap: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
    }),
    ref: { twapWad: cases.map((c) => c.map(s)) },
    check: exactCheck("twapWad", cases, out),
  };
}

{
  const cases: [bigint, bigint][] = [];
  for (const dt of [0n, 1n, 5n, 60n, 3_600n, UINT32_MAX])
    for (const l of [1n, 10n ** 6n, WAD, 10n ** 24n, 1n << 100n, UINT128_MAX]) {
      const perSecond = (1n << 128n) / l; // what Uniswap V3 adds per second at liquidity l
      cases.push([dt, perSecond * dt], [dt, ((dt << 128n) / l) & UINT160_MAX]);
    }
  cases.push([60n, 0n], [0n, 0n], [60n, 1n], [UINT32_MAX, 1n], [60n, UINT160_MAX], [1n, UINT160_MAX], [60n, 60n], [60n, 59n]);
  for (let i = 0; i < 150; i++) {
    const dt = pick([60n, between(1n, 3_600n), between(0n, UINT32_MAX)]);
    const l = pick([magnitude(128), between(1n, 10n ** 24n)]) || 1n;
    cases.push([dt, pick([(((dt << 128n) / l) & UINT160_MAX), magnitude(160)])]);
  }
  const out = cases.map(([dt, d]) => M.harmonicLiquidity(dt, d));
  fns.harmonicLiquidity = {
    rows: cases.map(([dt, d], i) => ({ dt: s(dt), dSecondsPerLiquidityX128: s(d), liquidity: s(out[i]!) })),
    ref: { harmonicLiquidity: cases.map((c) => c.map(s)) },
    check: (ref) =>
      cases.flatMap((c, i) => (ref.harmonicLiquidity![i] === s(out[i]!) ? [] : [`harmonicLiquidity(${c}) = ${out[i]}, ref ${ref.harmonicLiquidity![i]}`])),
  };
}

{
  const cases: [bigint, bigint, boolean][] = [];
  const ls = [0n, 1n, 10n ** 6n, 10n ** 12n, WAD, 10n ** 24n, UINT128_MAX];
  const ts = [0n, 1n, -1n, WAD, -WAD, WAD / 2n, 200n * WAD, -200n * WAD, 276_324n * WAD, -276_324n * WAD,
    MAX_TICK_WAD, -MAX_TICK_WAD, MAX_TICK_WAD - 1n, -MAX_TICK_WAD + 1n, MAX_TICK_WAD - WAD / 2n];
  for (const t of ts) for (const q of [true, false]) cases.push([pick(ls), t, q]);
  for (const l of ls) for (const q of [true, false]) cases.push([l, between(-MAX_TICK_WAD, MAX_TICK_WAD), q]);
  for (let i = 0; i < 200; i++) {
    const t = pick([between(-MAX_TICK_WAD, MAX_TICK_WAD), between(-300_000n * WAD, 300_000n * WAD), between(-1_000n * WAD, 1_000n * WAD)]);
    cases.push([pick([magnitude(128), between(0n, 10n ** 24n)]), t, flip()]);
  }
  for (const t of [MAX_TICK_WAD + 1n, -MAX_TICK_WAD - 1n, INT256_MAX, INT256_MIN]) cases.push([WAD, t, flip()]); // TickOutOfRange
  const out = cases.map((c) => run(() => M.virtualQuoteReserve(...c)));
  let maxRel = 0;
  let maxWei = 0;
  fns.virtualQuoteReserve = {
    rows: cases.map(([l, t, q], i) => {
      const o = out[i]!;
      return { liquidity: s(l), twapTickWad: s(t), quoteIsToken1: q, reserve: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
    }),
    ref: { virtualQuoteReserve: cases.map(([l, t, q]) => [s(l), s(t), q]) },
    check: (ref) => {
      const f: string[] = [];
      cases.forEach(([l, t, q], i) => {
        const o = out[i]!;
        const r = ref.virtualQuoteReserve![i] as string | null;
        if (!o.ok) return void (r === null ? null : f.push(`virtualQuoteReserve(${l}, ${t}, ${q}) reverted ${o.reason}`));
        if (r === null) return void f.push(`virtualQuoteReserve(${l}, ${t}, ${q}) did not revert`);
        const exact = BigInt(r);
        const m = (abs(t) * LN_1_0001_WAD) / (2n * WAD); // the exponent magnitude, wad
        const rel = 3_000_000n + (LN_TRUNC_REL_E24_PER_UNIT * m) / WAD;
        const e = err(o.value, exact);
        maxWei = Math.max(maxWei, e.wei);
        if (exact >= 10n ** 20n * E24) maxRel = Math.max(maxRel, e.rel);
        if (!within(o.value, exact, 1n, rel)) f.push(`virtualQuoteReserve(${l}, ${t}, ${q}) = ${o.value}, exact ${exact}e-24`);
      });
      return f;
    },
    stats: () => `max relative (reserves >= 1e20) ${maxRel.toExponential(2)}; max ${maxWei.toExponential(2)} wei`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// FeedMath: lnWad, feedTickWad, isStep, maturityTime
// ---------------------------------------------------------------------------------------------------------------
{
  const xs: bigint[] = [0n, -1n, -WAD, INT256_MIN, 1n, 2n, 3n, 10n, 1_000n, 10n ** 9n, WAD - 1n, WAD, WAD + 1n,
    2n * WAD, 10n * WAD, 10n ** 27n, 10n ** 36n, 10n ** 54n, INT256_MAX - 1n, INT256_MAX];
  // Every power of two (the range reduction's boundaries), with neighbours on every fifth.
  for (let b = 0n; b < 255n; b++) {
    const p = 1n << b;
    xs.push(p);
    if (b % 5n === 0n && b > 0n) xs.push(p - 1n, p + 1n);
  }
  // Chainlink answers as FeedMath scales them: answer · 10^(18 - decimals).
  for (const a of [99_972_236n, 1_112_902_583n, 10_117_856_948n, 38_254_105_000n, 228_561_670_000n, 3_884_600_000_000_000_000n]) {
    xs.push(a * 10n ** 10n);
  }
  for (let i = 0; i < 120; i++) xs.push(magnitude(255) || 1n);
  for (let i = 0; i < 60; i++) xs.push(between(WAD / 10n, 10n * WAD));
  for (let i = 0; i < 20; i++) xs.push(between(10n ** 25n, 10n ** 32n)); // 8-decimal prices from 0.0001 to 1e6
  for (let i = 0; i < 5; i++) xs.push(-magnitude(255) - 1n);

  let maxWei = 0;
  let maxRel = 0;
  const out = xs.map((x) => run(() => M.lnWad(x)));
  fns.lnWad = {
    rows: xs.map((x, i) => {
      const o = out[i]!;
      return { x: s(x), r: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
    }),
    ref: { lnWad: xs.map((x) => [s(x)]) },
    check: (ref) => {
      const f: string[] = [];
      xs.forEach((x, i) => {
        const o = out[i]!;
        const r = ref.lnWad![i] as string | null;
        if (!o.ok) return void (r === null && o.reason === "LnWadUndefined" ? null : f.push(`lnWad(${x}) reverted ${o.reason}`));
        if (r === null) return void f.push(`lnWad(${x}) did not revert`);
        const exact = BigInt(r);
        const e = err(abs(o.value), abs(exact));
        const d = abs(o.value * E24 - exact);
        maxWei = Math.max(maxWei, Number(d) / 1e24);
        if (abs(exact) >= WAD * E24) maxRel = Math.max(maxRel, e.rel);
        // At most 1 wei plus 1e-18 relative (Solady's rational approximation, floored).
        if (d > LN_ABS_WEI * E24 + (abs(exact) * LN_REL_E24) / E24 + 1n) f.push(`lnWad(${x}) = ${o.value}, exact ${exact}e-24`);
      });
      // Monotonic, as Solady documents: sorted inputs give non-decreasing results.
      const ok = xs.map((x, i) => [x, out[i]!] as const).filter(([, o]) => o.ok).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (let i = 1; i < ok.length; i++) {
        const [xa, oa] = ok[i - 1]!;
        const [xb, ob] = ok[i]!;
        if (oa.ok && ob.ok && xa < xb && oa.value > ob.value) f.push(`lnWad not monotonic at ${xa} → ${xb}`);
      }
      return f;
    },
    stats: () => `max error ${maxWei.toFixed(3)} wei; |r| >= 1e18: max relative ${maxRel.toExponential(2)}`,
  };
}

{
  const cases: [bigint, bigint][] = [];
  // Real answers (8 decimals): USDC p1 r42, LINK r4473, SGOV r70, TSLA r120, ETH, the TSLA 1e8 bug (r37), ETH r1.
  const answers = [99_972_236n, 1_112_902_583n, 10_117_856_948n, 38_254_105_000n, 228_561_670_000n,
    3_884_600_000_000_000_000n, 160_081_000_000n];
  for (const a of answers) for (const d of [8n, 0n, 18n]) cases.push([a, d]);
  // Bounds on the answer and the decimals.
  const bound = M.ANSWER_BOUND;
  for (const a of [0n, -1n, INT256_MIN, 1n, 2n, bound - 1n, bound, bound + 1n, INT256_MAX]) for (const d of [0n, 8n, 18n]) cases.push([a, d]);
  for (const d of [19n, 20n, 77n, 255n, 256n, UINT256_MAX]) cases.push([100_000_000n, d]);
  for (let d = 0n; d <= 18n; d++) cases.push([1n, d], [10n ** d, d], [between(1n, 10n ** 12n), d]);
  // The tick bound: the largest valid answer at 18 decimals, by bisection on the TypeScript result, and neighbours.
  let lo = 1n;
  let hi = bound - 1n;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (M.feedTickWad(mid, 18n).ok) lo = mid;
    else hi = mid - 1n;
  }
  const edge = lo;
  for (const a of [edge - 1_000n, edge - 1n, edge, edge + 1n, edge + 1_000n]) cases.push([a, 18n]);
  for (let i = 0; i < 150; i++) {
    const d = pick([8n, 8n, 6n, 18n, between(0n, 18n), between(19n, 40n)]);
    cases.push([pick([magnitude(191), between(1n, 10n ** 14n), magnitude(64)]) || 1n, d]);
  }
  // Real answers (18 decimals), appended last so every seeded case above is unchanged: the five exchange-rate feeds
  // on 2026-11-04 (wstETH/stETH, syrupUSDC/USDC, syrupUSDT/USDT, syrupUSDG/USDG, weETH/eETH) and a 0.05% step.
  for (const a of [1_248_342_765_338_037_509n, 1_191_292_387_698_243_689n, 1_151_096_043_016_928_026n,
    1_017_540_986_177_037_720n, 1_107_242_862_044_553_851n, 1_248_967_000_000_000_000n]) {
    cases.push([a, 18n]);
  }
  const out = cases.map(([a, d]) => M.feedTickWad(a, d));
  let maxSpec = 0;
  let maxTrueRel = 0;
  fns.feedTickWad = {
    rows: cases.map(([a, d], i) => ({ answer: s(a), decimals: s(d), ok: out[i]!.ok, tick: s(out[i]!.tick) })),
    ref: { feedTickWad: cases.map((c) => c.map(s)) },
    check: (ref) => {
      const f: string[] = [];
      cases.forEach(([a, d], i) => {
        const o = out[i]!;
        const r = ref.feedTickWad![i] as { ok: boolean; spec?: string; true?: string };
        const valid = a > 0n && a < bound && d <= 18n;
        if (!valid) {
          if (o.ok || o.tick !== 0n || r.ok) f.push(`feedTickWad(${a}, ${d}) accepted a bad input`);
          return;
        }
        const spec = BigInt(r.spec!);
        const exact = BigInt(r.true!);
        const dSpec = abs(o.tick * E24 - spec);
        maxSpec = Math.max(maxSpec, Number(dSpec) / 1e24);
        if (abs(exact) >= WAD * E24) maxTrueRel = Math.max(maxTrueRel, err(abs(o.tick), abs(exact)).rel);
        if (dSpec > FEED_TICK_ABS * E24) f.push(`feedTickWad(${a}, ${d}) = ${o.tick}, spec ${spec}e-24`);
        // Against the exact ln(1.0001): the constant's 3.36e-15 truncation on top.
        if (abs(o.tick * E24 - exact) > FEED_TICK_ABS * E24 + (abs(exact) * LN_TRUNC_REL_E24_PER_UNIT) / E24) {
          f.push(`feedTickWad(${a}, ${d}) = ${o.tick}, true ${exact}e-24`);
        }
        // The flag is the result's own range test, and agrees with the reference away from the bound.
        if (o.ok !== (o.tick <= MAX_TICK_WAD && o.tick >= -MAX_TICK_WAD)) f.push(`feedTickWad(${a}, ${d}) flag`);
        const margin = abs(abs(spec) - MAX_TICK_WAD * E24);
        if (margin > 2n * FEED_TICK_ABS * E24 && o.ok !== r.ok) f.push(`feedTickWad(${a}, ${d}) ok=${o.ok}, ref ${r.ok}`);
      });
      return f;
    },
    stats: () => `vs spec (exact ln) max ${maxSpec.toFixed(1)} wei-tick; vs exact ln/ln(1.0001) max relative ${maxTrueRel.toExponential(2)}`,
  };
}

{
  const m = M.MAX_STEP_TICK_WAD;
  const dus: bigint[] = [0n, 1n, -1n, m - 1n, m, m + 1n, -m + 1n, -m, -m - 1n, 1_999n * WAD, -1_999n * WAD,
    2_231n * WAD, -2_231n * WAD, 1_823_306_727_198_672_895_318n, -1_823_306_727_198_672_895_318n, // 6:5
    2_231_547_083_058_318_038_847n, -2_231_547_083_058_318_038_847n, // 5:4
    1_142_268_550_520_478_318_852n, -1_142_268_550_520_478_318_852n, // the 12.1% record round
    184_216_017_626_397_632_835_482n, -184_216_017_626_397_632_835_482n, // a 1e8 step (the equity launch bug)
    2n * MAX_TICK_WAD, -2n * MAX_TICK_WAD, INT256_MAX, INT256_MIN, INT256_MIN + 1n];
  for (let i = 0; i < 60; i++) dus.push(between(-3_000n * WAD, 3_000n * WAD));
  for (let i = 0; i < 20; i++) dus.push(flip() ? magnitude(254) : -magnitude(254));
  const out = dus.map((du) => M.isStep(du));
  fns.isStep = {
    rows: dus.map((du, i) => ({ du: s(du), step: out[i]! })),
    ref: { isStep: dus.map((du) => [s(du)]) },
    check: (ref) => dus.flatMap((du, i) => (ref.isStep![i] === out[i] ? [] : [`isStep(${du}) = ${out[i]}`])),
  };
}

{
  const cases: [M.FeedClass, bigint, bigint][] = [];
  const t = 1_793_307_044n; // LINK r4473's observation time
  for (const cls of [M.FeedClass.Crypto, M.FeedClass.Equity24x5]) {
    for (const gap of [0n, 1n, 59n, 60n, 61n, 3_600n, M.MAX_SILENCE - 1n, M.MAX_SILENCE, M.MAX_SILENCE + 1n, 86_400n, 187_129n, 288_000n]) {
      cases.push([cls, t + gap, t]);
    }
    // obs at or before lastObs (FeedReading consumes those as Older first), obs below FEED_LAG, and the extremes.
    cases.push([cls, t - 1n, t], [cls, 0n, 0n], [cls, 59n, 0n], [cls, 60n, 0n], [cls, 61n, 0n], [cls, 100_000n, 0n]);
    cases.push([cls, UINT256_MAX, 0n], [cls, UINT256_MAX, UINT256_MAX], [cls, 0n, UINT256_MAX], [cls, UINT256_MAX, UINT256_MAX - M.MAX_SILENCE - 1n]);
  }
  for (let i = 0; i < 60; i++) {
    const last = between(0n, 1n << 40n);
    cases.push([pick([M.FeedClass.Crypto, M.FeedClass.Equity24x5]), last + pick([between(0n, 90_000n), between(0n, 300_000n)]), last]);
  }
  const out = cases.map(([c, o, l]) => M.maturityTime(c, o, l));
  fns.maturityTime = {
    rows: cases.map(([c, o, l], i) => ({ feedClass: s(BigInt(c)), obs: s(o), lastObs: s(l), time: s(out[i]!) })),
    ref: { maturityTime: cases.map(([c, o, l]) => [s(BigInt(c)), s(o), s(l)]) },
    check: (ref) =>
      cases.flatMap((c, i) => (ref.maturityTime![i] === s(out[i]!) ? [] : [`maturityTime(${c}) = ${out[i]}, ref ${ref.maturityTime![i]}`])),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// SettleMath and MarketArgs (P1.2). Generated after every kernel block, so the seeded stream above is unchanged.
// Cases stay inside the Market's domain (pots >= dust and below 2^96, supplies at most MAX_SUPPLY = 2^127 since fix
// round 4, V >= 1, A >= 2, minLiveSupply >= V, redeemed shares <= supply), where neither function reverts. The
// supplies keep their round-3 draws, shifted into the epoch domain, so the stream below is unchanged.
// ---------------------------------------------------------------------------------------------------------------

const P96 = 1n << 96n;
const consts = (): K.Consts => {
  const virtualShares = pick([1_000_000_000n, between(1n, 10n ** 12n), between(1n, P96 - 1n)]);
  return {
    virtualShares,
    virtualAssets: pick([1_000_000_000n, between(2n, 10n ** 12n), between(2n, P96 - 1n)]),
    dust: pick([1_000_000_000n, between(1n, 10n ** 12n), between(1n, P96 - 1n)]),
    minLiveSupply: virtualShares + pick([999_000_000_000n, between(0n, 10n ** 15n), between(0n, P96 - 1n - virtualShares)]),
  };
};
const P12: K.Consts = { virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, dust: 10n ** 9n, minLiveSupply: 10n ** 12n };
const potOf = (k: K.Consts) => pick([k.dust, k.dust + between(0n, 10n ** 18n), between(k.dust, P96 - 1n)]);
const MAX_SUPPLY = K.MAX_SUPPLY;
const supplyOf = (k: K.Consts) =>
  pick([0n, k.minLiveSupply - 1n, k.minLiveSupply, between(0n, 10n ** 24n), between(0n, UINT160_MAX) >> 33n, MAX_SUPPLY]);
const bookOf = (k: K.Consts): K.Book => ({
  ownPot: potOf(k),
  otherPot: potOf(k),
  ownSupply: supplyOf(k),
  otherSupply: supplyOf(k),
});
const settleSplitRow = (f: M.Split) => ({
  fee: s(f.fee),
  net: s(f.net),
  toOwn: s(f.toOwn),
  toOther: s(f.toOther),
  burn: s(f.burn),
  bounty: s(f.bounty),
  referrer: s(f.referrer),
});
const bookRow = (b: K.Book, k: K.Consts) => ({
  ownPot: s(b.ownPot),
  otherPot: s(b.otherPot),
  ownSupply: s(b.ownSupply),
  otherSupply: s(b.otherSupply),
  virtualShares: s(k.virtualShares),
  virtualAssets: s(k.virtualAssets),
  dust: s(k.dust),
  minLiveSupply: s(k.minLiveSupply),
});
const bookArgs = (b: K.Book, k: K.Consts) =>
  [b.ownPot, b.otherPot, b.ownSupply, b.otherSupply, k.virtualShares, k.virtualAssets, k.dust, k.minLiveSupply].map(s);

{
  const cases: [bigint, K.Book, boolean, K.Consts][] = [];
  const empty: K.Book = { ownPot: P12.dust, otherPot: P12.dust, ownSupply: 0n, otherSupply: 0n };
  for (const g of [1n, 25n, 26n, 10n ** 14n, 10n ** 15n, 10n ** 18n]) cases.push([g, empty, false, P12], [g, empty, true, P12]);
  // live sides in both orders of size; a dead side with a large pot (BelowLive); a near-full supply (a roll, fix
  // round 4: it was SupplyCap)
  const live: K.Book = { ownPot: 3n * 10n ** 18n, otherPot: 10n ** 17n, ownSupply: 10n ** 21n, otherSupply: 10n ** 20n };
  for (const g of [10n ** 15n, 10n ** 18n, 50n * 10n ** 18n]) {
    cases.push([g, live, false, P12], [g, { ...live, ownPot: live.otherPot, otherPot: live.ownPot }, true, P12]);
  }
  cases.push([10n ** 15n, { ownPot: 10n ** 20n, otherPot: P12.dust, ownSupply: 5n * 10n ** 11n, otherSupply: 0n }, false, P12]);
  cases.push([
    10n ** 20n,
    { ownPot: P12.dust, otherPot: P12.dust, ownSupply: MAX_SUPPLY - 10n, otherSupply: 10n ** 12n },
    false,
    P12,
  ]);
  for (let i = 0; i < 250; i++) {
    const k = flip() ? P12 : consts();
    cases.push([pick([between(1n, 10n ** 16n), between(1n, P96 - 1n), 10n ** 15n]), bookOf(k), flip(), k]);
  }
  // Fix round 3 (re-review quality Low): a revival landing exactly on minLiveSupply fills (live is supply >=
  // minLiveSupply), one share short refunds BelowLive. From an empty side and from a dead side holding shares; the
  // other side is dead, so minLiveSupply cannot change the split. Appended without the seeded stream.
  const dead: K.Book = { ownPot: 10n ** 16n, otherPot: P12.dust, ownSupply: 5n * 10n ** 11n, otherSupply: 0n };
  const tiny: K.Consts = { virtualShares: 1n, virtualAssets: 1n, dust: 1n, minLiveSupply: 96n };
  const zero: K.Book = { ownPot: 0n, otherPot: 0n, ownSupply: 0n, otherSupply: 0n };
  for (const [g, b, k] of [
    [10n ** 15n, empty, P12],
    [10n ** 15n, dead, P12],
    [100n, zero, tiny],
  ] as [bigint, K.Book, K.Consts][]) {
    const landed = b.ownSupply + K.settleMint(g, b, false, { ...k, minLiveSupply: UINT160_MAX }).shares;
    for (const d of [0n, 1n]) cases.push([g, b, false, { ...k, minLiveSupply: landed + d }]);
  }
  const out = cases.map(([g, b, r, k]) => K.settleMint(g, b, r, k));
  const got = (o: K.SettledMint) => ({
    outcome: s(BigInt(o.outcome)),
    ...settleSplitRow(o.split),
    shares: s(o.shares),
    navE36: s(o.navE36),
    revives: o.revives,
    rolls: o.rolls,
    rolledSupply: s(o.rolledSupply),
  });
  fns.settleMint = {
    rows: cases.map(([g, b, r, k], i) => ({ gross: s(g), ...bookRow(b, k), referred: r, ...got(out[i]!) })),
    ref: { settleMint: cases.map(([g, b, r, k]) => [s(g), ...bookArgs(b, k), r]) },
    check: (ref) =>
      cases.flatMap((_, i) => {
        const want = ref.settleMint![i] as Record<string, string | boolean> | null;
        const g = got(out[i]!);
        return want !== null && JSON.stringify(want) === JSON.stringify(g)
          ? []
          : [`settleMint #${i} = ${JSON.stringify(g)}, ref ${JSON.stringify(want)}`];
      }),
  };
}

{
  const cases: [bigint, K.Book, boolean, K.Consts][] = [];
  const live: K.Book = { ownPot: 2n * 10n ** 18n, otherPot: 5n * 10n ** 17n, ownSupply: 10n ** 21n, otherSupply: 10n ** 20n };
  for (const frozen of [false, true]) {
    for (const sh of [1n, 10n ** 15n, 10n ** 21n - 5n * 10n ** 11n, 10n ** 21n - 10n ** 12n, 10n ** 21n]) {
      cases.push([sh, live, frozen, P12], [sh, { ...live, otherSupply: 10n }, frozen, P12]);
    }
    // a crushed side: the DUST cap binds on the last holder
    cases.push([
      10n ** 21n,
      { ownPot: P12.dust + 10n, otherPot: 10n ** 19n, ownSupply: 10n ** 21n, otherSupply: 10n ** 20n },
      frozen,
      P12,
    ]);
  }
  for (let i = 0; i < 250; i++) {
    const k = flip() ? P12 : consts();
    const b = bookOf(k);
    if (b.ownSupply === 0n) b.ownSupply = pick([1n, k.minLiveSupply, (between(1n, UINT160_MAX) >> 33n) + 1n]);
    const leaveDead = b.ownSupply > k.minLiveSupply ? b.ownSupply - k.minLiveSupply + 1n : b.ownSupply;
    const sh = pick([b.ownSupply, between(1n, b.ownSupply), leaveDead]);
    cases.push([sh, b, flip(), k]);
  }
  const out = cases.map(([sh, b, f, k]) => K.settleRedeem(sh, b, f, k));
  const got = (o: K.SettledRedeem) => ({
    gross: s(o.gross),
    ...settleSplitRow(o.split),
    mechToBurn: s(o.mechToBurn),
    swept: s(o.swept),
    navE36: s(o.navE36),
    liveBefore: o.liveBefore,
    liveAfter: o.liveAfter,
  });
  fns.settleRedeem = {
    rows: cases.map(([sh, b, f, k], i) => ({ shares: s(sh), ...bookRow(b, k), frozen: f, ...got(out[i]!) })),
    ref: { settleRedeem: cases.map(([sh, b, f, k]) => [s(sh), ...bookArgs(b, k), f]) },
    check: (ref) =>
      cases.flatMap((_, i) => {
        const want = ref.settleRedeem![i] as Record<string, string | boolean> | null;
        const g = got(out[i]!);
        return want !== null && JSON.stringify(want) === JSON.stringify(g)
          ? []
          : [`settleRedeem #${i} = ${JSON.stringify(g)}, ref ${JSON.stringify(want)}`];
      }),
  };
}

{
  const addr = () => `0x${bits(160).toString(16).padStart(40, "0")}` as K.Hex;
  const zero = `0x${"0".repeat(40)}` as K.Hex;
  const cases: [K.MarketConfig, bigint][] = [];
  for (let i = 0; i < 24; i++) {
    const kind = flip() ? 1 : 0;
    const c: K.MarketConfig = {
      factory: addr(),
      kind,
      source: addr(),
      coin: kind === 0 ? addr() : zero,
      upToken: addr(),
      downToken: addr(),
      upOnRise: kind === 1 || flip(),
      feedClass: kind === 1 && flip() ? 1 : 0,
      minRedeem: pick([5_000_000_000_000n, bits(96)]),
      execBountyCap: pick([300_000_000_000_000n, bits(96)]),
      pushStipend: pick([50_000n, bits(32)]),
      version: pick([1n, bits(16)]),
      proofFee: 0n,
      // Pool listings are WETH-quoted; Feed (and V4, below) carry 0x0
      quote: kind === 0 ? ("0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as K.Hex) : zero,
    };
    // C3: every third coin-keyed case is a V4 listing with a proof fee, derived from values already drawn so the
    // seeded stream (and every later block's vectors) stays as it was
    if (kind === 0 && i % 3 === 2) {
      c.kind = 2;
      c.proofFee = (c.minRedeem ^ c.execBountyCap) & ((1n << 64n) - 1n);
      c.quote = zero;
    }
    cases.push([c, pick([100n, between(1n, 100n), bits(16)])]);
  }
  const out = cases.map(([c, l]) => K.encodeMarketArgs(c, l));
  const row = (c: K.MarketConfig, l: bigint) => ({
    factory: c.factory,
    source: c.source,
    upToken: c.upToken,
    downToken: c.downToken,
    coin: c.coin,
    kind: s(BigInt(c.kind)),
    upOnRise: c.upOnRise,
    feedClass: s(BigInt(c.feedClass)),
    minRedeem: s(c.minRedeem),
    execBountyCap: s(c.execBountyCap),
    pushStipend: s(c.pushStipend),
    version: s(c.version),
    leverage: s(l),
    proofFee: s(c.proofFee ?? 0n),
    quote: c.quote ?? zero,
  });
  fns.marketArgs = {
    rows: cases.map(([c, l], i) => ({ ...row(c, l), args: out[i]! })),
    ref: { marketArgs: cases.map(([c, l]) => Object.values(row(c, l))) },
    check: (ref) =>
      cases.flatMap((_, i) =>
        ref.marketArgs![i] === out[i] && out[i]!.length === 2 + 2 * K.MARKET_ARGS_LENGTH
          ? []
          : [`marketArgs #${i} = ${out[i]}, ref ${ref.marketArgs![i]}`],
      ),
  };
}

/** A one-output row: the value (0 on a revert) and the revert reason ("" on success). */
function row(o: Outcome<bigint>, key: string): Vector {
  return { [key]: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason };
}

// ---------------------------------------------------------------------------------------------------------------
// Epochs (fix round 4): settleMint's roll cases, rollSupply, carry and navE36. Appended after every earlier block, so
// the seeded stream above is unchanged.
// ---------------------------------------------------------------------------------------------------------------

{
  // settleMint over the roll threshold: a live side near 2^127 (the PoC's crushed pots), a dead one (revives), and
  // supplies just inside and outside it
  const rows = fns.settleMint!.rows;
  const extra: [bigint, K.Book, boolean, K.Consts][] = [];
  for (const sup of [MAX_SUPPLY, MAX_SUPPLY - 1n, MAX_SUPPLY - 10n ** 18n, 1n << 126n, 1n << 120n]) {
    for (const pot of [P12.dust, P12.dust + 1n, 10n ** 12n, 10n ** 18n, 10n ** 20n]) {
      extra.push([pick([10n ** 15n, 10n ** 18n, 10n ** 20n]), { ownPot: pot, otherPot: 10n ** 19n, ownSupply: sup, otherSupply: 10n ** 21n }, flip(), P12]);
    }
  }
  for (let i = 0; i < 40; i++) {
    const k = flip() ? P12 : consts();
    extra.push([
      pick([between(1n, 10n ** 16n), between(1n, P96 - 1n)]),
      { ownPot: potOf(k), otherPot: potOf(k), ownSupply: MAX_SUPPLY - (bits(100) % MAX_SUPPLY), otherSupply: supplyOf(k) },
      flip(),
      k,
    ]);
  }
  const out = extra.map(([g, b, r, k]) => K.settleMint(g, b, r, k));
  const got = (o: K.SettledMint) => ({
    outcome: s(BigInt(o.outcome)),
    ...settleSplitRow(o.split),
    shares: s(o.shares),
    navE36: s(o.navE36),
    revives: o.revives,
    rolls: o.rolls,
    rolledSupply: s(o.rolledSupply),
  });
  const base = rows.length;
  rows.push(...extra.map(([g, b, r, k], i) => ({ gross: s(g), ...bookRow(b, k), referred: r, ...got(out[i]!) })));
  const prevRef = fns.settleMint!.ref.settleMint!;
  prevRef.push(...extra.map(([g, b, r, k]) => [s(g), ...bookArgs(b, k), r]));
  const prevCheck = fns.settleMint!.check;
  fns.settleMint!.check = (ref) => [
    ...prevCheck(ref),
    ...extra.flatMap((_, j) => {
      const want = ref.settleMint![base + j] as Record<string, string | boolean> | null;
      const g = got(out[j]!);
      return want !== null && JSON.stringify(want) === JSON.stringify(g) ? [] : [`settleMint roll #${j} = ${JSON.stringify(g)}, ref ${JSON.stringify(want)}`];
    }),
  ];
}

{
  const cases: bigint[][] = [];
  for (const [pot, sup] of [
    [P12.dust, MAX_SUPPLY],
    [P12.dust, MAX_SUPPLY - 1n],
    [10n ** 19n, MAX_SUPPLY],
    [P96 - 1n, MAX_SUPPLY],
    [P12.dust, 1n],
    [P12.dust, 0n],
  ] as [bigint, bigint][]) cases.push([pot, sup, P12.virtualShares, P12.virtualAssets]);
  for (let i = 0; i < 120; i++) {
    const k = flip() ? P12 : consts();
    cases.push([potOf(k), pick([MAX_SUPPLY, between(0n, MAX_SUPPLY), magnitude(127)]), k.virtualShares, k.virtualAssets]);
  }
  const out = cases.map((c) => run(() => K.rollSupply(c[0]!, c[1]!, c[2]!, c[3]!)));
  fns.rollSupply = {
    rows: cases.map((c, i) => ({ pot: s(c[0]!), supply: s(c[1]!), virtualShares: s(c[2]!), virtualAssets: s(c[3]!), ...row(out[i]!, "rolled") })),
    ref: { rollSupply: cases.map((c) => c.map(s)) },
    check: exactCheck("rollSupply", cases, out),
  };
}

{
  const cases: bigint[][] = [[0n, 1n, 0n], [1n, 1n, 5n], [7n, 7n, 3n], [1n, 3n, 2n], [1n, MAX_SUPPLY, 1n << 64n], [1n, 0n, 0n]];
  for (let i = 0; i < 120; i++) {
    const rest = pick([between(1n, MAX_SUPPLY), magnitude(127) + 1n, between(1n, 10n ** 12n)]);
    const amount = pick([rest, between(0n, rest), 1n]);
    cases.push([amount, rest, pick([between(0n, 1n << 126n), magnitude(126), 0n])]);
  }
  const out = cases.map((c) => run(() => K.carry(c[0]!, c[1]!, c[2]!)));
  fns.carry = {
    rows: cases.map((c, i) => ({ amount: s(c[0]!), rest: s(c[1]!), claim: s(c[2]!), ...row(out[i]!, "out") })),
    ref: { carry: cases.map((c) => c.map(s)) },
    check: exactCheck("carry", cases, out),
  };
}

{
  const cases: bigint[][] = [
    [P12.dust, MAX_SUPPLY, P12.virtualShares, P12.virtualAssets],
    [0n, 0n, 1n, 2n],
    [P96 - 1n, 0n, 1n, P96 - 1n],
  ];
  for (let i = 0; i < 120; i++) {
    const [v, a] = virtualPair();
    cases.push([pick([magnitude(96), between(0n, P96 - 1n)]), pick([magnitude(128), MAX_SUPPLY, 0n]), v, a]);
  }
  const out = cases.map((c) => run(() => M.navE36(c[0]!, c[1]!, c[2]!, c[3]!)));
  fns.navE36 = {
    rows: cases.map((c, i) => ({ pot: s(c[0]!), supply: s(c[1]!), virtualShares: s(c[2]!), virtualAssets: s(c[3]!), ...row(out[i]!, "nav") })),
    ref: { navE36: cases.map((c) => c.map(s)) },
    check: exactCheck("navE36", cases, out),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// V4-21: continuous participation on V4 markets (participate, and settleMint and settleRedeem with `continuous`).
// Appended after every earlier block, so the seeded stream above, and every vector it wrote, is unchanged.
// ---------------------------------------------------------------------------------------------------------------

{
  const cases: bigint[][] = [];
  for (const sup of [0n, 1n, P12.virtualShares, P12.minLiveSupply - 1n, P12.minLiveSupply, P12.minLiveSupply + 1n]) {
    for (const x of [0n, 1n, 10n ** 18n + 7n, P96 - 1n]) cases.push([x, sup, P12.virtualShares, P12.minLiveSupply]);
  }
  for (let i = 0; i < 120; i++) {
    const k = flip() ? P12 : consts();
    const sup = pick([0n, between(0n, k.minLiveSupply), k.minLiveSupply - 1n, k.minLiveSupply, between(0n, MAX_SUPPLY)]);
    cases.push([pick([between(0n, P96 - 1n), magnitude(96)]), sup, k.virtualShares, k.minLiveSupply]);
  }
  const out = cases.map((c) => K.participate(c[0]!, c[1]!, c[2]!, c[3]!));
  fns.participate = {
    rows: cases.map((c, i) => ({ x: s(c[0]!), supply: s(c[1]!), virtualShares: s(c[2]!), minLiveSupply: s(c[3]!), out: s(out[i]!) })),
    ref: { participate: cases.map((c) => c.map(s)) },
    check: (ref) => cases.flatMap((c, i) => (ref.participate![i] === s(out[i]!) ? [] : [`participate(${c}) = ${out[i]}, ref ${ref.participate![i]}`])),
  };
}

/** A V4 book: supplies across the threshold, both sides below it, empty sides, and big pots on small supplies. */
const v4SupplyOf = (k: K.Consts) =>
  pick([0n, 1n, k.virtualShares, between(1n, k.minLiveSupply - 1n), k.minLiveSupply - 1n, k.minLiveSupply, between(0n, 4n * k.minLiveSupply), between(0n, 10n ** 24n)]);
const v4BookOf = (k: K.Consts): K.Book => ({
  ownPot: potOf(k),
  otherPot: potOf(k),
  ownSupply: v4SupplyOf(k),
  otherSupply: v4SupplyOf(k),
});

/**
 * V4-22: other pots that put the own pot after a ticket, `own`, at the funding ramp's boundaries and inside it: 2:1 and
 * 1:2 (each to the wei on both sides), even, and own / other = 0.6, 0.8, 1.25 and 1.5. Deterministic: no draws.
 */
const rampOthers = (own: bigint): bigint[] =>
  [own / 2n - 1n, own / 2n, own / 2n + 1n, 2n * own - 1n, 2n * own, 2n * own + 1n, own, (own * 5n) / 3n, (own * 5n) / 4n, (own * 4n) / 5n, (own * 2n) / 3n].filter((o) => o >= 0n);
/** The other side's supplies of the ramp's books: below MIN_LIVE_SUPPLY (ρ < 1) and above it. */
const rampOtherSupplies = [P12.minLiveSupply / 3n, 10n ** 21n];

{
  const cases: [bigint, K.Book, boolean, K.Consts][] = [];
  const empty: K.Book = { ownPot: P12.dust, otherPot: P12.dust, ownSupply: 0n, otherSupply: 0n };
  for (const g of [1n, 26n, 10n ** 15n, 10n ** 18n]) cases.push([g, empty, false, P12], [g, empty, true, P12]);
  // the binary rule's BelowLive book (a dead side with a big pot): on V4 it fills and keeps its cut at participation
  const below: K.Book = { ownPot: 10n ** 20n, otherPot: 10n ** 19n, ownSupply: 5n * 10n ** 11n, otherSupply: 10n ** 21n };
  // a funding share into a side below the threshold, and both sides below it
  const otherBelow: K.Book = { ownPot: 10n ** 19n, otherPot: 10n ** 17n, ownSupply: 10n ** 21n, otherSupply: 3n * 10n ** 11n };
  const both: K.Book = { ownPot: 10n ** 18n, otherPot: 10n ** 17n, ownSupply: 6n * 10n ** 11n, otherSupply: 2n * 10n ** 11n };
  const justBelow: K.Book = { ownPot: 3n * 10n ** 18n, otherPot: 10n ** 20n, ownSupply: P12.minLiveSupply - 1n, otherSupply: 10n ** 21n };
  for (const b of [below, otherBelow, both, justBelow]) {
    for (const g of [10n ** 15n, 10n ** 17n, 10n ** 19n]) cases.push([g, b, flip(), P12]);
  }
  // a near-full supply: the roll (every factor 1)
  cases.push([10n ** 20n, { ownPot: P12.dust, otherPot: P12.dust, ownSupply: MAX_SUPPLY - 10n, otherSupply: 10n ** 12n }, false, P12]);
  for (let i = 0; i < 250; i++) {
    const k = flip() ? P12 : consts();
    cases.push([pick([between(1n, 10n ** 16n), between(1n, P96 - 1n), 10n ** 15n]), v4BookOf(k), flip(), k]);
  }
  // V4-22: the funding ramp's books, appended without draws (the stream is unchanged): the own pot after the mint at
  // each rampOthers boundary, on a DUST pot (a 1e12 wei mint) and a 2^94 pot (a 1 ETH mint), both pots below 2^96
  for (const [ownPot, g] of [[P12.dust, 10n ** 12n], [1n << 94n, 10n ** 18n]] as const) {
    const sp = M.mintSplit(g, ownPot, 0n, false, false);
    const own = ownPot + sp.net + sp.toOwn;
    for (const otherPot of rampOthers(own))
      for (const otherSupply of rampOtherSupplies) cases.push([g, { ownPot, otherPot, ownSupply: 10n ** 21n, otherSupply }, false, P12]);
  }
  const out = cases.map(([g, b, r, k]) => K.settleMint(g, b, r, k, true));
  const got = (o: K.SettledMint) => ({
    outcome: s(BigInt(o.outcome)),
    ...settleSplitRow(o.split),
    shares: s(o.shares),
    navE36: s(o.navE36),
    revives: o.revives,
    rolls: o.rolls,
    rolledSupply: s(o.rolledSupply),
    mechToBurn: s(o.mechToBurn),
  });
  fns.settleMintV4 = {
    rows: cases.map(([g, b, r, k], i) => ({ gross: s(g), ...bookRow(b, k), referred: r, ...got(out[i]!) })),
    ref: { settleMintV4: cases.map(([g, b, r, k]) => [s(g), ...bookArgs(b, k), r]) },
    check: (ref) =>
      cases.flatMap((_, i) => {
        const want = ref.settleMintV4![i] as Record<string, string | boolean> | null;
        const g = got(out[i]!);
        return want !== null && JSON.stringify(want) === JSON.stringify(g) ? [] : [`settleMintV4 #${i} = ${JSON.stringify(g)}, ref ${JSON.stringify(want)}`];
      }),
    stats: () => {
      const n = (f: (o: K.SettledMint) => boolean) => out.filter(f).length;
      return `${n((o) => o.outcome === K.MintOutcome.Fill && o.mechToBurn > 0n)} fills burn part of their cut, ${n((o) => o.revives)} revive, ${n((o) => o.outcome === K.MintOutcome.BelowLive)} BelowLive`;
    },
  };
}

{
  const cases: [bigint, K.Book, boolean, K.Consts][] = [];
  const live: K.Book = { ownPot: 2n * 10n ** 18n, otherPot: 5n * 10n ** 17n, ownSupply: 10n ** 21n, otherSupply: 10n ** 20n };
  const near: K.Book = { ownPot: 3n * 10n ** 18n, otherPot: 10n ** 20n, ownSupply: 101n * 10n ** 10n, otherSupply: 4n * 10n ** 11n };
  for (const frozen of [false, true]) {
    for (const sh of [1n, 10n ** 15n, 10n ** 21n - 5n * 10n ** 11n, 10n ** 21n - 10n ** 12n, 10n ** 21n]) {
      cases.push([sh, live, frozen, P12], [sh, { ...live, otherSupply: 10n }, frozen, P12]);
    }
    // VF4-1's kill switch (its fill leaves MIN_LIVE_SUPPLY - 1), halfway down, and the whole side
    for (const sh of [101n * 10n ** 10n - P12.minLiveSupply + 1n, 5n * 10n ** 11n, 101n * 10n ** 10n]) cases.push([sh, near, frozen, P12]);
  }
  for (let i = 0; i < 250; i++) {
    const k = flip() ? P12 : consts();
    const b = v4BookOf(k);
    if (b.ownSupply === 0n) b.ownSupply = pick([1n, k.minLiveSupply, (between(1n, UINT160_MAX) >> 33n) + 1n]);
    const crossing = b.ownSupply > k.minLiveSupply ? b.ownSupply - k.minLiveSupply + 1n : b.ownSupply;
    cases.push([pick([b.ownSupply, between(1n, b.ownSupply), crossing]), b, flip(), k]);
  }
  // V4-22: the funding ramp's books, appended without draws: the own pot after the redeem at each rampOthers boundary,
  // on a 1e12 wei pot and a 2^94 pot, the side keeping MIN_LIVE_SUPPLY, and on a side the redeem leaves below it
  const rampRedeems: [bigint, bigint, bigint][] = [[10n ** 12n, 10n ** 21n, 10n ** 20n], [1n << 94n, 10n ** 21n, 10n ** 20n], [10n ** 18n, 15n * 10n ** 11n, 10n ** 12n]];
  for (const [ownPot, ownSupply, sh] of rampRedeems) {
    let gross = M.ethForRedeem(sh, ownPot, ownSupply, P12.virtualShares, P12.virtualAssets);
    if (gross > ownPot - P12.dust) gross = ownPot - P12.dust;
    const mech = M.redeemSplit(gross, ownPot, 0n, false).toOwn;
    const own = ownPot + mech - gross;
    for (const otherPot of rampOthers(own))
      for (const otherSupply of rampOtherSupplies) cases.push([sh, { ownPot, otherPot, ownSupply, otherSupply }, false, P12]);
  }
  const out = cases.map(([sh, b, f, k]) => K.settleRedeem(sh, b, f, k, true));
  const got = (o: K.SettledRedeem) => ({
    gross: s(o.gross),
    ...settleSplitRow(o.split),
    mechToBurn: s(o.mechToBurn),
    swept: s(o.swept),
    navE36: s(o.navE36),
    liveBefore: o.liveBefore,
    liveAfter: o.liveAfter,
  });
  fns.settleRedeemV4 = {
    rows: cases.map(([sh, b, f, k], i) => ({ shares: s(sh), ...bookRow(b, k), frozen: f, ...got(out[i]!) })),
    ref: { settleRedeemV4: cases.map(([sh, b, f, k]) => [s(sh), ...bookArgs(b, k), f]) },
    check: (ref) =>
      cases.flatMap((_, i) => {
        const want = ref.settleRedeemV4![i] as Record<string, string | boolean> | null;
        const g = got(out[i]!);
        return want !== null && JSON.stringify(want) === JSON.stringify(g) ? [] : [`settleRedeemV4 #${i} = ${JSON.stringify(g)}, ref ${JSON.stringify(want)}`];
      }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// V4-22: the funding ramp on V4 markets (FeeMath.fundingRamp). Appended after every earlier block, so the seeded
// stream above, and every vector it wrote, is unchanged.
// ---------------------------------------------------------------------------------------------------------------

{
  const cases: bigint[][] = [];
  const mechs = [0n, 1n, 10n ** 15n + 7n, P96 - 1n];
  let j = 0;
  for (const own of [0n, 1n, 2n, 3n, 10n ** 9n, 10n ** 18n + 1n, P96 - 1n, 1n << 200n]) {
    for (const other of [0n, ...rampOthers(own)]) cases.push([mechs[j++ % mechs.length]!, own, other]);
  }
  // the checked products, computed strictly inside the ramp only: mech · 9 or (own + other) · 10 at 2^256 reverts
  // there, and never at the ends
  const bigMech = UINT256_MAX / 9n + 1n;
  cases.push([bigMech, 3n, 2n], [bigMech - 1n, 3n, 2n], [bigMech, 10n, 1n], [bigMech, 1n, 10n], [UINT256_MAX, 1n, 0n]);
  cases.push([WAD, 1n << 252n, (1n << 252n) + 1n], [WAD, (1n << 255n) + 5n, 1n << 255n], [WAD, 1n << 255n, (1n << 254n) - 1n], [WAD, UINT256_MAX, UINT256_MAX], [WAD, UINT256_MAX, 0n]);
  // random books with other = own × U(0.4, 2.5): about two thirds inside the ramp
  for (let i = 0; i < 250; i++) {
    const own = pick([magnitude(96), between(0n, P96 - 1n), between(0n, 10n ** 20n)]);
    const other = (own * between(400n, 2_500n)) / 1_000n;
    cases.push([pick([between(0n, P96 - 1n), magnitude(80), 0n]), own, other]);
  }
  const out = cases.map((c) => run(() => M.fundingRamp(c[0]!, c[1]!, c[2]!)));
  fns.fundingRamp = {
    rows: cases.map((c, i) => ({ mech: s(c[0]!), ownAfter: s(c[1]!), otherPot: s(c[2]!), ...row(out[i]!, "toOther") })),
    ref: { fundingRamp: cases.map((c) => c.map(s)) },
    check: exactCheck("fundingRamp", cases, out),
    stats: () => {
      const inside = cases.filter(([, o, x]) => 2n * o! > x! && o! < 2n * x!).length;
      return `${inside} strictly inside the ramp, ${out.filter((o) => !o.ok).length} revert`;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Check against the Python reference, then write.
// ---------------------------------------------------------------------------------------------------------------

const request: Record<string, (string | boolean)[][]> = {};
for (const fn of Object.values(fns)) Object.assign(request, fn.ref);
const proc = Bun.spawnSync(["python3", "-I", REFERENCE], {
  stdin: new TextEncoder().encode(JSON.stringify(request)),
  stdout: "pipe",
  stderr: "pipe",
});
if (proc.exitCode !== 0) {
  console.error(proc.stderr.toString());
  throw new Error(`reference.py exited with ${proc.exitCode}`);
}
const reference = JSON.parse(proc.stdout.toString()) as Record<string, unknown[]>;

for (const [name, fn] of Object.entries(fns)) {
  const f = fn.check(reference);
  failures.push(...f);
  console.log(`${name.padEnd(20)} ${String(fn.rows.length).padStart(4)} cases, ${f.length} failures${fn.stats ? `; ${fn.stats()}` : ""}`);
}
if (failures.length > 0) {
  for (const f of failures.slice(0, 40)) console.error(`  ${f}`);
  console.error(`${failures.length} failures against the reference; vectors not written`);
  process.exit(1);
}

const meta = {
  generator: "packages/sdk/scripts/gen-vectors.ts (bun); checked against packages/sdk/scripts/reference.py (python3 -I, 60 digits)",
  format: "Integers are decimal strings. `reverts` is \"\" when the call succeeds, else the Solidity error it reverts with.",
  bounds: {
    expWad: "|r - exp(x/1e18)*1e18| <= 1 wei + 1e-18 relative",
    keepWad: "== expWad(-floor(L*dTickWad*LN_1_0001_WAD/1e18)); vs exact 1.0001^(-L*dTick): <= 1 wei + (1e-18 + 3.4e-15*y) relative, y = L*dTick*ln(1.0001)",
    virtualQuoteReserve: "vs exact L*1.0001^(+-tick/2): <= 1 wei + (3e-18 + 3.4e-15*m) relative, m = |tick|*ln(1.0001)/2 <= 44.4",
    lnWad: "|r - ln(x/1e18)*1e18| <= 1 wei + 1e-18 relative; non-decreasing in x",
    feedTickWad: "vs lnExact(P)*1e36/LN_1_0001_WAD: <= 1.4e6 (units of 1e-18 tick); vs exact ln(P)/ln(1.0001)*1e18: plus 3.4e-15 relative; ok iff 0 < answer < 2^191, decimals <= 18 and |tick| <= 887272e18",
    exact: "all other functions match the reference exactly",
  },
};
const body = Object.entries(fns)
  .map(([name, fn]) => `  ${JSON.stringify(name)}: [\n${fn.rows.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`)
  .join(",\n");
await Bun.write(OUT, `{\n  "meta": ${JSON.stringify(meta)},\n${body}\n}\n`);
console.log(`wrote ${Object.values(fns).reduce((n, f) => n + f.rows.length, 0)} vectors to contracts/test/vectors/math.json`);
