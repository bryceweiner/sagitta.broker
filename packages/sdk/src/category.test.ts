// The category model: stocks first, plain names; on Elysium every relayed feed classified from the list its source is
// on (a stock token, or one of the 13 Solana Chainlink feeds by its own class); on Robinhood Chain every chain-4663
// Chainlink feed from its own class.
import { describe, expect, test } from "bun:test";
import { CHAINLINK_FEEDS, feedSymbol, STOCK_TOKENS } from "@sagitta/config";
import { entryOfAccount, FEED_CLASS, poolEntry, sourceOfAccount, stockEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { CATEGORY_LABEL, categoryRank, entryCategory, FILTER_CATEGORIES, isFilterCategory, isMarketCategory, MARKET_CATEGORIES, marketCategory, rhMarketCategory, sourceCategory } from "./category";

describe("categories", () => {
  test("stocks lead, then crypto, memecoins, stablecoins and other", () => {
    expect([...MARKET_CATEGORIES]).toEqual(["stock", "crypto", "memecoin", "stable", "other"]);
    expect([...FILTER_CATEGORIES]).toEqual(["stock", "crypto", "memecoin"]);
    expect(categoryRank("stock")).toBe(0);
    expect(categoryRank("memecoin")).toBeGreaterThan(categoryRank("crypto"));
    expect(categoryRank("nonsense")).toBe(MARKET_CATEGORIES.length);
    expect(CATEGORY_LABEL.stock).toBe("Stocks");
  });

  test("the names are plain: no slang buckets survive", () => {
    for (const old of ["meme", "major", "stonk"]) {
      expect(isMarketCategory(old)).toBe(false);
      expect(isFilterCategory(old)).toBe(false);
    }
  });
});

describe("Elysium: from the list a relayed feed's source is on", () => {
  test("a coin market is a memecoin and a stock-token market a stock, whatever the symbol", () => {
    expect(marketCategory({ kind: "coin", symbol: "TSLA" })).toBe("memecoin");
    expect(marketCategory({ kind: "coin", symbol: "USDC" })).toBe("memecoin");
    expect(marketCategory({ kind: "stock", symbol: "TSLAx" })).toBe("stock");
  });

  test("feeds: stablecoins by class or symbol, exchange rates are other, the rest crypto", () => {
    expect(marketCategory({ kind: "feed", symbol: "SOL" })).toBe("crypto");
    expect(marketCategory({ kind: "feed", symbol: "USDC" })).toBe("stable");
    expect(marketCategory({ kind: "feed", symbol: "OUSD", feedClass: "stablecoin" })).toBe("stable");
    expect(marketCategory({ kind: "feed", symbol: "LBTCXR", feedClass: "exchange-rate" })).toBe("other");
  });

  test("every Solana Chainlink feed lands where its class says, through its entry", () => {
    const of = (f: (typeof SOL_CHAINLINK_FEEDS)[number]) => entryCategory(entryOfAccount(f.feed)!);
    const by = (c: string) => SOL_CHAINLINK_FEEDS.filter((f) => of(f) === c).map((f) => f.key);
    expect(by("crypto")).toEqual(expect.arrayContaining(["SOL", "BTC", "JUP"]));
    expect(by("stable")).toEqual(expect.arrayContaining(["EURC", "USDAI", "OUSD"]));
    expect(by("other").every((k) => k.endsWith("XR"))).toBe(true);
    expect(by("stock")).toEqual([]);
    expect(by("crypto").length + by("stable").length + by("other").length).toBe(13);
    // the same from the class directly (the Solana line's own reading)
    for (const f of SOL_CHAINLINK_FEEDS) expect(of(f)).toBe(marketCategory({ kind: "feed", symbol: f.key, feedClass: f.class }));
  });

  test("every token of the stock list is a stock, every issuer's, by its source", () => {
    for (const t of SOL_STOCK_TOKENS) {
      const e = stockEntry(t);
      expect(entryCategory(e), t.symbol).toBe("stock");
      expect(sourceCategory(e.source, t.symbol)).toBe("stock");
    }
    // a source no entry names: a feed by its symbol, never a stock
    const unknown = `0x${"ab".repeat(32)}`;
    expect(sourceCategory(unknown, "TSLA")).toBe("crypto");
    expect(sourceCategory(unknown, "USDC")).toBe("stable");
    expect(sourceCategory(sourceOfAccount(SOL_CHAINLINK_FEEDS.find((f) => f.class === "exchange-rate")!.feed)!, "X")).toBe("other");
  });

  test("a memecoin's pool feed is a memecoin, whatever its stem: by its entry, or by the Pool class for its source word", () => {
    const bonk = poolEntry("solana", "HuiPwDtGaYhWGBmcGRw34EzuE4fLKEDBWav3aZBYnz3Y", "BONK")!;
    const usdc = poolEntry("robinhood", `0x${"cd".repeat(32)}`, "USDC")!;
    const tsla = poolEntry("solana", "HuiPwDtGaYhWGBmcGRw34EzuE4fLKEDBWav3aZBYnz3Y", "TSLA")!;
    for (const e of [bonk, usdc, tsla]) {
      expect(entryCategory(e), e.stem).toBe("memecoin");
      expect(sourceCategory(e.source, e.stem, FEED_CLASS.Pool), e.stem).toBe("memecoin");
    }
    // without the class a pool feed's source word is on no list: a feed by its symbol
    expect(sourceCategory(usdc.source, "USDC")).toBe("stable");
    // a listed source keeps its own category whatever class is passed
    const t = stockEntry(SOL_STOCK_TOKENS[0]!);
    expect(sourceCategory(t.source, t.symbol, FEED_CLASS.Pool)).toBe("stock");
  });
});

describe("Robinhood Chain: from Chainlink's directory and the Equity24x5 hours", () => {
  test("a pool market is a memecoin, whatever its symbol", () => {
    expect(rhMarketCategory({ kind: "pool", equity: false, symbol: "NVDA" })).toBe("memecoin");
    expect(rhMarketCategory({ kind: "pool", equity: true, symbol: "PONS" })).toBe("memecoin");
  });

  test("feeds: Equity24x5 or a Robinhood stock token is a stock; stablecoins by class or symbol; gold and exchange rates are other", () => {
    expect(rhMarketCategory({ kind: "feed", equity: true, symbol: "NVDA" })).toBe("stock");
    expect(rhMarketCategory({ kind: "feed", equity: false, symbol: "ETH" })).toBe("crypto");
    expect(rhMarketCategory({ kind: "feed", equity: false, symbol: "USDC" })).toBe("stable");
    expect(rhMarketCategory({ kind: "feed", equity: false, symbol: "XAU", directory: "commodity" })).toBe("other");
    // GLD's feed is a 24/7 commodity feed, but it prices Robinhood's GLD token: a stock
    expect(rhMarketCategory({ kind: "feed", equity: false, symbol: "GLD", directory: "commodity", stockToken: true })).toBe("stock");
  });

  test("every chain-4663 feed lands where its token and Chainlink class say: 36 stocks and ETFs, the USD stables, the rest crypto or other", () => {
    const stocks = new Set(STOCK_TOKENS.map((t) => t.address.toLowerCase()));
    const of = (f: (typeof CHAINLINK_FEEDS)[number]) =>
      rhMarketCategory({ kind: "feed", equity: f.marketHours === "us_equities_24/5", symbol: feedSymbol(f), directory: f.class, stockToken: !!f.token && stocks.has(f.token.toLowerCase()) });
    const by = (c: string) => CHAINLINK_FEEDS.filter((f) => of(f) === c).map((f) => f.key);
    // every feed that prices a Robinhood stock token, and nothing else
    expect(by("stock").length).toBe(CHAINLINK_FEEDS.filter((f) => f.token && stocks.has(f.token.toLowerCase())).length);
    // 36 assets' own feeds and the 4 around-the-clock stock feeds (24/7 hours, still stocks: they price stock tokens)
    expect(by("stock").length).toBe(40);
    expect(by("stock")).toEqual(expect.arrayContaining(["NVDA", "GLD", "SLV", "USO", "NVDA247", "TSLA247"]));
    expect(by("stable")).toEqual(expect.arrayContaining(["USDC", "USDG", "USDT"]));
    expect(by("crypto")).toEqual(expect.arrayContaining(["ETH", "BTC"]));
    expect(by("other")).not.toContain("GLD");
  });
});
