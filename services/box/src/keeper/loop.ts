// The keeper runs its chores in lanes. A chore that throws is logged and its lane goes on. Under DRY_RUN
// a send is logged instead of made. Each lane has its own loop, so a slow log scan never holds back a send.
//
// New here:
// - a chore registry: the ops chores (chores.ts), the market chores (work.ts: the market list, retire, execute, the
//   deadline alerts, collectFees, the keeper's own claims), the listing chores and the governance alerts;
// - lanes. The send lane holds every chore that sends and names no lane (retire, execute, collect-fees, claim) and
//   runs on its own short cadence (KEEPER_SEND_MS); the listing chores share the listings lane; every other chore runs
//   in a lane of its own at KEEPER_LOOP_MS (or its own everyMs), so it neither waits for the others nor makes them
//   wait. A chore may name its lane, and a module may
//   declare one (`registry.lane({ name, loopMs })`): a prover that posts within seconds gets a lane of its own. The
//   signer keeps one nonce order across lanes;
// - per-chore cadence (everyMs) and timeouts, and catch-up: a chore that returns nextInMs runs again that soon, even
//   when its everyMs is longer, until it stops asking;
// - one run of a chore at a time: a run that outlives its timeout keeps the chore's place until it settles, and
//   later rounds report the chore as a timeout ("still running") meanwhile, so a hung chore keeps failing rounds;
// - health by time, per lane: a lane is failing once its last good round is older than max(3 min, 3 × its period + the
//   sum of its chores' timeouts), a round still running included. Healthchecks gets success while no lane is failing and
//   /fail while one is, at most once a minute each unless the state changes; ops get one alert when a lane starts
//   failing and one when it recovers, so rounds every few seconds never make them flap. Rejected sends alert too;
// - a record of lane rounds in SQLite: every failed round and every round that sent, and one a minute otherwise;
// - a gas cap per lane: each send reserves its gas limit before it is signed, and a send past the cap is refused
//   ("capped"), dry runs included, so a dry run plans what a live round would send. The send lane's cap
//   (KEEPER_ROUND_GAS_CAP) is a rolling 60 s budget, the ceiling the old minute-long round had, however often its
//   rounds run; other lanes' caps are per round. A call whose own limit is above the cap is "oversize": no budget could
//   take it;
// - pipelined sends: ctx.submit signs and broadcasts at the next nonce without waiting for the receipt, so a chore
//   sends a batch and then awaits the receipts together (ctx.send waits for its own);
// - a sending chore fails its round when it tried to send and every send was refused (rejected or oversize), so a
//   keeper that cannot send (no ETH, a fee cap under the base fee, a stuck nonce) fails its rounds, pings Healthchecks
//   /fail and alerts, rather than reporting healthy rounds that send nothing.
// DRY_RUN is on unless set to 0. A chore that sends fails its round when it would run live without a Signer
// (signer.ts).

import type { Database } from "bun:sqlite";
import type { Alerts } from "../alerts/alerts";
import { plainError } from "../alerts/format";
import type { Healthchecks } from "../alerts/healthchecks";
import type { Kv } from "../db/schema";
import { errorMessage, type Logger } from "../log";
import type { BoundRpc } from "../rpc/logs";
import { sleep, stringify } from "../util";

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export interface TxIntent {
  /** What the transaction does, for logs and alerts, e.g. "execute 0x12…ab (fill matured tickets)". */
  label: string;
  to: Address;
  data: Hex;
  value?: bigint;
  /** The gas limit, from the chore's own estimate (headroom included). It counts against the round's gas cap. */
  gas?: bigint;
  /** The most a gas unit may cost (the lane's ceiling, set by the loop): the signer prices below it, replacements too. */
  maxFee?: bigint;
  /**
   * A last-chance send (keeper/lift.ts): the loop holds maxFee to its lane's lift ceiling instead of its normal one, and
   * the signer prices it at maxFee. On a lane with no lift it is an ordinary send.
   */
  lift?: boolean;
  /**
   * A send that must land (owner, 2026-11-10): a price that tickets, a due freeze or a retiring market wait on, or the
   * no-op that makes its block. The lane's rolling gas budget never holds it (it still counts in it), and a last-chance
   * lift of it is priced at its own maxFee, not held to any lift ceiling, on every lane.
   */
  mustLand?: boolean;
  /**
   * The priority fee per gas the send tips (Elysium orders transactions by priority fee): none on an ordinary send, the
   * box's last-chance tip on a relayed round near the end of its post window (config.ts `elysium.tip`). Never above the
   * send's fee cap.
   */
  tipWei?: bigint;
}

export type SendOutcome =
  | { status: "dry-run" }
  | { status: "sent"; hash: Hex }
  | { status: "rejected"; reason: string }
  /** Refused before signing: the round's gas cap would be passed. Later sends this round are refused too. */
  | { status: "capped"; reason: string }
  /** Refused before signing: the call's own gas limit is above the round's cap, so no round can take it. */
  | { status: "oversize"; reason: string };

/** A send handed to the signer: what came of the broadcast, and the outcome once its receipt is in. */
export interface Submission {
  /** "submitted" (broadcast, at its nonce), or already the final outcome (a dry run, or refused before or at signing). */
  readonly first: { status: "submitted"; hash: Hex } | SendOutcome;
  /** "sent" once mined, "rejected" when it reverted or was refused; the same as `first` when that is final. */
  readonly done: Promise<SendOutcome>;
}

/** A broadcast transaction: its hash, and its receipt to come (the hash once mined; throws when it reverted). */
export interface Broadcast {
  readonly hash: Hex;
  readonly mined: Promise<Hex>;
}

/**
 * Signs and sends keeper transactions (signer.ts: fee cap, nonce handling, receipts). `send` resolves with the hash
 * once the transaction is mined, and throws when it was refused or reverted. `submit`, when the signer has it, resolves
 * once the transaction is broadcast at the next nonce, so several can be in flight in nonce order.
 */
export interface Signer {
  readonly address: Address;
  send(tx: TxIntent, signal: AbortSignal): Promise<Hex>;
  submit?(tx: TxIntent, signal: AbortSignal): Promise<Broadcast>;
  /** A lane round that may send begins: the signer reads its fee cap again (once per round). */
  newRound?(): void;
  /** For /health: sends in flight, the next nonce (null before the first send) and how long the oldest has waited. */
  status?(): { readonly inFlight: number; readonly nextNonce: number | null; readonly oldestMs: number | null };
}

export interface ChoreContext {
  readonly chore: string;
  /** The lane the chore runs in. */
  readonly lane: string;
  readonly dryRun: boolean;
  /** RPC at keeper priority. */
  readonly rpc: BoundRpc;
  /** RPC at a background priority (the indexer's), for bulk reads such as long log scans. */
  readonly bulkRpc: BoundRpc;
  readonly db: Database;
  readonly kv: Kv;
  readonly log: Logger;
  readonly alerts: Alerts;
  /** Aborts on shutdown or when the chore's time is up. */
  readonly signal: AbortSignal;
  /** The round's gas cap, if any: a send whose own limit is above it comes back "oversize". */
  readonly roundGasCap: bigint | undefined;
  now(): number;
  /** Signs, sends and waits for the receipt. */
  send(tx: TxIntent): Promise<SendOutcome>;
  /** Reserves the gas, signs at the next nonce and broadcasts; `done` settles once the receipt is in. */
  submit(tx: TxIntent): Promise<Submission>;
}

export interface ChoreResult {
  note?: string;
  /** Run again this soon, ahead of everyMs and the lane's cadence (catch-up). */
  nextInMs?: number;
}

export interface Chore {
  readonly name: string;
  /** Minimum time between runs. Default: every round of its lane. */
  readonly everyMs?: number;
  /** Time budget per run. Default 30 s. */
  readonly timeoutMs?: number;
  /** The chore may send transactions, so it refuses to run live without a signer. */
  readonly sends?: boolean;
  /** The lane it runs in. Default: "send" for a chore that sends, else a lane of its own, named after it. */
  readonly lane?: string;
  run(ctx: ChoreContext): Promise<ChoreResult | void>;
}

/** A lane's cadence and gas cap. Lanes nobody declares get the keeper's defaults. */
export interface LaneSpec {
  readonly name: string;
  /** Time between the lane's rounds; a chore's everyMs or nextInMs may wake it sooner. */
  readonly loopMs?: number;
  /** Gas one round of the lane may reserve. Default: the keeper's roundGasCap. */
  readonly roundGasCap?: bigint;
  /** Count the cap over a rolling window this long instead of per round. Default: 60 s for the send lane, else none. */
  readonly capWindowMs?: number;
  /** The most a send of this lane pays a gas unit (gas.ts). Default: the keeper's maxFeeWei. */
  readonly maxFeeWei?: bigint;
  /** The most a last-chance send (TxIntent.lift) of this lane pays a gas unit (PROVER_LIFT_MAX_GWEI). Unset: no lift. */
  readonly liftMaxFeeWei?: bigint;
}

export const SEND_LANE = "send";

/** A lane in words for the ops alerts: what it does, and what its failing means for users. */
export function laneWords(name: string): { what: string; users: string } {
  const prices = "A ticket whose price is not proven within 120 s of its second refunds less the forfeit; the prover's own alarm says so per price.";
  const none = "No user is affected directly.";
  switch (name) {
    case SEND_LANE:
      return { what: "market work (fills, refunds, retires, fee collection)", users: "Tickets wait to fill or refund until it recovers; nothing is lost while they wait." };
    case "prove":
      return { what: "price posting", users: prices };
    case "prove-fetch":
      return { what: "price fetching", users: prices };
    case "prove-watch":
      return { what: "price alarm", users: "Late prices are not reported until it recovers." };
    case "prove-markets":
      return { what: "new-market check", users: "A market listed meanwhile is picked up from the market list instead, a little later." };
    case "burn":
      return { what: "burn", users: "No ticket is affected: burns wait." };
    case "listings":
      return { what: "stock listings", users: "New stock markets wait to be listed." };
    case "governance":
      return { what: "governance watch", users: "Timelock and Safe changes are not reported until it recovers." };
    case "markets":
      return { what: "market list", users: "A market listed meanwhile waits for the keeper to see it." };
    case "forfeit-watch":
      return { what: "forfeit check", users: "Forfeits are not checked or reported until it recovers." };
    case "deadlines":
      return { what: "silence-deadline check", users: none };
    default:
      return { what: `${name} task`, users: none };
  }
}

/** The lane a chore runs in. */
export const laneOf = (c: Pick<Chore, "name" | "lane" | "sends">): string => c.lane ?? (c.sends ? SEND_LANE : c.name);

export interface ChoreReport {
  name: string;
  outcome: "ok" | "error" | "timeout" | "skipped";
  ms: number;
  sent: number;
  note?: string;
}

export interface RoundReport {
  /** The lane, or "all" for runOnce's round of every chore. */
  lane: string;
  startedAt: number;
  ms: number;
  ok: boolean;
  dryRun: boolean;
  chores: ChoreReport[];
  nextInMs: number;
}

export interface LaneStatus {
  name: string;
  loopMs: number;
  chores: string[];
  lastRoundAt: number | null;
  lastOkAt: number | null;
  failedRounds: number;
  /** No good round for longer than staleMs (a round still running counts). */
  failing: boolean;
  staleMs: number;
}

export interface KeeperStatus {
  running: boolean;
  dryRun: boolean;
  loopMs: number;
  rounds: number;
  lastRoundAt: number | null;
  /** The last round that settled while no lane was failing. */
  lastOkAt: number | null;
  /** No lane is failing now. */
  healthy: boolean;
  chores: string[];
  lanes: LaneStatus[];
}

const NAME = /^[a-z][\w-]{0,47}$/;

export class ChoreRegistry {
  readonly #chores: Chore[] = [];
  readonly #lanes = new Map<string, LaneSpec>();

  register(...chores: Chore[]): this {
    for (const c of chores) {
      if (!NAME.test(c.name)) throw new Error(`bad chore name "${c.name}"`);
      if (c.lane !== undefined && !NAME.test(c.lane)) throw new Error(`bad lane name "${c.lane}"`);
      if (this.#chores.some((x) => x.name === c.name)) throw new Error(`duplicate chore "${c.name}"`);
      this.#chores.push(c);
    }
    return this;
  }

  /** Declares a lane's cadence or gas cap (a later declaration of the same lane replaces it). */
  lane(spec: LaneSpec): this {
    if (!NAME.test(spec.name)) throw new Error(`bad lane name "${spec.name}"`);
    if (spec.loopMs !== undefined && !(spec.loopMs > 0)) throw new Error(`lane ${spec.name}: loopMs must be positive`);
    this.#lanes.set(spec.name, spec);
    return this;
  }

  list(): readonly Chore[] {
    return this.#chores;
  }

  laneSpec(name: string): LaneSpec | undefined {
    return this.#lanes.get(name);
  }
}

export interface KeeperOptions {
  registry: ChoreRegistry;
  rpc: BoundRpc;
  /** RPC for bulk reads (log scans); default `rpc`. */
  bulkRpc?: BoundRpc;
  db: Database;
  kv: Kv;
  log: Logger;
  alerts: Alerts;
  healthchecks?: Healthchecks;
  dryRun: boolean;
  /** The cadence of every lane but the send lane (KEEPER_LOOP_MS). */
  loopMs: number;
  /** The send lane's cadence (KEEPER_SEND_MS): how soon a due execute goes out. Default 5 s. */
  sendLoopMs?: number;
  /** Floor for catch-up (nextInMs). Default 2 s. */
  minLoopMs?: number;
  /** Up to this fraction added to every sleep. Default 0.1. */
  jitter?: number;
  signer?: Signer | null;
  now?: () => number;
  /** The shortest time without a good round before a lane counts as failing. Default 3 min. */
  minStaleMs?: number;
  /** Healthchecks pings of the same kind at most this often. Default 60 s. */
  pingEveryMs?: number;
  /** Rejected sends in a row (per chore) before an alert. Default 3. */
  rejectedSendsAlert?: number;
  /**
   * On stop, how long to wait for a chore that outlived its timeout (it has the abort signal) and for Healthchecks pings
   * still being sent. Default 5 s.
   */
  stopGraceMs?: number;
  /** Gas (the sends' limits, summed) one lane round may spend; a send past it is refused as "capped". Default: no cap. */
  roundGasCap?: bigint;
  /** A good lane round that sent nothing is recorded at most this often. Default 60 s. */
  recordEveryMs?: number;
  /** The fee ceiling of lanes that declare none (KEEPER_MAX_FEE_GWEI). Default: none (the signer's cap alone). */
  maxFeeWei?: bigint;
}

/** One chore run's sends: made, made or dry-run, and refused (rejected or oversize), with the last refusal. */
interface SendTally {
  sent: number;
  moved: number;
  refused: number;
  reason: string;
}

interface Lane {
  readonly name: string;
  readonly loopMs: number;
  readonly cap: bigint | undefined;
  /** The most its sends pay a gas unit. */
  readonly maxFee: bigint | undefined;
  /** The most its last-chance sends pay a gas unit; undefined: no lift. */
  readonly liftMaxFee: bigint | undefined;
  /** The cap counts over this rolling window; undefined: per round. */
  readonly capWindowMs: number | undefined;
  readonly chores: Chore[];
  /** Gas reserved by sends (dry runs included): this round's, or the window's. */
  reserved: { at: number; gas: bigint }[];
  failedRounds: number;
  last: RoundReport | null;
  lastOkAt: number | null;
  recordedAt: number | null;
  /** Ops were told the lane is failing (and are told once when it recovers). */
  told: boolean;
}

/**
 * The intent as the signer gets it: its maxFee at most the lane's ceiling (the lane's lift ceiling for a last-chance
 * send on a lane that has one), the lane's ceiling when it names none; a lift the lane does not offer is dropped.
 */
export function priced(intent: TxIntent, lane: { readonly maxFee: bigint | undefined; readonly liftMaxFee: bigint | undefined }): TxIntent {
  // a must-land send's lift is priced at its own fee, with no lift ceiling (TxIntent.mustLand)
  const unbounded = intent.lift === true && intent.mustLand === true && intent.maxFee !== undefined;
  const lifted = unbounded || (intent.lift === true && lane.liftMaxFee !== undefined);
  const ceiling = unbounded ? intent.maxFee : lifted ? lane.liftMaxFee : lane.maxFee;
  const maxFee = intent.maxFee === undefined ? ceiling : ceiling !== undefined && intent.maxFee > ceiling ? ceiling : intent.maxFee;
  const { lift: _, maxFee: __, mustLand: ___, ...rest } = intent;
  return { ...rest, ...(maxFee !== undefined ? { maxFee } : {}), ...(lifted ? { lift: true } : {}) };
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export class KeeperLoop {
  readonly #o: KeeperOptions;
  readonly #now: () => number;
  readonly #stop = new AbortController();
  readonly #lastRun = new Map<string, number>();
  /** Chores catching up: the delay they asked for (nextInMs), which overrides everyMs until they stop asking. */
  readonly #hurry = new Map<string, number>();
  readonly #rejects = new Map<string, number>();
  readonly #told = new Set<string>();
  /** Runs that have not settled yet, by chore: a timed-out run keeps going until it notices the abort. */
  readonly #running = new Map<string, Promise<unknown>>();
  /** Healthchecks pings not delivered or given up yet: a round never waits on one, but stop() does. */
  readonly #pings = new Set<Promise<unknown>>();
  readonly #lanes = new Map<string, Lane>();
  readonly #insert;
  #loops: Promise<void>[] | null = null;
  #rounds = 0;
  #lastRoundAt: number | null = null;
  #lastOkAt: number | null = null;
  /** Since when the keeper runs: a lane's age without a good round counts from here before its first one. */
  readonly #since: number;
  #lastPing: { kind: "success" | "fail"; at: number } | null = null;

  constructor(o: KeeperOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#since = this.#now();
    this.#insert = o.db.query<unknown, [number, number, number, number, string, string]>(
      "INSERT INTO keeper_rounds (started_at, ms, dry_run, ok, chores, lane) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const c of o.registry.list()) {
      const name = laneOf(c);
      let lane = this.#lanes.get(name);
      if (!lane) {
        const spec = o.registry.laneSpec(name);
        const loopMs = spec?.loopMs ?? (name === SEND_LANE ? (o.sendLoopMs ?? 5_000) : o.loopMs);
        lane = {
          name,
          loopMs,
          cap: spec?.roundGasCap ?? o.roundGasCap,
          maxFee: spec?.maxFeeWei ?? o.maxFeeWei,
          liftMaxFee: spec?.liftMaxFeeWei,
          capWindowMs: spec?.capWindowMs ?? (name === SEND_LANE ? 60_000 : undefined),
          chores: [],
          reserved: [],
          failedRounds: 0,
          last: null,
          lastOkAt: null,
          recordedAt: null,
          told: false,
        };
        this.#lanes.set(name, lane);
      }
      lane.chores.push(c);
    }
  }

  start(): void {
    if (this.#loops) return;
    const o = this.#o;
    const lanes = [...this.#lanes.values()];
    o.log.info("keeper started", {
      dry_run: o.dryRun,
      lanes: lanes.map((l) => `${l.name}(${l.loopMs / 1000}s: ${l.chores.map((c) => c.name).join(",")})`).join(" ") || "-",
    });
    this.#loops = lanes.map((l) => this.#run(l));
  }

  async stop(): Promise<void> {
    this.#stop.abort(new Error("keeper stopping"));
    if (this.#loops) await Promise.all(this.#loops);
    if (this.#running.size === 0 && this.#pings.size === 0) return;
    // a run that outlived its timeout has the abort signal too: give it a moment to finish what it is doing. The last
    // rounds' pings get the same moment, so none outlives stop() (it used to: a ping and its 1 s retry kept going after
    // stop, and in the tests landed on a later test's fake)
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.#running.values(), ...this.#pings]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.#o.stopGraceMs ?? 5_000);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  status(): KeeperStatus {
    return {
      running: this.#loops !== null && !this.#stop.signal.aborted,
      dryRun: this.#o.dryRun,
      loopMs: this.#o.loopMs,
      rounds: this.#rounds,
      lastRoundAt: this.#lastRoundAt,
      lastOkAt: this.#lastOkAt,
      healthy: ![...this.#lanes.values()].some((l) => this.#failing(l, this.#now())),
      chores: this.#o.registry.list().map((c) => c.name),
      lanes: [...this.#lanes.values()].map((l) => ({
        name: l.name,
        loopMs: l.loopMs,
        chores: l.chores.map((c) => c.name),
        lastRoundAt: l.last?.startedAt ?? null,
        lastOkAt: l.lastOkAt,
        failedRounds: l.failedRounds,
        failing: this.#failing(l, this.#now()),
        staleMs: this.#staleMs(l),
      })),
    };
  }

  async #run(lane: Lane): Promise<void> {
    const o = this.#o;
    while (!this.#stop.signal.aborted) {
      let wait = lane.loopMs;
      try {
        const r = await this.runLane(lane.name);
        wait = r?.nextInMs ?? this.#untilDue(lane);
      } catch (err) {
        o.log.error("keeper round failed", { lane: lane.name, err: errorMessage(err) });
      }
      try {
        await sleep(Math.round(wait * (1 + (o.jitter ?? 0.1) * Math.random())), this.#stop.signal);
      } catch {
        break;
      }
    }
    if (lane === [...this.#lanes.values()][0]) o.log.info("keeper stopped");
  }

  /** When the lane's next chore is due, from now. */
  #untilDue(lane: Lane): number {
    const now = this.#now();
    let at = Number.POSITIVE_INFINITY;
    for (const c of lane.chores) at = Math.min(at, this.#dueAt(c, lane, now));
    // a catch-up's delay is floored at minLoopMs where it is asked for; a lane faster than that keeps its own cadence
    return Math.max(Math.min(this.#o.minLoopMs ?? 2_000, lane.loopMs), Math.min(lane.loopMs, at - now));
  }

  #dueAt(c: Chore, lane: Lane, now: number): number {
    const last = this.#lastRun.get(c.name);
    if (last === undefined) return now;
    return last + this.#period(c, c.everyMs ?? lane.loopMs);
  }

  /** A chore's time between runs: its usual one, or sooner while it catches up (nextInMs beats everyMs). */
  #period(c: Chore, usual: number): number {
    const h = this.#hurry.get(c.name);
    return h === undefined ? usual : Math.min(h, usual);
  }

  /** One round of one lane: its due chores, in registration order. Null when nothing was due. */
  async runLane(name: string): Promise<RoundReport | null> {
    const lane = this.#lanes.get(name);
    if (!lane) throw new Error(`no lane "${name}"`);
    const startedAt = this.#now();
    const due = lane.chores.filter((c) => {
      const last = this.#lastRun.get(c.name);
      return last === undefined || startedAt >= this.#dueAt(c, lane, startedAt);
    });
    if (due.length === 0) return null;
    if (lane.capWindowMs === undefined) lane.reserved = [];
    if (due.some((c) => c.sends)) this.#o.signer?.newRound?.();
    const reports: ChoreReport[] = [];
    for (const chore of due) {
      if (this.#stop.signal.aborted) break;
      reports.push(await this.#runChore(chore, lane, startedAt));
    }
    const report = this.#report(name, startedAt, reports);
    report.nextInMs = this.#untilDue(lane);
    this.#settle(report, [lane]);
    return report;
  }

  /**
   * One run of one chore by name, now, whatever its schedule (a launch-day tool's step: scripts/launch-batch.ts runs
   * listings-launch until every launch feed has its market). Its lane's gas budget applies as in a round.
   */
  async runChore(name: string): Promise<ChoreReport> {
    const chore = this.#o.registry.list().find((c) => c.name === name);
    if (!chore) throw new Error(`no chore "${name}"`);
    const lane = this.#lanes.get(laneOf(chore))!;
    if (lane.capWindowMs === undefined) lane.reserved = [];
    if (chore.sends) this.#o.signer?.newRound?.();
    const startedAt = this.#now();
    const r = await this.#runChore(chore, lane, startedAt);
    this.#settle(this.#report(lane.name, startedAt, [r]), [lane]);
    return r;
  }

  /** One round of every due chore, in registration order, whatever its lane (the CLI's keeper-once and the tests). */
  async runOnce(): Promise<RoundReport> {
    const o = this.#o;
    const startedAt = this.#now();
    for (const l of this.#lanes.values()) if (l.capWindowMs === undefined) l.reserved = [];
    if (o.registry.list().some((c) => c.sends)) o.signer?.newRound?.();
    const reports: ChoreReport[] = [];
    const touched = new Map<Lane, ChoreReport[]>();
    for (const chore of o.registry.list()) {
      if (this.#stop.signal.aborted) break;
      const lane = this.#lanes.get(laneOf(chore))!;
      const last = this.#lastRun.get(chore.name);
      if (last !== undefined && startedAt < last + this.#period(chore, chore.everyMs ?? 0)) continue;
      const r = await this.#runChore(chore, lane, startedAt);
      reports.push(r);
      touched.set(lane, [...(touched.get(lane) ?? []), r]);
    }
    const report = this.#report("all", startedAt, reports);
    const minLoop = o.minLoopMs ?? 2_000;
    report.nextInMs = o.loopMs;
    for (const r of reports) {
      const h = this.#hurry.get(r.name);
      if (h !== undefined && this.#lastRun.get(r.name) === startedAt) report.nextInMs = Math.min(report.nextInMs, Math.max(minLoop, h));
    }
    this.#settle(report, [...touched.keys()], touched);
    return report;
  }

  #report(lane: string, startedAt: number, chores: ChoreReport[]): RoundReport {
    const ok = chores.every((r) => r.outcome === "ok" || r.outcome === "skipped");
    return { lane, startedAt, ms: this.#now() - startedAt, ok, dryRun: this.#o.dryRun, chores, nextInMs: this.#o.loopMs };
  }

  async #runChore(chore: Chore, lane: Lane, startedAt: number): Promise<ChoreReport> {
    const o = this.#o;
    if (this.#running.has(chore.name)) {
      // never two runs of one chore at once (nonces, sends): wait until the earlier run settles
      return { name: chore.name, outcome: "timeout", ms: 0, sent: 0, note: "still running from an earlier round" };
    }
    if (chore.sends && !o.dryRun && !o.signer) {
      // live with nothing to sign with: a misconfiguration, so the round fails (and alerts) rather than passing
      if (!this.#told.has(chore.name)) o.log.warn("chore sends but no signer is configured; not run", { chore: chore.name });
      this.#told.add(chore.name);
      return { name: chore.name, outcome: "error", ms: 0, sent: 0, note: "no signer (KEEPER_PRIVATE_KEY) while DRY_RUN is off" };
    }
    this.#lastRun.set(chore.name, startedAt);
    this.#hurry.delete(chore.name);
    const t0 = this.#now();
    const timeoutMs = chore.timeoutMs ?? 30_000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([this.#stop.signal, timeout]);
    const tally: SendTally = { sent: 0, moved: 0, refused: 0, reason: "" };
    const ctx = this.#context(chore.name, lane, signal, tally);
    const run = (async () => chore.run(ctx))();
    this.#running.set(chore.name, run);
    const settled = () => {
      if (this.#running.get(chore.name) === run) this.#running.delete(chore.name);
    };
    run.then(settled, settled);
    try {
      const res = await Promise.race([run, untilAborted(signal)]);
      if (res?.nextInMs !== undefined) this.#hurry.set(chore.name, Math.max(o.minLoopMs ?? 2_000, res.nextInMs));
      if (tally.refused > 0 && tally.moved === 0) {
        // it had work to send and none of it went: the round is not healthy
        const note = `every send refused (${tally.refused}): ${tally.reason}${res?.note ? `; ${res.note}` : ""}`.slice(0, 200);
        o.log.warn("chore failed", { chore: chore.name, err: note });
        return { name: chore.name, outcome: "error", ms: this.#now() - t0, sent: 0, note };
      }
      return { name: chore.name, outcome: "ok", ms: this.#now() - t0, sent: tally.sent, ...(res?.note ? { note: res.note.slice(0, 200) } : {}) };
    } catch (err) {
      const timedOut = timeout.aborted && !this.#stop.signal.aborted;
      const note = timedOut ? `no result within ${timeoutMs} ms` : errorMessage(err).slice(0, 200);
      o.log.warn("chore failed", { chore: chore.name, err: note });
      return { name: chore.name, outcome: timedOut ? "timeout" : "error", ms: this.#now() - t0, sent: tally.sent, note };
    }
  }

  /**
   * How long a lane may go without a good round: max(3 min, 3 × its period + the sum of its chores' timeouts). A lane
   * runs its chores one after another, so a round that ends well may take all of them.
   */
  #staleMs(l: Lane): number {
    const period = Math.min(...l.chores.map((c) => c.everyMs ?? l.loopMs));
    const timeouts = l.chores.reduce((t, c) => t + (c.timeoutMs ?? 30_000), 0);
    return Math.max(this.#o.minStaleMs ?? 180_000, 3 * period + timeouts);
  }

  /** No good round for longer than its staleMs; before its first one, counted from the keeper's start. */
  #failing(l: Lane, now: number): boolean {
    return now - (l.lastOkAt ?? this.#since) > this.#staleMs(l);
  }

  /**
   * Records the round (every failed one, every one that sent, one a minute otherwise), moves the lanes' state, tells
   * ops once when a lane starts failing and once when it recovers, and pings Healthchecks for the keeper as a whole:
   * success while no lane is failing, /fail while one is.
   */
  #settle(r: RoundReport, lanes: Lane[], byLane?: Map<Lane, ChoreReport[]>) {
    const o = this.#o;
    this.#rounds++;
    this.#lastRoundAt = r.startedAt;
    const sent = r.chores.some((c) => c.sent > 0);
    const record = r.lane === "all" || !r.ok || sent || lanes.some((l) => l.recordedAt === null || r.startedAt - l.recordedAt >= (o.recordEveryMs ?? 60_000));
    if (record) {
      try {
        this.#insert.run(r.startedAt, r.ms, r.dryRun ? 1 : 0, r.ok ? 1 : 0, stringify(r.chores), r.lane);
        for (const l of lanes) l.recordedAt = r.startedAt;
      } catch (err) {
        o.log.warn("keeper round not recorded", { err: errorMessage(err) });
      }
    }
    const now = this.#now();
    for (const lane of lanes) {
      const chores = byLane?.get(lane) ?? r.chores;
      const ok = chores.every((c) => c.outcome === "ok" || c.outcome === "skipped");
      lane.last = { ...r, lane: lane.name, chores, ok };
      if (ok) {
        lane.failedRounds = 0;
        // as of the round's end: a long round that ended well is a fresh good round
        lane.lastOkAt = now;
      } else lane.failedRounds++;
    }
    const all = [...this.#lanes.values()];
    for (const lane of all) {
      const failing = this.#failing(lane, now);
      const minutes = Math.round((now - (lane.lastOkAt ?? this.#since)) / 60_000);
      if (failing && !lane.told) {
        lane.told = true;
        const bad = lane.last?.chores.filter((c) => c.outcome === "error" || c.outcome === "timeout") ?? [];
        const w = laneWords(lane.name);
        o.alerts.warn({
          headline: `the keeper's ${w.what} has failed for ${minutes} min`,
          what: `None of its rounds has finished cleanly for ${minutes} min${bad.length ? ` (${bad.map((c) => (c.outcome === "timeout" ? `${c.name} ran out of time` : `${c.name} failed${c.note ? `: ${plainError(c.note)}` : ""}`)).join("; ")})` : ""}. It keeps retrying.`,
          users: w.users,
          todo: "No action needed if it recovers; a Resolved line follows when it does. If not, check the box's log.",
          detail: `lane ${lane.name}${bad.length ? `: ${bad.map((c) => `${c.name} ${c.outcome}${c.note ? ` ${c.note}` : ""}`).join("; ")}` : ""}`,
        });
      } else if (!failing && lane.told) {
        lane.told = false;
        o.alerts.resolved({ headline: `the keeper's ${laneWords(lane.name).what} is working again`, users: "Its waiting work goes ahead." });
      }
    }
    const summary = all
      .filter((l) => l.last)
      .map((l) => `${l.name}: ${l.last!.chores.map((c) => `${c.name}:${c.outcome}`).join(" ") || "nothing due"}`)
      .join("; ");
    if (all.some((l) => this.#failing(l, now))) this.#ping("fail", summary);
    else {
      this.#lastOkAt = r.startedAt;
      this.#ping("success", summary || "nothing due");
    }
  }

  /**
   * Pings without holding up the round; stop() waits for the pings still in flight. Healthchecks.ping never throws.
   * The same kind at most every pingEveryMs; a change of kind at once (it can only come as fast as a lane's staleMs).
   */
  #ping(kind: "success" | "fail", summary: string): void {
    const now = this.#now();
    const last = this.#lastPing;
    if (last && last.kind === kind && now - last.at < (this.#o.pingEveryMs ?? 60_000)) return;
    this.#lastPing = { kind, at: now };
    const p = this.#o.healthchecks?.ping("keeper", kind, summary);
    if (!p) return;
    this.#pings.add(p);
    void p.finally(() => this.#pings.delete(p));
  }

  #context(chore: string, lane: Lane, signal: AbortSignal, tally: SendTally): ChoreContext {
    const o = this.#o;
    const log = o.log.child(chore);
    const refused = (reason: string, label: string): SendOutcome => {
      tally.refused++;
      tally.reason = reason;
      const n = (this.#rejects.get(chore) ?? 0) + 1;
      this.#rejects.set(chore, n);
      log.warn(`send rejected: ${label}`, { reason, in_a_row: n });
      if (n === (o.rejectedSendsAlert ?? 3)) {
        o.alerts.warn({
          headline: `the keeper's sends keep being refused (${n} in a row)`,
          what: `The node refused its last ${n} sends: ${plainError(reason)}. The last one: ${label}.`,
          users: "The work they carry waits; it is tried again each round.",
          todo: "Check the keeper's balance and the network's gas price.",
          detail: `${chore}: ${reason}`,
        });
      }
      return { status: "rejected", reason };
    };
    const mined = (tx: TxIntent, hash: Hex): SendOutcome => {
      this.#rejects.set(chore, 0);
      tally.sent++;
      tally.moved++;
      log.info(`sent ${tx.label}`, { hash });
      return { status: "sent", hash };
    };
    const submit = async (intent: TxIntent): Promise<Submission> => {
      const final = (s: SendOutcome): Submission => ({ first: s, done: Promise.resolve(s) });
      const tx = priced(intent, lane);
      const gas = tx.gas ?? 0n;
      if (lane.cap !== undefined && gas > lane.cap) {
        const reason = `${tx.label} needs a gas limit of ${gas}, above the round's cap of ${lane.cap}`;
        log.info(`oversize ${tx.label}`, { gas, cap: lane.cap });
        tally.refused++;
        tally.reason = reason;
        return final({ status: "oversize", reason });
      }
      const now = this.#now();
      if (lane.capWindowMs !== undefined) lane.reserved = lane.reserved.filter((x) => now - x.at < lane.capWindowMs!);
      const used = lane.reserved.reduce((t, x) => t + x.gas, 0n);
      if (lane.cap !== undefined && used + gas > lane.cap && intent.mustLand !== true) {
        const per = lane.capWindowMs !== undefined ? `${lane.capWindowMs / 1000} s gas budget` : "round's gas cap";
        const reason = `the ${per} of ${lane.cap} would be passed (${used} reserved, ${gas} more)`;
        log.info(`capped ${tx.label}`, { gas, reserved: used });
        return final({ status: "capped", reason });
      }
      // reserved before anything is signed; a send refused before its broadcast gives it back, one that went out keeps it
      // (for the round, or the window)
      const reservation = { at: now, gas };
      lane.reserved.push(reservation);
      const release = () => {
        lane.reserved = lane.reserved.filter((x) => x !== reservation);
      };
      if (o.dryRun) {
        log.info(`DRY ${tx.label}`, { to: tx.to, selector: tx.data.slice(0, 10), value: tx.value ?? 0n, gas });
        tally.moved++;
        return final({ status: "dry-run" });
      }
      const signer = o.signer;
      if (!signer) throw new Error("no keeper signer is configured (KEEPER_PRIVATE_KEY)");
      if (!signer.submit) {
        // a signer without a pipeline: one send at a time, to its receipt
        try {
          return final(mined(tx, await signer.send(tx, signal)));
        } catch (err) {
          return final(refused(errorMessage(err), tx.label));
        }
      }
      let b: Broadcast;
      try {
        b = await signer.submit(tx, signal);
      } catch (err) {
        // not broadcast (refused, or a nonce still pending ahead of it): nothing of the budget was spent
        release();
        return final(refused(errorMessage(err), tx.label));
      }
      const done = b.mined.then(
        (hash) => mined(tx, hash),
        (err: unknown) => refused(errorMessage(err), tx.label),
      );
      return { first: { status: "submitted", hash: b.hash }, done };
    };
    return {
      chore,
      lane: lane.name,
      dryRun: o.dryRun,
      rpc: o.rpc,
      bulkRpc: o.bulkRpc ?? o.rpc,
      db: o.db,
      kv: o.kv,
      log,
      alerts: o.alerts,
      signal,
      roundGasCap: lane.cap,
      now: this.#now,
      submit,
      send: async (tx) => (await submit(tx)).done,
    };
  }
}
