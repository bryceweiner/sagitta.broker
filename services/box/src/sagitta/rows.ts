// The market row every endpoint shares (api-types market.ts), built from the indexer's market record and either the
// SDK's live view (readMarkets: pots, supplies, NAV, gate) or, when the chain cannot be read, the indexer's fold.
// Renames as api-types records them: price_rfstacc -> nav_hype, pot_sol -> pot_hype. The price series and the oracle's
// prices come from the readings the market applied (Rule zero: never live slot0, observe(), reserves or balances).
// C3: a V4 market (kind 2) is a pool market on venue uniswap-v4 (never a feed), with its v4 terms and proof status; a
// quote market is priced in its quote, with an ETH figure for reference only; a market's route closes on its coin's
// block, its quote's delisting or a pin of its route to another pool (Registry._routeClosed), each with its own risk
// text; a due loss-run freeze (freezeDue()) is a risk of its own; the house token's market carries the burn panel.
// Elysium (from the Solana line's rows): every row names how it is priced (its badge), and a market on a relayed feed
// carries its reading status. A relayed feed that relays a stock token of config's list (feed-identity.ts) makes a
// `stock` row: the token's own symbol (TSLAx) and its underlying's ticker (TSLA), its issuer, the session (@sagitta/sdk
// stockSession: Ondo's 24/5 tokens follow the US equity calendar, every other issuer's trade around the clock and carry
// null), and its price as the share price, the price per token a wallet shows: the signed per-raw-unit price divided by
// the token's ScaledUiAmount multiplier in force now (1 for a mint without one, or not read yet). A relayed Chainlink
// feed stays a `feed` row, with the Solana account it relays.
// Memecoins (docs/decisions.md, "Elysium memecoins", "Memecoin rows"): a Feed market on a memecoin's pool feed (the
// Registry's Pool class; the indexer's PoolFeedListed fold gives its origin and pool, relayed.ts its entry) is a coin of
// that origin: a `feed` row (it is a Feed market on chain, so a commit's kind agrees) in the memecoin category, with
// `origin`, venue pumpswap (Solana) or uniswap-v4 (Robinhood Chain), its feed class `pool`, and its prices per whole
// coin in its own quote (SOL or ETH: the signed raw-unit answer scaled by the decimals, the entry's `scale`). A V4
// market on Elysium is a Montra coin, origin elysium, priced in HYPE. Its slug is `<stem>-<origin>-<tag>` (identityOf).

import type { Badge, BurnPanel, FeedInfo, Market, MarketSnapshot, ProofStatus, ReadingStatus } from "@sagitta/api-types";
import { marketState, type RegistryState, type SagittaMarket, type V4Pool } from "@sagitta/indexer";
import { CHAINLINK_FEEDS, QUOTE_TOKENS, STOCK_TOKENS, TOKEN_DECIMALS, TOKENS } from "@sagitta/config";
import { FEED_CLASS, type PoolEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { ORIGINS, type OriginKey } from "@sagitta/config/origins";
import {
  cleanSymbol,
  entryCategory,
  freezeDueOf,
  LEVERAGE,
  lossRunOpen,
  marketCategory,
  parseFeed,
  participate,
  rhMarketCategory,
  sourceCategory,
  stockHours,
  stockSession,
  type MarketIdentity,
  type MarketView,
} from "@sagitta/sdk";
import { getAddress, type Address } from "viem";

export const WEI = 1e18;
const E36 = 1e36;

/** What a row needs of a market's state, from the SDK's view or the indexer's fold. */
export interface MarketNow {
  readonly status: 0 | 1 | 2;
  readonly pot: readonly [bigint, bigint];
  readonly supply: readonly [bigint, bigint];
  readonly escrowShares: readonly [bigint, bigint];
  readonly navE36: readonly [bigint, bigint] | null;
  readonly live: readonly [boolean, boolean] | null;
  readonly epoch: readonly [number, number];
  /** Each side's current-epoch token. */
  readonly token: readonly [Address, Address];
  readonly leverage: number;
  readonly lastTickWad: bigint;
  readonly lastObs: number;
  readonly lastTime: number;
  /** Registry.mintGate's open, when it was read. */
  readonly gateOpen: boolean | null;
  readonly minRedeem: bigint | null;
  readonly execBountyCap: bigint | null;
  readonly head: bigint;
  readonly tail: bigint;
  readonly accruedBurn: bigint;
  /** V4: config().proofFee (null when unknown); 0 on Pool and Feed markets. */
  readonly proofFee: bigint | null;
  /** V4: the loss run, state().lastLossAt and its start (state().cursor); 0 before the first loss. */
  readonly lastLossAt: number;
  readonly runStart: number;
  /** V4: freezeDue(). */
  readonly freezeDue: boolean;
  readonly retireTime: number;
  /** "live": read from the chain now; "fold": the indexer's replay, as of its last indexed block. */
  readonly via: "live" | "fold";
}

export function fromView(v: MarketView): MarketNow {
  return {
    status: v.status,
    pot: v.pot,
    supply: v.supply,
    escrowShares: v.escrowShares,
    navE36: v.navE36,
    live: v.live,
    epoch: v.epoch,
    token: v.token,
    leverage: Number(v.leverage),
    lastTickWad: v.lastTickWad,
    lastObs: v.lastObs,
    lastTime: v.lastTime,
    gateOpen: v.gate?.open ?? null,
    minRedeem: v.minRedeem,
    execBountyCap: v.execBountyCap,
    head: v.head,
    tail: v.tail,
    accruedBurn: v.accruedBurn,
    proofFee: v.proofFee,
    lastLossAt: v.lastLossAt,
    runStart: v.kind === 2 ? Number(v.cursor) : 0,
    freezeDue: v.freezeDue,
    retireTime: v.retireTime,
    via: "live",
  };
}

/** The fold's state, or null before the market's first event was folded. Tokens of later epochs come from `tokens`. */
export function fromFold(m: SagittaMarket, epochTokens: (side: 0 | 1, epoch: number) => Address | null): MarketNow | null {
  const s = m.state;
  if (!s) return null;
  return {
    status: (s.status === 1 ? 1 : s.status === 2 ? 2 : 0) as 0 | 1 | 2,
    pot: s.pot,
    supply: s.supply,
    escrowShares: s.escrowShares,
    navE36: s.navE36,
    live: s.live,
    epoch: s.epoch,
    token: [epochTokens(0, s.epoch[0]) ?? m.tokens[0], epochTokens(1, s.epoch[1]) ?? m.tokens[1]],
    leverage: LEVERAGE,
    lastTickWad: s.lastTickWad,
    lastObs: s.lastObs,
    lastTime: s.lastTime,
    gateOpen: null,
    minRedeem: null,
    execBountyCap: null,
    head: BigInt(s.head),
    tail: BigInt(s.tail),
    accruedBurn: s.accruedBurn,
    proofFee: m.kind === 2 ? m.proofFee : 0n,
    lastLossAt: s.lastLossAt,
    runStart: m.kind === 2 ? Number(s.cursor ?? 0n) : 0,
    freezeDue: m.kind === 2 && freezeDueOf({ kind: 2, status: s.status, lastLossAt: s.lastLossAt, runStart: Number(s.cursor ?? 0n) }),
    retireTime: s.retireTime,
    via: "fold",
  };
}

const checksum = (a: string): Address => getAddress(a);

/** The handle: the listing's symbol, else the UP symbol without its suffix. */
export function symbolOf(m: SagittaMarket): string {
  if (m.symbol) return m.symbol;
  const up = m.symbols[0];
  return up && /UP$/.test(up) ? up.slice(0, -2) : cleanSymbol(null);
}

/** What a feed market's feed is, from the deployment's feed list (description and class) when it names the proxy. */
export interface FeedMeta {
  readonly proxy: Address;
  readonly description: string;
  /** Chainlink's marketHours schedule. */
  readonly equity: boolean;
}

export function feedPair(m: SagittaMarket, meta: FeedMeta | undefined): { base: string; quote: string } {
  const p = meta ? parseFeed(meta.description, () => meta.equity) : null;
  return p ?? { base: symbolOf(m), quote: "USD" };
}

/**
 * A Feed market's pair, as its row (`feed.id`, `oracle.quote`) and its slug both read it: a relayed feed's from its
 * entry's description (TSLAx / USD, SOL / USD, LBTC-BTC Exchange Rate as LBTC / BTC), as the site reads its Chainlink
 * name; else the record's feed list (feedPair).
 */
export function marketPair(m: SagittaMarket, meta: FeedMeta | undefined, entry: Pick<RelayedEntry | PoolEntry, "symbol" | "description"> | null | undefined): { base: string; quote: string } {
  return entry ? (parseFeed(entry.description) ?? { base: entry.symbol, quote: "USD" }) : feedPair(m, meta);
}

const ZERO = "0x0000000000000000000000000000000000000000";
const QUOTE_BY_ADDRESS = new Map<string, { symbol: string; decimals: number }>(
  Object.entries(QUOTE_TOKENS).map(([symbol, a]) => [a.toLowerCase(), { symbol, decimals: a.toLowerCase() === TOKENS.usdg.toLowerCase() ? TOKEN_DECIMALS.usdg : a.toLowerCase() === TOKENS.cbbtc.toLowerCase() ? TOKEN_DECIMALS.cbbtc : 18 }]),
);

/** What a pool market is priced in: ETH (the WETH V3 or native-ETH v4 route), or an allowlisted quote token. */
export interface QuoteOf {
  /** The quote token; null for the ETH route. */
  readonly token: Address | null;
  readonly symbol: string;
  readonly decimals: number;
}

const ETH_QUOTE: QuoteOf = { token: null, symbol: "ETH", decimals: 18 };

/**
 * The listing's quote: a quote market's token when the listing names one this deployment allowlists (config's
 * QUOTE_TOKENS, or a QuoteSet the indexer saw), else ETH (WETH and native ETH are the ETH route).
 */
export function quoteOf(m: SagittaMarket, registry?: RegistryState): QuoteOf {
  const q = m.quote?.toLowerCase() ?? null;
  if (m.kind === 1 || !q || q === ZERO) return ETH_QUOTE;
  const known = QUOTE_BY_ADDRESS.get(q);
  if (known) return { token: checksum(q), ...known };
  if (registry?.quotes.has(q)) return { token: checksum(q), symbol: "QUOTE", decimals: 18 };
  return ETH_QUOTE;
}

/** The coin's price in its quote (pool and v4) or the feed's answer (feed) at a reading's tick (1e18-scaled). */
export function priceAt(m: SagittaMarket, tickWad: bigint): number | null {
  const tick = Number(tickWad) / 1e18;
  if (!Number.isFinite(tick)) return null;
  if (m.kind === 1) return 1.0001 ** tick;
  const coinDecimals = m.coinDecimals ?? 18;
  // tick is the log price of token0 in token1: the coin is token0 when UP wins on a rise (V3: coin < quote; v4: the
  // coin is currency0), and decimals shift every price by a constant
  return 1.0001 ** (m.upOnRise ? tick : -tick) * 10 ** (coinDecimals - quoteOf(m).decimals);
}

/** Why the Registry closed a market's pricing route (Registry._routeClosed), or null while it is open. */
export type RouteClosed = "coin" | "underlying" | "quote" | "pin" | "feed";

export function routeClosedOf(m: SagittaMarket, reg: RegistryState): RouteClosed | null {
  if (m.kind === 1) return m.feedId !== null && reg.closedFeeds.has(m.feedId.toLowerCase()) ? "feed" : null;
  const coin = m.coin?.toLowerCase() ?? null;
  if (coin !== null && reg.blockedCoins.has(coin)) return "coin";
  const q = quoteOf(m, reg).token?.toLowerCase() ?? null;
  // a delisted quote closes every market priced in it (review #8)
  if (q !== null && reg.quotes.get(q) === false) return "quote";
  // a pin of the route (the ETH route is shared by WETH V3 and native-ETH v4 markets) to another pool (C3a C2)
  const pin = coin === null ? undefined : q === null ? reg.pins.get(coin) : reg.quotePins.get(`${coin}:${q}`);
  if (pin && pin !== ZERO && pin !== m.source.toLowerCase()) return "pin";
  if (m.underlying !== null && reg.blockedCoins.has(m.underlying.toLowerCase())) return "underlying";
  return null;
}

const ROUTE_RISK: Record<RouteClosed, (m: SagittaMarket, q: QuoteOf) => string> = {
  coin: () => "the Registry blocked its coin: no new mints, and retire() freezes it",
  underlying: () => "the Registry blocked the asset its coin wraps: no new mints, and retire() freezes it",
  quote: (_m, q) => `the Registry delisted its quote ${q.symbol}: no new mints, and retire() freezes it`,
  pin: () => "the Registry pinned another pool for its pricing route, replacing this market's: no new mints, and retire() freezes it",
  feed: () => "the Registry turned its feed off: no new mints, and retire() freezes it",
};

const BY_PROXY = new Map(CHAINLINK_FEEDS.map((f) => [f.proxy.toLowerCase(), f]));
const BY_DESCRIPTION = new Map(CHAINLINK_FEEDS.map((f) => [f.description.toLowerCase(), f]));
const STOCK_TOKEN = new Set(STOCK_TOKENS.map((t) => t.address.toLowerCase()));

/**
 * A feed market's row in Chainlink's directory (packages/config CHAINLINK_FEEDS): by the proxy it reads (`m.source`)
 * first, as on mainnet, then by the description a staging stand-in feed mirrors.
 */
const directoryRow = (m: SagittaMarket, meta?: FeedMeta) => BY_PROXY.get(m.source.toLowerCase()) ?? (meta ? BY_DESCRIPTION.get(meta.description.toLowerCase()) : undefined);

/**
 * The market's category. On Elysium (@sagitta/sdk entryCategory) a relayed feed's comes from the list its source is on:
 * a stock token's feed is a stock, a memecoin's pool feed a memecoin, a relayed Chainlink feed takes its own class; a
 * relayed feed no entry names reads by its source word and the market's feed class (sourceCategory: the Pool class is a
 * memecoin). A pool market is a memecoin (marketCategory). On Robinhood Chain (rhMarketCategory) a feed that is
 * Equity24x5, or that prices a Robinhood stock token (GLD's 24/7 feed does), is a stock, and Chainlink's directory class
 * sorts the rest.
 */
export const category = (m: SagittaMarket, symbol: string, meta?: FeedMeta, relayed?: RelayedEntry | PoolEntry | null, source?: string | null): Market["category"] => {
  if (m.kind !== 1) return marketCategory({ kind: "coin", symbol });
  if (relayed) return entryCategory(relayed);
  if (source || m.feedClass === FEED_CLASS.Pool) return sourceCategory(source ?? "", symbol, m.feedClass);
  const row = directoryRow(m, meta);
  return rhMarketCategory({ kind: "feed", equity: m.feedClass === 1, symbol, directory: row?.class ?? null, stockToken: !!row?.token && STOCK_TOKEN.has(row.token.toLowerCase()) });
};

/** Leverage now as api-types sends it: null for 0/0, 1e9 for an empty own pot. */
export function leverageNum(own: bigint, other: bigint, leverage: number): number | null {
  if (own === 0n && other === 0n) return null;
  if (own === 0n) return 1e9;
  return (leverage * Number(other)) / Number(own);
}

/** What a row needs of the relayed feed a market reads (the indexer's ledger, config's feed identity). */
export interface RelayedRow {
  /**
   * The listed source it relays (feed-identity.ts), or a memecoin's pool feed (its pool's entry, from the Registry's
   * PoolFeedListed), or null for a source no entry names.
   */
  readonly entry: RelayedEntry | PoolEntry | null;
  /** Its source word (the feed's source()). */
  readonly source?: string;
  /** The Solana account it relays (base58), or a pool feed's pool (a PumpSwap pool account, or a v4 PoolId). */
  readonly account: string | null;
  readonly decimals: number;
  /** Its newest round as indexed, or null before the first. */
  readonly newest: { readonly round: number; readonly answer: bigint; readonly observedAt: number } | null;
  /**
   * What a reading's price is multiplied by for display: for a stock token, 1 ÷ its ScaledUiAmount multiplier now (its
   * signed price is per raw unit; a wallet's token is raw × the multiplier); for a pool feed, 10^(the coin's decimals − its
   * quote's), the price per whole coin (@sagitta/sdk poolPrice); else 1.
   */
  readonly scale: number;
}

/** A relayed feed's newest round's price for display (its answer at its decimals, times its scale), or null. */
export function relayedSpot(r: RelayedRow | undefined): number | null {
  if (!r?.newest) return null;
  const p = (Number(r.newest.answer) / 10 ** r.decimals) * r.scale;
  return Number.isFinite(p) && p > 0 ? p : null;
}

export interface RowContext {
  readonly registry: RegistryState;
  readonly feeds: ReadonlyMap<string, FeedMeta>;
  /** Elysium: the relayed feeds the markets read, by feed address (lowercase). */
  readonly relayed?: ReadonlyMap<string, RelayedRow>;
  /** A relayed market's reading status (the indexer's ledger and the market's queue), by market. */
  readonly reading?: (m: SagittaMarket, now: MarketNow) => ReadingStatus | null;
  /** Unix seconds. */
  readonly now: number;
  /** The newest applied reading's price (oracle.spot), when known. */
  readonly spot?: number | null;
  /** V4 markets' pools and proof status, by market address (lowercase). */
  readonly v4?: ReadonlyMap<string, { readonly pool: V4Pool | null; readonly proof: ProofStatus }>;
  /** The house token's market (lowercase) and its burn panel. */
  readonly burn?: { readonly market: string; readonly panel: BurnPanel } | null;
  /** ETH/USD and each quote token's USD price (lowercase address), for quote markets' reference ETH price. */
  readonly ethUsd?: number | null;
  readonly quoteUsd?: ReadonlyMap<string, number>;
  /** Each pool market's manipulation cost in ETH (depth.ts), by market address (lowercase); null while unmeasured. */
  readonly depth?: ReadonlyMap<string, number | null>;
  /** The origin of the chain's V4 markets: elysium on Elysium (Montra coins), else none (Robinhood Chain's own rows). */
  readonly v4Origin?: OriginKey | null;
}

/** A market's memecoin origin: a pool feed's (its entry's), a V4 market's on this chain (`v4Origin`), else null. */
export function originOf(m: SagittaMarket, entry: RelayedEntry | PoolEntry | null | undefined, v4Origin: OriginKey | null | undefined): OriginKey | null {
  if (m.kind === 1) return entry?.kind === "pool" ? entry.origin : null;
  return m.kind === 2 ? (v4Origin ?? null) : null;
}

/** The venue a memecoin's pool feed reads on its origin: a Pump.fun coin's PumpSwap pool, a Pons coin's v4 pool. */
const POOL_VENUE: Readonly<Record<PoolEntry["origin"], "pumpswap" | "uniswap-v4">> = { solana: "pumpswap", robinhood: "uniswap-v4" };

/** A market as /api/markets sends it (api-types Market). */
export function marketRow(m: SagittaMarket, now: MarketNow, ctx: RowContext): Market {
  // a Feed market on a relayed feed: the source it relays decides its row (a stock token, or a copied Chainlink feed)
  const relayed = m.kind === 1 ? ctx.relayed?.get(m.source.toLowerCase()) : undefined;
  const entry = relayed?.entry ?? null;
  const stock = entry?.kind === "stock";
  const pool = entry?.kind === "pool" ? entry : null;
  const origin = originOf(m, entry, ctx.v4Origin);
  const symbol = entry?.symbol ?? symbolOf(m);
  const reg = ctx.registry;
  const version = reg.versions.find((v) => v.version === m.version);
  // Registry._routeClosed: a blocked coin (or the underlying its wrapper names), a delisted quote, a pin of its route
  // to another pool, or a feed turned off, retires the market
  const route = routeClosedOf(m, reg);
  const routeClosed = route !== null;
  const quote = quoteOf(m, reg);
  const sunset = now.status === 1 || reg.sunsetMarkets.has(m.address) || (version?.sunset ?? false) || routeClosed;
  // a feed's pause (Scope.Feed) closes every market on the feed
  const feedPaused = m.kind === 1 && m.feedId !== null && reg.pausedFeeds.has(m.feedId.toLowerCase());
  const paused = reg.paused || (version?.paused ?? false) || reg.pausedMarkets.has(m.address) || feedPaused;
  const open = now.status === 0 && (now.gateOpen ?? (!sunset && !paused));
  const closed: Market["mint_closed"] = open ? null : now.status === 2 ? "frozen" : sunset ? "sunset" : "paused";
  // a relayed reading's price times its scale: a stock's share price, ÷ the multiplier in force now
  const applied = priceAt(m, now.lastTickWad);
  const twap = applied !== null && relayed ? applied * relayed.scale : applied;
  const spot = relayedSpot(relayed) ?? ctx.spot ?? twap;
  const venue = m.kind === 1 ? (pool ? POOL_VENUE[pool.origin] : stock ? ("jupiter" as const) : ("chainlink" as const)) : m.kind === 2 ? ("uniswap-v4" as const) : ("uniswap-v3" as const);
  const badge: Badge = m.kind !== 1 ? "history" : relayed ? "relayed" : "chainlink";
  const side = (s: 0 | 1) => {
    const nav = now.navE36 ? Number(now.navE36[s]) / E36 : 0;
    const supply = now.supply[s];
    const live = now.live ? now.live[s] : supply >= 10n ** 12n;
    return {
      symbol: m.symbols[s] ?? `${symbol}${s === 0 ? "UP" : "DN"}`,
      name: m.names[s] ?? `${symbol} ${LEVERAGE}× ${s === 0 ? "UP" : "DOWN"}`,
      token: checksum(now.token[s]),
      decimals: 18,
      nav_hype: Number.isFinite(nav) ? nav : 0,
      leverage: leverageNum(now.pot[s], now.pot[1 - s]!, now.leverage),
      pot_hype: Number(now.pot[s]) / WEI,
      live,
      supply: Number(supply) / WEI,
      circulating: Number(supply > now.escrowShares[s] ? supply - now.escrowShares[s] : 0n) / WEI,
    };
  };
  const risks: string[] = [];
  if (now.status === 2) risks.push("frozen: every exit settles at the frozen NAV");
  else if (now.status === 1) risks.push("sunset: no new mints; it freezes at the next reading");
  else if (route !== null) risks.push(ROUTE_RISK[route](m, quote));
  if (m.kind === 2 && now.freezeDue && now.status !== 2) {
    risks.push("a loss run reached 7 days: the market freezes once every ticket committed by then settles on its own reading, and later tickets settle at the frozen NAV");
  }
  const up = side(0);
  const down = side(1);
  if (m.kind === 2) {
    // V4 (V4-21): a side is out only when empty; below MIN_LIVE_SUPPLY it plays at reduced size (participation ρ)
    const [e0, e1] = [now.supply[0] === 0n, now.supply[1] === 0n];
    if (e0 || e1) risks.push(`${e0 && e1 ? "both sides are" : e0 ? "UP is" : "DOWN is"} empty: readings pay nothing until a mint revives it`);
    else {
      const minLive = m.params?.minLiveSupply ?? 10n ** 12n;
      const small = now.supply[0] <= now.supply[1] ? 0 : 1;
      const rho = participate(10n ** 18n, now.supply[small], m.params?.virtualShares ?? 10n ** 9n, minLive);
      if (rho < 10n ** 18n) risks.push(`${small === 0 ? "UP" : "DOWN"} holds less than the full-size supply: moves pay at ${(Number(rho) / 1e16).toFixed(1)}% of their size until it grows`);
    }
  } else if (!up.live || !down.live) risks.push(`${!up.live && !down.live ? "both sides are" : !up.live ? "UP is" : "DOWN is"} dead: readings pay nothing until a mint revives it`);
  // a feed market's pair: a relayed feed's from its description (TSLAx / USD, SOL / USD, LBTC-BTC Exchange Rate), a
  // Chainlink feed's from the record. Its quote is the unit of the market's prices: USD, or for an exchange-rate feed the
  // other token (LBTC/BTC is priced in BTC, SUSDAI/USDAI in USDAI)
  const meta = m.kind === 1 ? ctx.feeds.get(m.source.toLowerCase()) : undefined;
  const pair = m.kind !== 1 ? null : marketPair(m, meta, entry);
  const base = {
    symbol,
    ticker: entry?.ticker ?? symbol,
    mint: m.kind !== 1 && m.coin ? checksum(m.coin) : null,
    category: category(m, symbol, meta, entry, relayed?.source ?? null),
    market: checksum(m.address),
    version: m.version ?? 1,
    // Registry.record(market).createdAt: the block time of the listing event, which the indexer stores
    listed_at: m.createdAt,
    status: (["active", "sunset", "frozen"] as const)[now.status],
    mint_open: open,
    mint_closed: closed,
    leverage: now.leverage,
    badge,
    venue,
    origin,
    reading: relayed ? (ctx.reading?.(m, now) ?? null) : null,
    oracle: {
      spot,
      twap,
      // a memecoin's own quote: a pool feed's from its description (SOL, ETH), a Montra coin's HYPE
      quote: pair ? pair.quote : !quote.token && origin ? ORIGINS[origin].quote : quote.symbol,
      venue,
      pool: m.kind !== 1 ? checksum(m.source) : null,
      updated_at: now.lastObs > 0 ? now.lastObs : null,
      quote_token: quote.token,
      // reference only: the quote's USD price over ETH's, never a price the market reads
      ref_hype: quote.token && spot !== null && ctx.ethUsd && ctx.quoteUsd?.get(quote.token.toLowerCase()) ? (spot * ctx.quoteUsd.get(quote.token.toLowerCase())!) / ctx.ethUsd : null,
    },
    pending: null,
    risk: risks.length ? risks.join("; ") : null,
    up,
    down,
    // the burn share the market holds, which collectFees() sends to the BurnVault (the board's burn total)
    accrued_burn_hype: Number(now.accruedBurn) / WEI,
  };
  if (m.kind !== 1) {
    const v4 = m.kind === 2 ? ctx.v4?.get(m.address.toLowerCase()) : undefined;
    const fee = now.proofFee ?? m.proofFee;
    return {
      kind: "pool",
      ...base,
      manipulation_cost_hype: ctx.depth?.get(m.address.toLowerCase()) ?? null,
      v4:
        m.kind === 2
          ? {
              oracle: checksum(m.source),
              pool_id: v4?.pool?.poolId ?? null,
              hooks: v4?.pool ? checksum(v4.pool.hooks) : null,
              proof_fee_hype: fee === null ? 0 : Number(fee) / WEI,
              freeze_due: now.freezeDue,
              loss_run: now.lastLossAt > 0 ? { start: now.runStart, last_loss_at: now.lastLossAt, open: lossRunOpen({ lastLossAt: now.lastLossAt, runStart: now.runStart }, ctx.now) } : null,
            }
          : null,
      proof: m.kind === 2 ? (v4?.proof ?? { next_target: null, fetch_by: null, post_by: null, posted: false, newest: null }) : null,
      burn: ctx.burn && ctx.burn.market === m.address.toLowerCase() ? ctx.burn.panel : null,
    };
  }
  const equity = m.feedClass === 1;
  const feed: FeedInfo = {
    id: `${pair!.base}/${pair!.quote}`,
    proxy: checksum(m.source),
    feed_class: equity ? "equity24x5" : m.feedClass === FEED_CLASS.Pool ? "pool" : "crypto",
    updated_at: now.lastObs,
    // a relayed feed posts when a ticket needs a round, at any hour: a stock's session is its row's, never a closure
    closed: equity && !relayed ? !marketState("us_equities_24/5", ctx.now).open : false,
    account: relayed?.account ?? null,
  };
  // a stock-token market: its issuer, and its stock's session now (null for a token that trades around the clock). The
  // Solana line sent null for the site to work out; the share cards and every other client read the row's word instead
  if (stock && entry?.issuer) return { kind: "stock", ...base, manipulation_cost_hype: null, issuer: entry.issuer, session: stockSession(stockHours(entry.issuer), ctx.now), feed };
  // a feed market has no pool to push: no manipulation cost
  return { kind: "feed", ...base, manipulation_cost_hype: null, feed };
}

/**
 * The board's snapshot of one market: its row, the applied readings and its display samples (samples.ts, for the chart
 * only), each as [unix seconds, price].
 */
export function snapshotRow(row: Market, series: readonly (readonly [number, number])[], samples: readonly (readonly [number, number])[] = []): MarketSnapshot {
  return { ...row, series: series.map(([t, p]) => [t, p] as [number, number]), samples: samples.map(([t, p]) => [t, p] as [number, number]) } as MarketSnapshot;
}

/**
 * The SDK's slug identity of a market (names.ts), for /m/:key paths and resolving a request's `market`. A Feed market on
 * a relayed stock token's feed (`entry`, the snapshot's relayed row's) is a stock: its slug is the token's own symbol
 * (tslax), and its siblings are the markets on the same feed, as the site slugs it. A Feed market on a memecoin's pool
 * feed (the Pool class) is a coin: its stem and origin (`bonk-solana-1a2b3c4d5e6f`), its siblings the markets on the same
 * feed, so two pool feeds of one stem never collide. A V4 market is a coin of `v4Origin` (elysium on Elysium). Any other
 * Feed market is a feed of its row's pair (marketPair): a copied Chainlink feed's from its entry's description, so the
 * LBTC-BTC exchange rate is lbtc-btc as on the site, never its listing's stem against USD.
 */
export function identityOf(
  m: SagittaMarket,
  meta: FeedMeta | undefined,
  live: boolean,
  entry?: Pick<RelayedEntry, "kind" | "symbol" | "description"> | Pick<PoolEntry, "kind" | "symbol" | "description" | "stem" | "origin"> | null,
  v4Origin?: OriginKey | null,
): MarketIdentity & { readonly m: SagittaMarket } {
  if (m.kind === 1 && entry?.kind === "stock") return { m, address: m.address, kind: "stock", symbol: entry.symbol, asset: m.source, live, listedAt: m.createdAt };
  if (m.kind === 1 && (entry?.kind === "pool" || m.feedClass === FEED_CLASS.Pool)) {
    const origin = entry?.kind === "pool" ? entry.origin : undefined;
    return { m, address: m.address, kind: "coin", symbol: entry?.kind === "pool" ? entry.stem : symbolOf(m), asset: m.source, live, listedAt: m.createdAt, ...(origin ? { origin } : {}) };
  }
  const pair = m.kind === 1 ? marketPair(m, meta, entry) : null;
  return {
    m,
    address: m.address,
    kind: m.kind !== 1 ? "coin" : "feed",
    symbol: pair?.base ?? symbolOf(m),
    ...(pair ? { quote: pair.quote } : {}),
    asset: (m.kind !== 1 ? m.coin : m.source) ?? undefined,
    live,
    listedAt: m.createdAt,
    ...(m.kind === 2 && v4Origin ? { origin: v4Origin } : {}),
  };
}

