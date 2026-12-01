// The price signer on Elysium (src/signer): its stock rounds (the first Jupiter observation at or past the earliest
// threshold, answer floor(price × 1e18), observedAt the blockId's block time, CLOSURE and STEP), its copied Chainlink
// rounds (the Held rule off chain, STEP only with no price-moving round skipped, never CLOSURE), its refusals, the clock
// gate, the determinism of what it signs, its samplers, its keys and its socket. Every round is checked as RelayedFeed
// would check it: the digest is the EIP-712 Post for the feed, chain and poster, and the signature recovers to the key.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAINLINK, SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { base58Encode, decimalTickWad, MarketKind, MarketStatus, marketAbi, postDigest, priceAnswer, READING_FLAGS, registryAbi, sourceOf } from "@sagitta/sdk";
import { type Address, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, type Hex, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config";
import { openDatabase } from "../src/db/sqlite";
import { createLogger } from "../src/log";
import type { BoundRpc as EvmRpc, LogFilter } from "../src/rpc/logs";
import type { BoundRpc } from "../src/rpc/solana";
import { elysiumTestnet } from "../src/rpc/viem";
import { type ElysiumReads, type FeedRound, liveElysiumReads, MARKET_REGISTERED, type MarketWait, POOL_FEED_LISTED, registeredMarketOf, RegistryMarkets } from "../src/signer/chain";
import { decodeFeed, encodeFeed, FeedSampler, sqliteRoundStore } from "../src/signer/chainlink";
import { CLOCK_GATE_MS, ClockGate, ClockRefusal, clockGap } from "../src/signer/clock";
import { SignerClient } from "../src/signer/client";
import { AdjustmentUnderWay, HISTORY_LOOKBACK, IssuerNotRead, type IssuerReader, UnseenIssuance } from "../src/signer/actions";
import { describeSigner, signerIssuerRead, signerMintWalkMints, signerPosters, signerProblems, signerWalkRps } from "../src/signer/env";
import { entriesOf, sampleOf, StockSampler } from "../src/signer/jupiter";
import { accountOfKeyText, KeyFileError, keyPath, loadAccount } from "../src/signer/key";
import { signerHandler } from "../src/signer/server";
import { AuditLog, CLOSURE_GAP_SLOTS, compareVerdicts, HELD_READ_S, LISTING_FRESH_S, type ShadowReport, type SignerOptions, SignerService, stockAnchors, stockWaits, thresholdOf, verdictOf, walksFrom } from "../src/signer/service";
import { fakeIssuer, split, timeOf, type FakeIssuer } from "./issuer";

const quiet = createLogger({ level: "error", sink: () => {} });
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const OTHER_KEY = "0x0000000000000000000000000000000000000000000000000000000000000b0b" as Hex;
const POSTER = "0x00000000000000000000000000000000000000aa" as Address;
const SET = "0x0000000000000000000000000000000000005e75" as Address;
const FEED = "0x000000000000000000000000000000000000fee0" as Address;
const CHAIN = 99_901;
const XSTOCK = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks")!.mint;
const ONDO = SOL_STOCK_TOKENS.find((t) => t.issuer === "ondo")!.mint;
const SOL_FEED = SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!;

/** The slot whose block time (issuer.ts timeOf: 0.4 s a slot) is `t`. */
const slotAt = (t: number): bigint => BigInt(Math.ceil((t - 1_786_000_000) / 0.4));
/** Now: a slot's block time, so samples at whole slots land on whole seconds near it. */
const NOW_S = timeOf(10_000_000n);

/** A stand-in for Elysium: feeds with their rounds, markets by feed, Elysium's tip time. */
class FakeReads implements ElysiumReads {
  readonly feeds = new Map<string, { owner: Address; source: Hex; decimals: number; rounds: FeedRound[] }>();
  readonly waits = new Map<string, MarketWait[]>();
  tip = NOW_S;
  failing: Error | null = null;

  put(feed: Address, o: { owner?: Address; account: string; decimals?: number }): void {
    this.feeds.set(feed.toLowerCase(), { owner: o.owner ?? SET, source: sourceOf(o.account), decimals: o.decimals ?? 18, rounds: [] });
  }

  /** Lands a round as RelayedFeed would store it. */
  land(feed: Address, r: { answer: bigint; observedAt: number; ref: bigint; flags: number }): void {
    const f = this.feeds.get(feed.toLowerCase())!;
    f.rounds.push({ n: BigInt(f.rounds.length + 1), answer: r.answer, observedAt: r.observedAt, postedAt: r.observedAt + 2, ref: r.ref, flags: r.flags });
  }

  async feed(feed: Address) {
    if (this.failing) throw this.failing;
    const f = this.feeds.get(feed.toLowerCase());
    if (!f) throw new Error("returned no data (0x)");
    return { feed, owner: f.owner, source: f.source, decimals: f.decimals, latest: f.rounds.at(-1) ?? null };
  }

  async round(feed: Address, n: bigint) {
    return this.feeds.get(feed.toLowerCase())?.rounds[Number(n) - 1] ?? null;
  }

  async markets(feed: Address) {
    return this.waits.get(feed.toLowerCase()) ?? [];
  }

  /** Every feed with markets (the Registry's Feed markets' sources). */
  async marketFeeds() {
    return [...this.waits.keys()] as Address[];
  }

  async tipTime() {
    return this.tip;
  }
}

/** A Jupiter sample of `mint` at block time `t` (its blockId the slot at t), sampled a second after it. */
async function sampleAt(mint: string, t: number, price: string) {
  const blockId = slotAt(t);
  const entry = `{"usdPrice":${price},"blockId":${blockId},"decimals":8,"liquidity":250000.5}`;
  return (await sampleOf(mint, entry, (t + 1) * 1000))!;
}

function setup(o: { issuer?: FakeIssuer; reads?: FakeReads; posters?: string[] | null; role?: "primary" | "standby"; now?: () => number; clock?: { solana?: number; elysium?: number }; key?: Hex; finalized?: bigint; shadow?: SignerOptions["shadow"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-ely-signer-"));
  const db = openDatabase(join(dir, "signer.sqlite"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reads = o.reads ?? new FakeReads();
  const now = o.now ?? (() => NOW_S * 1000 + 500);
  const issuer = o.issuer ?? fakeIssuer({ mintAuthority: "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj" });
  const sampler = new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}"), now });
  const feeds = new FeedSampler({ rpc: { priority: "keeper", call: async () => ({ value: [] }), callWithMeta: async () => ({ result: null, via: "x" }), has: () => true } as BoundRpc, tracked: () => [], now, store: sqliteRoundStore(db) });
  const audit = new AuditLog(db);
  const clock = new ClockGate({ solana: async () => o.clock?.solana ?? Math.floor(now() / 1000), elysium: async () => o.clock?.elysium ?? Math.floor(now() / 1000), now });
  const key = privateKeyToAccount(o.key ?? SIGNER_KEY);
  const finalized = o.finalized;
  const service = new SignerService({ key, chainId: CHAIN, signerSet: SET, reads, sampler, feeds, audit, posters: o.posters === undefined ? [POSTER] : o.posters, role: o.role ?? "primary", issuer, clock, now, ...(finalized !== undefined ? { finalized: async () => finalized } : {}), ...(o.shadow ? { shadow: o.shadow } : {}) });
  const handler = signerHandler({ service, sampler, feeds, audit, log: quiet });
  return { service, sampler, feeds, audit, reads, issuer, key, handler, client: new SignerClient({ handler }), db };
}

/** RelayedFeed's checks on a signed round: the digest for this feed, chain and poster, and the signer behind it. */
async function verify(r: Awaited<ReturnType<SignerService["stock"]>>, poster: Address = POSTER) {
  expect(r.round).not.toBeNull();
  const digest = postDigest({ feed: r.feed as Address, chainId: CHAIN, answer: BigInt(r.round!.answer), observedAt: r.round!.observedAt, ref: BigInt(r.round!.ref), flags: r.round!.flags, poster });
  expect(r.digest).toBe(digest);
  expect(await recoverAddress({ hash: digest, signature: r.signature as Hex })).toBe(privateKeyToAccount(SIGNER_KEY).address);
  return r.round!;
}

const req = (o: Partial<{ feed: Address; poster: Address; listing: boolean; dryRun: boolean }> = {}) => ({ kind: "stock" as const, feed: o.feed ?? FEED, poster: o.poster ?? POSTER, ...(o.listing ? { listing: true } : {}), ...(o.dryRun ? { dryRun: true } : {}) });
const feedReq = (o: Partial<{ feed: Address; poster: Address; listing: boolean }> = {}) => ({ kind: "feed" as const, feed: o.feed ?? FEED, poster: o.poster ?? POSTER, ...(o.listing ? { listing: true } : {}) });

describe("thresholds and anchors (pure)", () => {
  test("a ticket committed at c waits for a round observed after c + 60 that carries no CLOSURE", () => {
    expect(thresholdOf(1_000)).toBe(1_061n);
    const markets = [{ barrier: 1_000 }, { barrier: 1_100 }, { barrier: 0 }];
    expect(stockWaits([], markets)).toEqual([1_061n, 1_161n]);
    // a round at 1,061 matures the first; a closure round matures nothing new
    expect(stockWaits([{ observedAt: 1_061, flags: 0 }], markets)).toEqual([1_161n]);
    expect(stockWaits([{ observedAt: 1_200, flags: READING_FLAGS.CLOSURE }], markets)).toEqual([1_061n, 1_161n]);
    expect(stockWaits([{ observedAt: 1_200, flags: READING_FLAGS.CLOSURE }, { observedAt: 1_300, flags: READING_FLAGS.STEP }], markets)).toEqual([]);
  });

  test("a stock reading's one anchor is the feed's round before it: its blockId and its tick", () => {
    expect(stockAnchors(null, 18)).toEqual([]);
    const a = stockAnchors({ ref: 77n, answer: priceAnswer("391.0525")! }, 18);
    expect(a).toEqual([{ slot: 77n, tickWad: decimalTickWad("391.0525")! }]);
  });
});

describe("stock rounds", () => {
  test("the first sample at or past the threshold: its answer, its blockId's block time and the blockId, signed for the poster", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 100 }]);
    for (const [t, p] of [[NOW_S - 45, "390.5"], [NOW_S - 38, "391.0525"], [NOW_S - 30, "392"]] as const) s.sampler.add(await sampleAt(XSTOCK, t, p));
    const r = await s.service.stock(req());
    expect(r.refused).toEqual([]);
    const round = await verify(r);
    expect(round).toEqual({ answer: "391052500000000000000", observedAt: timeOf(slotAt(NOW_S - 38)), ref: slotAt(NOW_S - 38).toString(), flags: 0 });
    expect(s.audit.get(FEED, round.ref)).toMatchObject({ kind: "stock", answer: round.answer, observedAt: round.observedAt, flags: 0, poster: POSTER });
    // asked again: the same round, signed again exactly as logged
    const again = await s.service.stock(req());
    expect(again.signature).toBe(r.signature);
  });

  test("byte-identical on two runs of the same recorded answers: two signers, fresh logs, the same bytes", async () => {
    const run = async () => {
      const s = setup();
      s.reads.put(FEED, { account: XSTOCK });
      s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 90 }]);
      for (const [t, p] of [[NOW_S - 40, "12.25"], [NOW_S - 29, "12.2500001"], [NOW_S - 20, "12.3"]] as const) s.sampler.add(await sampleAt(XSTOCK, t, p));
      return s.service.stock(req());
    };
    const [a, b] = [await run(), await run()];
    expect(a.signature).not.toBeNull();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("past the feed's newest round: a round reaching every threshold leaves nothing to sign; a CLOSURE round there does not count", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 100 }]);
    for (const [t, p] of [[NOW_S - 38, "10"], [NOW_S - 30, "11"]] as const) s.sampler.add(await sampleAt(XSTOCK, t, p));
    s.reads.land(FEED, { answer: 10n * 10n ** 18n, observedAt: timeOf(slotAt(NOW_S - 38)), ref: slotAt(NOW_S - 38), flags: READING_FLAGS.CLOSURE });
    const r = await verify(await s.service.stock(req()));
    expect(r.observedAt).toBe(timeOf(slotAt(NOW_S - 30)));
    s.reads.land(FEED, { answer: 11n * 10n ** 18n, observedAt: r.observedAt, ref: BigInt(r.ref), flags: 0 });
    expect((await s.service.stock(req())).refused).toEqual([{ why: "the feed already holds a round past every threshold waiting on it", cause: "wait" }]);
  });

  test("no ticket waits: nothing posts; a listing round only while the feed holds none fresh enough to list on", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: 0 }]);
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 20, "49"));
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 5, "50"));
    expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "wait" });
    // a listing asks: the newest postable sample past the feed's newest (a ticket's round would be the first)
    const listed = await verify(await s.service.stock(req({ listing: true })));
    expect(listed.observedAt).toBe(timeOf(slotAt(NOW_S - 5)));
    s.reads.land(FEED, { answer: BigInt(listed.answer), observedAt: listed.observedAt, ref: BigInt(listed.ref), flags: 0 });
    expect((await s.service.stock(req({ listing: true }))).refused[0]).toMatchObject({ cause: "wait", why: expect.stringContaining("fresh enough to list on") });
    expect(LISTING_FRESH_S).toBe(600n);
  });

  test("refuses what RelayedFeed would: too old to land in its window, ahead of Elysium's clock, a slot with no block, an unknown feed", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 200 }]);
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 120, "5"));
    expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("too little of its 60 s window left") });
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 1, "5.5"));
    s.issuer.skipped.add(slotAt(NOW_S - 1));
    expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("no block at blockId") });
    // Elysium's newest block is 3 s behind (inside the gate): a sample past it waits
    const behind = setup({ clock: { elysium: NOW_S - 3 } });
    behind.reads.put(FEED, { account: XSTOCK });
    behind.sampler.add(await sampleAt(XSTOCK, NOW_S - 1, "5.5"));
    expect((await behind.service.stock(req({ listing: true }))).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("ahead of Elysium's clock") });
    expect((await s.service.stock(req({ feed: "0x000000000000000000000000000000000000dead" }))).refused[0]).toMatchObject({ cause: "rule", why: expect.stringContaining("does not read as a relayed feed") });
  });

  test("a sample whose blockId Solana has not confirmed yet: a ticket's round waits for it, a listing takes an earlier one (E4 fix round 5)", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 100 }]);
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 30, "5"));
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 1, "5.5"));
    // the first sample at or past the threshold is not confirmed on the node asked: never passed over as a slot with
    // no block (the next sample would stand in for the one both signers must sign), but asked again
    s.issuer.unconfirmed.add(slotAt(NOW_S - 30));
    expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("not confirmed on Solana yet") });
    s.issuer.unconfirmed.clear();
    expect((await verify(await s.service.stock(req()))).observedAt).toBe(timeOf(slotAt(NOW_S - 30)));
    // a listing round passes over the newest sample while it is not confirmed, and signs the one before it
    const l = setup();
    l.reads.put(FEED, { account: XSTOCK });
    l.sampler.add(await sampleAt(XSTOCK, NOW_S - 20, "49"));
    l.sampler.add(await sampleAt(XSTOCK, NOW_S - 1, "50"));
    l.issuer.unconfirmed.add(slotAt(NOW_S - 1));
    expect((await verify(await l.service.stock(req({ listing: true })))).observedAt).toBe(timeOf(slotAt(NOW_S - 20)));
    // with every sample unconfirmed it waits
    const fresh = setup();
    fresh.reads.put(FEED, { account: XSTOCK });
    fresh.sampler.add(await sampleAt(XSTOCK, NOW_S - 1, "50"));
    fresh.issuer.unconfirmed.add(slotAt(NOW_S - 1));
    expect((await fresh.service.stock(req({ listing: true }))).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("that Solana has confirmed yet") });
  });

  test("a feed another signer set owns, a source that is no stock token, a poster it does not sign for: refused", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK, owner: "0x000000000000000000000000000000000000beef" });
    expect((await s.service.stock(req())).refused[0]!.why).toContain("not the signer set");
    s.reads.put(FEED, { account: SOL_FEED.feed, decimals: 8 });
    expect((await s.service.stock(req())).refused[0]!.why).toContain("copied");
    const other = "So11111111111111111111111111111111111111112";
    s.reads.put(FEED, { account: other });
    s.issuer.now = { ...s.issuer.now, mintAuthority: null };
    expect((await s.service.stock(req())).refused[0]!.why).toContain("no stock issuer controls");
    s.reads.put(FEED, { account: XSTOCK, decimals: 8 });
    expect((await s.service.stock(req())).refused[0]!.why).toContain("18 decimals");
    s.reads.put(FEED, { account: XSTOCK });
    const r = await s.client.stock(req({ poster: "0x00000000000000000000000000000000000000cc" }));
    expect(r.refused[0]!.why).toContain("not a poster this signer signs for");
  });

  test("the clock gate: the Solana tip, Elysium's tip and the box's clock within 3 s, or the signer refuses", async () => {
    const s = setup({ clock: { elysium: NOW_S - 5 } });
    s.reads.put(FEED, { account: XSTOCK });
    expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "clock", why: expect.stringContaining("disagree") });
    expect(clockGap({ solana: 100, elysium: 101, box: 101_000 })).toBeLessThanOrEqual(CLOCK_GATE_MS);
    expect(clockGap({ solana: 100, elysium: 105, box: 101_000 })).toBeGreaterThan(CLOCK_GATE_MS);
    const failing = new ClockGate({ solana: async () => Promise.reject(new Error("down")), elysium: async () => 1 });
    await expect(failing.check()).rejects.toMatchObject({ category: "rpc" });
    await expect(new ClockGate({ solana: async () => 1, elysium: async () => 1, now: () => 9_000 }).check()).rejects.toBeInstanceOf(ClockRefusal);
  });

  test("CLOSURE on an Ondo token's reading after a gap in its own observations; never on xStocks", async () => {
    const s = setup();
    s.reads.put(FEED, { account: ONDO });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 100 }]);
    // the observation before it, over the gap back
    const old = await sampleOf(ONDO, `{"usdPrice":1,"blockId":${slotAt(NOW_S - 38) - CLOSURE_GAP_SLOTS - 5n}}`, 1_000);
    s.sampler.add(old!);
    s.sampler.add(await sampleAt(ONDO, NOW_S - 38, "1.5"));
    const r = await verify(await s.service.stock(req()));
    expect(r.flags).toBe(READING_FLAGS.CLOSURE);
    expect(s.audit.get(FEED, r.ref)!.inputs).toEndWith(`:prev=${old!.blockId}`);
  });

  test("STEP across a corporate action from the feed's round before it: a multiplier change of a step's size", async () => {
    const issuer = fakeIssuer({ mintAuthority: "7pt9tkctJPK7PPNQJ77GKg8ZffSF6QxoMiCFYHxrtaCj", scaled: { multiplier: 1, newMultiplier: 1, effectiveAt: 0 } });
    const s = setup({ issuer });
    s.reads.put(FEED, { account: XSTOCK });
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 50, "100"));
    // a listing round first: its multiplier logged with it (mult=1)
    const first = await verify(await s.service.stock(req({ listing: true })));
    expect(s.audit.get(FEED, first.ref)!.inputs).toContain(":mult=1");
    s.reads.land(FEED, { answer: BigInt(first.answer), observedAt: first.observedAt, ref: BigInt(first.ref), flags: first.flags });
    // a 2:1 multiplier, in force before the next reading
    issuer.now = { ...issuer.now, scaled: { multiplier: 1, newMultiplier: 2, effectiveAt: NOW_S - 40 } };
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 99 }]);
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 30, "50"));
    const r = await verify(await s.service.stock(req()));
    expect(r.flags).toBe(READING_FLAGS.STEP);
    expect(s.audit.get(FEED, r.ref)!.inputs).toContain(":step=multiplier(");
  });

  test("a dry run computes, signs nothing and logs nothing", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    s.sampler.add(await sampleAt(XSTOCK, NOW_S - 5, "50"));
    const r = await s.service.stock(req({ listing: true, dryRun: true }));
    expect(r.round).not.toBeNull();
    expect(r.signature).toBeNull();
    expect(s.audit.recent(FEED)).toEqual([]);
  });
});

describe("listing rounds while the issuer's data at the newest sample is not final", () => {
  // every stock token of the list but one carries ScaledUiAmount; a token that keeps trading always has a sample fresher
  // than Solana's finalized slot, so a listing round that took only the newest sample would never be signed
  const SCALED = SOL_STOCK_TOKENS.find((t) => t.issuer === "xstocks" && t.scaled)!.mint;
  const BACKPACK_TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "backpack")!.mint;
  const scaled = { multiplier: 1.02, newMultiplier: 1.02, effectiveAt: 1_700_000_000 };
  /** The feed's first round, an hour old: `logged` when this signer signed it (its multiplier in the audit log). */
  function withAnchor(s: ReturnType<typeof setup>, account: string, logged: boolean) {
    const ref = slotAt(NOW_S - 3600);
    s.reads.put(FEED, { account });
    s.reads.land(FEED, { answer: 300n * 10n ** 18n, observedAt: timeOf(ref), ref, flags: 0 });
    if (logged) s.audit.put({ feed: FEED, kind: "stock", ref: ref.toString(), observedAt: timeOf(ref), answer: (300n * 10n ** 18n).toString(), flags: 0, signer: "x", poster: POSTER, at: 0, inputs: "jupiter:h:300:mult=1.02:prev=none" });
  }

  test("an anchor the other box's signer posted: the newest sample whose multiplier history reads, not the newest", async () => {
    const finalized = slotAt(NOW_S - 13);
    const s = setup({ role: "standby", finalized, issuer: fakeIssuer({ scaled, finalized }) });
    withAnchor(s, SCALED, false);
    s.sampler.add(await sampleAt(SCALED, NOW_S - 40, "301"));
    s.sampler.add(await sampleAt(SCALED, NOW_S - 3, "302"));
    const r = await verify(await s.service.stock(req({ listing: true })));
    expect(r).toMatchObject({ answer: "301000000000000000000", observedAt: timeOf(slotAt(NOW_S - 40)), ref: slotAt(NOW_S - 40).toString() });
    expect(s.audit.get(FEED, r.ref)!.inputs).toContain(":mult=1.02");
    // a ticket's round never falls back: both signers sign the first sample at or past its threshold, once it reads
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 70 }]);
    expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "window", ref: slotAt(NOW_S - 3).toString(), why: expect.stringContaining("is not finalized yet") });
  });

  test("Backpack on the standby: the newest sample past its hold of finalized slots", async () => {
    const finalized = slotAt(NOW_S - 13);
    const s = setup({ role: "standby", finalized, issuer: fakeIssuer({ scaled, backpack: true, finalized }) });
    withAnchor(s, BACKPACK_TOKEN, true);
    // finalized 13 s back, and the standby's 60 slots (24 s) more: 45 s old passes, 20 s old does not
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 45, "301"));
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 20, "302"));
    const r = await verify(await s.service.stock(req({ listing: true })));
    expect(r.ref).toBe(slotAt(NOW_S - 45).toString());
  });

  test("no earlier sample that can still post reads either: refused, saying why the newest did not", async () => {
    const finalized = slotAt(NOW_S - 13);
    const s = setup({ role: "standby", finalized, issuer: fakeIssuer({ scaled, finalized }) });
    withAnchor(s, SCALED, false);
    s.sampler.add(await sampleAt(SCALED, NOW_S - 3, "302"));
    const r = await s.service.stock(req({ listing: true }));
    expect(r.round).toBeNull();
    expect(r.refused).toEqual([{ cause: "window", ref: slotAt(NOW_S - 3).toString(), why: expect.stringMatching(/is not finalized yet .*; no earlier sample that can still post reads there yet$/) }]);
    // the anchor in its own log: no history to read, so the newest signs
    const own = setup({ role: "standby", finalized, issuer: fakeIssuer({ scaled, finalized }) });
    withAnchor(own, SCALED, true);
    own.sampler.add(await sampleAt(SCALED, NOW_S - 3, "302"));
    expect((await verify(await own.service.stock(req({ listing: true })))).ref).toBe(slotAt(NOW_S - 3).toString());
  });
});

describe("the mints the walker keeps (staging fix, 2026-11-30)", () => {
  const BACKPACK_TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "backpack")!.mint;
  const XSTOCK2 = SOL_STOCK_TOKENS.filter((t) => t.issuer === "xstocks")[1]!.mint;
  const MARKET = "0x00000000000000000000000000000000000000b1" as Address;
  /** A feed of `account` read by a market, its newest round an hour old; `logged` when this signer signed it (its multiplier in the log). */
  function feedWithRound(s: ReturnType<typeof setup>, feed: Address, account: string, logged: boolean): bigint {
    const ref = slotAt(NOW_S - 3600);
    s.reads.put(feed, { account });
    s.reads.land(feed, { answer: 300n * 10n ** 18n, observedAt: timeOf(ref), ref, flags: 0 });
    s.reads.waits.set(feed.toLowerCase(), [{ market: MARKET, barrier: 0 }]);
    if (logged) s.audit.put({ feed, kind: "stock", ref: ref.toString(), observedAt: timeOf(ref), answer: (300n * 10n ** 18n).toString(), flags: 0, signer: "x", poster: POSTER, at: 0, inputs: "jupiter:h:300:mult=1:prev=none" });
    return ref;
  }

  test("which readings walk the history here: a Backpack mint's always (the split rule), another's when this signer logged no multiplier with the anchor", () => {
    expect([walksFrom("backpack", { multiplier: 1 }), walksFrom("backpack", {}), walksFrom("xstocks", { multiplier: 1 }), walksFrom("ondo", {})]).toEqual([true, true, false, true]);
  });

  test("a ticket's ask keeps its mint walked from its anchor less the lookback where its reading walks the history, even when it is refused", async () => {
    for (const [account, logged, wanted] of [
      [BACKPACK_TOKEN, true, true],
      [XSTOCK, true, false],
      [XSTOCK, false, true],
    ] as const) {
      const issuer = fakeIssuer({ backpack: account === BACKPACK_TOKEN });
      const s = setup({ issuer });
      const ref = feedWithRound(s, FEED, account, logged);
      s.reads.waits.set(FEED.toLowerCase(), [{ market: MARKET, barrier: NOW_S - 100 }]);
      // no sample yet: refused, and the mint is kept walked for the next ask
      expect((await s.service.stock(req())).refused[0]).toMatchObject({ cause: "window" });
      expect(issuer.wants).toEqual(wanted ? [[account, ref - HISTORY_LOOKBACK]] : []);
    }
  });

  test("a Backpack round signed keeps its mint walked from that round less the lookback, so a listing's first ticket walks only what came since; an xStock's does not", async () => {
    const issuer = fakeIssuer({ backpack: true });
    const s = setup({ issuer });
    s.reads.put(FEED, { account: BACKPACK_TOKEN });
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 5, "50"));
    const first = await verify(await s.service.stock(req({ listing: true })));
    expect(issuer.wants).toEqual([[BACKPACK_TOKEN, BigInt(first.ref) - HISTORY_LOOKBACK]]);
    // the xStock's round anchors its next reading with the multiplier logged here: nothing for the walker
    const x = setup();
    x.reads.put(FEED, { account: XSTOCK });
    x.sampler.add(await sampleAt(XSTOCK, NOW_S - 5, "50"));
    await verify(await x.service.stock(req({ listing: true })));
    expect(x.issuer.wants).toEqual([]);
  });

  test("every feed a market reads: its mint wanted from the newest round less the lookback where the next reading walks the history here, else unwanted, and every stock feed's mint, round or not, for the issuer read to track; Chainlink feeds and other owners' are left; a feed that does not read is counted", async () => {
    const s = setup();
    const at = (n: number) => `0x00000000000000000000000000000000000fe0${n}` as Address;
    const rb = feedWithRound(s, at(1), BACKPACK_TOKEN, true);
    feedWithRound(s, at(2), XSTOCK, true);
    const ry = feedWithRound(s, at(3), XSTOCK2, false);
    s.reads.put(at(4), { account: SOL_FEED.feed, decimals: SOL_FEED.decimals });
    s.reads.put(at(5), { account: ONDO });
    s.reads.put(at(6), { account: ONDO, owner: "0x0000000000000000000000000000000000000bad" });
    for (const n of [4, 5, 6]) s.reads.waits.set(at(n).toLowerCase(), [{ market: MARKET, barrier: 0 }]);
    // the Ondo feed has no round yet: nothing for the mint walk, but the issuer read tracks its mint before its listing round
    expect(await s.service.walkTargets()).toEqual({ want: [{ mint: BACKPACK_TOKEN, floor: rb - HISTORY_LOOKBACK }, { mint: XSTOCK2, floor: ry - HISTORY_LOOKBACK }], unwant: [XSTOCK], track: [BACKPACK_TOKEN, XSTOCK, XSTOCK2, ONDO], unread: 0 });
    s.reads.failing = new Error("eth_call did not read: every upstream failed");
    expect(await s.service.walkTargets()).toEqual({ want: [], unwant: [], track: [], unread: 6 });
  });
});

describe("the issuer read's shadow and its refusal (docs/elysium-issuer-actions.md)", () => {
  const BACKPACK_TOKEN = SOL_STOCK_TOKENS.find((t) => t.issuer === "backpack")!.mint;
  const MARKET = "0x00000000000000000000000000000000000000b1" as Address;
  /** Waits (on the event loop) until `done` holds: the shadow reports after the request has been answered. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((res) => setTimeout(res, 1));
    expect(done()).toBe(true);
  };

  test("the shadow computes each stock reading's verdict again after the answer and reports both; a split only the shadow sees is a difference, and the round is signed as the signing reader says", async () => {
    const finalized = slotAt(NOW_S) + 10_000n;
    const signing = fakeIssuer({ backpack: true, finalized });
    const shadowIssuer = fakeIssuer({ backpack: true, finalized });
    const reports: ShadowReport[] = [];
    const s = setup({ issuer: signing, finalized, shadow: { reader: shadowIssuer, report: (r) => reports.push(r) } });
    s.reads.put(FEED, { account: BACKPACK_TOKEN });
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 50, "50"));
    // a listing round: no anchor, nothing to cross either way
    const first = await verify(await s.service.stock(req({ listing: true })));
    await until(() => reports.length === 1);
    expect(reports[0]).toMatchObject({ mint: BACKPACK_TOKEN, ref: first.ref, signed: { kind: "none" }, shadow: { kind: "none" }, same: true });
    s.reads.land(FEED, { answer: BigInt(first.answer), observedAt: first.observedAt, ref: BigInt(first.ref), flags: first.flags });
    // a 2:1 adjustment of four holders after that round, in the shadow's history alone
    shadowIssuer.changes.push(split(BigInt(first.ref) + 10n, 1_000_000n, 2, 1));
    s.reads.waits.set(FEED.toLowerCase(), [{ market: MARKET, barrier: NOW_S - 99 }]);
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 20, "25"));
    const r = await verify(await s.service.stock(req()));
    // signed without STEP: the signing reader saw no split
    expect(r.flags).toBe(0);
    await until(() => reports.length === 2);
    expect(reports[1]).toMatchObject({ ref: r.ref, signed: { kind: "none" }, shadow: { kind: "step", action: { kind: "split", anchor: BigInt(first.ref) } }, same: false, evidence: null });
  });

  test("a reading the shadow cannot read yet is reported as not compared; the signing answer is the same", async () => {
    const finalized = slotAt(NOW_S) + 10_000n;
    const shadowIssuer = fakeIssuer({ backpack: true, finalized });
    shadowIssuer.failing = new IssuerNotRead("the authority's history is still being read");
    const reports: ShadowReport[] = [];
    const s = setup({ issuer: fakeIssuer({ backpack: true, finalized }), finalized, shadow: { reader: shadowIssuer, report: (r) => reports.push(r) } });
    s.reads.put(FEED, { account: BACKPACK_TOKEN });
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 5, "50"));
    await verify(await s.service.stock(req({ listing: true })));
    await until(() => reports.length === 1);
    expect(reports[0]).toMatchObject({ signed: { kind: "none" }, shadow: { kind: "unread", why: expect.stringContaining("still being read") }, same: null });
  });

  test("issuance no tracked authority signed refuses the reading (cause unseen, which the relay pages once it lasts), naming the remedy: the mint listed in ELYSIUM_SIGNER_MINT_WALK_MINTS", async () => {
    const finalized = slotAt(NOW_S) + 10_000n;
    const issuer = fakeIssuer({ backpack: true, finalized });
    const s = setup({ issuer, finalized });
    s.reads.put(FEED, { account: BACKPACK_TOKEN });
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 50, "50"));
    const first = await verify(await s.service.stock(req({ listing: true })));
    s.reads.land(FEED, { answer: BigInt(first.answer), observedAt: first.observedAt, ref: BigInt(first.ref), flags: first.flags });
    issuer.ledger = async () => {
      throw new UnseenIssuance(BACKPACK_TOKEN, 100n, 200n, 4_000n);
    };
    s.reads.waits.set(FEED.toLowerCase(), [{ market: MARKET, barrier: NOW_S - 99 }]);
    s.sampler.add(await sampleAt(BACKPACK_TOKEN, NOW_S - 20, "25"));
    const r = await s.service.stock(req());
    expect(r.round).toBeNull();
    // (plain matchers: bun's toMatchObject writes an asymmetric matcher over the field it read)
    const refused = r.refused[0]!;
    expect(refused.cause).toBe("unseen");
    expect(refused.why).toContain("issuance no tracked authority signed");
    expect(refused.why).toContain(`list ${BACKPACK_TOKEN} in this signer's ELYSIUM_SIGNER_MINT_WALK_MINTS`);
  });

  test("the shadow starts once the round is signed, and a reading that comes while it still computes the mint's last one is counted as skipped, never compared", async () => {
    const finalized = slotAt(NOW_S) + 10_000n;
    const shadowIssuer = fakeIssuer({ backpack: true, finalized });
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    const reports: ShadowReport[] = [];
    const started: { audit: number | null } = { audit: null };
    const slowShadow: IssuerReader = {
      state: async (mint) => {
        started.audit ??= s.audit.recent(FEED).length;
        await held;
        return shadowIssuer.state(mint);
      },
      blockTime: (slot, o) => shadowIssuer.blockTime(slot, o),
      ledger: (mint, since, o) => shadowIssuer.ledger(mint, since, o),
    };
    const s = setup({ issuer: fakeIssuer({ backpack: true, finalized }), finalized, shadow: { reader: slowShadow, report: (r) => reports.push(r) } });
    s.reads.put(FEED, { account: SOL_STOCK_TOKENS.find((t) => t.issuer === "backpack")!.mint });
    const mint = SOL_STOCK_TOKENS.find((t) => t.issuer === "backpack")!.mint;
    s.sampler.add(await sampleAt(mint, NOW_S - 50, "50"));
    await verify(await s.service.stock(req({ listing: true })));
    // the shadow began after the round was in the audit log
    for (let i = 0; i < 50 && started.audit === null; i++) await new Promise((res) => setTimeout(res, 1));
    expect(started.audit).toBe(1);
    // the next reading (a newer sample, a dry run) while the shadow still computes the last: counted as skipped
    s.sampler.add(await sampleAt(mint, NOW_S - 20, "51"));
    await s.service.stock(req({ listing: true, dryRun: true }));
    expect(reports).toMatchObject([{ skipped: true, same: null }]);
    release();
    for (let i = 0; i < 50 && reports.length < 2; i++) await new Promise((res) => setTimeout(res, 1));
    expect(reports[1]).toMatchObject({ same: true });
  });

  test("verdicts compared: the same action is the same rule from the same anchor (evidence apart); refusals by their kind; a verdict not read yet is not compared", () => {
    const split = (evidence: string) => verdictOf({ action: { kind: "split", anchor: 5n, evidence } });
    expect(compareVerdicts("m", "9", split("a"), split("a"))).toMatchObject({ same: true, evidence: true });
    expect(compareVerdicts("m", "9", split("a"), split("b"))).toMatchObject({ same: true, evidence: false });
    expect(compareVerdicts("m", "9", split("a"), verdictOf({ action: { kind: "split", anchor: 6n, evidence: "a" } }))).toMatchObject({ same: false });
    expect(compareVerdicts("m", "9", verdictOf({ action: null }), split("a"))).toMatchObject({ same: false, evidence: null });
    const unseen = verdictOf({ err: new UnseenIssuance("m", 1n, 2n, 3n) });
    expect(unseen).toMatchObject({ kind: "refused", name: "UnseenIssuance", detail: "1-2" });
    expect(compareVerdicts("m", "9", unseen, verdictOf({ err: new UnseenIssuance("m", 1n, 2n, 4n) }))).toMatchObject({ same: true });
    // refusals of one kind about different things differ: another interval, another burst
    expect(compareVerdicts("m", "9", unseen, verdictOf({ err: new UnseenIssuance("m", 1n, 5n, 3n) }))).toMatchObject({ same: false });
    const burst = (last: bigint) => ({ first: 100n, last, before: 10n, after: 20n, accounts: [] });
    const waiting = (last: bigint) => verdictOf({ err: new AdjustmentUnderWay(burst(last), "w") });
    expect([compareVerdicts("m", "9", waiting(200n), waiting(200n)).same, compareVerdicts("m", "9", waiting(200n), waiting(300n)).same]).toEqual([true, false]);
    expect(compareVerdicts("m", "9", verdictOf({ err: new IssuerNotRead("x") }), split("a"))).toMatchObject({ same: null });
  });

  test("ELYSIUM_SIGNER_MINT_WALK_MINTS: Solana addresses, each once, none unset; anything else stops the signer at start; check-config names them", () => {
    const BA = BACKPACK_TOKEN;
    expect([signerMintWalkMints({}), signerMintWalkMints({ ELYSIUM_SIGNER_MINT_WALK_MINTS: ` ${BA}, ${ONDO} ${BA} ` })]).toEqual([[], [BA, ONDO]]);
    const env = {
      BOX_NETWORK: "mainnet",
      ELYSIUM_SIGNER_SET: "0x1111111111111111111111111111111111111111",
      ELYSIUM_REGISTRY: "0x2222222222222222222222222222222222222222",
      ELYSIUM_FROM_BLOCK: "12000000",
      ELYSIUM_SIGNER_POSTERS: "0x3333333333333333333333333333333333333333",
      STATE_DIRECTORY: tmpdir(),
    };
    const c = loadConfig(env);
    for (const bad of ["0xabc", "not-base58-0OIl", "1111"]) expect(signerProblems(c, { ...env, ELYSIUM_SIGNER_MINT_WALK_MINTS: `${BA},${bad}` })).toEqual([`ELYSIUM_SIGNER_MINT_WALK_MINTS: each must be a stock mint's Solana address (32 bytes of base58), not ${JSON.stringify(bad)}`]);
    expect(describeSigner(c, env)).toContain("mint walk    no mint listed in ELYSIUM_SIGNER_MINT_WALK_MINTS");
    const listed = { ...env, ELYSIUM_SIGNER_MINT_WALK_MINTS: BA };
    expect(describeSigner(loadConfig(listed), listed)).toContain(`mint walk    always for ${BA} (ELYSIUM_SIGNER_MINT_WALK_MINTS), whatever ELYSIUM_SIGNER_ISSUER_READ says`);
  });

  test("ELYSIUM_SIGNER_ISSUER_READ: the mint walk unset, shadow or issuer when set, anything else stops the signer at start; check-config names it", () => {
    expect([signerIssuerRead({}), signerIssuerRead({ ELYSIUM_SIGNER_ISSUER_READ: " shadow " }), signerIssuerRead({ ELYSIUM_SIGNER_ISSUER_READ: "issuer" }), signerIssuerRead({ ELYSIUM_SIGNER_ISSUER_READ: "mint" })]).toEqual(["mint", "shadow", "issuer", "mint"]);
    const env = {
      BOX_NETWORK: "mainnet",
      ELYSIUM_SIGNER_SET: "0x1111111111111111111111111111111111111111",
      ELYSIUM_REGISTRY: "0x2222222222222222222222222222222222222222",
      ELYSIUM_FROM_BLOCK: "12000000",
      ELYSIUM_SIGNER_POSTERS: "0x3333333333333333333333333333333333333333",
      STATE_DIRECTORY: tmpdir(),
    };
    const c = loadConfig(env);
    expect(signerProblems(c, { ...env, ELYSIUM_SIGNER_ISSUER_READ: "both" })).toEqual(['ELYSIUM_SIGNER_ISSUER_READ: how the signer reads the issuers\' actions, mint (the default), shadow or issuer, not "both"']);
    expect(describeSigner(c, env)).toContain("issuer read  each stock mint's own history (ELYSIUM_SIGNER_ISSUER_READ unset or mint)");
    const shadowed = { ...env, ELYSIUM_SIGNER_ISSUER_READ: "shadow" };
    expect(describeSigner(loadConfig(shadowed), shadowed).find((l) => l.startsWith("issuer read"))).toContain("every verdict that differs logged (shadow)");
  });
});

describe("copied Chainlink rounds", () => {
  const T = NOW_S - 100;
  function chainlink() {
    const s = setup();
    s.reads.put(FEED, { account: SOL_FEED.feed, decimals: SOL_FEED.decimals });
    s.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: T }]);
    const observe = (round: bigint, answer: bigint, ts: number) => s.feeds.add({ feed: SOL_FEED.feed, round, answer, timestamp: ts, decimals: SOL_FEED.decimals, at: ts * 1000 });
    return { ...s, observe };
  }

  test("the newest observed round at or past the threshold: its answer and decimals, its timestamp and round id; never CLOSURE", async () => {
    const s = chainlink();
    expect((await s.service.feed(feedReq())).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("no round") });
    s.observe(100n, 14_123_000_000n, NOW_S - 30);
    const r = await verify(await s.service.feed(feedReq()));
    expect(r).toEqual({ answer: "14123000000", observedAt: NOW_S - 30, ref: "100", flags: 0 });
    expect(s.audit.get(FEED, "100")!.inputs).toContain(":seen=first");
  });

  test("STEP only when every round since the last posted one was observed and none moved the price", async () => {
    const s = chainlink();
    s.reads.land(FEED, { answer: 10_000n, observedAt: NOW_S - 400, ref: 97n, flags: 0 });
    s.observe(98n, 10_000n, NOW_S - 300);
    s.observe(99n, 10_000n, NOW_S - 200);
    s.observe(100n, 12_000n, NOW_S - 30);
    expect((await verify(await s.service.feed(feedReq()))).flags).toBe(READING_FLAGS.STEP);
    // a skipped round that moved the price: no STEP (its merged move pays)
    const moved = chainlink();
    moved.reads.land(FEED, { answer: 10_000n, observedAt: NOW_S - 400, ref: 97n, flags: 0 });
    moved.observe(98n, 11_000n, NOW_S - 300);
    moved.observe(100n, 12_000n, NOW_S - 30);
    const m = await verify(await moved.service.feed(feedReq()));
    expect(m.flags).toBe(0);
    expect(moved.audit.get(FEED, "100")!.inputs).toContain(":seen=moved");
    // a round it never saw: it cannot tell, so no STEP
    const gap = chainlink();
    gap.reads.land(FEED, { answer: 10_000n, observedAt: NOW_S - 400, ref: 97n, flags: 0 });
    gap.observe(100n, 12_000n, NOW_S - 30);
    expect((await verify(await gap.service.feed(feedReq()))).flags).toBe(0);
    expect(gap.audit.get(FEED, "100")!.inputs).toContain(":seen=gap");
  });

  test("the Held rule off chain, the threshold, the window and the feed's newest round", async () => {
    const s = chainlink();
    s.reads.land(FEED, { answer: 12_000n, observedAt: NOW_S - 400, ref: 99n, flags: 0 });
    s.observe(100n, 12_000n, NOW_S - 30);
    expect((await s.service.feed(feedReq())).refused[0]).toMatchObject({ cause: "wait", why: expect.stringContaining("held price") });
    // observed after round 100 by id, but too late in its window to land
    const late = chainlink();
    late.reads.waits.set(FEED.toLowerCase(), [{ market: "0x00000000000000000000000000000000000000b1", barrier: NOW_S - 200 }]);
    late.observe(101n, 12_500n, NOW_S - 55);
    expect((await late.service.feed(feedReq())).refused[0]!.why).toContain("too little of its 60 s window left");
    const early = chainlink();
    early.observe(100n, 1n, T + 30);
    expect((await early.service.feed(feedReq())).refused[0]!.why).toContain("before the threshold");
    // the feed already holds a round past the threshold: nothing to copy
    const done = chainlink();
    done.reads.land(FEED, { answer: 5n, observedAt: NOW_S - 30, ref: 100n, flags: 0 });
    expect((await done.service.feed(feedReq())).refused[0]).toMatchObject({ cause: "wait", why: "the feed already holds a round past every threshold waiting on it" });
    // a listing on a stale feed whose newest observed round is the one it holds: waiting for the next
    const known = chainlink();
    known.reads.land(FEED, { answer: 5n, observedAt: NOW_S - 700, ref: 100n, flags: 0 });
    known.observe(100n, 5n, NOW_S - 700);
    expect((await known.service.feed(feedReq({ listing: true }))).refused[0]!.why).toContain("holds the newest round");
  });

  test("a listing on a held price: the Chainlink feed's live round carries the feed's answer, so its round lists as it is", async () => {
    const read = (s: ReturnType<typeof chainlink>, round: bigint, answer: bigint, ts: number, readAt: number) =>
      s.feeds.add({ feed: SOL_FEED.feed, round, answer, timestamp: ts, decimals: SOL_FEED.decimals, at: readAt * 1000 });
    // a newer Chainlink round with the same answer, read 5 s ago, and too old to post anyway
    const heartbeat = chainlink();
    heartbeat.reads.land(FEED, { answer: 12_000n, observedAt: NOW_S - 700, ref: 99n, flags: 0 });
    read(heartbeat, 100n, 12_000n, NOW_S - 200, NOW_S - 5);
    const r = await heartbeat.service.feed(feedReq({ listing: true }));
    expect(r.round).toBeNull();
    expect(r.refused[0]).toMatchObject({ cause: "wait", ref: "100", why: expect.stringContaining("the price holds") });
    expect(heartbeat.audit.recent(FEED)).toEqual([]);
    // a ticket's round on the same feed is still the Held rule's: nothing copied, nothing listed
    expect((await heartbeat.service.feed(feedReq())).refused[0]!.why).not.toContain("the price holds");
    // the feed's own round is still the Chainlink feed's live one (a read 20 s ago caught no newer round)
    const same = chainlink();
    same.reads.land(FEED, { answer: 5n, observedAt: NOW_S - 700, ref: 100n, flags: 0 });
    same.observe(100n, 5n, NOW_S - 700);
    expect(read(same, 100n, 5n, NOW_S - 700, NOW_S - 20)).toBe(false);
    expect((await same.service.feed(feedReq({ listing: true }))).refused[0]).toMatchObject({ cause: "wait", why: expect.stringContaining("read 20 s ago") });
    // no read within HELD_READ_S: the live round is not known, so the listing waits for a round as before
    const quiet = chainlink();
    quiet.reads.land(FEED, { answer: 12_000n, observedAt: NOW_S - 700, ref: 99n, flags: 0 });
    read(quiet, 100n, 12_000n, NOW_S - 200, NOW_S - HELD_READ_S - 1);
    expect((await quiet.service.feed(feedReq({ listing: true }))).refused[0]).toMatchObject({ cause: "window", why: expect.stringContaining("too little of its 60 s window left") });
    // a live round that moved the price is copied as the listing round
    const moved = chainlink();
    moved.reads.land(FEED, { answer: 12_000n, observedAt: NOW_S - 700, ref: 99n, flags: 0 });
    read(moved, 100n, 12_500n, NOW_S - 20, NOW_S - 2);
    expect(await verify(await moved.service.feed(feedReq({ listing: true })))).toMatchObject({ answer: "12500", ref: "100" });
  });

  test("a stock feed is refused on the copy path, and a feed whose decimals are not the source's", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    expect((await s.service.feed(feedReq())).refused[0]!.why).toContain("not one of the Chainlink feeds");
    s.reads.put(FEED, { account: SOL_FEED.feed, decimals: 18 });
    expect((await s.service.feed(feedReq())).refused[0]!.why).toContain("decimals");
  });
});

describe("the market list (signer/chain.ts RegistryMarkets): every factory version's markets", () => {
  const REGISTRY = "0x000000000000000000000000000000000000e915" as Address;
  const ZERO = "0x0000000000000000000000000000000000000000" as Address;
  const recordInputs = registryAbi.find((x) => x.type === "event" && x.name === "MarketRegistered")!.inputs.filter((i) => !("indexed" in i) || !i.indexed);
  /** A MarketRegistered log as the Registry emits it: the record's listing names the market's kind and source. */
  const registered = (block: number, market: Address, source: Address, o: { version?: number; kind?: number; removed?: boolean; address?: Address } = {}) => {
    const version = o.version ?? 1;
    const listingKey = `0x${"5a".repeat(32)}` as Hex;
    const record = {
      listing: { market, kind: o.kind ?? MarketKind.Feed, listingKey, source, coin: ZERO, feedId: listingKey, upToken: ZERO, downToken: ZERO, lister: ZERO, quote: ZERO, underlying: ZERO },
      version,
      createdAt: 1_000,
      paused: false,
      sunset: false,
    };
    return {
      address: o.address ?? REGISTRY,
      blockHash: `0x${"00".repeat(32)}` as Hex,
      blockNumber: `0x${block.toString(16)}` as Hex,
      data: encodeAbiParameters(recordInputs, [record]),
      logIndex: "0x0" as Hex,
      removed: o.removed ?? false,
      topics: encodeEventTopics({ abi: registryAbi, eventName: "MarketRegistered", args: { market, version, listingKey } }) as Hex[],
      transactionHash: `0x${"22".repeat(32)}` as Hex,
      transactionIndex: "0x0" as Hex,
    };
  };
  const B1 = "0x00000000000000000000000000000000000000B1" as Address;
  const B2 = "0x00000000000000000000000000000000000000b2" as Address;
  const B3 = "0x00000000000000000000000000000000000000b3" as Address;
  const B4 = "0x00000000000000000000000000000000000000B4" as Address;
  const B5 = "0x00000000000000000000000000000000000000b5" as Address;
  const FEED_1 = "0x000000000000000000000000000000000000fee1" as Address;
  // a version-1 market and a version-2 one (a factory added later through the timelock) on FEED, one on another feed, a
  // removed log, and a Pool market (its source a pool, never a feed)
  const LOGS = [
    registered(105, B1, FEED),
    registered(140, B2, FEED_1),
    registered(160, B3, FEED, { removed: true }),
    registered(230, B4, FEED, { version: 2 }),
    registered(240, B5, FEED, { kind: MarketKind.Pool }),
  ];
  function fakeLogs() {
    const calls: [number, number][] = [];
    let release: () => void = () => {};
    let gate: Promise<void> | null = null;
    const rpc = {
      priority: "keeper",
      call: async () => null,
      callWithMeta: async () => ({ result: null, via: "x" }),
      has: () => true,
      getLogs: async (f: LogFilter) => {
        calls.push([Number(f.fromBlock), Number(f.toBlock)]);
        if (gate) await gate;
        expect(f.address).toBe(REGISTRY.toLowerCase() as Address);
        // the markets and (memecoins, M3) the pool feeds the Registry listed, in one filter
        expect(f.topics).toEqual([[MARKET_REGISTERED, POOL_FEED_LISTED]]);
        return LOGS.filter((l) => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock));
      },
    } as unknown as EvmRpc;
    return {
      rpc,
      calls,
      hold: () => {
        gate = new Promise<void>((r) => (release = r));
      },
      release: () => {
        gate = null;
        release();
      },
    };
  }
  const listIn = () => {
    const dir = mkdtempSync(join(tmpdir(), "sagitta-markets-"));
    const db = openDatabase(join(dir, "signer.sqlite"));
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return db;
  };

  test("a MarketRegistered log's market, version, kind and source decode from its record", () => {
    expect(registeredMarketOf(LOGS[3]!)).toEqual({ market: B4, version: 2, kind: MarketKind.Feed, source: getAddress(FEED) });
    expect(registeredMarketOf({ ...LOGS[0]!, topics: [`0x${"00".repeat(32)}` as Hex] })).toBeNull();
    expect(registeredMarketOf({ ...LOGS[0]!, data: "0x" })).toBeNull();
  });

  test("scans the Registry's MarketRegistered logs forward in steps from its first block: every version's Feed markets by the feed they read", async () => {
    const db = listIn();
    const list = new RegistryMarkets(db, { registry: REGISTRY, fromBlock: 100, maxBlocks: 100 });
    const l = fakeLogs();
    expect(list.cursor).toBe(99);
    // the first step reads blocks 100..199 and is not caught up with a safe head at 250
    expect(await list.refresh(l.rpc, 250)).toBe(false);
    expect(list.of(FEED)).toEqual([B1]);
    expect(await list.refresh(l.rpc, 250)).toBe(true);
    expect(l.calls).toEqual([
      [100, 199],
      [200, 250],
    ]);
    // the version-2 market is there beside version 1's; a removed log and a Pool market are passed; any case matches
    expect(list.of(FEED.toUpperCase().replace("0X", "0x") as Address)).toEqual([B1, B4]);
    expect(list.of(FEED_1)).toEqual([B2]);
    expect(list.feeds()).toEqual(
      new Map([
        [getAddress(FEED), [B1, B4]],
        [getAddress(FEED_1), [B2]],
      ]),
    );
    // nothing new below the safe head: no call; a restart keeps the cursor and the list
    expect(await list.refresh(l.rpc, 250)).toBe(true);
    expect(l.calls).toHaveLength(2);
    const again = new RegistryMarkets(db, { registry: REGISTRY, fromBlock: 100, maxBlocks: 100 });
    expect(again.cursor).toBe(250);
    expect(again.of(FEED)).toHaveLength(2);
    // another Registry's list is its own
    expect(new RegistryMarkets(db, { registry: "0x000000000000000000000000000000000000e916", fromBlock: 100 }).of(FEED)).toEqual([]);
  });

  test("one scan at a time: requests that arrive while one runs share it, so no blocks are read twice", async () => {
    const list = new RegistryMarkets(listIn(), { registry: REGISTRY, fromBlock: 100, maxBlocks: 100 });
    const l = fakeLogs();
    l.hold();
    const waiting = [list.refresh(l.rpc, 250), list.refresh(l.rpc, 251), list.refresh(l.rpc, 252)];
    await Bun.sleep(5);
    l.release();
    expect(await Promise.all(waiting)).toEqual([false, false, false]);
    expect(l.calls).toEqual([[100, 199]]);
    // the next request goes on from where the shared scan ended
    expect(await list.refresh(l.rpc, 252)).toBe(true);
    expect(l.calls).toEqual([
      [100, 199],
      [200, 252],
    ]);
  });

  test("saves its place window by window: a scan cut short keeps every window it read, and the next refresh goes on from there", async () => {
    const db = listIn();
    const list = new RegistryMarkets(db, { registry: REGISTRY, fromBlock: 100, windowBlocks: 50 });
    const l = fakeLogs();
    // the caller's deadline cuts the third window's read short
    const cut = { ...l.rpc, getLogs: async (f: LogFilter) => (Number(f.fromBlock) >= 200 ? Promise.reject(new Error("the caller's deadline cut the read short")) : l.rpc.getLogs(f)) } as unknown as EvmRpc;
    await expect(list.refresh(cut, 250)).rejects.toThrow("cut the read short");
    expect(l.calls).toEqual([
      [100, 149],
      [150, 199],
    ]);
    expect(list.cursor).toBe(199);
    expect(list.of(FEED)).toEqual([B1]);
    expect(list.of(FEED_1)).toEqual([B2]);
    // kept across a restart; the next refresh reads only what is left
    expect(new RegistryMarkets(db, { registry: REGISTRY, fromBlock: 100 }).cursor).toBe(199);
    expect(await list.refresh(l.rpc, 250)).toBe(true);
    expect(l.calls.slice(2)).toEqual([
      [200, 249],
      [250, 250],
    ]);
    expect(list.of(FEED)).toEqual([B1, B4]);
  });

  test("starts no window once a refresh has run for its budget: the next refresh goes on from the last window it saved", async () => {
    let now = 0;
    const list = new RegistryMarkets(listIn(), { registry: REGISTRY, fromBlock: 100, windowBlocks: 50, budgetMs: 25_000, clock: () => now });
    const l = fakeLogs();
    // each window's read takes 10 s: windows start at 0, 10 and 20 s, and at 30 s the budget is spent
    const slow = { ...l.rpc, getLogs: async (f: LogFilter) => ((now += 10_000), l.rpc.getLogs(f)) } as unknown as EvmRpc;
    expect(await list.refresh(slow, 400)).toBe(false);
    expect(l.calls).toEqual([
      [100, 149],
      [150, 199],
      [200, 249],
    ]);
    expect(list.cursor).toBe(249);
    expect(list.of(FEED)).toEqual([B1, B4]);
    expect(await list.refresh(slow, 400)).toBe(false);
    expect(list.cursor).toBe(399);
    expect(await list.refresh(slow, 400)).toBe(true);
    expect(list.cursor).toBe(400);
  });

  test("the walker's feeds (marketFeeds): every feed a Feed market reads while one of its markets is not frozen (review, 2026-11-30)", async () => {
    const list = new RegistryMarkets(listIn(), { registry: REGISTRY, fromBlock: 100 });
    const l = fakeLogs();
    const status = new Map<string, number>([
      [B1.toLowerCase(), MarketStatus.Frozen],
      [B4.toLowerCase(), MarketStatus.Sunset],
      [B2.toLowerCase(), MarketStatus.Frozen],
    ]);
    const asked: string[] = [];
    const rpc = {
      ...l.rpc,
      call: async (method: string, params: unknown[] = []) => {
        // block 270: the scan's safe head is 250, past every log
        if (method === "eth_blockNumber") return "0x10e";
        if (method === "eth_call") {
          const to = (params[0] as { to: string }).to.toLowerCase();
          asked.push(to);
          return encodeFunctionResult({ abi: marketAbi, functionName: "status", result: status.get(to) ?? MarketStatus.Active });
        }
        throw new Error(`unexpected ${method}`);
      },
    } as unknown as EvmRpc;
    // no Multicall3 on this stand-in chain: each market's status is its own call, at one pinned block
    const reads = liveElysiumReads({ rpc, chain: { ...elysiumTestnet, contracts: {} }, markets: list });
    // FEED's version-2 market is Sunset (it still waits for rounds until it freezes), so FEED is walked; FEED_1's only
    // market is frozen, so it is not (before the fix every feed with a registered market was)
    expect(await reads.marketFeeds!()).toEqual([getAddress(FEED)]);
    expect(new Set(asked)).toEqual(new Set([B1, B4, B2].map((m) => m.toLowerCase())));
    status.set(B4.toLowerCase(), MarketStatus.Frozen);
    expect(await reads.marketFeeds!()).toEqual([]);
  });
});

describe("the samplers", () => {
  const COIN = XSTOCK;
  const QUOTE = ONDO;
  const POOL = SOL_STOCK_TOKENS[5]!.mint;

  test("Jupiter: each mint's entry, its price literal exact, and its hash", async () => {
    const text = `{"${COIN}":{"usdPrice":392.33,"blockId":468197806,"decimals":8,"liquidity":1890000.5,"scaledUiConfig":{"multiplier":1.003269,"usdPricePrescaled":391.0525}},"${QUOTE}":{"usdPrice":1.2e-7,"blockId":468197800,"liquidity":"x"}}`;
    const e = entriesOf(text);
    expect([...e.keys()]).toEqual([COIN, QUOTE]);
    const s = (await sampleOf(COIN, e.get(COIN)!, 1))!;
    expect(s.price).toBe("391.0525");
    expect(s.blockId).toBe(468_197_806n);
    expect(s.tickWad).toBe(decimalTickWad("391.0525")!);
    expect(s.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await sampleOf(QUOTE, e.get(QUOTE)!, 1, 1)).toBeNull();
  });

  test("Jupiter: one sample per blockId; the first at or after a threshold; hot tokens first", async () => {
    let now = 0;
    const calls: string[] = [];
    const sampler = new StockSampler({
      key: "k",
      tracked: () => [COIN, QUOTE, POOL],
      now: () => now,
      fetch: async (url) => {
        calls.push(url);
        return new Response(`{"${COIN}":{"usdPrice":10.5,"blockId":${100 + calls.length}},"${POOL}":{"usdPrice":2,"blockId":5}}`);
      },
    });
    sampler.hot([POOL, COIN]);
    expect(sampler.nextBatch()[0]).toBe(POOL);
    expect(await sampler.tick()).toBe(2);
    expect(await sampler.tick()).toBe(0); // within the key's 1 s
    now += 2_000;
    expect(await sampler.tick()).toBe(1); // the same blockId for POOL is not kept twice
    expect(sampler.first(COIN, 102n)?.blockId).toBe(102n);
    expect(sampler.first(COIN, 103n)).toBeNull();
  });

  test("Jupiter: the rotation passes over the tracked tokens once per rotationEveryMs; the hot set every 2 s", async () => {
    let now = 0;
    const calls: string[] = [];
    const tracked = Array.from({ length: 120 }, (_, i) => base58Encode(new Uint8Array(32).fill(i + 1)));
    const sampler = new StockSampler({ key: "k", tracked: () => tracked, now: () => now, rotationEveryMs: 300_000, fetch: async (url) => (calls.push(url), new Response("{}")) });
    for (let i = 0; i < 20; i++) {
      await sampler.tick();
      now += 1_000;
    }
    expect(calls).toHaveLength(3);
    sampler.hot([COIN]);
    await sampler.tick();
    expect(calls).toHaveLength(4);
    expect(new URL(calls[3]!).searchParams.get("ids")).toBe(COIN);
    expect(sampler.stats()).toMatchObject({ hot: 1, needRps: 0.5 });
  });

  test("Chainlink: a feed account decodes as read_feed_v2 reads it; anything else is refused", () => {
    const data = encodeFeed({ description: "SOL / USD", decimals: 8, roundId: 4_242, slot: 470_000_000n, timestamp: 1_790_000_000, answer: 14_123_456_789n });
    expect(decodeFeed(data)).toEqual({ description: "SOL / USD", decimals: 8, latestRoundId: 4_242, slot: 470_000_000n, timestamp: 1_790_000_000, answer: 14_123_456_789n });
    expect(() => decodeFeed(data.subarray(0, 200))).toThrow("248 bytes");
    const bad = Uint8Array.from(data);
    bad[0] = 0;
    expect(() => decodeFeed(bad)).toThrow("Transmissions");
  });

  test("Chainlink: the sampler keeps each new round once, reads hot feeds often, and passes accounts the store does not own", async () => {
    let now = 0;
    let round = 7;
    const calls: string[][] = [];
    const rpc = {
      priority: "keeper",
      has: () => true,
      callWithMeta: async () => ({ result: null, via: "x" }),
      call: async (_m: string, params: unknown[]) => {
        const keys = params[0] as string[];
        calls.push(keys);
        return {
          value: keys.map((k) => ({
            owner: k === SOL_FEED.feed ? CHAINLINK.store : "11111111111111111111111111111111",
            data: [Buffer.from(encodeFeed({ description: "SOL / USD", decimals: 8, roundId: round, slot: 1n, timestamp: 1_790_000_000 + round, answer: BigInt(round) * 100n })).toString("base64"), "base64"],
          })),
        };
      },
    } as unknown as BoundRpc;
    const other = SOL_CHAINLINK_FEEDS[0]!.feed;
    const sampler = new FeedSampler({ rpc, tracked: () => [SOL_FEED.feed, other], now: () => now });
    expect(await sampler.tick()).toBe(1);
    expect(await sampler.tick()).toBe(0); // nothing due yet
    sampler.hot([SOL_FEED.feed]);
    now += 2_000;
    round = 8;
    expect(await sampler.tick()).toBe(1);
    expect(calls.at(-1)).toEqual([SOL_FEED.feed]); // only the hot one
    expect(sampler.round(SOL_FEED.feed, 7n)?.answer).toBe(700n);
    expect(sampler.newest(SOL_FEED.feed)?.round).toBe(8n);
    expect(sampler.newest(other)).toBeNull();
    // seenAt: the newest read of the account, a new round or not; never for an account the store does not own
    expect(sampler.seenAt(SOL_FEED.feed)).toBe(2_000);
    now += 2_000;
    expect(await sampler.tick()).toBe(0);
    expect(sampler.seenAt(SOL_FEED.feed)).toBe(4_000);
    expect(sampler.seenAt(other)).toBeNull();
  });
});

describe("keys, environment and the socket", () => {
  test("a key file holds one secp256k1 key as hex; a bad one is refused naming no byte of it", () => {
    expect(accountOfKeyText(`${SIGNER_KEY.slice(2)}\n`).address).toBe(privateKeyToAccount(SIGNER_KEY).address);
    expect(() => accountOfKeyText("0x1234")).toThrow(KeyFileError);
    const dir = mkdtempSync(join(tmpdir(), "sagitta-key-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "signer.key"), OTHER_KEY);
    expect(keyPath({ CREDENTIALS_DIRECTORY: dir }, "signer")).toBe(join(dir, "signer.key"));
    expect(keyPath({}, "signer")).toBeNull();
    expect(loadAccount(join(dir, "signer.key")).address).toBe(privateKeyToAccount(OTHER_KEY).address);
    expect(() => loadAccount(join(dir, "missing.key"))).toThrow("cannot read the key file");
  });

  test("ELYSIUM_SIGNER_POSTERS is never empty, and each poster is an address", () => {
    expect(signerPosters("0x00000000000000000000000000000000000000aa, 0x00000000000000000000000000000000000000bb")).toHaveLength(2);
    expect(() => signerPosters("")).toThrow("ELYSIUM_SIGNER_POSTERS is empty");
    expect(() => signerPosters("nope")).toThrow("20-byte hex address");
  });

  test("check-config --signer: a signer's own summary, with none of a box's lines; what stops it at start is refused", () => {
    // what deploy.sh env ely-signer-api writes, with public stand-ins
    const env = {
      BOX_NETWORK: "mainnet",
      ELYSIUM_SIGNER_SET: "0x1111111111111111111111111111111111111111",
      ELYSIUM_REGISTRY: "0x2222222222222222222222222222222222222222",
      ELYSIUM_FROM_BLOCK: "12000000",
      ELYSIUM_HC_PING_SIGNER: "3f1d2c4b-1a2b-4c3d-9e8f-0123456789ab",
      ELYSIUM_SIGNER_POSTERS: "0x3333333333333333333333333333333333333333",
      ELYSIUM_SIGNER_ROLE: "standby",
      ELYSIUM_SIGNER_SOCKET: "/run/sagitta-ely-signer/signer.sock",
      STATE_DIRECTORY: tmpdir(),
    };
    const c = loadConfig(env);
    expect(signerProblems(c, env)).toEqual([]);
    const lines = describeSigner(c, env);
    expect(lines[0]).toBe("role         price signer, standby: signs only for 0x3333333333333333333333333333333333333333 (its box's keeper)");
    // the line deploy.sh requires of every target's summary
    expect(lines).toContain("network      mainnet (chain 99901)");
    expect(lines).toContain("healthchecks signer");
    expect(lines.find((l) => l.startsWith("elysium "))).toContain("signs for signer set 0x1111111111111111111111111111111111111111");
    // the walker: off by default on the standby (owner, 2026-11-30), on at its default rate on the primary, at the rate
    // set on either, off at 0, and a rate it does not take stops the signer at start
    expect(lines).toContain("walker       off (the standby's default; ELYSIUM_SIGNER_WALK_RPS sets a rate): each reading walks its mint's history inside its ask");
    const asPrimary = { ...env, ELYSIUM_SIGNER_ROLE: "primary" };
    expect(describeSigner(loadConfig(asPrimary), asPrimary)).toContain("walker       the stock mints' histories walked between asks, at most 10 calls a second");
    const set = { ...env, ELYSIUM_SIGNER_WALK_RPS: "4" };
    expect(describeSigner(loadConfig(set), set)).toContain("walker       the stock mints' histories walked between asks, at most 4 calls a second");
    const off = { ...asPrimary, ELYSIUM_SIGNER_WALK_RPS: "0" };
    expect(describeSigner(loadConfig(off), off)).toContain("walker       off (ELYSIUM_SIGNER_WALK_RPS=0): each reading walks its mint's history inside its ask");
    const standby = { ELYSIUM_SIGNER_ROLE: "standby" };
    expect([signerWalkRps({}), signerWalkRps(standby), signerWalkRps({ ...standby, ELYSIUM_SIGNER_WALK_RPS: "4" }), signerWalkRps({ ELYSIUM_SIGNER_WALK_RPS: " 4.5 " }), signerWalkRps({ ELYSIUM_SIGNER_WALK_RPS: "0" })]).toEqual([10, 0, 4, 4.5, 0]);
    expect([signerWalkRps({ ELYSIUM_SIGNER_WALK_RPS: "1" }), signerWalkRps({ ELYSIUM_SIGNER_WALK_RPS: "20" })]).toEqual([1, 20]);
    // a rate above 0 and below 1 (review, 2026-11-30: at 0.1 one token's wait was 10 s) stops the signer as any other bad rate
    for (const bad of ["fast", "-1", "21", "1e3", "0.5", "0.1"]) expect(signerProblems(c, { ...env, ELYSIUM_SIGNER_WALK_RPS: bad })).toEqual([`ELYSIUM_SIGNER_WALK_RPS: the calls a second of the signer's walker, 0 (off) or from 1 to 20, not ${JSON.stringify(bad)}`]);
    // a box's lines and its mainnet warnings are not a signer's
    const text = lines.join("\n");
    for (const box of ["api box", "keeper ", "COMING_SOON", "listings", "R2_ACCESS_KEY_ID", "HC_PING_*", "backups"]) expect(text, box).not.toContain(box);
    // without its own check, mainnet's warning names the one name the signer reads its check from, and the Mac's name
    // deploy.sh maps onto it for this signer
    const bare = { ...env, ELYSIUM_HC_PING_SIGNER: "" };
    expect(describeSigner(loadConfig(bare), bare).filter((l) => l.startsWith("WARNING"))).toEqual([
      "WARNING      ELYSIUM_HC_PING_SIGNER: unset on mainnet (the Mac's ELYSIUM_SIGNER_API_HC_PING_SIGNER), so nothing outside the box notices the signer stop",
    ]);
    // the plain HC_PING_SIGNER is the Solana line's: set, the signer still has no check, and the summary says both
    const plain = { ...bare, HC_PING_SIGNER: "3f1d2c4b-1a2b-4c3d-9e8f-0123456789ab" };
    const withPlain = describeSigner(loadConfig(plain), plain);
    expect(withPlain).toContain("healthchecks off");
    expect(withPlain.filter((l) => l.startsWith("WARNING"))).toEqual([expect.stringContaining("WARNING      ELYSIUM_HC_PING_SIGNER: unset on mainnet")]);
    expect(withPlain.filter((l) => l.startsWith("warning"))).toContain("warning      HC_PING_SIGNER: the Solana line's name; this line's signer pings ELYSIUM_HC_PING_SIGNER");
    const primary = { ...bare, ELYSIUM_SIGNER_ROLE: "primary" };
    expect(describeSigner(loadConfig(primary), primary).find((l) => l.startsWith("WARNING"))).toContain("ELYSIUM_SIGNER_HC_PING_SIGNER");
    // testnet: no warning (its record pinned pending, so this ELYSIUM_* deployment stands; the committed one is deployed)
    const staging = { ...bare, BOX_NETWORK: "testnet" };
    expect(describeSigner(loadConfig(staging, { elysium: null }), staging).filter((l) => l.startsWith("WARNING"))).toEqual([]);
    // what main.ts exits 78 on
    const none = { ...env, ELYSIUM_SIGNER_SET: "", ELYSIUM_REGISTRY: "", ELYSIUM_FROM_BLOCK: "", ELYSIUM_SIGNER_POSTERS: "" };
    expect(signerProblems(loadConfig(none), none)).toEqual([
      "no Elysium deployment to sign for: set ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY and ELYSIUM_FROM_BLOCK from the deploy's core.json",
      "ELYSIUM_SIGNER_POSTERS is empty: the signer signs only for its own box's keeper (set it to the box's keeper address in the signer's env file)",
    ]);
  });

  test("the socket: a request that does not parse is a 400; the log, a sample and an observation read back", async () => {
    const s = setup();
    s.reads.put(FEED, { account: XSTOCK });
    const sample = await sampleAt(XSTOCK, NOW_S - 5, "50");
    s.sampler.add(sample);
    const bad = await s.handler(new Request("http://signer/v1/stock", { method: "POST", body: JSON.stringify({ kind: "stock", feed: "0x12", poster: POSTER }) }));
    expect(bad.status).toBe(400);
    const r = await s.client.stock(req({ listing: true }));
    await verify(r);
    expect((await s.client.log(FEED, r.round!.ref))[0]).toMatchObject({ ref: r.round!.ref, answer: r.round!.answer });
    expect((await s.client.sample(XSTOCK, sample.blockId)).sample).toMatchObject({ blockId: sample.blockId.toString(), answer: "50000000000000000000" });
    s.feeds.add({ feed: SOL_FEED.feed, round: 5n, answer: 77n, timestamp: 1, decimals: 8, at: 1 });
    expect((await s.client.observed(SOL_FEED.feed, 5n)).round).toEqual({ round: "5", answer: "77", timestamp: 1, decimals: 8 });
    expect((await s.client.observed(SOL_FEED.feed, 6n)).round).toBeNull();
    await s.client.hot([XSTOCK], [SOL_FEED.feed]);
    expect((await s.client.health()).signer).toBe(privateKeyToAccount(SIGNER_KEY).address);
  });
});
