import { describe, expect, test } from "bun:test";
import { decodeFunctionData, encodeAbiParameters, keccak256, stringToHex } from "viem";
import { openDb, type Database } from "../src/db";
import { AllUpstreamsFailedError, ConfigError, HandlerError, Indexer, MAX_CHUNK, normalizeLogs, UpstreamInconsistencyError, type IndexerOptions, type IndexerPlugin, type LogSource } from "../src/engine";
import { silentLogger } from "../src/log";
import { MULTICALL3_ABI } from "../src/multicall";
import { DeepReorgError } from "../src/reorg";
import { BusyError, RpcError, type Address, type Hex, type RpcLog, type RpcUpstream } from "../src/rpc";
import { FakeChain, FakeUpstream, type LogSpec } from "./fake-chain";

// A probe plugin: N sources, one per address, each storing its logs (idempotently) in `probe`.
const PING = keccak256(stringToHex("Ping(uint256)"));
const addr = (i: number) => `0x${(0xa0 + i).toString(16).padStart(40, "0")}` as Address;
const ping = (i: number, v: number): LogSpec => ({ address: addr(i), topics: [PING], data: encodeAbiParameters([{ type: "uint256" }], [BigInt(v)]) });

class Probe implements IndexerPlugin {
  readonly name = "probe";
  readonly migrations = ["CREATE TABLE probe (block_number INTEGER, log_index INTEGER, address TEXT, data TEXT, ts INTEGER, PRIMARY KEY (block_number, log_index))"];
  list: LogSource[];
  constructor(n: number, startBlock: number) {
    this.list = Array.from({ length: n }, (_, i) => this.source(i, startBlock));
  }
  source(i: number, startBlock: number): LogSource {
    return {
      id: `probe:${i}`,
      addresses: [addr(i)],
      topic0: [PING],
      startBlock,
      handle: (logs, ctx) => {
        const put = ctx.db.query("INSERT INTO probe VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
        for (const l of logs) put.run(l.blockNumber, l.logIndex, l.address, l.data, l.timestamp);
      },
    };
  }
  sources() {
    return this.list;
  }
  rollback(db: Database, fork: number) {
    db.query("DELETE FROM probe WHERE block_number > ?").run(fork);
  }
}

/** Every 7th block carries a ping from each of the first `n` addresses whose index divides the block. */
const pings = (n: number) => (b: number) => (b % 7 === 0 ? Array.from({ length: n }, (_, i) => i).filter((i) => b % (i + 2) !== 1).map((i) => ping(i, b)) : []);

function setup(o: { n?: number; blocks?: number; upstreams?: (chain: FakeChain) => FakeUpstream[]; opts?: Partial<IndexerOptions>; db?: Database; chain?: FakeChain } = {}) {
  const n = o.n ?? 2;
  const chain = o.chain ?? new FakeChain(1_000);
  if (!o.chain) chain.mine(o.blocks ?? 1_000, pings(n));
  const ups = o.upstreams?.(chain) ?? [new FakeUpstream(chain, { name: "a" })];
  const db = o.db ?? openDb();
  let t = 1_000_000;
  // 100-block chunks, as these tests were written for (the default is MAX_CHUNK, 150: tested on its own)
  const indexer = new Indexer({ db, upstreams: ups, log: silentLogger, now: () => (t += 10), chunkSize: 100, ...o.opts });
  const probe = new Probe(n, chain.first + 1);
  indexer.use(probe);
  return { chain, ups, db, indexer, probe };
}

const rows = (db: Database) => db.query<{ block_number: number; log_index: number; address: string; data: string }, []>("SELECT block_number, log_index, address, data FROM probe ORDER BY block_number, log_index").all();
const expected = (chain: FakeChain, upTo: number, n: number) =>
  chain
    .logsIn(chain.first + 1, upTo)
    .filter((l) => Array.from({ length: n }, (_, i) => addr(i).toLowerCase()).includes(l.address))
    .map((l) => ({ block_number: Number(BigInt(l.blockNumber)), log_index: Number(BigInt(l.logIndex)), address: l.address, data: l.data }));
const spans = (u: FakeUpstream) =>
  u.calls
    .filter((c) => c.method === "eth_getLogs")
    .map((c) => {
      const f = c.params[0] as { fromBlock: Hex; toBlock: Hex; address: Address | Address[] };
      return { from: Number(BigInt(f.fromBlock)), to: Number(BigInt(f.toBlock)), addresses: Array.isArray(f.address) ? f.address.length : 1 };
    });

describe("chunking", () => {
  test("covers [start, head − 20] in contiguous chunks of at most 100 blocks, one call per chunk for all sources", async () => {
    const { chain, ups, db, indexer } = setup({ n: 3 });
    const r = await indexer.syncToHead();
    expect(r.caughtUp).toBe(true);
    expect(indexer.cursor("probe:0")).toBe(chain.head - 20);
    const s = spans(ups[0]!);
    expect(s.every((x) => x.to - x.from + 1 <= 100 && x.addresses === 3)).toBe(true);
    for (let i = 1; i < s.length; i++) expect(s[i]!.from).toBe(s[i - 1]!.to + 1);
    expect(s[0]!.from).toBe(chain.first + 1);
    expect(s[s.length - 1]!.to).toBe(chain.head - 20);
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 3));
  });

  test("never asks for more than the upstream's advertised range", async () => {
    const { chain, ups, db, indexer } = setup({ upstreams: (c) => [new FakeUpstream(c, { maxLogRange: 10 })] });
    await indexer.syncToHead();
    expect(spans(ups[0]!).every((x) => x.to - x.from + 1 <= 10)).toBe(true);
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });

  test("halves a chunk the upstream rejects as too wide, and loses nothing", async () => {
    const { chain, ups, db, indexer } = setup({ upstreams: (c) => [new FakeUpstream(c, { enforceRange: 30 })] });
    await indexer.syncToHead();
    const s = spans(ups[0]!);
    expect(s.some((x) => x.to - x.from + 1 > 30)).toBe(true); // tried, refused
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
    expect(indexer.cursor("probe:1")).toBe(chain.head - 20);
  });

  test("splits the address list by the upstream's limit (PublicNode: 10)", async () => {
    const { chain, ups, db, indexer } = setup({ n: 5, upstreams: (c) => [new FakeUpstream(c, { maxLogAddresses: 2 })] });
    await indexer.syncToHead();
    const s = spans(ups[0]!);
    expect(s.every((x) => x.addresses <= 2)).toBe(true);
    expect(s.length).toBe(3 * Math.ceil((chain.head - 20 - chain.first) / 100));
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 5));
  });

  test("falls through to the next upstream on -32602 (a filter it won't take)", async () => {
    const { chain, ups, db, indexer } = setup({
      n: 4,
      upstreams: (c) => [new FakeUpstream(c, { name: "publicnode", enforceAddresses: 2 }), new FakeUpstream(c, { name: "official" })],
    });
    const r = await indexer.syncToHead();
    expect(r.upstream).toBe("official");
    expect(ups[0]!.count("eth_getLogs")).toBe(1);
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 4));
  });

  test("a source registered later backfills on its own cursor, then shares the group's calls", async () => {
    const { chain, ups, indexer, probe, db } = setup({ n: 1 });
    await indexer.syncToHead();
    probe.list.push(probe.source(1, chain.first + 1));
    chain.mine(200, pings(2));
    await indexer.syncToHead();
    expect(indexer.cursor("probe:0")).toBe(chain.head - 20);
    expect(indexer.cursor("probe:1")).toBe(chain.head - 20);
    const s = spans(ups[0]!);
    expect(s[s.length - 1]!.addresses).toBe(2); // merged once caught up
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });
});

describe("head cap", () => {
  test("toBlock never passes the serving upstream's own head − 20", async () => {
    const { chain, ups, indexer } = setup({ upstreams: (c) => [new FakeUpstream(c, { name: "lagging", lag: 37 })] });
    await indexer.syncToHead();
    expect(indexer.cursor("probe:0")).toBe(chain.head - 37 - 20);
    expect(spans(ups[0]!).every((x) => x.to <= ups[0]!.head - 20)).toBe(true);
  });

  test("advances only over blocks the serving upstream served: a call failing mid-chunk writes nothing", async () => {
    // a splits addresses one per call; its 4th getLogs (the second half of chunk 2) fails, and b is down.
    let n = 0;
    const { chain, ups, db, indexer } = setup({
      upstreams: (c) => [
        new FakeUpstream(c, { name: "a", maxLogAddresses: 1, fail: (m) => (m === "eth_getLogs" && ++n === 4 ? new RpcError("upstream hiccup", -32000) : undefined) }),
        new FakeUpstream(c, { name: "b" }),
      ],
    });
    ups[1]!.down = true;
    await expect(indexer.tick()).rejects.toThrow("every upstream failed");
    // Chunk 1 is in; chunk 2's first half was served but never written.
    const cursor = indexer.cursor("probe:0")!;
    expect(cursor).toBe(chain.first + 100);
    expect(indexer.cursor("probe:1")).toBe(cursor);
    expect(rows(db)).toEqual(expected(chain, cursor, 2));
    // Recovery: a stays down; b comes back with its head 300 blocks behind and indexes only to its own head − 20.
    ups[0]!.down = true;
    ups[1]!.down = false;
    ups[1]!.lag = 300;
    const r = await indexer.tick();
    expect(r.upstream).toBe("b");
    expect(indexer.cursor("probe:0")).toBe(ups[1]!.head - 20);
    expect(rows(db)).toEqual(expected(chain, ups[1]!.head - 20, 2));
  });

  test("a lagging fallback never moves cursors backwards", async () => {
    const { chain, ups, indexer } = setup({
      upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b", lag: 200 })],
      opts: { upstreamCooldownMs: 60_000 },
    });
    await indexer.syncToHead();
    const before = indexer.cursor("probe:0")!;
    // a goes down: b's safe head is far below our cursor, so the tick indexes nothing and rolls nothing back.
    ups[0]!.down = true;
    chain.mine(50, pings(2));
    const r = await indexer.tick();
    expect(r.upstream).toBe("b");
    expect(r.chunks).toBe(0);
    expect(r.rolledBackTo).toBeNull();
    expect(indexer.cursor("probe:0")).toBe(before);
  });

  test("a failing upstream cools down and the next one serves", async () => {
    const down = new RpcError("HTTP 503", undefined, 503);
    const { ups, indexer } = setup({ upstreams: (c) => [new FakeUpstream(c, { name: "a", fail: (m) => (m === "eth_blockNumber" ? down : undefined) }), new FakeUpstream(c, { name: "b" })] });
    expect((await indexer.tick()).upstream).toBe("b");
    expect((await indexer.tick()).upstream).toBe("b");
    expect(ups[0]!.count("eth_blockNumber")).toBe(1); // cooling: not retried on the second tick
    expect(indexer.status().cooling).toEqual(["a"]);
  });
});

describe("reorgs", () => {
  for (const mode of ["eip2935", "headers"] as const) {
    test(`rolls back to the fork point and re-indexes the new branch (${mode})`, async () => {
      const { chain, db, indexer } = setup({ upstreams: (c) => [new FakeUpstream(c, { ethCall: mode === "eip2935" })], opts: { maxRollback: 200 } });
      await indexer.syncToHead();
      const cursor = indexer.cursor("probe:0")!;
      const fork = cursor - 30;
      expect(rows(db).filter((x) => x.block_number > fork).length).toBeGreaterThan(0);
      // The newest stored block at or below the fork is where the rollback must land.
      const anchor = db.query<{ n: number }, [number]>("SELECT MAX(number) AS n FROM block WHERE number <= ?").get(fork)!.n;
      // Replace everything above the fork with a branch whose pings land on different blocks and carry other data.
      chain.reorg(fork, 80, (b) => (b % 5 === 0 ? [ping(0, b + 1_000_000), ping(1, b + 2_000_000)] : []));
      const r = await indexer.tick();
      expect(r.rolledBackTo).toBe(anchor);
      await indexer.syncToHead();
      expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
      expect(db.query<{ fork_point: number }, []>("SELECT fork_point FROM reorg_log").all()).toEqual([{ fork_point: anchor }]);
    });
  }

  test("the window check catches a lone stale log block under a matching tip", async () => {
    const { chain, db, indexer } = setup();
    await indexer.syncToHead();
    const tip = indexer.cursor("probe:0")!;
    // As if one log block in the window had been read from an orphaned branch during ingest.
    const victim = db.query<{ number: number }, [number, number]>("SELECT number FROM block WHERE number < ? AND number > ? - 50 ORDER BY number DESC LIMIT 1").get(tip, tip)!.number;
    db.query("UPDATE block SET hash = ? WHERE number = ?").run(keccak256(stringToHex("orphan")), victim);
    db.query("DELETE FROM probe WHERE block_number = ?").run(victim); // and its log was the orphan's, not this chain's
    const r = await indexer.tick();
    expect(r.rolledBackTo!).toBeLessThan(victim);
    await indexer.syncToHead();
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });

  test("a backfilling source that meets a stale stored hash below the window rolls back around it", async () => {
    const { chain, db, indexer, probe } = setup({ n: 2 });
    const late = probe.list.pop()!; // source 1 registers later
    await indexer.syncToHead();
    const tip = indexer.cursor("probe:0")!;
    // A deep block with logs of both sources, its hash stored (by source 0) as if from an orphan, far below the window.
    let victim = tip - 400;
    while (!(victim % 7 === 0 && victim % 2 === 0 && victim % 3 !== 1)) victim--;
    db.query("UPDATE block SET hash = ? WHERE number = ?").run(keccak256(stringToHex("orphan")), victim);
    // Source 1 backfills across that block: its freshly served hash disagrees with the stored one.
    probe.list.push(late);
    for (let i = 0; i < 20 && indexer.cursor("probe:1") !== tip; i++) await indexer.tick();
    const log = db.query<{ fork_point: number }, []>("SELECT fork_point FROM reorg_log").all();
    expect(log.length).toBe(1);
    expect(log[0]!.fork_point).toBeLessThan(victim);
    await indexer.syncToHead();
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
    expect(db.query<{ hash: string }, [number]>("SELECT hash FROM block WHERE number = ?").get(victim)!.hash).toBe(chain.header(victim)!.hash);
  });

  test("re-checks the newest 50 stored hashes by count, plus every chunk end since the last check, in one eth_call", async () => {
    const { chain, ups, db, indexer } = setup();
    await indexer.syncToHead();
    const tip = indexer.cursor("probe:0")!;
    const newest = db.query<{ number: number }, [number]>("SELECT number FROM block WHERE number <= ? ORDER BY number DESC LIMIT 50").all(tip).map((r) => r.number);
    // The sync wrote every chunk in one tick: each chunk end is a link, most of them older than the window reaches.
    const ends = [...Array.from({ length: 9 }, (_, i) => chain.first + 100 * (i + 1)), tip];
    expect(ends.filter((n) => !newest.includes(n)).length).toBeGreaterThan(3);
    chain.mine(10, pings(2));
    const calls = ups[0]!.count("eth_call");
    await indexer.tick();
    expect(ups[0]!.count("eth_call")).toBe(calls + 1);
    const last = ups[0]!.calls.filter((c) => c.method === "eth_call").at(-1)!;
    const sub = decodeFunctionData({ abi: MULTICALL3_ABI, data: (last.params[0] as { data: Hex }).data }).args[0];
    const checked = sub.map((c) => Number(BigInt(c.callData)));
    expect(checked.sort((a, b) => b - a)).toEqual([...new Set([...newest, ...ends])].sort((a, b) => b - a));
  });

  // One ping per address every 450 blocks, and three chunks per tick: the cursor trails the head by over 1,000 blocks
  // with no log block near it, the reviewer's probe. Only the stored chunk ends can show a reorg there.
  const sparse = (b: number) => (b % 450 === 0 ? [ping(0, b), ping(1, b)] : []);
  const behind = (opts: Partial<IndexerOptions> = {}) => {
    const chain = new FakeChain(1_000);
    chain.mine(2_000, sparse);
    return setup({ chain, opts: { maxChunksPerTick: 3, ...opts } });
  };

  test("catches a reorg below a cursor far behind the head when no log block is near it (sparse logs)", async () => {
    const { chain, db, indexer } = behind();
    await indexer.tick();
    await indexer.tick();
    const cursor = indexer.cursor("probe:0")!;
    expect(cursor).toBe(chain.first + 600);
    expect(chain.head - 20 - cursor).toBeGreaterThan(1_000);
    expect(db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM probe WHERE block_number > ?").get(cursor - 50)).toEqual({ n: 0 });
    // Everything above cursor − 30 is replaced; the new branch has pings in the stretch already indexed.
    chain.reorg(cursor - 30, chain.head - (cursor - 30), (b) => (b === cursor - 10 ? [ping(0, b), ping(1, b)] : sparse(b)));
    const r = await indexer.tick();
    expect(r.rolledBackTo).toBe(chain.first + 500); // the newest stored chunk end still canonical
    await indexer.syncToHead();
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
    expect(db.query("SELECT COUNT(*) AS n FROM reorg_log").get()).toEqual({ n: 1 });
  });

  test("a reorg deeper than maxRollback while catching up, seen by both upstreams, stops the indexer (sparse logs)", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(2_000, sparse);
    const { db, indexer } = setup({ chain, opts: { maxChunksPerTick: 3, maxRollback: 200 }, upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b" })] });
    await indexer.tick();
    await indexer.tick();
    const cursor = indexer.cursor("probe:0")!;
    chain.reorg(cursor - 450, chain.head - (cursor - 450), sparse);
    await expect(indexer.tick()).rejects.toBeInstanceOf(DeepReorgError);
    expect(indexer.status().lastError).toContain("refusing to guess");
    expect(db.query("SELECT COUNT(*) AS n FROM reorg_log").get()).toEqual({ n: 0 });
  });

  test("a reorg too deep to roll back that only one upstream reports is that upstream's fault: the indexer goes on", async () => {
    // two upstreams on two copies of one chain; only a's copy reorgs
    const mk = () => {
      const c = new FakeChain(1_000);
      c.mine(2_000, sparse);
      return c;
    };
    const left = mk();
    const right = mk();
    const a = new FakeUpstream(left, { name: "a" });
    const b = new FakeUpstream(right, { name: "b" });
    const { db, indexer } = setup({ chain: left, opts: { maxChunksPerTick: 3, maxRollback: 200 }, upstreams: () => [a, b] });
    await indexer.tick();
    await indexer.tick();
    const cursor = indexer.cursor("probe:0")!;
    left.reorg(cursor - 450, left.head - (cursor - 450), sparse);
    const r = await indexer.tick();
    expect(r.upstream).toBe("b");
    expect(indexer.cursor("probe:0")!).toBeGreaterThan(cursor);
    expect(db.query("SELECT COUNT(*) AS n FROM reorg_log").get()).toEqual({ n: 0 });
  });

  test("with no second upstream to confirm it, a deep reorg is not acted on and the indexer keeps trying", async () => {
    const { chain, db, indexer } = behind({ maxRollback: 200 });
    await indexer.tick();
    await indexer.tick();
    const cursor = indexer.cursor("probe:0")!;
    chain.reorg(cursor - 450, chain.head - (cursor - 450), sparse);
    const err = await indexer.tick().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AllUpstreamsFailedError);
    expect(String((err as Error).message)).toContain("no other upstream could confirm it");
    expect(db.query("SELECT COUNT(*) AS n FROM reorg_log").get()).toEqual({ n: 0 });
  });

  for (const mode of ["eip2935", "headers"] as const) {
    test(`a reorg between two chunks of one tick is caught next tick, under more than 50 newer stored hashes (${mode})`, async () => {
      // A ping in every block: each chunk stores 100 hashes, so the window alone only sees the newest chunk.
      const dense = (salt: number) => (b: number) => [ping(0, b + salt)];
      const chain = new FakeChain(1_000);
      chain.mine(600, dense(0));
      let reorged = false;
      const u = new FakeUpstream(chain, {
        name: "a",
        ethCall: mode === "eip2935",
        fail: (method, params) => {
          // As the third chunk's logs are asked for, the chain replaces everything above 1150 (its end header was read
          // ahead, during the second chunk's logs: the end-hash check takes the new one)
          if (!reorged && method === "eth_getLogs" && Number(BigInt((params[0] as { fromBlock: Hex }).fromBlock)) === 1_201) {
            reorged = true;
            chain.reorg(1_150, 450, dense(1_000_000));
          }
          return undefined;
        },
      });
      const { db, indexer } = setup({ n: 1, chain, upstreams: () => [u] });
      // Chunks 1-2 come from the old branch and 3-6 from the new one, in a single tick.
      expect((await indexer.tick()).caughtUp).toBe(true);
      expect(reorged).toBe(true);
      const r = await indexer.tick();
      expect(r.rolledBackTo).toBe(1_150);
      await indexer.syncToHead();
      expect(rows(db)).toEqual(expected(chain, chain.head - 20, 1));
    });
  }

  test("blocks the upstream can't vouch for (above its head) are unknown, not mismatched", async () => {
    const { chain, indexer } = setup({ upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b", lag: 30 })] });
    await indexer.syncToHead();
    const db = indexer.db;
    const before = db.query("SELECT COUNT(*) AS n FROM reorg_log").get();
    // Only b answers now; its EIP-2935 view stops 30 blocks short of our tip.
    const lagging = new Indexer({ db, upstreams: [new FakeUpstream(chain, { name: "b", lag: 30 })], log: silentLogger });
    lagging.use(new Probe(2, chain.first + 1));
    const r = await lagging.tick();
    expect(r.rolledBackTo).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM reorg_log").get()).toEqual(before);
  });

  test("a reorg deeper than maxRollback, seen by two upstreams, stops the indexer instead of guessing", async () => {
    const { chain, indexer } = setup({ opts: { maxRollback: 60 }, upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b" })] });
    await indexer.syncToHead();
    chain.reorg(chain.first + 100, 1_000, pings(2));
    await expect(indexer.tick()).rejects.toBeInstanceOf(DeepReorgError);
  });
});

describe("local failures", () => {
  test("a source whose handler keeps failing is quarantined; the rest of its group keeps advancing", async () => {
    const clock = { t: 1_000_000 };
    const { chain, db, indexer, probe } = setup({ opts: { now: () => (clock.t += 10), quarantineMs: 60_000 } });
    // Source 1's handler throws on its block-1400 ping (as a decode error or a range guard would), until fixed.
    let broken = true;
    const good = probe.list[1]!;
    probe.list[1] = {
      ...good,
      handle: (logs, ctx) => {
        if (broken && logs.some((l) => l.blockNumber === 1_400)) throw new Error("cannot decode");
        good.handle(logs, ctx);
      },
    };
    const r = await indexer.tick();
    expect(r.caughtUp).toBe(true); // quarantined sources don't hold the tick back
    expect(indexer.cursor("probe:0")).toBe(chain.head - 20);
    expect(indexer.cursor("probe:1")).toBe(1_300); // stopped before the failing chunk
    expect(indexer.status().quarantined).toEqual([
      { source: "probe:1", error: "source probe:1: cannot decode", since: expect.any(Number), retryAt: expect.any(Number), failures: 1 },
    ]);
    expect(indexer.status().cooling).toEqual([]);
    expect(rows(db).filter((x) => x.address === addr(0).toLowerCase())).toEqual(expected(chain, chain.head - 20, 1));
    // Retried after the back-off: still failing, so it backs off longer; then fixed, it catches up and leaves quarantine.
    clock.t += 60_000;
    await indexer.tick();
    expect(indexer.status().quarantined[0]).toMatchObject({ source: "probe:1", failures: 2 });
    broken = false;
    clock.t += 120_000;
    await indexer.syncToHead();
    expect(indexer.status().quarantined).toEqual([]);
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });

  test("a duplicate source id is a config error: no upstream cools down", async () => {
    const { indexer, probe } = setup({ upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b" })] });
    probe.list.push(probe.source(0, 1_001));
    const err = await indexer.tick().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toBe("source id probe:0 is not unique");
    expect(indexer.status().cooling).toEqual([]);
    expect(indexer.status().lastError).toBe("source id probe:0 is not unique");
  });

  test("a rollback hook that throws is a local error: no upstream cools down", async () => {
    const { chain, indexer, probe } = setup({ upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b" })] });
    await indexer.syncToHead();
    probe.rollback = () => {
      throw new Error("no such table: probe_v2");
    };
    chain.reorg(chain.head - 40, 41, pings(2));
    const err = await indexer.tick().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HandlerError);
    expect((err as Error).message).toContain("rollback hook of plugin probe");
    expect(indexer.status().cooling).toEqual([]);
  });
});

describe("backfill upstreams", () => {
  const twoTier = (n = 2) => {
    const chain = new FakeChain(1_000);
    chain.mine(1_000, pings(2));
    const primary = new FakeUpstream(chain, { name: "orbitflare" });
    const deep = new FakeUpstream(chain, { name: "pinax" });
    return { primary, deep, ...setup({ n, chain, upstreams: () => [primary], opts: { backfillUpstreams: [deep], backfillLag: 300 } }) };
  };

  test("serve only the sources far behind, up to backfillLag below the head; the primaries serve the rest", async () => {
    const { chain, primary, deep, db, indexer, probe } = twoTier();
    const late = probe.list.pop()!; // source 1 registers later
    await indexer.syncToHead();
    const edge = chain.head - 20 - 300;
    expect(spans(deep).length).toBeGreaterThan(0);
    expect(spans(deep).every((s) => s.to <= edge)).toBe(true);
    expect(spans(primary).every((s) => s.from > edge)).toBe(true);
    // Source 1 starts far behind: it backfills on pinax while orbitflare keeps source 0 at the head, in the same tick.
    probe.list.push(late);
    chain.mine(50, pings(2));
    const [p0, d0] = [spans(primary).length, spans(deep).length];
    const r = await indexer.tick();
    expect(r).toMatchObject({ upstream: "orbitflare", backfill: { upstream: "pinax", error: null } });
    expect(spans(primary).slice(p0)).toEqual([{ from: chain.head - 70 + 1, to: chain.head - 20, addresses: 1 }]);
    expect(spans(deep).slice(d0).every((s) => s.to <= chain.head - 20 - 300 && s.addresses === 1)).toBe(true);
    await indexer.syncToHead();
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });

  test("when every backfill upstream fails, sources far behind wait instead of spilling onto the primaries", async () => {
    const { chain, primary, deep, db, indexer } = twoTier();
    deep.down = true;
    const r = await indexer.tick();
    expect(r.caughtUp).toBe(false);
    expect(r.backfill).toMatchObject({ upstream: null, chunks: 0 });
    expect(r.backfill!.error).toContain("every upstream failed");
    expect(indexer.status().lastError).toContain("every upstream failed");
    expect(spans(primary)).toEqual([]);
    expect(indexer.cursor("probe:0")).toBe(chain.first);
    deep.down = false;
    await indexer.syncToHead();
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });
});

describe("idempotency and resumption", () => {
  test("a second sync over the same chain writes nothing new", async () => {
    const { chain, db, indexer } = setup();
    await indexer.syncToHead();
    const once = rows(db);
    db.query("UPDATE cursor SET block = ?").run(chain.first); // re-run every chunk over existing data
    const fresh = new Indexer({ db, upstreams: [new FakeUpstream(chain)], log: silentLogger });
    fresh.use(new Probe(2, chain.first + 1));
    await fresh.syncToHead();
    expect(rows(db)).toEqual(once);
  });

  test("a restarted indexer resumes at its cursors", async () => {
    const { chain, db, indexer } = setup();
    await indexer.syncToHead();
    const cursor = indexer.cursor("probe:0")!;
    chain.mine(150, pings(2));
    const u = new FakeUpstream(chain, { name: "after-restart" });
    const again = new Indexer({ db, upstreams: [u], log: silentLogger });
    again.use(new Probe(2, chain.first + 1));
    await again.syncToHead();
    expect(spans(u)[0]!.from).toBe(cursor + 1);
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
  });

  test("fills timestamps from headers when logs carry none, and uses them when they do", async () => {
    const official = setup({ upstreams: (c) => [new FakeUpstream(c, { blockTimestamps: false })] });
    await official.indexer.syncToHead();
    const orbit = setup({ chain: official.chain, upstreams: (c) => [new FakeUpstream(c, { blockTimestamps: true })] });
    await orbit.indexer.syncToHead();
    const ts = (db: Database) => db.query<{ block_number: number; ts: number }, []>("SELECT block_number, ts FROM probe ORDER BY block_number, log_index").all();
    expect(ts(official.db)).toEqual(ts(orbit.db));
    for (const r of ts(orbit.db)) expect(r.ts).toBe(official.chain.header(r.block_number)!.timestamp);
    // OrbitFlare-style logs need no header per log block: only one per chunk, for its end hash.
    const chunks = spans(orbit.ups[0]!).length;
    expect(orbit.ups[0]!.count("eth_getBlockByNumber")).toBe(chunks);
    expect(official.ups[0]!.count("eth_getBlockByNumber")).toBeGreaterThan(chunks);
  });
});

describe("run()", () => {
  test("goes straight on while behind, then polls every pollMs; a failed tick waits and retries", async () => {
    const sleeps: number[] = [];
    const ac = new AbortController();
    let t = 0;
    const { ups, indexer } = setup({
      opts: {
        pollMs: 5_000,
        maxChunksPerTick: 3,
        now: () => t,
        sleep: async (ms) => {
          sleeps.push(ms);
          if (sleeps.length === 5) ups[0]!.down = true;
          if (sleeps.length === 7) ac.abort();
        },
      },
    });
    await indexer.run(ac.signal);
    // 980 blocks = 10 chunks: ticks of 3, 3, 3 and 1, then caught up; then two failing ticks.
    expect(sleeps).toEqual([0, 0, 0, 5_000, 5_000, 5_000, 5_000]);
    expect(indexer.status().lastError).toContain("every upstream failed");
  });

  test("a deep reorg two upstreams see stops the loop", async () => {
    const { chain, indexer } = setup({ opts: { maxRollback: 60, sleep: async () => {} }, upstreams: (c) => [new FakeUpstream(c, { name: "a" }), new FakeUpstream(c, { name: "b" })] });
    await indexer.syncToHead();
    chain.reorg(chain.first + 100, 1_000, pings(2));
    await expect(indexer.run()).rejects.toBeInstanceOf(DeepReorgError);
  });

  test("a deep reorg nothing confirms does not stop the loop: it keeps trying, with the error in its status", async () => {
    const ac = new AbortController();
    let sleeps = 0;
    const { chain, indexer } = setup({
      opts: {
        maxRollback: 60,
        sleep: async () => {
          if (++sleeps === 3) ac.abort();
        },
      },
    });
    await indexer.syncToHead();
    chain.reorg(chain.first + 100, 1_000, pings(2));
    await indexer.run(ac.signal);
    expect(sleeps).toBe(3);
    expect(indexer.status().lastError).toContain("no other upstream could confirm it");
  });
});

/** An upstream that answers after `ms`, recording each call as it is asked and the most calls in flight per method. */
class Slow implements RpcUpstream {
  readonly name: string;
  readonly maxLogRange?: number;
  readonly asked: { method: string; params: readonly unknown[]; at: number }[] = [];
  readonly peak = new Map<string, number>();
  #inFlight = new Map<string, number>();
  #n = 0;
  constructor(
    readonly inner: FakeUpstream,
    readonly ms = 3,
  ) {
    this.name = inner.name;
    this.maxLogRange = inner.maxLogRange;
  }
  async request(method: string, params: readonly unknown[]): Promise<unknown> {
    this.asked.push({ method, params, at: this.#n++ });
    const n = (this.#inFlight.get(method) ?? 0) + 1;
    this.#inFlight.set(method, n);
    this.peak.set(method, Math.max(this.peak.get(method) ?? 0, n));
    try {
      await Bun.sleep(this.ms);
      return await this.inner.request(method, params);
    } finally {
      this.#inFlight.set(method, this.#inFlight.get(method)! - 1);
    }
  }
}

describe("head first (laggards after the head sources)", () => {
  test("a source far behind never holds the head sources back: they reach the safe head first, each tick", async () => {
    const { chain, ups, indexer, probe } = setup({ n: 2, opts: { maxChunksPerTick: 3, headLag: 200 } });
    await indexer.syncToHead();
    // a new source from the chain's first block: about 1,000 blocks behind the others
    probe.list.push(probe.source(2, chain.first + 1));
    chain.mine(30, pings(3));
    const r = await indexer.tick();
    expect(indexer.cursor("probe:0")).toBe(r.safeHead);
    expect(indexer.cursor("probe:1")).toBe(r.safeHead);
    // the laggard had the rest of the tick: two 100-block chunks
    expect(indexer.cursor("probe:2")).toBe(chain.first + 200);
    expect(r.caughtUp).toBe(false);
    // the head chunk went first, for the head sources only
    const first = spans(ups[0]!).at(-3)!;
    expect(first).toMatchObject({ addresses: 2 });
    await indexer.syncToHead();
    expect(indexer.cursor("probe:2")).toBe(indexer.cursor("probe:0"));
  });

  test("without a head lag the laggard is just the lowest cursor, as before", async () => {
    const { chain, indexer, probe } = setup({ n: 2, opts: { maxChunksPerTick: 3, headLag: 0 } });
    await indexer.syncToHead();
    probe.list.push(probe.source(2, chain.first + 1));
    chain.mine(30, pings(3));
    const before = indexer.cursor("probe:0");
    await indexer.tick();
    expect(indexer.cursor("probe:0")).toBe(before);
    expect(indexer.cursor("probe:2")).toBe(chain.first + 300);
  });
});

describe("reads per chunk", () => {
  test("150-block chunks by default, or the upstream's own span", async () => {
    const wide = setup({ opts: { chunkSize: undefined } });
    await wide.indexer.syncToHead();
    const s = spans(wide.ups[0]!);
    expect(MAX_CHUNK).toBe(150);
    expect(Math.max(...s.map((x) => x.to - x.from + 1))).toBe(150);
    const narrow = setup({ opts: { chunkSize: undefined }, upstreams: (c) => [new FakeUpstream(c, { maxLogRange: 90 })] });
    await narrow.indexer.syncToHead();
    expect(Math.max(...spans(narrow.ups[0]!).map((x) => x.to - x.from + 1))).toBe(90);
  });

  test("the next chunk's end header is read while this chunk's logs are in flight; every end hash before its own logs", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(1_000, pings(2));
    const slow = new Slow(new FakeUpstream(chain, { name: "a", blockTimestamps: true }));
    const { indexer, db } = setup({ chain, upstreams: () => [slow as unknown as FakeUpstream] });
    await indexer.syncToHead();
    expect(rows(db)).toEqual(expected(chain, chain.head - 20, 2));
    const logCalls = slow.asked.filter((c) => c.method === "eth_getLogs");
    // one read per chunk: nothing read ahead was thrown away on a plain catch-up
    expect(logCalls.length).toBe(Math.ceil((chain.head - 20 - chain.first) / 100));
    for (const c of logCalls) {
      const to = (c.params[0] as { toBlock: Hex }).toBlock;
      const header = slow.asked.find((h) => h.method === "eth_getBlockByNumber" && (h.params[0] as Hex) === to);
      expect(header && header.at < c.at).toBe(true);
    }
    // a header and a log call were in flight together
    const second = logCalls[1]!;
    const firstLogs = logCalls[0]!;
    const secondTo = (second.params[0] as { toBlock: Hex }).toBlock;
    const ahead = slow.asked.find((h) => h.method === "eth_getBlockByNumber" && (h.params[0] as Hex) === secondTo)!;
    expect(ahead.at).toBeLessThan(firstLogs.at + 3);
  });

  test("headers (timestamps for blockTimestamp 0, chunk ends) are read three at a time", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(400, (b) => (b % 2 === 0 ? [ping(0, b)] : []));
    const slow = new Slow(new FakeUpstream(chain, { name: "official" }));
    const { indexer, db } = setup({ n: 1, chain, upstreams: () => [slow as unknown as FakeUpstream] });
    await indexer.syncToHead();
    expect(rows(db).length).toBe(expected(chain, chain.head - 20, 1).length);
    expect(slow.peak.get("eth_getBlockByNumber")).toBe(3);
    const stored = db.query<{ ts: number }, []>("SELECT ts FROM probe ORDER BY block_number LIMIT 1").get()!;
    expect(stored.ts).toBeGreaterThan(0);
  });
});

describe("a busy upstream", () => {
  test("limiter contention is not a failure: no cool-down, no error left behind, the next tick goes on", async () => {
    let busy = true;
    const { chain, indexer } = setup({
      upstreams: (c) => [new FakeUpstream(c, { name: "a", fail: (m) => (busy && m === "eth_blockNumber" ? new BusyError("a: no capacity within 10000 ms") : undefined) })],
    });
    await expect(indexer.tick()).rejects.toThrow("every upstream failed");
    expect(indexer.status().cooling).toEqual([]);
    expect(indexer.status().lastError).toBeNull();
    busy = false;
    const r = await indexer.syncToHead();
    expect(r.safeHead).toBe(chain.head - 20);
  });
});

describe("normalizeLogs", () => {
  const base: RpcLog = {
    address: addr(0),
    topics: [PING],
    data: "0x",
    blockNumber: "0x10",
    blockHash: `0x${"ab".repeat(32)}`,
    transactionHash: `0x${"cd".repeat(32)}`,
    transactionIndex: "0x0",
    logIndex: "0x1",
  };
  const run = (logs: RpcLog[]) => normalizeLogs(logs, 0x10, 0x20, new Set([addr(0).toLowerCase()]), new Set([PING]), "t");

  test("sorts and dedupes", () => {
    const out = run([{ ...base, logIndex: "0x2" }, base, base]);
    expect(out.map((l) => l.logIndex)).toEqual([1, 2]);
  });

  test("rejects what no filter asked for", () => {
    expect(() => run([{ ...base, blockNumber: "0x21" }])).toThrow(UpstreamInconsistencyError);
    expect(() => run([{ ...base, address: addr(9) }])).toThrow(UpstreamInconsistencyError);
    expect(() => run([{ ...base, removed: true }])).toThrow(UpstreamInconsistencyError);
    expect(() => run([base, { ...base, logIndex: "0x5", blockHash: `0x${"ef".repeat(32)}` }])).toThrow(UpstreamInconsistencyError);
  });
});
