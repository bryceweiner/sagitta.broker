// Elysium's relayed feeds in the API (from the Solana line's GET /api/readings and its share-price rows): the readings
// ledger the indexer folds from each RelayedFeed's Posted events (services/indexer: relayed_feed, relayed_round), what
// a market row needs of the feed it reads (the listed source, config's feed identity; its newest round; a stock token's
// ScaledUiAmount multiplier, for its share price), a relayed market's reading status, and the endpoint itself.
//
// A stock reading's signed price is Jupiter's usdPricePrescaled: USD per 10^decimals raw units, before the issuer's
// ScaledUiAmount multiplier. A wallet shows raw × the multiplier as the token's amount, so the price per token it
// shows, the share price the board prints, is the signed price ÷ the multiplier in force now (Jupiter's own usdPrice
// is exactly that: usdPricePrescaled = usdPrice × the multiplier). The multiplier comes from the mint's schedule as last
// read from Solana (re-read every SCALED_EVERY_MS), 1 for a mint without one or not read yet. The answer itself stays as
// signed. Nothing here is a price read live: every price comes from a posted round (rule zero).
//
// Memecoins: a pool feed the Registry listed (the indexer's PoolFeedListed fold: its origin and pool words) is its pool's
// entry (config's poolEntry, its stem from the feed's description), shown per whole coin in its own quote (the answer is
// the raw-unit price, so it scales by 10^(the coin's decimals − its quote's), @sagitta/sdk poolPrice); its tickets wait
// for the pool round at poolTargetOf(commit), and GET /api/readings lists its rounds as path `pool`.

import type { PostedRound, ReadingStatus, ReadingsQuery, ReadingsResponse } from "@sagitta/api-types";
import { accountOfSource, entryOfSource, FEED_CLASS, poolEntry, type PoolEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { isRelayedOrigin, ORIGINS, originOfId, poolStemOf, type OriginKey } from "@sagitta/config/origins";
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import { firstPendingTicket, firstRoundFrom, newestRelayedRound, poolFeedOf, poolFeeds, relayedFeed, relayedFeeds, relayedRounds, type PoolFeedRow, type SagittaMarket } from "@sagitta/indexer";
import { FEED_LAG, poolTargetOf } from "@sagitta/sdk";
import type { Database } from "bun:sqlite";
import { getAddress, type Address } from "viem";
import type { z } from "zod";
import { HttpError } from "../api/http";
import type { BoundRpc as SolanaRpc } from "../rpc/solana";
import { issuerStateOf, multiplierAt, type ScaledUi } from "../signer/actions";
import type { SagittaApi } from "./context";
import { resolveMarket } from "./prove";
import type { MarketNow, RelayedRow } from "./rows";

/** How often a stock token's ScaledUiAmount schedule is read again (an issuer's update shows within this). */
export const SCALED_EVERY_MS = 600_000;
/** Mints per getMultipleAccounts. */
const ACCOUNTS_PER_CALL = 100;

/** Reads stock mints' ScaledUiAmount schedules: null for a mint without one; a mint that did not read is left out. */
export type ScaledReader = (mints: readonly string[], signal?: AbortSignal) => Promise<ReadonlyMap<string, ScaledUi | null>>;

/** The schedules from Solana's mint accounts (getMultipleAccounts, 100 a call), read as the signer reads them. */
export function solanaScaled(rpc: SolanaRpc): ScaledReader {
  return async (mints, signal) => {
    const out = new Map<string, ScaledUi | null>();
    for (let i = 0; i < mints.length; i += ACCOUNTS_PER_CALL) {
      const part = mints.slice(i, i + ACCOUNTS_PER_CALL);
      const r = await rpc.call<{ value: ({ data: [string, string]; owner: string } | null)[] }>("getMultipleAccounts", [part, { encoding: "base64", commitment: "confirmed" }], signal ? { signal } : {});
      r.value.forEach((a, j) => {
        if (!a) return;
        try {
          out.set(part[j]!, issuerStateOf(a.owner, Uint8Array.from(Buffer.from(a.data[0], "base64"))).scaled);
        } catch {
          // not a mint it can read: left out (its price shows unscaled)
        }
      });
    }
    return out;
  };
}

/**
 * What a stock token's signed per-raw-unit price is multiplied by to give its share price at `nowS`: 1 ÷ the multiplier in
 * force then by its schedule (1 without one, or unread).
 */
export function scaleAt(s: ScaledUi | null | undefined, nowS: number): number {
  if (!s) return 1;
  const k = multiplierAt(s, nowS);
  return Number.isFinite(k) && k > 0 ? 1 / k : 1;
}

/**
 * A pool feed's entry from the Registry's PoolFeedListed (its origin and pool words) and the feed's description (its
 * stem), or null when the feed was not listed as a pool feed or its words are not a relayed origin's.
 */
export function poolEntryOf(p: PoolFeedRow | null | undefined, description: string): PoolEntry | null {
  if (!p) return null;
  const origin = originOfId(p.origin);
  if (!isRelayedOrigin(origin)) return null;
  const stem = poolStemOf(description, origin);
  return stem === null ? null : poolEntry(origin, p.pool, stem);
}

/** What a pool round's answer (the raw-unit price) is multiplied by for the price per whole coin: 10^(coin − quote decimals). */
export const poolScale = (origin: OriginKey): number => 10 ** (ORIGINS[origin].coinDecimals - ORIGINS[origin].quoteDecimals);

/**
 * Every relayed feed the SignerSet deployed, as a row reads it (by feed, lowercase): its listed source, or its pool's
 * entry for a pool feed (null for one no entry names), the Solana account or the pool, its decimals, its newest round,
 * and its display scale: a stock token's share-price scale now from `scaled` (1 ÷ its multiplier), a pool feed's
 * poolScale.
 */
export function relayedRows(db: Database, scaled: ReadonlyMap<string, ScaledUi | null>, nowS: number): Map<string, RelayedRow> {
  const out = new Map<string, RelayedRow>();
  const pools = new Map(poolFeeds(db).map((p) => [p.feed.toLowerCase(), p]));
  for (const f of relayedFeeds(db)) {
    const entry = poolEntryOf(pools.get(f.feed.toLowerCase()), f.description) ?? entryOfSource(f.source);
    const account = entry?.account ?? accountOfSource(f.source);
    const n = newestRelayedRound(db, f.feed);
    out.set(f.feed.toLowerCase(), {
      entry,
      source: f.source,
      account,
      decimals: f.decimals,
      newest: n ? { round: n.round, answer: n.answer, observedAt: n.observedAt } : null,
      scale: entry?.kind === "stock" ? scaleAt(scaled.get(entry.account), nowS) : entry?.kind === "pool" ? poolScale(entry.origin) : 1,
    });
  }
  return out;
}

/** The stock mints of the relayed feeds the store knows: what the share prices need read. */
export function relayedStockMints(db: Database): string[] {
  const out = new Set<string>();
  for (const f of relayedFeeds(db)) {
    const e = entryOfSource(f.source);
    if (e?.kind === "stock") out.add(e.account);
  }
  return [...out].sort();
}

/**
 * A relayed market's reading status: the first observation time its queue's head waits for (its oldest pending
 * ticket's commit time + FEED_LAG + 1, on a pool feed the grid round poolTargetOf(commit), or a Sunset market's retire
 * barrier once no earlier ticket waits; none once Frozen), whether a round at or past it with no CLOSURE is on the feed,
 * and the feed's newest round.
 */
export function readingStatusOf(db: Database, m: SagittaMarket, now: MarketNow): ReadingStatus {
  const newest = newestRelayedRound(db, m.source as Address);
  let barrier: number | null = null;
  if (now.status !== 2) {
    const pending = firstPendingTicket(db, m.address, now.lastTime);
    barrier = pending?.commitTime ?? null;
    if (now.status === 1 && now.retireTime > 0 && (barrier === null || barrier >= now.retireTime)) barrier = now.retireTime;
  }
  const target = barrier === null ? null : m.feedClass === FEED_CLASS.Pool ? poolTargetOf(barrier) : barrier + Number(FEED_LAG) + 1;
  return {
    next_target: target,
    posted: target !== null && firstRoundFrom(db, m.source as Address, target) !== null,
    newest: newest?.observedAt ?? null,
    round: newest?.round ?? null,
  };
}

/** A relayed source's path: a stock token's Jupiter price, or a copied Chainlink round. */
function pathOf(entry: RelayedEntry | null, account: string | null): "stock" | "chainlink" {
  if (entry) return entry.kind;
  return SOL_CHAINLINK_FEEDS.some((f) => f.feed === account) ? "chainlink" : "stock";
}

const cs = (a: string): Address => getAddress(a);

/** GET /api/readings: the rounds of a market's relayed feed, newest first, memoized 5 s fresh and 60 s stale. */
export async function readings(api: SagittaApi, q: z.output<typeof ReadingsQuery>): Promise<ReadingsResponse> {
  const s = await api.snapshot();
  const m = resolveMarket(s, q.market);
  return api.o.memo.memo<ReadingsResponse>(`sagitta:readings:${m.address}:${q.n ?? ""}:${q.before ?? ""}`, 5_000, 60_000, async () => {
    const db = api.db();
    const feed = m.kind === 1 ? relayedFeed(db, m.source as Address) : null;
    if (!feed) throw new HttpError(400, "this market's feed is not relayed: its readings are not posted by Sagitta's price signers");
    const pool = poolEntryOf(poolFeedOf(db, feed.feed), feed.description);
    const entry = pool ?? entryOfSource(feed.source);
    const account = entry?.account ?? accountOfSource(feed.source);
    const scale = s.relayed.get(feed.feed.toLowerCase())?.scale ?? 1;
    const rounds = relayedRounds(db, feed.feed, { ...(q.n !== undefined ? { n: q.n } : {}), ...(q.before !== undefined ? { before: q.before } : {}) });
    const out: PostedRound[] = rounds.map((r) => {
      const p = (Number(r.answer) / 10 ** feed.decimals) * scale;
      return {
        round: r.round,
        answer: r.answer.toString(),
        price: Number.isFinite(p) && p > 0 ? p : null,
        observed_at: r.observedAt,
        ref: r.ref.toString(),
        flags: r.flags,
        poster: cs(r.poster),
        signers: r.signers ? r.signers.map(cs) : null,
        tx: r.txHash,
        log_index: r.logIndex,
        block: r.blockNumber,
        posted_at: r.ts,
      };
    });
    return {
      at: api.now(),
      market: cs(m.address),
      feed: cs(feed.feed),
      path: pool ? "pool" : pathOf(entry?.kind === "pool" ? null : entry, account),
      source: account ?? feed.source,
      origin: pool?.origin ?? null,
      decimals: feed.decimals,
      readings: out,
    };
  });
}
