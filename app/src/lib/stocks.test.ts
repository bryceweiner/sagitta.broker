// A stock's session in visible words (never only in a tooltip); a stock token's company, issuer and ticker; and the
// feeds a market lists on, each named by the source it relays (a stock token, or one of the crypto feeds on Solana).
import { describe, expect, test } from "bun:test";
import { stockEntry, chainlinkEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { feedCatalog, feedCompany, feedSession } from "./feeds";
import { stockSession } from "./hours";
import { companyOf, issuerName, noteCategories, sessionOf, sessionView, stockName, tickerFor, tickerOf } from "./stocks";
import type { MarketView } from "../data/types";

const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe("the session chip's words", () => {
  test("open, closed for the weekend, closed for a holiday, and 24/7 for a token that never pauses", () => {
    expect(sessionOf(stockSession("24/5", ts("2026-11-04T15:00:00Z")))).toMatchObject({ state: "open", text: "open" });
    expect(sessionOf(stockSession("24/5", ts("2026-11-07T15:00:00Z")))).toMatchObject({ state: "weekend", text: "closed · weekend" });
    // Thanksgiving 2026 is Thursday 26 November
    expect(sessionOf(stockSession("24/5", ts("2026-11-26T15:00:00Z")))).toMatchObject({ state: "closed", text: "closed" });
    // an around-the-clock token (xStocks, Backpack) has no session: its chip says 24/7, weekends included
    expect(stockSession("24/7", ts("2026-11-07T15:00:00Z"))).toBeNull();
    expect(sessionOf(null)).toMatchObject({ state: "always", text: "24/7" });
    // every chip carries its words, and its title says more
    for (const s of ["open", "closed", "weekend", null] as const) expect(sessionOf(s).title.length).toBeGreaterThan(10);
  });

  test("only a stock market has a chip", () => {
    const stock = { oracle: { kind: "stock", session: "weekend" } } as unknown as MarketView;
    const feed = { oracle: { kind: "feed" } } as unknown as MarketView;
    expect(sessionView(stock)).toMatchObject({ state: "weekend" });
    expect(sessionView(feed)).toBeNull();
  });
});

describe("a stock token's company, issuer and ticker", () => {
  test("the company is the token's own name less its issuer's suffix, for each of the three issuers", () => {
    expect(companyOf("Tesla xStock")).toBe("Tesla");
    expect(companyOf("Tesla (Ondo Tokenized)")).toBe("Tesla");
    expect(companyOf("Tesla - Backpack Securities")).toBe("Tesla");
    // a name that says no more than the ticker shows nothing extra
    expect(stockName({ ticker: "AAON", name: "AAON (Ondo Tokenized)" })).toBeNull();
    expect(stockName({ ticker: "AAPL", name: "Apple xStock" })).toBe("Apple");
    expect(issuerName("xstocks")).toMatch(/xStocks/);
    expect(issuerName("ondo")).toMatch(/Ondo/);
    expect(issuerName("backpack")).toMatch(/Backpack/);
  });

  test("one ticker, a token from each issuer: each its own market, each with its own symbol", () => {
    const apple = SOL_STOCK_TOKENS.filter((t) => t.ticker === "AAPL");
    expect(apple.map((t) => t.symbol).sort()).toEqual(["AAPL", "AAPLon", "AAPLx"]);
    expect(new Set(apple.map((t) => t.mint)).size).toBe(3);
    expect(new Set(apple.map((t) => t.issuer))).toEqual(new Set(["backpack", "ondo", "xstocks"]));
    // and each one's company reads the same
    expect(new Set(apple.map((t) => companyOf(t.name)))).toEqual(new Set(["Apple"]));
  });

  test("a stock is written plainly, a feed or coin as a cashtag; a ticker a coin copies stays a cashtag where only the ticker is known", () => {
    expect(tickerOf({ ticker: "TSLA", category: "stock" })).toBe("TSLA");
    expect(tickerOf({ ticker: "BTC", category: "crypto" })).toBe("$BTC");
    noteCategories([
      { key: "0x00000000000000000000000000000000000000a1", ticker: "NVDA", category: "stock" },
      { key: "0x00000000000000000000000000000000000000a2", ticker: "AMD", category: "stock" },
      { key: "0x00000000000000000000000000000000000000a3", ticker: "AMD", category: "memecoin" },
    ]);
    expect(tickerFor({ ticker: "NVDA" })).toBe("NVDA");
    // ambiguous by ticker, but a row that knows its market writes it that market's way, whatever the address's case
    expect(tickerFor({ ticker: "AMD" })).toBe("$AMD");
    expect(tickerFor({ ticker: "AMD", market: "0x00000000000000000000000000000000000000A2" })).toBe("AMD");
  });
});

describe("the feeds a market lists on", () => {
  const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
  const tslax = stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!);
  const tslaon = stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAon")!);
  const sol = chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!);
  const usdai = chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === "USDAI")!);
  // a feed row as the record writes it (shared decision 2): {symbol, source, feed, decimals, description, feedClass}
  const feedOf = (e: typeof tslax, address: `0x${string}`) => ({
    symbol: e.stem,
    feed: address,
    source: e.source,
    decimals: e.decimals,
    description: e.description,
    feedClass: e.feedClass,
  });
  const deployment = { feeds: [feedOf(sol, A(1)), feedOf(tslax, A(2)), feedOf(usdai, A(3)), feedOf(tslaon, A(4))] };

  test("the record's feeds, each named by the source it relays, stocks first", () => {
    const all = feedCatalog(deployment);
    expect(all.map((f) => f.symbol)).toEqual(["TSLAx", "TSLAon", "SOL", "USDAI"]);
    expect(all[0]).toMatchObject({ ticker: "TSLA", symbol: "TSLAx", pair: "TSLAx / USD", category: "stock", issuer: "xstocks", hours: "24/7", name: "Tesla xStock", asset: null });
    // Ondo's tokens follow their stock's session
    expect(all[1]).toMatchObject({ ticker: "TSLA", symbol: "TSLAon", issuer: "ondo", hours: "24/5" });
    expect(all[2]).toMatchObject({ ticker: "SOL", category: "crypto", issuer: null, pair: "SOL / USD" });
    // a stablecoin feed sorts as a stable, behind crypto
    expect(all[3]).toMatchObject({ ticker: "USDAI", category: "stable" });
    expect(feedCompany(all[0]!)).toBe("Tesla");
    expect(feedCompany(all[2]!)).toBeNull();
    // a pending record lists nothing of its own
    expect(feedCatalog(null)).toEqual([]);
  });

  test("a stock token's session: a market's own word, else the calendar for a 24/5 token; none for a crypto feed", () => {
    const [x, on, s] = feedCatalog(deployment);
    const saturday = ts("2026-11-07T15:00:00Z");
    expect(feedSession(x!, [], saturday)).toMatchObject({ state: "always", text: "24/7" });
    expect(feedSession(on!, [], saturday)).toMatchObject({ state: "weekend" });
    expect(feedSession(s!, [], saturday)).toBeNull();
    const open = { oracle: { kind: "stock", feed: A(4), session: "open" } } as unknown as MarketView;
    expect(feedSession(on!, [open], saturday)).toMatchObject({ state: "open" });
  });

  test("a feed the record does not name joins from the board, among its kind; a feed the record names is not repeated", () => {
    const view = (o: object) => ({ ticker: "NVDA", symbol: "NVDAx", name: "NVIDIA xStock", category: "stock", oracle: o }) as unknown as MarketView;
    const nvdax = view({ kind: "stock", feed: A(9), issuer: "xstocks" });
    const again = { ...view({ kind: "feed", feed: A(1), pair: "SOL / USD" }), ticker: "SOL", category: "crypto" } as MarketView;
    const all = feedCatalog(deployment, [nvdax, again]);
    expect(all.length).toBe(5);
    const nv = all.find((f) => f.proxy.toLowerCase() === A(9))!;
    expect(nv).toMatchObject({ ticker: "NVDA", symbol: "NVDAx", category: "stock", issuer: "xstocks", pair: "NVDAx / USD" });
    expect(all.indexOf(nv)).toBeLessThan(3);
  });
});
