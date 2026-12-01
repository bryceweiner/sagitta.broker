// relayed.ts against the shared vectors (contracts/test/vectors/relayed.json, which RelayedVectors.t.sol replays on the
// contracts) and its own rules: price text to answer exactly, the packing SignerSet reads, the stored round's word.
import { describe, expect, test } from "bun:test";
import { ORIGINS, poolDescription, poolStemOf, type RelayedOriginKey } from "@sagitta/config/origins";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { type Address, encodeAbiParameters, type Hex, keccak256, recoverAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import vectors from "../../../contracts/test/vectors/relayed.json";
import { base58Decode, base58Encode, pubkeyBytes } from "./base58";
import { expWad, FEED_LAG, FeedClass, feedTickWad, LN_1_0001_WAD, maturityTime, POOL_LAG, WAD } from "./math";
import {
  accountOfSource,
  answerTickWad,
  ceilGrid,
  decimalAnswer,
  decimalRatio,
  decimalTickWad,
  decodeStoredRound,
  encodeStoredRound,
  HYPE_USD,
  hypeAnswer,
  hypeRoundDue,
  labelSource,
  MAX_ANSWER,
  meanTickWad,
  moveBps,
  packSignatures,
  POOL_DECIMALS,
  POOL_GRID_S,
  POOL_MARKS,
  POOL_WINDOW_S,
  poolMarks,
  poolPrice,
  poolReading,
  poolSource,
  poolTargetOf,
  ponsTickWad,
  POST_TYPEHASH,
  postDigest,
  postProblem,
  priceAnswer,
  priceTickWad,
  pumpswapTickWad,
  READING_FLAGS,
  relayedTime,
  roundIdOf,
  roundNumberOf,
  roundSlotOf,
  sourceOf,
  tickAnswer,
  unpackSignatures,
  unpaidStep,
} from "./relayed";

describe("the shared vectors", () => {
  test("every Post digest: RelayedFeed's EIP-712 domain (name, version, chain, feed) and struct", () => {
    expect(POST_TYPEHASH).toBe(vectors.typehash as Hex);
    expect(vectors.digests.length).toBeGreaterThan(40);
    for (const c of vectors.digests) {
      const got = postDigest({ feed: c.feed as Address, chainId: BigInt(c.chainId), answer: BigInt(c.answer), observedAt: BigInt(c.observedAt), ref: BigInt(c.ref), flags: c.flags, poster: c.poster as Address });
      expect(got, c.name).toBe(c.digest as Hex);
    }
  });

  test("a digest binds every field: chain, feed, poster, answer, time, ref and flags each change it", () => {
    const d = new Set(vectors.digests.slice(0, 8).map((c) => c.digest));
    expect(d.size).toBe(8);
    // each field changed alone, from the first vector
    const c = vectors.digests[0]!;
    const base = { feed: c.feed as Address, chainId: BigInt(c.chainId), answer: BigInt(c.answer), observedAt: BigInt(c.observedAt), ref: BigInt(c.ref), flags: c.flags, poster: c.poster as Address };
    expect(postDigest(base)).toBe(c.digest as Hex);
    const variants = [
      { chainId: base.chainId + 1n },
      { feed: "0x0000000000000000000000000000000000000fee" as Address },
      { poster: "0x0000000000000000000000000000000000000bad" as Address },
      { answer: base.answer + 1n },
      { observedAt: base.observedAt + 1n },
      { ref: base.ref + 1n },
      { flags: base.flags ^ READING_FLAGS.STEP },
    ];
    const all = new Set([c.digest, ...variants.map((v) => postDigest({ ...base, ...v }))]);
    expect(all.size).toBe(variants.length + 1);
  });

  test("signatures: each key's, packed in ascending signer order whatever order they come in; each recovers its signer", async () => {
    for (const c of vectors.signatures) {
      const accounts = c.keys.map((k) => privateKeyToAccount(k as Hex));
      const sigs = await Promise.all(accounts.map(async (a) => ({ signer: a.address, signature: await a.sign({ hash: c.digest as Hex }) })));
      expect(packSignatures(sigs), c.name).toBe(c.sigs as Hex);
      expect(packSignatures([...sigs].reverse())).toBe(c.sigs as Hex);
      const parts = unpackSignatures(c.sigs as Hex);
      expect(await Promise.all(parts.map((signature) => recoverAddress({ hash: c.digest as Hex, signature })))).toEqual(c.signers as Address[]);
    }
  });

  test("answers: the literal's answer exactly, and FeedMath's tick of it is the literal's own tick", () => {
    for (const c of vectors.answers) {
      expect(priceAnswer(c.price), c.price).toBe(BigInt(c.answer));
      expect(answerTickWad(BigInt(c.answer), 18)).toBe(BigInt(c.tickWad));
      expect(decimalTickWad(c.price)).toBe(BigInt(c.tickWad));
    }
  });

  test("rounds: each round's slot, and its word decoded back to the round", () => {
    for (const c of vectors.rounds) {
      expect(roundSlotOf(BigInt(c.n))).toBe(c.slot as Hex);
      const r = decodeStoredRound(c.word as Hex);
      expect(r).toEqual({ answer: BigInt(c.answer), observedAt: Number(c.observedAt), postedAt: Number(c.postedAt), ref: BigInt(c.ref), flags: c.flags });
      expect(encodeStoredRound(r)).toBe(c.word as Hex);
    }
  });
});

describe("price text to answer", () => {
  test("exact integers, never a float: floor(price × 1e18) of the literal as Jupiter wrote it", () => {
    expect(priceAnswer("0.1")).toBe(100_000_000_000_000_000n);
    expect(priceAnswer("1.2e-7")).toBe(120_000_000_000n);
    expect(priceAnswer("7.25E-3")).toBe(7_250_000_000_000_000n);
    expect(priceAnswer("33.3333333333333333339")).toBe(33_333_333_333_333_333_333n);
    expect(priceAnswer("391.0525")).toBe(391_052_500_000_000_000_000n);
    expect(decimalRatio("391.0525")).toEqual({ num: 3_910_525n, den: 10_000n });
  });

  test("no answer for what is not a positive decimal a round can hold", () => {
    for (const bad of ["", "-1", "1,5", "NaN", "0", "0.0", "1e400", "0.0000000000000000001", "abc", "1.2.3"]) expect(priceAnswer(bad), bad).toBeNull();
    expect(priceAnswer(`${MAX_ANSWER / 10n ** 18n + 1n}`)).toBeNull();
  });

  test("a round's fields: positive answers up to int128's max, uint32 times, uint56 refs, uint8 flags", () => {
    const ok = { answer: 1n, observedAt: 1, ref: 0n, flags: READING_FLAGS.CLOSURE | READING_FLAGS.STEP };
    expect(postProblem(ok)).toBeNull();
    expect(postProblem({ ...ok, answer: 0n })).toContain("answer");
    expect(postProblem({ ...ok, answer: MAX_ANSWER + 1n })).toContain("answer");
    expect(postProblem({ ...ok, observedAt: 2 ** 32 })).toContain("observedAt");
    expect(postProblem({ ...ok, ref: 1n << 56n })).toContain("ref");
    expect(postProblem({ ...ok, flags: 256 })).toContain("flags");
    expect(() => postDigest({ ...ok, feed: vectors.digests[0]!.feed as Address, chainId: 1, poster: vectors.digests[0]!.poster as Address, answer: 0n })).toThrow(RangeError);
  });
});

describe("sources, signatures and round ids", () => {
  test("a stock mint or a Chainlink feed account is the feed's source, its 32 bytes, both ways", () => {
    for (const account of [SOL_STOCK_TOKENS[0]!.mint, SOL_CHAINLINK_FEEDS[0]!.feed, "11111111111111111111111111111111"]) {
      const s = sourceOf(account);
      expect(s).toMatch(/^0x[0-9a-f]{64}$/);
      expect(accountOfSource(s)).toBe(account);
    }
    expect(sourceOf("11111111111111111111111111111111")).toBe(`0x${"00".repeat(32)}`);
    expect(() => sourceOf("1111")).toThrow(RangeError);
    expect(() => accountOfSource("0x1234")).toThrow(RangeError);
  });

  test("base58 both ways: leading zero bytes are 1s, and characters outside the alphabet are refused", () => {
    for (let n = 0; n <= 40; n += 5) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i < 2 ? 0 : (i * 53 + n) & 255));
      expect(base58Decode(base58Encode(b))).toEqual(b);
    }
    expect(() => base58Decode("0OIl")).toThrow(RangeError);
    expect(pubkeyBytes(SOL_STOCK_TOKENS[1]!.mint)).toHaveLength(32);
  });

  test("packing refuses a signer twice and a signature of another length", () => {
    const a = "0x0000000000000000000000000000000000000001" as Address;
    const sig = `0x${"11".repeat(65)}` as Hex;
    expect(() => packSignatures([{ signer: a, signature: sig }, { signer: a, signature: sig }])).toThrow("twice");
    expect(() => packSignatures([{ signer: a, signature: `0x${"11".repeat(64)}` }])).toThrow("65");
    expect(() => packSignatures([])).toThrow(RangeError);
    expect(() => unpackSignatures(`0x${"11".repeat(64)}`)).toThrow(RangeError);
  });

  test("round ids are phase 1: (1 << 64) | n", () => {
    expect(roundIdOf(1n)).toBe(18_446_744_073_709_551_617n);
    expect(roundNumberOf(roundIdOf(42n))).toBe(42n);
  });
});

describe("the HYPE/USD display feed", () => {
  test("its source is keccak256 of the label, as LaunchConfig.HYPE_USD_SOURCE; 8 decimals", () => {
    // keccak256("hyperliquid:HYPE/USD"), as forge computes it for the deploy (`cast keccak`)
    expect(HYPE_USD.source).toBe(labelSource("hyperliquid:HYPE/USD"));
    expect(HYPE_USD.source).toBe("0x6e988ccbe53d6831137bda0602d0a0bd7e1bcfa4b6d6ef8f010779ee0499255f");
    expect(HYPE_USD).toMatchObject({ decimals: 8, description: "HYPE / USD" });
  });

  test("a mid is floor(mid × 1e8) in integers, never through a float", () => {
    // Hyperliquid's allMids wrote HYPE "62.8635" on 2026-11-28
    expect(hypeAnswer("62.8635")).toBe(6_286_350_000n);
    expect(hypeAnswer("0.000000019")).toBe(1n);
    expect(hypeAnswer("0.000000009")).toBeNull();
    expect(hypeAnswer("62.86359999")).toBe(6_286_359_999n);
    expect(hypeAnswer("62.863599999")).toBe(6_286_359_999n);
    expect(hypeAnswer("1e2")).toBe(10_000_000_000n);
    expect(hypeAnswer("-1")).toBeNull();
    expect(hypeAnswer("NaN")).toBeNull();
    expect(decimalAnswer("412.13", 18)).toBe(priceAnswer("412.13"));
    expect(decimalAnswer("1", 37)).toBeNull();
  });

  test("the cadence: the first round, a move of 50 bps from the last posted answer, or 3,600 s after its observation", () => {
    const last = { answer: 6_000_000_000n, observedAt: 1_000_000 };
    expect(hypeRoundDue(null, last).due).toBe(true);
    expect(moveBps(last.answer, 6_029_999_999n)).toBe(49n);
    expect(hypeRoundDue(last, { answer: 6_029_999_999n, observedAt: 1_003_599 }).due).toBe(false);
    expect(hypeRoundDue(last, { answer: 6_030_000_000n, observedAt: 1_000_001 }).due).toBe(true);
    expect(hypeRoundDue(last, { answer: 5_970_000_000n, observedAt: 1_000_001 }).due).toBe(true);
    expect(hypeRoundDue(last, { answer: 5_970_000_001n, observedAt: 1_000_001 })).toEqual({ due: false, why: "the mid moved 49 bps from the last posted answer (a round at 50), and the hourly round comes at 1003600" });
    expect(hypeRoundDue(last, { answer: last.answer, observedAt: 1_003_600 })).toEqual({ due: true, why: "3600 s since the last posted observation" });
  });
});

describe("the flag rule for previews (the shared vectors' flagRule, which the contracts replay)", () => {
  test("a relayed round's time: obs - 60, or the market's last time under CLOSURE", () => {
    expect(vectors.flagRule.times.length).toBeGreaterThan(15);
    for (const c of vectors.flagRule.times) {
      // the vectors replay a Crypto feed's reads (FeedReading.next without the Pool cache); an Equity24x5 market reads alike
      expect(relayedTime(BigInt(c.obs), BigInt(c.lastTime), c.flags, FeedClass.Crypto).toString()).toBe(c.time);
      expect(relayedTime(BigInt(c.obs), BigInt(c.lastTime), c.flags, FeedClass.Equity24x5).toString()).toBe(c.time);
    }
    expect(relayedTime(1_000n, 5n, READING_FLAGS.CLOSURE, FeedClass.Crypto)).toBe(5n);
    expect(relayedTime(1_000n, 5n, READING_FLAGS.STEP, FeedClass.Crypto)).toBe(940n);
    expect(relayedTime(30n, 5n, 0, FeedClass.Crypto)).toBe(0n);
  });

  test("a move applies unpaid only when flagged STEP and at least 2,000 ticks", () => {
    expect(vectors.flagRule.steps.length).toBeGreaterThan(30);
    for (const c of vectors.flagRule.steps) expect(unpaidStep(c.flags, BigInt(c.du), FeedClass.Crypto)).toBe(c.unpaid);
    expect(unpaidStep(READING_FLAGS.STEP, 2_000n * 10n ** 18n, FeedClass.Crypto)).toBe(true);
    expect(unpaidStep(0, 2_000n * 10n ** 18n, FeedClass.Crypto)).toBe(false);
    expect(unpaidStep(READING_FLAGS.STEP, 1_999n * 10n ** 18n, FeedClass.Crypto)).toBe(false);
  });

  test("a pool round's flags are not read: its time is obs - 15 and no move of it is unpaid; the class is required", () => {
    // the same round previewed on a Pool market and on a Crypto one: 45 s apart, CLOSURE and STEP read only on the second
    expect(relayedTime(1_000n, 5n, 0, FeedClass.Pool)).toBe(985n);
    expect(relayedTime(1_000n, 5n, 0, FeedClass.Crypto)).toBe(940n);
    expect(relayedTime(1_000n, 5n, READING_FLAGS.CLOSURE, FeedClass.Crypto)).toBe(5n);
    expect(unpaidStep(READING_FLAGS.STEP, 10_000n * WAD, FeedClass.Crypto)).toBe(true);
    expect(() => relayedTime(1_000n, 5n, 0, 3 as FeedClass)).toThrow(RangeError);
    expect(() => unpaidStep(0, 0n, undefined as unknown as FeedClass)).toThrow(RangeError);
    expect(relayedTime(1_000n, 5n, READING_FLAGS.CLOSURE, FeedClass.Pool)).toBe(985n);
    expect(relayedTime(1_000n, 5n, 0, FeedClass.Equity24x5)).toBe(940n);
    expect(relayedTime(14n, 5n, 0, FeedClass.Pool)).toBe(0n);
    expect(unpaidStep(READING_FLAGS.STEP, 10_000n * WAD, FeedClass.Pool)).toBe(false);
    expect(unpaidStep(READING_FLAGS.STEP, 10_000n * WAD, FeedClass.Equity24x5)).toBe(true);
  });
});

describe("memecoin pool readings (the shared vectors' pool, which RelayedVectors.t.sol replays on the contracts)", () => {
  const P = vectors.pool;

  test("the signed-off rule's constants: 3 marks on a 5 s grid, a 15 s window and lag, 18 decimals", () => {
    expect([POOL_GRID_S, POOL_MARKS, POOL_WINDOW_S, POOL_DECIMALS]).toEqual([5, 3, 15, 18]);
    expect([POOL_LAG, FEED_LAG]).toEqual([15n, 60n]);
    expect(P.constants).toEqual({ grid: "5", marks: "3", window: "15", poolLag: "15", feedLag: "60", decimals: "18", tag: "sagitta.pool.v1", ln: LN_1_0001_WAD.toString(), maxAnswer: MAX_ANSWER.toString() });
  });

  test("the origins' ids and every pool feed's source word, as viem encodes them", () => {
    expect(P.origins.map((o) => o.key)).toEqual(["solana", "robinhood", "elysium"]);
    for (const o of P.origins) expect(o.id).toBe(keccak256(toHex(o.caip2)));
    expect(P.sources.length).toBeGreaterThan(15);
    for (const c of P.sources) {
      const origin = c.origin as RelayedOriginKey;
      expect(c.originId).toBe(ORIGINS[origin].id);
      expect(poolSource(origin, c.pool)).toBe(c.source as Hex);
      expect(keccak256(encodeAbiParameters([{ type: "string" }, { type: "bytes32" }, { type: "bytes32" }], ["sagitta.pool.v1", c.originId as Hex, c.pool as Hex]))).toBe(c.source as Hex);
      expect(poolDescription(c.stem, origin)).toBe(c.description);
    }
  });

  test("the description's stem rule both ways, refusals included", () => {
    expect(P.descriptions.filter((d) => d.ok).length).toBeGreaterThan(3);
    expect(P.descriptions.filter((d) => !d.ok).length).toBeGreaterThan(8);
    for (const d of P.descriptions) {
      expect(poolStemOf(d.description, d.origin as RelayedOriginKey), d.description).toBe(d.ok ? d.stem : null);
      if (d.ok) expect(poolDescription(d.stem, d.origin as RelayedOriginKey)).toBe(d.description);
    }
  });

  test("each reading: every mark's tick from its price, the truncated mean, the answer by expWad, the Market's tick of it", () => {
    expect(P.readings.length).toBeGreaterThan(60);
    expect(P.readings.filter((r) => r.name.startsWith("M0's PumpSwap")).length).toBeGreaterThan(5);
    expect(P.readings.filter((r) => r.name.startsWith("M0's Pons")).length).toBeGreaterThan(5);
    for (const c of P.readings) {
      const marks = c.marks.map(BigInt);
      c.nums.forEach((n, k) => expect(pumpswapTickWad(BigInt(n), BigInt(c.dens[k]!)), c.name).toBe(marks[k]!));
      c.ticks.forEach((t, k) => expect(ponsTickWad(Number(t)), c.name).toBe(marks[k]!));
      const T = Number(c.round);
      const r = poolReading(T, poolMarks(T).map((m, k) => ({ m, tickWad: marks[k]!, ref: BigInt(c.ref) })));
      expect("refused" in r ? r.refused : null, c.name).toBeNull();
      if ("refused" in r) continue;
      expect([r.meanTickWad, r.answer, r.observedAt, r.ref, r.flags], c.name).toEqual([BigInt(c.meanTickWad), BigInt(c.answer), T, BigInt(c.ref), 0]);
      expect(meanTickWad(marks)).toBe(BigInt(c.meanTickWad));
      expect(tickAnswer(BigInt(c.meanTickWad))).toBe(BigInt(c.answer));
      expect(expWad((BigInt(c.meanTickWad) * LN_1_0001_WAD) / WAD)).toBe(BigInt(c.answer));
      expect(answerTickWad(BigInt(c.answer), 18), c.name).toBe(BigInt(c.answerTickWad));
    }
  });

  test("M0's recorded readings recompute, and the Market reads each answer back to its mean", () => {
    const flat = P.readings.find((r) => r.name === "a flat pool: three equal marks")!;
    expect(flat.answerTickWad).toBe(flat.meanTickWad);
    // the PumpSwap fixture's ratio 36.89 SOL over 497.67M raw coin units: 7.41e-5 lamports per raw unit, 7.41e-8 SOL a coin
    const pump = P.readings.find((r) => r.name.startsWith("M0's PumpSwap"))!;
    expect(Number(pump.answer) / 1e18).toBeCloseTo(36_892_313_698 / 497_670_550_627_576, 12);
    expect(poolPrice(BigInt(pump.answer), 6, 9)).toBeCloseTo(7.4129991520450e-8, 18);
    // the Pons fixture's tick 182,507: the coin in ETH is 1.0001^-182507
    const pons = P.readings.find((r) => r.name.startsWith("M0's Pons"))!;
    expect(Number(pons.answer) / 1e18).toBeCloseTo(1.0001 ** -Number(pons.ticks[0]), 15);
    expect(poolPrice(BigInt(pons.answer), 18, 18)).toBe(Number(pons.answer) / 1e18);
  });

  test("the answer's bounds: positive from -414,486.04 ticks, within int128 to +465,854.89", () => {
    expect(P.bounds).toHaveLength(9);
    for (const b of P.bounds) {
      const a = tickAnswer(BigInt(b.tickWad));
      expect(a).toBe(BigInt(b.answer));
      expect(a > 0n && a <= MAX_ANSWER).toBe(b.postable);
    }
    expect(P.bounds.map((b) => b.postable)).toEqual([false, false, true, true, true, true, true, false, false]);
  });

  test("what no round is signed for", () => {
    expect(P.refusals.length).toBe(8);
    for (const c of P.refusals) {
      const r = poolReading(Number(c.round), c.marks.map((x) => ({ m: Number(x.m), tickWad: x.tickWad === null ? null : BigInt(x.tickWad), ref: 0n })));
      expect("refused" in r ? r.refused : null, c.name).toBe(c.why);
    }
  });

  test("every class's maturity time, and a pool round's through the flag rule (its flags unread)", () => {
    expect(new Set(P.maturity.map((c) => c.feedClass))).toEqual(new Set([0, 1, 2]));
    for (const c of P.maturity) expect(maturityTime(c.feedClass as FeedClass, BigInt(c.obs), BigInt(c.lastObs)).toString()).toBe(c.time);
    for (const c of P.times) expect(relayedTime(BigInt(c.obs), BigInt(c.lastTime), c.flags, FeedClass.Pool).toString()).toBe(c.time);
    expect(P.times.some((c) => (c.flags & READING_FLAGS.CLOSURE) !== 0 && BigInt(c.time) !== BigInt(c.lastTime))).toBe(true);
  });

  test("a ticket at c rides the round at ceil5(c + 16): the first grid round that matures it, every mark 6 s or more after c", () => {
    for (const c of P.tickets) {
      const commit = Number(c.commit);
      expect(poolTargetOf(commit)).toBe(Number(c.round));
      expect(poolMarks(Number(c.round)).map(String)).toEqual(c.marks);
      expect(maturityTime(FeedClass.Pool, BigInt(c.round), 0n).toString()).toBe(c.time);
      expect(BigInt(c.time) > BigInt(commit) && BigInt(c.before) <= BigInt(commit)).toBe(true);
    }
    for (let c = 1_800_000_000; c < 1_800_000_020; c++) {
      const T = poolTargetOf(c);
      expect(T % 5).toBe(0);
      expect(T - 10 - c).toBeGreaterThanOrEqual(6);
      expect(T - 10 - c).toBeLessThanOrEqual(10);
      expect(maturityTime(FeedClass.Pool, BigInt(T), 0n) > BigInt(c)).toBe(true);
      expect(maturityTime(FeedClass.Pool, BigInt(T - 5), 0n) <= BigInt(c)).toBe(true);
    }
    expect([ceilGrid(0), ceilGrid(1), ceilGrid(5), ceilGrid(6)]).toEqual([0, 5, 5, 10]);
    expect(() => ceilGrid(-1)).toThrow(RangeError);
    expect(() => poolTargetOf(1.5)).toThrow(RangeError);
  });
});

describe("the pool kernel's own rules", () => {
  test("marks: T - 10, T - 5, T on the 5 s grid", () => {
    expect(poolMarks(1_800_000_000)).toEqual([1_799_999_990, 1_799_999_995, 1_800_000_000]);
    expect(poolMarks(10)).toEqual([0, 5, 10]);
    for (const bad of [1_800_000_003, 5, -10, 1.5]) expect(() => poolMarks(bad), String(bad)).toThrow(RangeError);
  });

  test("a Pons mark is -tick (ETH is currency0), a Pump.fun mark is quote over base; both rise with the coin", () => {
    expect(ponsTickWad(182_507)).toBe(-182_507n * WAD);
    expect(ponsTickWad(-5)).toBe(5n * WAD);
    expect(ponsTickWad(0)).toBe(0n);
    for (const bad of [887_273, -887_273, 0.5]) expect(() => ponsTickWad(bad)).toThrow(RangeError);
    // a lower tick (more ETH per coin) and a bigger quote reserve both raise the mark
    expect(ponsTickWad(182_000) > ponsTickWad(182_507)).toBe(true);
    expect(pumpswapTickWad(2n * 10n ** 10n, 10n ** 14n)! > pumpswapTickWad(10n ** 10n, 10n ** 14n)!).toBe(true);
    expect(pumpswapTickWad(10n ** 10n, 10n ** 14n)).toBe(priceTickWad(10n ** 10n, 10n ** 14n));
    // FeedMath.tickWad of floor(quote × 1e18 / base) at 18 decimals is the same tick
    expect(pumpswapTickWad(36_892_313_698n, 497_670_550_627_576n)).toBe(feedTickWad((36_892_313_698n * WAD) / 497_670_550_627_576n, 18n).tick);
    expect(pumpswapTickWad(0n, 1n)).toBeNull();
  });

  test("the mean truncates toward zero, and a higher mean gives a higher answer", () => {
    expect(meanTickWad([-31n, 0n, 0n])).toBe(-10n);
    expect(meanTickWad([31n, 0n, 0n])).toBe(10n);
    expect(meanTickWad([7n])).toBe(7n);
    expect(() => meanTickWad([])).toThrow(RangeError);
    expect(tickAnswer(0n)).toBe(WAD);
    expect(tickAnswer(1n * WAD) > tickAnswer(0n)).toBe(true);
    expect(() => tickAnswer(887_273n * WAD)).toThrow(RangeError);
  });

  test("a round: observed at T, mark T's ref, no flags", () => {
    const r = poolReading(1_800_000_000, [1_799_999_990, 1_799_999_995, 1_800_000_000].map((m, k) => ({ m, tickWad: BigInt(k) * WAD, ref: BigInt(100 + k) })));
    expect(r).toEqual({ answer: tickAnswer(WAD), observedAt: 1_800_000_000, ref: 102n, flags: 0, meanTickWad: WAD });
    expect(postProblem(r as { answer: bigint; observedAt: number; ref: bigint; flags: number })).toBeNull();
  });
});
