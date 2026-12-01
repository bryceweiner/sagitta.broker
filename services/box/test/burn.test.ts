// The burn lane (src/keeper/burn.ts) on a fake chain (v4-fake-chain.ts), through the real KeeperLoop: the grid second
// posted as each window opens while a burn is planned (the next spend at least BURN_MIN and five grid fees), naming the
// keeper as poster so the burn credits it the grid fee, a no-op first on a quiet chain, buyAndBurn inside the window
// once its four readings are proven, once per window, a refused burn told in words, and burn-claim collecting the
// keeper's grid fees once they are worth the gas, each box under its own key.

import { afterEach, describe, expect, test } from "bun:test";
import { STAGING_DEPLOYMENT } from "@sagitta/config/deployments/46630";
import { Alerts } from "../src/alerts/alerts";
import type { Address } from "viem";
import { MONTRA } from "@sagitta/config/elysium";
import type { PoolKey } from "@sagitta/config";
import { montraPoolKey, poolId, v4Slots } from "@sagitta/sdk";
import { BURN_FEE_MULTIPLE, BURN_LANE, burnChores, burnPlanned, burnRefusal, burnThreshold, CLAIM_GAS, DEFAULT_MAX_FEE, revertText } from "../src/keeper/burn";
import { spendWindow } from "../src/keeper/spend";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop } from "../src/keeper/loop";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { addr, FakeV4Chain, KEEPER, ROOTS, VAULT, v4Signer } from "./v4-fake-chain";

const D = { ...STAGING_DEPLOYMENT!, multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11" as const, stateRoots: ROOTS };
const noRpc: BoundRpc = { priority: "keeper", call: () => Promise.reject(new Error("no rpc")), callWithMeta: () => Promise.reject(new Error("no rpc")), getLogs: () => Promise.reject(new Error("no rpc")) };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const FEE = 160_000_000_000_000n;
const STANDBY = "0x000000000000000000000000000000000000cafe" as Address;

function setup(o: { role?: "primary" | "standby"; spend?: bigint; gridFee?: bigint; keeper?: Address; claim?: boolean } = {}) {
  const chain = new FakeV4Chain();
  // a window boundary ahead: 600 s windows
  chain.ts = Math.ceil(chain.ts / 600) * 600 + 590;
  const oracle = addr("0c");
  chain.vaultOracle = oracle;
  chain.vaultState = { ...chain.vaultState, token: addr("70"), priceSource: addr("71"), burner: addr("72"), maxSpend: 6n * 10n ** 15n, previewSpend: o.spend ?? 5n * 10n ** 15n, balance: 10n ** 17n, gridFee: o.gridFee ?? FEE };
  const keeperKey = o.keeper ?? KEEPER;
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const alerts: { level: string; text: string }[] = [];
  const log = createLogger({ sink: () => undefined, journald: false });
  const a = new Alerts({ log, telegram: null, label: "test", dedupeMs: 0, tap: (x) => void alerts.push(x) });
  const [burn, , claim] = burnChores({ deployment: D, burnVault: VAULT, chain: () => chain, keeper: keeperKey, role: o.role ?? "primary", standbyMs: [5_000, 5_000], minWei: 3n * 10n ** 15n, random: () => 0 });
  const registry = new ChoreRegistry().lane({ name: BURN_LANE, loopMs: 1_000 }).register(burn!, ...(o.claim ? [claim!] : []));
  const signer = v4Signer(chain, keeperKey);
  const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv, log, alerts: a, dryRun: false, loopMs: 60_000, signer, now: () => chain.ts * 1000 + 200 });
  cleanups.push(() => db.close());
  const step = async (s = 1) => {
    chain.tick(s);
    await keeper.runLane(BURN_LANE);
  };
  return { chain, oracle, alerts, keeper, signer, step, db };
}

describe("the burn lane", () => {
  test("posts each window's grid second as it opens, and burns once the window's four readings are proven", async () => {
    const s = setup();
    const k0 = Math.floor(s.chain.ts / 600) + 1;
    // four windows of grid posts: each grid(k) posted in its window's first seconds
    for (let w = 0; w < 4; w++) {
      for (let i = 0; i < 12; i++) await s.step();
      s.chain.tick(600 - 12);
    }
    const grids = s.chain.posts.map((p) => p.tau);
    expect(grids).toEqual([0, 1, 2, 3].map((i) => (k0 + i) * 600 - 1));
    expect(s.chain.posts.every((p) => p.at - (p.tau + 1) <= 2)).toBe(true);
    // the first three windows had no four readings yet: no burn; the fourth burned inside its first 10 s
    expect(s.chain.burns).toHaveLength(1);
    const at = s.chain.burns[0]!.at;
    expect(at % 600).toBeLessThan(10);
    expect(Math.floor(at / 600)).toBe(k0 + 3);
    expect(s.db.query("SELECT kind, outcome FROM proof_target ORDER BY tau").all()).toEqual(Array(4).fill({ kind: "grid", outcome: "posted" }));
  });

  test("launch day: the vault fills, but until the timelock sets its token, price source and burner nothing runs or alerts", async () => {
    const s = setup({ claim: true });
    const ZERO = "0x0000000000000000000000000000000000000000" as Address;
    // sagitta.json holds the token alone: no price source or burner exists yet, and the vault's token is unset
    s.chain.vaultOracle = null;
    s.chain.vaultState = { ...s.chain.vaultState, token: ZERO, priceSource: ZERO, burner: ZERO, maxSpend: 0n, previewSpend: 0n, balance: 3n * 10n ** 17n };
    const notes: string[] = [];
    const run = async (steps: number) => {
      for (let i = 0; i < steps; i++) {
        s.chain.tick(1);
        const r = await s.keeper.runLane(BURN_LANE);
        for (const c of r?.chores ?? []) {
          expect(c.outcome).toBe("ok");
          if (c.name === "burn" && c.note) notes.push(c.note);
        }
      }
    };
    await run(30);
    // the switch-on's batch executed only in part: the token set, no price source or burner yet
    s.chain.vaultState = { ...s.chain.vaultState, token: addr("70") };
    await run(30);
    expect(s.signer.sent).toHaveLength(0);
    expect(s.chain.posts).toHaveLength(0);
    expect(s.chain.burns).toHaveLength(0);
    expect(s.alerts).toEqual([]);
    expect(notes.length).toBeGreaterThan(0);
    expect(new Set(notes)).toEqual(new Set(["the vault is not switched on (token, price source, burner)"]));
  });

  test("below BURN_MIN nothing is posted or burned", async () => {
    const s = setup({ spend: 10n ** 15n });
    for (let i = 0; i < 30; i++) await s.step();
    expect(s.signer.sent).toHaveLength(0);
  });

  test("a quiet chain: no block of the window yet, so a no-op goes first and the grid second is posted after it", async () => {
    const s = setup();
    s.chain.quiet = true;
    for (let i = 0; i < 16; i++) await s.step();
    expect(s.chain.noops).toBe(1);
    expect(s.chain.posts).toHaveLength(1);
  });

  test("a burn the vault would refuse (Partial) is not sent and warns; a window already burned is left", async () => {
    const s = setup();
    const k = Math.floor(s.chain.ts / 600) + 1;
    for (let i = 0; i < 4; i++) s.chain.postBy(s.oracle, (k - i) * 600 - 1, KEEPER);
    s.chain.reverts = (to) => (to.toLowerCase() === VAULT.toLowerCase() ? "Partial(0, 5000000000000000)" : null);
    for (let i = 0; i < 14; i++) await s.step();
    expect(s.chain.burns).toHaveLength(0);
    expect(s.alerts.some((a) => a.level === "warn" && a.text.includes("it would move the price too far") && a.text.includes("Partial: the spend would move the price past the 15 bp cap"))).toBe(true);
    // another caller burned this window: nothing more
    s.chain.reverts = () => null;
    s.chain.vaultState = { ...s.chain.vaultState, lastBurnAt: k * 600 + 3 };
    s.chain.tick(600 - 14);
    for (let i = 0; i < 5; i++) await s.step();
    expect(s.chain.burns.length).toBeLessThanOrEqual(1);
  });

  test("the standby burns only if the window is still unburned after its delay, and says so", async () => {
    const s = setup({ role: "standby" });
    const k = Math.floor(s.chain.ts / 600) + 1;
    for (let i = 0; i < 4; i++) s.chain.postBy(s.oracle, (k - i) * 600 - 1, "0x00000000000000000000000000000000000000aa");
    for (let i = 0; i < 14; i++) await s.step();
    expect(s.chain.burns).toHaveLength(0); // 4 s into the window: within the standby's 5 s
    for (let i = 0; i < 4; i++) await s.step();
    expect(s.chain.burns).toHaveLength(1);
    expect(s.chain.burns[0]!.at % 600).toBeGreaterThanOrEqual(5);
    expect(s.alerts.some((a) => a.text.startsWith("Watch: the standby burned in the") && a.text.includes("No pot, ticket or user fee changes"))).toBe(true);
  });

  test("the burn credits the keeper the grid fee of each reading it posted (its posts name the keeper), once per reading", async () => {
    const s = setup();
    for (let w = 0; w < 5; w++) {
      for (let i = 0; i < 12; i++) await s.step();
      s.chain.tick(600 - 12);
    }
    // the first burn paid the four readings it used; the next one only its window's new reading
    expect(s.chain.burns).toHaveLength(2);
    expect(s.chain.credits.map((c) => c.poster)).toEqual(Array(5).fill(KEEPER.toLowerCase()));
    expect(new Set(s.chain.credits.map((c) => c.tau)).size).toBe(5);
    expect(s.chain.owedBy.get(KEEPER.toLowerCase())).toBe(5n * FEE);
    expect(s.chain.vaultState.totalOwed).toBe(5n * FEE);
  });

  test("a burn is planned only at max(BURN_MIN, five grid fees): five cover a first burn's four credits, which leave the free balance first", async () => {
    const v = { gridFee: FEE, nextBurnWindow: 0 };
    expect(burnThreshold(v, 3n * 10n ** 15n)).toBe(3n * 10n ** 15n);
    expect(burnThreshold({ gridFee: 10n ** 15n }, 3n * 10n ** 15n)).toBe(BURN_FEE_MULTIPLE * 10n ** 15n);
    // at the threshold, the worst case still spends at least what it credits: 5g less 5% of 4g is 4.8g
    const g = 10n ** 15n;
    expect(BURN_FEE_MULTIPLE * g - (4n * g * 5n) / 100n >= 4n * g).toBe(true);
    expect(4n * g - (4n * g * 5n) / 100n >= 4n * g).toBe(false);
    // a cooldown past the last of grid(j)'s four windows plans nothing
    expect(burnPlanned({ ...v, previewSpend: 5n * 10n ** 15n }, 3n * 10n ** 15n, 100)).toBe(true);
    expect(burnPlanned({ ...v, previewSpend: 5n * 10n ** 15n, nextBurnWindow: 103 * 600 + 10 }, 3n * 10n ** 15n, 100)).toBe(false);
    // a next spend above BURN_MIN but under five grid fees (a 0.001 ETH fee): no grid post, no burn
    const s = setup({ spend: 4n * 10n ** 15n, gridFee: 10n ** 15n });
    for (let i = 0; i < 30; i++) await s.step();
    expect(s.signer.sent).toHaveLength(0);
  });

  test("Montra's hook refuses a buy past the cap whole (PartialFillRejected inside WrappedError, in the error's data): read as Partial, not sent, warned", async () => {
    // WrappedError(hook, afterSwap, PartialFillRejected(), "") as Nitro returns it: "execution reverted" and the data
    const wrapped = `0x90bfb865${MONTRA.hook.slice(2).toLowerCase().padStart(64, "0")}b47b2fb1${"0".repeat(56)}${(0x80).toString(16).padStart(64, "0")}${(0xc0).toString(16).padStart(64, "0")}${"4".padStart(64, "0")}a1b44d46${"0".repeat(56)}${"0".repeat(64)}`;
    const thrown = Object.assign(new Error("execution reverted"), { code: 3, data: wrapped });
    expect(revertText(thrown)).toContain("a1b44d46");
    expect(burnRefusal(revertText(thrown)).kind).toBe("partial");
    expect(burnRefusal(revertText(Object.assign(new Error("execution reverted"), { data: { data: wrapped } }))).kind).toBe("partial");
    expect(burnRefusal(revertText(new Error("execution reverted"))).kind).toBe("other");
    const s = setup();
    const k = Math.floor(s.chain.ts / 600) + 1;
    for (let i = 0; i < 4; i++) s.chain.postBy(s.oracle, (k - i) * 600 - 1, KEEPER);
    s.chain.estimateThrows = (to) => (to.toLowerCase() === VAULT.toLowerCase() ? thrown : null);
    for (let i = 0; i < 14; i++) await s.step();
    expect(s.chain.burns).toHaveLength(0);
    expect(s.alerts.some((a) => a.level === "warn" && a.text.includes("it would move the price too far"))).toBe(true);
  });

  test("NothingToSpend (the free balance can't cover the readings' fees): the estimate refuses, nothing is sent, nothing pages", async () => {
    expect(burnRefusal("execution reverted: NothingToSpend()").kind).toBe("small");
    expect(burnRefusal("NothingToSpend()").text).toContain("free balance");
    const s = setup();
    const k = Math.floor(s.chain.ts / 600) + 1;
    for (let i = 0; i < 4; i++) s.chain.postBy(s.oracle, (k - i) * 600 - 1, KEEPER);
    s.chain.reverts = (to) => (to.toLowerCase() === VAULT.toLowerCase() ? "NothingToSpend()" : null);
    for (let i = 0; i < 14; i++) await s.step();
    expect(s.chain.burns).toHaveLength(0);
    expect(s.chain.credits).toHaveLength(0);
    expect(s.alerts.filter((a) => a.level !== "info")).toEqual([]);
  });

  test("while the base fee is above the burn's ceiling no burn can land: no grid second is posted, no burn tried; both resume once it falls", async () => {
    // Elysium's ceiling: 1 gwei, twice its 0.5 gwei base-fee floor (Robinhood Chain's 0.5 gwei would never clear it)
    expect(DEFAULT_MAX_FEE).toBe(10n ** 9n);
    const s = setup();
    s.chain.price = 2n * 10n ** 9n; // 2 gwei, above the burn's 1 gwei ceiling: a burn priced at it would be refused
    for (let i = 0; i < 30; i++) await s.step();
    expect(s.chain.posts).toHaveLength(0);
    expect(s.signer.sent).toHaveLength(0);
    // with the window's four readings proven by others, still no burn
    s.chain.tick(600 - 30);
    const k = Math.floor(s.chain.ts / 600) + 1;
    for (let i = 0; i < 4; i++) s.chain.postBy(s.oracle, (k - i) * 600 - 1, KEEPER);
    for (let i = 0; i < 14; i++) await s.step();
    expect(s.chain.burns).toHaveLength(0);
    expect(s.signer.sent).toHaveLength(0);
    // back under the ceiling: the next window's grid second is posted, and its burn goes
    s.chain.price = 10n ** 8n;
    s.chain.tick(600 - 14);
    for (let i = 0; i < 14; i++) await s.step();
    expect(s.chain.posts).toHaveLength(1);
    expect(s.chain.burns).toHaveLength(1);
  });

  test("each burn's gas, from its receipt, counts toward the grid's budget and the net, as its grid posts do", async () => {
    const s = setup();
    const k = Math.floor(s.chain.ts / 600) + 1;
    for (let i = 0; i < 4; i++) s.chain.postBy(s.oracle, (k - i) * 600 - 1, KEEPER);
    for (let i = 0; i < 14; i++) await s.step();
    await Bun.sleep(0);
    expect(s.chain.burns).toHaveLength(1);
    const w = spendWindow(s.db, s.chain.ts * 1000 + 200);
    expect(w.grid).toBe(s.chain.postGasUsed * s.chain.price);
    expect(w.gas).toBe(w.grid);
  });

  test("a claim is weighed as a transaction: BurnVault.claim's ~36k gas plus the 21,000 every transaction pays", () => {
    expect(CLAIM_GAS).toBe(57_000n);
  });

  test("burn-claim: owed(keeper) claimed to the keeper once worth the gas, away from the windows; nothing while it is too small", async () => {
    const s = setup({ claim: true });
    s.chain.tick(200); // well inside a window's quiet part
    s.chain.owedBy.set(KEEPER.toLowerCase(), 10n ** 12n); // 0.000001 ETH: under 20 × a ~57k-gas claim at 0.1 gwei
    s.chain.vaultState = { ...s.chain.vaultState, totalOwed: 10n ** 12n };
    await s.keeper.runLane(BURN_LANE);
    expect(s.chain.claims).toHaveLength(0);
    s.chain.tick(601);
    s.chain.owedBy.set(KEEPER.toLowerCase(), 4n * FEE);
    s.chain.vaultState = { ...s.chain.vaultState, totalOwed: 4n * FEE };
    await s.keeper.runLane(BURN_LANE);
    expect(s.chain.claims).toEqual([{ account: KEEPER.toLowerCase() as Address, to: KEEPER.toLowerCase() as Address, amount: 4n * FEE, at: s.chain.ts }]);
    expect(s.chain.vaultState.totalOwed).toBe(0n);
    // near a window it waits
    const t = setup({ claim: true });
    t.chain.owedBy.set(KEEPER.toLowerCase(), 4n * FEE);
    await t.step(15); // 5 s into a window
    expect(t.chain.claims).toHaveLength(0);
  });

  test("each box posts and claims under its own key: the standby's grid posts name it, and it claims only what it is owed", async () => {
    const s = setup({ role: "standby", keeper: STANDBY, claim: true });
    s.chain.owedBy.set(KEEPER.toLowerCase(), 4n * FEE); // the keeper box's credits: not the standby's to claim
    // the standby posts each grid second 5 s into its window (nobody else did), and burns after its delay
    for (let w = 0; w < 4; w++) {
      for (let i = 0; i < 20; i++) await s.step();
      s.chain.tick(600 - 20);
    }
    expect(s.chain.posts.length).toBe(4);
    expect(s.chain.credits.map((c) => c.poster)).toEqual(Array(4).fill(STANDBY.toLowerCase()));
    s.chain.tick(200);
    await s.keeper.runLane(BURN_LANE);
    expect(s.chain.claims).toEqual([{ account: STANDBY.toLowerCase() as Address, to: STANDBY.toLowerCase() as Address, amount: 4n * FEE, at: s.chain.ts }]);
    expect(s.chain.owedBy.get(KEEPER.toLowerCase())).toBe(4n * FEE);
  });
});

// ───────────────────────────── burn-depth on Elysium's house pool, a Montra launch ─────────────────────────────

/** A live Montra pool's seed, price and fee (read on 2026-11-28; about 266 HYPE of seed depth). */
const SEED = 205_600_513_195_795_932_137_885n;
const SP = 61_132_685_920_504_555_938_195_177_624_045n;
const PM = "0x00000000000000000000000000000000000000a1" as Address;
const word = (x: bigint) => `0x${x.toString(16).padStart(64, "0")}`;

/** The fake chain with the house pool on Montra: the oracle's key, Montra's hook views and the PoolManager's slots. */
class MontraChain extends FakeV4Chain {
  readonly token = addr("70");
  knownKey: PoolKey | null = null;
  feePips = 30_000n;
  skim = 300n;
  poolTick = 132_976;
  /** The live sqrtP, which the oracle's newest reading and freshSqrtP also give (the depth is valued at it). */
  sqrtP = SP;
  /** The pool's active liquidity: the seed and another position here; 0 at a new pool's opening tick. */
  active = SEED + 10n ** 21n;
  override async poolKey(): Promise<PoolKey> {
    return montraPoolKey(this.token);
  }
  override async readContract<T>(address?: Address, _abi?: readonly unknown[], functionName?: string, args: readonly unknown[] = []): Promise<T> {
    const key = montraPoolKey(this.token);
    const slots = v4Slots(poolId(key));
    const r: unknown = (() => {
      switch (functionName) {
        case "poolKey":
          if (address?.toLowerCase() !== MONTRA.hook.toLowerCase()) throw new Error("not Montra's hook");
          return this.knownKey ?? key;
        case "poolManager":
          return PM;
        case "extsload":
          return args[0] === slots.slot0 ? word(this.sqrtP | (BigInt.asUintN(24, BigInt(this.poolTick)) << 160n)) : args[0] === slots.liquidity ? word(this.active) : word(0n);
        case "newest":
          return [true, 1, 0, this.sqrtP] as const;
        case "freshSqrtP":
          return this.sqrtP;
        case "currentBuyFeeRate":
          return this.feePips;
        case "skimBps":
          return this.skim;
        case "poolConfig":
          return { exists: true, quoteIsCurrency0: true, totalFeePips: 30_000, earlyBuyFeeUntil: 0, seedTickLower: -887_200, seedTickUpper: 169_800, seedLiquidity: SEED };
        default:
          throw new Error(`readContract ${functionName} is not faked here`);
      }
    })();
    return r as T;
  }
}

function depthSetup(maxSpend: bigint) {
  const chain = new MontraChain();
  chain.vaultOracle = addr("0c");
  chain.vaultState = { ...chain.vaultState, token: chain.token, priceSource: addr("71"), burner: addr("72"), maxSpend, ceiling: 10n * 10n ** 18n };
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const alerts: { level: string; text: string }[] = [];
  const log = createLogger({ sink: () => undefined, journald: false });
  const a = new Alerts({ log, telegram: null, label: "test", dedupeMs: 0, tap: (x) => void alerts.push(x) });
  const [, depth] = burnChores({ deployment: D, burnVault: VAULT, chain: () => chain, keeper: KEEPER, role: "primary", standbyMs: [5_000, 5_000], minWei: 3n * 10n ** 15n, random: () => 0 });
  const registry = new ChoreRegistry().register(depth!);
  const keeper = new KeeperLoop({ registry, rpc: noRpc, db, kv, log, alerts: a, dryRun: false, loopMs: 60_000, signer: v4Signer(chain, KEEPER), now: () => chain.ts * 1000 });
  cleanups.push(() => db.close());
  const run = async () => {
    const r = await keeper.runLane("burn-depth");
    return r?.chores.find((c) => c.name === "burn-depth");
  };
  return { chain, alerts, kv, run };
}

describe("burn-depth on a Montra pool", () => {
  test("the house pool's locked seed carries the launch maxSpend: its depth, the rule capped by the vault's ceiling, the fee the burner allows", async () => {
    const s = depthSetup(10n ** 17n);
    const r = await s.run();
    expect(r?.outcome).toBe("ok");
    expect(r?.note).toMatch(/^depth 266\.\d+ HYPE, rule 0\.399\d* HYPE, maxSpend 0\.1 HYPE, buy fee 3%, burner allows 3%$/);
    expect(s.alerts).toEqual([]);
    const kept = s.kv.getJson<{ depthWei: string; rule: string }>("burn.depth");
    expect(BigInt(kept!.depthWei)).toBe((SEED << 96n) / SP);
  });

  test("a maxSpend above 0.15% of the seed's depth warns and names the setMaxSpend to draft", async () => {
    const s = depthSetup(10n ** 18n);
    const r = await s.run();
    expect(r?.note).toMatch(/^maxSpend above the depth rule \(0\.399\d+ HYPE\)/);
    expect(s.alerts.some((a) => a.level === "warn" && a.text.includes("above what the pool's depth carries") && a.text.includes("setMaxSpend"))).toBe(true);
  });

  test("the fee read: a buy fee above what the burner allows for warns, since burns would fall short of minOut", async () => {
    const s = depthSetup(10n ** 17n);
    s.chain.feePips = 50_000n;
    await s.run();
    expect(s.alerts.some((a) => a.level === "warn" && a.text.includes("Montra's buy fee on the house pool (5%) is above what the burner allows for (3%)"))).toBe(true);
    // a lower fee needs nothing
    const t = depthSetup(10n ** 17n);
    t.chain.feePips = 13_000n;
    await t.run();
    expect(t.alerts).toEqual([]);
  });

  test("before the first buy (the seed's upper tick, nothing active) the seed's depth is weighed and the note says so: no setMaxSpend 0", async () => {
    // a new pool at its opening price (its Initialize event, read on 2026-11-28): 42.27 HYPE of seed depth
    const s = depthSetup(5n * 10n ** 16n);
    s.chain.poolTick = 169_800;
    s.chain.active = 0n;
    s.chain.sqrtP = 385_350_023_123_796_245_667_272_766_987_274n;
    const r = await s.run();
    expect(r?.note).toMatch(/^depth 42\.27\d* HYPE, rule 0\.0634\d* HYPE, maxSpend 0\.05 HYPE, buy fee 3%, burner allows 3%, the price sits at the top of the seed \(no buy yet\): the seed's depth is weighed$/);
    expect(s.alerts).toEqual([]);
    expect(s.kv.getJson<{ atTop: boolean }>("burn.depth")?.atTop).toBe(true);
    // 0.1 HYPE there is above the rule: the warning says where the price sits and suggests 0.12% of the seed's depth
    const t = depthSetup(10n ** 17n);
    t.chain.poolTick = 169_800;
    t.chain.active = 0n;
    t.chain.sqrtP = s.chain.sqrtP;
    expect((await t.run())?.note).toMatch(/^maxSpend above the depth rule \(0\.0634\d* HYPE\)/);
    const warn = t.alerts.find((a) => a.level === "warn" && a.text.includes("above what the pool's depth carries"));
    expect(warn?.text).toContain("at the top of its seed position");
    expect(warn?.text).toContain("crosses into the seed at once");
    expect(warn?.text).toMatch(/setMaxSpend; 0\.0507\d* \w+ suggested/);
    expect(warn?.text).not.toContain("the price has left");
  });

  test("a price outside the seed's ticks counts no seed depth: no burn fits the cap, it says so once, and never suggests a maxSpend of 0", async () => {
    const s = depthSetup(10n ** 17n);
    s.chain.poolTick = 169_801;
    expect((await s.run())?.note).toMatch(/^the price is outside the seed: no burn fits the cap/);
    const warns = s.alerts.filter((a) => a.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.text).toContain("outside its seed");
    expect(warns[0]!.text).toContain("setBurner(0)");
    expect(warns[0]!.text).not.toContain("setMaxSpend");
  });

  test("a pool that is not the house token's Montra launch (the hook knows another key) is told once, and not read", async () => {
    const s = depthSetup(10n ** 17n);
    s.chain.knownKey = { ...montraPoolKey(s.chain.token), tickSpacing: 60 };
    const r = await s.run();
    expect(r?.note).toBe("the burn's pool is not the house token's Montra launch: no depth check");
    expect(s.alerts.filter((a) => a.text.includes("not the house token's Montra launch"))).toHaveLength(1);
  });
});
