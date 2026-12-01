// Chainlink feeds: AnswerUpdated from each registered proxy's aggregators, across phases.
//
// A feed is registered by its proxy. The proxy emits nothing, so the plugin reads it (one Multicall3 call for all due
// feeds): phaseId() and phaseAggregators(1..phaseId) find every aggregator that has served it, decimals() and
// description() describe it, and latestRoundData() seeds "last update" before the first indexed round. Each
// (proxy, phase) is a log source over that phase's aggregator. A phase that appears later starts at the block after
// the last check that still saw the old one; the old phase's source ends at the block that saw the new one.
//
// Round ids are the proxy's: (phase << 64) | aggregatorRound. Prices are the feed's answer / 10^decimals, which for
// the Robinhood stock feeds already includes the token's split/dividend multiplier.

import { decodeEventLog, decodeFunctionResult, encodeFunctionData } from "viem";
import type { Database } from "../db";
import type { ChunkContext, IndexedLog, IndexerPlugin, LogSource, RefreshContext } from "../engine";
import { multicall, type Call } from "../multicall";
import type { Address, Hex } from "../rpc";
import { ANSWER_UPDATED_EVENT, ANSWER_UPDATED_TOPIC, PROXY_ABI, proxyRoundId } from "./abi";
import { feedHealth, type FeedHealth, type FeedSchedule } from "./hours";

export type FeedConfig = {
  readonly proxy: Address;
  readonly schedule: FeedSchedule;
  /** Seconds. Every feed on chain 4663 has 86,400 except USDe / USD (3,600). */
  readonly heartbeat: number;
  readonly startBlock: number;
  readonly label?: string;
};

type FeedRow = {
  proxy: string;
  label: string | null;
  description: string | null;
  decimals: number | null;
  schedule: FeedSchedule;
  heartbeat: number;
  start_block: number;
  phase_id: number | null;
  phase_checked_block: number | null;
  phase_checked_at: number | null;
  seed_round_id: string | null;
  seed_answer: string | null;
  seed_updated_at: number | null;
  seed_block: number | null;
  failures: number;
  retry_at: number | null;
};

type PhaseRow = { proxy: string; phase: number; aggregator: string; start_block: number; end_block: number | null };

const MIGRATIONS = [
  `
  CREATE TABLE cl_feed (
    proxy TEXT PRIMARY KEY,
    label TEXT,
    description TEXT,
    decimals INTEGER,
    schedule TEXT NOT NULL,
    heartbeat INTEGER NOT NULL,
    start_block INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    phase_id INTEGER,
    phase_checked_block INTEGER,
    phase_checked_at INTEGER,
    seed_round_id TEXT,
    seed_answer TEXT,
    seed_updated_at INTEGER,
    seed_block INTEGER,
    -- A proxy whose reads fail (not a proxy, or not reachable) backs off: consecutive failures and the next try (unix ms).
    failures INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    added_at INTEGER NOT NULL
  );
  CREATE TABLE cl_phase (
    proxy TEXT NOT NULL,
    phase INTEGER NOT NULL,
    aggregator TEXT NOT NULL,
    start_block INTEGER NOT NULL,
    end_block INTEGER,
    PRIMARY KEY (proxy, phase)
  );
  -- Price history: one row per AnswerUpdated, per proxy (two proxies can share an aggregator).
  CREATE TABLE cl_round (
    proxy TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    phase INTEGER NOT NULL,
    agg_round INTEGER NOT NULL,
    round_id TEXT NOT NULL,
    answer TEXT NOT NULL,
    price REAL NOT NULL,
    updated_at INTEGER NOT NULL,
    tx_hash TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    PRIMARY KEY (proxy, block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX cl_round_by_time ON cl_round (proxy, updated_at);
  CREATE INDEX cl_round_by_round ON cl_round (proxy, phase, agg_round);
  `,
] as const;

const lower = (a: string) => a.toLowerCase() as Address;
const scale = (answer: bigint, decimals: number) => Number(answer) / 10 ** decimals;

export class ChainlinkPlugin implements IndexerPlugin {
  readonly name = "chainlink";
  readonly migrations = MIGRATIONS;
  private db: Database | null = null;
  private cached: LogSource[] | null = null;
  private readonly phaseRefreshMs: number;
  private readonly retryMs: number;

  /** `retryMs`: the first back-off for a proxy whose reads fail; it doubles per failure, up to phaseRefreshMs. */
  constructor(o: { phaseRefreshMs?: number; retryMs?: number } = {}) {
    this.phaseRefreshMs = o.phaseRefreshMs ?? 10 * 60_000;
    this.retryMs = o.retryMs ?? 60_000;
  }

  attach(db: Database): void {
    this.db = db;
    this.cached = null;
  }

  /** Register a feed by its proxy. Idempotent; a re-registration keeps its phases and history. */
  addFeed(cfg: FeedConfig): void {
    this.requireDb()
      .query(
        `INSERT INTO cl_feed (proxy, label, schedule, heartbeat, start_block, active, added_at) VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT (proxy) DO UPDATE SET label = excluded.label, schedule = excluded.schedule, heartbeat = excluded.heartbeat, active = 1,
           failures = 0, retry_at = NULL`,
      )
      .run(lower(cfg.proxy), cfg.label ?? null, cfg.schedule, cfg.heartbeat, cfg.startBlock, Date.now());
    this.cached = null;
  }

  removeFeed(proxy: Address): void {
    this.requireDb().query("UPDATE cl_feed SET active = 0 WHERE proxy = ?").run(lower(proxy));
    this.cached = null;
  }

  /**
   * Discover phases for new feeds, re-check phases every phaseRefreshMs, and refresh the latestRoundData seed. A proxy
   * whose reads fail is retried with back-off, so a bad one costs no call per tick.
   */
  async refresh(ctx: RefreshContext): Promise<void> {
    const db = this.requireDb();
    const due = db
      .query<FeedRow, [number, number]>(
        `SELECT * FROM cl_feed f WHERE active = 1 AND (retry_at IS NULL OR retry_at <= ?)
           AND (phase_id IS NULL OR decimals IS NULL OR phase_checked_at <= ? OR NOT EXISTS (SELECT 1 FROM cl_phase p WHERE p.proxy = f.proxy))`,
      )
      .all(ctx.now, ctx.now - this.phaseRefreshMs);
    if (due.length === 0) return;

    const calls: Call[] = [];
    for (const f of due) {
      const target = f.proxy as Address;
      calls.push({ target, data: encodeFunctionData({ abi: PROXY_ABI, functionName: "phaseId" }) });
      calls.push({ target, data: encodeFunctionData({ abi: PROXY_ABI, functionName: "latestRoundData" }) });
      calls.push({ target, data: encodeFunctionData({ abi: PROXY_ABI, functionName: "decimals" }) });
      calls.push({ target, data: encodeFunctionData({ abi: PROXY_ABI, functionName: "description" }) });
    }
    const got = await multicall(ctx.upstream, calls);
    type Read = { f: FeedRow; phaseId: number; latest: readonly [bigint, bigint, bigint, bigint, bigint] | null; decimals: number; description: string | null };
    const reads: Read[] = [];
    due.forEach((f, i) => {
      const [p, l, d, s] = got.slice(i * 4, i * 4 + 4);
      if (!p || !d) return; // not a proxy (or not reachable): retried next refresh
      reads.push({
        f,
        phaseId: Number(decodeFunctionResult({ abi: PROXY_ABI, functionName: "phaseId", data: p })),
        latest: l ? decodeFunctionResult({ abi: PROXY_ABI, functionName: "latestRoundData", data: l }) : null,
        decimals: Number(decodeFunctionResult({ abi: PROXY_ABI, functionName: "decimals", data: d })),
        description: s ? decodeFunctionResult({ abi: PROXY_ABI, functionName: "description", data: s }) : null,
      });
    });

    // Aggregators for every phase not on record yet.
    const known = new Map<string, number>();
    for (const r of db.query<{ proxy: string; phase: number }, []>("SELECT proxy, MAX(phase) AS phase FROM cl_phase GROUP BY proxy").all()) known.set(r.proxy, r.phase);
    const want: { proxy: Address; phase: number }[] = [];
    for (const r of reads) for (let p = (known.get(r.f.proxy) ?? 0) + 1; p <= r.phaseId; p++) want.push({ proxy: r.f.proxy as Address, phase: p });
    const aggs = want.length
      ? await multicall(
          ctx.upstream,
          want.map((w) => ({ target: w.proxy, data: encodeFunctionData({ abi: PROXY_ABI, functionName: "phaseAggregators", args: [w.phase] }) })),
        )
      : [];

    db.transaction(() => {
      const addPhase = db.query("INSERT INTO cl_phase (proxy, phase, aggregator, start_block, end_block) VALUES (?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING");
      const endPhase = db.query("UPDATE cl_phase SET end_block = ? WHERE proxy = ? AND phase < ? AND end_block IS NULL");
      want.forEach((w, i) => {
        const data = aggs[i];
        if (!data) return;
        const aggregator = lower(decodeFunctionResult({ abi: PROXY_ABI, functionName: "phaseAggregators", data }));
        if (aggregator === "0x0000000000000000000000000000000000000000") return;
        const f = reads.find((r) => r.f.proxy === w.proxy)!.f;
        // First discovery: every phase from the feed's start block. A phase seen appearing: from just after the last
        // check that still saw the old one, and that old phase ends where this check saw the new one.
        const firstSeen = !known.has(w.proxy);
        addPhase.run(w.proxy, w.phase, aggregator, firstSeen ? f.start_block : (f.phase_checked_block ?? f.start_block) + 1);
        if (!firstSeen) endPhase.run(ctx.head, w.proxy, w.phase);
      });
      const upd = db.query(
        `UPDATE cl_feed SET phase_id = ?, phase_checked_block = ?, phase_checked_at = ?, decimals = ?, description = COALESCE(?, description),
           seed_round_id = ?, seed_answer = ?, seed_updated_at = ?, seed_block = ?
         WHERE proxy = ?`,
      );
      for (const r of reads) {
        // The seed only moves forward: a lagging upstream may answer with an older round.
        const l = r.latest && (r.f.seed_round_id === null || r.latest[0] >= BigInt(r.f.seed_round_id)) ? r.latest : null;
        upd.run(
          r.phaseId,
          ctx.head,
          ctx.now,
          r.decimals,
          r.description,
          l ? l[0].toString() : r.f.seed_round_id,
          l ? l[1].toString() : r.f.seed_answer,
          l ? Number(l[3]) : r.f.seed_updated_at,
          l ? ctx.head : r.f.seed_block,
          r.f.proxy,
        );
      }
      // Back off on every due feed that still has no usable phase (its reads failed, or its aggregator did); clear it
      // on the rest.
      const backoff = db.query("UPDATE cl_feed SET failures = failures + 1, retry_at = ? + MIN(?, ? * (1 << MIN(failures, 20))) WHERE proxy = ?");
      const ok = db.query("UPDATE cl_feed SET failures = 0, retry_at = NULL WHERE proxy = ? AND (failures > 0 OR retry_at IS NOT NULL)");
      const usable = db.query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM cl_feed f WHERE proxy = ? AND phase_id IS NOT NULL AND decimals IS NOT NULL AND EXISTS (SELECT 1 FROM cl_phase p WHERE p.proxy = f.proxy)",
      );
      for (const f of due) {
        if (usable.get(f.proxy)!.n > 0) ok.run(f.proxy);
        else backoff.run(ctx.now, this.phaseRefreshMs, this.retryMs, f.proxy);
      }
    })();
    this.cached = null;
  }

  sources(): readonly LogSource[] {
    if (this.cached) return this.cached;
    const db = this.requireDb();
    const feeds = new Map(db.query<FeedRow, []>("SELECT * FROM cl_feed WHERE active = 1 AND decimals IS NOT NULL").all().map((f) => [f.proxy, f]));
    const out: LogSource[] = [];
    for (const p of db.query<PhaseRow, []>("SELECT * FROM cl_phase ORDER BY proxy, phase").all()) {
      const f = feeds.get(p.proxy);
      if (!f) continue;
      const decimals = f.decimals!;
      out.push({
        id: `cl:${p.proxy}:${p.phase}`,
        addresses: [p.aggregator as Address],
        topic0: [ANSWER_UPDATED_TOPIC],
        startBlock: p.start_block,
        ...(p.end_block === null ? {} : { endBlock: p.end_block }),
        handle: (logs: readonly IndexedLog[], ctx: ChunkContext) => handleRounds(ctx.db, p.proxy, p.phase, decimals, logs),
      });
    }
    this.cached = out;
    return out;
  }

  rollback(db: Database, forkPoint: number): void {
    db.query("DELETE FROM cl_round WHERE block_number > ?").run(forkPoint);
  }

  private requireDb(): Database {
    if (!this.db) throw new Error("ChainlinkPlugin: register it with Indexer.use first");
    return this.db;
  }
}

function handleRounds(db: Database, proxy: string, phase: number, decimals: number, logs: readonly IndexedLog[]): void {
  const put = db.query(
    `INSERT INTO cl_round (proxy, block_number, log_index, phase, agg_round, round_id, answer, price, updated_at, tx_hash, block_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const log of logs) {
    const { args } = decodeEventLog({ abi: [ANSWER_UPDATED_EVENT], data: log.data, topics: log.topics as [Hex, ...Hex[]] });
    if (args.roundId > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`aggregator round ${args.roundId} too large`);
    put.run(
      proxy,
      log.blockNumber,
      log.logIndex,
      phase,
      Number(args.roundId),
      proxyRoundId(phase, args.roundId).toString(),
      args.current.toString(),
      scale(args.current, decimals),
      Number(args.updatedAt),
      log.transactionHash,
      log.blockHash,
    );
  }
}

// ---------- reads (for the API) ----------

export type FeedRound = {
  readonly roundId: bigint;
  readonly phase: number;
  readonly answer: bigint;
  readonly price: number;
  readonly updatedAt: number;
  /** null for the latestRoundData seed, which is not tied to a log. */
  readonly blockNumber: number | null;
};

export type FeedInfo = {
  readonly proxy: Address;
  readonly label: string | null;
  readonly description: string | null;
  readonly decimals: number | null;
  readonly schedule: FeedSchedule;
  readonly heartbeat: number;
  readonly phaseId: number | null;
  readonly phases: readonly { phase: number; aggregator: Address; startBlock: number; endBlock: number | null }[];
};

type RoundRow = { phase: number; agg_round: number; round_id: string; answer: string; price: number; updated_at: number; block_number: number };
const toRound = (r: RoundRow): FeedRound => ({
  roundId: BigInt(r.round_id),
  phase: r.phase,
  answer: BigInt(r.answer),
  price: r.price,
  updatedAt: r.updated_at,
  blockNumber: r.block_number,
});

export function feedInfo(db: Database, proxy: Address): FeedInfo | null {
  const f = db.query<FeedRow, [string]>("SELECT * FROM cl_feed WHERE proxy = ?").get(lower(proxy));
  if (!f) return null;
  const phases = db
    .query<PhaseRow, [string]>("SELECT * FROM cl_phase WHERE proxy = ? ORDER BY phase")
    .all(f.proxy)
    .map((p) => ({ phase: p.phase, aggregator: p.aggregator as Address, startBlock: p.start_block, endBlock: p.end_block }));
  return { proxy: f.proxy as Address, label: f.label, description: f.description, decimals: f.decimals, schedule: f.schedule, heartbeat: f.heartbeat, phaseId: f.phase_id, phases };
}

/** The newest round: the highest indexed proxy round id, or the latestRoundData seed when that is newer. */
export function feedLatest(db: Database, proxy: Address): FeedRound | null {
  const p = lower(proxy);
  const row = db.query<RoundRow, [string]>("SELECT * FROM cl_round WHERE proxy = ? ORDER BY phase DESC, agg_round DESC LIMIT 1").get(p);
  const f = db.query<FeedRow, [string]>("SELECT * FROM cl_feed WHERE proxy = ?").get(p);
  const indexed = row ? toRound(row) : null;
  if (f?.seed_round_id && f.seed_answer && f.seed_updated_at !== null && f.decimals !== null) {
    const seed: FeedRound = {
      roundId: BigInt(f.seed_round_id),
      phase: Number(BigInt(f.seed_round_id) >> 64n),
      answer: BigInt(f.seed_answer),
      price: scale(BigInt(f.seed_answer), f.decimals),
      updatedAt: f.seed_updated_at,
      blockNumber: null,
    };
    if (!indexed || seed.roundId > indexed.roundId) return seed;
  }
  return indexed;
}

/** The most rounds one feedHistory read returns. */
export const MAX_HISTORY = 5_000;

/**
 * Rounds with updatedAt in [from, to], oldest first, as the proxy served them: once a newer phase has a round, older
 * phases' later rounds are left out. `limit` is clamped to [1, MAX_HISTORY].
 */
export function feedHistory(db: Database, proxy: Address, from: number, to: number, limit = MAX_HISTORY): FeedRound[] {
  limit = Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_HISTORY);
  return db
    .query<RoundRow, [string, number, number, number]>(
      `SELECT r.* FROM cl_round r
       WHERE r.proxy = ? AND r.updated_at BETWEEN ? AND ?
         AND NOT EXISTS (SELECT 1 FROM cl_round n WHERE n.proxy = r.proxy AND n.phase > r.phase AND n.updated_at <= r.updated_at)
       ORDER BY r.updated_at, r.phase, r.agg_round LIMIT ?`,
    )
    .all(lower(proxy), from, to, limit)
    .map(toRound);
}

/** Market hours plus staleness, from the newest round (see hours.ts). */
export function feedStatus(db: Database, proxy: Address, now: number): (FeedHealth & { latest: FeedRound | null }) | null {
  const f = db.query<FeedRow, [string]>("SELECT * FROM cl_feed WHERE proxy = ?").get(lower(proxy));
  if (!f) return null;
  const latest = feedLatest(db, proxy);
  return { ...feedHealth(f.schedule, f.heartbeat, latest?.updatedAt ?? null, now), latest };
}
