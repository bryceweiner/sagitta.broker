// The market chores (keeper/work.ts) and the market list (keeper/markets.ts) on a fake chain: what is due, what is
// sent, and what is held back (a revert, an uneconomic call, the round's gas cap), through the real KeeperLoop.

import { afterEach, describe, expect, test } from "bun:test";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { marketAbi, type Work } from "@sagitta/sdk";
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, parseAbi } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { AlertNames } from "../src/alerts/names";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop, type RoundReport, type Signer, type TxIntent } from "../src/keeper/loop";
import { indexerListings, MarketDirectory, SAFE_HEAD_LAG } from "../src/keeper/markets";
import { factorySourceId, Indexer, openDb, registrySourceId, SagittaPlugin, type Database as IndexerDb } from "@sagitta/indexer";
import { join } from "node:path";
import { type KeeperPolicy, marketChores, type MarketSource, plan, registrySource, worthIt } from "../src/keeper/work";
import { spendWindow, WAIVER_WINDOW_MS } from "../src/keeper/spend";
import { sdkChain } from "../src/keeper/chain";
import { robinhoodTestnet } from "../src/rpc/viem";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { buildCore } from "../src/app";
import { loadConfig } from "../src/config";
import { KeySigner } from "../src/keeper/signer";
import { ELY, elysiumRecord } from "./elysium-record";
import { captureLog, tempDir } from "./fakes";
import { type FakeMarket, FakeChain, idle, market } from "./keeper-fake-chain";

/** A market as the alerts name it, with no indexer store: "market 0x1234…abcd". */
const mk = (a: string) => new AlertNames({ network: "testnet" }).market(a);

const KEEPER = "0x000000000000000000000000000000000000beef" as const;
const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** The loop's rpc: the market chores read through the fake chain, never through this. */
const noRpc: BoundRpc = {
  priority: "keeper",
  call: () => Promise.reject(new Error("no rpc in these tests")),
  callWithMeta: () => Promise.reject(new Error("no rpc in these tests")),
  getLogs: () => Promise.reject(new Error("no rpc in these tests")),
};

const POLICY: KeeperPolicy = {
  keeper: KEEPER,
  requireProfit: true,
  marginBps: 2_000,
  maxTickets: 64,
  maxSends: 16,
  minClaimWei: 0n,
  minCollectWei: 0n,
  feedTicketWei: 7n * 10n ** 15n,
  collectEveryMs: 0,
  claimEveryMs: 0,
};

/** A recording signer that applies each send to the fake chain. */
function recorder(chain: FakeChain, fail?: (t: TxIntent) => string | null): Signer & { sent: TxIntent[] } {
  const sent: TxIntent[] = [];
  let n = 0;
  return {
    address: KEEPER,
    sent,
    async send(t) {
      const why = fail?.(t);
      if (why) throw new Error(why);
      sent.push(t);
      chain.apply(t);
      return `0x${(++n).toString(16).padStart(64, "0")}`;
    },
  };
}

/** An indexer store with the engine's and the Sagitta plugin's real tables, and the Registry source's cursor. */
function indexerDb(cursor: number, startBlock: number): IndexerDb {
  const idb = openDb();
  cleanups.push(() => idb.close());
  new Indexer({ db: idb, upstreams: [{ name: "none", request: () => Promise.reject(new Error("no rpc")) }] }).use(new SagittaPlugin({ registry: D.core.registry, startBlock }));
  idb.query("INSERT INTO cursor (source, block, start_block, updated_at) VALUES (?, ?, ?, 0)").run(registrySourceId(D.core.registry), cursor, startBlock);
  return idb;
}

/** A "listed" trade event from the Registry's source (MarketRegistered), as ContractEventsPlugin writes it. */
function listed(idb: IndexerDb, market: string, block: number, source = registrySourceId(D.core.registry), registry: string = D.core.registry): void {
  idb
    .query("INSERT INTO trade_event (block_number, log_index, seq, tx_hash, block_hash, ts, source, contract, event, kind, market) VALUES (?, 0, 0, '0x', '0x', 0, ?, ?, 'MarketRegistered', 'listed', ?)")
    .run(block, source, registry.toLowerCase(), market.toLowerCase());
}

/** A market row a factory's own source wrote (MarketCreated). */
function created(idb: IndexerDb, market: string, block: number, factory: string): void {
  idb.query("INSERT INTO market (address, factory, created_block, created_at, created_tx) VALUES (?, ?, ?, 0, '0x')").run(market.toLowerCase(), factory.toLowerCase(), block);
}

function setup(ms: FakeMarket[], o: { policy?: Partial<KeeperPolicy>; dryRun?: boolean; roundGasCap?: bigint; fromBlock?: number | null; indexerDb?: IndexerDb; now?: () => number; fail?: (t: TxIntent) => string | null; sources?: MarketSource[] } = {}) {
  const chain = new FakeChain(ms);
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const cap = captureLog();
  const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
  const alerts = new Alerts({ log, telegram: null, label: "testnet", dedupeMs: 0 });
  const directory = new MarketDirectory({ factory: D.core.factory, registry: D.core.registry, fromBlock: o.fromBlock === undefined ? 50 : o.fromBlock, indexerDb: o.indexerDb ?? null, windowBlocks: 1_000 });
  const signer = recorder(chain, o.fail);
  const keeper = new KeeperLoop({
    registry: new ChoreRegistry().register(...marketChores({ deployment: D, directory, chain: () => chain, policy: { ...POLICY, ...o.policy }, ...(o.sources ? { sources: o.sources } : {}) })),
    rpc: noRpc,
    db,
    kv,
    log,
    alerts,
    dryRun: o.dryRun ?? false,
    loopMs: 60_000,
    jitter: 0,
    signer,
    ...(o.roundGasCap !== undefined ? { roundGasCap: o.roundGasCap } : {}),
    ...(o.now ? { now: o.now } : {}),
    stopGraceMs: 500,
  });
  cleanups.unshift(() => keeper.stop());
  /** The sends, as "fn market", of the calls named (default: all). */
  const calls = (...fns: string[]) =>
    signer.sent.map((t) => `${decodeFunctionData({ abi: marketAbi, data: t.data }).functionName} ${t.to}`).filter((c) => fns.length === 0 || fns.includes(c.split(" ")[0]!));
  const alertLines = () => cap.lines.filter((l) => l.includes("alert:"));
  return { chain, db, kv, keeper, signer, calls, cap, alertLines, directory };
}

const note = (r: RoundReport, chore: string) => r.chores.find((c) => c.name === chore)?.note ?? "";
const outcome = (r: RoundReport) => r.chores.map((c) => `${c.name}:${c.outcome}`);

// 0.01 gwei × 100k gas = 1e12 wei; with the 20% margin a call must pay 1.2e12
const PAYS = 2n * 10n ** 12n;
const DUST = 10n ** 11n;

describe("what is due (needsWork)", () => {
  test("plan: retire; execute on matured, lost, a ready reading with a barrier and silent Feed or V4; silent pools left", () => {
    const w = (x: Partial<Work>): Work => ({ ...idle(), ...x });
    const work = new Map<`0x${string}`, Work>([
      ["0x01", w({ retirable: true })],
      ["0x02", w({ readingReady: true, barrier: 0 })], // idle: its users move it
      ["0x03", w({ readingReady: true, barrier: 1_700_000_000 })],
      ["0x04", w({ executable: true, readingReady: true, barrier: 1_700_000_000 })],
      ["0x05", w({ lost: true, barrier: 1_700_000_000 })],
      ["0x06", w({ silent: true, barrier: 1_600_000_000 })], // Feed
      ["0x07", w({ silent: true, barrier: 1_600_000_000 })], // Pool
      ["0x08", w({ accruedBurn: 5n })],
      // needsWork reads `silent` at the barrier after the due tickets: an execute would settle them, then freeze it
      ["0x09", w({ executable: true, silent: true, barrier: 1_600_000_000 })], // Pool
      ["0x0a", w({ executable: true, silent: true, barrier: 1_600_000_000 })], // Feed
      // a V4 barrier past its proof window (Pending, or Lost found a week late) freezes whatever anyone does
      ["0x0b", w({ silent: true, barrier: 1_600_000_000 })], // V4
      ["0x0c", w({ executable: true, silent: true, barrier: 1_600_000_000 })], // V4
    ]);
    const kindOf = (m: string) => (m === "0x06" || m === "0x0a" ? 1 : m === "0x0b" || m === "0x0c" ? 2 : 0);
    const kinds = new Map<`0x${string}`, number>([...work.keys()].map((m) => [m, kindOf(m)]));
    expect(plan([...work.keys()], work, kinds, { minCollectWei: 0n })).toEqual({
      retire: ["0x01"],
      execute: ["0x03", "0x04", "0x05", "0x06", "0x0a", "0x0b", "0x0c"],
      skipSilent: ["0x07", "0x09"],
      collect: ["0x08"],
    });
    // a silent market whose kind is unknown is never executed either
    expect(plan(["0x09"], work, new Map(), { minCollectWei: 0n }).execute).toEqual([]);
    expect(plan([...work.keys()], work, kinds, { minCollectWei: 6n }).collect).toEqual([]);
  });

  test("worthIt: value against gas plus the margin; always when no profit is required", () => {
    expect(worthIt({ requireProfit: true, marginBps: 2_000 }, 120n, 100n)).toBe(true);
    expect(worthIt({ requireProfit: true, marginBps: 2_000 }, 119n, 100n)).toBe(false);
    expect(worthIt({ requireProfit: true, marginBps: 0 }, 100n, 100n)).toBe(true);
    expect(worthIt({ requireProfit: false, marginBps: 2_000 }, 0n, 100n)).toBe(true);
  });
});

describe("the market chores", () => {
  test("a dry run plans every chore, simulates each call, and sends nothing", async () => {
    const exec = market({ work: { executable: true, barrier: 1_000 }, bounty: PAYS });
    const poke = market({ work: { readingReady: true, barrier: 1_001 }, bounty: PAYS });
    const idleReady = market({ work: { readingReady: true, barrier: 0 } });
    const retire = market({ work: { retirable: true } });
    const fees = market({ work: { accruedBurn: 10n ** 15n } });
    const owed = market({ owed: 10n ** 15n });
    const { keeper, signer, cap, chain } = setup([exec, poke, idleReady, retire, fees, owed], { dryRun: true });
    const r = await keeper.runOnce();
    expect(r.ok).toBe(true);
    expect(signer.sent).toEqual([]);
    const dry = cap.lines.filter((l) => l.includes("DRY "));
    expect(dry.length).toBe(5);
    expect(dry.join("\n")).toMatch(/DRY retire/);
    expect(dry.join("\n")).toMatch(/DRY execute .*apply the reading/);
    expect(dry.join("\n")).toMatch(/DRY execute .*fill matured tickets/);
    expect(dry.join("\n")).toMatch(/DRY collectFees/);
    expect(dry.join("\n")).toMatch(/DRY claim 0.001 HYPE/);
    expect(note(r, "markets")).toBe(`6 markets via factory, scanned to ${chain.headBlock - SAFE_HEAD_LAG}`);
    expect(note(r, "execute")).toBe("2 due: would send 2");
    expect(r.chores.map((c) => c.name)).toEqual(["markets", "retire", "execute", "deadlines", "collect-fees", "claim"]);
    // every call was simulated before it was logged
    expect(chain.calls.filter((c) => c.startsWith("simulate")).length).toBe(5);
    // the state is untouched, so the next round plans the same again
    expect(chain.get(exec.address).work.executable).toBe(true);
  });

  test("live: each due call is sent once, in round order, and the next round finds nothing due", async () => {
    const exec = market({ work: { executable: true, barrier: 1_000 }, bounty: PAYS });
    const poke = market({ work: { readingReady: true, barrier: 1_001 }, bounty: PAYS });
    const retire = market({ work: { retirable: true } });
    const fees = market({ work: { accruedBurn: 10n ** 15n } });
    const owed = market({ owed: 10n ** 15n });
    const { keeper, calls } = setup([exec, poke, retire, fees, owed]);
    const r = await keeper.runOnce();
    expect(r.chores.map((c) => `${c.name}:${c.sent}`)).toEqual(["markets:0", "retire:1", "execute:2", "deadlines:0", "collect-fees:1", "claim:3"]);
    // a ready reading is execute(maxTickets, keeper) too (§11.1 chore 1), oldest barrier first; the bounties both earned
    // are claimed in the same round, in market order
    expect(calls()).toEqual([`retire ${retire.address}`, `execute ${exec.address}`, `execute ${poke.address}`, `collectFees ${fees.address}`, `claim ${exec.address}`, `claim ${poke.address}`, `claim ${owed.address}`]);
    const again = await keeper.runOnce();
    expect(again.chores.reduce((t, c) => t + c.sent, 0)).toBe(0);
    expect(note(again, "execute")).toBe("nothing due");
  });

  test("execute names the keeper as beneficiary, takes maxTickets, and gives the gas limit 25% headroom", async () => {
    const m = market({ work: { executable: true, barrier: 5 }, bounty: 10n * PAYS, gas: 200_000n });
    const { keeper, signer } = setup([m], { policy: { maxTickets: 20 } });
    await keeper.runOnce();
    const t = signer.sent[0]!;
    const { functionName, args } = decodeFunctionData({ abi: marketAbi, data: t.data });
    expect([functionName, args[0], String(args[1]).toLowerCase()]).toEqual(["execute", 20n, KEEPER]);
    expect(t.gas).toBe(250_000n);
  });

  test("oldest barrier first", async () => {
    const late = market({ work: { executable: true, barrier: 3_000 }, bounty: PAYS });
    const early = market({ work: { executable: true, barrier: 1_000 }, bounty: PAYS });
    const mid = market({ work: { lost: true, barrier: 2_000 }, bounty: PAYS });
    const { keeper, calls } = setup([late, early, mid]);
    await keeper.runOnce();
    expect(calls("execute")).toEqual([`execute ${early.address}`, `execute ${mid.address}`, `execute ${late.address}`]);
  });

  test("a call whose simulation reverts is never sent; reverting for 3 min alerts once", async () => {
    let now = 1_800_000_000_000;
    const m = market({ work: { executable: true, barrier: 1 }, bounty: PAYS, reverts: { execute: "WrongStatus" } });
    const { keeper, signer, alertLines, chain, calls } = setup([m], { now: () => now });
    for (let i = 0; i < 5; i++) {
      await keeper.runOnce();
      now += 61_000;
    }
    expect(signer.sent).toEqual([]);
    expect(chain.calls).not.toContain("estimate");
    const stuck = alertLines().filter((l) => l.includes(`Watch: the keeper's execute on ${mk(m.address)} keeps failing (3 min)`));
    expect(stuck.length).toBe(1);
    expect(stuck[0]).toContain("Every round its simulation reverts with WrongStatus, so it is not sent: execute");
    expect(stuck[0]).toContain("Detail: WrongStatus");
    // fixed: re-checked once its minute is up, and sent
    m.reverts = {};
    await keeper.runOnce();
    expect(calls("execute").length).toBe(1);
  });

  test("a due market that sends nothing is not simulated again while its needsWork() holds, for a minute", async () => {
    let now = 1_800_000_000_000;
    const m = market({ work: { executable: true, barrier: 1 }, bounty: DUST });
    const { keeper, chain } = setup([m], { now: () => now });
    const sims = () => chain.calls.filter((c) => c === "simulate execute").length;
    const reads = (what: string) => chain.calls.filter((c) => c === what).length;
    for (let i = 0; i < 6; i++) {
      await keeper.runOnce();
      now += 5_000;
    }
    // six send-lane rounds in 30 s: one simulation, one view read, one gas price
    expect(sims()).toBe(1);
    expect(reads("facts")).toBe(1);
    expect(reads("gasPrice")).toBe(1);
    // its needsWork() changes: checked again at once
    m.work = { ...m.work, barrier: 2 };
    await keeper.runOnce();
    expect(sims()).toBe(2);
    // a minute on, unchanged: checked again
    now += 61_000;
    await keeper.runOnce();
    expect(sims()).toBe(3);
    expect(reads("gasPrice")).toBe(2);
  });

  test("a send to a market drops its cached views and kept outcomes: a just-retired market's Sunset execute goes at once", async () => {
    let now = 1_800_000_000_000;
    const m = market({ work: { readingReady: true, barrier: 9 }, bounty: 0n });
    const { keeper, calls } = setup([m], { now: () => now });
    // an Active market whose execute does not pay: held, its views cached and the outcome kept
    await keeper.runOnce();
    expect(calls()).toEqual([]);
    // 5 s on it turns retirable: the retire goes, and the execute (a duty once Sunset) follows in the same round
    now += 5_000;
    m.work = { ...m.work, retirable: true };
    await keeper.runOnce();
    expect(calls()).toEqual([`retire ${m.address}`, `execute ${m.address}`]);
  });

  test("a kept outcome is as old as its oldest input: one built on a 50 s-old gas price lasts 10 s more, not a minute", async () => {
    let now = 1_800_000_000_000;
    const a = market({ work: { executable: true, barrier: 1 }, bounty: DUST });
    const b = market({ work: { barrier: 0 }, bounty: DUST });
    const { keeper, chain } = setup([a, b], { now: () => now });
    const simsOf = new Map<string, number>();
    const simulate = chain.simulate.bind(chain);
    chain.simulate = async (from, t) => {
      simsOf.set(t.to, (simsOf.get(t.to) ?? 0) + 1);
      return simulate(from, t);
    };
    await keeper.runOnce(); // the gas price is read now
    now += 50_000;
    b.work = { ...b.work, executable: true, barrier: 2 };
    await keeper.runOnce(); // b weighed on the 50 s-old gas price
    expect(simsOf.get(b.address)).toBe(1);
    now += 15_000;
    await keeper.runOnce();
    // stamped with the gas price's age: due again 60 s after that read, so b is weighed afresh 65 s on
    expect(simsOf.get(b.address)).toBe(2);
  });

  test("a dry run that would send is planned once a minute from what it read, through the gas cap, with no new reads", async () => {
    let now = 1_800_000_000_000;
    const m = market({ work: { executable: true, barrier: 1 }, bounty: PAYS });
    const { keeper, chain, cap } = setup([m], { now: () => now, dryRun: true });
    for (let i = 0; i < 3; i++) {
      await keeper.runOnce();
      now += 5_000;
    }
    expect(chain.calls.filter((c) => c === "simulate execute").length).toBe(1);
    expect(cap.lines.filter((l) => l.includes("DRY execute")).length).toBe(3);
  });

  test("mainnet economics: a bounty below gas plus margin is held back; staging sends it", async () => {
    const m = market({ work: { executable: true, barrier: 1 }, bounty: DUST });
    const main = setup([m]);
    const r = await main.keeper.runOnce();
    expect(main.signer.sent).toEqual([]);
    expect(note(r, "execute")).toBe("1 due: uneconomic 1");
    const staging = setup([market({ work: { executable: true, barrier: 1 }, bounty: 0n })], { policy: { requireProfit: false } });
    await staging.keeper.runOnce();
    expect(staging.signer.sent.length).toBe(1);
  });

  test("the margin: exactly cost × 1.2 goes, one wei less waits", async () => {
    const cost = 100_000n * 10_000_000n;
    const at = setup([market({ work: { executable: true, barrier: 1 }, bounty: (cost * 12n) / 10n })]);
    await at.keeper.runOnce();
    expect(at.calls("execute").length).toBe(1);
    const below = setup([market({ work: { executable: true, barrier: 1 }, bounty: (cost * 12n) / 10n - 1n })]);
    await below.keeper.runOnce();
    expect(below.calls("execute").length).toBe(0);
  });

  test("a Sunset market is a duty: retire, then execute until it freezes, whatever the bounty", async () => {
    const m = market({ status: 1, work: { readingReady: true, barrier: 9 }, bounty: 0n });
    const { keeper, calls } = setup([m]);
    await keeper.runOnce();
    expect(calls()).toEqual([`execute ${m.address}`]);
  });

  test("a ready reading is execute(maxTickets, keeper), never poke()", async () => {
    const m = market({ work: { readingReady: true, barrier: 9 }, bounty: PAYS });
    const { keeper, signer } = setup([m]);
    await keeper.runOnce();
    const { functionName, args } = decodeFunctionData({ abi: marketAbi, data: signer.sent[0]!.data });
    expect([functionName, args[0], String(args[1]).toLowerCase()]).toEqual(["execute", 64n, KEEPER]);
  });

  test("retire goes out with no bounty, and ops hear about it", async () => {
    const m = market({ work: { retirable: true } });
    const { keeper, calls, alertLines } = setup([m]);
    await keeper.runOnce();
    expect(calls()).toEqual([`retire ${m.address}`]);
    expect(alertLines().join("\n")).toContain(`FYI: the keeper retired ${mk(m.address)} | Its version, listing, coin or feed is closed, so it is retired.`);
  });

  test("Feed rule: an unpaid backlog is walked only for a ticket worth at least feedTicketWei", async () => {
    const big = market({ kind: 1, work: { executable: true, barrier: 1 }, bounty: DUST, tickets: [{ id: 7n, kind: 0, side: 0, amount: 7n * 10n ** 15n, commitTime: 1, maturity: "due" }] });
    // a redeem's shares are valued at the side's NAV: 1e16 shares at 0.5 → 0.005 ETH, under the threshold
    const small = market({ kind: 1, work: { executable: true, barrier: 2 }, bounty: DUST, navE36: [5n * 10n ** 35n, 10n ** 36n], tickets: [{ id: 8n, kind: 1, side: 0, amount: 10n ** 16n, commitTime: 2, maturity: "due" }] });
    // a Pool market has no such rule
    const pool = market({ kind: 0, work: { executable: true, barrier: 3 }, bounty: DUST, tickets: [{ id: 9n, kind: 0, side: 0, amount: 10n ** 18n, commitTime: 3, maturity: "due" }] });
    const { keeper, calls, cap } = setup([big, small, pool]);
    await keeper.runOnce();
    expect(calls()).toEqual([`execute ${big.address}`]);
    expect(cap.lines.join("\n")).toContain("sent anyway: ticket 7 is worth 0.007 HYPE");
  });

  test("more: a live send that leaves work goes again in the same round, up to maxSends", async () => {
    const m = market({ work: { executable: true, barrier: 1 }, bounty: PAYS, moreCalls: 3 });
    const { keeper, calls } = setup([m]);
    const r = await keeper.runOnce();
    expect(calls("execute")).toEqual([`execute ${m.address}`, `execute ${m.address}`, `execute ${m.address}`]);
    expect(r.nextInMs).toBe(60_000);
    const capped = market({ work: { executable: true, barrier: 1 }, bounty: PAYS, moreCalls: 10 });
    const s = setup([capped], { policy: { maxSends: 2 } });
    const r2 = await s.keeper.runOnce();
    expect(s.calls("execute").length).toBe(2);
    expect(r2.nextInMs).toBe(5_000);
  });

  test("a dry run never loops on more", async () => {
    const m = market({ work: { executable: true, barrier: 1 }, bounty: PAYS, moreCalls: 3 });
    const { keeper, cap } = setup([m], { dryRun: true });
    await keeper.runOnce();
    expect(cap.lines.filter((l) => l.includes("DRY execute")).length).toBe(1);
  });

  test("the round's gas cap holds back every send past it, dry runs included", async () => {
    const ms = () => [1, 2, 3].map((b) => market({ work: { executable: true, barrier: b }, bounty: PAYS, gas: 100_000n }));
    // each send reserves 125k: two fit under 300k, the third does not, and nothing after it this round
    const live = setup(ms(), { roundGasCap: 300_000n });
    const r = await live.keeper.runOnce();
    expect(live.signer.sent.length).toBe(2);
    expect(note(r, "execute")).toBe("3 due: sent 2, capped 1");
    expect(note(r, "claim")).toBe("2 due: capped 1 (0.000004 HYPE owed)");
    const dry = setup(ms(), { roundGasCap: 300_000n, dryRun: true });
    const r2 = await dry.keeper.runOnce();
    expect(note(r2, "execute")).toBe("3 due: would send 2, capped 1");
  });

  test("a silent Pool market with tickets due is left too: the execute would settle them, then freeze it", async () => {
    let now = 1_800_000_000_000;
    const barrier = Math.floor(now / 1000) - 7 * 86_400;
    const pool = market({ kind: 0, work: { executable: true, silent: true, barrier }, bounty: PAYS });
    const feed = market({ kind: 1, work: { executable: true, silent: true, barrier: barrier + 1 }, bounty: PAYS });
    const { keeper, calls, cap, alertLines } = setup([pool, feed], { now: () => now });
    const r = await keeper.runOnce();
    expect(calls("execute")).toEqual([`execute ${feed.address}`]);
    expect(note(r, "execute")).toContain("1 silent pool market(s) left for a touch");
    expect(cap.lines.join("\n")).toContain("fill matured tickets, then freeze it (silent)");
    // and ops hear that it is past its deadline
    expect(alertLines().join("\n")).toContain(`Watch: ${mk(pool.address)} has had no price for 7.0 days: it is past its silence deadline`);
    now += 60_000;
    await keeper.runOnce();
    expect(calls("execute").filter((c) => c.endsWith(pool.address))).toEqual([]);
  });

  test("a silent Pool market is left for a touch; a silent Feed market is frozen", async () => {
    const pool = market({ kind: 0, work: { silent: true, barrier: 1 } });
    const feed = market({ kind: 1, work: { silent: true, barrier: 2 } });
    const { keeper, calls, cap } = setup([pool, feed], { policy: { requireProfit: false } });
    const r = await keeper.runOnce();
    expect(calls()).toEqual([`execute ${feed.address}`]);
    expect(note(r, "execute")).toContain("1 silent pool market(s) left for a touch");
    expect(cap.lines.join("\n")).toContain("freeze it (silent)");
  });

  test("a silent V4 market is frozen even when the call pays nothing: nothing can prove its price any more", async () => {
    let now = 1_800_000_000_000;
    const barrier = Math.floor(now / 1000) - 7 * 86_400;
    // mainnet rules (requireProfit): a freeze pays no bounty, a silent Pool's execute is never sent either way
    const v4 = market({ kind: 2, work: { silent: true, barrier } });
    const pool = market({ kind: 0, work: { silent: true, barrier: barrier + 1 } });
    const { keeper, calls, cap, alertLines } = setup([v4, pool], { now: () => now });
    const r = await keeper.runOnce();
    expect(calls("execute")).toEqual([`execute ${v4.address}`]);
    expect(note(r, "execute")).toBe("1 due: sent 1; 1 silent pool market(s) left for a touch");
    expect(cap.lines.join("\n")).toContain("freeze it (silent)): pays less than its gas, sent anyway: a silent v4 market freezes whoever calls");
    // frozen before the deadlines chore looked: no alert for it, and the next round finds nothing due on it
    expect(alertLines().filter((l) => l.includes(mk(v4.address)))).toEqual([]);
    now += 60_000;
    await keeper.runOnce();
    expect(calls("execute")).toEqual([`execute ${v4.address}`]);
    // while it is still silent (a dry run sends nothing), ops hear it in v4 terms: no proof can reach it any more
    const dry = setup([market({ kind: 2, work: { silent: true, barrier } })], { now: () => now, dryRun: true });
    await dry.keeper.runOnce();
    const v4Alert = dry.alertLines().find((l) => l.includes("past its silence deadline")) ?? "";
    expect(v4Alert).toContain("Its price can no longer be proven (a v4 price is provable only within 120 s of its second), so the keeper's execute freezes it Silent");
    expect(v4Alert).not.toContain("feed");
  });

  test("a silent V4 market with tickets due: the execute fills them, then freezes it", async () => {
    const v4 = market({ kind: 2, work: { executable: true, silent: true, barrier: 1 }, bounty: PAYS });
    const { keeper, calls, cap } = setup([v4]);
    await keeper.runOnce();
    expect(calls("execute")).toEqual([`execute ${v4.address}`]);
    expect(cap.lines.join("\n")).toContain("fill matured tickets, then freeze it (silent)");
  });

  test("deadlines: a v4 barrier 6 days old says its price can't be proven any more, never that its feed may report", async () => {
    const now = 1_800_000_000_000;
    const v4 = market({ kind: 2, work: { barrier: Math.floor(now / 1000) - 6 * 86_400 } });
    const s = setup([v4], { now: () => now });
    await s.keeper.runOnce();
    const alerts = s.alertLines().filter((l) => l.includes("freezes Silent"));
    expect(alerts.length).toBe(1);
    expect(alerts[0]).toContain(`Watch: ${mk(v4.address)} has had no price for 6.0 days: it freezes Silent at`);
    expect(alerts[0]).toContain("Its price can no longer be proven, and a later price proven before then makes it lost first.");
    expect(alerts[0]).not.toContain("feed");
    expect(s.calls()).toEqual([]);
  });

  test("deadlines: a barrier 6 days old alerts once per 6 h, across restarts", async () => {
    let now = 1_800_000_000_000;
    const barrier = Math.floor(now / 1000) - 6 * 86_400;
    const pool = market({ kind: 0, work: { barrier } });
    const fresh = market({ kind: 1, work: { barrier: Math.floor(now / 1000) - 3_600 } });
    const s = setup([pool, fresh], { now: () => now });
    await s.keeper.runOnce();
    now += 11 * 60_000;
    await s.keeper.runOnce();
    const alerts = s.alertLines().filter((l) => l.includes("silence deadline") || l.includes("freezes Silent"));
    expect(alerts.length).toBe(1);
    expect(alerts[0]).toContain(`Watch: ${mk(pool.address)} has had no price for 6.0 days: it freezes Silent at`);
    expect(alerts[0]).toContain("a touch");
  });

  test("claims and fee collections skip amounts under their minimums, and on mainnet amounts under their gas", async () => {
    const small = market({ owed: 10n ** 11n, work: { accruedBurn: 10n ** 11n } });
    const big = market({ owed: 10n ** 16n, work: { accruedBurn: 10n ** 16n } });
    const { keeper, calls } = setup([small, big], { policy: { minClaimWei: 10n ** 15n, minCollectWei: 10n ** 15n } });
    await keeper.runOnce();
    expect(calls()).toEqual([`collectFees ${big.address}`, `claim ${big.address}`]);
    // no minimum, but a claim of 1e11 wei does not pay for 1e12 of gas on mainnet
    const s = setup([market({ owed: 10n ** 11n })]);
    const r = await s.keeper.runOnce();
    expect(note(r, "claim")).toBe("1 due: uneconomic 1 (0.0000001 HYPE owed)");
  });

  test("a rejected send is counted and the chore goes on to the next market", async () => {
    const a = market({ work: { executable: true, barrier: 1 }, bounty: PAYS });
    const b = market({ work: { executable: true, barrier: 2 }, bounty: PAYS });
    const s = setup([a, b], { fail: (t) => (t.to === a.address ? "nonce too low" : null) });
    const r = await s.keeper.runOnce();
    expect(s.calls("execute")).toEqual([`execute ${b.address}`]);
    expect(note(r, "execute")).toBe("2 due: sent 1, rejected 1");
  });

  test("an execute above the round's gas cap goes again with half the tickets, until it fits", async () => {
    // 64 tickets: 9.6 M gas; 32: 4.8 M (limits ×1.25: 12 M and 6 M) under a 10 M cap
    const m = market({ work: { executable: true, barrier: 1 }, bounty: PAYS * 1000n, gas: 9_600_000n });
    const { keeper, signer, chain, cap } = setup([m], { roundGasCap: 10_000_000n });
    const estimate = chain.estimateGas.bind(chain);
    chain.estimateGas = async (from, t) => {
      const n = decodeFunctionData({ abi: marketAbi, data: t.data }).args![0] as bigint;
      return ((await estimate(from, t)) * n) / 64n;
    };
    const r = await keeper.runOnce();
    expect(r.ok).toBe(true);
    expect(signer.sent.map((t) => decodeFunctionData({ abi: marketAbi, data: t.data }).args![0])).toEqual([32n]);
    expect(note(r, "execute")).toBe("1 due: sent 1");
    expect(cap.lines.join("\n")).toContain("its gas limit is above the round's cap; trying less");
  });

  test("an oversize execute that is uneconomic once halved is held back, not a failed round", async () => {
    const m = market({ work: { executable: true, barrier: 1 }, bounty: DUST, gas: 9_600_000n });
    const { keeper, chain } = setup([m], { roundGasCap: 10_000_000n });
    const estimate = chain.estimateGas.bind(chain);
    chain.estimateGas = async (from, t) => ((await estimate(from, t)) * (decodeFunctionData({ abi: marketAbi, data: t.data }).args![0] as bigint)) / 64n;
    const r = await keeper.runOnce();
    expect(r.ok).toBe(true);
    expect(note(r, "execute")).toBe("1 due: uneconomic 1");
  });

  test("an execute still above the cap at one ticket is refused as oversize", async () => {
    // the fake's estimate is 9 M whatever the ticket count, so even one ticket does not fit 1 M
    const m = market({ work: { executable: true, barrier: 1 }, bounty: PAYS * 1000n, gas: 9_000_000n });
    const { keeper, calls } = setup([m], { roundGasCap: 1_000_000n });
    const r = await keeper.runOnce();
    expect(calls()).toEqual([]);
    expect(note(r, "execute")).toContain("1 due: oversize 1");
    expect(r.ok).toBe(false);
  });

  test("a call that never fits the gas cap fails its rounds, and alerts once it has not fit for 3 min", async () => {
    let now = 1_800_000_000_000;
    const big = market({ owed: 10n ** 18n, gas: 9_000_000n });
    const { keeper, calls, alertLines } = setup([big], { roundGasCap: 10_000_000n, now: () => now });
    const rounds: RoundReport[] = [];
    for (let i = 0; i < 7; i++) {
      rounds.push(await keeper.runOnce());
      now += 61_000;
    }
    expect(calls()).toEqual([]);
    expect(rounds.every((r) => !r.ok)).toBe(true);
    expect(note(rounds[0]!, "claim")).toContain("every send refused (1)");
    expect(alertLines().filter((l) => l.includes(`Watch: the keeper's claim on ${mk(big.address)} is too big for a round (3 min)`) && l.includes("Raise KEEPER_ROUND_GAS_CAP.")).length).toBe(1);
    // the send lane's time: 3 min, or its chores' timeouts one after another (300 s here), whichever is longer
    expect(alertLines().filter((l) => /Watch: the keeper's market work \(fills, refunds, retires, fee collection\) has failed for \d+ min \| None of its rounds has finished cleanly for \d+ min \(claim failed/.test(l)).length).toBe(1);
  });

  test("every send refused: the rounds fail, and after 3 min without a good round ops hear, where they used to pass", async () => {
    let now = 1_800_000_000_000;
    const ms = [market({ work: { executable: true, barrier: 1 }, bounty: PAYS })];
    const { keeper, alertLines } = setup(ms, { fail: () => "execute: refused: insufficient funds for gas * price + value", now: () => now });
    const rounds: RoundReport[] = [];
    for (let i = 0; i < 12; i++) {
      rounds.push(await keeper.runOnce());
      now += 30_000;
    }
    expect(rounds.every((r) => !r.ok)).toBe(true);
    expect(rounds[0]!.chores.find((c) => c.name === "execute")).toMatchObject({ outcome: "error", note: expect.stringContaining("every send refused (1): Error: execute: refused: insufficient funds") });
    const lane = alertLines().filter((l) => /Watch: the keeper's market work \(fills, refunds, retires, fee collection\) has failed for \d+ min \| None of its rounds has finished cleanly for \d+ min \(execute failed: the keeper's account cannot pay for the gas\)/.test(l));
    expect(lane.length).toBe(1);
    expect(keeper.status().healthy).toBe(false);
  });

  test("some sends refused and some sent: the chore is ok", async () => {
    const a = market({ work: { executable: true, barrier: 1 }, bounty: PAYS });
    const b = market({ work: { executable: true, barrier: 2 }, bounty: PAYS });
    const s = setup([a, b], { fail: (t) => (t.to === a.address ? "nonce too low" : null) });
    expect((await s.keeper.runOnce()).ok).toBe(true);
  });

  test("needsWork is read once per round while nothing is sent", async () => {
    const { keeper, chain } = setup([market(), market()], { dryRun: true });
    await keeper.runOnce();
    expect(chain.calls.filter((c) => c === "work").length).toBe(1);
  });
});

describe("keeper economics", () => {
  // a 0.001 ETH mint's bounty (0.4% of it), against a one-ticket execute's ~225k gas at 0.02 gwei (4.5e12 wei, 5.4e12 with
  // the 20% margin): the bounty alone never pays for it
  const SMALL_BOUNTY = 4n * 10n ** 12n;
  const PROOF_FEE = 16n * 10n ** 13n;
  const TODAY = 20_000_000n; // 0.02 gwei

  test("a v4 execute counts the proof fee it credits the keeper: a lone small ticket the keeper proved goes at today's gas", async () => {
    const proved = market({ kind: 2, work: { executable: true, barrier: 1 }, bounty: SMALL_BOUNTY, proofCredit: PROOF_FEE, gas: 225_000n });
    // the same ticket whose price someone else posted: the proof fee is theirs, so the bounty alone is weighed
    const theirs = market({ kind: 2, work: { executable: true, barrier: 2 }, bounty: SMALL_BOUNTY, gas: 225_000n });
    // a Chainlink market credits no proof fee: what it would credit is never asked
    const feed = market({ kind: 1, work: { executable: true, barrier: 3 }, bounty: SMALL_BOUNTY, gas: 225_000n });
    const s = setup([proved, theirs, feed]);
    s.chain.gasPriceWei = TODAY;
    const r = await s.keeper.runOnce();
    expect(s.calls("execute")).toEqual([`execute ${proved.address}`]);
    expect(note(r, "execute")).toBe("3 due: sent 1, uneconomic 2");
    expect(s.chain.calls.filter((c) => c === "credits execute")).toHaveLength(2);
    // it earned both: the bounty and its own proof fee, claimed in the same round
    expect(s.calls("claim")).toEqual([`claim ${proved.address}`]);
    // a bounty that already pays is sent without the extra read
    const paying = market({ kind: 2, work: { executable: true, barrier: 1 }, bounty: PAYS * 10n, proofCredit: PROOF_FEE });
    const p = setup([paying]);
    await p.keeper.runOnce();
    expect(p.calls("execute")).toEqual([`execute ${paying.address}`]);
    expect(p.chain.calls).not.toContain("credits execute");
  });

  const bigFeed = (barrier: number) => market({ kind: 1, work: { executable: true, barrier }, bounty: DUST, tickets: [{ id: BigInt(barrier), kind: 0, side: 0, amount: 10n ** 16n, commitTime: barrier, maturity: "due" }] });

  test("the Feed waiver spends at most its day's budget, counted from receipts: a Watch when it is spent, a Resolved when it frees", async () => {
    let now = 1_800_000_000_000;
    // each waived execute: 100k gas estimated, a 125k limit, its receipt 125k × 0.01 gwei = 1.25e12 wei; room for two
    const ms = [bigFeed(1), bigFeed(2), bigFeed(3)];
    const s = setup(ms, { policy: { waiverBudgetWei: 25n * 10n ** 11n }, now: () => now });
    const r = await s.keeper.runOnce();
    await Bun.sleep(0);
    expect(s.calls("execute")).toEqual([`execute ${ms[0]!.address}`, `execute ${ms[1]!.address}`]);
    expect(note(r, "execute")).toContain("3 due: sent 2, uneconomic 1");
    expect(spendWindow(s.db, now, WAIVER_WINDOW_MS).waiver).toBe(25n * 10n ** 11n);
    // the waiver's gas is its own: never in the prover's net or the grid's budget
    expect(spendWindow(s.db, now).net).toBe(0n);
    const spent = s.alertLines().filter((l) => l.includes("Watch: the keeper's unpaid Chainlink executes hit their daily budget (0.0000025 HYPE)"));
    expect(spent).toHaveLength(1);
    expect(spent[0]).toContain("KEEPER_WAIVER_BUDGET_ETH");
    expect(s.cap.lines.join("\n")).toContain("the day's budget for unpaid Chainlink executes is spent (ticket 3 is worth 0.01 HYPE)");
    // within the day: still held, no second Watch
    now += 12 * 3_600_000;
    await s.keeper.runOnce();
    expect(s.calls("execute")).toHaveLength(2);
    // a day after the spend it frees: one Resolved, and the waiting ticket goes
    now += 12 * 3_600_000 + 1;
    await s.keeper.runOnce();
    await Bun.sleep(0);
    expect(s.calls("execute")).toEqual([`execute ${ms[0]!.address}`, `execute ${ms[1]!.address}`, `execute ${ms[2]!.address}`]);
    expect(s.alertLines().filter((l) => l.includes("Resolved: the keeper's unpaid Chainlink executes are back under their daily budget"))).toHaveLength(1);
    expect(s.alertLines().filter((l) => l.includes("hit their daily budget"))).toHaveLength(1);
  });

  test("the waiver's budget: a dry run spends nothing; 0 sends no unpaid Feed execute; a paying execute is never held by it", async () => {
    const dry = setup([bigFeed(1), bigFeed(2), bigFeed(3)], { policy: { waiverBudgetWei: 10n ** 12n }, dryRun: true });
    const r = await dry.keeper.runOnce();
    expect(note(r, "execute")).toBe("3 due: would send 3");
    expect(spendWindow(dry.db, Date.now(), WAIVER_WINDOW_MS).waiver).toBe(0n);
    const off = setup([bigFeed(1)], { policy: { waiverBudgetWei: 0n } });
    await off.keeper.runOnce();
    expect(off.calls("execute")).toEqual([]);
    // spent budget, but this one pays its own gas
    const paying = market({ kind: 1, work: { executable: true, barrier: 9 }, bounty: PAYS });
    const held = setup([bigFeed(1), paying], { policy: { waiverBudgetWei: 1n } });
    await held.keeper.runOnce();
    await held.keeper.runOnce();
    expect(held.calls("execute")).toContain(`execute ${paying.address}`);
  });

  test("credits on the live chain: owed(keeper) before and after the call, in one eth_call of Multicall3's aggregate3", async () => {
    const AGG = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
    const m = "0x00000000000000000000000000000000000000a1" as const;
    let executeOk = true;
    const seen: { to: string; from: string; calls: readonly { target: string; allowFailure: boolean; callData: string }[] }[] = [];
    const rpc: BoundRpc = {
      ...noRpc,
      call: (async (method: string, params: unknown[]) => {
        if (method !== "eth_call") throw new Error(`unexpected ${method}`);
        const p = params[0] as { to: string; from: string; data: `0x${string}` };
        const calls = decodeFunctionData({ abi: AGG, data: p.data }).args[0];
        seen.push({ to: p.to, from: p.from, calls });
        const owed = (wei: bigint) => ({ success: true, returnData: encodeFunctionResult({ abi: marketAbi, functionName: "owed", result: wei }) });
        const progress = encodeFunctionResult({ abi: marketAbi, functionName: "execute", result: { readings: 1n, tickets: 1n, bounty: SMALL_BOUNTY, more: false } });
        return encodeFunctionResult({ abi: AGG, functionName: "aggregate3", result: [owed(10n ** 15n), { success: executeOk, returnData: executeOk ? progress : "0x" }, owed(10n ** 15n + SMALL_BOUNTY + PROOF_FEE)] });
      }) as BoundRpc["call"],
    };
    const chain = sdkChain({ rpc, deployment: D, chain: robinhoodTestnet });
    const tx = { to: m, data: encodeFunctionData({ abi: marketAbi, functionName: "execute", args: [64n, KEEPER] }), value: 0n } as never;
    expect(await chain.credits(KEEPER, m, KEEPER, tx)).toBe(SMALL_BOUNTY + PROOF_FEE);
    expect(seen[0]!.to.toLowerCase()).toBe(D.multicall3.toLowerCase());
    expect(seen[0]!.from.toLowerCase()).toBe(KEEPER);
    expect(seen[0]!.calls.map((c) => [c.target.toLowerCase(), c.allowFailure, decodeFunctionData({ abi: marketAbi, data: c.callData as `0x${string}` }).functionName])).toEqual([
      [m, true, "owed"],
      [m, true, "execute"],
      [m, true, "owed"],
    ]);
    // the call failing inside it: no answer, so the bounty alone is weighed
    executeOk = false;
    expect(await chain.credits(KEEPER, m, KEEPER, tx)).toBeNull();
  });

  test("the standby retires and collects only what the keeper box leaves undone for its delay, and says so", async () => {
    let now = 1_800_000_000_000;
    const retire = market({ work: { retirable: true } });
    const retiredMeanwhile = market({ work: { retirable: true } });
    const fees = market({ work: { accruedBurn: 2n * 10n ** 16n } });
    const collectedMeanwhile = market({ work: { accruedBurn: 2n * 10n ** 16n } });
    const s = setup([retire, retiredMeanwhile, fees, collectedMeanwhile], { policy: { standbyDelayMs: [20_000, 20_000], random: () => 0 }, now: () => now });
    const first = await s.keeper.runOnce();
    expect(s.calls()).toEqual([]);
    expect(note(first, "retire")).toContain("2 held for the standby delay");
    expect(note(first, "collect-fees")).toContain("2 held for the standby delay");
    // the keeper box acts on two of them within the delay: one retired, one collected and already accruing again
    s.chain.get(retiredMeanwhile.address).work = { ...s.chain.get(retiredMeanwhile.address).work, retirable: false };
    s.chain.get(collectedMeanwhile.address).work = { ...s.chain.get(collectedMeanwhile.address).work, accruedBurn: 10n ** 16n };
    now += 20_000;
    await s.keeper.runOnce();
    expect(s.calls("retire", "collectFees")).toEqual([`retire ${retire.address}`, `collectFees ${fees.address}`]);
    // the re-accrued one counts from when it was seen again
    now += 20_000;
    await s.keeper.runOnce();
    expect(s.calls("collectFees")).toEqual([`collectFees ${fees.address}`, `collectFees ${collectedMeanwhile.address}`]);
    const said = s.alertLines().join("\n");
    expect(said).toContain(`Watch: the standby sent the keeper's retire on ${mk(retire.address)}`);
    expect(said).toContain(`Watch: the standby sent the keeper's collectFees on ${mk(fees.address)}`);
    // the primary acts at once
    const p = setup([market({ work: { retirable: true } }), market({ work: { accruedBurn: 2n * 10n ** 16n } })]);
    await p.keeper.runOnce();
    expect(p.calls("retire", "collectFees")).toHaveLength(2);
  });
});

describe("the market list", () => {
  test("every factory version's markets (`sources`, the Registry's list on Elysium): a later version's market is executed, retired, collected and claimed", async () => {
    const make = () => ({
      mine: market({ work: { executable: true, barrier: 5 }, bounty: PAYS }),
      // a later factory version's markets: the record's factory neither created them nor knows them (isMarket false)
      later: market({ work: { executable: true, barrier: 6 }, bounty: PAYS }),
      retiring: market({ work: { retirable: true } }),
      fees: market({ work: { accruedBurn: 10n * PAYS }, bounty: PAYS }),
      owed: market({ owed: 10n * PAYS }),
    });
    const a = make();
    const without = setup(Object.values(a));
    for (const m of [a.later, a.retiring, a.fees, a.owed]) without.chain.impostors.add(m.address);
    await without.keeper.runOnce();
    // the record's factory alone: its own market, and the bounty its execute earned
    expect(without.calls()).toEqual([`execute ${a.mine.address}`, `claim ${a.mine.address}`]);
    const { mine, later, retiring, fees, owed } = make();
    const others = [later, retiring, fees, owed];
    const refreshed: number[] = [];
    // the Registry's list keeps checksummed or lowercase addresses alike; each market is acted on once
    const registry: MarketSource = {
      list: () => [later.address.toUpperCase().replace("0X", "0x") as typeof later.address, retiring.address, fees.address, owed.address, mine.address],
      refresh: async (ctx) => (refreshed.push(ctx.now()), { markets: others.map((m) => m.address), added: [], via: "registry", cursor: 9_980, caughtUp: true }),
    };
    const withRegistry = setup([mine, ...others], { sources: [registry] });
    for (const m of others) withRegistry.chain.impostors.add(m.address);
    const r = await withRegistry.keeper.runOnce();
    expect(refreshed).toHaveLength(1);
    expect(note(r, "markets")).toContain("(+4 via registry to 9980)");
    const sent = withRegistry.calls();
    expect(sent).toEqual(expect.arrayContaining([`retire ${retiring.address}`, `execute ${mine.address}`, `execute ${later.address}`, `collectFees ${fees.address}`, `claim ${owed.address}`, `claim ${later.address}`]));
    // once each, the checksummed entry included
    expect(sent.filter((c) => c === `execute ${later.address}`)).toHaveLength(1);
  });

  test("registrySource reads the Registry's scan on toward the safe head and names the markets it added", async () => {
    let list: `0x${string}`[] = ["0x00000000000000000000000000000000000000a1"];
    const asked: number[] = [];
    const scan = {
      markets: () => list,
      cursor: 0,
      refresh: async (_rpc: unknown, safeHead: number) => {
        asked.push(safeHead);
        list = [...list, "0x00000000000000000000000000000000000000a2"];
        scan.cursor = safeHead;
        return true;
      },
    };
    const source = registrySource(scan as never, SAFE_HEAD_LAG);
    const ctx = { rpc: { call: async (method: string) => (method === "eth_blockNumber" ? "0x3e8" : null) }, signal: undefined } as never;
    expect(await source.refresh(ctx)).toEqual({ markets: [list[0]!, "0x00000000000000000000000000000000000000a2"], added: ["0x00000000000000000000000000000000000000a2"], via: "registry", cursor: 1_000 - SAFE_HEAD_LAG, caughtUp: true });
    expect(asked).toEqual([1_000 - SAFE_HEAD_LAG]);
    expect(source.list(undefined as never)).toEqual(list);
  });

  test("factory logs from the first block to the safe head, in saved windows, resumed after a restart", async () => {
    const a = market({ createdAt: 60 });
    const b = market({ createdAt: 4_000 });
    const { keeper, chain, kv, directory } = setup([a, b], { fromBlock: 50 });
    chain.headBlock = 3_000;
    await keeper.runOnce();
    expect(directory.state(kv)).toMatchObject({ factory: D.core.factory.toLowerCase(), fromBlock: 50, cursor: 3_000 - SAFE_HEAD_LAG, markets: [a.address] });
    expect(chain.calls.filter((c) => c.startsWith("logs"))).toEqual(["logs 50-1049", "logs 1050-2049", "logs 2050-2980"]);
    chain.headBlock = 5_000;
    chain.calls.length = 0;
    // a second directory on the same kv is a restart
    const again = new MarketDirectory({ factory: D.core.factory, registry: D.core.registry, fromBlock: 50, indexerDb: null, windowBlocks: 10_000 });
    const r = await again.refresh(chain, kv, createLogger({ sink: () => undefined, journald: false }));
    expect(r).toMatchObject({ markets: [a.address, b.address], via: "factory", cursor: 4_980, caughtUp: true, added: [b.address], rescanned: 0 });
    expect(chain.calls.filter((c) => c.startsWith("logs"))).toEqual(["logs 2981-4980"]);
  });

  test("a long catch-up is spread over rounds and asks for the next one soon", async () => {
    const d = new MarketDirectory({ factory: D.core.factory, registry: D.core.registry, fromBlock: 0, indexerDb: null, maxBlocksPerRun: 1_000, windowBlocks: 500 });
    const chain = new FakeChain([market({ createdAt: 2_500 })]);
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const silent = createLogger({ sink: () => undefined, journald: false });
    const r1 = await d.refresh(chain, kv, silent);
    expect(r1).toMatchObject({ cursor: 999, caughtUp: false, markets: [] });
    await d.refresh(chain, kv, silent);
    const r3 = await d.refresh(chain, kv, silent);
    expect(r3).toMatchObject({ cursor: 2_999, caughtUp: false });
    expect(r3.markets.length).toBe(1);
  });

  test("the indexer's listings (the Registry's listed rows): checked with isMarket; while it keeps up nothing is scanned", async () => {
    const a = market({ createdAt: 60 });
    const bogus = market({ createdAt: 70 });
    const idb = indexerDb(9_000, 50);
    listed(idb, a.address, 60);
    listed(idb, bogus.address, 61);
    // another source's rows are not listings of this Registry
    listed(idb, "0x00000000000000000000000000000000000000ff", 62, "sagitta:other");
    expect(indexerListings(idb, { registry: D.core.registry, factory: D.core.factory })).toEqual({ block: 9_000, startBlock: 50, markets: [a.address, bogus.address] });
    const { chain, kv, directory } = setup([a, bogus], { fromBlock: 50, indexerDb: idb });
    chain.impostors.add(bogus.address);
    const r = await directory.refresh(chain, kv, createLogger({ sink: () => undefined, journald: false }));
    // 9,000 is within INDEXER_LAG_BLOCKS of the safe head (9,980): the rows are the list, no log is read
    expect(r).toMatchObject({ via: "indexer", markets: [a.address], cursor: 9_000, caughtUp: true });
    expect(chain.calls.filter((c) => c.startsWith("logs"))).toEqual([]);
  });

  test("an indexer far behind: its rows, then the factory's logs from its cursor to the safe head", async () => {
    const a = market({ createdAt: 60 });
    const b = market({ createdAt: 9_000 });
    const idb = indexerDb(8_000, 50);
    listed(idb, a.address, 60);
    const { chain, kv, directory } = setup([a, b], { fromBlock: 50, indexerDb: idb });
    chain.headBlock = 20_000;
    const r = await directory.refresh(chain, kv, createLogger({ sink: () => undefined, journald: false }));
    expect(r).toMatchObject({ via: "indexer+factory", markets: [a.address, b.address], cursor: chain.headBlock - SAFE_HEAD_LAG });
    // the scan starts at the indexer's cursor, not the first block
    expect(chain.calls.filter((c) => c.startsWith("logs"))[0]).toBe("logs 8001-9000");
  });

  test("markets of another factory version are left out; the factory's own source's rows count too", async () => {
    const other = "0x00000000000000000000000000000000000f0c70";
    const idb = indexerDb(9_000, 50);
    const mine = "0x0000000000000000000000000000000000000a01";
    const theirs = "0x0000000000000000000000000000000000000a02";
    const onlyCreated = "0x0000000000000000000000000000000000000a03";
    listed(idb, mine, 60);
    listed(idb, theirs, 61);
    created(idb, mine, 60, D.core.factory);
    created(idb, theirs, 61, other);
    idb.query("INSERT INTO cursor (source, block, start_block, updated_at) VALUES (?, 8500, 55, 0)").run(factorySourceId(D.core.factory));
    created(idb, onlyCreated, 70, D.core.factory);
    expect(indexerListings(idb, { registry: D.core.registry, factory: D.core.factory })?.markets).toEqual([mine, onlyCreated]);
  });

  test("the indexer's cursor never skips blocks its source did not index: one that started later is not taken", async () => {
    const early = market({ createdAt: 60 });
    // the indexer's Registry source began at 5,000, past the first listing at 60
    const idb = indexerDb(8_000, 5_000);
    const { chain, kv, directory } = setup([early], { fromBlock: 50, indexerDb: idb });
    const r = await directory.refresh(chain, kv, createLogger({ sink: () => undefined, journald: false }));
    expect(r.markets).toEqual([early.address]);
    expect(chain.calls.filter((c) => c.startsWith("logs"))[0]).toBe("logs 50-1049");
  });

  test("a long factory scan stops at its time budget, its place saved, and asks to go on", async () => {
    let t = 0;
    const d = new MarketDirectory({ factory: D.core.factory, registry: D.core.registry, fromBlock: 0, indexerDb: null, windowBlocks: 500, budgetMs: 25_000, clock: () => t });
    const chain = new FakeChain([market({ createdAt: 2_500 })]);
    const scan = chain.marketsCreated.bind(chain);
    chain.marketsCreated = async (a, b, u) => {
      t += 10_000; // each window takes 10 s on a slow upstream
      return scan(a, b, u);
    };
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    migrate(db, "box", BOX_MIGRATIONS);
    const kv = new Kv(db);
    const r = await d.refresh(chain, kv, createLogger({ sink: () => undefined, journald: false }));
    expect(r).toMatchObject({ cursor: 1_499, caughtUp: false });
    expect(d.state(kv)?.cursor).toBe(1_499);
  });

  test("head and logs come from one upstream: a node behind the head it was cut at hides nothing", async () => {
    const early = market({ createdAt: 60 });
    // listed 25 blocks below the head: inside the safe range, beyond what a node 30 blocks behind has
    const near = market({ createdAt: 10_000 - 25 });
    const { chain, kv, directory } = setup([early, near], { fromBlock: 50 });
    chain.headUpstream = "a";
    chain.anyUpstream = "b";
    chain.logLag.set("b", 30);
    chain.blockLag.set("b", 30);
    const r = await directory.refresh(chain, kv, createLogger({ sink: () => undefined, journald: false }));
    expect(r.markets).toEqual([early.address, near.address]);
    expect(new Set(chain.logUpstreams)).toEqual(new Set(["a"]));
  });

  test("a window the serving upstream does not show yet keeps the cursor before it; the next refresh reads it", async () => {
    const near = market({ createdAt: 10_000 - 25 });
    const { chain, kv, directory } = setup([near], { fromBlock: 9_000 });
    // one endpoint whose backends lag: it named head 10,000, but serves logs and blocks 30 behind it
    chain.logLag.set("a", 30);
    chain.blockLag.set("a", 30);
    const quiet = createLogger({ sink: () => undefined, journald: false });
    const r1 = await directory.refresh(chain, kv, quiet);
    expect(r1).toMatchObject({ markets: [], cursor: 8_999, stalled: true, caughtUp: false });
    chain.logLag.clear();
    chain.blockLag.clear();
    const r2 = await directory.refresh(chain, kv, quiet);
    expect(r2).toMatchObject({ markets: [near.address], cursor: 10_000 - SAFE_HEAD_LAG, stalled: false, caughtUp: true });
  });

  test("the last window is read again hourly, so logs a backend missed are found", async () => {
    const near = market({ createdAt: 10_000 - 25 });
    const { chain, kv, directory } = setup([near], { fromBlock: 9_000 });
    // the logs lag where the block check does not (two backends behind one endpoint)
    chain.logLag.set("a", 30);
    const quiet = createLogger({ sink: () => undefined, journald: false });
    const t0 = 1_800_000_000_000;
    expect((await directory.refresh(chain, kv, quiet, t0)).markets).toEqual([]);
    chain.logLag.clear();
    chain.headBlock = 10_100;
    // within the hour: only the new blocks
    expect((await directory.refresh(chain, kv, quiet, t0 + 60_000)).markets).toEqual([]);
    const r = await directory.refresh(chain, kv, quiet, t0 + 61 * 60_000);
    expect(r.markets).toEqual([near.address]);
    // the last window (1,000 blocks here) below the cursor
    expect(r.rescanned).toBe(1_000);
    expect(chain.calls).toContain("logs 9081-10080");
  });

  test("the list is kept per factory: a redeploy starts again, and a new first block scans again from it", async () => {
    const quiet = createLogger({ sink: () => undefined, journald: false });
    const oldMarket = market({ createdAt: 100 });
    const { chain, kv, directory } = setup([oldMarket], { fromBlock: 50 });
    chain.headBlock = 9_000;
    await directory.refresh(chain, kv, quiet);
    expect(directory.list(kv)).toEqual([oldMarket.address]);
    // the redeploy at 4,000 lists a market at 5,000; the box restarts with the new record on the same kv
    const newMarket = market({ createdAt: 5_000 });
    const fresh = new FakeChain([newMarket]);
    fresh.headBlock = 9_500;
    const other = "0x00000000000000000000000000000000000f0c70" as const;
    const redeployed = new MarketDirectory({ factory: other, registry: D.core.registry, fromBlock: 4_000, indexerDb: null });
    // the old factory's markets are never handed to the chores, even before the first refresh
    expect(redeployed.list(kv)).toEqual([]);
    const r = await redeployed.refresh(fresh, kv, quiet);
    expect(r.markets).toEqual([newMarket.address]);
    // same factory, an earlier first block: scanned again from there, the known markets kept
    const earlier = market({ createdAt: 3_000 });
    fresh.add(earlier);
    const again = await new MarketDirectory({ factory: other, registry: D.core.registry, fromBlock: 2_000, indexerDb: null }).refresh(fresh, kv, quiet);
    expect(again.markets).toEqual([newMarket.address, earlier.address]);
  });

  test("no indexer and no first block: discovery fails loudly, the other chores skip quietly", async () => {
    const { keeper } = setup([market({ work: { executable: true, barrier: 1 }, bounty: PAYS })], { fromBlock: null });
    const r = await keeper.runOnce();
    expect(outcome(r)).toEqual(["markets:error", "retire:ok", "execute:ok", "deadlines:ok", "collect-fees:ok", "claim:ok"]);
    expect(note(r, "markets")).toContain("KEEPER_MARKETS_FROM_BLOCK");
    expect(note(r, "execute")).toBe("nothing due");
  });

  test("no indexer tables at all: the indexer source answers null", () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const o = { registry: D.core.registry, factory: D.core.factory };
    expect(indexerListings(db, o)).toBeNull();
    expect(indexerListings(null, o)).toBeNull();
  });
});

describe("wiring (app.ts)", () => {
  // the box on Elysium's testnet with its record deployed (no network: the upstreams point nowhere)
  const ELY_TESTNET = { BOX_NETWORK: "testnet", ELYSIUM_TESTNET_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_TESTNET_PUBLIC_RPC_URL: "http://127.0.0.1:9/" };
  // as the committed testnet record: no V4StateRoots and no V4MarketFactory there (no Montra on 99801), so no prover lane
  const record = { elysium: elysiumRecord(99_801, (r) => { r.core.v4StateRoots = null; r.core.v4Factory = null; }) };

  test("a testnet box with a key runs the market chores, signs with a KeySigner and caps each round's gas", async () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    // anvil's public development account 0: a throwaway key everyone knows
    const key = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const config = loadConfig({ ...ELY_TESTNET, BOX_DATA_DIR: tmp.dir, KEEPER_PRIVATE_KEY: key }, record);
    const core = buildCore(config, {
      log: createLogger({ sink: () => undefined, journald: false }),
      backupInWorker: false,
    });
    cleanups.unshift(() => core.close());
    // the market chores, Elysium's relay, watchdog (its memecoin pool rounds every 5 s beside it) and stock watch, then
    // the governance alerts (every deployment); no prover (no V4MarketFactory); listings and the burn stay off on testnet
    // by default
    expect(core.keeper.status().chores).toEqual([
      ...["chain-head", "keeper-balance", "markets", "retire", "execute", "deadlines", "collect-fees", "claim"],
      ...["relay", "relay-hype", "watchdog", "watchdog-pool", "stock-watch"],
      "governance",
    ]);
    expect(core.signer).toBeInstanceOf(KeySigner);
    expect(core.signer?.address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(core.keeper.status().dryRun).toBe(true);
  });

  test("Robinhood Chain (its tests): the market chores and the prover's lanes where the record carries a V4MarketFactory, no Elysium lane", async () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const config = loadConfig({ BOX_NETWORK: "testnet", BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, RH_TESTNET_RPC_URL: "http://127.0.0.1:9/" }, { chain: "robinhood" });
    const core = buildCore(config, { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false });
    cleanups.unshift(() => core.close());
    const prover = config.deployment?.v4?.factory ? ["prover-fees", "prove", "prove-fetch", "prove-markets", "prove-watch", "forfeit-watch"] : [];
    expect(core.keeper.status().chores).toEqual([...["chain-head", "keeper-balance", "markets", "retire", "execute", "deadlines", "collect-fees", "claim"], ...prover, "governance"]);
  });

  // The keeper used to look for the indexer's listings in box.sqlite, under a source id ("sagitta:factory") the indexer
  // never writes: production always scanned the factory's logs. Here the indexer writes indexer.sqlite as the module
  // does, under its own Registry source, and the keeper's list comes from it with no log read.
  test("the keeper's market list reads the indexer's own store (indexer.sqlite) and its Registry source's rows", async () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const config = loadConfig({ ...ELY_TESTNET, BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER }, record);
    const from = config.keeper.marketsFromBlock!;
    expect(from).toBe(7_000);
    // the indexer's store as the indexer module writes it: the engine and the Sagitta plugin, at the record's Registry
    const idb = openDb(join(tmp.dir, "indexer.sqlite"));
    new Indexer({ db: idb, upstreams: [{ name: "none", request: () => Promise.reject(new Error("no rpc")) }] }).use(new SagittaPlugin({ registry: ELY.registry, startBlock: from - 100 }));
    idb.query("INSERT INTO cursor (source, block, start_block, updated_at) VALUES (?, ?, ?, 0)").run(registrySourceId(ELY.registry), from + 9_000, from - 100);
    const m = market({ createdAt: 100 }); // a listing the factory scan from `from` would never see
    listed(idb, m.address, from + 10, registrySourceId(ELY.registry), ELY.registry);
    idb.close();
    const core = buildCore(config, { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false });
    cleanups.unshift(() => core.close());
    const chain = new FakeChain([m]);
    chain.headBlock = from + 10_000;
    const r = await core.directory!.refresh(chain, core.deps.kv, createLogger({ sink: () => undefined, journald: false }));
    expect(r).toMatchObject({ via: "indexer", markets: [m.address], caughtUp: true });
    expect(chain.calls.filter((c) => c.startsWith("logs"))).toEqual([]);
  });

  test("the keeper's lanes: the sends in their own lane at KEEPER_SEND_MS with the round gas cap, every other chore in its own", async () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const lanesOf = (c: ReturnType<typeof buildCore>) => Object.fromEntries(c.keeper.status().lanes.map((l) => [l.name, { every: l.loopMs, chores: l.chores }]));
    const env = { BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, KEEPER_SEND_MS: "3000", LISTINGS_ENABLED: "1" };
    const core = buildCore(loadConfig({ ...ELY_TESTNET, ...env }, record), { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false });
    cleanups.unshift(() => core.close());
    const lanes = lanesOf(core);
    expect(lanes.send).toEqual({ every: 3_000, chores: ["retire", "execute", "collect-fees", "claim"] });
    // the listings list stock tokens on relayed feeds, in a lane of their own, on Elysium (no stock-factory watch, no
    // Chainlink directory poll on any chain)
    expect(lanes.listings?.chores).toEqual(["listings-watch", "listings-execute", "listings-launch"]);
    expect(lanes["stock-tokens"]).toBeUndefined();
    for (const c of ["chain-head", "keeper-balance", "markets", "deadlines", "governance"]) expect(lanes[c]).toEqual({ every: 60_000, chores: [c] });
    // Robinhood Chain (its tests): never
    const tmp2 = tempDir();
    cleanups.push(() => tmp2.cleanup());
    const onRh = buildCore(loadConfig({ BOX_NETWORK: "testnet", ...env, BOX_DATA_DIR: tmp2.dir, RH_TESTNET_RPC_URL: "http://127.0.0.1:9/" }, { chain: "robinhood" }), { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false });
    cleanups.unshift(() => onRh.close());
    expect(lanesOf(onRh).listings).toBeUndefined();
  });

  test("mainnet before its launch record: no market chores and no signer without a key", async () => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const core = buildCore(loadConfig({ BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, ELYSIUM_PUBLIC_RPC_URL: "http://127.0.0.1:9/" }, { elysium: null }), { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false });
    cleanups.unshift(() => core.close());
    expect(core.keeper.status().chores).toEqual(["chain-head", "keeper-balance"]);
    expect(core.signer).toBeNull();
  });
});

