// Opt-in: one keeper round, as a dry run, against the live testnet staging deployment. It finds the markets from the
// factory's logs (no indexer here), reads the two smoke markets' work, simulates whatever is due and logs it, and must
// plan exactly what needsWork() and owed() say, each read with `cast call` at the same moment. Skipped unless
// STAGING_CHECK_RPC names an RPC endpoint for chain 46630 (the public one works). Reads only: the signer here throws,
// and the round is a dry run. Needs Foundry's `cast`.
//
//   STAGING_CHECK_RPC=https://rpc.testnet.chain.robinhood.com bun test services/box/test/keeper-live.test.ts
//
// STAGING_KEEPER_ADDRESS sets the keeper whose owed bounties are planned (default: the staging deployer, a public
// address; the staging keeper's own address is printed by `deploy.sh keys staging`).

import { describe, expect, test } from "bun:test";
import { INFRA } from "@sagitta/config";
import { STAGING_DEPLOYMENT, STAGING_FIRST_LISTING_BLOCK } from "@sagitta/config/deployments/46630";
import { marketAbi, short, tx, txContext, type Work } from "@sagitta/sdk";
import { decodeFunctionResult } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { sdkChain } from "../src/keeper/chain";
import { type Address, ChoreRegistry, KeeperLoop, type RoundReport } from "../src/keeper/loop";
import { MarketDirectory } from "../src/keeper/markets";
import { marketChores, plan } from "../src/keeper/work";
import { createLogger, silentLogger } from "../src/log";
import { RpcClient } from "../src/rpc/client";
import { bindRpc } from "../src/rpc/logs";
import { LIMITS } from "../src/rpc/upstreams";
import { robinhoodTestnet } from "../src/rpc/viem";
import { captureLog, spec } from "./fakes";

const RPC = process.env.STAGING_CHECK_RPC;
const LIVE_MS = 240_000;
const smoke = (RPC ? await Bun.file(`${import.meta.dir}/../../../contracts/deployments/46630/smoke.json`).json() : {}) as { poolMarket: Address; feedMarket: Address };
const KEEPER = (process.env.STAGING_KEEPER_ADDRESS ?? STAGING_DEPLOYMENT?.deployer ?? "0x") as Address;

function cast(...args: string[]): string {
  for (let attempt = 0; ; attempt++) {
    const r = Bun.spawnSync(["cast", "call", "--rpc-url", RPC!, ...args], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    if (r.exitCode === 0) return r.stdout.toString().trim();
    if (attempt >= 4) throw new Error(`cast call ${args.join(" ")} failed: ${r.stderr.toString()}`);
    Bun.sleepSync(750 * (attempt + 1));
  }
}

/** needsWork(), owed(keeper) and the kind of a market, read with cast. */
function castRead(m: Address): { work: Work; owed: bigint; kind: number } {
  const t = cast(m, "needsWork()((bool,bool,bool,bool,bool,uint40,uint256))");
  const f = t.replace(/^\(|\)$/g, "").split(",").map((x) => x.trim().split(" ")[0]!);
  const work: Work = {
    executable: f[0] === "true",
    readingReady: f[1] === "true",
    lost: f[2] === "true",
    silent: f[3] === "true",
    retirable: f[4] === "true",
    barrier: Number(f[5]),
    accruedBurn: BigInt(f[6]!),
  };
  const owed = BigInt(cast(m, "owed(address)(uint256)", KEEPER).split(" ")[0]!);
  // config().kind: the second field of the Config tuple
  const kind = Number(cast(m, "config()((address,uint8,address))").replace(/^\(|\)$/g, "").split(",")[1]!.trim());
  return { work, owed, kind };
}

const D = STAGING_DEPLOYMENT ? { ...STAGING_DEPLOYMENT, multicall3: INFRA.multicall3 } : null;

function liveRpc() {
  // the box's testnet limits, with a wider log span (the public endpoint answers 20,000-block ranges in one call)
  const limits = { ...LIMITS.testnet, maxLogSpan: 20_000, timeoutMs: 20_000, logsTimeoutMs: 30_000 };
  return bindRpc(new RpcClient([spec("testnet", RPC!, limits)], { userAgent: "sagitta-keeper-live-test", log: silentLogger, probeIntervalMs: 0 }), "keeper");
}

async function round() {
  const d = D!;
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const cap = captureLog();
  const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
  const rpc = liveRpc();
  const directory = new MarketDirectory({ factory: d.core.factory, registry: d.core.registry, fromBlock: STAGING_FIRST_LISTING_BLOCK, indexerDb: null });
  const keeper = new KeeperLoop({
    registry: new ChoreRegistry().register(
      ...marketChores({
        deployment: d,
        directory,
        chain: (ctx) => sdkChain({ rpc: ctx.rpc, deployment: d, chain: robinhoodTestnet, signal: ctx.signal }),
        // staging's policy: send whatever is due
        policy: { keeper: KEEPER, requireProfit: false, marginBps: 2_000, maxTickets: 64, maxSends: 16, minClaimWei: 0n, minCollectWei: 0n, feedTicketWei: 7n * 10n ** 15n },
      }),
    ),
    rpc,
    db,
    kv,
    log,
    alerts: new Alerts({ log, telegram: null, label: "testnet" }),
    dryRun: true,
    loopMs: 60_000,
    jitter: 0,
    roundGasCap: 10_000_000n,
    signer: {
      address: KEEPER,
      send: () => Promise.reject(new Error("the live test never sends")),
    },
  });
  const before = new Map([smoke.poolMarket, smoke.feedMarket].map((m) => [m.toLowerCase() as Address, castRead(m)]));
  const report: RoundReport = await keeper.runOnce();
  const after = new Map([smoke.poolMarket, smoke.feedMarket].map((m) => [m.toLowerCase() as Address, castRead(m)]));
  await keeper.stop();
  const markets = directory.list(kv);
  db.close();
  return { report, lines: cap.lines, markets, before, after };
}

const live = RPC && STAGING_DEPLOYMENT ? await round() : null;

describe.skipIf(!live)("live: one dry-run keeper round on testnet staging", () => {
  const { report, lines, markets, before, after } = live ?? ({} as NonNullable<typeof live>);

  test("finds both smoke markets from the factory's logs", () => {
    expect(markets).toContain(smoke.poolMarket.toLowerCase() as Address);
    expect(markets).toContain(smoke.feedMarket.toLowerCase() as Address);
    expect(report.chores.find((c) => c.name === "markets")?.note).toMatch(/markets via factory, scanned to \d+$/);
  }, LIVE_MS);

  test("every chore ran, and nothing was sent", () => {
    expect(report.chores.map((c) => `${c.name}:${c.outcome}`)).toEqual(["markets:ok", "retire:ok", "execute:ok", "deadlines:ok", "collect-fees:ok", "claim:ok"]);
    expect(report.chores.reduce((t, c) => t + c.sent, 0)).toBe(0);
    expect(report.dryRun).toBe(true);
  }, LIVE_MS);

  test("the round planned exactly what needsWork() and owed() say for the smoke markets", () => {
    // a market whose state moved during the round can't be checked; the smoke markets are quiet
    const steady = [...before.keys()].filter((m) => Bun.deepEquals(before.get(m), after.get(m)));
    expect(steady.length).toBe(2);
    const work = new Map(steady.map((m) => [m, before.get(m)!.work]));
    const kinds = new Map(steady.map((m) => [m, before.get(m)!.kind]));
    const p = plan(steady, work, kinds, { minCollectWei: 0n });
    const dry = (what: string, m: Address) => lines.some((l) => l.includes(`DRY ${what} ${short(m)}`) || (what === "claim" && l.includes("DRY claim") && l.includes(`from ${short(m)}`)));
    for (const m of steady) {
      expect(dry("retire", m), `retire ${m}`).toBe(p.retire.includes(m));
      expect(dry("execute", m), `execute ${m}`).toBe(p.execute.includes(m));
      expect(dry("collectFees", m), `collectFees ${m}`).toBe(p.collect.includes(m));
      expect(dry("claim", m), `claim ${m}`).toBe(before.get(m)!.owed > 0n);
    }
    console.log(
      `live keeper round: ${markets.length} markets; smoke plan ${JSON.stringify(p)}; owed ${[...before.values()].map((x) => x.owed).join(", ")}; notes ${report.chores.map((c) => `${c.name}: ${c.note ?? ""}`).join(" | ")}`,
    );
  }, LIVE_MS);

  test("each call the chores build simulates as needsWork() says, from the keeper, and estimates under the round's cap", async () => {
    const chain = sdkChain({ rpc: liveRpc(), deployment: D!, chain: robinhoodTestnet });
    const txc = txContext(D!);
    for (const m of [smoke.poolMarket, smoke.feedMarket].map((x) => x.toLowerCase() as Address)) {
      const { work, owed } = castRead(m);
      // the one advancing call the chores build (a ready reading included): execute(64, keeper)
      for (const call of ["execute"] as const) {
        const t = tx.execute(txc, { market: m, beneficiary: KEEPER, maxTickets: 64n });
        const sim = await chain.simulate(KEEPER, t);
        expect(sim.ok, `${call} ${m}`).toBe(true);
        if (!sim.ok) continue;
        const p = decodeFunctionResult({ abi: marketAbi, functionName: call, data: sim.data });
        // nothing executable: no ticket fills; a reading applies only when one is ready
        if (!work.executable && !work.lost) expect(p.tickets, `${call} ${m} tickets`).toBe(0n);
        if (!work.readingReady && !work.executable && !work.lost && !work.silent) expect(p.readings, `${call} ${m} readings`).toBe(0n);
        const gas = await chain.estimateGas(KEEPER, t);
        expect(gas > 21_000n && gas < 10_000_000n, `${call} ${m} gas ${gas}`).toBe(true);
      }
      const retire = await chain.simulate(KEEPER, tx.retire(txc, { market: m }));
      expect(retire.ok, `retire ${m}`).toBe(work.retirable);
      if (!retire.ok && !work.retirable) expect(retire.error?.name).toMatch(/NotRetired|WrongStatus/);
      const claim = await chain.simulate(KEEPER, tx.claim(txc, { market: m, to: KEEPER }));
      expect(claim.ok, `claim ${m}`).toBe(owed > 0n);
      if (!claim.ok) expect(claim.error?.name).toBe("NothingOwed");
      const fees = await chain.simulate(KEEPER, tx.collectFees(txc, { market: m }));
      expect(fees.ok && decodeFunctionResult({ abi: marketAbi, functionName: "collectFees", data: fees.data })).toBe(work.accruedBurn);
    }
  }, LIVE_MS);
});

