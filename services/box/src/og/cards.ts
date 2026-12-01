// What the share cards draw (services/og's MarketCardData and WalletCardData), built from the API's market snapshot and
// the indexer's store. Nothing here reads the chain: the snapshot already holds each market's state (read live, or the
// indexer's fold), and a wallet's book is the indexer's positions valued at the snapshot's NAV.
//
// A market says what it is (owner, 2026-11-07), as its row names it: a stock token by its own symbol (TSLAx) and its
// token's name (Tesla xStock), labelled Stock, with its issuer as its source and its side tokens carrying its stock's
// stem (TSLAUP); a coin by its cashtag and its pool; a feed by its pair. Amounts are HYPE.

import type { Market } from "@sagitta/api-types";
import { STOCK_ISSUERS } from "@sagitta/config/solana";
import { sagittaPositions, sagittaTickets, type SagittaMarket } from "@sagitta/indexer";
import type { MarketCardData, PricePoint, PriceStatus, WalletCardData, WalletPosition } from "@sagitta/og";
import { stableJson } from "@sagitta/og/cache";
import { quoteName } from "@sagitta/og/format";
import { marketPrint } from "@sagitta/og/renderer";
import { siblingCount } from "@sagitta/og/resolve";
import { leadMarket, marketSlug, session, stockHours, type MarketIdentity } from "@sagitta/sdk";
import type { Database } from "bun:sqlite";
import type { Snapshot } from "../sagitta/context";
import { identityOf } from "../sagitta/rows";
import type { HouseToken } from "../sagitta/v4";

/** A market as the /m/:key rules see it, with its indexer record. */
export type BoardEntry = MarketIdentity & { readonly m: SagittaMarket };

/** Every market on the snapshot, as the slug rules read it: sunset and frozen markets no longer lead. */
export function boardOf(s: Snapshot): BoardEntry[] {
  return s.markets.map((m) => identityOf(m, s.feeds.get(m.source.toLowerCase()), (s.now.get(m.address)?.status ?? 0) === 0, s.relayed?.get(m.source.toLowerCase())?.entry, s.v4Origin));
}

/**
 * The house coin, by the app's rule (app/src/config.ts houseCoin): $SAGITTA once the switch-on's record names it (the
 * API's house, sagitta/v4.ts houseOfRecord: on mainnet, its market listed and its burn deployed), else none. On Elysium no
 * market lists on $SAGITTA, so there is none: no symbol is pinned, as the site pins none.
 */
export function houseCoinOf(house: Pick<HouseToken, "token"> | null | undefined): string | null {
  return house?.token ?? null;
}

/**
 * The house market's pin, so a bare /m/sagitta and the coin's address find it, as the app pins it (app/src/lib/slug.ts
 * resolveKey): `market`, the market sagitta.json records, once the record names one (none while it is not on the board,
 * never a sibling in its place: a market someone else listed on the coin first never takes the link), else the house
 * coin's lead market. Matched by address, never by symbol: anyone can list a copycat. No house coin, no pin.
 */
export function pinsOf(board: readonly BoardEntry[], houseCoin: string | null = null, market: string | null = null): Record<string, string> {
  if (!houseCoin) return {};
  const lower = (s: string | undefined) => (s ?? "").toLowerCase();
  const coin = board.filter((e) => e.kind === "coin" && lower(e.asset) === lower(houseCoin));
  const house = market ? (coin.find((e) => lower(e.address) === lower(market)) ?? null) : leadMarket(coin);
  return house ? { [house.symbol.toLowerCase()]: house.address } : {};
}

/** A stock token's own name (Tesla xStock), from the relayed feed it reads (config's stock list), or null. */
export function stockName(s: Snapshot, m: SagittaMarket): string | null {
  const entry = s.relayed?.get(m.source.toLowerCase())?.entry;
  return entry?.kind === "stock" ? entry.name : null;
}

/**
 * Whether a stock's or a feed's market is open: a stock token whose underlying's session is closed (an Ondo 24/5 token
 * over the weekend) is closed, with when it reopens, both from the SDK's calendar, the one the site reads (the row's
 * session is the box's word from it); otherwise it is open, with its last applied reading. Readings post when a ticket
 * needs one, so a quiet market's last reading says nothing of its source: the card never calls it stale.
 */
export function priceStatus(row: Market, nowS: number): PriceStatus | null {
  if (row.kind === "pool") return null;
  const updatedAt = row.oracle.updated_at ?? null;
  if (row.kind === "stock" && (row.session === "closed" || row.session === "weekend")) {
    const s = session(stockHours(row.issuer), nowS);
    return { state: "closed", updatedAt, reopensAt: s.open ? null : s.next };
  }
  return { state: "live", updatedAt };
}

/**
 * What changes the card and its link preview, from what they print rather than the raw state: the card's whole print
 * (services/og marketPrint), its relative times included ("last reading 2 min ago" moves on as the market stays quiet), and the
 * slug and sibling count the preview carries. Pots that move by less than the card's precision leave it as it was, its
 * asOf too; so the prerender pass draws a market again only when its picture or preview would change.
 */
export function cardSignature(data: MarketCardData): string {
  const print = marketPrint(data);
  return stableJson([print.face, print.clock, data.key, data.siblings ?? null]);
}

/** The last 24 h of readings, oldest first, from the market's applied readings ([unix s, price]). */
export function lastDay(series: readonly (readonly [number, number])[], nowS: number): PricePoint[] {
  return series.filter(([t, p]) => t >= nowS - 86_400 && Number.isFinite(p)).map(([t, p]) => ({ t, p }));
}

/** A V3 market's source line: its pool's pair (the coin against WHYPE or its quote token) and fee tier. */
const poolSource = (sym: string, fee: number | null, quote: string) => `${sym}/${quote === "ETH" || quote === "HYPE" ? "WHYPE" : quoteName(quote)} · Uniswap V3${fee ? ` ${fee / 10_000}%` : ""}`;
/** A v4 market's source line: its quote (HYPE, or a quote token's symbol) and venue. */
const v4Source = (sym: string, quote: string) => `${sym}/${quoteName(quote)} · Uniswap v4`;

/** One market's card data, as of `nowS`. */
export function marketCardData(s: Snapshot, entry: BoardEntry, board: readonly BoardEntry[], series: readonly (readonly [number, number])[], nowS: number): MarketCardData | null {
  const m = entry.m;
  const row = s.rows.get(m.address);
  if (!row) return null;
  const n = s.now.get(m.address);
  const symbol = entry.symbol;
  const day = lastDay(series, nowS);
  const price = row.oracle.spot ?? row.oracle.twap;
  const first = day[0]?.p;
  const last = day.at(-1)?.p;
  const change = day.length >= 2 && first && last && first > 0 ? last / first - 1 : null;
  const common = {
    key: marketSlug(entry, board),
    category: row.category,
    symbol,
    sides: { up: row.up.symbol, down: row.down.symbol },
    image: null,
    price: price !== null && Number.isFinite(price) ? price : null,
    change24h: change,
    series: day,
    pots: { up: row.up.pot_hype, down: row.down.pot_hype },
    nav: n?.navE36 ? { up: row.up.nav_hype, down: row.down.nav_hype } : { up: null, down: null },
    leverage: row.leverage,
    status: row.status,
    mintsPaused: row.mint_closed === "paused",
    siblings: siblingCount(entry, board),
    hypeUsd: null,
    asOf: nowS,
  } as const;
  if (m.kind !== 1) {
    const source = m.kind === 2 ? v4Source(symbol, row.oracle.quote) : poolSource(symbol, m.fee, row.oracle.quote);
    // a quote market's price is in its quote token (USDG, CBBTC), the unit its readings are in; HYPE otherwise
    return { ...common, kind: "coin", name: null, quote: row.oracle.quote, source, manipulationCostHype: row.kind === "pool" ? row.manipulation_cost_hype : null };
  }
  if (row.kind === "stock") return { ...common, kind: "stock", name: stockName(s, m), quote: "USD", source: STOCK_ISSUERS[row.issuer].name, feed: priceStatus(row, nowS) };
  // a feed's price is in its quote: USD, or an exchange-rate feed's other token (LBTC/BTC in BTC), as its row says
  return { ...common, kind: "feed", name: null, quote: row.oracle.quote, source: `${symbol}/${entry.quote ?? row.oracle.quote}`, feed: priceStatus(row, nowS) };
}

/** A wallet's open sides, valued at the snapshot's NAV (shares of an older epoch have no NAV here, so no value). */
export function walletCardData(s: Snapshot, db: Database | null, board: readonly BoardEntry[], owner: string, nowS: number, usd: number | null = null): WalletCardData {
  const byAddress = new Map(board.map((e) => [e.address.toLowerCase(), e]));
  const positions: WalletPosition[] = [];
  for (const p of db ? sagittaPositions(db, { account: owner as `0x${string}`, open: true }) : []) {
    const entry = byAddress.get(p.market.toLowerCase());
    const row = entry ? s.rows.get(entry.m.address) : undefined;
    if (!entry || !row) continue;
    const n = s.now.get(entry.m.address);
    const side = p.side;
    const nav = n?.navE36 && n.epoch[side] === p.epoch ? Number(n.navE36[side]) / 1e36 : null;
    const lev = side === 0 ? row.up.leverage : row.down.leverage;
    positions.push({
      key: marketSlug(entry, board),
      symbol: entry.symbol,
      kind: entry.m.kind !== 1 ? "coin" : row.kind === "stock" ? "stock" : "feed",
      category: row.category,
      side: side === 0 ? "up" : "down",
      worthHype: nav === null ? null : (Number(p.shares) / 1e18) * nav,
      payout: lev === null || lev >= 1e9 ? null : lev,
    });
  }
  const pending = db ? sagittaTickets(db, { wallet: owner as `0x${string}`, status: "pending", limit: 500 }).length : 0;
  // the card's "≈ $" line, at /api/price's HYPE/USD (shared decision 1); none without a fresh price
  return { address: owner, positions, pendingTickets: pending, claimableHype: null, hypeUsd: usd, asOf: nowS };
}
