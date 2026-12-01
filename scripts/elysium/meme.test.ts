// The memecoin probes' recorded fixtures (services/box/test/fixtures/meme, written by bun scripts/elysium/probe.ts
// --meme --record and --finality <minutes> --record), replayed offline: each fixture's numbers recompute from what it
// carries. Nothing calls out.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { base58Decode, decodeHeader, decodeV4Slot0, poolId, v4Slots, verifyAccountProof, verifyStorageProof, type PoolKey } from "@sagitta/sdk";
import { keccak256, type Address, type Hex } from "viem";
import { summarize, type FinalitySample } from "./finality";
import { meanTick, readings, replayPumpswap } from "./meme";
import { canonicalRefusal, onCurve, poolFacts, PUMPSWAP, pumpswapCanonical, type PoolFacts, type StoredTx } from "./pumpswap";

const DIR = resolve(import.meta.dir, "../../services/box/test/fixtures/meme");
const files = readdirSync(DIR);
const load = <T>(prefix: string): [string, T][] => files.filter((f) => f.startsWith(prefix) && f.endsWith(".json")).map((f) => [f, JSON.parse(readFileSync(join(DIR, f), "utf8")) as T]);

type PumpFixture = {
  pool: { address: string; owner: string; data: string; facts: PoolFacts; canonical: { poolAuthority: string; pool: string } };
  window: { first: number; end: number };
  quoteHistory: string[];
  baseHistory: string[];
  txs: Record<string, StoredTx>;
  marks: { m: number; tickWad: string | null }[];
  readings: { w15: { T: number; tickWad: string }[]; w60: { T: number; tickWad: string }[] };
};

describe("PumpSwap fixtures", () => {
  const all = load<PumpFixture>("pumpswap-");
  test("one is recorded", () => expect(all.length).toBeGreaterThan(0));
  for (const [name, f] of all) {
    test(`${name}: the pool is the coin's canonical graduation pool`, () => {
      const facts = poolFacts(f.pool.address, f.pool.owner, Uint8Array.from(Buffer.from(f.pool.data, "base64")));
      expect(facts).toEqual(f.pool.facts);
      expect(pumpswapCanonical(f.pool.facts.mint0, f.pool.facts.mint1)).toEqual(f.pool.canonical);
      expect(canonicalRefusal(f.pool.facts, f.pool.facts.mint0, f.pool.facts.mint1)).toBeNull();
    });
    test(`${name}: every mark's price recomputes from the vaults' histories`, () => {
      const marks = replayPumpswap(f);
      expect(marks.map((x) => x.tickWad?.toString() ?? null)).toEqual(f.marks.map((x) => x.tickWad));
      const asMarks = marks.map((x) => ({ m: x.m, tickWad: x.tickWad }));
      expect(readings(asMarks, 3).map((r) => ({ T: r.T, tickWad: r.tickWad.toString() }))).toEqual(f.readings.w15);
      expect(readings(asMarks, 12).map((r) => ({ T: r.T, tickWad: r.tickWad.toString() }))).toEqual(f.readings.w60);
    });
  }
});

type PonsFixture = {
  coin: Address;
  key: PoolKey;
  poolId: Hex;
  poolManager: Address;
  marks: {
    tau: number;
    block: { number: number; hash: Hex; timestamp: number; headerRlp: Hex };
    next: { number: number; hash: Hex; timestamp: number; headerRlp: Hex };
    stateRoot: Hex;
    storageRoot: Hex;
    accountProof: Hex[];
    slot0Proof: Hex[];
    sqrtPriceX96: string;
    tick: number;
  }[];
  swaps: { block: number; tick: number }[];
  readings: { w15: { T: number; tickWad: string }[]; w60: { T: number; tickWad: string }[] };
};

describe("Pons V2 fixtures", () => {
  const all = load<PonsFixture>("pons-");
  test("one is recorded", () => expect(all.length).toBeGreaterThan(0));
  for (const [name, f] of all) {
    test(`${name}: the key is the coin's native-ETH pool and hashes to its id`, () => {
      expect(BigInt(f.key.currency0)).toBe(0n);
      expect(f.key.currency1.toLowerCase()).toBe(f.coin.toLowerCase());
      expect(poolId(f.key)).toBe(f.poolId);
    });
    test(`${name}: every mark's slot0 is proven from its header pair`, () => {
      for (const m of f.marks) {
        expect(keccak256(m.block.headerRlp)).toBe(m.block.hash.toLowerCase() as Hex);
        expect(keccak256(m.next.headerRlp)).toBe(m.next.hash.toLowerCase() as Hex);
        const b = decodeHeader(m.block.headerRlp);
        const n = decodeHeader(m.next.headerRlp);
        expect(n.items[0]!.toLowerCase()).toBe(m.block.hash.toLowerCase());
        expect(n.number).toBe(b.number + 1n);
        expect(Number(b.timestamp) <= m.tau && m.tau < Number(n.timestamp)).toBe(true);
        expect(b.stateRoot).toBe(m.stateRoot);
        const account = verifyAccountProof(b.stateRoot, f.poolManager, m.accountProof);
        expect(account?.storageRoot.toLowerCase()).toBe(m.storageRoot.toLowerCase());
        const word = verifyStorageProof(m.storageRoot, v4Slots(f.poolId).slot0, m.slot0Proof);
        expect(word.present).toBe(true);
        const s0 = decodeV4Slot0(word.value);
        expect(s0.tick).toBe(m.tick);
        expect(s0.sqrtPriceX96.toString()).toBe(m.sqrtPriceX96);
      }
    });
    test(`${name}: each proven tick is the tick of the pool's last swap at or before its block`, () => {
      for (const m of f.marks) {
        const last = f.swaps.filter((s) => s.block <= m.block.number).at(-1);
        if (last) expect(last.tick).toBe(m.tick);
      }
    });
    test(`${name}: the readings are the means of the marks' ticks (the coin in ETH: 1.0001^-tick)`, () => {
      const marks = f.marks.map((m) => ({ m: m.tau, tickWad: BigInt(-m.tick) * 10n ** 18n }));
      expect(readings(marks, 3).map((r) => ({ T: r.T, tickWad: r.tickWad.toString() }))).toEqual(f.readings.w15);
      expect(readings(marks, 12).map((r) => ({ T: r.T, tickWad: r.tickWad.toString() }))).toEqual(f.readings.w60);
    });
  }
});

type MontraFixture = {
  pools: { stage: number; graduationProgressBps: number; totalFeePips: number; sellRate: number; graduatedInSpan: boolean; earlyBuyFeeUntil: number; earlyBuyFeeWindow: number; initializedAt: number | null }[];
  sells: { ratePips: number; expectedPips: number }[];
};

describe("Montra fixtures", () => {
  const all = load<MontraFixture>("montra-");
  test("one is recorded", () => expect(all.length).toBeGreaterThan(0));
  for (const [name, f] of all) {
    test(`${name}: stage 2 and above is graduated for good; a sell pays the total fee`, () => {
      for (const p of f.pools) {
        if (p.stage >= 2) expect(p.graduationProgressBps).toBe(10_000);
        if (p.stage === 0) expect(p.graduationProgressBps).toBeLessThan(10_000);
        if (p.graduatedInSpan) expect(p.stage).toBeGreaterThanOrEqual(2);
        expect(p.sellRate).toBe(p.totalFeePips);
        if (p.earlyBuyFeeWindow > 0 && p.initializedAt !== null) expect(p.earlyBuyFeeUntil).toBe(p.initializedAt + p.earlyBuyFeeWindow);
      }
      for (const s of f.sells) expect(Math.abs(s.ratePips - s.expectedPips)).toBeLessThanOrEqual(1);
    });
  }
});

describe("finality fixtures", () => {
  const all = load<{ summary: unknown; samples: FinalitySample[] }>("finality-");
  test("one is recorded", () => expect(all.length).toBeGreaterThan(0));
  for (const [name, f] of all) test(`${name}: the summary recomputes from the samples`, () => expect(summarize(f.samples)).toEqual(f.summary as ReturnType<typeof summarize>));
});

describe("testnet v4 fixture", () => {
  const all = load<{ managers: { address: string; initializations: number }[]; montraPoolManagerHasCode: boolean }>("testnet-v4");
  test("it records the canonical-build PoolManagers and no Montra PoolManager", () => {
    expect(all.length).toBe(1);
    const f = all[0]![1];
    expect(f.managers.length).toBeGreaterThan(0);
    expect(f.montraPoolManagerHasCode).toBe(false);
  });
});

describe("pump.fun's canonical pool", () => {
  // the Solana line's HIRE pool (services/box/test/fixtures/venues-mainnet.json on origin/solana-main), its first 211 bytes
  const HIRE =
    "f19a6d0411b16dbcfd00005939bc4970f60fc36bc8c7b1422f5ebe4282839ac182769c072b789874e2ea0778b307e4c410dae473caa28ec94fccec4745145ac5588bfbb2670ff1ee90c58f069b8857feab8184fb687f634618c035dac439dc1aeb3b5598a0f000000000018186cb163e17c6a9dc8abf47e9bc0b26f615b0528dad94b10ffac803cc5eba2098e886522c1831eba7f6bdebca48e01efd8e55502c75ea1a759f693a94354f90228aec466fce2a6ba3935beedc04c7e7390c128f32effae09bf90c25cbc4700111336c59d0030000";
  test("re-derives the Solana line's HIRE pool and its pool authority", () => {
    const f = poolFacts("2U5kdozDrdgYzyGRNbTdBejGLYEeRt1FkERQmyPbV85P", PUMPSWAP.program, Buffer.from(HIRE, "hex"));
    if ("refused" in f) throw new Error(f.refused);
    expect(f.mint0).toBe("98AG3zJUawbvDnpgbDhmxpMKva43vtgPLLPSXqo1pump");
    expect(f.mint1).toBe(PUMPSWAP.wsol);
    expect(pumpswapCanonical(f.mint0, f.mint1)).toEqual({ poolAuthority: "71JM7BejsMtymHu2YdkdqFZWdMF2Rn9Ex7D58eZvMeH4", pool: "2U5kdozDrdgYzyGRNbTdBejGLYEeRt1FkERQmyPbV85P" });
    expect(canonicalRefusal(f, f.mint0, f.mint1)).toBeNull();
    expect(canonicalRefusal({ ...f, index: 1 }, f.mint0, f.mint1)).not.toBeNull();
  });
  test("the on-curve test: ed25519's base point is on the curve, a program address is not", () => {
    expect(onCurve(Buffer.from("5866666666666666666666666666666666666666666666666666666666666666", "hex"))).toBe(true);
    expect(onCurve(base58Decode("2U5kdozDrdgYzyGRNbTdBejGLYEeRt1FkERQmyPbV85P"))).toBe(false);
  });
});

describe("the averaging window", () => {
  test("the mean truncates toward zero, as Solidity's signed division", () => {
    expect(meanTick([-1n, -1n, 0n])).toBe(0n);
    expect(meanTick([5n, 5n, 6n])).toBe(5n);
  });
  test("a reading needs every one of its marks", () => {
    const marks = [0, 5, 10, 15].map((m) => ({ m, tickWad: m === 5 ? null : BigInt(m) }));
    expect(readings(marks, 3)).toEqual([]);
    expect(readings(marks, 2)).toEqual([{ T: 15, tickWad: 12n }]);
  });
});

describe("the probes read config's constants and the SDK's kernel", () => {
  test("PumpSwap's program, pump.fun's seeds and wrapped SOL are config's (the Solana line's)", async () => {
    const { LAUNCHPADS, VENUES, WSOL } = await import("@sagitta/config/solana");
    expect(PUMPSWAP).toEqual({ program: VENUES.pumpswap.program, pumpFun: LAUNCHPADS.pumpFun.program, poolAuthoritySeed: "pool-authority", poolSeed: "pool", wsol: WSOL.mint });
  });
  test("Montra's stages are config's, in LaunchHook.Stage's order", async () => {
    const { MONTRA_STAGE } = await import("@sagitta/config/elysium");
    const { MONTRA_STAGES } = await import("./meme");
    expect<string[]>([...MONTRA_STAGES]).toEqual(Object.keys(MONTRA_STAGE));
    expect(MONTRA_STAGES.map((_, i) => i)).toEqual(Object.values(MONTRA_STAGE));
  });
  test("each recorded 15 s reading is the SDK's pool reading of its three marks", async () => {
    const { poolMarks, poolReading } = await import("@sagitta/sdk");
    for (const [name, f] of [...load<PumpFixture>("pumpswap-"), ...load<PonsFixture>("pons-")]) {
      const marks = "txs" in f ? f.marks.map((x) => ({ m: x.m, tickWad: x.tickWad === null ? null : BigInt(x.tickWad) })) : f.marks.map((x) => ({ m: x.tau, tickWad: BigInt(-x.tick) * 10n ** 18n }));
      for (const w of f.readings.w15) {
        const r = poolReading(w.T, poolMarks(w.T).map((m) => ({ m, tickWad: marks.find((x) => x.m === m)!.tickWad, ref: 0n })));
        expect("refused" in r ? r.refused : r.meanTickWad.toString(), `${name} at ${w.T}`).toBe(w.tickWad);
      }
    }
  });
});
