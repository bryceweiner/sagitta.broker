// Writes contracts/test/vectors/relayed.json, the shared vectors that pin src/relayed.ts to the relay contracts
// (contracts/test/unit/RelayedVectors.t.sol replays them in Solidity; src/relayed.test.ts in TypeScript):
// - digests: (feed, chainId, answer, observedAt, ref, flags, poster) → the EIP-712 Post digest (RelayedFeed.postDigest);
// - signatures: test keys' signatures of a digest, packed as post() takes them (SignerSet.verify accepts them);
// - answers: a price literal → its answer at 18 decimals → FeedMath.tickWad, equal to the literal's own tick;
// - rounds: a feed's posted rounds → each round's storage slot and word (the signer reads a round's ref there);
// - flagRule: a relayed round's maturity time (FeedReading.next: obs − FEED_LAG, or the last time under CLOSURE) and
//   whether its move applies unpaid (MarketCore._apply: STEP and a step's size);
// - pool: memecoin pool readings (docs/params-elysium.md, "Memecoins"): the origins' ids and the pool feeds' source words
//   and descriptions (Registry.listPoolFeed lists each on the real Registry), the readings (each mark's tick from its
//   price, the truncated mean, the answer by expWad and the tick the Market reads back), the answer's bounds, the
//   maturity time of every feed class (FeedMath.maturityTime) and of a pool round through FeedReading.next (its flags
//   unread), and which round a ticket at commit c rides (T = ceil5(c + 16), checked on a Pool-class market). The
//   recorded readings come from M0's fixtures (services/box/test/fixtures/meme), each mean checked against the reading
//   the probe recorded before anything is written.
//
//   bun packages/sdk/scripts/gen-relayed-vectors.ts          (or: bun run --cwd packages/sdk relayed-vectors)
//
// The cases are deterministic: fixed edge cases plus a seeded generator. Signing is RFC 6979, so the signatures are too.
// Each section draws from the seed after the ones above it, so a section appended later leaves the earlier ones as they
// were.

import { readdirSync, readFileSync } from "node:fs";
import { ORIGIN_KEYS, ORIGINS, POOL_SOURCE_TAG, poolDescription, poolStemOf, poolWordOf, RELAYED_ORIGIN_KEYS, type RelayedOriginKey } from "@sagitta/config/origins";
import { type Address, type Hex, getAddress, keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FEED_LAG, FeedClass, LN_1_0001_WAD, MAX_SILENCE, MAX_STEP_TICK_WAD, maturityTime, POOL_LAG } from "../src/math";
import {
  answerTickWad,
  decimalTickWad,
  encodeStoredRound,
  MAX_ANSWER,
  meanTickWad,
  packSignatures,
  POOL_DECIMALS,
  POOL_GRID_S,
  POOL_MARKS,
  POOL_WINDOW_S,
  poolMarks,
  poolReading,
  poolSource,
  poolTargetOf,
  ponsTickWad,
  POST_TYPEHASH,
  postDigest,
  priceAnswer,
  pumpswapTickWad,
  relayedTime,
  roundSlotOf,
  STOCK_DECIMALS,
  type StoredRound,
  tickAnswer,
  unpaidStep,
} from "../src/relayed";

const OUT = `${import.meta.dir}/../../../contracts/test/vectors/relayed.json`;

// SplitMix64 on BigInt, the same generator as gen-vectors.ts.
const MASK64 = (1n << 64n) - 1n;
let seed = 0x7e1a7edn;
function next64(): bigint {
  seed = (seed + 0x9e3779b97f4a7c15n) & MASK64;
  let z = seed;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return z ^ (z >> 31n);
}
const below = (n: bigint): bigint => next64() % n;
function uint(bits: number): bigint {
  let r = 0n;
  for (let i = 0; i < bits; i += 64) r = (r << 64n) | next64();
  return r & ((1n << BigInt(bits)) - 1n);
}
/** A random address above the precompiles (vm.etch puts a feed there). */
const addr = (): Address => getAddress(`0x${(uint(160) | (1n << 156n)).toString(16).padStart(40, "0")}`);

const U32_MAX = (1n << 32n) - 1n;
const U56_MAX = (1n << 56n) - 1n;

// ── digests ──
type DigestCase = { name: string; feed: Address; chainId: string; answer: string; observedAt: string; ref: string; flags: number; poster: Address; digest: Hex };
const digests: DigestCase[] = [];
const digest = (name: string, c: { feed: Address; chainId: bigint; answer: bigint; observedAt: bigint; ref: bigint; flags: number; poster: Address }) =>
  digests.push({ name, feed: c.feed, chainId: c.chainId.toString(), answer: c.answer.toString(), observedAt: c.observedAt.toString(), ref: c.ref.toString(), flags: c.flags, poster: c.poster, digest: postDigest(c) });

const FEED = getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3");
const POSTER = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const base = { feed: FEED, chainId: 99_901n, answer: 391_052_500_000_000_000_000n, observedAt: 1_800_000_000n, ref: 468_197_806n, flags: 0, poster: POSTER };
digest("a stock reading on Elysium", base);
digest("the same round on the testnet", { ...base, chainId: 99_801n });
digest("the same round for another poster", { ...base, poster: addr() });
digest("the same round on another feed", { ...base, feed: addr() });
digest("CLOSURE", { ...base, flags: 1 });
digest("STEP", { ...base, flags: 2 });
digest("both flags", { ...base, flags: 3 });
digest("every flag bit", { ...base, flags: 255 });
digest("the smallest answer, time and ref", { ...base, answer: 1n, observedAt: 1n, ref: 0n });
digest("the largest answer, time and ref", { ...base, answer: MAX_ANSWER, observedAt: U32_MAX, ref: U56_MAX });
digest("a copied Chainlink round (8 decimals, its round id)", { ...base, answer: 9_312_345_678_901n, ref: 123_456_789n, flags: 2 });
digest("a local node", { ...base, chainId: 31_337n });
for (let i = 0; i < 40; i++) {
  digest(`seeded ${i}`, {
    feed: addr(),
    chainId: [99_901n, 99_801n, 31_337n, 1n, uint(32) + 1n][Number(below(5n))]!,
    answer: (uint(127) % MAX_ANSWER) + 1n,
    observedAt: (uint(32) % U32_MAX) + 1n,
    ref: uint(56),
    flags: Number(uint(8)),
    poster: addr(),
  });
}

// ── signatures (test keys only: anvil's well-known accounts and small scalars) ──
const KEYS: Hex[] = [
  "0x00000000000000000000000000000000000000000000000000000000000a11ce",
  "0x0000000000000000000000000000000000000000000000000000000000000b0b",
  "0x00000000000000000000000000000000000000000000000000000000000ca401",
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
];
type SigCase = { name: string; digest: Hex; keys: Hex[]; signers: Address[]; sigs: Hex };
const signatures: SigCase[] = [];
for (const [name, keys, d] of [
  ["one signer", [KEYS[0]!], digests[0]!.digest],
  ["two signers, packed in ascending order whatever order they come in", [KEYS[1]!, KEYS[0]!], digests[1]!.digest],
  ["three signers", [KEYS[2]!, KEYS[3]!, KEYS[0]!], digests[4]!.digest],
] as const) {
  const accounts = keys.map((k) => privateKeyToAccount(k));
  const sigs = await Promise.all(accounts.map(async (a) => ({ signer: a.address, signature: await a.sign({ hash: d }) })));
  const packed = packSignatures(sigs);
  const signers = [...accounts.map((a) => a.address)].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  signatures.push({ name, digest: d, keys: [...keys], signers, sigs: packed });
}

// ── answers: price text → answer → tick ──
type AnswerCase = { price: string; answer: string; tickWad: string };
const answers: AnswerCase[] = [];
const literals = ["391.0525", "1", "0.000001", "1.2e-7", "184467.44073709551615", "0.000000000000000001", "2", "100", "0.1", "33.3333333333333333333", "5e2", "7.25E-3", "123456789012.000000000000000001"];
for (let i = 0; i < 30; i++) {
  const whole = below(1_000_000n);
  const frac = uint(64).toString().padStart(20, "0").slice(0, Number(below(19n)) + 1);
  literals.push(`${whole}.${frac}`);
}
for (const price of literals) {
  const answer = priceAnswer(price);
  if (answer === null) throw new Error(`no answer for ${price}`);
  const tick = answerTickWad(answer, STOCK_DECIMALS);
  if (tick === null) throw new Error(`no tick for ${price}`);
  // the plan's claim, checked here before anything is written: FeedMath's tick of the answer is the literal's own tick
  if (tick !== decimalTickWad(price)) throw new Error(`${price}: the answer's tick ${tick} is not the literal's ${decimalTickWad(price)}`);
  answers.push({ price, answer: answer.toString(), tickWad: tick.toString() });
}

// ── rounds: a feed's posted rounds and their storage words ──
type RoundCase = { n: string; answer: string; observedAt: string; postedAt: string; ref: string; flags: number; slot: Hex; word: Hex };
const rounds: RoundCase[] = [];
let t = 1_800_000_000;
for (let n = 1n; n <= 12n; n++) {
  t += 30 + Number(below(4_000n));
  const r: StoredRound = { answer: n === 3n ? MAX_ANSWER : (uint(100) % MAX_ANSWER) + 1n, observedAt: t, postedAt: t + Number(below(61n)), ref: n === 4n ? U56_MAX : uint(56), flags: [0, 1, 2, 3][Number(below(4n))]! };
  rounds.push({ n: n.toString(), answer: r.answer.toString(), observedAt: r.observedAt.toString(), postedAt: r.postedAt.toString(), ref: r.ref.toString(), flags: r.flags, slot: roundSlotOf(n), word: encodeStoredRound(r) });
  t = r.postedAt;
}

// ── the flag rule: a relayed round's time and whether its move pays ──
type TimeCase = { obs: string; lastObs: string; lastTime: string; flags: number; time: string };
type StepCase = { flags: number; du: string; unpaid: boolean };
const times: TimeCase[] = [];
const steps: StepCase[] = [];
const time = (obs: bigint, lastObs: bigint, lastTime: bigint, flags: number) => times.push({ obs: obs.toString(), lastObs: lastObs.toString(), lastTime: lastTime.toString(), flags, time: relayedTime(obs, lastTime, flags, FeedClass.Crypto).toString() });
time(1_800_000_100n, 1_800_000_000n, 1_799_999_940n, 0);
time(1_800_000_100n, 1_800_000_000n, 1_799_999_940n, 1);
time(1_800_000_100n, 1_800_000_000n, 1_799_999_940n, 2);
time(1_800_000_100n, 1_800_000_000n, 1_799_999_940n, 3);
time(1_800_090_000n, 1_800_000_000n, 1_799_999_940n, 0); // a long silence closes nothing
time(1_800_090_000n, 1_800_000_000n, 1_799_999_940n, 0x81);
time(61n, 0n, 0n, 0);
time(59n, 0n, 0n, 0);
for (let i = 0; i < 12; i++) {
  const lastObs = 1_800_000_000n + uint(24);
  const obs = lastObs + 1n + uint(18);
  time(obs, lastObs, lastObs - 60n - uint(8), Number(uint(8)));
}
const step = (flags: number, du: bigint) => steps.push({ flags, du: du.toString(), unpaid: unpaidStep(flags, du, FeedClass.Crypto) });
for (const flags of [0, 1, 2, 3, 0x82]) for (const du of [0n, 1n, MAX_STEP_TICK_WAD - 1n, MAX_STEP_TICK_WAD, -MAX_STEP_TICK_WAD, -MAX_STEP_TICK_WAD + 1n, 10n * MAX_STEP_TICK_WAD]) step(flags, du);

// ── pool: memecoin pool readings ──
const WAD = 10n ** 18n;
const UINT256_MAX = (1n << 256n) - 1n;
const check = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`pool vectors: ${what}`);
};

// the origins and the pool feeds' source words: each relayed origin with M0's fixtures' pools, PoolFeeds.t.sol's
// bytes32(uint256(0xB0E5)) (the cast words), the zero pool and seeded pools
type SourceCase = { name: string; origin: RelayedOriginKey; originId: Hex; pool: Hex; source: Hex; stem: string; description: string };
const sources: SourceCase[] = [];
const sourceCase = (name: string, origin: RelayedOriginKey, pool: Hex, stem: string) => {
  const description = poolDescription(stem, origin);
  check(description !== null, `${name}: the stem ${stem}`);
  sources.push({ name, origin, originId: ORIGINS[origin].id, pool, source: poolSource(origin, pool), stem, description: description! });
};
const FIXTURES = `${import.meta.dir}/../../../services/box/test/fixtures/meme`;
const fixture = <T>(prefix: string): T => {
  const f = readdirSync(FIXTURES).filter((x) => x.startsWith(prefix) && x.endsWith(".json")).sort()[0];
  check(f !== undefined, `no ${prefix} fixture`);
  return JSON.parse(readFileSync(`${FIXTURES}/${f}`, "utf8")) as T;
};
type PumpFixture = {
  pool: { address: string };
  txs: Record<string, { slot: number; blockTime: number }>;
  marks: { m: number; num: string | null; den: string | null; tickWad: string | null }[];
  readings: { w15: { T: number; tickWad: string }[] };
};
type PonsFixture = { poolId: Hex; marks: { tau: number; tick: number; block: { number: number } }[]; readings: { w15: { T: number; tickWad: string }[] } };
const pump = fixture<PumpFixture>("pumpswap-");
const pons = fixture<PonsFixture>("pons-");
const pumpWord = poolWordOf("solana", pump.pool.address);
check(pumpWord !== null, "the PumpSwap fixture's pool account");
const B0E5 = toHex(0xb0e5n, { size: 32 });
sourceCase("M0's PumpSwap pool (a pump.fun graduate, WSOL)", "solana", pumpWord as Hex, "BONK");
sourceCase("M0's Pons V2 pool (native ETH)", "robinhood", pons.poolId.toLowerCase() as Hex, "HEY");
sourceCase("PoolFeeds.t.sol's pool on Solana (cast: 0x0ff4e8bc...)", "solana", B0E5, "BONK");
sourceCase("the same pool word on Robinhood Chain (cast: 0xe6a00073...)", "robinhood", B0E5, "BONK");
sourceCase("the zero pool", "solana", toHex(0n, { size: 32 }), "A");
sourceCase("the all-ones pool, the longest stem", "robinhood", toHex(UINT256_MAX, { size: 32 }), "ABCDEFGHIJKL");
check(sources[2]!.source === "0x0ff4e8bc7be2a272cba254a954f8afe03744c9133e618e379e4636aa72704f85", "cast's Solana word");
check(sources[3]!.source === "0xe6a00073f1208cdf1750c8783c6cf1c8e1836e6b7882d2edcff48d8b86ed4403", "cast's Robinhood Chain word");
const STEM_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
for (let i = 0; i < 12; i++) {
  const stem = Array.from({ length: 1 + Number(below(12n)) }, () => STEM_CHARS[Number(below(BigInt(STEM_CHARS.length)))]).join("");
  sourceCase(`seeded ${i}`, RELAYED_ORIGIN_KEYS[i % 2]!, toHex(uint(256), { size: 32 }), stem);
}

// the description's stem rule (Registry._poolStem): what lists, and what is refused, on each origin
type DescriptionCase = { name: string; origin: RelayedOriginKey; originId: Hex; description: string; stem: string; ok: boolean };
const descriptions: DescriptionCase[] = [];
const stemRule = (name: string, origin: RelayedOriginKey, description: string) => {
  const stem = poolStemOf(description, origin);
  descriptions.push({ name, origin, originId: ORIGINS[origin].id, description, stem: stem ?? "", ok: stem !== null });
};
stemRule("a Pump.fun coin", "solana", "BONK / SOL");
stemRule("a Pons coin", "robinhood", "HEY / ETH");
stemRule("lower case and digits", "solana", "pepe2 / SOL");
stemRule("one character", "robinhood", "A / ETH");
stemRule("twelve characters", "solana", "ABCDEFGHIJKL / SOL");
stemRule("thirteen characters", "solana", "ABCDEFGHIJKLM / SOL");
stemRule("the other origin's quote", "solana", "BONK / ETH");
stemRule("the other origin's quote", "robinhood", "BONK / SOL");
stemRule("the quote in lower case", "solana", "BONK / sol");
stemRule("no spaces", "solana", "BONK/SOL");
stemRule("a space in the stem", "robinhood", "HE Y / ETH");
stemRule("a dash in the stem", "solana", "BO-NK / SOL");
stemRule("a leading space", "solana", " BONK / SOL");
stemRule("no stem", "robinhood", " / ETH");
stemRule("a stock's quote", "solana", "BONK / USD");
stemRule("a letter outside ASCII", "solana", "BÖNK / SOL");
for (const d of descriptions) check(d.ok === (poolDescription(d.stem, d.origin) === d.description), `the description rule both ways: ${d.description}`);

// the readings
type ReadingCase = { name: string; origin: string; round: string; ref: string; marks: string[]; nums: string[]; dens: string[]; ticks: string[]; meanTickWad: string; answer: string; answerTickWad: string };
const readings: ReadingCase[] = [];
const reading = (name: string, origin: string, T: number, ref: bigint, marks: bigint[], from: { nums?: bigint[]; dens?: bigint[]; ticks?: number[] } = {}) => {
  const r = poolReading(T, poolMarks(T).map((m, k) => ({ m, tickWad: marks[k]!, ref })));
  check(!("refused" in r), `${name}: ${"refused" in r ? r.refused : ""}`);
  if ("refused" in r) return;
  const tick = answerTickWad(r.answer, POOL_DECIMALS);
  check(tick !== null, `${name}: the answer's tick`);
  // the Market reads the answer back to the mean, within the answer's own rounding (about 1e4 / answer ticks): the coin's
  // price in its quote, rising with it
  const off = tick! - r.meanTickWad;
  check((off < 0n ? -off : off) <= 10n ** 22n / r.answer + 10n ** 6n, `${name}: the answer's tick ${tick} is far from the mean ${r.meanTickWad}`);
  readings.push({
    name,
    origin,
    round: String(T),
    ref: ref.toString(),
    marks: marks.map(String),
    nums: (from.nums ?? []).map(String),
    dens: (from.dens ?? []).map(String),
    ticks: (from.ticks ?? []).map(String),
    meanTickWad: r.meanTickWad.toString(),
    answer: r.answer.toString(),
    answerTickWad: tick!.toString(),
  });
};
// M0's recorded readings: each mark's price from the PumpSwap fixture's ratio, the Pons fixture's proven tick
const slotAt = (T: number) => Object.values(pump.txs).filter((t) => t.blockTime <= T).reduce((s, t) => Math.max(s, t.slot), 0);
for (const w of pump.readings.w15) {
  const marks = poolMarks(w.T).map((m) => pump.marks.find((x) => x.m === m)!);
  const nums = marks.map((x) => BigInt(x.num!));
  const dens = marks.map((x) => BigInt(x.den!));
  const ticks = marks.map((x, k) => {
    const t = pumpswapTickWad(nums[k]!, dens[k]!);
    check(t !== null && t.toString() === x.tickWad, `the PumpSwap fixture's mark ${x.m}`);
    return t!;
  });
  check(meanTickWad(ticks).toString() === w.tickWad, `the PumpSwap fixture's reading at ${w.T}`);
  reading(`M0's PumpSwap reading at ${w.T}`, "solana", w.T, BigInt(slotAt(w.T)), ticks, { nums, dens });
}
for (const w of pons.readings.w15) {
  const marks = poolMarks(w.T).map((m) => pons.marks.find((x) => x.tau === m)!);
  const ticks = marks.map((x) => ponsTickWad(x.tick));
  check(meanTickWad(ticks).toString() === w.tickWad, `the Pons fixture's reading at ${w.T}`);
  reading(`M0's Pons reading at ${w.T}`, "robinhood", w.T, BigInt(marks[2]!.block.number), ticks, { ticks: marks.map((x) => x.tick) });
}
const T0 = 1_800_000_000;
const flat = -95_101_658_402_770_849_363_360n;
reading("a flat pool: three equal marks", "solana", T0, 475_798_410n, [flat, flat, flat]);
reading("a negative mean truncates toward zero", "solana", T0 + 5, 1n, [-100n * WAD - 1n, -100n * WAD, -100n * WAD]);
reading("a positive mean truncates toward zero", "robinhood", T0 + 10, 2n, [100n * WAD + 1n, 100n * WAD, 100n * WAD]);
reading("a push held on one mark moves a third of a reading", "solana", T0 + 15, 3n, [flat, flat, flat + 3_000n * WAD]);
reading("price 1: tick 0", "robinhood", T0 + 20, 4n, [0n, 0n, 0n]);
reading("a Pons move between marks", "robinhood", T0 + 25, 126_596_517n, [ponsTickWad(182_507), ponsTickWad(182_507), ponsTickWad(182_206)], { ticks: [182_507, 182_507, 182_206] });
for (let i = 0; i < 16; i++) {
  // a Pump.fun pool: 1 to 100,000 SOL against 1M to 1B coins (6 decimals), each mark a little apart
  const nums = [0, 1, 2].map(() => 10n ** 9n + (uint(64) % (10n ** 14n)));
  const dens = [0, 1, 2].map(() => 10n ** 12n + (uint(64) % (10n ** 15n)));
  const ticks = nums.map((n, k) => pumpswapTickWad(n, dens[k]!)!);
  reading(`seeded PumpSwap ${i}`, "solana", T0 + 100 + 5 * i, uint(40), ticks, { nums, dens });
}
for (let i = 0; i < 16; i++) {
  const ticks = [0, 1, 2].map(() => Number(uint(20) % 600_001n) - 300_000);
  reading(`seeded Pons ${i}`, "robinhood", T0 + 400 + 5 * i, uint(40), ticks.map(ponsTickWad), { ticks });
}
for (let i = 0; i < 12; i++) {
  const marks = [0, 1, 2].map(() => (uint(80) % (800_000n * WAD)) - 400_000n * WAD);
  reading(`seeded ticks ${i}`, i % 2 ? "robinhood" : "solana", T0 + 700 + 5 * i, uint(40), marks);
}

// the answer's bounds: the smallest mean tick with a positive answer, the largest whose answer fits int128, and their
// neighbours, found by bisection on the kernel's expWad (monotonic)
const MAX_TICK_WAD = 887_272n * WAD;
/** The smallest t in [lo, hi] with ok(t), where ok is false and then true along the range. */
const firstTrue = (ok: (t: bigint) => boolean, lo: bigint, hi: bigint): bigint => {
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    if (ok(mid)) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
};
/** The largest t in [lo, hi] with ok(t), where ok is true and then false along the range. */
const lastTrue = (ok: (t: bigint) => boolean, lo: bigint, hi: bigint): bigint => {
  while (lo < hi) {
    const mid = lo + (hi - lo + 1n) / 2n;
    if (ok(mid)) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
};
const floorTick = firstTrue((t) => tickAnswer(t) > 0n, -MAX_TICK_WAD, 0n);
const ceilTick = lastTrue((t) => tickAnswer(t) <= MAX_ANSWER, 0n, MAX_TICK_WAD);
check(tickAnswer(floorTick) === 1n && tickAnswer(floorTick - 1n) === 0n, `the floor ${floorTick}`);
check(tickAnswer(ceilTick) <= MAX_ANSWER && tickAnswer(ceilTick + 1n) > MAX_ANSWER, `the ceiling ${ceilTick}`);
type BoundCase = { tickWad: string; answer: string; postable: boolean };
const bounds: BoundCase[] = [];
for (const t of [-MAX_TICK_WAD, floorTick - 1n, floorTick, floorTick + 1n, 0n, ceilTick - 1n, ceilTick, ceilTick + 1n, MAX_TICK_WAD]) {
  const a = tickAnswer(t);
  bounds.push({ tickWad: t.toString(), answer: a.toString(), postable: a > 0n && a <= MAX_ANSWER });
}
reading("the lowest postable mean", "solana", T0 + 900, 5n, [floorTick, floorTick, floorTick]);
reading("the highest postable mean", "robinhood", T0 + 905, 6n, [ceilTick, ceilTick, ceilTick]);

// what is refused (the TypeScript side states it; a refused round is never signed)
type RefusedCase = { name: string; round: string; marks: { m: string; tickWad: string | null }[]; why: string };
const refusals: RefusedCase[] = [];
const refuse = (name: string, T: number, marks: { m: number; tickWad: bigint | null }[], why: RegExp) => {
  const r = poolReading(T, marks.map((x) => ({ ...x, ref: 0n })));
  check("refused" in r && why.test(r.refused), `${name}: ${"refused" in r ? r.refused : "not refused"}`);
  refusals.push({ name, round: String(T), marks: marks.map((x) => ({ m: String(x.m), tickWad: x.tickWad === null ? null : x.tickWad.toString() })), why: "refused" in r ? r.refused : "" });
};
const at = (T: number, ticks: (bigint | null)[]) => [T - 10, T - 5, T].map((m, k) => ({ m, tickWad: ticks[k]! }));
refuse("a round off the grid", T0 + 3, at(T0 + 3, [0n, 0n, 0n]), /multiple of 5/);
refuse("two marks", T0, at(T0, [0n, 0n, 0n]).slice(1), /reads the marks/);
refuse("the marks out of order", T0, at(T0, [0n, 0n, 0n]).reverse(), /reads the marks/);
refuse("a mark off the grid", T0, [{ m: T0 - 11, tickWad: 0n }, ...at(T0, [0n, 0n, 0n]).slice(1)], /reads the marks/);
refuse("an unpriced mark", T0, at(T0, [0n, null, 0n]), /has no price/);
refuse("a tick past the bound", T0, at(T0, [0n, MAX_TICK_WAD + 1n, 0n]), /past the bound/);
refuse("an answer of 0", T0, at(T0, [floorTick - 1n, floorTick - 1n, floorTick - 1n]), /answer 0 is not in/);
refuse("an answer past int128", T0, at(T0, [ceilTick + 1n, ceilTick + 1n, ceilTick + 1n]), /is not in \(0, int128 max\]/);

// the maturity time of every feed class (FeedMath.maturityTime)
type MaturityCase = { feedClass: number; obs: string; lastObs: string; time: string };
const maturity: MaturityCase[] = [];
const mature = (cls: FeedClass, obs: bigint, lastObs: bigint) => maturity.push({ feedClass: cls, obs: obs.toString(), lastObs: lastObs.toString(), time: maturityTime(cls, obs, lastObs).toString() });
const t1 = 1_796_049_875n; // the Pons fixture's first reading
for (const cls of [FeedClass.Crypto, FeedClass.Equity24x5, FeedClass.Pool]) {
  for (const gap of [0n, 1n, 5n, 14n, 15n, 16n, 59n, 60n, 61n, 3_600n, MAX_SILENCE - 1n, MAX_SILENCE, MAX_SILENCE + 1n, 86_400n]) mature(cls, t1 + gap, t1);
  for (const obs of [0n, 14n, 15n, 16n, 59n, 60n, 61n]) mature(cls, obs, 0n);
  mature(cls, t1 - 1n, t1);
  mature(cls, UINT256_MAX, 0n);
  mature(cls, UINT256_MAX, UINT256_MAX - MAX_SILENCE - 1n);
}
for (let i = 0; i < 24; i++) {
  const last = uint(40);
  mature(([FeedClass.Crypto, FeedClass.Equity24x5, FeedClass.Pool] as const)[i % 3]!, last + (uint(20) % 100_000n), last);
}

// a pool round's time through FeedReading.next: obs − 15 whatever its flags (they are not read)
type PoolTimeCase = { obs: string; lastObs: string; lastTime: string; flags: number; time: string };
const times2: PoolTimeCase[] = [];
const poolTime = (obs: bigint, lastObs: bigint, lastTime: bigint, flags: number) =>
  times2.push({ obs: obs.toString(), lastObs: lastObs.toString(), lastTime: lastTime.toString(), flags, time: relayedTime(obs, lastTime, flags, FeedClass.Pool).toString() });
for (const flags of [0, 1, 2, 3, 0x81, 255]) poolTime(t1 + 5n, t1, t1 - 15n, flags);
poolTime(t1 + 90_000n, t1, t1 - 15n, 1); // a long silence and CLOSURE: still obs − 15
poolTime(16n, 0n, 0n, 0);
poolTime(15n, 0n, 0n, 0);
poolTime(14n, 0n, 0n, 1);
for (let i = 0; i < 10; i++) {
  const lastObs = 1_800_000_000n + uint(24);
  poolTime(lastObs + 1n + (uint(16) % 600n), lastObs, lastObs - 15n - (uint(8) % 30n), Number(uint(8)));
}

// which round a ticket at commit c rides: T = ceil5(c + 16), and the round before it would not mature it
type TicketCase = { commit: string; round: string; marks: string[]; time: string; before: string };
const tickets: TicketCase[] = [];
const ticket = (c: number) => {
  const T = poolTargetOf(c);
  const time = maturityTime(FeedClass.Pool, BigInt(T), 0n);
  const before = maturityTime(FeedClass.Pool, BigInt(T - POOL_GRID_S), 0n);
  check(T % POOL_GRID_S === 0 && time > BigInt(c) && before <= BigInt(c) && T - 10 >= c + 6 && T - 10 <= c + 10, `the ticket at ${c}`);
  tickets.push({ commit: String(c), round: String(T), marks: poolMarks(T).map(String), time: time.toString(), before: before.toString() });
};
// every commit after the contracts' fixture start (T0), so RelayedVectors.t.sol replays each on a market listed there
for (let k = 0; k < 10; k++) ticket(T0 + 100 + k);
for (const c of [T0 + 299, T0 + 300, T0 + 304]) ticket(c);
for (let i = 0; i < 8; i++) ticket(T0 + 1_000 + Number(uint(12)));

const pool = {
  constants: {
    grid: String(POOL_GRID_S),
    marks: String(POOL_MARKS),
    window: String(POOL_WINDOW_S),
    poolLag: POOL_LAG.toString(),
    feedLag: FEED_LAG.toString(),
    decimals: String(POOL_DECIMALS),
    tag: POOL_SOURCE_TAG,
    ln: LN_1_0001_WAD.toString(),
    maxAnswer: MAX_ANSWER.toString(),
  },
  origins: ORIGIN_KEYS.map((k) => ({ key: k, caip2: ORIGINS[k].caip2, id: ORIGINS[k].id })),
  sources,
  descriptions,
  readings,
  bounds,
  refusals,
  maturity,
  times: times2,
  tickets,
};
for (const o of pool.origins) check(o.id === keccak256(toHex(o.caip2)), `the origin ${o.key}`);

const out = {
  meta: {
    generator: "packages/sdk/scripts/gen-relayed-vectors.ts (bun)",
    format: "Integers are decimal strings; addresses EIP-55; digests, slots and words 32-byte hex.",
  },
  typehash: POST_TYPEHASH,
  digests,
  signatures,
  answers,
  rounds,
  flagRule: { times, steps },
  pool,
};
await Bun.write(OUT, `${JSON.stringify(out, null, 1)}\n`);
console.log(`wrote ${digests.length} digests, ${signatures.length} signature sets, ${answers.length} answers, ${rounds.length} rounds and ${times.length + steps.length} flag-rule cases to contracts/test/vectors/relayed.json`);
console.log(
  `pool: ${sources.length} source words, ${descriptions.length} descriptions, ${readings.length} readings (${pump.readings.w15.length + pons.readings.w15.length} recorded), ${bounds.length} bounds, ${refusals.length} refusals, ${maturity.length} maturity times, ${times2.length} pool round times, ${tickets.length} tickets`,
);
