// /api/search, /api/runners, /api/poolvol and /api/poolapr against recorded fixtures (test/fixtures/tokens.json, from
// scripts/record-tokens.ts: GeckoTerminal, DexScreener and every on-chain read, from mainnet) and the indexer's
// recorded PONS/WETH swaps. Every answer parses with its route's schema. Nothing here calls out: an unrecorded URL or
// chain read fails the test.

import { describe, expect, test } from "bun:test";
import { ErrorBody, PoolAprResponse, PoolVolResponse, RunnersResponse, SearchResponse, routes } from "@sagitta/api-types";
import { ALWAYS_ON_FEEDS, MAINNET } from "@sagitta/config";
import { Indexer, openDb, silentLogger, UniswapV3Plugin, type Database } from "@sagitta/indexer";
import { encodeFunctionData, encodeFunctionResult, getAddress, parseAbi, type Address, type Hex } from "viem";
import { WindowLimiter } from "../src/api/ratelimit";
import { Memo } from "../src/api/memo";
import { Router } from "../src/api/router";
import { createLogger } from "../src/log";
import { SagittaApi, type ApiClient } from "../src/sagitta/context";
import { canonicalPools, HostLimit, indexedDepthEth, mainnetCatalog, NO_CANONICAL, NO_V3_POOL, RUNNERS_RESERVE, SEARCH_COST, SEARCH_UPSTREAM_PER_IP, tokenRoutes, upstreams, v4Pools, type Reader, type TokenServiceOptions } from "../src/sagitta/tokens";
import { v4MarketFactoryAbi, v4StateRootsAbi } from "@sagitta/sdk";
import { FakeUpstream, RecordedChain } from "../../indexer/test/fake-chain";
import { loadV3Fixture } from "../../indexer/test/fixtures";
import fixture from "./fixtures/tokens.json";
import { FIXTURE_TIME, fixtureCatalog } from "./tokens-fixture";

const ERC20 = parseAbi(["function symbol() view returns (string)", "function name() view returns (string)"]);
const quiet = createLogger({ level: "error", sink: () => {} });
const http = fixture.http as Record<string, unknown>;
const calls = fixture.calls as Record<string, Hex | null>;

const TSLA = "0x322F0929c4625eD5bAd873c95208D54E1c003b2d";
const WETH = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";
const PONS = "0x39dBED3a2bd333467115dE45665cC57F813C4571";
const PONS_POOL = "0x10CC6BD38112cAc182db90B6a71d8Bb5939526bA";
/** Trending, not a stock, not launched on Pons, no Chainlink feed: no badge, so not a runner. */
const CASHCAT = "0x020bfc650a365f8bb26819deaabf3e21291018b4";

/** Serves the recorded bodies; `fail` answers chosen URLs with an error; anything unrecorded throws. */
function fakeFetch(o: { fail?: (url: string) => number | null } = {}) {
  const seen: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const status = o.fail?.(url) ?? null;
    if (status) return new Response(JSON.stringify({ error: "nope" }), { status });
    if (!(url in http)) throw new Error(`live call in a test: ${url}`);
    return new Response(JSON.stringify(http[url]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { f, seen };
}

/** The recorded chain: each call answers as recorded; an unrecorded one fails the test. */
const reader: Reader = async (cs) =>
  cs.map((c) => {
    const k = `${c.target.toLowerCase()}:${c.data}`;
    if (!(k in calls)) throw new Error(`unrecorded chain read ${k.slice(0, 80)}`);
    return calls[k] ?? null;
  });

function serve(o: TokenServiceOptions & { db?: Database | null; client?: ApiClient | null; now?: () => number; limiter?: WindowLimiter } = {}) {
  const api = new SagittaApi({
    db: () => o.db ?? null,
    deployment: null,
    chainId: MAINNET.id,
    client: o.client ?? null,
    memo: new Memo(),
    log: quiet,
    hypeUsd: o.client ? { feed: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9", decimals: 8, staleS: null } : null,
    ...(o.now ? { now: o.now } : {}),
    ...(o.limiter ? { limiter: o.limiter } : {}),
  });
  const router = new Router(quiet);
  tokenRoutes(router, api, { reader, catalog: fixtureCatalog(), ...o });
  return async (path: string) => {
    const res = await router.handle(new Request(`http://box${path}`), "127.0.0.1");
    return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as unknown };
  };
}

describe("/api/runners", () => {
  test("stocks, majors and Pons coins, each classified on chain, with what it takes to trade or list it", async () => {
    const { f, seen } = fakeFetch();
    const get = serve({ upstreams: upstreams(f) });
    const r = await get("/api/runners");
    expect(r.status).toBe(200);
    expect(r.cache).toBe(routes.getRunners.cache);
    const body = RunnersResponse.parse(r.body);
    expect(body.error).toBeUndefined();
    const by = new Map(body.runners.map((x) => [x.mint.toLowerCase(), x]));
    // a stock: its Chainlink feed, ready for a Feed listing
    expect(by.get(TSLA.toLowerCase())).toMatchObject({ badge: "stock", category: "stock", feed: "0x4A1166a659A55625345e9515b32adECea5547C38", listable: null, launchpad: false });
    // a major: ETH/USD for WETH
    expect(by.get(WETH.toLowerCase())).toMatchObject({ badge: "major", category: "crypto", feed: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9", listable: null });
    // a Pons V1 coin: its canonical 1% coin/WETH pool
    expect(by.get(PONS.toLowerCase())).toMatchObject({ badge: "launchpad", launchpad: true, feed: null, listable: { id: PONS_POOL, venue: "uniswap-v3", quote: "WETH" }, venue_hint: "uniswap-v3" });
    // a Pons V2 coin graduated into a v4 pool: badged, not listable yet, and says why
    const v2 = body.runners.find((x) => x.badge === "launchpad" && x.listable === null)!;
    expect(v2.reason).toContain("v4 pool");
    // trending but none of the three: left out
    expect(by.has(CASHCAT)).toBe(false);
    // stocks lead, then majors, then Pons coins; ranks follow the order
    const order = body.runners.map((x) => x.badge);
    expect(order.indexOf("major")).toBeGreaterThan(order.lastIndexOf("stock"));
    expect(order.indexOf("launchpad")).toBeGreaterThan(order.lastIndexOf("major"));
    expect(body.runners.map((x) => x.rank)).toEqual(body.runners.map((_, i) => i + 1));
    // trending once, the listed tokens once; a second call is the memo's
    const before = seen.length;
    await get("/api/runners");
    expect(seen.length).toBe(before);
  });

  test("a WETH donation to a coin's pool does not raise its listable TVL above what the data service reports", async () => {
    const usd = { readContract: async () => [1n, 2_000n * 10n ** 8n, 0n, 1n, 1n] } as unknown as ApiClient;
    const wethHeld = (wei: bigint): Reader => async (cs) => {
      const out = await reader(cs);
      return cs.map((c, i) => (c.target.toLowerCase() === WETH.toLowerCase() && c.data.startsWith("0x70a08231") ? (`0x${wei.toString(16).padStart(64, "0")}` as Hex) : out[i]!));
    };
    const strip = async (wei: bigint) => RunnersResponse.parse((await serve({ upstreams: upstreams(fakeFetch().f), client: usd, reader: wethHeld(wei) })("/api/runners")).body).runners;
    // coins whose TVL is the data service's figure (below the cap a million WETH would set)
    const reported = (await strip(10n ** 24n)).filter((r) => (r.listable?.tvl ?? 0) > 4_000 && r.listable!.tvl < 4_000_000_000);
    expect(reported.length).toBeGreaterThan(0);
    const donated = new Map((await strip(10n ** 30n)).map((r) => [r.mint, r.listable?.tvl]));
    for (const r of reported) expect(donated.get(r.mint)).toBe(r.listable!.tvl);
    // the live WETH only ever lowers it: a pool holding 1 WETH reads as $4,000 deep at most
    const drained = new Map((await strip(10n ** 18n)).map((r) => [r.mint, r.listable?.tvl]));
    for (const r of reported) expect(drained.get(r.mint)).toBe(4_000);
  });

  test("before a factory exists the canonical-pool rule is applied here: the coin's designation, else its only tier", async () => {
    const c = { ...fixtureCatalog(), marketFactory: null };
    const P = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
    const coins = [P(0xa1), P(0xa2), P(0xa3), P(0xa4)];
    // coin → its pools by fee tier, and what its liquidityPool() answers
    const tiers: Record<string, Record<number, Address>> = { [coins[0]!]: { 10_000: P(1), 3_000: P(2) }, [coins[1]!]: { 10_000: P(3), 3_000: P(4) }, [coins[2]!]: { 3_000: P(5) }, [coins[3]!]: {} };
    const own: Record<string, Address> = { [coins[1]!]: P(4) };
    const word = (a: Address | undefined) => (a ? (`0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex) : null);
    const fake: Reader = async (cs) =>
      cs.map((x) => {
        for (const coin of coins) {
          for (const fee of [10_000, 3_000, 500, 100]) {
            if (x.data === encodeFunctionData({ abi: parseAbi(["function getPool(address,address,uint24) view returns (address)"]), functionName: "getPool", args: [coin, c.weth, fee] })) return word(tiers[coin]![fee]) ?? (`0x${"0".repeat(64)}` as Hex);
          }
          if (x.target === coin) return word(own[coin]);
        }
        return `0x${"0".repeat(64)}` as Hex;
      });
    const got = await canonicalPools(fake, c, coins);
    expect(got.get(coins[0]!.toLowerCase())).toMatchObject({ pool: null, why: NO_CANONICAL });
    expect(got.get(coins[1]!.toLowerCase())).toMatchObject({ pool: P(4), why: null });
    expect(got.get(coins[2]!.toLowerCase())).toMatchObject({ pool: P(5), why: null });
    expect(got.get(coins[3]!.toLowerCase())).toMatchObject({ pool: null, why: NO_V3_POOL });
  });

  test("a coin with no V3 pool lists on the Uniswap v4 pool version 2's factory names, with that pool's oracle", async () => {
    const P = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
    const [F, ROOTS, ORACLE, LISTS, REFUSED] = [P(0xf4), P(0xb2), P(0xcc), P(0xa1), P(0xa2)];
    const c = { ...fixtureCatalog(), v4Factory: F };
    const key = { currency0: P(0), currency1: LISTS, fee: 10_000, tickSpacing: 200, hooks: P(0) };
    const fake: Reader = async (cs) =>
      cs.map((x) => {
        if (x.target === F && x.data === encodeFunctionData({ abi: v4MarketFactoryAbi, functionName: "roots" })) return encodeFunctionResult({ abi: v4MarketFactoryAbi, functionName: "roots", result: ROOTS });
        if (x.target === F && x.data === encodeFunctionData({ abi: v4MarketFactoryAbi, functionName: "canonicalV4", args: [LISTS] })) return encodeFunctionResult({ abi: v4MarketFactoryAbi, functionName: "canonicalV4", result: [key, false] });
        if (x.target === ROOTS) return encodeFunctionResult({ abi: v4StateRootsAbi, functionName: "poolOracle", result: ORACLE });
        return null; // the factory refuses the other coin
      });
    const got = await v4Pools(fake, c, [LISTS, REFUSED]);
    expect(got.get(LISTS.toLowerCase())).toEqual({ oracle: ORACLE, quote: P(0) });
    expect(got.has(REFUSED.toLowerCase())).toBe(false);
    expect((await v4Pools(fake, { ...c, v4Factory: null }, [LISTS])).size).toBe(0);
  });

  test("cat narrows to one badge", async () => {
    const get = serve({ upstreams: upstreams(fakeFetch().f) });
    const stocks = RunnersResponse.parse((await get("/api/runners?cat=stonk")).body).runners;
    expect(stocks.length).toBe(3);
    expect(stocks.every((x) => x.badge === "stock")).toBe(true);
    const pons = RunnersResponse.parse((await get("/api/runners?cat=meme")).body).runners;
    expect(pons.length).toBeGreaterThan(0);
    expect(pons.every((x) => x.badge === "launchpad")).toBe(true);
    expect(RunnersResponse.parse((await get("/api/runners?cat=major")).body).runners.map((x) => x.symbol)).toEqual(["WETH", "cbBTC"]);
  });

  test("an upstream outage with nothing held is an empty strip with a reason, not an error", async () => {
    const get = serve({ upstreams: upstreams(fakeFetch({ fail: () => 503 }).f) });
    const r = await get("/api/runners");
    expect(r.status).toBe(200);
    const body = RunnersResponse.parse(r.body);
    expect(body.runners).toEqual([]);
    expect(body.error).toContain("503");
  });
});

describe("/api/search", () => {
  test("a name finds the real Pons coin and its namesake, told apart on chain", async () => {
    const get = serve({ upstreams: upstreams(fakeFetch().f) });
    const r = await get("/api/search?q=pons");
    expect(r.cache).toBe(routes.getSearch.cache);
    const body = SearchResponse.parse(r.body);
    const real = body.tokens.find((t) => t.mint.toLowerCase() === PONS.toLowerCase())!;
    expect(real).toMatchObject({ symbol: "PONS", launchpad: true, verified: true, category: "memecoin" });
    const namesakes = body.tokens.filter((t) => t.symbol === "PONS" && t.mint.toLowerCase() !== PONS.toLowerCase());
    expect(namesakes.length).toBeGreaterThan(0);
    expect(namesakes.every((t) => !t.launchpad)).toBe(true);
    // biggest 24 h volume first
    const vols = body.tokens.map((t) => t.vol24 ?? -1);
    expect(vols).toEqual([...vols].sort((a, b) => b - a));
  });

  test("a ticker finds the Robinhood stock token, classified by the StockFactory", async () => {
    const get = serve({ upstreams: upstreams(fakeFetch().f) });
    const body = SearchResponse.parse((await get("/api/search?q=tsla")).body);
    expect(body.tokens[0]).toMatchObject({ mint: TSLA, symbol: "TSLA", category: "stock" });
    // a token that only calls itself a TSLA is not a stock
    expect(body.tokens.filter((t) => t.category === "stock").map((t) => t.mint)).toEqual([TSLA]);
    expect(SearchResponse.parse((await get("/api/search?q=tsla&cat=stonk")).body).tokens.map((t) => t.mint)).toEqual([TSLA]);
  });

  test("GeckoTerminal down: DexScreener answers, and the chain still decides", async () => {
    const { f, seen } = fakeFetch({ fail: (u) => (u.includes("geckoterminal") ? 429 : null) });
    const get = serve({ upstreams: upstreams(f) });
    const body = SearchResponse.parse((await get("/api/search?q=cash")).body);
    expect(seen.some((u) => u.includes("dexscreener"))).toBe(true);
    expect(body.error).toBeUndefined();
    // DexScreener's own matches for "cash", each read on chain
    expect(body.tokens.map((t) => t.mint)).toContain("0xE849e500FDC670feF937c7A065972fF5FC49D8cA");
    expect(body.tokens.every((t) => t.symbol === "CASH" && t.verified)).toBe(true);
  });

  test("every source failing is a 503, held briefly, never a cached empty answer: the next search after the limit resets finds the tokens", async () => {
    let t = 0;
    let down = true;
    const { f, seen } = fakeFetch({ fail: (u) => (down && u.includes("dexscreener") ? 503 : null) });
    const up = upstreams(f, () => t);
    // spend the searches' share of GeckoTerminal's budget
    for (let i = 0; i < 25 - RUNNERS_RESERVE; i++) up.gt.take(RUNNERS_RESERVE);
    const get = serve({ upstreams: up, now: () => t });
    const first = await get("/api/search?q=pons");
    expect(first.status).toBe(503);
    expect(first.cache).toBe("no-store");
    expect((first.body as { error: string }).error).toContain("token search is unavailable right now");
    // the same search a moment later is answered from the hold: no source is asked again
    const asked = seen.length;
    t = 5_000;
    expect((await get("/api/search?q=pons")).status).toBe(503);
    expect(seen.length).toBe(asked);
    // a minute later, with DexScreener still down, GeckoTerminal answers and nothing empty was kept
    t = 61_000;
    const second = SearchResponse.parse((await get("/api/search?q=pons")).body);
    expect(second.error).toBeUndefined();
    expect(second.tokens.some((x) => x.mint.toLowerCase() === PONS.toLowerCase())).toBe(true);
    down = false;
  });

  test("searches are charged to the caller's IP: past the budget, 429 with Retry-After", async () => {
    const limiter = new WindowLimiter({ windowMs: 10_000, max: 2 * SEARCH_COST });
    const get = serve({ upstreams: upstreams(fakeFetch().f), limiter });
    expect((await get("/api/search?q=pons")).status).toBe(200);
    expect((await get("/api/search?q=tsla")).status).toBe(200);
    const third = await get("/api/search?q=cash");
    expect(third.status).toBe(429);
  });

  test("one caller's new searches reach the sources at most SEARCH_UPSTREAM_PER_IP times a minute; held ones are free", async () => {
    const get = serve({ upstreams: upstreams(fakeFetch().f) });
    expect((await get("/api/search?q=pons")).status).toBe(200);
    // queries the recorded sources do not know fail there (503), but each still went to them
    for (let i = 1; i < SEARCH_UPSTREAM_PER_IP; i++) expect((await get(`/api/search?q=new${i}`)).status).not.toBe(429);
    const over = await get("/api/search?q=another");
    expect(over.status).toBe(429);
    // a search already held is answered
    expect((await get("/api/search?q=pons")).status).toBe(200);
  });

  test("a flood of searches cannot take the strip's share of GeckoTerminal: runners still refresh", async () => {
    const { f } = fakeFetch({ fail: (u) => (u.includes("/search") ? 500 : null) });
    const get = serve({ upstreams: upstreams(f) });
    for (let i = 0; i < 30; i++) await get(`/api/search?q=flood${i}`);
    const r = RunnersResponse.parse((await get("/api/runners")).body);
    expect(r.error).toBeUndefined();
    expect(r.runners.length).toBeGreaterThan(5);
  });

  test("symbols and names are cleaned the SDK's way: controls, bidi overrides and zero-widths never reach a client", async () => {
    const sym = encodeFunctionResult({ abi: ERC20, functionName: "symbol", result: "PO\u202eNS\u0000" });
    const name = encodeFunctionResult({ abi: ERC20, functionName: "name", result: "Po\u200bns\u2066 \u0007coin" });
    const tricked: Reader = async (cs) => {
      const out = await reader(cs);
      return cs.map((c, i) => (c.target.toLowerCase() !== PONS.toLowerCase() ? out[i]! : c.data === "0x95d89b41" ? sym : c.data === "0x06fdde03" ? name : out[i]!));
    };
    const get = serve({ upstreams: upstreams(fakeFetch().f), reader: tricked });
    const hit = SearchResponse.parse((await get("/api/search?q=pons")).body).tokens.find((t) => t.mint.toLowerCase() === PONS.toLowerCase())!;
    expect(hit.symbol).toBe("PONS");
    expect(hit.name).toBe("Pons coin");
    const strip = RunnersResponse.parse((await get("/api/runners")).body).runners.find((r) => r.mint.toLowerCase() === PONS.toLowerCase())!;
    expect(strip.symbol).toBe("PONS");
    expect(strip.name).toBe("Pons coin");
  });

  test("under two characters answers nothing and calls nobody", async () => {
    const { f, seen } = fakeFetch();
    const get = serve({ upstreams: upstreams(f) });
    expect(SearchResponse.parse((await get("/api/search?q=p")).body).tokens).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("each host has a rate limit; past it a call fails at once", () => {
    let t = 0;
    const l = new HostLimit("GeckoTerminal", 2, 60_000, () => t);
    l.take();
    l.take();
    expect(() => l.take()).toThrow("over its share of 2 calls a minute");
    t = 60_000;
    expect(() => l.take()).not.toThrow();
  });

  test("the mainnet catalog: WETH and cbBTC are majors, USDG a stable, the stock tokens priced by their feeds", () => {
    const c = mainnetCatalog(null, FIXTURE_TIME);
    expect(c.majors.get(WETH.toLowerCase())).toBe("0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9");
    expect(c.majors.has("0xcec185eb182c47d1ba1efc84e6959e18cd620be4")).toBe(true);
    expect(c.stables.has("0x5fc5360d0400a0fd4f2af552add042d716f1d168")).toBe(true);
    expect(c.stockFeeds.get(TSLA.toLowerCase())).toBe("0x4A1166a659A55625345e9515b32adECea5547C38");
    expect(c.ponsFactories).toHaveLength(4);
    // "24/7 only": once TSLA's around-the-clock feed has 30 days of rounds, the token is priced by it alone
    const later = mainnetCatalog(null, ALWAYS_ON_FEEDS.find((a) => a.key === "TSLA247")!.eligibleAt);
    expect(later.stockFeeds.get(TSLA.toLowerCase())).toBe("0x39eDf5ef54150A30d2C4F1b982FbB8f93050BC37");
  });
});

describe("/api/poolvol and /api/poolapr, from the indexer", async () => {
  // the recorded PONS/WETH swaps, indexed by the Uniswap V3 plugin, as the box's indexer would
  const fx = loadV3Fixture();
  const db = openDb();
  const plugin = new UniswapV3Plugin();
  const ix = new Indexer({ db, upstreams: [new FakeUpstream(new RecordedChain(fx.headers, fx.logs, Number(fx.range.toBlock) + 25), { name: "official" })], log: silentLogger });
  ix.use(plugin);
  plugin.addPool({ address: fx.pool.address, coin: fx.pool.coin, token0: fx.pool.token0, token1: fx.pool.token1, fee: fx.pool.fee, coinDecimals: fx.pool.coinDecimals, startBlock: Number(fx.range.fromBlock), symbol: fx.pool.symbol, tickSpacing: fx.pool.tickSpacing });
  await ix.syncToHead();
  const now = (fx.headers.at(-1)!.timestamp + 60) * 1000;
  const swapsEth = fx.logs.length > 0;
  // Chainlink ETH/USD at $2,000, and the pool holding 10 WETH and 2,000,000 PONS
  const client = { readContract: async () => [1n, 2_000n * 10n ** 8n, 0n, BigInt(now / 1000), 1n] } as unknown as ApiClient;
  // the pool's live balances, which a test can inflate (a donation) or shrink
  const held = { weth: 10_000n * 10n ** 18n, coin: 10n ** 12n * 10n ** 18n };
  const balances: Reader = async (cs) => cs.map((c) => `0x${(c.target.toLowerCase() === fx.pool.coin.toLowerCase() ? held.coin : held.weth).toString(16).padStart(64, "0")}` as Hex);
  const fresh = () => serve({ db, client, reader: balances, now: () => now });
  const get = fresh();
  const depthUsd = indexedDepthEth(db, fx.pool.address)! * 2_000;

  test("24 h volume is the indexed WETH leg in USD; liquidity is the indexed depth, never above the live balances", async () => {
    const r = await get(`/api/poolvol?ids=${fx.pool.address},0x0000000000000000000000000000000000000bad`);
    expect(r.cache).toBe(routes.getPoolVol.cache);
    const body = PoolVolResponse.parse(r.body);
    const ours = body[fx.pool.address as Address]!;
    expect(swapsEth).toBe(true);
    expect(ours.vol24).toBeGreaterThan(0);
    expect(depthUsd).toBeGreaterThan(0);
    expect(ours.liq).toBeCloseTo(depthUsd, 0);
    expect(body[getAddress("0x0000000000000000000000000000000000000bad")]).toEqual({ vol24: null, liq: null });
  });

  test("rule zero: a donation to the pool raises neither liquidity nor TVL; a drained pool lowers them", async () => {
    const before = PoolVolResponse.parse((await fresh()(`/api/poolvol?ids=${fx.pool.address}`)).body)[fx.pool.address as Address]!.liq;
    const tvlBefore = PoolAprResponse.parse((await fresh()(`/api/poolapr?id=${fx.pool.address}`)).body).tvl;
    held.weth *= 1_000n;
    held.coin *= 1_000n;
    expect(PoolVolResponse.parse((await fresh()(`/api/poolvol?ids=${fx.pool.address}`)).body)[fx.pool.address as Address]!.liq).toBe(before);
    expect(PoolAprResponse.parse((await fresh()(`/api/poolapr?id=${fx.pool.address}`)).body).tvl).toBe(tvlBefore);
    // the live balance is a cap: a nearly empty pool reads as nearly empty
    held.weth = 10n ** 18n;
    held.coin = 0n;
    expect(PoolVolResponse.parse((await fresh()(`/api/poolvol?ids=${fx.pool.address}`)).body)[fx.pool.address as Address]!.liq).toBeCloseTo(2_000, 0);
    held.weth = 10_000n * 10n ** 18n;
    held.coin = 10n ** 12n * 10n ** 18n;
  });

  test("fee APRs from the same numbers; a pool the indexer does not hold is a 404", async () => {
    const r = await get(`/api/poolapr?id=${fx.pool.address}`);
    expect(r.status).toBe(200);
    const body = PoolAprResponse.parse(r.body);
    expect(body.feeRate).toBe(0.01);
    expect(body.day).toBeGreaterThan(0);
    expect(body.week).toBeGreaterThan(0);
    expect(body.week).toBeLessThan(body.day); // one day of trades spread over the week
    const missing = await get("/api/poolapr?id=0x0000000000000000000000000000000000000bad");
    expect(missing.status).toBe(404);
    expect(ErrorBody.parse(missing.body).error).toBe("pool not found");
  });

  test("bad ids are a 400", async () => {
    expect((await get("/api/poolvol?ids=nope")).status).toBe(400);
    expect((await get(`/api/poolvol?ids=${Array.from({ length: 21 }, () => fx.pool.address).join(",")}`)).status).toBe(400);
  });
});
