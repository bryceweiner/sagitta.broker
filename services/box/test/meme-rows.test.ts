// Memecoin rows (docs/decisions.md, "Memecoin rows (requirement for M5)"): a Feed market on a Pool-class feed is a coin of
// its origin (the indexer's PoolFeedListed fold, relayed.ts poolEntryOf), a `feed` row in the memecoin category with its
// origin, venue and feed class, priced per whole coin in its own quote; its slug is `<stem>-<origin>-<tag>`, so two pool
// feeds of one stem never collide; a V4 market on Elysium is a Montra coin, origin elysium, priced in HYPE.
import { describe, expect, test } from "bun:test";
import { Market } from "@sagitta/api-types";
import { poolEntry } from "@sagitta/config/feed-identity";
import { ORIGINS } from "@sagitta/config/origins";
import type { PoolFeedRow, SagittaMarket } from "@sagitta/indexer";
import { marketSlug, resolveMarketKey } from "@sagitta/sdk";
import type { Address, Hex } from "viem";
import { poolEntryOf, poolScale } from "../src/sagitta/relayed";
import { category, identityOf, marketRow, type MarketNow, type RelayedRow, type RowContext } from "../src/sagitta/rows";
import { emptyRegistry } from "../src/sagitta/context";

const SOL_POOL = `0x${"5a".repeat(32)}` as Hex;
const RH_POOL_ID = `0x${"0c".repeat(32)}` as Hex;
const FEED_SOL = "0x00000000000000000000000000000000000fee01" as Address;
const FEED_RH = "0x00000000000000000000000000000000000fee02" as Address;
const M_SOL = "0x0000000000000000000000000000000000a00001" as Address;
const M_SOL2 = "0x0000000000000000000000000000000000a00003" as Address;
const M_RH = "0x0000000000000000000000000000000000a00002" as Address;
const M_V4 = "0x0000000000000000000000000000000000a00004" as Address;
const T = 1_793_000_000;

const market = (address: Address, kind: 1 | 2, source: Address, o: Partial<SagittaMarket> = {}): SagittaMarket =>
  ({
    address,
    kind,
    source,
    coin: kind === 2 ? ("0x00000000000000000000000000000000000c0170" as Address) : null,
    feedId: kind === 1 ? (`0x${source.slice(2).padStart(64, "0")}` as Hex) : null,
    listingKey: null,
    tokens: ["0x0000000000000000000000000000000000000a01", "0x0000000000000000000000000000000000000a02"],
    upOnRise: true,
    feedClass: kind === 1 ? 2 : 0,
    fee: null,
    designated: false,
    symbol: kind === 1 ? "BONK" : "KOI",
    names: [null, null],
    symbols: [null, null],
    version: kind === 1 ? 1 : 2,
    factory: null,
    lister: null,
    underlying: null,
    quote: kind === 2 ? "0x0000000000000000000000000000000000000000" : null,
    proofFee: null,
    createdBlock: 1,
    createdAt: T - 100,
    createdTx: `0x${"11".repeat(32)}` as Hex,
    params: null,
    coinDecimals: 18,
    state: null,
    stateBlock: null,
    ...o,
  }) as SagittaMarket;

const now = (lastTickWad: bigint): MarketNow => ({
  status: 0,
  pot: [10n ** 18n, 10n ** 18n],
  supply: [10n ** 20n, 10n ** 20n],
  escrowShares: [0n, 0n],
  navE36: null,
  live: [true, true],
  epoch: [0, 0],
  token: ["0x0000000000000000000000000000000000000a01", "0x0000000000000000000000000000000000000a02"],
  leverage: 100,
  lastTickWad,
  lastObs: T - 15,
  lastTime: T - 30,
  gateOpen: true,
  minRedeem: null,
  execBountyCap: null,
  head: 0n,
  tail: 0n,
  accruedBurn: 0n,
  proofFee: 0n,
  lastLossAt: 0,
  runStart: 0,
  freezeDue: false,
  retireTime: 0,
  via: "fold",
});

const row = (feed: Address, origin: "solana" | "robinhood", pool: Hex, answer: bigint): RelayedRow => {
  const entry = poolEntry(origin, pool, "BONK")!;
  return { entry, source: entry.source, account: entry.account, decimals: 18, newest: { round: 3, answer, observedAt: T - 15 }, scale: poolScale(origin) };
};

/** A pool round's raw-unit answer: a Pump.fun coin at 2e-6 SOL per whole coin is 2e-3 lamports per raw unit (6 decimals against 9). */
const SOL_ANSWER = 2n * 10n ** 15n;
/** A Pons coin at 3e-9 ETH per whole coin (18 decimals against 18). */
const RH_ANSWER = 3n * 10n ** 9n;

const ctx = (v4Origin: "elysium" | null = "elysium"): RowContext => ({
  registry: emptyRegistry(),
  feeds: new Map(),
  relayed: new Map([
    [FEED_SOL.toLowerCase(), row(FEED_SOL, "solana", SOL_POOL, SOL_ANSWER)],
    [FEED_RH.toLowerCase(), row(FEED_RH, "robinhood", RH_POOL_ID, RH_ANSWER)],
  ]),
  now: T,
  v4Origin,
});

describe("memecoin rows", () => {
  test("a pool feed's entry comes from PoolFeedListed's words and the feed's description; its display scale from its origin", () => {
    const listed = (origin: string, pool: Hex): PoolFeedRow => ({ feed: FEED_SOL, feedId: `0x${"00".repeat(32)}`, origin: origin as Hex, pool, blockNumber: 1, ts: T, txHash: `0x${"22".repeat(32)}` });
    const sol = poolEntryOf(listed(ORIGINS.solana.id, SOL_POOL), "BONK / SOL")!;
    expect(sol).toMatchObject({ kind: "pool", origin: "solana", stem: "BONK", pool: SOL_POOL, description: "BONK / SOL" });
    expect(sol.account).not.toMatch(/^0x/); // a Solana pool reads as its base58 account
    expect(poolEntryOf(listed(ORIGINS.robinhood.id, RH_POOL_ID), "BONK / ETH")).toMatchObject({ origin: "robinhood", account: RH_POOL_ID });
    // a description of the wrong quote, an origin no relayed one, or no listing: no entry
    expect(poolEntryOf(listed(ORIGINS.solana.id, SOL_POOL), "BONK / ETH")).toBeNull();
    expect(poolEntryOf(listed(ORIGINS.elysium.id, SOL_POOL), "BONK / SOL")).toBeNull();
    expect(poolEntryOf(null, "BONK / SOL")).toBeNull();
    expect(poolScale("solana")).toBe(1e-3);
    expect(poolScale("robinhood")).toBe(1);
  });

  test("a Feed market on a Pool-class feed is a memecoin feed row of its origin, priced per whole coin in its quote", () => {
    // the market applied the answer's tick: FeedMath.tickWad of the raw price
    const tick = (answer: bigint) => BigInt(Math.round((Math.log(Number(answer) / 1e18) / Math.log(1.0001)) * 1e18));
    const sol = marketRow(market(M_SOL, 1, FEED_SOL), now(tick(SOL_ANSWER)), ctx());
    expect(sol).toMatchObject({ kind: "feed", category: "memecoin", origin: "solana", venue: "pumpswap", badge: "relayed", symbol: "BONK", ticker: "BONK", mint: null });
    expect(sol.oracle.quote).toBe("SOL");
    expect(sol.oracle.spot).toBeCloseTo(2e-6, 15);
    expect(sol.oracle.twap!).toBeCloseTo(2e-6, 9);
    if (sol.kind !== "feed") throw new Error("not a feed row");
    expect(sol.feed).toMatchObject({ id: "BONK/SOL", feed_class: "pool", closed: false });
    expect(sol.feed.account).toBe(poolEntry("solana", SOL_POOL, "BONK")!.account);
    expect(Market.parse(sol)).toMatchObject({ origin: "solana", venue: "pumpswap" });
    const rh = marketRow(market(M_RH, 1, FEED_RH), now(tick(RH_ANSWER)), ctx());
    expect(rh).toMatchObject({ kind: "feed", category: "memecoin", origin: "robinhood", venue: "uniswap-v4", badge: "relayed" });
    expect(rh.oracle.quote).toBe("ETH");
    expect(rh.oracle.spot).toBeCloseTo(3e-9, 18);
    expect(Market.parse(rh).origin).toBe("robinhood");
  });

  test("a V4 market on Elysium is a Montra coin, priced in HYPE; elsewhere it carries no origin", () => {
    const v4 = marketRow(market(M_V4, 2, "0x00000000000000000000000000000000000000f1"), now(0n), ctx());
    expect(v4).toMatchObject({ kind: "pool", category: "memecoin", origin: "elysium", venue: "uniswap-v4" });
    expect(v4.oracle.quote).toBe("HYPE");
    expect(Market.parse(v4).origin).toBe("elysium");
    const rh = marketRow(market(M_V4, 2, "0x00000000000000000000000000000000000000f1"), now(0n), ctx(null));
    expect(rh.origin).toBeNull();
    // stock and crypto rows carry none
    expect(marketRow(market(M_SOL, 1, "0x00000000000000000000000000000000000000b1", { feedClass: 0, symbol: "BTC" }), now(0n), ctx()).origin).toBeNull();
  });

  test("the category reads the feed class: a Pool-class feed with no entry yet is a memecoin", () => {
    expect(category(market(M_SOL, 1, FEED_SOL), "BONK")).toBe("memecoin");
    expect(category(market(M_SOL, 1, FEED_SOL), "BONK", undefined, null, SOL_POOL)).toBe("memecoin");
    expect(category(market(M_SOL, 1, FEED_SOL, { feedClass: 0 }), "BONK", undefined, null, SOL_POOL)).toBe("crypto");
  });

  test("slugs: <stem>-<origin>-<tag>; two pool feeds of one stem never collide; a V4 market on Elysium is elysium's", () => {
    const c = ctx();
    const entry = (m: SagittaMarket) => c.relayed!.get(m.source.toLowerCase())?.entry ?? null;
    const markets = [market(M_SOL, 1, FEED_SOL), market(M_RH, 1, FEED_RH), market(M_SOL2, 1, FEED_SOL, { createdAt: T - 50 }), market(M_V4, 2, "0x00000000000000000000000000000000000000f1")];
    const ids = markets.map((m) => identityOf(m, undefined, true, entry(m), "elysium"));
    expect(ids.map((i) => [i.kind, i.origin])).toEqual([
      ["coin", "solana"],
      ["coin", "robinhood"],
      ["coin", "solana"],
      ["coin", "elysium"],
    ]);
    const slugs = ids.map((i) => marketSlug(i, ids));
    expect(slugs).toEqual([`bonk-solana-${M_SOL.slice(-12)}`, `bonk-robinhood-${M_RH.slice(-12)}`, `bonk-solana-${M_SOL2.slice(-12)}`, `koi-elysium-${M_V4.slice(-12)}`]);
    for (const [i, s] of slugs.entries()) expect(resolveMarketKey(s, ids)).toEqual({ type: "found", market: ids[i]! });
    // an origin's coins of the stem: the two markets on Solana's BONK pool feed (siblings, one feed); Robinhood Chain's one
    const solana = resolveMarketKey("bonk-solana", ids);
    expect(solana.type === "choose" ? solana.candidates.map((m) => m.address) : solana).toEqual([M_SOL, M_SOL2]);
    const rh = resolveMarketKey("bonk-robinhood", ids);
    expect(rh.type === "choose" ? rh.candidates.map((m) => m.address) : rh).toEqual([M_RH]);
    // the two Solana markets share their feed: siblings by asset
    expect(ids[0]!.asset).toBe(ids[2]!.asset);
    expect(ids[0]!.asset).not.toBe(ids[1]!.asset);
  });
});
