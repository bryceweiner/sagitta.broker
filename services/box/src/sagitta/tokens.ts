// /api/search, /api/runners, /api/poolvol and /api/poolapr.
// - Sources: GeckoTerminal's `robinhood` network first, DexScreener when it fails or finds nothing. Neither
//   is trusted on what a token is: every address is read on chain before it is served. A token whose
//   ERC-20 reads fail is dropped; `verified` says its on-chain symbol matches the source's.
// - What a token is comes from the chain alone: a Robinhood stock when StockFactory.tokenAddress(token.uid()) is the
//   token (the factory's own listing check); a Pons coin when a Pons factory's getLaunchedToken(token) names it (both V1
//   factories and both V2 stacks); a major when a Chainlink crypto feed on the chain prices it (WETH, cbBTC); a stable
//   when @sagitta/config lists it. Runners keep the first three only (`badge`).
// - Each runner carries what /new needs to list it: a Pons coin's canonical coin/WETH V3 pool as the market factory
//   reports it (`listable`), a stock's or a major's Chainlink feed (`feed`), and the market already open on it.
// - /api/poolvol and /api/poolapr come from the indexer's own swaps (the Uniswap V3 plugin indexes each Pool market's
//   pool) priced with Chainlink ETH/USD; liquidity is the pool's balances valued at its last indexed trade. A pool
//   the indexer does not hold reads as unknown (poolvol) or 404 (poolapr).
// - On any chain but mainnet there is no market data service, so search and runners read the deployment record's
//   catalog (its coins, stock tokens and WETH), still classified on chain.
// Upstream calls go through a per-host rate limit and the box memo. A search that fails at every source with
// nothing held answers 503 with Retry-After, and the same search is answered so, without asking again, for
// SEARCH_FAIL_MS; a search that must reach the sources counts against the caller's own SEARCH_UPSTREAM_PER_IP a minute,
// so one caller cannot spend everyone's share of a source. /api/runners, read by every page, answers 200
// with an empty list and `error`.

import {
  POOLVOL_MAX,
  PoolAprQuery,
  PoolVolQuery,
  RunnersQuery,
  SearchQuery,
  routes,
  type Cat,
  type Category,
  type PoolAprResponse,
  type PoolVolResponse,
  type Runner,
  type RunnersResponse,
  type SearchHit,
  type SearchResponse,
} from "@sagitta/api-types";
import { CHAINLINK_FEEDS, DEXSCREENER_CHAIN, FEED_TOKEN_OF, GECKOTERMINAL_NETWORK, launchFeedsAt, MAINNET, PONS, QUOTE_TOKENS, STOCK_TOKENS, STOCKS, TOKENS, UNISWAP } from "@sagitta/config";
import { poolCandles, poolSummary24h, type Database } from "@sagitta/indexer";
import { cleanName, cleanSymbol, marketFactoryAbi, v4MarketFactoryAbi, v4StateRootsAbi } from "@sagitta/sdk";
import { decodeFunctionResult, encodeFunctionData, getAddress, multicall3Abi, parseAbi, type Address, type Hex } from "viem";
import { HttpError, json } from "../api/http";
import { ipKey, WindowLimiter } from "../api/ratelimit";
import { publicError } from "../secret";
import type { Router } from "../api/router";
import type { ApiDeployment, SagittaApi } from "./context";
import { parseQuery, PIN, price } from "./reads";
import { onElysium } from "./arena";

/**
 * The answer to a coin search or the runners on Elysium: no coin lists there, and this module reads another chain's token
 * data (its GeckoTerminal and DexScreener networks), so neither route serves it.
 */
export const COIN_SEARCH_REFUSED = "no coin search on Elysium: no coin lists here, and every market (a stock token's or a crypto feed's) is in /api/markets";

export const GECKOTERMINAL = "https://api.geckoterminal.com/api/v2";
export const DEXSCREENER = "https://api.dexscreener.com";

/** Most hits a search returns. */
const SEARCH_LIMIT = 8;
/** Most runners in the strip. */
const RUNNERS_CAP = 50;
/** Most addresses a search classifies on chain. */
const CLASSIFY_CAP = 40;
/** Fee tiers the market factory may name a canonical pool in, most common for coins first. */
const TIERS = [10_000, 3_000, 500, 100] as const;

const lc = (a: string) => a.toLowerCase();
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x !== "" && Number.isFinite(Number(x)) ? Number(x) : null);
const str = (x: unknown): string => (typeof x === "string" ? x.trim() : "");
const isAddr = (x: unknown): x is Address => typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x);
const round = (x: number | null, dp: number) => (x === null ? null : Number(x.toFixed(dp)));

// ───────────── upstream HTTP ─────────────

/**
 * At most `max` calls per `windowMs` to one host; past it a call fails at once (the memo serves what it holds). A
 * caller that passes `reserve` stops that many calls short, so the strip's refreshes keep a share searches can't use.
 */
export class HostLimit {
  readonly #at: number[] = [];
  constructor(
    readonly name: string,
    readonly max: number,
    readonly windowMs = 60_000,
    readonly now: () => number = Date.now,
  ) {}
  take(reserve = 0): void {
    const t = this.now();
    while (this.#at.length && t - this.#at[0]! >= this.windowMs) this.#at.shift();
    if (this.#at.length >= this.max - reserve) throw new Error(`${this.name}: over its share of ${this.max} calls a minute, using what is cached`);
    this.#at.push(t);
  }
}

export interface Upstreams {
  readonly fetch: typeof fetch;
  /** GeckoTerminal's free tier allows 30 calls a minute; DexScreener's search 300. */
  readonly gt: HostLimit;
  readonly ds: HostLimit;
}

export function upstreams(f: typeof fetch = globalThis.fetch.bind(globalThis), now: () => number = Date.now): Upstreams {
  return { fetch: f, gt: new HostLimit("GeckoTerminal", 25, 60_000, now), ds: new HostLimit("DexScreener", 60, 60_000, now) };
}

/** What one search costs against the caller's per-IP chain-read budget (config.ts CHAIN_READS), in upstream calls. */
export const SEARCH_COST = 3;

/** A search that failed at every source is answered 503 for this long without asking them again. */
export const SEARCH_FAIL_MS = 15_000;
/** Searches one caller (its rate-limit key) may send to the sources a minute; a search already held costs none. */
export const SEARCH_UPSTREAM_PER_IP = 5;

/** GeckoTerminal calls a search may not use: kept for /api/runners and its listed tokens. */
export const RUNNERS_RESERVE = 10;

async function getJson(u: Upstreams, limit: HostLimit, url: string, reserve = 0): Promise<unknown> {
  limit.take(reserve);
  const r = await u.fetch(url, { headers: { accept: "application/json", "user-agent": "sagitta-box (+https://sagitta.broker)" }, signal: AbortSignal.timeout(8_000) });
  if (!r.ok) throw new Error(`${limit.name} answered ${r.status}`);
  return r.json();
}

/** One token as a source reports it, before the chain is asked what it is. */
export interface Row {
  readonly address: Address;
  readonly symbol: string;
  readonly name: string;
  readonly logo: string | null;
  readonly price: number | null;
  readonly mc: number | null;
  readonly liq: number | null;
  readonly vol24: number | null;
  readonly chg24: number | null;
  /** The source's busiest pool for the token, and that pool's USD reserves. */
  readonly pool: Address | null;
  readonly poolUsd: number | null;
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json => (x && typeof x === "object" ? (x as Json) : {});
const logoOf = (x: unknown) => (typeof x === "string" && /^https?:\/\//.test(x) && !x.includes("missing") ? x : null);

/** Fold rows for the same token: the first (busiest) keeps its identity and price; volume and liquidity add up. */
export function mergeRows(rows: readonly Row[]): Row[] {
  const by = new Map<string, Row>();
  for (const r of rows) {
    const k = lc(r.address);
    const cur = by.get(k);
    if (!cur) {
      by.set(k, r);
      continue;
    }
    const add = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : a + b);
    by.set(k, { ...cur, vol24: add(cur.vol24, r.vol24), liq: add(cur.liq, r.liq), mc: cur.mc ?? r.mc, logo: cur.logo ?? r.logo, price: cur.price ?? r.price, chg24: cur.chg24 ?? r.chg24 });
  }
  return [...by.values()];
}

/** GeckoTerminal pools (trending or search) as rows: each pool's base token, and its quote token when `quotes` says so. */
export function gtPoolRows(body: unknown, o: { quotes?: (t: { symbol: string; name: string }) => boolean } = {}): Row[] {
  const b = obj(body);
  const tokens = new Map<string, Json>();
  for (const t of Array.isArray(b.included) ? b.included : []) {
    const a = obj(obj(t).attributes);
    if (isAddr(a.address)) tokens.set(lc(a.address), a);
  }
  const idAddr = (rel: unknown) => {
    const id = str(obj(obj(rel).data).id);
    const a = id.slice(id.indexOf("_") + 1);
    return isAddr(a) ? a : null;
  };
  const out: Row[] = [];
  for (const p of Array.isArray(b.data) ? b.data : []) {
    const pa = obj(obj(p).attributes);
    const rel = obj(obj(p).relationships);
    const pool = isAddr(pa.address) ? getAddress(pa.address) : null;
    const vol = num(obj(pa.volume_usd).h24);
    const res = num(pa.reserve_in_usd);
    const sides: [unknown, "base" | "quote"][] = [[rel.base_token, "base"], [rel.quote_token, "quote"]];
    for (const [r, which] of sides) {
      const addr = idAddr(r);
      if (!addr) continue;
      const t = tokens.get(lc(addr)) ?? {};
      const symbol = str(t.symbol) || addr.slice(0, 6);
      const name = str(t.name) || symbol;
      if (which === "quote" && !o.quotes?.({ symbol, name })) continue;
      out.push({
        address: getAddress(addr),
        symbol,
        name,
        logo: logoOf(t.image_url),
        price: num(which === "base" ? pa.base_token_price_usd : pa.quote_token_price_usd),
        mc: which === "base" ? (num(pa.market_cap_usd) ?? num(pa.fdv_usd)) : null,
        liq: res,
        vol24: vol,
        chg24: which === "base" ? round(num(obj(pa.price_change_percentage).h24), 2) : null,
        pool,
        poolUsd: res,
      });
    }
  }
  return out;
}

/** GeckoTerminal tokens/multi (with top_pools) as rows. */
export function gtTokenRows(body: unknown): Row[] {
  const b = obj(body);
  const pools = new Map<string, Json>();
  for (const p of Array.isArray(b.included) ? b.included : []) pools.set(str(obj(p).id), obj(obj(p).attributes));
  const out: Row[] = [];
  for (const t of Array.isArray(b.data) ? b.data : []) {
    const a = obj(obj(t).attributes);
    if (!isAddr(a.address)) continue;
    const topId = str(obj((obj(obj(obj(t).relationships).top_pools).data as unknown[] | undefined)?.[0]).id);
    const top = pools.get(topId) ?? {};
    out.push({
      address: getAddress(a.address),
      symbol: str(a.symbol),
      name: str(a.name) || str(a.symbol),
      logo: logoOf(a.image_url),
      price: num(a.price_usd),
      mc: num(a.market_cap_usd) ?? num(a.fdv_usd),
      liq: num(a.total_reserve_in_usd),
      vol24: num(obj(a.volume_usd).h24),
      chg24: round(num(obj(top.price_change_percentage).h24), 2),
      pool: isAddr(top.address) ? getAddress(top.address) : null,
      poolUsd: num(top.reserve_in_usd),
    });
  }
  return out;
}

/** DexScreener search pairs on this chain as rows: base tokens, and quote tokens that match the query. */
export function dsRows(body: unknown, q: string): Row[] {
  const k = q.toLowerCase();
  const out: Row[] = [];
  for (const p of Array.isArray(obj(body).pairs) ? (obj(body).pairs as unknown[]) : []) {
    const x = obj(p);
    if (x.chainId !== DEXSCREENER_CHAIN) continue;
    const pool = isAddr(x.pairAddress) ? getAddress(x.pairAddress) : null;
    const vol = num(obj(x.volume).h24);
    const liq = num(obj(x.liquidity).usd);
    for (const which of ["baseToken", "quoteToken"] as const) {
      const t = obj(x[which]);
      if (!isAddr(t.address)) continue;
      const symbol = str(t.symbol).slice(0, 24);
      const name = str(t.name).slice(0, 64) || symbol;
      if (which === "quoteToken" && !(symbol.toLowerCase().includes(k) || name.toLowerCase().includes(k))) continue;
      const base = which === "baseToken";
      out.push({
        address: getAddress(t.address),
        symbol,
        name,
        logo: base ? logoOf(obj(x.info).imageUrl) : null,
        price: base ? num(x.priceUsd) : null,
        mc: base ? (num(x.marketCap) ?? num(x.fdv)) : null,
        liq,
        vol24: vol,
        chg24: base ? round(num(obj(x.priceChange).h24), 2) : null,
        pool,
        poolUsd: liq,
      });
    }
  }
  return out;
}

const NET = GECKOTERMINAL_NETWORK;
export const gt = {
  trending: async (u: Upstreams) => gtPoolRows(await getJson(u, u.gt, `${GECKOTERMINAL}/networks/${NET}/trending_pools?include=base_token,quote_token&page=1`)),
  search: async (u: Upstreams, q: string) => {
    const k = q.toLowerCase();
    const match = (t: { symbol: string; name: string }) => t.symbol.toLowerCase().includes(k) || t.name.toLowerCase().includes(k);
    const rows = gtPoolRows(await getJson(u, u.gt, `${GECKOTERMINAL}/search/pools?query=${encodeURIComponent(q)}&network=${NET}&include=base_token,quote_token`, RUNNERS_RESERVE), { quotes: match });
    return rows.filter(match);
  },
  /** USD reserves of specific pools (pools/multi, 30 a call), for a listable pool's TVL. */
  poolReserves: async (u: Upstreams, pools: readonly Address[]) => {
    const out = new Map<string, number>();
    for (let i = 0; i < pools.length; i += 30) {
      const b = obj(await getJson(u, u.gt, `${GECKOTERMINAL}/networks/${NET}/pools/multi/${pools.slice(i, i + 30).join(",")}`));
      for (const p of Array.isArray(b.data) ? b.data : []) {
        const a = obj(obj(p).attributes);
        const usd = num(a.reserve_in_usd);
        if (isAddr(a.address) && usd !== null) out.set(lc(a.address), usd);
      }
    }
    return out;
  },
  tokens: async (u: Upstreams, addrs: readonly Address[]) => {
    const out: Row[] = [];
    for (let i = 0; i < addrs.length; i += 30) out.push(...gtTokenRows(await getJson(u, u.gt, `${GECKOTERMINAL}/networks/${NET}/tokens/multi/${addrs.slice(i, i + 30).join(",")}?include=top_pools`)));
    return out;
  },
};
export const ds = {
  search: async (u: Upstreams, q: string) => dsRows(await getJson(u, u.ds, `${DEXSCREENER}/latest/dex/search?q=${encodeURIComponent(q)}`), q),
};

// ───────────── on chain: what a token is ─────────────

/** Multicall3 aggregate3 with every call allowed to fail: each call's return data, or null. */
export type Reader = (calls: readonly { readonly target: Address; readonly data: Hex }[]) => Promise<(Hex | null)[]>;

/** A Reader over a client's eth_call to Multicall3, 100 calls a batch. */
export function multicallReader(call: (tx: { to: Address; data: Hex }) => Promise<{ data?: Hex | undefined }>, multicall3: Address): Reader {
  return async (calls) => {
    const out: (Hex | null)[] = [];
    for (let i = 0; i < calls.length; i += 100) {
      const batch = calls.slice(i, i + 100);
      const data = encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args: [batch.map((c) => ({ target: c.target, allowFailure: true, callData: c.data }))] });
      const r = await call({ to: multicall3, data });
      const res = decodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", data: r.data ?? "0x" });
      for (const x of res) out.push(x.success && x.returnData !== "0x" ? x.returnData : null);
    }
    return out;
  };
}

const ERC20 = parseAbi([
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
]);
const STOCK = parseAbi(["function uid() view returns (bytes32)", "function tokenAddress(bytes32 uid) view returns (address)"]);
/** Pons V1 and V2 factories: the struct's first word is the token itself when the factory launched it (zero otherwise). */
const PONS_ABI = parseAbi(["function getLaunchedToken(address token)"]);
const V3_FACTORY = parseAbi(["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"]);

/** Where the chain is asked, per network. */
export interface Catalog {
  readonly chainId: number;
  /** Whether GeckoTerminal and DexScreener describe this chain. */
  readonly marketData: boolean;
  readonly weth: Address;
  readonly v3Factory: Address;
  /** The Sagitta market factory, when deployed: its canonicalPool decides listability. */
  readonly marketFactory: Address | null;
  /** Version 2's V4MarketFactory, when deployed: its canonicalV4 decides where a coin with no V3 pool lists. */
  readonly v4Factory?: Address | null;
  readonly stockFactory: Address | null;
  readonly ponsFactories: readonly Address[];
  /** Coins a deployment record names as Pons stand-ins (a chain with no Pons factory). */
  readonly ponsStandIns: ReadonlySet<string>;
  /** Major token → its Chainlink crypto feed proxy. */
  readonly majors: ReadonlyMap<string, Address>;
  /** Stock token → its Chainlink feed proxy, where one exists. */
  readonly stockFeeds: ReadonlyMap<string, Address>;
  readonly stables: ReadonlySet<string>;
  /** Tokens to offer without a market-data source: stocks, majors and, off mainnet, the record's coins. */
  readonly listed: readonly { readonly address: Address; readonly symbol: string; readonly name: string; readonly kind: "stock" | "major" | "coin" }[];
}

export function mainnetCatalog(marketFactory: Address | null, nowS: number = Math.floor(Date.now() / 1000), v4Factory: Address | null = null): Catalog {
  const majors = new Map<string, Address>();
  const stables = new Set<string>([lc(TOKENS.usdg)]);
  const stockFeeds = new Map<string, Address>();
  // one feed per asset: a stock on its around-the-clock feed once that one is eligible ("24/7 only", rh.ts launchFeedsAt)
  const listed = new Set(launchFeedsAt(nowS).map((f) => lc(f.proxy)));
  for (const f of CHAINLINK_FEEDS) {
    if (!listed.has(lc(f.proxy))) continue;
    // the token each feed prices on this chain: a stock token, cbBTC or USDG, and WETH for ETH/USD
    const token = f.token ?? (FEED_TOKEN_OF as Record<string, Address>)[f.key] ?? (f.key === "ETH" ? TOKENS.weth : null);
    if (!token) continue;
    if (f.class === "stablecoin") stables.add(lc(token));
    else if (f.class === "crypto") majors.set(lc(token), f.proxy);
    else if (f.class === "equity" || f.class === "commodity") stockFeeds.set(lc(f.token ?? token), f.proxy);
  }
  return {
    chainId: MAINNET.id,
    marketData: true,
    weth: TOKENS.weth,
    v3Factory: UNISWAP.v3.factory,
    marketFactory,
    v4Factory,
    stockFactory: STOCKS.factory,
    ponsFactories: [PONS.v1.activeFactory, PONS.v1.legacyFactory, ...PONS.v2.stacks.map((s) => s.factory)],
    ponsStandIns: new Set(),
    majors,
    stockFeeds,
    stables,
    listed: [
      ...STOCK_TOKENS.filter((t) => t.listed).map((t) => ({ address: t.address, symbol: t.symbol, name: t.name, kind: "stock" as const })),
      { address: TOKENS.weth, symbol: "WETH", name: "Wrapped Ether", kind: "major" as const },
      { address: TOKENS.cbbtc, symbol: "cbBTC", name: "Coinbase Wrapped BTC", kind: "major" as const },
    ],
  };
}

/** A deployment record's own world (its coins, stock tokens, WETH and feeds), for a chain no data service covers. */
export function recordCatalog(d: ApiDeployment): Catalog | null {
  const rec = d as ApiDeployment & {
    coins?: readonly { symbol: string; name: string; address: Address }[];
    stocks?: { factory: Address; tokens: readonly { symbol: string; address: Address }[] };
    uniswapV3?: { factory: Address };
  };
  if (!rec.uniswapV3) return null;
  const eth = d.feeds?.find((f) => f.symbol === "ETH");
  return {
    chainId: d.chainId,
    marketData: false,
    weth: d.weth,
    v3Factory: rec.uniswapV3.factory,
    marketFactory: d.core.factory,
    v4Factory: d.v4?.factory ?? null,
    stockFactory: rec.stocks?.factory ?? null,
    ponsFactories: [],
    ponsStandIns: new Set((rec.coins ?? []).map((c) => lc(c.address))),
    majors: new Map(eth ? [[lc(d.weth), eth.proxy]] : []),
    stockFeeds: new Map(),
    stables: new Set(),
    listed: [
      ...(rec.stocks?.tokens ?? []).map((t) => ({ address: t.address, symbol: t.symbol, name: t.symbol, kind: "stock" as const })),
      { address: d.weth, symbol: "WETH", name: "Wrapped Ether", kind: "major" as const },
      ...(rec.coins ?? []).map((c) => ({ address: c.address, symbol: c.symbol, name: c.name, kind: "coin" as const })),
    ],
  };
}

export interface OnChain {
  readonly address: Address;
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly stock: boolean;
  readonly pons: boolean;
  readonly major: boolean;
  readonly stable: boolean;
  readonly feed: Address | null;
}

const decodeString = (data: Hex | null): string | null => {
  if (!data) return null;
  try {
    return decodeFunctionResult({ abi: ERC20, functionName: "symbol", data });
  } catch {
    return null;
  }
};
const word = (data: Hex | null, i = 0): bigint | null => (data && data.length >= 2 + 64 * (i + 1) ? BigInt(`0x${data.slice(2 + 64 * i, 2 + 64 * (i + 1))}`) : null);

/**
 * Ask the chain what each address is: its ERC-20 identity (symbol, name and decimals must all answer, or the address is
 * dropped), and whether it is a stock, a Pons coin, a major or a stable. Two rounds of one Multicall3 batch each.
 */
export async function classify(read: Reader, c: Catalog, addrs: readonly Address[]): Promise<Map<string, OnChain>> {
  const list = [...new Set(addrs.map((a) => lc(a) as Address))];
  const per = 4 + c.ponsFactories.length;
  const calls = list.flatMap((a) => [
    { target: a, data: encodeFunctionData({ abi: ERC20, functionName: "symbol" }) },
    { target: a, data: encodeFunctionData({ abi: ERC20, functionName: "name" }) },
    { target: a, data: encodeFunctionData({ abi: ERC20, functionName: "decimals" }) },
    { target: a, data: encodeFunctionData({ abi: STOCK, functionName: "uid" }) },
    ...c.ponsFactories.map((f) => ({ target: f, data: encodeFunctionData({ abi: PONS_ABI, functionName: "getLaunchedToken", args: [a] }) })),
  ]);
  const res = calls.length ? await read(calls) : [];
  const uids: { a: Address; uid: Hex }[] = [];
  const base = new Map<string, Omit<OnChain, "stock" | "feed"> & { feed: Address | null }>();
  list.forEach((a, i) => {
    const r = res.slice(i * per, (i + 1) * per);
    const symbol = decodeString(r[0] ?? null);
    const name = decodeString(r[1] ?? null);
    const dec = word(r[2] ?? null);
    if (symbol === null || dec === null || dec > 255n) return; // not an ERC-20 on this chain
    const pons = c.ponsStandIns.has(a) || r.slice(4).some((x) => word(x) === BigInt(a));
    const uid = r[3];
    if (c.stockFactory && uid && uid.length === 66 && BigInt(uid) !== 0n) uids.push({ a, uid });
    const major = c.majors.has(a);
    base.set(a, { address: getAddress(a), symbol, name: name ?? symbol, decimals: Number(dec), pons, major, stable: c.stables.has(a), feed: major ? c.majors.get(a)! : null });
  });
  const stockRes = uids.length && c.stockFactory ? await read(uids.map((x) => ({ target: c.stockFactory!, data: encodeFunctionData({ abi: STOCK, functionName: "tokenAddress", args: [x.uid] }) }))) : [];
  const stocks = new Set<string>(uids.filter((x, i) => word(stockRes[i] ?? null) === BigInt(x.a)).map((x) => x.a));
  const out = new Map<string, OnChain>();
  for (const [a, b] of base) {
    const stock = stocks.has(a);
    out.set(a, { ...b, stock, pons: b.pons && !stock, feed: stock ? (c.stockFeeds.get(a) ?? null) : b.feed });
  }
  return out;
}

/** The API's category for a classified token (one place to change if the enum is renamed). */
export function categoryOf(t: Pick<OnChain, "stock" | "major" | "stable">): Category {
  return t.stock ? "stock" : t.major ? "crypto" : t.stable ? "stable" : "memecoin";
}

export type Badge = Runner["badge"];
export const badgeOf = (t: OnChain): Badge | null => (t.stock ? "stock" : t.pons ? "launchpad" : t.major ? "major" : null);

export const NO_V3_POOL = "no coin/WETH Uniswap V3 pool, and no Uniswap v4 pool a market can list on";
export const NO_CANONICAL = "several coin/WETH pools and none designated: a listing needs the Registry to pin one";

const COIN_POOL = parseAbi(["function liquidityPool() view returns (address)"]);
const toAddr = (w: bigint) => getAddress(`0x${w.toString(16).padStart(40, "0")}`);

/**
 * Each coin's canonical coin/WETH V3 pool, by the factory's rule, and the WETH it holds. With a Sagitta factory
 * deployed it is the factory's own answer (canonicalPool per fee tier; a designated pool first). Before one exists the
 * rule is applied here: the coin's liquidityPool() when it is one of its WETH tier pools, else its only tier pool;
 * several with none designated have no canonical pool (`why` says so), as the factory would refuse them unpinned.
 */
export async function canonicalPools(read: Reader, c: Catalog, coins: readonly Address[]): Promise<Map<string, { pool: Address | null; wethWei: bigint; why: string | null }>> {
  const per = TIERS.length + (c.marketFactory ? 0 : 1);
  const calls = coins.flatMap((coin) => [
    ...TIERS.map((fee) =>
      c.marketFactory
        ? { target: c.marketFactory, data: encodeFunctionData({ abi: marketFactoryAbi, functionName: "canonicalPool", args: [coin, fee] }) }
        : { target: c.v3Factory, data: encodeFunctionData({ abi: V3_FACTORY, functionName: "getPool", args: [coin, c.weth, fee] }) },
    ),
    ...(c.marketFactory ? [] : [{ target: coin, data: encodeFunctionData({ abi: COIN_POOL, functionName: "liquidityPool" }) }]),
  ]);
  const res = calls.length ? await read(calls) : [];
  const out = new Map<string, { pool: Address | null; wethWei: bigint; why: string | null }>();
  coins.forEach((coin, i) => {
    const r = res.slice(i * per, (i + 1) * per);
    let pool: Address | null = null;
    let why: string | null = NO_V3_POOL;
    if (c.marketFactory) {
      const found = TIERS.flatMap((_, k) => {
        const p = word(r[k] ?? null);
        return p ? [{ pool: toAddr(p), designated: word(r[k] ?? null, 1) === 1n }] : [];
      });
      const pick = found.find((f) => f.designated) ?? found[0];
      if (pick) [pool, why] = [pick.pool, null];
    } else {
      const tiers = TIERS.flatMap((_, k) => (word(r[k] ?? null) ? [toAddr(word(r[k] ?? null)!)] : []));
      const own = word(r[TIERS.length] ?? null);
      const designated = own ? tiers.find((t) => lc(t) === lc(toAddr(own))) : undefined;
      if (designated) [pool, why] = [designated, null];
      else if (tiers.length === 1) [pool, why] = [tiers[0]!, null];
      else if (tiers.length > 1) why = NO_CANONICAL;
    }
    out.set(lc(coin), { pool, wethWei: 0n, why });
  });
  const pools = [...out.entries()].filter(([, v]) => v.pool);
  const bal = pools.length ? await read(pools.map(([, v]) => ({ target: c.weth, data: encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [v.pool!] }) }))) : [];
  pools.forEach(([coin, v], i) => out.set(coin, { ...v, wethWei: word(bal[i] ?? null) ?? 0n }));
  return out;
}

/**
 * Where each coin lists on Uniswap v4, for coins with no V3 pool: V4MarketFactory.canonicalV4 (a graduated Pons V2
 * coin's pool, or one the timelock pinned) and the pool's oracle (V4StateRoots.poolOracle), in two batches. A coin the
 * factory refuses is left out.
 */
export async function v4Pools(read: Reader, c: Catalog, coins: readonly Address[]): Promise<Map<string, { oracle: Address; quote: Address }>> {
  const out = new Map<string, { oracle: Address; quote: Address }>();
  const f = c.v4Factory;
  if (!f || coins.length === 0) return out;
  const res = await read([{ target: f, data: encodeFunctionData({ abi: v4MarketFactoryAbi, functionName: "roots" }) }, ...coins.map((coin) => ({ target: f, data: encodeFunctionData({ abi: v4MarketFactoryAbi, functionName: "canonicalV4", args: [coin] }) }))]);
  const rootsWord = word(res[0] ?? null);
  if (rootsWord === null) return out;
  const roots = toAddr(rootsWord);
  const keys = coins.flatMap((coin, i) => {
    const data = res[i + 1];
    if (!data) return [];
    try {
      const [k] = decodeFunctionResult({ abi: v4MarketFactoryAbi, functionName: "canonicalV4", data }) as readonly [{ currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }, boolean];
      return [{ coin, key: k }];
    } catch {
      return [];
    }
  });
  if (keys.length === 0) return out;
  const oracles = await read(keys.map((k) => ({ target: roots, data: encodeFunctionData({ abi: v4StateRootsAbi, functionName: "poolOracle", args: [k.key] }) })));
  keys.forEach((k, i) => {
    const o = word(oracles[i] ?? null);
    if (o === null || o === 0n) return;
    out.set(lc(k.coin), { oracle: toAddr(o), quote: lc(k.key.currency0) === lc(k.coin) ? k.key.currency1 : k.key.currency0 });
  });
  return out;
}

/** A v4 pool's quote as the runners name it: ETH for native ETH, else the allowlisted quote's symbol. */
const v4QuoteName = (q: Address): string => {
  if (/^0x0{40}$/i.test(q)) return "ETH";
  const hit = Object.entries(QUOTE_TOKENS).find(([, a]) => lc(a) === lc(q));
  return hit ? (hit[0] === "CBBTC" ? "cbBTC" : hit[0]) : "QUOTE";
};

// ───────────── the service ─────────────

export interface TokenServiceOptions {
  readonly upstreams?: Upstreams;
  /** The chain reads (default: Multicall3 through the API's client). */
  readonly reader?: Reader;
  /** The catalog (default: mainnet's on chain 4663, else the deployment record's). */
  readonly catalog?: Catalog | null;
  /** The clock for the failed-search hold and the per-caller window (default Date.now). */
  readonly now?: () => number;
}

export class TokenService {
  readonly up: Upstreams;
  constructor(
    readonly api: SagittaApi,
    o: TokenServiceOptions = {},
  ) {
    this.up = o.upstreams ?? upstreams();
    this.#reader = o.reader ?? null;
    this.#catalog = o.catalog;
    this.#now = o.now ?? Date.now;
    this.#perCaller = new WindowLimiter({ windowMs: 60_000, max: SEARCH_UPSTREAM_PER_IP, now: this.#now });
  }
  readonly #reader: Reader | null;
  readonly #catalog: Catalog | null | undefined;
  readonly #now: () => number;
  readonly #perCaller: WindowLimiter;
  /** Searches that failed at every source: when, and why. */
  readonly #failed = new Map<string, { at: number; why: string }>();

  catalog(): Catalog | null {
    if (this.#catalog !== undefined) return this.#catalog;
    const d = this.api.o.deployment;
    if (this.api.o.chainId === MAINNET.id) return mainnetCatalog(d?.core.factory ?? null, Math.floor(this.api.now() / 1000), d?.v4?.factory ?? null);
    return d ? recordCatalog(d) : null;
  }

  reader(): Reader {
    if (this.#reader) return this.#reader;
    const client = this.api.client();
    return multicallReader((tx) => client.call(tx), (this.api.o.deployment?.multicall3 ?? "0xcA11bde05977b3631167028862bE2a173976CA11") as Address);
  }

  /** The catalog's own tokens matching `q` by symbol or name, as rows with no market numbers. */
  private listedRows(c: Catalog, q: string | null, kinds?: readonly ("stock" | "major" | "coin")[]): Row[] {
    const k = q?.toLowerCase() ?? null;
    return c.listed
      .filter((t) => (!kinds || kinds.includes(t.kind)) && (k === null || t.symbol.toLowerCase().startsWith(k) || t.name.toLowerCase().includes(k)))
      .map((t) => ({ address: getAddress(t.address), symbol: t.symbol, name: t.name, logo: null, price: null, mc: null, liq: null, vol24: null, chg24: null, pool: null, poolUsd: null }));
  }

  /**
   * A search for a caller (`who`, its rate-limit key): the held answer, else one from the sources, charged to the caller's
   * own share of them. A search every source failed answers 503 with Retry-After, and keeps answering so for
   * SEARCH_FAIL_MS.
   */
  async search(q: string, cat: Cat | null, who?: string): Promise<SearchResponse> {
    if (q.length < 2) return { q, cat, tokens: [] };
    const c = this.catalog();
    if (!c) return { q, cat, tokens: [], error: "no token data for this chain" };
    const key = `sagitta:search:${cat ?? "all"}:${q.toLowerCase()}`;
    const now = this.#now();
    const retry = { "retry-after": String(Math.ceil(SEARCH_FAIL_MS / 1000)) };
    if (this.api.o.memo.peek(key) === undefined) {
      for (const [k, f] of this.#failed) if (now - f.at >= SEARCH_FAIL_MS) this.#failed.delete(k);
      const failed = this.#failed.get(key);
      if (failed) throw new HttpError(503, failed.why, retry);
      if (who !== undefined) {
        const t = this.#perCaller.take(who);
        if (!t.ok) throw new HttpError(429, "too many new searches from this address: try again shortly", { "retry-after": String(t.retryAfterS) });
      }
    }
    try {
      const tokens = await this.api.o.memo.memo<SearchHit[]>(key, 120_000, 600_000, () => this.loadSearch(c, q, cat));
      return { q, cat, tokens };
    } catch (err) {
      const why = publicError(err);
      this.#failed.set(key, { at: now, why });
      throw new HttpError(503, why, retry);
    }
  }

  /**
   * GeckoTerminal, then DexScreener when it fails or finds nothing. When every source that was asked failed (a limit
   * counts), this throws: the memo keeps its last good answer rather than an empty one, and the caller says why.
   */
  private async loadSearch(c: Catalog, q: string, cat: Cat | null): Promise<SearchHit[]> {
    let found: Row[] = [];
    if (c.marketData) {
      const failed: string[] = [];
      let asked = 1;
      try {
        found = await gt.search(this.up, q);
      } catch (err) {
        failed.push(err instanceof Error ? err.message : String(err));
      }
      if (!found.length) {
        asked++;
        try {
          found = await ds.search(this.up, q);
        } catch (err) {
          failed.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (failed.length === asked) throw new Error(`token search is unavailable right now (${failed.join("; ")})`);
    }
    const rows = mergeRows([...found, ...this.listedRows(c, q)]).slice(0, CLASSIFY_CAP);
    const on = await classify(this.reader(), c, rows.map((r) => r.address));
    const hits: SearchHit[] = [];
    for (const r of rows) {
      const t = on.get(lc(r.address));
      if (!t) continue; // not a token on this chain
      const category = categoryOf(t);
      if (cat && category !== cat) continue;
      hits.push({
        mint: t.address,
        symbol: cleanSymbol(t.symbol),
        name: cleanName(t.name, cleanSymbol(t.symbol)),
        logo: r.logo,
        price: r.price,
        mc: r.mc,
        liq: r.liq,
        vol24: r.vol24,
        chg24: r.chg24,
        verified: t.symbol.toLowerCase() === r.symbol.toLowerCase(),
        launchpad: t.pons,
        category,
      });
    }
    return hits.sort((a, b) => (b.vol24 ?? -1) - (a.vol24 ?? -1)).slice(0, SEARCH_LIMIT);
  }

  async runners(cat: Cat | null): Promise<RunnersResponse> {
    const c = this.catalog();
    if (!c) return { at: this.api.now(), cat, runners: [], error: "no token data for this chain" };
    try {
      return await this.api.o.memo.memo<RunnersResponse>(`sagitta:runners:${cat ?? "all"}`, 60_000, 600_000, () => this.loadRunners(c, cat), PIN);
    } catch (err) {
      return { at: this.api.now(), cat, runners: [], error: publicError(err) };
    }
  }

  /** Stocks and majors with GeckoTerminal's numbers: 10 minutes fresh, an hour stale (eight calls for the whole list). */
  private listedWithNumbers(c: Catalog): Promise<Row[]> {
    return this.api.o.memo.memo<Row[]>("sagitta:runners:listed", 600_000, 3_600_000, async () => {
      const rows = this.listedRows(c, null, ["stock", "major"]);
      if (!c.marketData) return rows;
      const numbers = new Map((await gt.tokens(this.up, rows.map((r) => r.address))).map((r) => [lc(r.address), r]));
      return rows.map((r) => ({ ...r, ...(numbers.get(lc(r.address)) ?? {}), address: r.address }));
    }, PIN);
  }

  private async loadRunners(c: Catalog, cat: Cat | null): Promise<RunnersResponse> {
    const want: readonly Badge[] = cat === "stock" ? ["stock"] : cat === "crypto" ? ["major"] : cat === "memecoin" ? ["launchpad"] : ["stock", "major", "launchpad"];
    // the legs that need nothing from each other start together: the snapshot and the ETH price (wanted at the end) and
    // both lists (trending coins, listed stocks and majors with their numbers)
    const snapP = this.api.snapshot().catch(() => null);
    const usdP = price(this.api).then((p) => p.hypeUsd).catch(() => null);
    const [trending, listed] = await Promise.all([
      want.includes("launchpad") ? (c.marketData ? gt.trending(this.up) : Promise.resolve(this.listedRows(c, null, ["coin"]))) : Promise.resolve([] as Row[]),
      want.includes("stock") || want.includes("major") ? this.listedWithNumbers(c).then((rs) => rs.filter((r) => r.vol24 !== null || !c.marketData)) : Promise.resolve([] as Row[]),
    ]);
    const rows = mergeRows([...trending, ...listed]);
    const on = await classify(this.reader(), c, rows.map((r) => r.address));
    const kept = rows.flatMap((r) => {
      const t = on.get(lc(r.address));
      const badge = t ? badgeOf(t) : null;
      return t && badge && want.includes(badge) ? [{ r, t, badge }] : [];
    });
    const order: Record<Badge, number> = { stock: 0, major: 1, launchpad: 2 };
    kept.sort((a, b) => order[a.badge] - order[b.badge] || (b.r.vol24 ?? -1) - (a.r.vol24 ?? -1));
    const top = kept.slice(0, RUNNERS_CAP);
    const pons = top.filter((x) => x.badge === "launchpad").map((x) => x.t.address);
    const pools = await canonicalPools(this.reader(), c, pons);
    // a Pons coin with no V3 pool (a Pons V2 coin) lists on its Uniswap v4 pool when version 2's factory names one
    const v4 = await v4Pools(this.reader(), c, pons.filter((a) => !pools.get(lc(a))?.pool)).catch(() => new Map<string, { oracle: Address; quote: Address }>());
    // what the data service reports each listable pool holds (its own figures, not a balance read here)
    const listablePools = [...pools.values()].flatMap((p) => (p.pool ? [p.pool] : []));
    const [reserves, snap, usd] = await Promise.all([
      c.marketData && listablePools.length ? gt.poolReserves(this.up, listablePools).catch(() => new Map<string, number>()) : Promise.resolve(new Map<string, number>()),
      snapP,
      usdP,
    ]);
    const db = this.api.dbOrNull();
    const blocked = snap?.registry.blockedCoins ?? new Set<string>();
    const runners: Runner[] = top.map(({ r, t, badge }, i) => {
      const a = lc(t.address);
      const market = snap ? marketOn(snap, a, t.feed) : null;
      let listable: Runner["listable"] = null;
      let reason: string | null = null;
      if (badge === "launchpad") {
        const p = pools.get(a);
        const on4 = v4.get(a);
        if (blocked.has(a)) reason = "the Sagitta Registry blocks this coin";
        else if ((!p || !p.pool) && on4) {
          // the data service's figure for the coin's own pool; a v4 pool has no balances of its own to cap it with
          listable = { id: on4.oracle, venue: "uniswap-v4", quote: v4QuoteName(on4.quote), tvl: Math.max(0, Math.round(r.poolUsd ?? 0)) };
        } else if (!p || !p.pool) reason = p?.why ?? NO_V3_POOL;
        else {
          // the data service's reserves, else the indexer's depth; the pool's live WETH (×2) only ever lowers it
          const reported = reserves.get(lc(p.pool)) ?? (r.pool && lc(r.pool) === lc(p.pool) ? r.poolUsd : null);
          const indexed = db && usd !== null ? indexedDepthEth(db, p.pool) : null;
          const base = reported ?? (indexed !== null && usd !== null ? indexed * usd : 0);
          const cap = usd !== null ? (2 * Number(p.wethWei) * usd) / 1e18 : Infinity;
          listable = { id: p.pool, venue: "uniswap-v3", quote: "WETH", tvl: Math.max(0, Math.round(Math.min(base, cap))) };
        }
      } else if (!t.feed) reason = "no Chainlink feed for it on this chain";
      return {
        mint: t.address,
        symbol: cleanSymbol(t.symbol),
        name: cleanName(t.name, cleanSymbol(t.symbol)),
        logo: r.logo,
        price: r.price,
        mc: r.mc,
        vol24: r.vol24,
        chg24: r.chg24,
        liq: r.liq,
        rank: i + 1,
        launchpad: t.pons,
        category: categoryOf(t),
        badge,
        market,
        listable,
        feed: badge === "launchpad" ? null : t.feed,
        reason: listable || t.feed || market ? null : reason,
        venue_hint: listable ? listable.venue : null,
      };
    });
    return { at: this.api.now(), cat, runners };
  }

  // ───── /api/poolvol and /api/poolapr ─────

  async poolvol(ids: readonly Address[]): Promise<PoolVolResponse> {
    const out: PoolVolResponse = {};
    const want = [...new Set(ids.map((a) => getAddress(a)))].slice(0, POOLVOL_MAX);
    for (const id of want) out[id] = { vol24: null, liq: null };
    const db = this.api.dbOrNull();
    if (!db) return out;
    const usd = await price(this.api).then((p) => p.hypeUsd).catch(() => null);
    // five pools at a time
    for (let i = 0; i < want.length; i += 5) {
      await Promise.all(
        want.slice(i, i + 5).map(async (id) => {
          const s = await this.poolStats(db, id, usd).catch(() => null);
          if (s) out[id] = { vol24: s.vol24, liq: s.liq };
        }),
      );
    }
    return out;
  }

  async poolapr(id: Address): Promise<PoolAprResponse> {
    const db = this.api.dbOrNull();
    const usd = await price(this.api).then((p) => p.hypeUsd).catch(() => null);
    const s = db ? await this.poolStats(db, getAddress(id), usd) : null;
    if (!s) throw new HttpError(404, "pool not found");
    const tvl = s.liq ?? 0;
    const apr = (vol: number | null, days: number) => (vol !== null && tvl > 0 ? Number((((vol * s.feeRate) / tvl) * (365 / days) * 100).toFixed(2)) : 0);
    return { day: apr(s.vol24, 1), week: apr(s.vol7d, 7), tvl: Math.round(tvl), feeRate: s.feeRate };
  }

  /** A pool the indexer holds: 24 h and 7 d volume (USD), liquidity (USD) and its fee. 30 s fresh, 2 min stale. */
  private poolStats(db: Database, id: Address, usd: number | null): Promise<{ vol24: number | null; vol7d: number | null; liq: number | null; feeRate: number } | null> {
    return this.api.o.memo.memo(`sagitta:poolstats:${lc(id)}`, 30_000, 120_000, async () => {
      const p = poolRow(db, id);
      if (!p) return null;
      const now = this.api.nowS();
      const s = poolSummary24h(db, id, now);
      const week = poolCandles(db, id, 3_600, now - 7 * 86_400, now, { fill: false }).reduce((t, c) => t + c.volumeEth, 0n);
      const toUsd = (wei: bigint) => (usd === null ? null : (Number(wei) / 1e18) * usd);
      // rule zero: the depth comes from indexed events (the in-range liquidity Mint, Burn and Swap leave, at the last
      // indexed price); the pool's live balances, valued at the last indexed trade, can only lower it, so a donation
      // to the pool never raises it
      let liq: number | null = null;
      const indexed = indexedDepthEth(db, id);
      if (usd !== null && indexed !== null) {
        let live = Infinity;
        if (s.close !== null) {
          const [w, coin] = await this.reader()([
            { target: p.weth, data: encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [id] }) },
            { target: p.coin, data: encodeFunctionData({ abi: ERC20, functionName: "balanceOf", args: [id] }) },
          ]);
          live = Number(word(w ?? null) ?? 0n) / 1e18 + (Number(word(coin ?? null) ?? 0n) / 10 ** p.coinDecimals) * s.close;
        }
        liq = Math.min(indexed, live) * usd;
      }
      return { vol24: toUsd(s.volumeEth), vol7d: toUsd(week), liq: liq === null ? null : Math.round(liq * 100) / 100, feeRate: p.fee / 1_000_000 };
    });
  }
}

const Q96 = 2n ** 96n;

/**
 * A pool's depth in ETH from indexed events alone: the in-range liquidity and price of its pool_depth row (the latest
 * Swap, moved by later in-range Mints and Burns) as virtual reserves, twice the WETH side. Null when not indexed.
 */
export function indexedDepthEth(db: Database, pool: Address): number | null {
  try {
    const d = db.query<{ sqrt_price_x96: string; liquidity: string }, [string]>("SELECT sqrt_price_x96, liquidity FROM pool_depth WHERE pool = ?").get(lc(pool));
    const v = db.query<{ token0: string; weth: string }, [string]>("SELECT token0, weth FROM v3_pool WHERE address = ?").get(lc(pool));
    if (!d || !v) return null;
    const sqrtP = BigInt(d.sqrt_price_x96);
    const L = BigInt(d.liquidity);
    if (sqrtP === 0n) return null;
    const wethRaw = lc(v.token0) === lc(v.weth) ? (L * Q96) / sqrtP : (L * sqrtP) / Q96;
    return (2 * Number(wethRaw)) / 1e18;
  } catch {
    return null;
  }
}

/** The indexer's record of a pool, or null when it does not index it (or runs without the Uniswap V3 plugin). */
function poolRow(db: Database, pool: Address): { coin: Address; weth: Address; fee: number; coinDecimals: number } | null {
  try {
    const r = db.query<{ coin: string; weth: string; fee: number; coin_decimals: number }, [string]>("SELECT coin, weth, fee, coin_decimals FROM v3_pool WHERE address = ?").get(lc(pool));
    return r ? { coin: r.coin as Address, weth: r.weth as Address, fee: r.fee, coinDecimals: r.coin_decimals } : null;
  } catch {
    return null;
  }
}

/** The market already open on a token: a Pool market on the coin, or a Feed market on its feed; the fullest pots win. */
function marketOn(snap: Awaited<ReturnType<SagittaApi["snapshot"]>>, token: string, feed: Address | null): Runner["market"] {
  let best: { key: Address; levUp: number | null; levDown: number | null; pots: number } | null = null;
  for (const m of snap.markets) {
    const on = (m.kind !== 1 && m.coin && lc(m.coin) === token) || (m.kind === 1 && feed && lc(m.source) === lc(feed));
    if (!on) continue;
    const row = snap.rows.get(m.address);
    if (!row) continue;
    const pots = row.up.pot_hype + row.down.pot_hype;
    if (!best || pots > best.pots) best = { key: getAddress(m.address), levUp: row.up.leverage, levDown: row.down.leverage, pots };
  }
  return best ? { key: best.key, levUp: best.levUp, levDown: best.levDown } : null;
}

const cache = (c: string | Readonly<Record<string, string>>) => (typeof c === "string" ? c : "no-store");

/** The four endpoints, with api-types' Cache-Control. */
export function tokenRoutes(router: Router, api: SagittaApi, o: TokenServiceOptions = {}): TokenService {
  const svc = new TokenService(api, o);
  router.get("/api/search", async (_r, ctx) => {
    if (onElysium(api)) throw new HttpError(400, COIN_SEARCH_REFUSED);
    const q = parseQuery(SearchQuery, ctx.url);
    // a search can reach two data services and the chain: charged to the caller's IP like a proof's reads
    if (q.q.length >= 2) api.charge(ctx.ip, SEARCH_COST);
    return json(await svc.search(q.q, q.cat ?? null, ipKey(ctx.ip)), { cache: cache(routes.getSearch.cache) });
  }, { description: "Tokens by name or symbol, checked on chain" });
  router.get("/api/runners", async (_r, ctx) => {
    if (onElysium(api)) throw new HttpError(400, COIN_SEARCH_REFUSED);
    const q = parseQuery(RunnersQuery, ctx.url);
    return json(await svc.runners(q.cat ?? null), { cache: cache(routes.getRunners.cache) });
  }, { description: "Active stocks, majors and launchpad coins, with what it takes to trade or list each" });
  router.get("/api/poolvol", async (_r, ctx) => json(await svc.poolvol(parseQuery(PoolVolQuery, ctx.url).ids as Address[]), { cache: cache(routes.getPoolVol.cache) }), {
    description: "24 h volume and liquidity of indexed pools",
  });
  router.get("/api/poolapr", async (_r, ctx) => json(await svc.poolapr(parseQuery(PoolAprQuery, ctx.url).id as Address), { cache: cache(routes.getPoolApr.cache) }), {
    description: "Fee APRs of an indexed pool",
  });
  return svc;
}
