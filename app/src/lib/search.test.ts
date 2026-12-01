// The masthead search: tickers, names and addresses (lib/search.ts).
import { describe, expect, test } from "bun:test";
import type { Address, MarketView } from "../data/types";
import { looksLikeAddress, normalize, searchMarkets } from "./search";

const addr = (tail: string) => `0x${tail.padStart(40, "0")}` as Address;
const wei = (x: number) => (BigInt(Math.round(x * 1e6)) * 10n ** 12n).toString();

function view(o: { key: Address; ticker: string; symbol?: string; name: string; kind: "pool" | "feed"; category: MarketView["category"]; asset: Address | null; source: Address; pots: [number, number]; status?: MarketView["status"] }): MarketView {
  const side = (pot: number, sym: string) => ({ symbol: sym, name: sym, token: addr("5a9177a1"), pot: wei(pot), supply: wei(pot * 1000), nav: 0.001, leverage: 100, live: true });
  const base = { series: [], price: 1, applied: 1, appliedAt: 0, readingAt: 0, appliedReadingAt: 0, reading: null };
  return {
    key: o.key,
    version: 1,
    ticker: o.ticker,
    symbol: o.symbol ?? o.ticker,
    name: o.name,
    asset: o.asset,
    kind: o.kind,
    category: o.category,
    status: o.status ?? "active",
    leverage: 100,
    createdAt: 0,
    side: [side(o.pots[0], `${o.ticker}UP`), side(o.pots[1], `${o.ticker}DN`)],
    oracle:
      o.kind === "pool"
        ? { ...base, badge: "history", kind: "pool", venue: "uniswap-v3", pool: o.source, feeBps: 100, quote: "HYPE", quoteToken: null, refEth: null, cardinality: 1024, lastObsTs: 0, depth: { eth: "0", move1pctEth: "0", pushCostEth: "0", pushableAboveEth: "0", lockedPct: 0, verified: false } }
        : { ...base, badge: "relayed", kind: "feed", venue: "chainlink", feed: o.source, pair: `${o.ticker} / USD`, quote: "USD", account: null, hours: "24/7", heartbeatS: 3600, deviationBps: 5, roundId: "1", updatedAt: 0, multiplier: null, session: { open: true, next: null, why: null, holiday: null }, gapNext: false },
    pending: null,
    queue: { tickets: 0, matured: 0, escrow: "0", readingReady: false },
  };
}

const PONS_TOKEN = "0x9e05dcf99f02cb89239160c20bc54551b27a00eb" as Address;
const nvda = view({ key: addr("a1"), ticker: "NVDA", name: "NVIDIA", kind: "feed", category: "stock", asset: addr("70c4"), source: addr("fe01"), pots: [4, 3] });
const navi = view({ key: addr("a2"), ticker: "NAVI", name: "Navi", kind: "pool", category: "memecoin", asset: addr("cafe"), source: addr("9003"), pots: [1, 1] });
const eth = view({ key: addr("a3"), ticker: "ETH", name: "Ether", kind: "feed", category: "crypto", asset: null, source: addr("fe0d"), pots: [18, 17] });
const spy = view({ key: addr("a4"), ticker: "SPY", name: "SPDR S&P 500 ETF", kind: "feed", category: "stock", asset: addr("70c5"), source: addr("fe02"), pots: [1, 1] });
const pons = view({ key: addr("b1"), ticker: "PONS", name: "Pons", kind: "pool", category: "memecoin", asset: PONS_TOKEN, source: addr("9001"), pots: [12, 9] });
const pons2 = view({ key: addr("b2"), ticker: "PONS", name: "Pons", kind: "pool", category: "memecoin", asset: PONS_TOKEN, source: addr("9001"), pots: [1, 2] });
const gone = view({ key: addr("b3"), ticker: "PONS", name: "Pons", kind: "pool", category: "memecoin", asset: PONS_TOKEN, source: addr("9001"), pots: [50, 50], status: "frozen" });
const board = [navi, pons2, gone, eth, nvda, pons, spy];

const tickers = (vs: MarketView[]) => vs.map((v) => `${v.ticker}:${v.key.slice(-2)}`);

describe("the masthead search", () => {
  test("a query is matched without its $ or its case", () => {
    expect(normalize("  $Pons ")).toBe("pons");
    expect(looksLikeAddress("0x00EB")).toBe(true);
    expect(looksLikeAddress("nvda")).toBe(false);
  });

  test("an exact ticker comes first, then tickers that start with it, then names", () => {
    expect(tickers(searchMarkets(board, "nvda"))).toEqual(["NVDA:a1"]);
    // NVDA is a stock, NAVI a memecoin: both start with "n", so the board's order decides
    expect(tickers(searchMarkets(board, "n"))).toEqual(["NVDA:a1", "NAVI:a2"]);
    expect(tickers(searchMarkets(board, "nvidia"))).toEqual(["NVDA:a1"]);
    expect(tickers(searchMarkets(board, "s&p"))).toEqual(["SPY:a4"]);
    expect(tickers(searchMarkets(board, "ether"))).toEqual(["ETH:a3"]);
  });

  test("a coin's siblings list together, live ones first and the bigger pots first", () => {
    expect(tickers(searchMarkets(board, "$PONS"))).toEqual(["PONS:b1", "PONS:b2", "PONS:b3"]);
  });

  test("a pasted CA finds the markets on that coin, and any market by its own, pool or feed address", () => {
    expect(tickers(searchMarkets(board, PONS_TOKEN))).toEqual(["PONS:b1", "PONS:b2", "PONS:b3"]);
    expect(tickers(searchMarkets(board, PONS_TOKEN.toUpperCase().replace("0X", "0x")))).toEqual(["PONS:b1", "PONS:b2", "PONS:b3"]);
    expect(tickers(searchMarkets(board, addr("a1")))).toEqual(["NVDA:a1"]);
    expect(tickers(searchMarkets(board, addr("fe0d")))).toEqual(["ETH:a3"]);
    // the start of an address is enough, once it says something
    expect(tickers(searchMarkets(board, PONS_TOKEN.slice(0, 10)))).toEqual(["PONS:b1", "PONS:b2", "PONS:b3"]);
    expect(searchMarkets(board, "0x9e")).toEqual([]);
    expect(searchMarkets(board, addr("dead"))).toEqual([]);
  });

  test("a stock token answers its own symbol (TSLAx) as well as its ticker, the symbol's start after a ticker's", () => {
    const tslax = view({ key: addr("c1"), ticker: "TSLA", symbol: "TSLAx", name: "Tesla xStock", kind: "feed", category: "stock", asset: null, source: addr("fe03"), pots: [3, 3] });
    const tslaon = view({ key: addr("c2"), ticker: "TSLA", symbol: "TSLAon", name: "Tesla (Ondo Tokenized)", kind: "feed", category: "stock", asset: null, source: addr("fe04"), pots: [1, 1] });
    const all = [...board, tslax, tslaon];
    expect(tickers(searchMarkets(all, "tslax"))).toEqual(["TSLA:c1"]);
    expect(tickers(searchMarkets(all, "TSLAon"))).toEqual(["TSLA:c2"]);
    // the ticker answers both tokens, the bigger pots first
    expect(tickers(searchMarkets(all, "tsla"))).toEqual(["TSLA:c1", "TSLA:c2"]);
  });

  test("nothing for an empty query or one nothing answers, and never more than the limit", () => {
    expect(searchMarkets(board, "  ")).toEqual([]);
    expect(searchMarkets(board, "zzz")).toEqual([]);
    expect(searchMarkets(board, "p", 2)).toHaveLength(2);
  });
});

describe("memecoins by origin (MVP, 2026-12-01)", () => {
  const pip = { ...view({ key: addr("c1"), ticker: "PIP", name: "Pip", kind: "feed", category: "memecoin", asset: null, source: addr("fe91"), pots: [2, 1] }), origin: "solana" as const };
  const moss = { ...view({ key: addr("c2"), ticker: "MOSS", name: "Moss", kind: "feed", category: "memecoin", asset: null, source: addr("fe92"), pots: [1, 1] }), origin: "robinhood" as const };
  const kite = { ...view({ key: addr("c3"), ticker: "KITE", name: "Kite", kind: "pool", category: "memecoin", asset: addr("c0c3"), source: addr("9093"), pots: [1, 1] }), origin: "elysium" as const };
  const board = [nvda, eth, pip, moss, kite];

  test("an origin's or a launchpad's name finds its coins, after every ticker and name match", () => {
    expect(searchMarkets(board, "solana").map((v) => v.ticker)).toEqual(["PIP"]);
    expect(searchMarkets(board, "pump").map((v) => v.ticker)).toEqual(["PIP"]);
    expect(searchMarkets(board, "robinhood chain").map((v) => v.ticker)).toEqual(["MOSS"]);
    expect(searchMarkets(board, "pons").map((v) => v.ticker)).toEqual(["MOSS"]);
    expect(searchMarkets(board, "montra").map((v) => v.ticker)).toEqual(["KITE"]);
    expect(searchMarkets(board, "ely").map((v) => v.ticker)).toEqual(["KITE"]);
    // a ticker still comes first
    expect(searchMarkets(board, "pip").map((v) => v.ticker)).toEqual(["PIP"]);
  });
});
