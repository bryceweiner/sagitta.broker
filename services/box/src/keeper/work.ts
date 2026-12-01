// The market chores (core.md §11.1), each a Chore in the loop's registry. retire, execute, collect-fees and claim run in
// the send lane, in that order every round (every KEEPER_SEND_MS); markets and deadlines each run in a lane of their own:
// - markets: the market list (markets.ts: the indexer, else the factory's MarketCreated logs), and the lists of any more
//   sources (`extra`: the V4MarketFactory's markets on Robinhood Chain; on Elysium every factory version's markets, from
//   the Registry's MarketRegistered events, so a version the timelock adds later is executed, retired, collected and
//   claimed as the record's own);
// - retire: retire() every market whose needsWork().retirable is set (a sunset, a blocked coin, a feed switched off);
// - execute: execute(maxTickets, keeper) every market with a matured ticket, a lost ticket to refund, a reading ready
//   while a ticket or the retire barrier waits (barrier ≠ 0), or (a Feed or V4 market) a silence to freeze, oldest
//   barrier first (§11.1 chore 1). An idle market (barrier 0) is left to its users' trades and pokes: no keeper idle
//   readings (decision 2). A silent Pool market is never executed, even with tickets due: the execute would settle them
//   and then freeze it Silent, which two writes to its pool still avert (V2F-06). A silent V4 market's freeze can't be
//   averted (its barrier's target is past its proof window, Pending or Lost, C9; or a due loss-run freeze has no ticket
//   left to settle, B1), so it is executed even when that pays less than its gas: its holders then exit at the frozen
//   NAV without waiting on anyone else;
// - deadlines: alerts ops when a barrier has waited 6 days with no reading (V2F-06, V2F-07);
// - collect-fees: collectFees() where accruedBurn is worth the gas;
// - claim: claim(keeper) of the keeper's own owed bounties on each market.
// Every call is simulated first (eth_call from the keeper) and never sent when it reverts, then
// estimated (an execute that rolls an epoch costs ~260k more, §11.1 5a). On mainnet a bounty-paying call
// goes out only when its simulated bounty covers the estimated gas at the current price plus a margin; claims and fee
// collections follow the same rule, above their minimums. A v4 execute counts everything it credits the keeper: its
// bounty, and the proof fees of each price the keeper posted itself that it applies (the Market credits a price's poster
// when an execute applies it, whoever executes), read as owed(keeper) before and after the call in one simulation. Two
// calls go out regardless: retire and a Sunset market's executes until it freezes ("promptly", §11.1 chore 3). A Feed
// market's backlog is walked unpaid when a waiting ticket is worth at least feedTicketWei (§11.1 chore 1), within a
// rolling day's gas budget (KEEPER_WAIVER_BUDGET_ETH, keeper/spend.ts): its sends' receipts are counted against it, and
// ops are told once when it is spent and once when it frees. Staging sends whatever it finds (requireProfit off).
// The standby (KEEPER_ROLE=standby) acts on a market's retire, execute or fee collection only once it has stayed due, in
// the same state, for its delay (STANDBY_EXEC_DELAY_MS), and says so: an hourly fee collection is held to its next run,
// so the standby collects only what the keeper box left for a whole cycle.
// Bounded per round: maxSends per chore, execute(maxTickets) per call, and the loop's round gas cap. An execute whose
// own gas limit is above that cap goes again with half the tickets, down to one; a call that still does not fit, or
// keeps reverting in simulation, alerts once it has done so for STUCK_ALERT_MS (3 min).
// Cheap while nothing changes: a market's outcome that sent nothing (it reverts, it does not pay, it is too small, it
// does not fit) is kept for a minute, keyed by what needsWork() (or owed) said, and the call is simulated and estimated
// again only when that changes or the minute is up; the markets' views and the gas price are read once a minute. The
// send lane runs every few seconds, and re-simulating every due-but-unsent market each round would spend the
// official endpoint's whole rate on failover.
// Pipelined: each chore takes its due markets in windows of the sends it has left; a window's calls are simulated and
// estimated four at a time, then sent in order (the signer gives them consecutive nonces, each reserving its gas
// before it is signed), and their receipts are awaited together. A call that left work behind (Progress.more) goes
// again in the next window, once its receipt is in.
//
// The chores: execute(maxTickets, keeper), as §11.1 says, so one call takes up to 64 tickets and pays one reading's
// base gas, where poke() takes 16; the fee sweep (collectFees); the sim-then-send; retire; the deadline alerts; and the
// keeper's own claims (a bounty is credited to `owed`).
// Not here yet: the pool touch (§11.1 chore 2, a V3 position of the keeper's own) and reclaim (chore 5).

import {
  MarketKind,
  MarketStatus,
  type SagittaDeployment,
  type UnsignedTx,
  type Work,
  marketAbi,
  short,
  tx as build,
  txContext,
  TicketKind,
} from "@sagitta/sdk";
import { decodeFunctionResult, formatEther, type Hex } from "viem";
import { type AlertText, plainError, secs, when } from "../alerts/format";
import type { KeeperChain, MarketFacts } from "./chain";
import type { Address, Chore, ChoreContext, ChoreResult, SendOutcome, Submission } from "./loop";
import type { MarketDirectory } from "./markets";
import { recordSpend, SpendCap } from "./spend";
import type { Kv } from "../db/schema";
import type { RegistryMarkets } from "../signer/chain";

/**
 * One more market list the chores act on (MarketChoreOptions.sources): the markets known so far, and the refresh the
 * markets chore runs.
 */
export interface MarketSource {
  list(kv: Kv): Address[];
  refresh(ctx: ChoreContext): Promise<{ markets: readonly Address[]; added: readonly Address[]; via: string; cursor: number; caughtUp: boolean }>;
}

/**
 * Every factory version's markets (Elysium): the Registry's MarketRegistered events, as signer/chain.ts RegistryMarkets
 * keeps them for the relay and the watchdog, so a factory version the timelock adds later is executed, retired,
 * collected and claimed as the record's own factory is. A refresh reads on toward the safe head (`safeLag` below the
 * chain head) and shares a scan already in flight.
 */
export function registrySource(registered: Pick<RegistryMarkets, "markets" | "refresh" | "cursor">, safeLag: number): MarketSource {
  return {
    list: () => registered.markets(),
    async refresh(ctx) {
      const before = new Set(registered.markets());
      const head = Number(BigInt(await ctx.rpc.call<Hex>("eth_blockNumber", [], { signal: ctx.signal })));
      const caughtUp = await registered.refresh(ctx.rpc, head - safeLag, ctx.signal);
      const markets = registered.markets();
      return { markets, added: markets.filter((m) => !before.has(m)), via: "registry", cursor: registered.cursor, caughtUp };
    },
  };
}

export interface KeeperPolicy {
  /** The keeper's address: every simulation's sender, every execute's beneficiary and every claim's `to`. */
  keeper: Address;
  /** Send a call only when what it pays covers its gas plus marginBps (mainnet); off: send whatever is due (staging). */
  requireProfit: boolean;
  marginBps: number;
  /** execute(maxTickets): 1 to 64. */
  maxTickets: number;
  /** Sends per chore per round. */
  maxSends: number;
  minClaimWei: bigint;
  minCollectWei: bigint;
  /** A Feed backlog is walked unpaid when a waiting ticket is worth at least this. */
  feedTicketWei: bigint;
  /**
   * The gas those unpaid Feed executes may spend over a rolling 24 h (KEEPER_WAIVER_BUDGET_ETH): reached, a big ticket
   * waits for a paying call. Unset: no budget.
   */
  waiverBudgetWei?: bigint | null;
  /**
   * The gas of one relayed post (RelayedFeed.post with one signature, about 75,000 as a transaction): a Feed market's
   * execute pays for the round the keeper posted for it too, so its bounty is weighed against both (Elysium: no reading
   * fee, the executor bounty covers the post; docs/decisions.md, "Reading fee"). Unset or 0: the execute's gas alone.
   */
  postGas?: bigint;
  /** Alert when a barrier has waited this long with no reading. Default 6 days (MAX_WAIT freezes at 7). */
  silenceAlertSec?: number;
  /** Default 1 h. */
  collectEveryMs?: number;
  /** Default 1 h. */
  claimEveryMs?: number;
  /**
   * The standby's delay (KEEPER_ROLE=standby, design §7.2): a retire, an execute or a fee collection goes out only once
   * its market has stayed due, in the same state, this long (drawn from [min, max] ms per market), and says so. Unset: at
   * once (the primary).
   */
  standbyDelayMs?: readonly [number, number];
  /** The standby's jitter (tests fix it). */
  random?: () => number;
}

export interface MarketChoreOptions {
  /** With multicall3 set. */
  deployment: SagittaDeployment;
  directory: MarketDirectory;
  /**
   * More factories' market lists, each with the chain its scan reads (the V4MarketFactory's: the indexer's Registry rows
   * name its markets under its own factory, and its MarketCreated logs are its own). The chores act on all of them.
   */
  extra?: readonly { directory: MarketDirectory; chain: (ctx: ChoreContext) => KeeperChain }[];
  /** More market lists of any other kind (on Elysium, every factory version's: `registrySource`). The chores act on them too. */
  sources?: readonly MarketSource[];
  /** The chain as a chore sees it (sdkChain on the live chain, a fake in the tests). */
  chain: (ctx: ChoreContext) => KeeperChain;
  policy: KeeperPolicy;
}

// ── what is due (pure; the tests and the live dry run check these against needsWork) ──

/** retire() is open. */
export const retireDue = (w: Work): boolean => w.retirable;

/** A reading is ready that matures the barrier (a ticket or the retire). Idle markets (barrier 0) are left. */
export const readingDue = (w: Work): boolean => w.readingReady && w.barrier !== 0;

/** Worth a look at the market's kind for an execute: anything needsWork says an execute would act on. */
export const executeCandidate = (w: Work): boolean => w.executable || w.lost || w.silent || readingDue(w);

/**
 * An execute fills matured tickets, refunds a lost one, applies a ready reading, or freezes a silent Feed or V4 market.
 * A silent market of any other kind (a Pool, or one whose kind is unknown) is never executed, whatever else is due:
 * needsWork reads `silent` at the barrier after the due tickets, so the execute would settle them and then freeze it.
 */
export const executeDue = (w: Work, kind: number | undefined): boolean =>
  w.silent ? kind === MarketKind.Feed || kind === MarketKind.V4 : w.executable || w.lost || readingDue(w);

/**
 * A silent V4 market: nothing averts its freeze. Its barrier's target is past its proof window, Pending or Lost (C9), or
 * a due loss-run freeze has no ticket left to settle (B1). So the keeper sends the execute whatever it pays: the freeze
 * lets every holder exit at the frozen NAV, and anyone may make the call.
 */
export const silentV4 = (w: Work, kind: number | undefined): boolean => w.silent && kind === MarketKind.V4;

/** A silent Pool market: two writes to its pool avert the freeze (V2F-06), so the keeper never executes it. */
export const silentPool = (w: Work, kind: number | undefined): boolean => w.silent && kind === MarketKind.Pool;

/** A barrier waiting with no reading ready (tickets before it may be due: needsWork reads the barrier after them). */
export const waiting = (w: Work): boolean => w.barrier !== 0 && !w.lost && !w.readingReady;

/**
 * Whether `value` pays for `cost` under the policy: always when no profit is required. `post` is the cost of the relayed
 * round the call applies (a Feed execute's: the keeper posted it, and the bounty is all that pays for it), counted with
 * the call's own.
 */
export function worthIt(p: Pick<KeeperPolicy, "requireProfit" | "marginBps">, value: bigint, cost: bigint, post = 0n): boolean {
  return !p.requireProfit || value * 10_000n >= (cost + post) * BigInt(10_000 + p.marginBps);
}

/** What one market chore would do this round, for the live dry run's check. */
export interface PlannedWork {
  retire: Address[];
  execute: Address[];
  /** Silent Pool markets the keeper leaves for a touch. */
  skipSilent: Address[];
  collect: Address[];
}

/** The markets each chore acts on, from needsWork() and each market's kind. */
export function plan(markets: readonly Address[], work: ReadonlyMap<Address, Work>, kinds: ReadonlyMap<Address, number>, p: Pick<KeeperPolicy, "minCollectWei">): PlannedWork {
  const out: PlannedWork = { retire: [], execute: [], skipSilent: [], collect: [] };
  for (const m of markets) {
    const w = work.get(m);
    if (!w) continue;
    if (retireDue(w)) out.retire.push(m);
    if (executeDue(w, kinds.get(m))) out.execute.push(m);
    if (silentPool(w, kinds.get(m))) out.skipSilent.push(m);
    if (w.accruedBurn > 0n && w.accruedBurn >= p.minCollectWei) out.collect.push(m);
  }
  return out;
}

// ── one attempt: simulate, estimate, weigh, send ──

interface Reading {
  /** What the call pays the keeper (a bounty, a claim) or moves (fees to the BurnVault). */
  value: bigint;
  /** The call left work behind (Progress.more). */
  more: boolean;
}

interface Attempt {
  market: Address;
  label: string;
  tx: UnsignedTx;
  read(data: Hex): Reading;
  /** Sent whatever it pays. */
  duty?: boolean;
  /** Below this the call is not worth making at all. */
  minValue?: bigint;
  /**
   * Asked only when what read() says pays less than the gas: everything the call credits the keeper (a v4 execute's
   * proof fees besides its bounty), or null when that cannot be read.
   */
  credits?: () => Promise<bigint | null>;
  /** Asked only when the call pays less than its gas: a reason to send it anyway, or null. */
  waive?: () => Promise<string | null>;
  /** A waived send of this call is under this budget: held while it is spent, its gas counted against it. */
  budget?: SpendCap | null;
  /** The same call over less work, tried when this one's gas limit is above the round's cap. */
  shrink?: () => Attempt;
  /** What the call's outcome depends on (needsWork(), owed): an outcome that sent nothing stands while this holds. */
  state?: string;
  /** The call applies a relayed round the keeper posted (a Feed execute): its post's gas is weighed with its own. */
  posts?: boolean;
}

type Outcome =
  | { kind: "sent" | "dry-run"; value: bigint; more: boolean }
  | { kind: "reverts"; why: string }
  | { kind: "uneconomic"; value: bigint; cost: bigint }
  | { kind: "small"; value: bigint }
  | { kind: "capped" | "rejected" | "oversize"; why: string };

const progress = (fn: "execute") => (data: Hex): Reading => {
  const p = decodeFunctionResult({ abi: marketAbi, functionName: fn, data });
  return { value: p.bounty, more: p.more };
};
const amount = (fn: "claim" | "collectFees") => (data: Hex): Reading => ({ value: decodeFunctionResult({ abi: marketAbi, functionName: fn, data }), more: false });

/** Calls simulated and estimated at once. */
const PREPARE_CONCURRENCY = 4;
/** How long an outcome that sent nothing stands for an unchanged market, and how long views and the gas price serve. */
export const MEMO_MS = 60_000;
/** A call that keeps reverting in simulation (or not fitting the gas cap) alerts once it has done so this long. */
export const STUCK_ALERT_MS = 3 * 60_000;

/** A market's needsWork() as a key. */
const workKey = (w: Work | undefined): string => (w ? JSON.stringify(w, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : "-");

/** An attempt ready to send: the transaction with its gas limit, and what the simulation said it does. */
interface Ready {
  a: Attempt;
  limit: bigint;
  reading: Reading;
  /** Sent unpaid under a budget: its estimated cost (gas limit × the gas price) is held against it until its receipt counts. */
  waived?: { cap: SpendCap; wei: bigint };
}

/** Runs `fn` over `items`, `limit` at a time; results in order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

/** Outcomes that sent nothing, by chore and market, with the state they hold for. */
type Memo = Map<string, { state: string; at: number; out?: Outcome; ready?: Ready }>;
/** A revert (or oversize) streak: when it began, and whether ops were told. */
type Streak = { since: number; n: number; told: boolean };

/** Per chore run: the gas price once, the outcome counts, and revert streaks across runs. */
class Run {
  readonly counts = new Map<Outcome["kind"], number>();
  sends = 0;
  /** Work was left for lack of sends this round (maxSends, or a call's `more`): the next round comes sooner. */
  pending = false;

  constructor(
    readonly ctx: ChoreContext,
    readonly chain: KeeperChain,
    readonly policy: KeeperPolicy,
    readonly streaks: Map<string, Streak>,
    readonly shared: Shared,
    readonly memo: Memo,
  ) {}

  /** The round's gas cap refused a send: nothing more this round, and no hurry to the next. */
  get capped(): boolean {
    return (this.counts.get("capped") ?? 0) > 0;
  }

  get full(): boolean {
    return this.sends >= this.policy.maxSends || this.capped;
  }

  /** Before each market: false once the chore may send no more, noting the work left. */
  room(): boolean {
    if (!this.full) return true;
    if (!this.capped) this.pending = true;
    return false;
  }

  /** The gas price, read once a minute (across runs). */
  price(): Promise<bigint> {
    const c = this.shared.price;
    if (c && this.ctx.now() - c.at < MEMO_MS) return c.value;
    const value = this.chain.gasPrice();
    this.shared.price = { at: this.ctx.now(), value };
    value.catch(() => {
      if (this.shared.price?.value === value) this.shared.price = null;
    });
    return value;
  }

  /** The sends this chore may still make this round. */
  get left(): number {
    return this.capped ? 0 : Math.max(0, this.policy.maxSends - this.sends);
  }

  /**
   * Takes `next()`'s attempts in windows of the sends left: each window prepared PREPARE_CONCURRENCY at a time, sent in
   * order, its receipts awaited together. `again` gives an attempt to repeat after a sent one (its call left work),
   * which goes first in the next window. Work left for lack of sends marks the run pending.
   */
  async batches(queue: Attempt[], again?: (a: Attempt, out: Outcome) => Attempt | null): Promise<void> {
    while (queue.length > 0) {
      if (!this.room()) return;
      const window = queue.splice(0, this.left);
      const ready = await mapLimit(window, PREPARE_CONCURRENCY, (a) => this.#prepare(a));
      const subs: { a: Attempt; out: Promise<Outcome>; ready?: Ready; key?: string }[] = [];
      let stop = false;
      for (const r of ready) {
        if (stop) {
          // the round's gas cap refused an earlier send: nothing more this round (a waived one's hold is given back)
          if ("waived" in r && r.waived && !this.ctx.dryRun) r.waived.cap.release(r.waived.wei);
          queue.unshift(r.a);
          continue;
        }
        if (!("limit" in r)) {
          subs.push({ a: r.a, out: Promise.resolve(r.out) });
          continue;
        }
        const sub = await this.#submit(r);
        if (sub.first.status === "capped") stop = true;
        subs.push({ a: r.a, out: sub.done.then((d) => this.#outcome(d, r.reading)), ready: r, key: `${this.ctx.chore}:${window[ready.indexOf(r)]!.market}` });
      }
      const outs = await Promise.all(subs.map((x) => x.out));
      const repeat: Attempt[] = [];
      subs.forEach((x, i) => {
        const out = outs[i]!;
        const first = window[ready.findIndex((r) => r === x.ready)];
        // a dry run that would send: kept (from when it was read) for MEMO_MS
        if (out.kind === "dry-run" && x.ready && x.key && first?.state !== undefined && this.memo.get(x.key)?.ready !== x.ready) {
          this.memo.set(x.key, { state: first.state, at: this.#inputsAt(x.a.market), ready: x.ready });
        }
        if (out.kind === "sent") this.#touched(x.a.market);
        this.#record(x.a, out);
        const next = again?.(x.a, out);
        if (next) repeat.push(next);
      });
      queue.unshift(...repeat);
      if (stop) {
        this.room();
        return;
      }
    }
  }

  async attempt(first: Attempt): Promise<Outcome> {
    const r = await this.#prepare(first);
    if (!("limit" in r)) {
      this.#record(r.a, r.out);
      return r.out;
    }
    const sub = await this.#submit(r);
    const out = this.#outcome(await sub.done, r.reading);
    if (out.kind === "sent") this.#touched(r.a.market);
    this.#record(r.a, out);
    return out;
  }

  /** Submits a ready call; a waived one's cost is counted against its budget (#countWaived). */
  async #submit(r: Ready): Promise<Submission> {
    let sub: Submission;
    try {
      sub = await this.ctx.submit({ label: r.a.label, to: r.a.tx.to, data: r.a.tx.data, value: r.a.tx.value, gas: r.limit });
    } catch (err) {
      if (r.waived && !this.ctx.dryRun) r.waived.cap.release(r.waived.wei);
      throw err;
    }
    if (r.waived) this.#countWaived(r.waived, sub);
    return sub;
  }

  /**
   * A waived send: its estimate, held against the budget since it was weighed, stays held until its receipt's cost
   * (gasUsed × effectiveGasPrice, a reverted one's too) is counted; with no receipt, the estimate is counted,
   * provisionally (the prover-fees chore corrects it once the receipt shows). A send refused before its broadcast spends
   * nothing and gives its hold back; a dry run held nothing.
   */
  #countWaived(w: { cap: SpendCap; wei: bigint }, sub: Submission): void {
    if (this.ctx.dryRun) return;
    const first = sub.first;
    const hash = first.status === "submitted" || first.status === "sent" ? first.hash : null;
    if (!hash) {
      w.cap.release(w.wei);
      return;
    }
    const { db } = this.ctx;
    void sub.done
      .then(async (d) => {
        const wei = await this.chain.txCost(hash).catch(() => null);
        if (wei !== null) recordSpend(db, "waiver", wei, this.ctx.now(), hash);
        else if (d.status === "sent") recordSpend(db, "waiver", w.wei, this.ctx.now(), hash, true);
      })
      .catch((err: unknown) => this.ctx.log.debug("a waived execute's cost could not be counted", { hash, err: err instanceof Error ? err.message : String(err) }))
      .finally(() => w.cap.release(w.wei));
  }

  #outcome(sent: SendOutcome, reading: Reading): Outcome {
    if (sent.status === "capped" || sent.status === "rejected" || sent.status === "oversize") return { kind: sent.status, why: sent.reason };
    return { kind: sent.status, value: reading.value, more: reading.more };
  }

  /**
   * Simulates and estimates, shrinking a call too big for any round: ready to send, or why not. An outcome that sent
   * nothing for the same market in the same state within MEMO_MS stands without a call.
   */
  async #prepare(first: Attempt): Promise<Ready | { a: Attempt; out: Outcome }> {
    const key = `${this.ctx.chore}:${first.market}`;
    const m = this.memo.get(key);
    if (m && first.state !== undefined && m.state === first.state && this.ctx.now() - m.at < MEMO_MS) {
      if (m.out) return { a: first, out: m.out };
      // a dry run that would have sent: the same call again, through the gas cap and the DRY log, with no new reads
      if (m.ready && this.ctx.dryRun) return m.ready;
    }
    const r = await this.#prepareFresh(first);
    if (!("limit" in r) && first.state !== undefined && (["reverts", "uneconomic", "small", "oversize"] as const).includes(r.out.kind as never)) {
      this.memo.set(key, { state: first.state, at: this.#inputsAt(first.market), out: r.out });
    } else this.memo.delete(key);
    return r;
  }

  /** When the oldest input an outcome for `market` rests on was read (the cached gas price, the market's views). */
  #inputsAt(market: Address): number {
    let at = this.ctx.now();
    if (this.shared.price && this.shared.price.at < at) at = this.shared.price.at;
    const f = this.shared.facts.get(market);
    if (f && f.at < at) at = f.at;
    return at;
  }

  /** The keeper sent to `market`: its state moved, so its cached views and every chore's kept outcome for it go. */
  #touched(market: Address): void {
    this.shared.facts.delete(market);
    for (const k of [...this.memo.keys()]) if (k.endsWith(`:${market}`)) this.memo.delete(k);
  }

  async #prepareFresh(first: Attempt): Promise<Ready | { a: Attempt; out: Outcome }> {
    let a = first;
    let out = await this.#check(a);
    // too big for any round: the same call over less work, until it fits or cannot shrink
    while ("kind" in out && out.kind === "oversize" && a.shrink) {
      this.ctx.log.info(`${a.label}: its gas limit is above the round's cap; trying less`, { why: out.why });
      a = a.shrink();
      out = await this.#check(a);
    }
    return "kind" in out ? { a, out } : { a, ...out };
  }

  #record(a: Attempt, out: Outcome): void {
    this.counts.set(out.kind, (this.counts.get(out.kind) ?? 0) + 1);
    const key = `${this.ctx.chore}:${a.market}`;
    // a call that cannot go, round after round, alerts once it has kept failing for STUCK_ALERT_MS (rounds come every
    // few seconds: a count of rounds would alert within seconds)
    if (out.kind === "reverts" || out.kind === "oversize") {
      const k = `${key}:${out.kind}`;
      const now = this.ctx.now();
      const st = this.streaks.get(k) ?? { since: now, n: 0, told: false };
      st.n++;
      this.streaks.set(k, st);
      if (out.kind === "reverts" && st.n === 1) this.ctx.log.info(`skip ${a.label}: the simulation reverts`, { why: out.why });
      if (!st.told && st.n >= 3 && now - st.since >= STUCK_ALERT_MS) {
        st.told = true;
        const names = this.ctx.alerts.names;
        const verb = a.label.split(" ")[0]!;
        const minutes = secs((now - st.since) / 1000);
        this.ctx.alerts.warn(
          out.kind === "reverts"
            ? {
                headline: `the keeper's ${verb} on ${names.market(a.market)} keeps failing (${minutes})`,
                what: `Every round its simulation reverts${/^[A-Z][A-Za-z0-9]*$/.test(out.why) ? ` with ${out.why}` : `: ${plainError(out.why)}`}, so it is not sent: ${a.label}.`,
                users: stuckUsers(verb),
                todo: "Check the detail line: a market in an unusual state may need a look.",
                detail: out.why,
              }
            : {
                headline: `the keeper's ${verb} on ${names.market(a.market)} is too big for a round (${minutes})`,
                what: `Its gas limit is above the round's gas cap, so it is not sent: ${a.label}.`,
                users: stuckUsers(verb),
                todo: "Raise KEEPER_ROUND_GAS_CAP.",
                detail: out.why,
              },
        );
      }
    }
    for (const k of ["reverts", "oversize"] as const) {
      if (out.kind === k) continue;
      const st = this.streaks.get(`${key}:${k}`);
      if (st?.told) this.ctx.alerts.resolved({ headline: `the keeper's ${a.label.split(" ")[0]} on ${this.ctx.alerts.names.market(a.market)} no longer fails`, users: "The waiting work goes ahead." });
      this.streaks.delete(`${key}:${k}`);
    }
    if (out.kind === "uneconomic") this.ctx.log.debug(`skip ${a.label}: pays ${out.value} wei for ${out.cost} wei of gas`);
    if (out.kind === "sent" || out.kind === "dry-run") {
      this.sends++;
      if (out.kind === "sent") this.shared.sent++;
    }
  }

  async #check(a: Attempt): Promise<Omit<Ready, "a"> | Outcome> {
    const { chain, policy, ctx } = this;
    const sim = await chain.simulate(policy.keeper, a.tx);
    if (!sim.ok) return { kind: "reverts", why: sim.error?.name ?? sim.message };
    let r = a.read(sim.data);
    if (a.minValue !== undefined && r.value < a.minValue) return { kind: "small", value: r.value };
    let gas: bigint;
    try {
      gas = await chain.estimateGas(policy.keeper, a.tx);
    } catch (err) {
      return { kind: "reverts", why: `estimate: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` };
    }
    const price = await this.price();
    const cost = gas * price;
    const post = a.posts ? (policy.postGas ?? 0n) * price : 0n;
    const limit = (gas * 125n) / 100n;
    // what the call credits the keeper beyond what it returns (a v4 execute's own proof fees), asked only when needed
    if (!a.duty && !worthIt(policy, r.value, cost, post) && a.credits) {
      const all = await a.credits().catch(() => null);
      if (all !== null && all > r.value) r = { ...r, value: all };
    }
    let waived: Ready["waived"];
    if (!a.duty && !worthIt(policy, r.value, cost, post)) {
      const why = a.waive ? await a.waive() : null;
      if (!why) return { kind: "uneconomic", value: r.value, cost: cost + post };
      if (a.budget) {
        if (a.budget.check(ctx)) {
          ctx.log.info(`${a.label}: pays less than its gas and is not sent: the day's budget for unpaid Chainlink executes is spent (${why})`);
          return { kind: "uneconomic", value: r.value, cost };
        }
        // held against the budget from now: the calls prepared beside it see it before any of them is sent
        waived = { cap: a.budget, wei: limit * price };
        if (!ctx.dryRun) a.budget.reserve(waived.wei);
      }
      ctx.log.info(`${a.label}: pays less than its gas, sent anyway: ${why}`);
    }
    // a call that can shrink is tried smaller before any send: only a call that cannot reaches the loop as oversize
    if (a.shrink && ctx.roundGasCap !== undefined && limit > ctx.roundGasCap) {
      if (waived && !ctx.dryRun) waived.cap.release(waived.wei);
      return { kind: "oversize", why: `a gas limit of ${limit}, above the round's cap of ${ctx.roundGasCap}` };
    }
    return waived ? { limit, reading: r, waived } : { limit, reading: r };
  }

  note(due: number, extra = ""): ChoreResult {
    const parts = (["sent", "dry-run", "uneconomic", "small", "reverts", "capped", "oversize", "rejected"] as const)
      .filter((k) => this.counts.get(k))
      .map((k) => `${k === "dry-run" ? "would send" : k} ${this.counts.get(k)}`);
    const text = due === 0 ? "nothing due" : `${due} due: ${parts.join(", ") || "none tried"}`;
    return { note: `${text}${extra}`, ...(this.pending ? { nextInMs: 5_000 } : {}) };
  }
}

/** State the chores share: needsWork() read once per round while nothing is sent, and the sends since. */
interface Shared {
  sent: number;
  work: { at: number; sent: number; markets: string; map: Map<Address, Work> } | null;
  /** Each market's last needsWork(), and where the turn of the idle ones stands (readWorkShared). */
  last: Map<Address, Work>;
  idleCursor: number;
  /** The gas price, read at most once a minute. */
  price: { at: number; value: Promise<bigint> } | null;
  /** Market views (kind, status, NAVs), read at most once a minute per market. */
  facts: Map<Address, { at: number; f: MarketFacts }>;
}

/** The views of `markets`, from the cache where it is under a minute old, the rest read in one call. */
async function factsShared(s: Shared, ctx: ChoreContext, chain: KeeperChain, markets: readonly Address[]): Promise<Map<Address, MarketFacts>> {
  const now = ctx.now();
  const stale = markets.filter((m) => {
    const c = s.facts.get(m);
    return !c || now - c.at >= MEMO_MS;
  });
  if (stale.length) for (const [m, f] of await chain.facts(stale)) s.facts.set(m, { at: now, f });
  const out = new Map<Address, MarketFacts>();
  for (const m of markets) {
    const c = s.facts.get(m);
    if (c) out.set(m, c.f);
  }
  return out;
}

/** Shared by the chores of one send-lane round (they run back to back), never into the next round's probe. */
const WORK_TTL_MS = 1_000;

/** Idle markets (and ones never read) whose needsWork() one round reads at most, in turn: two Multicall3 calls. */
export const IDLE_PER_ROUND = 256;

/** A market with nothing for any chore: no ticket or reading waiting, nothing to retire, no fees worth collecting. */
export function idleWork(w: Work, minCollectWei: bigint): boolean {
  return !w.executable && !w.readingReady && !w.lost && !w.silent && !w.retirable && w.barrier === 0 && w.accruedBurn < (minCollectWei > 0n ? minCollectWei : 1n);
}

/**
 * needsWork() for one round's chores. A market that had work at its last read is read every round; idle ones (frozen
 * markets with an empty queue among them) and ones never read share IDLE_PER_ROUND reads a round, the never-read first,
 * then the idle in turn, so the round's reads grow with the markets that have work, not with every market listed. The
 * map holds every market read at least once (its last needsWork()), in `markets` order; the chores act on those.
 */
async function readWorkShared(s: Shared, ctx: ChoreContext, chain: KeeperChain, markets: readonly Address[], minCollectWei = 0n): Promise<Map<Address, Work>> {
  const key = markets.join(",");
  const c = s.work;
  if (c && c.sent === s.sent && c.markets === key && ctx.now() - c.at < WORK_TTL_MS) return c.map;
  const busy: Address[] = [];
  const fresh: Address[] = [];
  const idle: Address[] = [];
  for (const m of markets) {
    const w = s.last.get(m);
    (!w ? fresh : idleWork(w, minCollectWei) ? idle : busy).push(m);
  }
  const take = fresh.slice(0, IDLE_PER_ROUND);
  const room = IDLE_PER_ROUND - take.length;
  if (room > 0 && idle.length > 0) {
    if (idle.length <= room) take.push(...idle);
    else {
      const start = s.idleCursor % idle.length;
      for (let i = 0; i < room; i++) take.push(idle[(start + i) % idle.length]!);
      s.idleCursor = (start + room) % idle.length;
    }
  }
  for (const [m, w] of await chain.work([...busy, ...take])) s.last.set(m, w);
  const live = new Set(markets);
  for (const m of [...s.last.keys()]) if (!live.has(m)) s.last.delete(m);
  const map = new Map<Address, Work>();
  for (const m of markets) {
    const w = s.last.get(m);
    if (w) map.set(m, w);
  }
  s.work = { at: ctx.now(), sent: s.sent, markets: key, map };
  return map;
}

const ALERT_EVERY_MS = 6 * 60 * 60_000;

/** An alert at most every 6 h per key, across restarts (kv). */
function throttledAlert(ctx: ChoreContext, key: string, a: AlertText): void {
  const k = `alert.${key}.at`;
  const last = Number(ctx.kv.get(k) ?? 0);
  if (ctx.now() - last < ALERT_EVERY_MS) return;
  ctx.kv.set(k, String(ctx.now()));
  ctx.alerts.warn(a);
}

/** What a keeper call that cannot go means for users, by its verb. */
function stuckUsers(verb: string): string {
  switch (verb) {
    case "execute":
      return "Tickets on this market wait to fill or refund until it goes through; nothing is lost while they wait.";
    case "retire":
      return "The market keeps taking tickets until it is retired.";
    case "collectFees":
      return "The fees stay in the market until collected; no user is affected.";
    default:
      return "No user is affected: it is the keeper's own claim.";
  }
}

/**
 * The standby's delay (design §7.2): a market is acted on only once it has stayed due, in the same state, for a delay
 * drawn per market from the range. `same` says whether the state it is due in now is still the one first seen.
 */
class StandbyHold {
  readonly #seen = new Map<Address, { key: string; since: number; delay: number }>();
  constructor(
    readonly range: readonly [number, number],
    readonly random: () => number,
  ) {}

  /** The markets of `due` whose delay is over; the rest are held (counted). A market no longer due is forgotten. */
  pass(due: readonly Address[], now: number, key: (m: Address) => string, same: (was: string, is: string) => boolean = (was, is) => was === is): { ready: Address[]; held: number } {
    for (const m of [...this.#seen.keys()]) if (!due.includes(m)) this.#seen.delete(m);
    const [lo, hi] = this.range;
    let held = 0;
    const ready = due.filter((m) => {
      const k = key(m);
      let d = this.#seen.get(m);
      if (!d || !same(d.key, k)) {
        d = { key: k, since: now, delay: Math.round(lo + (hi - lo) * this.random()) };
        this.#seen.set(m, d);
      }
      if (now - d.since >= d.delay) return true;
      held++;
      return false;
    });
    return { ready, held };
  }

  /** When `m` was first seen due in its current state. */
  since(m: Address): number | undefined {
    return this.#seen.get(m)?.since;
  }
}

/** The standby acted: the keeper box left the work undone for the standby's delay. */
function standbyActed(ctx: ChoreContext, label: string, market: Address, since: number | undefined): void {
  const verb = label.split(" ")[0]!;
  ctx.alerts.warn({
    headline: `the standby sent the keeper's ${verb} on ${ctx.alerts.names.market(market)}`,
    what: `It was still due ${secs((ctx.now() - (since ?? ctx.now())) / 1000)} after it fell due, so the keeper box was late and this box (the standby) sent it: ${label}.`,
    users: verb === "execute" ? "No ticket affected: the work is done." : "No user is affected: the work is done.",
    todo: "Check the keeper box: its Healthchecks show which part is down or late.",
  });
}

/** A reason to walk a Feed backlog unpaid: a waiting ticket worth at least feedTicketWei (core.md §11.1). */
async function bigTicket(chain: KeeperChain, f: MarketFacts, minWei: bigint): Promise<string | null> {
  if (f.kind !== MarketKind.Feed) return null;
  for (const t of await chain.tickets(f.address, 64)) {
    const wei = t.kind === TicketKind.Mint ? t.amount : (t.amount * f.navE36[t.side]) / 10n ** 36n;
    if (wei >= minWei) return `ticket ${t.id} is worth ${formatEther(wei)} HYPE`;
  }
  return null;
}

/** The market chores, in their round order. */
export function marketChores(o: MarketChoreOptions): Chore[] {
  const txc = txContext(o.deployment);
  const p = o.policy;
  const shared: Shared = { sent: 0, work: null, price: null, facts: new Map(), last: new Map(), idleCursor: 0 };
  const streaks = new Map<string, Streak>();
  const memo: Memo = new Map();
  const run = (ctx: ChoreContext) => new Run(ctx, o.chain(ctx), p, streaks, shared, memo);
  const known = (ctx: ChoreContext) => {
    const list = o.directory.list(ctx.kv);
    if (!o.extra?.length && !o.sources?.length) return list;
    // one entry per market, whatever case a list keeps it in (the directories keep lowercase)
    const more = [...(o.extra ?? []).flatMap((x) => x.directory.list(ctx.kv)), ...(o.sources ?? []).flatMap((s) => s.list(ctx.kv))];
    return [...new Set([...list, ...more].map((m) => m.toLowerCase() as Address))];
  };
  // the standby: when each market was first seen due in its state, and the delay drawn for it, per chore
  const random = p.random ?? Math.random;
  const hold = p.standbyDelayMs ? { retire: new StandbyHold(p.standbyDelayMs, random), execute: new StandbyHold(p.standbyDelayMs, random), collect: new StandbyHold(p.standbyDelayMs, random) } : null;
  // the Feed waiver's rolling day's budget (one per box: each counts its own key's sends); a budget of 0 sends no
  // unpaid Feed execute at all
  const waiverOff = p.waiverBudgetWei === 0n;
  const waiverCap = p.waiverBudgetWei ? new SpendCap("waiver", p.waiverBudgetWei) : null;
  // the longest-waiting first; a barrier of 0 (none) last
  const age = (w: Work) => w.barrier || Number.MAX_SAFE_INTEGER;
  const byBarrier = (work: Map<Address, Work>) => (a: Address, b: Address) => age(work.get(a)!) - age(work.get(b)!);

  const markets: Chore = {
    name: "markets",
    timeoutMs: 120_000,
    async run(ctx) {
      const r = await o.directory.refresh(o.chain(ctx), ctx.kv, ctx.log, ctx.now());
      for (const m of r.added) ctx.log.info("market found", { market: m, via: r.via });
      const tail = (r.stalled ? ", the serving upstream lags: the cursor waits" : r.caughtUp ? "" : `, catching up to ${r.safeHead}`) + (r.rescanned > 0 ? `, ${r.rescanned} blocks read again` : "");
      let caughtUp = r.caughtUp;
      const more: string[] = [];
      for (const x of [...(o.extra ?? []).map((y) => ({ refresh: (c: ChoreContext) => y.directory.refresh(y.chain(c), c.kv, c.log, c.now()) })), ...(o.sources ?? [])]) {
        const e = await x.refresh(ctx);
        for (const m of e.added) ctx.log.info("market found", { market: m, via: e.via });
        caughtUp &&= e.caughtUp;
        more.push(`+${e.markets.length} via ${e.via} to ${e.cursor}`);
      }
      return { note: `${r.markets.length} markets via ${r.via}, scanned to ${r.cursor}${tail}${more.length ? ` (${more.join(", ")})` : ""}`, ...(caughtUp ? {} : { nextInMs: 5_000 }) };
    },
  };

  const retire: Chore = {
    name: "retire",
    sends: true,
    timeoutMs: 60_000,
    async run(ctx) {
      const r = run(ctx);
      const work = await readWorkShared(shared, ctx, r.chain, known(ctx), p.minCollectWei);
      const all = [...work.keys()];
      let due = all.filter((m) => retireDue(work.get(m)!));
      // the standby retires a market only once it has stayed retirable for its delay
      const held = hold ? hold.retire.pass(due, ctx.now(), () => "retirable") : null;
      if (held) due = held.ready;
      await r.batches(
        due.map((m) => ({ market: m, state: workKey(work.get(m)), label: `retire ${short(m)}`, tx: build.retire(txc, { market: m }), read: () => ({ value: 0n, more: false }), duty: true })),
        (a, out) => {
          if (hold && out.kind === "sent") standbyActed(ctx, a.label, a.market, hold.retire.since(a.market));
          if (out.kind === "sent") {
            ctx.alerts.info({
              headline: `the keeper retired ${ctx.alerts.names.market(a.market)}`,
              what: "Its version, listing, coin or feed is closed, so it is retired.",
              users: "It takes no new tickets and freezes at its next reading; holders exit at the frozen value.",
              todo: "No action needed.",
            });
          }
          return null;
        },
      );
      return r.note(due.length, held?.held ? `; ${held.held} held for the standby delay` : "");
    },
  };

  const execute: Chore = {
    name: "execute",
    sends: true,
    timeoutMs: 120_000,
    async run(ctx) {
      const r = run(ctx);
      const work = await readWorkShared(shared, ctx, r.chain, known(ctx), p.minCollectWei);
      const all = [...work.keys()];
      // kinds matter only for a silent market; facts are read for the candidates alone
      const maybe = all.filter((m) => executeCandidate(work.get(m)!));
      const facts = await factsShared(shared, ctx, r.chain, maybe);
      let due = maybe.filter((m) => executeDue(work.get(m)!, facts.get(m)?.kind)).sort(byBarrier(work));
      // the standby acts on a market only once it has stayed due at the same barrier for its delay
      let held = 0;
      if (hold) {
        const r2 = hold.execute.pass(due, ctx.now(), (m) => {
          const w = work.get(m)!;
          return `${w.barrier}:${w.executable}:${w.lost}:${w.readingReady}:${w.silent}`;
        });
        due = r2.ready;
        held = r2.held;
      }
      // the waiver's budget, read each round: its Resolved goes out once the day's spend drops, whatever is due
      waiverCap?.check(ctx);
      const silent = maybe.filter((m) => silentPool(work.get(m)!, facts.get(m)?.kind));
      for (const m of silent) ctx.log.info(`leave ${short(m)}: a silent pool market freezes only if nobody touches its pool`, work.get(m)!.executable ? { due_tickets: "left to their owners or a touch" } : {});
      // execute(maxTickets, keeper), halved while its gas limit is above the round's cap (down to one ticket); the
      // size that fit is kept for the market's next call this round
      const tickets = new Map<Address, number>();
      const call = (m: Address, n: number): Attempt => {
        const f = facts.get(m)!;
        const w = work.get(m)!;
        const what = w.lost
          ? "refund a lost ticket"
          : w.silent
            ? w.executable
              ? "fill matured tickets, then freeze it (silent)"
              : "freeze it (silent)"
            : w.executable
              ? "fill matured tickets"
              : "apply the reading";
        tickets.set(m, n);
        const tx = build.execute(txc, { market: m, beneficiary: p.keeper, maxTickets: BigInt(n) });
        const v4 = f.kind === MarketKind.V4;
        return {
          market: m,
          state: workKey(w),
          label: `execute ${short(m)} (${what}${n < p.maxTickets ? `, ${n} tickets` : ""})`,
          tx,
          read: progress("execute"),
          duty: f.status === MarketStatus.Sunset,
          // a Feed execute applies the round the keeper posted for it: the bounty pays for both
          posts: f.kind === MarketKind.Feed,
          // a v4 execute also credits the keeper the proof fees of the prices it posted itself (Market._payProofFees)
          ...(v4 ? { credits: () => r.chain.credits(p.keeper, m, p.keeper, tx) } : {}),
          ...(silentV4(w, f.kind)
            ? { waive: async () => "a silent v4 market freezes whoever calls, and its holders exit at the frozen NAV" }
            : waiverOff
              ? {}
              : { waive: () => bigTicket(r.chain, f, p.feedTicketWei), budget: waiverCap }),
          ...(n > 1 ? { shrink: () => call(m, Math.floor(n / 2)) } : {}),
        };
      };
      // a live send that left work behind goes again once its receipt is in; a dry run would only repeat itself
      await r.batches(
        due.map((m) => call(m, p.maxTickets)),
        (a, out) => {
          if (hold && out.kind === "sent") standbyActed(ctx, a.label, a.market, hold.execute.since(a.market));
          return out.kind === "sent" && out.more ? call(a.market, tickets.get(a.market) ?? p.maxTickets) : null;
        },
      );
      return r.note(due.length, `${silent.length ? `; ${silent.length} silent pool market(s) left for a touch` : ""}${held ? `; ${held} held for the standby delay` : ""}${waiverCap?.capped ? "; the day's budget for unpaid Chainlink executes is spent" : ""}`);
    },
  };

  const deadlines: Chore = {
    name: "deadlines",
    everyMs: 10 * 60_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const work = await readWorkShared(shared, ctx, chain, known(ctx), p.minCollectWei);
      const all = [...work.keys()];
      const limit = p.silenceAlertSec ?? 6 * 86_400;
      const nowS = Math.floor(ctx.now() / 1000);
      const old = all.filter((m) => waiting(work.get(m)!) && nowS - work.get(m)!.barrier >= limit);
      if (old.length === 0) return { note: "no barrier near its silence deadline" };
      const facts = await factsShared(shared, ctx, chain, old);
      for (const m of old) {
        const w = work.get(m)!;
        const kind = facts.get(m)?.kind;
        const deadlineS = w.barrier + 7 * 86_400;
        const deadline = when(deadlineS * 1000);
        const days = ((nowS - w.barrier) / 86_400).toFixed(1);
        const market = ctx.alerts.names.market(m);
        const head = `${market} has had no price for ${days} days`;
        const waits = "A ticket or its retire waits on its next price.";
        // a v4 barrier's target is days past its proof window: no proof can reach it, so nothing averts the freeze; a
        // later price proven before the deadline only makes it lost first (a ticket refunded less its forfeit)
        if (kind === MarketKind.V4) {
          throttledAlert(
            ctx,
            `silence.${m}`,
            w.silent
              ? {
                  headline: `${head}: it is past its silence deadline`,
                  what: `${waits} Its price can no longer be proven (a v4 price is provable only within 120 s of its second), so the keeper's execute freezes it Silent (deadline ${deadline}).`,
                  users: "Holders exit at the frozen value; waiting tickets refund.",
                  todo: "No action needed: the freeze is automatic.",
                }
              : {
                  headline: `${head}: it freezes Silent at ${deadline}`,
                  what: `${waits} Its price can no longer be proven, and a later price proven before then makes it lost first.`,
                  users: "Holders exit at the frozen value; a lost ticket refunds less the forfeit.",
                  todo: "No action needed: the freeze is automatic.",
                },
          );
          continue;
        }
        const unless = kind === MarketKind.Pool ? "its pool is written twice in consecutive seconds (a touch)" : "its feed reports";
        throttledAlert(
          ctx,
          `silence.${m}`,
          w.silent
            ? {
                headline: `${head}: it is past its silence deadline`,
                what: `${waits} Its deadline was ${deadline}: any execute freezes it Silent unless ${unless} first.`,
                users: "Holders exit at the frozen value; waiting tickets refund.",
                todo: "No action needed unless the market should stay open; then make sure it gets a price.",
              }
            : {
                headline: `${head}: it freezes Silent at ${deadline}`,
                what: `${waits} It freezes then unless ${unless}.`,
                users: "Holders exit at the frozen value; waiting tickets refund.",
                todo: "No action needed unless the market should stay open; then make sure it gets a price.",
              },
        );
      }
      return { note: `${old.length} barrier(s) near the silence deadline` };
    },
  };

  const collect: Chore = {
    name: "collect-fees",
    sends: true,
    everyMs: p.collectEveryMs ?? 60 * 60_000,
    timeoutMs: 60_000,
    async run(ctx) {
      const r = run(ctx);
      const work = await readWorkShared(shared, ctx, r.chain, known(ctx), p.minCollectWei);
      const all = [...work.keys()];
      const min = p.minCollectWei > 0n ? p.minCollectWei : 1n;
      let due = all.filter((m) => work.get(m)!.accruedBurn >= min);
      // the standby collects a market only once it has stayed uncollected for its delay: its accrued burn never fell
      // (a collect by the keeper box empties it) since it was first seen due, which for this hourly chore is its next run
      const held = hold ? hold.collect.pass(due, ctx.now(), (m) => work.get(m)!.accruedBurn.toString(), (was, is) => BigInt(is) >= BigInt(was)) : null;
      if (held) due = held.ready;
      await r.batches(
        due.map((m) => ({
          market: m,
          state: workKey(work.get(m)),
          label: `collectFees ${short(m)} (${formatEther(work.get(m)!.accruedBurn)} HYPE)`,
          tx: build.collectFees(txc, { market: m }),
          read: amount("collectFees"),
          minValue: min,
        })),
        (a, out) => {
          if (hold && out.kind === "sent") standbyActed(ctx, a.label, a.market, hold.collect.since(a.market));
          return null;
        },
      );
      return r.note(due.length, held?.held ? `; ${held.held} held for the standby delay` : "");
    },
  };

  const claim: Chore = {
    name: "claim",
    sends: true,
    everyMs: p.claimEveryMs ?? 60 * 60_000,
    timeoutMs: 60_000,
    async run(ctx) {
      const r = run(ctx);
      const all = known(ctx);
      if (all.length === 0) return r.note(0);
      const owed = await r.chain.owed(all, p.keeper);
      const min = p.minClaimWei > 0n ? p.minClaimWei : 1n;
      const due = all.filter((m) => (owed.get(m) ?? 0n) >= min);
      await r.batches(
        due.map((m) => ({
          market: m,
          state: `owed:${owed.get(m)!}`,
          label: `claim ${formatEther(owed.get(m)!)} HYPE from ${short(m)}`,
          tx: build.claim(txc, { market: m, to: p.keeper }),
          read: amount("claim"),
          minValue: min,
        })),
      );
      const total = due.reduce((t, m) => t + owed.get(m)!, 0n);
      return r.note(due.length, due.length ? ` (${formatEther(total)} HYPE owed)` : "");
    },
  };

  return [markets, retire, execute, deadlines, collect, claim];
}
