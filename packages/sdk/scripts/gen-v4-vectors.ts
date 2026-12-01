// Writes contracts/test/vectors/v4.json, the shared vectors that pin src/v4.ts to the Market's V4 rules
// (contracts/test/unit/V4Vectors.t.sol replays them against the real Market; src/v4.test.ts replays them in TypeScript).
//
//   bun packages/sdk/scripts/gen-v4-vectors.ts
//
// The cases are deterministic: fixed edge cases plus a seeded generator. Before anything is written, every TypeScript
// result is checked against scripts/v4_reference.py, an independent exact-rational Python reference run with
// `python3 -I`: results must match exactly, and the TypeScript must revert exactly where the reference has no uint256
// answer. Any failure exits non-zero and leaves the vectors untouched.
//
// The redeem forfeit's constants are contracts/test/utils/MarketFixture.sol's (DUST = V = A = 1e9, MIN_LIVE = 1e12), the
// parameters the Solidity harness is built with.
//
// `montra` (no arithmetic, so not in the Python reference): Montra's launch rule on the hook's raw replies, each case the
// coin, the block time, the three replies (and which revert), the refusal's error name and the factory's revert data by
// the TypeScript mirror (montraLaunchRefusal, encodeMontraRefusal), or "" and "0x" when the launch is the coin's canonical
// pool. V4MarketFactory.t.sol
// replays each through canonicalV4 on the real factory with a hook that answers exactly those bytes.

import { MONTRA } from "@sagitta/config/elysium";
import { encodeAbiParameters, getAddress, type Hex, toHex } from "viem";
import { MathRevert } from "../src/math";
import * as V from "../src/v4";

const OUT = `${import.meta.dir}/../../../contracts/test/vectors/v4.json`;
const REFERENCE = `${import.meta.dir}/v4_reference.py`;

const UINT256_MAX = (1n << 256n) - 1n;
const E18 = 10n ** 18n;
const K = { DUST: 1_000_000_000n, V: 1_000_000_000n, A: 1_000_000_000n, MIN_LIVE: 1_000_000_000_000n };
/**
 * The proof fees the Solidity replay lists a market at, each distinct: the Registry's floor (also its default), two fees
 * inside its bounds and its ceiling (wei of HYPE; docs/params-elysium.md, "Memecoins").
 */
const FEES = [V.PROOF_FEE_MIN, 500_000_000_000_000n, 2_000_000_000_000_000n, V.PROOF_FEE_MAX];
if (new Set(FEES).size !== FEES.length || FEES.some((f) => f < V.PROOF_FEE_MIN || f > V.PROOF_FEE_MAX) || !FEES.includes(V.PROOF_FEE_DEFAULT)) {
  throw new Error("the replay's proof fees: distinct, inside the Registry's bounds, the default among them");
}

// SplitMix64 on BigInt (the same generator as gen-vectors.ts, its own seed).
const MASK64 = (1n << 64n) - 1n;
let seed = 0x5a917a4n;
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
function between(lo: bigint, hi: bigint): bigint {
  const span = hi - lo + 1n;
  return lo + (bits(span.toString(2).length + 64) % span);
}
function magnitude(maxBits: number): bigint {
  const b = Number(between(0n, BigInt(maxBits)));
  return b === 0 ? 0n : (1n << BigInt(b - 1)) | bits(b - 1);
}
const s = (v: bigint | number | boolean) => (typeof v === "boolean" ? (v ? "1" : "0") : v.toString());

type Row = Record<string, string>;
const rows: Record<string, Row[]> = {};
const args: Record<string, string[][]> = {};
/** Each function's output keys, in the reference's order. */
const outputs: Record<string, string[]> = {};

function add(name: string, input: Record<string, bigint | number | boolean>, outKeys: string[], run: () => (bigint | number | boolean)[]) {
  rows[name] ??= [];
  args[name] ??= [];
  outputs[name] = outKeys;
  const row: Row = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, s(v)]));
  try {
    const out = run();
    outKeys.forEach((k, i) => (row[k] = s(out[i]!)));
    row.reverts = "";
  } catch (e) {
    if (!(e instanceof MathRevert)) throw e;
    outKeys.forEach((k) => (row[k] = "0"));
    row.reverts = e.reason;
  }
  rows[name]!.push(row);
  args[name]!.push(Object.values(input).map(s));
}

// forfeitSlice: the rounding at 50 (2% of 50 is exactly 1), the uint256 edge where x · 200 overflows, and magnitudes.
const EDGE = UINT256_MAX / 200n;
for (const x of [0n, 1n, 2n, 49n, 50n, 51n, 99n, 100n, 101n, 10n ** 15n, 10n ** 15n + 1n, E18, E18 + 49n, EDGE - 1n, EDGE, EDGE + 1n, EDGE + 2n, 1n << 250n, 1n << 255n, UINT256_MAX - 1n, UINT256_MAX]) {
  add("forfeitSlice", { x }, ["slice"], () => [V.forfeitSlice(x)]);
}
for (let i = 0; i < 100; i++) {
  const x = magnitude(i % 5 === 0 ? 256 : 130);
  add("forfeitSlice", { x }, ["slice"], () => [V.forfeitSlice(x)]);
}

// forfeitOf: the fee rides on top.
for (const fee of [0n, ...FEES]) for (const p of [0n, 1n, 10n ** 15n, 49n * 10n ** 15n, E18, 7n * E18 + 3n]) add("forfeitOf", { principal: p, fee }, ["ethToBurn"], () => [V.forfeitOf(p, fee)]);
for (const [p, fee] of [[EDGE, 0n], [EDGE + 1n, 0n], [1n, UINT256_MAX], [0n, UINT256_MAX], [EDGE, UINT256_MAX - EDGE / 50n]] as const) add("forfeitOf", { principal: p, fee }, ["ethToBurn"], () => [V.forfeitOf(p, fee)]);
for (let i = 0; i < 60; i++) {
  const p = magnitude(i % 6 === 0 ? 256 : 100);
  const fee = i % 3 === 0 ? magnitude(256) : FEES[i % FEES.length]!;
  add("forfeitOf", { principal: p, fee }, ["ethToBurn"], () => [V.forfeitOf(p, fee)]);
}

// lostMint: what a Lost mint gives to burn and gets back, at a gross the Solidity replay can commit (1e15 to 5 ETH).
for (const fee of FEES) for (const g of [10n ** 15n, 10n ** 15n + 1n, 10n ** 15n + 49n, 12_345_678_901_234_567n, E18, 5n * E18]) add("lostMint", { gross: g, fee }, ["ethToBurn", "refund"], () => [V.forfeitOf(g, fee), V.lostMintRefund(g)]);
for (let i = 0; i < 40; i++) {
  const g = between(10n ** 15n, 5n * E18);
  const fee = FEES[i % FEES.length]!;
  add("lostMint", { gross: g, fee }, ["ethToBurn", "refund"], () => [V.forfeitOf(g, fee), V.lostMintRefund(g)]);
}

// commitValue and redeemValue: the fee on top, 0 when Frozen.
for (const frozen of [false, true]) {
  for (const fee of [0n, ...FEES]) {
    for (const g of [10n ** 15n, E18]) add("commitValue", { gross: g, fee, frozen }, ["value"], () => [V.commitValue(g, fee, frozen)]);
    add("redeemValue", { fee, frozen }, ["value"], () => [V.redeemValue(fee, frozen)]);
  }
}
for (let i = 0; i < 50; i++) {
  const g = between(10n ** 15n, 3n * E18);
  const fee = FEES[i % FEES.length]!;
  const frozen = i % 7 === 0;
  add("commitValue", { gross: g, fee, frozen }, ["value"], () => [V.commitValue(g, fee, frozen)]);
  add("redeemValue", { fee, frozen }, ["value"], () => [V.redeemValue(fee, frozen)]);
}

// redeemForfeit: a live side well above MIN_LIVE, a slice that crosses the threshold (uncapped since V4-21), a dead
// side, a whole-supply redeem, an emptied dead side whose pot is swept, and a pot at DUST (the slice's ETH capped to
// nothing).
const POT_MAX = (1n << 96n) - 1n;
const redeemCase = (shares: bigint, supply: bigint, pot: bigint, fee: bigint) =>
  add("redeemForfeit", { shares, supply, pot, fee }, ["sharesForfeited", "eth", "swept", "ethToBurn", "sharesBack", "supplyAfter", "potAfter"], () => {
    const r = V.redeemForfeit({ shares, supply, pot, fee, virtualShares: K.V, virtualAssets: K.A, dust: K.DUST });
    return [r.sharesForfeited, r.eth, r.swept, r.ethToBurn, r.sharesBack, r.supplyAfter, r.potAfter];
  });
for (const fee of [0n, V.PROOF_FEE_DEFAULT]) {
  redeemCase(10n ** 17n, 2n * E18, E18, fee);
  redeemCase(2n * E18, 2n * E18, E18, fee);
  redeemCase(K.MIN_LIVE + 10n ** 9n, K.MIN_LIVE + 10n ** 9n, E18, fee);
  redeemCase(10n ** 11n, K.MIN_LIVE + 10n ** 9n, E18, fee);
  redeemCase(K.MIN_LIVE + 1n, K.MIN_LIVE + 1n, E18, fee);
  redeemCase(K.MIN_LIVE, K.MIN_LIVE, 10n ** 17n, fee);
  redeemCase(K.MIN_LIVE - 1n, K.MIN_LIVE - 1n, 10n ** 16n, fee);
  redeemCase(1n, 1n, 10n ** 16n, fee);
  redeemCase(50n, 50n, 10n ** 16n, fee);
  redeemCase(10n ** 17n, 2n * E18, K.DUST, fee);
  redeemCase(10n ** 17n, 2n * E18, K.DUST + 1n, fee);
  redeemCase(E18, 1n << 127n, POT_MAX, fee);
}
for (let i = 0; i < 80; i++) {
  const supply = i % 4 === 0 ? between(1n, K.MIN_LIVE * 2n) : magnitude(127);
  const shares = supply === 0n ? 0n : between(0n, supply);
  const pot = between(K.DUST, i % 3 === 0 ? POT_MAX : 10n ** 20n);
  redeemCase(shares, supply, pot, i % 2 === 0 ? 0n : FEES[i % FEES.length]!);
}

// freezeDue and afterLoss: the MAX_WAIT boundary, the GAP boundary, a first loss, a Frozen market.
const MW = 604_800;
const T0 = 1_800_000_000;
for (const status of [0, 1, 2]) {
  for (const [last, start] of [[0, 0], [T0, T0], [T0 + MW - 1, T0], [T0 + MW, T0], [T0 + MW + 1, T0], [T0 + 2 * MW, T0 + MW + 1]] as const) {
    add("freezeDue", { status, lastLossAt: last, runStart: start }, ["due"], () => [V.freezeDueOf({ kind: 2, status, lastLossAt: last, runStart: start })]);
  }
}
// afterLoss (C9): a new run starts at the loss's block time; the barrier's time plays no part.
for (const [last, start, now] of [
  [0, 0, T0 + 125],
  [0, 0, T0 + MW + 5],
  [T0 + 125, T0 + 125, T0 + 125 + 21_600],
  [T0 + 125, T0 + 125, T0 + 125 + 21_601],
  [T0 + 125, T0, T0 + 125 + 50_000],
  [T0 + MW - 10, T0, T0 + MW + 5],
  [T0 + MW - 10, T0 + 125, T0 + MW + 125],
] as const) {
  add("afterLoss", { lastLossAt: last, runStart: start, atTime: now }, ["lastLossAtAfter", "runStartAfter"], () => {
    const r = V.afterLoss({ lastLossAt: last, runStart: start }, now);
    return [r.lastLossAt, r.runStart];
  });
}
for (let i = 0; i < 40; i++) {
  const start = T0 + Number(between(0n, 100_000n));
  const last = i % 5 === 0 ? 0 : start + Number(between(0n, BigInt(MW - 1)));
  const now = (last || start) + 120 + Number(between(0n, 40_000n));
  add("afterLoss", { lastLossAt: last, runStart: last === 0 ? 0 : start, atTime: now }, ["lastLossAtAfter", "runStartAfter"], () => {
    const r = V.afterLoss({ lastLossAt: last, runStart: last === 0 ? 0 : start }, now);
    return [r.lastLossAt, r.runStart];
  });
}

// targets: commit second -> target second and its deadlines.
for (const c of [0, 1, T0, T0 + 599, 4_294_967_294]) {
  add("target", { commitTime: c }, ["tau", "fetchBy", "postBy"], () => {
    const d = V.proofDeadlines(V.targetOf(c));
    return [d.tau, d.fetchBy, d.postBy];
  });
}
for (let i = 0; i < 20; i++) {
  const c = T0 + Number(between(0n, 10n ** 7n));
  add("target", { commitTime: c }, ["tau", "fetchBy", "postBy"], () => {
    const d = V.proofDeadlines(V.targetOf(c));
    return [d.tau, d.fetchBy, d.postBy];
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Check against the Python reference, then write.
// ---------------------------------------------------------------------------------------------------------------

const constants = {
  FORFEIT_BPS: s(V.FORFEIT_BPS),
  PROOF_WINDOW: s(V.PROOF_WINDOW),
  FETCH_REACH: s(V.FETCH_REACH),
  GAP: s(V.GAP),
  MAX_WAIT: s(MW),
  IDLE_AGE: s(V.IDLE_AGE),
  SEED_AGE: s(V.SEED_AGE),
  PROOF_FEE_MIN: s(V.PROOF_FEE_MIN),
  PROOF_FEE_MAX: s(V.PROOF_FEE_MAX),
  PROOF_FEE_DEFAULT: s(V.PROOF_FEE_DEFAULT),
  V4_KIND: s(V.V4_KIND),
  DUST: s(K.DUST),
  V: s(K.V),
  A: s(K.A),
  MIN_LIVE: s(K.MIN_LIVE),
};
const proc = Bun.spawnSync(["python3", "-I", REFERENCE], {
  stdin: new TextEncoder().encode(JSON.stringify({ meta: constants, ...args })),
  stdout: "pipe",
  stderr: "pipe",
});
if (proc.exitCode !== 0) {
  console.error(proc.stderr.toString());
  throw new Error(`v4_reference.py exited with ${proc.exitCode}`);
}
const reference = JSON.parse(proc.stdout.toString()) as Record<string, (string[] | null)[]>;
const failures: string[] = [];
for (const [name, list] of Object.entries(rows)) {
  const ref = reference[name] ?? [];
  if (ref.length !== list.length) failures.push(`${name}: ${ref.length} reference results for ${list.length} cases`);
  list.forEach((row, i) => {
    const want = ref[i];
    if (want === null || want === undefined) {
      if (row.reverts === "") failures.push(`${name} #${i} ${JSON.stringify(row)}: the reference has no answer`);
      return;
    }
    if (row.reverts !== "") return failures.push(`${name} #${i} ${JSON.stringify(row)}: reverted, reference ${want.join(",")}`);
    const got = outputs[name]!.map((k) => row[k]);
    if (got.join(",") !== want.join(",")) failures.push(`${name} #${i} ${JSON.stringify(row)}: reference ${want.join(",")}`);
  });
  console.log(`${name.padEnd(14)} ${String(list.length).padStart(4)} cases`);
}
if (failures.length > 0) {
  for (const f of failures.slice(0, 40)) console.error(`  ${f}`);
  console.error(`${failures.length} failures against the reference; vectors not written`);
  process.exit(1);
}

// ---------------------------------------------------------------------------------------------------------------
// montra: the launch rule on raw replies (after the reference check: the seeded stream above is unchanged)
// ---------------------------------------------------------------------------------------------------------------

type MontraRow = { name: string; coin: string; now: string; poolKey: Hex; quoteOf: Hex; poolConfig: Hex; reverts: string; refusal: string; data: Hex };
const montra: MontraRow[] = [];
const MONTRA_NOW = 1_800_000_000;
const COIN = getAddress("0x00000000000000000000000000000000000c0117");
const keyReply = (k: V.PoolKey): Hex =>
  encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]);
const word32 = (v: bigint): string => toHex(v, { size: 32 }).slice(2);
/** A poolConfig reply: 23 words with the ones Montra.sol reads set (3 exists, 4 quoteIsCurrency0, 8 the window's end, 11 the stage). */
function configReply(o: { exists?: bigint; q0?: bigint; until?: bigint; stage?: bigint; words?: number } = {}): Hex {
  const w = Array.from({ length: 23 }, () => 0n);
  w[0] = 30_000n; // totalFeePips
  w[3] = o.exists ?? 1n;
  w[4] = o.q0 ?? 1n;
  w[6] = 1n; // seeded
  w[8] = o.until ?? 0n;
  w[11] = o.stage ?? 2n;
  return `0x${w.slice(0, o.words ?? 23).map(word32).join("")}`;
}
const quoteReply = (q: bigint): Hex => `0x${word32(q)}`;
function montraCase(name: string, o: { coin?: string; now?: number; poolKey?: Hex; quoteOf?: Hex; poolConfig?: Hex; reverts?: string }, want: string) {
  const coin = getAddress(o.coin ?? COIN);
  const r = { poolKey: o.poolKey ?? keyReply(V.montraLaunchKey(coin)), quoteOf: o.quoteOf ?? quoteReply(0n), poolConfig: o.poolConfig ?? configReply(), reverts: o.reverts ?? "" };
  const now = o.now ?? MONTRA_NOW;
  const refusal = V.montraLaunchRefusal(coin, { poolKey: r.reverts.includes("k") ? null : r.poolKey, quoteOf: r.reverts.includes("q") ? null : r.quoteOf, poolConfig: r.reverts.includes("c") ? null : r.poolConfig }, now);
  if ((refusal?.error ?? "") !== want) throw new Error(`montra ${name}: ${refusal?.error ?? "lists"}, meant ${want || "lists"}`);
  montra.push({ name, coin, now: String(now), ...r, refusal: refusal?.error ?? "", data: refusal ? V.encodeMontraRefusal(refusal) : "0x" });
}
const otherKey = { ...V.montraLaunchKey(COIN), tickSpacing: 60 };
montraCase("a graduated coin, no window: its launch pool", {}, "");
for (const stage of [3n, 4n]) montraCase(`stage ${stage}: still graduated`, { poolConfig: configReply({ stage }) }, "");
for (const stage of [0n, 1n]) montraCase(`stage ${stage}: not graduated`, { poolConfig: configReply({ stage }) }, "NotGraduated");
montraCase("inside the early-buy window", { poolConfig: configReply({ until: BigInt(MONTRA_NOW + 1) }) }, "EarlyBuyWindow");
montraCase("the window ends this second: over", { poolConfig: configReply({ until: BigInt(MONTRA_NOW) }) }, "");
montraCase("the window and stage 0: the stage is read first", { poolConfig: configReply({ until: BigInt(MONTRA_NOW + 900), stage: 0n }) }, "NotGraduated");
montraCase("the pool does not exist in poolConfig", { poolConfig: configReply({ exists: 0n }) }, "HookNotRegistered");
montraCase("the quote is not currency0 in poolConfig", { poolConfig: configReply({ q0: 0n }) }, "HookNotRegistered");
montraCase("quoted in an ERC-20", { quoteOf: quoteReply(0xabcdn) }, "QuoteNotListable");
montraCase("an ERC-20 quote and stage 0: the quote is read first", { quoteOf: quoteReply(0xabcdn), poolConfig: configReply({ stage: 0n }) }, "QuoteNotListable");
montraCase("quoteOf's high bits dirty", { quoteOf: quoteReply(1n << 160n) }, "MontraProbeFailed");
montraCase("quoteOf answers two words", { quoteOf: `0x${word32(0n)}${word32(0n)}` }, "MontraProbeFailed");
montraCase("quoteOf reverts", { reverts: "q" }, "MontraProbeFailed");
montraCase("the hook does not know the pool (zeros)", { poolKey: keyReply({ currency0: "0x0000000000000000000000000000000000000000", currency1: "0x0000000000000000000000000000000000000000", fee: 0, tickSpacing: 0, hooks: "0x0000000000000000000000000000000000000000" }) }, "HookNotRegistered");
montraCase("the hook knows another key", { poolKey: keyReply(otherKey) }, "HookNotRegistered");
montraCase("an unknown pool and stage 0: the key is read first", { poolKey: keyReply(otherKey), poolConfig: configReply({ stage: 0n }) }, "HookNotRegistered");
montraCase("poolKey answers four words", { poolKey: `0x${keyReply(V.montraLaunchKey(COIN)).slice(2, 2 + 256)}` }, "MontraProbeFailed");
montraCase("poolKey reverts", { reverts: "k" }, "MontraProbeFailed");
montraCase("poolConfig answers 22 words", { poolConfig: configReply({ words: 22 }) }, "MontraProbeFailed");
montraCase("poolConfig's exists word dirty", { poolConfig: configReply({ exists: 2n }) }, "MontraProbeFailed");
montraCase("poolConfig's quote word dirty", { poolConfig: configReply({ q0: 2n }) }, "MontraProbeFailed");
montraCase("poolConfig's window past 40 bits", { poolConfig: configReply({ until: 1n << 40n }) }, "MontraProbeFailed");
montraCase("poolConfig's stage past 8 bits", { poolConfig: configReply({ stage: 1n << 8n }) }, "MontraProbeFailed");
montraCase("poolConfig reverts", { reverts: "c" }, "MontraProbeFailed");
montraCase("another coin, graduated", { coin: "0x0000000000000000000000000000000000c0ffee" }, "");
if (montra.some((r) => r.refusal === "MontraProbeFailed" && !r.data.toLowerCase().includes(MONTRA.hook.slice(2).toLowerCase()))) throw new Error("montra: MontraProbeFailed names the hook");
console.log(`montra         ${String(montra.length).padStart(4)} cases`);

const meta = {
  generator: "packages/sdk/scripts/gen-v4-vectors.ts (bun); checked against packages/sdk/scripts/v4_reference.py (python3 -I, exact rationals)",
  format: "Integers are decimal strings; booleans are \"0\" or \"1\". `reverts` is \"\" when the call succeeds, else the Solidity error it reverts with.",
  constants,
};
const body = Object.entries(rows)
  .map(([name, list]) => `  ${JSON.stringify(name)}: [\n${list.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`)
  .join(",\n");
const montraBody = `  "montra": [\n${montra.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`;
await Bun.write(OUT, `{\n  "meta": ${JSON.stringify(meta)},\n${body},\n${montraBody}\n}\n`);
console.log(`wrote ${Object.values(rows).reduce((n, l) => n + l.length, 0)} vectors to contracts/test/vectors/v4.json`);
