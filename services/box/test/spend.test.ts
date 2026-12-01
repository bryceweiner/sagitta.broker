// The prover's spend guard (src/keeper/spend.ts) on the fake chain: the 0.5 gwei ceiling, the rolling hour's net spend
// (the posts' and grid posts' gas less the proof and grid fees credited), the cap (only fee-covered seconds and due
// freezes while it holds, one page), the recovery, the grid fees read from the BurnVault as income at credit time, and
// the burn grid's own budget, net of them.

import { afterEach, describe, expect, test } from "bun:test";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { burnVaultAbi } from "@sagitta/sdk";
import { encodeAbiParameters, encodeFunctionData, type Hex } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { loadConfig } from "../src/config";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { BURN_LANE, burnChores } from "../src/keeper/burn";
import { ChoreRegistry, type ChoreContext, KeeperLoop } from "../src/keeper/loop";
import { PROVE_FETCH_LANE, PROVER_LANE, proverChores } from "../src/keeper/prover";
import { GRID_FEE_CREDITED_TOPIC, type GridFeeTotals, PROOF_FEES_PAID_TOPIC, proverFeesChore, recordSpend, SpendCap, spendWindow } from "../src/keeper/spend";
import { createLogger } from "../src/log";
import type { BoundRpc, RpcLog } from "../src/rpc/logs";
import { addr, FakeV4Chain, KEEPER, ROOTS, VAULT, v4Signer } from "./v4-fake-chain";

const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const, stateRoots: ROOTS };
const noRpc = { priority: "keeper", call: () => Promise.reject(new Error("no")), callWithMeta: () => Promise.reject(new Error("no")), getLogs: () => Promise.reject(new Error("no")) } as BoundRpc;
/** A fake rpc's callWithMeta from its own call (one upstream, "fake"). */
const meta = <R extends { call: (m: string, p: unknown[]) => Promise<unknown> }>(r: R) => ({ ...r, callWithMeta: async (m: string, p: unknown[] = []) => ({ result: await r.call(m, p), via: "fake" }) });
const E = 10n ** 18n;
/** A solitary post as a transaction (contracts/snapshots/V4.json): the fake chain's gasUsed of every send. */
const POST_GAS = 444_883n;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function box(o: { netCap?: bigint; gridCap?: bigint; burn?: boolean; maxFeeWei?: bigint } = {}) {
  const chain = new FakeV4Chain();
  if (o.burn) chain.ts = Math.ceil(chain.ts / 600) * 600 + 590;
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  cleanups.push(() => db.close());
  const alerts: { level: string; text: string }[] = [];
  const log = createLogger({ sink: () => undefined, journald: false });
  const a = new Alerts({ log, telegram: null, label: "t", dedupeMs: 0, tap: (x) => void alerts.push(x) });
  const markets: `0x${string}`[] = [];
  const registry = new ChoreRegistry();
  if (o.burn) {
    const oracle = addr("0c");
    chain.vaultOracle = oracle;
    chain.vaultState = { ...chain.vaultState, token: addr("70"), priceSource: addr("71"), burner: addr("72"), maxSpend: 6n * 10n ** 15n, previewSpend: 5n * 10n ** 15n, balance: 10n ** 17n };
    const [burn] = burnChores({ deployment: D, burnVault: VAULT, chain: () => chain, keeper: KEEPER, role: "primary", standbyMs: [5_000, 5_000], minWei: 3n * 10n ** 15n, random: () => 0, gridCapWei: o.gridCap ?? null, netCap: o.netCap ? new SpendCap("net", o.netCap) : null, ...(o.maxFeeWei ? { maxFeeWei: o.maxFeeWei } : {}) });
    registry.lane({ name: BURN_LANE, loopMs: 1_000 }).register(burn!);
  } else {
    const { prove, fetch } = proverChores({ deployment: D, markets: () => markets, chain: () => chain, keeper: KEEPER, role: "primary", standbyMs: [0, 0], order: "exposure", loopMs: 1_000, random: () => 0, netCapWei: o.netCap ?? null });
    registry.lane({ name: PROVER_LANE, loopMs: 1_000 }).lane({ name: PROVE_FETCH_LANE, loopMs: 1_000 }).register(prove, fetch);
  }
  const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv: new Kv(db), log, alerts: a, dryRun: false, loopMs: 60_000, signer: v4Signer(chain), now: () => chain.ts * 1000 + 300 });
  const second = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      chain.tick();
      if (o.burn) await keeper.runLane(BURN_LANE);
      else {
        await keeper.runLane(PROVE_FETCH_LANE);
        await keeper.runLane(PROVER_LANE);
      }
    }
    await Bun.sleep(0); // let the receipts' cost reads settle
  };
  return { chain, db, alerts, markets, second, now: () => chain.ts * 1000 + 300 };
}

describe("the prover's spend guard", () => {
  test("the ceiling: PROVER_MAX_FEE_GWEI is 1 gwei by default (Elysium's base fee floor is 0.5), where a solitary post (444,883 gas) costs at most about 4.4e14 wei", () => {
    const c = loadConfig({});
    expect(c.prover.maxFeeWei).toBe(1_000_000_000n);
    expect(POST_GAS * c.prover.maxFeeWei).toBe(444_883_000_000_000n);
    // it pays for itself up to about 0.36 gwei
    expect(160_000_000_000_000n / POST_GAS / 10n ** 6n).toBe(359n); // 359 Mwei: 0.36 gwei
    // HYPE amounts (docs/params-elysium.md, "Keeper settings"): the net cap above the grid cap, which shares it
    expect([c.prover.netCapWei, c.prover.gridCapWei]).toEqual([5n * 10n ** 17n, 5n * 10n ** 16n]);
    const set = loadConfig({ PROVER_NET_SPEND_CAP_ETH: "0.05", BURN_GRID_SPEND_CAP_ETH: "0.001" });
    expect([set.prover.netCapWei, set.prover.gridCapWei]).toEqual([5n * 10n ** 16n, 10n ** 15n]);
    // the burn's grid posts count against both caps: the grid's own (the table's) binds, never a net cap below it
    expect(c.warnings.some((w) => w.startsWith("PROVER_NET_SPEND_CAP_ETH"))).toBe(false);
    const below = loadConfig({ PROVER_NET_SPEND_CAP_ETH: "0.02", BURN_ENABLED: "1" });
    expect(below.warnings).toContainEqual(expect.stringContaining("PROVER_NET_SPEND_CAP_ETH: below BURN_GRID_SPEND_CAP_ETH, so the net cap the burn's grid posts share binds first"));
    expect(loadConfig({ PROVER_NET_SPEND_CAP_ETH: "0.02", BURN_ENABLED: "0" }).warnings.some((w) => w.startsWith("PROVER_NET_SPEND_CAP_ETH"))).toBe(false);
  });

  test("net spend: each post's receipt cost counts, the proof fees credited to the keeper offset it, over a rolling hour", async () => {
    const b = box({ netCap: E });
    const m = b.chain.market();
    b.markets.push(m);
    await b.second();
    b.chain.commit(m);
    await b.second(3);
    const posted = spendWindow(b.db, b.now());
    expect(posted.gas).toBe(POST_GAS * b.chain.price);
    // the fee its reading earned, credited at apply (ProofFeesPaid with the keeper as poster), read by prover-fees
    let head = 1_000;
    const fee: RpcLog = { address: m, topics: [PROOF_FEES_PAID_TOPIC, `0x${"0".repeat(63)}1`, `0x${KEEPER.slice(2).padStart(64, "0")}`], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 120_000_000_000_000n]) as Hex, blockNumber: "0x3e8", blockHash: "0x00", logIndex: "0x0", transactionHash: "0x0a", transactionIndex: "0x0" };
    const filters: unknown[] = [];
    const rpc = meta({ ...noRpc, call: async () => `0x${head.toString(16)}`, getLogs: async (f: unknown) => (filters.push(f), [fee]) }) as unknown as BoundRpc;
    const chore = proverFeesChore({ keeper: KEEPER, markets: () => [m] });
    const ctx = { db: b.db, kv: new Kv(b.db), rpc, bulkRpc: rpc, signal: new AbortController().signal, now: b.now } as unknown as ChoreContext;
    await chore.run(ctx); // the first run sets its cursor at the head
    head = 1_100;
    await chore.run(ctx);
    expect((filters[0] as { topics: unknown[] }).topics).toEqual([PROOF_FEES_PAID_TOPIC, null, `0x${KEEPER.slice(2).toLowerCase().padStart(64, "0")}`]);
    const w = spendWindow(b.db, b.now());
    expect(w.fees).toBe(120_000_000_000_000n);
    expect(w.net).toBe(POST_GAS * b.chain.price - 120_000_000_000_000n);
    // an hour later it has rolled out
    expect(spendWindow(b.db, b.now() + 3_600_001).net).toBe(0n);
  });

  test("capped: one page; every price tickets wait on still goes out, uncovered ones and due freezes alike, and still counts; ops are told under the cap", async () => {
    const b = box({ netCap: 10n ** 16n });
    const m = b.chain.market();
    const f = b.chain.market();
    b.markets.push(m, f);
    await b.second();
    recordSpend(b.db, "post", 2n * 10n ** 16n, b.now(), "earlier"); // the hour's net is past the cap
    b.chain.price = 10n ** 9n; // 1 gwei: a 200k-gas post costs 2e14, more than one ticket's 1.2e14 fee
    const t1 = b.chain.commit(m);
    await b.second(3);
    expect(b.alerts.filter((a) => a.level === "error" && a.text.includes("the prover's gas spend hit its hourly cap"))).toHaveLength(1);
    // never held: a committer can never count on a price going unproven
    expect(b.chain.posts.map((p) => p.tau)).toContain(t1.commitTime + 1);
    const gasBefore = spendWindow(b.db, b.now()).gas;
    expect(gasBefore > 2n * 10n ** 16n).toBe(true); // its gas counts in the net
    // a due freeze's target goes out whatever its fee
    b.chain.price = 10n ** 10n;
    const due = b.chain.ts;
    const t3 = b.chain.commit(f, { commitTime: due });
    b.chain.setState(f, { freezeDue: true, lastLossAt: due });
    await b.second(3);
    expect(b.chain.posts.map((p) => p.tau)).toContain(t3.commitTime + 1);
    expect(b.alerts.filter((a) => a.level === "error" && a.text.includes("the prover's gas spend hit its hourly cap"))).toHaveLength(1);
    // an hour on, the window is under the cap, and ops are told
    b.chain.tick(3_600);
    b.chain.price = 10n ** 9n;
    const t4 = b.chain.commit(m);
    await b.second(3);
    expect(b.chain.posts.map((p) => p.tau)).toContain(t4.commitTime + 1);
    expect(b.alerts.some((a) => a.level === "info" && a.text.startsWith("Resolved: the prover's gas spend is back under its cap"))).toBe(true);
  });

  test("every post's gas counts: a reverted one's, and a late receipt's at its gas limit × fee cap until the receipt corrects it; a fee is counted once", async () => {
    const b = box({ netCap: E });
    const m = b.chain.market();
    b.markets.push(m);
    await b.second();
    // a post that reverts on chain still paid its gas
    b.chain.failPosts.add(b.chain.markets.get(m)!.cfg.oracle.toLowerCase());
    b.chain.commit(m);
    await b.second(3);
    const reverted = spendWindow(b.db, b.now()).gas;
    expect(reverted).toBeGreaterThanOrEqual(POST_GAS * b.chain.price);
    b.chain.failPosts.clear();
    // the next post's receipt is late: counted at its limit × the 0.5 gwei ceiling, provisionally
    const before = spendWindow(b.db, b.now()).gas;
    for (let i = 1; i <= 40; i++) b.chain.noReceipt.add(`0x${i.toString(16).padStart(64, "0")}`);
    const m2 = b.chain.market();
    b.markets.push(m2);
    await b.second();
    b.chain.commit(m2);
    await b.second(3);
    const late = b.db.query<{ wei: string; ref: string }, []>("SELECT wei, ref FROM prover_spend WHERE provisional = 1").all();
    expect(late.length).toBeGreaterThan(0);
    expect(BigInt(late[0]!.wei)).toBe(250_000n * 500_000_000n); // 200k estimate + 25% at 0.5 gwei
    // the receipt shows: prover-fees corrects it to the real cost
    b.chain.noReceipt.clear();
    const head = 1_000;
    const rpc = meta({
      ...noRpc,
      call: async (method: string, params: unknown[]) => (method === "eth_blockNumber" ? `0x${head.toString(16)}` : { gasUsed: `0x${POST_GAS.toString(16)}`, effectiveGasPrice: `0x${b.chain.price.toString(16)}`, ref: params[0] }),
      getLogs: async () => [],
    }) as unknown as BoundRpc;
    const chore = proverFeesChore({ keeper: KEEPER, markets: () => [m] });
    const kv = new Kv(b.db);
    const ctx = { db: b.db, kv, rpc, bulkRpc: rpc, signal: new AbortController().signal, now: b.now } as unknown as ChoreContext;
    await chore.run(ctx);
    expect(b.db.query("SELECT COUNT(*) AS n FROM prover_spend WHERE provisional = 1").get()).toEqual({ n: 0 });
    expect(spendWindow(b.db, b.now()).gas - before).toBe(POST_GAS * b.chain.price * BigInt(late.length));
    // a fee log recorded, then recorded again (prover-fees died before saving its cursor): counted once
    const fee: RpcLog = { address: m, topics: [PROOF_FEES_PAID_TOPIC, `0x${"0".repeat(63)}1`, `0x${KEEPER.slice(2).padStart(64, "0")}`], data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [1n, 10n ** 14n]) as Hex, blockNumber: "0x3e9", blockHash: "0x00", logIndex: "0x2", transactionHash: "0x0b", transactionIndex: "0x0" };
    const rpc2 = meta({ ...rpc, call: async () => "0x7d0", getLogs: async () => [fee] }) as unknown as BoundRpc;
    const ctx2 = { ...ctx, rpc: rpc2, bulkRpc: rpc2 } as unknown as ChoreContext;
    await chore.run(ctx2);
    kv.setJson("prover.fees.cursor", { cursor: 900 }); // as if the cursor had not been saved
    await chore.run(ctx2);
    expect(spendWindow(b.db, b.now()).fees).toBe(10n ** 14n);
  });

  test("the burn grid's own budget, net of its grid fees: past it, one Watch and no grid posts (the burns wait) until the hour drops under it", async () => {
    const b = box({ burn: true, gridCap: 10n ** 15n });
    recordSpend(b.db, "grid", 2n * 10n ** 15n, b.now(), "earlier");
    await b.second(14);
    expect(b.chain.posts).toHaveLength(0);
    expect(b.alerts.filter((a) => a.level === "warn" && a.text.includes("BURN_GRID_SPEND_CAP_ETH") && a.text.includes("No ticket is affected"))).toHaveLength(1);
    // the next window, an hour later: posted again
    b.chain.tick(3_600 - 14);
    await b.second(14);
    expect(b.chain.posts.length).toBeGreaterThan(0);
    // the same gas with grid fees credited against it is under the budget: the grid's net is what counts
    const c = box({ burn: true, gridCap: 10n ** 15n });
    recordSpend(c.db, "grid", 2n * 10n ** 15n, c.now(), "earlier");
    recordSpend(c.db, "gridfee", 15n * 10n ** 14n, c.now(), "credit");
    expect(spendWindow(c.db, c.now())).toMatchObject({ grid: 2n * 10n ** 15n, gridFees: 15n * 10n ** 14n, gridNet: 5n * 10n ** 14n });
    await c.second(14);
    expect(c.chain.posts).toHaveLength(1);
  });

  test("grid posts are under the net-spend cap: their gas in the net, and while it holds a grid second goes out only if its grid fee covers its cost", async () => {
    // a 2 gwei ceiling, so the burn can land at 1 gwei and its grid seconds are weighed
    const b = box({ burn: true, netCap: 10n ** 16n, maxFeeWei: 2n * 10n ** 9n });
    recordSpend(b.db, "post", 2n * 10n ** 16n, b.now(), "earlier"); // the hour's net is past the cap
    b.chain.price = 10n ** 9n; // 1 gwei: a 200k-gas grid post costs 2e14, more than the 1.6e14 grid fee
    await b.second(14);
    expect(b.chain.posts).toHaveLength(0);
    expect(b.alerts.filter((a) => a.level === "error" && a.text.includes("the prover's gas spend hit its hourly cap"))).toHaveLength(1);
    expect(String(b.db.query<{ error: string }, []>("SELECT error FROM proof_target WHERE kind = 'grid'").get()!.error)).toContain("do not cover its cost");
    // the next window at 0.5 gwei (1e14 < 1.6e14): posted, and its gas counts toward the net
    b.chain.tick(600 - 14);
    b.chain.price = 5n * 10n ** 8n;
    const before = spendWindow(b.db, b.now());
    await b.second(14);
    expect(b.chain.posts).toHaveLength(1);
    const after = spendWindow(b.db, b.now());
    expect(after.grid - before.grid).toBe(POST_GAS * b.chain.price);
    expect(after.gas - before.gas).toBe(POST_GAS * b.chain.price);
  });

  test("grid fees are income at credit time: GridFeeCredited with the keeper as poster, read from the BurnVault by prover-fees, offsets the net and the grid's net; Claimed is kept, not counted", async () => {
    const b = box({ burn: true, gridCap: E });
    const rpc = b.chain.rpc();
    const kv = new Kv(b.db);
    const chore = proverFeesChore({ keeper: KEEPER, markets: () => [], burnVault: VAULT });
    const ctx = { db: b.db, kv, rpc, bulkRpc: rpc, signal: new AbortController().signal, now: b.now } as unknown as ChoreContext;
    await chore.run(ctx); // the cursor at the head
    // four windows of grid posts, then the burn that uses them credits the keeper four fees
    for (let w = 0; w < 4; w++) {
      await b.second(12);
      b.chain.tick(600 - 12);
    }
    expect(b.chain.burns).toHaveLength(1);
    // the four grid posts and the burn that used them: the burn's gas is the grid's too
    const grid = spendWindow(b.db, b.now()).grid;
    expect(grid).toBe(5n * POST_GAS * b.chain.price);
    b.chain.tick(30); // 20 blocks of safety margin
    await chore.run(ctx);
    const fee = b.chain.vaultState.gridFee;
    const w = spendWindow(b.db, b.now());
    expect(w.gridFees).toBe(4n * fee);
    expect(w.fees).toBe(4n * fee);
    expect(w.gridNet).toBe(grid - 4n * fee);
    expect(w.net).toBe(w.gas - 4n * fee);
    expect(b.chain.logs.filter((l) => l.topics[0] === GRID_FEE_CREDITED_TOPIC)).toHaveLength(4);
    // the keeper claims: the credits were the income, the claim adds none, and is kept with them
    b.chain.apply({ label: "claim", to: VAULT, data: encodeFunctionData({ abi: burnVaultAbi, functionName: "claim", args: [KEEPER] }), value: 0n, gas: 50_000n }, "0x0c", KEEPER);
    b.chain.tick(30);
    await chore.run(ctx);
    expect(spendWindow(b.db, b.now()).fees).toBe(4n * fee);
    expect(kv.getJson<GridFeeTotals>("burn.gridfees")).toEqual({ credited: (4n * fee).toString(), claimed: (4n * fee).toString(), credits: 4, claims: 1 });
  });
});
