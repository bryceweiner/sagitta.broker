import { afterEach, describe, expect, test } from "bun:test";
import { encodeAbiParameters } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { Healthchecks } from "../src/alerts/healthchecks";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { chainHeadChore, keeperBalanceChore } from "../src/keeper/chores";
import { ARB_GAS_INFO, FEE_CAP_FLOOR_WEI, feeCapWei } from "../src/keeper/gas";
import { type Chore, ChoreRegistry, KeeperLoop, type LaneSpec, type Signer } from "../src/keeper/loop";
import { createLogger, silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import { Secret } from "../src/secret";
import { captureLog, defaultHandler, eventually, FAKE, type FakeRpc, fakeHttpLog, fakeRpc, type RpcHandler, spec } from "./fakes";

const cleanups: (() => unknown)[] = [];
// in order, each awaited: the keeper stops (and its last pings land) before its fakes do
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const TO = "0x00000000000000000000000000000000000000aa" as const;

function setup(
  chores: Chore[],
  o: { dryRun?: boolean; signer?: Signer; handler?: RpcHandler; loopMs?: number; sendLoopMs?: number; roundGasCap?: bigint; lanes?: LaneSpec[]; recordEveryMs?: number; now?: () => number; pingFetch?: (url: string, init: RequestInit) => Promise<Response> } = {},
) {
  const fake: FakeRpc = fakeRpc(o.handler ?? defaultHandler);
  const hc = fakeHttpLog();
  const db = openDatabase(":memory:");
  cleanups.push(() => fake.stop(), () => hc.stop(), () => db.close());
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const cap = captureLog();
  const log = createLogger({ sink: cap.sink, journald: false });
  const alerts = new Alerts({ log, telegram: null, label: "mainnet" });
  const healthchecks = new Healthchecks(new Map([["keeper", new Secret(`${hc.url}/${FAKE.hcUuid}`)]]), {
    log: silentLogger,
    userAgent: "t",
    minIntervalMs: 0,
    ...(o.pingFetch ? { fetch: o.pingFetch } : {}),
  });
  const rpc = bindRpc(new RpcClient([spec("fake", fake.url)], { userAgent: "t", log: silentLogger, probeIntervalMs: 0 }), "keeper");
  const registry = new ChoreRegistry();
  for (const l of o.lanes ?? []) registry.lane(l);
  const keeper = new KeeperLoop({
    registry: registry.register(...chores),
    rpc,
    db,
    kv,
    log,
    alerts,
    healthchecks,
    dryRun: o.dryRun ?? true,
    loopMs: o.loopMs ?? 60_000,
    ...(o.sendLoopMs !== undefined ? { sendLoopMs: o.sendLoopMs } : {}),
    ...(o.recordEveryMs !== undefined ? { recordEveryMs: o.recordEveryMs } : {}),
    ...(o.now ? { now: o.now } : {}),
    minLoopMs: 10,
    jitter: 0,
    signer: o.signer ?? null,
    ...(o.roundGasCap !== undefined ? { roundGasCap: o.roundGasCap } : {}),
    // a hanging chore holds each teardown's stop() this long, not the 5 s default
    stopGraceMs: 1_000,
  });
  cleanups.unshift(() => keeper.stop());
  return { keeper, db, kv, cap, hc, fake };
}

const chore = (name: string, run: Chore["run"], extra: Partial<Chore> = {}): Chore => ({ name, run, ...extra });

describe("keeper loop", () => {
  test("runs every chore in order; one failure does not stop the round", async () => {
    const order: string[] = [];
    const { keeper, db, hc } = setup([
      chore("a", async () => void order.push("a")),
      chore("b", async () => {
        order.push("b");
        throw new Error("boom at https://rpc.example/?api_key=x");
      }),
      chore("c", async () => ({ note: "fine" })),
    ]);
    const r = await keeper.runOnce();
    expect(order).toEqual(["a", "b"]);
    expect(r.chores.map((c) => `${c.name}:${c.outcome}`)).toEqual(["a:ok", "b:error", "c:ok"]);
    expect(r.chores[1]?.note).not.toContain("api_key");
    expect(r.ok).toBe(false);
    expect(db.query("SELECT ok, dry_run FROM keeper_rounds").all()).toEqual([{ ok: 0, dry_run: 1 }]);
    // health is by time: one failed round leaves no lane failing yet (keeper/loop.ts staleMs)
    expect(keeper.status().healthy).toBe(true);
  });

  test("DRY_RUN logs the send instead of making it", async () => {
    let signed = 0;
    const signer: Signer = { address: TO, send: async () => ((signed++, `0x${"1".repeat(64)}`) as `0x${string}`) };
    const { keeper, cap } = setup([chore("poke", async (ctx) => ({ note: (await ctx.send({ label: "poke PONS", to: TO, data: "0x18178358" })).status }))], { signer });
    const r = await keeper.runOnce();
    expect(r.chores[0]?.note).toBe("dry-run");
    expect(signed).toBe(0);
    expect(cap.lines.some((l) => l.includes("DRY poke PONS") && l.includes("selector=0x18178358"))).toBe(true);
  });

  test("live without a signer, a sending chore is not run, and fails the round", async () => {
    let ran = false;
    const { keeper, hc } = setup([chore("poke", async () => void (ran = true), { sends: true })], { dryRun: false });
    const r = await keeper.runOnce();
    expect(ran).toBe(false);
    expect(r.chores[0]).toMatchObject({ outcome: "error", note: "no signer (KEEPER_PRIVATE_KEY) while DRY_RUN is off" });
    expect(r.ok).toBe(false);
  });

  test("a sending chore whose every send is refused fails its rounds; after 3 min without a good round: /fail and one alert", async () => {
    let now = 1_000_000;
    const signer: Signer = { address: TO, send: () => Promise.reject(new Error("insufficient funds for gas * price + value")) };
    const { keeper, cap, hc } = setup([chore("poke", async (ctx) => void (await ctx.send({ label: "poke X", to: TO, data: "0x" })), { sends: true })], {
      dryRun: false,
      signer,
      now: () => now,
    });
    const rounds = [];
    for (let i = 0; i < 5; i++) {
      rounds.push(await keeper.runOnce());
      now += 61_000;
    }
    expect(rounds.map((r) => r.ok)).toEqual([false, false, false, false, false]);
    expect(rounds[0]!.chores[0]).toMatchObject({ outcome: "error", note: "every send refused (1): Error: insufficient funds for gas * price + value" });
    // the fourth round, 183 s on, is past the send lane's 3 min: one alert, then /fail
    const failing = cap.lines.filter((l) => l.includes("alert: Watch: the keeper's market work (fills, refunds, retires, fee collection) has failed for 3 min"));
    expect(failing).toHaveLength(1);
    expect(failing[0]).toContain("Tickets wait to fill or refund until it recovers; nothing is lost while they wait.");
    expect(failing[0]).toContain("Detail: lane send: poke error");
    expect(keeper.status().healthy).toBe(false);
    await eventually(() => hc.hits.some((h) => h.path.endsWith("/fail")));
    expect(hc.hits.at(-1)?.path.endsWith("/fail")).toBe(true);
  });

  test("an oversize send (its own gas above the round's cap) counts as refused; a capped one does not", async () => {
    let n = 0;
    const signer: Signer = { address: TO, send: async () => ((n++, `0x${"3".repeat(64)}`) as `0x${string}`) };
    const { keeper } = setup(
      [
        chore("big", async (ctx) => ({ note: (await ctx.send({ label: "big", to: TO, data: "0x", gas: 2_000n })).status }), { sends: true }),
        chore("fits", async (ctx) => ({ note: (await ctx.send({ label: "fits", to: TO, data: "0x", gas: 800n })).status }), { sends: true }),
        chore("late", async (ctx) => ({ note: (await ctx.send({ label: "late", to: TO, data: "0x", gas: 800n })).status }), { sends: true }),
      ],
      { dryRun: false, signer, roundGasCap: 1_000n },
    );
    const r = await keeper.runOnce();
    expect(r.chores.map((c) => `${c.name}:${c.outcome}:${c.note?.split(":")[0]}`)).toEqual(["big:error:every send refused (1)", "fits:ok:sent", "late:ok:capped"]);
    expect(n).toBe(1);
  });

  test("live with a signer: sends count, and three rejections in a row alert once", async () => {
    let n = 0;
    const signer: Signer = {
      address: TO,
      send: async () => {
        if (++n === 1) return `0x${"2".repeat(64)}` as `0x${string}`;
        throw new Error("max fee per gas less than block base fee");
      },
    };
    const { keeper, cap } = setup([chore("poke", async (ctx) => void (await ctx.send({ label: "poke X", to: TO, data: "0x" })), { sends: true })], {
      dryRun: false,
      signer,
    });
    const first = await keeper.runOnce();
    expect(first.chores[0]?.sent).toBe(1);
    for (let i = 0; i < 4; i++) await keeper.runOnce();
    expect(cap.lines.filter((l) => l.includes("alert: Watch: the keeper's sends keep being refused (3 in a row)") && l.includes("The last one: poke X."))).toHaveLength(1);
  });

  test("everyMs holds a chore back until it is due", async () => {
    let runs = 0;
    const { keeper } = setup([chore("slow", async () => void runs++, { everyMs: 60_000 })]);
    await keeper.runOnce();
    await keeper.runOnce();
    expect(runs).toBe(1);
  });

  test("a chore that hangs times out and the round goes on", async () => {
    const { keeper } = setup([chore("hang", () => new Promise(() => {}), { timeoutMs: 50 }), chore("after", async () => ({ note: "ran" }))]);
    const r = await keeper.runOnce();
    expect(r.chores.map((c) => c.outcome)).toEqual(["timeout", "ok"]);
  });

  test("a run that outlives its timeout is never doubled: later rounds fail on it until it settles", async () => {
    let starts = 0;
    let finish = () => {};
    const { keeper } = setup([
      chore(
        "slow",
        () => {
          if (++starts > 1) return Promise.resolve({ note: "second run" });
          return new Promise<void>((resolve) => (finish = resolve)); // ignores the abort
        },
        { timeoutMs: 30 },
      ),
    ]);
    expect((await keeper.runOnce()).chores[0]?.outcome).toBe("timeout");
    const second = await keeper.runOnce();
    expect(second.chores[0]).toMatchObject({ outcome: "timeout", note: "still running from an earlier round" });
    expect(second.ok).toBe(false);
    expect(starts).toBe(1);
    finish();
    await Bun.sleep(0);
    const third = await keeper.runOnce();
    expect(third.chores[0]).toMatchObject({ outcome: "ok", note: "second run" });
    expect(starts).toBe(2);
  });

  test("stop waits for a run that outlived its timeout to settle", async () => {
    let done = false;
    const { keeper } = setup([chore("lingers", async () => void (await Bun.sleep(120), (done = true)), { timeoutMs: 20 })]);
    expect((await keeper.runOnce()).chores[0]?.outcome).toBe("timeout");
    expect(done).toBe(false);
    await keeper.stop();
    expect(done).toBe(true);
  });

  // The keeper pings Healthchecks without holding up the round. stop() used to return with the last ping (and its 1 s
  // retry) still in flight, so it outlived the keeper; in the tests it could land on a later test's fake.
  test("stop waits for the last round's Healthchecks ping, so none outlives it", async () => {
    let delivered = 0;
    const slowPing = async () => {
      await Bun.sleep(80);
      delivered++;
      return new Response("OK");
    };
    const { keeper } = setup([chore("tick", async () => {})], { pingFetch: slowPing });
    expect((await keeper.runOnce()).ok).toBe(true);
    expect(delivered).toBe(0); // the round did not wait for it
    await keeper.stop();
    expect(delivered).toBe(1);
  });

  test("adaptive cadence: a chore may ask for the next round sooner, down to the floor", async () => {
    const { keeper } = setup([chore("busy", async () => ({ nextInMs: 1 })), chore("calm", async () => ({ nextInMs: 30_000 }))]);
    expect((await keeper.runOnce()).nextInMs).toBe(10);
  });

  test("a lane failing for 3 min alerts once and pings /fail; recovery says so and pings success", async () => {
    let fail = true;
    let now = 1_000_000;
    const { keeper, cap, hc } = setup(
      [
        chore("flaky", async () => {
          if (fail) throw new Error("rpc down");
        }),
      ],
      { now: () => now },
    );
    for (let i = 0; i < 5; i++) {
      await keeper.runOnce();
      now += 61_000;
    }
    // its lane's time is max(3 min, 3 × 60 s + 30 s): the fifth round, 244 s on, is past it
    expect(cap.lines.filter((l) => l.includes("alert: Watch: the keeper's flaky task has failed for 4 min") && l.includes("(flaky failed"))).toHaveLength(1);
    await Bun.sleep(20);
    expect(hc.hits.filter((h) => h.path.endsWith("/fail")).length).toBeGreaterThanOrEqual(1);
    fail = false;
    await keeper.runOnce();
    expect(cap.lines.some((l) => l.includes("alert: Resolved: the keeper's flaky task is working again"))).toBe(true);
    await Bun.sleep(20);
    expect(hc.hits.at(-1)?.path).toBe(`/${FAKE.hcUuid}`);
  });

  test("rounds failing on and off every 20 s never fail a lane, and Healthchecks hears at most a ping a minute", async () => {
    let now = 1_000_000;
    let n = 0;
    const { keeper, cap, hc } = setup(
      [
        chore("blinky", async () => {
          if (n++ % 2 === 0) throw new Error("rpc down");
        }),
      ],
      { now: () => now },
    );
    for (let i = 0; i < 30; i++) {
      await keeper.runOnce();
      now += 20_000;
    }
    await Bun.sleep(30);
    expect(cap.lines.filter((l) => l.includes("alert:"))).toEqual([]);
    expect(hc.hits.every((h) => !h.path.endsWith("/fail"))).toBe(true);
    // 600 s of rounds: one success ping a minute, not one per round
    expect(hc.hits.length).toBeLessThanOrEqual(11);
  });

  test("start runs rounds on the loop; stop ends it promptly", async () => {
    let runs = 0;
    const { keeper } = setup([chore("tick", async () => void runs++)], { loopMs: 20 });
    keeper.start();
    await Bun.sleep(120);
    const t0 = performance.now();
    await keeper.stop();
    expect(performance.now() - t0).toBeLessThan(100);
    expect(runs).toBeGreaterThanOrEqual(2);
    expect(keeper.status()).toMatchObject({ running: false, dryRun: true });
  });

  test("lanes: the send lane runs on its own short cadence while a slow watch chore is in flight", async () => {
    let sends = 0;
    let slowDone = false;
    const { keeper } = setup(
      [
        chore("slow-scan", async () => void (await Bun.sleep(400), (slowDone = true)), { timeoutMs: 2_000 }),
        chore("execute", async (ctx) => void (await ctx.send({ label: "execute X", to: TO, data: "0x" }), sends++), { sends: true }),
      ],
      { sendLoopMs: 20 },
    );
    keeper.start();
    await Bun.sleep(200);
    // the scan is still reading; the send lane went round several times meanwhile
    expect(slowDone).toBe(false);
    expect(sends).toBeGreaterThanOrEqual(3);
    await keeper.stop();
  });

  test("lanes: every chore that sends is in the send lane; every other chore has a lane of its own; a module may declare one", () => {
    const { keeper } = setup(
      [
        chore("a", async () => {}),
        chore("retire", async () => {}, { sends: true }),
        chore("b", async () => {}, { everyMs: 600_000 }),
        chore("claim", async () => {}, { sends: true }),
        chore("post", async () => {}, { sends: true, lane: "prover" }),
      ],
      { sendLoopMs: 5_000, lanes: [{ name: "prover", loopMs: 1_000, roundGasCap: 500n }] },
    );
    expect(keeper.status().lanes.map((l) => [l.name, l.loopMs, l.chores])).toEqual([
      ["a", 60_000, ["a"]],
      ["send", 5_000, ["retire", "claim"]],
      ["b", 60_000, ["b"]],
      ["prover", 1_000, ["post"]],
    ]);
  });

  test("lanes: a chore catching up runs again at its nextInMs, ahead of its everyMs, until it stops asking", async () => {
    let runs = 0;
    const { keeper } = setup([chore("catch-up", async () => (++runs < 4 ? { nextInMs: 15 } : {}), { everyMs: 60_000 })]);
    keeper.start();
    // wait for the fourth run however loaded the machine is, then long enough that a fifth hurried run (15 ms) would show
    for (const until = Date.now() + 10_000; runs < 4 && Date.now() < until; ) await Bun.sleep(10);
    await Bun.sleep(150);
    await keeper.stop();
    // three hurried runs, then the fourth asked for nothing: back to everyMs
    expect(runs).toBe(4);
  });

  test("lanes: each lane round reserves gas against its own cap", async () => {
    let n = 0;
    const signer: Signer = { address: TO, send: async () => ((n++, `0x${"4".repeat(64)}`) as `0x${string}`) };
    const { keeper } = setup(
      [
        chore("execute", async (ctx) => ({ note: (await ctx.send({ label: "e", to: TO, data: "0x", gas: 800n })).status }), { sends: true }),
        chore("post", async (ctx) => ({ note: (await ctx.send({ label: "p", to: TO, data: "0x", gas: 400n })).status }), { sends: true, lane: "prover" }),
      ],
      { dryRun: false, signer, roundGasCap: 1_000n, lanes: [{ name: "prover", roundGasCap: 300n }] },
    );
    expect((await keeper.runLane("send"))!.chores[0]).toMatchObject({ outcome: "ok", note: "sent" });
    // the prover lane's own cap (300) is below its send: oversize there, whatever the send lane reserved
    expect((await keeper.runLane("prover"))!.chores[0]).toMatchObject({ outcome: "error" });
    expect(n).toBe(1);
  });

  test("lanes: Healthchecks covers every lane: /fail while one lane has had no good round past its time, success once none has", async () => {
    let fail = true;
    let now = 1_000_000;
    const { keeper, hc, cap } = setup(
      [
        chore("good", async () => {}),
        chore("flaky", async () => {
          if (fail) throw new Error("rpc down");
        }),
      ],
      { now: () => now },
    );
    await keeper.runLane("good");
    await Bun.sleep(20);
    expect(hc.hits.map((h) => h.path)).toEqual([`/${FAKE.hcUuid}`]);
    for (let i = 0; i < 4; i++) {
      now += 61_000;
      await keeper.runLane("flaky");
      await keeper.runLane("good");
    }
    await Bun.sleep(20);
    // past 3 min the flaky lane is failing: the good lane's rounds no longer ping success
    expect(hc.hits.at(-1)?.path.endsWith("/fail")).toBe(true);
    expect(cap.lines.filter((l) => l.includes("alert: Watch: the keeper's flaky task has failed"))).toHaveLength(1);
    expect(keeper.status().lanes.find((l) => l.name === "flaky")?.failing).toBe(true);
    expect(keeper.status().lanes.find((l) => l.name === "good")?.failing).toBe(false);
    fail = false;
    now += 61_000;
    await keeper.runLane("flaky");
    await Bun.sleep(20);
    expect(hc.hits.at(-1)?.path).toBe(`/${FAKE.hcUuid}`);
    expect(keeper.status().healthy).toBe(true);
  });

  test("lanes: a round still running counts: a lane whose round outlasts its time is failing", async () => {
    let now = 1_000_000;
    let release!: () => void;
    const { keeper } = setup([chore("hang", () => new Promise<void>((r) => (release = r)), { timeoutMs: 60_000 })], { now: () => now });
    const round = keeper.runLane("hang");
    // 3 × 60 s + its 60 s timeout = 240 s
    now += 239_000;
    expect(keeper.status().healthy).toBe(true);
    now += 2_000;
    expect(keeper.status().lanes[0]).toMatchObject({ failing: true, staleMs: 240_000 });
    release();
    await round;
    expect(keeper.status().healthy).toBe(true);
  });

  test("lanes: the send lane's gas cap is a rolling 60 s budget, however often its rounds run", async () => {
    let now = 1_000_000;
    let sent = 0;
    const signer: Signer = { address: TO, send: async () => ((sent++, `0x${"5".repeat(64)}`) as `0x${string}`) };
    const { keeper } = setup([chore("execute", async (ctx) => ({ note: (await ctx.send({ label: "e", to: TO, data: "0x", gas: 400n })).status }), { sends: true })], {
      dryRun: false,
      signer,
      roundGasCap: 1_000n,
      sendLoopMs: 5_000,
      now: () => now,
    });
    const notes: string[] = [];
    for (let i = 0; i < 4; i++) {
      notes.push((await keeper.runLane("send"))!.chores[0]!.note!);
      now += 5_000;
    }
    // two sends of 400 fit the minute's 1,000; the rounds after are capped until the first leaves the window
    expect(notes).toEqual(["sent", "sent", "capped", "capped"]);
    now += 41_000; // 61 s after the first send
    expect((await keeper.runLane("send"))!.chores[0]!.note).toBe("sent");
    expect(sent).toBe(3);
  });

  test("lanes: a send refused before its broadcast gives its gas back to the budget", async () => {
    let now = 1_000_000;
    let refuse = true;
    const signer: Signer = {
      address: TO,
      send: async () => `0x${"6".repeat(64)}` as `0x${string}`,
      submit: async () => {
        if (refuse) throw new Error("an earlier send is still pending: nothing sent");
        return { hash: `0x${"7".repeat(64)}` as `0x${string}`, mined: Promise.resolve(`0x${"7".repeat(64)}` as `0x${string}`) };
      },
    };
    const { keeper } = setup([chore("execute", async (ctx) => ({ note: (await ctx.send({ label: "e", to: TO, data: "0x", gas: 800n })).status }), { sends: true })], {
      dryRun: false,
      signer,
      roundGasCap: 1_000n,
      now: () => now,
    });
    for (let i = 0; i < 3; i++) {
      expect((await keeper.runLane("send"))!.chores[0]).toMatchObject({ outcome: "error", note: expect.stringContaining("still pending") });
      now += 5_000;
    }
    // nothing went out: the minute's budget is whole, and the send goes the moment the signer takes it
    refuse = false;
    expect((await keeper.runLane("send"))!.chores[0]!.note).toBe("sent");
  });

  test("lanes: a lane's time adds up its chores' timeouts, which one round may run one after another", () => {
    const { keeper } = setup([chore("a", async () => {}, { lane: "scan", timeoutMs: 60_000 }), chore("b", async () => {}, { lane: "scan", timeoutMs: 60_000 })]);
    // 3 × 60 s + 60 s + 60 s
    expect(keeper.status().lanes[0]).toMatchObject({ name: "scan", staleMs: 300_000 });
  });

  test("lanes: rounds name their lane; a good round that sent nothing is recorded at most once a minute", async () => {
    let now = 1_000_000;
    const { keeper, db } = setup([chore("tick", async () => {})], { now: () => now, loopMs: 20 });
    await keeper.runLane("tick");
    now += 30;
    await keeper.runLane("tick");
    now += 61_000;
    await keeper.runLane("tick");
    expect(db.query("SELECT lane, ok FROM keeper_rounds").all()).toEqual([
      { lane: "tick", ok: 1 },
      { lane: "tick", ok: 1 },
    ]);
  });

  test("registry names are unique and well-formed", () => {
    const r = new ChoreRegistry().register(chore("a", async () => {}));
    expect(() => r.register(chore("a", async () => {}))).toThrow("duplicate");
    expect(() => r.register(chore("Bad Name", async () => {}))).toThrow("bad chore name");
  });
});

describe("ops chores", () => {
  const word = (v: bigint) => encodeAbiParameters([{ type: "uint256" }], [v]);

  test("chain-head records the head and this round's fee cap from ArbGasInfo", async () => {
    let gasCall: unknown;
    const { keeper, kv } = setup([chainHeadChore()], {
      handler: (m, p, r) => {
        if (m === "eth_call") {
          gasCall = p[0];
          return { result: word(30_000_000n) }; // 0.03 gwei minimum
        }
        return defaultHandler(m, p, r);
      },
    });
    expect((await keeper.runOnce()).ok).toBe(true);
    expect(gasCall).toEqual({ to: ARB_GAS_INFO, data: "0xf918379a" });
    expect(kv.getJson("chain.head")).toMatchObject({ block: 4096, min_gas_price_wei: "30000000", fee_cap_wei: "60000000" });
  });

  test("fee cap = max(0.04 gwei, 2 x the minimum gas price)", () => {
    expect(feeCapWei(0n)).toBe(FEE_CAP_FLOOR_WEI);
    expect(feeCapWei(10_000_000n)).toBe(40_000_000n);
    expect(feeCapWei(50_000_000n)).toBe(100_000_000n);
    // twice the base fee in a spike, under a lane's ceiling
    expect(feeCapWei(20_000_000n, 250_000_000n)).toBe(500_000_000n);
    expect(feeCapWei(20_000_000n, 2_000_000_000n, 3_000_000_000n)).toBe(3_000_000_000n);
  });

  test("keeper-balance alerts below the threshold, at most every 6 h across restarts, and says once when it is topped up", async () => {
    let balance = "0x2386f26fc0ff";
    let now = 1_800_000_000_000;
    const { keeper, kv, cap } = setup([keeperBalanceChore(TO, 10n ** 16n)], { now: () => now, handler: (m, p, r) => (m === "eth_getBalance" ? { result: balance } : defaultHandler(m, p, r)) });
    await keeper.runOnce();
    const low = cap.lines.filter((l) => l.includes("alert: Watch: this box's keeper is low on HYPE: 0.00003906 HYPE left"));
    expect(low).toHaveLength(1);
    expect(low[0]).toContain("Its balance is below the 0.01 HYPE warning line.");
    expect(low[0]).toContain(`Top it up (the funding table in docs/owner-checklist.md gives each keeper its float): ${TO}`);
    expect(kv.get("alert.keeper-balance.at")).toBeDefined();
    expect(kv.getJson<{ wei: string }>("keeper.balance")?.wei).toBe(String(0x2386f26fc0ffn));
    // topped up: one Resolved line, and no more
    balance = "0xb1a2bc2ec50000"; // 0.05 ETH
    now += 11 * 60_000;
    await keeper.runOnce();
    now += 11 * 60_000;
    await keeper.runOnce();
    expect(cap.lines.filter((l) => l.includes("alert: Resolved: this box's keeper is topped up: 0.05 HYPE"))).toHaveLength(1);
  });
});
