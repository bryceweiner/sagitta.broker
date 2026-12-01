// Listing asks (owner, 2026-11-15, decision brief item 20, on the Solana line; memecoins on Elysium, M3): a listing that
// finds a pool feed without a round fresh enough to list on (at most 600 s old, the relay's listing-round rule) asks for
// one, and the relay chore on the same box asks its price signer for a listing round (on a feed markets already read
// too, with the request's `listing` flag) and posts it, so a pool feed lists, or a second market on a quiet pool lists,
// without waiting for a ticket there. The API's create-market writes the ask in the box's kv (a pool feed's
// create-market, M5); the relay of the same process reads it. The lister deploys the pool feed first
// (SignerSet.deployFeed, its gas the lister's), as the Solana line's lister created the ring: an ask names a feed that
// already holds code, and the keeper only posts its round. Taken from the Solana line's keeper/asks.ts, keyed by feed
// where it keyed by ring, an ask carrying the pool's origin and pool (the feed's source word is their hash).
//
// What asks can buy is bounded (S11e review: an unsigned call cost the caller nothing and the keeper a post each time):
// the API records none for a feed an ask was served on in the last ASK_RING_MS, and at most ASKS_PER_CALLER_HOUR an hour
// from one caller (its address, an IPv6 caller's /48, counted in the API process's memory and never stored; S11e review
// 2: create-market is unsigned, so the payer an ask names is whatever address its caller likes, and a bound per payer
// bounded nothing); the relay serves a feed at most once per ASK_RING_MS and at most ASK_POSTS_PER_HOUR posts for asks
// across all feeds, paging once an hour when the cap holds asks back. A payer that cannot pay for the listing asks for
// nothing (a mistake caught early, not a bound). docs/params-elysium.md, "Listing asks", holds the values.

import type { Kv } from "../db/schema";

/** The kv key of the asks: by feed, the pool's origin and pool and when it was asked. */
export const LISTING_ASKS = "signer.listingAsks";
/** An ask is served for this long after its latest asking, then dropped. */
export const ASK_FOR_MS = 10 * 60_000;
/** At most this many asks are kept (the oldest dropped first). */
export const ASKS_MAX = 200;
/** A feed gets a listing round for an ask at most once per this long. */
export const ASK_RING_MS = 30 * 60_000;
/** At most this many posts for asks in any hour, across every feed. */
export const ASK_POSTS_PER_HOUR = 20;
/** At most this many asks an hour from one caller (its address, an IPv6 caller's /48), so no caller holds more than a few of the hour's posts. */
export const ASKS_PER_CALLER_HOUR = 3;
/** The kv keys of the asks' posts: by feed when an ask was last served there, and the times of the last hour's posts. */
export const ASK_SERVED = "signer.askServed";
export const ASK_POSTS = "signer.askPosts";

export interface ListingAsk {
  /** The pool feed (its RelayedFeed address, lower case). */
  readonly feed: string;
  /** The pool's chain and the pool as it writes it (a PumpSwap pool account, or a v4 PoolId). */
  readonly origin: "solana" | "robinhood";
  readonly pool: string;
  readonly at: number;
}

/** The asks still open at `now`, oldest first. */
export function listingAsks(kv: Pick<Kv, "getJson">, now: number): ListingAsk[] {
  const all = kv.getJson<Record<string, ListingAsk>>(LISTING_ASKS) ?? {};
  return Object.values(all)
    .filter((a) => now - a.at < ASK_FOR_MS && (a.origin === "solana" || a.origin === "robinhood"))
    .sort((a, b) => a.at - b.at);
}

/** Records (or refreshes) an ask for a listing round on `feed`. */
export function recordListingAsk(kv: Pick<Kv, "getJson" | "setJson">, ask: ListingAsk): void {
  const all = kv.getJson<Record<string, ListingAsk>>(LISTING_ASKS) ?? {};
  const feed = ask.feed.toLowerCase();
  all[feed] = { feed, origin: ask.origin, pool: ask.pool, at: ask.at };
  const kept = Object.values(all)
    .filter((a) => ask.at - a.at < ASK_FOR_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, ASKS_MAX);
  kv.setJson(LISTING_ASKS, Object.fromEntries(kept.map((a) => [a.feed, a])));
}

/** Drops the asks of `feeds` (served, or no longer wanted). */
export function dropListingAsks(kv: Pick<Kv, "getJson" | "setJson">, feeds: readonly string[]): void {
  if (!feeds.length) return;
  const all = kv.getJson<Record<string, ListingAsk>>(LISTING_ASKS) ?? {};
  for (const f of feeds) delete all[f.toLowerCase()];
  kv.setJson(LISTING_ASKS, all);
}

/** When an ask was last served on `feed` (ms), or null. */
export function askServedAt(kv: Pick<Kv, "getJson">, feed: string): number | null {
  return kv.getJson<Record<string, number>>(ASK_SERVED)?.[feed.toLowerCase()] ?? null;
}

/** Posts for asks still allowed this hour (ASK_POSTS_PER_HOUR less the last hour's). */
export function askPostsLeft(kv: Pick<Kv, "getJson">, now: number): number {
  return Math.max(0, ASK_POSTS_PER_HOUR - (kv.getJson<number[]>(ASK_POSTS) ?? []).filter((t) => now - t < 60 * 60_000).length);
}

/** Records a post made for an ask on `feed`: the feed served, and one more of the hour's posts. */
export function noteAskServed(kv: Pick<Kv, "getJson" | "setJson">, feed: string, now: number): void {
  const served = Object.fromEntries(Object.entries(kv.getJson<Record<string, number>>(ASK_SERVED) ?? {}).filter(([, at]) => now - at < ASK_RING_MS));
  served[feed.toLowerCase()] = now;
  kv.setJson(ASK_SERVED, served);
  kv.setJson(ASK_POSTS, [...(kv.getJson<number[]>(ASK_POSTS) ?? []).filter((t) => now - t < 60 * 60_000), now]);
}
