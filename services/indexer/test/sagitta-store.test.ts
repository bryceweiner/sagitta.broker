// The Sagitta store's own guarantees: it is bound to its chain and deployment (a new Registry never inherits the old
// one's cursor or markets), the bounded reads keep the newest rows and the streamed reads see every row, a convert
// that yields nothing is a realized loss, and the snapshot logs are pruned without breaking a rollback.

import { describe, expect, test } from "bun:test";
import { board } from "@sagitta/sdk";
import { openDb, type Database } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import { SagittaPlugin, StoreMismatchError, marketSourceId, storeBinding, tokenSourceId, type SagittaOptions } from "../src/sagitta/plugin";
import {
  eachGainRow,
  eachReferralHit,
  eachTrade,
  recentWins,
  referralHits,
  referralTotals,
  registryState,
  sagittaMarkets,
  sagittaRealized,
  sagittaTrades,
  winsSummary,
} from "../src/sagitta/reads";
import { FakeUpstream, type FakeChain } from "./fake-chain";
import { A, storyChain, storyContracts } from "./sagitta-story";

const OTHER = "0x00000000000000000000000000000000000ff00d" as const;

function build(chain: FakeChain, db: Database, o: Partial<SagittaOptions> = {}) {
  const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, exclude: [A.keeper], ...o });
  const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: storyContracts() })], log: silentLogger, confirmations: 5 });
  indexer.use(plugin);
  return { plugin, indexer };
}

async function sync(indexer: Indexer) {
  await indexer.syncToHead();
  await indexer.tick();
}

describe("the store is bound to its chain and deployment", () => {
  test("the Registry's and the BurnVault's source ids carry their addresses; the binding is recorded", async () => {
    const chain = storyChain();
    const db = openDb();
    const { indexer } = build(chain, db, { chainId: 46_630 });
    await sync(indexer);
    expect(indexer.cursor(`sagitta:registry:${A.registry}`)).toBe(chain.head - 5);
    expect(indexer.cursor(`sagitta:burn-vault:${A.burnVault}`)).toBe(chain.head - 5);
    expect(indexer.cursor("sagitta:registry")).toBeUndefined();
    expect(storeBinding(db)).toEqual({ chainId: 46_630, registry: A.registry, burnVault: A.burnVault, startBlock: 1_001 });
    // the same binding reopens the store as it is
    const again = build(chain, db, { chainId: 46_630 });
    expect(again.plugin.storeReset).toBeNull();
    expect(sagittaMarkets(db).length).toBe(2);
  });

  test("another Registry is refused by default: the store keeps the old deployment untouched", async () => {
    const chain = storyChain();
    const db = openDb();
    await sync(build(chain, db).indexer);
    expect(() => build(chain, db, { registry: OTHER })).toThrow(StoreMismatchError);
    expect(() => build(chain, db, { startBlock: 900 })).toThrow(/indexed for chain unknown, Registry/);
    expect(() => build(chain, db, { burnVault: undefined })).toThrow(StoreMismatchError);
    expect(sagittaMarkets(db).length).toBe(2);
  });

  test("with reset, a new Registry starts from its own start block with none of the old markets, cursors or rows", async () => {
    const chain = storyChain();
    const db = openDb();
    await sync(build(chain, db).indexer);
    const { plugin, indexer } = build(chain, db, { registry: OTHER, startBlock: 1_020, onStoreMismatch: "reset" });
    expect(plugin.storeReset).toEqual({
      from: { chainId: null, registry: A.registry, burnVault: A.burnVault, startBlock: 1_001 },
      to: { chainId: null, registry: OTHER, burnVault: A.burnVault, startBlock: 1_020 },
    });
    expect(sagittaMarkets(db)).toEqual([]);
    for (const t of ["registry_log", "ticket", "position", "realized", "balance", "trade_event", "child_source"]) {
      expect(db.query(`SELECT COUNT(*) AS n FROM ${t}`).get(), t).toEqual({ n: 0 });
    }
    expect(indexer.cursor(marketSourceId(A.market))).toBeUndefined();
    await sync(indexer);
    // the new Registry emitted nothing on this chain: no market comes back
    expect(indexer.cursor(`sagitta:registry:${OTHER}`)).toBe(chain.head - 5);
    expect(sagittaMarkets(db)).toEqual([]);
    expect(storeBinding(db)?.registry).toBe(OTHER);
  });

  test("another chain: refused, or reset with the stored block hashes too; the same chain keeps them", async () => {
    const chain = storyChain();
    const db = openDb();
    await sync(build(chain, db, { chainId: 46_630 }).indexer);
    expect(() => build(chain, db, { chainId: 4_663 })).toThrow(/chain 46630/);
    const blocks = () => (db.query("SELECT COUNT(*) AS n FROM block").get() as { n: number }).n;
    expect(blocks()).toBeGreaterThan(0);
    // same chain, new start block: Sagitta's data goes, the chain's hashes stay
    build(chain, db, { chainId: 46_630, startBlock: 1_002, onStoreMismatch: "reset" });
    expect(blocks()).toBeGreaterThan(0);
    build(chain, db, { chainId: 4_663, startBlock: 1_002, onStoreMismatch: "reset" });
    expect(blocks()).toBe(0);
    expect(storeBinding(db)?.chainId).toBe(4_663);
  });

  test("a store with Sagitta data and no binding (indexed before stores were bound) is not trusted", async () => {
    const chain = storyChain();
    const db = openDb();
    await sync(build(chain, db).indexer);
    db.query("DELETE FROM sagitta_meta").run();
    expect(() => build(chain, db)).toThrow(/no binding/);
    const { plugin, indexer } = build(chain, db, { onStoreMismatch: "reset" });
    expect(plugin.storeReset?.from).toBeNull();
    await sync(indexer);
    expect(sagittaMarkets(db).length).toBe(2); // rebuilt from the chain
  });
});

describe("bounded reads keep the newest rows; streamed reads see every row", () => {
  const NOW = 2_000_000_000;
  const db = openDb();
  new Indexer({ db, upstreams: [new FakeUpstream(storyChain(), { contracts: storyContracts() })], log: silentLogger }).use(new SagittaPlugin({ registry: A.registry, startBlock: 1 }));
  const realized = db.query(
    `INSERT INTO realized (market, block_number, log_index, seq, ts, tx_hash, side, epoch, account, kind, shares, cost, out, gain, sign, ret, hold_s)
     VALUES (?, ?, 0, 0, ?, ?, 0, 0, ?, 'redeem', '1', '1', ?, ?, ?, 1, 10)`,
  );
  const hit = db.query("INSERT INTO referral_hit (block_number, log_index, ts, tx_hash, market, ticket, referrer, funder, deposit, fee) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?)");
  const trade = db.query(
    "INSERT INTO pos_event (market, block_number, log_index, seq, ts, tx_hash, kind, side, epoch, account, shares, eth) VALUES (?, ?, 0, 0, ?, ?, 'mint', 0, 0, ?, '1', '5')",
  );
  const tx = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;
  db.transaction(() => {
    for (let i = 0; i < 20_000; i++) {
      realized.run(A.market, i + 1, NOW - 40 * 86_400, tx(i), A.alice, "2", "1", 1);
      hit.run(i + 1, NOW - 40 * 86_400, tx(i), A.market, i, A.carol, A.alice, String(10n ** 18n), String(10n ** 15n));
    }
    for (let i = 0; i < 50_000; i++) trade.run(A.market, i + 1, NOW - 3_600, tx(i), A.alice);
    realized.run(A.market, 30_000, NOW - 60, `0x${"f".repeat(64)}`, A.bob, "3", "2", 1); // the newest win, a minute ago
    realized.run(A.market, 30_001, NOW - 30, `0x${"e".repeat(64)}`, A.erin, "0", "-1", -1); // and a loss
    hit.run(30_000, NOW - 60, `0x${"f".repeat(64)}`, A.market, 99_999, A.carol, A.bob, "7", "3");
    trade.run(A.market, 60_000, NOW - 10, `0x${"f".repeat(64)}`, A.bob);
  })();

  test("realized, referral hits and trades: the newest under the LIMIT, oldest first", () => {
    const rows = sagittaRealized(db);
    expect(rows.length).toBe(20_000);
    expect(rows.at(-1)!.account).toBe(A.erin);
    expect(rows.at(-2)!.account).toBe(A.bob);
    expect(rows[0]!.blockNumber).toBeLessThan(rows[1]!.blockNumber);
    expect(sagittaRealized(db, { since: NOW - 3_600 }).map((r) => r.account)).toEqual([A.bob, A.erin]);
    expect(sagittaRealized(db, { limit: 1 }).map((r) => r.account)).toEqual([A.erin]);
    const hits = referralHits(db, { referrer: A.carol });
    expect(hits.length).toBe(20_000);
    expect(hits.at(-1)!.funder).toBe(A.bob);
    expect(referralHits(db, { referrer: A.carol, limit: 2 }).map((h) => h.funder)).toEqual([A.alice, A.bob]);
    expect(sagittaTrades(db).at(-1)!.account).toBe(A.bob);
  });

  test("the streamed reads see every row: boards, totals and activity are whole", () => {
    const all = [...eachGainRow(db)];
    expect(all.length).toBe(20_002 + 20_001); // every redeem's result and every referral fee
    const day = board(eachGainRow(db, { since: NOW - 86_400 }), NOW - 86_400, NOW + 1);
    expect(day.map((b) => [b.wallet, b.net])).toEqual([
      [A.carol, 3n],
      [A.bob, 2n],
      [A.erin, -1n],
    ]);
    expect([...eachGainRow(db, { since: NOW - 86_400, exclude: [A.carol.toUpperCase()] })].map((r) => r.wallet).sort()).toEqual([A.bob, A.erin].sort());
    expect([...eachReferralHit(db, { since: NOW - 86_400 })]).toEqual([{ id: `0x${"f".repeat(64)}:0`, ts: NOW - 60, referrer: A.carol, funder: A.bob, eth: 7n, fee: 3n }]);
    expect(referralTotals(db, A.carol)).toEqual({ hits: 20_001, deposits: 20_000n * 10n ** 18n + 7n, earned: 20_000n * 10n ** 15n + 3n });
    let n = 0;
    for (const t of eachTrade(db, NOW - 7_200)) n += t.kind === "mint" ? 1 : 0;
    expect(n).toBe(50_001);
  });

  test("wins: the newest first, and all-time counts", () => {
    expect(recentWins(db, { limit: 2 }).map((r) => r.account)).toEqual([A.bob, A.alice]);
    expect(recentWins(db, { limit: 1, exclude: [A.bob] }).map((r) => r.account)).toEqual([A.alice]);
    expect(winsSummary(db)).toEqual({ count: 20_001, wallets: 2, gainWei: 20_002 });
    expect(winsSummary(db, { exclude: [A.alice] })).toEqual({ count: 1, wallets: 1, gainWei: 2 });
  });
});

describe("the position fold", () => {
  test("a convert that yields no shares realizes the whole basis as a loss", () => {
    const db = openDb();
    const plugin = new SagittaPlugin({ registry: A.registry, startBlock: 1 });
    new Indexer({ db, upstreams: [new FakeUpstream(storyChain(), { contracts: storyContracts() })], log: silentLogger }).use(plugin);
    db.query("INSERT INTO market (address, kind, created_block, created_at, created_tx) VALUES (?, 0, 1, 1, '0x01')").run(A.market);
    db.query("INSERT INTO side_token (token, market, side, epoch, created_block) VALUES (?, ?, 0, 0, 1), (?, ?, 0, 1, 2)").run(A.up, A.market, A.down1, A.market);
    for (const id of [marketSourceId(A.market), tokenSourceId(A.up), tokenSourceId(A.down1)]) {
      db.query("INSERT INTO cursor (source, block, start_block, updated_at) VALUES (?, 10, 1, 0)").run(id);
    }
    db.query("INSERT INTO pos_fold (market, block) VALUES (?, 0)").run(A.market);
    const ev = db.query(
      `INSERT INTO pos_event (market, block_number, log_index, seq, ts, tx_hash, kind, side, epoch, account, other, to_epoch, shares, to_shares, eth)
       VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0, ?, NULL, ?, ?, ?, ?)`,
    );
    ev.run(A.market, 2, 100, "0xaa", "mint", A.alice, null, "1000", null, String(10n ** 17n));
    ev.run(A.market, 3, 160, "0xbb", "convert", A.alice, 1, "1000", "0", null);
    plugin.afterChunk({ db });
    const pos = db.query("SELECT epoch, shares, cost, paid_in, realized FROM position WHERE account = ? ORDER BY epoch").all(A.alice);
    expect(pos).toEqual([{ epoch: 0, shares: "0", cost: "0", paid_in: String(10n ** 17n), realized: String(-(10n ** 17n)) }]);
    expect(sagittaRealized(db).map((r) => [r.account, r.kind, r.cost, r.out, r.gain, r.ret, r.holdS])).toEqual([[A.alice, "redeem", 10n ** 17n, 0n, -(10n ** 17n), -1, 60]]);
  });
});

describe("the snapshot logs are pruned below the lowest cursor, and a rollback still restores", () => {
  const tables = ["market_state", "epoch", "position", "realized", "ticket", "balance", "market"];
  const dump = (db: Database) =>
    Object.fromEntries(
      tables.map((t) => [
        t,
        db
          .query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`)
          .all()
          .map((r) => ({ ...(r as object), meta_at: null })),
      ]),
    );

  test("each market keeps its newest row under the window; a reorg inside the window equals a fresh index", async () => {
    const chain = storyChain(70); // head 1_114, safe 1_109
    const keep = 74; // prunes below about 1_035
    const db = openDb();
    const { indexer } = build(chain, db, { stateLogBlocks: keep });
    await sync(indexer);
    const full = openDb();
    await sync(build(chain, full).indexer);
    const count = (d: Database, t: string) => (d.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    expect(count(db, "market_state_log")).toBeLessThan(count(full, "market_state_log"));
    expect(count(db, "epoch_log")).toBeLessThanOrEqual(count(full, "epoch_log"));
    const floor = (db.query("SELECT MIN(block) AS c FROM cursor WHERE source LIKE 'sagitta%'").get() as { c: number }).c;
    const below = db
      .query("SELECT market, COUNT(*) AS n FROM market_state_log WHERE block_number < ? GROUP BY market")
      .all(floor - keep - Math.floor(keep / 10)) as { market: string; n: number }[];
    for (const r of below) expect(r.n, r.market).toBe(1);
    expect(dump(db)).toEqual(dump(full));
    expect(registryState(db).versions.length).toBe(1);

    chain.reorg(1_035, chain.head - 1_035);
    await sync(indexer);
    const fresh = openDb();
    await sync(build(chain, fresh).indexer);
    expect(dump(db)).toEqual(dump(fresh));
  });
});
