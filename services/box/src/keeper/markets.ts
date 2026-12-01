// Which markets the keeper looks after. The list comes from the listing events:
// - from the indexer's store (indexer.sqlite, read-only: ../indexed.ts): its `trade_event` rows of kind "listed" from
//   the Registry's source (registrySourceId: MarketRegistered names every market of every factory version, in the same
//   transaction as the factory's MarketCreated), and the markets the factory's own source (`sagitta-factory:<factory>`)
//   recorded; markets another factory created are left out. Each market it names is checked once with the factory's
//   isMarket before the keeper takes it. The Registry source's cursor moves the scan ahead only when that source
//   started at or before the keeper's first block, so an indexer that began later never hides an earlier listing;
// - and from the factory's logs, read here from the cursor up to the safe head, when the indexer is missing or more
//   than INDEXER_LAG_BLOCKS behind, so a lagging indexer never hides a market. While it keeps up, nothing is scanned.
// Each scan takes its head and its logs from one upstream, and moves the cursor past a window only once that upstream
// shows the window's last block: a Nitro node answers eth_getLogs past its own head with what it has and no error, so a
// node behind the head it was cut at would otherwise skip a listing for good. Once an hour the scan also reads the
// last window again (a load-balanced endpoint can still hand a window to a backend that lags).
// The list and the scan cursor persist in kv ("keeper.markets") with the factory and the first block they belong to:
// a restart resumes where it stopped, a redeploy (another factory) starts again, and a changed
// KEEPER_MARKETS_FROM_BLOCK scans again from it. A long catch-up is spread over rounds (maxBlocksPerRun and a time
// budget), saved after every window.

import type { Database } from "bun:sqlite";
import { factorySourceId, registrySourceId } from "@sagitta/indexer";
import type { Kv } from "../db/schema";
import { fixedStore, INDEXER_LAG_BLOCKS, type IndexerStore } from "../indexed";
import type { Logger } from "../log";
import type { KeeperChain } from "./chain";
import type { Address } from "./loop";


const KV_KEY = "keeper.markets";

/** Blocks below the head the scan stops at, as the indexer does (head − 20), so no saved range can be reorged away. */
export const SAFE_HEAD_LAG = 20;

export interface DirectoryState {
  /** The factory the list belongs to (lowercase). A state saved for another factory is dropped. */
  factory: Address;
  /** The first block the scan started from (KEEPER_MARKETS_FROM_BLOCK); when it changes, the scan starts again there. */
  fromBlock: number | null;
  /** The last block scanned for MarketCreated (inclusive). */
  cursor: number;
  markets: Address[];
  /** When the last window below the cursor was last read again (ms). */
  rescannedAt?: number;
}

export interface MarketDirectoryOptions {
  /** The deployment's MarketFactory: the list is kept for it alone. */
  factory: Address;
  /** The deployment's Registry: the indexer's listing rows are its source's. */
  registry: Address;
  /** The first block a MarketCreated can be in; null: none known, so the indexer must supply a cursor first. */
  fromBlock: number | null;
  /** The indexer's store (read-only), or a database holding its tables; null: no indexer. */
  indexerDb: IndexerStore | Database | null;
  /** Most blocks one refresh scans. Default 200,000. */
  maxBlocksPerRun?: number;
  /** How long one refresh keeps scanning before it saves its place and stops. Default 30 s. */
  budgetMs?: number;
  /** The indexer may trail the safe head by this much before the factory's logs are scanned. Default INDEXER_LAG_BLOCKS. */
  indexerLagBlocks?: number;
  /** The budget's clock (ms). Default Date.now. */
  clock?: () => number;
  /** Blocks per saved window. Default 20,000. */
  windowBlocks?: number;
  /** Blocks below the cursor read again, at most every rescanEveryMs. Default: one window. */
  rescanBlocks?: number;
  /** Default 1 h. */
  rescanEveryMs?: number;
  /** The kv key the list persists under. Default "keeper.markets" (a second factory's directory takes its own). */
  kvKey?: string;
}

export interface Refresh {
  markets: Address[];
  /** Where the list came from this time. */
  via: "indexer" | "factory" | "indexer+factory";
  cursor: number;
  safeHead: number;
  caughtUp: boolean;
  /** Markets first seen in this refresh. */
  added: Address[];
  /** Blocks below the cursor read again this time. */
  rescanned: number;
  /** The serving upstream did not show a window's last block, so the cursor stopped before it. */
  stalled: boolean;
}

/**
 * The markets the indexer has listed for `factory`, with the Registry source's cursor and the block it started at;
 * null: none indexed (no store, no Registry source yet, no indexer tables). The Registry's "listed" rows name every
 * version's markets: one the factory's own source recorded under another factory is left out, and one of unknown
 * factory is kept for isMarket to decide. The factory's own rows are added (one per MarketCreated).
 */
export function indexerListings(db: Database | null, o: { registry: Address; factory: Address }): { block: number; startBlock: number; markets: Address[] } | null {
  if (!db) return null;
  const factory = o.factory.toLowerCase();
  try {
    const cur = db.query<{ block: number; start_block: number }, [string]>("SELECT block, start_block FROM cursor WHERE source = ?").get(registrySourceId(o.registry));
    if (!cur) return null;
    const listed = db
      .query<{ market: string; b: number; i: number }, [string, string]>(
        `SELECT t.market AS market, t.block_number AS b, t.log_index AS i FROM trade_event t LEFT JOIN market m ON m.address = t.market
         WHERE t.kind = 'listed' AND t.source = ? AND (m.factory IS NULL OR m.factory = ?)`,
      )
      .all(registrySourceId(o.registry), factory);
    // the factory source's own markets (MarketCreated), as far as it has indexed
    const created = sourceExists(db, factorySourceId(factory))
      ? db.query<{ market: string; b: number; i: number }, [string]>("SELECT address AS market, created_block AS b, 0 AS i FROM market WHERE factory = ?").all(factory)
      : [];
    const seen = new Set<string>();
    const markets: Address[] = [];
    for (const r of [...listed, ...created].sort((a, b) => a.b - b.b || a.i - b.i)) {
      const m = r.market.toLowerCase();
      if (seen.has(m)) continue;
      seen.add(m);
      markets.push(m as Address);
    }
    return { block: cur.block, startBlock: cur.start_block, markets };
  } catch {
    return null; // no indexer tables in this database
  }
}

function sourceExists(db: Database, source: string): boolean {
  return db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM cursor WHERE source = ?").get(source)!.n > 0;
}

const HOUR_MS = 60 * 60_000;

export class MarketDirectory {
  readonly #o: MarketDirectoryOptions;
  readonly #factory: Address;
  readonly #store: IndexerStore | null;
  readonly #key: string;

  constructor(o: MarketDirectoryOptions) {
    this.#o = o;
    this.#key = o.kvKey ?? KV_KEY;
    this.#factory = o.factory.toLowerCase() as Address;
    const db = o.indexerDb;
    this.#store = db === null ? null : "db" in db && typeof db.db === "function" ? (db as IndexerStore) : fixedStore(db as Database);
  }

  /** The markets known so far for this factory (the last refresh's, across restarts). */
  list(kv: Kv): Address[] {
    const s = this.state(kv);
    return s?.factory === this.#factory ? s.markets : [];
  }

  state(kv: Kv): DirectoryState | null {
    return kv.getJson<DirectoryState>(this.#key) ?? null;
  }

  /** The saved state, as far as it still applies: nothing for another factory, no cursor for another first block. */
  #load(kv: Kv, log: Logger): { markets: Address[]; cursor: number | null; rescannedAt?: number } {
    const saved = kv.getJson<Partial<DirectoryState>>(this.#key);
    if (!saved) return { markets: [], cursor: null };
    if (saved.factory?.toLowerCase() !== this.#factory) {
      log.warn("the saved market list belongs to another factory (a redeploy): starting again", { saved: saved.factory ?? "-", factory: this.#factory, dropped: saved.markets?.length ?? 0 });
      return { markets: [], cursor: null };
    }
    const markets = saved.markets ?? [];
    if ((saved.fromBlock ?? null) !== this.#o.fromBlock) {
      log.info("the first block changed: scanning again from it", { saved: saved.fromBlock ?? "-", from: this.#o.fromBlock ?? "-", kept: markets.length });
      return { markets, cursor: null };
    }
    return { markets, cursor: saved.cursor ?? null, ...(saved.rescannedAt !== undefined ? { rescannedAt: saved.rescannedAt } : {}) };
  }

  /** Brings the list up to the safe head (or as far as one run may scan). */
  async refresh(chain: KeeperChain, kv: Kv, log: Logger, now = Date.now()): Promise<Refresh> {
    const o = this.#o;
    const saved = this.#load(kv, log);
    const known = new Set(saved.markets);
    const markets = [...known];
    const added: Address[] = [];
    const take = (m: Address) => {
      if (known.has(m)) return;
      known.add(m);
      markets.push(m);
      added.push(m);
    };
    const first = o.fromBlock === null ? null : o.fromBlock - 1;
    let cursor = saved.cursor ?? first;
    let via: Refresh["via"] = "factory";

    const idx = indexerListings(this.#store?.db() ?? null, { registry: o.registry, factory: this.#factory });
    let covers = false;
    if (idx) {
      via = "indexer";
      const fresh = idx.markets.filter((m) => !known.has(m));
      if (fresh.length > 0) {
        const ok = await chain.isMarket(fresh);
        fresh.forEach((m, i) => {
          if (ok[i]) take(m);
          else log.warn("the indexer lists a market the factory does not know; ignored", { market: m });
        });
      }
      // the indexer's cursor stands for every block below it only if its source started no later than ours
      covers = o.fromBlock === null || idx.startBlock <= o.fromBlock;
      if (covers && (cursor === null || idx.block > cursor)) cursor = idx.block;
    }
    if (cursor === null) throw new Error("no indexer cursor and no first block (KEEPER_MARKETS_FROM_BLOCK): cannot discover markets");

    // the head and every log of this refresh come from one upstream
    const head = await chain.head();
    const safeHead = head.block - SAFE_HEAD_LAG;
    const window = o.windowBlocks ?? 20_000;
    let at = cursor;
    let rescannedAt = saved.rescannedAt;
    const save = () => kv.setJson(this.#key, { factory: this.#factory, fromBlock: o.fromBlock, cursor: at, markets, ...(rescannedAt !== undefined ? { rescannedAt } : {}) } satisfies DirectoryState);

    const clock = o.clock ?? Date.now;
    const started = clock();
    let outOfTime = false;
    /** Reads (a, b] window by window; false when the upstream does not show a window's last block yet. */
    const scan = async (a: number, b: number, step: (to: number) => void): Promise<boolean> => {
      while (a < b) {
        if (clock() - started > (o.budgetMs ?? 30_000)) {
          outOfTime = true;
          return true;
        }
        const to = Math.min(b, a + window);
        const found = await chain.marketsCreated(a + 1, to, head.upstream);
        if (!(await chain.hasBlock(to, head.upstream))) {
          log.warn("the upstream that served the head does not show a scanned block yet; the cursor stays before it", { block: to, upstream: head.upstream ?? "-", head: head.block });
          return false;
        }
        for (const m of found) take(m);
        a = to;
        step(to);
      }
      return true;
    };

    // read the last window below the cursor again, hourly: a backend that lagged then has caught up since. A first
    // refresh has read nothing below its cursor yet (an indexer's cursor is the indexer's to answer for), so it starts
    // the clock
    // while the indexer keeps up, the list is its rows: nothing is scanned (nor read again: its cursor is its own to
    // answer for); past INDEXER_LAG_BLOCKS behind, or with no indexer, the factory's logs are
    const keepsUp = idx !== null && covers && safeHead - idx.block <= (o.indexerLagBlocks ?? INDEXER_LAG_BLOCKS);
    let rescanned = 0;
    if (rescannedAt === undefined) rescannedAt = now;
    else if (!keepsUp && now - rescannedAt >= (o.rescanEveryMs ?? HOUR_MS)) {
      const top = Math.min(at, safeHead);
      const bottom = Math.max(first ?? -1, top - (o.rescanBlocks ?? window));
      if (await scan(bottom, top, () => undefined)) {
        rescanned = Math.max(0, top - bottom);
        rescannedAt = now;
      }
    }

    const stop = keepsUp ? at : Math.min(safeHead, at + (o.maxBlocksPerRun ?? 200_000));
    if (at < stop && via === "indexer") via = "indexer+factory";
    const done = await scan(at, stop, (to) => {
      at = to;
      save();
    });
    save();
    return { markets, via, cursor: at, safeHead, caughtUp: keepsUp || (done && !outOfTime && at >= safeHead), added, rescanned, stalled: !done };
  }
}
