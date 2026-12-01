// The indexer's store as the keeper reads it. The indexer module writes indexer.sqlite beside box.sqlite (WAL, so
// readers never block it); the keeper's chores open it read-only, lazily (the file appears once the indexer starts),
// and read rows instead of scanning logs the indexer already reads: the market list (the Registry's "listed" events),
// the governance alerts (the timelock's and the Safe's events) and the stock-token watch (the StockFactory's Deployed).
//
// Each reader keeps its own cursor and a budgeted scan of its own as a fallback. The coverage rule: the indexer's rows
// stand for every block from its source's start block to its cursor, so they serve a reader only when that source
// started no later than the reader's next block; while the indexer is within `lagBlocks` of the safe head the reader
// waits for it, and past that (or with no indexer at all) it scans the rest itself.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { watchLogs } from "@sagitta/indexer";
import type { RpcLog } from "./rpc/logs";

export interface IndexerStore {
  /** The store, opened read-only on first use; null while there is none (no indexer, or not started yet). */
  db(): Database | null;
  close(): void;
}

/** A read-only handle on the indexer's store at `path` (null: no indexer in this box). */
export function indexerStore(path: string | null): IndexerStore {
  let db: Database | null = null;
  return {
    db() {
      if (db || !path || !existsSync(path)) return db;
      try {
        db = new Database(path, { readonly: true });
        db.exec("PRAGMA busy_timeout = 2000");
      } catch {
        db = null;
      }
      return db;
    },
    close() {
      db?.close();
      db = null;
    },
  };
}

/** The given store, as an IndexerStore (tests, and a box whose indexer shares its database). */
export function fixedStore(db: Database | null): IndexerStore {
  return { db: () => db, close: () => undefined };
}

export interface SourceCursor {
  /** The last block indexed (inclusive). */
  block: number;
  /** The first block the source indexed: its rows cover [startBlock, block]. */
  startBlock: number;
}

/** An indexer source's cursor, or null (no store, no such source, no indexer tables). */
export function sourceCursor(db: Database | null, source: string): SourceCursor | null {
  if (!db) return null;
  try {
    const r = db.query<{ block: number; start_block: number }, [string]>("SELECT block, start_block FROM cursor WHERE source = ?").get(source);
    return r ? { block: r.block, startBlock: r.start_block } : null;
  } catch {
    return null;
  }
}

/** One watched contract's logs, as the indexer stored them (WatchPlugin), for a chore that follows them. */
export interface IndexedLogs {
  cursor(): SourceCursor | null;
  /** The stored logs in [from, to], in chain order, shaped as eth_getLogs returns them. */
  logs(from: number, to: number): RpcLog[];
}

const hex = (n: number) => `0x${n.toString(16)}` as const;

export function indexedLogs(store: IndexerStore, source: string): IndexedLogs {
  return {
    cursor: () => sourceCursor(store.db(), source),
    logs(from, to) {
      const db = store.db();
      if (!db) return [];
      return watchLogs(db, source, from, to).map((r) => ({
        address: r.address,
        topics: [...r.topics],
        data: r.data,
        blockNumber: hex(r.blockNumber),
        blockHash: r.blockHash,
        logIndex: hex(r.logIndex),
        transactionHash: r.transactionHash,
        transactionIndex: hex(r.transactionIndex),
        blockTimestamp: hex(r.timestamp),
      }));
    },
  };
}

/** The WatchPlugin source the governance alerts read: the timelock's and the Safe's events, one cursor. */
export const governanceWatchId = (timelock: string, safe: string) => `governance:${timelock.toLowerCase()}:${safe.toLowerCase()}`;

/** Blocks the indexer may trail the safe head by before a reader scans for itself: about 5 minutes of 0.1 s blocks. */
export const INDEXER_LAG_BLOCKS = 3_000;

export interface FollowPlan {
  /** Read the indexer's rows up to this block (inclusive); null when they do not cover the reader's next block. */
  rowsTo: number | null;
  /** Then scan the chain from where the rows end to the safe head (the indexer is missing or far behind). */
  scan: boolean;
}

/**
 * How a reader at `cursor` (its last handled block) reaches `safeHead`: the indexer's rows where they cover, a scan
 * of its own where they do not or the indexer lags by more than `lagBlocks`.
 */
export function followPlan(c: SourceCursor | null, cursor: number, safeHead: number, lagBlocks = INDEXER_LAG_BLOCKS): FollowPlan {
  if (!c || c.startBlock > cursor + 1) return { rowsTo: null, scan: true };
  const rowsTo = Math.min(c.block, safeHead);
  return { rowsTo: rowsTo > cursor ? rowsTo : null, scan: safeHead - c.block > lagBlocks };
}
