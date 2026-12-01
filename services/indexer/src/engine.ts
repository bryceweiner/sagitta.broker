// The polling indexer: resumable per-source cursors, ≤150-block chunks capped at the serving upstream's own head − 20,
// a reorg check each tick (reorg.ts: the newest ~50 stored hashes by count, plus every chunk end since the last check),
// and one SQLite transaction per chunk so a crash or a failed upstream never leaves a half-written chunk. Replaces Ponder
// (plan P2.2, owner-checklist "Indexer" delta).
//
// Sources are grouped by cursor: every source at the same cursor shares one eth_getLogs call (all their addresses and
// event topics), and a source that starts later or lags (a newly registered pool backfilling) catches up on its own
// until its cursor meets the group's, then rides along. Handlers are synchronous and only write SQLite; all RPC work
// (logs, headers for timestamps, phase discovery in plugin refreshes) happens before the chunk's transaction opens.
//
// With backfill upstreams set, a tick has two passes. The head pass serves every source within `backfillLag` of the
// safe head from the primaries. The backfill pass serves the rest from the backfill upstreams only (the plan's "backfill
// candles only from dRPC or Pinax"), up to backfillLag below the head, where the head pass takes over.
//
// Head first: within a pass, the sources within `headLag` of the cap are served before any source further behind, so
// one far-behind source (a pool backfilling from its listing block) never holds the head sources back; the laggards
// take the rest of the tick's budget. A fold that needs several sources (the Sagitta positions) waits for the slowest
// of them through its own watermark, so the order sources advance in never changes what it folds.
//
// Each chunk is read, then written. The next chunk's reads start while this one's logs are in flight (its end header)
// and run on while this one is written, whenever the next chunk is the same group's continuation; anything that
// changes the plan (a spawned source, a rollback, a quarantine) drops the read-ahead. Timestamp headers (the official
// RPC sends blockTimestamp 0) are read a few at a time. Every chunk's end hash is still read before its logs.
//
// A source whose handler throws is quarantined: the chunk is written without it, so the rest of its group keeps
// advancing, and it retries alone with back-off. status().quarantined lists it, for the box to page on.
//
// An upstream can answer eth_getLogs with fewer logs than the chain holds and nothing else would notice: the hashes the
// reorg check reads still agree. So, with `audit` set, every log a chunk hands a source is noted by (block, log index),
// with the upstream that served the chunk, and once a minute an audit re-reads a closed range (every source past it)
// from an upstream that served none of it, as one filter over every source covering it, and compares the two sets. On
// a mismatch it rolls back to the range's start (the chunks are read again) and reports it (onAudit); a range that
// still disagrees after maxTries rollbacks is reported as given up and passed. Its cost is bounded: at most maxCalls
// eth_getLogs (or the calls one span's addresses need, on the upstream needing fewest) and one eth_blockNumber a run,
// through the same upstreams (the box's limiter), never deeper than `depth` blocks below the lowest cursor (past that it
// skips ahead). Its reads run between ticks; the comparison and any rollback run inside the next tick, so nothing
// writes beside a chunk.
//
// A log filter carries at most maxFilterAddresses addresses (and an upstream's own lower limit): the head group's filter
// grows with every source (each epoch's side tokens), so a larger one is split into several calls of bounded size.

import type { Database } from "./db";
import { jsonText, migrate, migrateCore } from "./db";
import { consoleLogger, type Logger } from "./log";
import { DeepReorgError, eip2935Oracle, findForkPoint, headerOracle, type ForkCheck } from "./reorg";
import { blockNumber, getBlockHeader, getLogs, isBusy, isRangeError, RpcError, type Address, type Hex, type RpcLog, type RpcUpstream } from "./rpc";

/** The default chunk: no eth_getLogs spans more than 150 blocks (OrbitFlare's span), or the upstream's own limit. */
export const MAX_CHUNK = 150;
/** The widest chunk an explicit `chunkSize` may ask for (a local node with sparse logs: the local-stack e2e). */
export const MAX_EXPLICIT_CHUNK = 5_000;

/** A chunk read ahead and not taken within this long (a tick that ended on its budget) is read again. */
const READ_AHEAD_MS = 30_000;

/** A quarantined source's back-off doubles per failure, up to this. */
export const MAX_QUARANTINE_MS = 15 * 60_000;

/** The most addresses one eth_getLogs filter carries by default; a larger set is split into several calls. */
export const MAX_FILTER_ADDRESSES = 250;
/** The widest range one audit call asks for, whatever the upstream allows. */
export const MAX_AUDIT_SPAN = 1_000;

export type AuditOptions = {
  /** How often an audit run starts. Default 60 s. */
  readonly everyMs?: number;
  /** eth_getLogs calls one run may make (besides one eth_blockNumber). Default 4. */
  readonly maxCalls?: number;
  /** How far below the lowest cursor the audit may lag; past it, it skips ahead. Default maxRollback. */
  readonly depth?: number;
  /** Rollbacks of one range before the audit gives up on it (reports it) and moves on. Default 3. */
  readonly maxTries?: number;
};

/** One audit run: the range it compared and what came of it. */
export type AuditReport = {
  readonly at: number;
  readonly from: number;
  readonly to: number;
  /** The upstream re-read, and the ones that served the range's chunks. */
  readonly upstream: string;
  readonly servedBy: readonly string[];
  /** Logs the store took in the range, and logs the audit upstream answered. */
  readonly stored: number;
  readonly found: number;
  /** Logs the audit upstream has and the store lacks, and the reverse (a few of each, and how many). */
  readonly missing: readonly { block: number; logIndex: number }[];
  readonly extra: readonly { block: number; logIndex: number }[];
  readonly missingCount: number;
  readonly extraCount: number;
  /**
   * match: the sets agree (the audit moves on). rollback: they did not; the range is read again. gave-up: they still
   * did not after maxTries rollbacks; passed. skipped: the audit fell more than `depth` behind and jumped ahead.
   * inconclusive: the run failed or a rollback came first; tried again.
   */
  readonly action: "match" | "rollback" | "gave-up" | "skipped" | "inconclusive";
  /** Rollbacks of this range so far. */
  readonly tries: number;
  readonly error?: string;
};

type AuditFilter = { readonly addresses: ReadonlySet<string>; readonly topics: ReadonlySet<string>; readonly start: number; readonly end: number };
type AuditJob = {
  readonly from: number;
  readonly to: number;
  readonly upstream: string;
  readonly servedBy: readonly string[];
  readonly filters: readonly AuditFilter[];
  /** The rollback count when it started: a rollback since voids it. */
  readonly epoch: number;
  done: boolean;
  result: { to: number; logs: IndexedLog[] } | null;
  error: string | null;
};

export type IndexedLog = {
  /** Lowercase. */
  readonly address: Address;
  /** Lowercase. */
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly blockNumber: number;
  readonly blockHash: Hex;
  readonly logIndex: number;
  readonly transactionHash: Hex;
  readonly transactionIndex: number;
  /** Unix seconds: the log's own blockTimestamp where the upstream sends one, else its block header's. */
  readonly timestamp: number;
};

export type SpawnRequest = {
  readonly template: string;
  readonly address: Address;
  /** The block of the log that created the child (a reorg below it removes the child again). */
  readonly createdBlock: number;
  /** First block to index the child from; defaults to createdBlock. */
  readonly startBlock?: number;
  readonly args?: Record<string, unknown>;
};

export interface ChunkContext {
  readonly db: Database;
  readonly fromBlock: number;
  readonly toBlock: number;
  /**
   * Factory pattern: start indexing a template's source at `address`. Persisted and idempotent (one child per template
   * and address). It catches up on its own cursor, from `startBlock`, and then joins the others.
   */
  spawn(child: SpawnRequest): void;
}

export interface LogSource {
  /** Stable and unique: the cursor key. */
  readonly id: string;
  /** Lowercase. */
  readonly addresses: readonly Address[];
  /** Event selectors (lowercase). */
  readonly topic0: readonly Hex[];
  /** First block to index. */
  readonly startBlock: number;
  /** Last block to index, for a source that retires (a superseded Chainlink phase). */
  readonly endBlock?: number;
  /** This source's logs in one chunk, ordered by (block, logIndex). Runs inside the chunk's transaction. */
  handle(logs: readonly IndexedLog[], ctx: ChunkContext): void;
}

export type ChildSource = {
  readonly id: string;
  readonly template: string;
  readonly address: Address;
  readonly startBlock: number;
  readonly createdBlock: number;
  readonly args: Record<string, unknown> | null;
};

export type RefreshContext = {
  readonly db: Database;
  readonly upstream: RpcUpstream;
  /** The serving upstream's head and head − confirmations. */
  readonly head: number;
  readonly safeHead: number;
  /** Unix ms. */
  readonly now: number;
};

export interface IndexerPlugin {
  readonly name: string;
  /** SQL steps, applied once each, in order (db.migrate). */
  readonly migrations?: readonly string[];
  /** Factory-pattern templates, by globally unique name. */
  readonly templates?: Readonly<Record<string, (child: ChildSource) => LogSource>>;
  /** Called once from Indexer.use, after migrations. */
  attach?(db: Database): void;
  /** Async work before each tick's chunks, through that tick's upstream. Failures are logged and retried next tick. */
  refresh?(ctx: RefreshContext): Promise<void>;
  /** The sources to index now. */
  sources(): readonly LogSource[];
  /** Inside the rollback transaction: delete every row above `forkPoint` and rebuild derived state. */
  rollback?(db: Database, forkPoint: number): void;
  /**
   * After a chunk's handlers ran and its cursors moved, inside the chunk's transaction but in a savepoint of its own:
   * folds that need every source's events in global (block, logIndex) order (the Sagitta position fold) read the
   * cursor table and fold what all their sources have reached. A throw rolls back only the fold, which is logged and
   * retried after the next chunk (status().lastFoldError); the chunk itself stays written.
   */
  afterChunk?(ctx: Omit<ChunkContext, "spawn">): void;
}

export type IndexerOptions = {
  readonly db: Database;
  /** In preference order. The first one not cooling down serves the head pass; a failure falls through to the next. */
  readonly upstreams: readonly RpcUpstream[];
  /**
   * Deep history (dRPC or Pinax). When set, sources more than `backfillLag` blocks behind the safe head are served from
   * these only, never from the primaries; if they all fail, those sources wait. The primaries keep serving the rest.
   */
  readonly backfillUpstreams?: readonly RpcUpstream[];
  readonly backfillLag?: number;
  /** toBlock never passes the serving upstream's head minus this. */
  readonly confirmations?: number;
  /** Blocks per eth_getLogs: MAX_CHUNK by default, at most MAX_EXPLICIT_CHUNK when set (and the upstream's maxLogRange). */
  readonly chunkSize?: number;
  /** Sources within this many blocks of a pass's cap are served before any further behind. Default 1,500. */
  readonly headLag?: number;
  /** Block headers read at once for log timestamps. Default 3. */
  readonly headerConcurrency?: number;
  /** Stored hashes re-checked each tick, newest first and by count (the plan's ~50), on top of the links. */
  readonly reorgWindow?: number;
  /** Deepest a fork-point search goes below the newest cursor before giving up (DeepReorgError). */
  readonly maxRollback?: number;
  readonly pollMs?: number;
  /** A tick stops adding chunks after this long, so the loop stays responsive while backfilling. */
  readonly tickBudgetMs?: number;
  readonly maxChunksPerTick?: number;
  readonly upstreamCooldownMs?: number;
  /** A quarantined source's first back-off; it doubles per failure, up to MAX_QUARANTINE_MS. */
  readonly quarantineMs?: number;
  /** Addresses per eth_getLogs filter at most (an upstream's own maxLogAddresses may be lower). Default MAX_FILTER_ADDRESSES. */
  readonly maxFilterAddresses?: number;
  /** The log audit (see the header); unset: off. Off as well with a single upstream: there is no other to ask. */
  readonly audit?: AuditOptions;
  /** Every audit run's report (match, rollback, gave-up, skipped, inconclusive), for the box to alert on. */
  readonly onAudit?: (report: AuditReport) => void;
  readonly log?: Logger;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type BackfillReport = {
  /** The backfill upstream that served, or null when every one failed. */
  readonly upstream: string | null;
  readonly chunks: number;
  readonly logs: number;
  readonly error: string | null;
};

export type TickReport = {
  /** The primary that served the head pass. */
  readonly upstream: string;
  readonly head: number;
  readonly safeHead: number;
  /** Chunks written and logs indexed in this tick, over both passes. */
  readonly chunks: number;
  readonly logs: number;
  /** Every source outside quarantine has reached the safe head. */
  readonly caughtUp: boolean;
  readonly rolledBackTo: number | null;
  /** Blocks between the laggiest cursor and the safe head after the tick. */
  readonly lag: number;
  /** Unix ms the tick ended: a report older than a few poll periods means the loop is stuck. */
  readonly at: number;
  /** The backfill pass, when backfill upstreams are set and a source was far enough behind to need one. */
  readonly backfill: BackfillReport | null;
  readonly ms: number;
};

export type QuarantinedSource = {
  readonly source: string;
  readonly error: string;
  /** Unix ms of the first failure in this run of failures, and of the next retry. */
  readonly since: number;
  readonly retryAt: number;
  readonly failures: number;
};

export class UpstreamInconsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamInconsistencyError";
  }
}

/**
 * Local processing failed (a handler threw, SQLite did, or a plugin hook did): no upstream is to blame, so none cools
 * down. Nothing was written; the error stays in status().lastError until a tick succeeds.
 */
export class HandlerError extends Error {
  constructor(
    readonly source: string,
    override readonly cause: unknown,
    where = `source ${source}`,
  ) {
    super(`${where}: ${errText(cause)}`);
    this.name = "HandlerError";
  }
}

/** A registration problem: a duplicate source id, a source without addresses or topics, or a bad template. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export class AllUpstreamsFailedError extends Error {
  constructor(readonly errors: readonly { upstream: string; error: string; busy?: boolean }[]) {
    super(`every upstream failed: ${errors.map((e) => `${e.upstream}: ${e.error}`).join("; ")}`);
    this.name = "AllUpstreamsFailedError";
  }

  /** Every upstream only lacked capacity (BusyError). */
  get busy(): boolean {
    return this.errors.length > 0 && this.errors.every((e) => e.busy);
  }
}

/**
 * One upstream reports a reorg deeper than maxRollback that no other upstream confirms (each other one disagreed, or
 * none could be asked): that upstream's fault, so it cools down and the next one is tried; the indexer keeps going.
 */
export class UnconfirmedReorgError extends Error {
  constructor(
    readonly upstream: string,
    readonly deep: DeepReorgError,
    readonly disagreed: readonly string[],
  ) {
    super(`${upstream} reports a reorg too deep to roll back (${deep.message}), ${disagreed.length ? `which ${disagreed.join(", ")} does not see` : "and no other upstream could confirm it"}: not acted on`);
    this.name = "UnconfirmedReorgError";
  }
}

/** A stored hash disagrees with what an upstream just served: run the reorg check before anything else. */
class StoredHashConflict extends Error {
  constructor(readonly block: number) {
    super(`stored hash for block ${block} differs from the one just served`);
  }
}

/** Errors that are ours, not the upstream's: they never cool an upstream down or fall through to the next one. */
const isLocal = (err: unknown) => err instanceof DeepReorgError || err instanceof HandlerError || err instanceof ConfigError;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const lowest = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

type Plan = { group: LogSource[]; from: number; to: number };
type Header = { hash: Hex; timestamp: number };
/** A chunk's reads, done before its transaction: the end header (read before the logs) and the logs with timestamps. */
type Fetched = { to: number; end: Header; logs: IndexedLog[]; upstream: string };
/** A chunk read ahead, for the plan that `key` names. */
type ReadAhead = { key: string; at: number; promise: Promise<Fetched> };
/** Chunks written so far in this tick, across upstream attempts and passes (maxChunksPerTick). */
type Budget = { chunks: number };
type Drained = { logs: number; rolledBackTo: number | null };

export class Indexer {
  readonly db: Database;
  private readonly upstreams: readonly RpcUpstream[];
  private readonly backfill: readonly RpcUpstream[];
  private readonly backfillLag: number;
  private readonly confirmations: number;
  private readonly chunkSize: number;
  private readonly headLag: number;
  private readonly headerConcurrency: number;
  private readonly reorgWindow: number;
  private readonly maxRollback: number;
  private readonly pollMs: number;
  private readonly tickBudgetMs: number;
  private readonly maxChunksPerTick: number;
  private readonly cooldownMs: number;
  private readonly quarantineMs: number;
  private readonly maxFilterAddresses: number;
  private readonly audit: Required<AuditOptions> | null;
  private readonly onAudit: ((report: AuditReport) => void) | null;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly plugins: IndexerPlugin[] = [];
  private readonly templates = new Map<string, (child: ChildSource) => LogSource>();
  private children = new Map<string, LogSource>();
  private cursors = new Map<string, number>();
  private readonly coolingUntil = new Map<RpcUpstream, number>();
  /** Upstreams whose eth_call to Multicall3 failed: header fallback until this time. */
  private readonly noMulticallUntil = new Map<RpcUpstream, number>();
  private readonly headers = new Map<number, Header>();
  /**
   * The reorg check's links: every chunk end stored since the last check, plus the newest block that check verified.
   * Each check re-reads them all, so every chunk is tied to the one before it (reorg.ts).
   */
  private links = new Set<number>();
  private readonly quarantine = new Map<string, Omit<QuarantinedSource, "source">>();
  private lastSafeHead: number | null = null;
  private lastHead: number | null = null;
  private lastReport: TickReport | null = null;
  private lastError: string | null = null;
  private lastFoldError: string | null = null;
  /** The next chunk's reads, started before this one was written; dropped when the plan turns out otherwise. */
  private ahead: ReadAhead | null = null;
  private headersInFlight = 0;
  private readonly headerWaiters: (() => void)[] = [];
  /** The next chunk's end header, read while this chunk's logs are in flight. */
  private headerAhead: { upstream: string; n: number; promise: Promise<Header> } | null = null;
  /** Rollbacks so far: an audit that started before one is void. */
  private rollbacks = 0;
  private auditJob: AuditJob | null = null;
  private auditStartedAt: number | null = null;
  private lastAudit: AuditReport | null = null;
  /** The audit could find no upstream other than the ones that served the range (said once). */
  private auditStuckTold = false;

  constructor(o: IndexerOptions) {
    if (o.upstreams.length === 0) throw new Error("at least one upstream");
    this.db = o.db;
    this.upstreams = o.upstreams;
    this.backfill = o.backfillUpstreams ?? [];
    this.backfillLag = o.backfillLag ?? 20_000;
    this.confirmations = o.confirmations ?? 20;
    this.chunkSize = Math.min(o.chunkSize ?? MAX_CHUNK, MAX_EXPLICIT_CHUNK);
    if (this.chunkSize < 1) throw new Error("chunkSize must be at least 1");
    this.headLag = Math.max(0, o.headLag ?? 1_500);
    this.headerConcurrency = Math.max(1, o.headerConcurrency ?? 3);
    this.reorgWindow = Math.max(1, o.reorgWindow ?? 50);
    this.maxRollback = Math.max(1, o.maxRollback ?? 1_000);
    this.pollMs = o.pollMs ?? 5_000;
    this.tickBudgetMs = o.tickBudgetMs ?? 4_000;
    this.maxChunksPerTick = o.maxChunksPerTick ?? 200;
    this.cooldownMs = o.upstreamCooldownMs ?? 30_000;
    this.quarantineMs = o.quarantineMs ?? 60_000;
    this.maxFilterAddresses = Math.max(1, o.maxFilterAddresses ?? MAX_FILTER_ADDRESSES);
    const others = o.upstreams.length + (o.backfillUpstreams?.length ?? 0) >= 2;
    this.audit =
      o.audit && others
        ? {
            everyMs: Math.max(1_000, o.audit.everyMs ?? 60_000),
            maxCalls: Math.max(1, o.audit.maxCalls ?? 4),
            depth: Math.max(1, o.audit.depth ?? o.maxRollback ?? 1_000),
            maxTries: Math.max(1, o.audit.maxTries ?? 3),
          }
        : null;
    this.onAudit = o.onAudit ?? null;
    this.log = o.log ?? consoleLogger;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? defaultSleep;
    migrateCore(this.db);
    // with the audit off, nothing reads the noted logs: none are kept
    if (!this.audit) {
      this.db.query("DELETE FROM log_key").run();
      this.db.query("DELETE FROM chunk_log").run();
    }
    this.loadCursors();
  }

  /** Register a plugin: run its migrations, attach it, and revive its spawned children. */
  use(plugin: IndexerPlugin): this {
    if (this.plugins.some((p) => p.name === plugin.name)) throw new ConfigError(`plugin ${plugin.name} registered twice`);
    if (plugin.migrations) migrate(this.db, plugin.name, plugin.migrations);
    plugin.attach?.(this.db);
    this.loadCursors(); // attach may have reset the plugin's part of the store (SagittaPlugin's binding check)
    for (const [name, make] of Object.entries(plugin.templates ?? {})) {
      if (this.templates.has(name)) throw new ConfigError(`template ${name} registered twice`);
      this.templates.set(name, make);
    }
    this.plugins.push(plugin);
    this.reviveChildren();
    return this;
  }

  // ---------- ticks ----------

  /** One poll: the head pass (head, refreshes, reorg check, chunks), then the backfill pass when one is needed. */
  async tick(): Promise<TickReport> {
    const started = this.now();
    const budget: Budget = { chunks: 0 };
    const head = await this.serve(this.upstreams, (u) => this.headPass(u, started, budget));
    let backfill: BackfillReport | null = null;
    let rolledBackTo = head.rolledBackTo;
    if (this.collectSources().some((s) => this.lagging(s, head.safe) && !this.isQuarantined(s.id))) {
      try {
        const b = await this.serve(this.backfill, (u) => this.backfillPass(u, head.safe, started, budget));
        backfill = { upstream: b.upstream, chunks: b.chunks, logs: b.logs, error: null };
        rolledBackTo = lowest(rolledBackTo, b.rolledBackTo);
      } catch (err) {
        if (!(err instanceof AllUpstreamsFailedError)) throw err;
        backfill = { upstream: null, chunks: 0, logs: 0, error: err.message };
        this.log.warn("every backfill upstream failed; sources far behind wait for them", { error: err.message });
      }
    }
    try {
      this.prune();
    } catch (err) {
      const e = new HandlerError("(prune)", err, "pruning stored hashes");
      this.lastError = e.message;
      throw e;
    }
    const safe = head.safe;
    if (this.audit) rolledBackTo = lowest(rolledBackTo, this.auditStep());
    const caughtUp = this.collectSources().every(
      (s) => this.isQuarantined(s.id) || (this.cursors.get(s.id) ?? -Infinity) >= Math.min(safe, s.endBlock ?? Infinity),
    );
    const report: TickReport = {
      upstream: head.upstream,
      head: head.head,
      safeHead: safe,
      chunks: budget.chunks,
      logs: head.logs + (backfill?.logs ?? 0),
      caughtUp,
      rolledBackTo,
      lag: Math.max(0, safe - this.minCursor()),
      backfill,
      ms: this.now() - started,
      at: this.now(),
    };
    this.lastReport = report;
    this.lastError = backfill?.error ?? null;
    return report;
  }

  /** Tick until every source has reached the safe head (startup, tests). */
  async syncToHead(maxTicks = 10_000): Promise<TickReport> {
    for (let i = 0; i < maxTicks; i++) {
      const r = await this.tick();
      if (r.caughtUp) return r;
    }
    throw new Error(`not caught up after ${maxTicks} ticks`);
  }

  /** The poll loop: tick, and unless it made progress and is still behind, sleep out the rest of pollMs. */
  async run(signal?: AbortSignal): Promise<void> {
    while (!signal?.aborted) {
      const t0 = this.now();
      let again = false;
      try {
        const r = await this.tick();
        again = !r.caughtUp && r.chunks > 0; // behind and moving: go straight on; behind and stuck: don't spin
      } catch (err) {
        if (err instanceof DeepReorgError) {
          this.log.error("deep reorg, confirmed by a second upstream: stopping", { error: err.message });
          throw err;
        }
        if (err instanceof AllUpstreamsFailedError && err.busy) this.log.info("every upstream busy; next tick", { error: errText(err) });
        else this.log.error("tick failed", { error: errText(err) });
      }
      if (again) {
        await this.sleep(0, signal);
        continue;
      }
      await this.sleep(Math.max(0, this.pollMs - (this.now() - t0)), signal);
    }
  }

  /**
   * Run `pass` on the first upstream of `list` that works. Local errors stop at once; upstream errors cool it down. An
   * upstream that only had no capacity (BusyError: the box's limiter) is not cooled down, and a tick on which every
   * upstream was busy leaves no error behind: contention is not a failure.
   */
  private async serve<T>(list: readonly RpcUpstream[], pass: (u: RpcUpstream) => Promise<T>): Promise<T> {
    const errors: { upstream: string; error: string; busy: boolean }[] = [];
    const t = this.now();
    const ready = list.filter((u) => (this.coolingUntil.get(u) ?? 0) <= t);
    for (const u of ready.length > 0 ? ready : list) {
      try {
        return await pass(u);
      } catch (err) {
        if (isLocal(err)) {
          this.lastError = errText(err);
          throw err;
        }
        const busy = isBusy(err);
        errors.push({ upstream: u.name, error: errText(err), busy });
        if (busy) {
          this.log.info("upstream busy; trying the next", { upstream: u.name });
          continue;
        }
        this.coolingUntil.set(u, this.now() + this.cooldownMs);
        this.log.warn("upstream failed; falling through", { upstream: u.name, error: errText(err) });
      }
    }
    const failure = new AllUpstreamsFailedError(errors);
    if (!failure.busy) this.lastError = failure.message;
    throw failure;
  }

  private async headPass(u: RpcUpstream, started: number, budget: Budget) {
    const head = await blockNumber(u);
    const safe = head - this.confirmations;
    this.lastHead = head;
    this.lastSafeHead = safe;
    for (const p of this.plugins) {
      if (!p.refresh) continue;
      try {
        await p.refresh({ db: this.db, upstream: u, head, safeHead: safe, now: this.now() });
      } catch (err) {
        this.log.warn("plugin refresh failed", { plugin: p.name, upstream: u.name, error: errText(err) });
      }
    }
    this.collectSources(); // new sources get their cursors before the check reads them
    const fork = await this.checkReorg(u);
    const r = await this.drain(u, (s) => !this.lagging(s, safe), safe, started, budget);
    return { upstream: u.name, head, safe, logs: r.logs, rolledBackTo: lowest(fork, r.rolledBackTo) };
  }

  /** Sources more than backfillLag behind, up to backfillLag below the primaries' safe head, on a backfill upstream. */
  private async backfillPass(u: RpcUpstream, primarySafe: number, started: number, budget: Budget) {
    const cap = Math.min((await blockNumber(u)) - this.confirmations, primarySafe - this.backfillLag);
    const before = budget.chunks;
    const r = await this.drain(u, (s) => this.lagging(s, primarySafe), cap, started, budget);
    return { upstream: u.name, chunks: budget.chunks - before, logs: r.logs, rolledBackTo: r.rolledBackTo };
  }

  /** Whether a source is far enough behind to be the backfill upstreams' (only when there are any). */
  private lagging(s: LogSource, safe: number): boolean {
    if (this.backfill.length === 0) return false;
    const c = this.cursors.get(s.id) ?? s.startBlock - 1;
    return c < Math.min(safe - this.backfillLag, s.endBlock ?? Infinity);
  }

  /**
   * Index chunks for the sources `pick` selects, up to `cap`, until they reach it or the tick's budget runs out. Each
   * chunk's successor is read ahead while it is written (readAhead), and taken only if the plan still names it.
   */
  private async drain(u: RpcUpstream, pick: (s: LogSource) => boolean, cap: number, started: number, budget: Budget): Promise<Drained> {
    let sources = this.collectSources().filter(pick);
    let logs = 0;
    let rolledBackTo: number | null = null;
    let written = 0;
    for (;;) {
      const plan = this.plan(sources, cap, u);
      if (!plan) break;
      if (budget.chunks >= this.maxChunksPerTick || this.now() - started > this.tickBudgetMs) break;
      const key = this.planKey(u, plan);
      const ahead = this.ahead;
      this.ahead = null;
      // the successor, while there is budget left for it: its end header is read while this chunk's logs are in flight,
      // and its logs once this chunk's reads are done (so a failing upstream is not asked twice), while it is written
      const next = budget.chunks + 1 < this.maxChunksPerTick ? this.successor(plan, sources, cap, u) : null;
      const during = () => {
        if (next) this.prefetchHeader(u, next.to);
      };
      const after = () => {
        if (next) this.readAhead(u, next);
      };
      let fetched: Promise<Fetched>;
      if (ahead && ahead.key === key && this.now() - ahead.at < READ_AHEAD_MS) {
        fetched = ahead.promise;
        during();
        fetched.then(after, () => undefined);
      } else fetched = this.fetchChunk(u, plan, { during, after });
      try {
        const r = this.writeChunk(plan, await fetched);
        logs += r.logs;
        written++;
        if (r.spawned) sources = this.collectSources().filter(pick);
      } catch (err) {
        if (isBusy(err) && written > 0) {
          // the upstream is out of capacity for now: keep what was written, and come back next tick
          this.ahead = null;
          break;
        }
        if (!(err instanceof StoredHashConflict)) {
          this.ahead = null;
          throw err;
        }
        this.ahead = null;
        // Either the chain moved (the check at the newest cursor finds it), or the stored hash is the stale one,
        // possibly deep (a lagging source re-reading a block another stored from an orphan): check around that block.
        const fork = (await this.checkReorg(u)) ?? (await this.checkReorg(u, err.block));
        if (fork === null) throw new UpstreamInconsistencyError(`${u.name} served block ${err.block} with a hash its own chain disowns`);
        rolledBackTo = lowest(rolledBackTo, fork);
        sources = this.collectSources().filter(pick);
      }
      budget.chunks++;
    }
    return { logs, rolledBackTo };
  }

  /** The chunk a plan reads, as a key: its upstream, range, addresses and topics. */
  private planKey(u: RpcUpstream, plan: Plan): string {
    const addresses = [...new Set(plan.group.flatMap((s) => s.addresses.map((a) => a.toLowerCase())))].sort();
    const topics = [...new Set(plan.group.flatMap((s) => s.topic0.map((t) => t.toLowerCase())))].sort();
    return `${u.name}|${plan.from}|${plan.to}|${addresses.join(",")}|${topics.join(",")}`;
  }

  /** Starts reading block `n`'s header, for the chunk that will end there. */
  private prefetchHeader(u: RpcUpstream, n: number): void {
    const promise = this.header(u, n, true);
    promise.catch(() => undefined);
    this.headerAhead = { upstream: u.name, n, promise };
  }

  /** Starts reading `plan` ahead; drain takes it if its next plan is the same, else drops it. */
  private readAhead(u: RpcUpstream, plan: Plan): void {
    const promise = this.fetchChunk(u, plan);
    promise.catch(() => undefined); // read when taken; a dropped read-ahead's failure is nobody's
    this.ahead = { key: this.planKey(u, plan), at: this.now(), promise };
  }

  /**
   * The plan after `plan`, if `plan` is written as planned and spawns nothing: the same sources moved to plan.to. Null
   * when that is not knowable now (nothing left below the cap).
   */
  private successor(plan: Plan, sources: readonly LogSource[], cap: number, u: RpcUpstream): Plan | null {
    const moved = new Set(plan.group.map((s) => s.id));
    return this.plan(sources, cap, u, (s) => (moved.has(s.id) ? plan.to : this.cursors.get(s.id)!));
  }

  /**
   * The next chunk: the sources at the lowest cursor, up to the next cursor above it, `cap` and the span. Sources within
   * headLag of the cap go first; the rest (laggards) only once those have reached it.
   */
  private plan(sources: readonly LogSource[], cap: number, u: RpcUpstream, cursorOf: (s: LogSource) => number = (s) => this.cursors.get(s.id)!): Plan | null {
    const head: { s: LogSource; c: number }[] = [];
    const behind: { s: LogSource; c: number }[] = [];
    for (const s of sources) {
      if (this.isQuarantined(s.id)) continue;
      const c = cursorOf(s);
      if (c >= Math.min(cap, s.endBlock ?? Infinity)) continue;
      (c >= cap - this.headLag ? head : behind).push({ s, c });
    }
    const pending = head.length > 0 ? head : behind;
    if (pending.length === 0) return null;
    let min = Infinity;
    for (const { c } of pending) if (c < min) min = c;
    let next = Infinity;
    const group: LogSource[] = [];
    let end = Infinity;
    for (const { s, c } of pending) {
      if (c === min) {
        group.push(s);
        if (s.endBlock !== undefined && s.endBlock < end) end = s.endBlock;
      } else if (c < next) next = c;
    }
    const span = Math.max(1, Math.min(this.chunkSize, u.maxLogRange ?? Infinity));
    const from = min + 1;
    return { group, from, to: Math.min(from + span - 1, next, cap, end) };
  }

  /**
   * A chunk's reads: its end header (perhaps read ahead), then its logs, then the timestamps the logs lack. `during`
   * runs while the logs are asked for and `after` once all of it came back: drain starts the next chunk's reads there,
   * so they run while this chunk is written.
   */
  private async fetchChunk(u: RpcUpstream, plan: Plan, hooks: { during?: () => void; after?: () => void } = {}): Promise<Fetched> {
    const addresses = [...new Set(plan.group.flatMap((s) => s.addresses.map((a) => a.toLowerCase() as Address)))];
    const topic0 = [...new Set(plan.group.flatMap((s) => s.topic0.map((t) => t.toLowerCase() as Hex)))];
    // Every chunk stores its end block's hash, read before its logs: if the chain moves while the chunk is read, the
    // stored end is the stale one, and the next check (which re-reads every chunk end since the last) sees it.
    const pre = this.headerAhead;
    const early = pre && pre.upstream === u.name && pre.n === plan.to ? pre.promise : null;
    if (early) this.headerAhead = null;
    let end = await (early ?? this.header(u, plan.to, true));
    const logsCall = this.fetchLogs(u, addresses, topic0, plan.from, plan.to);
    hooks.during?.();
    const served = await logsCall;
    const to = served.to;
    if (to !== plan.to) end = await this.header(u, to, true); // the upstream only took a narrower range
    const logs = normalizeLogs(served.logs, plan.from, to, new Set(addresses), new Set(topic0), u.name);
    const withTs = await this.timestamps(u, logs);
    for (const l of withTs) {
      if (l.blockNumber !== to || l.blockHash === end.hash) continue;
      end = await this.header(u, to, true); // the chain moved between the two calls: take the view the logs came from
      if (l.blockHash !== end.hash) throw new UpstreamInconsistencyError(`${u.name}: log in block ${to} has hash ${l.blockHash}, its header ${end.hash}`);
    }
    // this chunk's reads are done: the next chunk's logs may go (each chunk's logs and headers stay together)
    hooks.after?.();
    return { to, end, logs: withTs, upstream: u.name };
  }

  /** A chunk's transaction: its blocks, each source's handler, the cursors and the folds. */
  private writeChunk(plan: Plan, fetched: Fetched): { logs: number; spawned: boolean } {
    const { to, logs: withTs } = fetched;
    const end = fetched.end;
    let group = plan.group;
    for (;;) {
      const spawned: ChildSource[] = [];
      const ctx: ChunkContext = {
        db: this.db,
        fromBlock: plan.from,
        toBlock: to,
        spawn: (req) => {
          const child = this.spawnChild(req);
          if (child) spawned.push(child);
        },
      };
      const at: { source: string | null } = { source: null };
      try {
        this.db.transaction(() => {
          this.recordBlocks(withTs, { number: to, ...end });
          // the audit's notes: each log a source takes, and who served the chunk (written or rolled back with it)
          const note = this.audit ? this.db.query("INSERT OR IGNORE INTO log_key (number, log_index) VALUES (?, ?)") : null;
          if (this.audit) this.db.query("INSERT INTO chunk_log (from_block, to_block, upstream) VALUES (?, ?, ?)").run(plan.from, to, fetched.upstream);
          for (const s of group) {
            const addr = new Set(s.addresses.map((a) => a.toLowerCase()));
            const topics = new Set(s.topic0.map((t) => t.toLowerCase()));
            const mine = withTs.filter((l) => addr.has(l.address) && topics.has(l.topics[0]!));
            if (mine.length === 0) continue;
            if (note) for (const l of mine) note.run(l.blockNumber, l.logIndex);
            at.source = s.id;
            s.handle(mine, ctx);
            at.source = null;
          }
          const t = this.now();
          const set = this.db.query("UPDATE cursor SET block = ?, updated_at = ? WHERE source = ?");
          for (const s of group) set.run(to, t, s.id);
          this.afterChunk({ db: this.db, fromBlock: plan.from, toBlock: to });
        })();
      } catch (err) {
        if (err instanceof StoredHashConflict) throw err;
        if (at.source === null) throw new HandlerError("(chunk)", err, `writing chunk ${plan.from}-${to}`);
        // One source's handler failed: the transaction rolled back. Quarantine it and write the chunk for the rest.
        const bad = at.source;
        this.quarantineSource(bad, err);
        group = group.filter((s) => s.id !== bad);
        if (group.length === 0) return { logs: 0, spawned: false };
        continue;
      }
      for (const s of group) {
        this.cursors.set(s.id, to);
        this.quarantine.delete(s.id);
      }
      for (const c of spawned) this.instantiate(c);
      this.links.add(to);
      return { logs: withTs.length, spawned: spawned.length > 0 };
    }
  }

  /** Each plugin's afterChunk in its own savepoint: a failing fold is logged and retried, and never unwrites the chunk. */
  private afterChunk(ctx: Omit<ChunkContext, "spawn">): void {
    for (const p of this.plugins) {
      if (!p.afterChunk) continue;
      try {
        this.db.transaction(() => p.afterChunk!(ctx))();
        if (this.lastFoldError?.startsWith(`${p.name}: `)) this.lastFoldError = null;
      } catch (err) {
        this.lastFoldError = `${p.name}: ${errText(err)}`;
        this.log.error("plugin fold failed; retried after the next chunk", { plugin: p.name, error: errText(err) });
      }
    }
  }

  /** eth_getLogs for [from, to], split by the upstream's address limit and halved on range errors. */
  private async fetchLogs(u: RpcUpstream, addresses: Address[], topic0: Hex[], from: number, to: number): Promise<{ logs: RpcLog[]; to: number }> {
    const per = this.addressesPerCall(u);
    const batches: Address[][] = [];
    for (let i = 0; i < addresses.length; i += per) batches.push(addresses.slice(i, i + per));
    let hi = to;
    for (;;) {
      try {
        const out: RpcLog[] = [];
        for (const b of batches) out.push(...(await getLogs(u, { addresses: b, topic0, fromBlock: from, toBlock: hi })));
        return { logs: out, to: hi };
      } catch (err) {
        if (isRangeError(err) && hi > from) {
          hi = from + Math.floor((hi - from) / 2);
          continue;
        }
        throw err;
      }
    }
  }

  /** Addresses one filter to `u` may carry: the engine's cap, or the upstream's own when lower. */
  private addressesPerCall(u: RpcUpstream): number {
    return u.maxLogAddresses && u.maxLogAddresses > 0 ? Math.min(u.maxLogAddresses, this.maxFilterAddresses) : this.maxFilterAddresses;
  }

  private async header(u: RpcUpstream, n: number, fresh = false): Promise<Header> {
    const cached = fresh ? undefined : this.headers.get(n);
    if (cached) return cached;
    // headerConcurrency at once, across chunks (a chunk read ahead fills its timestamps beside this one's)
    while (this.headersInFlight >= this.headerConcurrency) await new Promise<void>((resolve) => this.headerWaiters.push(resolve));
    this.headersInFlight++;
    let h: Awaited<ReturnType<typeof getBlockHeader>>;
    try {
      h = await getBlockHeader(u, n);
    } finally {
      this.headersInFlight--;
      this.headerWaiters.shift()?.();
    }
    if (!h) throw new RpcError(`${u.name}: no header for block ${n}, below its own head`);
    const v = { hash: h.hash, timestamp: h.timestamp };
    this.headers.set(n, v);
    if (this.headers.size > 4_096) this.headers.delete(this.headers.keys().next().value!);
    return v;
  }

  /**
   * Fill timestamps the upstream left out (official RPC: blockTimestamp 0) from headers, checking their hashes: one
   * header per block, `headerConcurrency` at a time.
   */
  private async timestamps(u: RpcUpstream, logs: readonly IndexedLog[]): Promise<IndexedLog[]> {
    const need = new Map<number, Hex>();
    for (const l of logs) if (l.timestamp <= 0) need.set(l.blockNumber, l.blockHash);
    if (need.size === 0) return [...logs];
    const times = new Map<number, number>();
    const blocks = [...need.keys()];
    let i = 0;
    const worker = async () => {
      while (i < blocks.length) {
        const n = blocks[i++]!;
        const hash = need.get(n)!;
        let h = await this.header(u, n);
        if (h.hash !== hash) h = await this.header(u, n, true); // the cache may predate a reorg
        if (h.hash !== hash) throw new UpstreamInconsistencyError(`${u.name}: block ${n} header hash ${h.hash} differs from its logs' ${hash}`);
        times.set(n, h.timestamp);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.headerConcurrency, blocks.length) }, worker));
    return logs.map((l) => (l.timestamp > 0 ? l : { ...l, timestamp: times.get(l.blockNumber)! }));
  }

  private recordBlocks(logs: readonly IndexedLog[], end: { number: number; hash: Hex; timestamp: number }): void {
    const get = this.db.query<{ hash: string }, [number]>("SELECT hash FROM block WHERE number = ?");
    const put = this.db.query("INSERT INTO block (number, hash, timestamp) VALUES (?, ?, ?) ON CONFLICT (number) DO NOTHING");
    const seen = new Map<number, { hash: Hex; timestamp: number }>();
    for (const l of logs) seen.set(l.blockNumber, { hash: l.blockHash, timestamp: l.timestamp });
    seen.set(end.number, end);
    for (const [n, b] of seen) {
      const stored = get.get(n);
      if (stored && stored.hash !== b.hash) throw new StoredHashConflict(n);
      put.run(n, b.hash, b.timestamp);
    }
  }

  // ---------- reorgs ----------

  /**
   * Re-check the stored hashes (reorg.ts) below the newest cursor, with the links, or around `at` without them; roll
   * back to the fork point if the chain moved. A reorg too deep to roll back stops the indexer only when a second
   * upstream sees it too (DeepReorgError); seen by `u` alone, it is `u`'s fault (UnconfirmedReorgError).
   */
  private async checkReorg(u: RpcUpstream, at?: number): Promise<number | null> {
    const tip = at ?? this.maxCursor();
    if (tip === null) return null;
    const start = this.db.query<{ s: number | null }, []>("SELECT MIN(start_block) AS s FROM cursor").get()?.s;
    const o = {
      tip,
      window: this.reorgWindow,
      maxRollback: this.maxRollback,
      links: at === undefined ? [...this.links] : [],
      ...(start == null ? {} : { base: start - 1 }),
    };
    let r: ForkCheck;
    try {
      r = await this.forkCheck(u, o);
    } catch (err) {
      if (!(err instanceof DeepReorgError)) throw err;
      return this.confirmDeep(u, o, err);
    }
    if (r.fork === null) {
      // Next time: the block just verified (a reorg before the next chunk would change it) and what this upstream
      // could not vouch for, unless it is too deep to roll back to anyway.
      if (at === undefined) this.links = new Set([...(r.verified === null ? [] : [r.verified]), ...r.unknown.filter((n) => n > tip - this.maxRollback)]);
      return null;
    }
    this.rollbackTo(r.fork, u.name);
    return r.fork;
  }

  /** findForkPoint through `u`: the EIP-2935 window, or the headers when its eth_call path fails. */
  private async forkCheck(u: RpcUpstream, o: Omit<Parameters<typeof findForkPoint>[2], "mode">): Promise<ForkCheck> {
    if ((this.noMulticallUntil.get(u) ?? 0) > this.now()) return findForkPoint(this.db, headerOracle(u), { ...o, mode: "tip" });
    try {
      return await findForkPoint(this.db, eip2935Oracle(u), { ...o, mode: "window" });
    } catch (err) {
      if (err instanceof DeepReorgError) throw err;
      this.noMulticallUntil.set(u, this.now() + 10 * 60_000);
      this.log.warn("reorg check: eth_call path failed, using headers", { upstream: u.name, error: errText(err) });
      return findForkPoint(this.db, headerOracle(u), { ...o, mode: "tip" });
    }
  }

  /**
   * `u` reports a reorg too deep to roll back: asks each other upstream the same question. The first that sees it too
   * confirms it (DeepReorgError: the indexer stops); one that does not, or none that can be asked, makes it `u`'s fault
   * (UnconfirmedReorgError: `u` cools down and the next upstream carries the tick). Nothing is rolled back here.
   */
  private async confirmDeep(u: RpcUpstream, o: Omit<Parameters<typeof findForkPoint>[2], "mode">, deep: DeepReorgError): Promise<never> {
    const disagreed: string[] = [];
    const others = [...new Set([...this.upstreams, ...this.backfill])].filter((v) => v !== u && v.name !== u.name);
    for (const v of others) {
      try {
        await this.forkCheck(v, o);
        disagreed.push(v.name);
        break;
      } catch (err) {
        if (err instanceof DeepReorgError) throw err;
        // v could not be asked: try the next one
      }
    }
    const e = new UnconfirmedReorgError(u.name, deep, disagreed);
    this.log.error("reorg check: one upstream reports a reorg too deep to roll back; not acted on", { upstream: u.name, error: e.message });
    throw e;
  }

  /**
   * Delete everything above `forkPoint` and move every cursor back to it, in one transaction. Plugins rebuild their
   * derived state (candles, depth) in their rollback hooks. Also the operator's tool for a manual re-index.
   */
  rollbackTo(forkPoint: number, by = "operator"): void {
    const max = this.maxCursor() ?? forkPoint;
    const dead = this.db.query<{ id: string }, [number]>("SELECT id FROM child_source WHERE created_block > ?").all(forkPoint);
    let hook = "";
    try {
      this.db.transaction(() => {
        for (const p of this.plugins) {
          hook = p.name;
          p.rollback?.(this.db, forkPoint);
        }
        hook = "";
        this.db.query("DELETE FROM block WHERE number > ?").run(forkPoint);
        this.db.query("DELETE FROM log_key WHERE number > ?").run(forkPoint);
        this.db.query("DELETE FROM chunk_log WHERE to_block > ?").run(forkPoint);
        for (const d of dead) this.db.query("DELETE FROM cursor WHERE source = ?").run(d.id);
        this.db.query("DELETE FROM child_source WHERE created_block > ?").run(forkPoint);
        this.db.query("UPDATE cursor SET block = MAX(?, start_block - 1), updated_at = ? WHERE block > ?").run(forkPoint, this.now(), forkPoint);
        this.db.query("INSERT INTO reorg_log (at, fork_point, max_cursor, upstream) VALUES (?, ?, ?, ?)").run(this.now(), forkPoint, max, by);
      })();
    } catch (err) {
      throw hook
        ? new HandlerError(`rollback:${hook}`, err, `rollback hook of plugin ${hook} (to block ${forkPoint})`)
        : new HandlerError("(rollback)", err, `rolling back to block ${forkPoint}`);
    }
    for (const d of dead) this.children.delete(d.id);
    this.rollbacks++;
    this.ahead = null;
    this.headerAhead = null;
    for (const n of [...this.headers.keys()]) if (n > forkPoint) this.headers.delete(n);
    this.links = new Set([...this.links].filter((n) => n <= forkPoint));
    this.links.add(forkPoint); // a reorg before the next chunk would change it
    this.loadCursors();
    this.log.warn("reorg: rolled back", { forkPoint, from: max, upstream: by });
  }

  // ---------- sources, cursors, children, quarantine ----------

  private collectSources(): LogSource[] {
    const all: LogSource[] = [];
    for (const p of this.plugins) {
      try {
        all.push(...p.sources());
      } catch (err) {
        throw new HandlerError(`sources:${p.name}`, err, `plugin ${p.name} listing its sources`);
      }
    }
    all.push(...this.children.values());
    const ids = new Set<string>();
    const put = this.db.query("INSERT INTO cursor (source, block, start_block, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (source) DO NOTHING");
    for (const s of all) {
      if (ids.has(s.id)) throw new ConfigError(`source id ${s.id} is not unique`);
      ids.add(s.id);
      if (s.addresses.length === 0 || s.topic0.length === 0) throw new ConfigError(`source ${s.id} needs addresses and topics`);
      if (!this.cursors.has(s.id)) {
        put.run(s.id, s.startBlock - 1, s.startBlock, this.now());
        const row = this.db.query<{ block: number }, [string]>("SELECT block FROM cursor WHERE source = ?").get(s.id)!;
        this.cursors.set(s.id, row.block);
      }
    }
    return all;
  }

  private isQuarantined(id: string): boolean {
    return (this.quarantine.get(id)?.retryAt ?? 0) > this.now();
  }

  private quarantineSource(id: string, err: unknown): void {
    const prev = this.quarantine.get(id);
    const failures = (prev?.failures ?? 0) + 1;
    const backoff = Math.min(this.quarantineMs * 2 ** (failures - 1), MAX_QUARANTINE_MS);
    const now = this.now();
    const error = new HandlerError(id, err).message;
    this.quarantine.set(id, { error, since: prev?.since ?? now, retryAt: now + backoff, failures });
    this.log.error("source quarantined: its handler failed; the rest of its group goes on", { source: id, error, failures, retryInMs: backoff });
  }

  private spawnChild(req: SpawnRequest): ChildSource | null {
    const { template, createdBlock } = req;
    if (!this.templates.has(template)) throw new ConfigError(`no template ${template}`);
    const address = req.address.toLowerCase() as Address;
    const startBlock = req.startBlock ?? createdBlock;
    const args = req.args ?? null;
    const id = `${template}:${address}`;
    const res = this.db
      .query("INSERT INTO child_source (id, template, address, start_block, created_block, args) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
      .run(id, template, address, startBlock, createdBlock, args ? jsonText(args) : null);
    if (res.changes === 0) return null;
    this.db
      .query("INSERT INTO cursor (source, block, start_block, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (source) DO NOTHING")
      .run(id, startBlock - 1, startBlock, this.now());
    return { id, template, address, startBlock, createdBlock, args };
  }

  private instantiate(c: ChildSource): void {
    const make = this.templates.get(c.template);
    if (!make) return; // its plugin is not registered (yet): revived by use()
    let s: LogSource;
    try {
      s = make(c);
    } catch (err) {
      throw new ConfigError(`template ${c.template} rejected child ${c.id}: ${errText(err)}`);
    }
    if (s.id !== c.id) throw new ConfigError(`template ${c.template} must keep the child id ${c.id}`);
    this.children.set(c.id, s);
    const row = this.db.query<{ block: number }, [string]>("SELECT block FROM cursor WHERE source = ?").get(c.id);
    this.cursors.set(c.id, row?.block ?? c.startBlock - 1);
  }

  private reviveChildren(): void {
    const rows = this.db
      .query<{ id: string; template: string; address: string; start_block: number; created_block: number; args: string | null }, []>(
        "SELECT id, template, address, start_block, created_block, args FROM child_source",
      )
      .all();
    for (const r of rows) {
      if (this.children.has(r.id) || !this.templates.has(r.template)) continue;
      this.instantiate({
        id: r.id,
        template: r.template,
        address: r.address as Address,
        startBlock: r.start_block,
        createdBlock: r.created_block,
        args: r.args ? (JSON.parse(r.args) as Record<string, unknown>) : null,
      });
    }
  }

  private loadCursors(): void {
    this.cursors = new Map(this.db.query<{ source: string; block: number }, []>("SELECT source, block FROM cursor").all().map((r) => [r.source, r.block]));
  }

  private activeCursors(): number[] {
    const out: number[] = [];
    for (const s of [...this.plugins.flatMap((p) => p.sources()), ...this.children.values()]) {
      const c = this.cursors.get(s.id);
      if (c !== undefined && (s.endBlock === undefined || c < s.endBlock)) out.push(c);
    }
    return out;
  }

  private minCursor(): number {
    const c = this.activeCursors();
    return c.length ? Math.min(...c) : (this.lastSafeHead ?? 0);
  }

  private maxCursor(): number | null {
    const all = [...this.cursors.values()];
    return all.length ? Math.max(...all) : null;
  }

  /** Stored hashes deeper than any fork-point search are dead weight, except the window (by count) and the links. */
  private prune(): void {
    const floor = this.minCursor() - this.maxRollback;
    const edge = this.db
      .query<{ n: number | null }, [number]>("SELECT MIN(number) AS n FROM (SELECT number FROM block ORDER BY number DESC LIMIT ?)")
      .get(this.reorgWindow)?.n;
    const below = Math.min(floor, edge ?? floor, ...this.links);
    if (below > 0) this.db.query("DELETE FROM block WHERE number < ?").run(below);
  }

  /** Where a source stands (its last indexed block), for tests and the box's health checks. */
  cursor(sourceId: string): number | undefined {
    return this.cursors.get(sourceId);
  }

  /** For the box's health checks. Page on `quarantined` (a handler keeps failing) and on a lasting `lastError`. */
  status() {
    const now = this.now();
    return {
      head: this.lastHead,
      safeHead: this.lastSafeHead,
      minCursor: this.activeCursors().length ? this.minCursor() : null,
      maxCursor: this.maxCursor(),
      sources: this.cursors.size,
      lastTick: this.lastReport,
      lastError: this.lastError,
      lastFoldError: this.lastFoldError,
      cooling: [...this.coolingUntil].filter(([, t]) => t > now).map(([u]) => u.name),
      quarantined: [...this.quarantine].map(([source, q]): QuarantinedSource => ({ source, ...q })),
      /** Distinct addresses across the sources, and how many per filter: the head group's filter splits past it. */
      filterAddresses: this.filterAddressCount(),
      maxFilterAddresses: this.maxFilterAddresses,
      audit: this.audit ? { block: this.auditBlock(), last: this.lastAudit, running: this.auditJob !== null && !this.auditJob.done } : null,
    };
  }

  /** Distinct addresses across every source (read without registering new sources' cursors: status has no side effects). */
  private filterAddressCount(): number {
    const all = new Set<string>();
    try {
      for (const s of [...this.plugins.flatMap((p) => p.sources()), ...this.children.values()]) for (const a of s.addresses) all.add(a.toLowerCase());
    } catch {
      return 0;
    }
    return all.size;
  }

  // ---------- the log audit ----------

  private auditBlock(): number | null {
    return this.db.query<{ block: number }, []>("SELECT block FROM audit_state WHERE id = 1").get()?.block ?? null;
  }

  private setAuditBlock(block: number, tries: number): void {
    this.db
      .query("INSERT INTO audit_state (id, block, tries, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET block = excluded.block, tries = excluded.tries, updated_at = excluded.updated_at")
      .run(block, tries, this.now());
  }

  /** The audit has checked (or passed) every block up to `block`: its notes there are dead weight. */
  private passAudit(block: number, tries = 0): void {
    this.db.transaction(() => {
      this.setAuditBlock(block, tries);
      this.db.query("DELETE FROM log_key WHERE number <= ?").run(block);
      this.db.query("DELETE FROM chunk_log WHERE to_block <= ?").run(block);
    })();
  }

  private report(r: Omit<AuditReport, "at">): AuditReport {
    const full: AuditReport = { at: this.now(), ...r };
    this.lastAudit = full;
    if (full.action !== "match" || full.missingCount || full.extraCount) {
      try {
        this.db
          .query("INSERT INTO audit_log (at, from_block, to_block, upstream, served_by, stored, found, missing, extra, action) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(full.at, full.from, full.to, full.upstream, full.servedBy.join(","), full.stored, full.found, full.missingCount, full.extraCount, full.action);
        this.db.query("DELETE FROM audit_log WHERE at < ?").run(full.at - 30 * 24 * 60 * 60_000);
      } catch (err) {
        this.log.warn("audit: report not recorded", { error: errText(err) });
      }
    }
    try {
      this.onAudit?.(full);
    } catch (err) {
      this.log.warn("audit: onAudit threw", { error: errText(err) });
    }
    return full;
  }

  /**
   * Inside a tick, after its chunks: judge a finished audit read (and roll back on a mismatch), or start the next one
   * when it is due. Returns the fork point of a rollback it made.
   */
  private auditStep(): number | null {
    const job = this.auditJob;
    if (job) {
      if (!job.done) return null;
      this.auditJob = null;
      return this.judge(job);
    }
    const now = this.now();
    if (this.auditStartedAt !== null && now - this.auditStartedAt < this.audit!.everyMs) return null;
    this.auditStartedAt = now;
    try {
      this.startAudit();
    } catch (err) {
      this.log.warn("audit: not started", { error: errText(err) });
    }
    return null;
  }

  /** Plans the next range (skipping ahead past `depth`) and starts reading it from an upstream that served none of it. */
  private startAudit(): void {
    const a = this.audit!;
    const active = this.activeCursors();
    if (active.length === 0) return;
    const minC = Math.min(...active);
    let at = this.auditBlock();
    if (at === null) {
      // the first run: audit what is indexed from now on
      this.passAudit(minC);
      return;
    }
    const floor = minC - a.depth;
    if (at < floor) {
      this.report({ from: at + 1, to: floor, upstream: "-", servedBy: [], stored: 0, found: 0, missing: [], extra: [], missingCount: 0, extraCount: 0, action: "skipped", tries: 0 });
      this.log.info("audit: fell behind; skipping ahead", { from: at + 1, to: floor });
      this.passAudit(floor);
      at = floor;
    }
    if (at >= minC) return;
    const from = at + 1;
    const served = new Set(
      this.db.query<{ upstream: string }, [number, number]>("SELECT DISTINCT upstream FROM chunk_log WHERE to_block >= ? AND from_block <= ?").all(from, minC).map((r) => r.upstream),
    );
    const t = this.now();
    // every source that covers part of the range: its addresses and topics, over its own blocks
    const filters: AuditFilter[] = [];
    for (const s of this.collectSources()) {
      const end = s.endBlock ?? Infinity;
      if (s.startBlock > minC || end < from) continue;
      filters.push({ addresses: new Set(s.addresses.map((x) => x.toLowerCase())), topics: new Set(s.topic0.map((x) => x.toLowerCase())), start: s.startBlock, end });
    }
    if (filters.length === 0) {
      this.passAudit(minC);
      return;
    }
    const addresses = [...new Set(filters.flatMap((f) => [...f.addresses]))] as Address[];
    const topics = [...new Set(filters.flatMap((f) => [...f.topics]))] as Hex[];
    // the upstreams that served none of it, those not cooling down first, then the fewest calls per span (an upstream
    // that takes 10 addresses a filter needs several), then the configured order
    const batchesOf = (x: RpcUpstream) => Math.ceil(addresses.length / this.addressesPerCall(x));
    const candidates = [...this.upstreams, ...this.backfill]
      .filter((x) => !served.has(x.name))
      .map((x, i) => ({ x, i, cool: (this.coolingUntil.get(x) ?? 0) > t ? 1 : 0, batches: batchesOf(x) }))
      .sort((a, b) => a.cool - b.cool || a.batches - b.batches || a.i - b.i);
    const u = candidates[0]?.x;
    if (!u) {
      if (!this.auditStuckTold) this.log.warn("audit: every upstream served part of the range; waiting for one that did not", { from, to: minC, servedBy: [...served].join(",") });
      this.auditStuckTold = true;
      return;
    }
    this.auditStuckTold = false;
    const span = Math.max(1, Math.min(u.maxLogRange ?? MAX_AUDIT_SPAN, MAX_AUDIT_SPAN));
    const batches = Math.ceil(addresses.length / this.addressesPerCall(u));
    const pieces = Math.max(1, Math.floor(a.maxCalls / batches));
    const to = Math.min(minC, at + pieces * span);
    const job: AuditJob = { from, to, upstream: u.name, servedBy: [...served].sort(), filters, epoch: this.rollbacks, done: false, result: null, error: null };
    this.auditJob = job;
    void this.readAudit(u, job, addresses, topics, span, Math.max(a.maxCalls, batches)).then(
      (r) => {
        job.result = r;
        job.done = true;
      },
      (err: unknown) => {
        job.error = errText(err);
        job.done = true;
      },
    );
  }

  /** The audit's reads: the upstream's head (it must be past the range), then the range in spans, within `maxCalls`. */
  private async readAudit(u: RpcUpstream, job: AuditJob, addresses: Address[], topic0: Hex[], span: number, maxCalls: number): Promise<{ to: number; logs: IndexedLog[] }> {
    const head = await blockNumber(u);
    const top = Math.min(job.to, head - this.confirmations);
    if (top < job.from) throw new RpcError(`${u.name} is behind the range (its head ${head})`);
    const per = this.addressesPerCall(u);
    const raw: RpcLog[] = [];
    let at = job.from;
    let calls = 0;
    while (at <= top && calls < maxCalls) {
      let hi = Math.min(top, at + span - 1);
      for (;;) {
        const piece: RpcLog[] = [];
        try {
          for (let i = 0; i < addresses.length; i += per) {
            calls++;
            piece.push(...(await getLogs(u, { addresses: addresses.slice(i, i + per), topic0, fromBlock: at, toBlock: hi })));
          }
        } catch (err) {
          if (isRangeError(err) && hi > at && calls < maxCalls) {
            hi = at + Math.floor((hi - at) / 2);
            continue;
          }
          throw err;
        }
        raw.push(...piece);
        break;
      }
      at = hi + 1;
    }
    const covered = at - 1;
    return { to: covered, logs: normalizeLogs(raw, job.from, covered, new Set(addresses), new Set(topic0), u.name) };
  }

  /** Compares a finished audit read with the store's notes; a mismatch rolls back to the range's start. */
  private judge(job: AuditJob): number | null {
    const base = { from: job.from, upstream: job.upstream, servedBy: job.servedBy };
    const tries = this.db.query<{ tries: number }, []>("SELECT tries FROM audit_state WHERE id = 1").get()?.tries ?? 0;
    const none = { stored: 0, found: 0, missing: [], extra: [], missingCount: 0, extraCount: 0, tries };
    if (job.epoch !== this.rollbacks) {
      this.report({ ...base, to: job.to, ...none, action: "inconclusive", error: "a rollback came first" });
      return null;
    }
    if (job.error !== null || job.result === null) {
      this.log.warn("audit: the read failed; trying again later", { upstream: job.upstream, from: job.from, to: job.to, error: job.error });
      this.report({ ...base, to: job.to, ...none, action: "inconclusive", ...(job.error ? { error: job.error } : {}) });
      return null;
    }
    const to = job.result.to;
    // the range must still be closed: every active source past it
    const active = this.activeCursors();
    if (active.length === 0 || Math.min(...active) < to) {
      this.report({ ...base, to, ...none, action: "inconclusive", error: "a source is no longer past the range" });
      return null;
    }
    const key = (b: number, i: number) => `${b}:${i}`;
    const stored = new Set(
      this.db.query<{ number: number; log_index: number }, [number, number]>("SELECT number, log_index FROM log_key WHERE number BETWEEN ? AND ?").all(job.from, to).map((r) => key(r.number, r.log_index)),
    );
    const found = new Set<string>();
    const hashes = this.db.query<{ hash: string }, [number]>("SELECT hash FROM block WHERE number = ?");
    let forked = 0;
    for (const l of job.result.logs) {
      if (!job.filters.some((f) => l.blockNumber >= f.start && l.blockNumber <= f.end && f.addresses.has(l.address) && f.topics.has(l.topics[0]!))) continue;
      found.add(key(l.blockNumber, l.logIndex));
      const h = hashes.get(l.blockNumber)?.hash;
      if (h && h !== l.blockHash) forked++;
    }
    const split = (k: string) => {
      const [b, i] = k.split(":");
      return { block: Number(b), logIndex: Number(i) };
    };
    const missing = [...found].filter((k) => !stored.has(k));
    const extra = [...stored].filter((k) => !found.has(k));
    const r = {
      ...base,
      to,
      stored: stored.size,
      found: found.size,
      missing: missing.slice(0, 5).map(split),
      extra: extra.slice(0, 5).map(split),
      missingCount: missing.length,
      extraCount: extra.length,
    };
    if (missing.length === 0 && extra.length === 0 && forked === 0) {
      this.passAudit(to);
      this.report({ ...r, action: "match", tries: 0 });
      return null;
    }
    const n = tries + 1;
    if (n >= this.audit!.maxTries) {
      this.log.error("audit: the range still disagrees after rolling back; passing it", { from: job.from, to, upstream: job.upstream, missing: missing.length, extra: extra.length, forked, tries: n });
      this.passAudit(to);
      this.report({ ...r, action: "gave-up", tries: n, ...(forked ? { error: `${forked} log(s) in blocks whose stored hash differs` } : {}) });
      return null;
    }
    this.log.warn("audit: the store and a second upstream disagree; rolling back to the range's start", { from: job.from, to, upstream: job.upstream, servedBy: job.servedBy.join(","), missing: missing.length, extra: extra.length, forked });
    const fork = job.from - 1;
    this.rollbackTo(fork, `audit:${job.upstream}`);
    this.setAuditBlock(Math.min(this.auditBlock() ?? fork, fork), n);
    this.report({ ...r, action: "rollback", tries: n, ...(forked ? { error: `${forked} log(s) in blocks whose stored hash differs` } : {}) });
    return fork;
  }
}

/**
 * Validate and order what eth_getLogs returned: inside the asked range, from an asked address and topic, one hash per
 * block, no `removed` logs, no duplicates. Timestamps of 0 (the official RPC) are left for headers to fill.
 */
export function normalizeLogs(raw: readonly RpcLog[], from: number, to: number, addresses: Set<string>, topic0: Set<string>, upstream: string): IndexedLog[] {
  const out = new Map<string, IndexedLog>();
  const hashes = new Map<number, Hex>();
  for (const r of raw) {
    if (r.removed) throw new UpstreamInconsistencyError(`${upstream}: eth_getLogs returned a removed log`);
    const blockNumber = Number(BigInt(r.blockNumber));
    if (blockNumber < from || blockNumber > to) throw new UpstreamInconsistencyError(`${upstream}: log in block ${blockNumber} outside ${from}-${to}`);
    const address = r.address.toLowerCase() as Address;
    const topics = r.topics.map((t) => t.toLowerCase() as Hex);
    if (!addresses.has(address) || !topics[0] || !topic0.has(topics[0])) throw new UpstreamInconsistencyError(`${upstream}: log that matches no filter`);
    const blockHash = r.blockHash.toLowerCase() as Hex;
    const known = hashes.get(blockNumber);
    if (known && known !== blockHash) throw new UpstreamInconsistencyError(`${upstream}: two hashes for block ${blockNumber}`);
    hashes.set(blockNumber, blockHash);
    const logIndex = Number(BigInt(r.logIndex));
    const ts = r.blockTimestamp ? Number(BigInt(r.blockTimestamp)) : 0;
    out.set(`${blockNumber}:${logIndex}`, {
      address,
      topics,
      data: r.data.toLowerCase() as Hex,
      blockNumber,
      blockHash,
      logIndex,
      transactionHash: r.transactionHash.toLowerCase() as Hex,
      transactionIndex: Number(BigInt(r.transactionIndex)),
      timestamp: ts,
    });
  }
  return [...out.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}
