// The last-chance lift (src/keeper/lift.ts) on the fake chain: while the base fee is above the prove lane's 0.5 gwei
// ceiling a post waits; at tau + 60 s, or at once for a due freeze, it goes out at 2× the base fee. A price tickets wait
// on has no gwei ceiling and no cap (it must land); a grid second is never lifted. Ops are paged once. Then the parts:
// the loop's lift ceiling, the signer's pricing of a lifted send, and the configuration.

import { afterEach, describe, expect, test } from "bun:test";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { Alerts } from "../src/alerts/alerts";
import { loadConfig } from "../src/config";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { BURN_LANE, burnChores } from "../src/keeper/burn";
import { FeeLift, LIFT_AFTER_S } from "../src/keeper/lift";
import { ChoreRegistry, KeeperLoop, priced } from "../src/keeper/loop";
import { PROVE_FETCH_LANE, PROVER_LANE, proverChores } from "../src/keeper/prover";
import { recordSpend, SpendCap, spendWindow } from "../src/keeper/spend";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { addr, FakeV4Chain, KEEPER, ROOTS, VAULT, v4Signer } from "./v4-fake-chain";

const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const, stateRoots: ROOTS };
const noRpc = { priority: "keeper", call: () => Promise.reject(new Error("no")), callWithMeta: () => Promise.reject(new Error("no")), getLogs: () => Promise.reject(new Error("no")) } as BoundRpc;
const GWEI = 10n ** 9n;
const CEILING = 5n * 10n ** 8n; // PROVER_MAX_FEE_GWEI's 0.5
const LIFT_MAX = 3n * GWEI; // PROVER_LIFT_MAX_GWEI's 3
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function box(o: { netCap?: bigint; burn?: boolean; slowReceipts?: boolean; role?: "primary" | "standby" } = {}) {
  const chain = new FakeV4Chain();
  if (o.burn) chain.ts = Math.ceil(chain.ts / 600) * 600 + 590;
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  cleanups.push(() => db.close());
  const alerts: { level: string; text: string }[] = [];
  const log = createLogger({ sink: () => undefined, journald: false });
  const a = new Alerts({ log, telegram: null, label: "t", dedupeMs: 0, tap: (x) => void alerts.push(x) });
  const markets: `0x${string}`[] = [];
  const lift = new FeeLift({ ceilingWei: CEILING, multipleBps: 20_000, maxWei: LIFT_MAX });
  const netCap = o.netCap ? new SpendCap("net", o.netCap) : null;
  const registry = new ChoreRegistry();
  const lane = { maxFeeWei: CEILING, liftMaxFeeWei: LIFT_MAX };
  if (o.burn) {
    chain.vaultOracle = addr("0c");
    chain.vaultState = { ...chain.vaultState, token: addr("70"), priceSource: addr("71"), burner: addr("72"), maxSpend: 6n * 10n ** 15n, previewSpend: 5n * 10n ** 15n, balance: 10n ** 17n };
    const [burn] = burnChores({ deployment: D, burnVault: VAULT, chain: () => chain, keeper: KEEPER, role: "primary", standbyMs: [5_000, 5_000], minWei: 3n * 10n ** 15n, random: () => 0, netCap, maxFeeWei: CEILING, lift });
    registry.lane({ name: BURN_LANE, loopMs: 1_000, ...lane }).register(burn!);
  } else {
    const { prove, fetch } = proverChores({ deployment: D, markets: () => markets, chain: () => chain, keeper: KEEPER, role: o.role ?? "primary", standbyMs: o.role === "standby" ? [5_000, 5_000] : [0, 0], order: "exposure", loopMs: 1_000, random: () => 0, netCap, maxFeeWei: CEILING, lift });
    registry.lane({ name: PROVER_LANE, loopMs: 1_000, ...lane }).lane({ name: PROVE_FETCH_LANE, loopMs: 1_000 }).register(prove, fetch);
  }
  const signer = v4Signer(chain);
  // receipts that never come (until the test is over): a lifted send's cost is not counted yet
  const pending: (() => void)[] = [];
  if (o.slowReceipts) {
    const submit = signer.submit!.bind(signer);
    signer.submit = async (tx, signal) => {
      const b = await submit(tx, signal);
      return { hash: b.hash, mined: new Promise((resolve) => pending.push(() => resolve(b.hash))) };
    };
    // before the database closes: the receipts come in and their costs are counted
    cleanups.unshift(async () => {
      pending.forEach((p) => p());
      await Bun.sleep(10);
    });
  }
  const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv: new Kv(db), log, alerts: a, dryRun: false, loopMs: 60_000, signer, now: () => chain.ts * 1000 + 300 });
  const second = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      chain.tick();
      if (o.burn) await keeper.runLane(BURN_LANE);
      else {
        await keeper.runLane(PROVE_FETCH_LANE);
        await keeper.runLane(PROVER_LANE);
      }
    }
    await Bun.sleep(0);
  };
  return { chain, db, alerts, markets, second, signer, now: () => chain.ts * 1000 + 300 };
}

const posts = (b: ReturnType<typeof box>) => b.signer.sent.filter((t) => t.to.toLowerCase() !== KEEPER.toLowerCase());

describe("the last-chance lift", () => {
  test("base fee above the ceiling: the post waits, then at tau + 60 s goes out at 2× the base fee; one Watch, one Resolved", async () => {
    const b = box();
    const m = b.chain.market();
    b.markets.push(m);
    await b.second();
    b.chain.price = GWEI; // 1 gwei: above the 0.5 gwei ceiling, so a post priced at it would be refused
    const t = b.chain.commit(m);
    const tau = t.commitTime + 1;
    await b.second(LIFT_AFTER_S - 2);
    expect(posts(b)).toHaveLength(0);
    // the lift still lands every post, so it is a Watch, not a page
    expect(b.alerts.filter((a) => a.level === "warn" && a.text.startsWith("Watch: gas is above the prover's usual ceiling: posts wait for their last chance"))).toHaveLength(1);
    expect(b.alerts.filter((a) => a.level === "error")).toHaveLength(0);
    while (b.chain.ts < tau + LIFT_AFTER_S + 1) await b.second();
    const sent = posts(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ maxFee: 2n * GWEI, lift: true });
    expect(b.chain.posts.map((p) => p.tau)).toEqual([tau]);
    // still one page; the base fee falling back is told once
    b.chain.price = 10n ** 8n;
    b.chain.commit(m);
    await b.second(3);
    expect(b.alerts.filter((a) => a.text.includes("above the prover's usual ceiling"))).toHaveLength(1);
    expect(b.alerts.some((a) => a.level === "info" && a.text.startsWith("Resolved: gas is back under the prover's ceiling (0.1 gwei)\nPosts go out at once again."))).toBe(true);
    // the second ticket went at once, priced normally (no lift)
    expect(posts(b).at(-1)).toMatchObject({ maxFee: CEILING });
    expect(posts(b).at(-1)!.lift).toBeUndefined();
  });

  test("a due freeze is lifted at once, with no gwei ceiling however high the base fee", async () => {
    const b = box();
    const m = b.chain.market();
    b.markets.push(m);
    await b.second();
    b.chain.price = 2n * GWEI; // 2× is 4 gwei: above PROVER_LIFT_MAX_GWEI, which binds only grid posts
    const t = b.chain.commit(m);
    b.chain.setState(m, { freezeDue: true, lastLossAt: t.commitTime });
    await b.second(3);
    const sent = posts(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ maxFee: 4n * GWEI, lift: true });
    expect(b.chain.posts[0]!.at).toBeLessThan(t.commitTime + 1 + LIFT_AFTER_S);
    expect(String(b.db.query<{ freeze_due: number }, [number]>("SELECT freeze_due FROM proof_target WHERE tau = ?").get(t.commitTime + 1)!.freeze_due)).toBe("1");
  });

  test("the net-spend cap never holds a price tickets wait on: lifted at tau + 60, and at once for a due freeze, and counted", async () => {
    const cap = 10n ** 16n;
    const b = box({ netCap: cap });
    const m = b.chain.market();
    const f = b.chain.market();
    b.markets.push(m, f);
    await b.second();
    // the hour's net is 0.0001 ETH under the cap: a lifted post (250k gas × 2 gwei = 0.0005 ETH at worst) passes it
    recordSpend(b.db, "post", cap - 10n ** 14n, b.now(), "earlier");
    b.chain.price = GWEI;
    const t = b.chain.commit(m);
    await b.second(); // a second apart: two posts, not one
    const tf = b.chain.commit(f);
    b.chain.setState(f, { freezeDue: true, lastLossAt: tf.commitTime });
    while (b.chain.ts < t.commitTime + 1 + LIFT_AFTER_S + 3) await b.second();
    expect(b.chain.posts.map((p) => p.tau).sort()).toEqual([t.commitTime + 1, tf.commitTime + 1].sort());
    expect(posts(b).every((p) => p.lift === true && p.maxFee === 2n * GWEI)).toBe(true);
    // the due freeze went first, before its last chance; the other waited for tau + 60
    const at = (tau: number) => b.chain.posts.find((p) => p.tau === tau)!.at;
    expect(at(tf.commitTime + 1)).toBeLessThan(tf.commitTime + 1 + LIFT_AFTER_S);
    expect(at(t.commitTime + 1)).toBeGreaterThanOrEqual(t.commitTime + 1 + LIFT_AFTER_S);
    expect(spendWindow(b.db, b.now()).net > cap - 10n ** 14n).toBe(true);
  });

  test("lifted sends still waiting for their receipt never hold the next price", async () => {
    const cap = 10n ** 16n;
    const b = box({ netCap: cap, slowReceipts: true });
    const m = b.chain.market();
    const f = b.chain.market();
    b.markets.push(m, f);
    await b.second();
    // room for one lifted post at its worst (250k gas × 2 gwei = 5e14), not two: both go anyway
    recordSpend(b.db, "post", cap - 7n * 10n ** 14n, b.now(), "earlier");
    b.chain.price = GWEI;
    const t1 = b.chain.commit(m);
    await b.second();
    const t2 = b.chain.commit(f);
    while (b.chain.ts < t2.commitTime + 1 + LIFT_AFTER_S + 2) await b.second();
    expect(posts(b)).toHaveLength(2);
    expect(b.chain.posts.map((p) => p.tau)).toEqual([t1.commitTime + 1, t2.commitTime + 1]);
  });

  test("a burn grid second is never lifted: the burn itself is not, so above the ceiling the lane posts none (its fee would never be paid)", async () => {
    const b = box({ burn: true });
    b.chain.price = GWEI;
    const j = Math.floor((b.chain.ts + 10) / 600);
    const grid = j * 600 - 1;
    while (b.chain.ts < grid + LIFT_AFTER_S + 5) await b.second();
    expect(posts(b)).toHaveLength(0);
  });

  test("the standby lifts at its own last chance, its standby delay after the keeper box's, and never a post the keeper box landed", async () => {
    // the standby's delay: 5 s (its targets' actAt is tau + 5 s)
    const b = box({ role: "standby" });
    const m = b.chain.market();
    const f = b.chain.market();
    b.markets.push(m, f);
    await b.second();
    b.chain.price = GWEI;
    const t = b.chain.commit(m);
    const tf = b.chain.commit(f);
    const tau = t.commitTime + 1;
    // the keeper box's last chance (tau + 60 s) comes and goes: the standby still waits
    while (b.chain.ts < tau + LIFT_AFTER_S + 2) await b.second();
    expect(posts(b)).toHaveLength(0);
    // the keeper box landed one of them at its last chance; the other is still unproven
    b.chain.postBy(b.chain.markets.get(f)!.cfg.oracle, tf.commitTime + 1, addr("ee"));
    while (b.chain.ts < tau + LIFT_AFTER_S + 7) await b.second();
    const sent = posts(b);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ maxFee: 2n * GWEI, lift: true });
    expect(b.chain.posts.map((p) => p.tau)).toEqual([tau]);
    expect(FeeLift.lastChance(100, 164, false, 5)).toBe(false);
    expect(FeeLift.lastChance(100, 165, false, 5)).toBe(true);
  });
});

describe("the lift's parts", () => {
  test("the loop holds a lifted send to the lane's lift ceiling, an ordinary one to its ceiling, and drops a lift the lane lacks", () => {
    const tx = { label: "x", to: KEEPER, data: "0x" as const };
    const lane = { maxFee: CEILING, liftMaxFee: LIFT_MAX };
    expect(priced({ ...tx, maxFee: 2n * GWEI, lift: true }, lane)).toMatchObject({ maxFee: 2n * GWEI, lift: true });
    expect(priced({ ...tx, maxFee: 9n * GWEI, lift: true }, lane)).toMatchObject({ maxFee: LIFT_MAX, lift: true });
    expect(priced({ ...tx, maxFee: 2n * GWEI }, lane).maxFee).toBe(CEILING);
    expect(priced(tx, lane).maxFee).toBe(CEILING);
    const plain = priced({ ...tx, maxFee: 2n * GWEI, lift: true }, { maxFee: CEILING, liftMaxFee: undefined });
    expect(plain.maxFee).toBe(CEILING);
    expect(plain.lift).toBeUndefined();
    // a must-land lift keeps its own fee, with no lift ceiling, on any lane
    expect(priced({ ...tx, maxFee: 9n * GWEI, lift: true, mustLand: true }, lane)).toMatchObject({ maxFee: 9n * GWEI, lift: true });
    expect(priced({ ...tx, maxFee: 9n * GWEI, lift: true, mustLand: true }, { maxFee: CEILING, liftMaxFee: undefined })).toMatchObject({ maxFee: 9n * GWEI, lift: true });
    expect("mustLand" in priced({ ...tx, mustLand: true }, lane)).toBe(false);
    // an unlifted must-land send is still held to the lane's ceiling
    expect(priced({ ...tx, maxFee: 9n * GWEI, mustLand: true }, lane).maxFee).toBe(CEILING);
  });

  test("a must-land post's fee: the lift's multiple of the base fee with no ceiling, twice it when the lift is off", () => {
    expect(new FeeLift({ ceilingWei: CEILING, multipleBps: 20_000, maxWei: LIFT_MAX }).mustFee(5n * GWEI)).toBe(10n * GWEI);
    expect(new FeeLift({ ceilingWei: CEILING, multipleBps: 0, maxWei: 0n }).mustFee(5n * GWEI)).toBe(10n * GWEI);
    expect(new FeeLift({ ceilingWei: CEILING, multipleBps: 20_000, maxWei: LIFT_MAX }).mustFee(10n ** 8n)).toBe(CEILING);
  });

  test("the fee: the multiple of the base fee, at most the lift's ceiling, never below the normal one", () => {
    const l = new FeeLift({ ceilingWei: CEILING, multipleBps: 20_000, maxWei: LIFT_MAX });
    expect(l.fee(GWEI)).toBe(2n * GWEI);
    expect(l.fee(5n * GWEI)).toBe(LIFT_MAX);
    expect(l.fee(10n ** 8n)).toBe(CEILING);
    expect(new FeeLift({ ceilingWei: CEILING, multipleBps: 15_000, maxWei: LIFT_MAX }).fee(GWEI)).toBe(1_500_000_000n);
    expect(new FeeLift({ ceilingWei: CEILING, multipleBps: 0, maxWei: LIFT_MAX }).on).toBe(false);
    expect(FeeLift.lastChance(100, 159, false)).toBe(false);
    expect(FeeLift.lastChance(100, 160, false)).toBe(true);
    expect(FeeLift.lastChance(100, 101, true)).toBe(true);
  });

  test("configuration: PROVER_LIFT_MULTIPLE (2) and PROVER_LIFT_MAX_GWEI (3); 0 turns it off; a ceiling not above the normal one is off with a warning", () => {
    expect(loadConfig({}).prover.lift).toEqual({ multipleBps: 20_000, maxWei: LIFT_MAX });
    expect(loadConfig({ PROVER_LIFT_MULTIPLE: "1.5", PROVER_LIFT_MAX_GWEI: "2.5" }).prover.lift).toEqual({ multipleBps: 15_000, maxWei: 2_500_000_000n });
    expect(loadConfig({ PROVER_LIFT_MULTIPLE: "0" }).prover.lift).toBeNull();
    const inert = loadConfig({ PROVER_LIFT_MAX_GWEI: "0.5" });
    expect(inert.prover.lift).toBeNull();
    expect(inert.warnings).toEqual([expect.stringContaining("PROVER_LIFT_MAX_GWEI")]);
    for (const bad of ["0.5", "11", "abc", "2.555"]) expect(() => loadConfig({ PROVER_LIFT_MULTIPLE: bad })).toThrow(/PROVER_LIFT_MULTIPLE/);
    expect(() => loadConfig({ PROVER_LIFT_MAX_GWEI: "0" })).toThrow(/PROVER_LIFT_MAX_GWEI/);
  });
});
