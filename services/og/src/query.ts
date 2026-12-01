// What /api/og was asked for, from its query string, in og.ts's order: a position card, a market card, a wallet card,
// the /meta card, else the site card. Plus its cache headers.
// Changes: pure (the box loads the data and calls the renderer); EVM addresses instead of base58 keys; the /meta card
// is not drawn yet, so placeholderCard() gives it one branded site card. Dropped (owner, 2026-11-09): the war and
// vault cards, with Stars War and the Park vaults.
// Platform-free: plain ES2022 (tsconfig.platform-free.json).
import { ADDRESS, MARKET_KEY } from "./meta";
import type { Card, Side } from "./types";

/** URLSearchParams, or a plain record of strings. */
export type QueryLike = { get(name: string): string | null } | Record<string, string | undefined>;

export type CardQuery =
  /** /api/og?m=<key>[&side=0|1&owner=<wallet>][&v=<tag>] */
  | { kind: "market"; key: string; side: Side | null; owner: string | null; tag: string | null }
  /** /api/og?owner=<wallet>[&v=<tag>] */
  | { kind: "wallet"; owner: string; tag: string | null }
  /** /api/og?meta=1[&s=<bucket>] */
  | { kind: "meta" }
  | { kind: "site" };

/** og.ts CACHE: fresh for 30 s at the browser, a minute at the edge, served stale for ten while it refreshes. */
export const CARD_CACHE = "public, max-age=30, s-maxage=60, stale-while-revalidate=600";
/** A URL carrying a state tag never changes picture: cache it hard. */
export const CARD_CACHE_TAGGED = "public, max-age=86400, s-maxage=86400, immutable";
/** Errors and fallbacks are never cached. */
export const CARD_CACHE_NONE = "no-store";

const TAG = /^[A-Za-z0-9._-]{1,64}$/;

function getter(q: QueryLike): (name: string) => string | null {
  if (typeof (q as { get?: unknown }).get === "function") return (n) => (q as { get(name: string): string | null }).get(n);
  return (n) => {
    const v = (q as Record<string, string | undefined>)[n];
    return typeof v === "string" ? v : null;
  };
}

export function parseCardQuery(q: QueryLike): CardQuery {
  const get = getter(q);
  const addr = (n: string) => {
    const v = get(n);
    return v && ADDRESS.test(v) ? v : null;
  };
  const tagOf = (n: string) => {
    const v = get(n);
    return v && TAG.test(v) ? v : null;
  };
  const m = get("m");
  if (m && MARKET_KEY.test(m)) {
    const s = get("side");
    const side: Side | null = s === "0" || s === "up" ? "up" : s === "1" || s === "down" ? "down" : null;
    const owner = addr("owner");
    return { kind: "market", key: m, side: side && owner ? side : null, owner: side ? owner : null, tag: tagOf("v") };
  }
  const owner = addr("owner");
  if (owner) return { kind: "wallet", owner, tag: tagOf("v") };
  if (get("meta")) return { kind: "meta" };
  return { kind: "site" };
}

export function cardCacheControl(q: CardQuery): string {
  return "tag" in q && q.tag ? CARD_CACHE_TAGGED : CARD_CACHE;
}

/**
 * The card of a wallet with no open side and no pending ticket: one card for every such address, with no address on it,
 * so a request for any fresh address is the same cache hit rather than a fresh render.
 */
export const NO_POSITIONS_CARD: Card = {
  kind: "site",
  data: {
    eyebrow: "A wallet on Sagitta",
    headline: "No positions yet",
    body: "Once this wallet takes a side, its book shows here: every side at ±100×, valued at pot NAV.",
  },
};

/**
 * A branded stand-in for the card that is not drawn yet (/meta), with a headline of our own. Null for the kinds the
 * renderer draws itself. It is one card whatever the query: an id in the
 * picture would make each request a fresh render and a cache entry.
 */
export function placeholderCard(q: CardQuery): Card | null {
  switch (q.kind) {
    case "meta":
      return {
        kind: "site",
        data: {
          eyebrow: "Where our own bot trades",
          headline: "Long, short, or earn while others trade.",
          body: "The markets our reference bot holds positions in. ±100×, nothing liquidates, settled in HYPE.",
        },
      };
    default:
      return null;
  }
}
