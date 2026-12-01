// Siblings (several markets on one stock token, one feed or one coin, and a stock's tokens under its ticker) and the /m/:key
// slugs over market views, plus the switcher's pills.
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { PONS } from "@sagitta/config";
import { houseOf } from "../config";
import { MarketPills } from "../components/Terminal";
import type { Address, MarketView } from "../data/types";
import { leadMarket, marketTag, oracleTag, relation, siblingGroups, siblingsOf, siblingTag, sortMarkets } from "./order";
import { identity, resolveKey, slugOf } from "./slug";

const DAY = 86_400;
const NOW = 1_793_793_600;
const addr = (tail: string) => `0x${tail.padStart(40, "0")}` as Address;
const wei = (x: number) => (BigInt(Math.round(x * 1e6)) * 10n ** 12n).toString();

function view(o: {
  key: Address;
  ticker: string;
  kind: "pool" | "feed" | "stock";
  asset: Address | null;
  source: Address;
  pots: [number, number];
  ageDays: number;
  version?: number;
  status?: MarketView["status"];
  symbol?: string;
  issuer?: "xstocks" | "ondo" | "backpack";
  session?: "open" | "closed" | "weekend" | null;
}): MarketView {
  const side = (pot: number, sym: string) => ({ symbol: sym, name: sym, token: addr(`51de${sym.length}`), pot: wei(pot), supply: wei(pot * 1000), nav: 0.001, leverage: 100, live: true });
  const badge = o.kind === "pool" ? ("history" as const) : o.kind === "stock" ? ("relayed" as const) : ("chainlink" as const);
  const base = { series: [], price: 1, applied: 1, appliedAt: 0, readingAt: 0, appliedReadingAt: 0, badge, reading: null };
  return {
    key: o.key,
    version: o.version ?? 1,
    ticker: o.ticker,
    symbol: o.symbol ?? o.ticker,
    name: o.ticker,
    asset: o.asset,
    kind: o.kind,
    category: o.kind === "pool" ? "memecoin" : o.kind === "stock" ? "stock" : "crypto",
    status: o.status ?? "active",
    leverage: 100,
    createdAt: NOW - o.ageDays * DAY,
    side: [side(o.pots[0], `${o.ticker}UP`), side(o.pots[1], `${o.ticker}DN`)],
    oracle:
      o.kind === "pool"
        ? {
            ...base,
            kind: "pool",
            venue: "uniswap-v3",
            pool: o.source,
            feeBps: 100,
            quote: "HYPE",
            quoteToken: null,
            refEth: null,
            cardinality: 1024,
            lastObsTs: 0,
            depth: { eth: "0", move1pctEth: "0", pushCostEth: "0", pushableAboveEth: "0", lockedPct: 0, verified: false },
          }
        : o.kind === "stock"
          ? { ...base, kind: "stock", venue: "jupiter", feed: o.source, mint: null, issuer: o.issuer ?? "xstocks", quote: "USD", session: o.session ?? null }
          : {
            ...base,
            kind: "feed",
            venue: "chainlink",
            feed: o.source,
            pair: `${o.ticker} / USD`,
            quote: "USD",
            account: null,
            hours: "24/7",
            heartbeatS: 3600,
            deviationBps: 5,
            roundId: "1",
            updatedAt: 0,
            multiplier: null,
            session: { open: true, next: null, why: null, holiday: null },
            gapNext: false,
          },
    pending: null,
    queue: { tickets: 0, matured: 0, escrow: "0", readingReady: false },
  };
}

const PONS_POOL = addr("9001");
const ETH_FEED = addr("fe0d");
// two markets on the PONS coin (its one canonical pool), two on the ETH / USD feed, a lone BTC feed, and a copycat
// "PONS" that is another coin on another pool
const pons = view({ key: addr("a1a2b3c4d5e6f"), ticker: "PONS", kind: "pool", asset: PONS.token, source: PONS_POOL, pots: [12, 9], ageDays: 30 });
const pons2 = view({ key: addr("b2b3c4d5e6f70"), ticker: "PONS", kind: "pool", asset: PONS.token.toLowerCase() as Address, source: PONS_POOL, pots: [1, 2.5], ageDays: 5 });
const copy = view({ key: addr("c0c0c0c0c0c0"), ticker: "PONS", kind: "pool", asset: addr("dead"), source: addr("9002"), pots: [40, 40], ageDays: 1 });
const eth = view({ key: addr("e71100000001"), ticker: "ETH", kind: "feed", asset: null, source: ETH_FEED, pots: [18, 17], ageDays: 30 });
const eth2 = view({ key: addr("e71100000002"), ticker: "ETH", kind: "feed", asset: null, source: ETH_FEED, pots: [2.6, 1.1], ageDays: 8, version: 2 });
const btc = view({ key: addr("b7c000000001"), ticker: "BTC", kind: "feed", asset: null, source: addr("fe0e"), pots: [9, 11], ageDays: 30 });
const board = [pons, eth, copy, btc, pons2, eth2];

describe("siblings", () => {
  test("siblingGroups puts each coin's and each feed's markets together, at the best-ranked member's place", () => {
    const groups = siblingGroups(board);
    expect(groups.map((g) => [g.lead.key, ...g.siblings.map((s) => s.key)])).toEqual([[pons.key, pons2.key], [eth.key, eth2.key], [copy.key], [btc.key]]);
    // the members keep the order given, so the group follows the sort
    const bySmall = siblingGroups([eth2, btc, pons2, eth, pons]);
    expect(bySmall.map((g) => [g.lead.key, ...g.siblings.map((s) => s.key)])).toEqual([[eth2.key, eth.key], [btc.key], [pons2.key, pons.key]]);
    // never deduped: every market is in exactly one group
    expect(groups.flatMap((g) => [g.lead, ...g.siblings]).length).toBe(board.length);
    expect(siblingGroups([])).toEqual([]);
  });
  test("a shared canonical pool joins two markets even when one view lacks the coin's address", () => {
    const noAsset = { ...pons2, asset: null };
    expect(siblingGroups([pons, noAsset]).length).toBe(1);
    expect(relation(noAsset, pons)).toBe("same coin");
  });
  test("siblingsOf finds the other markets on the same coin or feed, never a copycat symbol", () => {
    expect(siblingsOf(pons, board)).toEqual([pons2]);
    expect(siblingsOf(pons2, board)).toEqual([pons]);
    expect(siblingsOf(eth2, board)).toEqual([eth]);
    expect(siblingsOf(copy, board)).toEqual([]);
    expect(siblingsOf(btc, board)).toEqual([]);
    // the market itself is never its own sibling, even as another object with the same key in another case
    expect(siblingsOf(pons, [...board, { ...pons, key: pons.key.toUpperCase().replace("0X", "0x") as Address }])).toEqual([pons2]);
  });
  test("relation says same coin or same feed", () => {
    expect(relation(pons2, pons)).toBe("same coin");
    expect(relation(eth2, eth)).toBe("same feed");
    expect(relation(btc, eth)).toBe("via a sibling");
    expect(relation(copy, pons)).toBe("via a sibling");
  });
  test("siblingTag and marketTag show what tells siblings apart: version, listing age and the address tag", () => {
    expect(siblingTag(eth2, NOW)).toBe("v2 · listed 8d ago · e71100000002");
    expect(marketTag(btc, board, NOW)).toBe(oracleTag(btc));
    expect(marketTag(eth, board, NOW)).toBe(`Chainlink · ETH / USD · 24/7 · v1 · listed 30d ago · ${eth.key.slice(-12)}`);
    expect(marketTag(pons2, board, NOW)).toBe(`Uniswap V3 · PONS/WHYPE 1% · 2-obs · v1 · listed 5d ago · ${pons2.key.slice(-12)}`);
  });
  test("stocks lead every order, then crypto, then the memecoins; with no house market (Elysium) no coin is pinned above its sort", () => {
    const nvda = view({ key: addr("5700c0000001"), ticker: "NVDA", symbol: "NVDAx", kind: "stock", asset: null, source: addr("fe0f"), pots: [0.1, 0.1], ageDays: 1 });
    for (const sort of ["volume", "newest", "oldest", "disparity"] as const) {
      const rows = sortMarkets([copy, eth, pons2, nvda, pons], null, sort).rows;
      expect(rows[0]!.key).toBe(nvda.key);
      expect(rows[1]!.key).toBe(eth.key);
      expect(rows.slice(2).map((v) => v.key).sort()).toEqual([pons.key, pons2.key, copy.key].sort());
      // the two markets on the one coin stay one group, wherever the sort puts it
      expect(siblingGroups(rows).find((g) => [pons.key, pons2.key].includes(g.lead.key))!.siblings.length).toBe(1);
    }
    // by volume the copycat's bigger pots lead the memecoins: nothing is the house's
    expect(sortMarkets([copy, eth, pons2, nvda, pons], null, "volume").rows[2]!.key).toBe(copy.key);
  });
  test("the lead market is the biggest open stock, then any stock, then (with no house coin on Elysium) whatever leads the order", () => {
    const stock = (tail: string, pots: [number, number], open: boolean): MarketView =>
      view({ key: addr(tail), ticker: `S${tail}`, symbol: `S${tail}on`, kind: "stock", issuer: "ondo", session: open ? "open" : "weekend", asset: null, source: addr(`f${tail}`), pots, ageDays: 1 });
    const shut = stock("5701", [9, 9], false);
    const small = stock("5702", [0.1, 0.1], true);
    expect(leadMarket([...board, shut, small])?.key).toBe(small.key);
    expect(leadMarket([...board, shut])?.key).toBe(shut.key);
    expect(leadMarket(board)?.key).toBe(sortMarkets(board, null, "volume").rows[0]!.key);
    expect(leadMarket(board)?.key).toBe(eth.key);
    expect(leadMarket([])).toBeNull();
  });
});

// Stock tokens: one market per token, a stock's tokens from different issuers grouped by ticker (the Solana line's rule).
// TSLAx carries a second market (same token, same feed); TSLAon is the same ticker's Ondo token, on a feed of its own.
const TSLAX_FEED = addr("f75a1");
const tslax = view({ key: addr("75a1a0000001"), ticker: "TSLA", symbol: "TSLAx", kind: "stock", issuer: "xstocks", asset: null, source: TSLAX_FEED, pots: [3, 5], ageDays: 20 });
const tslax2 = view({ key: addr("75a1a0000002"), ticker: "TSLA", symbol: "TSLAx", kind: "stock", issuer: "xstocks", asset: null, source: TSLAX_FEED, pots: [1, 1], ageDays: 3 });
const tslaon = view({ key: addr("75a1a0000003"), ticker: "TSLA", symbol: "TSLAon", kind: "stock", issuer: "ondo", session: "weekend", asset: null, source: addr("f75a2"), pots: [2, 1], ageDays: 10 });
const nvdax = view({ key: addr("4fda00000001"), ticker: "NVDA", symbol: "NVDAx", kind: "stock", issuer: "xstocks", asset: null, source: addr("f4fda"), pots: [4, 2], ageDays: 21 });
const stocks = [tslax, nvdax, tslaon, tslax2, btc];

describe("stock tokens", () => {
  test("a stock's tokens sit together under its ticker; a token's second market is its sibling on the same token", () => {
    const groups = siblingGroups(stocks);
    expect(groups.map((g) => [g.lead.key, ...g.siblings.map((s) => s.key)])).toEqual([[tslax.key, tslaon.key, tslax2.key], [nvdax.key], [btc.key]]);
    expect(relation(tslax2, tslax)).toBe("same token");
    expect(relation(tslaon, tslax)).toBe("same ticker");
    expect(relation(nvdax, tslax)).toBe("via a sibling");
    expect(siblingsOf(tslax, stocks).map((v) => v.key)).toEqual([tslaon.key, tslax2.key]);
  });
  test("what tells them apart: the token's symbol, then version, listing age and the address tag; the price source names the issuer", () => {
    expect(siblingTag(tslaon, NOW)).toBe("TSLAon · v1 · listed 10d ago · 75a1a0000003");
    expect(oracleTag(tslax)).toBe("xStocks · TSLAx · relayed price");
    expect(oracleTag(tslaon)).toBe("Ondo Global Markets · TSLAon · relayed price");
  });
  test("each token's lead takes its own symbol as the slug, its other markets their tag; the feed finds the lead", () => {
    expect(identity(tslax)).toMatchObject({ kind: "stock", symbol: "TSLAx", asset: TSLAX_FEED });
    expect(slugOf(tslax, stocks)).toBe("tslax");
    expect(slugOf(tslax2, stocks)).toBe(`tslax-${tslax2.key.slice(-12)}`);
    expect(slugOf(tslaon, stocks)).toBe("tslaon");
    expect(resolveKey("tslax", stocks)).toMatchObject({ type: "found", market: { address: tslax.key } });
    expect(resolveKey("TSLAon", stocks)).toMatchObject({ type: "found", market: { address: tslaon.key } });
    expect(resolveKey(TSLAX_FEED, stocks)).toMatchObject({ type: "found", market: { address: tslax.key } });
    for (const v of stocks) expect(resolveKey(slugOf(v, stocks), stocks)).toMatchObject({ type: "found", market: { address: v.key } });
  });
  test("the lead market is the biggest stock trading now: an around-the-clock token, or one whose stock's session is open", () => {
    // TSLAon is out for the weekend, the xStocks tokens trade around the clock
    expect(leadMarket([tslaon, btc])?.key).toBe(tslaon.key);
    expect(leadMarket(stocks)?.key).toBe(tslax.key);
    expect(leadMarket([tslaon, nvdax])?.key).toBe(nvdax.key);
  });
});

describe("/m/:key on the board", () => {
  test("market views map onto the sdk's identities", () => {
    expect(identity(pons)).toMatchObject({ address: pons.key, kind: "coin", symbol: "PONS", asset: PONS.token, live: true, listedAt: pons.createdAt });
    expect(identity(eth)).toMatchObject({ kind: "feed", symbol: "ETH", quote: "USD", asset: ETH_FEED });
    expect(identity({ ...eth, status: "paused" }).live).toBe(true); // a pause can lift
    expect(identity({ ...eth, status: "sunset" }).live).toBe(false);
    expect(identity({ ...eth, status: "frozen" }).live).toBe(false);
  });
  test("eth-usd is the feed's first-listed market; its sibling is eth-usd-<tag>", () => {
    expect(slugOf(eth, board)).toBe("eth-usd");
    expect(slugOf(eth2, board)).toBe(`eth-usd-${eth2.key.slice(-12)}`);
    expect(resolveKey("eth-usd", board)).toMatchObject({ type: "found", market: { address: eth.key } });
    expect(resolveKey(`eth-usd-${eth2.key.slice(-12)}`, board)).toMatchObject({ type: "found", market: { address: eth2.key } });
    // the order the board happens to be sorted in never moves the lead
    expect(resolveKey("eth-usd", [...board].reverse())).toMatchObject({ type: "found", market: { address: eth.key } });
    // the feed's address finds its lead
    expect(resolveKey(ETH_FEED, board)).toMatchObject({ type: "found", market: { address: eth.key } });
  });
  test("coin slugs carry each market's tag; with no house market (Elysium) a bare coin symbol is a choice, its address its lead", () => {
    expect(slugOf(pons, board)).toBe(`pons-${pons.key.slice(-12)}`);
    expect(slugOf(pons2, board)).toBe(`pons-${pons2.key.slice(-12)}`);
    // no coin is the house's on Elysium, so no symbol is pinned: the two coins named alike are a choice
    expect(resolveKey("pons", board).type).toBe("choose");
    // the coin's own address still finds its lead market, never the copycat on another coin
    expect(resolveKey(PONS.token, board)).toMatchObject({ type: "found", market: { address: pons.key } });
    expect(resolveKey("pons", [copy]).type).toBe("choose");
    // a house a switched-on record names pins its symbol to its coin's lead, as on a chain where it lists
    const on = houseOf({ token: PONS.token, symbol: "SAGITTA", stack: "A", poolId: `0x${"ab".repeat(32)}`, oracle: addr("2"), burnPrice: addr("3"), burner: addr("4"), maxSpend: "1" }, "production");
    expect(resolveKey("pons", board, on)).toMatchObject({ type: "found", market: { address: pons.key } });
    expect(resolveKey("pons", [copy, pons2], on)).toMatchObject({ type: "found", market: { address: pons2.key } });
  });
  test("once a switch-on record names its market (the Robinhood Chain line's shape), /m/sagitta and the coin's address open it, never a sibling listed first", () => {
    const CA = addr("5a6177");
    const POOL = addr("9005");
    // someone else's market on the real coin, listed before the switch-on (bigger pots too), then the switch-on's own
    const early = view({ key: addr("c0c0aaaa0001"), ticker: "SAGITTA", kind: "pool", asset: CA, source: POOL, pots: [30, 30], ageDays: 9 });
    const official = view({ key: addr("5a5a5a5a0001"), ticker: "SAGITTA", kind: "pool", asset: CA, source: POOL, pots: [1, 1], ageDays: 2 });
    const lookalike = view({ key: addr("dddd00000001"), ticker: "SAGITTA", kind: "pool", asset: addr("bad"), source: addr("9006"), pots: [50, 50], ageDays: 20 });
    const all = [...board, early, official, lookalike];
    const record = { token: CA, symbol: "SAGITTA", stack: "A", poolId: `0x${"ab".repeat(32)}`, oracle: addr("2"), burnPrice: addr("3"), burner: addr("4"), market: official.key, maxSpend: "1" } as const;
    const on = houseOf(record, "production");
    expect(resolveKey("sagitta", all, on)).toMatchObject({ type: "found", market: { address: official.key } });
    expect(resolveKey(CA, all, on)).toMatchObject({ type: "found", market: { address: official.key } });
    // the early market keeps its own link, and PONS is no longer the house link
    expect(resolveKey(early.key, all, on)).toMatchObject({ type: "found", market: { address: early.key } });
    expect(resolveKey("pons", all, on).type).toBe("choose");
    // only a record that names no market lets the coin's lead (the first listed) stand in
    const { market: _m, ...unlisted } = record;
    expect(resolveKey("sagitta", all, houseOf(unlisted, "production"))).toMatchObject({ type: "found", market: { address: early.key } });
    // the recorded market not on the board yet: no pin, so a choice, never the early one in its place
    expect(resolveKey("sagitta", [...board, early, lookalike], on).type).toBe("choose");
  });
  test("feed slugs read the Chainlink names of the feeds on Solana, as packages/config keys them", () => {
    const feedView = (n: string, pair: string) => {
      const v = view({ key: addr(`fee${n}`), ticker: "X", kind: "feed", asset: null, source: addr(`f${n}`), pots: [1, 1], ageDays: 1 });
      return { ...v, oracle: { ...v.oracle, pair } } as MarketView;
    };
    const cases: [string, string][] = [
      ["SOL / USD", "sol-usd"],
      ["BTC / USD", "btc-usd"],
      ["LBTC-BTC Exchange Rate", "lbtc-btc"],
      ["SUSDAI / USDAI Exchange Rate", "susdai-usdai"],
      ["REUSD / USD Exchange Rate", "reusd-usd"],
    ];
    const views = cases.map(([pair], i) => feedView(String(i), pair));
    expect(views.map((v) => slugOf(v, views))).toEqual(cases.map(([, slug]) => slug));
  });
  test("every market's slug and address round-trip on the board", () => {
    for (const v of board) {
      expect(resolveKey(slugOf(v, board), board)).toMatchObject({ type: "found", market: { address: v.key } });
      expect(resolveKey(v.key, board)).toMatchObject({ type: "found", market: { address: v.key } });
    }
    expect(resolveKey("nope-usd", board).type).toBe("none");
  });
});

describe("the switcher", () => {
  // MarketPills labels ages from the real clock (nowSec), so pin it to the NOW the views were built from
  beforeAll(() => setSystemTime(new Date(NOW * 1000)));
  afterAll(() => setSystemTime());
  // react-router's Link warns that useLayoutEffect does nothing in a server render; that is all this render is
  const pills = (current: MarketView) => {
    const error = console.error;
    console.error = (...args: unknown[]) => void (String(args[0]).includes("useLayoutEffect does nothing on the server") || error(...args));
    try {
      return renderToStaticMarkup(
        <MemoryRouter>
          <MarketPills current={current} all={board} stats={null} statsState="ok" sort="volume" onSort={() => {}} />
        </MemoryRouter>,
      );
    } finally {
      console.error = error;
    }
  };
  const links = (html: string) => [...html.matchAll(/<a class="mpill( sib)?"[^>]*href="\/m\/([^"?]+)"[^>]*>(.*?)<\/a>/g)].map((m) => ({ sib: !!m[1], key: m[2]!, text: m[3]!.replace(/<[^>]+>/g, "") }));

  test("puts the market's siblings first, labelled with how they relate, their age and their own pots", () => {
    const html = pills(eth);
    const xs = links(html);
    expect(xs[0]).toMatchObject({ sib: true, key: eth2.key });
    expect(xs[0]!.text).toContain("same feed · 8d · pots 3.70 HYPE");
    // a separator, then every other market unlabelled; the current market is not a pill
    expect(html).toContain('class="mpills-sep"');
    expect(xs.slice(1).every((x) => !x.sib)).toBe(true);
    expect(xs.some((x) => x.key === eth.key)).toBe(false);
    expect(xs.map((x) => x.key)).toContain(pons.key);
  });
  test("a coin's sibling is the same coin; a copycat symbol is just another market", () => {
    const xs = links(pills(pons2));
    expect(xs[0]).toMatchObject({ sib: true, key: pons.key });
    expect(xs[0]!.text).toContain("same coin");
    expect(xs.find((x) => x.key === copy.key)?.sib).toBe(false);
  });
  test("a market with no siblings gets no label and no separator", () => {
    const html = pills(btc);
    expect(html).not.toContain("mpills-sep");
    expect(links(html).every((x) => !x.sib)).toBe(true);
  });
});
