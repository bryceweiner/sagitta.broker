// The v4 prover (design §7.3-7.4, core.md §11.1 chores 3 and 3a): a lane of its own, every PROVER_LOOP_MS (1 s), that
// posts the price proof of every v4 target second within its fetch deadline.
//
// Targets, decided from the chain each round (one multicall at one block: state() and freezeDue() of the v4 markets in
// use, each open target's readingAt and each open second's rootAt), never from the indexer, which is seconds behind. A
// market is in use while a ticket was seen on it in the last HOT_MS (prove-markets reads every market's Committed logs
// every 2 s, one log read whatever the number of markets), while an open target, a sunset or a due freeze needs it;
// IDLE_PER_ROUND other markets are read each round in turn as the backstop, and a Frozen market is never read again:
// - each ticket's commitTime + 1, read from tickets() as the queue's tail grows (on start, every pending ticket from
//   the head);
// - while freezeDue(), every ticket committed by the due moment (commitTime ≤ lastLossAt): posted the same way, first,
//   and a miss pages as a due-freeze miss (a sole poster otherwise picks which price sets the frozen NAV, VF1-2);
// - a retiring market's barrier (retireTime + 1) and every re-latch grid second R + 1 + 120·k while it is in Sunset
//   (a sole withholder otherwise chooses at each step, VF1-3).
// Each target is fetched as soon as its second is over (proof.ts: the block pair from the rolling block-time map, one
// eth_getProof per pool, both trie walks checked locally), well inside the ~10 s the shallow RPCs serve a proof for,
// and posted in its own transaction, never with an execute (the send lane executes): postProof (postWithRoot, or post
// once the second's root is stored) for one pool; for several pools of one second, one Multicall3 aggregate3 of
// postRoot and each pool's post(tau, proof, keeper) with allowFailure, so one bad pool never holds the others. Every
// post names the keeper as its fee beneficiary, goes out through the shared signer (ctx.submit: the next nonce, no wait
// for the receipt) under the lane's own gas budget (PROVER_GAS_CAP per rolling 60 s), and is estimated first: a call
// that would revert is never sent. While the base fee is above the lane's ceiling a post waits for its last chance
// (tau + 60 s, or a due freeze) and then goes out lifted with no ceiling (keeper/lift.ts). Every post of the prover's
// must land (owner, 2026-11-10, "tickets always post"): neither the hour's net-spend cap nor the lane's gas budget holds
// it, so a committer can never count on a price going unproven; only the burn lane's grid seconds are budgeted. Seconds go
// out freeze-due first, then by exposure (the waiting tickets' value weighted by the opposite pot; PROVE_ORDER=time:
// oldest first). On the standby the last chance comes its own delay later, so the two boxes never both lift one post.
//
// The standby (KEEPER_ROLE=standby, on the API box) fetches each target at once too and keeps the proof, but posts it
// only if it is still unposted STANDBY_PROVE_DELAY_MS (4-7 s, jittered) after its second, inside the fetch reach, and
// says so ("standby acted").
//
// Every target the box sees is logged in proof_target (seen, fetched, posted, how it ended) and every ticket in
// proof_ticket: the make-whole check reads them. The alarm is a lane of its own (prove-watch, every 2 s), separate from
// the lanes' generic health (which allows minutes): it reads that log (design §7.4). A target unfetched at tau + 8 s,
// or fetched with no reading at tau + 60 s, is a "Watch:" (the prover keeps trying, inside the 120 s window); one with
// no reading 30 s before its window closes pages, any target whose window closes unproven pages (a miss), as does a
// prover that has not finished a round for 10 s. A target that was alerted on and then proven gets one "Resolved:"
// line. Where the box runs the indexer, a target the indexer lists and the prover never saw pages too. It pings
// Healthchecks `prover` while all is well.

import type { Database } from "bun:sqlite";
import { INFRA, type PoolKey } from "@sagitta/config";
import { encodePost, encodePostRoot, PROOF_WINDOW, type SagittaDeployment, short, tx as build, txContext, type V4Proof } from "@sagitta/sdk";
import { encodeFunctionData, formatEther, parseAbi, toFunctionSelector, type Address, type Hex } from "viem";
import { type AlertText, clock, count, plainError, secs } from "../alerts/format";
import type { Healthchecks } from "../alerts/healthchecks";
import type { AlertNames } from "../alerts/names";
import type { DelayRange } from "../config";
import { errorMessage } from "../log";
import { FeeLift } from "./lift";
import type { Chore, ChoreContext, Submission } from "./loop";
import { recordSpend, SpendCap, type SpendKind, spendWindow } from "./spend";
import type { ChainClock, ProverChain, ReadingAt, Snapshot, V4Config, V4State, V4Ticket } from "./v4chain";

export const PROVER_LANE = "prove";
export const PROVE_FETCH_LANE = "prove-fetch";
export const PROVE_MARKETS_LANE = "prove-markets";
/** A new market's MarketCreated is looked for in at most this many recent blocks (about 106 s at ~9.4 blocks a second). */
export const MARKET_SCAN_BLOCKS = 1_000;
/** Blocks per MarketCreated log read (OrbitFlare's span). */
export const MARKET_SCAN_CHUNK = 150;
export const PROVE_WATCH_LANE = "prove-watch";
/**
 * Idle v4 markets (and ones never read) a prove round reads at most, in turn (one Multicall3 call with the rest): a
 * market's new ticket is found within 2 s by prove-markets' Committed read, and this read is the backstop.
 */
export const IDLE_PER_ROUND = 32;
/** A market a ticket was seen on is read every round for this long. */
export const HOT_MS = 2 * PROOF_WINDOW * 1_000;
/** Market configs (oracle, proof fee, kind) a round reads at most; a failed read is tried again next round. */
export const CONFIGS_PER_ROUND = 128;
/** How often the V4MarketFactory's nonce is read for new markets (within 1-2 s of a listing). */
export const NEW_MARKET_POLL_MS = 2_000;
/** A target whose second is over by the wall clock this long with no later block (a quiet chain) gets a no-op. */
export const QUIET_AFTER_MS = 2_000;

/**
 * The alarm's ladder. A target still unfetched at tau + 8 s (shallow RPCs serve eth_getProof about 10 s, sdk
 * FETCH_REACH; the deep archive and retries reach further) is a "Watch:", as is one fetched with no reading at tau + 60 s
 * (its last chance, keeper/lift.ts): both are still recovering by themselves. Only a target with no reading 30 s before
 * its 120 s window closes pages, and a miss pages.
 */
export const FETCH_WARN_S = 8;
/** The indexer's target the prover never logged is paged once it is this old. */
export const FETCH_PAGE_S = 10;
/** A fetched target with no reading this long after its second is a "Watch:". */
export const POST_PAGE_S = 60;
/** A target with no reading this long after its second pages: its window closes 30 s later. */
export const CLOSING_PAGE_S = PROOF_WINDOW - 30;
/** The prover not finishing a round for this long pages. */
export const HEARTBEAT_PAGE_MS = 10_000;
/** A post landing later than this before the window closes is not tried (it would revert TooLate). */
const POST_MARGIN_S = 3;
/** Concurrent proof fetches. */
const FETCH_CONCURRENCY = 4;
/** A finished target is kept in memory this long, so its readings stop being asked for. */
const DONE_KEEP_S = 30;

const AGGREGATE3 = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);

export type TargetKind = "ticket" | "retire" | "relatch" | "grid";
const KIND_RANK: Record<TargetKind, number> = { grid: 0, ticket: 1, retire: 2, relatch: 3 };

/** One second on one oracle that some market waits on (or the burn grid needs). */
export interface Target {
  readonly oracle: Address;
  readonly tau: number;
  kind: TargetKind;
  readonly markets: Set<Address>;
  tickets: number;
  exposure: bigint;
  /** The proof fees its post earns the keeper once applied (each ticket's, or the retire barrier's one). */
  feeWei: bigint;
  freezeDue: boolean;
  /** Wall ms the box first saw it due. */
  readonly seenAt: number;
  /** Wall ms from which this box may post it (a standby's delay; at once for a primary). */
  readonly actAt: number;
  proof: V4Proof | null;
  fetching: boolean;
  /** Wall ms before which no fetch is tried again (a failure backs off: 1 s, then 2 s). */
  retryAt: number;
  fetchFails: number;
  /** Fetches that were allowed the deep archive (at most DEEP_TRIES). */
  deepTries: number;
  fetchedAt: number | null;
  /** Wall ms the post went out (a dry run counts), and its hash. */
  postedAt: number | null;
  postTx: string | null;
  /** Wall ms its post's receipt came in (cleared when it is posted again). */
  minedAt: number | null;
  readyAt: number | null;
  poster: Address | null;
  outcome: "posted" | "posted-by-other" | "missed" | "lost" | "dry-run" | null;
  error: string | null;
  dirty: boolean;
}

export interface ProverOptions {
  /** With stateRoots: the multi-pool post's postRoot goes there. */
  deployment: SagittaDeployment & { readonly stateRoots?: Address };
  /** The v4 markets to watch (the keeper's market list; markets of other kinds are dropped after one config read). */
  markets: (ctx: ChoreContext) => readonly Address[];
  chain: (ctx: ChoreContext) => ProverChain;
  /** Every post's fee beneficiary: this box's keeper. */
  keeper: Address;
  role: "primary" | "standby";
  standbyMs: DelayRange;
  order: "exposure" | "time";
  /** For the standby's jitter (tests fix it). */
  random?: () => number;
  /** The lane's cadence (PROVER_LOOP_MS). */
  loopMs: number;
  /** The box has a deep archive (Pinax): proofs past the public reach come from it (DEEP_AFTER_S). */
  deep?: boolean;
  /** The V4MarketFactory: its account nonce (one per CREATE2) is polled so a new market is seen within seconds. */
  v4Factory?: Address | null;
  /** The rolling hour's net-spend cap (PROVER_NET_SPEND_CAP_ETH, keeper/spend.ts); none: uncapped. */
  netCapWei?: bigint | null;
  /** The same cap as one shared SpendCap (the burn lane's grid posts check it too, and it pages once); over netCapWei. */
  netCap?: SpendCap | null;
  /** The lane's fee ceiling (PROVER_MAX_FEE_GWEI): a post with a late receipt is counted at its gas limit × this. */
  maxFeeWei?: bigint;
  /** The last-chance lift and the base-fee alarm (keeper/lift.ts), shared with the burn lane; none: no lift. */
  lift?: FeeLift | null;
}

export interface ProveWatchOptions {
  role: "primary" | "standby";
  healthchecks?: Healthchecks;
  /**
   * Whether a late or missed target pages (an error) or only warns. The primary always pages; the standby pages only
   * while the primary looks silent (keeper/chores.ts peerSilent), so one miss is paged once.
   */
  escalate?: (ctx: ChoreContext) => boolean;
  /**
   * The indexer's v4 targets (proof_due) in [fromTau, toTau] that have no reading yet, where the box runs the indexer;
   * null: no indexer on this box.
   */
  indexed?: ((fromTau: number, toTau: number) => { oracle: Address; tau: number }[]) | null;
}

const key = (oracle: string, tau: number) => `${oracle.toLowerCase()}:${tau}`;
const pick = (r: DelayRange, random: () => number) => Math.round(r[0] + (r[1] - r[0]) * random());

/** Runs `fn` over `items`, `limit` at a time. */
async function each<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

/** A ticket's value in wei: a mint's gross, a redeem's shares at the side's pot per share. */
function ticketValue(t: V4Ticket, s: V4State): bigint {
  if (t.kind === 0) return t.amount;
  const side = t.side === 1 ? 1 : 0;
  const supply = s.supply[side];
  return supply > 0n ? (t.amount * s.pots[side]) / supply : 0n;
}

/** The target sets and logs one prover keeps across rounds; the burn lane posts its grid seconds through it too. */
export class ProverState {
  readonly targets = new Map<string, Target>();
  readonly configs = new Map<Address, V4Config | null>();
  readonly keys = new Map<Address, PoolKey>();
  /** The next ticket id to read per market (from the head on the first round). */
  readonly seen = new Map<Address, bigint>();
  /** Tickets seen, for proof_ticket (written with the targets). */
  readonly newTickets: { market: Address; t: V4Ticket; oracle: Address; tau: number; block: number }[] = [];
  /** v4 markets found by the factory-nonce poll before the market list has them. */
  readonly extraMarkets = new Set<Address>();
  /** The factory nonce last read, and the block the next scan for MarketCreated starts at (moved on every unchanged read). */
  nonce: { value: number; from: number } | null = null;
  /** The block the next Committed read starts at (prove-markets); null before the first. */
  commitFrom: number | null = null;
  /** Frozen markets: Frozen is terminal, so they are never read again. */
  readonly frozen = new Set<Address>();
  /** Wall ms until which a market is read every round: a ticket was seen on it (Committed, or its queue grew). */
  readonly hotUntil = new Map<Address, number>();
  /** Markets whose last read showed a sunset or a due freeze: read every round while it lasts. */
  readonly flagged = new Set<Address>();
  /** Markets read at least once, and where the turn of the idle ones stands. */
  readonly read = new Set<Address>();
  idleCursor = 0;
  /** No-ops sent per second (a quiet chain): how many, and when the last went. */
  readonly noops = new Map<number, { n: number; at: number }>();
  /** The last snapshot's clock. */
  clock: ChainClock | null = null;
  /** Wall seconds less the head's timestamp, per snapshot (the last 60): chainNowS's skew. */
  readonly offsets: number[] = [];
  /** For /health (the heartbeat): wall ms of the last proof fetched and the last post sent, and the last miss. */
  lastFetchAt: number | null = null;
  lastPostAt: number | null = null;
  lastMiss: { oracle: Address; tau: number; outcome: "missed" | "lost"; at: number } | null = null;
  misses = 0;

  /** Adds a market's need for second tau on oracle (or merges it into the target already there). */
  want(o: { oracle: Address; tau: number; kind: TargetKind; market: Address | null; tickets?: number; exposure?: bigint; fee?: bigint; freezeDue?: boolean; now: number; actAt: number }): Target {
    const k = key(o.oracle, o.tau);
    let t = this.targets.get(k);
    if (!t) {
      t = {
        oracle: o.oracle.toLowerCase() as Address,
        tau: o.tau,
        kind: o.kind,
        markets: new Set(),
        tickets: 0,
        exposure: 0n,
        feeWei: 0n,
        freezeDue: false,
        seenAt: o.now,
        actAt: o.actAt,
        proof: null,
        fetching: false,
        retryAt: 0,
        fetchFails: 0,
        deepTries: 0,
        fetchedAt: null,
        postedAt: null,
        postTx: null,
        minedAt: null,
        readyAt: null,
        poster: null,
        outcome: null,
        error: null,
        dirty: true,
      };
      this.targets.set(k, t);
    }
    if (o.market && !t.markets.has(o.market)) {
      t.markets.add(o.market);
      t.dirty = true;
    }
    if (KIND_RANK[o.kind] < KIND_RANK[t.kind]) t.kind = o.kind;
    if (o.tickets) {
      t.tickets += o.tickets;
      t.dirty = true;
    }
    if (o.exposure) t.exposure += o.exposure;
    // a ticket's fee once per ticket; a barrier's (retire, relatch) once per target
    if (o.fee && (o.tickets || t.feeWei === 0n)) t.feeWei += o.fee;
    if (o.freezeDue && !t.freezeDue) {
      t.freezeDue = true;
      t.dirty = true;
    }
    return t;
  }
}

/** Writes the changed targets and the new tickets to the box's log tables, in one transaction. */
export function saveLog(db: Database, state: ProverState, role: string): void {
  const dirty = [...state.targets.values()].filter((t) => t.dirty);
  if (dirty.length === 0 && state.newTickets.length === 0) return;
  const up = db.query(
    `INSERT INTO proof_target (oracle, tau, kind, markets, tickets, exposure_wei, freeze_due, role, seen_at, fetched_at, posted_at, post_tx, ready_at, poster, outcome, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (oracle, tau) DO UPDATE SET kind = excluded.kind, markets = excluded.markets, tickets = excluded.tickets, exposure_wei = excluded.exposure_wei,
       freeze_due = excluded.freeze_due, fetched_at = excluded.fetched_at, posted_at = excluded.posted_at, post_tx = excluded.post_tx, ready_at = excluded.ready_at,
       poster = excluded.poster, outcome = excluded.outcome, error = excluded.error`,
  );
  const tk = db.query(
    `INSERT INTO proof_ticket (market, ticket, oracle, tau, commit_time, kind, side, amount, recipient, refund_to, seen_at, seen_block)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  db.transaction(() => {
    for (const t of dirty) {
      up.run(t.oracle, t.tau, t.kind, JSON.stringify([...t.markets]), t.tickets, t.exposure.toString(), t.freezeDue ? 1 : 0, role, t.seenAt, t.fetchedAt, t.postedAt, t.postTx, t.readyAt, t.poster, t.outcome, t.error);
      t.dirty = false;
    }
    for (const n of state.newTickets) {
      tk.run(n.market, Number(n.t.id), n.oracle, n.tau, n.t.commitTime, n.t.kind, n.t.side, n.t.amount.toString(), n.t.recipient, n.t.refundTo, Date.now(), n.block);
    }
    state.newTickets.length = 0;
  })();
}

/** The post of one second's proofs: postProof for one pool, else one aggregate3 of postRoot and each pool's post. */
export function postIntent(
  d: SagittaDeployment & { readonly stateRoots?: Address },
  keeper: Address,
  tau: number,
  items: readonly { market: Address | null; oracle: Address; proof: V4Proof }[],
  rootStored: boolean,
): { to: Address; data: Hex; label: string } {
  if (items.length === 1) {
    const it = items[0]!;
    if (it.market) {
      const t = build.postProof(txContext(d), { market: it.market, oracle: it.oracle, proof: it.proof, beneficiary: keeper, rootStored });
      return { to: t.to, data: t.data, label: `post the proof of second ${tau} to ${short(it.oracle)}` };
    }
  }
  const calls: { target: Address; allowFailure: boolean; callData: Hex }[] = [];
  const roots = d.stateRoots;
  if (!rootStored) {
    if (!roots) throw new Error("no V4StateRoots in the deployment record");
    calls.push({ target: roots, allowFailure: false, callData: encodePostRoot(items[0]!.proof) });
  }
  for (const it of items) calls.push({ target: it.oracle, allowFailure: true, callData: encodePost(tau, it.proof.slot0Proof, keeper) });
  return {
    to: INFRA.multicall3 as Address,
    data: encodeFunctionData({ abi: AGGREGATE3, functionName: "aggregate3", args: [calls] }),
    label: `post the proofs of second ${tau} to ${items.length} oracle(s) (${items.map((x) => short(x.oracle)).join(", ")})`,
  };
}

/** Why a refused estimate means the cached headers may be stale (a reorged block), so they are read again. */
const STALE_HEADER = /NotChild|HashMismatch|NotLastOfSecond|BadAccount|BadHeader|BadSlot|stateRoot/;
/**
 * The same errors by selector (V4StateRoots' BadHeader, NotChild, NotLastOfSecond, HashMismatch, BadAccount and the
 * pool oracle's BadSlot): Nitro answers a custom error as "execution reverted" with only its selector in the data.
 */
const STALE_HEADER_SELECTORS = ["BadHeader()", "NotChild()", "NotLastOfSecond(uint32,uint256,uint256)", "HashMismatch(uint256)", "BadAccount()", "BadSlot()"].map((sig) => toFunctionSelector(sig));

/** A refused estimate or post whose proof should be read again: its headers or its proof no longer match the chain. */
export function isStaleProof(err: unknown): boolean {
  if (STALE_HEADER.test(errorMessage(err))) return true;
  const data = (err as { data?: unknown } | null)?.data;
  const hex = typeof data === "string" ? data : typeof (data as { data?: unknown } | null)?.data === "string" ? String((data as { data: string }).data) : "";
  return STALE_HEADER_SELECTORS.some((sel) => hex.toLowerCase().startsWith(sel));
}

export interface PostRound {
  /** Seconds whose post went out (or would, in a dry run). */
  sent: number;
  /** Seconds held back by the standby's delay. */
  waiting: number;
  errors: string[];
}

/** A target whose post was mined (or went unanswered) without its reading appearing is posted again after this. */
export const REPOST_AFTER_MS = 5_000;
/** A post with no receipt this long after it went out counts as lost, and is posted again. */
export const REPOST_UNANSWERED_MS = 20_000;
/** From this long after its second, a proof is asked of the deep archive (Pinax): past the public RPCs' reach. */
export const DEEP_AFTER_S = 8;
/** At most this many fetches of one target may fall back to the deep archive (its free quota). */
export const DEEP_TRIES = 3;
/**
 * Measured gas limits for a post the node cannot estimate yet: while the latest block is the second's child block,
 * V4StateRoots' hash read reverts (HashUnavailable, arbBlockHash InvalidBlockNumber) in an estimate at latest, though the
 * post itself lands in a later block. A solitary postWithRoot measures 444,883 gas as a transaction (303,307 of
 * execution), a post on a stored root 222,261 (contracts/snapshots/V4.json); these leave room for the L1 component of
 * the calldata.
 */
export const POST_GAS_SOLITARY = 700_000n;
export const POST_GAS_PER_POOL = 300_000n;
/** The most pools one post carries: 700,000 + 64 × 300,000 gas, well under the lane's cap (PROVER_GAS_CAP, 40M). */
export const MAX_POOLS_PER_POST = 64;
const UNESTIMABLE = /HashUnavailable|InvalidBlockNumber/;
/** HashUnavailable(uint256) (V4StateRoots' L2BlockHash) and ArbSys' InvalidBlockNumber(uint256,uint256) selectors. */
const UNESTIMABLE_SELECTORS = ["0x0e3e96f5", "0xd5dc642d"];

/**
 * An estimate refused because the latest block is the second's own child. Nitro answers a custom error as "execution
 * reverted" with only the selector in the error's data, so the data is matched as well as the words.
 */
export function isUnestimable(err: unknown): boolean {
  if (UNESTIMABLE.test(errorMessage(err))) return true;
  const data = (err as { data?: unknown } | null)?.data;
  const hex = typeof data === "string" ? data : typeof (data as { data?: unknown } | null)?.data === "string" ? String((data as { data: string }).data) : "";
  return UNESTIMABLE_SELECTORS.some((sel) => hex.toLowerCase().startsWith(sel));
}

/**
 * The chain's second now, free of the box's clock skew: the wall clock less the smallest offset seen between a
 * snapshot's wall time and its head block's timestamp over the last minute of snapshots (each offset is the skew plus
 * how far into its second the snapshot fell, so the smallest is closest to the skew alone).
 */
export function chainNowS(state: Pick<ProverState, "offsets">, wallMs: number): number {
  if (state.offsets.length === 0) return Math.floor(wallMs / 1000);
  return Math.floor(wallMs / 1000 - Math.min(...state.offsets));
}

/** A fetch that failed only because its second is not over on the node yet: tried again on the next run, no back-off. */
const NOT_OVER = /not over yet/;

/**
 * Fetches every open target whose second is over (proof.ts), FETCH_CONCURRENCY at a time: from the public RPCs while
 * they still serve the block's state, then (from DEEP_AFTER_S) from the deep archive where the box has one. It never
 * waits on a post, an estimate or the signer: the prover runs it in a lane of its own (prove-fetch).
 */
export async function fetchDue(
  ctx: ChoreContext,
  o: { chain: ProverChain; deep?: boolean },
  state: ProverState,
  nowS: number,
  only?: (t: Target) => boolean,
): Promise<string[]> {
  const errors: string[] = [];
  const wall = ctx.now();
  const due = [...state.targets.values()].filter(
    (t) => t.outcome === null && t.readyAt === null && !t.proof && !t.fetching && wall >= t.retryAt && nowS > t.tau && nowS < t.tau + PROOF_WINDOW && (!only || only(t)),
  );
  // the newest seconds first: an older one is likelier past the public reach already, and the deep archive takes it
  due.sort((a, b) => b.tau - a.tau);
  await each(due, FETCH_CONCURRENCY, async (t) => {
    t.fetching = true;
    try {
      let k = state.keys.get(t.oracle);
      if (!k) {
        k = await o.chain.poolKey(t.oracle);
        state.keys.set(t.oracle, k);
      }
      // past the public reach (by the chain's clock), the public RPCs first and then the deep archive, a few times at most
      const deep = !!o.deep && nowS - t.tau >= DEEP_AFTER_S && t.deepTries < DEEP_TRIES;
      if (deep) t.deepTries++;
      t.proof = await o.chain.proof(k, t.tau, { deep });
      t.fetchedAt = ctx.now();
      state.lastFetchAt = t.fetchedAt;
      t.error = null;
      t.fetchFails = 0;
    } catch (err) {
      t.error = `fetch: ${errorMessage(err).slice(0, 200)}`;
      errors.push(`${short(t.oracle)}@${t.tau}: ${t.error}`);
      // back off, so retries cannot drain the fallback upstreams' buckets while the primary rests (a second not over on
      // the node yet is simply tried on the next run)
      if (!NOT_OVER.test(t.error)) {
        t.fetchFails++;
        t.retryAt = ctx.now() + (t.fetchFails > 1 ? 2_000 : 1_000);
      }
    } finally {
      t.fetching = false;
      t.dirty = true;
    }
  });
  return errors;
}

/**
 * A post that went out but whose reading is still not stored is posted again: REPOST_AFTER_MS after its receipt (one
 * pool's post failed inside a successful aggregate3, or the post was a no-op), or REPOST_UNANSWERED_MS after it went out
 * with no receipt. A dry run's would-be post is left as it is.
 */
export function repostStale(state: ProverState, wall: number): number {
  let n = 0;
  for (const t of state.targets.values()) {
    if (t.outcome !== null || t.readyAt !== null || t.postedAt === null || t.postTx === "dry-run") continue;
    const stale = t.minedAt !== null ? wall - t.minedAt >= REPOST_AFTER_MS : wall - t.postedAt >= REPOST_UNANSWERED_MS;
    if (!stale) continue;
    t.postedAt = null;
    t.postTx = null;
    t.minedAt = null;
    t.error = "post: mined, but the reading is not stored (or no receipt came): posting again";
    t.dirty = true;
    n++;
  }
  return n;
}

/**
 * Posts each second whose proofs are in hand and whose time has come (actAt), in order: freeze-due first, then by
 * exposure or by time; each estimated first (a call that would revert is never sent), but measured when the latest
 * block is the second's own child (UNESTIMABLE).
 */
export interface PostSpend {
  /** The budget: the prover's net-spend cap, or the burn grid's (net of its grid fees); none: unbudgeted. */
  readonly cap: SpendCap | null;
  /** How the posts' gas is counted ("post" toward the net; "grid" toward the net and the grid's budget). */
  readonly kind: SpendKind;
  /**
   * Grid posts: the net-spend cap too (the one the prover holds, shared). While it is reached a grid second goes out
   * only when the grid fee it earns once a burn uses it (its target's feeWei) covers its cost now.
   */
  readonly net?: SpendCap | null;
}

export async function postReady(
  ctx: ChoreContext,
  o: { chain: ProverChain; deployment: SagittaDeployment & { readonly stateRoots?: Address }; keeper: Address; role: "primary" | "standby"; order: "exposure" | "time"; spend?: PostSpend; maxFeeWei?: bigint; lift?: FeeLift | null },
  state: ProverState,
  snap: Pick<Snapshot, "clock" | "roots">,
  only?: (t: Target) => boolean,
): Promise<PostRound> {
  const now = snap.clock.ts;
  const wall = ctx.now();
  const errors: string[] = [];
  repostStale(state, wall);
  // the hourly budgets: the net cap reached posts only fee-covered seconds and due freezes; the grid's posts nothing
  const capped = o.spend?.cap ? o.spend.cap.check(ctx) : false;
  const netCapped = o.spend?.net ? o.spend.net.check(ctx) : false;
  let price: bigint | null = null;
  const ready = [...state.targets.values()].filter(
    (t) => t.outcome === null && t.readyAt === null && t.proof && t.postedAt === null && now < t.tau + PROOF_WINDOW - POST_MARGIN_S && (!only || only(t)),
  );
  const waiting = ready.filter((t) => wall < t.actAt).length;
  const byTau = new Map<number, Target[]>();
  for (const t of ready.filter((x) => wall >= x.actAt)) byTau.set(t.tau, [...(byTau.get(t.tau) ?? []), t]);
  const groups = [...byTau.entries()].sort(([ta, a], [tb, b]) => {
    const fa = a.some((t) => t.freezeDue) ? 1 : 0;
    const fb = b.some((t) => t.freezeDue) ? 1 : 0;
    if (fa !== fb) return fb - fa;
    if (o.order === "exposure") {
      const ea = a.reduce((s, t) => s + t.exposure, 0n);
      const eb = b.reduce((s, t) => s + t.exposure, 0n);
      if (ea !== eb) return eb > ea ? 1 : -1;
    }
    return ta - tb;
  });
  let sent = 0;
  const ceiling = o.maxFeeWei ?? DEFAULT_MAX_FEE;
  // the base fee (eth_gasPrice: Nitro adds no tip), read once a round with something to post: a post priced under it is
  // refused, so one that is not at its last chance waits instead; one that is may be lifted (keeper/lift.ts)
  let baseFee: bigint | null = null;
  if (o.lift && groups.length > 0) {
    try {
      price ??= await o.chain.gasPrice();
      baseFee = price;
    } catch (err) {
      ctx.log.debug("prover: the base fee could not be read; posting at the ceiling", { err: errorMessage(err) });
    }
    o.lift.watch(ctx.alerts, baseFee);
  }
  // the hour's net-spend cap a lift must stay within: the prover's, which the grid posts share
  const netCap = o.spend ? (o.spend.kind === "grid" ? (o.spend.net ?? null) : o.spend.cap) : null;
  for (const [tau, all] of groups) {
    // a price tickets, a due freeze or a retiring market wait on must land (owner, 2026-11-10): no cap or ceiling
    // holds it; only a grid second (the burn lane's) is budgeted
    const must = all.some((t) => t.kind !== "grid");
    // at most MAX_POOLS_PER_POST pools in one send, so no second's post is too big for the lane; the rest go next round
    const ts = all.length > MAX_POOLS_PER_POST ? all.slice(0, MAX_POOLS_PER_POST) : all;
    const items = ts.map((t) => ({ market: t.markets.size === 1 ? [...t.markets][0]! : (t.markets.values().next().value ?? null), oracle: t.oracle, proof: t.proof! }));
    const rootStored = snap.roots.get(tau) ?? false;
    let intent: { to: Address; data: Hex; label: string };
    let gas: bigint;
    let lifted: bigint | null = null;
    try {
      intent = postIntent(o.deployment, o.keeper, tau, items, rootStored);
      let estimate: bigint;
      try {
        estimate = await o.chain.estimateGas(o.keeper, { ...intent, value: 0n });
        gas = (estimate * 125n) / 100n;
      } catch (err) {
        if (!isUnestimable(err)) throw err;
        // the latest block is the second's child: the hash read reverts at latest, but not in the block the post lands in
        gas = (rootStored ? 0n : POST_GAS_SOLITARY) + POST_GAS_PER_POOL * BigInt(items.length);
        estimate = gas;
      }
      if (o.spend?.kind === "grid" && capped) {
        for (const t of ts) Object.assign(t, { error: "held: the burn grid's hourly budget (net of its grid fees) is spent", dirty: true });
        continue;
      }
      if (!must && o.spend && (o.spend.kind === "grid" ? netCapped : capped)) {
        // a grid second goes out only when its fees cover its cost now (a price tickets wait on is never held: must)
        price ??= await o.chain.gasPrice();
        const cost = estimate * price;
        const fees = ts.reduce((s, t) => s + t.feeWei, 0n);
        if (fees < cost) {
          for (const t of ts) Object.assign(t, { error: `held: the hourly net-spend cap is reached; its fees (${fees} wei) do not cover its cost (${cost} wei)`, dirty: true });
          errors.push(`second ${tau}: held by the spend cap`);
          continue;
        }
      }
      if (o.lift && baseFee !== null) {
        // the last chance (tau + 60 s, or a due freeze): a must-land post at the lift's multiple of the base fee with no
        // ceiling; a grid second up to the lift's multiple, at most its ceiling, within the net cap. The standby's comes
        // its own delay later (each target's actAt is tau plus it), so it lifts only what the keeper box
        // has not landed by then
        const lagS = o.role === "standby" ? Math.max(0, ...ts.map((t) => Math.ceil((t.actAt - t.tau * 1000) / 1000))) : 0;
        if (must && baseFee > ceiling && FeeLift.lastChance(tau, now, ts.some((t) => t.freezeDue), lagS)) {
          // a price tickets, a due freeze or a retirement wait on: lifted with no ceiling and no cap (counted in the net)
          lifted = o.lift.mustFee(baseFee);
        } else if (!must && o.lift.on && FeeLift.lastChance(tau, now, ts.some((t) => t.freezeDue), lagS)) {
          const fee = o.lift.fee(baseFee);
          // the hour's net, the lifted sends still waiting for their count, and this one at its worst
          const within = !netCap || (!netCap.capped && spendWindow(ctx.db, ctx.now()).net + netCap.reservedWei + gas * fee <= netCap.capWei);
          if (fee > ceiling && within) lifted = fee;
          else if (fee > ceiling && baseFee > ceiling) {
            for (const t of ts) Object.assign(t, { error: `held: the base fee ${baseFee} wei is above the ceiling ${ceiling} wei, and a lift to ${fee} wei would pass the hour's net-spend cap`, dirty: true });
            errors.push(`second ${tau}: held, the lift would pass the net-spend cap`);
            continue;
          }
        }
        if (lifted === null && baseFee > ceiling) {
          // priced at the ceiling it would be refused: it waits for its last chance (or the base fee to fall)
          for (const t of ts) Object.assign(t, { error: `held: the base fee ${baseFee} wei is above the ceiling ${ceiling} wei; lifted at tau + 60 s or a due freeze`, dirty: true });
          errors.push(`second ${tau}: held, the base fee is above the ceiling`);
          continue;
        }
      }
    } catch (err) {
      const why = errorMessage(err).slice(0, 200);
      const stale = isStaleProof(err);
      for (const t of ts) {
        t.error = `post: ${why}`;
        t.dirty = true;
        // a header from a block the chain no longer has (by name or by selector): read the pair again next round
        if (stale) t.proof = null;
      }
      errors.push(`second ${tau}: ${why}`);
      continue;
    }
    let sub: Submission;
    try {
      sub = await ctx.submit({ label: intent.label, to: intent.to, data: intent.data, value: 0n, gas, ...(lifted !== null ? { maxFee: lifted, lift: true } : {}), ...(must ? { mustLand: true } : {}) });
    } catch (err) {
      errors.push(`second ${tau}: ${errorMessage(err)}`);
      continue;
    }
    const first = sub.first;
    if (first.status === "capped" || first.status === "oversize" || first.status === "rejected") {
      for (const t of ts) {
        t.error = `post: ${first.reason.slice(0, 200)}`;
        t.dirty = true;
      }
      errors.push(`second ${tau}: ${first.status}`);
      if (first.status === "capped") break;
      continue;
    }
    sent++;
    const at = ctx.now();
    state.lastPostAt = at;
    // a lifted send's worst cost stays held against the net cap until its receipt is counted
    const held = lifted !== null && netCap ? gas * lifted : 0n;
    if (held) netCap!.reserve(held);
    if (lifted !== null) ctx.log.info(`lifted ${intent.label}`, { fee_cap: lifted, base_fee: baseFee, ceiling, freeze_due: ts.some((t) => t.freezeDue), age_s: now - tau });
    for (const t of ts) {
      t.postedAt = at;
      t.postTx = first.status === "submitted" ? first.hash : "dry-run";
      t.minedAt = null;
      t.dirty = true;
    }
    if (o.role === "standby" && first.status === "submitted") {
      const n = ctx.alerts.names;
      const pairs = ts.map((t) => n.pairOfOracle(t.oracle) ?? short(t.oracle)).join(", ");
      ctx.alerts.warn({
        headline: `the standby posted the price for ${clock(tau)} on ${pairs}`,
        what: `The keeper box had not posted it ${Math.round((at / 1000 - tau) * 10) / 10} s after the second, so this box (the standby) did.`,
        users: "No ticket affected: the price is posted.",
        todo: "Check the keeper box: its Healthchecks show which part is down or late.",
        links: [n.explorer.tx(first.hash) ? `tx ${n.explorer.tx(first.hash)}` : null],
      });
    }
    // the receipt settles later: a refused post goes again next round; a mined one whose reading does not appear goes
    // again REPOST_AFTER_MS after its receipt (repostStale)
    void sub.done.then((d) => {
      for (const t of ts) {
        if (t.postTx !== (first.status === "submitted" ? first.hash : "dry-run")) continue;
        if (d.status === "rejected") {
          t.postedAt = null;
          t.postTx = null;
          t.error = `post: ${d.reason.slice(0, 200)}`;
        } else if (d.status === "sent") t.minedAt = ctx.now();
        t.dirty = true;
      }
      // every post's gas counts, a reverted one's too; one whose receipt is late at its limit × fee cap, corrected later
      const counted = first.status === "submitted" ? countCost(ctx, o.chain, o.spend?.kind ?? "post", first.hash, d.status === "sent" ? gas * (lifted ?? ceiling) : null) : Promise.resolve();
      void counted.finally(() => {
        if (held) netCap!.release(held);
      });
    });
  }
  return { sent, waiting, errors };
}

/** fetchDue then postReady, one after the other (the burn lane's grid seconds: one target per window). */
export async function fetchAndPost(
  ctx: ChoreContext,
  o: { chain: ProverChain; deployment: SagittaDeployment & { readonly stateRoots?: Address }; keeper: Address; role: "primary" | "standby"; order: "exposure" | "time"; deep?: boolean; spend?: PostSpend; maxFeeWei?: bigint; lift?: FeeLift | null },
  state: ProverState,
  snap: Pick<Snapshot, "clock" | "roots">,
  only?: (t: Target) => boolean,
): Promise<PostRound> {
  const fetchErrors = await fetchDue(ctx, o, state, snap.clock.ts, only);
  const r = await postReady(ctx, o, state, snap, only);
  return { ...r, errors: [...fetchErrors, ...r.errors] };
}

/** Applies a round's readings: a stored reading ends the target (posted by us, or by another), a lost one ends it lost. */
export function applyReadings(state: ProverState, snap: Pick<Snapshot, "clock" | "readings">, keeper: Address, wall: number): void {
  const now = snap.clock.ts;
  for (const [k, t] of state.targets) {
    if (t.outcome !== null) {
      if (now > t.tau + PROOF_WINDOW + DONE_KEEP_S) state.targets.delete(k);
      continue;
    }
    const r: ReadingAt | undefined = snap.readings.get(k);
    if (r?.status === 1) {
      t.readyAt = wall;
      t.poster = r.poster;
      t.outcome = r.poster.toLowerCase() === keeper.toLowerCase() ? "posted" : "posted-by-other";
      t.dirty = true;
    } else if (r?.status === 2) {
      t.outcome = "lost";
      t.dirty = true;
    } else if (now >= t.tau + PROOF_WINDOW) {
      // the window closed with no reading: a miss (a dry run never posts, so it is marked as one)
      t.outcome = t.postTx === "dry-run" ? "dry-run" : "missed";
      t.dirty = true;
    }
    if (t.outcome === "missed" || t.outcome === "lost") {
      state.lastMiss = { oracle: t.oracle, tau: t.tau, outcome: t.outcome, at: wall };
      state.misses++;
    }
  }
}

/** The prove chore and its alarm. */
/** A 0-value transaction to the keeper itself, so a quiet chain makes a block (blocks come only with transactions). */
export async function sendNoop(ctx: ChoreContext, chain: ProverChain, keeper: Address, label: string, kind: SpendKind = "noop", maxFee: bigint = DEFAULT_MAX_FEE): Promise<string> {
  let gas = 100_000n;
  try {
    gas = ((await chain.estimateGas(keeper, { to: keeper, data: "0x", value: 0n })) * 150n) / 100n;
  } catch {
    // the default limit
  }
  // the no-op that makes a target's block must land like the post it serves (the lane's gas budget never holds it)
  const sub = await ctx.submit({ label, to: keeper, data: "0x", value: 0n, gas, ...(kind === "noop" ? { mustLand: true } : {}) });
  const first = sub.first;
  if (first.status === "submitted") void sub.done.then((d) => countCost(ctx, chain, kind, first.hash, d.status === "sent" ? gas * maxFee : null));
  return first.status;
}

/**
 * Records a transaction's cost in the spend window (keeper/spend.ts): its receipt's, a reverted one's included. With no
 * receipt yet (the signer gave up waiting), `fallback` (its gas limit × fee cap) is counted, provisionally, until
 * prover-fees finds the receipt and corrects it; a send that never got a receipt and has no fallback counts nothing.
 */
export async function countCost(ctx: Pick<ChoreContext, "db" | "now" | "log">, chain: ProverChain, kind: SpendKind, hash: Hex, fallback: bigint | null): Promise<void> {
  let wei: bigint | null = null;
  try {
    wei = await chain.txCost(hash);
  } catch (err) {
    ctx.log.debug("prover: a post's cost could not be read", { hash, err: errorMessage(err) });
  }
  if (wei !== null) recordSpend(ctx.db, kind, wei, ctx.now(), hash);
  else if (fallback !== null) recordSpend(ctx.db, kind, fallback, ctx.now(), hash, true);
}

/** The most a send of the prove and burn lanes pays a gas unit, for a late receipt's provisional count. */
const DEFAULT_MAX_FEE = 500_000_000n;

/** The prove chore (targets and posts), the prove-fetch chore (proofs, in a lane of their own) and their state. */
export function proverChores(o: ProverOptions): { prove: Chore; fetch: Chore; markets: Chore; state: ProverState } {
  const state = new ProverState();
  const random = o.random ?? Math.random;
  const netCap = o.netCap ?? (o.netCapWei ? new SpendCap("net", o.netCapWei) : null);
  const spend: PostSpend | undefined = netCap ? { cap: netCap, kind: "post" } : undefined;
  const fetch: Chore = {
    name: "prove-fetch",
    lane: PROVE_FETCH_LANE,
    timeoutMs: 15_000,
    async run(ctx) {
      // a second is over once a block of the next exists: by the wall clock, a moment after it ends; a fetch tried too
      // early fails ("not over yet") and is tried again on the next run
      const nowS = chainNowS(state, ctx.now());
      const errors = await fetchDue(ctx, { chain: o.chain(ctx), deep: o.deep ?? false }, state, nowS);
      const proofs = [...state.targets.values()].filter((t) => t.outcome === null && t.proof && t.postedAt === null).length;
      return { note: `${proofs} proof(s) ready to post${errors.length ? `; errors: ${errors.slice(0, 2).join("; ")}` : ""}` };
    },
  };
  // new v4 markets within seconds, in a lane of its own (never in the post path): the factory's nonce moves with every
  // market it creates (CREATE2); on a move, the MarketCreated logs of at most the last MARKET_SCAN_BLOCKS blocks, chunk
  // by chunk, its place kept after each, so a slow or timed-out scan resumes where it stopped and never repeats the range
  const markets: Chore = {
    name: "prove-markets",
    lane: PROVE_MARKETS_LANE,
    timeoutMs: 15_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      // the markets that took a ticket since the last read (every market's Committed, one log read): read every round
      // for HOT_MS, so the prove round's reads follow the markets in use, not every market listed
      let hot = "";
      if (chain.committed) {
        try {
          const c = await chain.committed(state.commitFrom);
          const until = ctx.now() + HOT_MS;
          let n = 0;
          for (const m of c.markets) {
            if (state.frozen.has(m)) continue;
            state.hotUntil.set(m, until);
            n++;
          }
          state.commitFrom = c.block + 1;
          if (n) hot = `; ${n} market(s) with new tickets`;
        } catch (err) {
          // the prove round's turn of idle markets still finds them
          hot = `; the Committed read failed (${errorMessage(err).slice(0, 80)})`;
        }
      }
      if (!o.v4Factory) return { note: `no V4MarketFactory${hot}` };
      // the nonce at a pinned block N (and N from the same upstream): nothing the factory created after N can be missed
      const { value, block } = await chain.factoryNonceAt(o.v4Factory);
      // the first read scans the last MARKET_SCAN_BLOCKS once: a listing made while the box was down is not missed
      if (!state.nonce) state.nonce = { value: Number.NaN, from: Math.max(0, block - MARKET_SCAN_BLOCKS + 1) };
      if (value === state.nonce.value) {
        // the nonce was this at the last read and is still at N: nothing created up to N
        if (block + 1 > state.nonce.from) state.nonce.from = block + 1;
        return { note: `factory nonce ${value} at block ${block}, unchanged${hot}` };
      }
      let from = Math.max(state.nonce.from, block - MARKET_SCAN_BLOCKS + 1);
      const found: Address[] = [];
      while (from <= block) {
        const to = Math.min(block, from + MARKET_SCAN_CHUNK - 1);
        for (const m of await chain.marketsCreated(o.v4Factory, from, to)) {
          state.extraMarkets.add(m);
          found.push(m);
        }
        from = to + 1;
        state.nonce.from = from;
      }
      state.nonce.value = value;
      return { note: `factory nonce ${value} at block ${block}: ${found.length} new market(s)${found.length ? ` (${found.map((m) => short(m)).join(", ")})` : ""}${hot}` };
    },
  };
  const prove: Chore = {
    name: "prove",
    lane: PROVER_LANE,
    sends: true,
    timeoutMs: 20_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const wall = ctx.now();
      // 1. the v4 markets (prove-markets adds the ones listed a moment ago, from its own lane): each market's config read once (oracle, proof fee, kind); markets of other kinds dropped
      const listed = o.markets(ctx);
      for (const m of listed) state.extraMarkets.delete(m);
      const all = [...listed, ...state.extraMarkets].filter((m) => !state.frozen.has(m));
      // a config read that failed is left unset, so it is tried again (CONFIGS_PER_ROUND a round)
      const unknown = all.filter((m) => !state.configs.has(m)).slice(0, CONFIGS_PER_ROUND);
      if (unknown.length) {
        const cfg = await chain.configs(unknown);
        for (const m of unknown) {
          const c = cfg.get(m);
          if (c) state.configs.set(m, c);
        }
      }
      const known = all.filter((m) => state.configs.get(m)?.kind === 2);
      // 2. one multicall: the states of the markets in use (a ticket seen within HOT_MS, an open target, a sunset or a
      //    due freeze) and IDLE_PER_ROUND others in turn (the never-read first), the open targets' readings and their
      //    seconds' roots: the reads grow with the markets in use, not with every market listed
      const open = [...state.targets.values()].filter((t) => t.outcome === null);
      const inUse = new Set<Address>();
      for (const t of open) for (const m of t.markets) inUse.add(m);
      const busy: Address[] = [];
      const fresh: Address[] = [];
      const idle: Address[] = [];
      for (const m of known) {
        if ((state.hotUntil.get(m) ?? 0) > wall || inUse.has(m) || state.flagged.has(m)) busy.push(m);
        else (state.read.has(m) ? idle : fresh).push(m);
      }
      const turn = fresh.slice(0, IDLE_PER_ROUND);
      const room = IDLE_PER_ROUND - turn.length;
      if (room > 0 && idle.length > 0) {
        if (idle.length <= room) turn.push(...idle);
        else {
          const start = state.idleCursor % idle.length;
          for (let i = 0; i < room; i++) turn.push(idle[(start + i) % idle.length]!);
          state.idleCursor = (start + room) % idle.length;
        }
      }
      for (const [m, until] of state.hotUntil) if (until <= wall) state.hotUntil.delete(m);
      const markets = [...busy, ...turn];
      const snap = await chain.snapshot(
        markets,
        open.map((t) => ({ oracle: t.oracle, tau: t.tau })),
        [...new Set(open.map((t) => t.tau))],
      );
      const now = snap.clock.ts;
      state.clock = snap.clock;
      state.offsets.push(wall / 1000 - snap.clock.ts);
      if (state.offsets.length > 60) state.offsets.shift();
      applyReadings(state, snap, o.keeper, wall);
      const actAt = (tau: number) => (o.role === "standby" ? tau * 1000 + pick(o.standbyMs, random) : 0);
      // 3. the targets: tickets past the last read id, the retire barrier and its re-latch grid
      for (const m of markets) {
        const s = snap.states.get(m);
        const cfg = state.configs.get(m)!;
        if (!s) continue;
        state.read.add(m);
        if (s.status === 2) {
          // Frozen is terminal: never read again
          state.frozen.add(m);
          for (const x of [state.hotUntil, state.seen]) x.delete(m);
          state.flagged.delete(m);
          state.read.delete(m);
          continue;
        }
        if (s.status === 1 || s.freezeDue) state.flagged.add(m);
        else state.flagged.delete(m);
        let from = state.seen.get(m) ?? s.head;
        if (from < s.head) from = s.head;
        // a ticket since the last read: in use for HOT_MS
        if (s.tail > from) state.hotUntil.set(m, wall + HOT_MS);
        while (from < s.tail) {
          const batch = await chain.tickets(m, from, Math.min(256, Number(s.tail - from)));
          if (batch.length === 0) break;
          for (const t of batch) {
            const tau = t.commitTime + 1;
            // matured already (a reading after it applied), or its window closed: nothing to post
            if (t.commitTime < s.lastTime || now >= tau + PROOF_WINDOW) continue;
            const opp = s.pots[t.side === 1 ? 0 : 1];
            const exposure = (ticketValue(t, s) * (opp > 0n ? opp : 1n)) / 10n ** 18n;
            state.want({ oracle: cfg.oracle, tau, kind: "ticket", market: m, tickets: 1, exposure, fee: t.feePaid ? cfg.proofFee : 0n, freezeDue: s.freezeDue && t.commitTime <= s.lastLossAt, now: wall, actAt: actAt(tau) });
            state.newTickets.push({ market: m, t, oracle: cfg.oracle, tau, block: snap.clock.block ?? 0 });
          }
          from = batch[batch.length - 1]!.id + 1n;
        }
        state.seen.set(m, from);
        // a due freeze: the pending tickets committed by the due moment are marked (and go first)
        if (s.freezeDue) for (const t of state.targets.values()) if (t.markets.has(m) && t.kind === "ticket" && t.tau - 1 <= s.lastLossAt && !t.freezeDue) Object.assign(t, { freezeDue: true, dirty: true });
        // Sunset: the barrier R + 1 and every re-latch second R + 1 + 120k up to the next one due
        if (s.status === 1 && s.retireTime > 0) {
          const first = s.retireTime + 1;
          const lowK = Math.max(0, Math.ceil((now - PROOF_WINDOW - first + 1) / PROOF_WINDOW));
          for (let k = lowK; first + PROOF_WINDOW * k <= now + 2; k++) {
            const tau = first + PROOF_WINDOW * k;
            if (now >= tau + PROOF_WINDOW) continue;
            state.want({ oracle: cfg.oracle, tau, kind: k === 0 ? "retire" : "relatch", market: m, fee: cfg.proofFee, now: wall, actAt: actAt(tau) });
          }
        }
      }
      // 4. a quiet chain: a target's second is over by the clock but no block came after it, so nothing can prove it
      //    (blocks come only with transactions): one no-op per second makes the block
      //    and a second one when the latest block is still the second's own child (V4StateRoots cannot read its hash
      //    there, so nothing estimates), once the first has had QUIET_AFTER_MS
      const open2 = [...state.targets.values()].filter((t) => t.outcome === null && t.readyAt === null && t.postedAt === null && wall >= t.actAt);
      const quiet = open2.filter((t) => !state.noops.has(t.tau) && now <= t.tau && wall >= (t.tau + 1) * 1000 + QUIET_AFTER_MS);
      const stuck = open2.filter((t) => {
        const n = state.noops.get(t.tau);
        return n?.n === 1 && wall - n.at >= QUIET_AFTER_MS && t.proof !== null && snap.clock.block !== null && snap.clock.block <= Number(t.proof.blockNumber) + 1;
      });
      let noop = "";
      const which = quiet.length ? quiet : stuck;
      if (which.length) {
        for (const t of which) state.noops.set(t.tau, { n: (state.noops.get(t.tau)?.n ?? 0) + 1, at: wall });
        noop = await sendNoop(ctx, chain, o.keeper, `a no-op so the chain makes a block after second ${which[0]!.tau}${quiet.length ? "" : " (its child is still the latest)"}`, "noop", o.maxFeeWei);
      }
      for (const tau of [...state.noops.keys()]) if (tau < now - PROOF_WINDOW) state.noops.delete(tau);
      // 5. post what prove-fetch has fetched (it runs in its own lane, so a slow fetch never holds a post, nor the reverse)
      const r = await postReady(ctx, { chain, deployment: o.deployment, keeper: o.keeper, role: o.role, order: o.order, ...(spend ? { spend } : {}), ...(o.maxFeeWei ? { maxFeeWei: o.maxFeeWei } : {}), lift: o.lift ?? null }, state, snap);
      saveLog(ctx.db, state, o.role);
      const openNow = [...state.targets.values()].filter((t) => t.outcome === null);
      ctx.kv.setJson("prover.heartbeat", {
        at: ctx.now(),
        chain_ts: now,
        block: snap.clock.block,
        markets: known.length,
        open: openNow.length,
        last_fetch_at: state.lastFetchAt,
        last_post_at: state.lastPostAt,
        last_miss: state.lastMiss,
        misses: state.misses,
        base_fee_above_ceiling: o.lift?.above ?? false,
      } satisfies ProverHeartbeat);
      const parts = [`${known.length} v4 market(s), ${markets.length} read`, `${openNow.length} open target(s)`];
      if (r.sent) parts.push(`posted ${r.sent} second(s)`);
      if (r.waiting) parts.push(`${r.waiting} held for the standby delay`);
      if (noop) parts.push(`no-op ${noop}`);
      if (spend?.cap?.capped) parts.push("net-spend cap reached: grid posts held, prices still posted");
      if (o.lift?.above) parts.push("base fee above the ceiling: last-chance posts only, lifted");
      if (r.errors.length) parts.push(`errors: ${r.errors.slice(0, 3).join("; ")}`);
      return { note: parts.join(", ") };
    },
  };
  return { prove, fetch, markets, state };
}

type Row = { oracle: string; tau: number; kind: string; markets: string; freeze_due: number; fetched_at: number | null; posted_at: number | null; post_tx: string | null; ready_at: number | null; outcome: string | null; alerts: string; error: string | null; tickets: number; poster: string | null };

/** A logged target in words, for the alarm's lines. */
function targetWords(names: AlertNames, r: Pick<Row, "oracle" | "tau" | "kind" | "markets" | "tickets" | "freeze_due">) {
  const markets = JSON.parse(r.markets) as string[];
  const pair = names.pairOfOracle(r.oracle) ?? (markets[0] ? names.pairOf(markets[0]) : null);
  const label = `the price for ${clock(r.tau)}${pair ? ` on ${pair}` : ""}`;
  const stake =
    r.kind === "grid"
      ? "a burn grid reading (no ticket)"
      : r.kind === "retire"
        ? "a retiring market's final price"
        : r.kind === "relatch"
          ? "a retiring market's next step price"
          : `${count(r.tickets, "ticket")} waiting on it${r.freeze_due ? ", and a due freeze (whoever proves it sets the frozen value)" : ""}`;
  const facts = `${names.oracle(r.oracle)}${markets.length ? `, ${markets.slice(0, 3).map((m) => names.market(m)).join(", ")}` : ""}`;
  return { label, stake, facts };
}

/** What an unproven target costs if its window closes, in a sentence. */
function missCost(r: Pick<Row, "kind" | "tickets" | "freeze_due">): string {
  if (r.kind === "grid") return "No ticket depends on it: the next four burn windows (40 minutes) skip their burn, then the burn resumes by itself.";
  if (r.kind === "retire" || r.kind === "relatch") return "The retiring market then freezes on a price someone else picks; its holders still exit at the frozen value.";
  return `${r.tickets === 1 ? "Its ticket refunds" : `Its ${r.tickets || "waiting"} tickets refund`} less the forfeit; the make-whole check decides whether the house pays it back.`;
}

/** The prover's alarm: reads the prover's log and pages by the fetch deadline (design §7.4). */
export function proveWatchChore(o: ProveWatchOptions): Chore {
  let stalledTold = false;
  /** Pages, or (a standby while the primary is alive) warnings: one miss is paged once, by the box that should have posted. */
  const page = (ctx: ChoreContext, a: AlertText): boolean => {
    if (o.role === "primary" || !o.escalate || o.escalate(ctx)) {
      ctx.alerts.error(a);
      return true;
    }
    ctx.alerts.warn({ ...a, todo: `${a.todo ?? ""} This is the standby: the keeper box looks alive and pages it if it is real.`.trim() });
    return false;
  };
  let neverSeenTold = new Set<string>();
  return {
    name: "prove-watch",
    lane: PROVE_WATCH_LANE,
    timeoutMs: 10_000,
    async run(ctx) {
      const nowMs = ctx.now();
      const nowS = Math.floor(nowMs / 1000);
      const db = ctx.db;
      const names = ctx.alerts.names;
      const mark = db.query<unknown, [string, string, number]>("UPDATE proof_target SET alerts = ? WHERE oracle = ? AND tau = ?");
      const rows = db
        .query<Row, [number]>(
          "SELECT oracle, tau, kind, markets, freeze_due, fetched_at, posted_at, post_tx, ready_at, outcome, alerts, error, tickets, poster FROM proof_target WHERE tau >= ? ORDER BY tau",
        )
        .all(nowS - PROOF_WINDOW - 600);
      let pages = 0;
      for (const r of rows) {
        const sent = new Set(r.alerts.split(",").filter(Boolean));
        const add = (k: string) => {
          sent.add(k);
          mark.run([...sent].join(","), r.oracle, r.tau);
        };
        const age = nowS - r.tau;
        const left = Math.max(0, PROOF_WINDOW - age);
        const t = targetWords(names, r);
        const done = r.ready_at !== null || r.outcome === "posted" || r.outcome === "posted-by-other" || r.outcome === "dry-run";
        if (done) {
          // an alerted target proven after all: one line closes it
          const alerted = ["w8", "w60", "p90", "p10", "p60"].some((k) => sent.has(k));
          if (alerted && !sent.has("ok") && r.outcome !== "dry-run") {
            const at = r.ready_at ?? r.posted_at;
            const by = r.outcome === "posted-by-other" && r.poster ? ` by ${names.contract(r.poster)}` : "";
            ctx.alerts.resolved({
              headline: `${t.label} was proven${at !== null ? ` at +${Math.max(0, Math.round(at / 1000 - r.tau))} s` : ""}${by}`,
              users: r.kind === "grid" ? "No burn window is affected." : "No ticket affected.",
              links: [names.explorer.tx(r.post_tx) && r.outcome === "posted" ? `tx ${names.explorer.tx(r.post_tx)}` : null],
            });
            add("ok");
          }
          continue;
        }
        if (r.outcome === "missed" || r.outcome === "lost") {
          if (!sent.has("miss")) {
            const what = `${r.outcome === "lost" ? "A later price was proven first, so this second can no longer be proven" : "No reading from this box landed"}${r.error ? `; the last problem: ${plainError(r.error)}` : ""}.`;
            if (r.kind === "grid") ctx.alerts.warn({ headline: `${t.label} (a burn grid reading) was missed`, what, users: missCost(r), todo: "No action needed.", links: [t.facts], detail: r.error });
            else if (page(ctx, { headline: `missed: ${t.label} was not proven in its 120 s window`, what, users: missCost(r), todo: "Read the make-whole verdict that follows, and check why the prover failed (the detail line).", links: [t.facts], detail: r.error })) pages++;
            add("miss");
          }
          continue;
        }
        if (r.outcome !== null) continue;
        if (age >= PROOF_WINDOW + 5) {
          // the window closed and the prover never finished the target (it stopped, or the chain did)
          if (!sent.has("miss")) {
            const what = "Its window closed and this box's prover never finished it (the prover stopped, or the chain did).";
            if (r.kind === "grid") ctx.alerts.warn({ headline: `${t.label} (a burn grid reading) closed unproven`, what, users: missCost(r), todo: "No action needed.", links: [t.facts], detail: r.error });
            else if (page(ctx, { headline: `missed: ${t.label} was not proven in its 120 s window`, what, users: missCost(r), todo: "Check that the prover is running on both boxes, then read the make-whole verdict.", links: [t.facts], detail: r.error })) pages++;
            add("miss");
          }
          continue;
        }
        if (r.post_tx === "dry-run") continue;
        if (age >= CLOSING_PAGE_S && r.kind !== "grid" && !sent.has("p90")) {
          // the window closes in 30 s and nothing is proven: about to miss
          const fetched = r.fetched_at !== null;
          const why = r.error ? `: ${plainError(r.error)}` : "";
          if (
            page(ctx, {
              headline: `${t.label} is still unproven, ${left} s before its window closes`,
              what: fetched ? `The prover has the proof, but no post of it has landed${why}.` : `The prover still could not fetch that second's block and proof${why}.`,
              users: `${t.stake[0]!.toUpperCase()}${t.stake.slice(1)}. If its window closes unproven: ${missCost(r).replace(/^./, (c) => c.toLowerCase())}`,
              todo: fetched ? "Check the keeper's balance, the network's gas price and the latest send alerts now." : "Check both boxes' RPC providers now (the API box's standby fetches too).",
              links: [t.facts],
              detail: r.error,
            })
          )
            pages++;
          add("p90");
          continue;
        }
        if (r.fetched_at === null) {
          if (age >= FETCH_WARN_S && !sent.has("w8") && !sent.has("p10")) {
            ctx.alerts.warn({
              headline: `${t.label} is not fetched yet, ${age} s in`,
              what: r.error ? `The prover could not get that second's block and proof: ${plainError(r.error)}. It keeps retrying.` : "The prover has not fetched that second's block and proof yet. It keeps trying.",
              users: r.kind === "grid" ? "No ticket depends on it; a missed grid reading only delays the burn." : `Nothing is lost yet: ${t.stake}, and its window stays open ${left} s more.`,
              todo: "No action needed unless a page follows.",
              links: [t.facts],
              detail: r.error,
            });
            add("w8");
          }
        } else if (age >= POST_PAGE_S && !sent.has("w60") && !sent.has("p60")) {
          // fetched, and no reading stored yet: unposted, or posted without its reading landing (ready_at decides)
          const posted = r.posted_at !== null && r.post_tx;
          ctx.alerts.warn({
            headline: `${t.label} is fetched but not on chain yet, ${age} s in`,
            what: `${posted ? "Its post went out but no reading has landed" : "Its post has not gone out"}${r.error ? `: ${plainError(r.error)}` : ""}. The prover keeps posting it, at a higher fee if the network's is above the usual ceiling.`,
            users: r.kind === "grid" ? "No ticket depends on it." : `Nothing is lost yet: ${t.stake}, and ${left} s are left in its window.`,
            todo: "No action needed unless a page follows; then check the keeper's balance and the send alerts.",
            links: [posted && names.explorer.tx(r.post_tx) ? `post ${names.explorer.tx(r.post_tx)}` : null, t.facts],
            detail: r.error,
          });
          add("w60");
        }
      }
      // the prover itself: a round finished within the last 10 s
      const hb = ctx.kv.getJson<{ at: number; open: number }>("prover.heartbeat");
      const stalled = !hb || nowMs - hb.at > HEARTBEAT_PAGE_MS;
      if (stalled && !stalledTold && hb) {
        ctx.alerts.error({
          headline: `the prover has not finished a round for ${secs((nowMs - hb.at) / 1000)}`,
          what: "Its rounds normally finish every second; while they don't, no new price is fetched or posted.",
          users: `${count(hb.open, "open price")} ${hb.open === 1 ? "waits" : "wait"}. A price unproven 120 s after its second makes its tickets refund less the forfeit.`,
          todo: "Check the box's log; restart the unit if it is stuck (the standby on the API box covers meanwhile).",
        });
        stalledTold = true;
        pages++;
      } else if (!stalled && stalledTold) {
        ctx.alerts.resolved({ headline: "the prover is finishing its rounds again", users: "Prices are fetched and posted as usual; any price it missed meanwhile pages on its own." });
        stalledTold = false;
      }
      // the indexer's targets the prover never logged (where this box runs the indexer)
      const listed = o.indexed?.(nowS - PROOF_WINDOW, nowS - FETCH_PAGE_S) ?? [];
      if (listed.length) {
        const have = db.query<{ n: number }, [string, number]>("SELECT COUNT(*) AS n FROM proof_target WHERE oracle = ? AND tau = ?");
        for (const x of listed) {
          const k = key(x.oracle, x.tau);
          if (neverSeenTold.has(k) || have.get(x.oracle.toLowerCase(), x.tau)!.n > 0) continue;
          neverSeenTold.add(k);
          const pair = names.pairOfOracle(x.oracle);
          ctx.alerts.error({
            headline: `the prover never saw the price for ${clock(x.tau)}${pair ? ` on ${pair}` : ""}`,
            what: "The indexer lists that second as a price a ticket waits on, unproven, and this box's prover has no record of it.",
            users: `Unless it is proven within ${secs(Math.max(0, PROOF_WINDOW - (nowS - x.tau)))}, its tickets refund less the forfeit.`,
            todo: "Check that the prover knows the market (its log lists the v4 markets it watches) and that the keeper box sees it.",
            links: [names.oracle(x.oracle)],
          });
          pages++;
        }
        if (neverSeenTold.size > 2_000) neverSeenTold = new Set([...neverSeenTold].slice(-1_000));
      }
      const healthy = !stalled && pages === 0;
      if (o.healthchecks) void o.healthchecks.ping("prover", healthy ? "success" : "fail", healthy ? `ok, ${hb?.open ?? 0} open` : `${pages} page(s)${stalled ? ", prover stalled" : ""}`);
      return { note: `${rows.length} logged target(s), ${pages} page(s)${stalled ? ", prover stalled" : ""}` };
    },
  };
}

/** kv "prover.heartbeat": the prove lane's last finished round, for prove-watch and /health. */
export interface ProverHeartbeat {
  at: number;
  chain_ts: number;
  block: number | null;
  markets: number;
  open: number;
  last_fetch_at: number | null;
  last_post_at: number | null;
  last_miss: { oracle: Address; tau: number; outcome: "missed" | "lost"; at: number } | null;
  /** Targets missed or lost since the box started. */
  misses: number;
  base_fee_above_ceiling: boolean;
}

/** The open targets, for /health and the CLI. */
export function openTargets(db: Database, sinceTau: number): { oracle: string; tau: number; kind: string; outcome: string | null }[] {
  return db.query<{ oracle: string; tau: number; kind: string; outcome: string | null }, [number]>("SELECT oracle, tau, kind, outcome FROM proof_target WHERE tau >= ? ORDER BY tau").all(sinceTau);
}

/** ETH as text, for alerts. */
export const ethText = (wei: bigint) => `${formatEther(wei)} HYPE`;
