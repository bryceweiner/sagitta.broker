// The price signer (plan, "Off-chain changes": services/box): the only process that loads the signer key. It recomputes
// every round it is asked for from its own Jupiter samples (stock tokens) or its own reads of the Chainlink feed accounts
// (the 13 feeds), refuses what a window, the relay's rules or the clock gate would refuse, signs the EIP-712 Post a
// RelayedFeed takes (docs/decisions.md, "Prices") with its secp256k1 key, and keeps an audit log of everything it signed.
// The Solana line's signer/service.ts, its stock path re-expressed against Elysium's state: a relayed feed and the
// markets that read it, where Solana had a ring and the markets holding it. Its pool path, follower and listing asks came
// back with memecoins (M3, `pool`: Pump.fun and Pons coins, signer/pool.ts); the grid path stays unported.
//
// A socket client is not trusted to choose what is signed (S9b review): a request names the feed and the poster, and the
// signer reads the rest from the chains (signer/chain.ts). Every round must be observed after the feed's newest, not
// ahead of Elysium's clock, and land within 60 s of its observation (RelayedFeed's post window, less MARGIN_S for the
// post to land). Rounds apply in order on every market, so a round matures every ticket whose threshold it reaches: a
// ticket committed at time c fills at the first round observed after c + FEED_LAG (FeedMath.maturityTime) that carries
// no CLOSURE.
//
// - A stock round is the first sample of the token past the feed's newest round whose block time (the Jupiter blockId's,
//   Solana's ledger) is at or past the earliest threshold the feed's markets wait for (`stockWaits`); on a feed no
//   market reads, or when a listing asks, a listing round, signed only while the feed holds no round fresh enough to list
//   on: the newest sample that can post, or, while a rule cannot read the issuer's data at it yet (its blockId not yet
//   final where the multiplier history or the split rule needs it), the newest earlier one it can. Its answer is
//   floor(price × 1e18) of the literal Jupiter wrote, observedAt its blockId's block time and ref the blockId. CLOSURE goes on an Ondo token's reading whose sample comes more than RH's MAX_SILENCE (82,800 s, in slots at
//   the cluster's measured slot time) after the token's previous Jupiter observation, measured on the signer's own sample
//   history (kept across restarts). STEP goes on a reading that crosses a corporate action the signer can see in the
//   issuer's data (signer/actions.ts), measured from its one anchor (`stockAnchors`): the feed's round before it, which
//   every market applies it from, since rounds apply in order (the Solana line's multi-anchor rule is not needed). A
//   sample whose blockId has no block (a fork's) is never signed: the next one stands in. One whose blockId Solana has
//   not confirmed yet is waited for by a ticket's round and passed over by a listing (E4 fix round 5). A stock ask whose
//   reading walks the mint's history here (`walksFrom`: Backpack, or an anchor this signer did not log) keeps the mint
//   walked between asks from its anchor less the lookback, and so does each Backpack round signed, for the reading
//   after it (signer/actions.ts's walker; `walkTargets` names the rest from the markets' feeds; staging fix, 2026-11-30).
// - A copied Chainlink round is the newest round of the feed account this signer observed, once tickets wait for one at
//   or past their threshold (docs/decisions.md, "Flags"): copied only when its answer differs from the feed's last posted
//   one (the Solana line's Held rule, applied off chain); STEP only when the signer observed every round between the last
//   posted one and it and none moved the price (the Solana line's step rule covers a round's own move only); never
//   CLOSURE (every crypto feed is Crypto class); observedAt the round's timestamp and ref its round id.
// - A memecoin pool round (docs/params-elysium.md, "Memecoins"; `pool`) is the geometric mean of the pool's price at T − 10,
//   T − 5 and T, T on the 5 s grid (sdk poolReading): for the earliest round the feed's tickets wait for, T =
//   poolTargetOf(commit), the first grid time at or past it that is observed after the feed's newest round and has
//   MARGIN_S of its window left (a later one stands in only once it has not); on a feed no market reads, one not yet in
//   the Registry included, or for a listing's ask, a listing round at the newest grid time whose marks are final, while
//   the feed holds no round fresh enough to list on. Each mark is the pool's price after the last final origin-chain
//   transaction at or before it: a Pump.fun coin's from the PumpSwap vaults' finalized history (signer/pumpswap.ts), a
//   Pons coin's its slot0 proven from a Robinhood Chain block pair at least 2 s below the head (signer/pons.ts). observedAt
//   is T, ref mark T's origin slot or block, flags 0. A round no market reads is signed only after the listing rules
//   (signer/pool.ts listingRefusal, and the feed is the SignerSet's for the pool and its canonical description: config's
//   poolFeedIdentity), the Solana line's "first reading only for a canonical pool". A pool's one feed, ever: a feed the
//   Registry does not name for its pool, when it names one, is refused. Each round and its marks go in their own audit
//   log (pool_signed and pool_marks, beside `signed`), keyed by T, since a quiet pool's marks can share a ref.
// - A HYPE/USD round (docs/decisions.md, "HYPE/USD"; no market reads the feed) is the newest Hyperliquid HYPE mid this
//   signer sampled that can still post (signer/hyperliquid.ts), once the cadence says one is due (sdk hypeRoundDue: the
//   feed's first round, a move of 0.5% from its last answer, or an hour after its last observation), refused while
//   CoinGecko, when it answers, is more than 2% away; the standby signs one only once it has been due for
//   STANDBY_DELAY_S. Its answer is floor(mid × 1e8), observedAt the fetch time, ref the fetch time in ms, flags 0.
// A round signed before is signed again exactly as logged (one ref, one signed value, flags included). The audit log's
// insert is synced to disk before the signature leaves (S11d review 3). Nothing is signed for a SignerSet that does not
// read bound to the deployment's Registry, nor while this key is not one of its active signers (cause `removed`: the
// sentinel or the guardian removed it, and every round it signed would revert, each post paying its gas), read again
// at most every ACTIVE_CHECK_MS.

import type { Database } from "bun:sqlite";
import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { FEED_CLASS, poolFeedIdentity } from "@sagitta/config/feed-identity";
import { poolOfWord, poolSource, poolWordOf } from "@sagitta/config/origins";
import { type IssuerKey, SLOTS, SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS, type SolChainlinkFeed } from "@sagitta/config/solana";
import { accountOfSource, answerTickWad, ceilGrid, FEED_LAG, feedId, HYPE_USD, hypeRoundDue, MAX_ANSWER, MAX_SILENCE, POOL_DECIMALS, POOL_GRID_S, POST_WINDOW, postDigest, poolReading, poolTargetOf, priceAnswer, READING_FLAGS, STOCK_DECIMALS } from "@sagitta/sdk";
import type { Address, Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { errorMessage } from "../log";
import { RpcError, UpstreamsFailed } from "../rpc/errors";
import { AdjustmentUnderWay, corporateAction, HISTORY_LOOKBACK, IssuerNotFinal, IssuerNotRead, issuerKeyOf, loggedMultiplier, MultiplierUnknown, NoBlock, SlotNotConfirmed, UnseenIssuance, type Anchor, type CorporateAction, type IssuerReader } from "./actions";
import { Refusal, roundsSince, type ElysiumReads, type FeedFacts, type FeedRound, type MarketWait } from "./chain";
import type { FeedSampler } from "./chainlink";
import { ClockRefusal, type ClockGate, type Tips } from "./clock";
import { crossCheckProblem, type HypeSample, type HypeSampler } from "./hyperliquid";
import type { Sample, StockSampler } from "./jupiter";
import { listingRefusal, type MarksRead, PONS_FOLLOW, ponsMarks, type PoolSources, poolReadFailure, pumpMarks, type PumpFollower, PUMP_HOLD_MS } from "./pool";
import { ponsCanonical, type PonsMarkProof } from "./pons";
import type { AuditEntry, FeedRequest, HypeRequest, ObservedResponse, PonsMarkJson, PoolAuditEntry, PoolRequest, RefusedJson, SampleJson, SampleResponse, SignResponse, StockRequest } from "./protocol";

export { Refusal };

/** Seconds of a round's 60 s post window the signer keeps for the post to land: a round with less left is stale. */
export const MARGIN_S = 10n;
/** A listing round is signed only while the feed's newest round is older than this: a seed fresh enough to list on. */
export const LISTING_FRESH_S = 600n;
/**
 * A copied feed's price holds for a listing while the newest round of its Chainlink feed, from a read this recent (the
 * sampler reads every tracked feed at least every 30 s), carries the feed's last answer: the feed's round then lists as
 * it is, since a held price is never copied.
 */
export const HELD_READ_S = 60;
/**
 * The standby signs a Backpack reading only once its blockId has been finalized this many slots (as on the Solana line),
 * so the primary walks the mint and signs it first.
 */
export const STANDBY_HOLD_SLOTS = 60n;
/** RH's MAX_SILENCE (82,800 s) in slots at the cluster's measured slot time: an Ondo reading after a longer gap carries CLOSURE. */
export const CLOSURE_GAP_SLOTS = BigInt(Math.ceil((Number(MAX_SILENCE) * 1000) / SLOTS.measuredMs));
/** A sample's box time is after its block's time: samples taken more than this before a threshold are not looked at. */
export const SAMPLE_SLACK_MS = 10_000;
/**
 * How many earlier samples a listing round falls back to while a rule cannot read the issuer's data at the one tried
 * (IssuerNotFinal): each try's ceiling lies below the sample before it, so a few cover every rule that needs finality.
 */
export const LISTING_FINAL_TRIES = 4;
/** Round ids between the last copied round and the newest that the skip check walks before it gives up (cannot tell). */
export const SKIP_WALK_MAX = 4_096n;
/** The standby signs a HYPE/USD round only once one has been due this long (the primary's turn first), as the relay waits. */
export const HYPE_STANDBY_S = 15;
/** A HYPE mid older than this is no sample of now: past it, a due round's refusal says the source did not read (cause `rpc`). */
export const HYPE_STALE_S = 45;
/**
 * How long a read that this key is an active signer of the SignerSet holds before it is read again: a key the sentinel
 * removes signs at most this long after (a round it signs before the removal lands may still revert).
 */
export const ACTIVE_CHECK_MS = 5_000;

/** The first observation time that matures a ticket committed at `barrier`: FeedMath.maturityTime's obs − FEED_LAG > barrier. */
export const thresholdOf = (barrier: number): bigint => BigInt(barrier) + FEED_LAG + 1n;

/**
 * The thresholds a feed's markets wait for (each market's barrier: its first ticket not yet due, or a Sunset market's
 * retire barrier) as the first observation time that matures it, given the feed's rounds observed at or after the
 * earliest of them (`rounds`, signer/chain.ts roundsSince): a threshold is pending while no round at or past it carries
 * no CLOSURE (a closure round matures nothing new; the reading after it does). Sorted, each once; empty when none waits.
 */
export function stockWaits(rounds: readonly Pick<FeedRound, "observedAt" | "flags">[], markets: readonly Pick<MarketWait, "barrier">[]): bigint[] {
  const out = new Set<bigint>();
  for (const m of markets) {
    if (!m.barrier) continue;
    const t = thresholdOf(m.barrier);
    if (rounds.some((r) => BigInt(r.observedAt) >= t && (r.flags & READING_FLAGS.CLOSURE) === 0)) continue;
    out.add(t);
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * A stock reading's anchors (signer/actions.ts): the feed's round before it, its blockId and tick. Rounds apply in order
 * on every market, so every market applies the reading as one move from that round.
 */
export function stockAnchors(latest: Pick<FeedRound, "ref" | "answer"> | null, decimals: number): Anchor[] {
  if (!latest) return [];
  const tick = answerTickWad(latest.answer, decimals);
  return tick === null ? [] : [{ slot: latest.ref, tickWad: tick }];
}

/**
 * Whether a stock reading measured from `anchor` walks the mint's history on this box (signer/actions.ts): on Backpack
 * always (the split rule), and on any issuer when this signer logged no multiplier with the anchor's round (the
 * multiplier rule reads the history then: the standby's anchors are the primary's rounds). The walker keeps such a mint
 * walked down to the anchor less HISTORY_LOOKBACK between asks, so the reading walks only the newest slots.
 */
export function walksFrom(issuer: IssuerKey, anchor: Pick<Anchor, "multiplier">): boolean {
  return issuer === "backpack" || anchor.multiplier === undefined;
}

/** Every cause an error carries (viem wraps the transport's own errors). */
function causes(err: unknown): unknown[] {
  const out: unknown[] = [];
  for (let e: unknown = err; e && out.length < 8; e = (e as { cause?: unknown }).cause) out.push(e);
  return out;
}

/** Whether an error is a read that failed (ask again), not a fault of the signer's own. */
export function readFailure(err: unknown): boolean {
  return causes(err).some(
    (e) =>
      e instanceof IssuerNotRead ||
      poolReadFailure(e) ||
      e instanceof UpstreamsFailed ||
      (e instanceof RpcError && !/revert/i.test(e.message)) ||
      (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError" || /malformed answer|did not read/.test(e.message))),
  );
}

const sampleJson = (s: Pick<Sample, "blockId" | "tickWad" | "price" | "hash"> | null): SampleJson | null =>
  s ? { blockId: s.blockId.toString(), tickWad: s.tickWad.toString(), price: s.price, answer: priceAnswer(s.price)?.toString() ?? null, hash: s.hash } : null;

/** What the signer signed, in SQLite beside it ($STATE_DIRECTORY/signer.sqlite): one row per (feed, ref). */
export class AuditLog {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS signed (
      feed TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, observed INTEGER NOT NULL, answer TEXT NOT NULL, flags INTEGER NOT NULL,
      signer TEXT NOT NULL, poster TEXT NOT NULL, at INTEGER NOT NULL, inputs TEXT NOT NULL,
      PRIMARY KEY (feed, ref)
    ) STRICT`);
  }

  get(feed: string, ref: string): AuditEntry | null {
    const r = this.#db.query<Row, [string, string]>("SELECT * FROM signed WHERE feed = ? AND ref = ?").get(feed.toLowerCase(), ref);
    return r ? entryOf(r) : null;
  }

  /**
   * Logs a signed round, synced to disk before it returns (the signature leaves after it): signer.sqlite runs WAL with
   * NORMAL sync, whose last commits a power cut can roll back, so this insert alone runs at FULL (S11d review 3: the
   * watchdog fires on a STEP round this box's key signed that the log lacks).
   */
  put(e: AuditEntry): void {
    const level = this.#db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous ?? 1;
    this.#db.exec("PRAGMA synchronous = FULL");
    try {
      this.#db
        .query("INSERT OR IGNORE INTO signed (feed, kind, ref, observed, answer, flags, signer, poster, at, inputs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(e.feed.toLowerCase(), e.kind, e.ref, e.observedAt, e.answer, e.flags, e.signer, e.poster, e.at, e.inputs);
    } finally {
      this.#db.exec(`PRAGMA synchronous = ${Math.max(0, Math.min(3, Math.trunc(level)))}`);
    }
  }

  recent(feed: string, limit = 64): AuditEntry[] {
    return this.#db.query<Row, [string, number]>("SELECT * FROM signed WHERE feed = ? ORDER BY observed DESC LIMIT ?").all(feed.toLowerCase(), limit).map(entryOf);
  }
}

type Row = { feed: string; kind: AuditEntry["kind"]; ref: string; observed: number; answer: string; flags: number; signer: string; poster: string; at: number; inputs: string };
const entryOf = (r: Row): AuditEntry => ({ feed: r.feed, kind: r.kind, ref: r.ref, observedAt: r.observed, answer: r.answer, flags: r.flags, signer: r.signer, poster: r.poster, at: r.at, inputs: r.inputs });

/**
 * What the signer signed for memecoin pool feeds, and each round's marks (the marks' audit log), in SQLite beside `signed`
 * ($STATE_DIRECTORY/signer.sqlite): one row per (feed, observedAt) in pool_signed and one per mark in pool_marks. Keyed by
 * the round's time, never its ref: a quiet pool's marks T and T + 5 can share the slot or block they read.
 */
export class PoolAudit {
  readonly #db: Database;
  /** When the log was last pruned (ms of the entry that pruned it): at most hourly. */
  #prunedAt = 0;

  constructor(db: Database) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS pool_signed (
      feed TEXT NOT NULL, observed INTEGER NOT NULL, origin TEXT NOT NULL, pool TEXT NOT NULL, ref TEXT NOT NULL, answer TEXT NOT NULL,
      mean TEXT NOT NULL, flags INTEGER NOT NULL, signer TEXT NOT NULL, poster TEXT NOT NULL, at INTEGER NOT NULL, listing INTEGER NOT NULL,
      coin TEXT, PRIMARY KEY (feed, observed)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS pool_marks (
      feed TEXT NOT NULL, observed INTEGER NOT NULL, k INTEGER NOT NULL, m INTEGER NOT NULL, tick TEXT NOT NULL, ref TEXT NOT NULL, inputs TEXT NOT NULL,
      PRIMARY KEY (feed, observed, k)
    ) STRICT`);
  }

  get(feed: string, observedAt: number): PoolAuditEntry | null {
    const r = this.#db.query<PoolRow, [string, number]>("SELECT * FROM pool_signed WHERE feed = ? AND observed = ?").get(feed.toLowerCase(), observedAt);
    return r ? this.#entry(r) : null;
  }

  recent(feed: string, limit = 64): PoolAuditEntry[] {
    return this.#db.query<PoolRow, [string, number]>("SELECT * FROM pool_signed WHERE feed = ? ORDER BY observed DESC LIMIT ?").all(feed.toLowerCase(), limit).map((r) => this.#entry(r));
  }

  #entry(r: PoolRow): PoolAuditEntry {
    const marks = this.#db
      .query<{ m: number; tick: string; ref: string; inputs: string }, [string, number]>("SELECT m, tick, ref, inputs FROM pool_marks WHERE feed = ? AND observed = ? ORDER BY k")
      .all(r.feed, r.observed)
      .map((x) => ({ m: x.m, tickWad: x.tick, ref: x.ref, inputs: x.inputs }));
    return { feed: r.feed, origin: r.origin as PoolAuditEntry["origin"], pool: r.pool, observedAt: r.observed, ref: r.ref, answer: r.answer, meanTickWad: r.mean, flags: r.flags, signer: r.signer, poster: r.poster, at: r.at, listing: r.listing === 1, coin: r.coin, marks };
  }

  /** Logs a signed pool round and its marks in one transaction, synced to disk before it returns (as AuditLog.put). */
  put(e: PoolAuditEntry): void {
    const level = this.#db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous ?? 1;
    this.#db.exec("PRAGMA synchronous = FULL");
    try {
      this.#db.transaction(() => {
        const feed = e.feed.toLowerCase();
        const added = this.#db
          .query("INSERT OR IGNORE INTO pool_signed (feed, observed, origin, pool, ref, answer, mean, flags, signer, poster, at, listing, coin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(feed, e.observedAt, e.origin, e.pool, e.ref, e.answer, e.meanTickWad, e.flags, e.signer, e.poster, e.at, e.listing ? 1 : 0, e.coin);
        if (added.changes === 0) return;
        const mark = this.#db.query("INSERT OR IGNORE INTO pool_marks (feed, observed, k, m, tick, ref, inputs) VALUES (?, ?, ?, ?, ?, ?, ?)");
        e.marks.forEach((x, k) => mark.run(feed, e.observedAt, k, x.m, x.tickWad, x.ref, x.inputs));
        // rounds past POOL_AUDIT_KEEP_S go, at most hourly: the watchdog reads a round within minutes of its post
        if (e.at - this.#prunedAt >= 3_600_000) {
          this.#prunedAt = e.at;
          const before = e.observedAt - POOL_AUDIT_KEEP_S;
          this.#db.query("DELETE FROM pool_marks WHERE observed < ?").run(before);
          this.#db.query("DELETE FROM pool_signed WHERE observed < ?").run(before);
        }
      })();
    } finally {
      this.#db.exec(`PRAGMA synchronous = ${Math.max(0, Math.min(3, Math.trunc(level)))}`);
    }
  }
}

type PoolRow = { feed: string; observed: number; origin: string; pool: string; ref: string; answer: string; mean: string; flags: number; signer: string; poster: string; at: number; listing: number; coin: string | null };

/** A Pons mark's proof as JSON (protocol.ts PonsMarkJson). */
export const ponsMarkJson = (p: PonsMarkProof): PonsMarkJson => ({
  m: p.m,
  poolId: p.poolId,
  block: { number: p.block.number.toString(), hash: p.block.hash, timestamp: p.block.timestamp },
  next: { number: p.next.number.toString(), hash: p.next.hash, timestamp: p.next.timestamp },
  headerB: p.headerB,
  headerNext: p.headerNext,
  stateRoot: p.stateRoot,
  storageRoot: p.storageRoot,
  accountProof: p.accountProof,
  slot0Proof: p.slot0Proof,
  sqrtPriceX96: p.sqrtPriceX96.toString(),
  tick: p.tick,
});

/** A Pons mark's proof back from JSON. */
export const ponsMarkOf = (j: PonsMarkJson): PonsMarkProof => ({
  m: j.m,
  poolId: j.poolId as Hex,
  block: { number: BigInt(j.block.number), hash: j.block.hash as Hex, timestamp: j.block.timestamp },
  next: { number: BigInt(j.next.number), hash: j.next.hash as Hex, timestamp: j.next.timestamp },
  headerB: j.headerB as Hex,
  headerNext: j.headerNext as Hex,
  stateRoot: j.stateRoot as Hex,
  storageRoot: j.storageRoot as Hex,
  accountProof: j.accountProof as Hex[],
  slot0Proof: j.slot0Proof as Hex[],
  sqrtPriceX96: BigInt(j.sqrtPriceX96),
  tick: j.tick,
});

/** How long the pool rounds' audit log keeps a round and its marks: 3 days. */
export const POOL_AUDIT_KEEP_S = 3 * 86_400;

/** How long a pool feed's passing listing verdict serves before it is read again (a listing ask repeats while it waits). */
export const LISTING_VERDICT_MS = 60_000;

export interface SignerOptions {
  /** The signer key (a systemd credential), as a viem account: it signs digests. */
  readonly key: PrivateKeyAccount;
  /** Elysium's chain id: the domain the rounds are signed for. */
  readonly chainId: number;
  /** The deployment's SignerSet: every feed this signer signs for is one it owns. */
  readonly signerSet: Address;
  /**
   * The deployment's Registry (every factory version's markets register there): nothing is signed until the SignerSet
   * reads bound to it. Unset: not checked (tests).
   */
  readonly registry?: Address;
  /** The HYPE/USD feed's source: Hyperliquid's mids and the CoinGecko cross-check (signer/hyperliquid.ts), or none. */
  readonly hype?: { readonly sampler: HypeSampler; readonly crossCheck: { usd(signal?: AbortSignal): Promise<string | null> } } | null;
  readonly reads: ElysiumReads;
  readonly sampler: StockSampler;
  readonly feeds: FeedSampler;
  readonly audit: AuditLog;
  /** The posters this signer signs for (the keepers'); null: any (tests and a local node only; main.ts refuses it). */
  readonly posters: readonly string[] | null;
  readonly role: "primary" | "standby";
  /** A stock mint's issuer data, its finalized supply history and Solana's block times (STEP, and a sample's time). */
  readonly issuer: IssuerReader;
  /**
   * The issuer read beside the signing reader (ELYSIUM_SIGNER_ISSUER_READ=shadow, docs/elysium-issuer-actions.md): each
   * stock reading's verdict is computed again by `reader` after the request is answered, and `report` gets both. It never
   * changes what is signed.
   */
  readonly shadow?: { readonly reader: IssuerReader; readonly report: (r: ShadowReport) => void } | null;
  readonly clock: ClockGate;
  /** Solana's finalized slot, for a Backpack reading's finality before its mint's history is walked. */
  readonly finalized?: (signal?: AbortSignal) => Promise<bigint>;
  /**
   * Memecoin pools (signer/pool.ts): Solana's finalized ledger, Robinhood Chain and the Pons marks' prover, with the pool
   * rounds' audit log; and the Pump.fun follower (the primary's). Unset: no pool round is signed.
   */
  readonly pools?: { readonly sources: PoolSources; readonly audit: PoolAudit; readonly follower?: PumpFollower | null } | null;
  readonly now?: () => number;
}

/**
 * A stock reading's verdict over the corporate-action rules: no action, an action (STEP), a refusal the rules make
 * (AdjustmentUnderWay, MultiplierUnknown, UnseenIssuance: the error's name and message), or none yet because the issuer's
 * data did not read (a walk short of its floor, a slot not final, a range the issuer read cannot vouch for).
 */
export type Verdict =
  | { readonly kind: "none" }
  | { readonly kind: "step"; readonly action: CorporateAction }
  | { readonly kind: "refused"; readonly name: string; readonly why: string; readonly detail: string }
  | { readonly kind: "unread"; readonly why: string };

/**
 * The shadow's comparison of one stock reading: the signing reader's verdict and the shadow reader's. `same` is null
 * when either has none yet (not compared), else whether they agree on what is signed (no action, or the same action's
 * rule and anchor, or the same refusal with the same detail: an adjustment's burst, an unseen issuance's interval);
 * `evidence` whether an action's logged evidence matches too. `skipped`: the shadow was still computing this mint's
 * reading before, so this one was not computed again (counted, never compared).
 */
export interface ShadowReport {
  readonly mint: string;
  readonly ref: string;
  readonly signed: Verdict;
  readonly shadow: Verdict;
  readonly same: boolean | null;
  readonly evidence: boolean | null;
  readonly skipped?: boolean;
}

/** How long the shadow's verdict may take before it is reported as not read. */
export const SHADOW_MS = 60_000;

/** A verdict from what corporateAction answered or threw. */
export function verdictOf(r: { action: CorporateAction | null } | { err: unknown }): Verdict {
  if ("action" in r) return r.action ? { kind: "step", action: r.action } : { kind: "none" };
  const e = r.err;
  // a refusal's detail is what both ways must agree on: an adjustment's burst (where it runs and what it moved), an
  // unseen issuance's interval, a multiplier left unknown's message
  if (e instanceof AdjustmentUnderWay) return { kind: "refused", name: e.name, why: e.message, detail: `${e.burst.first}-${e.burst.last}:${e.burst.after - e.burst.before}` };
  if (e instanceof UnseenIssuance) return { kind: "refused", name: e.name, why: e.message, detail: `${e.lo}-${e.hi}` };
  if (e instanceof MultiplierUnknown) return { kind: "refused", name: e.name, why: e.message, detail: e.message };
  return { kind: "unread", why: errorMessage(e) };
}

/** Two verdicts compared as the shadow reports them. */
export function compareVerdicts(mint: string, ref: string, signed: Verdict, shadow: Verdict): ShadowReport {
  if (signed.kind === "unread" || shadow.kind === "unread") return { mint, ref, signed, shadow, same: null, evidence: null };
  let same = signed.kind === shadow.kind;
  let evidence: boolean | null = null;
  if (same && signed.kind === "step" && shadow.kind === "step") {
    same = signed.action.kind === shadow.action.kind && signed.action.anchor === shadow.action.anchor;
    evidence = signed.action.evidence === shadow.action.evidence;
  } else if (same && signed.kind === "refused" && shadow.kind === "refused") same = signed.name === shadow.name && signed.detail === shadow.detail;
  return { mint, ref, signed, shadow, same, evidence };
}

type RoundToSign = { answer: bigint; observedAt: bigint; ref: bigint; flags: number };

export class SignerService {
  readonly #o: SignerOptions;
  readonly #now: () => number;
  /** The SignerSet read bound to the deployment's Registry (checked once, on the first request that reads it). */
  #bound = false;
  /** The HYPE/USD feed the SignerSet predicts for config's source, decimals and description (read once). */
  #hypeFeed: Address | null = null;
  /** When this key last read as an active signer of the SignerSet (ms), or null: read again after ACTIVE_CHECK_MS. */
  #activeAt: number | null = null;
  /** The mints whose shadow verdict is being computed (one at a time a mint: a busy ask rate never piles them up). */
  readonly #shadowing = new Set<string>();

  constructor(o: SignerOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  get address(): Address {
    return this.#o.key.address;
  }

  get role(): "primary" | "standby" {
    return this.#o.role;
  }

  get chainId(): number {
    return this.#o.chainId;
  }

  /** The clock gate's last reading (for /v1/health). */
  get tips(): Tips | null {
    return this.#o.clock.last;
  }

  /** The Pons rounds' gate's last reading (for /v1/health). */
  get rhTips(): { robinhood: number; elysium: number } | null {
    const t = this.#o.clock.lastRobinhood;
    return t ? { robinhood: t.robinhood, elysium: t.elysium } : null;
  }

  /** The memecoin pools followed now (for /v1/health), or null when this signer reads none. */
  get poolsFollowed(): { solana: number; robinhood: number } | null {
    const p = this.#o.pools;
    return p ? { solana: p.follower?.pools.length ?? 0, robinhood: p.sources.pons?.pools.length ?? 0 } : null;
  }

  #checkPoster(poster: string): void {
    if (this.#o.posters && !this.#o.posters.some((p) => p.toLowerCase() === poster.toLowerCase())) throw new Refusal(`${poster} is not a poster this signer signs for`);
  }

  #refuse(req: StockRequest | FeedRequest | HypeRequest | PoolRequest, refused: RefusedJson[]): SignResponse {
    return { signer: this.address, feed: req.feed, chainId: this.#o.chainId, poster: req.poster, round: null, digest: null, signature: null, refused };
  }

  /** Runs a request: a read that fails, the clock gate and the rules' refusals come back as refusals, never a fault. */
  async #guard(req: StockRequest | FeedRequest | HypeRequest | PoolRequest, run: () => Promise<SignResponse>): Promise<SignResponse> {
    try {
      await this.#checkBound(req.feed as Address);
      await this.#checkActive();
      return await run();
    } catch (err) {
      if (err instanceof Refusal) return this.#refuse(req, [{ why: err.why, cause: err.category }]);
      if (err instanceof ClockRefusal) return this.#refuse(req, [{ why: err.message, cause: err.category }]);
      if (readFailure(err)) return this.#refuse(req, [{ why: `the chain did not read: ${errorMessage(err)}`, cause: "rpc" }]);
      throw err;
    }
  }

  /**
   * The SignerSet must read bound to the deployment's Registry before anything is signed: the markets the signer finds
   * (the Registry's) and the feeds it signs for (the SignerSet's) are then one deployment's. Checked until it holds once.
   */
  async #checkBound(feed: Address, signal?: AbortSignal): Promise<void> {
    const want = this.#o.registry;
    const reads = this.#o.reads.signerSet;
    if (this.#bound || !want || !reads) return;
    let bound: Address;
    try {
      bound = await reads.registry(this.#o.signerSet, signal);
    } catch (err) {
      if (readFailure(err)) throw err;
      throw new Refusal(`the signer set ${this.#o.signerSet} does not read as one (asked for ${feed}): ${errorMessage(err).split("\n")[0]}`);
    }
    if (bound.toLowerCase() !== want.toLowerCase()) throw new Refusal(`the signer set is bound to the Registry ${bound}, not the deployment's ${want}: no round is signed for it`);
    this.#bound = true;
  }

  /**
   * This key must be an active signer of the SignerSet: once the sentinel or the guardian removes it, every round it
   * signs reverts on chain (SignerSet.verify), and the relay would pay each post's gas for nothing until the timelock
   * adds it back (72 h). A removed key refuses every request (cause `removed`), so the other box's signer posts alone.
   * A read that held stays good for ACTIVE_CHECK_MS; a read that fails is a refusal like any other (cause `rpc`).
   */
  async #checkActive(signal?: AbortSignal): Promise<void> {
    const reads = this.#o.reads.signerSet;
    if (!reads) return;
    const now = this.#now();
    if (this.#activeAt !== null && now - this.#activeAt < ACTIVE_CHECK_MS) return;
    let active: boolean;
    try {
      active = await reads.isSigner(this.#o.signerSet, this.address, signal);
    } catch (err) {
      if (readFailure(err)) throw err;
      throw new Refusal(`the signer set ${this.#o.signerSet} does not answer isSigner(${this.address}): ${errorMessage(err).split("\n")[0]}`);
    }
    if (!active) {
      this.#activeAt = null;
      throw new Refusal(`this signer's key ${this.address} is not an active signer of the signer set ${this.#o.signerSet} (the sentinel or the guardian removed it): it signs nothing until the timelock adds it back`, "removed");
    }
    this.#activeAt = now;
  }

  /** The feed's facts, owned by the deployment's signer set; anything that does not read as a relayed feed is refused. */
  async #facts(feed: Address, signal?: AbortSignal): Promise<{ facts: FeedFacts; account: string }> {
    let facts: FeedFacts;
    try {
      facts = await this.#o.reads.feed(feed, signal);
    } catch (err) {
      if (err instanceof Refusal || readFailure(err)) throw err;
      throw new Refusal(`${feed} does not read as a relayed feed: ${errorMessage(err).split("\n")[0]}`);
    }
    if (facts.owner.toLowerCase() !== this.#o.signerSet.toLowerCase()) throw new Refusal(`the feed's owner is ${facts.owner}, not the signer set this signer signs for`);
    let account: string;
    try {
      account = accountOfSource(facts.source);
    } catch {
      throw new Refusal("the feed's source is not a Solana account");
    }
    return { facts, account };
  }

  /** The thresholds the feed's markets wait for now, or (a listing) none. Refuses a listing on a fresh feed. */
  async #floor(req: StockRequest | FeedRequest, latest: FeedRound | null, nowS: bigint, signal?: AbortSignal): Promise<{ floor: bigint; waits: bigint[] }> {
    const markets = await this.#o.reads.markets(req.feed as Address, signal);
    if (markets.length && req.listing !== true) {
      const barriers = markets.filter((m) => m.barrier).map((m) => thresholdOf(m.barrier));
      if (!barriers.length) throw new Refusal("no ticket on this feed waits for a round (rounds post on demand only)", "wait");
      const earliest = barriers.reduce((a, b) => (b < a ? b : a));
      const waits = stockWaits(await roundsSince(this.#o.reads, req.feed as Address, latest, earliest, 16, signal), markets);
      if (!waits.length) throw new Refusal("the feed already holds a round past every threshold waiting on it", "wait");
      return { floor: waits[0]!, waits };
    }
    if (latest && BigInt(latest.observedAt) + LISTING_FRESH_S > nowS) throw new Refusal(`the feed holds a round fresh enough to list on (observed at ${latest.observedAt})`, "wait");
    return { floor: 0n, waits: [] };
  }

  async stock(req: StockRequest, signal?: AbortSignal): Promise<SignResponse> {
    this.#checkPoster(req.poster);
    return this.#guard(req, async () => {
      const tips = await this.#o.clock.check(signal);
      const { facts, account: mint } = await this.#facts(req.feed as Address, signal);
      if (facts.source.toLowerCase() === HYPE_USD.source.toLowerCase()) throw new Refusal("the feed is the HYPE/USD feed: its rounds come from Hyperliquid's mid (`hype`)");
      if (SOL_CHAINLINK_FEEDS.some((f) => f.feed === mint)) throw new Refusal("the feed relays a Chainlink feed: its rounds are copied (`feed`), not sampled");
      const issuerKey = await this.#issuerOf(mint, signal);
      if (!issuerKey) throw new Refusal(`the feed relays ${mint}, which no stock issuer controls`);
      if (facts.decimals !== STOCK_DECIMALS) throw new Refusal(`a stock feed carries ${STOCK_DECIMALS} decimals, not ${facts.decimals}`);
      const latest = facts.latest;
      const nowS = BigInt(Math.floor(this.#now() / 1000));
      const { floor: wanted } = await this.#floor(req, latest, nowS, signal);
      this.#o.sampler.hot([mint]);
      // past the feed's newest round, and with enough of its window left to land
      const postable = nowS + MARGIN_S - POST_WINDOW;
      let floor = wanted;
      if (latest && BigInt(latest.observedAt) + 1n > floor) floor = BigInt(latest.observedAt) + 1n;
      const stale = wanted > 0n && floor < postable;
      if (floor < postable) floor = postable;
      const listing = wanted === 0n;
      // a corporate action the issuer's data shows between the anchor and a reading sets STEP (the evidence and the
      // multiplier in force at the reading are logged before `prev=`, which the CLOSURE audit reads last); the anchor
      // carries the multiplier this signer logged with its round, if it did; a Backpack reading waits for its blockId to
      // be finalized (the standby's STANDBY_HOLD_SLOTS longer) and for an issuer adjustment under way around it to end
      const anchors = this.#anchors(req.feed, latest, facts.decimals);
      // the mint's history this reading walks is kept walked from now on, between asks (signer/actions.ts's walker), so
      // the next ask after a refusal for a walk under way, or after a quiet spell, walks only what came since
      const anchor = anchors[0];
      if (anchor && walksFrom(issuerKey, anchor)) void this.#o.issuer.want?.(mint, anchor.slot - HISTORY_LOOKBACK);
      // Solana's finalized slot, read once for every sample this request weighs
      let finalized: bigint | undefined;
      let finalRead = false;
      // a ticket's round is the first sample at or past its threshold (both signers sign that one); a listing's, the
      // newest that can post, and while a rule cannot read the issuer's data at it yet (IssuerNotFinal: the multiplier
      // history of an anchor this signer did not log, or a Backpack reading, need its blockId finalized, the standby's
      // hold more), the newest earlier one it can: a listing needs no particular sample, only one that can still post,
      // and on a token that keeps trading the newest is always too fresh for the rules that need finality
      let ceiling: bigint | null = null;
      let notFinal: RefusedJson | null = null;
      for (let tries = 0; ; tries++) {
        const pick = await this.#pick(mint, floor, latest?.ref ?? null, BigInt(tips.elysium), listing, ceiling, signal);
        if ("refused" in pick) {
          if (notFinal) return this.#refuse(req, [{ ...notFinal, why: `${notFinal.why}; no earlier sample that can still post reads there yet` }]);
          const why = stale && pick.none ? `every sample at or past the threshold has too little of its ${POST_WINDOW} s window left; waiting for a newer one` : pick.refused;
          return this.#refuse(req, [{ why, cause: "window", ...(pick.ref ? { ref: pick.ref } : {}) }]);
        }
        const { s, time } = pick;
        const answer = priceAnswer(s.price)!;
        const prior = this.#o.audit.get(req.feed, s.blockId.toString());
        if (prior) {
          if (prior.answer !== answer.toString() || BigInt(prior.observedAt) !== time) return this.#refuse(req, [{ why: "signed before with another price or time", cause: "signed", ref: s.blockId.toString() }]);
          // signed before: signed again exactly as logged (one ref, one signed value, flags included)
          return this.#sign(req, "stock", { answer, observedAt: time, ref: s.blockId, flags: prior.flags }, prior.inputs, false);
        }
        const prev = this.#o.sampler.previous(mint, s);
        const seen: { multiplier?: number } = {};
        let step: CorporateAction | null;
        const reading = { slot: s.blockId, tickWad: s.tickWad };
        const hold = this.#o.role === "standby" ? STANDBY_HOLD_SLOTS : 0n;
        try {
          if (!finalRead) {
            finalized = this.#o.finalized ? await this.#o.finalized(signal) : undefined;
            finalRead = true;
          }
          step = await corporateAction(this.#o.issuer, mint, reading, anchors, { ...(signal ? { signal } : {}), ...(finalized !== undefined ? { finalized } : {}), signing: true, seen, hold });
        } catch (err) {
          if (err instanceof IssuerNotFinal) {
            const refused: RefusedJson = { why: err.message, cause: "window", ref: s.blockId.toString() };
            // each try's ceiling is below the sample before it, so the walk ends within the window's samples
            if (listing && err.readable !== undefined && err.readable < s.blockId && tries < LISTING_FINAL_TRIES) {
              notFinal ??= refused;
              ceiling = err.readable;
              continue;
            }
            return this.#refuse(req, [notFinal ?? refused]);
          }
          // a verdict the rules reached: the shadow computes its own beside it
          if (err instanceof AdjustmentUnderWay || err instanceof MultiplierUnknown || err instanceof UnseenIssuance) this.#shadowOf(mint, reading, anchors, finalized, hold, verdictOf({ err }));
          if (err instanceof AdjustmentUnderWay) return this.#refuse(req, [{ why: err.message, cause: "adjust", ref: s.blockId.toString() }]);
          if (err instanceof MultiplierUnknown) return this.#refuse(req, [{ why: err.message, cause: "rule", ref: s.blockId.toString() }]);
          // issuance no tracked authority signed (the issuer read's supply check): refused until it is looked into, which
          // the relay pages once the refusals have lasted STALL_MS (fail closed); no round posts meanwhile, so the anchor
          // stays and every next reading crosses the same gap until the mint is listed for the mint walk
          if (err instanceof UnseenIssuance) {
            return this.#refuse(req, [
              {
                why: `${err.message}. Once the issuance is understood, list ${mint} in this signer's ELYSIUM_SIGNER_MINT_WALK_MINTS (deploy.sh env), so the mint walk reads it and the same rules judge it; a busy token listed there goes back to the per-trade walk, which SPCX outran at 10 calls a second, so take it out again once its readings no longer cross the issuance`,
                cause: "unseen",
                ref: s.blockId.toString(),
              },
            ]);
          }
          throw err;
        }
        const flags = (closureOf(mint, s.blockId, prev) ? READING_FLAGS.CLOSURE : 0) | (step ? READING_FLAGS.STEP : 0);
        const mult = seen.multiplier !== undefined ? `:mult=${seen.multiplier}` : "";
        const signed = await this.#sign(req, "stock", { answer, observedAt: time, ref: s.blockId, flags }, `jupiter:${s.hash}:${s.price}${step ? `:step=${step.kind}(${step.evidence})` : ""}${mult}:prev=${prev ?? "none"}`);
        // the shadow's verdict once the round is signed (never before: nothing it does reaches what is signed)
        this.#shadowOf(mint, reading, anchors, finalized, hold, verdictOf({ action: step }));
        // once posted, this round anchors the next reading, whose split rule walks a Backpack mint's history from it less
        // the lookback: kept walked from now on (a listing round's first ticket then walks only what came since)
        if (!req.dryRun && issuerKey === "backpack") void this.#o.issuer.want?.(mint, s.blockId - HISTORY_LOOKBACK);
        return signed;
      }
    });
  }

  /**
   * The shadow's verdict on a stock reading the signing reader reached `signed` on: computed by the shadow reader after
   * the request has been answered (its own signal and deadline, never the request's), one at a time a mint, and
   * reported with both. Nothing it does reaches what is signed.
   */
  #shadowOf(mint: string, reading: Anchor, anchors: readonly Anchor[], finalized: bigint | undefined, hold: bigint, signed: Verdict): void {
    const sh = this.#o.shadow;
    if (!sh) return;
    if (this.#shadowing.has(mint)) {
      // still computing this mint's reading before: counted as skipped, never compared
      try {
        sh.report({ mint, ref: reading.slot.toString(), signed, shadow: { kind: "unread", why: "the shadow was still computing this mint's reading before" }, same: null, evidence: null, skipped: true });
      } catch {
        // a report that fails changes nothing
      }
      return;
    }
    this.#shadowing.add(mint);
    void (async () => {
      let shadow: Verdict;
      try {
        const action = await corporateAction(sh.reader, mint, reading, anchors, { signal: AbortSignal.timeout(SHADOW_MS), ...(finalized !== undefined ? { finalized } : {}), signing: true, seen: {}, hold });
        shadow = verdictOf({ action });
      } catch (err) {
        shadow = verdictOf({ err });
      }
      try {
        sh.report(compareVerdicts(mint, reading.slot.toString(), signed, shadow));
      } catch {
        // a report that fails changes nothing
      }
    })().finally(() => this.#shadowing.delete(mint));
  }

  /** A stock reading's anchors (`stockAnchors`), each with the multiplier this signer logged with its round, if it did. */
  #anchors(feed: string, latest: FeedRound | null, decimals: number): Anchor[] {
    return stockAnchors(latest, decimals).map((a) => {
      const m = loggedMultiplier(this.#o.audit.get(feed, a.slot.toString())?.inputs ?? "");
      return m === null ? a : { ...a, multiplier: m };
    });
  }

  /** A stock mint's issuer: config's snapshot, else its authorities as the mint reads (actions.ts issuerKeyOf), else null. */
  async #issuerOf(mint: string, signal?: AbortSignal): Promise<IssuerKey | null> {
    return SOL_STOCK_TOKENS.find((t) => t.mint === mint)?.issuer ?? issuerKeyOf(mint, await this.#o.issuer.state(mint, signal));
  }

  /**
   * The stock mints the walker keeps on this box (signer/actions.ts), from every feed a market not yet frozen reads
   * (ElysiumReads.marketFeeds: a feed whose markets are all frozen needs no round again): each feed's mint
   * with the floor its next reading walks the history from (its newest round less HISTORY_LOOKBACK) when that reading
   * walks it here (`walksFrom`: Backpack, or a round this signer did not log, as on the standby), else in `unwant` (walked
   * no more between asks: the primary's own round anchors an xStock's or an Ondo token's next reading). A feed with no
   * round yet waits for its listing round, which registers its mint when signed; a feed that does not read is left as
   * it was (`unread`), and so is any feed not a stock feed of this signer set. `track` names every stock feed's mint,
   * with a round or not, for the issuer read to track from now (owner, 2026-12-01: its supply read and its authorities
   * walked before any listing round, so a new listing's first readings need the mint walk as little as possible).
   */
  async walkTargets(signal?: AbortSignal): Promise<{ want: { mint: string; floor: bigint }[]; unwant: string[]; track: string[]; unread: number }> {
    const want: { mint: string; floor: bigint }[] = [];
    const unwant: string[] = [];
    const track: string[] = [];
    let unread = 0;
    for (const feed of (await this.#o.reads.marketFeeds?.(signal)) ?? []) {
      try {
        const { facts, account: mint } = await this.#facts(feed, signal);
        if (facts.source.toLowerCase() === HYPE_USD.source.toLowerCase() || SOL_CHAINLINK_FEEDS.some((f) => f.feed === mint) || facts.decimals !== STOCK_DECIMALS) continue;
        const issuerKey = await this.#issuerOf(mint, signal);
        if (!issuerKey) continue;
        track.push(mint);
        const anchor = this.#anchors(feed, facts.latest, facts.decimals)[0];
        if (!anchor) continue;
        if (walksFrom(issuerKey, anchor)) want.push({ mint, floor: anchor.slot - HISTORY_LOOKBACK });
        else unwant.push(mint);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (!(err instanceof Refusal) || err.category === "rpc") unread++;
      }
    }
    return { want, unwant, track, unread };
  }

  /**
   * The first sample of `mint` past the feed's newest round (`after`, its blockId) whose block time is at or past `floor`,
   * with that time; not ahead of Elysium's clock (`tip`). With `newest` (a listing round), the newest such sample not
   * ahead of the clock instead, and with `ceiling` the newest at or below that blockId. A sample whose blockId has no
   * block is passed over (the next one stands in); one whose price gives no answer is never signed. A sample whose
   * blockId Solana has not confirmed yet (SlotNotConfirmed: whether it has a block is not known) is passed over by a
   * listing, which takes an earlier one, and waited for by a ticket's round, whose sample must be the first at or past
   * its threshold. `none`: no sample reached the floor at all.
   */
  async #pick(mint: string, floor: bigint, after: bigint | null, tip: bigint, newest: boolean, ceiling: bigint | null, signal?: AbortSignal): Promise<{ s: Sample; time: bigint } | { refused: string; none: boolean; ref?: string }> {
    const fromMs = Number(floor) * 1000 - SAMPLE_SLACK_MS;
    const list = this.#o.sampler.history(mint).filter((s) => (after === null || s.blockId > after) && s.at >= fromMs && (ceiling === null || s.blockId <= ceiling));
    if (newest) list.reverse();
    const forked: bigint[] = [];
    let ahead: { blockId: bigint; time: bigint } | null = null;
    let unconfirmed: bigint | null = null;
    for (const s of list) {
      let time: bigint;
      try {
        time = BigInt(await this.#o.issuer.blockTime(s.blockId, { exact: true, ...(signal ? { signal } : {}) }));
      } catch (err) {
        if (err instanceof SlotNotConfirmed) {
          if (!newest) return { refused: `blockId ${s.blockId} is not confirmed on Solana yet, so the first sample at or past the threshold is not known: asked again in a moment`, none: false, ref: s.blockId.toString() };
          unconfirmed ??= s.blockId;
          continue;
        }
        if (!(err instanceof NoBlock)) throw err;
        forked.push(s.blockId);
        continue;
      }
      if (time < floor) {
        if (newest) break; // older still, from here on
        continue;
      }
      if (time > tip && newest) {
        ahead = { blockId: s.blockId, time };
        continue;
      }
      if (time > tip) return { refused: `the first sample at or past the threshold (blockId ${s.blockId}, at ${time}) is ahead of Elysium's clock (${tip}): asked again in a moment`, none: false, ref: s.blockId.toString() };
      const answer = priceAnswer(s.price);
      if (answer === null || answer > MAX_ANSWER) return { refused: `the sample's price ${s.price} gives no answer a round can hold`, none: false, ref: s.blockId.toString() };
      return { s, time };
    }
    if (ahead) return { refused: `every sample at or past the floor (the newest at blockId ${ahead.blockId}, at ${ahead.time}) is ahead of Elysium's clock (${tip}): asked again in a moment`, none: false, ref: ahead.blockId.toString() };
    if (unconfirmed !== null) return { refused: `no sample at or past the floor that Solana has confirmed yet (the newest at blockId ${unconfirmed}): asked again in a moment`, none: false, ref: unconfirmed.toString() };
    return { refused: forked.length ? `no block at blockId ${forked.join(", ")} (a fork's), and no later sample at or past the threshold yet` : "no Jupiter sample at or past the threshold yet", none: forked.length === 0 };
  }

  async feed(req: FeedRequest, signal?: AbortSignal): Promise<SignResponse> {
    this.#checkPoster(req.poster);
    return this.#guard(req, async () => {
      const tips = await this.#o.clock.check(signal);
      const { facts, account } = await this.#facts(req.feed as Address, signal);
      if (facts.source.toLowerCase() === HYPE_USD.source.toLowerCase()) throw new Refusal("the feed is the HYPE/USD feed: its rounds come from Hyperliquid's mid (`hype`)");
      const source: SolChainlinkFeed | undefined = SOL_CHAINLINK_FEEDS.find((f) => f.feed === account);
      if (!source) throw new Refusal(`the feed relays ${account}, not one of the Chainlink feeds this signer copies`);
      if (facts.decimals !== source.decimals) throw new Refusal(`the feed carries ${facts.decimals} decimals, ${source.name} ${source.decimals}`);
      const latest = facts.latest;
      const nowS = BigInt(Math.floor(this.#now() / 1000));
      const { floor } = await this.#floor(req, latest, nowS, signal);
      this.#o.feeds.hot([account]);
      const r = this.#o.feeds.newest(account);
      const refuse = (why: string, cause: RefusedJson["cause"] = "window") => this.#refuse(req, [{ why, cause, ...(r ? { ref: r.round.toString() } : {}) }]);
      if (!r) return refuse(`no round of ${source.name} observed yet`);
      if (r.decimals !== facts.decimals) return refuse(`${source.name} reports ${r.decimals} decimals, the feed carries ${facts.decimals}`, "rule");
      // a listing on a held price: the Chainlink feed's live round (read within HELD_READ_S) carries the feed's last
      // answer, so the feed's round is as current as any copy, and a held price is never copied: the market lists on the
      // feed's round as it is (`wait`, as for a round fresh enough to list on)
      const seenAt = this.#o.feeds.seenAt(account);
      if (req.listing === true && latest && r.round >= latest.ref && r.answer === latest.answer && seenAt !== null && this.#now() - seenAt <= HELD_READ_S * 1000) {
        return refuse(`the price holds: ${source.name}'s live round (${r.round}, read ${Math.max(0, Math.floor((this.#now() - seenAt) / 1000))} s ago) carries the feed's last answer, so the market lists on the feed's round as it is`, "wait");
      }
      if (latest && r.round <= latest.ref) return refuse(`the feed holds the newest round of ${source.name} this signer observed (${r.round}): waiting for the next`);
      if (latest && BigInt(r.timestamp) <= BigInt(latest.observedAt)) return refuse(`round ${r.round} is not observed after the feed's newest (${latest.observedAt})`, "rule");
      if (BigInt(r.timestamp) < floor) return refuse(`the newest round observed (${r.round}, at ${r.timestamp}) comes before the threshold (${floor}): waiting for the next`);
      if (BigInt(r.timestamp) + POST_WINDOW < nowS + MARGIN_S) return refuse(`round ${r.round} (at ${r.timestamp}) has too little of its ${POST_WINDOW} s window left: waiting for the next`);
      if (BigInt(r.timestamp) > BigInt(tips.elysium)) return refuse(`round ${r.round} (at ${r.timestamp}) is ahead of Elysium's clock (${tips.elysium}): asked again in a moment`);
      if (r.answer <= 0n || r.answer > MAX_ANSWER) return refuse(`round ${r.round}'s answer ${r.answer} is not one a round can hold`, "rule");
      // the Held rule, off chain: a round that repeats the last posted answer is not copied
      if (latest && r.answer === latest.answer) return refuse(`round ${r.round} repeats the feed's last answer (a held price is not copied): waiting for one that moves`, "wait");
      const prior = this.#o.audit.get(req.feed, r.round.toString());
      if (prior) {
        if (prior.answer !== r.answer.toString() || prior.observedAt !== r.timestamp) return refuse("signed before with another answer or time", "signed");
        return this.#sign(req, "feed", { answer: r.answer, observedAt: BigInt(r.timestamp), ref: r.round, flags: prior.flags }, prior.inputs, false);
      }
      const skipped = latest ? this.#skipped(account, latest, r.round) : null;
      const flags = skipped === false ? READING_FLAGS.STEP : 0;
      const seen = skipped === false ? "all" : skipped === true ? "moved" : latest ? "gap" : "first";
      return this.#sign(req, "feed", { answer: r.answer, observedAt: BigInt(r.timestamp), ref: r.round, flags }, `chainlink:${account}:${r.round}:${r.answer}:${r.timestamp}:from=${latest?.ref ?? "none"}:seen=${seen}`);
    });
  }

  /**
   * The HYPE/USD feed's next round: the newest HYPE mid sampled that can still post (observed after the feed's newest
   * round, not ahead of Elysium's clock, with MARGIN_S of its 60 s window left), once the cadence says a round is due
   * (the standby: due HYPE_STANDBY_S ago too), and while CoinGecko, when it answers, is within 2% of it. The feed must be
   * the one the SignerSet deploys for config's HYPE/USD source, decimals and description.
   */
  async hype(req: HypeRequest, signal?: AbortSignal): Promise<SignResponse> {
    this.#checkPoster(req.poster);
    return this.#guard(req, async () => {
      const hype = this.#o.hype;
      if (!hype) throw new Refusal("this signer samples no HYPE mid (no HYPE/USD source configured)");
      const tips = await this.#o.clock.check(signal);
      const { facts } = await this.#facts(req.feed as Address, signal);
      if (facts.source.toLowerCase() !== HYPE_USD.source.toLowerCase()) throw new Refusal("the feed's source is not the HYPE/USD feed's");
      if (facts.decimals !== HYPE_USD.decimals) throw new Refusal(`the HYPE/USD feed carries ${HYPE_USD.decimals} decimals, not ${facts.decimals}`);
      await this.#checkHypeFeed(req.feed as Address, signal);
      const latest = facts.latest;
      const nowS = Math.floor(this.#now() / 1000);
      const last = latest ? { answer: latest.answer, observedAt: latest.observedAt } : null;
      const can = (s: HypeSample) => (!latest || s.observedAt > latest.observedAt) && s.observedAt <= tips.elysium && BigInt(s.observedAt) + POST_WINDOW >= BigInt(nowS) + MARGIN_S;
      const history = hype.sampler.history();
      let s: HypeSample | null = null;
      for (let i = history.length - 1; i >= 0 && !s; i--) if (can(history[i]!)) s = history[i]!;
      if (!s) {
        const newest = hype.sampler.newest();
        const stale = !newest || nowS - newest.observedAt > HYPE_STALE_S;
        return this.#refuse(req, [
          stale
            ? { why: newest ? `Hyperliquid's HYPE mid has not read since ${newest.observedAt} (${nowS - newest.observedAt} s ago)` : "no HYPE mid sampled from Hyperliquid yet", cause: "rpc" }
            : { why: `no HYPE mid sampled since the feed's newest round can post now (the newest at ${newest.observedAt}; Elysium's clock ${tips.elysium})`, cause: "window" },
        ]);
      }
      const due = hypeRoundDue(last, s);
      if (!due.due) return this.#refuse(req, [{ why: `no HYPE/USD round is due: ${due.why}`, cause: "wait" }]);
      if (this.#o.role === "standby" && last) {
        // the primary's turn first: a round the standby signs was due HYPE_STANDBY_S before this sample too
        const sample = s;
        const earlier = history.some((x) => x.observedAt > last.observedAt && x.observedAt <= sample.observedAt - HYPE_STANDBY_S && hypeRoundDue(last, x).due);
        const beat = sample.observedAt >= last.observedAt + ELYSIUM_HYPE_USD.heartbeatS + HYPE_STANDBY_S;
        if (!earlier && !beat) return this.#refuse(req, [{ why: `a round is due (${due.why}), and the standby waits ${HYPE_STANDBY_S} s for the primary to post it`, cause: "wait" }]);
      }
      const prior = this.#o.audit.get(req.feed, s.fetchedMs.toString());
      if (prior) {
        if (prior.answer !== s.answer.toString() || prior.observedAt !== s.observedAt) return this.#refuse(req, [{ why: "signed before with another answer or time", cause: "signed", ref: s.fetchedMs.toString() }]);
        return this.#sign(req, "hype", { answer: s.answer, observedAt: BigInt(s.observedAt), ref: BigInt(s.fetchedMs), flags: prior.flags }, prior.inputs, false);
      }
      const usd = await hype.crossCheck.usd(signal);
      if (usd !== null) {
        const off = crossCheckProblem(s.mid, usd);
        if (off) return this.#refuse(req, [{ why: off, cause: "rule", ref: s.fetchedMs.toString() }]);
      }
      return this.#sign(req, "hype", { answer: s.answer, observedAt: BigInt(s.observedAt), ref: BigInt(s.fetchedMs), flags: 0 }, `hyperliquid:${s.mid}:${s.fetchedMs}:coingecko=${usd ?? "none"}`);
    });
  }

  /**
   * The pools to follow, as the keeper's relay names them (`/v1/hot`): each pool a ticket's round waits on, with the
   * rounds due on it. A Pump.fun pool goes to the follower (the primary's), a Pons pool to the marks' prover (both
   * signers'); each stays followed a while after it was last named (PUMP_HOLD_MS, PONS_FOLLOW).
   */
  follow(pools: readonly { readonly origin: "solana" | "robinhood"; readonly pool: string; readonly due?: readonly number[] }[]): void {
    const p = this.#o.pools;
    if (!p) return;
    for (const x of pools) {
      const word = poolWordOf(x.origin, x.pool);
      if (!word) continue;
      if (x.origin === "solana") p.follower?.follow(poolOfWord("solana", word)!, x.due ?? [], PUMP_HOLD_MS.named);
      else p.sources.pons?.follow(word, PONS_FOLLOW.holdMs);
    }
  }

  /** A Pons mark's proof this signer holds (or can still take), for the watchdog's check; null when it has none. */
  async ponsMark(id: Hex, m: number, signal?: AbortSignal): Promise<PonsMarkJson | null> {
    const pons = this.#o.pools?.sources.pons;
    if (!pons || m % POOL_GRID_S !== 0) return null;
    try {
      return ponsMarkJson(await pons.mark(id, m, signal));
    } catch {
      return null;
    }
  }

  /** What this signer signed for a pool feed at `observedAt` (one round), or its newest rounds. */
  poolLog(feed: string, observedAt?: number): PoolAuditEntry[] {
    const a = this.#o.pools?.audit;
    if (!a) return [];
    if (observedAt === undefined) return a.recent(feed);
    const e = a.get(feed, observedAt);
    return e ? [e] : [];
  }

  /**
   * A memecoin pool feed's next round (protocol.ts PoolRequest; the header above): the request's origin and pool must give
   * the feed's own source word; the Registry's feed for that pool, when it names one, must be this feed, in the Pool class.
   */
  async pool(req: PoolRequest, signal?: AbortSignal): Promise<SignResponse> {
    this.#checkPoster(req.poster);
    return this.#guard(req, async () => {
      const p = this.#o.pools;
      const reads = this.#o.reads;
      if (!p) throw new Refusal("this signer reads no memecoin pools");
      if (!reads.poolFeedOf || !reads.description || !reads.code) throw new Refusal("this signer's Elysium reads take no pool feed");
      const origin = req.origin;
      const word = poolWordOf(origin, req.pool);
      if (!word) throw new Refusal(`${req.pool} is not a ${origin === "solana" ? "PumpSwap pool account" : "v4 PoolId"}`);
      const pool = poolOfWord(origin, word)!;
      if (origin === "solana" && !p.sources.solana) throw new Refusal("this signer reads no Solana pool history");
      if (origin === "robinhood" && (!p.sources.robinhood || !p.sources.pons)) throw new Refusal("this signer reads no Robinhood Chain (ELYSIUM_RH_RPC_URL)");
      // the clock gate: Robinhood Chain's tip for a Pons round, Solana's for a Pump.fun one
      const elysiumTip = origin === "robinhood" ? (await this.#o.clock.checkRobinhood(signal)).elysium : (await this.#o.clock.check(signal)).elysium;
      const feed = req.feed as Address;
      let facts: FeedFacts;
      try {
        facts = await reads.feed(feed, signal);
      } catch (err) {
        if (err instanceof Refusal || readFailure(err)) throw err;
        throw new Refusal(`${feed} does not read as a relayed feed: ${errorMessage(err).split("\n")[0]}`);
      }
      if (facts.owner.toLowerCase() !== this.#o.signerSet.toLowerCase()) throw new Refusal(`the feed's owner is ${facts.owner}, not the signer set this signer signs for`);
      if (facts.decimals !== POOL_DECIMALS) throw new Refusal(`a pool feed carries ${POOL_DECIMALS} decimals, not ${facts.decimals}`);
      const source = poolSource(origin, word);
      if (facts.source.toLowerCase() !== source) throw new Refusal(`the feed's source is not the ${origin} pool ${pool}'s (${source})`);
      // the pool's one feed, ever (Registry.poolFeedOf), in the Pool class
      const entry = await reads.poolFeedOf(source, signal);
      if (entry && entry.feedId.toLowerCase() !== feedId(feed).toLowerCase()) throw new Refusal(`the Registry's feed for this pool is ${entry.proxy}, not ${feed}: a pool takes one feed, ever`);
      if (entry && entry.feedClass !== FEED_CLASS.Pool) throw new Refusal(`the Registry lists this pool feed in class ${entry.feedClass}, not the Pool class`);
      const latest = facts.latest;
      const nowS = Math.floor(this.#now() / 1000);
      const markets = entry ? await reads.markets(feed, signal) : [];
      // the thresholds the feed's tickets wait for: a ticket at c rides the first grid round past c + POOL_LAG
      const thresholds = [...new Set(markets.filter((m) => m.barrier).map((m) => poolTargetOf(m.barrier)))].sort((a, b) => a - b);
      let pending: number[] = [];
      if (thresholds.length) {
        const rounds = await roundsSince(reads, feed, latest, BigInt(thresholds[0]!), 16, signal);
        pending = thresholds.filter((t) => !rounds.some((r) => r.observedAt >= t));
      }
      // past the feed's newest round, and with MARGIN_S of its window left to land
      const after = latest ? latest.observedAt + 1 : 0;
      const postable = Math.max(0, nowS + Number(MARGIN_S) - Number(POST_WINDOW));
      let T: number;
      let listing: boolean;
      if (pending.length) {
        listing = false;
        T = ceilGrid(Math.max(pending[0]!, after, postable));
      } else if (markets.length && req.listing !== true) {
        throw new Refusal(thresholds.length ? "the feed already holds a round past every threshold waiting on it" : "no ticket on this feed waits for a round (rounds post on demand only)", "wait");
      } else {
        if (latest && BigInt(latest.observedAt) + LISTING_FRESH_S > BigInt(nowS)) throw new Refusal(`the feed holds a round fresh enough to list on (observed at ${latest.observedAt})`, "wait");
        listing = true;
        // follow the pool while the listing asks: its marks are then read (Pons: proven) as they close; a Pons PoolId only
        // once it is a Pons V2 coin's canonical pool, so an ask never sets the prover on an arbitrary pool
        if (origin === "solana") p.follower?.follow(pool, [], PUMP_HOLD_MS.asked);
        else {
          const c = await this.#ponsPool(word, signal);
          if (c) return this.#refuse(req, [{ why: c, cause: "rule" }]);
          p.sources.pons!.follow(word, PONS_FOLLOW.askHoldMs, false);
        }
        const newest = await this.#newestFinal(origin, signal);
        T = Math.floor(Math.min(newest, elysiumTip) / POOL_GRID_S) * POOL_GRID_S;
        if (T < after || T < postable) throw new Refusal(`no round of the pool can post yet: its newest final grid time ${T} is not past the feed's newest round (${latest?.observedAt ?? "none"}) with its window open`, "window");
      }
      if (T > elysiumTip) throw new Refusal(`the round at ${T} is ahead of Elysium's clock (${elysiumTip}): asked again in a moment`, "window");
      if (origin === "robinhood" && !listing) p.sources.pons!.follow(word, PONS_FOLLOW.holdMs);
      let read: MarksRead = origin === "solana" ? await pumpMarks(p.sources.solana!, pool, T, signal) : await ponsMarks(p.sources, word, T, signal);
      // a listing round needs any three marks that can post: while the newest grid time's do not prove yet, an earlier one
      for (let back = 1; listing && "refused" in read && read.cause !== "rule" && back <= 2 && T - POOL_GRID_S >= Math.max(after, postable); back++) {
        T -= POOL_GRID_S;
        read = origin === "solana" ? await pumpMarks(p.sources.solana!, pool, T, signal) : await ponsMarks(p.sources, word, T, signal);
      }
      if ("refused" in read) return this.#refuse(req, [{ why: read.refused, cause: read.cause, ref: String(T) }]);
      const round = poolReading(T, read.marks);
      if ("refused" in round) return this.#refuse(req, [{ why: round.refused, cause: "rule", ref: String(T) }]);
      // a round no market reads takes the listing rules: the feed is the signer set's for the pool and its canonical
      // description, and the pool, the coin and the stem pass (the Solana line's "first reading only for a canonical pool")
      let coin: string | null = null;
      if (!markets.length) {
        const v = await this.#listing(feed, facts, origin, pool, word, T, signal);
        if ("refused" in v) return this.#refuse(req, [{ why: v.refused, cause: v.cause, ref: String(T) }]);
        coin = v.coin;
      }
      const marks = read.marks.map((x, k) => ({ m: x.m, tickWad: x.tickWad!.toString(), ref: x.ref.toString(), inputs: read.inputs[k] ?? "" }));
      const prior = p.audit.get(feed, T);
      if (prior) {
        if (prior.answer !== round.answer.toString() || prior.ref !== round.ref.toString()) return this.#refuse(req, [{ why: `signed before at ${T} as ${prior.answer} (ref ${prior.ref}); the origin now reads ${round.answer} (ref ${round.ref})`, cause: "signed", ref: String(T) }]);
        return this.#signPool(req, round, null);
      }
      return this.#signPool(req, round, { feed, origin, pool, observedAt: T, ref: round.ref.toString(), answer: round.answer.toString(), meanTickWad: round.meanTickWad.toString(), flags: 0, signer: this.address, poster: req.poster, at: this.#now(), listing: !markets.length, coin, marks });
    });
  }

  /** PoolIds the canonical rule passed (kept) or refused (kept LISTING_VERDICT_MS), before an asked pool is followed. */
  readonly #ponsCanonical = new Map<string, { at: number; refused: string | null }>();

  /** Why an asked PoolId is no Pons V2 coin's canonical pool, or null (signer/pons.ts ponsCanonical, its verdict kept). */
  async #ponsPool(id: Hex, signal?: AbortSignal): Promise<string | null> {
    const k = id.toLowerCase();
    const hit = this.#ponsCanonical.get(k);
    if (hit && (hit.refused === null || this.#now() - hit.at < LISTING_VERDICT_MS)) return hit.refused;
    const c = await ponsCanonical(this.#o.pools!.sources.robinhood!, id, signal);
    const refused = "refused" in c ? c.refused : null;
    if (this.#ponsCanonical.size > 1_024) this.#ponsCanonical.clear();
    this.#ponsCanonical.set(k, { at: this.#now(), refused });
    return refused;
  }

  /** The newest grid time whose marks can be final on the origin: Solana's finalized tip's time less one, Robinhood Chain's head's less three. */
  async #newestFinal(origin: "solana" | "robinhood", signal?: AbortSignal): Promise<number> {
    const src = this.#o.pools!.sources;
    if (origin === "solana") return (await src.solana!.finalizedTip(signal)).time - 1;
    const b = await src.robinhood!.call<{ timestamp?: Hex } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
    if (!b?.timestamp) throw new Refusal("Robinhood Chain's newest block did not read", "rpc");
    return Number(BigInt(b.timestamp)) - 3;
  }

  /** Passing listing verdicts by feed and round (LISTING_VERDICT_MS), so a listing ask that waits for its marks reads them once. */
  readonly #verdicts = new Map<string, { at: number; coin: string }>();

  /** The listing rules for a pool feed's round at T: the feed's identity, then signer/pool.ts listingRefusal. */
  async #listing(feed: Address, facts: FeedFacts, origin: "solana" | "robinhood", pool: string, word: Hex, T: number, signal?: AbortSignal): Promise<{ coin: string } | { refused: string; cause: RefusedJson["cause"] }> {
    const reads = this.#o.reads;
    const key = `${feed.toLowerCase()}:${T}`;
    const hit = this.#verdicts.get(key);
    if (hit && this.#now() - hit.at < LISTING_VERDICT_MS) return { coin: hit.coin };
    const description = await reads.description!(feed, signal);
    const code = await reads.code!(feed, signal);
    const predicted = reads.signerSet ? await reads.signerSet.predictFeed(this.#o.signerSet, facts.source, facts.decimals, description, signal) : null;
    const { identity, problems } = poolFeedIdentity(feed, { origin, pool: word }, { code, owner: facts.owner, source: facts.source, decimals: facts.decimals, description, predicted }, { signerSet: this.#o.signerSet });
    if (!identity || problems.length) return { refused: `the feed is not the signer set's for the pool: ${problems.join("; ")}`, cause: "rule" };
    const v = await listingRefusal(this.#o.pools!.sources, origin, pool, description, T, signal);
    if ("refused" in v) return v;
    if (this.#verdicts.size > 1_024) this.#verdicts.clear();
    this.#verdicts.set(key, { at: this.#now(), coin: v.coin });
    return { coin: v.coin };
  }

  /** Signs a pool round (the EIP-712 Post), logging it and its marks first unless `log` is null (signed before, as logged). */
  async #signPool(req: PoolRequest, round: { answer: bigint; observedAt: number; ref: bigint }, log: PoolAuditEntry | null): Promise<SignResponse> {
    const o = this.#o;
    const digest = postDigest({ feed: req.feed as Address, chainId: o.chainId, answer: round.answer, observedAt: round.observedAt, ref: round.ref, flags: 0, poster: req.poster as Address });
    let signature: Hex | null = null;
    if (!req.dryRun) {
      signature = await o.key.sign({ hash: digest });
      if (log) o.pools!.audit.put(log);
    }
    return {
      signer: o.key.address,
      feed: req.feed,
      chainId: o.chainId,
      poster: req.poster,
      round: { answer: round.answer.toString(), observedAt: round.observedAt, ref: round.ref.toString(), flags: 0 },
      digest,
      signature,
      refused: [],
    };
  }

  /** The feed must be the SignerSet's predicted HYPE/USD feed (its address commits to the source, decimals and description). */
  async #checkHypeFeed(feed: Address, signal?: AbortSignal): Promise<void> {
    const reads = this.#o.reads.signerSet;
    if (!reads) return;
    if (!this.#hypeFeed) this.#hypeFeed = await reads.predictFeed(this.#o.signerSet, HYPE_USD.source, HYPE_USD.decimals, HYPE_USD.description, signal);
    if (this.#hypeFeed.toLowerCase() !== feed.toLowerCase()) throw new Refusal(`${feed} is not the signer set's HYPE/USD feed (${this.#hypeFeed})`);
  }

  /** The newest HYPE mid this signer sampled, for /v1/health. */
  get hypeMid(): { mid: string; observedAt: number } | null {
    const s = this.#o.hype?.sampler.newest() ?? null;
    return s ? { mid: s.mid, observedAt: s.observedAt } : null;
  }

  /**
   * Whether a price-moving round of the source was skipped between the feed's newest round (`last`, a copied round: its
   * ref is the round id) and round `to`: true when this signer observed one that moved the price from the last posted
   * answer; false when it observed every round between them and none did; null when it missed one (it cannot tell).
   */
  #skipped(account: string, last: Pick<FeedRound, "ref" | "answer">, to: bigint): boolean | null {
    if (to - last.ref > SKIP_WALK_MAX) return null;
    let missed = false;
    for (let id = last.ref + 1n; id < to; id++) {
      const o = this.#o.feeds.round(account, id);
      if (!o) missed = true;
      else if (o.answer !== last.answer) return true;
    }
    return missed ? null : false;
  }

  /** The signer's own sample of a token at a `blockId` (exactly), and its samples either side: the watchdog's comparison. */
  sample(mint: string, blockId: bigint): SampleResponse {
    const s = this.#o.sampler.at(mint, blockId);
    return { sample: sampleJson(s.sample), before: sampleJson(s.before), after: sampleJson(s.after) };
  }

  /** The signer's own observation of a Chainlink round, exactly (the watchdog's comparison). */
  observed(account: string, round: bigint): ObservedResponse {
    const r = this.#o.feeds.round(account, round);
    return { round: r ? { round: r.round.toString(), answer: r.answer.toString(), timestamp: r.timestamp, decimals: r.decimals } : null };
  }

  async #sign(req: StockRequest | FeedRequest | HypeRequest, kind: AuditEntry["kind"], round: RoundToSign, inputs: string, log = true): Promise<SignResponse> {
    const o = this.#o;
    const digest = postDigest({ feed: req.feed as Address, chainId: o.chainId, answer: round.answer, observedAt: round.observedAt, ref: round.ref, flags: round.flags, poster: req.poster as Address });
    let signature: Hex | null = null;
    if (!req.dryRun) {
      signature = await o.key.sign({ hash: digest });
      if (log) o.audit.put({ feed: req.feed, kind, ref: round.ref.toString(), observedAt: Number(round.observedAt), answer: round.answer.toString(), flags: round.flags, signer: o.key.address, poster: req.poster, at: this.#now(), inputs });
    }
    return {
      signer: o.key.address,
      feed: req.feed,
      chainId: o.chainId,
      poster: req.poster,
      round: { answer: round.answer.toString(), observedAt: Number(round.observedAt), ref: round.ref.toString(), flags: round.flags },
      digest,
      signature,
      refused: [],
    };
  }
}

/**
 * An Ondo token (by config's snapshot, or its mint's `ondo` suffix for one minted since). Ondo's 24/5 tokens close every
 * weekend and holiday; which Ondo tokens trade around the clock is not in config yet, so the gap rule applies to every
 * Ondo token, and a token that keeps trading never shows the gap. xStocks and Backpack never close.
 */
export function isOndo(mint: string): boolean {
  return SOL_STOCK_TOKENS.find((x) => x.mint === mint)?.issuer === "ondo" || mint.endsWith("ondo");
}

/** Whether a stock reading at `blockId` is a closure reading: an Ondo token whose previous observation is over the gap back. */
export function closureOf(mint: string, blockId: bigint, previous: bigint | null): boolean {
  return isOndo(mint) && previous !== null && blockId - previous > CLOSURE_GAP_SLOTS;
}

/**
 * The CLOSURE flag a reading should carry by what the signer logged with it (`jupiter:<hash>:<price>:prev=<blockId>`),
 * for the watchdog: true or false, or null when the log does not record the previous observation.
 */
export function closureExpected(mint: string, target: bigint, inputs: string): boolean | null {
  if (!isOndo(mint)) return false;
  const m = /:prev=(\d+|none)$/.exec(inputs);
  if (!m) return null;
  return closureOf(mint, target, m[1] === "none" ? null : BigInt(m[1]!));
}
