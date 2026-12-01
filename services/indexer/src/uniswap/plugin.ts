// Uniswap V3 Swap, Mint and Burn events for registered memecoin pools (each coin's canonical coin/WETH pool). Feeds:
// - `pool_swap`: one row per swap (the trades table);
// - `pool_liquidity`: one row per Mint and Burn;
// - `candle`: 1m/5m/1h candles of the coin's ETH price after each swap, with ETH and coin volume;
// - `pool_depth`: the manipulation cost now, the ETH it takes to push the price 1% (uniswap/depth.ts). Its liquidity is
//   the latest swap's in-range liquidity, moved by every later Mint or Burn whose range holds the current tick
//   (tickLower <= tick < tickUpper, as the pool itself decides), so a liquidity pull lowers the cost when it lands.
// The 24 h volume and summary are read from the 1m candles.
//
// Writes are idempotent: an event is keyed by (block, logIndex) and only a newly inserted one touches candles or depth,
// so re-running a chunk changes nothing. A rollback deletes the events above the fork point and rebuilds the candles and
// depth they touched from the events that remain.
//
// Pools come from addPool (config, outside any chunk), from `discover` (another plugin's tables, read before each tick:
// the box passes every Sagitta Pool market's pool), or, for a pool a contract event registers, from the `v3-pool`
// template through ctx.spawn: the engine persists the child inside the chunk and removes it on a reorg below it.

import { decodeEventLog, decodeFunctionResult, encodeFunctionData } from "viem";
import { TOKENS, UNISWAP } from "@sagitta/config";
import { applyTrade, bucketOf, candlesOf, fillCandles, MAX_BUCKETS, ord, RESOLUTIONS, summarize24h, type Candle, type Summary24h, type TradePoint } from "../candles";
import type { Database } from "../db";
import type { ChildSource, ChunkContext, IndexedLog, IndexerPlugin, LogSource, RefreshContext, SpawnRequest } from "../engine";
import { multicall } from "../multicall";
import { RpcError, type Address, type Hex, type RpcUpstream } from "../rpc";
import { BURN_EVENT, BURN_TOPIC, ERC20_ABI, FACTORY_ABI, MINT_EVENT, MINT_TOPIC, POOL_ABI, SWAP_EVENT, SWAP_TOPIC } from "./abi";
import { pushCost } from "./depth";
import { ethPerCoin } from "./price";

/** A pool another plugin's tables name, to index from `startBlock` (UniswapV3PluginOptions.discover). */
export type DiscoveredPool = { readonly address: Address; readonly startBlock: number };

export type UniswapV3PluginOptions = {
  readonly resolutions?: readonly number[];
  readonly depthBps?: number;
  /** Pools to register on each refresh (the Sagitta Pool markets' pools: sagittaPoolSources). */
  readonly discover?: (db: Database) => readonly DiscoveredPool[];
  /** WETH and the Uniswap V3 factory discovered pools are checked against (default: mainnet's, from @sagitta/config). */
  readonly weth?: Address;
  readonly factory?: Address;
};

/** The template a contract handler spawns (ctx.spawn) to register a pool so that a reorg can undo it. */
export const V3_POOL_TEMPLATE = "v3-pool";

export type V3PoolConfig = {
  readonly address: Address;
  readonly coin: Address;
  readonly token0: Address;
  readonly token1: Address;
  /** Fee in pips (Pons V1: 10,000). */
  readonly fee: number;
  readonly coinDecimals: number;
  /** First block to index: the market's listing block, or earlier for chart history. */
  readonly startBlock: number;
  /** Defaults to Robinhood Chain WETH. */
  readonly weth?: Address;
  readonly tickSpacing?: number | null;
  readonly symbol?: string | null;
};

export type V3Pool = {
  readonly address: Address;
  readonly coin: Address;
  readonly weth: Address;
  readonly token0: Address;
  readonly token1: Address;
  readonly fee: number;
  readonly tickSpacing: number | null;
  readonly coinDecimals: number;
  readonly symbol: string | null;
  readonly startBlock: number;
  readonly wethIsToken0: boolean;
};

const MIGRATIONS = [
  `
  CREATE TABLE v3_pool (
    address TEXT PRIMARY KEY,
    coin TEXT NOT NULL,
    weth TEXT NOT NULL,
    token0 TEXT NOT NULL,
    token1 TEXT NOT NULL,
    fee INTEGER NOT NULL,
    tick_spacing INTEGER,
    coin_decimals INTEGER NOT NULL,
    symbol TEXT,
    start_block INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    added_at INTEGER NOT NULL
  );
  -- The trades table: every Swap of a registered pool. Amounts are the pool's signed deltas as emitted, plus the
  -- unsigned WETH and coin legs; side 'buy' means WETH went into the pool (someone bought the coin).
  CREATE TABLE pool_swap (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    pool TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    eth_wei TEXT NOT NULL,
    coin_raw TEXT NOT NULL,
    amount0 TEXT NOT NULL,
    amount1 TEXT NOT NULL,
    sqrt_price_x96 TEXT NOT NULL,
    liquidity TEXT NOT NULL,
    tick INTEGER NOT NULL,
    price_eth REAL NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX pool_swap_by_pool ON pool_swap (pool, block_number, log_index);
  -- Every Mint and Burn of a registered pool: a position's liquidity added or removed over [tick_lower, tick_upper).
  CREATE TABLE pool_liquidity (
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    pool TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('mint', 'burn')),
    owner TEXT NOT NULL,
    tick_lower INTEGER NOT NULL,
    tick_upper INTEGER NOT NULL,
    liquidity TEXT NOT NULL,
    amount0 TEXT NOT NULL,
    amount1 TEXT NOT NULL,
    PRIMARY KEY (block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX pool_liquidity_by_pool ON pool_liquidity (pool, block_number, log_index);
  CREATE TABLE candle (
    pool TEXT NOT NULL,
    res INTEGER NOT NULL,
    bucket INTEGER NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    close_ord INTEGER NOT NULL,
    volume_eth TEXT NOT NULL,
    volume_coin TEXT NOT NULL,
    buys INTEGER NOT NULL,
    sells INTEGER NOT NULL,
    PRIMARY KEY (pool, res, bucket)
  ) WITHOUT ROWID;
  -- The manipulation cost now: the price and tick of the latest swap, with its in-range liquidity moved by the Mints
  -- and Burns since. (block_number, log_index, event) is the event that last changed it.
  CREATE TABLE pool_depth (
    pool TEXT PRIMARY KEY,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    event TEXT NOT NULL CHECK (event IN ('swap', 'mint', 'burn')),
    ts INTEGER NOT NULL,
    sqrt_price_x96 TEXT NOT NULL,
    liquidity TEXT NOT NULL,
    tick INTEGER NOT NULL,
    price_eth REAL NOT NULL,
    bps INTEGER NOT NULL,
    up_wei TEXT NOT NULL,
    down_coin TEXT NOT NULL,
    down_wei TEXT NOT NULL,
    cost_wei TEXT NOT NULL
  );
  `,
] as const;

type SwapRow = {
  block_number: number;
  log_index: number;
  pool: string;
  tx_hash: string;
  ts: number;
  sender: string;
  recipient: string;
  side: "buy" | "sell";
  eth_wei: string;
  coin_raw: string;
  amount0: string;
  amount1: string;
  sqrt_price_x96: string;
  liquidity: string;
  tick: number;
  price_eth: number;
};

type LiquidityRow = { block_number: number; log_index: number; ts: number; kind: "mint" | "burn"; tick_lower: number; tick_upper: number; liquidity: string };

/** What pool_depth is computed from. */
type DepthState = {
  block_number: number;
  log_index: number;
  event: "swap" | "mint" | "burn";
  ts: number;
  sqrt_price_x96: string;
  liquidity: string;
  tick: number;
  price_eth: number;
};

type CandleRow = {
  bucket: number;
  open: number;
  high: number;
  low: number;
  close: number;
  close_ord: number;
  volume_eth: string;
  volume_coin: string;
  buys: number;
  sells: number;
};

const lower = (a: string) => a.toLowerCase() as Address;
const abs = (x: bigint) => (x < 0n ? -x : x);

/** Validate a pool's config: it must pair the coin with WETH, in Uniswap's token order. */
function toPool(cfg: V3PoolConfig): V3Pool {
  const weth = lower(cfg.weth ?? TOKENS.weth);
  const [token0, token1, coin] = [lower(cfg.token0), lower(cfg.token1), lower(cfg.coin)];
  if (!((token0 === weth && token1 === coin) || (token1 === weth && token0 === coin))) {
    throw new Error(`pool ${cfg.address}: tokens must be the coin and WETH`);
  }
  if (token0 >= token1) throw new Error(`pool ${cfg.address}: token0 must sort below token1`);
  if (!Number.isInteger(cfg.fee) || cfg.fee <= 0 || cfg.fee >= 1_000_000) throw new Error(`pool ${cfg.address}: bad fee ${cfg.fee}`);
  if (!Number.isInteger(cfg.coinDecimals) || cfg.coinDecimals < 0 || cfg.coinDecimals > 255) throw new Error(`pool ${cfg.address}: bad decimals ${cfg.coinDecimals}`);
  return {
    address: lower(cfg.address),
    coin,
    weth,
    token0,
    token1,
    fee: cfg.fee,
    tickSpacing: cfg.tickSpacing ?? null,
    coinDecimals: cfg.coinDecimals,
    symbol: cfg.symbol ?? null,
    startBlock: cfg.startBlock,
    wethIsToken0: token0 === weth,
  };
}

/** The spawn request that registers a pool from inside a chunk (a market's MarketCreated handler). */
export function v3PoolSpawn(cfg: V3PoolConfig, createdBlock: number): SpawnRequest {
  const p = toPool(cfg);
  return {
    template: V3_POOL_TEMPLATE,
    address: p.address,
    createdBlock,
    startBlock: p.startBlock,
    args: { coin: p.coin, token0: p.token0, token1: p.token1, fee: p.fee, coinDecimals: p.coinDecimals, weth: p.weth, tickSpacing: p.tickSpacing, symbol: p.symbol },
  };
}

function poolFromChild(c: ChildSource): V3Pool {
  const a = c.args ?? {};
  const text = (k: string) => {
    if (typeof a[k] !== "string") throw new Error(`${c.id}: args.${k} must be a string`);
    return a[k] as Address;
  };
  const int = (k: string) => {
    if (typeof a[k] !== "number") throw new Error(`${c.id}: args.${k} must be a number`);
    return a[k] as number;
  };
  return toPool({
    address: c.address,
    coin: text("coin"),
    token0: text("token0"),
    token1: text("token1"),
    fee: int("fee"),
    coinDecimals: int("coinDecimals"),
    startBlock: c.startBlock,
    weth: typeof a.weth === "string" ? (a.weth as Address) : undefined,
    tickSpacing: typeof a.tickSpacing === "number" ? a.tickSpacing : null,
    symbol: typeof a.symbol === "string" ? a.symbol : null,
  });
}

export class UniswapV3Plugin implements IndexerPlugin {
  readonly name = "uniswap-v3";
  readonly migrations = MIGRATIONS;
  readonly templates: Readonly<Record<string, (child: ChildSource) => LogSource>> = {
    [V3_POOL_TEMPLATE]: (child) => {
      const pool = poolFromChild(child);
      this.spawned.set(pool.address, pool);
      return this.source(child.id, pool);
    },
  };
  private db: Database | null = null;
  private readonly pools = new Map<Address, V3Pool>();
  /** Pools registered through the template (the engine owns their sources); kept for reads and rebuilds. */
  private readonly spawned = new Map<Address, V3Pool>();
  private cached: LogSource[] | null = null;
  private readonly resolutions: readonly number[];
  private readonly depthBps: number;
  private readonly discover: ((db: Database) => readonly DiscoveredPool[]) | null;
  private readonly weth: Address | undefined;
  private readonly factory: Address | undefined;
  /** Discovered pools describeV3Pool refused, with the reason: not retried until the process restarts. */
  readonly refused = new Map<Address, string>();

  constructor(o: UniswapV3PluginOptions = {}) {
    this.resolutions = o.resolutions ?? RESOLUTIONS;
    this.depthBps = o.depthBps ?? 100;
    this.discover = o.discover ?? null;
    this.weth = o.weth;
    this.factory = o.factory;
  }

  /**
   * Before each tick: register every pool `discover` names that is not indexed yet (each Sagitta Pool market's V3
   * pool, from its listing block). describeV3Pool reads the pool and checks it against the Uniswap V3 factory first.
   * Registration happens outside any chunk, so a reorg that drops the listing leaves the pool indexed: harmless, since
   * it is still the coin's real pool.
   */
  async refresh(ctx: RefreshContext): Promise<void> {
    if (!this.discover) return;
    for (const d of this.discover(ctx.db)) {
      const address = lower(d.address);
      if (this.pool(address) || this.refused.has(address)) continue;
      try {
        const desc = await describeV3Pool(ctx.upstream, address, { ...(this.weth ? { weth: this.weth } : {}), ...(this.factory ? { factory: this.factory } : {}) });
        this.addPool({ ...desc, ...(this.weth ? { weth: this.weth } : {}), startBlock: d.startBlock });
      } catch (err) {
        if (err instanceof RpcError) throw err; // the upstream's fault: retried next tick
        this.refused.set(address, err instanceof Error ? err.message : String(err));
      }
    }
  }

  attach(db: Database): void {
    this.db = db;
    for (const r of db.query<Record<string, string | number | null>, []>("SELECT * FROM v3_pool WHERE active = 1").all()) {
      this.pools.set(r.address as Address, rowToPool(r));
    }
    this.cached = null;
  }

  /**
   * Register (or re-register) a pool from config. Idempotent; a re-registration keeps the pool's cursor and history.
   * Not for use inside a chunk: a rolled-back chunk would leave the pool registered. Handlers spawn V3_POOL_TEMPLATE
   * (v3PoolSpawn) instead. It trusts `cfg`: describeV3Pool reads and checks it against the Uniswap factory.
   */
  addPool(cfg: V3PoolConfig): V3Pool {
    const db = this.requireDb();
    if (db.inTransaction) throw new Error(`addPool(${cfg.address}) inside a transaction: spawn the ${V3_POOL_TEMPLATE} template (v3PoolSpawn) instead`);
    const pool = toPool(cfg);
    db.query(
      `INSERT INTO v3_pool (address, coin, weth, token0, token1, fee, tick_spacing, coin_decimals, symbol, start_block, active, added_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (address) DO UPDATE SET symbol = excluded.symbol, tick_spacing = excluded.tick_spacing, active = 1`,
    ).run(pool.address, pool.coin, pool.weth, pool.token0, pool.token1, pool.fee, pool.tickSpacing, pool.coinDecimals, pool.symbol, pool.startBlock, Date.now());
    const stored = rowToPool(db.query<Record<string, string | number | null>, [string]>("SELECT * FROM v3_pool WHERE address = ?").get(pool.address)!);
    this.pools.set(stored.address, stored);
    this.cached = null;
    return stored;
  }

  /** Stop indexing a pool. Its history stays. */
  removePool(address: Address): void {
    const db = this.requireDb();
    if (db.inTransaction) throw new Error(`removePool(${address}) inside a transaction`);
    db.query("UPDATE v3_pool SET active = 0 WHERE address = ?").run(lower(address));
    this.pools.delete(lower(address));
    this.cached = null;
  }

  pool(address: Address): V3Pool | undefined {
    return this.pools.get(lower(address)) ?? this.spawned.get(lower(address));
  }

  sources(): readonly LogSource[] {
    this.cached ??= [...this.pools.values()].map((pool) => this.source(`v3:${pool.address}`, pool));
    return this.cached;
  }

  private source(id: string, pool: V3Pool): LogSource {
    return {
      id,
      addresses: [pool.address],
      topic0: [SWAP_TOPIC, MINT_TOPIC, BURN_TOPIC],
      startBlock: pool.startBlock,
      handle: (logs: readonly IndexedLog[], ctx: ChunkContext) => this.handle(pool, logs, ctx.db),
    };
  }

  private handle(pool: V3Pool, logs: readonly IndexedLog[], db: Database): void {
    const insertSwap = db.query(
      `INSERT INTO pool_swap (block_number, log_index, pool, tx_hash, block_hash, ts, sender, recipient, side, eth_wei, coin_raw,
         amount0, amount1, sqrt_price_x96, liquidity, tick, price_eth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    const insertLiquidity = db.query(
      `INSERT INTO pool_liquidity (block_number, log_index, pool, tx_hash, block_hash, ts, kind, owner, tick_lower, tick_upper, liquidity, amount0, amount1)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    for (const log of logs) {
      const topics = log.topics as [Hex, ...Hex[]];
      if (log.topics[0] === MINT_TOPIC || log.topics[0] === BURN_TOPIC) {
        const kind = log.topics[0] === MINT_TOPIC ? "mint" : "burn";
        const { args } = kind === "mint" ? decodeEventLog({ abi: [MINT_EVENT], data: log.data, topics }) : decodeEventLog({ abi: [BURN_EVENT], data: log.data, topics });
        const res = insertLiquidity.run(
          log.blockNumber,
          log.logIndex,
          pool.address,
          log.transactionHash,
          log.blockHash,
          log.timestamp,
          kind,
          lower(args.owner),
          args.tickLower,
          args.tickUpper,
          args.amount.toString(),
          args.amount0.toString(),
          args.amount1.toString(),
        );
        if (res.changes === 0) continue; // already indexed: the depth already includes it
        this.applyLiquidity(db, pool, {
          block_number: log.blockNumber,
          log_index: log.logIndex,
          ts: log.timestamp,
          kind,
          tick_lower: args.tickLower,
          tick_upper: args.tickUpper,
          liquidity: args.amount.toString(),
        });
        continue;
      }
      const { args } = decodeEventLog({ abi: [SWAP_EVENT], data: log.data, topics });
      const wethDelta = pool.wethIsToken0 ? args.amount0 : args.amount1;
      const coinDelta = pool.wethIsToken0 ? args.amount1 : args.amount0;
      // WETH into the pool is a buy of the coin. A swap that moves no WETH at all can only be dust; its coin leg decides.
      const side = wethDelta > 0n || (wethDelta === 0n && coinDelta < 0n) ? "buy" : "sell";
      const price = ethPerCoin(args.sqrtPriceX96, pool.wethIsToken0, pool.coinDecimals);
      const res = insertSwap.run(
        log.blockNumber,
        log.logIndex,
        pool.address,
        log.transactionHash,
        log.blockHash,
        log.timestamp,
        lower(args.sender),
        lower(args.recipient),
        side,
        abs(wethDelta).toString(),
        abs(coinDelta).toString(),
        args.amount0.toString(),
        args.amount1.toString(),
        args.sqrtPriceX96.toString(),
        args.liquidity.toString(),
        args.tick,
        price,
      );
      if (res.changes === 0) continue; // already indexed: candles and depth already include it
      const point: TradePoint = { ts: log.timestamp, ord: ord(log.blockNumber, log.logIndex), price, ethWei: abs(wethDelta), coinRaw: abs(coinDelta), side };
      for (const r of this.resolutions) foldCandle(db, pool.address, r, point);
      const prev = db.query<{ block_number: number; log_index: number }, [string]>("SELECT block_number, log_index FROM pool_depth WHERE pool = ?").get(pool.address);
      if (prev && ord(prev.block_number, prev.log_index) >= point.ord) continue;
      this.writeDepth(db, pool, {
        block_number: log.blockNumber,
        log_index: log.logIndex,
        event: "swap",
        ts: log.timestamp,
        sqrt_price_x96: args.sqrtPriceX96.toString(),
        liquidity: args.liquidity.toString(),
        tick: args.tick,
        price_eth: price,
      });
    }
  }

  /** A Mint or Burn newer than the depth's state moves its liquidity when the position's range holds the current tick. */
  private applyLiquidity(db: Database, pool: V3Pool, ev: LiquidityRow): void {
    const d = db.query<DepthState, [string]>("SELECT * FROM pool_depth WHERE pool = ?").get(pool.address);
    if (!d) return; // no swap yet: the first swap's liquidity includes this one
    if (ord(d.block_number, d.log_index) >= ord(ev.block_number, ev.log_index)) return;
    const amount = BigInt(ev.liquidity);
    if (amount === 0n || !(ev.tick_lower <= d.tick && d.tick < ev.tick_upper)) return; // a fee poke, or out of range
    const L = BigInt(d.liquidity) + (ev.kind === "mint" ? amount : -amount);
    this.writeDepth(db, pool, { ...d, block_number: ev.block_number, log_index: ev.log_index, event: ev.kind, ts: ev.ts, liquidity: (L < 0n ? 0n : L).toString() });
  }

  private writeDepth(db: Database, pool: V3Pool, s: DepthState): void {
    const c = pushCost({ wethIsToken0: pool.wethIsToken0, feePips: pool.fee }, BigInt(s.sqrt_price_x96), BigInt(s.liquidity), this.depthBps);
    db.query(
      `INSERT INTO pool_depth (pool, block_number, log_index, event, ts, sqrt_price_x96, liquidity, tick, price_eth, bps, up_wei, down_coin, down_wei, cost_wei)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (pool) DO UPDATE SET block_number = excluded.block_number, log_index = excluded.log_index, event = excluded.event,
         ts = excluded.ts, sqrt_price_x96 = excluded.sqrt_price_x96, liquidity = excluded.liquidity, tick = excluded.tick,
         price_eth = excluded.price_eth, bps = excluded.bps, up_wei = excluded.up_wei, down_coin = excluded.down_coin,
         down_wei = excluded.down_wei, cost_wei = excluded.cost_wei`,
    ).run(
      pool.address,
      s.block_number,
      s.log_index,
      s.event,
      s.ts,
      s.sqrt_price_x96,
      s.liquidity,
      s.tick,
      s.price_eth,
      c.bps,
      c.upWei.toString(),
      c.downCoin.toString(),
      c.downWei.toString(),
      c.costWei.toString(),
    );
  }

  rollback(db: Database, forkPoint: number): void {
    const swaps = db
      .query<{ pool: string; ts: number }, [number]>("SELECT pool, MIN(ts) AS ts FROM pool_swap WHERE block_number > ? GROUP BY pool")
      .all(forkPoint);
    const moved = db.query<{ pool: string }, [number]>("SELECT DISTINCT pool FROM pool_liquidity WHERE block_number > ?").all(forkPoint);
    db.query("DELETE FROM pool_swap WHERE block_number > ?").run(forkPoint);
    db.query("DELETE FROM pool_liquidity WHERE block_number > ?").run(forkPoint);
    for (const { pool, ts } of swaps) this.rebuild(db, pool as Address, ts);
    for (const { pool } of moved) if (!swaps.some((s) => s.pool === pool)) this.rebuildDepth(db, pool as Address);
  }

  /** Recompute a pool's candles from `fromTs`'s bucket on, and its depth, from the events on record. */
  rebuild(db: Database, pool: Address, fromTs: number): void {
    for (const r of this.resolutions) {
      const start = bucketOf(fromTs, r);
      db.query("DELETE FROM candle WHERE pool = ? AND res = ? AND bucket >= ?").run(pool, r, start);
      const trades = db
        .query<SwapRow, [string, number]>("SELECT * FROM pool_swap WHERE pool = ? AND ts >= ? ORDER BY block_number, log_index")
        .all(pool, start)
        .map(rowToPoint);
      for (const c of candlesOf(trades, r, prevClose(db, pool, r, start))) putCandle(db, pool, r, c);
    }
    this.rebuildDepth(db, pool);
  }

  /** The latest swap's state, then every later Mint and Burn on record, in order. */
  private rebuildDepth(db: Database, pool: Address): void {
    db.query("DELETE FROM pool_depth WHERE pool = ?").run(pool);
    const p = this.pools.get(pool) ?? this.spawned.get(pool) ?? loadPool(db, pool);
    const last = db.query<SwapRow, [string]>("SELECT * FROM pool_swap WHERE pool = ? ORDER BY block_number DESC, log_index DESC LIMIT 1").get(pool);
    if (!last || !p) return;
    this.writeDepth(db, p, { ...last, event: "swap" });
    const later = db
      .query<LiquidityRow, [string, number, number, number]>(
        "SELECT * FROM pool_liquidity WHERE pool = ? AND (block_number > ? OR (block_number = ? AND log_index > ?)) ORDER BY block_number, log_index",
      )
      .all(pool, last.block_number, last.block_number, last.log_index);
    for (const ev of later) this.applyLiquidity(db, p, ev);
  }

  private requireDb(): Database {
    if (!this.db) throw new Error("UniswapV3Plugin: register it with Indexer.use first");
    return this.db;
  }
}

function rowToPool(r: Record<string, string | number | null>): V3Pool {
  return {
    address: r.address as Address,
    coin: r.coin as Address,
    weth: r.weth as Address,
    token0: r.token0 as Address,
    token1: r.token1 as Address,
    fee: Number(r.fee),
    tickSpacing: r.tick_spacing === null ? null : Number(r.tick_spacing),
    coinDecimals: Number(r.coin_decimals),
    symbol: (r.symbol as string | null) ?? null,
    startBlock: Number(r.start_block),
    wethIsToken0: r.token0 === r.weth,
  };
}

function loadPool(db: Database, pool: string): V3Pool | undefined {
  const r = db.query<Record<string, string | number | null>, [string]>("SELECT * FROM v3_pool WHERE address = ?").get(pool);
  return r ? rowToPool(r) : undefined;
}

const rowToPoint = (s: SwapRow): TradePoint => ({
  ts: s.ts,
  ord: ord(s.block_number, s.log_index),
  price: s.price_eth,
  ethWei: BigInt(s.eth_wei),
  coinRaw: BigInt(s.coin_raw),
  side: s.side,
});

const rowToCandle = (r: CandleRow): Candle => ({
  bucket: r.bucket,
  open: r.open,
  high: r.high,
  low: r.low,
  close: r.close,
  closeOrd: r.close_ord,
  volumeEth: BigInt(r.volume_eth),
  volumeCoin: BigInt(r.volume_coin),
  buys: r.buys,
  sells: r.sells,
});

function prevClose(db: Database, pool: string, res: number, bucket: number): number | undefined {
  return (
    db
      .query<{ close: number }, [string, number, number]>("SELECT close FROM candle WHERE pool = ? AND res = ? AND bucket < ? ORDER BY bucket DESC LIMIT 1")
      .get(pool, res, bucket)?.close ?? undefined
  );
}

function putCandle(db: Database, pool: string, res: number, c: Candle): void {
  db.query(
    `INSERT INTO candle (pool, res, bucket, open, high, low, close, close_ord, volume_eth, volume_coin, buys, sells)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (pool, res, bucket) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
       close_ord = excluded.close_ord, volume_eth = excluded.volume_eth, volume_coin = excluded.volume_coin, buys = excluded.buys, sells = excluded.sells`,
  ).run(pool, res, c.bucket, c.open, c.high, c.low, c.close, c.closeOrd, c.volumeEth.toString(), c.volumeCoin.toString(), c.buys, c.sells);
}

function foldCandle(db: Database, pool: string, res: number, t: TradePoint): void {
  const bucket = bucketOf(t.ts, res);
  const row = db
    .query<CandleRow, [string, number, number]>("SELECT * FROM candle WHERE pool = ? AND res = ? AND bucket = ?")
    .get(pool, res, bucket);
  const cur = row ? rowToCandle(row) : undefined;
  putCandle(db, pool, res, applyTrade(cur, t, res, cur ? undefined : prevClose(db, pool, res, bucket)));
}

// ---------- reads (for the API) ----------

export type PoolTrade = {
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly txHash: Hex;
  readonly ts: number;
  readonly sender: Address;
  readonly recipient: Address;
  readonly side: "buy" | "sell";
  readonly ethWei: bigint;
  readonly coinRaw: bigint;
  readonly priceEth: number;
  readonly tick: number;
};

/** A pool's swaps, newest first. `before` pages by (block, logIndex). */
export function poolTrades(db: Database, pool: Address, o: { limit?: number; before?: { blockNumber: number; logIndex: number } } = {}): PoolTrade[] {
  const limit = Math.min(Math.max(Math.trunc(o.limit ?? 50) || 1, 1), 500);
  const b = o.before ?? { blockNumber: Number.MAX_SAFE_INTEGER, logIndex: 0 };
  return db
    .query<SwapRow, [string, number, number, number, number]>(
      `SELECT * FROM pool_swap WHERE pool = ? AND (block_number < ? OR (block_number = ? AND log_index < ?))
       ORDER BY block_number DESC, log_index DESC LIMIT ?`,
    )
    .all(lower(pool), b.blockNumber, b.blockNumber, b.logIndex, limit)
    .map((s) => ({
      blockNumber: s.block_number,
      logIndex: s.log_index,
      txHash: s.tx_hash as Hex,
      ts: s.ts,
      sender: s.sender as Address,
      recipient: s.recipient as Address,
      side: s.side,
      ethWei: BigInt(s.eth_wei),
      coinRaw: BigInt(s.coin_raw),
      priceEth: s.price_eth,
      tick: s.tick,
    }));
}

/**
 * Candles for [from, to) at `res`, quiet buckets carried forward unless `fill` is false. At most MAX_BUCKETS buckets:
 * a wider range throws before anything is read.
 */
export function poolCandles(db: Database, pool: Address, res: number, from: number, to: number, o: { fill?: boolean } = {}): Candle[] {
  if (!Number.isInteger(res) || res <= 0) throw new RangeError(`bad resolution ${res}`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) throw new RangeError(`bad range ${from}-${to}`);
  const p = lower(pool);
  const start = bucketOf(from, res);
  if ((to - start) / res > MAX_BUCKETS) throw new RangeError(`more than ${MAX_BUCKETS} buckets: narrow the range or use a coarser resolution`);
  const stored = db
    .query<CandleRow, [string, number, number, number]>("SELECT * FROM candle WHERE pool = ? AND res = ? AND bucket >= ? AND bucket < ? ORDER BY bucket")
    .all(p, res, start, to)
    .map(rowToCandle);
  if (o.fill === false) return stored;
  return fillCandles(stored, res, from, to, prevClose(db, p, res, start));
}

/** Trailing 24 h volume, trade counts and price change, from the 1m candles. */
export function poolSummary24h(db: Database, pool: Address, now: number): Summary24h {
  const p = lower(pool);
  const since = bucketOf(now - 86_400, 60);
  const candles = db
    .query<CandleRow, [string, number]>("SELECT * FROM candle WHERE pool = ? AND res = 60 AND bucket >= ? ORDER BY bucket")
    .all(p, since)
    .map(rowToCandle);
  return summarize24h(candles, now, prevClose(db, p, 60, since));
}

export type PoolDepth = {
  /** The event that last changed it: the latest swap, or a Mint or Burn in range since. */
  readonly blockNumber: number;
  readonly event: "swap" | "mint" | "burn";
  readonly ts: number;
  readonly tick: number;
  readonly priceEth: number;
  /** The in-range liquidity now. */
  readonly liquidity: bigint;
  readonly bps: number;
  readonly upWei: bigint;
  readonly downCoin: bigint;
  readonly downWei: bigint;
  /**
   * The site's "manipulation cost": the cheaper of the two pushes. An estimate with L held fixed (depth.ts): exact
   * without tick crossings, it can overstate, so it must never be shown as a floor.
   */
  readonly costWei: bigint;
};

export function poolDepth(db: Database, pool: Address): PoolDepth | null {
  const r = db.query<Record<string, string | number>, [string]>("SELECT * FROM pool_depth WHERE pool = ?").get(lower(pool));
  if (!r) return null;
  return {
    blockNumber: Number(r.block_number),
    event: r.event as PoolDepth["event"],
    ts: Number(r.ts),
    tick: Number(r.tick),
    priceEth: Number(r.price_eth),
    liquidity: BigInt(r.liquidity as string),
    bps: Number(r.bps),
    upWei: BigInt(r.up_wei as string),
    downCoin: BigInt(r.down_coin as string),
    downWei: BigInt(r.down_wei as string),
    costWei: BigInt(r.cost_wei as string),
  };
}

// ---------- registration helper ----------

/**
 * Read a pool's tokens, fee and tick spacing, its coin's decimals and symbol, and the Uniswap V3 factory's own pool for
 * those tokens and fee (two Multicall3 reads), for addPool or v3PoolSpawn. Throws unless the pool pairs WETH with one
 * other token and is the factory's: any contract can answer token0/token1/fee.
 */
export async function describeV3Pool(
  u: RpcUpstream,
  address: Address,
  o: { weth?: Address; factory?: Address } = {},
): Promise<Omit<V3PoolConfig, "startBlock">> {
  const fns = ["token0", "token1", "fee", "tickSpacing"] as const;
  const out = await multicall(u, fns.map((fn) => ({ target: address, data: encodeFunctionData({ abi: POOL_ABI, functionName: fn }) })));
  if (out.some((x) => x === null)) throw new Error(`${address} is not a Uniswap V3 pool`);
  const [token0, token1, fee, tickSpacing] = fns.map((fn, i) => decodeFunctionResult({ abi: POOL_ABI, functionName: fn, data: out[i]! }) as unknown);
  const t0 = lower(token0 as string);
  const t1 = lower(token1 as string);
  const w = lower(o.weth ?? TOKENS.weth);
  if (t0 !== w && t1 !== w) throw new Error(`${address} has no WETH side`);
  const coin = t0 === w ? t1 : t0;
  const factory = lower(o.factory ?? UNISWAP.v3.factory);
  const meta = await multicall(u, [
    { target: coin, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "decimals" }) },
    { target: coin, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "symbol" }) },
    { target: factory, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: "getPool", args: [t0, t1, Number(fee)] }) },
  ]);
  const registered = meta[2] ? lower(decodeFunctionResult({ abi: FACTORY_ABI, functionName: "getPool", data: meta[2] })) : null;
  if (registered !== lower(address)) throw new Error(`${address} is not the Uniswap V3 factory's pool for ${t0}/${t1} at fee ${Number(fee)} (factory says ${registered})`);
  if (!meta[0]) throw new Error(`${coin} has no decimals()`);
  return {
    address: lower(address),
    coin,
    token0: t0,
    token1: t1,
    fee: Number(fee),
    tickSpacing: Number(tickSpacing),
    coinDecimals: Number(decodeFunctionResult({ abi: ERC20_ABI, functionName: "decimals", data: meta[0] })),
    symbol: meta[1] ? decodeFunctionResult({ abi: ERC20_ABI, functionName: "symbol", data: meta[1] }) : null,
    weth: w,
  };
}
