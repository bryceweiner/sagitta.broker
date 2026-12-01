// The log audit (engine.ts): an upstream that answers eth_getLogs with fewer logs than the chain holds is caught by
// re-reading a closed range from another upstream; a mismatch rolls back to the range's start, a range that keeps
// disagreeing is given up on and reported; the audit's cost stays bounded; and a log filter never carries more than
// maxFilterAddresses addresses.

import { describe, expect, test } from "bun:test";
import { encodeAbiParameters, keccak256, stringToHex } from "viem";
import { openDb, type Database } from "../src/db";
import { type AuditReport, Indexer, type IndexerOptions, type IndexerPlugin, type LogSource } from "../src/engine";
import { silentLogger } from "../src/log";
import type { Address, Hex, RpcLog, RpcUpstream } from "../src/rpc";
import { FakeChain, FakeUpstream, type LogSpec } from "./fake-chain";

const PING = keccak256(stringToHex("Ping(uint256)"));
const addr = (i: number) => `0x${(0xb0 + i).toString(16).padStart(40, "0")}` as Address;
const ping = (i: number, v: number): LogSpec => ({ address: addr(i), topics: [PING], data: encodeAbiParameters([{ type: "uint256" }], [BigInt(v)]) });

class Probe implements IndexerPlugin {
  readonly name = "probe";
  readonly migrations = ["CREATE TABLE probe (block_number INTEGER, log_index INTEGER, address TEXT, PRIMARY KEY (block_number, log_index))"];
  readonly list: LogSource[];
  constructor(n: number, startBlock: number) {
    this.list = Array.from({ length: n }, (_, i) => ({
      id: `probe:${i}`,
      addresses: [addr(i)],
      topic0: [PING],
      startBlock,
      handle: (logs, ctx) => {
        const put = ctx.db.query("INSERT INTO probe VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
        for (const l of logs) put.run(l.blockNumber, l.logIndex, l.address);
      },
    }));
  }
  sources() {
    return this.list;
  }
  rollback(db: Database, fork: number) {
    db.query("DELETE FROM probe WHERE block_number > ?").run(fork);
  }
}

/** An upstream that leaves out of its eth_getLogs answers every log `drop` picks (while `on`). */
class Lossy implements RpcUpstream {
  on = true;
  constructor(
    readonly inner: FakeUpstream,
    readonly drop: (l: RpcLog) => boolean,
  ) {}
  get name() {
    return this.inner.name;
  }
  get maxLogRange() {
    return this.inner.maxLogRange;
  }
  get maxLogAddresses() {
    return this.inner.maxLogAddresses;
  }
  async request(method: string, params: readonly unknown[]): Promise<unknown> {
    const out = await this.inner.request(method, params);
    if (method !== "eth_getLogs" || !this.on) return out;
    return (out as RpcLog[]).filter((l) => !this.drop(l));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 5));
const rows = (db: Database) => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM probe").get()!.n;

function setup(o: { lossy?: "a" | "b"; drop?: (l: RpcLog) => boolean; opts?: Partial<IndexerOptions>; n?: number } = {}) {
  const chain = new FakeChain(1_000);
  chain.mine(300, (b) => (b % 5 === 0 ? [ping(0, b), ping(1, b)] : []));
  const a = new FakeUpstream(chain, { name: "a" });
  const b = new FakeUpstream(chain, { name: "b" });
  const drop = o.drop ?? (() => false);
  const la = new Lossy(a, o.lossy === "a" ? drop : () => false);
  const lb = new Lossy(b, o.lossy === "b" ? drop : () => false);
  let t = 1_000_000;
  const reports: AuditReport[] = [];
  const db = openDb();
  const indexer = new Indexer({ db, upstreams: [la, lb], log: silentLogger, now: () => t, chunkSize: 100, audit: { everyMs: 60_000 }, onAudit: (r) => reports.push(r), ...o.opts });
  indexer.use(new Probe(o.n ?? 2, chain.first + 1));
  /** One poll a minute: the tick, then the audit's reads settle. */
  const minute = async () => {
    t += 60_000;
    const r = await indexer.tick();
    await settle();
    return r;
  };
  return { chain, a, b, la, lb, db, indexer, reports, minute, expected: () => chain.logsIn(chain.first + 1, chain.head - 20).length };
}

describe("the log audit", () => {
  test("a primary that drops a log is caught by the second upstream: rolled back, read again, then it matches", async () => {
    const s = setup({ lossy: "a", drop: (l) => Number(BigInt(l.blockNumber)) === 1_340 && l.logIndex === "0x1" });
    await s.minute(); // indexes to the head and starts the audit there
    expect(s.indexer.status().audit?.block).toBe(s.chain.head - 20);
    s.chain.mine(60, (b) => (b % 5 === 0 ? [ping(0, b), ping(1, b)] : []));
    await s.minute(); // the new blocks (block 1340's second log lost), and the audit reads them from b
    expect(rows(s.db)).toBe(s.expected() - 1);
    s.la.on = false; // a serves every log from now on
    await s.minute(); // the audit's verdict: a mismatch, rolled back to the range's start
    const miss = s.reports.find((r) => r.action === "rollback")!;
    expect(miss).toMatchObject({ upstream: "b", servedBy: ["a"], missingCount: 1, extraCount: 0, missing: [{ block: 1_340, logIndex: 1 }], tries: 1 });
    expect(miss.from).toBeLessThanOrEqual(1_340);
    expect(miss.to).toBeGreaterThanOrEqual(1_340);
    await s.minute(); // read again; the audit starts over on the range
    await s.minute();
    await s.minute();
    expect(rows(s.db)).toBe(s.expected());
    expect(s.reports.at(-1)?.action).toBe("match");
    expect(s.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM reorg_log WHERE upstream = 'audit:b'").get()!.n).toBe(1);
  });

  test("a range that still disagrees after maxTries rollbacks is given up on, reported, and passed", async () => {
    // the audit upstream itself is the lossy one: the store keeps the log, the audit never sees it
    const s = setup({ lossy: "b", drop: (l) => Number(BigInt(l.blockNumber)) === 1_340, opts: { audit: { everyMs: 60_000, maxTries: 2 } } });
    await s.minute();
    s.chain.mine(60, (b) => (b % 5 === 0 ? [ping(0, b), ping(1, b)] : []));
    for (let i = 0; i < 10; i++) await s.minute();
    const actions = s.reports.map((r) => r.action).filter((a) => a !== "match");
    expect(actions).toContain("rollback");
    const gaveUp = s.reports.find((r) => r.action === "gave-up")!;
    expect(gaveUp).toMatchObject({ upstream: "b", extraCount: 2, missingCount: 0, tries: 2 });
    // passed: the audit moves on and the store keeps every log
    expect(s.indexer.status().audit!.block!).toBeGreaterThanOrEqual(gaveUp.to);
    expect(rows(s.db)).toBe(s.expected());
    expect(s.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'gave-up'").get()!.n).toBe(1);
  });

  test("bounded: at most maxCalls eth_getLogs a run on the second upstream, and never deeper than `depth` (it skips ahead)", async () => {
    const s = setup({ opts: { audit: { everyMs: 60_000, maxCalls: 2, depth: 400 } }, n: 2 });
    s.b.calls.length = 0;
    await s.minute();
    // far more blocks than two 1,000-block calls cover, and deeper than `depth`
    s.chain.mine(3_000, (b) => (b % 50 === 0 ? [ping(0, b)] : []));
    for (let i = 0; i < 40; i++) {
      const before = s.b.count("eth_getLogs");
      const r = await s.minute();
      if (r.caughtUp) {
        // the audit's reads of this run went to b alone (the head pass is a's)
        expect(s.b.count("eth_getLogs") - before).toBeLessThanOrEqual(2);
      }
    }
    expect(s.reports.some((r) => r.action === "skipped")).toBe(true);
    const audit = s.indexer.status().audit!;
    expect(audit.block!).toBeGreaterThanOrEqual(s.chain.head - 20 - 400);
    // the notes behind the audit are pruned as it passes them
    const oldest = s.db.query<{ n: number | null }, []>("SELECT MIN(number) AS n FROM log_key").get()!.n;
    if (oldest !== null) expect(oldest).toBeGreaterThan(audit.block!);
    expect(s.reports.filter((r) => r.action === "rollback")).toHaveLength(0);
  });

  test("off with one upstream (no second to ask): nothing is noted", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(200, (b) => (b % 5 === 0 ? [ping(0, b)] : []));
    const db = openDb();
    const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { name: "only" })], log: silentLogger, chunkSize: 100, audit: {} });
    indexer.use(new Probe(1, chain.first + 1));
    await indexer.syncToHead();
    expect(indexer.status().audit).toBeNull();
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM log_key").get()!.n).toBe(0);
  });

  test("a log filter carries at most maxFilterAddresses addresses; the tick says when it ended", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(200, (b) => (b % 5 === 0 ? [ping(0, b), ping(3, b), ping(4, b)] : []));
    const u = new FakeUpstream(chain, { name: "a" });
    let t = 5_000_000;
    const indexer = new Indexer({ db: openDb(), upstreams: [u], log: silentLogger, chunkSize: 100, maxFilterAddresses: 2, now: () => t });
    indexer.use(new Probe(5, chain.first + 1));
    const r = await indexer.syncToHead();
    expect(r.at).toBe(t);
    const sizes = u.calls.filter((c) => c.method === "eth_getLogs").map((c) => {
      const a = (c.params[0] as { address: Hex | Hex[] }).address;
      return Array.isArray(a) ? a.length : 1;
    });
    expect(Math.max(...sizes)).toBe(2);
    expect(indexer.status()).toMatchObject({ filterAddresses: 5, maxFilterAddresses: 2 });
    t += 1;
  });
});
