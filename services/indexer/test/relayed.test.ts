// Elysium's readings ledger: the SignerSet's FeedDeployed and each RelayedFeed's Posted, folded into relayed_feed and
// relayed_round; each round's signers recovered from its posting transaction (the post's own signatures over the
// round's EIP-712 digest); a post through another contract keeps its signers unknown; a reorg leaves the ledger a fresh
// index of the surviving chain; a store reset wipes it. The Registry's PoolFeedListed folds into pool_feed.

import { describe, expect, test } from "bun:test";
import { packSignatures, postDigest, READING_FLAGS, registryAbi, relayedFeedAbi, signerSetAbi } from "@sagitta/sdk";
import { encodeFunctionData, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { openDb, type Database } from "../src/db";
import { Indexer } from "../src/engine";
import { silentLogger } from "../src/log";
import type { RpcUpstream } from "../src/rpc";
import { relayedFeedSourceId, resetSagittaStore, SagittaPlugin, SIGNERS_MAX_TRIES } from "../src/sagitta/plugin";
import { FIRST_ROUND_FROM_SQL, firstRoundFrom, newestRelayedRound, poolFeedOf, poolFeeds, registryState, relayedFeed, relayedFeeds, relayedRounds } from "../src/sagitta/reads";
import { FakeChain, FakeUpstream, type LogSpec } from "./fake-chain";
import { A, logOf } from "./sagitta-story";

const CHAIN_ID = 99_801;
const SET = "0x00000000000000000000000000000000005e7005" as Address;
const FEED = "0x00000000000000000000000000000000000fee01" as Address;
const FEED2 = "0x00000000000000000000000000000000000fee02" as Address;
const ROUTER = "0x00000000000000000000000000000000000c0117" as Address;
const KEEPER = "0x000000000000000000000000000000000000beef" as Address;
const SOURCE = `0x${"07".repeat(32)}` as Hex;
const SOURCE2 = `0x${"0a".repeat(32)}` as Hex;
const ALICE = privateKeyToAccount("0x00000000000000000000000000000000000000000000000000000000000a11ce");
const BOB = privateKeyToAccount("0x0000000000000000000000000000000000000000000000000000000000000b0b");
/** An address as the ledger keeps it: lowercase. */
const low = (a: Address): Address => a.toLowerCase() as Address;

type Round = { feed: Address; n: number; answer: bigint; observedAt: number; ref: bigint; flags: number; poster?: Address; via?: Address; signers?: (typeof ALICE)[] };

const deployed = (feed: Address, source: Hex, decimals: number, description: string): LogSpec =>
  logOf(signerSetAbi as Abi, SET, "FeedDeployed", { feed, source, decimals, description });
const posted = (r: Round): LogSpec =>
  logOf(relayedFeedAbi as Abi, r.feed, "Posted", { roundId: BigInt(r.n), answer: r.answer, observedAt: BigInt(r.observedAt), ref: r.ref, flags: r.flags, poster: r.poster ?? KEEPER });

/** The posting transaction's input: post(...) with each signer's signature of the round's digest, in ascending order. */
async function postInput(r: Round): Promise<Hex> {
  const digest = postDigest({ feed: r.feed, chainId: CHAIN_ID, answer: r.answer, observedAt: r.observedAt, ref: r.ref, flags: r.flags, poster: r.poster ?? KEEPER });
  const sigs = await Promise.all((r.signers ?? [ALICE]).map(async (k) => ({ signer: k.address, signature: await k.sign({ hash: digest }) })));
  return encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [r.answer, r.observedAt, r.ref, r.flags, packSignatures(sigs)] });
}

/** A fake upstream that also serves eth_getTransactionByHash from the inputs the test recorded. */
class TxUpstream implements RpcUpstream {
  readonly name = "fake-tx";
  readonly txs = new Map<string, { to: Address; input: Hex }>();
  constructor(readonly inner: FakeUpstream) {}
  async request(method: string, params: readonly unknown[]): Promise<unknown> {
    if (method === "eth_getTransactionByHash") return this.txs.get(String(params[0]).toLowerCase()) ?? null;
    return this.inner.request(method, params);
  }
}

/** The chain: two feeds deployed at block 1,002, then rounds; each round's transaction recorded on the upstream. */
async function story(rounds: readonly Round[]): Promise<{ chain: FakeChain; upstream: TxUpstream }> {
  const chain = new FakeChain(1_000);
  const upstream = new TxUpstream(new FakeUpstream(chain));
  chain.mine(1);
  chain.mine(1, () => [deployed(FEED, SOURCE, 18, "TSLAx / USD"), deployed(FEED2, SOURCE2, 8, "SOL / USD")]);
  for (const r of rounds) chain.mine(1, () => [posted(r)]);
  chain.mine(8);
  await record(chain, upstream, rounds);
  return { chain, upstream };
}

/** Records each round's posting transaction by the hash the fake chain gave its log. */
async function record(chain: FakeChain, upstream: TxUpstream, rounds: readonly Round[]): Promise<void> {
  const logs = chain.logsIn(chain.first, chain.head);
  for (const r of rounds) {
    const l = logs.find((x) => x.address === r.feed.toLowerCase() && BigInt(x.topics[1]!) === BigInt(r.n));
    if (l) upstream.txs.set(l.transactionHash.toLowerCase(), { to: r.via ?? r.feed, input: await postInput(r) });
  }
}

function build(upstream: RpcUpstream, db: Database = openDb()) {
  const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, signerSet: SET, startBlock: 1_001, chainId: CHAIN_ID });
  const indexer = new Indexer({ db, upstreams: [upstream], log: silentLogger, confirmations: 5 });
  indexer.use(plugin);
  return { db, plugin, indexer };
}

async function sync(indexer: Indexer): Promise<void> {
  await indexer.syncToHead();
  await indexer.tick();
  await indexer.tick();
}

const T = 1_793_000_100;
const ROUNDS: Round[] = [
  { feed: FEED, n: 1, answer: 228_383_221_000_000_000_000n, observedAt: T, ref: 470_123_456n, flags: 0 },
  { feed: FEED2, n: 1, answer: 14_212_345_678n, observedAt: T + 1, ref: 9_001n, flags: 0, signers: [ALICE, BOB] },
  { feed: FEED, n: 2, answer: 230_000_000_000_000_000_000n, observedAt: T + 70, ref: 470_123_700n, flags: READING_FLAGS.CLOSURE },
  { feed: FEED, n: 3, answer: 231_000_000_000_000_000_000n, observedAt: T + 140, ref: 470_123_900n, flags: READING_FLAGS.STEP, signers: [BOB] },
];

describe("the readings ledger", () => {
  test("every deployed feed and every round, as signed, with the signers its post carried", async () => {
    const { upstream } = await story(ROUNDS);
    const { db, indexer } = build(upstream);
    await sync(indexer);
    expect(relayedFeeds(db).map((f) => [f.feed, f.source, f.decimals, f.description])).toEqual([
      [FEED, SOURCE, 18, "TSLAx / USD"],
      [FEED2, SOURCE2, 8, "SOL / USD"],
    ]);
    expect(relayedFeed(db, FEED.toUpperCase().replace("0X", "0x") as Address)?.blockNumber).toBe(1_002);
    const rounds = relayedRounds(db, FEED);
    expect(rounds.map((r) => [r.round, r.answer, r.observedAt, r.ref, r.flags, r.poster])).toEqual([
      [3, ROUNDS[3]!.answer, T + 140, 470_123_900n, 2, KEEPER],
      [2, ROUNDS[2]!.answer, T + 70, 470_123_700n, 1, KEEPER],
      [1, ROUNDS[0]!.answer, T, 470_123_456n, 0, KEEPER],
    ]);
    expect(rounds.map((r) => r.signers)).toEqual([[low(BOB.address)], [low(ALICE.address)], [low(ALICE.address)]]);
    const two = relayedRounds(db, FEED2)[0]!;
    expect(new Set(two.signers)).toEqual(new Set([low(ALICE.address), low(BOB.address)]));
    // the round's block time and transaction
    expect(rounds[2]!.ts).toBeGreaterThan(0);
    expect(rounds[2]!.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    // paging, the newest, and the first round reaching a threshold that carries no CLOSURE
    expect(relayedRounds(db, FEED, { n: 1 }).map((r) => r.round)).toEqual([3]);
    expect(relayedRounds(db, FEED, { before: 3, n: 5 }).map((r) => r.round)).toEqual([2, 1]);
    expect(newestRelayedRound(db, FEED)?.round).toBe(3);
    expect(firstRoundFrom(db, FEED, T + 1)?.round).toBe(3);
    expect(firstRoundFrom(db, FEED, T)?.round).toBe(1);
    expect(firstRoundFrom(db, FEED, T + 141)).toBeNull();
    // it walks the (feed, observed_at) index from the threshold, in order: no scan of the feed's rounds, no sort
    const plan = db.query<{ detail: string }, [string, number]>(`EXPLAIN QUERY PLAN ${FIRST_ROUND_FROM_SQL}`).all(FEED.toLowerCase(), T).map((p) => p.detail).join("; ");
    expect(plan).toContain("relayed_round_by_observed (feed=? AND observed_at>?)");
    expect(plan).not.toContain("TEMP B-TREE");
    expect(newestRelayedRound(db, "0x0000000000000000000000000000000000000001")).toBeNull();
  });

  test("a feed is indexed from its deployment only when the SignerSet is configured", async () => {
    const { upstream } = await story(ROUNDS);
    const db = openDb();
    const plugin = new SagittaPlugin({ registry: A.registry, burnVault: A.burnVault, startBlock: 1_001, chainId: CHAIN_ID });
    const indexer = new Indexer({ db, upstreams: [upstream], log: silentLogger, confirmations: 5 });
    indexer.use(plugin);
    await sync(indexer);
    expect(relayedFeeds(db)).toEqual([]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM relayed_round").get()!.n).toBe(0);
  });

  test("a post through another contract keeps its signers unknown; an unread transaction is tried again", async () => {
    const via = [{ ...ROUNDS[0]!, via: ROUTER }];
    const { upstream } = await story(via);
    const { db, indexer } = build(upstream);
    await sync(indexer);
    const r = relayedRounds(db, FEED)[0]!;
    expect(r.signers).toBeNull();
    expect(db.query<{ t: number }, []>("SELECT signers_tries AS t FROM relayed_round").get()!.t).toBe(SIGNERS_MAX_TRIES);
    // a transaction no upstream serves yet: retried with a back-off, then read
    const { upstream: u2 } = await story([ROUNDS[0]!]);
    const kept = new Map(u2.txs);
    u2.txs.clear();
    const b = build(u2);
    await sync(b.indexer);
    expect(relayedRounds(b.db, FEED)[0]!.signers).toBeNull();
    const tries = b.db.query<{ t: number; at: number | null }, []>("SELECT signers_tries AS t, signers_retry_at AS at FROM relayed_round").get()!;
    expect(tries.t).toBe(1);
    expect(tries.at).not.toBeNull();
    for (const [k, v] of kept) u2.txs.set(k, v);
    b.db.query("UPDATE relayed_round SET signers_retry_at = 0").run();
    await b.indexer.tick();
    expect(relayedRounds(b.db, FEED)[0]!.signers).toEqual([low(ALICE.address)]);
  });

  test("a reorg leaves the ledger a fresh index of the surviving chain", async () => {
    const { chain, upstream } = await story(ROUNDS);
    const { db, indexer } = build(upstream);
    await sync(indexer);
    // blocks 1,003+ replaced: round 1 of FEED lands again at another time, then a different round 2
    const again: Round[] = [
      { ...ROUNDS[0]!, observedAt: T + 5 },
      { feed: FEED, n: 2, answer: 1n, observedAt: T + 80, ref: 470_124_000n, flags: 0, signers: [BOB] },
    ];
    chain.reorg(1_002, again.length + 8, (n) => (n - 1_003 < again.length ? [posted(again[n - 1_003]!)] : []));
    await record(chain, upstream, again);
    await sync(indexer);
    const fresh = build(upstream);
    await sync(fresh.indexer);
    for (const t of ["relayed_feed", "relayed_round"]) {
      expect(db.query(`SELECT * FROM ${t} ORDER BY 1, 2`).all(), t).toEqual(fresh.db.query(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
    }
    expect(relayedRounds(db, FEED).map((r) => [r.round, r.observedAt])).toEqual([
      [2, T + 80],
      [1, T + 5],
    ]);
    expect(relayedRounds(db, FEED2)).toEqual([]);
    // the feed's source keeps its own cursor (a template child of the SignerSet's FeedDeployed)
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM cursor WHERE source = ?").get(relayedFeedSourceId(FEED))!.n).toBe(1);
  });

  test("a store reset wipes the ledger with the rest of the Sagitta data", async () => {
    const { upstream } = await story(ROUNDS);
    const { db, indexer } = build(upstream);
    await sync(indexer);
    expect(relayedFeeds(db).length).toBe(2);
    resetSagittaStore(db, { chain: false });
    expect(relayedFeeds(db)).toEqual([]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM relayed_round").get()!.n).toBe(0);
    expect(db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM child_source WHERE id = ?").get(relayedFeedSourceId(FEED))!.n).toBe(0);
  });
});

describe("memecoin pool feeds (Registry.PoolFeedListed)", () => {
  const SOLANA = "0xac34a2a57879dd323ecc7d6ac5bde5aa2b94a61ed44d88a13859b549ff6d580d" as Hex;
  const ROBINHOOD = "0x4c583a970094e332eaa480a6f7478093ea9b680af9ffceecda5867d8bb2afb4a" as Hex;
  const POOL = `0x${"5a".repeat(32)}` as Hex;
  const POOL_ID = `0x${"0c".repeat(32)}` as Hex;
  const listed = (feed: Address, origin: Hex, pool: Hex): LogSpec =>
    logOf(registryAbi as Abi, A.registry, "PoolFeedListed", { feedId: `0x${feed.slice(2).padStart(64, "0")}` as Hex, feed, origin, pool });

  async function poolStory(): Promise<{ chain: FakeChain; upstream: TxUpstream }> {
    const chain = new FakeChain(1_000);
    const upstream = new TxUpstream(new FakeUpstream(chain));
    chain.mine(1);
    chain.mine(1, () => [deployed(FEED, SOURCE, 18, "BONK / SOL"), deployed(FEED2, SOURCE2, 18, "BONK / ETH")]);
    chain.mine(1, () => [listed(FEED, SOLANA, POOL)]);
    chain.mine(1, () => [listed(FEED2, ROBINHOOD, POOL_ID)]);
    chain.mine(8);
    return { chain, upstream };
  }

  test("each listing's feed, feed id, origin word and pool word, in listing order; a reorg and a reset leave a fresh index", async () => {
    const { chain, upstream } = await poolStory();
    const { db, indexer } = build(upstream);
    await sync(indexer);
    expect(poolFeeds(db).map((p) => [p.feed, p.origin, p.pool, p.blockNumber])).toEqual([
      [low(FEED), SOLANA, POOL, 1_003],
      [low(FEED2), ROBINHOOD, POOL_ID, 1_004],
    ]);
    expect(poolFeedOf(db, FEED)?.feedId).toBe(`0x${FEED.slice(2).toLowerCase().padStart(64, "0")}` as Hex);
    expect(poolFeedOf(db, KEEPER)).toBeNull();
    // the Registry's other folds read past it
    expect(registryState(db).pausedFeeds.size).toBe(0);
    // blocks 1,004+ replaced: the second listing is gone
    chain.reorg(1_003, 9, () => []);
    await sync(indexer);
    expect(poolFeeds(db).map((p) => p.feed)).toEqual([low(FEED)]);
    resetSagittaStore(db, { chain: false });
    expect(poolFeeds(db)).toEqual([]);
  });
});
