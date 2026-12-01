// The coin search and the runners, for a chain where coins list: on Elysium no coin lists, so the box answers both 400
// (every market is in /api/markets). ERC-20 reads, shapes as before. `mint` keeps its name and holds a token address.
// `launchpad` says a launchpad the box recognizes launched the coin (a runner's badge too). Runner venues are Uniswap V3
// or v4. Adds /tokenlist.json (Uniswap token-list format), which serves every side token on Elysium too.
import { z } from "zod";
import { CatIn, CategoryIn } from "./legacy";
import { Address, ChainId, nullableNumber, Side, UnixMillis } from "./primitives";

const usd = nullableNumber;

// ───────────── /api/search ─────────────

/** Longest search forwarded: q is trimmed and cut to 48 characters. */
export const SEARCH_MAX = 48;

export const SearchQuery = z.object({
  q: z
    .string()
    .trim()
    .transform((s) => s.slice(0, SEARCH_MAX))
    .meta({ description: `Name or symbol, trimmed and cut to ${SEARCH_MAX} characters; under 2 characters answers with no tokens` }),
  cat: CatIn.optional(),
});

export const SearchHit = z
  .object({
    mint: Address.meta({ description: "Token address" }),
    symbol: z.string(),
    name: z.string(),
    logo: z.string().nullable(),
    price: usd.meta({ description: "USD" }),
    mc: usd.meta({ description: "Market cap, USD" }),
    liq: usd.meta({ description: "Liquidity, USD" }),
    vol24: usd.meta({ description: "24 h volume, USD" }),
    chg24: nullableNumber.meta({ description: "24 h change, percent (12.5 = +12.5%)" }),
    verified: z.boolean().meta({ description: "Checked on chain" }),
    launchpad: z.boolean().meta({ description: "Launched on a launchpad the box recognizes" }),
    category: CategoryIn,
  })
  .meta({ description: "One token hit" });
export type SearchHit = z.output<typeof SearchHit>;

export const SearchResponse = z
  .object({
    q: z.string(),
    cat: CatIn.nullable(),
    tokens: z.array(SearchHit).meta({ description: "Biggest 24 h volume first" }),
    error: z.string().optional().meta({ description: "Why the list is empty when the chain has no token data (status 200); a failure at the data sources is a 503 instead" }),
  })
  .meta({ description: "Tokens on the chain whose name or symbol contains the query" });
export type SearchResponse = z.output<typeof SearchResponse>;

// ───────────── /api/runners ─────────────

export const RunnersQuery = z.object({ cat: CatIn.optional() });

export const Runner = z
  .object({
    mint: Address,
    symbol: z.string(),
    name: z.string(),
    logo: z.string().nullable(),
    price: usd,
    mc: usd,
    vol24: usd,
    chg24: nullableNumber,
    liq: usd,
    rank: nullableNumber,
    launchpad: z.boolean(),
    category: CategoryIn,
    badge: z.enum(["stock", "launchpad", "major"]).meta({ description: "What the coin is: a tokenized stock, a launchpad coin, or a major with a feed" }),
    market: z
      .object({ key: Address, levUp: nullableNumber, levDown: nullableNumber })
      .nullable()
      .meta({ description: "The market already open on it, if any: the place to trade it" }),
    listable: z
      .object({
        id: Address.meta({ description: "The Uniswap V3 pool, or the v4 pool's V4PoolOracle" }),
        venue: z.enum(["uniswap-v3", "uniswap-v4"]),
        quote: z.string().meta({ description: "WHYPE (V3), HYPE or an allowlisted quote token's symbol (v4)", examples: ["WHYPE", "HYPE"] }),
        tvl: z.number().nonnegative(),
      })
      .nullable()
      .meta({ description: "Launchpad coins: the pool a new market would read, when a factory accepts one: the canonical coin/WHYPE Uniswap V3 pool, else the coin's Uniswap v4 pool" }),
    feed: Address.nullable().optional().meta({ description: "Stocks and majors: the Chainlink feed proxy a new market would read, when the chain has one" }),
    reason: z.string().nullable().optional().meta({ description: "Why neither `listable` nor `feed` is set, when neither is" }),
    venue_hint: z.enum(["uniswap-v3", "uniswap-v4"]).nullable().meta({ description: "The venue of `listable` (kept for older clients)" }),
  })
  .meta({ description: "A token trading actively on the chain right now, with what it is and how to trade or list it here" });
export type Runner = z.output<typeof Runner>;

export const RunnersResponse = z
  .object({ at: UnixMillis, cat: CatIn.nullable(), runners: z.array(Runner), error: z.string().optional() })
  .meta({ description: "The most active tokens on the chain now: stocks, launchpad coins and majors only" });
export type RunnersResponse = z.output<typeof RunnersResponse>;

// ───────────── /api/poolvol ─────────────

/** Most pools per /api/poolvol call. */
export const POOLVOL_MAX = 20;

export const PoolVolQuery = z.object({
  ids: z
    .string()
    .transform((s) => s.split(",").map((t) => t.trim()).filter(Boolean))
    .pipe(z.array(Address).min(1).max(POOLVOL_MAX))
    .meta({ description: `Comma-separated pool addresses, 1–${POOLVOL_MAX} (blanks skipped)` }),
});
export const PoolVol = z.object({ vol24: usd, liq: usd }).meta({ description: "24 h volume and liquidity, USD; null when unknown" });
export const PoolVolResponse = z.record(Address, PoolVol).meta({ description: "Per pool address" });
export type PoolVol = z.output<typeof PoolVol>;
export type PoolVolResponse = z.output<typeof PoolVolResponse>;

// ───────────── /api/asset, /api/meta, /api/icon, /api/img ─────────────

export const AssetInfo = z
  .object({
    mint: Address.meta({ description: "Token address" }),
    name: z.string(),
    symbol: z.string(),
    image: z.string().nullable(),
    decimals: z.int().min(0).max(255),
  })
  .meta({ description: "A token's ERC-20 metadata and image" });
export type AssetInfo = z.output<typeof AssetInfo>;


export const AssetQuery = z.object({ mint: Address.meta({ description: "Token address" }) });
export const SideImageQuery = z.object({
  mint: Address.meta({ description: "The underlying token" }),
  s: z.enum(["up", "down"]).optional().meta({ description: "Side (default up)" }),
});

export const TokenMeta = z
  .object({
    name: z.string(),
    symbol: z.string(),
    description: z.string(),
    image: z.string(),
    external_url: z.string(),
    attributes: z.array(z.object({ trait_type: z.string(), value: z.string() })),
  })
  .meta({ description: "Token metadata for an UP or DOWN side token, built from the token it tracks" });
export type TokenMeta = z.output<typeof TokenMeta>;

// ───────────── /tokenlist.json ─────────────

export const TokenListToken = z.object({
  chainId: ChainId,
  address: Address,
  name: z.string().min(1).max(60),
  symbol: z.string().min(1).max(20),
  decimals: z.int().min(0).max(255),
  logoURI: z.string().optional(),
  tags: z.array(z.string()).optional(),
  extensions: z
    .object({ market: Address, side: Side, underlying: Address.nullable() })
    .optional()
    .meta({ description: "Side tokens: their market, side and underlying" }),
});

export const TokenList = z
  .object({
    name: z.string(),
    timestamp: z.string().meta({ description: "ISO 8601" }),
    version: z.object({ major: z.int().nonnegative(), minor: z.int().nonnegative(), patch: z.int().nonnegative() }),
    logoURI: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    tokens: z.array(TokenListToken),
  })
  .meta({ description: "Every side token, in the Uniswap token-list format" });
export type TokenList = z.output<typeof TokenList>;
