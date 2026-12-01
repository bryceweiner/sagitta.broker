// The treasury sweep and the standby top-up (src/keeper/sweep.ts) on a fake chain, through the real KeeperLoop: only
// the balance above the float goes, never dust, at most once a day; the keeper's own claims come first; the API box's
// keeper is topped up before the sweep is measured; a dry run only logs; the destination must be the treasury Safe; and
// the wiring runs it on the keeper box alone, on staging only when asked.

import { afterEach, describe, expect, test } from "bun:test";
import type { Hex } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { buildCore } from "../src/app";
import { loadConfig } from "../src/config";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { type Address, ChoreRegistry, KeeperLoop, type Signer, type TxIntent } from "../src/keeper/loop";
import { destinationProblem, type OwnClaim, SWEEP_LANE, type SweepChain, sweepChore, type SweepOptions } from "../src/keeper/sweep";
import { createLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/logs";
import { elysiumRecord } from "./elysium-record";
import { captureLog, tempDir } from "./fakes";

const KEEPER = "0x000000000000000000000000000000000000beef" as Address;
const PEER = "0x000000000000000000000000000000000000cafe" as Address;
const SAFE = "0x00000000000000000000000000000000000005af" as Address;
const OTHER_SAFE = "0x0000000000000000000000000000000000000ca5" as Address;
const MARKET = "0x0000000000000000000000000000000000000a01" as Address;
const VAULT = "0x0000000000000000000000000000000000000b01" as Address;
const E = 10n ** 18n;
const milli = (n: number) => (BigInt(n) * E) / 1_000n;
const HOUR = 3_600_000;
const noRpc: BoundRpc = { priority: "keeper", call: () => Promise.reject(new Error("no rpc")), callWithMeta: () => Promise.reject(new Error("no rpc")), getLogs: () => Promise.reject(new Error("no rpc")) };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** Balances, code and the keeper's owed; a send moves ETH (a transfer) or pays a claim. */
class FakeSweepChain implements SweepChain {
  readonly balances = new Map<string, bigint>();
  readonly codes = new Map<string, Hex>([[SAFE.toLowerCase(), "0x6080"], [OTHER_SAFE.toLowerCase(), "0x6080"]]);
  owed: OwnClaim[] = [];
  price = 10_000_000n; // 0.01 gwei
  readonly calls: string[] = [];

  async balance(a: Address) {
    return this.balances.get(a.toLowerCase()) ?? 0n;
  }
  async code(a: Address) {
    return this.codes.get(a.toLowerCase()) ?? "0x";
  }
  async gasPrice() {
    return this.price;
  }
  async estimateGas(_from: Address, tx: { to: Address; data: Hex; value: bigint }) {
    return tx.data === "0x" ? 30_000n : 60_000n;
  }
  async claims() {
    this.calls.push("claims");
    return this.owed;
  }

  set(a: Address, wei: bigint) {
    this.balances.set(a.toLowerCase(), wei);
  }

  apply(t: TxIntent) {
    if (t.data === "0x") {
      const v = t.value ?? 0n;
      this.set(KEEPER, (this.balances.get(KEEPER.toLowerCase()) ?? 0n) - v);
      this.set(t.to, (this.balances.get(t.to.toLowerCase()) ?? 0n) + v);
      return;
    }
    const c = this.owed.find((x) => x.to === t.to && x.data === t.data);
    if (!c) throw new Error("not a claim the fake knows");
    this.owed = this.owed.filter((x) => x !== c);
    this.set(KEEPER, (this.balances.get(KEEPER.toLowerCase()) ?? 0n) + c.owed);
  }
}

function setup(o: { opts?: Partial<SweepOptions>; dryRun?: boolean } = {}) {
  const chain = new FakeSweepChain();
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  migrate(db, "box", BOX_MIGRATIONS);
  const cap = captureLog();
  const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
  // the alerts as sent (the log scrubs every URL; the explorer links survive in the text the ops chat gets)
  const tapped: string[] = [];
  const alerts = new Alerts({ log, telegram: null, label: "mainnet", dedupeMs: 0, tap: (x) => void tapped.push(x.text) });
  const sent: TxIntent[] = [];
  let n = 0;
  const signer: Signer = {
    address: KEEPER,
    async send(t) {
      sent.push(t);
      chain.apply(t);
      return `0x${(++n).toString(16).padStart(64, "0")}`;
    },
  };
  let now = 1_800_000_000_000;
  const chore = sweepChore({
    keeper: KEEPER,
    peer: PEER,
    treasury: SAFE,
    allowed: [SAFE],
    floatWei: milli(100),
    minWei: milli(10),
    topUpLowWei: milli(20),
    topUpTargetWei: milli(40),
    keepWei: milli(10),
    chain: () => chain,
    ...o.opts,
  });
  const keeper = new KeeperLoop({ registry: new ChoreRegistry().register(chore), rpc: noRpc, db, kv: new Kv(db), log, alerts, dryRun: o.dryRun ?? false, loopMs: 60_000, jitter: 0, signer, now: () => now, stopGraceMs: 500 });
  cleanups.unshift(() => keeper.stop());
  // the peer is well funded unless a test says otherwise
  chain.set(PEER, milli(40));
  const run = async (advanceMs = 0) => {
    now += advanceMs;
    const r = await keeper.runLane(SWEEP_LANE);
    await Bun.sleep(0);
    return r?.chores.find((c) => c.name === "treasury")?.note ?? "";
  };
  const alertLines = () => cap.lines.filter((l) => l.includes("alert:"));
  const transfers = () => sent.filter((t) => t.data === "0x").map((t) => `${t.to === PEER ? "top-up" : t.to === SAFE ? "sweep" : t.to} ${t.value}`);
  return { chain, sent, run, alertLines, transfers, cap, tapped };
}

describe("the treasury sweep", () => {
  test("the float: only the balance above KEEPER_SWEEP_FLOAT_ETH goes to the treasury Safe, with an FYI and an explorer link", async () => {
    const s = setup();
    s.chain.set(KEEPER, milli(350));
    const note = await s.run();
    expect(s.transfers()).toEqual([`sweep ${milli(250)}`]);
    expect(await s.chain.balance(KEEPER)).toBe(milli(100));
    expect(await s.chain.balance(SAFE)).toBe(milli(250));
    expect(note).toContain("swept 0.25 HYPE");
    const fyi = s.alertLines().filter((l) => l.includes("FYI: the keeper box swept 0.25 HYPE to the treasury"));
    expect(fyi).toHaveLength(1);
    expect(fyi[0]).toContain("above its float of 0.1 HYPE (KEEPER_SWEEP_FLOAT_ETH)");
    const text = s.tapped.find((t) => t.includes("swept 0.25 HYPE"))!;
    expect(text).toMatch(/\ntx https:\/\/\S+\/tx\/0x0{63}1\n/);
    expect(text).toContain(`/address/${SAFE}`);
  });

  test("the minimum: less than KEEPER_SWEEP_MIN_ETH above the float stays, so dust is never swept", async () => {
    const s = setup();
    s.chain.set(KEEPER, milli(109));
    expect(await s.run()).toContain("no sweep: 0.109 HYPE held");
    expect(s.sent).toEqual([]);
    s.chain.set(KEEPER, milli(110));
    await s.run(HOUR);
    expect(s.transfers()).toEqual([`sweep ${milli(10)}`]);
  });

  test("at most once a day: a second surplus within the day waits for the next day", async () => {
    const s = setup();
    s.chain.set(KEEPER, milli(300));
    await s.run();
    s.chain.set(KEEPER, milli(300));
    expect(await s.run(HOUR)).toContain("the sweep already went out today");
    expect(await s.run(22 * HOUR)).toContain("the sweep already went out today");
    await s.run(HOUR);
    expect(s.transfers()).toEqual([`sweep ${milli(200)}`, `sweep ${milli(200)}`]);
  });

  test("its own claims first: owed bounties, proof fees and grid fees are claimed, then the sweep measures what they paid; dust claims wait", async () => {
    const s = setup();
    s.chain.set(KEEPER, milli(90)); // under the float alone
    s.chain.owed = [
      { label: "claim from a market", to: MARKET, data: "0x4e71d92d", owed: milli(50) },
      { label: "claim grid fees", to: VAULT, data: "0x1e83409a", owed: milli(30) },
      // under twice a claim's gas at 0.01 gwei (2 × 60k × 1e7 = 1.2e12 wei): not worth it
      { label: "claim dust", to: MARKET, data: "0xdeadbeef", owed: 10n ** 12n },
    ];
    await s.run();
    expect(s.sent.map((t) => t.to)).toEqual([MARKET, VAULT, SAFE]);
    expect(s.transfers()).toEqual([`sweep ${milli(70)}`]);
    expect(await s.chain.balance(KEEPER)).toBe(milli(100));
  });

  test("top-up first: the API box's keeper below its low mark is brought to the target before the sweep is measured", async () => {
    const s = setup();
    s.chain.set(KEEPER, milli(500));
    s.chain.set(PEER, milli(15));
    await s.run();
    expect(s.transfers()).toEqual([`top-up ${milli(25)}`, `sweep ${milli(375)}`]);
    expect(await s.chain.balance(PEER)).toBe(milli(40));
    const said = s.alertLines().join("\n");
    expect(said).toContain("FYI: the keeper box topped up the API box's keeper with 0.025 HYPE");
    expect(said).toContain("below 0.02 HYPE (KEEPER_TOPUP_LOW_ETH)");
    expect(said).toContain("FYI: the keeper box swept 0.375 HYPE to the treasury");
    // at most once a day too, and never so much that this key keeps less than the target
    s.chain.set(PEER, milli(5));
    await s.run(HOUR);
    expect(s.transfers()).toHaveLength(2);
    const poor = setup();
    poor.chain.set(KEEPER, milli(50));
    poor.chain.set(PEER, milli(10));
    expect(await poor.run()).toContain("no top-up: this key holds 0.05 HYPE and keeps at least 0.04");
    expect(poor.sent).toEqual([]);
  });

  test("a dry run sends nothing and logs what it would do, once a day", async () => {
    const s = setup({ dryRun: true });
    s.chain.set(KEEPER, milli(350));
    s.chain.set(PEER, milli(10));
    s.chain.owed = [{ label: "claim from a market", to: MARKET, data: "0x4e71d92d", owed: milli(50) }];
    const note = await s.run();
    expect(s.sent).toEqual([]);
    expect(note).toContain("dry run: would top up 0.03 HYPE");
    // the balance after the top-up it would send, plus the claim, above the float
    expect(note).toContain("dry run: would sweep about 0.27 HYPE");
    const logged = s.cap.lines.filter((l) => l.includes("dry run: would"));
    expect(logged.some((l) => l.includes("top up the API box's keeper"))).toBe(true);
    expect(logged.some((l) => l.includes("then sweep about 0.27 HYPE (the balance above the float 0.1) to the treasury Safe"))).toBe(true);
    expect(s.alertLines().filter((l) => l.includes("FYI:"))).toEqual([]);
    await s.run(HOUR);
    expect(s.cap.lines.filter((l) => l.includes("dry run: would claim"))).toHaveLength(1);
  });

  test("the destination: only the record's Safe or TREASURY_SAFE, and only with code; anything else is refused and ops are told", async () => {
    expect(destinationProblem(SAFE, [SAFE], "0x6080")).toBeNull();
    expect(destinationProblem(OTHER_SAFE, [SAFE, OTHER_SAFE], "0x6080")).toBeNull();
    expect(destinationProblem(null, [SAFE], null)).toContain("no treasury Safe");
    expect(destinationProblem(OTHER_SAFE, [SAFE], "0x6080")).toContain("neither the record's Safe nor TREASURY_SAFE");
    expect(destinationProblem(SAFE, [SAFE], "0x")).toContain("has no code");
    // a stranger: refused, warned once a day
    const s = setup({ opts: { treasury: OTHER_SAFE } });
    s.chain.set(KEEPER, milli(350));
    expect(await s.run()).toContain("no sweep");
    await s.run(HOUR);
    expect(s.sent).toEqual([]);
    const warned = s.alertLines().filter((l) => l.includes("Watch: the keeper box will not sweep to the treasury: the destination is refused"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("is neither the record's Safe nor TREASURY_SAFE");
    // an allowed address with no code (an EOA typed by mistake): refused
    const eoa = setup();
    eoa.chain.codes.delete(SAFE.toLowerCase());
    eoa.chain.set(KEEPER, milli(350));
    expect(await eoa.run()).toContain("has no code");
    expect(eoa.sent).toEqual([]);
  });
});

describe("the treasury sweep's wiring (app.ts)", () => {
  const core = (env: Record<string, string>) => {
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    // the box on Elysium's testnet with its record deployed
    const c = buildCore(loadConfig({ BOX_NETWORK: "testnet", BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, ELYSIUM_TESTNET_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_TESTNET_PUBLIC_RPC_URL: "http://127.0.0.1:9/", ...env }, { elysium: elysiumRecord(99_801) }), {
      log: createLogger({ sink: () => undefined, journald: false }),
      backupInWorker: false,
    });
    cleanups.unshift(() => c.close());
    return c.keeper.status().lanes.find((l) => l.name === SWEEP_LANE)?.chores ?? [];
  };

  test("the keeper box alone: never on the API box's standby; on staging only when asked", () => {
    expect(core({ BOX_ROLE: "keeper", KEEPER_SWEEP_ENABLED: "1", KEEPER_PEER_ADDRESS: PEER })).toEqual(["treasury"]);
    // the keeper box names the API box's keeper (the relay's watchdog needs both posters)
    expect(core({ BOX_ROLE: "keeper", KEEPER_PEER_ADDRESS: PEER })).toEqual([]);
    expect(core({ KEEPER_SWEEP_ENABLED: "1" })).toEqual([]);
    expect(core({ KEEPER_SWEEP_ENABLED: "1", KEEPER_ROLE: "standby", KEEPER_PEER_ADDRESS: PEER })).toEqual([]);
  });
});
