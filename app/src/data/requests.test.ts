// How many API requests a page's polls make: the pages' own poll sets (each usePoll's load and interval, as App.tsx,
// Board.tsx, MarketPage.tsx and their components poll) run for ten minutes of a fake clock through the real poll loop
// (lib/poll.ts) and the real ApiClient over a fetch that counts. Polls of one path share their requests (lib/shared.ts),
// so the counts here are what a tab sends; the figures in each test's comment are the same run before sharing. Every
// poll must still get a fresh answer each time it runs: a shared answer is never handed to the same poll twice.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Fetch, MarketsResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import type { MarketView as ChainView } from "@sagitta/sdk";
import { getAddress, type Address } from "viem";
import type { ChainAccount, ChainMarket, ChainReader } from "../chain/reads";
import { resetRateLimitPause } from "../lib/backoff";
import { pollLoop } from "../lib/poll";
import { ApiClient } from "./api";

const markets = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
const pons = markets.markets.find((m) => m.kind === "pool")!;
const POOL = getAddress(pons.market);
const ME = getAddress("0xa11ce00000000000000000000000000000000001");
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const MINUTES = 10;

/** The examples api-types documents, by path and query. */
function answer(u: URL): unknown {
  const p = u.searchParams;
  switch (u.pathname) {
    case "/api/markets":
      return EXAMPLES.getMarkets!.response!.board!.value;
    case "/api/feed":
      return EXAMPLES.getFeed!.response!.global!.value;
    case "/api/winners":
      return EXAMPLES.getWinners!.response!.winners!.value;
    case "/api/price":
      return EXAMPLES.getPrice!.response!.price!.value;
    case "/api/ref":
      return { ...(EXAMPLES.getRef!.response!.ref!.value as object), wallet: p.get("w") };
    case "/api/runners":
      return EXAMPLES.getRunners!.response!.runners!.value;
    case "/api/portfolio":
      return { ...(EXAMPLES.getPortfolio!.response!.portfolio!.value as object), wallet: p.get("wallet") };
    case "/api/leaders":
      return p.has("active")
        ? EXAMPLES.getLeaders!.response!.active!.value
        : p.has("markets")
          ? EXAMPLES.getLeaders!.response!.markets!.value
          : p.has("m")
            ? EXAMPLES.getLeaders!.response!.market!.value
            : EXAMPLES.getLeaders!.response!.wallets!.value;
  }
  return undefined;
}

/** A fake clock and scheduler: timers run in order as the clock moves, each load's promises settling in between. */
function clock() {
  let now = 1_793_793_600_000;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const schedule = (fn: () => void, ms: number) => {
    const t = { at: now + ms, fn, live: true };
    timers.push(t);
    return () => void (t.live = false);
  };
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const run = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      next.live = false;
      next.fn();
      await flush();
    }
    now = until;
  };
  return { now: () => now, schedule, run, flush };
}

function chainView(): ChainView {
  return {
    address: POOL,
    kind: 0,
    source: getAddress(pons.kind === "pool" ? pons.oracle.pool! : pons.market),
    coin: getAddress(pons.mint!),
    feedId: null,
    factory: A(0xfac),
    version: 1,
    leverage: 100n,
    upOnRise: true,
    feedClass: 0,
    minRedeem: 5_000_000_000_000n,
    execBountyCap: 10n ** 15n,
    pushStipend: 100_000,
    status: 0,
    pot: [2n * 10n ** 18n, 10n ** 18n],
    supply: [2n * 10n ** 21n, 10n ** 21n],
    escrowShares: [0n, 0n],
    navE36: [10n ** 33n, 10n ** 33n],
    live: [true, true],
    epoch: [0, 0],
    token: [A(0x5a91), A(0x5a92)],
    token0: [A(0x5a91), A(0x5a92)],
    sideImpl: A(0x51de),
    leverageNow: [50, 200],
    params: { registry: A(1), burnVault: A(2), weth: A(3), dust: 10n ** 9n, virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, minLiveSupply: 10n ** 12n, minMintFloor: 10n ** 12n },
    escrow: 0n,
    totalOwed: 0n,
    accruedBurn: 0n,
    head: 4n,
    tail: 4n,
    lastTickWad: 0n,
    lastTime: 1_793_793_570,
    lastObs: 1_793_793_569,
    cursor: 0n,
    retireTime: 0,
    retireAnchor: 0,
    proofFee: 0n,
    quote: "0x0000000000000000000000000000000000000000",
    lastLossAt: 0,
    freezeDue: false,
    gate: { open: true, minMint: 10n ** 15n },
  };
}

/** A chain reader whose reads answer at once, counting each kind. */
function reader(chain: Record<string, number>): ChainReader {
  const count = (k: string) => (chain[k] = (chain[k] ?? 0) + 1);
  const cm: ChainMarket = { view: chainView(), createdAt: 1, work: { executable: false, readingReady: false, lost: false, silent: false, retirable: false, barrier: 0, accruedBurn: 0n }, poolFee: 10_000 };
  let seenAt = -Infinity;
  const r = {
    markets: async () => (count("markets"), (seenAt = Date.now()), new Map([[POOL.toLowerCase() as Address, cm]])),
    recent: (_m: Address, maxAgeMs: number) => (Date.now() - seenAt <= maxAgeMs ? cm.view : undefined),
    listedAt: () => 1,
    accounts: async () => (count("accounts"), new Map<Address, ChainAccount>()),
    balance: async () => (count("balance"), 10n ** 18n),
    dueTickets: async () => (count("dueTickets"), 0),
    views: async (ms: Address[]) => (count("views"), ms.map(() => cm.view)),
  };
  return r as unknown as ChainReader;
}

type Poll = { load: (c: ApiClient) => Promise<unknown>; every: number };

/** The page's polls through the real poll loop for MINUTES of the fake clock: API requests by path, and chain reads. */
async function run(polls: Poll[], o: { chain?: boolean } = {}) {
  const t = clock();
  const asked: Record<string, number> = {};
  const chain: Record<string, number> = {};
  const fetch: Fetch = async (url) => {
    const u = new URL(url);
    const key = u.pathname === "/api/leaders" ? `${u.pathname}?${[...u.searchParams.keys()].join("&")}` : u.pathname === "/api/feed" ? `${u.pathname}?${[...u.searchParams.keys()].join("&")}` : u.pathname;
    asked[key] = (asked[key] ?? 0) + 1;
    const body = answer(u);
    return body === undefined ? { ok: false, status: 404, text: async () => "{}" } : { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  // a poll handed the very answer it had last time: an answer kept past that poll's own interval
  const repeats: string[] = [];
  const errors: string[] = [];
  const realNow = Date.now;
  Date.now = t.now;
  try {
    const client = new ApiClient("https://api.example", o.chain ? reader(chain) : null, fetch, { now: t.now });
    const stops = polls.map((p, i) => {
      let last: unknown;
      return pollLoop({
        load: () => p.load(client),
        ready: async () => {},
        every: () => p.every,
        onData: (v) => {
          if (v !== null && typeof v === "object" && v === last) repeats.push(`poll ${i} (every ${p.every / 1000} s)`);
          last = v;
        },
        onError: (e) => errors.push(`poll ${i}: ${e instanceof Error ? e.message : String(e)}`),
        schedule: t.schedule,
      });
    });
    await t.flush();
    await t.run(MINUTES * 60_000);
    for (const stop of stops) stop();
  } finally {
    Date.now = realNow;
  }
  const total = Object.values(asked).reduce((a, b) => a + b, 0);
  return { asked, chain, total, repeats: [...new Set(repeats)], errors };
}

/** The masthead's chip, the live toasts and the ETH price: on every Pro page (App.tsx, hooks/price.tsx). */
const SHELL: Poll[] = [
  { load: (c) => c.active(24), every: 60_000 },
  { load: (c) => c.winners(), every: 60_000 },
  { load: (c) => c.feed(), every: 6_000 },
  { load: (c) => c.winners(), every: 20_000 },
  { load: (c) => c.markets(), every: 60_000 },
  { load: (c) => c.price(), every: 30_000 },
];

/** The board (Board.tsx and its Runners). */
const BOARD: Poll[] = [
  ...SHELL,
  { load: (c) => c.markets(), every: 6_000 },
  { load: (c) => c.feed(), every: 6_000 },
  { load: (c) => c.winners(), every: 20_000 },
  { load: (c) => c.marketStats(24), every: 30_000 },
  { load: (c) => c.runners(), every: 30_000 },
];

/** A market's page (MarketPage.tsx, its holders rail and its history tab), with a wallet connected. */
const MARKET: Poll[] = [
  ...SHELL,
  { load: (c) => c.markets(), every: 30_000 },
  { load: (c) => c.market(POOL), every: 10_000 },
  { load: (c) => c.marketStats(24), every: 60_000 },
  { load: (c) => c.feed({ market: POOL }), every: 5_000 },
  { load: (c) => c.winners(), every: 20_000 },
  { load: (c) => c.book(ME, { market: POOL }), every: 15_000 },
  { load: (c) => c.holders(POOL), every: 20_000 },
  { load: (c) => c.feed({ actor: ME, n: 200 }), every: 15_000 },
];

/** The visitor's own portfolio (Portfolio.tsx: its holdings, history, activity feed and referral panel). */
const PORTFOLIO: Poll[] = [
  ...SHELL,
  { load: (c) => c.book(ME), every: 30_000 },
  { load: (c) => c.markets(), every: 15_000 },
  { load: (c) => c.feed({ actor: ME, n: 200 }), every: 15_000 },
  { load: (c) => c.feed({ actor: ME, n: 25 }), every: 6_000 },
  { load: (c) => c.refs(ME), every: 30_000 },
];

beforeEach(resetRateLimitPause);
afterEach(resetRateLimitPause);

describe("a tab's API requests over ten minutes", () => {
  test("the board: the feed once per 6 s for both its polls, the winners once per 20 s for four, the price shared", async () => {
    // before sharing, the same run sent 534: feed 202, markets 101, price 94, winners 73, the rest 64
    const r = await run(BOARD);
    expect(r.asked["/api/feed?"]).toBeLessThanOrEqual(101);
    expect(r.asked["/api/winners"]).toBeLessThanOrEqual(31);
    expect(r.asked["/api/price"]).toBeLessThanOrEqual(21);
    expect(r.asked["/api/markets"]).toBeLessThanOrEqual(101);
    // 318 when this was written
    expect(r.total).toBeLessThanOrEqual(320);
  });

  test("a market's page with a wallet: one board request per market read, the wallet's history shared with its book", async () => {
    // before sharing, the same run sent 596: the wallet's history 82 (its book's and its tab's), price 94, winners 73
    const r = await run(MARKET, { chain: true });
    expect(r.asked["/api/feed?w&n"]).toBeLessThanOrEqual(41);
    expect(r.asked["/api/winners"]).toBeLessThanOrEqual(31);
    expect(r.asked["/api/price"]).toBeLessThanOrEqual(21);
    expect(r.asked["/api/markets"]).toBeLessThanOrEqual(61);
    // 440 when this was written
    expect(r.total).toBeLessThanOrEqual(445);
    // the chain is read no more than before (63 market reads, 41 balances and accounts): the market every 10 s, the
    // wallet every 15 s
    expect(r.chain.markets).toBeLessThanOrEqual(63);
    expect(r.chain.accounts).toBeLessThanOrEqual(41);
    expect(r.chain.balance).toBeLessThanOrEqual(41);
  });

  test("a portfolio, the visitor's own or anyone's: one /api/portfolio call every 30 s, and no chain read at all", async () => {
    // before (every market's views and accounts read from the chain every 15 s): 41 views, 41 accounts and 41 balance
    // reads in ten minutes, 7 to 12 RPC calls each at 4 to 62 markets (28 to 48 public-RPC calls a minute)
    const r = await run(PORTFOLIO, { chain: true });
    expect(r.asked["/api/portfolio"]).toBeLessThanOrEqual(21);
    expect(r.chain).toEqual({});
    expect(r.errors).toEqual([]);
  });

  test("no poll on any page is handed the same answer twice: every shared answer is younger than each poll's interval", async () => {
    for (const [page, polls, chain] of [["board", BOARD, false], ["market", MARKET, true], ["portfolio", PORTFOLIO, true]] as const) {
      const r = await run(polls, { chain });
      expect(r.errors, page).toEqual([]);
      expect(r.repeats, page).toEqual([]);
    }
  });
});
