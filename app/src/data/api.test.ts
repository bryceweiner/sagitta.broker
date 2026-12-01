// The live data client's mapping: packages/api-types' own fixtures (the documented examples) through ./api.ts onto
// the site's view model, alone and with the chain's live state over them; and the client itself against a fake fetch.
import { describe, expect, test } from "bun:test";
import { FeedResponse, MarketsResponse, WinnersResponse, type Fetch } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import type { AccountView, MarketView as ChainView } from "@sagitta/sdk";
import { getAddress, type Address } from "viem";
import { SOL_CHAINLINK_FEEDS } from "@sagitta/config/solana";
import type { ChainAccount, ChainMarket, ChainReader } from "../chain/reads";
import { price, quotePrice } from "../lib/format";
import { resolveHeld, resolveKey, slugOf } from "../lib/slug";
import { stockName } from "../lib/stocks";
import { ApiClient, FORGET_MS, SHARE_MS, categoryOf, chainPositions, chainTicket, feedSession, navEth, pairOf, pushFigures, readPoolInfo, refundTicket, toEv, toView, toWinners, weiOf } from "./api";
import { DEPLOYMENT as FIXTURE_DEPLOYMENT } from "../../e2e/fixture/chain";

const T = 1_793_793_600;
const markets = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
type Row = (typeof markets.markets)[number];
const rowOf = <K extends Row["kind"]>(kind: K) => markets.markets.find((m): m is Extract<Row, { kind: K }> => m.kind === kind)!;
/** The documented rows, stocks first: xStocks' TSLAx, the relayed BTC / USD feed, and the schema's pool kind (a coin, KOI). */
const [stockApi, btcApi, koiApi] = [rowOf("stock"), rowOf("feed"), rowOf("pool")];
/**
 * A Chainlink equity feed read directly, a kind no Elysium market uses, whose 24/5 session rules the view keeps: the
 * documented BTC row as NVIDIA's.
 */
const nvdaApi: Extract<Row, { kind: "feed" }> = {
  ...btcApi,
  symbol: "NVDA",
  ticker: "NVDA",
  category: "stock",
  badge: "chainlink",
  reading: null,
  up: { ...btcApi.up, symbol: "NVDAUP", name: "NVIDIA 100× UP" },
  down: { ...btcApi.down, symbol: "NVDADN", name: "NVIDIA 100× DOWN" },
  feed: { ...btcApi.feed, id: "NVDA/USD", feed_class: "equity24x5", account: null },
};
const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

/** A chain view over the KOI example, as readMarket returns one. */
function chainView(o: Partial<ChainView> = {}): ChainView {
  return {
    address: koiApi.market as Address,
    kind: 0,
    source: koiApi.oracle.pool as Address,
    coin: koiApi.mint as Address,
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
    epoch: [1, 0],
    token: [A(0x5a91), A(0x5a92)],
    token0: [A(0x5a81), A(0x5a92)],
    sideImpl: A(0x51de),
    leverageNow: [50, 200],
    params: { registry: A(1), burnVault: A(2), weth: A(3), dust: 10n ** 9n, virtualShares: 10n ** 9n, virtualAssets: 10n ** 9n, minLiveSupply: 10n ** 12n, minMintFloor: 10n ** 12n },
    escrow: 3n * 10n ** 16n,
    totalOwed: 0n,
    accruedBurn: 7n * 10n ** 15n,
    head: 4n,
    tail: 6n,
    lastTickWad: 0n,
    lastTime: T - 30,
    lastObs: T - 31,
    cursor: 0n,
    retireTime: 0,
    retireAnchor: 0,
    proofFee: 0n,
    quote: "0x0000000000000000000000000000000000000000",
    lastLossAt: 0,
    freezeDue: false,
    gate: { open: true, minMint: 10n ** 15n },
    ...o,
  };
}
const chainMarket = (v = chainView()): ChainMarket => ({ view: v, createdAt: T - 86_400, work: { executable: true, readingReady: true, lost: false, silent: false, retirable: false, barrier: T - 10, accruedBurn: 0n }, poolFee: 3000 });

describe("toView: the API's market row", () => {
  test("a pool market from the API alone", () => {
    const v = toView(koiApi, undefined, T);
    expect(v.key).toBe(getAddress(koiApi.market));
    expect(v.ticker).toBe("KOI");
    // the factory names side tokens from the stem ("Sagitta KOI UP"), which names nothing more: the ticker stands in
    expect(v.name).toBe("KOI");
    expect(v.kind).toBe("pool");
    expect(v.source).toBe("api");
    expect(v.side[0].pot).toBe(weiOf(0.84));
    expect(v.side[0].leverage).toBeCloseTo(117.86);
    expect(v.oracle.series.map((p) => p.ts)).toEqual(koiApi.series.map(([ts]) => ts));
    expect(v.oracle.price).toBe(0.000002134);
    expect(v.oracle.applied).toBe(0.000002131);
    // pending: DOWN pays 0.129 of its 0.99 pot
    expect(v.pending).toEqual({ payer: 1, amount: weiOf(0.129), keep: expect.closeTo(1 - 0.129 / 0.99, 9) });
    if (v.oracle.kind !== "pool") throw new Error("pool");
    // the manipulation cost Q, and the push cost 2f/(1 − f)·Q at the 1% tier
    expect(v.oracle.depth.move1pctEth).toBe(weiOf(0.86));
    expect(Number(v.oracle.depth.pushCostEth) / 1e18).toBeCloseTo(((2 * 0.01) / 0.99) * 0.86, 8);
    expect(v.oracle.depth.eth).toBeNull();
    expect(v.mintOpen).toBe(true);
  });

  test("a 24/5 feed market: the session from the API's closed flag, the 23 h gap rule from its last update", () => {
    const v = toView(nvdaApi, undefined, T);
    if (v.oracle.kind !== "feed") throw new Error("feed");
    expect(v.oracle.hours).toBe("24/5");
    expect(v.oracle.pair).toBe("NVDA / USD");
    expect(v.oracle.session.open).toBe(true);
    expect(v.oracle.gapNext).toBe(false);
    const stale = toView({ ...nvdaApi, feed: { ...nvdaApi.feed, updated_at: T - 30 * 3600 } }, undefined, T);
    expect(stale.oracle.kind === "feed" && stale.oracle.gapNext).toBe(true);
    const shut = toView({ ...nvdaApi, feed: { ...nvdaApi.feed, closed: true } }, undefined, T);
    expect(shut.oracle.kind === "feed" && shut.oracle.session.open).toBe(false);
  });

  test("an exchange-rate feed keeps the API's quote: LBTC/BTC is priced in BTC, never in dollars", () => {
    const lbtc = SOL_CHAINLINK_FEEDS.find((f) => f.key === "LBTCXR")!;
    const row: Extract<Row, { kind: "feed" }> = { ...btcApi, symbol: "LBTCXR", ticker: "LBTCXR", oracle: { ...btcApi.oracle, quote: "BTC", spot: 1.0012 }, feed: { ...btcApi.feed, id: "LBTC/BTC", account: lbtc.feed } };
    const v = toView(row, undefined, T);
    if (v.oracle.kind !== "feed") throw new Error("feed");
    expect([v.oracle.quote, v.oracle.pair]).toEqual(["BTC", "LBTC-BTC Exchange Rate"]);
    expect(quotePrice(v.oracle.price!, v.oracle.quote)).toBe(`${price(1.0012)} BTC`);
    // a USD feed stays in dollars
    expect(toView(btcApi, undefined, T).oracle.quote).toBe("USD");
  });

  test("with the chain: pots, supplies, NAVs, leverage, epochs, the gate and the queue come from the chain", () => {
    const v = toView(koiApi, chainMarket(), T);
    expect(v.source).toBe("chain");
    expect(v.side[0].pot).toBe((2n * 10n ** 18n).toString());
    expect(v.side[0].token).toBe(A(0x5a91));
    expect(v.side[0].nav).toBe(0.001);
    expect(v.side.map((s) => s.leverage)).toEqual([50, 200]);
    expect(v.epoch).toEqual([1, 0]);
    expect(v.queue).toEqual({ tickets: 2, matured: 1, escrow: (3n * 10n ** 16n).toString(), readingReady: true });
    expect(v.createdAt).toBe(T - 86_400);
    expect(v.limits).toEqual({ minMint: (10n ** 15n).toString(), minRedeem: "5000000000000" });
    // the pool's own tier (0.3%) prices the push
    expect(v.oracle.kind === "pool" && v.oracle.feeBps).toBe(30);
  });

  test("a closed mint gate reads paused, and a frozen market frozen", () => {
    expect(toView(koiApi, chainMarket(chainView({ gate: { open: false, minMint: 1n } })), T)).toMatchObject({ status: "paused", mintOpen: false });
    expect(toView(koiApi, chainMarket(chainView({ status: 2 })), T)).toMatchObject({ status: "frozen", mintOpen: false });
  });

  test("a stock token's market: its name from config's stock list, never its side tokens' stem; its session from the calendar when the API leaves it to the site", () => {
    // the factory names a market's side tokens from the Registry's stem ("Sagitta TSLA UP"): the token's own name comes
    // from config's stock list, by the mint its feed relays, else by its own symbol
    const chainNamed = { ...stockApi, up: { ...stockApi.up, name: "Sagitta TSLA UP" }, down: { ...stockApi.down, name: "Sagitta TSLA DOWN" } };
    const v = toView(chainNamed, undefined, T);
    expect(v.name).toBe("Tesla xStock");
    expect(stockName(v)).toBe("Tesla");
    expect(toView({ ...chainNamed, feed: { ...chainNamed.feed, account: null } }, undefined, T).name).toBe("Tesla xStock");
    // a feed market's side tokens name only its stem too: the ticker stands in, never "Sagitta NVDA UP"
    expect(toView({ ...nvdaApi, up: { ...nvdaApi.up, name: "Sagitta NVDA UP" } }, undefined, T).name).toBe("NVDA");
    // xStocks' TSLAx trades around the clock; Ondo's TSLAon follows its stock's session: open on a Wednesday, closed for
    // the weekend on a Saturday, while the API sends null and leaves it to the site
    const saturday = Math.floor(Date.parse("2026-11-07T17:00:00Z") / 1000);
    expect(toView(chainNamed, undefined, saturday).oracle).toMatchObject({ kind: "stock", session: null });
    const ondo = { ...chainNamed, symbol: "TSLAon", issuer: "ondo" as const, feed: { ...chainNamed.feed, account: "KeGv7bsfR4MheC1CkmnAVceoApjrkvBhHYjWb67ondo" } };
    expect(ondo.session).toBeNull();
    const on = toView(ondo, undefined, saturday);
    expect(on.name).toBe("Tesla (Ondo Tokenized)");
    expect(on.oracle).toMatchObject({ kind: "stock", issuer: "ondo", session: "weekend" });
    expect(toView(ondo, undefined, T).oracle).toMatchObject({ session: "open" });
    // the API's own word stands when it gives one
    expect(toView({ ...ondo, session: "open" }, undefined, saturday).oracle).toMatchObject({ session: "open" });
  });

  test("a row whose kind the chain contradicts takes no mints, and only a Chainlink market on a stock's feed is a stock", () => {
    // the chain says Feed for a pool row; V4 is a pool too
    expect(toView(koiApi, chainMarket(chainView({ kind: 1 })), T).mintOpen).toBe(false);
    expect(toView(koiApi, chainMarket(chainView({ kind: 2 })), T).mintOpen).toBe(true);
    // a pool row the API labels a stock is shown as a memecoin
    expect(toView({ ...koiApi, category: "stock" }, undefined, T).category).toBe("memecoin");
    expect(toView(nvdaApi, undefined, T).category).toBe("stock");
    expect(categoryOf("stock", "feed", false)).toBe("other");
    expect(categoryOf("stock", "feed", null)).toBe("stock");
    expect(categoryOf("crypto", "pool", null)).toBe("crypto");
  });
});

describe("the feed, the winners and the books", () => {
  const events = FeedResponse.parse(EXAMPLES.getFeed!.response!.global!.value).events.map(toEv);

  test("every example event maps, with EVM ids, and the new roll and convert kinds carry their epoch", () => {
    expect(events.map((e) => e.kind)).toEqual(["mint", "rebalance", "commit", "redeem", "listed", "roll", "convert"]);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
    expect(events.find((e) => e.kind === "roll")).toMatchObject({ side: 0, epoch: 1 });
    expect(events.find((e) => e.kind === "convert")).toMatchObject({ side: 0, epoch: 0, shares: weiOf(0.5) });
    // a commit with a quote is a mint ticket
    expect(events.find((e) => e.kind === "commit")).toMatchObject({ op: "mint", eth: "100000000000000000" });
  });

  test("winners keep exits only, and the boards and refs every period", () => {
    const w = toWinners(WinnersResponse.parse(EXAMPLES.getWinners!.response!.winners!.value));
    expect(w.wins.map((x) => x.side)).toEqual([1]);
    expect(Object.keys(w.boards!)).toEqual(["24h", "7d", "30d", "all"]);
    expect(w.refs!["24h"][0]).toMatchObject({ mints: 2 });
    // the boards are in HYPE as the API gives them: no USD price is folded in
    expect(w).not.toHaveProperty("ethUsd");
  });

  test("the chain's account: current shares at NAV, an older epoch at its conversion, tickets with their maturity", () => {
    const cv = chainView();
    const v = toView(koiApi, chainMarket(cv), T);
    const me = A(0xa11ce);
    const account: AccountView = {
      market: cv.address,
      account: me,
      owed: 21n * 10n ** 14n,
      referrer: A(0),
      sides: [
        { shares: 10n ** 18n, payout: 96n * 10n ** 13n, old: [{ epoch: 0, token: A(0x5a81), balance: 3n * 10n ** 18n, converted: 2n * 10n ** 18n }], totalShares: 3n * 10n ** 18n },
        { shares: 0n, payout: 0n, old: [], totalShares: 0n },
      ],
    };
    const tickets: ChainAccount["tickets"] = [
      { id: 5n, recipient: me, commitTime: T - 5, side: 0, kind: 0, referred: false, anchor: 0, amount: 10n ** 16n, refundTo: A(0xb0b), epoch: 0, feePaid: false, maturity: "waiting" },
      { id: 4n, recipient: me, commitTime: T - 50, side: 1, kind: 1, referred: false, anchor: 0, amount: 10n ** 18n, refundTo: me, epoch: 0, feePaid: false, maturity: "due" },
    ];
    const pos = chainPositions({ account, tickets }, cv, v);
    expect(pos).toHaveLength(1);
    expect(pos[0]!.shares).toBe((10n ** 18n).toString());
    expect(pos[0]!.old![0]).toMatchObject({ epoch: 0, balance: (3n * 10n ** 18n).toString(), converted: (2n * 10n ** 18n).toString() });
    expect(pos[0]!.old![0]!.valueEth).toBeGreaterThan(0);
    expect(pos[0]!.valueEth).toBeCloseTo(0.00096 + pos[0]!.old![0]!.valueEth, 12);
    const [waiting, due] = tickets.map((t) => chainTicket(t, v, me));
    expect(waiting).toMatchObject({ state: "pending", maturity: "waiting", refundTo: A(0xb0b), op: "mint" });
    expect(due).toMatchObject({ state: "matured", maturity: "due", op: "redeem" });
    const refund = refundTicket({ ...events[2]!, kind: "refund", reason: "its reading was lost" }, me);
    expect(refund).toMatchObject({ state: "refunded", reason: "its reading was lost" });
  });
});

describe("listing times and names", () => {
  // two markets on one feed: the first listed has the HIGHER address, the later one a lower (grindable) address
  const FIRST = getAddress("0x9000000000000000000000000000000000000009");
  const LATER = getAddress("0x0000000000000000000000000000000000c0ffee");
  const sib = (market: string, listed_at: number) => ({ ...nvdaApi, market, listed_at });

  test("without the chain, the API's listed_at keeps the first-listed sibling the lead", () => {
    const a = toView(sib(FIRST, T - 9 * 86_400), undefined, T);
    const b = toView(sib(LATER, T - 86_400), undefined, T);
    expect(a.createdAt).toBe(T - 9 * 86_400);
    expect(a.source).toBe("api");
    const lead = slugOf(a, [a, b]);
    const r = resolveKey(lead, [a, b]);
    expect(r.type === "found" && r.market.address).toBe(FIRST);
    expect(slugOf(b, [a, b])).not.toBe(lead);
  });

  test("the chain's listing time wins, then the reader's cache of an earlier read, then the API's", () => {
    expect(toView(koiApi, chainMarket(), T).createdAt).toBe(T - 86_400);
    expect(toView(koiApi, undefined, T, T - 5_000).createdAt).toBe(T - 5_000);
    expect(toView(koiApi, undefined, T).createdAt).toBe(koiApi.listed_at);
    expect(koiApi.listed_at).toBeGreaterThan(0);
  });

  test("a page holds its market while the board comes from the API alone, and re-resolves on a live board", () => {
    const a = toView(sib(FIRST, T - 9 * 86_400), undefined, T);
    const b = toView(sib(LATER, T - 86_400), undefined, T);
    // say the fallback's order had put the later market first: an open page on the earlier one stays on it
    const swapped = [{ ...a, createdAt: T }, { ...b, createdAt: 1 }];
    const key = slugOf(a, [a, b]);
    expect(resolveKey(key, swapped).type === "found" && (resolveKey(key, swapped) as { market: { address: string } }).market.address).toBe(LATER);
    const held = resolveHeld(key, swapped, { key, address: FIRST });
    expect(held.type === "found" && held.market.address).toBe(FIRST);
    // another key, or a live board, resolves afresh
    expect(resolveHeld("eth-usd-x", swapped, { key, address: FIRST }).type).not.toBe("found");
    const live = swapped.map((v) => ({ ...v, source: "chain" as const }));
    const fresh = resolveHeld(key, live, { key, address: FIRST });
    expect(fresh.type === "found" && fresh.market.address).toBe(LATER);
  });

  test("tickers, symbols and names lose invisible, control and bidi characters before they are shown", () => {
    const row = { ...koiApi, ticker: "PO\u200bNS", up: { ...koiApi.up, symbol: "PONS\u202eUP", name: "Po\u200dns\u202e 100× UP" } };
    const v = toView(row, undefined, T);
    expect(v.ticker).toBe("PONS");
    expect(v.name).toBe("Pons");
    expect(v.side[0].symbol).toBe("PONSUP");
    expect(v.side[0].name).toBe("Pons 100× UP");
    const e = toEv({ ...FeedResponse.parse(EXAMPLES.getFeed!.response!.global!.value).events[0]!, ticker: "\u202eFROG\u2066" });
    expect(e.ticker).toBe("FROG");
  });
});

describe("helpers", () => {
  test("units", () => {
    expect(weiOf(0.05)).toBe("50000000000000000");
    expect(weiOf(-1)).toBe("0");
    expect(weiOf(null)).toBe("0");
    expect(navEth(10n ** 33n)).toBe(0.001);
    expect(pairOf("TSLA/USD")).toBe("TSLA / USD");
    expect(pairOf("ETH / USD")).toBe("ETH / USD");
    expect(pushFigures(null, 10_000)).toEqual({ pushCostEth: null, pushableAboveEth: null });
  });

  test("a closed session names its closure from the calendar when the API agrees, and only the API's word when not", () => {
    const saturday = Date.parse("2026-11-07T17:00:00Z") / 1000;
    expect(feedSession(true, saturday)).toMatchObject({ open: false, why: "weekend" });
    expect(feedSession(false, saturday)).toEqual({ open: true, next: null, why: null, holiday: null });
  });
});

describe("ApiClient", () => {
  /** A fetch that answers each path with an example, and 404 elsewhere; it records what was asked. */
  function fakeFetch(answers: Record<string, unknown>): { fetch: Fetch; asked: string[] } {
    const asked: string[] = [];
    const fetch: Fetch = async (url) => {
      const u = new URL(url);
      const key = `${u.pathname}${u.search}`;
      asked.push(key);
      const body = answers[key] ?? answers[u.pathname];
      return body === undefined ? { ok: false, status: 404, text: async () => JSON.stringify({ error: "no such route" }) } : { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    return { fetch, asked };
  }

  test("reads the board through api-types, with no chain: the API's snapshot stands in", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value });
    const c = new ApiClient("https://api.example", null, f.fetch);
    const snap = await c.markets();
    // the stock-token market (TSLAx, on its relayed feed) is a stock view here, on its ticker, with its own symbol; the
    // relayed BTC / USD feed is crypto, with its Solana feed's heartbeat and deviation from config's list; the Pump.fun coin
    // PIP is a memecoin on its pool feed, from Solana, priced in SOL
    expect(snap.markets.map((m) => m.ticker)).toEqual(["TSLA", "BTC", "PIP", "KOI"]);
    expect(snap.markets.map((m) => [m.kind, m.category, m.origin])).toEqual([
      ["stock", "stock", null],
      ["feed", "crypto", null],
      ["feed", "memecoin", "solana"],
      ["pool", "memecoin", null],
    ]);
    expect(snap.markets[2]!.oracle).toMatchObject({ kind: "feed", badge: "relayed", pair: "PIP / SOL", quote: "SOL" });
    expect(snap.markets[0]!.symbol).toBe("TSLAx");
    expect(snap.markets[0]!.oracle).toMatchObject({ kind: "stock", badge: "relayed", issuer: "xstocks" });
    expect(snap.markets[1]!.oracle).toMatchObject({ kind: "feed", badge: "relayed", pair: "BTC / USD", hours: "24/7", heartbeatS: 180, deviationBps: 50 });
    expect(snap.markets.every((m) => m.source === "api")).toBe(true);
    // shared for a moment: a second call reads nothing new
    await c.market(snap.markets[0]!.key);
    expect(f.asked.filter((a) => a === "/api/markets")).toHaveLength(1);
  });

  test("a failed chain read keeps every market's listing time: the reader's cache first, else the API's listed_at", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value });
    const cached = new Map([[koiApi.market.toLowerCase(), T - 77]]);
    const reader = {
      markets: async () => {
        throw new Error("HTTP 429");
      },
      listedAt: (m: string) => cached.get(m.toLowerCase()),
    } as unknown as ChainReader;
    const snap = await new ApiClient("https://api.example", reader, f.fetch).markets();
    expect(snap.markets.every((m) => m.source === "api")).toBe(true);
    const pip = EXAMPLES.getMarkets!.response!.board!.value as { markets: { symbol: string; listed_at: number }[] };
    expect(snap.markets.map((m) => m.createdAt)).toEqual([stockApi.listed_at, btcApi.listed_at, pip.markets.find((m) => m.symbol === "PIP")!.listed_at, T - 77]);
    expect(snap.markets.every((m) => m.createdAt > 0)).toBe(true);
  });

  test("the board is the API's alone: no chain read, and the burn vault as the API read it (BurnVault.totals())", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value });
    const chain: string[] = [];
    const reader = new Proxy({ listedAt: () => undefined }, { get: (t, k) => (k in t ? t[k as keyof typeof t] : () => void chain.push(String(k))) }) as unknown as ChainReader;
    let now = 1_000_000;
    const c = new ApiClient("https://api.example", reader, f.fetch, { now: () => now });
    const snap = await c.markets();
    expect(chain).toEqual([]);
    expect(snap.markets.every((m) => m.source === "api")).toBe(true);
    const board = EXAMPLES.getMarkets!.response!.board!.value as { markets: { accrued_burn_hype: number }[]; burn: { vault_hype: number; burned_coin: number; spent_hype: number } };
    expect(snap.burn.vaultEth).toBe(weiOf(board.burn.vault_hype));
    expect(snap.burn).toMatchObject({ burned: String(board.burn.burned_coin), buyAndBurn: board.burn.spent_hype > 0 });
    // a box that sends no vault totals: the burn share the rows hold, summed
    const bare = await new ApiClient("https://api.example", reader, fakeFetch({ "/api/markets": { ...board, burn: null } }).fetch).markets();
    expect(bare.burn.vaultEth).toBe(board.markets.reduce((t, m) => t + BigInt(weiOf(m.accrued_burn_hype)), 0n).toString());
    expect(BigInt(bare.burn.vaultEth)).toBeGreaterThan(0n);
    now += SHARE_MS.markets;
    await c.markets();
    expect(f.asked.filter((a) => a === "/api/markets")).toHaveLength(2);
    expect(f.asked).toEqual(["/api/markets", "/api/markets"]);
  });

  test("the open market reads the chain for that market alone; when the chain fails, the API's snapshot stands in", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value });
    const asked: string[][] = [];
    let fail = false;
    const reader = {
      markets: async (ms: string[]) => {
        asked.push(ms.map((m) => m.toLowerCase()));
        if (fail) throw new Error("resting after a rate limit");
        return new Map([[koiApi.market.toLowerCase(), chainMarket(chainView({ tail: 4n }))]]);
      },
      listedAt: () => undefined,
    } as unknown as ChainReader;
    const c = new ApiClient("https://api.example", reader, f.fetch);
    const v = await c.market(getAddress(koiApi.market));
    expect(asked).toEqual([[koiApi.market.toLowerCase()]]);
    expect(v?.source).toBe("chain");
    expect(v?.side[0].pot).toBe((2n * 10n ** 18n).toString());
    fail = true;
    const off = await c.market(getAddress(koiApi.market));
    expect(off?.source).toBe("api");
    expect(off?.side[0].pot).toBe(weiOf(koiApi.up.pot_hype));
  });

  test("/new's pool: the pool's own fee tier wherever the factory answers it, and the factory's refusals before any simulation", async () => {
    const d = { ...FIXTURE_DEPLOYMENT, multicall3: undefined };
    const POOL3 = A(0x9003);
    const blockedCoin = A(0xb10c);
    const client = {
      getBlockNumber: async () => 100n,
      readContract: async (c: { address: string; functionName: string; args?: readonly unknown[] }) => {
        const coin = String(c.args?.[0] ?? "").toLowerCase();
        switch (c.functionName) {
          case "name":
            return "Coin";
          case "symbol":
            return "COIN";
          case "coinBlocked":
            return coin === blockedCoin.toLowerCase();
          // a designated pool: the same pool at every tier asked
          case "canonicalPool":
            return [POOL3, true];
          case "fee":
            return 3_000;
          case "slot0":
            return [0n, 0, 0, 80, 80, 0, true];
        }
        throw new Error(`unexpected ${c.functionName}`);
      },
    };
    const chain = { client, deployment: d } as unknown as Pick<ChainReader, "client" | "deployment">;
    // found at the 0.01% tier, listed at the pool's own 0.3%
    const p = (await readPoolInfo(chain, A(0xc01), []))!;
    expect(p).toMatchObject({ pool: POOL3, feeBps: 30, cardinality: 80, listable: true, reason: null });
    expect((await readPoolInfo(chain, blockedCoin, []))!).toMatchObject({ listable: false, reason: expect.stringContaining("blocks") });
    // it reads no launchpad's records and names no other line's contracts: only the Registry, the factory and the pool
    expect(p.launchpad).toBe("uniswap");
    // a side token of a market on the board
    const board = [toView(koiApi, undefined, T)];
    expect((await readPoolInfo(chain, board[0]!.side[1].token, board))!).toMatchObject({ listable: false, reason: "a Sagitta side token" });
  });

  test("the ticket's book is one market read from the chain; a portfolio is one API call, with no chain read", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value, "/api/feed": { at: 0, events: [] }, "/api/portfolio": EXAMPLES.getPortfolio!.response!.portfolio!.value });
    const reads: string[] = [];
    const account = (market: Address): ChainAccount => ({
      account: { market, account: A(0xa11ce), owed: 5n, referrer: A(0), sides: [{ shares: 7n, payout: 6n, old: [], totalShares: 7n }, { shares: 0n, payout: 0n, old: [], totalShares: 0n }] },
      tickets: [],
    });
    const reader = {
      markets: async () => new Map([[koiApi.market.toLowerCase(), chainMarket(chainView({ tail: 4n }))]]),
      views: async (ms: string[]) => (reads.push(`views ${ms.length}`), ms.map((m) => chainView({ address: m as Address, tail: 4n }))),
      recent: () => undefined,
      accounts: async (vs: ChainView[]) => (reads.push(`accounts ${vs.length}`), new Map(vs.map((v) => [v.address.toLowerCase() as Address, account(v.address)]))),
      balance: async () => (reads.push("balance"), 10n ** 18n),
      listedAt: () => undefined,
    } as unknown as ChainReader;
    const c = new ApiClient("https://api.example", reader, f.fetch);
    // the ticket: this market alone, live
    const one = await c.book(A(0xa11ce), { market: getAddress(koiApi.market) });
    expect(reads).toEqual(["balance", "accounts 1"]);
    expect(one.eth).toBe((10n ** 18n).toString());
    expect(one.positions.map((p) => p.market)).toEqual([getAddress(koiApi.market)]);
    expect(one.owedBy).toEqual([{ market: getAddress(koiApi.market), ticker: "KOI", owed: "5" }]);
    // anyone's portfolio: GET /api/portfolio alone, no chain read, and the same with no chain at all
    reads.length = 0;
    const all = await c.book(A(0xa11ce));
    expect(reads).toEqual([]);
    expect(f.asked.filter((a) => a.startsWith("/api/portfolio"))).toHaveLength(1);
    // TSLA DOWN at its epoch; BTC UP held only in a closed epoch, under `old` at its conversion
    expect(all.positions.map((p) => [p.ticker, p.side, p.shares, p.old?.length])).toEqual([
      ["TSLA", 1, "2300000000000000000", 0],
      ["BTC", 0, "0", 1],
    ]);
    expect(all.positions[1]!.old![0]).toMatchObject({ epoch: 0, balance: "2000000000000000000", converted: "1500000000000000000" });
    expect(all.tickets[0]).toMatchObject({ op: "mint", state: "pending", maturity: "waiting", amount: "100000000000000000" });
    expect(all).toMatchObject({ eth: weiOf(0.031), ethKnown: true, owed: "700000000000000", referrer: getAddress("0xca70000000000000000000000000000000000003") });
    expect(all.owedBy).toEqual([{ market: getAddress(stockApi.market), ticker: "TSLA", owed: "700000000000000" }]);
    expect(f.asked.some((a) => a.startsWith("/api/arena"))).toBe(false);
    const off = await new ApiClient("https://api.example", null, f.fetch).book(A(0xa11ce));
    expect(off.positions).toHaveLength(2);
    // the market's ticket needs the chain: a build that reads none says so
    expect(new ApiClient("https://api.example", null, f.fetch).book(A(0xa11ce), { market: getAddress(koiApi.market) })).rejects.toThrow(/reads no chain/);
  });

  test("polls of one path share one request: at once, and within its TTL; each query its own; a send forgets them all", async () => {
    const f = fakeFetch({
      "/api/feed": EXAMPLES.getFeed!.response!.global!.value,
      "/api/winners": EXAMPLES.getWinners!.response!.winners!.value,
      "/api/price": EXAMPLES.getPrice!.response!.price!.value,
      "/api/leaders": EXAMPLES.getLeaders!.response!.markets!.value,
    });
    let now = 1_000_000;
    const c = new ApiClient("https://api.example", null, f.fetch, { now: () => now });
    const n = (path: string) => f.asked.filter((a) => a === path).length;
    // the board's and the live toasts' feed polls, at once: one request
    const [a, b] = await Promise.all([c.feed(), c.feed()]);
    expect(a).toBe(b);
    expect(n("/api/feed")).toBe(1);
    // within the TTL: the same answer, no request
    now += SHARE_MS.feed - 1;
    await c.feed();
    expect(n("/api/feed")).toBe(1);
    now += 1;
    await c.feed();
    expect(n("/api/feed")).toBe(2);
    // a market's feed and a wallet's are their own
    await Promise.all([c.feed({ market: A(1) }), c.feed({ market: A(1) }), c.feed({ actor: A(2), n: 200 }), c.feed({ actor: A(2), n: 200 })]);
    expect(n(`/api/feed?m=${A(1)}`)).toBe(1);
    expect(n(`/api/feed?w=${A(2)}&n=200`)).toBe(1);
    // four winners polls and the price poll: one winners request and one price request between them
    await Promise.all([c.winners(), c.winners(), c.winners(), c.winners(), c.price()]);
    expect(n("/api/winners")).toBe(1);
    expect(n("/api/price")).toBe(1);
    await Promise.all([c.marketStats(24), c.marketStats(24)]);
    expect(n("/api/leaders?markets=24")).toBe(1);
    // a transaction landed: every next poll asks again
    c.forget();
    await Promise.all([c.feed(), c.winners()]);
    expect(n("/api/feed")).toBe(3);
    expect(n("/api/winners")).toBe(2);
    // and for FORGET_MS no answer is reused (the indexer may not have the event yet), though polls at once still share
    now += 1_000;
    await Promise.all([c.feed(), c.feed()]);
    expect(n("/api/feed")).toBe(4);
    now += FORGET_MS;
    await c.feed();
    await c.feed();
    expect(n("/api/feed")).toBe(5);
  });

  test("a failed request is not kept: the next poll asks again", async () => {
    let fail = true;
    const asked: string[] = [];
    const fetch: Fetch = async (url) => {
      asked.push(url);
      return fail ? { ok: false, status: 503, text: async () => JSON.stringify({ error: "busy" }) } : { ok: true, status: 200, text: async () => JSON.stringify(EXAMPLES.getPrice!.response!.price!.value) };
    };
    const c = new ApiClient("https://api.example", null, fetch);
    await expect(c.price()).rejects.toThrow("busy");
    fail = false;
    expect((await c.price()).hypeUsd).toBeGreaterThan(0);
    expect(asked).toHaveLength(2);
  });

  test("the price is /api/price's hypeUsd, and a stale one (null) stays null: no older price stands in", async () => {
    let answer: unknown = { hypeUsd: 25.5, at: 1_000_000 };
    const fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(answer) });
    const c = new ApiClient("https://api.example", null, fetch, { now: (() => { let t = 0; return () => (t += 60_000); })() });
    expect(await c.price()).toEqual({ hypeUsd: 25.5, at: 1_000 });
    answer = { hypeUsd: null, at: 1_000_000 };
    expect((await c.price()).hypeUsd).toBeNull();
    answer = { hypeUsd: null, at: null };
    expect(await c.price()).toEqual({ hypeUsd: null, at: null });
  });

  test("peek gives the live view only while it is as fresh as the page's poll: read after the last board, at most 10 s ago", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value });
    let now = 1_000_000;
    const reader = {
      markets: async () => new Map([[koiApi.market.toLowerCase(), chainMarket(chainView({ tail: 4n }))]]),
      listedAt: () => undefined,
    } as unknown as ChainReader;
    const c = new ApiClient("https://api.example", reader, f.fetch, { now: () => now });
    const key = getAddress(koiApi.market);
    await c.market(key);
    expect(c.peek(key)?.source).toBe("chain");
    // older than the page's own poll would be: the board's row instead, which says it is the API's
    now += 10_001;
    expect(c.peek(key)?.source).toBe("api");
    // a live view read before the board loaded again is older than that board: the board's row
    await c.market(key);
    expect(c.peek(key)?.source).toBe("chain");
    now += SHARE_MS.markets;
    await c.markets();
    expect(c.peek(key)?.source).toBe("api");
  });

  test("the market page renders before the chain answers: peek has the board's row, then the last live view", async () => {
    const f = fakeFetch({ "/api/markets": EXAMPLES.getMarkets!.response!.board!.value });
    const reader = {
      markets: async () => new Map([[koiApi.market.toLowerCase(), chainMarket(chainView({ tail: 4n }))]]),
      listedAt: () => undefined,
    } as unknown as ChainReader;
    const c = new ApiClient("https://api.example", reader, f.fetch);
    const key = getAddress(koiApi.market);
    expect(c.peek(key)).toBeNull();
    await c.markets();
    expect(c.peek(key)?.source).toBe("api");
    await c.market(key);
    expect(c.peek(key)?.source).toBe("chain");
  });

  test("the chain read starts with the board's, and the count of due tickets never holds the view back", async () => {
    let releaseBoard!: () => void;
    const board = new Promise<void>((r) => (releaseBoard = r));
    const fetch: Fetch = async (url) => {
      await board;
      return { ok: true, status: 200, text: async () => JSON.stringify(EXAMPLES.getMarkets!.response!.board!.value) };
    };
    const order: string[] = [];
    let due!: (n: number) => void;
    const reader = {
      markets: async () => (order.push("chain"), new Map([[koiApi.market.toLowerCase(), chainMarket()]])),
      // a queue read that has not answered yet
      dueTickets: () => (order.push("due"), new Promise<number>((r) => (due = r))),
      listedAt: () => undefined,
    } as unknown as ChainReader;
    const c = new ApiClient("https://api.example", reader, fetch);
    const key = getAddress(koiApi.market);
    const first = c.market(key);
    await Promise.resolve();
    // before any board: the chain read is already on its way
    expect(order).toEqual(["chain"]);
    releaseBoard();
    const v = await first;
    // the view is back while the queue read still runs: at least one ticket due
    expect(v?.source).toBe("chain");
    expect(v?.queue.matured).toBe(1);
    expect(order).toEqual(["chain", "due"]);
    due(3);
    await Promise.resolve();
    // the next poll carries the count, and asks the queue nothing more while it stands
    expect((await c.market(key))?.queue.matured).toBe(3);
    expect(order).toEqual(["chain", "due", "chain"]);
  });

  test("an API error surfaces as the server's own words", async () => {
    const c = new ApiClient("https://api.example", null, fakeFetch({}).fetch);
    await expect(c.winners()).rejects.toThrow("no such route");
  });

  test("a response that breaks its schema is refused", async () => {
    const c = new ApiClient("https://api.example", null, fakeFetch({ "/api/price": { hypeUsd: -1, at: 0 } }).fetch);
    await expect(c.price()).rejects.toThrow(/unexpected response/);
  });
});
