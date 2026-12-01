// The masthead search (components/MarketSearch.tsx, owner 2026-11-07: "a search bar … which accepts a ticker or CA"):
// which markets a query names. A ticker or a stock token's own symbol matches exactly, then by its start; a name (a
// stock's company, a coin's name) by its start, then anywhere. An address (a pasted CA, or the start of one) matches
// every address that identifies a market: the market itself, its coin, a pool market's pool, a feed's or a stock token's
// relayed feed. Ties go to live markets, then the board's order (stocks, crypto, memecoins), then the most HYPE in the
// pots, so siblings list together, the bigger first. A memecoin is also found by its origin's or its launchpad's name
// ("solana", "pump.fun", "pons", "montra"), after every ticker and name match.
import { ORIGINS } from "@sagitta/config/origins";
import type { MarketView } from "../data/types";
import { catRank } from "./category";
import { pots } from "./order";
import { stockName } from "./stocks";

/** The words a query is matched against: no leading $ (a cashtag), no case, no surrounding space. */
export const normalize = (s: string) => s.trim().replace(/^\$/, "").toLowerCase();

/** A query that reads as an address, whole or begun: 0x and hex digits. */
export const looksLikeAddress = (q: string) => /^0x[0-9a-f]*$/.test(normalize(q));

/** Every address that identifies `v`, lowercased. */
export function addressesOf(v: MarketView): string[] {
  const o = v.oracle;
  const out: string[] = [v.key, o.kind === "pool" ? o.pool : o.feed];
  if (v.asset) out.push(v.asset);
  return out.map((a) => a.toLowerCase());
}

/** What people call it: the company for a stock, the coin's name otherwise. */
const nameOf = (v: MarketView) => ((v.category === "stock" ? stockName(v) : null) ?? v.name ?? "").toLowerCase();

function score(v: MarketView, q: string): number {
  if (looksLikeAddress(q)) {
    // "0x" and a digit or two would match nearly everything
    if (q.length < 6) return -1;
    const as = addressesOf(v);
    if (as.includes(q)) return 100;
    return as.some((a) => a.startsWith(q)) ? 60 : -1;
  }
  const t = v.ticker.toLowerCase();
  const sym = v.symbol.toLowerCase();
  if (t === q || sym === q) return 100;
  if (t.startsWith(q)) return 80 - Math.min(20, t.length - q.length);
  if (sym.startsWith(q)) return 75 - Math.min(20, sym.length - q.length);
  const n = nameOf(v);
  if (n.startsWith(q)) return 50;
  if (n.split(/[\s.&-]+/).some((w) => w.startsWith(q))) return 40;
  // anywhere inside, once the query is long enough to mean something ("n" is inside half the board)
  if (q.length >= 3 && (n.includes(q) || t.includes(q))) return 30;
  // a memecoin by where it comes from: its chain's or its launchpad's name, begun ("sol", "robinhood chain", "pump")
  if (v.category === "memecoin" && v.origin && q.length >= 3 && [ORIGINS[v.origin].name, ORIGINS[v.origin].launchpad].some((w) => w.toLowerCase().startsWith(q))) return 20;
  return -1;
}

const live = (v: MarketView) => (v.status === "sunset" || v.status === "frozen" ? 0 : 1);

/** The markets `query` names, best first, at most `limit`. */
export function searchMarkets(views: readonly MarketView[], query: string, limit = 8): MarketView[] {
  const q = normalize(query);
  if (!q) return [];
  const hits: { v: MarketView; s: number }[] = [];
  for (const v of views) {
    const s = score(v, q);
    if (s >= 0) hits.push({ v, s });
  }
  hits.sort((a, b) => {
    if (a.s !== b.s) return b.s - a.s;
    if (live(a.v) !== live(b.v)) return live(b.v) - live(a.v);
    const c = catRank(a.v.category) - catRank(b.v.category);
    if (c) return c;
    const pa = pots(a.v);
    const pb = pots(b.v);
    return pa === pb ? 0 : pa > pb ? -1 : 1;
  });
  return hits.slice(0, limit).map((h) => h.v);
}
