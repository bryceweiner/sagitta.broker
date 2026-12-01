// The V4 handlers (C3) replayed against a local fixture chain (sagitta-v4-story.ts): the fold of the proof fee and
// the forfeits against what the events say, the loss run, the V4 tables (pool, readings, roots, targets, prover
// earnings, forfeits), the Registry's quote and proof-fee state, the burner, and reorgs (every table after a reorg
// equals a fresh index of the surviving chain).

import { describe, expect, test } from "bun:test";
import { marketAbi } from "@sagitta/sdk";
import { decodeEventLog, type Abi, type Hex } from "viem";
import { openDb, type Database } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import { tradeEvents } from "../src/sagitta/events";
import { SagittaPlugin } from "../src/sagitta/plugin";
import {
  burnVaultState,
  forfeits,
  gridFeesOf,
  proofsDue,
  proverEarnings,
  registryState,
  sagittaMarket,
  sagittaRealized,
  sagittaTickets,
  v4Pool,
  v4Readings,
  v4ReadingsAt,
} from "../src/sagitta/reads";
import { FakeChain, FakeUpstream, type LogSpec } from "./fake-chain";
import { A, DUST, logOf } from "./sagitta-story";
import { BOUNTY, BURN, ETH3, F, FS3, G0, G1, G2, G4, GRID_FEE, GRID_TAUS, P, POOL_ID, R3, R5, S0, S1, SLICE2, V, v4Story, v4StoryChain, v4StoryContracts } from "./sagitta-v4-story";

function build(chain: FakeChain, db: Database = openDb()) {
  const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, v4StateRoots: V.roots, startBlock: 1_001, exclude: [A.keeper] });
  const indexer = new Indexer({ db, upstreams: [new FakeUpstream(chain, { contracts: v4StoryContracts() })], log: silentLogger, confirmations: 5 });
  indexer.use(plugin);
  return { db, plugin, indexer };
}

async function sync(indexer: Indexer): Promise<void> {
  await indexer.syncToHead();
  await indexer.tick();
}

const TABLES = [
  "market",
  "market_state",
  "market_state_log",
  "ticket",
  "pos_event",
  "position",
  "realized",
  "fee",
  "burn",
  "reading",
  "side_token",
  "epoch",
  "token_transfer",
  "balance",
  "registry_log",
  "trade_event",
  "v4_pool",
  "v4_reading",
  "v4_root",
  "proof_due",
  "prover_earnings",
  "forfeit",
  "vault_log",
  "grid_fee",
];

/** A settlement that reverted: the quarantine's credit (gross, plus an unmatured ticket's fee), then Quarantined. */
const quarantined = (id: bigint, to: string, side: number, gross: bigint, credit: bigint): LogSpec[] => [
  logOf(marketAbi as Abi, V.market, "Credited", { account: to, id, reason: 3, amount: credit }),
  logOf(marketAbi as Abi, V.market, "Quarantined", { id, to, kind: 0, side, amount: gross, errorSelector: "0x4e487b71" }),
];

/** A market log's event name and args (null for another contract's log). */
function decoded(l: LogSpec): { eventName: string; args: Record<string, unknown> } | null {
  if (l.address !== V.market) return null;
  const e = decodeEventLog({ abi: marketAbi as Abi, topics: l.topics as [Hex, ...Hex[]], data: l.data });
  return { eventName: String(e.eventName), args: e.args as unknown as Record<string, unknown> };
}

/**
 * The V4 story with three mints' settlements quarantined, one per mode: id 1's fill (Normal: matured by the reading
 * that filled id 0), id 2's lost refund (Lost: the advance updated the loss run before it settled the ticket) and id
 * 4's refund at the Silent freeze (Forced).
 */
function quarantineChain(): FakeChain {
  const chain = new FakeChain(1_000);
  const story = v4Story(chain);
  const isId = (l: LogSpec, id: bigint) => decoded(l)?.args.id === id;
  chain.mine(1_023 - 1_000 + 60, (b) => {
    const logs = story(b);
    if (b === 1_007) {
      // id 1's fill and its DOWN tokens, and the bounty credit that named it, are gone; its gross is owed back
      const kept = logs.filter((l) => l.address !== V.down && !isId(l, 1n) && !(decoded(l)?.eventName === "SideLive" && decoded(l)?.args.side === 1));
      return [...kept, ...quarantined(1n, A.bob, 1, G1, G1)];
    }
    if (b === 1_011) return [logs[0]!, ...quarantined(2n, A.carol, 0, G2, G2 + F)];
    if (b === 1_019) return [logs[0]!, ...quarantined(4n, A.bob, 1, G4, G4 + F), ...logs.filter((l) => l !== logs[0] && !isId(l, 4n))];
    return logs;
  });
  return chain;
}

function dump(db: Database): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const t of TABLES) {
    out[t] = db.query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all().map((r) => {
      const { meta_at: _, ...rest } = r as Record<string, unknown>;
      return rest;
    });
  }
  return out;
}

describe("V4 replay", () => {
  test("lists a kind-2 market with its quote, its proof fee (config()) and its pool (V4StateRoots)", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const mk = sagittaMarket(db, V.market)!;
    expect(mk).toMatchObject({ kind: 2, source: V.oracle, coin: A.coin, quote: "0x0000000000000000000000000000000000000000", proofFee: F, version: 2, upOnRise: false });
    expect(v4Pool(db, V.oracle)).toEqual({ oracle: V.oracle, poolId: POOL_ID, currency0: "0x0000000000000000000000000000000000000000", currency1: A.coin, fee: 0, tickSpacing: 200, hooks: "0x0000000000000000000000000000000000000000" });
    expect(tradeEvents(db, { kinds: ["listed"] })[0]!.data).toMatchObject({ kind: "v4", version: 2 });
  });

  test("folds the proof fee and both forfeits: escrow back to 0, the slices and fees to burn, the slice out of supply", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const s = sagittaMarket(db, V.market)!.state!;
    expect(s).toMatchObject({
      status: 2,
      pot: P.last,
      // UP: minted S0, the Lost redeem's slice burned, the Forced redeem's R5 out; DOWN: bob's mint
      supply: [S0 - FS3 - R5, S1],
      escrowShares: [0n, 0n],
      escrow: 0n,
      // the poster's 2 fees, two executor bounties, and the Forced redeem's fee credited back
      totalOwed: 2n * F + 2n * BOUNTY + F,
      accruedBurn: BURN.id0 + BURN.id1 + BURN.id5 + SLICE2 + F + ETH3 + F,
      head: 6,
      tail: 6,
    });
    expect(s.pot[0]).not.toBe(DUST);
  });

  test("replays the loss run: the first Lost opens it at its own block time (C9), a second within GAP keeps it", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const s = sagittaMarket(db, V.market)!.state!;
    // id 2 was committed at startTs + 9 and settled Lost in block 1,011, at startTs + 11
    expect(s.cursor).toBe(BigInt(chain.startTs + 11));
    expect(s.lastLossAt).toBe(chain.startTs + 15);
  });

  test("a quarantined Lost ticket joins the loss run as a forfeited one does; a quarantined Normal or Forced one never", async () => {
    const chain = quarantineChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const s = sagittaMarket(db, V.market)!.state!;
    // id 2's quarantine (block 1,011, startTs + 11) opened the run; id 3's forfeit (startTs + 15) kept it. Counting id
    // 1's (Normal, startTs + 7) would have opened it earlier, and missing id 2's would have opened it at startTs + 15
    expect(s.cursor).toBe(BigInt(chain.startTs + 11));
    expect(s.lastLossAt).toBe(chain.startTs + 15);
    expect(s.escrow).toBe(0n);
    const t = sagittaTickets(db, { market: V.market }).reverse();
    expect(t.map((x) => [x.id, x.status])).toEqual([
      [0n, "filled"],
      [1n, "quarantined"],
      [2n, "quarantined"],
      [3n, "lost"],
      [4n, "quarantined"],
      [5n, "filled"],
    ]);
    // a quarantine forfeits nothing
    expect(forfeits(db, { market: V.market }).map((f) => f.ticket)).toEqual([3n]);
  });

  test("tickets carry their fee and forfeit; a Lost ticket is lost, the Frozen mint refunded, the redeem filled Forced", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const t = sagittaTickets(db, { market: V.market }).reverse();
    expect(t.map((x) => [x.id, x.status, x.proofFee, x.forfeitEth, x.forfeitShares])).toEqual([
      [0n, "filled", F, null, null],
      [1n, "filled", F, null, null],
      [2n, "lost", F, SLICE2 + F, 0n],
      [3n, "lost", F, ETH3 + F, FS3],
      [4n, "refunded", F, null, null],
      [5n, "filled", F, null, null],
    ]);
    expect(t[2]!.amount).toBe(G2);
    expect(t[3]!.amount).toBe(R3);
    const f = forfeits(db, { market: V.market }).reverse();
    expect(f.map((x) => [x.ticket, x.kind, x.mode, x.ethToBurn, x.sharesForfeited, x.proofFee, x.refundTo])).toEqual([
      [2n, 0, "lost", SLICE2 + F, 0n, F, A.carol],
      [3n, 1, "lost", ETH3 + F, FS3, F, A.alice],
    ]);
    expect(forfeits(db, { account: A.carol }).length).toBe(1);
  });

  test("the forfeited slice is a realized loss of its basis", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const r = sagittaRealized(db, { account: A.alice });
    expect(r[0]).toMatchObject({ kind: "redeem", shares: FS3, out: 0n });
    expect(r[0]!.gain).toBeLessThan(0n);
    expect(r[0]!.cost).toBe((G0 * FS3) / S0);
  });

  test("the reading's poster's earnings, the readings and roots, and every target with whether it was posted", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    expect(proverEarnings(db, { poster: A.keeper })).toEqual([
      expect.objectContaining({ market: V.market, tau: chain.startTs + 6, tickets: 2, amount: 2n * F, fromBurn: 0n, credited: true }),
    ]);
    expect(v4Readings(db, V.oracle).map((r) => [r.tau, r.poster])).toEqual([
      [chain.startTs + 14, A.dave],
      [chain.startTs + 10, A.dave],
      [chain.startTs + 6, A.keeper],
      [chain.startTs + 2, A.alice],
    ]);
    expect([...v4ReadingsAt(db, V.oracle, [chain.startTs + 6, chain.startTs + 7]).keys()]).toEqual([chain.startTs + 6]);
    expect(db.query("SELECT COUNT(*) AS n FROM v4_root").get()).toEqual({ n: 2 });
    const due = proofsDue(db, { market: V.market });
    expect(due.map((d) => [d.tau, d.kind, d.ticket, d.posted])).toEqual([
      [chain.startTs + 6, "ticket", 0n, true],
      [chain.startTs + 6, "ticket", 1n, true],
      [chain.startTs + 10, "ticket", 2n, true],
      [chain.startTs + 14, "ticket", 3n, true],
      [chain.startTs + 18, "ticket", 4n, false],
      [chain.startTs + 18, "ticket", 5n, false],
    ]);
    expect(due[0]!.value).toBe(G0);
    expect(due[1]!.value).toBe(G1);
    expect(G4).toBeGreaterThan(0n);
  });

  test("the Registry's proof fee, quotes and quote pins; the BurnVault's burner, maxSpend and burns", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const r = registryState(db);
    expect(r.proofFee).toBe(F);
    expect(r.quotes.get(V.usdg)).toBe(true);
    expect(r.quotePins.get(`${A.coin}:${V.usdg}`)).toBe(V.usdgPool);
    expect(r.versions.map((v) => v.version)).toEqual([2]);
    const b = burnVaultState(db);
    expect(b).toMatchObject({ burner: V.burner, maxSpend: 6n * 10n ** 15n, lastBurnAt: chain.startTs + 23, deposited: 2n * 10n ** 17n, spent: 5n * 10n ** 15n, burned: 7n * 10n ** 21n });
    expect(db.query("SELECT kind, eth, burned FROM burn WHERE kind = 'burned'").all()).toEqual([{ kind: "burned", eth: "5000000000000000", burned: "7000000000000000000000" }]);
    // the grid fees: four credited by the burn, the keeper's three claimed; alice's one still owed
    expect(b).toMatchObject({ gridCredited: 4n * GRID_FEE, gridClaimed: 3n * GRID_FEE, totalOwed: GRID_FEE, balance: 2n * 10n ** 17n - 5n * 10n ** 15n - 3n * GRID_FEE });
    expect(gridFeesOf(db, A.keeper)).toEqual({ credited: 3n * GRID_FEE, claimed: 3n * GRID_FEE, owed: 0n, credits: 3 });
    expect(gridFeesOf(db, A.alice)).toEqual({ credited: GRID_FEE, claimed: 0n, owed: GRID_FEE, credits: 1 });
    expect(db.query("SELECT kind, tau, account FROM grid_fee WHERE kind = 'credit' ORDER BY log_index").all()).toEqual(GRID_TAUS.map((tau, i) => ({ kind: "credit", tau: Number(tau), account: (i === 3 ? A.alice : A.keeper).toLowerCase() })));
    const kinds = tradeEvents(db, { market: V.market, limit: 100 })
      .reverse()
      .map((e) => e.kind);
    expect(kinds).toEqual(["listed", "seed", "commit", "commit", "prove", "reanchor", "buy", "buy", "commit", "forfeit", "refund", "commit", "forfeit", "refund", "commit", "commit", "freeze", "refund", "sell"]);
  });

  test("a store from before the v4 topics backfills them: the new sources read from the start block, past the old cursors", async () => {
    const chain = v4StoryChain();
    const { db, indexer } = build(chain);
    await sync(indexer);
    const full = dump(db);
    // a store whose registry and burn-vault cursors ran before the v4 topics were asked for: none of their rows, and no
    // cursor for the sources that carry them now
    db.query("DELETE FROM vault_log").run();
    db.query("DELETE FROM grid_fee").run();
    db.query("DELETE FROM registry_log WHERE event IN ('ProofFeeSet', 'QuoteSet', 'QuotePoolPinned')").run();
    db.query("DELETE FROM cursor WHERE source IN (?, ?)").run(`sagitta:registry-v4:${A.registry.toLowerCase()}`, `sagitta:burn-vault-v4:${A.burnVault.toLowerCase()}`);
    expect(burnVaultState(db).maxSpend).toBeNull();
    const again = build(chain, db);
    await sync(again.indexer);
    expect(dump(db)).toEqual(full);
    expect(burnVaultState(db)).toMatchObject({ burner: V.burner, maxSpend: 6n * 10n ** 15n, gridCredited: 4n * GRID_FEE });
    expect(registryState(db).proofFee).toBe(F);
  });

  test("a restart mid-story resumes to the same tables", async () => {
    const chain = new FakeChain(1_000);
    chain.mine(12, v4Story(chain));
    const first = build(chain);
    await sync(first.indexer);
    chain.mine(1_023 - chain.head + 60, v4Story(chain));
    const again = build(chain, first.db);
    await sync(again.indexer);
    const fresh = build(chain);
    await sync(fresh.indexer);
    expect(dump(again.db)).toEqual(dump(fresh.db));
  });

  for (const fork of [1_004, 1_008, 1_012, 1_016, 1_020]) {
    test(`a reorg at ${fork} leaves every table as a fresh index of the surviving chain`, async () => {
      const chain = v4StoryChain(70);
      const { db, indexer } = build(chain);
      await sync(indexer);
      chain.reorg(fork, chain.head - fork);
      await sync(indexer);
      const fresh = build(chain);
      await sync(fresh.indexer);
      expect(dump(db)).toEqual(dump(fresh.db));
    });
  }
});
