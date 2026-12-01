// A feed market's unit (rows.ts): oracle.quote is its pair's quote, as feed.id names it. A USD feed and a stock token
// are priced in USD; an exchange-rate feed in its other token (LBTC/BTC in BTC, SUSDAI/USDAI in USDAI), so no client
// prints a dollar sign on a price near 1 that means one bitcoin.
import { describe, expect, test } from "bun:test";
import { chainlinkEntry, stockEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import type { SagittaMarket } from "@sagitta/indexer";
import type { Address } from "viem";
import { emptyRegistry } from "../src/sagitta/context";
import { marketRow, type MarketNow } from "../src/sagitta/rows";

const FEED = "0x00000000000000000000000000000000000f0ed2" as Address;
const market = (feedClass: 0 | 1) =>
  ({ kind: 1, source: FEED, address: "0x00000000000000000000000000000000000c0ff2", version: 1, createdAt: 1_790_000_000, symbols: [null, null], names: [null, null], feedClass, feedId: null, coin: null, quote: null, underlying: null }) as unknown as SagittaMarket;
const now: MarketNow = {
  status: 0,
  pot: [0n, 0n],
  supply: [0n, 0n],
  escrowShares: [0n, 0n],
  navE36: null,
  live: null,
  epoch: [0, 0],
  token: ["0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2"],
  leverage: 100,
  lastTickWad: 0n,
  lastObs: 0,
  lastTime: 0,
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
};
/** The row of a market on `entry`'s relayed feed. */
const rowOf = (entry: RelayedEntry) =>
  marketRow(market(entry.feedClass === "Equity24x5" ? 1 : 0), now, { registry: emptyRegistry(), feeds: new Map(), now: 1_793_793_600, relayed: new Map([[FEED.toLowerCase(), { entry, account: entry.account, decimals: entry.decimals, newest: null, scale: 1 }]]) });
const copied = (key: string) => chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === key)!);

describe("a feed market's unit", () => {
  test("an exchange-rate feed is priced in its other token, as its feed id names it", () => {
    for (const [key, id, quote] of [
      ["LBTCXR", "LBTC/BTC", "BTC"],
      ["SOLVBTCXR", "SOLVBTC/BTC", "BTC"],
      ["SYRUPUSDCXR", "SYRUPUSDC/USDC", "USDC"],
      ["SUSDAIXR", "SUSDAI/USDAI", "USDAI"],
      ["REUSDXR", "REUSD/USD", "USD"],
    ] as const) {
      const row = rowOf(copied(key));
      expect(row.kind).toBe("feed");
      if (row.kind !== "feed") continue;
      expect([row.feed.id, row.oracle.quote]).toEqual([id, quote]);
    }
  });

  test("a USD feed and a stock token stay in USD", () => {
    const sol = rowOf(copied("SOL"));
    expect(sol.kind === "feed" && [sol.feed.id, sol.oracle.quote]).toEqual(["SOL/USD", "USD"]);
    const tsla = rowOf(stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!));
    expect(tsla.kind === "stock" && [tsla.feed.id, tsla.oracle.quote]).toEqual(["TSLAx/USD", "USD"]);
  });
});
