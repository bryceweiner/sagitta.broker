// Sample inputs for tests, previews and the dev server. Deterministic: a seeded walk, a fixed clock. The numbers
// are illustrative, not chain reads, and every address is invented (real ones live only in @sagitta/config).
import type { MarketIdentity } from "@sagitta/sdk";
import type { MarketCardData, PricePoint, WalletCardData } from "./types";

/** 2026-11-04 12:00:00 UTC. */
export const AS_OF = 1_793_793_600;

/** A seeded random walk: `n` readings every `step` seconds ending at AS_OF. */
export function walk(start: number, n: number, step: number, vol: number, drift: number, seed: number): PricePoint[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
  const out: PricePoint[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    p *= 1 + drift + (rand() - 0.5) * 2 * vol;
    out.push({ t: AS_OF - (n - 1 - i) * step, p });
  }
  return out;
}

/**
 * An invented address whose last six bytes are `tag` (12 hex digits), the rest the byte `fill`: a market's slug tag is
 * its address's last 12 hex digits, so a sample market's tagged slug reads as its tag.
 */
export function sampleKey(tag: string, fill = 0x5a): string {
  return `0x${fill.toString(16).padStart(2, "0").repeat(14)}${tag.padStart(12, "0")}`;
}

/** HYPE in USD for the "≈ $" hints (docs/params-elysium.md's rate). */
const HYPE_USD = 63.99;

const koiSeries = walk(0.0000362, 288, 300, 0.012, 0.00045, 7);

/** A memecoin market. Elysium lists none, but the card still draws one from a market row of that kind. */
export const KOI: MarketCardData = {
  key: "koi-1a2b3c4d5e6f",
  kind: "coin",
  category: "memecoin",
  symbol: "KOI",
  name: "Koi",
  sides: { up: "KOIUP", down: "KOIDN" },
  quote: "HYPE",
  price: koiSeries[koiSeries.length - 1]!.p,
  change24h: koiSeries[koiSeries.length - 1]!.p / koiSeries[0]!.p - 1,
  series: koiSeries,
  pots: { up: 12.3456, down: 3.2104 },
  nav: { up: 0.0012345, down: 0.0004567 },
  leverage: 100,
  manipulationCostHype: 1.73,
  source: "KOI/WHYPE · Uniswap V3 1%",
  status: "active",
  siblings: 1,
  hypeUsd: HYPE_USD,
  asOf: AS_OF,
};

/** A second market on the KOI coin: the same pool and price, its own (younger, thinner) pots. */
export const KOI_2: MarketCardData = {
  ...KOI,
  key: "koi-2b3c4d5e6f70",
  pots: { up: 0.4215, down: 1.8702 },
  nav: { up: 0.0009871, down: 0.0010533 },
};

const tslaSeries = walk(431.2, 96, 900, 0.004, -0.0005, 11);

/** A stock token that trades around the clock (xStocks): its relayed price is live. */
export const TSLAX: MarketCardData = {
  key: "tslax",
  kind: "stock",
  category: "stock",
  symbol: "TSLAx",
  name: "Tesla xStock",
  sides: { up: "TSLAUP", down: "TSLADN" },
  quote: "USD",
  price: tslaSeries[tslaSeries.length - 1]!.p,
  change24h: tslaSeries[tslaSeries.length - 1]!.p / tslaSeries[0]!.p - 1,
  series: tslaSeries,
  pots: { up: 5.5123, down: 4.2087 },
  nav: { up: 0.00098, down: 0.0010412 },
  leverage: 100,
  feed: { state: "live", updatedAt: AS_OF - 95 },
  source: "xStocks",
  status: "active",
  hypeUsd: HYPE_USD,
  asOf: AS_OF,
};

/** A 24/5 stock token (Ondo) on a weekend: its market is closed, not stale. Its side tokens carry the same stem. */
export const TSLAON: MarketCardData = {
  ...TSLAX,
  key: "tslaon",
  symbol: "TSLAon",
  name: "Tesla (Ondo Tokenized)",
  pots: { up: 0.8123, down: 1.9087 },
  feed: { state: "closed", updatedAt: AS_OF - 31 * 3600, reopensAt: AS_OF + 41 * 3600 },
  source: "Ondo Global Markets",
};

const solSeries = walk(171.6, 288, 300, 0.0022, 0.00004, 3);

/** A crypto feed market: Chainlink's SOL / USD, relayed. */
export const SOL: MarketCardData = {
  key: "sol-usd",
  kind: "feed",
  category: "crypto",
  symbol: "SOL",
  name: "Solana",
  sides: { up: "SOLUP", down: "SOLDN" },
  quote: "USD",
  price: solSeries[solSeries.length - 1]!.p,
  change24h: solSeries[solSeries.length - 1]!.p / solSeries[0]!.p - 1,
  series: solSeries,
  pots: { up: 41.207, down: 38.88 },
  nav: { up: 0.0010021, down: 0.00099 },
  leverage: 100,
  feed: { state: "live", updatedAt: AS_OF - 140 },
  source: "SOL/USD",
  status: "active",
  siblings: 1,
  hypeUsd: HYPE_USD,
  asOf: AS_OF,
};

/** A second market on the SOL / USD feed: the same rounds and price, its own pots. Not the feed's lead, so its slug
 *  carries its tag. */
export const SOL_2: MarketCardData = {
  ...SOL,
  key: "sol-usd-e71100000002",
  pots: { up: 0.9512, down: 3.4031 },
  nav: { up: 0.0010734, down: 0.0009415 },
};

/** A retired memecoin market with an empty UP pot and no readings. */
export const SUNSET: MarketCardData = {
  key: "wagmi-000000000001",
  kind: "coin",
  category: "memecoin",
  symbol: "WAGMI",
  sides: { up: "WAGMIUP", down: "WAGMIDN" },
  quote: "HYPE",
  price: 0.000000412,
  change24h: null,
  pots: { up: 0, down: 0.75 },
  nav: { up: null, down: 0.0009 },
  manipulationCostHype: null,
  status: "sunset",
  asOf: AS_OF,
};

export const WALLET: WalletCardData = {
  address: "0x5a9177aB0c1D2e3F405162738495a6B7c8D9e0F1",
  positions: [
    { key: "tslax", symbol: "TSLAx", kind: "stock", category: "stock", side: "down", worthHype: 0.4012, payout: 42.6 },
    { key: "koi-1a2b3c4d5e6f", symbol: "KOI", kind: "coin", category: "memecoin", side: "up", worthHype: 1.2345, payout: 26 },
    { key: "sol-usd", symbol: "SOL", kind: "feed", category: "crypto", side: "up", worthHype: 2.5, payout: 94.4 },
    { key: "btc-usd", symbol: "BTC", kind: "feed", category: "crypto", side: "down", worthHype: 0.0315, payout: 108 },
    { key: "nvdax", symbol: "NVDAx", kind: "stock", category: "stock", side: "up", worthHype: 0.212, payout: 77 },
    { key: "jup-usd", symbol: "JUP", kind: "feed", category: "crypto", side: "up", worthHype: 0.0042, payout: 99 },
    { key: "wagmi-000000000001", symbol: "WAGMI", kind: "coin", category: "memecoin", side: "down", worthHype: 0.000412, payout: null },
  ],
  pendingTickets: 2,
  claimableHype: 0.0123,
  hypeUsd: HYPE_USD,
  asOf: AS_OF,
};

export const EMPTY_WALLET: WalletCardData = {
  address: "0x000000000000000000000000000000000000dEaD",
  positions: [],
  asOf: AS_OF,
};

// ---- the sample board, as the box keeps it: each market's identity for the /m/:key rules, beside its card ----

const DAY = 86_400;
/** Stand-ins for the KOI coin, the two stock tokens' relayed feeds and the SOL / USD relayed feed. Invented. */
const KOI_TOKEN = sampleKey("00000000c01a", 0x00);
const TSLAX_FEED = sampleKey("75a1a0000001", 0x12);
const TSLAON_FEED = sampleKey("75a10e000001", 0x13);
const SOL_USD_FEED = sampleKey("0000000fe0d1", 0x14);

/** A market on the sample board: what the slug rules read (packages/sdk names.ts) and the card it draws. */
export type SampleMarket = MarketIdentity & { card: MarketCardData };

/**
 * Two markets on the KOI coin and two on the SOL / USD feed, siblings each with their own pots, plus two TSLA stock
 * tokens (xStocks' and Ondo's: different tokens, so not siblings) and a sunset WAGMI. Each card's `key` is
 * `marketSlug(identity, BOARD)` and its `siblings` is `siblingCount(identity, BOARD)`, which the tests check.
 */
export const BOARD: readonly SampleMarket[] = [
  { address: sampleKey("1a2b3c4d5e6f"), kind: "coin", symbol: "KOI", asset: KOI_TOKEN, listedAt: AS_OF - 30 * DAY, card: KOI },
  { address: sampleKey("2b3c4d5e6f70"), kind: "coin", symbol: "KOI", asset: KOI_TOKEN, listedAt: AS_OF - 2 * DAY, card: KOI_2 },
  { address: sampleKey("75a100000001"), kind: "stock", symbol: "TSLAx", asset: TSLAX_FEED, listedAt: AS_OF - 21 * DAY, card: TSLAX },
  { address: sampleKey("75a100000002"), kind: "stock", symbol: "TSLAon", asset: TSLAON_FEED, listedAt: AS_OF - 14 * DAY, card: TSLAON },
  { address: sampleKey("e71100000001"), kind: "feed", symbol: "SOL", quote: "USD", asset: SOL_USD_FEED, listedAt: AS_OF - 30 * DAY, card: SOL },
  { address: sampleKey("e71100000002"), kind: "feed", symbol: "SOL", quote: "USD", asset: SOL_USD_FEED, listedAt: AS_OF - 3 * DAY, card: SOL_2 },
  { address: sampleKey("000000000001"), kind: "coin", symbol: "WAGMI", asset: sampleKey("000000a9a31", 0x00), live: false, listedAt: AS_OF - 60 * DAY, card: SUNSET },
];

/** The house market's pin (name → market address), so a bare /m/koi finds its first market, as the house pin does. */
export const PINS: Readonly<Record<string, string>> = { koi: BOARD[0]!.address };
