// Link previews resolve /m/:key by the sdk's slug rules over the board: siblings (several markets on one coin, one stock
// token or one feed) resolve to their lead or by their tag, and look-alikes are never guessed between. Addresses compare
// without case.
import { describe, expect, test } from "bun:test";
import { marketSlug, type MarketIdentity } from "@sagitta/sdk";
import { BOARD, KOI, KOI_2, PINS, SOL, SOL_2, sampleKey, SUNSET, TSLAON, TSLAX, type SampleMarket } from "../src/fixtures";
import { pageMeta, routeOf } from "../src/meta";
import { parseCardQuery } from "../src/query";
import { previewMarket, siblingCount } from "../src/resolve";

const card = (key: string, board: readonly SampleMarket[] = BOARD, pins = PINS) => previewMarket(key, board, pins)?.card ?? null;
const byCard = (c: SampleMarket["card"]) => BOARD.find((m) => m.card === c)!;
/** A KOI look-alike: another coin whose metadata also says KOI. */
const COPY: SampleMarket = { ...byCard(KOI), address: sampleKey("0000c0c0c0c0", 0x21), asset: sampleKey("c0c000000000", 0x22), listedAt: 1, card: { ...KOI, key: "koi-0000c0c0c0c0" } };

describe("the sample board follows the slug rules", () => {
  test("each card's key is its slug on the board, and its siblings count the others on its coin or feed", () => {
    for (const m of BOARD) {
      expect([m.symbol, m.card.key]).toEqual([m.symbol, marketSlug(m, BOARD)]);
      expect([m.card.key, m.card.siblings ?? 0]).toEqual([m.card.key, siblingCount(m, BOARD)]);
    }
  });
});

describe("previewMarket", () => {
  test("a feed's bare slug finds its lead; the sibling is found by its tag", () => {
    expect(card("sol-usd")).toBe(SOL);
    expect(card("SOL-USD")).toBe(SOL);
    expect(card("sol")).toBe(SOL);
    expect(card("sol-usd-e71100000002")).toBe(SOL_2);
    // the lead's own tagged slug finds it too
    expect(card("sol-usd-e71100000001")).toBe(SOL);
    // a stock token by its own symbol, in any case: each issuer's token is its own market
    expect(card("tslax")).toBe(TSLAX);
    expect(card("TSLAx")).toBe(TSLAX);
    expect(card("tslaon")).toBe(TSLAON);
    expect(card("tslax-75a100000001")).toBe(TSLAX);
  });

  test("the lead is the first-listed market still taking mints, so it holds when the board's order changes", () => {
    expect(card("sol-usd", [...BOARD].reverse())).toBe(SOL);
    // once the lead stops taking mints for good, the bare slug moves to the next-listed market
    const retired = BOARD.map((m) => (m.card === SOL ? { ...m, live: false } : m));
    expect(card("sol-usd", retired)).toBe(SOL_2);
  });

  test("two markets on one coin are each found by their tagged slug; the coin's address finds the first listed", () => {
    expect(card("koi-1a2b3c4d5e6f")).toBe(KOI);
    expect(card("koi-2b3c4d5e6f70")).toBe(KOI_2);
    expect(card(byCard(KOI).asset!)).toBe(KOI);
    expect(card(byCard(SOL).asset!)).toBe(SOL); // the relayed feed finds the feed's lead
    expect(card(byCard(TSLAX).asset!)).toBe(TSLAX); // a stock token's relayed feed finds its market
    for (const m of BOARD) expect(card(m.address)).toBe(m.card);
    // an address in another case is the same address
    for (const m of BOARD) expect(card(m.address.toUpperCase().replace("0X", "0x"))).toBe(m.card);
  });

  test("a bare coin symbol needs a pin; look-alikes and siblings without one preview as the site", () => {
    expect(card("koi")).toBe(KOI); // the house market's pin
    expect(card("koi", BOARD, {})).toBeNull(); // two markets on KOI, and no pin: a choice
    expect(card("koi", [...BOARD, COPY], {})).toBeNull();
    expect(card("koi", [byCard(KOI_2), COPY], {})).toBeNull(); // one KOI each on two coins: never guessed
    expect(card("koi-0000c0c0c0c0", [...BOARD, COPY])).toBe(COPY.card);
    // a name no coin may answer (a stock token's), as the site passes it: a coin listed under it is never previewed by it
    const fake: SampleMarket = { ...COPY, symbol: "TSLAx", card: { ...COPY.card, symbol: "TSLAx" } };
    expect(previewMarket("tslax", [byCard(TSLAX), fake], {}, (n) => n.toLowerCase() === "tslax")?.card).toBe(TSLAX);
  });

  test("a ground tag collision, an unknown key and garbage preview as the site", () => {
    const twin: SampleMarket = { ...COPY, address: sampleKey("2b3c4d5e6f70", 0x23), card: { ...COPY.card } };
    expect(card("koi-2b3c4d5e6f70", [...BOARD, twin], {})).toBeNull();
    for (const k of ["nope", "btc-usd", "a-b-c", "", "../etc", "wagmi"]) expect(card(k)).toBeNull();
    expect(card("wagmi-000000000001")).toBe(SUNSET); // a sunset market is still found by its own slug
  });

  test("siblingCount counts only the same coin, the same stock token or the same feed", () => {
    const of = (c: SampleMarket["card"]) => siblingCount(byCard(c), BOARD);
    expect([of(KOI), of(KOI_2), of(SOL), of(SOL_2), of(TSLAX), of(TSLAON), of(SUNSET)]).toEqual([1, 1, 1, 1, 0, 0, 0]);
    expect(siblingCount(COPY, [...BOARD, COPY])).toBe(0); // same symbol, another coin
    // a second market on xStocks' TSLA token is its sibling; Ondo's token is not
    const tsla2: MarketIdentity = { ...byCard(TSLAX), address: sampleKey("75a100000003") };
    expect(siblingCount(byCard(TSLAX), [...BOARD, tsla2])).toBe(1);
    expect(siblingCount(byCard(TSLAON), [...BOARD, tsla2])).toBe(0);
    const orphan: MarketIdentity = { address: sampleKey("000000000abc"), kind: "coin", symbol: "KOI", listedAt: 0 };
    expect(siblingCount(orphan, [...BOARD, orphan])).toBe(0); // no coin address, so no siblings to count
  });
});

describe("previews of two siblings", () => {
  const preview = (url: string) => {
    const r = routeOf(url);
    return pageMeta({ url, market: r.kind === "market" ? (previewMarket(r.key, BOARD, PINS)?.card ?? null) : null });
  };

  test("the slug forms route to a market, from a page and from the card query", () => {
    for (const key of ["sol-usd", "sol-usd-e71100000002", "koi-1a2b3c4d5e6f", "koi-2b3c4d5e6f70"]) {
      expect(routeOf(`/m/${key}`)).toEqual({ kind: "market", key, side: null });
      expect(routeOf(`/api/page?key=${key}`)).toEqual({ kind: "market", key, side: null });
      expect(parseCardQuery({ m: key })).toEqual({ kind: "market", key, side: null, owner: null, tag: null });
    }
  });

  test("each is its own market: its own URL, card and pots, and it says it has a sibling", () => {
    const lead = preview("https://sagitta.broker/m/sol-usd");
    const sib = preview("https://sagitta.broker/m/sol-usd-e71100000002");
    expect(lead.url).toBe("https://sagitta.broker/m/sol-usd");
    expect(sib.url).toBe("https://sagitta.broker/m/sol-usd-e71100000002");
    expect(lead.image).toBe("https://api.sagitta.broker/api/og?m=sol-usd");
    expect(sib.image).toBe("https://api.sagitta.broker/api/og?m=sol-usd-e71100000002");
    expect(lead.description).toContain("UP pot 41.21 HYPE");
    expect(sib.description).toContain("UP pot 0.9512 HYPE");
    expect(sib.description).not.toBe(lead.description);
    for (const m of [lead, sib]) expect(m.description).toContain("One of 2 SOL/USD markets on this feed, each with its own pots.");
    const coin = preview("https://sagitta.broker/m/koi-2b3c4d5e6f70");
    expect(coin.description).toContain("One of 2 $KOI markets on this coin, each with its own pots.");
    expect(preview("https://sagitta.broker/m/tslax").description).not.toContain("One of");
  });

  test("a key that leaves a choice gets the site's tags, never another market's", () => {
    const m = pageMeta({ url: "https://sagitta.broker/m/koi", market: previewMarket("koi", BOARD, {})?.card ?? null });
    expect(m.title).toBe("sagitta.broker — call the move at 100×");
    expect(m.image).toBe("https://api.sagitta.broker/api/og");
  });

  test("a bad sibling count says nothing", () => {
    for (const siblings of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
      expect(pageMeta({ url: "/m/sol-usd", market: { ...SOL, siblings } }).description).not.toContain("One of");
    }
    expect(pageMeta({ url: "/m/sol-usd", market: { ...SOL, siblings: 2.7 } }).description).toContain("One of 3 SOL/USD markets");
  });
});
