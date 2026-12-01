// Tokenized stocks, the board's first category. A stock market is a market on one stock token (xStocks, Ondo Global
// Markets or Backpack), priced from the token's own market by relayed Jupiter prices, per raw unit. One ticker can have a
// token from each issuer (TSLAx, TSLAon, Backpack's TSLA): each is its own market, and the board groups them by ticker.
// What sets one apart on screen: its plain ticker, the company behind it (the token's own name less its issuer's
// suffix), its issuer, and, for a token that follows its stock's session, where that session stands.
import { STOCK } from "@sagitta/copy";
import { stockHours as sdkStockHours } from "@sagitta/sdk";
import type { Category, Issuer, MarketView, StockSession } from "../data/types";

/** "Tesla xStock" -> "Tesla", "Tesla (Ondo Tokenized)" -> "Tesla", "Tesla - Backpack Securities" -> "Tesla". */
export const companyOf = (tokenName: string) =>
  tokenName
    .replace(/\s*\(Ondo Tokenized\)\s*$/i, "")
    .replace(/\s*-\s*Backpack Securities\s*$/i, "")
    .replace(/\s+xStock\s*$/i, "")
    .trim();

/** A stock market's company: the token's own name less its issuer's suffix, when that says more than the ticker. */
export function stockName(v: Pick<MarketView, "ticker" | "name">): string | null {
  const own = companyOf(v.name);
  return own && own.toUpperCase() !== v.ticker.toUpperCase() ? own : null;
}

/** The issuer's name, as the token's own page says it. */
export const issuerName = (i: Issuer) => STOCK.issuer[i];

/**
 * The hours an issuer's tokens keep (the SDK's stockHours, which the box's rows and the share cards read): Ondo's follow
 * their stock's session (24/5); xStocks' and Backpack's trade around the clock.
 */
export const stockHours = (i: Issuer): "24/7" | "24/5" => sdkStockHours(i);

/** How a market's ticker is written: a stock plainly ("TSLA"), as a brokerage shows it; a feed's or coin's as a cashtag ("$BTC"). */
export const tickerOf = (v: Pick<MarketView, "ticker" | "category">) => (v.category === "stock" ? v.ticker : `$${v.ticker}`);

// The categories of the markets this tab has read, so a row that names a market but not its category (a feed event, a
// ticket, an owed line, a leaderboard's biggest position) writes the ticker the same way. Both data clients note every
// board they return. A ticker counts only while every market on it shares one category: a coin that copies a stock's
// symbol keeps it ambiguous, and an ambiguous or unknown ticker keeps its cashtag. Addresses compare without case.
const BY_MARKET = new Map<string, Category>();
const BY_TICKER = new Map<string, Category | null>();

/** Remembers each market's category (the clients call it with every board they read). */
export function noteCategories(views: readonly Pick<MarketView, "key" | "ticker" | "category">[]): void {
  for (const v of views) {
    BY_MARKET.set(v.key.toLowerCase(), v.category);
    const t = v.ticker.toUpperCase();
    const seen = BY_TICKER.get(t);
    BY_TICKER.set(t, seen === undefined || seen === v.category ? v.category : null);
  }
}

/** A market's category, when this tab has read it. */
export const categoryOf = (market: string | null | undefined): Category | undefined => (market ? BY_MARKET.get(market.toLowerCase()) : undefined);

/** A ticker as tickerOf writes it, for a row that may only know its market (or only its ticker). */
export function tickerFor(x: { readonly ticker: string; readonly category?: Category | null; readonly market?: string | null }): string {
  const category = x.category ?? categoryOf(x.market) ?? BY_TICKER.get(x.ticker.toUpperCase()) ?? null;
  return category === "stock" ? x.ticker : `$${x.ticker}`;
}

export type SessionState = "open" | "closed" | "weekend" | "always";
/** A session as the chip shows it: the words in plain sight (never only in a tooltip). */
export type SessionView = { state: SessionState; text: string; title: string };

/** Where a stock token's session stands: around the clock, or its stock's session open, closed or out for the weekend. */
export function sessionOf(session: StockSession | null): SessionView {
  if (session === null) return { state: "always", text: "24/7", title: "This token trades around the clock, weekends included" };
  if (session === "open") return { state: "open", text: "open", title: STOCK.session.open };
  if (session === "weekend") return { state: "weekend", text: "closed · weekend", title: STOCK.session.weekend };
  return { state: "closed", text: "closed", title: STOCK.session.closed };
}

/** A market's session chip: a stock's, null for other kinds. */
export function sessionView(v: Pick<MarketView, "oracle">): SessionView | null {
  return v.oracle.kind === "stock" ? sessionOf(v.oracle.session) : null;
}
