// Raw logs of a few fixed contracts, kept as they came, for readers that decode them themselves: the box's governance
// alerts (the timelock's and the Safe's events) and its stock-token watch (the StockFactory's Deployed). The box used to
// scan those logs itself, block by block, over the same upstream slot the indexer reads; now the indexer reads them
// with everything else in one eth_getLogs per chunk, and the box reads rows (services/box/src/indexed.ts).
//
// Each contract is one source (`watch:<id>`) with its own cursor, so a reader knows how far its rows are complete:
// every matching log in [start_block, cursor] is stored. A reorg deletes the rows above the fork point.

import type { Database } from "../db";
import type { IndexerPlugin, IndexedLog, LogSource } from "../engine";
import type { Address, Hex } from "../rpc";

export type WatchedContract = {
  /** Unique; the source id is `watch:<id>`. Put the addresses in it, so another contract never resumes this cursor. */
  readonly id: string;
  readonly addresses: readonly Address[];
  /** The events kept (selectors). */
  readonly topic0: readonly Hex[];
  readonly startBlock: number;
};

/** The source id of a watched contract. */
export const watchSourceId = (id: string) => `watch:${id}`;

const MIGRATIONS = [
  `
  CREATE TABLE watch_log (
    source TEXT NOT NULL,
    block_number INTEGER NOT NULL,
    log_index INTEGER NOT NULL,
    address TEXT NOT NULL,
    topics TEXT NOT NULL,
    data TEXT NOT NULL,
    block_hash TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    tx_index INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (source, block_number, log_index)
  ) WITHOUT ROWID;
  CREATE INDEX watch_log_by_block ON watch_log (block_number);
  `,
] as const;

export class WatchPlugin implements IndexerPlugin {
  readonly name = "watch";
  readonly migrations = MIGRATIONS;
  readonly #sources: LogSource[];

  constructor(contracts: readonly WatchedContract[]) {
    this.#sources = contracts.map((c) => {
      const id = watchSourceId(c.id);
      return {
        id,
        addresses: c.addresses.map((a) => a.toLowerCase() as Address),
        topic0: c.topic0.map((t) => t.toLowerCase() as Hex),
        startBlock: c.startBlock,
        handle: (logs: readonly IndexedLog[], ctx) => {
          const put = ctx.db.query(
            `INSERT INTO watch_log (source, block_number, log_index, address, topics, data, block_hash, tx_hash, tx_index, ts)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          );
          for (const l of logs) put.run(id, l.blockNumber, l.logIndex, l.address, JSON.stringify(l.topics), l.data, l.blockHash, l.transactionHash, l.transactionIndex, l.timestamp);
        },
      };
    });
  }

  sources(): readonly LogSource[] {
    return this.#sources;
  }

  rollback(db: Database, forkPoint: number): void {
    db.query("DELETE FROM watch_log WHERE block_number > ?").run(forkPoint);
  }
}

export type WatchLogRow = {
  readonly blockNumber: number;
  readonly logIndex: number;
  readonly address: Address;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly blockHash: Hex;
  readonly transactionHash: Hex;
  readonly transactionIndex: number;
  readonly timestamp: number;
};

/** A watched source's stored logs in [from, to], in chain order. */
export function watchLogs(db: Database, sourceId: string, from: number, to: number): WatchLogRow[] {
  return db
    .query<
      { block_number: number; log_index: number; address: string; topics: string; data: string; block_hash: string; tx_hash: string; tx_index: number; ts: number },
      [string, number, number]
    >("SELECT * FROM watch_log WHERE source = ? AND block_number BETWEEN ? AND ? ORDER BY block_number, log_index")
    .all(sourceId, from, to)
    .map((r) => ({
      blockNumber: r.block_number,
      logIndex: r.log_index,
      address: r.address as Address,
      topics: JSON.parse(r.topics) as Hex[],
      data: r.data as Hex,
      blockHash: r.block_hash as Hex,
      transactionHash: r.tx_hash as Hex,
      transactionIndex: r.tx_index,
      timestamp: r.ts,
    }));
}
