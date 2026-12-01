// Inputs to the cards and link previews: plain, JSON-safe data objects. The box (services/box) fills them from
// the API's market rows (api-types' Market, from the indexer's fold) and passes them in; nothing here reads the chain.
// Amounts are display numbers (HYPE, or the market's quote unit), not wei: these objects only ever become pictures and
// meta tags.

/** The three market kinds, as api-types names them. All run at a fixed 100×, uncapped. */
export type MarketKind = "coin" | "stock" | "feed";

export type Side = "up" | "down";

/** @sagitta/sdk's MARKET_CATEGORIES, by value (this file stays free of imports). */
export type MarketCategory = "stock" | "crypto" | "memecoin" | "stable" | "other";

/** Lifecycle, as the core design names it. Anything other than "active" shows as a badge on the card. */
export type MarketStatus = "active" | "sunset" | "frozen";

/** One applied reading for the sparkline. */
export interface PricePoint {
  /** Unix seconds. */
  t: number;
  /** Price in the market's quote unit. */
  p: number;
}

/**
 * Whether a stock or feed market's price is coming in. A 24/5 stock token pauses over each weekend and on market
 * holidays, so "closed" is normal there and is not "stale".
 */
export interface PriceStatus {
  /** live: readings are arriving. closed: the underlying's market is shut. stale: no reading for longer than expected. */
  state: "live" | "closed" | "stale";
  /** Unix seconds of the latest applied reading. */
  updatedAt?: number | null;
  /** Unix seconds the underlying's market reopens, for a closed one. */
  reopensAt?: number | null;
}

/** Everything the market card (/m/:key) and its link preview show. */
export interface MarketCardData {
  /**
   * The /m/:key path segment: the market's slug on the current board, `marketSlug(identity, board)` from @sagitta/sdk
   * (`sol-usd` for a feed's lead market, `tslax` for a stock token's, `koi-1a2b3c4d5e6f` for a coin market, always
   * tagged), or its address.
   */
  key: string;
  kind: MarketKind;
  /**
   * What the market trades, as @sagitta/sdk's marketCategory names it; the box sets it from the market row. With `kind`
   * it decides how the card and the preview name the market (`marketLabel` in text.ts): a stock token by its own symbol
   * (TSLAx, labelled Stock), a memecoin by its cashtag ($KOI), a feed by its pair (SOL/USD).
   */
  category?: MarketCategory | null;
  /**
   * The market's own symbol, without the $: a stock token's own (TSLAx, TSLAon, Backpack's TSLA), a coin's, or a feed's
   * base asset (SOL).
   */
  symbol: string;
  /** The token's or asset's name: a stock token's ("Tesla xStock"), a coin's, a feed's asset ("Solana"). */
  name?: string | null;
  /**
   * The side tokens' symbols as the market wrote them from the Registry's stem (TSLAUP and TSLADN on every issuer's TSLA
   * token, a later epoch's with its number). Shown beside each pot.
   */
  sides?: { up: string; down: string } | null;
  /**
   * The coin's logo as a `data:image/png|jpeg|gif;base64,` URL of at most 256 KiB and 512 px a side, already
   * resized by the box (160 px is plenty). Anything else, remote URLs included, is ignored: the renderer never
   * fetches.
   */
  image?: string | null;
  /**
   * The price unit: HYPE (or a quote token's symbol) for a memecoin, USD for a stock token and a USD feed, a feed's own
   * quote otherwise. Pots and payouts are HYPE whatever it is.
   */
  quote: string;
  /** The latest reading, in `quote` units. */
  price: number | null;
  /** Fractional change over 24 h: 0.042 is +4.2 %. */
  change24h?: number | null;
  /** The last 24 h of readings, oldest first. Two or more points draw the sparkline. */
  series?: readonly PricePoint[];
  /** HYPE in each pot. */
  pots: { up: number; down: number };
  /**
   * Pot NAV per side token, in HYPE, at the last reading. It is not a quote: a ticket fills at the NAV of the first
   * reading after it, before the 4 % fee (and refunds if that reading is lost).
   */
  nav: { up: number | null; down: number | null };
  /** Fixed at 100 for every kind. */
  leverage?: number;
  /** Memecoin markets: the HYPE it takes to move the pool's price by 1 % (api-types `manipulation_cost_hype`). */
  manipulationCostHype?: number | null;
  /**
   * Price source label: a memecoin's pool ("KOI/WHYPE · Uniswap V3 1%"), a stock token's issuer ("xStocks"). A default
   * is derived from the kind and symbol.
   */
  source?: string | null;
  /** Stock and feed markets: whether readings are coming in. */
  feed?: PriceStatus | null;
  status?: MarketStatus;
  /** Mints are paused (a guardian pause, a paused version). Redeems never pause. */
  mintsPaused?: boolean;
  /**
   * How many other markets sit on the same coin, stock token or feed, each with its own pots (`siblingCount` in
   * resolve.ts). The link preview says so, so a sibling's preview is plainly its own market. Not drawn on the card.
   */
  siblings?: number | null;
  /** For an optional "≈ $" hint next to HYPE amounts. */
  hypeUsd?: number | null;
  /** Unix seconds this data was read. Relative times on the card ("2 min ago") count from here. */
  asOf: number;
}

/** One open position on the wallet card. */
export interface WalletPosition {
  /** The market's /m/:key segment. */
  key: string;
  /** The market's own symbol (a stock token's own, TSLAx). */
  symbol: string;
  kind: MarketKind;
  /** As on MarketCardData: a stock token's symbol is drawn plain, a coin's as a cashtag. */
  category?: MarketCategory | null;
  side: Side;
  /** Shares × NAV at the last reading, in HYPE, before the 4 % exit fee. A valuation, not a redeem quote. */
  worthHype: number | null;
  /** That side's "leverage now", L × other pot / own pot, if known. */
  payout?: number | null;
}

/** The wallet card (/p/:wallet). */
export interface WalletCardData {
  /** The wallet, 0x… */
  address: string;
  positions: readonly WalletPosition[];
  /** Tickets waiting for their first reading. */
  pendingTickets?: number;
  /** HYPE the wallet can claim now (refunds, failed pushes, referral fees). */
  claimableHype?: number | null;
  hypeUsd?: number | null;
  asOf: number;
}

/** The generic card. With no fields it is the site card; /meta and a wallet with no positions pass their own headline. */
export interface SiteCardData {
  eyebrow?: string;
  headline?: string;
  body?: string;
}

/** A docs.sagitta.broker page's card: its section and title on the brand background. */
export interface DocCardData {
  /** The sidebar group the page sits in ("Trading"), or none for the home page. */
  section?: string | null;
  title: string;
  /** The page's one-line description. */
  description?: string | null;
}

export type Card =
  | { kind: "market"; data: MarketCardData }
  | { kind: "wallet"; data: WalletCardData }
  | { kind: "site"; data?: SiteCardData }
  | { kind: "doc"; data: DocCardData };
