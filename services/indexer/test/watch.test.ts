// The WatchPlugin (src/watch/plugin.ts): a few fixed contracts' raw logs, stored as they came, for readers that decode
// them themselves (the box's governance alerts and stock-token watch), with a cursor that says how far they are whole.

import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, keccak256, stringToHex } from "viem";
import { openDb } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import type { Address, Hex } from "../src/rpc";
import { WatchPlugin, watchLogs, watchSourceId } from "../src/watch/plugin";
import { FakeChain, FakeUpstream } from "./fake-chain";

const EVENT = keccak256(stringToHex("Scheduled(uint256)"));
const OTHER = keccak256(stringToHex("Other(uint256)"));
const TIMELOCK = "0x00000000000000000000000000000000000000a1" as Address;
const log = (topic: Hex, v: number) => ({ address: TIMELOCK, topics: [topic], data: encodeAbiParameters([{ type: "uint256" }], [BigInt(v)]) });

describe("WatchPlugin", () => {
  test("stores the watched events in order with their block, hash and time; a reorg drops the rows above it", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(300, (b) => (b % 10 === 0 ? [log(EVENT, b), log(OTHER, b)] : []));
    const db = openDb();
    const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { blockTimestamps: true })], log: silentLogger });
    indexer.use(new WatchPlugin([{ id: `governance:${TIMELOCK}`, addresses: [TIMELOCK], topic0: [EVENT], startBlock: 1_001 }]));
    const r = await indexer.syncToHead();
    const id = watchSourceId(`governance:${TIMELOCK}`);
    expect(indexer.cursor(id)).toBe(r.safeHead);
    const rows = watchLogs(db, id, 1_001, r.safeHead);
    // only the watched event, every tenth block up to the safe head
    expect(rows.map((x) => x.blockNumber)).toEqual(Array.from({ length: Math.floor((r.safeHead - 1_000) / 10) }, (_, i) => 1_010 + 10 * i));
    expect(rows.every((x) => x.topics[0] === EVENT && x.address === TIMELOCK && x.timestamp > 0)).toBe(true);
    expect(rows[0]!.blockHash).toBe(chain.header(1_010)!.hash);
    expect(watchLogs(db, id, 1_100, 1_150).map((x) => x.blockNumber)).toEqual([1_100, 1_110, 1_120, 1_130, 1_140, 1_150]);
    indexer.rollbackTo(1_200);
    expect(watchLogs(db, id, 1_001, 2_000).at(-1)!.blockNumber).toBe(1_200);
    expect(indexer.cursor(id)).toBe(1_200);
  });
});
