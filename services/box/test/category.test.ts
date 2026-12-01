// The box's category for each market row. On Elysium a relayed feed's comes from the list its source is on (@sagitta/sdk
// entryCategory): a stock token's feed is a stock, a relayed Chainlink feed takes its own class. On Robinhood Chain
// stocks are the Equity24x5 feeds and the feeds that price a Robinhood stock token (GLD), and Chainlink's directory
// sorts the rest, found by the feed's proxy first and by its description (a staging stand-in's) after. Pool markets are
// memecoins on both.
import { describe, expect, test } from "bun:test";
import { CHAINLINK_FEEDS } from "@sagitta/config";
import { entryOfAccount, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import type { SagittaMarket } from "@sagitta/indexer";
import { category, type FeedMeta } from "../src/sagitta/rows";

const STAND_IN = "0x0000000000000000000000000000000000000001";
const market = (kind: 0 | 1, feedClass: 0 | 1, source = STAND_IN) => ({ kind, feedClass, source }) as unknown as SagittaMarket;
const meta = (description: string, equity: boolean): FeedMeta => ({ proxy: STAND_IN, description, equity });
const feed = (key: string) => CHAINLINK_FEEDS.find((f) => f.key === key)!;

describe("market categories", () => {
  test("an Equity24x5 feed is a stock; a pool market is a memecoin", () => {
    expect(category(market(1, 1), "NVDA", meta("RHNVDA / USD", true))).toBe("stock");
    expect(category(market(0, 0), "PONS")).toBe("memecoin");
  });
  test("other feeds are crypto, stable or other, from the symbol and Chainlink's directory class", () => {
    expect(category(market(1, 0), "ETH", meta("ETH / USD", false))).toBe("crypto");
    expect(category(market(1, 0), "USDC", meta("USDC / USD", false))).toBe("stable");
    expect(category(market(1, 0), "WSTETHXR", meta("WSTETH / STETH Exchange Rate", false))).toBe("other");
  });
  test("GLD, a Robinhood ETF token on a 24/7 feed, is a stock: by its proxy on mainnet, by its description on a stand-in", () => {
    const gld = feed("GLD");
    expect(gld.marketHours).toBe("24/7");
    expect(category(market(1, 0, gld.proxy), "GLD")).toBe("stock");
    expect(category(market(1, 0), "GLD", meta(gld.description, false))).toBe("stock");
  });
  test("Elysium: a relayed feed's category is its entry's, whatever its class or symbol says", () => {
    const tslax = stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!);
    const sol = (key: string) => entryOfAccount(SOL_CHAINLINK_FEEDS.find((f) => f.key === key)!.feed)!;
    expect(category(market(1, 1), "TSLAx", undefined, tslax)).toBe("stock");
    // a stock token's feed in the Crypto class is still a stock: the list decides, not the Registry's hours
    expect(category(market(1, 0), "TSLAx", undefined, tslax)).toBe("stock");
    expect(category(market(1, 0), "SOL", undefined, sol("SOL"))).toBe("crypto");
    const xr = SOL_CHAINLINK_FEEDS.find((f) => f.class === "exchange-rate")!;
    expect(category(market(1, 0), xr.key, undefined, entryOfAccount(xr.feed)!)).toBe("other");
    const stable = SOL_CHAINLINK_FEEDS.find((f) => f.class === "stablecoin")!;
    expect(category(market(1, 0), stable.key, undefined, entryOfAccount(stable.feed)!)).toBe("stable");
    // a pool market is a memecoin even when its symbol is a stock's
    expect(category(market(0, 0), "TSLA", undefined, null)).toBe("memecoin");
  });
  test("the proxy decides before the description", () => {
    const eth = feed("ETH");
    // a mainnet ETH feed whose label says gold still reads as crypto: the address is the identity
    expect(category(market(1, 0, eth.proxy), "ETH", meta(feed("GLD").description, false))).toBe("crypto");
  });
});
