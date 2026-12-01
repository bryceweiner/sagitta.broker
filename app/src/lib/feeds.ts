// The feeds a market can list on, stocks first. Anyone can list a market on a feed the Registry lists
// (MarketFactory.createFeedMarket(feedId)); a second market on the same feed is a sibling with its own pots. On Elysium
// every feed is a relayed feed the signer set deployed for one listed source (config's feed identity): a stock token's
// (xStocks, Ondo or Backpack) or one of the crypto feeds. The list is the deployment's (packages/config's record of the
// feeds its bootstrap listed), plus every feed a listed market reads that the record does not name, so a stock token the
// timelock lists after this build appears with no app release. /new offers it, stocks first, and /new?feed=<address>
// opens one.
import type { ElysiumDeployment } from "@sagitta/config/deployments";
import { entryOfSource, type RelayedEntry } from "@sagitta/config/feed-identity";
import { categoryRank, entryCategory, feedId } from "@sagitta/sdk";
import { getAddress, isAddress } from "viem";
import type { Address, Category, FeedListing, MarketView } from "../data/types";
import { stockSession } from "./hours";
import { companyOf, sessionOf, stockHours, type SessionView } from "./stocks";

const lc = (s: string) => s.toLowerCase();
/** Ondo's tokens follow the US session (24/5); xStocks' and Backpack's trade around the clock; a crypto feed never pauses. */
const hoursOf = (e: Pick<RelayedEntry, "issuer">): FeedListing["hours"] => (e.issuer ? stockHours(e.issuer) : "24/7");

/** One feed as /new lists it: the record's (or a listed market's) feed, named by the source it relays. */
function listing(proxy: Address, e: RelayedEntry | null, fallback: { symbol: string; ticker: string; pair: string; category: Category }): FeedListing {
  const address = getAddress(proxy);
  return {
    feedId: feedId(address),
    proxy: address,
    ticker: e?.ticker ?? fallback.ticker,
    symbol: e?.symbol ?? fallback.symbol,
    pair: e?.description ?? fallback.pair,
    // the SDK's rule (entryCategory): a stock token's feed is a stock, a relayed Chainlink feed takes its own class
    category: e ? entryCategory(e) : fallback.category,
    hours: e ? hoursOf(e) : "24/7",
    asset: null,
    issuer: e?.issuer ?? null,
    name: e?.name ?? null,
  };
}

/** Stocks, then crypto, stablecoins and other, each in the list's own order. */
export const byFeedCategory = (rows: FeedListing[]) =>
  rows.map((f, i) => [f, i] as const).sort((a, b) => categoryRank(a[0].category) - categoryRank(b[0].category) || a[1] - b[1]).map(([f]) => f);

/**
 * The feeds this build can list on: the deployment record's (none while it is pending), each named by its source, then
 * every feed a listed market reads that the record does not name.
 */
export function feedCatalog(deployment: Pick<ElysiumDeployment, "feeds"> | null, listed: readonly MarketView[] = []): FeedListing[] {
  const rows: FeedListing[] = (deployment?.feeds ?? []).map((f) =>
    listing(f.feed, entryOfSource(f.source), { symbol: f.symbol, ticker: f.symbol, pair: f.description, category: f.feedClass === "Equity24x5" ? "stock" : "crypto" }),
  );
  const have = new Set(rows.map((r) => lc(r.proxy)));
  for (const v of listed) {
    const o = v.oracle;
    if (o.kind === "pool" || have.has(lc(o.feed))) continue;
    have.add(lc(o.feed));
    rows.push(
      o.kind === "stock"
        ? { ...listing(o.feed, null, { symbol: v.symbol, ticker: v.ticker, pair: `${v.symbol} / USD`, category: "stock" }), issuer: o.issuer, hours: stockHours(o.issuer), name: v.name }
        : listing(o.feed, null, { symbol: v.ticker, ticker: v.ticker, pair: o.pair, category: v.category }),
    );
  }
  return byFeedCategory(rows);
}

/** The markets already on a feed, by its address. */
export const marketsOnFeed = (views: readonly MarketView[], proxy: string) => views.filter((v) => v.oracle.kind !== "pool" && lc(v.oracle.feed) === lc(proxy));

/** Where a stock feed's session stands now: a listed market's own (the API's word), else the calendar's. Null for a crypto feed. */
export function feedSession(f: FeedListing, on: readonly MarketView[], now: number): SessionView | null {
  if (f.category !== "stock") return null;
  const live = on.find((v) => v.oracle.kind === "stock");
  if (live && live.oracle.kind === "stock") return sessionOf(live.oracle.session);
  return sessionOf(f.hours === "24/5" ? stockSession(f.hours, now) : null);
}

/** The company behind a stock feed, when known: its token's name less its issuer's suffix. */
export const feedCompany = (f: FeedListing) => {
  if (f.category !== "stock" || !f.name) return null;
  const own = companyOf(f.name);
  return own && own.toUpperCase() !== f.ticker.toUpperCase() ? own : null;
};

/** The /new link that opens a feed's listing. */
export const feedListingPath = (proxy: string) => `/new?feed=${getAddress(proxy)}`;

/** /new's ?feed= back to the feed's address; null when it isn't an address. */
export const feedParam = (raw: string | null | undefined): Address | null => (raw && isAddress(raw) ? getAddress(raw) : null);
