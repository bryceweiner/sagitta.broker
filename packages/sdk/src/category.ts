// What kind of asset a market trades, in plain words: stock · crypto · memecoin · stable, stocks first (owner:
// tokenized stocks lead everywhere). On Elysium the category follows from the list a market's relayed feed is on
// (packages/config feed-identity, the Solana line's category.ts): a stock token's feed (xStocks, Ondo or Backpack) is a
// stock; a memecoin's pool feed (a Pump.fun or Pons coin, the Pool class) and a Montra coin's V4 market are memecoins;
// one of the 13 Chainlink feeds relayed from Solana is crypto, a stablecoin, or other (the exchange rates), by its own
// class. Robinhood Chain's rule (Chainlink's directory classes and the Registry's Equity24x5 hours) stays as
// rhMarketCategory for the RH lanes. The API, the box, the app and the SDK all read this one list and its order.

import { entryOfSource, FEED_CLASS, type PoolEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";

/** Every category a market can carry, in board order: stocks first. */
export const MARKET_CATEGORIES = ["stock", "crypto", "memecoin", "stable", "other"] as const;
export type MarketCategory = (typeof MARKET_CATEGORIES)[number];

/** The categories a list can be filtered on; stable and other show under All only. */
export const FILTER_CATEGORIES = ["stock", "crypto", "memecoin"] as const satisfies readonly MarketCategory[];
export type FilterCategory = (typeof FILTER_CATEGORIES)[number];

/** Chip and section names. */
export const CATEGORY_LABEL: Readonly<Record<MarketCategory, string>> = {
  stock: "Stocks",
  crypto: "Crypto",
  memecoin: "Memecoins",
  stable: "Stablecoins",
  other: "Other",
};
/** One market of the category, in a sentence ("a stock"). */
export const CATEGORY_SINGULAR: Readonly<Record<MarketCategory, string>> = {
  stock: "stock",
  crypto: "crypto asset",
  memecoin: "memecoin",
  stable: "stablecoin",
  other: "asset",
};

/** A category's place in board order (0 is first). */
export const categoryRank = (c: string): number => {
  const i = (MARKET_CATEGORIES as readonly string[]).indexOf(c);
  return i < 0 ? MARKET_CATEGORIES.length : i;
};

/** The old names (meme, major, stonk), read as the new ones while links and responses that carry them are still around. */
export const RENAMED_CATEGORY: Readonly<Record<string, FilterCategory>> = { meme: "memecoin", major: "crypto", stonk: "stock" };

export const isMarketCategory = (s: unknown): s is MarketCategory => typeof s === "string" && (MARKET_CATEGORIES as readonly string[]).includes(s);
export const isFilterCategory = (s: unknown): s is FilterCategory => typeof s === "string" && (FILTER_CATEGORIES as readonly string[]).includes(s);

/** Stablecoin symbols a USD feed can price (the Solana line's list). */
const STABLE = /^(USDC|USDT|USD1|USDG|PYUSD|USDS|USDE|DAI|EURC|OUSD|USDAI)$/i;

/** A Solana Chainlink feed's class (packages/config `SolFeedClass`), when the caller knows it. */
export type ChainlinkClass = "crypto" | "stablecoin" | "exchange-rate";

/**
 * A market's category: a stock-token market is a stock and a coin (pool) market a memecoin, whatever their symbols
 * (anyone can name a coin TSLA); a feed is a stablecoin (its class, or a stablecoin's symbol), other (an exchange rate),
 * or crypto.
 */
export function marketCategory(m: { readonly kind: "coin" | "stock" | "feed"; readonly symbol: string; readonly feedClass?: ChainlinkClass | null }): MarketCategory {
  if (m.kind === "stock") return "stock";
  if (m.kind === "coin") return "memecoin";
  if (m.feedClass === "stablecoin" || STABLE.test(m.symbol)) return "stable";
  if (m.feedClass === "exchange-rate") return "other";
  return "crypto";
}

/** The Chainlink feeds on Solana by account: their own class. */
const SOL_FEED_CLASS: ReadonlyMap<string, ChainlinkClass> = new Map(SOL_CHAINLINK_FEEDS.map((f) => [f.feed, f.class]));

/**
 * A relayed feed's category from the list its entry is on: a stock token's feed is a stock; a memecoin's pool feed a
 * memecoin, whatever its stem; a relayed Chainlink feed takes its feed's class. The entry comes from the feed's source
 * (entryOfSource) or its pool (feed-identity's poolEntry), never from its symbol.
 */
export function entryCategory(entry: Pick<RelayedEntry | PoolEntry, "kind" | "account" | "stem">): MarketCategory {
  if (entry.kind === "stock") return marketCategory({ kind: "stock", symbol: entry.stem });
  if (entry.kind === "pool") return marketCategory({ kind: "coin", symbol: entry.stem });
  return marketCategory({ kind: "feed", symbol: entry.stem, feedClass: SOL_FEED_CLASS.get(entry.account) ?? null });
}

/**
 * The category of a relayed feed's source word (its `source()`): entryCategory of the entry it names; for a source no
 * entry names, a memecoin when the Registry lists the feed in the Pool class (`feedClass` 2: a pool feed's source word
 * is a hash, on no list), else a feed by its symbol.
 */
export function sourceCategory(source: string, symbol: string, feedClass?: number | null): MarketCategory {
  const entry = entryOfSource(source);
  if (entry) return entryCategory(entry);
  return feedClass === FEED_CLASS.Pool ? marketCategory({ kind: "coin", symbol }) : marketCategory({ kind: "feed", symbol });
}

// ───────────── Robinhood Chain (the RH lanes) ─────────────

/** Stablecoin symbols a non-equity USD feed on Robinhood Chain can price. */
const RH_STABLE = /^(USDG|USDC|USDT|DAI|USDE|USDS|PYUSD|EURC)$/i;

/** Chainlink's directory classes on Robinhood Chain (packages/config `FeedClass`), when the caller knows the feed's. */
export type DirectoryClass = "equity" | "commodity" | "crypto" | "stablecoin" | "exchange-rate";

/**
 * A Robinhood Chain market's category. `equity` is the feed's Registry class (Equity24x5) or Chainlink's
 * `us_equities_24/5` hours; `stockToken` says the feed prices a Robinhood stock token (packages/config
 * CHAINLINK_FEEDS[].token in STOCK_TOKENS), which makes it a stock whatever its hours: GLD, Robinhood's gold ETF token,
 * has a 24/7 commodity feed. `directory` refines the rest when Chainlink's directory class is known. A pool market is
 * always a memecoin.
 */
export function rhMarketCategory(m: {
  readonly kind: "pool" | "feed";
  readonly equity: boolean;
  readonly symbol: string;
  readonly directory?: DirectoryClass | null;
  readonly stockToken?: boolean;
}): MarketCategory {
  if (m.kind === "pool") return "memecoin";
  if (m.equity || m.stockToken || m.directory === "equity") return "stock";
  if (m.directory === "stablecoin" || RH_STABLE.test(m.symbol)) return "stable";
  if (m.directory === "commodity" || m.directory === "exchange-rate") return "other";
  return "crypto";
}
