// Elysium's automatic stock listings (src/listings/*): the Solana line's listing floor (floorOf against Jupiter, FLOOR,
// WATCH_FAILS) on the listing pipeline: the daily diff prepares each qualifying token's relayed feed (deployed by the
// SignerSet, given a first round by the price signer) and checks it by feed identity before one Safe batch schedules
// its setFeed; the execute chore rechecks and runs it, then lists the market; the stock watch pauses a market whose
// token fails its floor three checks in a row and writes its delisting. Neither reads an Ondo token's floor while its
// stock's market rests by the SDK's calendar. Everything runs on a fake chain and a fake signer; nothing calls out.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chainlinkEntry, entryOfAccount, FEED_CLASS, sourceOfAccount, stockEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";
import { closure, feedId, marketFactoryAbi, registryAbi, relayedFeedAbi, signerSetAbi, timelockAbi } from "@sagitta/sdk";
import { decodeFunctionData, encodeFunctionResult, getAddress, keccak256, pad, type Address, type Hex } from "viem";
import { Alerts } from "../src/alerts/alerts";
import { BOX_MIGRATIONS, Kv } from "../src/db/schema";
import { migrate, openDatabase } from "../src/db/sqlite";
import type { ChoreContext, TxIntent } from "../src/keeper/loop";
import type { Fired, Sentinel } from "../src/keeper/sentinel";
import { delistOp, feedSalt, firstOpenBump, OP_SALT_MAX_BUMP, operationId, opSalt, RELIST_TAG, relistOp, setFeedOp, stemBytes } from "../src/listings/batch";
import { liveListingChain, readRelayedFeed, type FeedFacts, type ListingChain, type RegistryFeed } from "../src/listings/chain";
import {
  batchAlert,
  DEFAULT_LISTINGS_POLICY,
  delistingCommands,
  FLOOR,
  FLOOR_TRIES,
  floorOf,
  KV_DRY_WATCH,
  KV_WATCH,
  listerSalt,
  listingChores,
  LISTINGS_LANE,
  loadState,
  pullTargetOf,
  stockWatchChore,
  WATCH_FAILS,
  type FloorCheck,
  type LaunchFeed,
  type ListingRecord,
  type ListingsPolicy,
  type PullTarget,
} from "../src/listings/chores";
import { createLogger } from "../src/log";
import { RpcError, UpstreamsFailed } from "../src/rpc/errors";
import { elysiumTestnet } from "../src/rpc/viem";
import type { BoundRpc } from "../src/rpc/logs";
import type { SignerApi } from "../src/signer/client";
import type { SignResponse } from "../src/signer/protocol";
import { captureLog, tempDir } from "./fakes";

const SET = getAddress("0x00000000000000000000000000000000005e7005");
const KEEPER = getAddress("0x000000000000000000000000000000000000cee9");
const D = {
  chainId: 99_801,
  weth: getAddress("0x00000000000000000000000000000000000000e1"),
  core: {
    timelock: getAddress("0x00000000000000000000000000000000000000a1"),
    burnVault: getAddress("0x00000000000000000000000000000000000000a4"),
    registry: getAddress("0x00000000000000000000000000000000000000a3"),
    marketImpl: getAddress("0x00000000000000000000000000000000000000a5"),
    factory: getAddress("0x00000000000000000000000000000000000000a6"),
    sideImpl: getAddress("0x00000000000000000000000000000000000000a7"),
  },
};
const token = (symbol: string) => SOL_STOCK_TOKENS.find((t) => t.symbol === symbol)!;
const TSLAX = token("TSLAx");
const AAPLX = token("AAPLx");
const NVDAX = token("NVDAx");
const AMZNX = token("AMZNx");
const MSFTX = token("MSFTx");
const AAPLON = token("AAPLon");
const TOKENS = [TSLAX, AAPLX, NVDAX, AMZNX, MSFTX, AAPLON];
/** A feed's address as the SignerSet would put it: any fixed function of its entry does for the fake chain. */
const feedOf = (e: Pick<RelayedEntry, "source">): Address => getAddress(`0x${keccak256(e.source).slice(26)}`);
const NOW_S = 1_800_000_000;
const pass: FloorCheck = { fresh: true, liquid: true, blockId: 470_000_000n, liquidity: 250_000 };
const stale: FloorCheck = { fresh: false, liquid: true, blockId: 469_000_000n, liquidity: 250_000 };

class FakeChain implements ListingChain {
  time = NOW_S;
  ops = new Map<Hex, bigint>();
  registry = new Map<Hex, RegistryFeed>();
  nonces = new Map<Hex, bigint>();
  feeds = new Map<string, FeedFacts>();
  listed: { market: Address; kind: number; feed: Address; status: number }[] = [];
  /** Markets the box's scan of the Registry has not read yet (the listings' feedMarkets leaves them out). */
  unscanned = new Set<string>();
  /** The box's scan of the Registry: the Feed markets on `feed` it has read. */
  scanned(feed: Address): Address[] {
    return this.listed.filter((m) => m.kind === 1 && m.feed.toLowerCase() === feed.toLowerCase() && !this.unscanned.has(m.market.toLowerCase())).map((m) => m.market);
  }
  simulateFails: ((to: Address, data: Hex) => boolean)[] = [];
  async head() {
    return { block: 5_000, time: this.time };
  }
  async registryFeeds(ids: readonly Hex[]) {
    return new Map(ids.map((id) => [id, this.registry.get(id) ?? { proxy: "0x0000000000000000000000000000000000000000" as Address, listable: false, symbol: "0x" as Hex, feedClass: 0 }]));
  }
  async minDelay() {
    return 259_200n;
  }
  async opTimestamps(ids: readonly Hex[]) {
    return new Map(ids.map((id) => [id, this.ops.get(id) ?? 0n]));
  }
  async listingNonce(id: Hex) {
    return this.nonces.get(id) ?? 0n;
  }
  async seedWei() {
    return 2_000_000_000n;
  }
  async predict(entries: readonly RelayedEntry[]) {
    return entries.map(feedOf);
  }
  async feed(f: Address): Promise<FeedFacts> {
    return this.feeds.get(f.toLowerCase()) ?? { code: false, owner: null, source: null, decimals: null, description: null, predicted: null, latest: null };
  }
  async markets(list: readonly Address[]) {
    return this.listed.filter((m) => list.includes(m.market));
  }
  async simulate(_from: Address, to: Address, data: Hex) {
    return this.simulateFails.some((f) => f(to, data)) ? { ok: false as const, error: "BadFeed" } : { ok: true as const };
  }
  async estimateGas() {
    return 100_000n;
  }
  /** The SignerSet's feed for `e`, with a round observed `age` seconds ago (none when null). */
  deploy(e: RelayedEntry, age: number | null = 5, o: Partial<FeedFacts> = {}): Address {
    const f = feedOf(e);
    this.feeds.set(f.toLowerCase(), {
      code: true,
      owner: SET,
      source: e.source,
      decimals: e.decimals,
      description: e.description,
      predicted: f,
      latest: age === null ? null : { round: 1n, answer: 412n * 10n ** 18n, observedAt: this.time - age },
      ...o,
    });
    return f;
  }
}

/** A price signer that signs a listing round of every feed it is asked about. */
function fakeSigner(chain: FakeChain): SignerApi & { asked: string[] } {
  const asked: string[] = [];
  const answer = (feed: string, poster: string): SignResponse => ({
    signer: getAddress("0x0000000000000000000000000000000000005196"),
    feed,
    chainId: 99_801,
    poster,
    round: { answer: "412500000000000000000", observedAt: chain.time - 3, ref: "470000123", flags: 0 },
    digest: `0x${"ab".repeat(32)}`,
    signature: `0x${"11".repeat(65)}`,
    refused: [],
  });
  return {
    asked,
    async stock(req) {
      asked.push(`${req.kind}:${req.feed}:${req.listing ? "listing" : ""}`);
      return answer(req.feed, req.poster);
    },
    async feed(req) {
      asked.push(`${req.kind}:${req.feed}`);
      return answer(req.feed, req.poster);
    },
    async hype(req) {
      asked.push(`${req.kind}:${req.feed}`);
      return answer(req.feed, req.poster);
    },
    async pool(req) {
      asked.push(`${req.kind}:${req.feed}`);
      return answer(req.feed, req.poster);
    },
    poolLog: async () => [],
    ponsMark: async () => null,
    async hot() {},
    async log() {
      return [];
    },
    async sample() {
      return { sample: null, before: null, after: null };
    },
    async observed() {
      return { round: null };
    },
    async health() {
      return { ok: true, signer: "0x", role: "primary", chainId: 99_801, tips: null, sampled: 0, hot: 0, feeds: 0 };
    },
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function harness(o: { dry?: boolean; policy?: Partial<ListingsPolicy>; floor?: Map<string, FloorCheck>; launch?: readonly LaunchFeed[] } = {}) {
  const chain = new FakeChain();
  const signer = fakeSigner(chain);
  const db = openDatabase(":memory:");
  migrate(db, "box", BOX_MIGRATIONS);
  const kv = new Kv(db);
  const tmp = tempDir();
  cleanups.push(() => db.close(), tmp.cleanup);
  const cap = captureLog();
  const log = createLogger({ sink: cap.sink, journald: false, level: "debug" });
  const alerts = new Alerts({ log, telegram: null, label: "testnet", dedupeMs: 0 });
  const sent: TxIntent[] = [];
  const pings: string[] = [];
  let now = NOW_S * 1000;
  const floor = o.floor ?? new Map<string, FloorCheck>([[TSLAX.mint, pass], [AAPLX.mint, pass], [NVDAX.mint, pass], [MSFTX.mint, pass], [AMZNX.mint, stale]]);
  /** Set `down` to make every floor read throw it (Jupiter refusing). */
  const jupiter = { down: null as string | null };
  const chores = listingChores({
    deployment: D,
    signerSet: SET,
    chainId: 99_801,
    keeper: KEEPER,
    dataDir: tmp.dir,
    chain: () => chain,
    floor: async (mints) => {
      if (jupiter.down) throw new Error(jupiter.down);
      return new Map(mints.map((m) => [m, floor.get(m) ?? { fresh: false, liquid: false, blockId: null, liquidity: 0 }]));
    },
    signer,
    tokens: () => TOKENS,
    healthchecks: { ping: async (name: string) => (pings.push(name), true) },
    policy: { ...DEFAULT_LISTINGS_POLICY, dryRun: o.dry ?? false, ...o.policy },
    ...(o.launch ? { launchFeeds: () => o.launch! } : {}),
    feedMarkets: (_ctx, feed) => chain.scanned(feed),
  });
  /** The chain the sends act on: a feed's deployment, a round, a timelock execute, a listing. */
  const apply = (t: TxIntent) => {
    if (t.to === SET) {
      const { args } = decodeFunctionData({ abi: signerSetAbi, data: t.data }) as { args: readonly [Hex, number, string] };
      chain.deploy(stockEntry(SOL_STOCK_TOKENS.find((x) => sourceOfAccount(x.mint) === args[0])!), null);
    } else if (t.to === D.core.timelock) {
      const { args } = decodeFunctionData({ abi: timelockAbi, data: t.data }) as { args: readonly [Address, bigint, Hex, Hex, Hex] };
      chain.ops.set(operationId(args[0], args[2], args[4]), 1n);
      const call = decodeFunctionData({ abi: registryAbi, data: args[2] });
      const [id, f] = call.args as readonly [Hex, { proxy: Address; listable: boolean; feedClass: number; symbol: Hex }];
      chain.registry.set(id, { proxy: f.proxy, listable: f.listable, symbol: f.symbol, feedClass: f.feedClass });
    } else if (t.to === D.core.factory) {
      const { args } = decodeFunctionData({ abi: marketFactoryAbi, data: t.data }) as { args: readonly [Hex, Hex, Hex] };
      const nonce = chain.nonces.get(args[0]) ?? 0n;
      chain.nonces.set(args[0], nonce + 1n);
      // the new market, Active, on the feed the Registry lists under that id (the Registry's scan reads it)
      const market = getAddress(`0x${keccak256(`${args[0]}${nonce.toString(16).padStart(64, "0")}`).slice(26)}`);
      const listedFeed = [...chain.registry].find(([id]) => id.toLowerCase() === args[0].toLowerCase())?.[1].proxy;
      if (!listedFeed) throw new Error(`createFeedMarket on ${args[0]}, which the Registry does not list`);
      chain.listed.push({ market, kind: 1, feed: listedFeed, status: 0 });
    } else {
      const f = chain.feeds.get(t.to.toLowerCase());
      if (!f) throw new Error(`a send to ${t.to}, which is no feed`);
      const { args } = decodeFunctionData({ abi: relayedFeedAbi, data: t.data }) as { args: readonly [bigint, number, bigint, number, Hex] };
      chain.feeds.set(t.to.toLowerCase(), { ...f, latest: { round: (f.latest?.round ?? 0n) + 1n, answer: args[0], observedAt: args[1] } });
    }
  };
  const ctx = (name: string, signal: AbortSignal = new AbortController().signal): ChoreContext => ({
    chore: name,
    lane: name,
    dryRun: o.dry ?? false,
    rpc: null as never,
    bulkRpc: null as never,
    db,
    kv,
    log,
    alerts,
    signal,
    roundGasCap: undefined,
    now: () => now,
    async send(t) {
      sent.push(t);
      if (o.dry) return { status: "dry-run" };
      apply(t);
      return { status: "sent", hash: `0x${"22".repeat(32)}` };
    },
    async submit(t) {
      const s = await this.send(t);
      return { first: s, done: Promise.resolve(s) };
    },
  });
  const run = (name: string, signal?: AbortSignal) => chores.find((c) => c.name === name)!.run(ctx(name, signal));
  const alertLines = () => cap.lines.filter((l) => l.includes("alert:"));
  const logLines = () => cap.lines;
  return { chain, signer, kv, chores, run, sent, pings, alertLines, logLines, jupiter, tmp, ctx, advance: (ms: number) => ((now += ms), (chain.time = Math.floor(now / 1000))) };
}

describe("the listing floor (floorOf)", () => {
  test("fresh within 1,500 slots of the tip and at least $10,000 of liquidity, 50 mints a call, with the key", async () => {
    const mints = SOL_STOCK_TOKENS.slice(0, 51).map((t) => t.mint);
    const calls: { url: string; key: string | null }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({ url, key: (init.headers as Record<string, string>)["x-api-key"] ?? null });
      const ids = new URL(url).searchParams.get("ids")!.split(",");
      const body = Object.fromEntries(
        ids.map((m, i) => [m, i === 0 ? { usdPrice: 1, blockId: 1_000_000 - 1_500, liquidity: 10_000 } : i === 1 ? { usdPrice: 1, blockId: 1_000_000 - 1_501, liquidity: 1e6 } : i === 2 ? { usdPrice: 1, blockId: 1_000_000, liquidity: 9_999.5 } : { usdPrice: 1, blockId: 999_999, liquidity: 2e4 }]),
      );
      delete (body as Record<string, unknown>)[ids[3]!];
      return new Response(JSON.stringify(body));
    };
    const f = await floorOf({ fetch, jupiterKey: "k", gapMs: 0 }, mints, 1_000_000n);
    expect(calls.map((c) => [new URL(c.url).searchParams.get("ids")!.split(",").length, c.key])).toEqual([
      [50, "k"],
      [1, "k"],
    ]);
    expect(f.get(mints[0]!)).toEqual({ fresh: true, liquid: true, blockId: 998_500n, liquidity: 10_000 });
    expect(f.get(mints[1]!)).toMatchObject({ fresh: false, liquid: true });
    expect(f.get(mints[2]!)).toMatchObject({ fresh: true, liquid: false });
    expect(f.get(mints[3]!)).toEqual({ fresh: false, liquid: false, blockId: null, liquidity: 0 });
    expect(FLOOR).toEqual({ maxAgeSlots: 1_500n, minLiquidityUsd: 10_000 });
    expect(WATCH_FAILS).toBe(3);
    await expect(floorOf({ fetch: async () => new Response("no", { status: 500 }), jupiterKey: null, gapMs: 0 }, mints.slice(0, 1), 1n)).rejects.toThrow(/HTTP 500/);
  });

  test("a 429 is asked again, FLOOR_TRIES calls at most; any other refusal is not", async () => {
    const mint = SOL_STOCK_TOKENS[0]!.mint;
    let calls = 0;
    const limited = (n: number) => async () => (++calls <= n ? new Response("slow down", { status: 429 }) : new Response(JSON.stringify({ [mint]: { usdPrice: 1, blockId: 1_000_000, liquidity: 2e4 } })));
    expect((await floorOf({ fetch: limited(2), jupiterKey: null, gapMs: 0, retryMs: 1 }, [mint], 1_000_000n)).get(mint)).toMatchObject({ fresh: true, liquid: true });
    expect(calls).toBe(FLOOR_TRIES);
    calls = 0;
    await expect(floorOf({ fetch: limited(FLOOR_TRIES), jupiterKey: null, gapMs: 0, retryMs: 1 }, [mint], 1_000_000n)).rejects.toThrow(/HTTP 429/);
    expect(calls).toBe(FLOOR_TRIES);
    calls = 0;
    await expect(floorOf({ fetch: async () => (calls++, new Response("no", { status: 503 })), jupiterKey: null, gapMs: 0, retryMs: 1 }, [mint], 1n)).rejects.toThrow(/HTTP 503/);
    expect(calls).toBe(1);
  });
});

describe("the batch's operations", () => {
  test("a setFeed under its feed's salt; a delisting under a salt of its own, never the listing's id", () => {
    const e = stockEntry(TSLAX);
    const f = feedOf(e);
    const id = feedId(f) as Hex;
    const on = setFeedOp(D.core.registry, { feedId: id, stem: e.stem, symbol: e.symbol, proxy: f }, 1);
    const off = delistOp(D.core.registry, { feedId: id, stem: e.stem, symbol: e.symbol, proxy: f }, 1);
    expect(on.salt).toBe(feedSalt(id));
    expect(off.salt).not.toBe(on.salt);
    expect(off.id).not.toBe(on.id);
    expect(decodeFunctionData({ abi: registryAbi, data: off.data }).args).toEqual([id, { proxy: f, feedClass: 1, listable: false, symbol: stemBytes("TSLA") }]);
  });

  test("a relisting: the listing's call again, under a content salt of its own; each at the first bump the timelock has not done", async () => {
    const e = stockEntry(TSLAX);
    const f = feedOf(e);
    const ref = { feedId: feedId(f) as Hex, stem: e.stem, symbol: e.symbol, proxy: f };
    const on = setFeedOp(D.core.registry, ref, 1);
    const again = relistOp(D.core.registry, ref, 1);
    expect(again.data).toBe(on.data);
    expect(again.salt).toBe(opSalt(RELIST_TAG, [on.data], 0));
    expect(again.id).not.toBe(on.id);
    expect(again.label).toBe("setFeed TSLA (TSLAx) listable again");
    // bump 0 done (delisted, relisted, delisted): the next relisting takes bump 1; a pending one is not skipped
    const done = new Map<Hex, bigint>([[relistOp(D.core.registry, ref, 1, 0).id, 1n], [relistOp(D.core.registry, ref, 1, 2).id, 1n]]);
    const ts = async (ids: readonly Hex[]) => new Map(ids.map((id) => [id, done.get(id) ?? 0n]));
    expect((await firstOpenBump((b) => relistOp(D.core.registry, ref, 1, b), ts)).id).toBe(relistOp(D.core.registry, ref, 1, 1).id);
    done.set(relistOp(D.core.registry, ref, 1, 1).id, 1n);
    expect((await firstOpenBump((b) => relistOp(D.core.registry, ref, 1, b), ts)).id).toBe(relistOp(D.core.registry, ref, 1, 3).id);
    // every bump done: refused, never a salt safe.ts would not accept
    await expect(firstOpenBump((b) => delistOp(D.core.registry, ref, 1, b), async (ids) => new Map(ids.map((id) => [id, 1n])))).rejects.toThrow(`every salt bump from 0 to ${OP_SALT_MAX_BUMP}`);
  });
});

describe("the daily diff (listings-watch)", () => {
  test("each qualifying token's feed is prepared and checked; those that pass go into one batch, the rest are held", async () => {
    const h = harness();
    const tsla = h.chain.deploy(stockEntry(TSLAX));
    // NVDAx: a feed at its address that the signer set does not own (its owner() is another account)
    h.chain.deploy(stockEntry(NVDAX), 5, { owner: getAddress("0x00000000000000000000000000000000000000bb") });
    // MSFTx: already listable
    const msft = feedOf(stockEntry(MSFTX));
    h.chain.registry.set(feedId(msft) as Hex, { proxy: msft, listable: true, symbol: stemBytes("MSFT"), feedClass: 1 });
    await h.run("listings-watch");
    // AAPLx had no feed: the keeper deployed it through the SignerSet, then posted the signer's listing round on it
    const aapl = feedOf(stockEntry(AAPLX));
    expect(h.sent.map((t) => [t.to, decodeFunctionData({ abi: [...signerSetAbi, ...relayedFeedAbi], data: t.data }).functionName])).toEqual([
      [SET, "deployFeed"],
      [aapl, "post"],
    ]);
    expect(decodeFunctionData({ abi: signerSetAbi, data: h.sent[0]!.data }).args).toEqual([sourceOfAccount(AAPLX.mint)!, 18, "AAPLx / USD"]);
    expect(h.signer.asked).toEqual([`stock:${aapl}:listing`]);
    const state = loadState({ kv: h.kv }, false);
    expect(state.listings.map((l) => [l.symbol, l.stem, l.proxy, l.state, l.ops.map((x) => x.kind)])).toEqual([
      ["TSLAx", "TSLA", tsla, "awaiting-signature", ["setFeed"]],
      ["AAPLx", "AAPL", aapl, "awaiting-signature", ["setFeed"]],
    ]);
    const file = state.listings[0]!.batch;
    expect(file.startsWith(`${h.tmp.dir}/listings/`)).toBe(true);
    const doc = JSON.parse(readFileSync(file, "utf8")) as { chainId: string; transactions: { to: string; data: Hex }[] };
    expect(doc.chainId).toBe("99801");
    const scheduled = doc.transactions.map((t) => decodeFunctionData({ abi: timelockAbi, data: t.data }).args as readonly [Address, bigint, Hex, Hex, Hex, bigint]);
    expect(scheduled.map((a) => decodeFunctionData({ abi: registryAbi, data: a[2] }).args)).toEqual([
      [feedId(tsla), { proxy: tsla, feedClass: 1, listable: true, symbol: stemBytes("TSLA") }],
      [feedId(aapl), { proxy: aapl, feedClass: 1, listable: true, symbol: stemBytes("AAPL") }],
    ]);
    expect(scheduled.every((a) => a[5] === 259_200n)).toBe(true);
    const lines = h.alertLines();
    const batch = lines.find((l) => l.includes("Automatic listing"))!;
    expect(batch).toContain("safe.ts batch --chain 99801");
    expect(batch).toContain(`sha256 ${createHash("sha256").update(readFileSync(file, "utf8")).digest("hex")}`);
    // NVDAx held, saying why; AMZNx (stale) and MSFTx (listed) never candidates
    const held = lines.filter((l) => l.includes("is not listed automatically"));
    expect(held).toHaveLength(1);
    expect(held[0]).toContain("NVDAx");
    expect(held[0]).toMatch(/owner\(\) is 0x00000000000000000000000000000000000000bb, not the deployment's signer set/);
    expect(h.pings).toEqual(["listings"]);
    // within the poll interval nothing happens; after it, nothing new is proposed and nothing told twice
    const before = h.alertLines().length;
    expect((await h.run("listings-watch"))?.note).toBe("the stock list was checked recently");
    h.advance(DEFAULT_LISTINGS_POLICY.pollMs);
    await h.run("listings-watch");
    expect(loadState({ kv: h.kv }, false).listings).toHaveLength(2);
    expect(h.alertLines().length).toBe(before);
  });

  test("a feed whose setFeed would revert from the timelock, or a round the signer will not give yet, is held", async () => {
    const h = harness({ policy: { pollMaxMs: 0 } });
    h.chain.deploy(stockEntry(TSLAX));
    h.chain.simulateFails.push((to, data) => to === D.core.registry && data.startsWith("0xf8e9502e"));
    // AAPLx's feed exists with no round, and the signer refuses for now
    h.chain.deploy(stockEntry(AAPLX), null);
    h.signer.stock = async (req) => ({ signer: "0x", feed: req.feed, chainId: 99_801, poster: req.poster, round: null, digest: null, signature: null, refused: [{ why: "no sample of the token yet", cause: "window" }] });
    await h.run("listings-watch");
    expect(loadState({ kv: h.kv }, false).listings).toEqual([]);
    const held = h.alertLines().filter((l) => l.includes("is not listed automatically"));
    expect(held.find((l) => l.includes("TSLAx"))).toMatch(/Registry.setFeed reverts from the timelock/);
    expect(held.find((l) => l.includes("AAPLx"))).toMatch(/not ready: the price signer gave no listing round: no sample of the token yet/);
  });

  test("a poll not ready yet resumes on the next run, within its time limit", async () => {
    const h = harness({ policy: { pollMaxMs: 3_600_000 } });
    h.chain.deploy(stockEntry(AAPLX), null);
    const real = h.signer.stock;
    h.signer.stock = async (req) => ({ signer: "0x", feed: req.feed, chainId: 99_801, poster: req.poster, round: null, digest: null, signature: null, refused: [{ why: "no sample yet", cause: "window" }] });
    const first = await h.run("listings-watch");
    expect(first?.nextInMs).toBe(30_000);
    expect(loadState({ kv: h.kv }, false).poll?.candidates.length).toBe(4);
    expect(loadState({ kv: h.kv }, false).listings).toEqual([]);
    h.signer.stock = real;
    h.advance(30_000);
    await h.run("listings-watch");
    const state = loadState({ kv: h.kv }, false);
    expect(state.poll).toBeUndefined();
    expect(state.listings.map((l) => l.symbol).sort()).toEqual(["AAPLx", "MSFTx", "NVDAx", "TSLAx"]);
  });

  test("a dry run sends nothing: a token with no feed is held, and the batch goes to dry-run/ with nothing to sign", async () => {
    const h = harness({ dry: true });
    h.chain.deploy(stockEntry(TSLAX));
    await h.run("listings-watch");
    const state = loadState({ kv: h.kv }, true);
    expect(state.listings.map((l) => l.symbol).sort()).toEqual(["TSLAx"].sort());
    expect(state.listings[0]!.batch).toContain("/listings/dry-run/");
    const lines = h.alertLines();
    expect(lines.find((l) => l.includes("dry-run listing batch"))).toContain("Do not sign it");
    expect(lines.find((l) => l.includes("AAPLx"))).toMatch(/not ready in a dry run: a live box would deploy its relayed feed/);
    expect(loadState({ kv: h.kv }, false).listings).toEqual([]);
  });

  test("LISTINGS_DRY_RUN sends nothing on a live keeper either: no feed deployed, no round posted, the signer asked not to sign", async () => {
    const h = harness({ policy: { dryRun: true } });
    h.chain.deploy(stockEntry(TSLAX));
    // NVDAx's feed exists with no round yet; AAPLx and MSFTx have no feed
    h.chain.deploy(stockEntry(NVDAX), null);
    const asked: (boolean | undefined)[] = [];
    const real = h.signer.stock;
    h.signer.stock = async (req, signal) => (asked.push(req.dryRun), real(req, signal));
    await h.run("listings-watch");
    expect(h.sent).toEqual([]);
    expect(asked).toEqual([true]);
    const state = loadState({ kv: h.kv }, true);
    expect(state.listings.map((l) => l.symbol)).toEqual(["TSLAx"]);
    expect(state.listings[0]!.batch).toContain("/listings/dry-run/");
    const held = h.alertLines().filter((l) => l.includes("is not listed automatically"));
    for (const s of ["AAPLx", "MSFTx"]) expect(held.find((l) => l.includes(s)), s).toMatch(/not ready in a dry run: a live box would deploy its relayed feed/);
    expect(held.find((l) => l.includes("NVDAx"))).toMatch(/not ready in a dry run: a live box would post its first round/);
  });

  test("the keeper's DRY_RUN alone is a dry run as well (cli.ts keeper-once beside a live box): the live listings are never touched", async () => {
    // LISTINGS_DRY_RUN off, as on the live API box; the keeper's DRY_RUN on, so every send comes back "dry-run"
    const h = harness({ dry: true, policy: { dryRun: false } });
    h.chain.deploy(stockEntry(TSLAX));
    await h.run("listings-watch");
    expect(h.sent).toEqual([]);
    // the dry run's own state: TSLAx's batch in dry-run/, the tokens with no feed held as not ready in a dry run
    const dry = loadState({ kv: h.kv }, true);
    expect(dry.listings.map((l) => l.symbol)).toEqual(["TSLAx"]);
    expect(dry.listings[0]!.batch).toContain("/listings/dry-run/");
    expect(dry.held[AAPLX.mint]?.why).toMatch(/^not ready in a dry run: a live box would deploy its relayed feed/);
    expect(dry.lastPollAt).toBe(NOW_S * 1000);
    expect(h.alertLines().find((l) => l.includes("dry-run listing batch"))).toContain("A dry run (LISTINGS_DRY_RUN, or the keeper's DRY_RUN)");
    // the live state: no poll closed, no token held, no batch; the next live run polls the stock list afresh
    expect(loadState({ kv: h.kv }, false)).toEqual({ listings: [], held: {} });
    await h.run("listings-execute");
    await h.run("listings-launch");
    expect(loadState({ kv: h.kv }, false)).toEqual({ listings: [], held: {} });
  });

  test("a delisted token that qualifies again is proposed again: listable again under its content salt, at the first open bump", async () => {
    for (const ranBefore of [false, true]) {
      const h = harness({ floor: new Map([[TSLAX.mint, pass]]) });
      const tsla = h.chain.deploy(stockEntry(TSLAX));
      const id = feedId(tsla) as Hex;
      const ref = { feedId: id, stem: "TSLA", symbol: "TSLAx", proxy: tsla };
      // the Registry has its feed, switched off by a delisting (a launch feed, or one the box listed)
      h.chain.registry.set(id, { proxy: tsla, listable: false, symbol: stemBytes("TSLA"), feedClass: 1 });
      // delisted, relisted and delisted before: bump 0's relisting is done
      if (ranBefore) h.chain.ops.set(relistOp(D.core.registry, ref, 1, 0).id, 1n);
      await h.run("listings-watch");
      const want = relistOp(D.core.registry, ref, 1, ranBefore ? 1 : 0);
      const [l] = loadState({ kv: h.kv }, false).listings;
      expect(l).toMatchObject({ symbol: "TSLAx", state: "awaiting-signature", ops: [want] });
      const doc = JSON.parse(readFileSync(l!.batch, "utf8")) as { transactions: { data: Hex }[]; meta: { description: string } };
      const args = decodeFunctionData({ abi: timelockAbi, data: doc.transactions[0]!.data }).args as readonly [Address, bigint, Hex, Hex, Hex, bigint];
      expect([args[2], args[4]]).toEqual([want.data, want.salt]);
      expect(doc.meta.description).toContain("or listable again of delisted ones");
      expect(h.alertLines().find((x) => x.includes("Automatic listing"))).toContain("delisted before: listable again");
    }
  });

  test("a listing round is a last chance by the chain's clock when it is posted, not when the run began", async () => {
    const h = harness({ floor: new Map([[AAPLX.mint, pass]]), policy: { pollMaxMs: 0 } });
    // the feed's deployment takes 40 s of the chain's clock; the signer's round is then 50 s old: 10 s of its window left
    const deploy = h.chain.deploy.bind(h.chain);
    h.chain.deploy = (e, age, o) => ((h.chain.time += 40), deploy(e, age, o));
    const real = h.signer.stock;
    h.signer.stock = async (req, signal) => {
      const r = await real(req, signal);
      return { ...r, round: { ...r.round!, observedAt: h.chain.time - 50 } };
    };
    await h.run("listings-watch");
    const post = h.sent.find((t) => decodeFunctionData({ abi: [...signerSetAbi, ...relayedFeedAbi], data: t.data }).functionName === "post")!;
    expect(post).toMatchObject({ mustLand: true, lift: true });
  });
});

describe("the executions (listings-execute)", () => {
  async function proposed() {
    const h = harness({ floor: new Map([[TSLAX.mint, pass], [AAPLX.mint, pass]]) });
    h.chain.deploy(stockEntry(TSLAX));
    await h.run("listings-watch");
    h.sent.length = 0;
    return h;
  }

  test("a ready operation that passes is executed, then its market listed (a listing round first when the feed is stale)", async () => {
    const h = await proposed();
    const state = loadState({ kv: h.kv }, false);
    const tsla = state.listings.find((l) => l.symbol === "TSLAx")!;
    const aapl = state.listings.find((l) => l.symbol === "AAPLx")!;
    // both scheduled; their delay passes; AAPLx's round is old by then
    for (const l of state.listings) h.chain.ops.set(l.ops[0]!.id, BigInt(NOW_S + 259_200));
    h.advance(259_200_000 + 1_000);
    h.chain.deploy(stockEntry(TSLAX), 5);
    await h.run("listings-execute");
    const fn = (t: TxIntent) => [t.to, decodeFunctionData({ abi: [...timelockAbi, ...marketFactoryAbi, ...relayedFeedAbi], data: t.data }).functionName];
    expect(h.sent.map(fn)).toEqual([
      [D.core.timelock, "execute"],
      [D.core.factory, "createFeedMarket"],
      [D.core.timelock, "execute"],
      [aapl.proxy, "post"],
      [D.core.factory, "createFeedMarket"],
    ]);
    const create = decodeFunctionData({ abi: marketFactoryAbi, data: h.sent[1]!.data }).args as readonly [Hex, Hex, Hex];
    expect(create).toEqual([tsla.feedId, listerSalt(KEEPER, tsla.feedId, "up", 0n), listerSalt(KEEPER, tsla.feedId, "down", 0n)]);
    expect(h.sent[1]!.value).toBe(2_000_000_000n);
    expect(loadState({ kv: h.kv }, false).listings.map((l) => l.state)).toEqual(["listed", "listed"]);
    expect(h.alertLines().filter((l) => l.includes("listed a new market"))).toHaveLength(2);
  });

  test("a listing that no longer passes its floor is never executed: ops are told to cancel it, with the command", async () => {
    const h = await proposed();
    const state = loadState({ kv: h.kv }, false);
    for (const l of state.listings) h.chain.ops.set(l.ops[0]!.id, BigInt(NOW_S + 259_200));
    h.advance(259_200_000 + 1_000);
    // the floor turned for TSLAx: the execute chore on the same state, with the stale floor
    const chores = listingChores({
      deployment: D,
      signerSet: SET,
      chainId: 99_801,
      keeper: KEEPER,
      dataDir: h.tmp.dir,
      chain: () => h.chain,
      floor: async (mints) => new Map(mints.map((m) => [m, m === TSLAX.mint ? stale : pass])),
      signer: h.signer,
      tokens: () => TOKENS,
      policy: { ...DEFAULT_LISTINGS_POLICY, dryRun: false },
    });
    await chores.find((c) => c.name === "listings-execute")!.run(h.ctx("listings-execute"));
    const tsla = loadState({ kv: h.kv }, false).listings.find((l) => l.symbol === "TSLAx")!;
    expect(tsla.failing?.join()).toMatch(/no longer passes the listing floor \(blockId 469000000 \(stale\)/);
    expect(h.sent.some((t) => t.to === D.core.timelock && decodeFunctionData({ abi: timelockAbi, data: t.data }).args[2] === tsla.ops[0]!.data)).toBe(false);
    const cancel = h.alertLines().find((l) => l.includes("CANCEL operation"))!;
    expect(cancel).toContain("the TSLAx listing no longer passes its checks");
    expect(cancel).toContain(`safe.ts cancel --chain 99801 --id ${tsla.ops[0]!.id}`);
  });

  test("an unsigned batch expires after LISTINGS_EXPIRE_DAYS, and a token may be proposed again after the cool-off", async () => {
    const h = await proposed();
    h.advance(DEFAULT_LISTINGS_POLICY.expireMs + 1);
    await h.run("listings-execute");
    expect(loadState({ kv: h.kv }, false).listings.map((l) => l.state)).toEqual(["expired", "expired"]);
    h.advance(DEFAULT_LISTINGS_POLICY.coolOffMs + 1);
    await h.run("listings-watch");
    const again = loadState({ kv: h.kv }, false).listings;
    expect(again.filter((l) => l.state === "awaiting-signature").map((l) => l.symbol)).toEqual(["TSLAx", "AAPLx"]);
  });

  test("an expired listing the Safe signs late is tracked again; a scheduled one cancelled on the timelock ends", async () => {
    const h = await proposed();
    h.advance(DEFAULT_LISTINGS_POLICY.expireMs + 1);
    await h.run("listings-execute");
    const states = () => loadState({ kv: h.kv }, false).listings.map((l) => l.state);
    expect(states()).toEqual(["expired", "expired"]);
    const [tsla, aapl] = loadState({ kv: h.kv }, false).listings as [ListingRecord, ListingRecord];
    for (const l of [tsla, aapl]) h.chain.ops.set(l.ops[0]!.id, BigInt(h.chain.time + 259_200));
    await h.run("listings-execute");
    expect(states()).toEqual(["scheduled", "scheduled"]);
    expect(h.alertLines().filter((l) => l.includes("listing is back on the timelock"))).toHaveLength(2);
    h.chain.ops.set(aapl.ops[0]!.id, 0n);
    await h.run("listings-execute");
    expect(states()).toEqual(["scheduled", "cancelled"]);
  });

  test("an unsigned batch whose listing stops passing: ops are told not to sign it", async () => {
    const h = await proposed();
    const tsla = loadState({ kv: h.kv }, false).listings.find((l) => l.symbol === "TSLAx")!;
    // TSLAx's feed now reports another owner than the signer set
    h.chain.deploy(stockEntry(TSLAX), 5, { owner: getAddress("0x00000000000000000000000000000000000000bb") });
    h.advance(DEFAULT_LISTINGS_POLICY.recheckMs);
    await h.run("listings-execute");
    const line = h.alertLines().find((l) => l.includes(`do NOT sign ${tsla.batch}`))!;
    expect(line).toContain("TSLAx no longer passes its checks");
    expect(line).toMatch(/owner\(\) is 0x00000000000000000000000000000000000000bb, not the deployment's signer set/);
    expect(loadState({ kv: h.kv }, false).listings.find((l) => l.symbol === "AAPLx")!.failing).toBeUndefined();
  });

  test("a simulation that does not read is asked again: no \"do NOT sign\" or \"CANCEL\", nothing marked failing, nothing run (E5 fix round 5)", async () => {
    const h = await proposed();
    const state = loadState({ kv: h.kv }, false);
    const tsla = state.listings.find((l) => l.symbol === "TSLAx")!;
    // TSLAx scheduled and ready; every eth_call of the run reaches no upstream (a short outage of both)
    h.chain.ops.set(tsla.ops[0]!.id, BigInt(NOW_S + 259_200));
    h.advance(259_200_000 + 1_000);
    h.chain.deploy(stockEntry(TSLAX), 5);
    const real = h.chain.simulate.bind(h.chain);
    h.chain.simulate = async () => {
      throw new UpstreamsFailed("eth_call", [{ upstream: "fake", kind: "timeout", detail: "timed out" }]);
    };
    await expect(h.run("listings-execute")).rejects.toBeInstanceOf(UpstreamsFailed);
    expect(h.alertLines().some((l) => l.includes("CANCEL operation") || l.includes("do NOT sign"))).toBe(false);
    expect(loadState({ kv: h.kv }, false).listings.every((l) => !l.failing)).toBe(true);
    expect(h.sent).toEqual([]);
    // once the reads answer, the next run executes it and lists its market
    h.chain.simulate = real;
    await h.run("listings-execute");
    expect(loadState({ kv: h.kv }, false).listings.find((l) => l.symbol === "TSLAx")!.state).toBe("listed");
  });

  test("an Ondo token's listing rests while its stock's market is closed: no floor read, no alert, nothing run until a check in session passes", async () => {
    const floor = new Map<string, FloorCheck>([[AAPLON.mint, pass]]);
    const h = harness({ floor });
    await h.run("listings-watch");
    const aapl = loadState({ kv: h.kv }, false).listings.find((l) => l.symbol === "AAPLon")!;
    expect(aapl.state).toBe("awaiting-signature");
    // scheduled, and ready 72 h on: Monday 2027-01-18, Martin Luther King Jr. Day, when Ondo's market is closed and its
    // price stands still
    h.chain.ops.set(aapl.ops[0]!.id, BigInt(NOW_S + 259_200));
    h.advance(259_200_000 + 1_000);
    expect(closure(h.chain.time)).toBe("holiday");
    floor.set(AAPLON.mint, stale);
    const asked: string[] = [];
    const chores = listingChores({
      deployment: D,
      signerSet: SET,
      chainId: 99_801,
      keeper: KEEPER,
      dataDir: h.tmp.dir,
      chain: () => h.chain,
      floor: async (mints) => (asked.push(...mints), new Map(mints.map((m) => [m, floor.get(m) ?? stale]))),
      signer: h.signer,
      tokens: () => TOKENS,
      policy: { ...DEFAULT_LISTINGS_POLICY, dryRun: false },
    });
    const execute = () => chores.find((c) => c.name === "listings-execute")!.run(h.ctx("listings-execute"));
    const ondo = () => loadState({ kv: h.kv }, false).listings.find((l) => l.symbol === "AAPLon")!;
    h.sent.length = 0;
    expect((await execute())?.note).toContain("1 listing(s) open, 1 waiting for their stock's session");
    expect(asked).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.alertLines().some((l) => l.includes("CANCEL operation") || l.includes("do NOT sign"))).toBe(false);
    expect(ondo().failing).toBeUndefined();
    // Tuesday 01:10 UTC: the session opened at 20:00 US Eastern ten minutes ago, too soon for a trade to show
    h.advance(Date.UTC(2027, 0, 19, 1, 10) - h.ctx("x").now());
    await execute();
    expect([asked, h.sent]).toEqual([[], []]);
    // 01:20 UTC, its price fresh again: checked, executed, its market listed (a listing round first)
    h.advance(10 * 60_000);
    floor.set(AAPLON.mint, pass);
    await execute();
    expect(asked).toEqual([AAPLON.mint]);
    const fn = (t: TxIntent) => [t.to, decodeFunctionData({ abi: [...timelockAbi, ...marketFactoryAbi, ...relayedFeedAbi], data: t.data }).functionName];
    expect(h.sent.map(fn)).toEqual([
      [D.core.timelock, "execute"],
      [aapl.proxy, "post"],
      [D.core.factory, "createFeedMarket"],
    ]);
    expect(ondo().state).toBe("listed");
  });

  test("a run whose time is up saves nothing: a late save would overwrite the listings lane's next run", async () => {
    const h = await proposed();
    const before = loadState({ kv: h.kv }, false).listings.map((l) => l.checkedAt);
    h.advance(DEFAULT_LISTINGS_POLICY.recheckMs);
    // the recheck's feed read outlives the run's timeout
    const ac = new AbortController();
    const real = h.chain.feed.bind(h.chain);
    h.chain.feed = async (f) => (ac.abort(new Error("no result within 300000 ms")), real(f));
    await h.run("listings-execute", ac.signal);
    expect(loadState({ kv: h.kv }, false).listings.map((l) => l.checkedAt)).toEqual(before);
  });

  /** TSLAx delisted: its feed switched off on the Registry, its one market (listing nonce 1) retired; proposed again. */
  async function relisted(old: { status: number; scanned?: boolean } = { status: 1 }) {
    const h = harness({ floor: new Map([[TSLAX.mint, pass]]) });
    const tsla = h.chain.deploy(stockEntry(TSLAX));
    const id = feedId(tsla) as Hex;
    h.chain.registry.set(id, { proxy: tsla, listable: false, symbol: stemBytes("TSLA"), feedClass: 1 });
    h.chain.nonces.set(id, 1n);
    const market = getAddress("0x000000000000000000000000000000000000c0d1");
    h.chain.listed.push({ market, kind: 1, feed: tsla, status: old.status });
    if (old.scanned === false) h.chain.unscanned.add(market.toLowerCase());
    await h.run("listings-watch");
    const [l] = loadState({ kv: h.kv }, false).listings;
    expect(l!.ops[0]!.label).toContain("listable again");
    // scheduled, its delay passed, the feed's round fresh
    h.chain.ops.set(l!.ops[0]!.id, BigInt(NOW_S + 259_200));
    h.advance(259_200_000 + 1_000);
    h.chain.deploy(stockEntry(TSLAX), 5);
    h.sent.length = 0;
    return { h, id, market };
  }
  const called = (t: TxIntent) => decodeFunctionData({ abi: [...timelockAbi, ...marketFactoryAbi, ...relayedFeedAbi], data: t.data }).functionName;

  test("a relisted token gets a market once its relisting runs: its markets retired with the delisting, so none takes mints", async () => {
    const { h, id } = await relisted();
    await h.run("listings-execute");
    expect(h.sent.map(called)).toEqual(["execute", "createFeedMarket"]);
    // the side tokens' salts take the feed's listing nonce, 1: never the first market's
    const create = decodeFunctionData({ abi: marketFactoryAbi, data: h.sent[1]!.data }).args as readonly [Hex, Hex, Hex];
    expect(create).toEqual([id, listerSalt(KEEPER, id, "up", 1n), listerSalt(KEEPER, id, "down", 1n)]);
    expect(loadState({ kv: h.kv }, false).listings[0]!.state).toBe("listed");
    expect(h.alertLines().some((x) => x.includes("listed a new market: TSLAx"))).toBe(true);
    expect(h.alertLines().some((x) => x.includes("already has a market"))).toBe(false);
  });

  test("a relisted feed waits while the box's scan has not read every market its nonce counts; one that takes mints stops the listing", async () => {
    const { h } = await relisted({ status: 1, scanned: false });
    await h.run("listings-execute");
    expect(h.sent.map(called)).toEqual(["execute"]);
    expect(loadState({ kv: h.kv }, false).listings[0]!.state).toBe("executed");
    expect(h.alertLines().some((x) => x.includes("already has a market"))).toBe(false);
    // the scan catches up: the next run lists it
    h.chain.unscanned.clear();
    h.sent.length = 0;
    await h.run("listings-execute");
    expect(h.sent.map(called)).toEqual(["createFeedMarket"]);
    // a feed whose market still takes mints (a user lister's, say) gets none from the keeper
    const live = await relisted({ status: 0 });
    await live.h.run("listings-execute");
    expect(live.h.sent.map(called)).toEqual(["execute"]);
    expect(loadState({ kv: live.h.kv }, false).listings[0]!.state).toBe("listed");
    expect(live.h.alertLines().some((x) => x.includes("TSLAx already has a market: nothing to list"))).toBe(true);
  });
});

describe("the launch markets (listings-launch)", () => {
  const sol = chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === "SOL")!);
  const btc = chainlinkEntry(SOL_CHAINLINK_FEEDS.find((f) => f.key === "BTC")!);
  const [tsla, aapl, nvda, msft] = [TSLAX, AAPLX, NVDAX, MSFTX].map(stockEntry) as [RelayedEntry, RelayedEntry, RelayedEntry, RelayedEntry];
  const row = (e: RelayedEntry): LaunchFeed => ({ source: e.source, feed: feedOf(e), symbol: e.stem });
  /** The record's launch feeds, each deployed with a round `age` seconds old and listable on the Registry unless left out. */
  function launched(o: { floor: Map<string, FloorCheck>; policy?: Partial<ListingsPolicy>; dry?: boolean; unlisted?: RelayedEntry[]; ages?: Map<RelayedEntry, number> }) {
    const all = [sol, btc, tsla, aapl, nvda, msft];
    const h = harness({ floor: o.floor, launch: all.map(row), ...(o.policy ? { policy: o.policy } : {}), ...(o.dry ? { dry: true } : {}) });
    for (const e of all) {
      h.chain.deploy(e, o.ages?.get(e) ?? 5);
      if (!o.unlisted?.includes(e)) h.chain.registry.set(feedId(feedOf(e)) as Hex, { proxy: feedOf(e), listable: true, symbol: stemBytes(e.stem), feedClass: FEED_CLASS[e.feedClass] });
    }
    return h;
  }
  const fn = (t: TxIntent) => [t.to, decodeFunctionData({ abi: [...marketFactoryAbi, ...relayedFeedAbi], data: t.data }).functionName];

  test("each launch feed listable with no market gets one: a copied feed as it is, a stock token only past its floor", async () => {
    const floor = new Map([[TSLAX.mint, pass], [AAPLX.mint, stale], [NVDAX.mint, pass], [MSFTX.mint, pass]]);
    // BTC's round is too old to list on; NVDAx already has a market; MSFTx is not listable on the Registry
    const h = launched({ floor, policy: { maxMarketsPerRound: 5 }, unlisted: [msft], ages: new Map([[btc, 5_000]]) });
    h.chain.nonces.set(feedId(feedOf(nvda)) as Hex, 1n);
    h.chain.listed.push({ market: getAddress("0x000000000000000000000000000000000000b0b1"), kind: 1, feed: feedOf(nvda), status: 0 });
    const note = (await h.run("listings-launch"))?.note;
    expect(h.sent.map(fn)).toEqual([
      [D.core.factory, "createFeedMarket"],
      [feedOf(btc), "post"],
      [D.core.factory, "createFeedMarket"],
      [D.core.factory, "createFeedMarket"],
    ]);
    // BTC's listing round was asked of the signer as a copied feed's
    expect(h.signer.asked).toEqual([`feed:${feedOf(btc)}`]);
    const creates = h.sent.filter((t) => t.to === D.core.factory).map((t) => decodeFunctionData({ abi: marketFactoryAbi, data: t.data }).args as readonly [Hex, Hex, Hex]);
    const ids = [sol, btc, tsla].map((e) => feedId(feedOf(e)) as Hex);
    expect(creates).toEqual(ids.map((id) => [id, listerSalt(KEEPER, id, "up", 0n), listerSalt(KEEPER, id, "down", 0n)]));
    expect(h.sent.filter((t) => t.to === D.core.factory).every((t) => t.value === 2_000_000_000n)).toBe(true);
    expect(note).toBe("3 launch market(s) listed of 3 to list; 1 stock token(s) below the listing floor wait");
    expect(h.alertLines().filter((l) => l.includes("listed a launch market")).map((l) => l.match(/listed a launch market: ([^|]+?) \|/)?.[1])).toEqual(["SOL / USD", "BTC / USD", "TSLAx"]);
    // the next run lists nothing again; AAPLx lists once it passes its floor
    h.sent.length = 0;
    expect((await h.run("listings-launch"))?.note).toBe("0 launch market(s) listed of 0 to list; 1 stock token(s) below the listing floor wait");
    expect(h.sent).toEqual([]);
    floor.set(AAPLX.mint, pass);
    await h.run("listings-launch");
    expect(h.sent.map(fn)).toEqual([[D.core.factory, "createFeedMarket"]]);
    expect((await h.run("listings-launch"))?.note).toBe("5 launch feed(s) listable, every one with its market");
  });

  test("a floor that does not read holds back only the stock tokens: the copied feeds list, and the next run tries again", async () => {
    const floor = new Map([[TSLAX.mint, pass], [AAPLX.mint, pass], [NVDAX.mint, pass], [MSFTX.mint, pass]]);
    const h = launched({ floor, policy: { maxMarketsPerRound: 10 } });
    h.jupiter.down = "Jupiter Price API: HTTP 429";
    // the run ends with its note instead of throwing
    const r = await h.run("listings-launch");
    expect(r?.note).toBe("2 launch market(s) listed of 2 to list; 4 stock token(s) wait: the listing floor did not read (Error: Jupiter Price API: HTTP 429)");
    const listed = h.sent.filter((t) => t.to === D.core.factory).map((t) => (decodeFunctionData({ abi: marketFactoryAbi, data: t.data }).args as readonly [Hex])[0]);
    expect(listed).toEqual([sol, btc].map((e) => feedId(feedOf(e))));
    expect(h.alertLines().some((l) => l.includes("the launch batch's stock tokens wait: their prices could not be checked"))).toBe(true);
    h.jupiter.down = null;
    expect((await h.run("listings-launch"))?.note).toBe("4 launch market(s) listed of 4 to list");
  });

  test("a copied price that holds lists on its feed's round as it is; any other refusal waits for a round", async () => {
    const floor = new Map([[TSLAX.mint, pass], [AAPLX.mint, pass], [NVDAX.mint, pass], [MSFTX.mint, pass]]);
    // BTC's round is old, and its Chainlink feed's live round carries the same answer: the signer says `wait`
    const h = launched({ floor, policy: { maxMarketsPerRound: 10 }, unlisted: [sol, tsla, aapl, nvda, msft], ages: new Map([[btc, 5_000]]) });
    const refuse = (why: string, cause: "wait" | "window") => async (req: Parameters<SignerApi["feed"]>[0]): Promise<SignResponse> => {
      h.signer.asked.push(`${req.kind}:${req.feed}`);
      return { signer: getAddress("0x0000000000000000000000000000000000005196"), feed: req.feed, chainId: 99_801, poster: req.poster, round: null, digest: null, signature: null, refused: [{ why, cause, ref: "29047745" }] };
    };
    h.signer.feed = refuse(`round 29047745 (at ${NOW_S - 55}) has too little of its 60 s window left: waiting for the next`, "window");
    // a refusal other than `wait` (here a round too late in its window): no market, alerted, tried again
    expect((await h.run("listings-launch"))?.note).toBe("0 launch market(s) listed of 1 to list; 1 more on a later run");
    expect(h.sent).toEqual([]);
    expect(h.alertLines().some((l) => l.includes("the BTC / USD market waits for a listing round"))).toBe(true);
    h.signer.feed = refuse("the price holds: BTC / USD's live round (29047745, read 3 s ago) carries the feed's last answer, so the market lists on the feed's round as it is", "wait");
    expect((await h.run("listings-launch"))?.note).toBe("1 launch market(s) listed of 1 to list");
    expect(h.sent.map(fn)).toEqual([[D.core.factory, "createFeedMarket"]]);
    expect(h.signer.asked).toEqual([`feed:${feedOf(btc)}`, `feed:${feedOf(btc)}`]);
    expect(h.logLines().some((l) => l.includes(`listings: ${btc.symbol} lists on its feed's round as it is: the price holds`))).toBe(true);
  });

  test("at most LISTINGS_MAX_MARKETS_PER_ROUND a run; a dry run sends nothing; a feed the lane's own listing takes is left to it", async () => {
    const floor = new Map([[TSLAX.mint, pass], [AAPLX.mint, pass], [NVDAX.mint, pass], [MSFTX.mint, pass]]);
    const h = launched({ floor, policy: { maxMarketsPerRound: 2 } });
    expect((await h.run("listings-launch"))?.note).toBe("2 launch market(s) listed of 6 to list; 4 more on a later run");
    expect(h.sent.map(fn)).toEqual([
      [D.core.factory, "createFeedMarket"],
      [D.core.factory, "createFeedMarket"],
    ]);
    const dry = launched({ floor, dry: true });
    expect((await dry.run("listings-launch"))?.note).toBe("2 launch market(s) planned of 6 to list; 4 more on a later run");
    expect(dry.chain.nonces.size).toBe(0);
    // TSLAx proposed by listings-watch (its listing open): listings-launch leaves it to listings-execute
    const own = launched({ floor: new Map([[TSLAX.mint, pass]]), policy: { maxMarketsPerRound: 10 }, unlisted: [tsla] });
    await own.run("listings-watch");
    expect(loadState({ kv: own.kv }, false).listings.map((l) => [l.symbol, l.state])).toEqual([["TSLAx", "awaiting-signature"]]);
    own.chain.registry.set(feedId(feedOf(tsla)) as Hex, { proxy: feedOf(tsla), listable: true, symbol: stemBytes("TSLA"), feedClass: 1 });
    own.sent.length = 0;
    await own.run("listings-launch");
    const listedIds = own.sent.filter((t) => t.to === D.core.factory).map((t) => (decodeFunctionData({ abi: marketFactoryAbi, data: t.data }).args as readonly [Hex])[0]);
    // the two copied feeds list; the other stock tokens wait below their floor
    expect(listedIds).toEqual([sol, btc].map((e) => feedId(feedOf(e))));
  });

  test("a launch feed delisted and relisted gets a new market on its listing nonce; while the scan has not read its markets it waits, never 'every one with its market'", async () => {
    const floor = new Map([[TSLAX.mint, pass], [AAPLX.mint, pass], [NVDAX.mint, pass], [MSFTX.mint, pass]]);
    const h = launched({ floor, policy: { maxMarketsPerRound: 10 }, unlisted: [sol, btc, aapl, nvda, msft] });
    // TSLAx: listed at launch (listing nonce 1), delisted (its market retired and frozen), listable again
    const id = feedId(feedOf(tsla)) as Hex;
    h.chain.nonces.set(id, 1n);
    const old = getAddress("0x000000000000000000000000000000000000c0d2");
    h.chain.listed.push({ market: old, kind: 1, feed: feedOf(tsla), status: 2 });
    h.chain.unscanned.add(old.toLowerCase());
    expect((await h.run("listings-launch"))?.note).toBe("1 launch feed(s) listable; 1 wait for the box's scan of the Registry's markets");
    expect(h.sent).toEqual([]);
    h.chain.unscanned.clear();
    expect((await h.run("listings-launch"))?.note).toBe("1 launch market(s) listed of 1 to list");
    const create = decodeFunctionData({ abi: marketFactoryAbi, data: h.sent.find((t) => t.to === D.core.factory)!.data }).args as readonly [Hex, Hex, Hex];
    expect(create).toEqual([id, listerSalt(KEEPER, id, "up", 1n), listerSalt(KEEPER, id, "down", 1n)]);
    expect((await h.run("listings-launch"))?.note).toBe("1 launch feed(s) listable, every one with its market");
  });
});

describe("the pipeline's limits", () => {
  test("listings-watch, listings-execute and listings-launch share the listings lane, so the loop never runs two at once", () => {
    expect(harness().chores.map((c) => [c.name, c.lane])).toEqual([
      ["listings-watch", LISTINGS_LANE],
      ["listings-execute", LISTINGS_LANE],
      ["listings-launch", LISTINGS_LANE],
    ]);
  });

  test("at most LISTINGS_MAX_PER_BATCH a batch, and no new one while LISTINGS_MAX_OPEN listings are open", async () => {
    const h = harness({ policy: { maxPerBatch: 1, maxOpen: 2 } });
    for (const t of [TSLAX, AAPLX, NVDAX, MSFTX]) h.chain.deploy(stockEntry(t));
    const open = () => loadState({ kv: h.kv }, false).listings.filter((l) => l.state === "awaiting-signature").length;
    const told = (s: string) => h.alertLines().some((l) => l.includes(s));
    await h.run("listings-watch");
    expect(open()).toBe(1);
    expect(told("4 stock token(s) passed, but only 2 can be proposed now")).toBe(true);
    h.advance(DEFAULT_LISTINGS_POLICY.pollMs);
    await h.run("listings-watch");
    expect(open()).toBe(2);
    h.advance(DEFAULT_LISTINGS_POLICY.pollMs);
    await h.run("listings-watch");
    expect(open()).toBe(2);
    expect(told("2 stock token(s) passed, but only 0 can be proposed now")).toBe(true);
  });
});

describe("the stock watch", () => {
  function watch(o: { role?: "primary" | "standby"; floor: () => Map<string, FloorCheck>; fired?: Fired | (() => Fired); pullTarget?: PullTarget } ) {
    const h = harness();
    const tsla = h.chain.deploy(stockEntry(TSLAX));
    const ondo = h.chain.deploy(stockEntry(AAPLON));
    const m1 = getAddress("0x000000000000000000000000000000000000a001");
    const m2 = getAddress("0x000000000000000000000000000000000000a002");
    const m3 = getAddress("0x000000000000000000000000000000000000a003");
    h.chain.listed = [
      { market: m1, kind: 1, feed: tsla, status: 0 },
      { market: m2, kind: 1, feed: tsla, status: 0 },
      { market: m3, kind: 1, feed: ondo, status: 0 },
    ];
    const paused: (Address | undefined)[] = [];
    const asked: string[][] = [];
    const sentinel = { pause: async (_scope: string, _reason: string, market?: Address) => (paused.push(market), (typeof o.fired === "function" ? o.fired() : o.fired) ?? { status: "sent", hash: "0x01" }) } as unknown as Sentinel;
    const chore = stockWatchChore({
      role: o.role ?? "primary",
      deployment: D,
      chainId: 99_801,
      dataDir: h.tmp.dir,
      chain: () => h.chain,
      // every market the Registry registered (the relay's scan), whatever its status
      markets: () => h.chain.listed.map((m) => m.market),
      floor: async (mints) => (asked.push([...mints]), o.floor()),
      sentinel,
      tokens: () => TOKENS,
      ...(o.pullTarget ? { pullTarget: o.pullTarget } : {}),
    });
    // dry: a run with the keeper's DRY_RUN on, on the same box's kv (cli.ts keeper-once)
    return { h, chore, paused, asked, m1, m2, tsla, run: () => chore.run(h.ctx("stock-watch")), dry: () => chore.run({ ...h.ctx("stock-watch"), dryRun: true }) };
  }
  /** The watch's paused markets of TSLAx in its state (live, or the dry run's). */
  const pausedIn = (w: { h: { kv: { getJson<T>(k: string): T | undefined } } }, key: string = KV_WATCH) => w.h.kv.getJson<{ paused: Record<string, string[]> }>(key)?.paused;

  test("a dry run's pause is paged as nothing sent and kept in its own state: the live watch on the same box still pauses the token", async () => {
    const floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    let status: Fired = { status: "dry-run" };
    const w = watch({ floor: () => floor, fired: () => status });
    for (let i = 0; i < WATCH_FAILS; i++) await w.dry();
    expect(w.paused).toEqual([w.m1, w.m2]);
    expect(w.h.alertLines().find((l) => l.includes("a dry run would pause a stock market"))).toContain("Do not sign the batch");
    expect(w.h.alertLines().some((l) => l.includes("a stock market was paused"))).toBe(false);
    expect(w.h.kv.getJson(KV_WATCH)).toBeUndefined();
    expect(pausedIn(w, KV_DRY_WATCH)).toEqual({ [TSLAX.mint]: [w.m1.toLowerCase(), w.m2.toLowerCase()] });
    // its delisting batch is a dry run's, apart from the files a live watch writes
    expect(readdirSync(`${w.h.tmp.dir}/listings/dry-run`).filter((f) => f.includes("delist"))).toHaveLength(1);
    expect(readdirSync(`${w.h.tmp.dir}/listings`).filter((f) => f.endsWith(".safe.json"))).toEqual([]);
    // the live watch counts from its own state and pauses for real
    status = { status: "sent", hash: "0x01" };
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    expect(w.paused).toEqual([w.m1, w.m2, w.m1, w.m2]);
    expect(w.h.alertLines().some((l) => l.includes("a stock market was paused"))).toBe(true);
    expect(pausedIn(w)).toEqual({ [TSLAX.mint]: [w.m1.toLowerCase(), w.m2.toLowerCase()] });
    expect(existsSync(`${w.h.tmp.dir}/listings`) && readdirSync(`${w.h.tmp.dir}/listings`).some((f) => f.includes("delist"))).toBe(true);
  });

  test("three failed checks in a row pause the token's markets and write its delisting; three passes tell ops to undo it", async () => {
    let floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    const w = watch({ floor: () => floor });
    await w.run();
    await w.run();
    expect(w.paused).toEqual([]);
    await w.run();
    expect(w.paused).toEqual([w.m1, w.m2]);
    const files = readdirSync(`${w.h.tmp.dir}/listings`).filter((f) => f.includes("delist"));
    expect(files).toHaveLength(1);
    const doc = JSON.parse(readFileSync(`${w.h.tmp.dir}/listings/${files[0]}`, "utf8")) as { transactions: { data: Hex }[] };
    const sched = decodeFunctionData({ abi: timelockAbi, data: doc.transactions[0]!.data }).args as unknown as readonly [Address, bigint, Hex];
    const tsla = feedOf(stockEntry(TSLAX));
    expect(decodeFunctionData({ abi: registryAbi, data: sched[2] }).args).toEqual([feedId(tsla), { proxy: tsla, feedClass: 1, listable: false, symbol: stemBytes("TSLA") }]);
    const lines = w.h.alertLines();
    expect(lines.find((l) => l.includes("a stock market was paused"))).toContain("TSLAx has an old price or thin liquidity");
    // a fourth failure pauses nothing again
    await w.run();
    expect(w.paused).toHaveLength(2);
    // recovered: three passes, then ops are told
    floor = new Map([[TSLAX.mint, pass], [AAPLON.mint, pass]]);
    await w.run();
    await w.run();
    expect(w.h.alertLines().some((l) => l.includes("a paused stock qualifies again"))).toBe(false);
    await w.run();
    expect(w.h.alertLines().filter((l) => l.includes("a paused stock qualifies again"))).toHaveLength(1);
    expect(pausedIn(w)).toEqual({});
  });

  test("the alerts' commands work: pull from the keeper box, sign, cancel by id, unpause each market; a later delisting takes the next bump", async () => {
    let floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    const w = watch({ floor: () => floor });
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    const tsla = feedOf(stockEntry(TSLAX));
    const ref = { feedId: feedId(tsla) as Hex, stem: "TSLA", symbol: "TSLAx", proxy: tsla };
    type Kept = { delisting: Record<string, { file: string; sha256: string; id: Hex }> };
    const kept = w.h.kv.getJson<Kept>(KV_WATCH)!.delisting[TSLAX.mint]!;
    const base = kept.file.split("/").pop()!;
    expect(kept).toEqual({ file: kept.file, sha256: createHash("sha256").update(readFileSync(kept.file, "utf8")).digest("hex"), id: delistOp(D.core.registry, ref, 1).id });
    // the name deploy.sh listings pull accepts, from the box that wrote it: on the testnet (99801) staging's keeper box
    expect(base).toMatch(/^[A-Za-z0-9._-]+\.safe\.json$/);
    const paused = w.h.alertLines().find((l) => l.includes("a stock market was paused"))!;
    expect(paused).toContain(`infra/box/deploy.sh listings pull ely-staging-keeper ${base} ${kept.sha256}`);
    expect(paused).toContain(`cd contracts && bun ../scripts/staging/safe.ts batch --chain 99801 --file ../${base}`);
    // recovered: cancel by the operation's id, then one unpause per market through op schedule
    floor = new Map([[TSLAX.mint, pass], [AAPLON.mint, pass]]);
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    const again = w.h.alertLines().find((l) => l.includes("a paused stock qualifies again"))!;
    expect(again).toContain(`safe.ts cancel --chain 99801 --id ${kept.id}`);
    const calls = [...again.matchAll(/safe\.ts op schedule --chain 99801 --call (0x[0-9a-f]+)/g)].map((m) => decodeFunctionData({ abi: registryAbi, data: m[1] as Hex }));
    expect(calls.map((c) => [c.functionName, c.args])).toEqual([
      ["unpause", [2, pad(w.m1.toLowerCase() as Hex, { size: 32 })]],
      ["unpause", [2, pad(w.m2.toLowerCase() as Hex, { size: 32 })]],
    ]);
    expect(w.h.kv.getJson<Kept>(KV_WATCH)!.delisting[TSLAX.mint]).toBeUndefined();
    // the first delisting ran after all: the next one takes bump 1, in a file of its own
    w.h.chain.ops.set(kept.id, 1n);
    floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    const next = w.h.kv.getJson<Kept>(KV_WATCH)!.delisting[TSLAX.mint]!;
    expect(next.id).toBe(delistOp(D.core.registry, ref, 1, 1).id);
    expect(next.file).not.toBe(kept.file);
    // without a known batch (a state from before), the commands still say where each part comes from
    const bare = delistingCommands(99_801, "/var/lib/sagitta/listings/old.safe.json");
    expect(bare.sign).toContain("safe.ts batch --chain 99801 --file <its batch file>");
    expect(bare.cancel).toContain("--id <its operation id>");
    // many markets: eight commands in full, the rest by address
    const many = Array.from({ length: 11 }, (_, i) => getAddress(`0x${(0xb000 + i).toString(16).padStart(40, "0")}`));
    const u = delistingCommands(99_801, kept, many).unpause;
    expect(u).toHaveLength(9);
    expect(u[8]).toContain(`3 more market(s), each with its own address: ${many.slice(8).join(", ")}`);
  });

  test("each alert's listings pull names the box target whose state directory holds the file, staging's on the testnet", async () => {
    // the box's own target, by its network and its role (BOX_ROLE), as app.ts passes it
    expect([pullTargetOf("mainnet", false), pullTargetOf("mainnet", true), pullTargetOf("testnet", false), pullTargetOf("testnet", true)]).toEqual(["ely-production", "ely-keeper", "ely-staging", "ely-staging-keeper"]);
    // the delistings: by default the chain's keeper box; a lone API box running the watch as the primary names its own
    const d = { file: "/var/lib/x/listings/2026-11-29-delist-TSLAx-0a1b2c3d.safe.json", sha256: "ab".repeat(32), id: `0x${"01".repeat(32)}` as Hex };
    expect(delistingCommands(99_901, d).sign).toContain(`listings pull ely-keeper ${d.file.split("/").pop()} ${d.sha256}`);
    expect(delistingCommands(99_801, d, [], "ely-staging").sign).toContain("listings pull ely-staging 2026-11-29-delist-TSLAx-0a1b2c3d.safe.json");
    const lone = watch({ floor: () => new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]), pullTarget: "ely-staging" });
    for (let i = 0; i < WATCH_FAILS; i++) await lone.run();
    expect(lone.h.alertLines().find((l) => l.includes("a stock market was paused"))).toContain("infra/box/deploy.sh listings pull ely-staging ");
    // a listing batch: the API box's (staging's on the testnet), or the target the box gives
    const batch = (chainId: number, pullTarget?: PullTarget) => batchAlert({ dry: false, listings: [], ops: [], file: "/var/lib/x/listings/b.safe.json", sha256: "cd".repeat(32), delay: 300n, chainId, ...(pullTarget ? { pullTarget } : {}) }).todo;
    expect(batch(99_901)).toContain("infra/box/deploy.sh listings pull ely-production b.safe.json");
    expect(batch(99_801)).toContain("infra/box/deploy.sh listings pull ely-staging b.safe.json");
    expect(batch(99_801, "ely-staging")).toContain("--chain 99801 --file ../b.safe.json");
  });

  test("a pause that did not happen is paged and tried again; the standby only notes; Ondo's tokens rest on weekends", async () => {
    const w = watch({ floor: () => new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]), fired: { status: "no-key" } });
    for (let i = 0; i < 3; i++) await w.run();
    expect(w.h.alertLines().find((l) => l.includes("did NOT pause"))).toContain("this box holds no sentinel key");
    await w.run();
    expect(w.paused).toHaveLength(4);
    const standby = watch({ role: "standby", floor: () => new Map() });
    expect((await standby.run())?.note).toBe("the keeper box watches");
    // 2027-01-02 is a Saturday: Ondo's AAPLon is not asked about
    const weekend = watch({ floor: () => new Map([[TSLAX.mint, pass]]) });
    weekend.h.advance(Date.UTC(2027, 0, 2, 12) - NOW_S * 1000);
    await weekend.run();
    expect(weekend.asked).toEqual([[TSLAX.mint]]);
    expect(entryOfAccount(AAPLON.mint)?.issuer).toBe("ondo");
  });

  test("Ondo's 24/5 tokens rest by the SDK's calendar: Friday 20:00 to Sunday 20:00 US Eastern, US market holidays, and 15 minutes into a session", async () => {
    const at = async (ms: number) => {
      const w = watch({ floor: () => new Map([[TSLAX.mint, pass], [AAPLON.mint, stale]]) });
      w.h.advance(ms - NOW_S * 1000);
      const note = (await w.run())?.note;
      return { asked: w.asked.flat(), note };
    };
    // Monday 00:05 UTC in winter is Sunday 19:05 US Eastern, still the weekend; Thanksgiving; and 20:10 US Eastern after
    // Martin Luther King Jr. Day, ten minutes into the next session
    for (const t of [Date.UTC(2027, 0, 25, 0, 5), Date.UTC(2027, 10, 25, 12), Date.UTC(2027, 0, 19, 1, 10)]) {
      expect(await at(t)).toEqual({ asked: [TSLAX.mint], note: "1 stock token(s) watched, 1 resting (their stock's session is closed or just opened)" });
    }
    // in session: Sunday 20:20 US Eastern, and a weekday afternoon
    for (const t of [Date.UTC(2027, 0, 25, 1, 20), Date.UTC(2027, 0, 20, 18)]) expect((await at(t)).asked).toEqual([TSLAX.mint, AAPLON.mint]);
    // checks ten minutes apart all through Thanksgiving never pause an Ondo market whose price stands still
    const w = watch({ floor: () => new Map([[TSLAX.mint, pass], [AAPLON.mint, stale]]) });
    w.h.advance(Date.UTC(2027, 10, 25, 12) - NOW_S * 1000);
    for (let i = 0; i < WATCH_FAILS + 1; i++) {
      await w.run();
      w.h.advance(10 * 60_000);
    }
    expect(w.paused).toEqual([]);
    expect(w.asked.flat()).not.toContain(AAPLON.mint);
  });

  test("a feed whose source() did not read is read again at the next check, never dropped from the watch", async () => {
    const w = watch({ floor: () => new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]) });
    const tsla = feedOf(stockEntry(TSLAX)).toLowerCase();
    const real = w.h.chain.feed.bind(w.h.chain);
    let failing: "thrown" | "missing" | null = "thrown";
    // a read of TSLAx's feed that failed (readRelayedFeed throws when no upstream answers), then one whose views read as
    // missing (a revert): neither holds up the other markets, and each is read again at the next check
    w.h.chain.feed = async (f) => {
      if (failing && f.toLowerCase() === tsla) {
        if (failing === "thrown") throw new UpstreamsFailed("eth_call", [{ upstream: "fake", kind: "timeout", detail: "timed out" }]);
        return { ...(await real(f)), owner: null, source: null, decimals: null, description: null, predicted: null };
      }
      return real(f);
    };
    expect((await w.run())?.note).toBe("1 stock token(s) watched");
    failing = "missing";
    expect((await w.run())?.note).toBe("1 stock token(s) watched");
    failing = null;
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    expect(w.paused).toEqual([w.m1, w.m2]);
  });

  test("a market listed on a paused token is paused at the next failed check; the token's undo names every market the watch paused", async () => {
    let floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    const w = watch({ floor: () => floor });
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    expect(w.paused).toEqual([w.m1, w.m2]);
    // anyone lists a third TSLAx market while the feed is still listable (its delisting waits for its signature and 72 h)
    const m4 = getAddress("0x000000000000000000000000000000000000a004");
    w.h.chain.listed.push({ market: m4, kind: 1, feed: w.tsla, status: 0 });
    await w.run();
    expect(w.paused).toEqual([w.m1, w.m2, m4]);
    const later = w.h.alertLines().filter((l) => l.includes("a stock market was paused"));
    expect(later).toHaveLength(2);
    expect(later[1]).toContain("this market was listed on it since its other markets were paused");
    // one delisting batch for the token, written at the first pause
    expect(later[1]).toContain("The delisting batch was written before");
    expect(readdirSync(`${w.h.tmp.dir}/listings`).filter((f) => f.includes("delist"))).toHaveLength(1);
    expect(pausedIn(w)).toEqual({ [TSLAX.mint]: [w.m1, w.m2, m4].map((m) => m.toLowerCase()) });
    // more failed checks pause nothing again
    await w.run();
    expect(w.paused).toHaveLength(3);
    // recovered: the undo names the three markets
    floor = new Map([[TSLAX.mint, pass], [AAPLON.mint, pass]]);
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    const again = w.h.alertLines().find((l) => l.includes("a paused stock qualifies again"))!;
    const calls = [...again.matchAll(/safe\.ts op schedule --chain 99801 --call (0x[0-9a-f]+)/g)].map((x) => decodeFunctionData({ abi: registryAbi, data: x[1] as Hex }).args);
    expect(calls).toEqual([w.m1, w.m2, m4].map((m) => [2, pad(m.toLowerCase() as Hex, { size: 32 })]));
  });

  test("a paused token whose markets retire is forgotten: relisted, its new market is watched afresh and a later failure writes a fresh delisting", async () => {
    let floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    const w = watch({ floor: () => floor });
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    type Kept = { fails: Record<string, number>; delisting: Record<string, { id: Hex }> };
    const first = w.h.kv.getJson<Kept>(KV_WATCH)!.delisting[TSLAX.mint]!;
    // the delisting ran (bump 0 done), and the keeper retired both TSLAx markets (Sunset)
    w.h.chain.ops.set(first.id, 1n);
    for (const m of w.h.chain.listed) if (m.feed === w.tsla) m.status = 1;
    await w.run();
    expect(pausedIn(w)).toEqual({});
    expect(w.h.kv.getJson<Kept>(KV_WATCH)!.delisting[TSLAX.mint]).toBeUndefined();
    expect(w.h.kv.getJson<Kept>(KV_WATCH)!.fails[TSLAX.mint]).toBeUndefined();
    // relisted later, with a new market that passes its floor: no "qualifies again" page, nothing to undo
    const m5 = getAddress("0x000000000000000000000000000000000000a005");
    w.h.chain.listed.push({ market: m5, kind: 1, feed: w.tsla, status: 0 });
    floor = new Map([[TSLAX.mint, pass], [AAPLON.mint, pass]]);
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    expect(w.h.alertLines().some((l) => /a (paused|delisted) stock qualifies again/.test(l))).toBe(false);
    // it fails again: paused after WATCH_FAILS failed checks, not before, with a delisting batch at the next bump
    floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    for (let i = 0; i < WATCH_FAILS - 1; i++) await w.run();
    expect(w.paused).toEqual([w.m1, w.m2]);
    await w.run();
    expect(w.paused).toEqual([w.m1, w.m2, m5]);
    const tsla = feedOf(stockEntry(TSLAX));
    expect(w.h.kv.getJson<Kept>(KV_WATCH)!.delisting[TSLAX.mint]!.id).toBe(delistOp(D.core.registry, { feedId: feedId(tsla) as Hex, stem: "TSLA", symbol: "TSLAx", proxy: tsla }, 1, 1).id);
  });

  test("a token that qualifies again after its delisting already ran is told as such: nothing to cancel or unpause", async () => {
    let floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    const w = watch({ floor: () => floor });
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    const kept = w.h.kv.getJson<{ delisting: Record<string, { id: Hex }> }>(KV_WATCH)!.delisting[TSLAX.mint]!;
    // the delisting ran; its markets are not retired yet
    w.h.chain.ops.set(kept.id, 1n);
    floor = new Map([[TSLAX.mint, pass], [AAPLON.mint, pass]]);
    for (let i = 0; i < WATCH_FAILS; i++) await w.run();
    expect(w.h.alertLines().some((l) => l.includes("a paused stock qualifies again"))).toBe(false);
    const ran = w.h.alertLines().find((l) => l.includes("a delisted stock qualifies again: TSLAx"))!;
    expect(ran).toContain(`its delisting already ran (operation ${kept.id})`);
    expect(ran).not.toContain("safe.ts");
    expect(pausedIn(w)).toEqual({});
  });

  test("a state from before the pauses were kept by market reads each paused token's markets now Active as paused", async () => {
    const floor = new Map([[TSLAX.mint, stale], [AAPLON.mint, pass]]);
    const w = watch({ floor: () => floor });
    w.h.kv.setJson(KV_WATCH, { fails: { [TSLAX.mint]: WATCH_FAILS }, paused: [TSLAX.mint], delisting: {} });
    await w.run();
    expect(w.paused).toEqual([]);
    expect(pausedIn(w)).toEqual({ [TSLAX.mint]: [w.m1.toLowerCase(), w.m2.toLowerCase()] });
  });
});

describe("readRelayedFeed: the chain's answer, against a read that failed", () => {
  const SET = getAddress("0x0000000000000000000000000000000000005e70");
  const FEED = getAddress("0x000000000000000000000000000000000000fe0d");
  const entry = stockEntry(TSLAX);
  /** eth_call answering as the set's own TSLAx feed, but `revert` reverts and `down` reaches no upstream. */
  const rpc = (o: { revert?: string; down?: string } = {}): Pick<BoundRpc, "call"> => ({
    call: (async (method: string, params: readonly unknown[] = []) => {
      if (method === "eth_getCode") return "0x6080";
      const { data, to } = params[0] as { data: Hex; to: Address };
      const fn = getAddress(to) === SET ? "predictFeed" : decodeFunctionData({ abi: relayedFeedAbi, data }).functionName;
      if (fn === o.down) throw new UpstreamsFailed("eth_call", [{ upstream: "fake", kind: "timeout", detail: "timed out" }]);
      if (fn === o.revert) throw new RpcError({ code: 3, message: "execution reverted" }, "fake");
      if (fn === "predictFeed") return encodeFunctionResult({ abi: signerSetAbi, functionName: "predictFeed", result: FEED });
      const result = fn === "owner" ? SET : fn === "source" ? entry.source : fn === "decimals" ? entry.decimals : entry.description;
      return encodeFunctionResult({ abi: relayedFeedAbi, functionName: fn as "owner", result: result as never });
    }) as BoundRpc["call"],
  });

  test("a view that reverts reads as missing; one no upstream answered throws, so no caller takes it for a feed that is not the set's", async () => {
    expect(await readRelayedFeed(rpc(), FEED, SET)).toEqual({ code: true, owner: SET, source: entry.source, decimals: entry.decimals, description: entry.description, predicted: FEED });
    expect((await readRelayedFeed(rpc({ revert: "owner" }), FEED, SET)).owner).toBeNull();
    expect((await readRelayedFeed(rpc({ revert: "predictFeed" }), FEED, SET)).predicted).toBeNull();
    for (const down of ["owner", "source", "decimals", "description", "predictFeed"]) await expect(readRelayedFeed(rpc({ down }), FEED, SET)).rejects.toBeInstanceOf(UpstreamsFailed);
  });
});

describe("liveListingChain.simulate: the chain's revert, against a call that did not read (E5 fix round 5)", () => {
  const live = (fail: Error | null) =>
    liveListingChain({
      rpc: { call: (async () => (fail ? Promise.reject(fail) : "0x")) as BoundRpc["call"] } as BoundRpc,
      chain: elysiumTestnet,
      registry: D.core.registry,
      timelock: D.core.timelock,
      factory: D.core.factory,
      signerSet: SET,
      multicall3: getAddress("0xcA11bde05977b3631167028862bE2a173976CA11"),
    });

  test("a revert fails the simulation with its reason; no upstream, a timeout or the run's abort throws instead", async () => {
    expect(await live(null).simulate(KEEPER, D.core.timelock, "0x")).toEqual({ ok: true });
    expect(await live(new RpcError({ code: 3, message: "execution reverted: BadFeed\nmore" }, "fake")).simulate(KEEPER, D.core.timelock, "0x")).toEqual({ ok: false, error: "execution reverted: BadFeed" });
    await expect(live(new UpstreamsFailed("eth_call", [{ upstream: "fake", kind: "timeout", detail: "timed out" }])).simulate(KEEPER, D.core.timelock, "0x")).rejects.toBeInstanceOf(UpstreamsFailed);
    await expect(live(new DOMException("no result within 300000 ms", "TimeoutError")).simulate(KEEPER, D.core.timelock, "0x")).rejects.toThrow("no result");
  });
});
