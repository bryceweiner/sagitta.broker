// Market ordering and siblings, shared by the board and the market switcher. Anyone can list a market, and several
// markets can sit on one stock token, one feed or one coin (owner, 2026-11-04): those are siblings, each its own contract
// with its own pots, shown together and never deduped away. A stock's tokens from different issuers (TSLAx, TSLAon,
// Backpack's TSLA) are separate markets, one per token, grouped under their ticker. The sort lives in the URL
// (?sort=volume|oldest|newest|disparity) so a shared link opens on the same order. Every order puts stocks first: the
// categories are sections (stocks, crypto, memecoins, stablecoins, other; owner, 2026-11-07), and the chosen sort orders
// each one, the house coin first among the memecoins.
// Siblings share a stock ticker, a feed or a coin. Stock markets on one token (one relayed feed) are "same token", a
// stock's other tokens "same ticker", and feed markets on one feed "same feed". A pool market reads its coin's one
// canonical pool, so "same coin" and "same oracle pool" are one relation, "same coin". Siblings on one token or feed
// differ only in version, listing time and address, so `siblingTag` shows those (and a stock token's symbol).
import { STOCK } from "@sagitta/copy";
import { slugTag } from "@sagitta/sdk";
import type { MarketStat, MarketView, Side } from "../data/types";
import { HOUSE, HOUSE_COIN, houseCoin, pickHouseMarket, sameAddress, type House } from "../config";
import { catRank } from "./category";
import { nowSec } from "./clock";
import { age, quoteLabel } from "./format";
import { useQuery } from "./url";

export type Sort = "volume" | "oldest" | "newest" | "disparity";
export const SORTS: { id: Sort; label: string; hint: string }[] = [
  { id: "volume", label: "Volume", hint: "Highest 24h HYPE volume at the top" },
  { id: "newest", label: "Newest", hint: "Latest listings at the top" },
  { id: "oldest", label: "Oldest", hint: "Earliest listings at the top" },
  { id: "disparity", label: "Disparity", hint: "Widest gap between the pots at the top: the lighter side has the biggest multiple" },
];
const parseSort = (s: string | null): Sort => (SORTS.some((x) => x.id === s) ? (s as Sort) : "volume");

/** The board's order, read from and written to ?sort=. Volume when the URL says nothing. */
export function useSort(): [Sort, (s: Sort) => void] {
  const q = useQuery();
  return [parseSort(q.get("sort")), (s: Sort) => q.set({ sort: s })];
}

export const pots = (v: MarketView) => BigInt(v.side[0].pot) + BigInt(v.side[1].pot);
/**
 * The house market ($SAGITTA's, once a market on it is listed and recorded; none on Elysium): pinned above every sort,
 * for everyone. By the coin's address.
 */
export const isHouse = (v: Pick<MarketView, "asset">) => sameAddress(v.asset, HOUSE_COIN);
/** isHouse for a given house (tests, and resolveKey's `house`): its coin's markets, by the coin's address. */
export const isHouseOf = (h: House) => (v: Pick<MarketView, "asset">) => sameAddress(v.asset, houseCoin(h));
/** The switch-on's own market, as a record names it: that one market alone (none before, and always on Elysium). */
export const isHouseMarket = (v: Pick<MarketView, "key">, h: Pick<House, "market"> = HOUSE) => sameAddress(v.key, h.market);
/**
 * $SAGITTA's own market once it is listed (its burn panel backs the coin strip's figures): the recorded one, else the
 * first of the coin's markets when the record names none; null before, and always on Elysium.
 */
export const houseTokenMarket = <T extends Pick<MarketView, "asset" | "key">>(views: readonly T[] | undefined, h: House = HOUSE): T | null =>
  h.listed ? pickHouseMarket((views ?? []).filter(isHouseOf(h)), (v) => v.key, h, (ms) => ms[0] ?? null) : null;
// the house coin's markets first, the recorded one ahead of its siblings, so it leads the house group and carries its chip
const houseFirst = (rows: MarketView[]) => {
  const house = rows.filter(isHouse);
  return [...house.filter((v) => isHouseMarket(v)), ...house.filter((v) => !isHouseMarket(v)), ...rows.filter((v) => !isHouse(v))];
};
/** Stocks, crypto, memecoins, stablecoins, other: a stable partition, so each section keeps the order it was given. */
export const byCategory = (rows: MarketView[]) => rows.map((v, i) => [v, i] as const).sort((a, b) => catRank(a[0].category) - catRank(b[0].category) || a[1] - b[1]).map(([v]) => v);
/** The final order: the house coin ahead of its section, then the sections in category order. */
const sectioned = (rows: MarketView[]) => byCategory(houseFirst(rows));
const byPots = (a: MarketView, b: MarketView) => (pots(b) > pots(a) ? 1 : pots(b) < pots(a) ? -1 : 0);

/** Thick pot ÷ thin pot (≥ 1). Infinity when one side is empty and the other is not; 0 when both pots are empty. */
export function disparity(v: MarketView): number {
  const u = Number(BigInt(v.side[0].pot));
  const d = Number(BigInt(v.side[1].pot));
  if (u <= 0 && d <= 0) return 0;
  if (u <= 0 || d <= 0) return Infinity;
  return Math.max(u, d) / Math.min(u, d);
}
/** The thin side, the one that pays most; null when the pots are even or both empty. */
export function thinSide(v: MarketView): Side | null {
  const u = BigInt(v.side[0].pot);
  const d = BigInt(v.side[1].pot);
  if (u === d) return null;
  return u < d ? 0 : 1;
}
/** "4.2 : 1", "one-sided", "even" or "empty". */
export function disparityLabel(v: MarketView): string {
  const x = disparity(v);
  if (x === 0) return "empty";
  if (!Number.isFinite(x) || x > 1e6) return "one-sided";
  if (x < 1.05) return "even";
  return `${x >= 100 ? Math.round(x).toLocaleString() : x.toFixed(x < 10 ? 1 : 0)} : 1`;
}

const vol = (s: MarketStat | undefined) => (s?.vol ? BigInt(s.vol) : -1n);

/**
 * Markets in the chosen order. `stats` (/api/leaders?markets=24) carries volume and listing time; without it volume,
 * oldest and newest can't be known, so those fall back to the biggest pots first and `ok` is false.
 */
export function sortMarkets(views: MarketView[], stats: Map<string, MarketStat> | null | undefined, sort: Sort): { rows: MarketView[]; ok: boolean } {
  const st = (v: MarketView) => stats?.get(v.key);
  const rows = [...views];
  if (sort === "disparity") {
    rows.sort((a, b) => {
      const x = disparity(a);
      const y = disparity(b);
      return x === y ? byPots(a, b) : y > x ? 1 : -1;
    });
    return { rows: sectioned(rows), ok: true };
  }
  if (!stats) return { rows: sectioned(rows.sort(byPots)), ok: false };
  if (sort === "volume") rows.sort((a, b) => (vol(st(b)) > vol(st(a)) ? 1 : vol(st(b)) < vol(st(a)) ? -1 : byPots(a, b)));
  else {
    const born = (v: MarketView) => st(v)?.born ?? v.createdAt;
    rows.sort((a, b) => (sort === "oldest" ? born(a) - born(b) : born(b) - born(a)) || byPots(a, b));
  }
  return { rows: sectioned(rows), ok: true };
}

/** A stock market whose token is trading now: around the clock, or its stock's session open. */
export const stockOpen = (v: MarketView) => v.oracle.kind === "stock" && (v.oracle.session === null || v.oracle.session === "open");

/**
 * The market that leads the site: where the board's hero, its ticket and the nav's Trade land. The biggest stock market
 * that is trading now, then any stock, then the house coin (its recorded market once a record names one; never on Elysium), then
 * whatever leads the default order.
 */
export function leadMarket(views: MarketView[], stats?: Map<string, MarketStat> | null): MarketView | null {
  const live = views.filter((v) => v.status === "active");
  const pool = live.length ? live : views;
  const order = sortMarkets(pool, stats, "volume").rows;
  const stocks = order.filter((v) => v.category === "stock");
  const open = stocks.find(stockOpen);
  return open ?? stocks[0] ?? pickHouseMarket(pool.filter(isHouse), (v) => v.key, HOUSE, (ms) => ms[0] ?? null) ?? order[0] ?? null;
}

/** A price source as people say it. */
export const VENUE_NAME: Readonly<Record<string, string>> = {
  jupiter: "Jupiter",
  chainlink: "Chainlink",
  "uniswap-v3": "Uniswap V3",
  "uniswap-v4": "Uniswap v4",
};

/** What the price source is, as people say it. */
export function oracleTag(v: MarketView): string {
  const o = v.oracle;
  if (o.kind === "stock") return `${STOCK.issuer[o.issuer]} · ${v.symbol} · relayed price`;
  if (o.kind === "feed") return o.badge === "relayed" ? `Chainlink · ${o.pair} · relayed` : `Chainlink · ${o.pair} · ${o.hours}`;
  const quote = o.quoteToken ? quoteLabel(o.quote) : null;
  if (o.venue === "uniswap-v4") return `Uniswap v4 · ${v.ticker}/${quote ?? "HYPE"} · proven`;
  return `Uniswap V3 · ${v.ticker}/${quote ?? "WHYPE"} ${o.feeBps / 100}% · 2-obs`;
}

// ---------------------------------------------------------------- siblings

export type Group = { lead: MarketView; siblings: MarketView[] };
export type Relation = "same coin" | "same token" | "same ticker" | "same feed" | "via a sibling";

const poolOf = (v: MarketView) => (v.oracle.kind === "pool" ? v.oracle.pool : null);
const feedOf = (v: MarketView) => (v.oracle.kind === "feed" ? v.oracle.feed : null);
/** A stock market's token, as the relayed feed it reads (one per token). */
const tokenFeedOf = (v: MarketView) => (v.oracle.kind === "stock" ? v.oracle.feed : null);
/** Two pool markets on one coin. They read its one canonical pool, so a shared coin and a shared pool are the same thing. */
const sameCoin = (a: MarketView, b: MarketView) => a.kind === "pool" && b.kind === "pool" && (sameAddress(a.asset, b.asset) || sameAddress(poolOf(a), poolOf(b)));
/** Two stock markets on one token. */
const sameToken = (a: MarketView, b: MarketView) => a.kind === "stock" && b.kind === "stock" && sameAddress(tokenFeedOf(a), tokenFeedOf(b));
/** Two stock markets on one ticker's tokens (TSLAx and TSLAon). */
const sameTicker = (a: MarketView, b: MarketView) => a.kind === "stock" && b.kind === "stock" && a.ticker.toUpperCase() === b.ticker.toUpperCase();
/** Two feed markets on one feed. */
const sameFeed = (a: MarketView, b: MarketView) => a.kind === "feed" && b.kind === "feed" && sameAddress(feedOf(a), feedOf(b));
/** The keys a market joins its group by: a pool market's coin and pool, a stock's ticker and token, a feed market's feed. */
const joinKeys = (v: MarketView): [string, ...string[]] => {
  const pool = poolOf(v);
  if (pool) return [`p:${pool.toLowerCase()}`, ...(v.asset ? [`c:${v.asset.toLowerCase()}`] : [])];
  const token = tokenFeedOf(v);
  if (token) return [`t:${v.ticker.toUpperCase()}`, `m:${token.toLowerCase()}`];
  return [`f:${(feedOf(v) ?? v.key).toLowerCase()}`];
};

/**
 * Markets grouped with their siblings (same stock ticker, same feed or same coin), in the order given: a group sits
 * where its best-ranked member sits, and the members keep their order inside it.
 */
export function siblingGroups(sorted: MarketView[]): Group[] {
  // union-find over "same coin" and "same pool"
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    const p = parent.get(k) ?? k;
    if (p === k) return k;
    const r = find(p);
    parent.set(k, r);
    return r;
  };
  const join = (a: string, b: string) => {
    const x = find(a);
    const y = find(b);
    if (x !== y) parent.set(y, x);
  };
  for (const v of sorted) {
    const [first, ...rest] = joinKeys(v);
    for (const k of rest) join(first, k);
  }
  const by = new Map<string, Group>();
  const out: Group[] = [];
  for (const v of sorted) {
    const root = find(joinKeys(v)[0]);
    const g = by.get(root);
    if (g) g.siblings.push(v);
    else {
      const n: Group = { lead: v, siblings: [] };
      by.set(root, n);
      out.push(n);
    }
  }
  return out;
}

/** How `v` relates to `lead`: on the same coin (so the same pool), the same stock token or ticker, or the same feed. */
export const relation = (v: MarketView, lead: MarketView): Relation =>
  sameCoin(v, lead) ? "same coin" : sameToken(v, lead) ? "same token" : sameTicker(v, lead) ? "same ticker" : sameFeed(v, lead) ? "same feed" : "via a sibling";

/** Every other market on the same coin, the same stock ticker or the same feed. */
export const siblingsOf = (v: MarketView, all: MarketView[]) => all.filter((o) => o !== v && !sameAddress(o.key, v.key) && (sameCoin(o, v) || sameTicker(o, v) || sameFeed(o, v)));

/**
 * What tells a market apart from its siblings: a stock token's symbol (its tokens price differently), its version, when
 * it listed and its address tag (the last 12 hex of the market's address, the tag its /m/ link carries). Each also has
 * its own pots, which every list shows beside this.
 */
export function siblingTag(v: MarketView, now = nowSec()): string {
  const token = v.oracle.kind === "stock" ? `${v.symbol} · ` : "";
  return `${token}v${v.version} · ${v.createdAt > 0 ? `listed ${age(v.createdAt, now)} ago` : "listing time unknown"} · ${slugTag(v.key)}`;
}

/** The price source as people say it, plus what tells the market apart from its siblings when it has any. */
export function marketTag(v: MarketView, all: MarketView[] = [], now = nowSec()): string {
  return siblingsOf(v, all).length ? `${oracleTag(v)} · ${siblingTag(v, now)}` : oracleTag(v);
}
