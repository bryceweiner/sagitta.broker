// The v4 ops around the lanes: the thin-pool watch and its pin batch, the Pons hooks' factory watch
// (src/keeper/watch.ts), the make-whole check, report and batch (src/keeper/makewhole.ts), and the governance alerts'
// words for the version-2 shapes (src/keeper/governance.ts). Fakes only; no network.

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PONS, QUOTE_TOKENS, UNISWAP } from "@sagitta/config";
import { forfeitOf, marketAbi, PROOF_FEE_DEFAULT, registryAbi, short, v4PoolOracleAbi } from "@sagitta/sdk";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, getAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { clock } from "../src/alerts/format";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { describeCall } from "../src/keeper/governance";
import type { ChoreContext } from "../src/keeper/loop";
import { checkForfeit, decodeForfeit, exportVerdicts, forfeitWatchChore, lostReport, madeWholeOf, markPaid, maxGap, mergeVerdicts, SCAN_STEP, ScanPaused, voidBatch, type MakeWholeChain } from "../src/keeper/makewhole";
import type { ProverChain } from "../src/keeper/v4chain";
import { ponsHooksChore, prebuiltPins, quoteSquatChore, squatVerdict } from "../src/keeper/watch";
import { opSalt, PIN_QUOTE_TAG } from "../src/listings/batch";
import { createLogger } from "../src/log";
import type { RpcLog } from "../src/rpc/logs";
import { tempDir } from "./fakes";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function ctxFor(o: { now?: () => number } = {}) {
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const log = createLogger({ sink: () => undefined, journald: false });
  const alerts: { level: string; text: string }[] = [];
  const a = new Alerts({ log, telegram: null, label: "test", dedupeMs: 0, tap: (x) => void alerts.push(x) });
  cleanups.push(() => db.close());
  const ctx = { chore: "t", lane: "t", dryRun: true, db, kv, log, alerts: a, signal: new AbortController().signal, roundGasCap: undefined, now: o.now ?? (() => 1_800_000_000_000) } as unknown as ChoreContext;
  return { ctx, db, kv, alerts };
}

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const lower = (a: string) => a.toLowerCase() as Address;

describe("the thin-pool watch (quote-squat)", () => {
  const COIN = A(0xc0);
  const USDG = getAddress(QUOTE_TOKENS.USDG);
  const THIN = A(0xd2);
  const DEEP = A(0xd1);
  const REG = A(0xe1);
  const TL = A(0xe2);

  test("the verdict: a pool SQUAT_RATIO times deeper than the bound one, unless the route is pinned elsewhere or bound to a v4 oracle", () => {
    const r = { coin: COIN, quote: USDG, bound: lower(THIN), pin: lower("0x0000000000000000000000000000000000000000"), pools: [{ pool: lower(THIN), fee: 10_000, depth: 100n }, { pool: lower(DEEP), fee: 3_000, depth: 5_000n }] };
    expect(squatVerdict(r, 10)).toEqual({ pool: lower(DEEP), fee: 3_000, depth: 5_000n, boundDepth: 100n });
    expect(squatVerdict(r, 100)).toBeNull();
    expect(squatVerdict({ ...r, pin: lower(DEEP) }, 10)).toBeNull();
    expect(squatVerdict({ ...r, bound: lower(A(0x0c)) }, 10)).toBeNull();
    expect(squatVerdict({ ...r, pools: [{ pool: lower(THIN), fee: 10_000, depth: 0n }, { pool: lower(DEEP), fee: 3_000, depth: 1n }] }, 10)).toBeNull();
    expect(squatVerdict({ ...r, pools: [{ pool: lower(THIN), fee: 10_000, depth: 0n }, { pool: lower(DEEP), fee: 3_000, depth: 10n }] }, 10)).not.toBeNull();
  });

  test("writes the pinQuotePool batch safe.ts checks (content salt, the timelock's delay) and alerts with its file and sha256, once a day", async () => {
    const t = tempDir();
    cleanups.push(() => t.cleanup());
    const { ctx, alerts, kv } = ctxFor();
    const Q96 = 1n << 96n;
    let deepLiquidity = 1_000_000n;
    let opState = 0;
    const chain = {
      async configs() {
        return new Map([[A(0xca), { oracle: THIN, proofFee: 0n, kind: 0, coin: lower(COIN), quote: lower(USDG) }]]);
      },
      async readContract<T>(address: Address, _abi: unknown, fn: string, args: readonly unknown[] = []): Promise<T> {
        const r = (v: unknown) => v as T;
        if (fn === "coinPoolFor") return r(THIN);
        if (fn === "pinnedPoolFor") return r("0x0000000000000000000000000000000000000000");
        if (fn === "getPool") return r(args[2] === 10_000 ? THIN : args[2] === 3_000 ? DEEP : "0x0000000000000000000000000000000000000000");
        if (fn === "slot0") return r([Q96]);
        if (fn === "liquidity") return r(address.toLowerCase() === THIN.toLowerCase() ? 1_000n : deepLiquidity);
        if (fn === "token0") return r(USDG);
        if (fn === "balanceOf") return r(10n ** 12n);
        if (fn === "getOperationState") return r(opState);
        if (fn === "getTimestamp") return r(1_900_000_000n);
        if (fn === "getMinDelay") return r(259_200n);
        throw new Error(`unexpected ${fn}`);
      },
    } as unknown as ProverChain;
    const chore = quoteSquatChore({ chain: () => chain, markets: () => [A(0xca)], registry: REG, timelock: TL, chainId: 4663, dataDir: t.dir, ratio: 10 });
    // two hourly samples are not enough (temporary liquidity cannot steer it): the third writes the batch
    expect((await chore.run(ctx))?.note).toContain("thin for 1 of 3 samples");
    expect((await chore.run(ctx))?.note).toContain("thin for 2 of 3 samples");
    expect(alerts.filter((a) => a.text.includes("a quote route is bound to a thin pool"))).toHaveLength(0);
    const first = await chore.run(ctx);
    const alert = alerts.find((a) => a.text.includes("a quote route is bound to a thin pool"))!;
    expect(first?.note).toContain("pin batch");
    expect(alert.level).toBe("warn");
    const file = /ready: (\S+\.safe\.json) \(sha256 ([0-9a-f]{64})\)/.exec(alert.text)!;
    const doc = JSON.parse(readFileSync(join(t.dir, "listings", file[1]!), "utf8")) as { chainId: string; createdAt: number; transactions: { to: string; data: Hex }[] };
    expect(doc.chainId).toBe("4663");
    expect(doc.transactions).toHaveLength(1);
    expect(doc.transactions[0]!.to).toBe(TL);
    const sched = decodeFunctionData({ abi: [{ type: "function", name: "schedule", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }], outputs: [] }], data: doc.transactions[0]!.data });
    const [target, , inner, , salt, delay] = sched.args as readonly [Address, bigint, Hex, Hex, Hex, bigint];
    expect(target).toBe(REG);
    expect(delay).toBe(259_200n);
    const call = decodeFunctionData({ abi: registryAbi, data: inner });
    expect(call.functionName).toBe("pinQuotePool");
    expect(call.args).toEqual([COIN, USDG, DEEP]);
    expect(salt).toBe(opSalt(PIN_QUOTE_TAG, [inner]));
    expect(alert.text).toContain("infra/box/deploy.sh listings pull");
    // once a day per route and pool
    await chore.run(ctx);
    expect(alerts.filter((a) => a.text.includes("a quote route is bound to a thin pool"))).toHaveLength(1);
    expect(Object.keys(kv.getJson<Record<string, number>>("squat.pins")!)).toHaveLength(1);
    // the deep pool's liquidity leaves: the written batch is withdrawn ("do NOT sign"), and governance no longer counts it
    deepLiquidity = 1_000n;
    await chore.run(ctx);
    expect(alerts.at(-1)!.text).toContain(`do NOT sign the pin batch ${file[1]}`);
    expect(prebuiltPins(kv).size).toBe(0);
    // again, but this time the owner signed it before the liquidity left: it is on the timelock, so the advice is to
    // cancel it (anyone can execute it once ready), paged again when it becomes ready, and nothing once it is cancelled
    deepLiquidity = 1_000_000n;
    for (let i = 0; i < 3; i++) await chore.run(ctx);
    opState = 1;
    deepLiquidity = 1_000n;
    const n = alerts.length;
    await chore.run(ctx);
    const cancel = alerts.slice(n).find((a) => a.text.includes("cancel the scheduled pin"))!;
    expect(cancel.level).toBe("error");
    expect(cancel.text).toMatch(/safe\.ts cancel --chain 4663 --id 0x[0-9a-f]{64}/);
    expect(alerts.slice(n).some((a) => a.text.includes("do NOT sign"))).toBe(false);
    await chore.run(ctx);
    expect(alerts.filter((a) => a.text.includes("cancel the scheduled pin"))).toHaveLength(1);
    opState = 2;
    await chore.run(ctx);
    expect(alerts.filter((a) => a.text.includes("cancel the scheduled pin"))).toHaveLength(2);
    expect(alerts.at(-1)!.text).toContain("It is ready now");
    opState = 0;
    const m = alerts.length;
    await chore.run(ctx);
    expect(alerts.slice(m).filter((a) => a.text.includes("pin"))).toHaveLength(0);
  });

  test("the box's opSalt is safe.ts's (lib/batch.ts): the same bytes at bump 0 and 1", () => {
    const p = "0x1234" as Hex;
    const content = keccak256(encodeAbiParameters([{ type: "bytes[]" }], [[p]]));
    const tag = keccak256(toBytes(PIN_QUOTE_TAG));
    expect(opSalt(PIN_QUOTE_TAG, [p])).toBe(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [tag, content])));
    expect(opSalt(PIN_QUOTE_TAG, [p], 1)).toBe(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }], [tag, content, 1n])));
  });
});

describe("the Pons hooks' factory (pons-hooks)", () => {
  test("a hook naming another factory pages once; its return is told", async () => {
    const { ctx, alerts } = ctxFor();
    const moved = A(0xbad);
    let factoryA: string = PONS.v2.stacks[0]!.factory;
    const chain = {
      async readContract<T>(address: Address): Promise<T> {
        return (address.toLowerCase() === PONS.v2.stacks[0]!.hook.toLowerCase() ? factoryA : PONS.v2.stacks[1]!.factory) as T;
      },
    } as unknown as ProverChain;
    const chore = ponsHooksChore({ chain: () => chain });
    await chore.run(ctx);
    expect(alerts).toEqual([]);
    factoryA = moved;
    await chore.run(ctx);
    await chore.run(ctx);
    expect(alerts.filter((a) => a.level === "error")).toHaveLength(1);
    expect(alerts[0]!.text).toContain("Action needed: Pons stack A's hook now points at another factory");
    expect(alerts[0]!.text).toContain(`Its hook ${short(PONS.v2.stacks[0]!.hook)} names factory ${short(moved)}`);
    factoryA = PONS.v2.stacks[0]!.factory;
    await chore.run(ctx);
    expect(alerts.at(-1)).toMatchObject({ level: "info", kind: "resolved" });
  });
});

describe("make-whole (keeper/makewhole.ts)", () => {
  const MARKET = lower(A(0xca));
  const ORACLE = lower(A(0x0c));
  const OWNER = lower(A(0x01));
  const RECIPIENT = lower(A(0x02));
  const REFUND = lower(A(0x03));
  const TAU = 1_800_000_101;

  const HOUSE = lower(A(0xbeef));
  /**
   * A chain of blocks at 10 a second from block 1,000 (ts 1,800,000,000), with an optional gap, and its logs. The later
   * reading's transaction is sent by `sentBy` (default the house's key) and names `beneficiary` as its poster.
   */
  function chain(o: { gapAt?: number; gapS?: number; sentBy?: Address; beneficiary?: Address } = {}): MakeWholeChain {
    const ts = (n: number) => 1_800_000_000 + Math.floor((n - 1_000) / 10) + (o.gapAt !== undefined && n >= o.gapAt ? (o.gapS ?? 0) : 0);
    const committed: RpcLog = {
      address: MARKET,
      topics: encodeEventTopics({ abi: marketAbi, eventName: "Committed", args: { id: 7n, owner: OWNER, recipient: RECIPIENT } }) as Hex[],
      data: "0x",
      blockNumber: "0x7d0",
      blockHash: "0x00",
      logIndex: "0x0",
      transactionHash: "0x01",
      transactionIndex: "0x0",
    };
    const later: RpcLog = {
      address: ORACLE,
      topics: encodeEventTopics({ abi: v4PoolOracleAbi, eventName: "ReadingPosted", args: { tau: TAU + 60, poster: o.beneficiary ?? HOUSE } }) as Hex[],
      data: "0x",
      blockNumber: "0xbb8",
      blockHash: "0x00",
      logIndex: "0x0",
      transactionHash: "0x02",
      transactionIndex: "0x0",
    };
    return {
      head: async () => 10_000,
      logs: async (f) => (f.address === MARKET ? [committed] : f.address === ORACLE ? [later] : []),
      blockTs: async (n) => ts(n),
      txFrom: async (h) => (h === "0x02" ? (o.sentBy ?? HOUSE) : null),
    };
  }
  const forfeit = { market: MARKET, ticket: 7, ethToBurn: 2_120_000_000_000_000n, sharesForfeited: 0n, proofFee: 120_000_000_000_000n, block: 3_500, logIndex: 0, tx: `0x${"ab".repeat(32)}` as Hex };

  function seed(db: import("bun:sqlite").Database, o: { target?: boolean } = {}) {
    db.query("INSERT INTO proof_ticket (market, ticket, oracle, tau, commit_time, kind, side, amount, recipient, refund_to, seen_at, seen_block) VALUES (?, 7, ?, ?, ?, 0, 0, '100000000000000000', ?, ?, 0, 2000)").run(MARKET, ORACLE, TAU, TAU - 1, RECIPIENT, REFUND);
    if (o.target !== false) db.query("INSERT INTO proof_target (oracle, tau, kind, markets, role, seen_at, error) VALUES (?, ?, 'ticket', '[]', 'primary', 0, 'fetch: timeout')").run(ORACLE, TAU);
  }

  test("eligible: the house had it due and missed it, every later reading was sent by a house key, the chain kept producing blocks", async () => {
    const { db } = ctxFor();
    seed(db);
    const c = await checkForfeit(db, chain(), forfeit, { house: [HOUSE] });
    expect(c).toMatchObject({ verdict: "eligible", tau: TAU, owner: OWNER, recipient: RECIPIENT, refundTo: REFUND });
    expect(c.reason).toContain("fetch: timeout");
    // the commit block came from the commit time (ts TAU - 1 is blocks 2,000-2,009)
    expect(c.detail.commit_block).toBe(2_000);
  });

  test("Elysium (memecoins M4): a Montra market's Lost reading forfeits ceil 2% of the mint plus the 2.4e14 wei proof fee, classified, paged and batched in HYPE", async () => {
    const t = tempDir();
    cleanups.push(() => t.cleanup());
    const { ctx, db, alerts } = ctxFor();
    seed(db);
    // the seeded 0.1 HYPE mint at the Registry's default proof fee on Elysium: Forfeited.ethToBurn = forfeitOf(gross, fee)
    const ely = { ...forfeit, ethToBurn: forfeitOf(100_000_000_000_000_000n, PROOF_FEE_DEFAULT), proofFee: PROOF_FEE_DEFAULT };
    expect([ely.ethToBurn, ely.proofFee]).toEqual([2_240_000_000_000_000n, 240_000_000_000_000n]);
    const log: RpcLog = {
      address: MARKET,
      topics: encodeEventTopics({ abi: marketAbi, eventName: "Forfeited", args: { id: 7n } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [ely.ethToBurn, 0n, ely.proofFee]),
      blockNumber: "0xdac",
      blockHash: "0x00",
      logIndex: "0x0",
      transactionHash: ely.tx,
      transactionIndex: "0x0",
    };
    expect(decodeForfeit(log)).toMatchObject({ market: MARKET, ticket: 7, ethToBurn: ely.ethToBurn, proofFee: PROOF_FEE_DEFAULT, sharesForfeited: 0n });
    // the house had second TAU due and missed it; the later reading was the house's: eligible
    expect((await checkForfeit(db, chain(), ely, { house: [HOUSE] })).verdict).toBe("eligible");
    const c0 = chain();
    const c = { ...c0, logs: async (f: Parameters<MakeWholeChain["logs"]>[0]) => (Array.isArray(f.address) ? [log] : c0.logs(f)) };
    await forfeitWatchChore({ markets: () => [MARKET], chain: () => c, fromBlock: 1_000, house: [HOUSE] }).run(ctx);
    const page = alerts.find((a) => a.text.includes("a ticket was refunded less its forfeit"))!;
    expect(page.text).toContain("so 0.00224 HYPE went to the burn (proof fee 0.00024 HYPE included)");
    expect(page.text).toContain("Verdict: eligible");
    expect(page.text).not.toMatch(/\bETH\b/);
    // the treasury batch on Elysium's chain, its amount the forfeit in wei of HYPE
    const r = lostReport(db, { since: 0, treasury: A(0x5afe), chainId: 99_901, outDir: t.dir, now: 1_800_100_000_000 });
    expect([r.eligible.length, r.totalWei]).toEqual([1, ely.ethToBurn]);
    const doc = JSON.parse(readFileSync(r.batchFile!, "utf8")) as { chainId: number; forfeits: { ethToBurn: string }[] };
    expect([doc.chainId, doc.forfeits[0]!.ethToBurn]).toEqual([99_901, "2240000000000000"]);
    expect(readFileSync(r.reportFile, "utf8")).toContain("0.00224 HYPE");
  });

  test("review, never an automatic no: a later reading sent by the ticket's own wallet (a self-proof or a cherry-pick), or by a third party", async () => {
    const { db } = ctxFor();
    seed(db);
    const own = await checkForfeit(db, chain({ sentBy: OWNER }), forfeit, { house: [HOUSE] });
    expect(own.verdict).toBe("review");
    expect(own.reason).toContain("the ticket's own wallet");
    const other = await checkForfeit(db, chain({ sentBy: lower(A(0xaa)) }), forfeit, { house: [HOUSE] });
    expect(other.verdict).toBe("review");
    expect(other.reason).toContain("not a house keeper");
    // the beneficiary argument decides nothing: the house's key naming the owner as poster is still the house's reading
    expect((await checkForfeit(db, chain({ beneficiary: OWNER }), forfeit, { house: [HOUSE] })).verdict).toBe("eligible");
  });

  test("halt: a gap of a minute or more between blocks inside the window; unseen: this box never saw the commit", async () => {
    const { db } = ctxFor();
    seed(db);
    // block 2,050 (ts TAU + ~4) and on are 90 s later than the 10-a-second rate
    const c = await checkForfeit(db, chain({ gapAt: 2_050, gapS: 90 }), forfeit, { house: [HOUSE] });
    expect(c.verdict).toBe("halt");
    const { db: empty } = ctxFor();
    expect((await checkForfeit(empty, chain(), forfeit)).verdict).toBe("unseen");
  });

  test("a long reading scan pauses past its deadline and resumes where it stopped, to the same verdict", async () => {
    const { db } = ctxFor();
    seed(db);
    const far = { ...forfeit, block: 2_000 + 3 * SCAN_STEP }; // executed long after its commit: several scan steps
    let t = 0;
    const paused = await checkForfeit(db, chain(), far, { house: [HOUSE], deadline: 1, now: () => t++ }).catch((e: unknown) => e);
    expect(paused).toBeInstanceOf(ScanPaused);
    const p = paused as ScanPaused;
    expect(p.next).toBeGreaterThan(2_000);
    const c = await checkForfeit(db, chain(), far, { house: [HOUSE], resume: { next: p.next, later: p.later } });
    expect(c.verdict).toBe((await checkForfeit(db, chain(), far, { house: [HOUSE] })).verdict);
  });

  test("maxGap bisects only wide segments", async () => {
    const ts = (n: number) => (n < 500 ? n : n + 100);
    let reads = 0;
    const gap = await maxGap({ blockTs: async (n) => (reads++, ts(n)) }, 0, 1_000, 60);
    expect(gap).toBe(101);
    expect(reads).toBeLessThan(80);
  });

  test("the watch pages each Forfeited with its verdict and records it; lost-report writes the treasury batch; paid shows as made whole", async () => {
    const t = tempDir();
    cleanups.push(() => t.cleanup());
    const { ctx, db, alerts } = ctxFor();
    seed(db);
    const c0 = chain();
    const log: RpcLog = {
      address: MARKET,
      topics: encodeEventTopics({ abi: marketAbi, eventName: "Forfeited", args: { id: 7n } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [forfeit.ethToBurn, 0n, forfeit.proofFee]),
      blockNumber: "0xdac",
      blockHash: "0x00",
      logIndex: "0x0",
      transactionHash: forfeit.tx,
      transactionIndex: "0x0",
    };
    const c = { ...c0, logs: async (f: Parameters<MakeWholeChain["logs"]>[0]) => (Array.isArray(f.address) ? [log] : c0.logs(f)) };
    await forfeitWatchChore({ markets: () => [MARKET], chain: () => c, fromBlock: 1_000, house: [HOUSE] }).run(ctx);
    const page = alerts.find((a) => a.text.includes("a ticket was refunded less its forfeit"))!;
    expect(page.level).toBe("error");
    expect(page.text).toContain(`Action needed: a ticket was refunded less its forfeit: market ${short(getAddress(MARKET))}, ticket 7`);
    expect(page.text).toContain(`Its price for ${clock(TAU)} was not proven in its 120 s window`);
    expect(page.text).toContain(`The committer ${short(OWNER)} was refunded to ${short(REFUND)} less the forfeit. Verdict: eligible,`);
    expect(page.text).toContain("The house pays it back: it goes into the weekly make-whole batch");
    const r = lostReport(db, { since: 0, treasury: A(0x5afe), chainId: 4663, outDir: t.dir, now: 1_800_100_000_000 });
    expect(r.eligible).toHaveLength(1);
    expect(r.totalWei).toBe(forfeit.ethToBurn);
    // the forfeits file the Mac's safe.ts make-whole reads again from the chain: never a transaction to sign
    const doc = JSON.parse(readFileSync(r.batchFile!, "utf8")) as { kind: string; version: number; chainId: number; treasury: string; forfeits: { market: string; ticket: number; tx: string; refundTo: string; ethToBurn: string }[] };
    expect([doc.kind, doc.version, doc.chainId, doc.treasury]).toEqual(["sagitta-make-whole", 1, 4663, A(0x5afe)]);
    expect(doc.forfeits).toEqual([expect.objectContaining({ market: getAddress(MARKET), ticket: 7, tx: forfeit.tx, refundTo: getAddress(REFUND), ethToBurn: forfeit.ethToBurn.toString() })]);
    expect("transactions" in doc).toBe(false);
    // a file never signed is reopened, and the next report takes its rows again
    expect(voidBatch(db, r.batchFile!)).toBe(1);
    const again = lostReport(db, { since: 0, treasury: A(0x5afe), chainId: 4663, outDir: t.dir, now: 1_800_100_001_000 });
    expect(again.eligible).toHaveLength(1);
    expect(again.unpaid).toEqual([]);
    Object.assign(r, { batchFile: again.batchFile });
    expect(readFileSync(r.reportFile, "utf8")).toContain("Eligible: 1");
    // proposed: not in the next report; paid: made whole, with the amount, time and transaction
    expect(lostReport(db, { since: 0, treasury: A(0x5afe), chainId: 4663, outDir: t.dir, now: 1_800_100_000_001 }).eligible).toHaveLength(0);
    expect(madeWholeOf(db)(MARKET, 7)).toBeNull();
    const sig = `0x${"cd".repeat(32)}` as Hex;
    expect(markPaid(db, r.batchFile!, sig, 1_800_200_000)).toBe(1);
    expect(madeWholeOf(db)(MARKET.toUpperCase().replace("0X", "0x"), 7n)).toEqual({ eth: forfeit.ethToBurn.toString(), at: 1_800_200_000, sig });
    expect(exportVerdicts(db, 0)).toHaveLength(1);
  });

  test("never paid twice: a forfeit the other box proposed or paid is left out of this box's batch; the standby warns while the keeper box is alive", async () => {
    const t = tempDir();
    cleanups.push(() => t.cleanup());
    const { ctx, db, alerts } = ctxFor();
    seed(db);
    const c0 = chain();
    const log: RpcLog = {
      address: MARKET,
      topics: encodeEventTopics({ abi: marketAbi, eventName: "Forfeited", args: { id: 7n } }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [forfeit.ethToBurn, 0n, forfeit.proofFee]),
      blockNumber: "0xdac",
      blockHash: "0x00",
      logIndex: "0x0",
      transactionHash: forfeit.tx,
      transactionIndex: "0x0",
    };
    const c = { ...c0, logs: async (f: Parameters<MakeWholeChain["logs"]>[0]) => (Array.isArray(f.address) ? [log] : c0.logs(f)) };
    await forfeitWatchChore({ markets: () => [MARKET], chain: () => c, fromBlock: 1_000, house: [HOUSE], escalate: () => false }).run(ctx);
    const standby = alerts.find((a) => a.text.includes("a ticket was refunded less its forfeit"))!;
    expect(standby).toMatchObject({ level: "warn" });
    expect(standby.text).toContain("This is the standby: the keeper box looks alive and pages it.");
    const mine = exportVerdicts(db, 0);
    const peer = mine.map((r) => ({ ...r, status: "proposed" }));
    const r = lostReport(db, { since: 0, treasury: A(0x5afe), chainId: 4663, outDir: t.dir, now: 1_800_100_000_000, peer });
    expect(r.eligible).toHaveLength(0);
    expect(r.byPeer).toHaveLength(1);
    expect(r.batchFile).toBeNull();
  });

  test("the two boxes' verdicts merge: a seen post wins, then a halt, then review, then eligible; unseen by both goes to review, never an automatic no", () => {
    const e = { verdict: "eligible" as const, reason: "e" };
    const rv = { verdict: "review" as const, reason: "r" };
    expect(mergeVerdicts(e, rv)).toEqual(rv);
    const i = { verdict: "ineligible" as const, reason: "i" };
    const h = { verdict: "halt" as const, reason: "h" };
    const u = { verdict: "unseen" as const, reason: "u" };
    expect(mergeVerdicts(u, e)).toEqual(e);
    expect(mergeVerdicts(e, i)).toEqual(i);
    expect(mergeVerdicts(e, h)).toEqual(h);
    expect(mergeVerdicts(u, undefined).verdict).toBe("review");
    expect(mergeVerdicts(u, u).verdict).toBe("review");
  });
});

describe("governance: the version-2 shapes in words", () => {
  const o = { timelock: A(0x71), registry: A(0x72), burnVault: A(0x73), v4Factory: A(0x74) };
  const feeds = { signerSet: null, facts: new Map(), burnRule: 6n * 10n ** 15n, pins: new Set([`${A(0xc0)}:${QUOTE_TOKENS.USDG}:${A(0xd1)}`.toLowerCase()]) };
  const reg = (fn: string, args: readonly unknown[]) => describeCall(o, o.registry, encodeFunctionData({ abi: registryAbi, functionName: fn, args } as never), feeds);
  const vault = (fn: string, args: readonly unknown[]) =>
    describeCall(o, o.burnVault, encodeFunctionData({ abi: [{ type: "function", name: fn, stateMutability: "nonpayable", inputs: [{ type: fn === "setMaxSpend" ? "uint256" : "address" }], outputs: [] }], functionName: fn, args } as never), feeds);

  test("addVersion, setQuote, setProofFee and the pins: a plain warning when they are the expected shapes, critical otherwise", () => {
    expect(reg("addVersion", [o.v4Factory])).toMatchObject({ critical: false });
    expect(reg("addVersion", [A(0x99)])).toMatchObject({ critical: true });
    expect(reg("setQuote", [getAddress(QUOTE_TOKENS.USDG), true]).note).toContain("USDG listable");
    expect(reg("setQuote", [A(0x99), true])).toMatchObject({ critical: true });
    // Elysium's bounds, in wei of HYPE: [2.4e14, 1e16], each edge in, the wei past it out
    expect(reg("setProofFee", [24n * 10n ** 13n])).toMatchObject({ critical: false });
    expect(reg("setProofFee", [10n ** 16n])).toMatchObject({ critical: false });
    expect(reg("setProofFee", [24n * 10n ** 13n - 1n])).toMatchObject({ critical: true });
    expect(reg("setProofFee", [10n ** 16n + 1n])).toMatchObject({ critical: true });
    const pin = reg("pinQuotePool", [A(0xc0), getAddress(QUOTE_TOKENS.USDG), A(0xd1)]);
    expect(pin).toMatchObject({ critical: false });
    expect(pin.note).toContain("the box's thin-pool watch prebuilt this pin");
    // any other pin moves a route's every market: critical
    const foreign = reg("pinQuotePool", [A(0xc0), getAddress(QUOTE_TOKENS.USDG), A(0xd9)]);
    expect(foreign).toMatchObject({ critical: true });
    expect(foreign.note).toContain("NOT a pin the box's thin-pool watch prebuilt");
    expect(reg("pinPool", [A(0xc0), A(0xd9)])).toMatchObject({ critical: true });
  });

  test("every BurnVault call is critical, in words: a burn module change, the burn stop, setMaxSpend against the depth rule", () => {
    expect(vault("setBurner", ["0x0000000000000000000000000000000000000000"])).toMatchObject({ critical: true });
    expect(vault("setBurner", ["0x0000000000000000000000000000000000000000"]).note).toContain("The burn stop");
    // set once (on Elysium the launch setup set it); a module change is the switch-on or a new burner batch
    expect(vault("setToken", [A(0x55)]).note).toContain("The token the vault buys and burns (set once");
    expect(vault("setBurner", [A(0x56)]).note).toContain("the switch-on, or a new burner batch");
    expect(vault("setPriceSource", [A(0x57)]).note).toContain("the price source that floors every burn");
    expect(vault("setMaxSpend", [7n * 10n ** 15n]).note).toContain("refused at the 15 bp cap");
    expect(vault("setMaxSpend", [5n * 10n ** 15n]).note).toContain("within the locked-depth rule of 0.006 HYPE");
    expect(vault("setMaxSpend", [7n * 10n ** 15n]).note).toContain("ABOVE the locked-depth rule");
    expect(vault("setMaxSpend", [5n * 10n ** 15n])).toMatchObject({ critical: true });
    void UNISWAP;
  });
});
