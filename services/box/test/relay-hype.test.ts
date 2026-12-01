// The HYPE/USD display feed (docs/decisions.md, "HYPE/USD"), on answers recorded from Hyperliquid's info API and
// CoinGecko on 2026-11-28 (fixtures/hype-recorded.json): the sampler and the parsers (signer/hyperliquid.ts), the
// signer's round (the cadence, the 2% cross-check, the standby's delay, the feed it signs for), the relay's chore that
// posts it, and the watchdog's check against Hyperliquid's 1-minute candle, read again a minute after a miss before the
// sentinel fires.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { HYPE_USD, hypeAnswer, packSignatures, postDigest, relayedFeedAbi, signerSetAbi, sourceOf } from "@sagitta/sdk";
import { type Address, decodeFunctionData, encodeFunctionData, type Hex, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Alerts } from "../src/alerts/alerts";
import type { AlertText } from "../src/alerts/format";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import { ChoreRegistry, KeeperLoop, type Signer, type TxIntent } from "../src/keeper/loop";
import { HYPE_ASK_MS, POST_GAS_LIMIT, RELAY_LANE, relayChores, STALL_MS, type RelayChain } from "../src/keeper/relay";
import { Sentinel } from "../src/keeper/sentinel";
import { HYPE_ASIDE_MAX, HYPE_CANDLE_EDGE_MS, HYPE_RECHECK_S, RETRY_PAGE_MS, watchdogChores, type PostedRound, type WatchChain } from "../src/keeper/watchdog";
import { silentLogger } from "../src/log";
import type { BoundRpc } from "../src/rpc/solana";
import type { ElysiumReads, FeedRound } from "../src/signer/chain";
import { FeedSampler } from "../src/signer/chainlink";
import { ClockGate } from "../src/signer/clock";
import type { SignerApi } from "../src/signer/client";
import {
  CANDLE_HISTORY_MS,
  candlesOf,
  CoinGeckoCheck,
  coingeckoUsdOf,
  crossCheckProblem,
  fetchCandleAt,
  fetchHypeMid,
  HYPE_FETCH_MAX_MS,
  type HypeSample,
  hypeMidOf,
  HypeSampler,
  hypeSampleOf,
  inCandle,
} from "../src/signer/hyperliquid";
import { StockSampler } from "../src/signer/jupiter";
import type { SignResponse } from "../src/signer/protocol";
import { ACTIVE_CHECK_MS, AuditLog, HYPE_STANDBY_S, SignerService } from "../src/signer/service";
import recorded from "./fixtures/hype-recorded.json";
import { fakeIssuer } from "./issuer";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const SIGNER_KEY = "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex;
const SIGNER = privateKeyToAccount(SIGNER_KEY).address;
const POSTER = "0x00000000000000000000000000000000000000aa" as Address;
const PEER = "0x00000000000000000000000000000000000000ab" as Address;
const SET = "0x0000000000000000000000000000000000005e75" as Address;
const REGISTRY = "0x0000000000000000000000000000000000000e91" as Address;
const HYPE_FEED = "0x000000000000000000000000000000000000a1fe" as Address;
const CHAIN = 99_901;
/** The recorded fetch: HYPE's mid "62.8635" at recordedAtMs. */
const AT_MS = recorded.recordedAtMs;
const AT_S = Math.floor(AT_MS / 1000);
const MID = recorded.allMids.HYPE;

/** A fetch that answers Hyperliquid's info API and CoinGecko from the recorded answers, recording each request. */
function recordedFetch(o: { coingecko?: unknown; status?: number } = {}) {
  const asked: { url: string; body: unknown }[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    asked.push({ url, body });
    if (o.status) return new Response("busy", { status: o.status });
    if (url === ELYSIUM_HYPE_USD.info && body?.type === "allMids") return Response.json(recorded.allMids);
    if (url === ELYSIUM_HYPE_USD.info && body?.type === "candleSnapshot") return Response.json(recorded.candleSnapshot);
    if (url === ELYSIUM_HYPE_USD.crossCheck) return Response.json(o.coingecko ?? recorded.coingecko);
    return new Response("not found", { status: 404 });
  };
  return { fetch, asked };
}

describe("the source, on recorded answers (signer/hyperliquid.ts)", () => {
  test("HYPE's mid from allMids, exactly as written; a round's answer is floor(mid × 1e8), its time the fetch's", async () => {
    expect(hypeMidOf(recorded.allMids)).toBe("62.8635");
    expect(hypeMidOf({ BTC: "1" })).toBeNull();
    expect(hypeMidOf({ HYPE: 62.86 })).toBeNull();
    expect(hypeMidOf([])).toBeNull();
    expect(hypeSampleOf(MID, AT_MS)).toEqual({ mid: "62.8635", answer: 6_286_350_000n, fetchedMs: AT_MS, observedAt: AT_S });
    const f = recordedFetch();
    expect(await fetchHypeMid(f.fetch)).toBe("62.8635");
    expect(f.asked).toEqual([{ url: "https://api.hyperliquid.xyz/info", body: { type: "allMids" } }]);
    await expect(fetchHypeMid(recordedFetch({ status: 429 }).fetch)).rejects.toThrow("HTTP 429");
  });

  test("the 1-minute candle holding a time, from candleSnapshot; the answer must lie inside [low, high] widened by 1%", async () => {
    const candles = candlesOf(recorded.candleSnapshot);
    expect(candles).toHaveLength(4);
    const f = recordedFetch();
    const c = await fetchCandleAt(f.fetch, AT_MS);
    expect(c).toEqual({ t: 1_795_861_260_000, T: 1_795_861_319_999, low: "62.851", high: "62.864" });
    expect(f.asked[0]!.body).toEqual({ type: "candleSnapshot", req: { coin: "HYPE", interval: "1m", startTime: AT_MS - 60_000, endTime: AT_MS + 60_000 } });
    expect(await fetchCandleAt(f.fetch, AT_MS + 3_600_000)).toBeNull();
    // the recorded mid is inside its candle; 1% past the low or the high is the edge, exactly
    expect(inCandle(hypeAnswer(MID)!, c!)).toBe(true);
    expect(inCandle(6_222_249_000n, c!)).toBe(true); // 62.851 × 0.99 = 62.22249
    expect(inCandle(6_222_248_999n, c!)).toBe(false);
    expect(inCandle(6_349_264_000n, c!)).toBe(true); // 62.864 × 1.01 = 63.49264
    expect(inCandle(6_349_264_001n, c!)).toBe(false);
    expect(() => candlesOf([{ t: 1 }])).toThrow("malformed");
    expect(() => candlesOf({})).toThrow("malformed");
  });

  test("CoinGecko's simple price, and the 2% cross-check, exactly", async () => {
    expect(coingeckoUsdOf(recorded.coingecko)).toBe("62.88");
    expect(coingeckoUsdOf({ hyperliquid: {} })).toBeNull();
    expect(coingeckoUsdOf({ ethereum: { usd: 1 } })).toBeNull();
    expect(crossCheckProblem(MID, "62.88")).toBeNull();
    expect(crossCheckProblem("102", "100")).toBeNull();
    expect(crossCheckProblem("102.0001", "100")).toContain("more than 2% from CoinGecko's 100");
    expect(crossCheckProblem("98", "100")).toBeNull();
    expect(crossCheckProblem("97.9999", "100")).not.toBeNull();
    // read at most once a minute; null while it does not answer
    let t = 0;
    const f = recordedFetch();
    const cg = new CoinGeckoCheck({ fetch: f.fetch, now: () => t });
    expect(await cg.usd()).toBe("62.88");
    t = 59_999;
    expect(await cg.usd()).toBe("62.88");
    expect(f.asked).toHaveLength(1);
    expect(await new CoinGeckoCheck({ fetch: recordedFetch({ status: 429 }).fetch }).usd()).toBeNull();
    expect(await new CoinGeckoCheck({ fetch: async () => Promise.reject(new Error("down")) }).usd()).toBeNull();
  });

  test("the sampler fetches at most every 5 s, keeps two hours of samples, and reports what does not read", async () => {
    let t = AT_MS;
    const errors: unknown[] = [];
    const f = recordedFetch();
    const s = new HypeSampler({ fetch: f.fetch, now: () => t, onError: (e) => errors.push(e) });
    expect(await s.tick()).toBe(true);
    expect(s.newest()).toEqual(hypeSampleOf(MID, AT_MS));
    t += 4_999;
    expect(await s.tick()).toBe(false);
    t += 1;
    // the same mid again: a new sample at its own fetch time
    expect(await s.tick()).toBe(true);
    expect(s.history()).toHaveLength(2);
    expect(s.add(hypeSampleOf("63", AT_MS + 1_000)!)).toBe(false);
    s.add(hypeSampleOf("63", AT_MS + 3 * 3_600_000)!);
    expect(s.history().map((x) => x.mid)).toEqual(["63"]);
    const down = new HypeSampler({ fetch: recordedFetch({ status: 500 }).fetch, onError: (e) => errors.push(e) });
    expect(await down.tick()).toBe(false);
    expect(String(errors.at(-1))).toContain("HTTP 500");
  });

  test("a mid whose answer took longer than HYPE_FETCH_MAX_MS is not kept: it may come from a later minute than its request", async () => {
    let t = AT_MS;
    const errors: unknown[] = [];
    const f = recordedFetch();
    // the answer arrives `wait` ms after the request, on the sampler's own clock
    let wait = HYPE_FETCH_MAX_MS + 1;
    const slow = async (url: string, init: RequestInit) => {
      t += wait;
      return f.fetch(url, init);
    };
    const s = new HypeSampler({ fetch: slow, now: () => t, onError: (e) => errors.push(e) });
    expect(await s.tick()).toBe(false);
    expect(s.newest()).toBeNull();
    expect(String(errors.at(-1))).toContain(`answered after ${HYPE_FETCH_MAX_MS + 1} ms`);
    // one at the limit is kept, at its request's time
    t += 5_000;
    const sent = t;
    wait = HYPE_FETCH_MAX_MS;
    expect(await s.tick()).toBe(true);
    expect(s.newest()).toEqual(hypeSampleOf(MID, sent));
  });
});

/** Elysium as the signer reads it: the HYPE/USD feed (and a stock feed), its rounds, the SignerSet's reads. */
class Reads implements ElysiumReads {
  rounds: FeedRound[] = [];
  source: Hex = HYPE_USD.source;
  decimals: number = HYPE_USD.decimals;
  bound: Address = REGISTRY;
  predicted: Address = HYPE_FEED;
  /** SignerSet.isSigner of the signer's key: false once the sentinel or the guardian removed it. */
  active = true;
  tip = AT_S + 2;
  async feed(feed: Address) {
    return { feed, owner: SET, source: this.source, decimals: this.decimals, latest: this.rounds.at(-1) ?? null };
  }
  async round(_f: Address, n: bigint) {
    return this.rounds[Number(n) - 1] ?? null;
  }
  async markets() {
    return [];
  }
  async tipTime() {
    return this.tip;
  }
  land(r: { answer: bigint; observedAt: number; ref: bigint }) {
    this.rounds.push({ n: BigInt(this.rounds.length + 1), answer: r.answer, observedAt: r.observedAt, postedAt: r.observedAt + 1, ref: r.ref, flags: 0 });
  }
  signerSet = {
    registry: async () => this.bound,
    predictFeed: async (set: Address, source: Hex, decimals: number, description: string) => {
      expect([set, source, decimals, description]).toEqual([SET, HYPE_USD.source, 8, "HYPE / USD"]);
      return this.predicted;
    },
    isSigner: async (set: Address, account: Address) => {
      expect([set, account]).toEqual([SET, SIGNER]);
      return this.active;
    },
  };
}

function signer(o: { reads?: Reads; samples?: HypeSample[]; usd?: string | null; role?: "primary" | "standby"; nowMs?: number; now?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sagitta-hype-signer-"));
  const db = openDatabase(join(dir, "signer.sqlite"));
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const nowMs = o.nowMs ?? AT_MS + 2_000;
  const now = o.now ?? (() => nowMs);
  const reads = o.reads ?? new Reads();
  const sampler = new HypeSampler({ fetch: async () => Promise.reject(new Error("not in tests")), now });
  for (const s of o.samples ?? [hypeSampleOf(MID, AT_MS)!]) sampler.add(s);
  const usd = o.usd === undefined ? coingeckoUsdOf(recorded.coingecko) : o.usd;
  const crossChecked: number[] = [];
  const service = new SignerService({
    key: privateKeyToAccount(SIGNER_KEY),
    chainId: CHAIN,
    signerSet: SET,
    registry: REGISTRY,
    hype: { sampler, crossCheck: { usd: async () => (crossChecked.push(1), usd) } },
    reads,
    sampler: new StockSampler({ key: null, tracked: () => [], fetch: async () => new Response("{}"), now }),
    feeds: new FeedSampler({ rpc: {} as BoundRpc, tracked: () => [] }),
    audit: new AuditLog(db),
    posters: [POSTER],
    role: o.role ?? "primary",
    issuer: fakeIssuer({}),
    clock: new ClockGate({ solana: async () => Math.floor(now() / 1000), elysium: async () => reads.tip, now }),
    now,
  });
  return { service, reads, sampler, crossChecked, audit: new AuditLog(db) };
}

const hypeReq = (o: Partial<{ feed: Address; poster: Address; dryRun: boolean }> = {}) => ({ kind: "hype" as const, feed: o.feed ?? HYPE_FEED, poster: o.poster ?? POSTER, ...(o.dryRun ? { dryRun: true } : {}) });

describe("the signer's HYPE/USD round", () => {
  test("the feed's first round: the recorded mid, its fetch time and its ms as the ref, flags 0, signed for the poster and logged", async () => {
    const { service, crossChecked, audit } = signer();
    const r = await service.hype(hypeReq());
    expect(r.refused).toEqual([]);
    expect(r.round).toEqual({ answer: "6286350000", observedAt: AT_S, ref: String(AT_MS), flags: 0 });
    const digest = postDigest({ feed: HYPE_FEED, chainId: CHAIN, answer: 6_286_350_000n, observedAt: AT_S, ref: BigInt(AT_MS), flags: 0, poster: POSTER });
    expect(r.digest).toBe(digest);
    expect(await recoverAddress({ hash: digest, signature: r.signature as Hex })).toBe(SIGNER);
    expect(crossChecked).toHaveLength(1);
    expect(audit.get(HYPE_FEED, String(AT_MS))).toMatchObject({ kind: "hype", answer: "6286350000", inputs: `hyperliquid:62.8635:${AT_MS}:coingecko=62.88` });
  });

  test("byte-identical on two runs of the same recorded answers: two signers, fresh logs, the same bytes", async () => {
    const a = await signer().service.hype(hypeReq());
    const b = await signer().service.hype(hypeReq());
    expect(a.signature).not.toBeNull();
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("a key the SignerSet no longer holds signs nothing (cause removed), read again at most every ACTIVE_CHECK_MS", async () => {
    let t = AT_MS + 2_000;
    const reads = new Reads();
    reads.active = false;
    const { service } = signer({ reads, now: () => t });
    const removed = await service.hype(hypeReq());
    expect(removed.round).toBeNull();
    expect(removed.signature).toBeNull();
    expect(removed.refused).toEqual([{ why: expect.stringContaining(`${SIGNER} is not an active signer of the signer set ${SET}`), cause: "removed" }]);
    // added back by the timelock: a refusal holds nothing, so the next ask reads the set again and signs
    reads.active = true;
    expect((await service.hype(hypeReq())).round).not.toBeNull();
    // removed again: the read that held stays good for ACTIVE_CHECK_MS, then the key refuses
    reads.active = false;
    expect((await service.hype(hypeReq())).round).not.toBeNull();
    t += ACTIVE_CHECK_MS;
    expect((await service.hype(hypeReq())).refused[0]).toMatchObject({ cause: "removed" });
  });

  test("the cadence: nothing until the mid moves 0.5% from the last posted answer, or an hour passes", async () => {
    const reads = new Reads();
    reads.land({ answer: 6_286_350_000n, observedAt: AT_S - 600, ref: BigInt((AT_S - 600) * 1000) });
    // a 0.49% move: not due
    const flat = await signer({ reads, samples: [hypeSampleOf("63.17", AT_MS)!] }).service.hype(hypeReq());
    expect(flat.refused[0]).toMatchObject({ cause: "wait" });
    expect(flat.refused[0]!.why).toContain("moved 48 bps");
    // a 0.5% move (62.8635 × 1.005 = 63.17781…): due
    expect((await signer({ reads, samples: [hypeSampleOf("63.1777", AT_MS)!] }).service.hype(hypeReq())).refused[0]!.why).toContain("moved 49 bps");
    expect((await signer({ reads, samples: [hypeSampleOf("63.1779", AT_MS)!] }).service.hype(hypeReq())).round).not.toBeNull();
    // the same mid an hour after the last observation: due
    const late = new Reads();
    late.land({ answer: 6_286_350_000n, observedAt: AT_S - 3_600, ref: BigInt((AT_S - 3_600) * 1000) });
    expect((await signer({ reads: late }).service.hype(hypeReq())).round).toMatchObject({ answer: "6286350000" });
  });

  test("CoinGecko more than 2% away refuses; CoinGecko silent signs on Hyperliquid alone", async () => {
    const off = await signer({ usd: "64.2" }).service.hype(hypeReq());
    expect(off.refused[0]).toMatchObject({ cause: "rule", ref: String(AT_MS) });
    expect(off.refused[0]!.why).toContain("more than 2% from CoinGecko's 64.2");
    const silent = signer({ usd: null });
    expect((await silent.service.hype(hypeReq())).round).not.toBeNull();
    expect(silent.audit.get(HYPE_FEED, String(AT_MS))!.inputs).toEndWith(":coingecko=none");
  });

  test("the newest sample that can post: after the feed's newest round, not ahead of Elysium's clock, its window not run out", async () => {
    const samples = [hypeSampleOf("62", AT_MS - 50_000)!, hypeSampleOf("62.5", AT_MS - 5_000)!, hypeSampleOf("63", AT_MS + 4_000)!];
    // the 63 sample is ahead of Elysium's clock (AT_S + 2): the 62.5 one posts
    expect((await signer({ samples }).service.hype(hypeReq())).round).toMatchObject({ answer: "6250000000", observedAt: AT_S - 5 });
    // every sample too old to land within its 60 s window, and the newest stale: the source did not read
    const old = await signer({ samples: [hypeSampleOf("62", AT_MS - 55_000)!] }).service.hype(hypeReq());
    expect(old.refused[0]).toMatchObject({ cause: "rpc" });
    expect((await signer({ samples: [] }).service.hype(hypeReq())).refused[0]).toMatchObject({ cause: "rpc", why: "no HYPE mid sampled from Hyperliquid yet" });
  });

  test("the standby signs only once a round has been due for 15 s (the primary's turn first)", async () => {
    const reads = new Reads();
    reads.land({ answer: 6_000_000_000n, observedAt: AT_S - 600, ref: BigInt((AT_S - 600) * 1000) });
    // due since this sample alone: the standby waits
    const fresh = await signer({ reads, role: "standby", samples: [hypeSampleOf(MID, AT_MS)!] }).service.hype(hypeReq());
    expect(fresh.refused[0]).toMatchObject({ cause: "wait" });
    expect(fresh.refused[0]!.why).toContain(`the standby waits ${HYPE_STANDBY_S} s`);
    // due at a sample 15 s before: the standby signs
    const held = await signer({ reads, role: "standby", samples: [hypeSampleOf(MID, AT_MS - 15_000)!, hypeSampleOf(MID, AT_MS)!] }).service.hype(hypeReq());
    expect(held.round).toMatchObject({ observedAt: AT_S });
  });

  test("only the signer set's HYPE/USD feed, bound to the deployment's Registry, for a poster it signs for", async () => {
    expect((await signer().service.hype(hypeReq({ feed: "0x000000000000000000000000000000000000beef" }))).refused[0]!.why).toContain("is not the signer set's HYPE/USD feed");
    const stock = new Reads();
    stock.source = sourceOf("So11111111111111111111111111111111111111112");
    expect((await signer({ reads: stock }).service.hype(hypeReq())).refused[0]!.why).toBe("the feed's source is not the HYPE/USD feed's");
    const elsewhere = new Reads();
    elsewhere.bound = "0x0000000000000000000000000000000000000e92";
    expect((await signer({ reads: elsewhere }).service.hype(hypeReq())).refused[0]!.why).toContain("bound to the Registry 0x0000000000000000000000000000000000000e92");
    await expect(signer().service.hype(hypeReq({ poster: PEER }))).rejects.toThrow("is not a poster this signer signs for");
    // the stock path refuses the HYPE/USD feed
    const s = signer();
    expect((await s.service.stock({ kind: "stock", feed: HYPE_FEED, poster: POSTER })).refused[0]!.why).toContain("the HYPE/USD feed");
  });
});

/** A keeper loop around the relay's chores, sending through a fake signer that records each intent. */
function loop(chores: ReturnType<typeof relayChores>, now: () => number) {
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const alerts: AlertText[] = [];
  const a = new Alerts({ log: silentLogger, telegram: null, label: "mainnet" });
  for (const level of ["warn", "error", "info"] as const) (a as unknown as Record<string, (t: AlertText) => void>)[level] = (t: AlertText) => void alerts.push(t);
  const sent: TxIntent[] = [];
  const keeperSigner: Signer = { address: POSTER, send: async (tx) => (sent.push(tx), `0x${"11".repeat(32)}` as Hex) };
  const keeper = new KeeperLoop({ registry: new ChoreRegistry().register(...chores), rpc: {} as never, db, kv, log: silentLogger, alerts: a, dryRun: false, loopMs: 60_000, signer: keeperSigner, minLoopMs: 10, jitter: 0, now });
  cleanups.push(() => keeper.stop(), () => db.close());
  return { keeper, sent, alerts, kv };
}

const relayChain = (): RelayChain => ({
  work: async () => new Map(),
  feed: async (feed) => ({ feed, owner: SET, source: HYPE_USD.source, decimals: 8, latest: null }),
  round: async () => null,
  tipTime: async () => AT_S + 2,
});

/** The relay's view of the signer: one canned answer to /v1/hype. */
function hypeSigner(answer: () => Promise<SignResponse>): SignerApi & { asked: unknown[] } {
  const asked: unknown[] = [];
  const no = async () => Promise.reject(new Error("not asked in this test"));
  return { asked, stock: no, feed: no, pool: no, poolLog: no, ponsMark: no, hot: async () => {}, log: async () => [], sample: no, observed: no, health: no, hype: async (r) => (asked.push(r), answer()) } as SignerApi & { asked: unknown[] };
}

describe("the relay's HYPE/USD chore", () => {
  test("asks every 10 s and posts what the signer signs: to the feed, for the keeper, never a last chance on a fresh mid", async () => {
    const real = signer();
    const s = hypeSigner(() => real.service.hype(hypeReq()));
    let t = AT_MS + 2_000;
    const { keeper, sent } = loop(relayChores({ keeper: POSTER, role: "primary", signer: s, chain: relayChain, feedMarkets: async () => new Map(), hypeUsd: async () => HYPE_FEED, lastChanceTipWei: 1n }), () => t);
    await keeper.runLane(RELAY_LANE);
    expect(s.asked).toEqual([{ kind: "hype", feed: HYPE_FEED, poster: POSTER, dryRun: false }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: HYPE_FEED, gas: POST_GAS_LIMIT });
    expect(sent[0]!.tipWei).toBeUndefined();
    expect(decodeFunctionData({ abi: relayedFeedAbi, data: sent[0]!.data }).args.slice(0, 4)).toEqual([6_286_350_000n, AT_S, BigInt(AT_MS), 0]);
    // the next ask waits HYPE_ASK_MS
    await keeper.runLane(RELAY_LANE);
    expect(s.asked).toHaveLength(1);
    t += HYPE_ASK_MS;
    await keeper.runLane(RELAY_LANE);
    expect(s.asked).toHaveLength(2);
  });

  test("nothing due posts nothing and pages nothing; a refusal that does not come by itself pages after STALL_MS", async () => {
    const refusal = (cause: "wait" | "rule"): Promise<SignResponse> =>
      Promise.resolve({ signer: SIGNER, feed: HYPE_FEED, chainId: CHAIN, poster: POSTER, round: null, digest: null, signature: null, refused: [{ why: cause === "wait" ? "no HYPE/USD round is due" : "more than 2% from CoinGecko", cause }] });
    let t = AT_MS;
    let cause: "wait" | "rule" = "wait";
    const { keeper, sent, alerts } = loop(relayChores({ keeper: POSTER, role: "primary", signer: hypeSigner(() => refusal(cause)), chain: relayChain, feedMarkets: async () => new Map(), hypeUsd: async () => HYPE_FEED, lastChanceTipWei: 1n }), () => t);
    for (let i = 0; i < 40; i++, t += HYPE_ASK_MS) await keeper.runLane(RELAY_LANE);
    expect(sent).toEqual([]);
    expect(alerts).toEqual([]);
    cause = "rule";
    for (let i = 0; i <= STALL_MS / HYPE_ASK_MS + 1; i++, t += HYPE_ASK_MS) await keeper.runLane(RELAY_LANE);
    expect(alerts.map((a) => a.headline)).toEqual(["the signer has refused every round of a relayed feed for 5 minutes"]);
    expect(alerts[0]!.users).toContain("GET /api/price answers null");
  });

  test("no HYPE/USD feed deployed yet: nothing asked", async () => {
    const s = hypeSigner(async () => Promise.reject(new Error("never")));
    const { keeper } = loop(relayChores({ keeper: POSTER, role: "primary", signer: s, chain: relayChain, feedMarkets: async () => new Map(), hypeUsd: async () => null, lastChanceTipWei: 1n }), () => AT_MS);
    await keeper.runLane(RELAY_LANE);
    expect(s.asked).toEqual([]);
  });
});

describe("the watchdog's HYPE/USD check", () => {
  const base: PostedRound = { feed: HYPE_FEED, n: 1n, answer: 6_286_350_000n, observedAt: AT_S, ref: BigInt(AT_MS), flags: 0, poster: POSTER, block: 900, logIndex: 0, tx: `0x${"ab".repeat(32)}` };
  /** A stock token's feed, and a round on it from a poster neither box's signer signs for: a mismatch at first sight. */
  const STOCK_FEED = "0x000000000000000000000000000000000000b0b0" as Address;
  const STOCK_MARKET = "0x000000000000000000000000000000000000c0c0" as Address;
  const foreign: PostedRound = { feed: STOCK_FEED, n: 3n, answer: 10n ** 20n, observedAt: AT_S + 5, ref: 123n, flags: 0, poster: "0x00000000000000000000000000000000000000ee", block: 901, logIndex: 0, tx: `0x${"cd".repeat(32)}` };

  async function postTx(p: PostedRound) {
    const digest = postDigest({ feed: p.feed, chainId: CHAIN, answer: p.answer, observedAt: p.observedAt, ref: p.ref, flags: p.flags, poster: p.poster });
    const account = privateKeyToAccount(SIGNER_KEY);
    const sigs = packSignatures([{ signer: account.address, signature: await account.sign({ hash: digest }) }]);
    return { from: p.poster, input: encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [p.answer, p.observedAt, p.ref, p.flags, sigs] }) };
  }

  type CandleOption = "recorded" | null | "down" | ((atMs: number) => Promise<{ t: number; T: number; low: string; high: string } | null>);

  /** The watchdog over `rounds` (a HYPE/USD feed, and a stock feed when a round names it), its clock at `now`. */
  async function watcher(rounds: PostedRound | readonly PostedRound[], o: { candle?: CandleOption; now?: number } = {}) {
    const list: readonly PostedRound[] = Array.isArray(rounds) ? rounds : [rounds as PostedRound];
    const txs = new Map<string, { from: Address; input: Hex }>();
    for (const r of list) if (r.feed === HYPE_FEED) txs.set(r.tx, await postTx(r));
    const chain: WatchChain = {
      head: async () => 1_000,
      posted: async (_f, from, to) => list.filter((r) => r.block >= from && r.block <= to),
      tx: async (hash) => txs.get(hash) ?? null,
      feed: async (feed) => (feed === HYPE_FEED ? { feed, owner: SET, source: HYPE_USD.source, decimals: 8, latest: null } : { feed, owner: SET, source: `0x${"11".repeat(32)}`, decimals: 18, latest: null }),
      round: async () => null,
    };
    const sent: TxIntent[] = [];
    const sentinel = new Sentinel({
      sender: { address: "0x00000000000000000000000000000000000005e1", send: async (t) => (sent.push(t), `0x${"22".repeat(32)}` as Hex) },
      address: "0x00000000000000000000000000000000000005e1",
      signerSet: SET,
      dryRun: false,
      log: silentLogger,
      alerts: new Alerts({ log: silentLogger, telegram: null, label: "mainnet" }),
      reads: {
        call: async (to, data) => {
          if (to === SET && data.slice(0, 10) === encodeFunctionData({ abi: signerSetAbi, functionName: "registry" })) return `0x${REGISTRY.slice(2).padStart(64, "0")}` as Hex;
          return `0x${"0".repeat(63)}${to === SET ? "1" : "0"}` as Hex;
        },
      },
      tipWei: 1n,
    });
    const f = recordedFetch();
    let reads = 0;
    const read =
      typeof o.candle === "function"
        ? o.candle
        : o.candle === undefined || o.candle === "recorded"
          ? (atMs: number) => fetchCandleAt(f.fetch, atMs)
          : o.candle === "down"
            ? async () => Promise.reject(new Error("Hyperliquid's info API answered HTTP 502"))
            : async () => null;
    const candle = (atMs: number) => {
      reads++;
      return read(atMs);
    };
    let t = o.now ?? AT_MS + 30_000;
    const stocked = list.some((r) => r.feed === STOCK_FEED);
    const chores = watchdogChores({
      role: "primary",
      sentinel,
      signer: null,
      pause: "global",
      chain: () => chain,
      feeds: async () => new Map<Address, Address[]>([[HYPE_FEED, []], ...(stocked ? ([[STOCK_FEED, [STOCK_MARKET]]] as [Address, Address[]][]) : [])]),
      posters: [POSTER, PEER],
      chainId: CHAIN,
      fromBlock: 800,
      issuer: null,
      hype: { candle },
    });
    const l = loop(chores as never, () => t);
    const fn = (x: TxIntent) => decodeFunctionData({ abi: signerSetAbi, data: x.data }).functionName;
    return {
      run: async () => (await l.keeper.runLane("watchdog"))?.chores[0]?.note ?? "",
      sent,
      sentFns: () => sent.map(fn),
      kv: l.kv,
      alerts: l.alerts,
      advance: (ms: number) => (t += ms),
      reads: () => reads,
    };
  }

  test("a round inside its 1-minute candle (widened 1%) recomputes", async () => {
    const w = await watcher(base);
    expect(await w.run()).toBe("1 rounds recompute");
    expect(w.sent).toEqual([]);
    expect(w.reads()).toBe(1);
  });

  test("a round whose fetch can span a minute's end passes inside either minute's candle; mid-minute, one candle is read", async () => {
    const edge = 1_795_861_260_000; // a minute's start
    const minuteOf = async (atMs: number) => (atMs < edge ? { t: edge - 60_000, T: edge - 1, low: "60", high: "60.1" } : { t: edge, T: edge + 59_999, low: "62.851", high: "62.864" });
    // requested 2 s before the minute's end: its mid (62.8635) may be the next minute's, and lies inside that candle
    const spans = await watcher({ ...base, observedAt: Math.floor((edge - 2_000) / 1000), ref: BigInt(edge - 2_000) }, { candle: minuteOf, now: edge + 30_000 });
    expect(await spans.run()).toBe("1 rounds recompute");
    expect(spans.reads()).toBe(2);
    expect(spans.sent).toEqual([]);
    // the same answer requested mid-minute in the minute before: that minute's candle alone, which it misses
    const mid = await watcher({ ...base, observedAt: Math.floor((edge - 30_000) / 1000), ref: BigInt(edge - 30_000) }, { candle: minuteOf, now: edge + 30_000 });
    expect(await mid.run()).toContain("1 HYPE/USD round set aside to read again");
    expect(mid.reads()).toBe(1);
    // within the clock gate's 3 s after a minute's start, the minute before is read too
    const after = await watcher({ ...base, observedAt: Math.floor((edge + 2_000) / 1000), ref: BigInt(edge + 2_000) }, { candle: minuteOf, now: edge + 30_000 });
    expect(await after.run()).toBe("1 rounds recompute");
    expect(after.reads()).toBe(2);
  });

  test("outside its candle: set aside, read again a minute after the first miss, and the sentinel fires only if it still misses", async () => {
    // 63.5 is 1.01 × the high (62.864) and a little more
    const w = await watcher({ ...base, answer: 6_350_000_000n });
    expect(await w.run()).toContain("1 HYPE/USD round set aside to read again");
    expect(w.sent).toEqual([]);
    // the scan has gone on past it: the round waits in its own list, not at the cursor
    expect(w.kv.getJson("watchdog.cursor")).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
    expect(w.kv.getJson<{ key: string }[]>("watchdog.hype")?.map((a) => a.key)).toEqual([`${base.tx}:0`]);
    // the watchdog runs every 30 s: half a minute after the miss it still waits, a minute after it reads again and fires
    w.advance((HYPE_RECHECK_S * 1000) / 2);
    expect(await w.run()).toContain("1 HYPE/USD round set aside to read again");
    expect(w.sent).toEqual([]);
    w.advance((HYPE_RECHECK_S * 1000) / 2);
    expect(await w.run()).toContain("FIRED");
    expect(w.sentFns()).toEqual(["removeSigner", "pause"]);
    expect(w.alerts.map((a) => a.what).join("\n")).toContain("outside Hyperliquid's 1-minute candle");
    expect(w.kv.getJson("watchdog.hype")).toEqual([]);
  });

  test("a miss that reads inside its candle a minute later recomputes and never fires", async () => {
    let looks = 0;
    const w = await watcher(base, { candle: async (atMs) => (looks++ === 0 ? { t: atMs - 1, T: atMs + 1, low: "60", high: "60.1" } : fetchCandleAt(recordedFetch().fetch, atMs)) });
    expect(await w.run()).toContain("set aside to read again");
    w.advance(HYPE_RECHECK_S * 1000);
    expect(await w.run()).toBe("1 rounds recompute; no new block");
    expect(w.sent).toEqual([]);
    expect(w.kv.getJson("watchdog.hype")).toEqual([]);
  });

  test("flags, a ref that is not its time in ms: a mismatch at once; a candle that does not read is set aside and read again, never fired on", async () => {
    expect(await (await watcher({ ...base, flags: 2 })).run()).toContain("FIRED");
    expect(await (await watcher({ ...base, ref: BigInt(AT_MS + 1_000) })).run()).toContain("FIRED");
    const none = await watcher(base, { candle: null });
    expect(await none.run()).toContain("1 HYPE/USD round set aside to read again");
    expect(none.sent).toEqual([]);
    const down = await watcher(base, { candle: "down" });
    await down.run();
    expect(down.sent).toEqual([]);
    expect(down.kv.getJson<{ why: string }[]>("watchdog.hype")?.[0]?.why).toContain("HTTP 502");
    expect(down.kv.getJson("watchdog.retry")).toBeUndefined();
  });

  test("a round outside its candle holds no other feed: a later stock round that does not recompute fires at once", async () => {
    const w = await watcher([{ ...base, answer: 6_350_000_000n }, foreign]);
    const first = await w.run();
    expect(first).toContain("1 HYPE/USD round set aside to read again");
    expect(first).toContain("FIRED on");
    // the foreign poster's round names no signer it could recover (no post of its own), so the global pause alone
    expect(w.sentFns()).toEqual(["pause"]);
    expect(w.kv.getJson("watchdog.cursor")).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
    // the HYPE/USD round's own recheck, a minute after its miss, still fires on it
    w.advance(HYPE_RECHECK_S * 1000);
    expect(await w.run()).toContain("FIRED");
    expect(w.sentFns()).toEqual(["pause", "removeSigner", "pause"]);
  });

  test("a candle that never reads holds no other feed, and is paged and passed after 5 minutes", async () => {
    const w = await watcher([base, foreign], { candle: null });
    expect(await w.run()).toContain("FIRED on");
    expect(w.sentFns()).toEqual(["pause"]);
    for (let i = 0; i < 9; i++) {
      w.advance(30_000);
      expect(await w.run()).toContain("1 HYPE/USD round set aside to read again");
    }
    w.advance(30_000);
    expect(await w.run()).toContain(`passed after ${RETRY_PAGE_MS / 60_000} min unreadable`);
    expect(w.alerts.map((a) => a.headline)).toContain(`the watchdog could not recompute a posted round for ${RETRY_PAGE_MS / 60_000} minutes`);
    expect(w.kv.getJson("watchdog.hype")).toEqual([]);
    expect(w.sentFns()).toEqual(["pause"]);
  });

  test("a round older than Hyperliquid's candle history is unchecked at once, never read again, and holds nothing", async () => {
    // 4 days old: candleSnapshot answers an empty list past its 5,000 newest 1-minute candles (about 3.5 days)
    const old = AT_MS - 4 * 86_400_000;
    const w = await watcher([{ ...base, observedAt: Math.floor(old / 1000), ref: BigInt(old) }, foreign], { candle: async () => null });
    const note = await w.run();
    expect(note).toContain("1 unchecked");
    expect(note).toContain("FIRED on");
    expect(note).not.toContain("set aside");
    expect(w.reads()).toBe(0);
    expect(w.sentFns()).toEqual(["pause"]);
    expect(w.alerts.find((a) => a.headline === "a posted round could not be checked")?.what).toContain("newest 1-minute candles (about 3.5 days)");
    expect(w.kv.getJson("watchdog.hype")).toEqual([]);
    // a minute inside the history less HYPE_CANDLE_EDGE_MS, its candle is still read
    const young = AT_MS + 30_000 - (CANDLE_HISTORY_MS - HYPE_CANDLE_EDGE_MS) + 60_000;
    const w2 = await watcher({ ...base, observedAt: Math.floor(young / 1000), ref: BigInt(young) }, { candle: async () => null });
    expect(await w2.run()).toContain("set aside to read again");
    expect(w2.reads()).toBe(1);
  });

  test("with HYPE_ASIDE_MAX rounds set aside, the next HYPE/USD round to read again holds the scan until one settles", async () => {
    const many = Array.from({ length: HYPE_ASIDE_MAX + 1 }, (_, i): PostedRound => ({ ...base, n: BigInt(i + 1), block: 900 + i, tx: `0x${(i + 1).toString(16).padStart(64, "0")}` as Hex }));
    const w = await watcher(many, { candle: null });
    const note = await w.run();
    expect(note).toContain(`${HYPE_ASIDE_MAX} HYPE/USD rounds set aside to read again`);
    expect(note).toContain(`the scan waits at a HYPE/USD round for room among the ${HYPE_ASIDE_MAX} set aside`);
    expect(w.kv.getJson("watchdog.cursor")).toEqual({ block: 900 + HYPE_ASIDE_MAX, logIndex: -1 });
    // five minutes on, those set aside pass (paged), and the last round finds room
    w.advance(RETRY_PAGE_MS);
    const later = await w.run();
    expect(later).toContain("passed after");
    expect(later).toContain("1 HYPE/USD round set aside to read again");
    expect(w.kv.getJson("watchdog.cursor")).toEqual({ block: 980, logIndex: Number.MAX_SAFE_INTEGER });
  });
});
