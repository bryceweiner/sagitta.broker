// The memecoin relay (M3): the price signer's pool rounds on M0's recorded origin data (services/box/test/fixtures/meme,
// served by test/meme-chains.ts), signed twice to the byte and held to the probe's recorded readings and the shared
// vectors (contracts/test/vectors/relayed.json, "pool"); a listing round's pool rules and refusals; the relay chore's pool
// thresholds and listing asks; and the pool watchdog, which fires on a round whose answer or marks were altered.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEED_CLASS } from "@sagitta/config/feed-identity";
import { poolSource, poolWordOf } from "@sagitta/config/origins";
import { feedId, packSignatures, poolReading, poolTargetOf, postDigest, relayedFeedAbi, signerSetAbi, type Work } from "@sagitta/sdk";
import { type Address, decodeFunctionData, encodeFunctionData, getAddress, type Hex, keccak256, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Alerts } from "../src/alerts/alerts";
import type { AlertText } from "../src/alerts/format";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ASK_RING_MS, askServedAt, listingAsks, recordListingAsk } from "../src/keeper/asks";
import { ChoreRegistry, KeeperLoop, type Chore, type Signer, type TxIntent } from "../src/keeper/loop";
import { RELAY_LANE, relayChores, STANDBY_DELAY_S, type RelayChain } from "../src/keeper/relay";
import { pauseTarget, SCOPE, Sentinel } from "../src/keeper/sentinel";
import { liveWatchChain, type PostedRound, RETRY_PAGE_MS, type WatchChain } from "../src/keeper/watchdog";
import { earliestRoundProblem, HELD_FEEDS_MAX, poolRoundProblem, poolWatchChores, POOL_WATCH_KV, RECHECK_MAX, RECHECK_READS_PER_RUN } from "../src/keeper/watchdog-pool";
import { createLogger, silentLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/solana";
import type { ElysiumReads, FeedRound, MarketWait, PoolFeedEntry } from "../src/signer/chain";
import { FeedSampler } from "../src/signer/chainlink";
import { ClockGate } from "../src/signer/clock";
import { SignerClient } from "../src/signer/client";
import { StockSampler } from "../src/signer/jupiter";
import { dueRound, PONS_FOLLOW, PonsMarks, PumpFollower, pumpMarks } from "../src/signer/pool";
import type { PoolRequest, SignResponse } from "../src/signer/protocol";
import { LedgerReader } from "../src/signer/pumpswap";
import { signerHandler } from "../src/signer/server";
import { AuditLog, PoolAudit, POOL_AUDIT_KEEP_S, ponsMarkJson, SignerService } from "../src/signer/service";
import { fakeIssuer } from "./issuer";
import { legacyMint, loadPons, loadPump, poolVectors, ponsRobinhood, pumpSolana, type FakeRobinhood, type FakeSolana } from "./meme-chains";

const quiet = createLogger({ level: "error", sink: () => {} });
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const POSTER = "0x00000000000000000000000000000000000000aa" as Address;
const SET = "0x0000000000000000000000000000000000005e75" as Address;
const FEED = "0x000000000000000000000000000000000000fee1" as Address;
const OTHER_FEED = "0x000000000000000000000000000000000000fee2" as Address;
const MARKET = "0x00000000000000000000000000000000000000b1" as Address;
const CHAIN = 99_901;

const PUMP = loadPump();
const PONS = loadPons();
const VECTORS = poolVectors();

/** Elysium as the pool path reads it: one pool feed, its rounds, its markets' barriers, the Registry's entry for its pool. */
class PoolReads implements ElysiumReads {
  rounds: FeedRound[] = [];
  waits: MarketWait[] = [];
  entry: PoolFeedEntry | null = null;
  tip = 0;
  desc = "TEST / SOL";
  predicted: Address = FEED;
  owner: Address = SET;

  constructor(
    readonly feedAddress: Address,
    readonly source: Hex,
  ) {}

  /** Lands a round as RelayedFeed would store it. */
  land(r: { answer: bigint; observedAt: number; ref: bigint }): void {
    this.rounds.push({ n: BigInt(this.rounds.length + 1), answer: r.answer, observedAt: r.observedAt, postedAt: r.observedAt + 3, ref: r.ref, flags: 0 });
  }

  /** Lists the feed in the Registry's Pool class. */
  list(feedClass: number = FEED_CLASS.Pool): void {
    this.entry = { feedId: feedId(this.feedAddress) as Hex, proxy: this.feedAddress, feedClass, listable: true };
  }

  async feed(feed: Address) {
    if (feed.toLowerCase() !== this.feedAddress.toLowerCase()) throw new Error("returned no data (0x)");
    return { feed, owner: this.owner, source: this.source, decimals: 18, latest: this.rounds.at(-1) ?? null };
  }

  async round(_feed: Address, n: bigint) {
    return this.rounds[Number(n) - 1] ?? null;
  }

  async markets() {
    return this.waits;
  }

  async tipTime() {
    return this.tip;
  }

  async poolFeedOf() {
    return this.entry;
  }

  async description() {
    return this.desc;
  }

  readonly signerSet = {
    registry: async () => "0x0000000000000000000000000000000000000e91" as Address,
    predictFeed: async () => this.predicted,
    isSigner: async () => true,
  };

  code = async () => true;
}

const pumpWord = poolWordOf("solana", PUMP.pool.address)!;
const ponsWord = poolWordOf("robinhood", PONS.poolId)!;

interface Setup {
  service: SignerService;
  reads: PoolReads;
  audit: PoolAudit;
  client: SignerClient;
  setNow(ms: number): void;
}

/** A signer over the fixtures' chains: `solana` and `robinhood` fakes, a clock the test sets, one pool feed. */
function setup(o: { solana?: FakeSolana; robinhood?: FakeRobinhood; origin: "solana" | "robinhood"; feed?: Address; description?: string; poolId?: Hex }): Setup {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-ely-pool-"));
  const db = openDatabase(join(dir, "signer.sqlite"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let nowMs = 0;
  const now = () => nowMs;
  const feed = o.feed ?? FEED;
  const source = o.origin === "solana" ? poolSource("solana", pumpWord) : poolSource("robinhood", o.poolId ? poolWordOf("robinhood", o.poolId)! : ponsWord);
  const reads = new PoolReads(feed, source);
  reads.desc = o.description ?? (o.origin === "solana" ? "TEST / SOL" : "HEY / ETH");
  reads.predicted = feed;
  const sampler = new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}"), now });
  const feeds = new FeedSampler({ rpc: { priority: "keeper", call: async () => ({ value: [] }), callWithMeta: async () => ({ result: null, via: "x" }), has: () => true } as BoundRpc, tracked: () => [], now });
  const audit = new PoolAudit(db);
  const reader = o.solana ? new LedgerReader(o.solana) : null;
  const pons = o.robinhood ? new PonsMarks({ rpc: o.robinhood, now }) : null;
  const clock = new ClockGate({
    solana: async () => (o.solana ? o.solana.tip : Math.floor(now() / 1000)),
    elysium: async () => reads.tip,
    robinhood: async () => (o.robinhood ? o.robinhood.headTime : Math.floor(now() / 1000)),
    now,
  });
  const service = new SignerService({
    key: privateKeyToAccount(SIGNER_KEY),
    chainId: CHAIN,
    signerSet: SET,
    reads,
    sampler,
    feeds,
    audit: new AuditLog(db),
    posters: [POSTER],
    role: "primary",
    issuer: fakeIssuer({ mintAuthority: null }),
    clock,
    now,
    pools: { sources: { solana: reader, robinhood: o.robinhood ?? null, pons }, audit, follower: reader ? new PumpFollower({ reader, now }) : null },
  });
  const handler = signerHandler({ service, sampler, feeds, audit: new AuditLog(db), log: quiet });
  return { service, reads, audit, client: new SignerClient({ handler }), setNow: (ms) => (nowMs = ms) };
}

const pumpReq = (o: Partial<PoolRequest> = {}): PoolRequest => ({ kind: "pool", feed: FEED, poster: POSTER, origin: "solana", pool: PUMP.pool.address, ...o });
const ponsReq = (o: Partial<PoolRequest> = {}): PoolRequest => ({ kind: "pool", feed: FEED, poster: POSTER, origin: "robinhood", pool: PONS.poolId, ...o });

/** RelayedFeed's checks on a signed round: the digest for the feed, chain and poster, and the signer behind it. */
async function verified(r: Awaited<ReturnType<SignerService["pool"]>>) {
  expect(r.refused).toEqual([]);
  expect(r.round).not.toBeNull();
  const digest = postDigest({ feed: r.feed as Address, chainId: CHAIN, answer: BigInt(r.round!.answer), observedAt: r.round!.observedAt, ref: BigInt(r.round!.ref), flags: r.round!.flags, poster: POSTER });
  expect(r.digest).toBe(digest);
  expect(await recoverAddress({ hash: digest, signature: r.signature as Hex })).toBe(privateKeyToAccount(SIGNER_KEY).address);
  return r.round!;
}

describe("identical rounds on recorded data (the M3 gate)", () => {
  test("Pump.fun: every recorded 15 s reading is signed twice to the byte, as the probe and the shared vectors read it", async () => {
    for (const w of PUMP.readings.w15) {
      const signed: string[] = [];
      for (let run = 0; run < 2; run++) {
        // a fresh signer each run: its own database, its own reader over the same recorded ledger
        const sol = pumpSolana(PUMP, { tip: w.T + 2 });
        const s = setup({ solana: sol, origin: "solana" });
        s.setNow((w.T + 3) * 1000 + 500);
        s.reads.tip = w.T + 3;
        s.reads.list();
        // a ticket committed 20 s before T rides the round at T (poolTargetOf)
        expect(poolTargetOf(w.T - 20)).toBe(w.T);
        s.reads.waits = [{ market: MARKET, barrier: w.T - 20 }];
        const r = await s.service.pool(pumpReq());
        const round = await verified(r);
        expect(round.observedAt).toBe(w.T);
        expect(round.flags).toBe(0);
        const vector = VECTORS.find((v) => v.name === `M0's PumpSwap reading at ${w.T}`)!;
        expect(round.answer).toBe(vector.answer);
        expect(round.ref).toBe(vector.ref);
        const logged = s.audit.get(FEED, w.T)!;
        expect(logged.meanTickWad).toBe(w.tickWad);
        expect(logged.marks.map((m) => m.tickWad)).toEqual([w.T - 10, w.T - 5, w.T].map((m) => PUMP.marks.find((x) => x.m === m)!.tickWad!));
        // asked again, the same round as logged
        const again = await s.service.pool(pumpReq());
        expect(again.signature).toBe(r.signature);
        signed.push(JSON.stringify({ round: r.round, digest: r.digest, signature: r.signature }));
      }
      expect(signed[1]).toBe(signed[0]!);
    }
  });

  test("Pons: every recorded 15 s reading is signed twice to the byte from the marks proven at their header pairs", async () => {
    for (const w of PONS.readings.w15) {
      const signed: string[] = [];
      for (let run = 0; run < 2; run++) {
        const rh = ponsRobinhood(PONS, { headTime: w.T + 4 });
        const s = setup({ robinhood: rh, origin: "robinhood" });
        s.setNow((w.T + 5) * 1000 + 500);
        s.reads.tip = w.T + 5;
        s.reads.list();
        s.reads.waits = [{ market: MARKET, barrier: w.T - 20 }];
        const r = await s.service.pool(ponsReq());
        const round = await verified(r);
        expect(round.observedAt).toBe(w.T);
        const vector = VECTORS.find((v) => v.name === `M0's Pons reading at ${w.T}`)!;
        expect(round.answer).toBe(vector.answer);
        expect(round.ref).toBe(vector.ref);
        const logged = s.audit.get(FEED, w.T)!;
        expect(logged.meanTickWad).toBe(w.tickWad);
        expect(logged.marks.every((m) => /:swap=\d+$/.test(m.inputs) || m.inputs.endsWith(":swap=none"))).toBe(true);
        signed.push(JSON.stringify({ round: r.round, digest: r.digest, signature: r.signature }));
      }
      expect(signed[1]).toBe(signed[0]!);
    }
  });
});

describe("listing rounds: the pool rules before a pool feed's first round", () => {
  /** A Pump.fun listing at the fixture's 1796049480 (tip 482: marks 470, 475 and 480 final; a pool transaction at 415 ≤ 420). */
  const pumpListing = (o: { symbol?: string; description?: string; mint?: Uint8Array; tip?: number } = {}) => {
    const tip = o.tip ?? 1_796_049_482;
    const sol = pumpSolana(PUMP, { tip, ...(o.symbol ? { symbol: o.symbol } : {}), ...(o.mint ? { mint: o.mint } : {}) });
    const s = setup({ solana: sol, origin: "solana", ...(o.description ? { description: o.description } : {}) });
    s.setNow((tip + 1) * 1000 + 500);
    s.reads.tip = tip + 1;
    return s;
  };

  test("a Pump.fun pool feed not yet in the Registry: signed at the newest final grid time once the rules pass", async () => {
    const s = pumpListing();
    const round = await verified(await s.service.pool(pumpReq()));
    expect(round.observedAt).toBe(1_796_049_480);
    expect(round.answer).toBe(VECTORS.find((v) => v.name === "M0's PumpSwap reading at 1796049480")!.answer);
    const logged = s.audit.get(FEED, 1_796_049_480)!;
    expect([logged.listing, logged.coin, logged.origin, logged.pool]).toEqual([true, PUMP.pool.facts.mint0, "solana", PUMP.pool.address]);
    // the pool is followed while the listing asks, and the round over the socket is the same
    expect(s.service.poolsFollowed).toEqual({ solana: 1, robinhood: 0 });
    expect((await s.client.pool(pumpReq())).signature).toBe((await s.service.pool(pumpReq())).signature);
  });

  test("refusals: the stem, reserved and house stems, the mint, the pool's age, the feed's identity, a fresh round", async () => {
    const why = async (s: Setup, req = pumpReq()) => {
      const r = await s.service.pool(req);
      expect(r.round).toBeNull();
      return `${r.refused[0]!.cause}: ${r.refused[0]!.why}`;
    };
    expect(await why(pumpListing({ description: "BONK / SOL" }))).toMatch(/^rule: the description's stem BONK does not name the coin .*whose symbol gives TEST/);
    expect(await why(pumpListing({ symbol: "TSLA", description: "TSLA / SOL" }))).toMatch(/^rule: the stem TSLA is a stock's or a crypto feed's/);
    expect(await why(pumpListing({ symbol: "HYPE", description: "HYPE / SOL" }))).toMatch(/^rule: the stem HYPE is the house token's or a native coin's/);
    expect(await why(pumpListing({ symbol: "$$$" }))).toMatch(/^rule: the coin .* symbol has no letter or digit/);
    expect(await why(pumpListing({ mint: legacyMint(6, "11111111111111111111111111111112") }))).toBe("rule: the coin's mint keeps a freeze authority");
    // at 1796049465 the pool's oldest transaction (415) is not 60 s back
    expect(await why(pumpListing({ tip: 1_796_049_467 }))).toMatch(/^rule: the pool was not 60 s old at the round/);
    const notOurs = pumpListing();
    notOurs.reads.predicted = OTHER_FEED;
    expect(await why(notOurs)).toMatch(/^rule: the feed is not the signer set's for the pool: .* is not the signer set's feed for the Solana pool/);
    const fresh = pumpListing();
    fresh.reads.land({ answer: 1n, observedAt: 1_796_049_200, ref: 1n });
    expect(await why(fresh)).toMatch(/^wait: the feed holds a round fresh enough to list on/);
  });

  test("refusals before any read of the pool: another pool's source, the pool's other feed, another class, a non-pool request", async () => {
    const why = async (s: Setup, req: PoolRequest) => {
      const r = await s.service.pool(req);
      return `${r.refused[0]!.cause}: ${r.refused[0]!.why}`;
    };
    const s = pumpListing();
    expect(await why(s, pumpReq({ pool: "So11111111111111111111111111111111111111112" }))).toMatch(/^rule: the feed's source is not the solana pool/);
    s.reads.entry = { feedId: feedId(OTHER_FEED) as Hex, proxy: OTHER_FEED, feedClass: FEED_CLASS.Pool, listable: true };
    expect(await why(s, pumpReq())).toMatch(/^rule: the Registry's feed for this pool is .*: a pool takes one feed, ever/);
    s.reads.list(FEED_CLASS.Crypto);
    expect(await why(s, pumpReq())).toBe("rule: the Registry lists this pool feed in class 0, not the Pool class");
    s.reads.list();
    s.reads.waits = [{ market: MARKET, barrier: 0 }];
    expect(await why(s, pumpReq())).toMatch(/^wait: no ticket on this feed waits for a round/);
  });

  test("a Pons pool feed: the canonical native-ETH pool by its Pons V2 record, FactoryBase's refusals and the symbol", async () => {
    const rh = ponsRobinhood(PONS, { headTime: 1_796_049_924 });
    const s = setup({ robinhood: rh, origin: "robinhood" });
    s.setNow(1_796_049_925_500);
    s.reads.tip = 1_796_049_925;
    const round = await verified(await s.service.pool(ponsReq()));
    expect(round.observedAt).toBe(1_796_049_920);
    expect(round.answer).toBe(VECTORS.find((v) => v.name === "M0's Pons reading at 1796049920")!.answer);
    expect(s.audit.get(FEED, 1_796_049_920)).toMatchObject({ listing: true, coin: getAddress(PONS.coin), origin: "robinhood", pool: PONS.poolId });
    expect(s.service.poolsFollowed).toEqual({ solana: 0, robinhood: 1 });
    // another stem than the coin's symbol
    const other = setup({ robinhood: ponsRobinhood(PONS, { headTime: 1_796_049_924, symbol: "UPOCH" }), origin: "robinhood" });
    other.setNow(1_796_049_925_500);
    other.reads.tip = 1_796_049_925;
    const r = await other.service.pool(ponsReq());
    expect(r.refused[0]?.why).toMatch(/the description's stem HEY does not name the coin .* whose symbol gives UPOCH/);
  });

  test("the clock gate holds Robinhood Chain's tip for a Pons round", async () => {
    const rh = ponsRobinhood(PONS, { headTime: 1_796_049_924 });
    const s = setup({ robinhood: rh, origin: "robinhood" });
    s.setNow(1_796_049_925_500);
    s.reads.tip = 1_796_049_935; // Elysium 10 s ahead of Robinhood Chain and the box
    const r = await s.service.pool(ponsReq());
    expect(r.refused[0]).toMatchObject({ cause: "clock" });
    expect(r.refused[0]!.why).toMatch(/Robinhood Chain's tip reads 1796049924, Elysium's 1796049935/);
  });

  test("a listing ask for a PoolId that is no Pons V2 coin's canonical pool is refused before the prover follows it", async () => {
    const rh = ponsRobinhood(PONS, { headTime: 1_796_049_924 });
    const bogus = `0x${"5a".repeat(32)}` as Hex;
    const s = setup({ robinhood: rh, origin: "robinhood", poolId: bogus });
    s.setNow(1_796_049_925_500);
    s.reads.tip = 1_796_049_925;
    const r = await s.service.pool(ponsReq({ pool: bogus }));
    expect(r.round).toBeNull();
    expect(r.refused[0]).toMatchObject({ cause: "rule" });
    expect(s.service.poolsFollowed).toEqual({ solana: 0, robinhood: 0 });
    // asked again within LISTING_VERDICT_MS: the verdict kept, the pool's records not read again
    const calls = rh.calls.length;
    expect((await s.service.pool(ponsReq({ pool: bogus }))).refused[0]!.why).toBe(r.refused[0]!.why);
    expect(rh.calls.slice(calls).filter((m) => m === "eth_call")).toEqual([]);
  });
});

describe("Solana's finality and its history listing as one view (minContextSlot)", () => {
  test("a node whose finalized listing lags the tip read refuses the round (rpc), never a different answer (probe-lag)", async () => {
    for (const w of PUMP.readings.w15) {
      const honest = pumpSolana(PUMP, { tip: w.T + 1 });
      const behind = pumpSolana(PUMP, { tip: w.T + 1 });
      // a node that reports the finalized tip at T + 1 but lists the vaults' histories from a view 2 s behind it
      const lagging = {
        async call<R>(method: string, params: readonly unknown[]): Promise<R> {
          if (method !== "getSignaturesForAddress" && method !== "getTransaction") return behind.call<R>(method, params);
          behind.tip = w.T - 1;
          try {
            return await behind.call<R>(method, params);
          } finally {
            behind.tip = w.T + 1;
          }
        },
      };
      const a = await pumpMarks(new LedgerReader(lagging), PUMP.pool.address, w.T);
      expect(a).toMatchObject({ cause: "rpc" });
      expect("refused" in a ? a.refused : "").toMatch(/history below the finalized slot \d+ the tip read/);
      const b = await pumpMarks(new LedgerReader(honest), PUMP.pool.address, w.T);
      if ("refused" in b) throw new Error(b.refused);
      const round = poolReading(w.T, b.marks);
      expect("answer" in round ? round.answer : null).toBe(BigInt(VECTORS.find((v) => v.name === `M0's PumpSwap reading at ${w.T}`)!.answer));
    }
  });
});

describe("the signer's Pons follower and its socket", () => {
  const tau0 = PONS.marks[0]!.tau;

  test("a mark that failed to prove is tried again on the next tick", async () => {
    const rh = ponsRobinhood(PONS, { headTime: tau0 + 4 });
    let fail = 1;
    const flaky = {
      async call<R>(method: string, params: readonly unknown[]): Promise<R> {
        if (method === "eth_getProof" && fail-- > 0) throw new Error("upstream timeout");
        return rh.call<R>(method, params);
      },
    };
    let now = (tau0 + 10) * 1000; // its first mark: tau0
    const pm = new PonsMarks({ rpc: flaky, now: () => now });
    pm.follow(PONS.poolId, 60_000);
    expect(await pm.tick()).toEqual({ proven: 0, failed: 1 });
    expect(pm.get(PONS.poolId, tau0)).toBeNull();
    now += 1_000;
    expect(await pm.tick()).toEqual({ proven: 1, failed: 0 });
    expect(pm.get(PONS.poolId, tau0)).not.toBeNull();
  });

  test("more pools than a tick takes: the relay's named first, then the least recently taken, so failing pools never crowd one out", async () => {
    const rh = ponsRobinhood(PONS, { headTime: tau0 + 4 });
    let now = (tau0 + 10) * 1000;
    const pm = new PonsMarks({ rpc: rh, now: () => now });
    // as many pools as a tick takes, named by the relay, whose marks never prove; then a listing ask's pool
    for (let i = 1; i <= PONS_FOLLOW.poolsPerTick; i++) pm.follow(`0x${i.toString(16).padStart(64, "0")}`, 60_000);
    pm.follow(PONS.poolId, 60_000, false);
    await pm.tick();
    expect(pm.get(PONS.poolId, tau0)).toBeNull(); // the named pools first: the asked one waits
    pm.follow(PONS.poolId, 60_000); // now named too
    now += 1_000;
    await pm.tick();
    expect(pm.get(PONS.poolId, tau0)).not.toBeNull(); // taken before the pools the last tick took
  });

  test("/v1/hot: a due round is a grid time within a day of the box's clock; anything else is dropped", async () => {
    const got: unknown[] = [];
    const handler = signerHandler({ service: { follow: (p: unknown) => void got.push(p) } as never, sampler: { hot: () => {} } as never, feeds: { hot: () => {} } as never, audit: {} as never, log: quiet });
    const T = Math.floor(Date.now() / 5_000) * 5;
    const due = [T, T + 1, T - 2.5, -5, 0, 1e300, "1", T + 2 * 86_400, 2 ** 53];
    const res = await handler(new Request("http://signer/v1/hot", { method: "POST", body: JSON.stringify({ pools: [{ origin: "solana", pool: PUMP.pool.address, due }] }) }));
    expect(res.status).toBe(200);
    expect(got).toEqual([[{ origin: "solana", pool: PUMP.pool.address, due: [T] }]]);
    expect([5, 10, 12, Number.NaN, 2 ** 53].map(dueRound)).toEqual([false, true, false, false, false]);
  });

  test("the pool audit log keeps POOL_AUDIT_KEEP_S of rounds, pruned at most hourly", () => {
    const db = openDatabase(":memory:");
    cleanups.push(() => db.close());
    const audit = new PoolAudit(db);
    const at = (observedAt: number) => ({ feed: FEED, origin: "solana" as const, pool: PUMP.pool.address, observedAt, ref: "1", answer: "1", meanTickWad: "0", flags: 0, signer: SIGNER, poster: POSTER, at: observedAt * 1000, listing: false, coin: null, marks: [{ m: observedAt - 10, tickWad: "0", ref: "1", inputs: "x" }] });
    const t0 = 1_796_000_000;
    audit.put(at(t0));
    audit.put(at(t0 + POOL_AUDIT_KEEP_S - 5)); // prunes what is older than t0 - 5
    audit.put(at(t0 + POOL_AUDIT_KEEP_S + 5)); // within the hour of the last prune: none
    expect(audit.get(FEED, t0)).not.toBeNull();
    audit.put(at(t0 + POOL_AUDIT_KEEP_S + 3_605)); // an hour on: t0's round and its marks go
    expect(audit.get(FEED, t0)).toBeNull();
    expect(db.query("SELECT COUNT(*) AS n FROM pool_marks WHERE observed = ?").get(t0)).toEqual({ n: 0 });
    expect(audit.get(FEED, t0 + POOL_AUDIT_KEEP_S - 5)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The relay chore and the listing asks
// ---------------------------------------------------------------------------------------------------------------

const KEEPER = POSTER;
const PEER = "0x00000000000000000000000000000000000000ab" as Address;
const SIGNER = privateKeyToAccount(SIGNER_KEY).address;

/** A keeper loop around `chores`, sending through a fake signer that records each intent and mines it. */
function loop(chores: Chore[], o: { now?: () => number; dryRun?: boolean } = {}) {
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const alerts: AlertText[] = [];
  const a = new Alerts({ log: quiet, telegram: null, label: "mainnet" });
  for (const level of ["warn", "error", "info"] as const) (a as unknown as Record<string, (t: AlertText) => void>)[level] = (t: AlertText) => void alerts.push(t);
  const sent: TxIntent[] = [];
  const signer: Signer = { address: KEEPER, send: async (tx) => (sent.push(tx), `0x${"11".repeat(32)}` as Hex) };
  const keeper = new KeeperLoop({ registry: new ChoreRegistry().register(...chores), rpc: {} as never, db, kv, log: silentLogger, alerts: a, dryRun: o.dryRun ?? false, loopMs: 60_000, signer, minLoopMs: 10, jitter: 0, ...(o.now ? { now: o.now } : {}) });
  cleanups.push(() => void keeper.stop(), () => db.close());
  return { keeper, sent, alerts, kv };
}

/** The relay's view of the signer: pool rounds signed from what `answer` gives, every request recorded. */
function poolSigner(answer: (req: PoolRequest) => { answer: bigint; observedAt: number; ref: bigint } | null) {
  const asked: PoolRequest[] = [];
  const hot: unknown[] = [];
  const respond = async (req: PoolRequest): Promise<SignResponse> => {
    asked.push(req);
    const r = answer(req);
    if (!r) return { signer: SIGNER, feed: req.feed, chainId: CHAIN, poster: req.poster, round: null, digest: null, signature: null, refused: [{ why: "not yet", cause: "window" }] };
    const digest = postDigest({ feed: req.feed as Address, chainId: CHAIN, ...r, flags: 0, poster: req.poster as Address });
    return { signer: SIGNER, feed: req.feed, chainId: CHAIN, poster: req.poster, round: { answer: r.answer.toString(), observedAt: r.observedAt, ref: r.ref.toString(), flags: 0 }, digest, signature: await privateKeyToAccount(SIGNER_KEY).sign({ hash: digest }), refused: [] };
  };
  const no = async () => Promise.reject(new Error("not asked in this test"));
  return { asked, hot, api: { stock: no, feed: no, hype: no, pool: respond, hot: async (_m: unknown, _f: unknown, _s: unknown, pools: unknown) => void hot.push(pools), log: async () => [], poolLog: async () => [], ponsMark: async () => null, sample: no, observed: no, health: no } as never };
}

/** One market on a pool feed with a ticket at `barrier`, the feed's rounds, Elysium's clock. */
function poolChain(o: { barrier: number; tip: number; rounds?: FeedRound[] }): RelayChain {
  const work: Work = { executable: false, readingReady: false, lost: false, silent: false, retirable: false, barrier: o.barrier, accruedBurn: 0n };
  return {
    work: async (markets) => new Map(markets.map((m) => [m, work])),
    feed: async (feed) => ({ feed, owner: SET, source: poolSource("solana", pumpWord), decimals: 18, latest: o.rounds?.at(-1) ?? null }),
    round: async (_f, n) => o.rounds?.[Number(n) - 1] ?? null,
    tipTime: async () => o.tip,
  };
}

describe("the relay chore: pool feeds ride poolTargetOf(commit), named to the signer from the ticket on", () => {
  const c = 1_796_049_466;
  const T = poolTargetOf(c);
  const deps = (signer: ReturnType<typeof poolSigner>, chain: RelayChain, role: "primary" | "standby" = "primary") =>
    relayChores({
      keeper: KEEPER,
      role,
      signer: signer.api,
      chain: () => chain,
      feedMarkets: async () => new Map([[FEED, [MARKET]]]),
      poolFeeds: async () => new Map([[FEED, { origin: "solana" as const, pool: PUMP.pool.address }]]),
      lastChanceTipWei: 100_000_000n,
    });

  test("before T: no ask, but the pool is named with its due round; from T: the round at T is asked for and posted", async () => {
    expect(T).toBe(c + 19);
    const signer = poolSigner(() => ({ answer: 74_129_991_520_450n, observedAt: T, ref: 475_798_345n }));
    const early = loop(deps(signer, poolChain({ barrier: c, tip: T - 1 })));
    await early.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toEqual([]);
    expect(signer.hot).toEqual([[{ origin: "solana", pool: PUMP.pool.address, due: [T] }]]);
    const due = loop(deps(signer, poolChain({ barrier: c, tip: T })));
    const r = await due.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toEqual([{ kind: "pool", feed: FEED, poster: KEEPER, origin: "solana", pool: PUMP.pool.address, dryRun: false }]);
    expect(r?.chores[0]?.note).toContain("1 rounds posted");
    expect(due.sent).toHaveLength(1);
    expect(decodeFunctionData({ abi: relayedFeedAbi, data: due.sent[0]!.data }).args.slice(0, 4)).toEqual([74_129_991_520_450n, T, 475_798_345n, 0]);
    expect(due.sent[0]!.label).toContain("post a pool round");
  });

  test("a round at T on the feed: nothing waits; the standby waits STANDBY_DELAY_S past T", async () => {
    const signer = poolSigner(() => ({ answer: 1n, observedAt: T, ref: 1n }));
    const done = loop(deps(signer, poolChain({ barrier: c, tip: T + 30, rounds: [{ n: 1n, answer: 1n, observedAt: T, postedAt: T + 3, ref: 1n, flags: 0 }] })));
    await done.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toEqual([]);
    const standby = loop(deps(signer, poolChain({ barrier: c, tip: T + Number(STANDBY_DELAY_S) - 1 }), "standby"));
    await standby.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toEqual([]);
    const late = loop(deps(signer, poolChain({ barrier: c, tip: T + Number(STANDBY_DELAY_S) }), "standby"));
    await late.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toHaveLength(1);
  });

  test("a listing ask buys one listing round (listing: true) on a feed no market reads; served once per ASK_RING_MS; a fresh round drops it", async () => {
    let now = 1_796_049_500_000;
    const rounds: FeedRound[] = [];
    const signer = poolSigner(() => ({ answer: 74_129_991_520_450n, observedAt: 1_796_049_480, ref: 475_798_345n }));
    const l = loop(
      relayChores({ keeper: KEEPER, role: "standby", signer: signer.api, chain: () => poolChain({ barrier: 0, tip: Math.floor(now / 1000), rounds }), feedMarkets: async () => new Map(), lastChanceTipWei: 1n }),
      { now: () => now },
    );
    recordListingAsk(l.kv, { feed: FEED, origin: "solana", pool: PUMP.pool.address, at: now });
    expect(listingAsks(l.kv, now)).toHaveLength(1);
    const r = await l.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toEqual([{ kind: "pool", feed: FEED, poster: KEEPER, origin: "solana", pool: PUMP.pool.address, dryRun: false, listing: true }]);
    expect(r?.chores[0]?.note).toContain("1 rounds posted");
    expect(l.sent[0]!.label).toContain("post a listing round");
    expect(askServedAt(l.kv, FEED)).toBe(now);
    // its round sent, the ask is dropped; asked again, the feed is not served again within ASK_RING_MS
    expect(listingAsks(l.kv, now)).toEqual([]);
    now += 60_000;
    recordListingAsk(l.kv, { feed: FEED, origin: "solana", pool: PUMP.pool.address, at: now });
    await l.keeper.runLane(RELAY_LANE);
    expect(signer.asked).toHaveLength(1);
    expect(ASK_RING_MS).toBe(30 * 60_000);
    // an ask on a feed that already holds a round fresh enough to list on is dropped with no post
    now += ASK_RING_MS;
    rounds.push({ n: 1n, answer: 1n, observedAt: Math.floor(now / 1000) - 5, postedAt: Math.floor(now / 1000), ref: 1n, flags: 0 });
    recordListingAsk(l.kv, { feed: FEED, origin: "solana", pool: PUMP.pool.address, at: now });
    const r2 = await l.keeper.runLane(RELAY_LANE);
    expect(r2?.chores[0]?.outcome).toBe("ok");
    expect(signer.asked).toHaveLength(1);
    expect(listingAsks(l.kv, now)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The pool watchdog
// ---------------------------------------------------------------------------------------------------------------

/** A signed post's transaction, as the watchdog reads it back: the round's own signatures in its calldata. */
async function postTx(p: Omit<PostedRound, "block" | "logIndex" | "tx">) {
  const digest = postDigest({ feed: p.feed, chainId: CHAIN, answer: p.answer, observedAt: p.observedAt, ref: p.ref, flags: p.flags, poster: p.poster });
  const account = privateKeyToAccount(SIGNER_KEY);
  const sigs = packSignatures([{ signer: account.address, signature: await account.sign({ hash: digest }) }]);
  return { from: p.poster, input: encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [p.answer, p.observedAt, p.ref, p.flags, sigs] }) };
}

/** A sentinel whose sends are recorded; the chain shows every signer active and nothing paused. */
function sentinel() {
  const sent: TxIntent[] = [];
  const sender: Signer = { address: "0x00000000000000000000000000000000000005e1", send: async (tx) => (sent.push(tx), `0x${"22".repeat(32)}` as Hex) };
  const s = new Sentinel({
    sender,
    address: sender.address,
    signerSet: SET,
    dryRun: false,
    log: silentLogger,
    alerts: new Alerts({ log: silentLogger, telegram: null, label: "mainnet" }),
    reads: { call: async (to) => `0x${"0".repeat(63)}${to === SET ? "1" : "0"}` as Hex },
    tipWei: 100_000_000n,
  });
  return { s, sent };
}

describe("the pool watchdog: every 5 s, each pool round recomputed from its origin (the M3 gate: a tampered round fires)", () => {
  const T = 1_796_049_485;
  const vector = VECTORS.find((v) => v.name === `M0's PumpSwap reading at ${T}`)!;
  const LISTED_AT = 900;
  const good = { feed: FEED, n: 2n, answer: BigInt(vector.answer), observedAt: T, ref: BigInt(vector.ref), flags: 0, poster: KEEPER } as const;
  const posted = (o: Partial<PostedRound> = {}): PostedRound => ({ ...good, block: 950, logIndex: 0, tx: `0x${"ab".repeat(32)}`, ...o });

  async function watch(
    rounds: PostedRound[],
    o: { pause?: "global" | "market"; barrier?: number; markets?: { market: Address; barrier: number }[]; prev?: number; description?: string; robinhood?: FakeRobinhood; signerMarks?: boolean; origin?: "solana" | "robinhood"; before?: (kv: Kv) => void } = {},
  ) {
    const origin = o.origin ?? "solana";
    const txs = new Map<Hex, { from: Address; input: Hex }>();
    for (const r of rounds) txs.set(r.tx, await postTx(r));
    const sol = pumpSolana(PUMP, { tip: T + 30 });
    const reads = new PoolReads(FEED, origin === "solana" ? poolSource("solana", pumpWord) : poolSource("robinhood", ponsWord));
    reads.desc = o.description ?? (origin === "solana" ? "TEST / SOL" : "HEY / ETH");
    const prevRound: FeedRound = { n: 1n, answer: 1n, observedAt: o.prev ?? T - 5, postedAt: (o.prev ?? T - 5) + 3, ref: 1n, flags: 0 };
    const markets = o.markets ?? [{ market: MARKET, barrier: o.barrier ?? 0 }];
    const chain: WatchChain = {
      head: async () => 1_000,
      posted: async (_feeds, from, to) => rounds.filter((r) => r.block >= from && r.block <= to),
      tx: async (hash) => txs.get(hash) ?? null,
      feed: (f) => reads.feed(f),
      round: async (_f, n) => (n === 1n ? prevRound : { n, answer: 0n, observedAt: rounds.find((r) => r.n === n)?.observedAt ?? 0, postedAt: (rounds.find((r) => r.n === n)?.observedAt ?? 0) + 3, ref: 0n, flags: 0 }),
      workAt: async (ms) => new Map(ms.map((m) => [m, { barrier: markets.find((x) => x.market === m)?.barrier ?? 0 }])),
    };
    const { s, sent } = sentinel();
    const rh = o.robinhood ?? null;
    const signer = poolSigner(() => null);
    const pons = rh ? new PonsMarks({ rpc: rh }) : null;
    if (o.signerMarks && pons) (signer.api as { ponsMark: unknown }).ponsMark = async (id: Hex, m: number) => ponsMarkJson(await pons.mark(id, m));
    const pool = origin === "solana" ? PUMP.pool.address : PONS.poolId;
    const chores = poolWatchChores({
      role: "primary",
      sentinel: s,
      signer: signer.api,
      pause: o.pause ?? "global",
      chain: () => chain,
      feeds: async () => new Map([[FEED, markets.map((x) => x.market)]]),
      poolFeeds: async () => new Map([[FEED, { feed: FEED, feedId: feedId(FEED) as Hex, origin, pool, block: LISTED_AT }]]),
      elysium: () => reads,
      signerSet: SET,
      posters: [KEEPER, PEER],
      chainId: CHAIN,
      fromBlock: 800,
      sources: { solana: new LedgerReader(sol), robinhood: rh, pons: null },
      archive: null,
    });
    const clock = { now: 1_796_050_000_000 };
    const l = loop(chores, { now: () => clock.now });
    o.before?.(l.kv);
    const r = await l.keeper.runLane("watchdog-pool");
    return { r, sent, alerts: l.alerts, kv: l.kv, keeper: l.keeper, clock };
  }
  const calls = (sent: TxIntent[]) => sent.map((t) => decodeFunctionData({ abi: signerSetAbi, data: t.data }));

  test("a round whose three marks recompute to its answer and ref passes; the cursor moves past it", async () => {
    const { r, sent, kv } = await watch([posted()]);
    expect(r?.chores[0]?.note).toBe("1 pool rounds recompute");
    expect(sent).toEqual([]);
    expect(kv.getJson(POOL_WATCH_KV.cursor)).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
  });

  test("an altered answer fires: the post's signer removed and new mints paused everywhere", async () => {
    const { r, sent, alerts } = await watch([posted({ answer: good.answer + 1n })]);
    expect(r?.chores[0]?.note).toContain("FIRED");
    expect(calls(sent)).toEqual([
      { functionName: "removeSigner", args: [SIGNER] },
      { functionName: "pause", args: [SCOPE.global, pauseTarget("global")] },
    ]);
    expect(alerts.find((a) => a.headline.includes("fired the sentinel"))?.what).toMatch(/its answer is \d+; its marks .* give \d+/);
  });

  test("altered marks fire: another ref, flags set, a time off the grid; in market mode the pool feed's every market pauses at once", async () => {
    for (const [p, why] of [
      [posted({ ref: good.ref - 1n }), /its ref is \d+; its last mark was read at/],
      [posted({ flags: 1 }), /a pool round carries flags 1/],
      [posted({ observedAt: T + 1 }), /is not on the 5 s grid/],
    ] as const) {
      const { sent, alerts } = await watch([p], { pause: "market" });
      expect(calls(sent)).toEqual([
        { functionName: "removeSigner", args: [SIGNER] },
        { functionName: "pause", args: [SCOPE.feed, pauseTarget("feed", feedId(FEED) as Hex)] },
      ]);
      expect(alerts.find((a) => a.headline.includes("fired the sentinel"))?.what).toMatch(why);
      expect(alerts.find((a) => a.headline.includes("fired the sentinel"))?.todo).toContain("lift the pool feed's pause");
    }
  });

  test("the earliest round: a later round chosen while the one the tickets needed could still post is paged, never fired on (the launch's policy)", async () => {
    // a ticket at T − 25 needed the round at T − 5, which could still post when the round at T landed (T + 3)
    expect(earliestRoundProblem(T, [T - 25], T - 15, T + 3)).toMatch(/its tickets needed the one at 1796049480/);
    expect(earliestRoundProblem(T, [T - 25], T - 15, T - 5 + 48)).toBeNull(); // past T − 5's window less the margins
    expect(earliestRoundProblem(T, [T - 20], T - 15, T + 3)).toBeNull();
    expect(earliestRoundProblem(T, [], T - 15, T + 3)).toBeNull(); // a listing round: no ticket waited
    expect(poolRoundProblem({ poster: PEER, flags: 0, observedAt: T }, [KEEPER, PEER])).toBeNull();
    const { r, sent, alerts } = await watch([posted()], { barrier: T - 25, prev: T - 15 });
    expect(sent).toEqual([]);
    expect(r?.chores[0]?.note).toBe("0 pool rounds recompute, 1 paged as not the earliest round");
    expect(alerts.find((a) => a.headline.includes("not the earliest round the tickets needed"))?.what).toMatch(/its tickets needed the one at 1796049480.*Its marks recompute, so the sentinel did not fire/);
  });

  test("the earliest round with two markets on the feed (probe-earliest): a threshold the round before reaches is not pending", async () => {
    // the probe's case: tickets at 400 and 410 need 420 and 430; the round at 420 posted, market 1 not yet executed
    expect(earliestRoundProblem(1_796_049_430, [1_796_049_400, 1_796_049_410], 1_796_049_420, 1_796_049_433)).toBeNull();
    expect(earliestRoundProblem(1_796_049_430, [1_796_049_400, 1_796_049_410], 1_796_049_420, 1_796_049_447)).toBeNull(); // the standby's
    // market 1's ticket rode the round before (T − 10); market 2's needs T
    const [c1, c2] = [T - 30, T - 20];
    expect([poolTargetOf(c1), poolTargetOf(c2)]).toEqual([T - 10, T]);
    expect(earliestRoundProblem(T, [c2], T - 10, T + 3)).toBeNull(); // once market 1 executed it
    // a round before that reached neither: the one at T − 10 was needed
    expect(earliestRoundProblem(T, [c1, c2], T - 15, T + 3)).toMatch(/its tickets needed the one at 1796049475/);
    const { r, sent, alerts } = await watch([posted()], { markets: [{ market: MARKET, barrier: c1 }, { market: "0x00000000000000000000000000000000000000b2", barrier: c2 }], prev: T - 10 });
    expect(r?.chores[0]?.note).toBe("1 pool rounds recompute");
    expect(sent).toEqual([]);
    expect(alerts).toEqual([]);
  });

  test("needsWork() at the block before a post: a market with no code there (listed later) reads as no barrier (probe-workat)", async () => {
    const later = "0x00000000000000000000000000000000000000b2" as Address;
    const word = (n: bigint) => n.toString(16).padStart(64, "0");
    const work = (barrier: bigint) => `0x${word(0n)}${word(1n)}${word(0n)}${word(0n)}${word(0n)}${word(barrier)}${word(0n)}`;
    const rpc = { priority: "keeper", call: async (_m: string, params: { to: string }[]) => (params[0]!.to.toLowerCase() === MARKET ? work(1_796_049_400n) : "0x"), getLogs: async () => [] };
    const chain = liveWatchChain({ rpc: rpc as never, reads: {} as never });
    expect([...(await chain.workAt!([MARKET, later], 999))]).toEqual([
      [MARKET, { barrier: 1_796_049_400 }],
      [later, { barrier: 0 }],
    ]);
  });

  test("a round that does not read waits alone (probe-stall): another feed's tampered round fires in the same run, the cursor moves, and the first is paged past RETRY_PAGE_MS", async () => {
    const created = "0x00000000000000000000000000000000000000b2" as Address; // its needsWork() does not read
    const other = "0x00000000000000000000000000000000000000c1" as Address;
    const A = posted({ block: 950, tx: `0x${"aa".repeat(32)}` });
    const B = posted({ feed: OTHER_FEED, flags: 1, block: 951, tx: `0x${"bb".repeat(32)}` });
    const txs = new Map([
      [A.tx, await postTx(A)],
      [B.tx, await postTx(B)],
    ]);
    const chain: WatchChain = {
      head: async () => 1_000,
      posted: async (_f, from, to) => [A, B].filter((r) => r.block >= from && r.block <= to),
      tx: async (h) => txs.get(h) ?? null,
      feed: async (f) => ({ feed: f, owner: SET, source: poolSource("solana", pumpWord), decimals: 18, latest: null }),
      round: async (_f, n) => ({ n, answer: 1n, observedAt: n === 1n ? T - 5 : T, postedAt: n === 1n ? T - 2 : T + 3, ref: 1n, flags: 0 }),
      workAt: async (ms) => {
        if (ms.includes(created)) throw new Error("eth_call: no answer within 10000 ms");
        return new Map(ms.map((m) => [m, { barrier: 0 }]));
      },
    };
    const { s, sent } = sentinel();
    const listed = (feed: Address) => ({ feed, feedId: feedId(feed) as Hex, origin: "solana" as const, pool: PUMP.pool.address, block: LISTED_AT });
    const chores = poolWatchChores({
      role: "primary",
      sentinel: s,
      signer: null,
      pause: "global",
      chain: () => chain,
      feeds: async () => new Map([[FEED, [MARKET, created]], [OTHER_FEED, [other]]]),
      poolFeeds: async () => new Map([[FEED, listed(FEED)], [OTHER_FEED, listed(OTHER_FEED)]]),
      elysium: () => new PoolReads(FEED, poolSource("solana", pumpWord)),
      signerSet: SET,
      posters: [KEEPER, PEER],
      chainId: CHAIN,
      fromBlock: 800,
      sources: { solana: null, robinhood: null, pons: null },
      archive: null,
    });
    const clock = { now: 1_796_050_000_000 };
    const l = loop(chores, { now: () => clock.now });
    const first = await l.keeper.runLane("watchdog-pool");
    expect(first?.chores[0]?.note).toMatch(/1 round to read again.*FIRED/);
    expect(calls(sent).map((c) => c.functionName)).toEqual(["removeSigner", "pause"]);
    expect(l.kv.getJson(POOL_WATCH_KV.cursor)).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
    expect(l.kv.getJson<{ key: string }[]>(POOL_WATCH_KV.aside)!.map((a) => a.key)).toEqual([`${A.tx}:0`]);
    clock.now += RETRY_PAGE_MS + 1;
    const later = await l.keeper.runLane("watchdog-pool");
    expect(later?.chores[0]?.note).toMatch(/passed unchecked: .*#2/);
    expect(l.alerts.find((a) => a.headline.includes("could not recompute a memecoin pool round"))?.what).toMatch(/no answer within 10000 ms/);
    expect(l.kv.getJson(POOL_WATCH_KV.aside)).toEqual([]);
  });

  test("held listing rounds (probe-held): only the SignerSet's feeds are held, Posted-shaped logs from elsewhere evict nothing, an evicted feed is paged", async () => {
    const fakeFeed = (i: number) => getAddress(`0x${(0xdead0000 + i).toString(16).padStart(40, "0")}`);
    const G = posted({ n: 1n, block: 950 }); // the genuine feed's listing round, before its feed lists (at 960)
    const fakes = Array.from({ length: HELD_FEEDS_MAX }, (_, i) => posted({ feed: fakeFeed(i), n: 1n, answer: 1n, observedAt: T - 5, block: 951, logIndex: i, tx: `0x${"cc".repeat(32)}` }));
    const txs = new Map([[G.tx, await postTx(G)]]);
    const reads = new PoolReads(FEED, poolSource("solana", pumpWord));
    const ownSource = (f: Address) => `0x${"00".repeat(12)}${f.slice(2).toLowerCase()}` as Hex;
    async function heldRun(fakeFeedRead: (f: Address) => Promise<Awaited<ReturnType<WatchChain["feed"]>>>) {
      let listedAt: number | null = null;
      const chain: WatchChain = {
        head: async () => 1_000,
        posted: async (_f, from, to) => [G, ...fakes].filter((r) => r.block >= from && r.block <= to),
        tx: async (h) => txs.get(h) ?? null,
        feed: async (f) => (f === FEED ? reads.feed(f) : fakeFeedRead(f)),
        round: async () => null,
        workAt: async () => new Map(),
      };
      // the SignerSet's predictFeed: FEED for the genuine pool's source, a fake's own address for the source naming it
      const elysium = {
        feed: (f: Address) => chain.feed(f),
        description: async (f: Address) => (f === FEED ? reads.desc : "FAKE / SOL"),
        code: async () => true,
        signerSet: { predictFeed: async (_set: Address, source: Hex) => (source === reads.source ? FEED : getAddress(`0x${source.slice(-40)}`)) },
      } as unknown as ElysiumReads;
      const chores = poolWatchChores({
        role: "primary",
        sentinel: sentinel().s,
        signer: null,
        pause: "global",
        chain: () => chain,
        feeds: async () => new Map(),
        poolFeeds: async () => (listedAt === null ? new Map() : new Map([[FEED, { feed: FEED, feedId: feedId(FEED) as Hex, origin: "solana" as const, pool: PUMP.pool.address, block: listedAt }]])),
        elysium: () => elysium,
        signerSet: SET,
        posters: [KEEPER, PEER],
        chainId: CHAIN,
        fromBlock: 800,
        sources: { solana: new LedgerReader(pumpSolana(PUMP, { tip: T + 30 })), robinhood: null, pons: null },
        archive: null,
      });
      const clock = { now: 1_796_050_000_000 };
      const l = loop(chores, { now: () => clock.now });
      const first = await l.keeper.runLane("watchdog-pool");
      const held = Object.keys(l.kv.getJson<Record<string, unknown[]>>(POOL_WATCH_KV.held) ?? {});
      listedAt = 960;
      clock.now += 6_000;
      const second = await l.keeper.runLane("watchdog-pool");
      return { first: first?.chores[0]?.note, held, second: second?.chores[0]?.note, alerts: l.alerts };
    }
    // fakes that name another owner, or claim the SignerSet but sit at no address it would deploy: none held
    for (const owner of [OTHER_FEED, SET]) {
      const r = await heldRun(async (f) => ({ feed: f, owner, source: `0x${"00".repeat(32)}`, decimals: 18, latest: null }));
      expect(r.held).toEqual([FEED.toLowerCase()]);
      expect(r.first).toBe("0 pool rounds recompute; 1 unlisted feed held");
      // the genuine listing round is checked once its feed lists
      expect(r.second).toBe("1 pool rounds recompute");
      expect(r.alerts).toEqual([]);
    }
    // fakes whose reads fail: held as unsure, and evicted first, quietly
    const unsure = await heldRun(async () => Promise.reject(new Error("execution reverted")));
    expect(unsure.held).toContain(FEED.toLowerCase());
    expect(unsure.held).toHaveLength(HELD_FEEDS_MAX);
    expect(unsure.first).toBe(`0 pool rounds recompute; ${HELD_FEEDS_MAX} unlisted feeds held (1 whose identity did not read dropped)`);
    expect(unsure.second).toMatch(/^1 pool rounds recompute; 255 unlisted feeds held/);
    expect(unsure.alerts.filter((a) => a.headline.includes("dropped"))).toEqual([]);
    // more SignerSet feeds than HELD_FEEDS_MAX (each at its own predicted address): the oldest goes, paged
    const ours = await heldRun(async (f) => ({ feed: f, owner: SET, source: ownSource(f), decimals: 18, latest: null }));
    expect(ours.held).toContain(FEED.toLowerCase());
    expect(ours.held).not.toContain(fakeFeed(0).toLowerCase());
    expect(ours.alerts.find((a) => a.headline.includes("the pool watchdog dropped a listing round held for a listing"))?.what).toContain(`feed ${fakeFeed(0).toLowerCase()}: 1 round held for its listing`);
  });

  test("a listing round (posted before its feed listed) whose pool fails the listing rules fires", async () => {
    const { sent, alerts } = await watch([posted({ block: LISTED_AT, n: 1n })], { description: "BONK / SOL" });
    expect(calls(sent).map((c) => c.functionName)).toEqual(["removeSigner", "pause"]);
    expect(alerts.find((a) => a.headline.includes("fired the sentinel"))?.what).toMatch(/its listing round's pool fails the listing rules: the description's stem BONK does not name the coin/);
    const ok = await watch([posted({ block: LISTED_AT, n: 1n })]);
    expect(ok.sent).toEqual([]);
  });

  test("a Pons round: its marks from this box's signer's proofs, checked here; rechecked once Robinhood Chain's finalized passes them, a reorg paged (the launch's policy)", async () => {
    const Tp = 1_796_049_920;
    const v = VECTORS.find((x) => x.name === `M0's Pons reading at ${Tp}`)!;
    const rh = ponsRobinhood(PONS, { headTime: Tp + 30 });
    const round = posted({ observedAt: Tp, answer: BigInt(v.answer), ref: BigInt(v.ref) });
    const first = await watch([round], { origin: "robinhood", robinhood: rh, signerMarks: true });
    expect(first.r?.chores[0]?.note).toBe("1 pool rounds recompute; 1 Pons round waiting for finalized");
    expect(first.sent).toEqual([]);
    const waiting = first.kv.getJson<{ blocks: { n: string; hash: string }[] }[]>(POOL_WATCH_KV.recheck)!;
    expect(waiting[0]!.blocks).toHaveLength(6);
    // finalized passes the marks, and the chain now reports another block at the last mark's height
    rh.finalized = 126_597_100n;
    rh.reorg.set(126_597_013n, `0x${"77".repeat(32)}`);
    first.clock.now += 6_000;
    const again = await first.keeper.runLane("watchdog-pool");
    expect(again?.chores[0]?.note).toBe("0 pool rounds recompute; 1 reorganised mark paged");
    expect(first.sent).toEqual([]);
    expect(first.alerts.find((a) => a.headline.includes("Robinhood Chain reorganised a block a Pons round's mark read"))?.what).toMatch(/block 126597013 was 0x[0-9a-f]{64} when the round was checked and is 0x7777/);
    expect(first.kv.getJson(POOL_WATCH_KV.recheck)).toEqual([]);
    // the same round with an altered answer fires at once
    const tampered = await watch([posted({ observedAt: Tp, answer: BigInt(v.answer) + 7n, ref: BigInt(v.ref) })], { origin: "robinhood", robinhood: ponsRobinhood(PONS, { headTime: Tp + 30 }) });
    expect(tampered.r?.chores[0]?.note).toContain("FIRED");
  });

  test("a Pons mark whose state no endpoint holds, on a box with no archive (the launch's), is unchecked and paged at once, never held for a retry", async () => {
    const Tp = 1_796_049_920;
    const v = VECTORS.find((x) => x.name === `M0's Pons reading at ${Tp}`)!;
    const rh = ponsRobinhood(PONS, { headTime: Tp + 30 });
    const gone: FakeRobinhood = {
      ...rh,
      async call<R>(method: string, params: readonly unknown[]): Promise<R> {
        if (method === "eth_getProof") throw new Error("missing trie node");
        return rh.call<R>(method, params);
      },
    };
    const w = await watch([posted({ observedAt: Tp, answer: BigInt(v.answer), ref: BigInt(v.ref) })], { origin: "robinhood", robinhood: gone });
    expect(w.r?.chores[0]?.note).toBe("0 pool rounds recompute, 1 unchecked");
    expect(w.sent).toEqual([]);
    expect(w.alerts.find((a) => a.headline.includes("could not be checked"))?.what).toMatch(/did not prove \(.*missing trie node.*\), and this box has no archive endpoint/);
    expect(w.kv.getJson(POOL_WATCH_KV.aside) ?? []).toEqual([]);
  });

  test("the finalized recheck: each block read once, at most RECHECK_READS_PER_RUN a run, kv written only on change, a RECHECK_MAX drop paged", async () => {
    const Tp = 1_796_049_920;
    const rh = ponsRobinhood(PONS, { headTime: Tp + 30 });
    const waiting = (i: number, blocks: { n: string; hash: string }[]) => {
      const tx = `0x${(i + 1).toString(16).padStart(64, "0")}`;
      return { key: `${tx}:0`, round: { feed: FEED, n: String(i + 2), answer: "1", observedAt: Tp, ref: "1", flags: 0, poster: KEEPER, block: 950, logIndex: 0, tx }, feedId: feedId(FEED), pool: PONS.poolId, blocks, since: 1_796_050_000_000 };
    };
    // 30 rounds over the same six blocks (the last three marks' pairs), and 60 over a block each
    const shared = PONS.marks.slice(-3).flatMap((m) => [m.block, m.next]).map((b) => ({ n: String(b.number), hash: b.hash.toLowerCase() }));
    const own = (n: number) => ({ n: String(n), hash: keccak256(`0x${n.toString(16).padStart(64, "0")}`) });
    const writes: string[] = [];
    const w = await watch([], {
      origin: "robinhood",
      robinhood: rh,
      before: (kv) => {
        kv.setJson(POOL_WATCH_KV.recheck, [...Array.from({ length: 30 }, (_, i) => waiting(i, shared)), ...Array.from({ length: 60 }, (_, i) => waiting(100 + i, [own(126_000_000 + i)]))]);
        const set = kv.setJson.bind(kv);
        kv.setJson = (k: string, v: unknown) => (writes.push(k), set(k, v));
      },
    });
    // finalized below them all: nothing read, nothing rewritten
    expect(w.r?.chores[0]?.note).toBe("0 pool rounds recompute; 90 Pons rounds waiting for finalized");
    expect(writes.filter((k) => k === POOL_WATCH_KV.recheck)).toEqual([]);
    rh.finalized = 126_597_100n;
    const run = async () => {
      rh.calls.length = 0;
      w.clock.now += 6_000;
      const r = await w.keeper.runLane("watchdog-pool");
      return { note: r?.chores[0]?.note, reads: rh.calls.filter((m) => m === "eth_getBlockByNumber").length };
    };
    // six shared reads serve 30 rounds; the budget's other 42 serve as many single-block rounds; 18 wait
    expect(RECHECK_READS_PER_RUN).toBe(48);
    expect(await run()).toEqual({ note: "0 pool rounds recompute, 72 rechecked at Robinhood Chain's finalized; 18 Pons rounds waiting for finalized", reads: 1 + 48 });
    expect(await run()).toEqual({ note: "0 pool rounds recompute, 18 rechecked at Robinhood Chain's finalized", reads: 1 + 18 });
    expect(writes.filter((k) => k === POOL_WATCH_KV.recheck)).toHaveLength(2);
    // full: a new Pons round's place drops the oldest waiting, paged
    const Tv = VECTORS.find((x) => x.name === `M0's Pons reading at ${Tp}`)!;
    const full = await watch([posted({ observedAt: Tp, answer: BigInt(Tv.answer), ref: BigInt(Tv.ref) })], {
      origin: "robinhood",
      robinhood: ponsRobinhood(PONS, { headTime: Tp + 30 }),
      signerMarks: true,
      before: (kv) => kv.setJson(POOL_WATCH_KV.recheck, Array.from({ length: RECHECK_MAX }, (_, i) => waiting(i, shared))),
    });
    expect(full.r?.chores[0]?.note).toBe(`1 pool rounds recompute, 1 unchecked; ${RECHECK_MAX} Pons rounds waiting for finalized`);
    expect(full.alerts.find((a) => a.headline.includes("could not be checked"))?.what).toContain(`dropped from the ${RECHECK_MAX} Pons rounds waiting for Robinhood Chain's finalized`);
    // the drop and the new round's place are kept, the oldest gone
    const kept = full.kv.getJson<{ key: string }[]>(POOL_WATCH_KV.recheck)!;
    expect(kept).toHaveLength(RECHECK_MAX);
    expect(kept[0]!.key).toBe(waiting(1, shared).key);
    expect(kept.at(-1)!.key).toBe(`0x${"ab".repeat(32)}:0`);
  });
});
