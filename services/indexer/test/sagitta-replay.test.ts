// The Sagitta handlers replayed against a local fixture chain (sagitta-story.ts): the folded tables against what the
// events say, a restart mid-story, and reorgs (every table after a reorg equals a fresh index of the surviving chain).

import { describe, expect, test } from "bun:test";
import { openDb, type Database } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import {
  accountBalances,
  marketReadings,
  referralHits,
  registryState,
  sagittaMarket,
  sagittaMarkets,
  sagittaPositions,
  sagittaRealized,
  sagittaTickets,
  sagittaTrades,
  tokenHolders,
} from "../src/sagitta/reads";
import { SagittaPlugin, TOKEN_TEMPLATE, feedCursor, marketSourceId, tokenSourceId } from "../src/sagitta/plugin";
import type { ChildSource, LogSource } from "../src/engine";
import { tradeEvents } from "../src/sagitta/events";
import { FakeChain, FakeUpstream } from "./fake-chain";
import { A, DUST, E, ROUND_APPLIED, S1, story, storyChain, storyContracts } from "./sagitta-story";

function build(chain: FakeChain, db: Database = openDb()) {
  const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] });
  const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  indexer.use(plugin);
  return { db, plugin, indexer };
}

/** Index to the safe head, then one more tick so the refresh reads the new markets' immutables. */
async function sync(indexer: Indexer): Promise<void> {
  await indexer.syncToHead();
  await indexer.tick();
}

/** Every Sagitta table, as rows, for comparing two indexes of one chain. */
function dump(db: Database): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of [
    "market",
    "market_state",
    "market_state_log",
    "ticket",
    "pos_event",
    "position",
    "realized",
    "referral",
    "referral_hit",
    "fee",
    "burn",
    "reading",
    "side_token",
    "epoch",
    "epoch_log",
    "token_transfer",
    "balance",
    "registry_log",
    "trade_event",
  ]) {
    out[t] = db.query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all().map((r) => {
      const { meta_at: _, ...rest } = r as Record<string, unknown>;
      return rest;
    });
  }
  return out;
}

describe("Sagitta replay", () => {
  test("discovers the factory, both markets and every side token from the listing events", async () => {
    const chain = storyChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const markets = sagittaMarkets(db);
    expect(markets.map((m) => [m.address, m.kind, m.symbol, m.version, m.factory])).toEqual([
      [A.market, 0, "PONS", 1, A.factory],
      [A.feedMarket, 1, "ETH", 1, A.factory],
    ]);
    expect(markets[0]).toMatchObject({ source: A.pool, coin: A.coin, tokens: [A.up, A.down], upOnRise: true, fee: 10_000, designated: true, lister: A.alice });
    expect(markets[1]).toMatchObject({ source: A.proxy, coin: null, tokens: [A.feedUp, A.feedDown] });
    for (const id of [marketSourceId(A.market), marketSourceId(A.feedMarket), tokenSourceId(A.up), tokenSourceId(A.down), tokenSourceId(A.down1), "sagitta-factory:" + A.factory]) {
      expect(indexer.cursor(id)).toBe(chain.head - 5);
    }
    // the refresh read the immutables, so NAV and liveness are in
    expect(markets[0]!.params).toEqual({ dust: DUST, virtualShares: DUST, virtualAssets: DUST, minLiveSupply: 10n ** 12n });
    expect(markets[0]!.coinDecimals).toBe(18);
    expect(registryState(db).versions).toEqual([{ version: 1, factory: A.factory, marketImpl: A.marketImpl, sideImpl: A.sideImpl, sunset: false, paused: false, addedBlock: 1_001 }]);
  });

  test("folds market_state from the events", async () => {
    const chain = storyChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const s = sagittaMarket(db, A.market)!.state!;
    expect(s).toMatchObject({
      status: 2,
      pot: [11n * 10n ** 15n, 9n * 10n ** 16n],
      // Up: 8 minted, 2 and 4 redeemed (the lost redeem's 4 came back); Down: rolled to epoch 1 (3 units) plus 2 minted
      supply: [2n * E, 5n * E],
      escrowShares: [0n, 0n],
      escrow: 0n,
      // carol's referral share and five executor bounties, less carol's claim
      totalOwed: 5n * 10n ** 14n,
      // collectFees took 1.4e15; the rolling mint accrued 1e14 after it
      accruedBurn: 10n ** 14n,
      head: 6,
      tail: 6,
      lastTickWad: 102n * E,
      epoch: [0, 1],
      cursor: null,
      readings: 2,
    });
    expect(s.retireTime).toBe(chain.startTs + 36);
    expect(s.navE36).not.toBeNull();
    expect(s.live).toEqual([true, true]);
    const f = sagittaMarket(db, A.feedMarket)!.state!;
    expect(f).toMatchObject({ status: 0, pot: [DUST, DUST], lastTickWad: 80n * E, cursor: feedCursor(ROUND_APPLIED), readings: 1 });
    expect(feedCursor(ROUND_APPLIED)).toBe((1n << 32n) | 6n);
    expect(marketReadings(db, A.feedMarket, { applied: false }).map((r) => r.kind)).toEqual(["seed", "skip", "rebalance"]);
    expect(marketReadings(db, A.market).map((r) => [r.kind, r.paid])).toEqual([
      ["seed", null],
      ["rebalance", 0n],
      ["rebalance", 10n ** 16n],
    ]);
  });

  test("tickets run from commit to fill, refund or lost", async () => {
    const chain = storyChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const t = sagittaTickets(db, { market: A.market }).reverse();
    expect(t.map((x) => [x.id, x.kind, x.status])).toEqual([
      [0n, 0, "filled"],
      [1n, 0, "filled"],
      [2n, 1, "filled"],
      [3n, 1, "lost"],
      [4n, 1, "filled"],
      [5n, 0, "filled"],
    ]);
    expect(t[3]).toMatchObject({ owner: A.dave, refundTo: A.erin, refundReason: 4 });
    expect(t[0]).toMatchObject({ referrer: A.carol, gross: 10n ** 17n, shares: S1 });
  });

  test("positions at average cost per market, side and epoch; the convert carries the basis; wins and losses", async () => {
    const chain = storyChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const pos = (account: string) =>
      sagittaPositions(db, { account: account as `0x${string}` })
        .map((p) => [p.base, p.side, p.epoch, p.shares, p.cost])
        .sort();
    // alice minted 8 for 0.1, gave dave 4 (with half the basis), redeemed 2
    expect(pos(A.alice)).toEqual([[A.market, 0, 0, 2n * E, 25n * 10n ** 15n]]);
    // dave's lost redeem went back to erin, so the basis followed; erin then redeemed at a loss
    expect(pos(A.dave)).toEqual([[A.market, 0, 0, 0n, 0n]]);
    expect(pos(A.erin)).toEqual([[A.market, 0, 0, 0n, 0n]]);
    // bob's epoch-0 Down shares converted into epoch 1 with their basis, next to the epoch-1 mint
    expect(pos(A.bob)).toEqual([
      [A.market, 1, 0, 0n, 0n],
      [A.market, 1, 1, 5n * E, 15n * 10n ** 16n],
    ]);
    expect(sagittaPositions(db, { account: A.keeper })).toEqual([]);
    const realized = sagittaRealized(db);
    expect(realized.map((r) => [r.account, r.kind, r.cost, r.out, r.gain])).toEqual([
      [A.alice, "redeem", 25n * 10n ** 15n, 288n * 10n ** 14n, 38n * 10n ** 14n],
      [A.erin, "redeem", 5n * 10n ** 16n, 4n * 10n ** 16n, -(10n ** 16n)],
    ]);
    expect(db.query("SELECT account FROM win").all()).toEqual([{ account: A.alice }]);
    expect(db.query("SELECT account FROM loss").all()).toEqual([{ account: A.erin }]);
    expect(sagittaTrades(db).map((x) => [x.kind, x.account, x.eth])).toEqual([
      ["mint", A.alice, 10n ** 17n],
      ["mint", A.bob, 5n * 10n ** 16n],
      ["redeem", A.alice, 288n * 10n ** 14n],
      ["redeem", A.erin, 4n * 10n ** 16n],
      ["mint", A.bob, 10n ** 17n],
    ]);
  });

  test("referrals, fees, burns, epochs, balances and the feed", async () => {
    const chain = storyChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    expect(referralHits(db).map((h) => [h.referrer, h.funder, h.deposit, h.fee])).toEqual([[A.carol, A.alice, 10n ** 17n, 4n * 10n ** 14n]]);
    expect(db.query("SELECT recipient, referrer FROM referral").all()).toEqual([{ recipient: A.alice, referrer: A.carol }]);
    expect(db.query("SELECT COUNT(*) AS n FROM fee").get()).toEqual({ n: 5 });
    expect(db.query("SELECT kind, contract, eth FROM burn ORDER BY block_number, log_index").all()).toEqual([
      { kind: "collect", contract: A.market, eth: String(14n * 10n ** 14n) },
      { kind: "deposit", contract: A.burnVault, eth: String(14n * 10n ** 14n) },
    ]);
    expect(db.query("SELECT side, epoch, token, rest, claim FROM epoch WHERE market = ? ORDER BY side, epoch").all(A.market)).toEqual([
      { side: 0, epoch: 0, token: A.up, rest: "0", claim: "0" },
      { side: 1, epoch: 0, token: A.down, rest: "0", claim: "0" },
      { side: 1, epoch: 1, token: A.down1, rest: "0", claim: "0" },
    ]);
    expect(db.query("SELECT rest, claim FROM epoch_log WHERE market = ? ORDER BY block_number").all(A.market)).toEqual([
      { rest: String(5n * E), claim: String(3n * E) },
      { rest: "0", claim: "0" },
    ]);
    expect(tokenHolders(db, A.up)).toEqual([{ account: A.alice, amount: 2n * E }]);
    expect(tokenHolders(db, A.down1)).toEqual([{ account: A.bob, amount: 5n * E }]);
    expect(accountBalances(db, A.bob)).toEqual([{ token: A.down1, market: A.market, side: 1, epoch: 1, amount: 5n * E }]);
    const kinds = tradeEvents(db, { market: A.market, limit: 500 })
      .reverse()
      .map((e) => e.kind);
    expect(kinds).toEqual(["listed", "seed", "commit", "reanchor", "buy", "commit", "buy", "rebalance", "commit", "sell", "commit", "refund", "commit", "sell", "claim", "collect", "donate", "commit", "roll", "buy", "convert", "retire", "freeze"]);
    expect(tradeEvents(db, { kinds: ["refund"] })[0]!.data).toMatchObject({ reason: "reading lost", kind: "redeem" });
  });

  test("a restart mid-story resumes to the same tables", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(25, story(chain));
    const first = build(chain);
    await sync(first.indexer);
    chain.mine(1_044 - chain.head + 60, story(chain));
    const again = build(chain, first.db);
    await sync(again.indexer);
    const fresh = build(chain);
    await sync(fresh.indexer);
    expect(dump(again.db)).toEqual(dump(fresh.db));
  });

  for (const fork of [1_004, 1_011, 1_017, 1_024, 1_031, 1_035, 1_041]) {
    test(`a reorg at ${fork} leaves every table as a fresh index of the surviving chain`, async () => {
      const chain = storyChain(70);
      const { db, indexer } = build(chain);
      await sync(indexer);
      // the new branch is quiet from the fork on
      chain.reorg(fork, chain.head - fork);
      await sync(indexer);
      const fresh = build(chain);
      await sync(fresh.indexer);
      expect(dump(db)).toEqual(dump(fresh.db));
    });
  }

  test("head first: a token source left behind (quarantined) while its market runs ahead folds to the same tables", async () => {
    const chain = storyChain(70);
    const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] });
    // the first token handler that sees a log fails once: that source is quarantined while the rest of its group goes on
    const make = plugin.templates[TOKEN_TEMPLATE]!;
    let failed: string | null = null;
    (plugin as unknown as { templates: Record<string, (c: ChildSource) => LogSource> }).templates = {
      ...plugin.templates,
      [TOKEN_TEMPLATE]: (child) => {
        const src = make(child);
        return {
          ...src,
          handle: (logs, ctx) => {
            if (failed === null && logs.length > 0) {
              failed = src.id;
              throw new Error("injected");
            }
            src.handle(logs, ctx);
          },
        };
      },
    };
    let t = 1_000_000;
    const db = openDb();
    // two-block chunks, a two-block head lag and one chunk per tick: the laggard only gets what the head sources leave
    const indexer = new Indexer({
      db,
      upstreams: [new FakeUpstream(chain, { contracts: storyContracts() })],
      log: silentLogger,
      confirmations: 5,
      chunkSize: 2,
      headLag: 2,
      maxChunksPerTick: 1,
      quarantineMs: 3_000,
      now: () => (t += 10),
    });
    indexer.use(plugin);
    let behind = 0;
    for (let i = 0; i < 2_000; i++) {
      await indexer.tick();
      const s = indexer.status();
      if (failed && s.quarantined.length === 0 && s.minCursor === s.safeHead) break;
      if (failed && indexer.cursor(failed)! < (s.maxCursor ?? 0) - 4) behind++;
    }
    await indexer.tick(); // the refresh reads the immutables
    expect(failed).not.toBeNull();
    expect(behind).toBeGreaterThan(0); // the token source really was left behind its market for a while
    const fresh = build(chain);
    await sync(fresh.indexer);
    expect(dump(db)).toEqual(dump(fresh.db));
  });

  test("a market whose metadata read fails is skipped and retried with a back-off; the markets after it are read", async () => {
    const chain = storyChain(70);
    const contracts = storyContracts();
    contracts.set(A.market, () => {
      throw new Error("params() reverted");
    });
    let t = 1_000_000;
    const db = openDb();
    const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper] });
    const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts })], log: silentLogger, confirmations: 5, now: () => (t += 10) });
    indexer.use(plugin);
    await sync(indexer);
    const meta = (m: string) => db.query<{ meta_at: number | null; meta_tries: number; meta_error: string | null }, [string]>("SELECT meta_at, meta_tries, meta_error FROM market WHERE address = ?").get(m)!;
    // the failing market did not hold the feed market back
    expect(meta(A.feedMarket).meta_at).not.toBeNull();
    expect(meta(A.market)).toMatchObject({ meta_at: null, meta_tries: 1 });
    expect(meta(A.market).meta_error).toContain("params() reverted");
    expect(plugin.metaFailures(db)).toMatchObject([{ market: A.market, tries: 1 }]);
    // within its back-off it is not asked again; after it, it is
    await indexer.tick();
    expect(meta(A.market).meta_tries).toBe(1);
    t += 60_000;
    await indexer.tick();
    expect(meta(A.market).meta_tries).toBe(2);
  });

  test("a reorg that replays the story on a new branch gives the same tables", async () => {
    const chain = storyChain(70);
    const { db, indexer } = build(chain);
    await sync(indexer);
    const before = dump(db);
    chain.reorg(1_009, chain.head - 1_009, story(chain));
    await sync(indexer);
    const after = dump(db);
    // hashes differ (new blocks), everything else is the same story
    const strip = (d: Record<string, unknown[]>) =>
      JSON.stringify(d, (k, v) => (["tx_hash", "block_hash", "created_tx", "commit_tx", "settled_tx", "reclaimed_tx", "args"].includes(k) ? undefined : v));
    expect(strip(after)).toEqual(strip(before));
  });
});
