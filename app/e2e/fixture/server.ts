// The e2e suite's local API: the box API's paths as a box on the Elysium testnet (chain 99801) answers them, every answer
// parsed through its packages/api-types schema first (so the fixture can't drift from the contract the app reads). The
// board is the fake chain's two markets as the box lists them: a stock token's (kind stock: its issuer, its session,
// the relayed feed it reads and the Solana mint the feed relays) and a crypto feed's (kind feed), each with its reading
// status, and GET /api/readings lists each market's posted rounds with their signers. Beside it, POST /chain serves the
// fake chain in ./chain.ts as a JSON-RPC endpoint, standing in for the network's public ones, which a page reads
// directly (the API serves no RPC: /api/rpc is a 404 here as on the box). The live project builds the staging bundle
// against both (SAGITTA_API=http://127.0.0.1:<port>, SAGITTA_CHAIN_RPC=…/chain) and blocks every other host, so no
// request reaches a real network and no transaction is broadcast. POST /api/session gives any Turnstile token a site
// token (the tests stand in for Turnstile's script); /api/fixture/site counts the API calls that carried it,
// /api/fixture/calls counts every API and chain call, and any chain call that carried a header of ours, and
// /api/fixture/names names what the tests look for (the markets, and the feed /new lists a first market on).
// `markets(c)` also renders the v4 markets of a chain that has them (fixtureMarkets(t, { v4: true })), for the app's
// dormant v4 code and its tests: no Elysium market is one.
//
//   bun e2e/fixture/server.ts            # FIXTURE_PORT, default 8799
import {
  ActiveResponse,
  FeedResponse,
  MarketBoard,
  MarketStatsResponse,
  MarketsResponse,
  PortfolioResponse,
  PriceResponse,
  ReadingsResponse,
  RefResponse,
  RunnersResponse,
  SearchResponse,
  SiteSession,
  SiteSessionRequest,
  WalletsResponse,
  WinnersResponse,
} from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { ELYSIUM_TESTNET_DEPLOYMENT } from "@sagitta/config/deployments/99801";
import type { RelayedEntry } from "@sagitta/config/feed-identity";
import { entryCategory } from "@sagitta/sdk";
import { ACCRUED_BURN, CHAIN_ID, fakeChain, feedEntry, fixtureMarkets, holdingsOf, LISTABLE_FEED, RECORD, type FakeChain, type FakeMarket } from "./chain";

export const FIXTURE_PORT = Number(process.env.FIXTURE_PORT ?? 8799);

const chain = fakeChain(fixtureMarkets());
export { chain as fixtureChain };
const t0 = Math.floor(Date.now() / 1000);
const hypeOf = (wei: bigint) => Number(wei) / 1e18;
/** What GET /api/price answers: USD per HYPE, from the HYPE/USD display feed. */
export const HYPE_USD = 25.5;

/** One side of a market, named from its stem as the factory names its tokens: TSLAUP, "Sagitta TSLA UP". */
function side(m: FakeMarket, s: 0 | 1, stem: string) {
  const supply = hypeOf(m.supply[s]);
  return {
    symbol: `${stem}${s === 0 ? "UP" : "DN"}`,
    name: `Sagitta ${stem} ${s === 0 ? "UP" : "DOWN"}`,
    token: m.epochs[s][m.epochs[s].length - 1]!.token,
    decimals: 18,
    nav_hype: supply > 0 ? hypeOf(m.pot[s]) / supply : 0,
    leverage: (100 * hypeOf(m.pot[1 - s]!)) / hypeOf(m.pot[s]),
    pot_hype: hypeOf(m.pot[s]),
    live: true,
    supply,
    circulating: supply,
  };
}

const series = (base: number): [number, number][] => [0, 1, 2, 3, 4, 5].map((i) => [t0 - 3600 + i * 600, base * (1 + 0.002 * Math.sin(i))]);

/** The newest round on each market's feed. */
const NEWEST_ROUND = 8_342;
/** A relayed market's reading status: the observation time its queue's head waits for, and the feed's newest round. */
function readingOf(m: FakeMarket) {
  const head = m.tickets[0];
  return { next_target: head ? head.commitTime + 61 : null, posted: head ? (m.matured?.has(m.head) ?? false) : false, newest: t0 - 12, round: NEWEST_ROUND };
}

/** The feed's pair, as the box writes it from the feed's description: TSLAx/USD, BTC/USD. */
const pairOf = (e: RelayedEntry) => e.description.replace(/\s+/g, "");
/** Each market's made-up price: a stock's share price, a crypto feed's answer, in USD. */
const spotOf = (e: RelayedEntry) => (e.kind === "stock" ? 412.37 : 91_342.17);

/** A relayed market's row: a stock token's (kind stock) or a crypto feed's (kind feed). */
function relayedRow(m: FakeMarket, e: RelayedEntry) {
  const spot = spotOf(e);
  const updated = e.kind === "stock" ? t0 - 75 : t0 - 40;
  const base = {
    symbol: e.symbol,
    ticker: e.ticker,
    mint: null,
    category: entryCategory(e),
    market: m.address,
    version: 1,
    listed_at: m.createdAt,
    status: "active",
    mint_open: true,
    mint_closed: null,
    leverage: 100,
    badge: "relayed",
    reading: readingOf(m),
    pending: null,
    risk: null,
    up: side(m, 0, e.stem),
    down: side(m, 1, e.stem),
    accrued_burn_hype: hypeOf(ACCRUED_BURN),
    series: series(spot),
  } as const;
  const feed = { id: pairOf(e), proxy: m.source, feed_class: e.kind === "stock" ? "equity24x5" : "crypto", updated_at: updated, closed: false, account: e.account } as const;
  if (e.kind === "stock") {
    return {
      kind: "stock",
      ...base,
      venue: "jupiter",
      oracle: { spot, twap: spot * 0.999, quote: "USD", venue: "jupiter", pool: null, updated_at: updated, quote_token: null, ref_hype: null },
      issuer: e.issuer!,
      // xStocks' and Backpack's tokens trade around the clock; an Ondo token follows its stock's session
      session: e.issuer === "ondo" ? "open" : null,
      feed,
    } as const;
  }
  return {
    kind: "feed",
    ...base,
    venue: "chainlink",
    oracle: { spot, twap: spot * 0.999, quote: "USD", venue: "chainlink", pool: null, updated_at: updated, quote_token: null, ref_hype: null },
    feed,
  } as const;
}

/** Each v4 market's target second: a few seconds back, and a fresh one once the last is a minute old. */
const targets = new Map<string, number>();
export function targetOf(m: FakeMarket): number {
  const nowS = Math.floor(Date.now() / 1000);
  const t = targets.get(m.address);
  if (t !== undefined && nowS < t + 60) return t;
  targets.set(m.address, nowS - 8);
  return nowS - 8;
}

/** A v4 market priced in a quote token (TSTU), not HYPE (TSTV). */
const isQuoted = (m: FakeMarket) => m.quote !== undefined && !/^0x0{40}$/i.test(m.quote);
const v4Ticker = (m: FakeMarket) => (isQuoted(m) ? "TSTU" : "TSTV");
const poolIdOf = (m: FakeMarket) => `0x${(isQuoted(m) ? "5" : "4").repeat(64)}`;
/** The next burn window's opening: the house token's market burns on a 10-minute grid. */
const nextWindow = (nowS: number) => Math.ceil((nowS + 1) / 600) * 600;

/** A v4 market's row (the Market's V4 path, never on Elysium): TSTV priced in HYPE, with a burn panel, TSTU in USDG. */
function v4Row(m: FakeMarket) {
  const quoted = isQuoted(m);
  const sym = v4Ticker(m);
  const tau = targetOf(m);
  const nowS = Math.floor(Date.now() / 1000);
  const posted = m.posted?.has(tau) ?? false;
  const spot = quoted ? 0.0063 : 0.0000021;
  const newest = Math.max(m.lastTime, ...(m.posted ?? []));
  return {
    kind: "pool",
    symbol: sym,
    ticker: sym,
    mint: m.coin,
    category: "memecoin",
    market: m.address,
    version: 1,
    listed_at: m.createdAt,
    status: "active",
    mint_open: true,
    mint_closed: null,
    leverage: 100,
    badge: "history",
    reading: null,
    venue: "uniswap-v4",
    oracle: { spot, twap: spot, quote: quoted ? "USDG" : "HYPE", venue: "uniswap-v4", pool: m.source, updated_at: m.lastTime, quote_token: quoted ? m.quote! : null, ref_hype: quoted ? spot / HYPE_USD : null },
    pending: null,
    risk: null,
    up: side(m, 0, sym),
    down: side(m, 1, sym),
    manipulation_cost_hype: quoted ? 0.31 : 0.58,
    accrued_burn_hype: hypeOf(ACCRUED_BURN),
    v4: {
      oracle: m.source,
      pool_id: poolIdOf(m),
      hooks: "0x0000000000000000000000000000000000000000",
      proof_fee_hype: Number(m.proofFee ?? 0n) / 1e18,
      freeze_due: false,
      loss_run: m.lastLossAt ? { start: m.runStart ?? m.lastLossAt, last_loss_at: m.lastLossAt, open: nowS <= m.lastLossAt + 21_600 } : null,
    },
    proof: { next_target: tau, fetch_by: tau + 10, post_by: tau + 120, posted, newest },
    burn: quoted
      ? null
      : {
          next_window: nextWindow(nowS),
          vault_hype: 0.12,
          next_spend_hype: 0.006,
          burned_coin: 1_250_000,
          move_cap_pct: 0.2998,
          expected_pay_pct: 25.9,
          pending_fees_coin: 1_234_567,
          pending_tax_coin: 89_012,
        },
    series: series(spot),
  };
}

/** A market's row, before MarketsResponse parses it. */
function rowOf(m: FakeMarket) {
  if (m.kind === 2) return v4Row(m);
  const e = feedEntry(m.source);
  if (!e) throw new Error(`the fixture lists no feed at ${m.source}`);
  return relayedRow(m, e);
}

/** The board, before MarketsResponse parses it: `c`'s markets (default: the server's own chain). */
export function markets(c: FakeChain = chain) {
  return { at: Date.now(), chain_id: CHAIN_ID, markets: c.markets.map(rowOf) };
}

const tickerOf = (m: FakeMarket) => rowOf(m).ticker;

/**
 * GET /api/portfolio: the wallet's holdings on the fake chain as the indexer would fold them, each valued at its side's
 * NAV (after the 4% fee), its pending tickets and owed HYPE, and a made-up HYPE balance. The page reads no chain for it.
 */
function portfolio(wallet: string): unknown {
  const positions = [];
  const pending = [];
  const owed = [];
  let positionsWei = 0n;
  for (const m of chain.markets) {
    const row = rowOf(m);
    const h = holdingsOf(m, wallet);
    for (const x of h.held) {
      const value = (x.converted * h.navs[x.side]) / 10n ** 36n;
      const worth = (value * 96n) / 100n;
      positionsWei += worth;
      positions.push({ market: m.address, ticker: row.ticker, category: row.category, side: x.side === 0 ? "UP" : "DOWN", symbol: (x.side === 0 ? row.up : row.down).symbol, epoch: x.epoch, current: x.current, token: x.token, shares: x.balance.toString(), converted: x.converted.toString(), value_hype: hypeOf(value), worth_hype: hypeOf(worth), cost_hype: 0 });
    }
    for (const { t, id } of h.pending) pending.push({ id: id.toString(), market: m.address, ticker: row.ticker, kind: t.kind === 0 ? "mint" : "redeem", side: t.side === 0 ? "UP" : "DOWN", epoch: t.epoch, amount: t.amount.toString(), recipient: t.recipient, refund_to: t.refundTo, committed_at: t.commitTime, matured: m.matured?.has(id) ?? false, sig: sig(Number(id) + 900), forfeit_hype_if_lost: null });
    if (h.owed > 0n) owed.push({ market: m.address, ticker: row.ticker, wei: h.owed.toString(), hype: hypeOf(h.owed) });
  }
  const owedWei = owed.reduce((x, o) => x + BigInt(o.wei), 0n);
  const held = 1.5;
  const equity = held + hypeOf(positionsWei + owedWei);
  return PortfolioResponse.parse({
    wallet,
    at: Math.floor(Date.now() / 1000) - 2,
    block: 1_000,
    hype: held,
    owed,
    referrer: null,
    positions,
    pending,
    totals: { positions_hype: hypeOf(positionsWei), pending_hype: 0, owed_hype: hypeOf(owedWei), equity_hype: equity, equity_usd: equity * HYPE_USD },
  });
}

const ALICE = "0xa11ce00000000000000000000000000000000001";
const sig = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const [stock] = chain.markets as [FakeMarket, FakeMarket];
const feedEvents = () => {
  const ticker = tickerOf(stock);
  return {
    at: Date.now(),
    events: [
      { sig: sig(3), log_index: 0, block: 1003, ts: t0 - 30, kind: "commit", market: stock.address, ticker, actor: ALICE, side: 1, quote: "20000000000000000", ticket: "7" },
      { sig: sig(2), log_index: 4, block: 1002, ts: t0 - 400, kind: "roll", market: stock.address, ticker, actor: ALICE, side: 0, epoch: 1 },
      { sig: sig(1), log_index: 1, block: 1001, ts: t0 - 900, kind: "buy", market: stock.address, ticker, actor: ALICE, side: 0, tokens: 41.2, quote: "50000000000000000", ticket: "6" },
    ],
  };
};

/** The account that posts the rounds: the first price signer, whose post() carries the signatures. */
const POSTER = RECORD.governance.signers[0]!;
/**
 * GET /api/readings: the market's posted rounds, newest first, one a minute: a stock's as Jupiter's price per raw unit at
 * its Solana block (ref, a slot), 18 decimals; a copied Chainlink round with its own answer and round id. Each names the
 * price signers its post carried and its transaction.
 */
function readings(market: string): unknown {
  const m = chain.markets.find((x) => x.address.toLowerCase() === market.toLowerCase() && x.kind === 1);
  const e = m ? feedEntry(m.source) : null;
  if (!m || !e) return null;
  const stockish = e.kind === "stock";
  const rows = [0, 1, 2, 3, 4].map((i) => {
    const price = spotOf(e) * (1 + 0.001 * Math.sin(i));
    const observed = t0 - 12 - 60 * i;
    return {
      round: NEWEST_ROUND - i,
      answer: BigInt(Math.round(price * 1e6)) * 10n ** BigInt(e.decimals - 6) + "",
      price,
      observed_at: observed,
      ref: String(stockish ? 391_200_000 - 150 * i : 1_000_000 + NEWEST_ROUND - i),
      flags: 0,
      poster: POSTER,
      signers: RECORD.governance.signers.slice(0, RECORD.governance.threshold),
      tx: sig(0x7e5 + i),
      log_index: 0,
      block: 990 - i,
      posted_at: observed + 5,
    };
  });
  return ReadingsResponse.parse({ at: Date.now(), market: m.address, feed: m.source, path: stockish ? "stock" : "chainlink", source: e.account, decimals: e.decimals, readings: rows });
}

/** What the tests look for: each market's address and names, and the feed /new lists a first market on. */
function names(): unknown {
  const named = (m: FakeMarket) => {
    const r = rowOf(m);
    return { market: m.address, symbol: r.symbol, ticker: r.ticker, row: `${r.kind === "stock" ? r.symbol : r.ticker} market` };
  };
  const [s, c] = chain.markets as [FakeMarket, FakeMarket];
  const listable = feedEntry(LISTABLE_FEED.feed);
  return { stock: named(s), crypto: named(c), listable: { feed: LISTABLE_FEED.feed, symbol: listable?.symbol ?? LISTABLE_FEED.symbol } };
}

/** Each GET path's answer, parsed through its schema; `q` is the query. */
function answer(path: string, q: URLSearchParams): unknown {
  switch (path) {
    case "/api/markets":
      return MarketsResponse.parse(markets());
    case "/api/feed":
      return FeedResponse.parse(feedEvents());
    case "/api/winners":
      return WinnersResponse.parse(EXAMPLES.getWinners!.response!.winners!.value);
    case "/api/price":
      return PriceResponse.parse({ hypeUsd: HYPE_USD, at: Date.now() - 30_000 });
    case "/api/readings":
      return readings(q.get("market") ?? "");
    case "/api/leaders": {
      const m = chain.markets.find((x) => x.address.toLowerCase() === (q.get("m") ?? "").toLowerCase());
      if (q.get("m")) return MarketBoard.parse({ market: q.get("m"), ticker: m ? tickerOf(m) : "", sides: [[], []], leverage: [null, null] });
      if (q.get("markets")) return MarketStatsResponse.parse({ hours: 24, markets: chain.markets.map((x) => ({ market: x.address, vol: "70000000000000000", trades: 2, traders: 1, last: t0 - 30, born: x.createdAt })) });
      if (q.get("active")) return ActiveResponse.parse({ hours: 24, active: [] });
      return WalletsResponse.parse({ wallets: [] });
    }
    case "/api/portfolio":
      return portfolio(q.get("wallet") ?? "");
    case "/api/ref":
      return RefResponse.parse({ wallet: q.get("w"), referrals: 0, deposits: "0", earned: "0", recent: [] });
    case "/api/search":
      return SearchResponse.parse({ q: q.get("q") ?? "", cat: null, tokens: [] });
    case "/api/runners":
      return RunnersResponse.parse({ at: Date.now(), cat: null, runners: [] });
    default:
      return null;
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-sagitta-site",
  "access-control-expose-headers": "x-sagitta-site",
};

/** The one site token this fixture hands out, and what the app's calls carried. */
export const FIXTURE_SITE_TOKEN = "v1.fixture-site-token.fixture";
const site = { sessions: 0, withToken: 0, withoutToken: 0, otherToken: 0 };
function countSite(req: Request) {
  const t = req.headers.get("x-sagitta-site");
  if (t === null) site.withoutToken++;
  else if (t === FIXTURE_SITE_TOKEN) site.withToken++;
  else site.otherToken++;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS } });

/**
 * Every call the page made: API calls by path, chain calls by method, each with when it came (ms), and the chain calls
 * that carried anything of ours (a site token, any header but the content type and the browser's own, a cookie, a
 * referrer).
 */
const calls = { api: [] as { path: string; at: number }[], chain: [] as { method: string; at: number }[], chainWithOurs: [] as string[] };
/** The headers a browser adds to a cross-origin fetch on its own; anything else on a chain call is ours. */
const BROWSER_HEADERS = /^(accept|accept-encoding|accept-language|connection|content-length|content-type|host|origin|user-agent|sec-.*|pragma|cache-control|priority)$/;
function countChain(req: Request, methods: string[]) {
  const at = Date.now();
  for (const method of methods) calls.chain.push({ method, at });
  const ours = [...req.headers.keys()].filter((k) => !BROWSER_HEADERS.test(k));
  if (ours.length) calls.chainWithOurs.push(ours.join(","));
}

async function rpc(one: { id?: unknown; method: string; params?: unknown }) {
  if (process.env.FIXTURE_LOG === "all") console.error(`> ${one.method}`);
  try {
    return { jsonrpc: "2.0", id: one.id ?? null, result: await chain.request(one) };
  } catch (e) {
    const err = e as { code?: number; message?: string; data?: unknown };
    if (process.env.FIXTURE_LOG) console.error(`rpc ${one.method}: ${err.message}`);
    return { jsonrpc: "2.0", id: one.id ?? null, error: { code: err.code ?? -32000, message: err.message ?? String(e), ...(err.data !== undefined ? { data: err.data } : {}) } };
  }
}

export function serve(port = FIXTURE_PORT) {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (url.pathname === "/health") return json({ ok: true });
      if (url.pathname === "/api/fixture/site") return json(site);
      if (url.pathname === "/api/fixture/calls") return json(calls);
      if (url.pathname === "/api/fixture/names") return json(names());
      if (url.pathname === "/api/session" && req.method === "POST") {
        SiteSessionRequest.parse(await req.json());
        site.sessions++;
        return json(SiteSession.parse({ token: FIXTURE_SITE_TOKEN, expires_at: Math.floor(Date.now() / 1000) + 1_800, ttl_s: 1_800, limit: 300, window_s: 60 }));
      }
      if (url.pathname === "/chain" && req.method === "POST") {
        const body = (await req.json()) as { id?: unknown; method: string; params?: unknown } | { id?: unknown; method: string; params?: unknown }[];
        countChain(req, (Array.isArray(body) ? body : [body]).map((b) => b.method));
        return json(Array.isArray(body) ? await Promise.all(body.map(rpc)) : await rpc(body));
      }
      if (url.pathname === "/api/fixture/sent") return json(chain.sent.map((s) => ({ ...s, block: s.block.toString() })));
      if (url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/fixture/")) {
        countSite(req);
        calls.api.push({ path: url.pathname, at: Date.now() });
      }
      const body = req.method === "GET" ? answer(url.pathname, url.searchParams) : null;
      return body === null ? json({ error: `no fixture for ${req.method} ${url.pathname}` }, 404) : json(body);
    },
  });
}

if (import.meta.main) {
  const s = serve();
  console.log(`fixture API on http://127.0.0.1:${s.port} (chain ${CHAIN_ID}, ${ELYSIUM_TESTNET_DEPLOYMENT ? "the staging record" : "the stand-in record"})`);
}
