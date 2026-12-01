import { describe, expect, test } from "bun:test";
import { decodeEventLog, type Hex } from "viem";
import { ANSWER_UPDATED_EVENT, proxyRoundId, splitRoundId } from "../src/chainlink/abi";
import { ChainlinkPlugin, feedHistory, feedInfo, feedLatest, feedStatus, MAX_HISTORY } from "../src/chainlink/plugin";
import { openDb } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import type { Address } from "../src/rpc";
import { answerLog, FakeChain, FakeUpstream, fakeProxy, RecordedChain, type ProxyState } from "./fake-chain";
import { loadEthUsdFixture } from "./fixtures";

describe("round ids", () => {
  test("pack the phase above the aggregator round", () => {
    expect(proxyRoundId(1, 3094n)).toBe(18_446_744_073_709_554_710n); // ETH / USD latestRoundData on 2026-11-04
    expect(splitRoundId(18_446_744_073_709_554_710n)).toEqual({ phase: 1, aggregatorRound: 3094n });
    expect(proxyRoundId(2, 1n) > proxyRoundId(1, 2n ** 32n)).toBe(true);
  });
});

describe("recorded ETH / USD rounds (mainnet)", async () => {
  const fx = loadEthUsdFixture();
  const decoded = fx.logs.map((l) => ({ log: l, ...decodeEventLog({ abi: [ANSWER_UPDATED_EVENT], data: l.data, topics: l.topics as [Hex, ...Hex[]] }).args }));
  // The fixture has no headers for these blocks: give each log's block its own hash and the round's updatedAt.
  const headers = decoded.map((d) => ({ number: Number(BigInt(d.log.blockNumber)), hash: d.log.blockHash, parentHash: d.log.blockHash, timestamp: Number(d.updatedAt) }));
  const chain = new RecordedChain(headers, fx.logs, Number(fx.range.toBlock) + 20);
  const latest = fx.latestRoundData!;
  const proxyState: ProxyState = {
    phases: fx.feed.phases.map((p) => p.aggregator),
    decimals: fx.feed.decimals,
    description: fx.feed.description,
    latest: { roundId: BigInt(latest.roundId), answer: BigInt(latest.answer), startedAt: BigInt(latest.startedAt), updatedAt: BigInt(latest.updatedAt) },
  };
  const u = new FakeUpstream(chain, { name: "official", contracts: new Map([[fx.feed.proxy.toLowerCase(), fakeProxy(proxyState)]]) });
  const db = openDb();
  const plugin = new ChainlinkPlugin();
  const indexer = new Indexer({ db, upstreams: [u], log: silentLogger, maxChunksPerTick: 10_000, tickBudgetMs: 60_000 });
  indexer.use(plugin);
  const proxy = fx.feed.proxy as Address;
  plugin.addFeed({ proxy, schedule: "crypto", heartbeat: 86_400, startBlock: headers[0]!.number - 500, label: "ETH" });
  await indexer.syncToHead();

  test("discovers the proxy's phase, decimals and description", () => {
    expect(feedInfo(db, proxy)).toMatchObject({ description: "ETH / USD", decimals: 8, phaseId: 1, phases: [{ phase: 1, aggregator: fx.feed.aggregator.toLowerCase() }] });
  });

  test("stores every AnswerUpdated with the proxy round id and the scaled price", () => {
    const h = feedHistory(db, proxy, 0, 2 ** 40);
    expect(h.length).toBe(decoded.length);
    h.forEach((r, i) => {
      const d = decoded[i]!;
      expect(r.roundId).toBe(proxyRoundId(1, d.roundId));
      expect(r.answer).toBe(d.current);
      expect(r.price).toBe(Number(d.current) / 1e8);
      expect(r.updatedAt).toBe(Number(d.updatedAt));
      expect(r.blockNumber).toBe(Number(BigInt(d.log.blockNumber)));
    });
  });

  test("latest equals the proxy's latestRoundData, from the indexed round", () => {
    const l = feedLatest(db, proxy)!;
    expect(l.roundId).toBe(BigInt(latest.roundId));
    expect(l.answer).toBe(BigInt(latest.answer));
    expect(l.blockNumber).not.toBeNull();
  });

  test("status: crypto feeds are always open, stale past the heartbeat", () => {
    const last = Number(decoded.at(-1)!.updatedAt);
    expect(feedStatus(db, proxy, last + 60)).toMatchObject({ state: "open", market: { open: true } });
    expect(feedStatus(db, proxy, last + 86_400 + 301)!.state).toBe("stale");
  });

  test("re-indexing the range adds nothing", async () => {
    db.query("UPDATE cursor SET block = start_block - 1").run();
    const again = new Indexer({ db, upstreams: [u], log: silentLogger, maxChunksPerTick: 10_000, tickBudgetMs: 60_000 });
    again.use(new ChainlinkPlugin());
    await again.syncToHead();
    expect(db.query("SELECT COUNT(*) AS n FROM cl_round").get()).toEqual({ n: decoded.length });
  });
});

describe("phases", () => {
  const PROXY = "0x78f3556b67e17df817d51ef5a990cdaf09e8d3a9" as Address;
  const SECONDARY = "0x5058adee53b04e374d8bedbad634bc4778f50b22" as Address;
  const AGG_A = "0x6091e64eb7138eef066a80fd3a0d7427b91f2721" as Address;
  const AGG_B = "0x00000000000000000000000000000000000b0b0b" as Address;

  function setup() {
    const chain = new FakeChain(5_000, 1_793_750_400, 1);
    const state: ProxyState = { phases: [AGG_A], decimals: 8, description: "ETH / USD", latest: { roundId: proxyRoundId(1, 5n), answer: 2_300n * 10n ** 8n, startedAt: 0n, updatedAt: 0n } };
    let t = Date.parse("2026-11-04T08:00:00Z");
    const u = new FakeUpstream(chain, { contracts: new Map([[PROXY, fakeProxy(state)], [SECONDARY, fakeProxy(state)]]) });
    const db = openDb();
    const plugin = new ChainlinkPlugin({ phaseRefreshMs: 600_000 });
    const indexer = new Indexer({ db, upstreams: [u], log: silentLogger, now: () => t });
    indexer.use(plugin);
    return { chain, state, u, db, plugin, indexer, advance: (ms: number) => (t += ms) };
  }

  test("a new phase is found on the next refresh and indexed from just after the last check", async () => {
    const { chain, state, db, plugin, indexer, advance } = setup();
    // Phase 1: aggregator A's rounds 1-5 at blocks 5040, 5080, ..., 5200 (head 5240, safe head 5220).
    chain.mine(240, (b) => (b % 40 === 0 && b <= 5_200 ? [answerLog(AGG_A, { answer: BigInt(b) * 10n ** 8n, roundId: BigInt((b - 5_000) / 40), updatedAt: 1_793_750_400 + b })] : []));
    plugin.addFeed({ proxy: PROXY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    await indexer.syncToHead();
    const checked = db.query<{ b: number }, []>("SELECT phase_checked_block AS b FROM cl_feed").get()!.b;
    expect(checked).toBe(5_240);
    expect(feedLatest(db, PROXY)).toMatchObject({ roundId: proxyRoundId(1, 5n), blockNumber: 5_200 });

    // The proxy moves to aggregator B (rounds 1-3 at 5250, 5275, 5300). A transmits once more, at 5290, which the proxy
    // no longer serves.
    state.phases.push(AGG_B);
    state.latest = { roundId: proxyRoundId(2, 2n), answer: 1n, startedAt: 0n, updatedAt: 0n };
    chain.mine(100, (b) =>
      b % 25 === 0 && b <= 5_300
        ? [answerLog(AGG_B, { answer: 7n * 10n ** 8n, roundId: BigInt((b - 5_225) / 25), updatedAt: 1_793_750_400 + b })]
        : b === 5_290
          ? [answerLog(AGG_A, { answer: 1n, roundId: 6n, updatedAt: 1_793_750_400 + b })]
          : [],
    );
    await indexer.syncToHead(); // not due yet: still phase 1 only
    expect(feedInfo(db, PROXY)!.phases.length).toBe(1);
    advance(600_001);
    await indexer.syncToHead();
    const info = feedInfo(db, PROXY)!;
    expect(info.phases).toEqual([
      { phase: 1, aggregator: AGG_A, startBlock: 5_001, endBlock: chain.head },
      { phase: 2, aggregator: AGG_B, startBlock: checked + 1, endBlock: null },
    ]);
    await indexer.syncToHead();
    const l = feedLatest(db, PROXY)!;
    expect(splitRoundId(l.roundId)).toEqual({ phase: 2, aggregatorRound: 3n });
    // History as the proxy served it: phase 1's late round 6 (after phase 2's first round) is left out.
    const h = feedHistory(db, PROXY, 0, 2 ** 40);
    expect(h.map((r) => [r.phase, Number(splitRoundId(r.roundId).aggregatorRound)])).toEqual([
      [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [2, 1], [2, 2], [2, 3],
    ]);
    expect(db.query("SELECT COUNT(*) AS n FROM cl_round WHERE phase = 1 AND agg_round = 6").get()).toEqual({ n: 1 });
  });

  test("two proxies over one aggregator (SVR primary and secondary) each keep their rounds", async () => {
    const { chain, db, plugin, indexer } = setup();
    chain.mine(100, (b) => (b % 30 === 0 ? [answerLog(AGG_A, { answer: 5n, roundId: BigInt(b), updatedAt: b })] : []));
    plugin.addFeed({ proxy: PROXY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    plugin.addFeed({ proxy: SECONDARY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    await indexer.syncToHead();
    // Rounds at 5010, 5040 and 5070 are below the safe head (5080); 5100 is not yet.
    expect(feedHistory(db, PROXY, 0, 2 ** 40).map((r) => r.blockNumber)).toEqual([5_010, 5_040, 5_070]);
    expect(feedHistory(db, SECONDARY, 0, 2 ** 40).map((r) => r.blockNumber)).toEqual([5_010, 5_040, 5_070]);
  });

  test("the latestRoundData seed answers 'last update' before any round is indexed", async () => {
    const { chain, state, db, plugin, indexer } = setup();
    chain.mine(60);
    state.latest = { roundId: proxyRoundId(1, 77n), answer: 2_291n * 10n ** 8n, startedAt: 0n, updatedAt: 1_793_740_000n };
    plugin.addFeed({ proxy: PROXY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    await indexer.tick();
    expect(feedLatest(db, PROXY)).toEqual({ roundId: proxyRoundId(1, 77n), phase: 1, answer: 2_291n * 10n ** 8n, price: 2_291, updatedAt: 1_793_740_000, blockNumber: null });
  });

  test("a reorg drops the rounds above the fork point", async () => {
    const { chain, db, plugin, indexer } = setup();
    chain.mine(150, (b) => (b % 10 === 0 ? [answerLog(AGG_A, { answer: 1n, roundId: BigInt(b), updatedAt: b })] : []));
    plugin.addFeed({ proxy: PROXY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    await indexer.syncToHead();
    chain.reorg(chain.head - 40, 41);
    await indexer.syncToHead();
    const rows = db.query<{ block_number: number }, []>("SELECT block_number FROM cl_round").all();
    expect(Math.max(...rows.map((r) => r.block_number))).toBeLessThanOrEqual(chain.head - 41);
  });

  test("a proxy whose reads fail backs off instead of costing a call every tick", async () => {
    const { chain, u, db, plugin, indexer, advance } = setup();
    chain.mine(60);
    const BAD = "0x00000000000000000000000000000000000bad00" as Address; // no code: every read reverts
    plugin.addFeed({ proxy: BAD, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    await indexer.tick();
    const after = u.count("eth_call");
    expect(after).toBe(1); // the one refresh read (nothing stored yet, so no reorg check)
    await indexer.tick();
    await indexer.tick();
    expect(u.count("eth_call")).toBe(after); // backing off: not due
    advance(60_001);
    await indexer.tick();
    expect(u.count("eth_call")).toBe(after + 1); // retried once, then backs off twice as long
    advance(60_001);
    await indexer.tick();
    expect(u.count("eth_call")).toBe(after + 1);
    expect(feedInfo(db, BAD)).toMatchObject({ phaseId: null, decimals: null, phases: [] });
    expect(db.query("SELECT failures FROM cl_feed WHERE proxy = ?").get(BAD)).toEqual({ failures: 2 });
  });

  test("history reads clamp their limit", async () => {
    const { chain, db, plugin, indexer } = setup();
    chain.mine(100, (b) => (b % 10 === 0 ? [answerLog(AGG_A, { answer: 1n, roundId: BigInt(b), updatedAt: b })] : []));
    plugin.addFeed({ proxy: PROXY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    await indexer.syncToHead();
    expect(feedHistory(db, PROXY, 0, 2 ** 40, 0).length).toBe(1);
    expect(feedHistory(db, PROXY, 0, 2 ** 40, 1e12).length).toBe(8);
    expect(MAX_HISTORY).toBe(5_000);
  });

  test("removed feeds stop producing sources", () => {
    const { plugin } = setup();
    plugin.addFeed({ proxy: PROXY, schedule: "crypto", heartbeat: 86_400, startBlock: 5_001 });
    plugin.removeFeed(PROXY);
    expect(plugin.sources()).toEqual([]);
  });
});
