// The relay's chores on the keeper loop (keeper/relay.ts, keeper/watchdog.ts, keeper/sentinel.ts): the relay posts the
// rounds waiting tickets need, on demand, a last chance tipped, the standby only after the primary's turn; the watchdog
// recomputes every posted round from its source and, on a mismatch, the sentinel removes the signer the post's own
// signatures name and pauses new mints; and the market chores weigh a Feed execute's bounty against its post too.

import { afterEach, describe, expect, test } from "bun:test";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { MarketKind, packSignatures, postDigest, READING_FLAGS, registryAbi, relayedFeedAbi, signerSetAbi, sourceOf, type Work } from "@sagitta/sdk";
import { type Address, decodeFunctionData, encodeFunctionData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Alerts } from "../src/alerts/alerts";
import type { AlertText } from "../src/alerts/format";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop, type Signer, type TxIntent } from "../src/keeper/loop";
import { LAST_CHANCE_S, POST_GAS_LIMIT, RELAY_LANE, relayChores, STALL_MS, STANDBY_DELAY_S, type RelayChain } from "../src/keeper/relay";
import { pauseTarget, SCOPE, Sentinel, SENTINEL_LOW_WEI, SENTINEL_WATCH_MS, sentinelWatchChore } from "../src/keeper/sentinel";
import { liveWatchChain, POSTED, signersOfPost, undoCommands, WATCH_BUDGET_MS, WATCH_SAFE_LAG, WATCH_WINDOW_BLOCKS, watchdogChores, type PostedRound, type WatchChain } from "../src/keeper/watchdog";
import { worthIt } from "../src/keeper/work";
import { createLogger, silentLogger } from "../src/log";
import type { IssuerReader } from "../src/signer/actions";
import type { SignerApi } from "../src/signer/client";
import type { FeedRound, MarketWait } from "../src/signer/chain";
import type { AuditEntry, SignResponse } from "../src/signer/protocol";
import { fakeIssuer, timeOf } from "./issuer";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const SIGNER = privateKeyToAccount(SIGNER_KEY).address;
const KEEPER = "0x00000000000000000000000000000000000000aa" as Address;
const PEER = "0x00000000000000000000000000000000000000ab" as Address;
const SET = "0x0000000000000000000000000000000000005e75" as Address;
const REGISTRY = "0x0000000000000000000000000000000000000e91" as Address;
const FEED = "0x000000000000000000000000000000000000fee0" as Address;
const MARKET = "0x00000000000000000000000000000000000000b1" as Address;
const CHAIN = 99_901;
const NOW_S = timeOf(10_000_000n);
const XSTOCK = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks")!.mint;
const SOL_FEED = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;

/**
 * A keeper loop around `chores`, sending through a fake signer that records each intent and mines it. `box` gives it
 * another loop's database and kv: one box's state, as `cli.ts keeper-once` shares the unit's.
 */
function loop(chores: ReturnType<typeof relayChores>, o: { dryRun?: boolean; now?: () => number; rpc?: unknown; resolved?: boolean; box?: { db: ReturnType<typeof openDatabase>; kv: Kv } } = {}) {
  const db = o.box?.db ?? openDatabase(":memory:");
  if (!o.box) migrate(db, "box", BOX_MIGRATIONS);
  const kv = o.box?.kv ?? new Kv(db);
  const alerts: AlertText[] = [];
  const log = createLogger({ level: "error", sink: () => {} });
  const a = new Alerts({ log, telegram: null, label: "mainnet" });
  for (const level of ["warn", "error", "info", ...(o.resolved ? (["resolved"] as const) : [])] as const) (a as unknown as Record<string, (t: AlertText) => void>)[level] = (t: AlertText) => void alerts.push(t);
  const sent: TxIntent[] = [];
  const signer: Signer = { address: KEEPER, send: async (tx) => (sent.push(tx), `0x${"11".repeat(32)}` as Hex) };
  const keeper = new KeeperLoop({ registry: new ChoreRegistry().register(...chores), rpc: (o.rpc ?? {}) as never, db, kv, log: silentLogger, alerts: a, dryRun: o.dryRun ?? false, loopMs: 60_000, signer, minLoopMs: 10, jitter: 0, ...(o.now ? { now: o.now } : {}) });
  // a loop on another's database stops before that database closes
  if (o.box) cleanups.unshift(() => keeper.stop());
  else cleanups.push(() => keeper.stop(), () => db.close());
  return { keeper, sent, alerts, kv, db };
}

/** A relay chain: one Feed market on FEED with a barrier, the feed's rounds, Elysium's clock. */
function relayChain(o: { barrier: number; rounds?: FeedRound[]; account?: string; decimals?: number; tip?: number }): RelayChain & { rounds: FeedRound[] } {
  const rounds = o.rounds ?? [];
  const work: Work = { executable: false, readingReady: false, lost: false, silent: false, retirable: false, barrier: o.barrier, accruedBurn: 0n };
  return {
    rounds,
    work: async (markets) => new Map(markets.map((m) => [m, work])),
    feed: async (feed) => ({ feed, owner: SET, source: sourceOf(o.account ?? XSTOCK), decimals: o.decimals ?? 18, latest: rounds.at(-1) ?? null }),
    round: async (_f, n) => rounds[Number(n) - 1] ?? null,
    tipTime: async () => o.tip ?? NOW_S,
  };
}

/** A signer that signs whatever round it is given (the relay chore does not judge rounds: the signer does). */
function fakeSigner(round: { answer: bigint; observedAt: number; ref: bigint; flags: number } | null, refused: SignResponse["refused"] = []): SignerApi & { asked: unknown[]; hotCalls: unknown[] } {
  const asked: unknown[] = [];
  const hotCalls: unknown[] = [];
  const answer = async (req: { feed: string; poster: string; dryRun?: boolean }): Promise<SignResponse> => {
    asked.push(req);
    if (!round) return { signer: SIGNER, feed: req.feed, chainId: CHAIN, poster: req.poster, round: null, digest: null, signature: null, refused };
    const digest = postDigest({ feed: req.feed as Address, chainId: CHAIN, ...round, poster: req.poster as Address });
    const signature = req.dryRun ? null : await privateKeyToAccount(SIGNER_KEY).sign({ hash: digest });
    return { signer: SIGNER, feed: req.feed, chainId: CHAIN, poster: req.poster, round: { answer: round.answer.toString(), observedAt: round.observedAt, ref: round.ref.toString(), flags: round.flags }, digest, signature, refused: [] };
  };
  return {
    asked,
    hotCalls,
    stock: (r) => answer(r),
    feed: (r) => answer(r),
    hype: (r) => answer(r),
    pool: (r) => answer(r),
    poolLog: async () => [],
    ponsMark: async () => null,
    hot: async (mints, feeds) => void hotCalls.push([mints, feeds]),
    log: async () => [],
    sample: async () => ({ sample: null, before: null, after: null }),
    observed: async () => ({ round: null }),
    health: async () => ({ ok: true, signer: SIGNER, role: "primary", chainId: CHAIN, tips: null, sampled: 0, hot: 0, feeds: 0 }),
  } as SignerApi & { asked: unknown[]; hotCalls: unknown[] };
}

const decodePost = (data: Hex) => decodeFunctionData({ abi: relayedFeedAbi, data }).args as readonly [bigint, number, bigint, number, Hex];

describe("the relay chore", () => {
  test("posts the round a waiting ticket needs: asked of the signer for the keeper, posted at once to the feed", async () => {
    const round = { answer: 391_052_500_000_000_000_000n, observedAt: NOW_S - 38, ref: 468_197_806n, flags: 0 };
    const signer = fakeSigner(round);
    const { keeper, sent } = loop(relayChores({ keeper: KEEPER, role: "primary", signer, chain: () => relayChain({ barrier: NOW_S - 100 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 100_000_000n }));
    const r = await keeper.runLane(RELAY_LANE);
    expect(r?.ok).toBe(true);
    expect(signer.asked).toEqual([{ kind: "stock", feed: FEED, poster: KEEPER, dryRun: false }]);
    expect(signer.hotCalls).toEqual([[[XSTOCK], []]]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: FEED, gas: POST_GAS_LIMIT });
    expect(sent[0]!.tipWei).toBeUndefined();
    const [answer, observedAt, ref, flags, sigs] = decodePost(sent[0]!.data);
    expect({ answer, observedAt, ref, flags }).toEqual(round);
    expect(sigs).toHaveLength(2 + 130);
  });

  test("a round near the end of its 60 s window is a last chance: it must land, and it tips", async () => {
    const round = { answer: 5n, observedAt: NOW_S - 45, ref: 1n, flags: 0 };
    const { keeper, sent } = loop(relayChores({ keeper: KEEPER, role: "primary", signer: fakeSigner(round), chain: () => relayChain({ barrier: NOW_S - 106 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 100_000_000n }));
    await keeper.runLane(RELAY_LANE);
    expect(BigInt(NOW_S) + LAST_CHANCE_S).toBe(BigInt(round.observedAt) + 60n);
    expect(sent[0]).toMatchObject({ tipWei: 100_000_000n });
  });

  test("the last chance is judged by the chain's clock when the round is sent, not when the run began", async () => {
    // the asks before it took 20 s: a round with 32 s of its window left at the run's start has 12 s left when sent
    const round = { answer: 5n, observedAt: NOW_S - 28, ref: 1n, flags: 0 };
    let reads = 0;
    const chain: RelayChain = { ...relayChain({ barrier: NOW_S - 100 }), tipTime: async () => (reads++ === 0 ? NOW_S : NOW_S + 20) };
    const { keeper, sent } = loop(relayChores({ keeper: KEEPER, role: "primary", signer: fakeSigner(round), chain: () => chain, feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 100_000_000n }));
    await keeper.runLane(RELAY_LANE);
    expect(reads).toBe(2);
    // the last chance's tip (it must land, too)
    expect(sent[0]).toMatchObject({ tipWei: 100_000_000n });
  });

  test("nothing to post: no ticket waits, a round past the threshold is on the feed, or the threshold is still ahead", async () => {
    const signer = fakeSigner({ answer: 1n, observedAt: NOW_S - 1, ref: 1n, flags: 0 });
    const run = async (chain: RelayChain) => {
      const { keeper, sent } = loop(relayChores({ keeper: KEEPER, role: "primary", signer, chain: () => chain, feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n }));
      await keeper.runLane(RELAY_LANE);
      return sent.length;
    };
    expect(await run(relayChain({ barrier: 0 }))).toBe(0);
    expect(await run(relayChain({ barrier: NOW_S - 100, rounds: [{ n: 1n, answer: 1n, observedAt: NOW_S - 30, postedAt: NOW_S - 29, ref: 9n, flags: 0 }] }))).toBe(0);
    expect(await run(relayChain({ barrier: NOW_S - 30 }))).toBe(0);
    expect(signer.asked).toHaveLength(0);
    // a closure round past the threshold matures nothing: the next round is asked for
    expect(await run(relayChain({ barrier: NOW_S - 100, rounds: [{ n: 1n, answer: 1n, observedAt: NOW_S - 30, postedAt: NOW_S - 29, ref: 9n, flags: READING_FLAGS.CLOSURE }] }))).toBe(1);
  });

  test("the standby asks only once a threshold has gone its delay past the chain's clock unreached, but samples the token from the threshold", async () => {
    const signer = fakeSigner({ answer: 1n, observedAt: NOW_S - 2, ref: 1n, flags: 0 });
    const early = loop(relayChores({ keeper: PEER, role: "standby", signer, chain: () => relayChain({ barrier: NOW_S - 61 - Number(STANDBY_DELAY_S) + 5 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n }));
    await early.keeper.runLane(RELAY_LANE);
    expect(early.sent).toHaveLength(0);
    expect(signer.asked).toEqual([]);
    // named hot from the threshold on, as the primary's is, so the standby's watchdog holds its own samples around the
    // primary's round (E4 fix round 5); before the threshold, nothing is named
    expect(signer.hotCalls).toEqual([[[XSTOCK], []]]);
    const before = fakeSigner(null);
    await loop(relayChores({ keeper: PEER, role: "standby", signer: before, chain: () => relayChain({ barrier: NOW_S - 30 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n })).keeper.runLane(RELAY_LANE);
    expect(before.hotCalls.flat(2)).toEqual([]);
    const late = loop(relayChores({ keeper: PEER, role: "standby", signer, chain: () => relayChain({ barrier: NOW_S - 61 - Number(STANDBY_DELAY_S) }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n }));
    await late.keeper.runLane(RELAY_LANE);
    expect(late.sent).toHaveLength(1);
  });

  test("a copied round is asked of the copy path; a dry run plans the post with a placeholder signature", async () => {
    const signer = fakeSigner({ answer: 14_000_000_000n, observedAt: NOW_S - 20, ref: 77n, flags: READING_FLAGS.STEP });
    const { keeper } = loop(relayChores({ keeper: KEEPER, role: "primary", signer, chain: () => relayChain({ barrier: NOW_S - 100, account: SOL_FEED.feed, decimals: 8 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n }), { dryRun: true });
    const r = await keeper.runLane(RELAY_LANE);
    expect(r?.chores[0]?.note).toContain("1 rounds posted");
    expect(signer.asked).toEqual([{ kind: "feed", feed: FEED, poster: KEEPER, dryRun: true }]);
  });

  test("a feed whose every ask is refused for STALL_MS for a reason that does not come by itself pages, hourly", async () => {
    let now = NOW_S * 1000;
    const signer = fakeSigner(null, [{ why: "the chain did not read: down", cause: "rpc" }]);
    const { keeper, alerts } = loop(relayChores({ keeper: KEEPER, role: "primary", signer, chain: () => relayChain({ barrier: NOW_S - 100 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n }), { now: () => now });
    await keeper.runLane(RELAY_LANE);
    expect(alerts).toHaveLength(0);
    now += STALL_MS + 1;
    await keeper.runLane(RELAY_LANE);
    expect(alerts.map((a) => a.headline)).toEqual([expect.stringContaining("refused every round of a relayed feed")]);
    now += 60_000;
    await keeper.runLane(RELAY_LANE);
    expect(alerts).toHaveLength(1);
  });

  test("a token refused for issuance its issuer's tracked authorities did not sign pages once it lasts, naming the remedy: the mint listed for the mint walk on that signer", async () => {
    let now = NOW_S * 1000;
    const why = `the mint ${XSTOCK}'s supply rose by 4000 more between slots 100 and 200 than its tracked authorities minted (less the permanent delegate's burns): issuance no tracked authority signed, so no reading across it is signed`;
    const signer = fakeSigner(null, [{ why, cause: "unseen" }]);
    const { keeper, alerts } = loop(relayChores({ keeper: KEEPER, role: "primary", signer, chain: () => relayChain({ barrier: NOW_S - 100 }), feedMarkets: async () => new Map([[FEED, [MARKET]]]), lastChanceTipWei: 1n }), { now: () => now });
    await keeper.runLane(RELAY_LANE);
    expect(alerts).toHaveLength(0);
    now += STALL_MS + 1;
    await keeper.runLane(RELAY_LANE);
    expect(alerts.map((a) => a.headline)).toEqual([expect.stringContaining("refused every round of a relayed feed")]);
    expect(alerts[0]!.what).toContain(`unseen: ${why}`);
    expect(alerts[0]!.todo).toContain("ELYSIUM_SIGNER_MINT_WALK_MINTS");
    expect(alerts[0]!.todo).toContain("deploy.sh env");
  });

  test("a signer whose key the SignerSet no longer holds: nothing is posted, and one page an hour for the box, not one per feed", async () => {
    let now = NOW_S * 1000;
    const why = `this signer's key ${SIGNER} is not an active signer of the signer set ${SET} (the sentinel or the guardian removed it): it signs nothing until the timelock adds it back`;
    const signer = fakeSigner(null, [{ why, cause: "removed" }]);
    const FEED2 = "0x000000000000000000000000000000000000fee1" as Address;
    const MARKET2 = "0x00000000000000000000000000000000000000b2" as Address;
    const markets = new Map([
      [FEED, [MARKET]],
      [FEED2, [MARKET2]],
    ]);
    const { keeper, alerts, sent } = loop(relayChores({ keeper: KEEPER, role: "primary", signer, chain: () => relayChain({ barrier: NOW_S - 100 }), feedMarkets: async () => markets, lastChanceTipWei: 1n }), { now: () => now });
    await keeper.runLane(RELAY_LANE);
    expect(alerts).toHaveLength(0);
    now += STALL_MS + 1;
    await keeper.runLane(RELAY_LANE);
    expect(signer.asked).toHaveLength(4);
    expect(sent).toHaveLength(0);
    expect(alerts.map((a) => a.headline)).toEqual([expect.stringContaining("its key is not an active signer")]);
    expect(alerts[0]!.what).toContain(why);
    expect(alerts[0]!.todo).toContain("--to signerSet");
    now += 60_000;
    await keeper.runLane(RELAY_LANE);
    expect(alerts).toHaveLength(1);
  });
});

/** A signed post's transaction, as the watchdog reads it back: the round's own signatures in its calldata. */
async function postTx(p: Omit<PostedRound, "block" | "logIndex" | "tx">, key: Hex = SIGNER_KEY) {
  const digest = postDigest({ feed: p.feed, chainId: CHAIN, answer: p.answer, observedAt: p.observedAt, ref: p.ref, flags: p.flags, poster: p.poster });
  const account = privateKeyToAccount(key);
  const sigs = packSignatures([{ signer: account.address, signature: await account.sign({ hash: digest }) }]);
  return { from: p.poster, input: encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [p.answer, p.observedAt, p.ref, p.flags, sigs] }) };
}

function watchChain(rounds: PostedRound[], txs: Map<Hex, { from: Address; input: Hex }>, o: { account?: string; decimals?: number; prev?: FeedRound | null } = {}): WatchChain {
  return {
    head: async () => 1_000,
    posted: async (_feeds, from, to) => rounds.filter((r) => r.block >= from && r.block <= to),
    tx: async (hash) => txs.get(hash) ?? null,
    feed: async (feed) => ({ feed, owner: SET, source: sourceOf(o.account ?? XSTOCK), decimals: o.decimals ?? 18, latest: null }),
    round: async () => o.prev ?? null,
  };
}

/** A sentinel whose sends are recorded; the chain shows every signer active and nothing paused. */
function sentinel(o: { key?: boolean; dryRun?: boolean } = {}) {
  const sent: TxIntent[] = [];
  const sender: Signer = { address: "0x00000000000000000000000000000000000005e1", send: async (tx) => (sent.push(tx), `0x${"22".repeat(32)}` as Hex) };
  const s = new Sentinel({
    sender: o.key === false ? null : sender,
    address: o.key === false ? null : sender.address,
    signerSet: SET,
    dryRun: o.dryRun ?? false,
    log: silentLogger,
    alerts: new Alerts({ log: silentLogger, telegram: null, label: "mainnet" }),
    reads: {
      call: async (to, data) => {
        const fn = data.slice(0, 10);
        if (to === SET && fn === encodeFunctionData({ abi: signerSetAbi, functionName: "registry" })) return `0x${REGISTRY.slice(2).padStart(64, "0")}` as Hex;
        return `0x${"0".repeat(63)}${to === SET ? "1" : "0"}` as Hex;
      },
    },
    tipWei: 100_000_000n,
  });
  return { s, sent };
}

function auditOf(p: { feed: Address; ref: bigint; answer: bigint; observedAt: number; flags: number; poster: Address }, inputs = "jupiter:h:1:prev=none"): AuditEntry {
  return { feed: p.feed, kind: "stock", ref: p.ref.toString(), observedAt: p.observedAt, answer: p.answer.toString(), flags: p.flags, signer: SIGNER, poster: p.poster, at: 1, inputs };
}

describe("the watchdog and the sentinel", () => {
  const base = { feed: FEED, n: 1n, answer: 10n * 10n ** 18n, observedAt: NOW_S - 30, ref: 500n, flags: 0, poster: KEEPER } as const;
  const posted = (o: Partial<PostedRound> = {}): PostedRound => ({ ...base, block: 900, logIndex: 0, tx: `0x${"ab".repeat(32)}`, ...o });

  async function watch(rounds: PostedRound[], o: { log?: AuditEntry[]; sample?: string | null; observed?: { answer: string; timestamp: number } | null; key?: boolean; account?: string; decimals?: number; prev?: FeedRound | null; role?: "primary" | "standby"; signedBy?: Hex; issuer?: IssuerReader } = {}) {
    const txs = new Map<Hex, { from: Address; input: Hex }>();
    for (const r of rounds) txs.set(r.tx, await postTx(r, o.signedBy));
    const signer = fakeSigner(null);
    // one ref's entry, or (no ref) the feed's newest entries, as /v1/log answers
    signer.log = async (_f, ref) => (o.log ?? []).filter((e) => ref === undefined || e.ref === ref);
    signer.sample = async () => ({ sample: o.sample ? { blockId: "500", tickWad: "0", price: "x", answer: o.sample, hash: "h" } : null, before: null, after: null });
    signer.observed = async (_a, round) => ({ round: o.observed && round === base.ref ? { round: base.ref.toString(), answer: o.observed.answer, timestamp: o.observed.timestamp, decimals: 8 } : null });
    const { s, sent } = sentinel(o.key === false ? { key: false } : {});
    const chores = watchdogChores({
      role: o.role ?? "primary",
      sentinel: s,
      signer,
      pause: "global",
      chain: () => watchChain(rounds, txs, { ...(o.account ? { account: o.account } : {}), ...(o.decimals ? { decimals: o.decimals } : {}), prev: o.prev ?? null }),
      feeds: async () => new Map([[FEED, [MARKET]]]),
      posters: [KEEPER, PEER],
      chainId: CHAIN,
      fromBlock: 800,
      issuer: o.issuer ?? null,
    });
    const l = loop(chores as never);
    const r = await l.keeper.runLane("watchdog");
    return { r, sent, alerts: l.alerts, kv: l.kv, keeper: l.keeper };
  }

  test("a round its own signer logged with the same answer, time and flags recomputes; the cursor moves past it", async () => {
    const p = posted();
    const { r, sent, kv } = await watch([p], { log: [auditOf(p)] });
    expect(r?.chores[0]?.note).toBe("1 rounds recompute");
    expect(sent).toEqual([]);
    expect(kv.getJson("watchdog.cursor")).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
  });

  test("a round that does not recompute fires the sentinel: the post's own signer removed, new mints paused everywhere", async () => {
    const p = posted();
    const { r, sent, alerts } = await watch([p], { log: [auditOf({ ...p, answer: p.answer + 1n })] });
    expect(r?.chores[0]?.note).toContain("FIRED");
    expect(sent.map((t) => decodeFunctionData({ abi: signerSetAbi, data: t.data }))).toEqual([
      { functionName: "removeSigner", args: [SIGNER] },
      { functionName: "pause", args: [SCOPE.global, pauseTarget("global")] },
    ]);
    expect(sent.every((t) => t.to === SET && t.mustLand === true && t.tipWei === 100_000_000n)).toBe(true);
    expect(alerts.map((a) => a.headline)).toContain("the watchdog fired the sentinel: a posted round does not recompute");
  });

  test("a dry run's fire is paged as nothing sent and kept in its own place: the live watchdog on the same box still fires on that round", async () => {
    const p = posted();
    const txs = new Map([[p.tx, await postTx(p)]]);
    const signer = fakeSigner(null);
    signer.log = async (_f, ref) => [auditOf({ ...p, answer: p.answer + 1n })].filter((e) => ref === undefined || e.ref === ref);
    const deps = (s: Sentinel) => watchdogChores({ role: "primary", sentinel: s, signer, pause: "global", chain: () => watchChain([p], txs), feeds: async () => new Map([[FEED, [MARKET]]]), posters: [KEEPER, PEER], chainId: CHAIN, fromBlock: 800, issuer: null });
    // cli.ts keeper-once: DRY_RUN on, the unit's own kv
    const dry = sentinel({ dryRun: true });
    const once = loop(deps(dry.s) as never, { dryRun: true });
    const r = await once.keeper.runLane("watchdog");
    expect(dry.sent).toEqual([]);
    expect(r?.chores[0]?.note).toContain("would fire on");
    expect(r?.chores[0]?.note).not.toContain("FIRED");
    expect(once.alerts.map((a) => a.headline)).toEqual(["a dry run of the watchdog would fire the sentinel: a posted round does not recompute"]);
    expect(once.alerts[0]!.users).toContain("new mints are NOT paused");
    expect(once.kv.getJson("watchdog.cursor")).toBeUndefined();
    expect(once.kv.getJson("watchdog.dry-run.cursor")).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
    // the live watchdog reads from its own cursor and fires for real
    const live = sentinel();
    const unit = loop(deps(live.s) as never, { box: once });
    expect((await unit.keeper.runLane("watchdog"))?.chores[0]?.note).toContain("FIRED");
    expect(live.sent.map((t) => decodeFunctionData({ abi: signerSetAbi, data: t.data }).functionName)).toEqual(["removeSigner", "pause"]);
    expect(unit.kv.getJson("watchdog.cursor")).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
    // a dry run beside a live box starts from the live cursor when that is further on: nothing the live one checked again
    const later = loop(deps(sentinel({ dryRun: true }).s) as never, { dryRun: true, box: once });
    once.kv.setJson("watchdog.dry-run.cursor", { block: 850, logIndex: Number.MAX_SAFE_INTEGER });
    expect((await later.keeper.runLane("watchdog"))?.chores[0]?.note).toBe("no new block");
  });

  test("a poster neither box's signer signs for fires whatever the value", async () => {
    const p = posted({ poster: "0x00000000000000000000000000000000000000cc" });
    const { sent } = await watch([p], { sample: base.answer.toString() });
    expect(sent).toHaveLength(2);
  });

  test("another box's stock round: this box's sample at its blockId; none pages it as unchecked, never fires", async () => {
    const p = posted({ poster: PEER });
    expect((await watch([p], { sample: base.answer.toString() })).r?.chores[0]?.note).toBe("1 rounds recompute");
    const unsampled = await watch([p], { sample: null });
    expect(unsampled.sent).toEqual([]);
    expect(unsampled.alerts.map((a) => a.headline)).toEqual(["a posted round could not be checked"]);
    expect((await watch([p], { sample: (base.answer + 7n).toString() })).sent).toHaveLength(2);
  });

  test("another box's round whose blockId the node asked has not confirmed yet is read again, never fired on; one with no block fires (E4 fix round 5)", async () => {
    const p = posted({ poster: PEER });
    // the node answering the block-time check is behind the round's slot: no block listed is no proof of none
    const lagging = fakeIssuer();
    lagging.unconfirmed.add(p.ref);
    const behind = await watch([p], { sample: base.answer.toString(), issuer: lagging });
    expect(behind.sent).toEqual([]);
    expect(behind.r?.chores[0]?.note).toContain("a round to retry");
    expect(behind.kv.getJson("watchdog.cursor")).toEqual({ block: 900, logIndex: -1 });
    // a slot the node has confirmed past with no block of its own: a mismatch, and the sentinel fires
    const skipped = fakeIssuer();
    skipped.skipped.add(p.ref);
    const none = await watch([p], { sample: base.answer.toString(), issuer: skipped });
    expect(none.sent).toHaveLength(2);
    expect(none.alerts.map((a) => a.what).join("\n")).toContain("is a slot with no block");
  });

  test("a copied Chainlink round: its source round as observed, never CLOSURE, STEP only across rounds that did not move", async () => {
    const opts = { account: SOL_FEED.feed, decimals: 8 } as const;
    const p = posted({ answer: 14_000n });
    expect((await watch([p], { ...opts, observed: { answer: "14000", timestamp: p.observedAt } })).r?.chores[0]?.note).toBe("1 rounds recompute");
    expect((await watch([p], { ...opts, observed: { answer: "14001", timestamp: p.observedAt } })).sent).toHaveLength(2);
    expect((await watch([posted({ answer: 14_000n, flags: READING_FLAGS.CLOSURE })], { ...opts, observed: { answer: "14000", timestamp: p.observedAt } })).sent).toHaveLength(2);
    // STEP across a round this box never saw: paged, not fired
    const step = posted({ answer: 14_000n, flags: READING_FLAGS.STEP, n: 2n });
    const prev: FeedRound = { n: 1n, answer: 13_000n, observedAt: p.observedAt - 400, postedAt: p.observedAt - 399, ref: 498n, flags: 0 };
    const unverified = await watch([step], { ...opts, observed: { answer: "14000", timestamp: p.observedAt }, prev });
    expect(unverified.sent).toEqual([]);
    expect(unverified.alerts.map((a) => a.headline)).toEqual(["a posted round's flags could not be verified"]);
  });

  test("a STEP round this box's own key signed that its signer's log does not hold: fired on once the log holds the feed's rounds before it", async () => {
    const p = posted({ flags: READING_FLAGS.STEP });
    const earlier = auditOf({ ...p, ref: p.ref - 100n, observedAt: p.observedAt - 60, flags: 0 });
    // the log holds an earlier round of the feed, not this one: the key signed outside the signer process
    const outside = await watch([p], { log: [earlier] });
    expect(outside.r?.chores[0]?.note).toContain("FIRED");
    expect(outside.sent.map((t) => decodeFunctionData({ abi: signerSetAbi, data: t.data }).functionName)).toEqual(["removeSigner", "pause"]);
    expect(outside.alerts.map((a) => a.what).join("\n")).toContain("the key signed outside the signer process");
    // a log that holds none of the feed's rounds before it (begun since) cannot tell: paged, never fired
    const fresh = await watch([p], { log: [] });
    expect(fresh.sent).toEqual([]);
    expect(fresh.alerts.map((a) => a.headline)).toEqual(["a posted round's flags could not be verified"]);
    expect(fresh.alerts[0]!.what).toContain("cannot tell whether the key signed outside the signer process");
    // another key's STEP is no own-key mismatch: checked against the issuer's data (none on this box: paged)
    const other = await watch([p], { log: [earlier], signedBy: "0x0000000000000000000000000000000000000000000000000000000000000b0b" });
    expect(other.sent).toEqual([]);
    expect(other.alerts.map((a) => a.what).join("\n")).toContain("this box reads no issuer data");
  });

  test("with no sentinel key the brake does not hold: paged as not fired, and checked again on the next run", async () => {
    const p = posted();
    const { r, alerts, kv } = await watch([p], { log: [auditOf({ ...p, flags: READING_FLAGS.STEP })], key: false });
    expect(r?.chores[0]?.note).toContain("did NOT fire");
    expect(alerts.map((a) => a.headline)).toContain("the sentinel did NOT fire: a posted round does not recompute");
    expect(kv.getJson("watchdog.cursor")).toEqual({ block: 900, logIndex: -1 });
  });

  test("reads window by window with the cursor saved past each: a run cut short keeps what it checked, and none starts a window past its budget", async () => {
    const early = posted();
    const late = posted({ block: 30_000, ref: 600n, tx: `0x${"cd".repeat(32)}` });
    const txs = new Map<Hex, { from: Address; input: Hex }>([
      [early.tx, await postTx(early)],
      [late.tx, await postTx(late)],
    ]);
    const signer = fakeSigner(null);
    signer.log = async (_f, ref) => [auditOf(early), auditOf(late)].filter((e) => ref === undefined || e.ref === ref);
    const { s, sent } = sentinel();
    const reads: [number, number][] = [];
    let cut = true;
    let now = 0;
    const chain = (): WatchChain => ({
      ...watchChain([early, late], txs),
      head: async () => 100_000,
      posted: async (_feeds, from, to) => {
        reads.push([from, to]);
        now += 40_000; // each window's read takes 40 s
        if (cut && from > 20_000) throw new Error("the chore's deadline cut the read short");
        return [early, late].filter((r) => r.block >= from && r.block <= to);
      },
    });
    const chores = watchdogChores({ role: "primary", sentinel: s, signer, pause: "global", chain, feeds: async () => new Map([[FEED, [MARKET]]]), posters: [KEEPER, PEER], chainId: CHAIN, fromBlock: 800, issuer: null });
    const l = loop(chores as never, { now: () => now });
    // the second window's read is cut short: the first window's round stays checked, with the cursor past that window
    expect((await l.keeper.runLane("watchdog"))?.chores[0]?.outcome).toBe("error");
    expect(reads).toEqual([
      [800, 800 + WATCH_WINDOW_BLOCKS - 1],
      [800 + WATCH_WINDOW_BLOCKS, 800 + 2 * WATCH_WINDOW_BLOCKS - 1],
    ]);
    expect(l.kv.getJson("watchdog.cursor")).toEqual({ block: 800 + WATCH_WINDOW_BLOCKS - 1, logIndex: Number.MAX_SAFE_INTEGER });
    // the next run goes on from there, and once it has run for WATCH_BUDGET_MS (60 s) it starts no further window
    cut = false;
    const r = await l.keeper.runLane("watchdog");
    expect(reads.slice(2)).toEqual([
      [800 + WATCH_WINDOW_BLOCKS, 800 + 2 * WATCH_WINDOW_BLOCKS - 1],
      [800 + 2 * WATCH_WINDOW_BLOCKS, 800 + 3 * WATCH_WINDOW_BLOCKS - 1],
    ]);
    expect(WATCH_BUDGET_MS).toBe(60_000);
    expect(r?.chores[0]?.note).toBe(`1 rounds recompute; read to block ${800 + 3 * WATCH_WINDOW_BLOCKS - 1} of ${100_000 - WATCH_SAFE_LAG} in 60 s, the next run goes on`);
    expect(l.kv.getJson("watchdog.cursor")).toEqual({ block: 800 + 3 * WATCH_WINDOW_BLOCKS - 1, logIndex: Number.MAX_SAFE_INTEGER });
    expect(sent).toEqual([]);
  });

  test("the post's signers are recovered from its calldata over its digest; the event's topic is RelayedFeed's", async () => {
    const p = posted();
    expect(await signersOfPost(p, await postTx(p), CHAIN)).toEqual([SIGNER]);
    expect(POSTED).toMatch(/^0x[0-9a-f]{64}$/);
  });

  test("the sentinel: a dry run only logs; an effect already on chain is not sent again; a market pause names the market", async () => {
    const dry = sentinel({ dryRun: true });
    expect(await dry.s.removeSigner(SIGNER, "r")).toEqual({ status: "dry-run" });
    expect(dry.sent).toEqual([]);
    const live = sentinel();
    expect(await live.s.pause("market", "r", MARKET)).toEqual({ status: "sent", hash: `0x${"22".repeat(32)}` });
    expect(decodeFunctionData({ abi: signerSetAbi, data: live.sent[0]!.data }).args).toEqual([SCOPE.market, `0x${MARKET.slice(2).padStart(64, "0")}`]);
    const none = new Sentinel({ sender: null, address: null, signerSet: SET, dryRun: false, log: silentLogger, alerts: new Alerts({ log: silentLogger, telegram: null, label: "mainnet" }), reads: { call: async () => `0x${"0".repeat(64)}` as Hex } });
    // isSigner reads false: already removed
    expect(await none.removeSigner(SIGNER, "r")).toEqual({ status: "in-effect" });
  });

  test("a fire's alert carries the timelock commands that undo it: safe.ts op --to signerSet puts a signer back, op lifts the pause", () => {
    const [back, lift] = undoCommands(CHAIN, [SIGNER], "global", [MARKET]);
    const addSigner = encodeFunctionData({ abi: signerSetAbi, functionName: "addSigner", args: [SIGNER] }).toLowerCase();
    expect(back).toBe(`if its key is sound, put ${SIGNER} back: cd contracts && bun ../scripts/staging/safe.ts op schedule --chain ${CHAIN} --to signerSet --call ${addSigner}`);
    expect(lift).toStartWith(`lift the pause: cd contracts && bun ../scripts/staging/safe.ts op schedule --chain ${CHAIN} --call 0x`);
    expect(decodeFunctionData({ abi: registryAbi, data: lift!.split("--call ")[1] as Hex }).args).toEqual([SCOPE.global, pauseTarget("global")]);
    // a market pause: one command a market, eight in full and the rest by address
    const markets = Array.from({ length: 10 }, (_, i) => `0x${(0xb1 + i).toString(16).padStart(40, "0")}` as Address);
    const byMarket = undoCommands(CHAIN, [], "market", markets);
    expect(byMarket).toHaveLength(9);
    expect(byMarket[0]).toStartWith(`lift market ${markets[0]}'s pause:`);
    expect(byMarket[8]).toBe(`the same for 2 more market(s), each with its own address: ${markets[8]}, ${markets[9]}`);
  });

  test("the sentinel watch: the SignerSet must name this box's key, the key must hold its float and the Registry must take the SignerSet's pauses, each paged until it does, then said once", async () => {
    const KEY = "0x00000000000000000000000000000000000005e1" as Address;
    let named: Address = KEY;
    let balance = 5n * 10n ** 16n;
    // the Registry the SignerSet is bound to, and the guardian the Registry names
    let bound: Address = REGISTRY;
    let guardian: Address = SET;
    const word = (a: Address) => `0x${a.slice(2).padStart(64, "0")}`;
    const rpc = {
      call: async (method: string, params: unknown[]) => {
        if (method === "eth_call") {
          const { to, data } = params[0] as { to: Address; data: Hex };
          if (to === SET && data === encodeFunctionData({ abi: signerSetAbi, functionName: "sentinel" })) return word(named);
          if (to === SET && data === encodeFunctionData({ abi: signerSetAbi, functionName: "registry" })) return word(bound);
          if (to === REGISTRY && data === encodeFunctionData({ abi: registryAbi, functionName: "guardian" })) return word(guardian);
          throw new Error(`unexpected eth_call to ${to}: ${data}`);
        }
        if (method === "eth_getBalance") return `0x${balance.toString(16)}`;
        throw new Error(`unexpected ${method}`);
      },
    };
    let t = 1_800_000_000_000;
    const { keeper, alerts } = loop([sentinelWatchChore({ signerSet: SET, registry: REGISTRY, address: KEY })] as never, { now: () => t, rpc, resolved: true });
    const run = async () => {
      t += SENTINEL_WATCH_MS;
      return (await keeper.runOnce()).chores.find((c) => c.name === "sentinel-watch")?.note ?? "";
    };
    expect(await run()).toContain("the SignerSet's sentinel, 0.05");
    expect(alerts).toEqual([]);
    // another key named: every fire would revert, so it pages, at most every 6 h while it lasts, and says when it is over
    named = "0x00000000000000000000000000000000000000ee";
    expect((await run()).toLowerCase()).toContain(`not the signerset's sentinel (it names ${named})`);
    await run();
    expect(alerts.map((a) => a.headline)).toEqual(["this box's sentinel key is not the SignerSet's sentinel"]);
    expect(alerts[0]!.todo).toContain(`SignerSet.setSentinel(${KEY})`);
    named = KEY;
    await run();
    expect(alerts.map((a) => a.headline).at(-1)).toBe("this box's sentinel key is the SignerSet's sentinel again");
    // the float below SENTINEL_LOW_WEI: paged, then said once it is topped up
    balance = SENTINEL_LOW_WEI - 1n;
    await run();
    expect(alerts.at(-1)!.headline).toStartWith("the sentinel's key is low:");
    balance = SENTINEL_LOW_WEI;
    await run();
    expect(alerts.at(-1)!.headline).toStartWith("the sentinel's key is topped up:");
    expect(alerts).toHaveLength(4);
    // the timelock names another guardian, or none (Registry.setGuardian): every pause the sentinel or the Ledger's
    // guardian sends through the SignerSet would revert, so it pages, and says when the SignerSet is the guardian again
    guardian = "0x0000000000000000000000000000000000000000";
    expect(await run()).toContain("; the Registry does NOT take the SignerSet's pauses");
    expect(alerts.at(-1)!.headline).toBe("the Registry does not take the SignerSet's pauses");
    expect(alerts.at(-1)!.what!.toLowerCase()).toContain(`names 0x0000000000000000000000000000000000000000 as its guardian, not the signerset ${SET}`);
    expect(alerts.at(-1)!.todo).toContain(`Registry.setGuardian(${SET})`);
    guardian = SET;
    expect(await run()).not.toContain("does NOT take");
    expect(alerts.at(-1)!.headline).toBe("the Registry takes the SignerSet's pauses again");
    // a SignerSet bound to another Registry: its pauses go there, so the same
    bound = "0x0000000000000000000000000000000000000e99";
    await run();
    expect(alerts.at(-1)!.what!.toLowerCase()).toContain(`is bound to 0x0000000000000000000000000000000000000e99, not the record's registry ${REGISTRY}`);
    expect(alerts).toHaveLength(7);
  });
});

describe("the watchdog's chain reads", () => {
  test("Posted logs by their topic alone, kept for the watched feeds: no filter names hundreds of feed addresses", async () => {
    const word = (v: bigint) => v.toString(16).padStart(64, "0");
    const log = (address: Address, n: bigint) => ({
      address,
      blockHash: `0x${"00".repeat(32)}` as Hex,
      blockNumber: "0x10" as Hex,
      data: `0x${word(10n)}${word(1_800_000_000n)}${word(7n)}${word(0n)}` as Hex,
      logIndex: "0x1" as Hex,
      removed: false,
      topics: [POSTED, `0x${word((1n << 64n) | n)}` as Hex, `0x${KEEPER.slice(2).padStart(64, "0")}` as Hex],
      transactionHash: `0x${"33".repeat(32)}` as Hex,
      transactionIndex: "0x0" as Hex,
    });
    const filters: unknown[] = [];
    const rpc = {
      priority: "keeper",
      call: async () => null,
      callWithMeta: async () => ({ result: null, via: "x" }),
      has: () => true,
      getLogs: async (f: unknown) => (filters.push(f), [log(FEED, 3n), log("0x000000000000000000000000000000000000beef", 9n)]),
    } as never;
    const chain = liveWatchChain({ rpc, reads: { feed: async () => Promise.reject(new Error("unused")), round: async () => null } });
    const rounds = await chain.posted([FEED], 1, 100);
    expect(filters).toEqual([{ fromBlock: 1, toBlock: 100, topics: [POSTED] }]);
    expect(rounds.map((r) => [r.feed.toLowerCase(), r.n, r.answer, r.observedAt, r.ref, r.flags])).toEqual([[FEED, 3n, 10n, 1_800_000_000, 7n, 0]]);
  });
});

describe("the market chores weigh a Feed execute's post", () => {
  test("worthIt counts the relayed post's cost with the execute's own", () => {
    const p = { requireProfit: true, marginBps: 2_000 };
    // a bounty that covers the execute (1e14 + 20%) but not the post beside it
    expect(worthIt(p, 1_200_000_000_000_00n, 1_000_000_000_000_00n)).toBe(true);
    expect(worthIt(p, 1_200_000_000_000_00n, 1_000_000_000_000_00n, 37_500_000_000_000n)).toBe(false);
    expect(worthIt({ requireProfit: false, marginBps: 0 }, 0n, 1n, 1n)).toBe(true);
  });
});

describe("the relay's chores on the box", () => {
  // the box on Elysium (no network: every upstream points nowhere)
  const ELY_ENV = {
    mainnet: { BOX_NETWORK: "mainnet", ELYSIUM_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_PUBLIC_RPC_URL: "http://127.0.0.1:9/" },
    testnet: { BOX_NETWORK: "testnet", ELYSIUM_TESTNET_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_TESTNET_PUBLIC_RPC_URL: "http://127.0.0.1:9/" },
  } as const;

  test("they join the keeper on Elysium's networks once the record is deployed and is the relay's deployment", async () => {
    const { buildCore } = await import("../src/app");
    const { loadConfig } = await import("../src/config");
    const { elysiumRecord, ELY } = await import("./elysium-record");
    const { tempDir } = await import("./fakes");
    const quiet = { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false };
    const core = (c: ReturnType<typeof loadConfig>) => {
      const b = buildCore(c, quiet);
      cleanups.unshift(() => b.close());
      return b;
    };
    for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) {
      const tmp = tempDir();
      cleanups.push(() => tmp.cleanup());
      const env = { ...ELY_ENV[network], BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER };
      // before the record: the deploy's core.json in ELYSIUM_* serves the signer, and no market lane runs
      const pre = loadConfig({ ...env, ELYSIUM_SIGNER_SET: ELY.signerSet, ELYSIUM_REGISTRY: ELY.registry, ELYSIUM_FROM_BLOCK: "1" }, { elysium: null });
      expect(pre.chainId).toBe(chainId);
      expect(core(pre).keeper.status().chores).not.toContain("relay");
      // the record deployed: the relay in its own lane, and the watchdog
      const config = loadConfig(env, { elysium: elysiumRecord(chainId) });
      expect(config).toMatchObject({ chain: "elysium", chainId, elysium: { chainId, deployment: { signerSet: ELY.signerSet, registry: ELY.registry, fromBlock: 7_000, hypeUsd: ELY.hypeUsd }, watchdogPause: "global" } });
      expect(config.upstreams.map((u) => u.name)).toEqual(["provider", "kinetiq"]);
      const ely = core(config);
      const lanes = Object.fromEntries(ely.keeper.status().lanes.map((l) => [l.name, l.chores]));
      expect(lanes[RELAY_LANE]).toEqual(["relay", "relay-hype"]);
      expect(lanes.watchdog).toEqual(["watchdog"]);
      expect(lanes["watchdog-pool"]).toEqual(["watchdog-pool"]);
      // no sentinel key on this box: nothing to watch; with one, the box that holds it watches it
      expect(ely.keeper.status().chores).not.toContain("sentinel-watch");
      const keyed = buildCore(config, { ...quiet, sentinel: { address: "0x00000000000000000000000000000000000005e1", send: async () => `0x${"22".repeat(32)}` as Hex } });
      cleanups.unshift(() => keyed.close());
      expect(keyed.keeper.status().chores).toContain("sentinel-watch");
      // another deployment's Registry: off
      const other = core({ ...config, elysium: { ...config.elysium, deployment: { ...config.elysium.deployment!, registry: "0x0000000000000000000000000000000000000e92" } } });
      expect(other.keeper.status().chores).not.toContain("relay");
    }
    // Robinhood Chain (its tests): never, whatever ELYSIUM_* says
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    // (each with the testnet record pinned pending: the committed one is deployed and names another deployment)
    const rh = core(loadConfig({ BOX_NETWORK: "testnet", BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, RH_TESTNET_RPC_URL: "http://127.0.0.1:9/", ELYSIUM_SIGNER_SET: SET, ELYSIUM_REGISTRY: ELY.registry, ELYSIUM_FROM_BLOCK: "1" }, { chain: "robinhood", elysium: null }));
    expect(rh.keeper.status().chores).not.toContain("relay");
    expect(rh.keeper.status().chores).not.toContain("sentinel-watch");
    expect(() => loadConfig({ ...ELY_ENV.testnet, ELYSIUM_SIGNER_SET: SET }, { elysium: null })).toThrow(/set all three/);
  });

  test("on Elysium the alerts name the SignerSet and decode its calls with its own ABI; the stock watch and the listings join", async () => {
    const { buildCore } = await import("../src/app");
    const { loadConfig } = await import("../src/config");
    const { LISTINGS_LANE } = await import("../src/listings/chores");
    const { elysiumRecord, ELY } = await import("./elysium-record");
    const { tempDir } = await import("./fakes");
    const quiet = { log: createLogger({ sink: () => undefined, journald: false }), backupInWorker: false };
    for (const [network, chainId] of [["mainnet", 99_901], ["testnet", 99_801]] as const) {
      const tmp = tempDir();
      cleanups.push(() => tmp.cleanup());
      const ely = buildCore(loadConfig({ ...ELY_ENV[network], BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, LISTINGS_ENABLED: "1" }, { elysium: elysiumRecord(chainId) }), quiet);
      cleanups.unshift(() => ely.close());
      // setGuardian and pause share the Registry's selectors: the SignerSet's own ABI decodes them, as governance needs
      const names = ely.deps.alerts.names;
      expect(names.known(ELY.signerSet)).toBe("SignerSet");
      for (const [fn, args] of [
        ["setGuardian", [KEEPER]],
        ["pause", [SCOPE.market, pauseTarget("market", MARKET)]],
      ] as const) {
        expect(names.decodeCall(ELY.signerSet, encodeFunctionData({ abi: signerSetAbi, functionName: fn, args: args as never }))).toMatchObject({ abi: "SignerSet", fn });
      }
      const lanes = Object.fromEntries(ely.keeper.status().lanes.map((l) => [l.name, l.chores]));
      expect(lanes["stock-watch"]).toEqual(["stock-watch"]);
      expect(lanes[LISTINGS_LANE]).toEqual(["listings-watch", "listings-execute", "listings-launch"]);
    }
    // Robinhood Chain (its tests): neither
    const tmp = tempDir();
    cleanups.push(() => tmp.cleanup());
    const rh = buildCore(loadConfig({ BOX_NETWORK: "testnet", BOX_DATA_DIR: tmp.dir, KEEPER_ADDRESS: KEEPER, RH_TESTNET_RPC_URL: "http://127.0.0.1:9/", LISTINGS_ENABLED: "1" }, { chain: "robinhood" }), quiet);
    cleanups.unshift(() => rh.close());
    expect(rh.deps.alerts.names.known(SET)).toBeNull();
    expect(rh.keeper.status().chores).not.toContain("stock-watch");
    expect(rh.keeper.status().lanes.map((l) => l.name)).not.toContain(LISTINGS_LANE);
  });
});

void ({} as MarketWait);
