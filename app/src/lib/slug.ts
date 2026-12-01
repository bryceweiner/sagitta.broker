// The /m/:key rules of @sagitta/sdk (names.ts) over the board's market views: which market a link names, and each
// market's own slug. A stock market's asset is its token's relayed feed (one per token), a feed market's its feed, a pool
// market's its coin, so a pasted address finds the lead market on it. Siblings (one stock token's, one feed's or one
// coin's markets) resolve to their lead: the first-listed market that still takes mints, else the first listed. A bare
// name that is a stock token's or a feed's (config's lists, and the board's own stock and feed markets), or a side
// symbol on one, never lists a coin to choose from (the SDK's reservedName).
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { allowKey, leadMarket, marketSlug, parseFeed, parseSideSymbol, reservedName, resolveMarketKey, type MarketIdentity, type MarketMatch } from "@sagitta/sdk";
import { HOUSE, pickHouseMarket, type House } from "../config";
import type { MarketView } from "../data/types";
import { isHouseOf } from "./order";

/**
 * The names config's lists give stock tokens and feeds (by allowKey): each stock token's own symbol and its underlying's
 * ticker, each feed's key and its pair's base. Built on first use.
 */
let configNames: ReadonlySet<string> | null = null;
function allowlisted(): ReadonlySet<string> {
  return (configNames ??= new Set([...SOL_STOCK_TOKENS.flatMap((t) => [t.symbol, t.ticker]), ...SOL_CHAINLINK_FEEDS.flatMap((f) => [f.key, parseFeed(f.name)?.base ?? ""])].map(allowKey).filter((k) => k !== "")));
}

/**
 * The names no coin answers on this board: config's stock tokens and feeds, the board's own stock and feed markets'
 * names, and side symbols on any of those or on those markets' stems (TSLAUP).
 */
export function reservedOn(ids: readonly Identified[]): (name: string) => boolean {
  const names = new Set(allowlisted());
  const stems = new Set<string>();
  for (const m of ids) {
    if (m.kind === "coin") continue;
    for (const n of [m.symbol, m.view.symbol, m.view.ticker]) if (allowKey(n)) names.add(allowKey(n));
    const stem = parseSideSymbol(m.view.side[0].symbol)?.base;
    if (stem) stems.add(allowKey(stem));
  }
  return (name) => reservedName(name, (k) => names.has(k), (k) => stems.has(k));
}

export type Identified = MarketIdentity & { view: MarketView };

/**
 * A market view as the slug rules see it. A feed's base and quote come from its pair ("BTC / USD"); a stock's symbol is
 * its token's own ("TSLAx"). Sunset and frozen are one-way; a paused market still counts as live.
 */
export function identity(v: MarketView): Identified {
  const o = v.oracle;
  const feed = o.kind === "feed" ? parseFeed(o.pair) : null;
  return {
    address: v.key,
    kind: o.kind === "pool" ? "coin" : o.kind,
    symbol: o.kind === "feed" ? (feed?.base ?? v.ticker) : o.kind === "stock" ? v.symbol : v.ticker,
    quote: o.kind === "feed" ? (feed?.quote ?? o.quote) : o.quote,
    asset: o.kind === "pool" ? (v.asset ?? undefined) : o.feed,
    live: v.status !== "sunset" && v.status !== "frozen",
    listedAt: v.createdAt,
    view: v,
  };
}

/**
 * What a /m/:key names on this board. A bare house-coin symbol is pinned to the house market: the market the record
 * names once it names one (a market someone else listed on the coin first never takes the link), else the house coin's
 * lead market. Matched by address, so a copycat symbol never takes it. A bare stock token's or feed's name, or a side
 * symbol on one, lists no coin to choose from (reservedOn).
 */
export function resolveKey(key: string, board: readonly MarketView[], house: House = HOUSE): MarketMatch<Identified> {
  const ids = board.map(identity);
  const isHouse = isHouseOf(house);
  const pin = pickHouseMarket(
    ids.filter((m) => isHouse(m.view)),
    (m) => m.address,
    house,
    (ms) => leadMarket(ms),
  );
  return resolveMarketKey(key, ids, pin ? { [pin.symbol.toLowerCase()]: pin.address } : {}, reservedOn(ids));
}

/** A key this page already resolved, and to which market. */
export type Held = { readonly key: string; readonly address: string };

/**
 * resolveKey across board polls. On a live board (every view read from the chain) the key is resolved afresh. On a
 * board the chain could not be read for (`source: "api"`), a key this page already resolved keeps its market while
 * that market is on the board: the fallback's listing order is never a reason to move an open page to a sibling.
 */
export function resolveHeld(key: string, board: readonly MarketView[], held: Held | null): MarketMatch<Identified> {
  if (held && held.key === key && board.some((m) => m.source === "api")) {
    const v = board.find((m) => m.key.toLowerCase() === held.address.toLowerCase());
    if (v) return { type: "found", market: identity(v) };
  }
  return resolveKey(key, board);
}

/** The market's slug on this board: `btc-usd` for a feed's lead, `tslax` for a stock token's, `<coin>-<tag>` for coins. */
export const slugOf = (v: MarketView, board: readonly MarketView[]) => marketSlug(identity(v), board.map(identity));
