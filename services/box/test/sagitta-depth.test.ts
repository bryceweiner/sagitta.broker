// The manipulation cost (src/sagitta/depth.ts): a V3 pool's thinnest state of the trailing 24 h replayed from the
// indexer's record, a v4 pool's from proven samples and readings, the row's field (null on feed markets), and the
// refusals of the v4 state proof.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { pushCost } from "@sagitta/indexer";
import { costEth, costOf, DEPTH_WINDOW_S, keepSamples, proveV4State, replay, thinnest, v3Depth, v4Depth, v4WindowReadings, type ProvenV4State } from "../src/sagitta/depth";
import type { Address } from "viem";

const Q96 = 1n << 96n;
const POOL = "0x00000000000000000000000000000000000000a1" as Address;
const WETH = "0x00000000000000000000000000000000000000e1";
const COIN_HI = "0x00000000000000000000000000000000000000f1"; // sorts above WETH: WETH is token0
const NOW = 2_000_000_000;

/** The indexer's Uniswap V3 tables, as much of them as depth.ts reads. */
function store(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE v3_pool (address TEXT PRIMARY KEY, token0 TEXT, token1 TEXT, weth TEXT, fee INTEGER)");
  db.run("CREATE TABLE pool_swap (block_number INTEGER, log_index INTEGER, pool TEXT, ts INTEGER, sqrt_price_x96 TEXT, liquidity TEXT, tick INTEGER)");
  db.run("CREATE TABLE pool_liquidity (block_number INTEGER, log_index INTEGER, pool TEXT, ts INTEGER, kind TEXT, tick_lower INTEGER, tick_upper INTEGER, liquidity TEXT)");
  db.run("CREATE TABLE pool_depth (pool TEXT PRIMARY KEY, sqrt_price_x96 TEXT, liquidity TEXT)");
  db.run("CREATE TABLE v4_reading (oracle TEXT, tau INTEGER, sqrt_price_x96 TEXT)");
  return db;
}

const swap = (db: Database, block: number, ts: number, sqrtP: bigint, L: bigint, tick = 0) =>
  db.run("INSERT INTO pool_swap VALUES (?, 0, ?, ?, ?, ?, ?)", [block, POOL, ts, sqrtP.toString(), L.toString(), tick]);
const move = (db: Database, block: number, ts: number, kind: "mint" | "burn", L: bigint, lo = -100, hi = 100) =>
  db.run("INSERT INTO pool_liquidity VALUES (?, 1, ?, ?, ?, ?, ?, ?)", [block, POOL, ts, kind, lo, hi, L.toString()]);

describe("the thinnest state", () => {
  test("is the least L·√P with the quote as token1 and the least L/√P with it as token0, and its cost is pushCost's", () => {
    const a = { sqrtPriceX96: Q96, liquidity: 10n ** 21n };
    const b = { sqrtPriceX96: 2n * Q96, liquidity: 6n * 10n ** 20n }; // L·√P 1.2e21 > 1e21; L/√P 3e20 < 1e21
    expect(thinnest([a, b], false)).toBe(a);
    expect(thinnest([a, b], true)).toBe(b);
    expect(thinnest([], true)).toBeNull();
    for (const quoteIsToken0 of [true, false]) {
      expect(costOf(b, quoteIsToken0, 10_000)).toBe(pushCost({ wethIsToken0: quoteIsToken0, feePips: 10_000 }, b.sqrtPriceX96, b.liquidity, 100).costWei);
    }
    // the float ordering agrees with the exact costs
    const states = [a, b, { sqrtPriceX96: (3n * Q96) / 2n, liquidity: 8n * 10n ** 20n }];
    for (const q of [true, false]) {
      const exact = states.map((s) => costOf(s, q, 3_000));
      const least = exact.reduce((m, c) => (c < m ? c : m));
      expect(costOf(thinnest(states, q)!, q, 3_000)).toBe(least);
    }
  });

  test("replay applies a Mint or Burn only when its range holds the current tick, in (block, logIndex) order", () => {
    const s = (block: number, L: bigint, tick: number) => ({ block_number: block, log_index: 0, ts: block, sqrt_price_x96: Q96.toString(), liquidity: L.toString(), tick });
    const m = (block: number, kind: "mint" | "burn", L: bigint, lo: number, hi: number) => ({ block_number: block, log_index: 1, ts: block, kind, tick_lower: lo, tick_upper: hi, liquidity: L.toString() });
    const out = replay(s(1, 100n, 0), [s(3, 500n, 50)], [m(2, "burn", 60n, -10, 10), m(2, "mint", 999n, 10, 20), m(4, "burn", 600n, 0, 60)]);
    // start 100; burn in range → 40; mint out of range (tick 0 is below 10) moves nothing; swap → 500; burn in range → 0
    // (never negative)
    expect(out.map((x) => x.liquidity)).toEqual([100n, 40n, 500n, 0n]);
    // a Mint before any known swap has nothing to move
    expect(replay(null, [], [m(1, "mint", 5n, -1, 1)])).toEqual([]);
  });
});

describe("Uniswap V3: the indexer's record", () => {
  test("the cost is the trailing 24 h's thinnest state: a liquidity pull counts, an older one does not", () => {
    const db = store();
    db.run("INSERT INTO v3_pool VALUES (?, ?, ?, ?, ?)", [POOL, WETH, COIN_HI, WETH, 10_000]);
    const L = 10n ** 22n;
    swap(db, 1, NOW - DEPTH_WINDOW_S - 100, Q96, L / 10n); // thin, but before the window: only its state carries in
    swap(db, 2, NOW - DEPTH_WINDOW_S - 50, Q96, L); // the state the window opens with
    move(db, 3, NOW - 3_600, "burn", (L * 3n) / 4n); // an hour ago a pull left a quarter
    move(db, 4, NOW - 1_800, "mint", (L * 3n) / 4n); // and came back
    swap(db, 5, NOW - 60, Q96, L);
    db.run("INSERT INTO pool_depth VALUES (?, ?, ?)", [POOL, Q96.toString(), L.toString()]);
    const d = v3Depth(db, POOL, NOW)!;
    expect(d.state.liquidity).toBe(L / 4n);
    expect(d.costWei).toBe(pushCost({ wethIsToken0: true, feePips: 10_000 }, Q96, L / 4n, 100).costWei);
    // a day later the pull has left the window
    expect(v3Depth(db, POOL, NOW + DEPTH_WINDOW_S)!.state.liquidity).toBe(L);
  });

  test("null for a pool the indexer does not hold, or holds no state of, or a store without its tables", () => {
    const db = store();
    expect(v3Depth(db, POOL, NOW)).toBeNull();
    db.run("INSERT INTO v3_pool VALUES (?, ?, ?, ?, ?)", [POOL, WETH, COIN_HI, WETH, 10_000]);
    expect(v3Depth(db, POOL, NOW)).toBeNull();
    expect(v3Depth(new Database(":memory:"), POOL, NOW)).toBeNull();
  });
});

describe("Uniswap v4: proven state", () => {
  const ETH = "0x0000000000000000000000000000000000000000" as Address;
  const COIN = "0x00000000000000000000000000000000000000c0" as Address;
  const key = { currency0: ETH, currency1: COIN, fee: 10_000, tickSpacing: 200, hooks: ETH };
  const sample = (block: bigint, ts: number, sqrtPriceX96: bigint, liquidity: bigint, lpFee = 10_000): ProvenV4State => ({ blockNumber: block, ts, sqrtPriceX96, liquidity, lpFee });

  test("the least of the samples and of each reading at the newest liquidity; ETH is currency0, so a cheaper coin is thinner", () => {
    const L = 10n ** 21n;
    const s = [sample(1n, NOW - 600, Q96, 2n * L), sample(2n, NOW, Q96, L)];
    // with ETH as token0 the cost scales with L/√P: a reading at a higher √P (the coin cheaper in ETH) is thinner
    const d = v4Depth({ key, coin: COIN, readings: [2n * Q96, Q96 / 2n], samples: s })!;
    expect(d.quote).toBe(ETH);
    expect(d.quoteIsToken0).toBe(true);
    expect(d.state).toEqual({ sqrtPriceX96: 2n * Q96, liquidity: L });
    expect(d.cost).toBe(pushCost({ wethIsToken0: true, feePips: 10_000 }, 2n * Q96, L, 100).costWei);
    expect(v4Depth({ key, coin: COIN, readings: [Q96], samples: [] })).toBeNull();
    // a dynamic-fee pool pays slot0's lpFee
    const dyn = v4Depth({ key: { ...key, fee: 0x800000 }, coin: COIN, readings: [], samples: [sample(3n, NOW, Q96, L, 3_000)] })!;
    expect(dyn.cost).toBe(pushCost({ wethIsToken0: true, feePips: 3_000 }, Q96, L, 100).costWei);
  });

  test("samples keep 24 h, one per block; readings come from the window; a quote's cost converts at USD prices", () => {
    const old = sample(1n, NOW - DEPTH_WINDOW_S - 1, Q96, 1n);
    const kept = keepSamples([old, sample(2n, NOW - 10, Q96, 2n)], sample(2n, NOW, Q96, 3n), NOW);
    expect(kept.map((x) => x.blockNumber)).toEqual([2n]);
    expect(keepSamples(kept, sample(3n, NOW, Q96, 3n), NOW).map((x) => x.blockNumber)).toEqual([2n, 3n]);
    const db = store();
    db.run("INSERT INTO v4_reading VALUES (?, ?, ?)", ["0x00000000000000000000000000000000000000b1", NOW - 100, (2n * Q96).toString()]);
    db.run("INSERT INTO v4_reading VALUES (?, ?, ?)", ["0x00000000000000000000000000000000000000b1", NOW - DEPTH_WINDOW_S - 1, Q96.toString()]);
    expect(v4WindowReadings(db, "0x00000000000000000000000000000000000000B1", NOW)).toEqual([2n * Q96]);
    expect(costEth(10n ** 18n, ETH, 18, { quote: null, eth: null })).toBe(1);
    // 4,000 USDG (6 decimals) at $1, with ETH at $4,000: 1 ETH
    expect(costEth(4_000n * 10n ** 6n, COIN, 6, { quote: 1, eth: 4_000 })).toBe(1);
    expect(costEth(1n, COIN, 6, { quote: null, eth: 4_000 })).toBeNull();
  });

  test("the state proof refuses a header that does not hash to its block", async () => {
    const block = { number: "0x10", hash: `0x${"11".repeat(32)}`, timestamp: "0x1", stateRoot: `0x${"22".repeat(32)}` };
    const rpc = { call: async <T,>(method: string) => (method === "eth_getBlockByNumber" ? (block as T) : ({ accountProof: [], storageHash: "0x", storageProof: [] } as T)) };
    await expect(proveV4State(rpc, key)).rejects.toThrow();
  });
});
