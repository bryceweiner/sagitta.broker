// The runners strip's rules, pure so the data layer and the tests share them: the three badges (owner, 2026-11-07:
// Stock, launchpad coin and Major, nothing else), the strip's order, and where each card's button goes. On Elysium the box
// answers /api/runners 400 (it reads no token data there), so the strip shows the board's memecoins from all three
// origins (boardRunners): one card per coin, the day's biggest move first, each with its origin badge.
import { feedListingPath } from "./feeds";
import type { MarketView, Runner, RunnerBadge } from "../data/types";

/** The badges in strip order, stocks first. */
export const RUNNER_BADGES: readonly RunnerBadge[] = ["stock", "launchpad", "major"];

export const isRunnerBadge = (b: unknown): b is RunnerBadge => typeof b === "string" && (RUNNER_BADGES as readonly string[]).includes(b);

/** Stocks first, then the API's order; a runner whose badge this build doesn't know is left out. */
export const runnerOrder = (rows: readonly Runner[]) =>
  rows
    .filter((r) => isRunnerBadge(r.badge))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => Number(a.r.badge !== "stock") - Number(b.r.badge !== "stock") || a.i - b.i)
    .map((x) => x.r);

/**
 * Where a card's button goes, from what the runner carries, never from its badge: its market when it has one; else /new
 * filled in to list it, on its Chainlink feed when it has one or on its canonical pool when it can list there; null
 * when there is nothing to list on yet.
 */
export function runnerPath(r: Pick<Runner, "market" | "listable" | "feed" | "address">): string | null {
  if (r.market) return `/m/${r.market.key}`;
  if (r.feed) return feedListingPath(r.feed);
  if (r.listable) return `/new?coin=${r.address}`;
  return null;
}

/**
 * The board's memecoin markets as runners (Elysium's strip, MVP 2026-12-01): one card per coin (its first-listed market:
 * a sibling on the same pool feed or pool is not another runner), the day's biggest move first, with its origin. `now` is
 * unix seconds. No USD figures: a memecoin's price is in its own quote.
 */
export function boardRunners(views: readonly MarketView[], now: number): Runner[] {
  const leads = new Map<string, MarketView>();
  for (const v of views) {
    if (v.category !== "memecoin" || !v.origin) continue;
    const o = v.oracle;
    const id = (o.kind === "feed" ? o.feed : o.kind === "pool" ? (v.asset ?? o.pool) : v.key).toLowerCase();
    const was = leads.get(id);
    if (!was || v.createdAt < was.createdAt) leads.set(id, v);
  }
  const lev = (x: number) => (Number.isFinite(x) ? x : null);
  return [...leads.values()]
    .map((v): Runner => {
      const ps = v.oracle.series;
      const first = ps.find((p) => p.ts >= now - 86_400) ?? ps[0];
      return {
        address: v.asset ?? v.key,
        symbol: v.ticker,
        name: v.name,
        priceUsd: null,
        mc: null,
        vol24: null,
        chg24: first && first.price > 0 && v.oracle.price > 0 ? (v.oracle.price / first.price - 1) * 100 : null,
        category: "memecoin",
        badge: "launchpad",
        market: { key: v.key, levUp: lev(v.side[0].leverage), levDown: lev(v.side[1].leverage) },
        listable: null,
        feed: null,
        origin: v.origin ?? null,
      };
    })
    .sort((a, b) => Math.abs(b.chg24 ?? 0) - Math.abs(a.chg24 ?? 0));
}
