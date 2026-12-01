// Writes contracts/test/vectors/burn.json, the shared vectors that pin src/burn.ts to contracts/src/core/lib/BurnMath.sol
// (contracts/test/unit/BurnMathVectors.t.sol replays them) and to the v4 burn: V4BurnPrice, V4Burner's limit and
// BurnVault's window (contracts/test/unit/V4BurnVectors.t.sol replays those against the real contracts); src/burn.test.ts
// replays them all in TypeScript.
//
//   bun packages/sdk/scripts/gen-burn-vectors.ts
//
// The cases are deterministic: fixed edge cases plus a seeded generator. Before writing anything, every TypeScript
// result is checked against scripts/burn_reference.py, an independent exact-rational Python reference run with
// `python3 -I`: results must match exactly, and the TypeScript must revert exactly where the reference has no
// uint256 answer. Any failure exits non-zero and leaves the vectors untouched.

import * as B from "../src/burn";
import { MathRevert } from "../src/math";

const OUT = `${import.meta.dir}/../../../contracts/test/vectors/burn.json`;
const REFERENCE = `${import.meta.dir}/burn_reference.py`;

const UINT256_MAX = (1n << 256n) - 1n;
const E18 = 10n ** 18n;
/** The launch ceiling, 0.1 ETH (core.md §12): 5% of a 2 ETH balance. */
const CEILING = E18 / 10n;

// ---------------------------------------------------------------------------------------------------------------
// Deterministic randomness: SplitMix64 on BigInt (the same generator as gen-vectors.ts, its own seed).
// ---------------------------------------------------------------------------------------------------------------

const MASK64 = (1n << 64n) - 1n;
let seed = 0xb0e7a17n;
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
const s = (v: bigint) => v.toString();

function outcome(f: () => bigint): { ok: true; value: bigint } | { ok: false; reason: string } {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    if (e instanceof MathRevert) return { ok: false, reason: e.reason };
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------------------------

type Row = Record<string, string>;
const rows: Record<string, Row[]> = { spendOf: [], floorOutOf: [], minOutOf: [], tokensAt: [], burnTokensFor: [], burnLimit: [], nextBurnWindow: [] };
const args: Record<string, bigint[][]> = { spendOf: [], floorOutOf: [], minOutOf: [], tokensAt: [], burnTokensFor: [], burnLimit: [], nextBurnWindow: [] };

function spendCase(balance: bigint, maxSpend: bigint) {
  args.spendOf!.push([balance, maxSpend]);
  rows.spendOf!.push({ balance: s(balance), maxSpend: s(maxSpend), spend: s(B.spendOf(balance, maxSpend)) });
}
function floorCase(tokensAtPrice: bigint, discountBps: bigint) {
  args.floorOutOf!.push([tokensAtPrice, discountBps]);
  const o = outcome(() => B.floorOutOf(tokensAtPrice, discountBps));
  rows.floorOutOf!.push({
    tokensAtPrice: s(tokensAtPrice),
    discountBps: s(discountBps),
    floorOut: o.ok ? s(o.value) : "0",
    reverts: o.ok ? "" : o.reason,
  });
}
function minOutCase(floorOut: bigint, burnerMinOut: bigint) {
  args.minOutOf!.push([floorOut, burnerMinOut]);
  rows.minOutOf!.push({
    floorOut: s(floorOut),
    burnerMinOut: s(burnerMinOut),
    minOut: s(B.minOutOf(floorOut, burnerMinOut)),
  });
}

// spendOf: rounding at 20 wei, the 2 ETH crossover where 5% meets the ceiling, and the type's ends.
const balances = [0n, 1n, 19n, 20n, 21n, 39n, 40n, E18, 2n * E18 - 20n, 2n * E18 - 1n, 2n * E18, 2n * E18 + 19n,
  2n * E18 + 20n, 10n * E18, 120_000_000n * E18, 1n << 128n, 1n << 255n, UINT256_MAX - 1n, UINT256_MAX];
const maxSpends = [0n, 1n, CEILING - 1n, CEILING, CEILING + 1n, E18, UINT256_MAX];
for (const b of balances) for (const m of maxSpends) spendCase(b, m);
for (let i = 0; i < 120; i++) spendCase(magnitude(256), i % 3 === 0 ? magnitude(256) : between(0n, CEILING));

// floorOutOf: the constructor's bounds and the recommended 1,500, a 0% and a 100% discount, and the reverting side.
const tokens = [0n, 1n, 2n, 9_999n, 10_000n, 10_001n, 42n * E18, 50n * E18, (UINT256_MAX / 10_000n) * 10_000n,
  UINT256_MAX - 1n, UINT256_MAX];
const discounts = [0n, 1n, 99n, 100n, 1_500n, 3_000n, 3_001n, 9_999n, 10_000n, 10_001n, UINT256_MAX];
for (const t of tokens) for (const d of discounts) floorCase(t, d);
for (let i = 0; i < 120; i++) {
  const d = i % 4 === 0 ? between(0n, 10_000n) : i % 4 === 1 ? between(10_001n, 20_000n) : between(100n, 3_000n);
  floorCase(magnitude(256), d);
}

// minOutOf: equal, either side larger, the ends.
const outs = [0n, 1n, 42n * E18, UINT256_MAX - 1n, UINT256_MAX];
for (const f of outs) for (const b of outs) minOutCase(f, b);
for (let i = 0; i < 60; i++) {
  const f = magnitude(256);
  minOutCase(f, i % 5 === 0 ? f : magnitude(256));
}

// The v4 burn. sqrtP values the Solidity replay posts as oracle readings are nonzero uint160s.
const U160 = (1n << 160n) - 1n;
const Q96 = 1n << 96n;
/** 1 ETH = 1e6 tokens (V4Burn.t.sol's SP), and prices around it. */
const SP = 1000n * Q96;
/** The window start the Solidity replay burns at (a multiple of 600, plus 2): BurnVault.lastBurnAt in its rows. */
const BURN_AT = 1_800_000_002n;

function tokensAtCase(ethIn: bigint, sqrtP: bigint) {
  args.tokensAt!.push([ethIn, sqrtP]);
  const o = outcome(() => B.tokensAt(ethIn, sqrtP));
  rows.tokensAt!.push({ ethIn: s(ethIn), sqrtP: s(sqrtP), tokens: o.ok ? s(o.value) : "0", reverts: o.ok ? "" : o.reason });
}
function floorCase4(ethIn: bigint, sp: readonly [bigint, bigint, bigint, bigint]) {
  args.burnTokensFor!.push([ethIn, ...sp]);
  let f: B.BurnFloor | null = null;
  let reverts = "";
  try {
    f = B.burnTokensFor(ethIn, ...sp);
  } catch (e) {
    if (!(e instanceof MathRevert)) throw e;
    reverts = e.reason;
  }
  rows.burnTokensFor!.push({
    ethIn: s(ethIn),
    sp0: s(sp[0]),
    sp1: s(sp[1]),
    sp2: s(sp[2]),
    sp3: s(sp[3]),
    tokens: s(f?.tokens ?? 0n),
    fresh: s(f?.fresh ?? 0n),
    anchor: s(f?.anchor ?? 0n),
    freshSqrtP: s(f?.freshSqrtP ?? 0n),
    reverts,
  });
}
function limitCase(proven: bigint, live: bigint) {
  args.burnLimit!.push([proven, live]);
  rows.burnLimit!.push({ proven: s(proven), live: s(live), limit: s(B.burnLimit(proven, live)) });
}
function windowCase(now: bigint, lastBurnAt: bigint) {
  args.nextBurnWindow!.push([now, lastBurnAt]);
  rows.nextBurnWindow!.push({ atTime: s(now), lastBurnAt: s(lastBurnAt), opensAt: s(B.nextBurnWindow(now, lastBurnAt)) });
}

// tokensAt: 2^96 and 1000·2^96, the extremes of uint160, and inputs past which a fullMulDiv fails.
for (const e of [0n, 1n, 10n ** 15n, E18, 10n ** 24n, 1n << 128n, UINT256_MAX]) {
  for (const sp of [0n, 1n, Q96 - 1n, Q96, SP, U160 - 1n, U160]) tokensAtCase(e, sp);
}
for (let i = 0; i < 100; i++) tokensAtCase(magnitude(i % 4 === 0 ? 256 : 120), i % 3 === 0 ? magnitude(256) : between(1n, U160));

// burnTokensFor: the fresh term, the anchor binding after a fall, a held sell push at grid k alone (no veto), a held push
// at one anchor second (the median ignores it), equal readings, and overflowing inputs.
const up = (p: bigint, bps: bigint) => (p * (10_000n + bps)) / 10_000n;
const down = (p: bigint, bps: bigint) => (p * (10_000n - bps)) / 10_000n;
for (const e of [10n ** 15n, 3n * 10n ** 15n, E18, 10n ** 23n]) {
  floorCase4(e, [SP, SP, SP, SP]);
  floorCase4(e, [up(SP, 500n), SP, SP, SP]);
  floorCase4(e, [down(SP, 500n), SP, SP, SP]);
  floorCase4(e, [SP, down(SP, 2_000n), SP, SP]);
  floorCase4(e, [down(SP, 2_000n), down(SP, 2_000n), SP, SP]);
  floorCase4(e, [SP, SP, up(SP, 3_000n), SP]);
  floorCase4(e, [SP, SP, down(SP, 3_000n), down(SP, 3_000n)]);
  floorCase4(e, [1n, 1n, 1n, 1n]);
  floorCase4(e, [U160, U160, U160, U160]);
}
floorCase4(UINT256_MAX, [SP, SP, SP, SP]);
floorCase4(1n << 200n, [U160, SP, SP, SP]);
floorCase4(1n << 160n, [SP, SP, U160, U160]);
for (let i = 0; i < 60; i++) {
  const base = between(Q96 / 1000n, 10n ** 6n * Q96);
  const jit = () => (i % 2 === 0 ? between(down(base, 4_000n), up(base, 4_000n)) : between(1n, U160));
  floorCase4(i % 10 === 0 ? magnitude(200) : between(10n ** 14n, 10n ** 21n), [jit(), jit(), jit(), jit()]);
}

// burnLimit: proven above, below and equal to live; a live 0 (the proven term alone); the MIN_SQRT_PRICE floor.
for (const [p, l] of [
  [SP, SP],
  [SP, up(SP, 50n)],
  [SP, down(SP, 50n)],
  [SP, 0n],
  [1n, 0n],
  [B.MIN_SQRT_PRICE, 0n],
  [B.MIN_SQRT_PRICE + 7n, B.MIN_SQRT_PRICE],
  [(B.MIN_SQRT_PRICE * 10_000n) / 9_985n + 1n, 0n],
  [U160, U160],
  [1n, U160],
] as const) limitCase(p, l);
for (let i = 0; i < 60; i++) {
  const p = between(1n, i % 3 === 0 ? U160 : 10n ** 6n * Q96);
  limitCase(p, i % 4 === 0 ? 0n : i % 4 === 1 ? between(1n, U160) : between(down(p, 100n), up(p, 100n)));
}

// nextBurnWindow: never burned, and after the replay's burn at BURN_AT; each side of the window and the cooldown.
for (const now of [BURN_AT - 2n, BURN_AT, BURN_AT + 7n, BURN_AT + 8n, BURN_AT + 57n, BURN_AT + 58n, BURN_AT + 59n, BURN_AT + 598n, BURN_AT + 607n, BURN_AT + 608n, BURN_AT + 6_000n]) {
  windowCase(now, 0n);
  windowCase(now, BURN_AT);
}
for (let i = 0; i < 60; i++) windowCase(BURN_AT + between(0n, 100_000n), i % 2 === 0 ? 0n : BURN_AT);

// ---------------------------------------------------------------------------------------------------------------
// Check against the Python reference, then write.
// ---------------------------------------------------------------------------------------------------------------

const request: Record<string, string[][]> = {};
for (const [name, list] of Object.entries(args)) request[name] = list.map((a) => a.map(s));
const proc = Bun.spawnSync(["python3", "-I", REFERENCE], {
  stdin: new TextEncoder().encode(JSON.stringify(request)),
  stdout: "pipe",
  stderr: "pipe",
});
if (proc.exitCode !== 0) {
  console.error(proc.stderr.toString());
  throw new Error(`burn_reference.py exited with ${proc.exitCode}`);
}
const reference = JSON.parse(proc.stdout.toString()) as Record<string, (string | null)[]>;

const resultKey: Record<string, string> = {
  spendOf: "spend",
  floorOutOf: "floorOut",
  minOutOf: "minOut",
  tokensAt: "tokens",
  burnTokensFor: "tokens,fresh,anchor,freshSqrtP",
  burnLimit: "limit",
  nextBurnWindow: "opensAt",
};
/** A row's result as the reference writes it: one value, or a multi-output function's values comma-joined. */
const resultOf = (name: string, row: Row) => resultKey[name]!.split(",").map((k) => row[k]).join(",");
const failures: string[] = [];
for (const [name, list] of Object.entries(rows)) {
  const ref = reference[name] ?? [];
  if (ref.length !== list.length) failures.push(`${name}: ${ref.length} reference results for ${list.length} cases`);
  list.forEach((row, i) => {
    const want = ref[i];
    const reverts = row.reverts ?? "";
    if (want === null || want === undefined) {
      if (reverts === "") failures.push(`${name} #${i} ${JSON.stringify(row)}: the reference has no answer`);
    } else if (reverts !== "" || resultOf(name, row) !== want) {
      failures.push(`${name} #${i} ${JSON.stringify(row)}: reference ${want}`);
    }
  });
  console.log(`${name.padEnd(12)} ${String(list.length).padStart(4)} cases`);
}
if (failures.length > 0) {
  for (const f of failures.slice(0, 40)) console.error(`  ${f}`);
  console.error(`${failures.length} failures against the reference; vectors not written`);
  process.exit(1);
}

const meta = {
  generator: "packages/sdk/scripts/gen-burn-vectors.ts (bun); checked against packages/sdk/scripts/burn_reference.py (python3 -I, exact rationals)",
  format: "Integers are decimal strings. `reverts` is \"\" when the call succeeds, else the Solidity error it reverts with.",
  constants: {
    BPS: "10000",
    MAX_SPEND_BPS: s(B.MAX_SPEND_BPS),
    MIN_FLOOR_DISCOUNT_BPS: s(B.MIN_FLOOR_DISCOUNT_BPS),
    MAX_FLOOR_DISCOUNT_BPS: s(B.MAX_FLOOR_DISCOUNT_BPS),
    COOLDOWN: s(B.BURN_COOLDOWN_SECS),
    DEAD: B.DEAD_ADDRESS,
    BURN_PERIOD: s(B.BURN_PERIOD_S),
    BURN_OPEN: s(B.BURN_OPEN_S),
    ANCHOR_SLACK_BPS: s(B.ANCHOR_SLACK_BPS),
    MOVE_BPS: s(B.MOVE_BPS),
    ALLOW_BPS: s(B.ALLOW_BPS),
    MIN_SQRT_PRICE: s(B.MIN_SQRT_PRICE),
    BURN_AT: s(BURN_AT),
  },
};
const body = Object.entries(rows)
  .map(([name, list]) => `  ${JSON.stringify(name)}: [\n${list.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`)
  .join(",\n");
await Bun.write(OUT, `{\n  "meta": ${JSON.stringify(meta)},\n${body}\n}\n`);
console.log(`wrote ${Object.values(rows).reduce((n, l) => n + l.length, 0)} vectors to contracts/test/vectors/burn.json`);
