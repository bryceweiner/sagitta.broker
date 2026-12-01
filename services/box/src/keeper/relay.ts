// The relay chore (plan, "Off-chain changes": the relay chore on keeper/loop.ts): the rounds waiting tickets need,
// posted on demand only (no idle cadence), as the Solana line's signer lane posted readings: signed by the price signer
// over its socket (signer/server.ts) and posted by the keeper, the poster the signer names. Every Elysium market is a
// Feed market reading a RelayedFeed; a market whose needsWork() barrier is set waits for a round observed after its
// barrier plus FEED_LAG (its threshold, signer/service.ts thresholdOf). The markets are every factory version's, by the
// feed each reads, from the Registry's MarketRegistered events (signer/chain.ts RegistryMarkets). Each round:
// - the barriers of the markets with work, grouped by the feed they read; a feed whose rounds already reach every
//   threshold waiting on it is left to the execute chore, which applies them;
// - one ask per feed (its first pending threshold, once the chain's clock has passed it): a stock token's next Jupiter
//   observation, or a Chainlink feed's next copied round; the signer reads the feed and its markets itself and refuses
//   what it cannot stand behind;
// - the post, at once: RelayedFeed.post with the signature. A round near the end of its 60 s post window is a last
//   chance: it must land, and it tips the box's last-chance tip (Elysium orders transactions by priority fee).
// Two signers, threshold 1 (docs/decisions.md, "Signers"): the keeper box signs and posts as the primary; the API box's
// standby asks only once a threshold has gone STANDBY_DELAY_S past the chain's clock with no round reaching it (the
// primary did not post in time). Each round names the tokens and feeds with open thresholds to the signer (`/v1/hot`),
// so its samplers read them often: on both boxes from the threshold on, the standby's within its delay too (E4 fix
// round 5), since its watchdog compares the primary's round with its own sample at the same blockId. A feed whose every
// ask the signer has refused for STALL_MS for a reason other than waiting for an observation (the chain or the issuer's
// data not reading, the clock gate, a rule, a ref signed before), or that the chore has not had answered for as long,
// pages ops (at most hourly per feed). A signer whose key the
// SignerSet no longer holds (the watchdog's fire, or the guardian) refuses every ask (cause `removed`), so this box posts
// no round that would revert, and the other box's standby or primary posts in its place; that stall pages once an hour
// for the box, not per feed. A dry run asks the signer to compute without signing and plans the post with a placeholder
// signature.
//
// Memecoin pool feeds (M3; the Registry's PoolFeedListed events give each one's origin and pool, signer/chain.ts
// RegistryMarkets): a market on a Pool-class feed waits for the round at T = poolTargetOf(barrier) (sdk relayed.ts, the
// first 5 s grid time past the commit plus POOL_LAG), not barrier + FEED_LAG; the chore asks for it once the chain's
// clock has reached T (the signer refuses until its marks are final on the origin chain: a wait, never a stall). Each
// round it names the pools with an open ticket to the signer, with the rounds due on each (`/v1/hot`), as soon as the
// ticket is seen, not only from T on: the signer's followers read the pool (a Pons pool's marks proven as they close)
// before the round is asked for. Listing asks (keeper/asks.ts): one listing round for a pool feed a listing asked about,
// within the asks' budget (a feed at most once every ASK_RING_MS, at most ASK_POSTS_PER_HOUR posts an hour across all
// feeds, the rest held back and paged hourly), served by the box that holds the ask whatever its role.
//
// The HYPE/USD display feed (docs/decisions.md, "HYPE/USD"; no market reads it) has a chore of its own: every
// HYPE_ASK_MS it asks the signer for a round, which the signer signs only when one is due (a 0.5% move from the feed's
// last answer, or an hour since its last observation; the standby 15 s after it is due) from Hyperliquid's HYPE mid,
// and posts what comes back. Its stalls page as a feed's do.

import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import { accountOfSource, POST_WINDOW, poolTargetOf, readWork, relayedFeedAbi, short, type Work } from "@sagitta/sdk";
import { type Address, type Chain, createPublicClient, custom, encodeFunctionData, type Hex } from "viem";
import { errorMessage } from "../log";
import type { BoundRpc } from "../rpc/logs";
import type { HotPool, SignerApi } from "../signer/client";
import { liveElysiumReads, roundsSince, type ElysiumReads } from "../signer/chain";
import type { SignResponse } from "../signer/protocol";
import { LISTING_FRESH_S, stockWaits, thresholdOf } from "../signer/service";
import { ASK_POSTS_PER_HOUR, ASK_RING_MS, askPostsLeft, askServedAt, dropListingAsks, listingAsks, noteAskServed } from "./asks";
import type { Chore, ChoreContext, SendOutcome, Submission } from "./loop";

export const RELAY_LANE = "relay";
/**
 * The gas limit of one relayed post, with headroom: one signature costs 74,341 as a transaction (post_oneSignature,
 * contracts/snapshots/Relay.json, as in the lone-ticket run; it moves by a few gas with the signature's bytes).
 */
export const POST_GAS_LIMIT = 120_000n;
/** The gas a post costs, as the market chores weigh it (keeper/work.ts postGas): the measured 74,341, rounded up. */
export const RELAYED_POST_GAS = 75_000n;
/** The HYPE/USD chore asks the signer this often; the signer signs only when a round is due. */
export const HYPE_ASK_MS = 10_000;
/** Seconds before the end of a round's post window from which its post is a last chance (the last 15 s). */
export const LAST_CHANCE_S = 15n;
/** The standby asks only once a threshold has gone this long past the chain's clock unreached (the primary's turn first). */
export const STANDBY_DELAY_S = 15n;
/** A feed whose asks keep being refused this long (for a reason that does not come by itself) is paged. */
export const STALL_MS = 5 * 60_000;
/** One feed's ask may take this long before the chore moves on to the next feed. */
export const ASK_MS = 15_000;
/** Open listing asks whose feeds one run reads at most (keeper/asks.ts holds up to ASKS_MAX). */
export const ASK_READS_PER_RUN = 16;
/** Refusal causes that wait for something that comes by itself (an observation, a ticket), never a stall. */
const WAITS = new Set(["window", "wait"]);
const ZERO_SIG: Hex = `0x${"00".repeat(65)}`;

/** What the relay reads from Elysium: the markets' work and the feeds' rounds (signer/chain.ts). */
export interface RelayChain extends Pick<ElysiumReads, "feed" | "round" | "tipTime"> {
  /** needsWork() of each market, at one block. */
  work(markets: readonly Address[]): Promise<Map<Address, Work>>;
}

export interface RelayDeps {
  /** The keeper: the poster the signer names, and every post's sender. */
  readonly keeper: Address;
  readonly role: "primary" | "standby";
  readonly signer: SignerApi | null;
  readonly chain: (ctx: ChoreContext) => RelayChain;
  /** Every Feed market of every factory version, by the feed it reads (the Registry's list, signer/chain.ts RegistryMarkets). */
  readonly feedMarkets: (ctx: ChoreContext) => Promise<ReadonlyMap<Address, readonly Address[]>>;
  /** The HYPE/USD display feed once it is deployed, else null; unset: no HYPE/USD chore. */
  readonly hypeUsd?: (ctx: ChoreContext) => Promise<Address | null>;
  /**
   * The pool feeds the Registry listed (PoolFeedListed, signer/chain.ts RegistryMarkets.poolFeeds): each one's origin and
   * pool, by feed. Unset: no pool feed (every feed is a stock's or a Chainlink feed's).
   */
  readonly poolFeeds?: (ctx: ChoreContext) => Promise<ReadonlyMap<Address, { readonly origin: "solana" | "robinhood"; readonly pool: string }>>;
  /** The tip a last-chance post pays per gas (config.ts `elysium.tip.lastChanceWei`). */
  readonly lastChanceTipWei: bigint;
  /** One feed's ask deadline (default ASK_MS; tests shorten it). */
  readonly askMs?: number;
}

interface Want {
  readonly feed: Address;
  readonly account: string;
  readonly kind: "stock" | "feed" | "hype" | "pool";
  readonly threshold: bigint;
  readonly tickets: number;
  /** A pool feed's origin (its pool is `account`). */
  readonly origin?: "solana" | "robinhood";
  /** A listing round asked for (keeper/asks.ts): no ticket's, so it never opens a stall. */
  readonly forAsk?: boolean;
}

interface Stall {
  readonly since: number;
  why: string;
  cause: string;
  paged: number;
}

export function relayChores(d: RelayDeps): Chore[] {
  const stalls = new Map<string, Stall>();
  const askedAt = new Map<string, number>();
  /** When the asks' cap last paged. */
  const askCap = { paged: Number.NEGATIVE_INFINITY };
  let hotSent = "";
  let hotAt = 0;
  return [
    {
      name: "relay",
      lane: RELAY_LANE,
      sends: true,
      timeoutMs: 45_000,
      async run(ctx: ChoreContext) {
        if (!d.signer) return { note: "no signer socket configured" };
        const chain = d.chain(ctx);
        const feedMarkets = await d.feedMarkets(ctx);
        const poolFeeds = d.poolFeeds ? await d.poolFeeds(ctx) : new Map<Address, { origin: "solana" | "robinhood"; pool: string }>();
        const markets = [...new Set([...feedMarkets.values()].flat())];
        const asks = listingAsks(ctx.kv, ctx.now());
        if (!markets.length && !asks.length) return { note: "no markets" };
        const work = markets.length ? await chain.work(markets) : new Map<Address, Work>();
        const byFeed = new Map<Address, number[]>();
        for (const [feed, ms] of feedMarkets) {
          const barriers = ms.map((m) => work.get(m)?.barrier ?? 0).filter((b) => b !== 0);
          if (barriers.length) byFeed.set(feed, barriers);
        }
        const nowS = BigInt(await chain.tipTime(ctx.signal));
        const wants: Want[] = [];
        /** Every feed with an open threshold, the standby's within its delay too: what the signer's samplers take often. */
        const open: { account: string; kind: Want["kind"] }[] = [];
        /** Every pool with an open ticket, from the ticket on: what the signer's followers follow, with the rounds due. */
        const hotPools: HotPool[] = [];
        const notes: string[] = [];
        for (const [feed, barriers] of byFeed) {
          const facts = await chain.feed(feed, ctx.signal);
          const pool = poolFeeds.get(feed);
          if (pool) {
            // a Pool-class feed: each ticket rides the first grid round past its commit plus POOL_LAG
            const targets = [...new Set(barriers.map((b) => BigInt(poolTargetOf(b))))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            const rounds = await roundsSince(chain, feed, facts.latest, targets[0]!, 16, ctx.signal);
            const pending = targets.filter((t) => !rounds.some((r) => BigInt(r.observedAt) >= t));
            if (!pending.length) continue; // a round past every threshold is on the feed: the execute chore applies it
            // named from the ticket on, so the signer reads the pool (a Pons pool's marks proven as they close) in time
            hotPools.push({ origin: pool.origin, pool: pool.pool, due: pending.map(Number) });
            const t = pending[0]!;
            if (nowS < t) continue; // the round's last mark is not over before the chain's clock reaches it
            if (d.role === "standby" && nowS < t + STANDBY_DELAY_S) continue; // the primary's turn first
            wants.push({ feed, account: pool.pool, kind: "pool", origin: pool.origin, threshold: t, tickets: barriers.filter((b) => BigInt(poolTargetOf(b)) <= t).length });
            continue;
          }
          let account: string;
          try {
            account = accountOfSource(facts.source);
          } catch {
            notes.push(`${short(feed)}: its source is not a Solana account`);
            continue;
          }
          const earliest = barriers.map(thresholdOf).reduce((a, b) => (b < a ? b : a));
          const waits = stockWaits(await roundsSince(chain, feed, facts.latest, earliest, 16, ctx.signal), barriers.map((barrier) => ({ barrier })));
          if (!waits.length) continue; // a round past every threshold is on the feed: the execute chore applies it
          const t = waits[0]!;
          if (nowS < t) continue; // no observation can reach the threshold before the chain's clock does
          const kind = SOL_CHAINLINK_FEEDS.some((f) => f.feed === account) ? "feed" : "stock";
          // sampled often from the threshold on, on both boxes: the standby's watchdog compares the primary's round with
          // its own sample at the same blockId, so its sampler takes the token while the primary signs, not only once
          // the round is overdue (E4 fix round 5)
          open.push({ account, kind });
          if (d.role === "standby" && nowS < t + STANDBY_DELAY_S) continue; // the primary's turn first
          wants.push({ feed, account, kind, threshold: t, tickets: barriers.filter((b) => thresholdOf(b) <= t).length });
        }
        // listings' asks (asks.ts): one listing round for a pool feed a listing asked about, within the asks' budget
        wants.push(...(await askWants(ctx, chain, asks, nowS, wants, askCap)));
        // the tokens and feeds with open thresholds and the pools with open tickets, to the signer: on a change, and again
        // each minute while any
        const mints = [...new Set(open.filter((w) => w.kind === "stock").map((w) => w.account))].sort();
        const feeds = [...new Set(open.filter((w) => w.kind === "feed").map((w) => w.account))].sort();
        const pools = hotPools.sort((a, b) => (a.pool < b.pool ? -1 : a.pool > b.pool ? 1 : 0));
        const hotNow = `${mints.join(",")}|${feeds.join(",")}|${pools.map((p) => `${p.origin}:${p.pool}:${(p.due ?? []).join(".")}`).join(",")}`;
        if (hotNow !== hotSent || ((mints.length || feeds.length || pools.length) && ctx.now() - hotAt > 60_000)) {
          await d.signer.hot(mints, feeds, ctx.signal, pools).then(
            () => {
              hotSent = hotNow;
              hotAt = ctx.now();
            },
            () => {},
          );
        }
        let posted = 0;
        let refused = 0;
        const subs: Promise<SendOutcome>[] = [];
        // the longest-unasked feed first: feeds a round did not reach go first in the next
        const order = [...wants].sort((a, b) => (askedAt.get(a.feed) ?? 0) - (askedAt.get(b.feed) ?? 0));
        for (const want of order) {
          if (ctx.signal.aborted) {
            if (!want.forAsk) noteStall(ctx, stalls, want, { unanswered: "this round of the relay ended before it asked for this feed", cause: "not-asked" });
            continue;
          }
          askedAt.set(want.feed, ctx.now());
          let r: SignResponse;
          try {
            const ask = AbortSignal.any([ctx.signal, AbortSignal.timeout(d.askMs ?? ASK_MS)]);
            r =
              want.kind === "pool"
                ? await d.signer.pool({ kind: "pool", feed: want.feed, poster: d.keeper, origin: want.origin!, pool: want.account, dryRun: ctx.dryRun, ...(want.forAsk ? { listing: true } : {}) }, ask)
                : want.kind === "stock"
                  ? await d.signer.stock({ kind: "stock", feed: want.feed, poster: d.keeper, dryRun: ctx.dryRun }, ask)
                  : await d.signer.feed({ kind: "feed", feed: want.feed, poster: d.keeper, dryRun: ctx.dryRun }, ask);
          } catch (err) {
            notes.push(`${short(want.feed)}: the signer did not answer (${errorMessage(err)})`);
            if (!want.forAsk) noteStall(ctx, stalls, want, { unanswered: `the signer did not answer within the ask's deadline: ${errorMessage(err)}`, cause: "signer" });
            continue;
          }
          refused += r.refused.length;
          if (r.refused.length) notes.push(`${short(want.feed)}: ${r.refused[0]!.why}`);
          // a listing round is no ticket's: it never opens a stall (the Solana line's S11e review 2)
          if (!want.forAsk) noteStall(ctx, stalls, want, r);
          if (!r.round) continue;
          const round = r.round;
          const sigs = (r.signature ?? ZERO_SIG) as Hex;
          const data = encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [BigInt(round.answer), round.observedAt, BigInt(round.ref), round.flags, sigs] });
          // the chain's clock when the round is sent, not the run's start: each ask before it may have taken up to ASK_MS
          const sendS = BigInt(await chain.tipTime(ctx.signal));
          const lastChance = sendS + LAST_CHANCE_S >= BigInt(round.observedAt) + POST_WINDOW;
          const what = want.forAsk ? "listing" : want.kind === "pool" ? "pool" : want.kind === "stock" ? "stock" : "copied";
          const sub: Submission = await ctx.submit({
            label: `post a ${what} round to ${short(want.feed)} observed at ${round.observedAt} (${want.forAsk ? "for a listing's ask" : `${want.tickets} market${want.tickets === 1 ? "" : "s"} waiting`})`,
            to: want.feed,
            data,
            gas: POST_GAS_LIMIT,
            ...(lastChance ? { mustLand: true, lift: true, tipWei: d.lastChanceTipWei } : {}),
          });
          subs.push(
            want.forAsk
              ? sub.done.then((out) => {
                  // an ask is served once its round is sent: the feed then holds a round fresh enough to list on
                  if (out.status === "sent") {
                    noteAskServed(ctx.kv, want.feed, ctx.now());
                    dropListingAsks(ctx.kv, [want.feed]);
                  }
                  return out;
                })
              : sub.done,
          );
          posted++;
        }
        await Promise.all(subs);
        for (const [k, at] of askedAt) if (ctx.now() - at > 60 * 60_000) askedAt.delete(k);
        return {
          note: [`${posted} rounds posted`, wants.length ? `${wants.length} feeds waited` : "", refused ? `${refused} refused` : "", ...notes.slice(0, 3)].filter(Boolean).join("; "),
          ...(posted ? { nextInMs: 2_000 } : {}),
        };
      },
    },
    ...(d.hypeUsd ? [hypeChore(d, d.hypeUsd, stalls)] : []),
  ];
}

/** The HYPE/USD chore: a round asked of the signer every HYPE_ASK_MS, posted when the signer signs one (it is due). */
function hypeChore(d: RelayDeps, hypeUsd: (ctx: ChoreContext) => Promise<Address | null>, stalls: Map<string, Stall>): Chore {
  return {
    name: "relay-hype",
    lane: RELAY_LANE,
    sends: true,
    everyMs: HYPE_ASK_MS,
    timeoutMs: 30_000,
    async run(ctx: ChoreContext) {
      if (!d.signer) return { note: "no signer socket configured" };
      const feed = await hypeUsd(ctx);
      if (!feed) return { note: "no HYPE/USD feed deployed" };
      const want: Want = { feed, account: "Hyperliquid's HYPE mid", kind: "hype", threshold: 0n, tickets: 0 };
      let r: SignResponse;
      try {
        r = await d.signer.hype({ kind: "hype", feed, poster: d.keeper, dryRun: ctx.dryRun }, AbortSignal.any([ctx.signal, AbortSignal.timeout(d.askMs ?? ASK_MS)]));
      } catch (err) {
        noteStall(ctx, stalls, want, { unanswered: `the signer did not answer within the ask's deadline: ${errorMessage(err)}`, cause: "signer" });
        return { note: `the signer did not answer (${errorMessage(err)})` };
      }
      noteStall(ctx, stalls, want, r);
      if (!r.round) return { note: r.refused[0]?.why ?? "nothing signed" };
      const round = r.round;
      const nowS = BigInt(await d.chain(ctx).tipTime(ctx.signal));
      const data = encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [BigInt(round.answer), round.observedAt, BigInt(round.ref), round.flags, (r.signature ?? ZERO_SIG) as Hex] });
      const lastChance = nowS + LAST_CHANCE_S >= BigInt(round.observedAt) + POST_WINDOW;
      const sub = await ctx.submit({
        label: `post a HYPE/USD round to ${short(feed)} observed at ${round.observedAt} (answer ${round.answer})`,
        to: feed,
        data,
        gas: POST_GAS_LIMIT,
        ...(lastChance ? { mustLand: true, lift: true, tipWei: d.lastChanceTipWei } : {}),
      });
      const out = await sub.done;
      if (out.status === "sent" || out.status === "dry-run") return { note: `a HYPE/USD round ${out.status === "sent" ? "posted" : "planned (dry run)"} (answer ${round.answer}, observed at ${round.observedAt})` };
      // another box's round may have landed first (the standby's, after its delay): the next ask reads the feed again
      return { note: `the HYPE/USD round observed at ${round.observedAt} did not post: ${out.reason}` };
    },
  };
}

/**
 * The listing rounds the open asks buy (the Solana line's signer lane `wantAsks`, by feed): one served within ASK_RING_MS
 * waits; one on a feed a ticket's round is asked for this run needs none; an ask whose feed holds a round fresh enough to
 * list on is served (dropped); past the hour's ASK_POSTS_PER_HOUR the rest are held back, paged once an hour. An ask whose
 * round is sent is dropped with it.
 */
async function askWants(ctx: ChoreContext, chain: RelayChain, asks: readonly { feed: string; origin: "solana" | "robinhood"; pool: string }[], nowS: bigint, wants: readonly Want[], cap: { paged: number }): Promise<Want[]> {
  const out: Want[] = [];
  const served: string[] = [];
  const now = ctx.now();
  let left = askPostsLeft(ctx.kv, now);
  let heldBack = 0;
  let reads = 0;
  for (const a of asks) {
    // a feed served within ASK_RING_MS waits (its ask expires after ASK_FOR_MS), unread; at most ASK_READS_PER_RUN feeds
    // are read a run, the oldest asks first
    const last = askServedAt(ctx.kv, a.feed);
    if (last !== null && now - last < ASK_RING_MS) continue;
    if (wants.some((w) => w.feed.toLowerCase() === a.feed.toLowerCase())) continue;
    if (reads++ >= ASK_READS_PER_RUN) break;
    let latest: Awaited<ReturnType<RelayChain["feed"]>>["latest"];
    try {
      latest = (await chain.feed(a.feed as Address, ctx.signal)).latest;
    } catch {
      continue; // the feed does not read (not deployed yet, or the node): asked again next run, until the ask expires
    }
    if (latest && BigInt(latest.observedAt) + LISTING_FRESH_S > nowS) {
      served.push(a.feed);
      continue;
    }
    if (left <= 0) {
      heldBack++;
      continue;
    }
    left--;
    out.push({ feed: a.feed as Address, account: a.pool, kind: "pool", origin: a.origin, threshold: 0n, tickets: 0, forAsk: true });
  }
  dropListingAsks(ctx.kv, served);
  if (heldBack && now - cap.paged >= 60 * 60_000) {
    cap.paged = now;
    ctx.alerts.warn({
      headline: `listing asks reached their cap of ${ASK_POSTS_PER_HOUR} rounds an hour`,
      what: `${heldBack} ask${heldBack === 1 ? "" : "s"} for a listing round ${heldBack === 1 ? "waits" : "wait"} for the next hour's budget. Each pool feed gets at most one round for asks every ${ASK_RING_MS / 60_000} minutes.`,
      users: "A lister on a quiet memecoin pool waits longer for a round to list on, or lists once a ticket's round posts there.",
      todo: "No action needed unless it repeats: many asks from few listers suggest asks being used to make the keeper post rounds.",
    });
  }
  return out;
}

/** The stall a removed signer key keeps: one for the box, since it refuses every feed alike (cause `removed`). */
const REMOVED = "@removed";

/**
 * A feed's answer: a round signed (or nothing waiting) ends a stall; a refusal for a reason that does not come by itself,
 * or no answer at all (`unanswered`), starts or keeps one, and one older than STALL_MS pages ops, at most hourly per feed.
 * A signer whose key the SignerSet no longer holds (cause `removed`: no round is posted for it, since each would
 * revert) keeps one stall for the box and pages it once an hour, whichever feeds it was asked for.
 */
function noteStall(ctx: ChoreContext, stalls: Map<string, Stall>, want: Want, r: SignResponse | { unanswered: string; cause: string }): void {
  let stuck: { why: string; cause: string };
  if ("unanswered" in r) stuck = { why: r.unanswered, cause: r.cause };
  else {
    if (r.round || r.refused.some((x) => x.cause === "wait")) {
      stalls.delete(want.feed);
      // a round signed: the key is an active signer again
      if (r.round) stalls.delete(REMOVED);
      return;
    }
    const refused = r.refused.find((x) => !WAITS.has(x.cause ?? "rule"));
    if (!refused) return;
    stuck = { why: refused.why, cause: refused.cause ?? "rule" };
  }
  const key = stuck.cause === "removed" ? REMOVED : want.feed;
  const held = stalls.get(key) ?? { since: ctx.now(), why: "", cause: "", paged: Number.NEGATIVE_INFINITY };
  held.why = stuck.why;
  held.cause = stuck.cause;
  stalls.set(key, held);
  if (ctx.now() - held.since < STALL_MS || ctx.now() - held.paged < 60 * 60_000) return;
  held.paged = ctx.now();
  if (key === REMOVED) {
    ctx.alerts.error({
      headline: `this box's price signer has signed nothing for ${Math.round((ctx.now() - held.since) / 60_000)} minutes: its key is not an active signer`,
      what: `${held.why}. The relay posts nothing for it (each post would revert on chain); the last feed it was asked for is ${want.feed}.`,
      users: "Tickets fill on the other box's signer's rounds (threshold 1). With no active signer left, no round posts until the timelock adds one: markets freeze by silence after 7 days, and every exit keeps working.",
      todo: "Find why it was removed (the watchdog's fire alert names the round; else the guardian's removal). Once the key is sound, put it back through the timelock (docs/runbooks/elysium.md, section 6: safe.ts op schedule --to signerSet with addSigner), or run a new key on this box and schedule that one.",
    });
    return;
  }
  ctx.alerts.error({
    headline: `the signer has refused every round of a relayed feed for ${Math.round((ctx.now() - held.since) / 60_000)} minutes`,
    what:
      want.kind === "hype"
        ? `The HYPE/USD display feed ${want.feed} (from ${want.account}): the last thing that stopped it was ${held.cause}: ${held.why}.`
        : `Feed ${want.feed} (${want.kind === "stock" ? `token ${want.account}` : want.kind === "pool" ? `${want.origin === "robinhood" ? "Pons" : "Pump.fun"} pool ${want.account}` : `Chainlink feed ${want.account}`}), ${want.tickets} market${want.tickets === 1 ? "" : "s"} waiting: the last thing that stopped it was ${held.cause}: ${held.why}.`,
    users:
      want.kind === "hype"
        ? "No market reads it, so no ticket waits. The site's USD figures go stale, and GET /api/price answers null once its last round is 2 hours old."
        : "Tickets on its markets wait for their round; they fill once one posts. With no round for 7 days the markets freeze, and holders exit at the frozen value.",
    todo:
      want.kind === "hype"
        ? "Check that the box reaches Hyperliquid's info API (api.hyperliquid.xyz, allMids) and the signer's log. A 2% refusal means CoinGecko and Hyperliquid disagree: compare both before anything else."
        : held.cause === "adjust"
        ? "The issuer is changing balances on the token's mint, and the signer holds its rounds until that has been quiet for about 10 minutes. Look at the mint's recent mints and burns and the issuer's notices. If it is not a corporate action, use the guardian's pause from the Ledger while it is looked into."
        : held.cause === "unseen"
        ? "The token's supply rose by more than its issuer's tracked authorities minted, so this box's signer will not sign across it (docs/elysium-issuer-actions.md). Look at the mint's recent MintTo transactions and who signed them, and at the issuer's notices (a new mint authority, a corporate action). Once it is understood, add the mint to the refusing signer's list of mints read by the mint walk in the Mac's .env (ELYSIUM_SIGNER_MINT_WALK_MINTS for the keeper box's signer, ELYSIUM_SIGNER_API_MINT_WALK_MINTS for the API box's, ELYSIUM_STAGING_SIGNER_MINT_WALK_MINTS or ELYSIUM_STAGING_KEEPER_BOX_SIGNER_MINT_WALK_MINTS on staging) and run deploy.sh env and deploy for it: the mint's own history then judges the issuance by the same rules. A busy token listed there goes back to the per-trade walk, which SPCX outran at 10 calls a second: take it out again once its readings no longer cross the issuance. Use the guardian's pause from the Ledger meanwhile if it looks like an attack."
        : held.cause === "clock"
          ? "The Solana tip, Elysium's tip and the box's clock disagree: check the box's time sync and both chains' RPC endpoints."
          : "Check the signer's log and its RPC endpoints: a block time, the issuer's mint or the market list that does not read is asked again each round. A rule refusal names what the signer will not sign.",
  });
}

/** The relay's chain reads over the box's routing: the markets' needsWork() and the feeds (signer/chain.ts). */
export function liveRelayChain(o: { rpc: BoundRpc; chain: Chain; signal?: AbortSignal; multicall3?: Address }): RelayChain {
  const client = createPublicClient({
    chain: o.chain,
    transport: custom({ request: ({ method, params }: { method: string; params?: unknown }) => o.rpc.call(method, Array.isArray(params) ? params : params === undefined ? [] : [params], o.signal ? { signal: o.signal } : {}) }, { retryCount: 0 }),
  });
  const reads = liveElysiumReads({ rpc: o.rpc, chain: o.chain, markets: null });
  const mc = o.multicall3 ? { multicall3: o.multicall3 } : {};
  return {
    feed: reads.feed,
    round: reads.round,
    tipTime: reads.tipTime,
    work: (markets) => readWork(client, markets, mc),
  };
}
