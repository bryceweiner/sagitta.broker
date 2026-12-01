// What the mock simulation trades on Elysium: stock-token markets (one per token, priced by relayed Jupiter prices; a
// stock's tokens from different issuers grouped by ticker) and crypto markets on relayed Chainlink feeds, the feeds /new
// can list, the sagittarii (simulated wallets) and the arena's agents. SOL / USD carries a second market, a sibling:
// several markets can sit on one token or one feed (owner, 2026-11-04). The stock mints and the feed accounts are the
// real ones from @sagitta/config; every price and pot is invented. POOL_MARKETS and COINS keep the simulation's pool
// mechanics and their tests. Memecoins (MEMECOINS) come from all three origins, each priced in its own quote: a Pump.fun
// coin from Solana and a Pons coin from Robinhood Chain on relayed pool feeds, and a Montra coin from Elysium, which the
// board draws as a v4 pool market; the simulation relays all three as rounds.
import type { OriginKey } from "@sagitta/config/origins";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import type { Address, Category, Issuer } from "../types";
import { fakeAddress } from "./rng";

export type PoolDef = {
  kind: "pool";
  /** HYPE per coin at the start of the simulated day. */
  price0: number;
  /** In-range WHYPE-side virtual reserve, HYPE. */
  depthEth: number;
  /** Share of that depth in launchpad-locked positions (the "verified depth" flag needs most of it). */
  lockedPct: number;
  /** Where the coin launched: on a launchpad (its runner card says Coin), or straight on Uniswap. */
  launchpad: "launchpad-v1" | "uniswap";
  /** Observation slots; the factory raised every listed pool to at least 1,024. */
  cardinality: number;
  /** Chance per 15 s step that someone swaps in the pool (and so writes an observation). */
  swapP: number;
  /** Chance per step of a held push on the pool, and its typical size. */
  pushP: number;
  pushSize: number;
};

/** The stock feeds' parameters are Chainlink's on chain 4663 (0.5% deviation, 24 h heartbeat, 2026-11-04); the
 *  multipliers are the tokens' uiMultiplier() that day. The crypto feeds' are invented. */
export type FeedDef = {
  kind: "feed";
  price0: number;
  hours: "24/7" | "24/5";
  heartbeatS: number;
  deviationBps: number;
  multiplier: number | null;
};

export type MarketDef = {
  /** Seeds the market's address, side tokens, holders and crowd. The symbol for a token's or feed's first market, then
   *  `SOL#2` and so on for its siblings, which share its feed. */
  id?: string;
  /** The plain ticker a stock's tokens group by (TSLA for TSLAx and TSLAon); a feed's base asset. */
  ticker: string;
  /** The market's own symbol when it differs from the ticker: a stock token's (TSLAx, TSLAon). */
  symbol?: string;
  /** A stock token: its issuer and its Solana mint (config's stock list). */
  stock?: { issuer: Issuer; mint: string };
  /** A relayed crypto feed: the Chainlink feed account on Solana it copies. */
  account?: string;
  /** A memecoin's origin chain: its badge, and its quote (SOL, ETH or HYPE). */
  origin?: OriginKey;
  name: string;
  category: Category;
  asset: Address | null;
  /** Volatility per √hour, as a fraction. */
  vol: number;
  /** Starting pots, ETH. */
  pots: [number, number];
  /** Starting NAV per share, ETH. */
  nav: [number, number];
  /** Expected commits per hour. */
  activity: number;
  /** Median commit, ETH. */
  size: number;
  /** Listed this many hours before the simulated day starts. */
  bornH: number;
  holders: [number, number];
  oracle: PoolDef | FeedDef;
};

const pool = (d: Omit<PoolDef, "kind">): PoolDef => ({ kind: "pool", ...d });
const feed = (d: Omit<FeedDef, "kind">): FeedDef => ({ kind: "feed", ...d });

/** A launchpad coin on its pool, for the simulation's pool mechanics (no Elysium market reads a pool). */
const KOI_MARKET: MarketDef = {
  ticker: "KOI",
  name: "Koi",
  category: "memecoin",
  asset: fakeAddress("coin:KOI"),
  vol: 0.012,
  pots: [12.4, 9.8],
  nav: [0.00142, 0.00081],
  activity: 36,
  size: 0.08,
  bornH: 30 * 24,
  holders: [24, 21],
  oracle: pool({ launchpad: "launchpad-v1", price0: 4.12e-6, depthEth: 345, lockedPct: 92, cardinality: 20_000, swapP: 0.75, pushP: 0.0015, pushSize: 0.02 }),
};

/**
 * Memecoin markets on canonical pools: a market kind no Elysium market uses. The simulation's pool mechanics (stored
 * observations, touches, anchors, pushes) keep their tests on these (sim.test.ts passes them to the Sim); the board
 * never lists them.
 */
export const POOL_MARKETS: MarketDef[] = [
  KOI_MARKET,
  {
    ticker: "DELTA",
    name: "Delta",
    category: "memecoin",
    asset: fakeAddress("coin:DELTA"),
    vol: 0.02,
    pots: [2.1, 3.4],
    nav: [0.00094, 0.00117],
    activity: 16,
    size: 0.04,
    bornH: 12 * 24,
    holders: [14, 17],
    oracle: pool({ launchpad: "launchpad-v1", price0: 7.1e-7, depthEth: 48, lockedPct: 81, cardinality: 1_024, swapP: 0.45, pushP: 0.003, pushSize: 0.04 }),
  },
  {
    ticker: "HMM",
    name: "Hmm",
    category: "memecoin",
    asset: fakeAddress("coin:HMM"),
    vol: 0.025,
    pots: [0.82, 1.64],
    nav: [0.00061, 0.00133],
    activity: 10,
    size: 0.03,
    bornH: 6 * 24,
    holders: [9, 12],
    oracle: pool({ launchpad: "launchpad-v1", price0: 2.3e-6, depthEth: 21, lockedPct: 66, cardinality: 1_024, swapP: 0.25, pushP: 0.004, pushSize: 0.06 }),
  },
  {
    ticker: "CASHCAT",
    name: "Cash Cat",
    category: "memecoin",
    asset: fakeAddress("coin:CASHCAT"),
    vol: 0.035,
    pots: [0.35, 0.12],
    nav: [0.00121, 0.00048],
    activity: 6,
    size: 0.015,
    bornH: 3 * 24,
    holders: [8, 5],
    oracle: pool({ launchpad: "launchpad-v1", price0: 5.4e-8, depthEth: 9.4, lockedPct: 74, cardinality: 1_024, swapP: 0.15, pushP: 0.006, pushSize: 0.08 }),
  },
  {
    ticker: "TYGR",
    name: "Tygr",
    category: "memecoin",
    asset: fakeAddress("coin:TYGR"),
    vol: 0.045,
    pots: [0.052, 0.004],
    nav: [0.00104, 0.0009],
    activity: 3,
    size: 0.01,
    bornH: 9,
    holders: [4, 1],
    oracle: pool({ launchpad: "uniswap", price0: 1.9e-7, depthEth: 3.1, lockedPct: 0, cardinality: 1_024, swapP: 0.035, pushP: 0.01, pushSize: 0.12 }),
  },
  // a sibling: its own contract with its own pots, holders and crowd, on the same pool as the market above it, so it reads
  // the same prices. Smaller and younger, so the first market stays the lead and the bigger board.
  { ...KOI_MARKET, id: "KOI#2", pots: [0.9, 2.4], nav: [0.00088, 0.00117], activity: 9, size: 0.03, bornH: 5 * 24, holders: [6, 9] },
];

/** A stock token from config's stock list, by its own symbol. */
function stockToken(symbol: string): { ticker: string; symbol: string; name: string; stock: { issuer: Issuer; mint: string } } {
  const t = SOL_STOCK_TOKENS.find((x) => x.symbol === symbol);
  if (!t) throw new Error(`no stock token ${symbol} in config's stock list`);
  return { ticker: t.ticker, symbol: t.symbol, name: t.name, stock: { issuer: t.issuer, mint: t.mint } };
}

/** A Chainlink feed on Solana from config's list, by its key: the account its relayed feed copies. */
function solFeed(key: string): string {
  const f = SOL_CHAINLINK_FEEDS.find((x) => x.key === key);
  if (!f) throw new Error(`no Chainlink feed ${key} in config's list`);
  return f.feed;
}

/**
 * A stock token's market. xStocks' and Backpack's tokens trade around the clock; Ondo's follow the US session (24/5),
 * so their first reading after a closure pays the move but fills nothing new.
 */
const stock = (symbol: string, d: Omit<MarketDef, "ticker" | "symbol" | "name" | "stock" | "category" | "asset" | "oracle"> & { price0: number }): MarketDef => {
  const t = stockToken(symbol);
  const { price0, ...rest } = d;
  return { ...t, ...rest, category: "stock", asset: null, oracle: feed({ price0, hours: t.stock.issuer === "ondo" ? "24/5" : "24/7", heartbeatS: 86_400, deviationBps: 50, multiplier: null }) };
};

const SOL_MARKET: MarketDef = {
  ticker: "SOL",
  name: "Solana",
  account: solFeed("SOL"),
  category: "crypto",
  asset: null,
  vol: 0.005,
  pots: [18.2, 16.9],
  nav: [0.00113, 0.00097],
  activity: 24,
  size: 0.15,
  bornH: 30 * 24,
  holders: [22, 20],
  oracle: feed({ price0: 142.3, hours: "24/7", heartbeatS: 180, deviationBps: 50, multiplier: null }),
};

/** A memecoin from one of the three origins, its price in its own quote; invented names, pots and prices. */
const memecoin = (ticker: string, name: string, origin: OriginKey, price0: number, d: Pick<MarketDef, "vol" | "pots" | "nav" | "activity" | "size" | "bornH" | "holders">): MarketDef => ({
  ticker,
  name,
  origin,
  category: "memecoin",
  asset: null,
  ...d,
  oracle: feed({ price0, hours: "24/7", heartbeatS: 600, deviationBps: 100, multiplier: null }),
});

/** One memecoin per origin: a Pump.fun coin (SOL), a Pons coin (ETH) and a Montra coin (HYPE). */
export const MEMECOINS: MarketDef[] = [
  memecoin("PIP", "Pip", "solana", 2.4e-6, { vol: 0.03, pots: [1.9, 1.3], nav: [0.00112, 0.00091], activity: 14, size: 0.03, bornH: 2 * 24, holders: [11, 8] }),
  memecoin("MOSS", "Moss", "robinhood", 3.1e-8, { vol: 0.028, pots: [0.8, 1.1], nav: [0.00094, 0.00105], activity: 8, size: 0.02, bornH: 30, holders: [6, 7] }),
  memecoin("KITE", "Kite", "elysium", 4.2e-6, { vol: 0.032, pots: [1.2, 0.7], nav: [0.00118, 0.00083], activity: 10, size: 0.025, bornH: 20, holders: [8, 5] }),
];

export const MARKETS: MarketDef[] = [
  // one ticker, two issuers: TSLAx and TSLAon are separate markets, grouped under TSLA
  stock("TSLAx", { price0: 442.1, vol: 0.006, pots: [3.3, 5.8], nav: [0.00078, 0.00131], activity: 12, size: 0.06, bornH: 21 * 24, holders: [12, 15] }),
  stock("TSLAon", { price0: 441.8, vol: 0.006, pots: [1.4, 0.9], nav: [0.00109, 0.00092], activity: 6, size: 0.04, bornH: 12 * 24, holders: [7, 6] }),
  stock("NVDAx", { price0: 207.3, vol: 0.004, pots: [4.2, 2.7], nav: [0.00126, 0.00083], activity: 12, size: 0.06, bornH: 21 * 24, holders: [15, 11] }),
  stock("NVDAon", { price0: 207.1, vol: 0.004, pots: [2.2, 1.5], nav: [0.00118, 0.00088], activity: 7, size: 0.05, bornH: 18 * 24, holders: [9, 8] }),
  stock("SPYx", { price0: 683.9, vol: 0.0025, pots: [1.6, 1.2], nav: [0.00104, 0.00096], activity: 5, size: 0.04, bornH: 14 * 24, holders: [7, 6] }),
  SOL_MARKET,
  {
    ticker: "BTC",
    name: "Bitcoin",
    account: solFeed("BTC"),
    category: "crypto",
    asset: null,
    vol: 0.0035,
    pots: [9.3, 11.1],
    nav: [0.00089, 0.00109],
    activity: 16,
    size: 0.12,
    bornH: 30 * 24,
    holders: [16, 19],
    oracle: feed({ price0: 96_400, hours: "24/7", heartbeatS: 180, deviationBps: 50, multiplier: null }),
  },
  // a sibling: its own contract with its own pots, holders and crowd, on the same feed as SOL / USD, so it reads the same
  // rounds. Smaller and younger, so the first market stays the lead and the bigger board.
  { ...SOL_MARKET, id: "SOL#2", pots: [2.6, 1.1], nav: [0.00121, 0.00084], activity: 7, size: 0.08, bornH: 8 * 24, holders: [8, 5] },
  ...MEMECOINS,
];

/** Feeds on the mock's list with no market yet: /new lists them, and listing one opens the feed's first market. */
export const UNLISTED_FEEDS: MarketDef[] = [
  stock("AMZNx", { price0: 244.2, vol: 0.0035, pots: [0, 0], nav: [0.001, 0.001], activity: 6, size: 0.04, bornH: 0, holders: [0, 0] }),
  stock("AAPL", { price0: 268.4, vol: 0.003, pots: [0, 0], nav: [0.001, 0.001], activity: 6, size: 0.04, bornH: 0, holders: [0, 0] }),
  {
    ticker: "JUP",
    name: "Jupiter",
    account: solFeed("JUP"),
    category: "crypto",
    asset: null,
    vol: 0.008,
    pots: [0, 0],
    nav: [0.001, 0.001],
    activity: 5,
    size: 0.04,
    bornH: 0,
    holders: [0, 0],
    oracle: feed({ price0: 0.84, hours: "24/7", heartbeatS: 180, deviationBps: 150, multiplier: null }),
  },
];

/** A market's own symbol: a stock token's (TSLAx), else its ticker. Keys its relayed feed and its first market. */
export const symbolOf = (d: Pick<MarketDef, "symbol" | "ticker">) => d.symbol ?? d.ticker;

/** Coins the pool tests list (a market kind no Elysium market uses). Only coins with a canonical 1% pool can list. */
export type CoinDef = {
  symbol: string;
  name: string;
  address: Address;
  kind: "memecoin" | "stock" | "crypto" | "stable";
  mc: number;
  vol24: number;
  chg24: number;
  /** Null: no 1% pool yet. */
  pool: { price: number; depthEth: number; lockedPct: number; cardinality: number; launchpad: "launchpad-v1" | "uniswap" } | null;
  /** Why it cannot list, when it cannot. */
  reason?: string;
};

const coin = (symbol: string, name: string, mc: number, vol24: number, chg24: number, p: CoinDef["pool"], reason?: string): CoinDef => ({
  symbol,
  name,
  address: fakeAddress(`coin:${symbol}`),
  kind: "memecoin",
  mc,
  vol24,
  chg24,
  pool: p,
  ...(reason ? { reason } : {}),
});
export const COINS: CoinDef[] = [
  coin("FROGE", "Froge", 1_840_000, 212_000, 18.4, { price: 3.3e-7, depthEth: 27, lockedPct: 88, cardinality: 32, launchpad: "launchpad-v1" }),
  coin("MOTH", "Moth", 640_000, 98_000, -6.2, { price: 1.1e-7, depthEth: 12.5, lockedPct: 79, cardinality: 1, launchpad: "launchpad-v1" }),
  coin("BRRR", "Money Printer", 2_900_000, 410_000, 42.7, { price: 8.8e-6, depthEth: 61, lockedPct: 90, cardinality: 128, launchpad: "launchpad-v1" }),
  coin("OWL", "Night Owl", 210_000, 31_000, 3.1, { price: 4.4e-8, depthEth: 4.2, lockedPct: 0, cardinality: 1, launchpad: "uniswap" }),
  coin("LUMEN", "Lumen", 95_000, 7_400, -12.9, { price: 2.2e-8, depthEth: 1.6, lockedPct: 71, cardinality: 1, launchpad: "launchpad-v1" }),
  coin("ZOOT", "Zoot", 48_000, 0, 0, null, "No 1% pool yet. A market needs the canonical pool: V3Factory.getPool(coin, WHYPE, 10000)."),
];

/** The sagittarii: simulated wallets that trade the mock board. */
export const WALLETS: Address[] = Array.from({ length: 84 }, (_, i) => fakeAddress(`wallet:${i}`));
/** The keeper that pokes, touches and executes when nobody else does. */
export const KEEPER: Address = fakeAddress("keeper");
/** The house's burn vault, holding the burn share in HYPE. */
export const BURN_VAULT: Address = fakeAddress("burnvault");

export type AgentDef = { name: string; model: string; wallet: Address; seed: number; joined: string; cohort: string; bias: "thin" | "trend" | "fade" };
export const AGENTS: AgentDef[] = [
  { name: "nash", model: "nash.mjs", wallet: WALLETS[0]!, seed: 1, joined: "2026-10-28", cohort: "house", bias: "thin" },
  { name: "fletcher", model: "sagitta.mjs + LLM", wallet: WALLETS[1]!, seed: 0.5, joined: "2026-10-29", cohort: "llm", bias: "trend" },
  { name: "quiver", model: "sagitta.mjs + LLM", wallet: WALLETS[2]!, seed: 0.5, joined: "2026-10-29", cohort: "llm", bias: "fade" },
  { name: "longbow", model: "momentum", wallet: WALLETS[3]!, seed: 0.5, joined: "2026-10-30", cohort: "rules", bias: "trend" },
  { name: "volley", model: "thin-side", wallet: WALLETS[4]!, seed: 0.5, joined: "2026-10-30", cohort: "rules", bias: "thin" },
  { name: "ballista", model: "mean-revert", wallet: WALLETS[5]!, seed: 0.5, joined: "2026-11-01", cohort: "rules", bias: "fade" },
  { name: "toxophilite", model: "sagitta.mjs + LLM", wallet: WALLETS[6]!, seed: 0.25, joined: "2026-11-02", cohort: "llm", bias: "thin" },
];
