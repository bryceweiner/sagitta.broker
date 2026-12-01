import { describe, expect, test } from "bun:test";
import { CHAINLINK_FEEDS, STOCK_TOKENS } from "@sagitta/config";
import * as N from "./names";
import type { MarketIdentity } from "./names";

test("the sdk's sources carry no invisible or bidi characters (Trojan Source); write them as \\u escapes", async () => {
  const hidden =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;
  const files = [...new Bun.Glob("*.ts").scanSync(import.meta.dir)];
  expect(files.length).toBeGreaterThan(5);
  for (const f of files) {
    const text = await Bun.file(`${import.meta.dir}/${f}`).text();
    const at = text.search(hidden);
    expect(at === -1 ? "clean" : `${f}: U+${text.codePointAt(at)!.toString(16)} at ${at}`).toBe("clean");
  }
});

describe("sides", () => {
  test("UP is 0 and DOWN is 1, with their words, suffixes and arrows", () => {
    expect(N.SIDES).toEqual([0, 1]);
    expect(N.SIDE_WORDS[N.UP]).toBe("UP");
    expect(N.SIDE_WORDS[N.DOWN]).toBe("DOWN");
    expect(N.SIDE_SUFFIXES).toEqual(["UP", "DN"]);
    expect(N.SIDE_ARROWS).toEqual(["▲", "▼"]);
    expect(N.otherSide(N.UP)).toBe(N.DOWN);
    expect(N.otherSide(N.DOWN)).toBe(N.UP);
  });
  test("parseSide reads labels and query values, and refuses the rest", () => {
    for (const x of ["up", "UP", " u ", "0", 0]) expect(N.parseSide(x)).toBe(N.UP);
    for (const x of ["down", "DOWN", "dn", "d", "1", 1]) expect(N.parseSide(x)).toBe(N.DOWN);
    for (const x of ["", "sideways", null, undefined, 2]) expect(N.parseSide(x)).toBeNull();
  });
});

describe("symbols and names", () => {
  test("cleanSymbol keeps [A-Za-z0-9], at most 12, else COIN (D-30)", () => {
    expect(N.cleanSymbol("PONS")).toBe("PONS");
    expect(N.cleanSymbol("$W.E.T.H")).toBe("WETH");
    expect(N.cleanSymbol("pons")).toBe("pons"); // case is kept, as the factory keeps it
    expect(N.cleanSymbol("ABCDEFGHIJKLMNOP")).toBe("ABCDEFGHIJKL");
    expect(N.cleanSymbol("ПОНС")).toBe("COIN");
    expect(N.cleanSymbol("")).toBe("COIN");
    expect(N.cleanSymbol(null)).toBe("COIN");
  });
  test("cleanName drops invisible and control characters and caps the length", () => {
    expect(N.cleanName("  Pons   Family  ", "PONS")).toBe("Pons Family");
    expect(N.cleanName("PO\u200bNS", "X")).toBe("PONS"); // zero-width space
    expect(N.cleanName("evil\u202egnp.exe", "X")).toBe("evilgnp.exe"); // right-to-left override
    expect(N.cleanName("tab\tnew\nline", "X")).toBe("tab new line");
    expect(N.cleanName("\u200b\u200d", "PONS")).toBe("PONS");
    expect(N.cleanName(undefined, "PONS")).toBe("PONS");
    // fillers and ignorables that render blank: Hangul fillers, the Braille blank, CGJ, Khmer and Mongolian
    // inherent vowels and variation selectors, the variation selectors, and the tag block (astral)
    for (const blank of ["\u3164\u3164\u3164", "\u115f\u1160", "\uffa0", "\u2800\u2800", "\u034f", "\u17b4\u17b5", "\u180b\u180c\u180d\u180f", "\ufe00\ufe0f", "\u{e0001}\u{e0041}\u{e007f}", "\u{e0100}", "\u{1bca0}", "\u{1d173}"]) {
      expect(N.cleanName(blank, "PONS")).toBe("PONS");
    }
    expect(N.cleanName("PO\u{e0041}N\u{e0042}S\ufe0f", "X")).toBe("PONS");
    const long = N.cleanName("🏹".repeat(40), "X");
    expect([...long].length).toBe(N.NAME_MAX); // code points, so no surrogate pair is split
  });
  test("display names: <Name> 100× UP, <SYM>UP / <SYM>DN", () => {
    const pons = { symbol: "PONS", name: "Pons" };
    expect(N.sideName(pons, N.UP)).toBe("Pons 100× UP");
    expect(N.sideName(pons, N.DOWN)).toBe("Pons 100× DOWN");
    expect(N.sideName({ symbol: "TSLA" }, N.UP)).toBe("TSLA 100× UP");
    expect(N.sideName(pons, N.UP, 25)).toBe("Pons 25× UP");
    expect(N.sideSymbol("PONS", N.UP)).toBe("PONSUP");
    expect(N.sideSymbol("PONS", N.DOWN)).toBe("PONSDN");
    expect(N.sideSymbol("", N.DOWN)).toBe("COINDN");
    expect(N.ticker("PONS")).toBe("$PONS");
    expect(N.marketName("PONS")).toBe("$PONS ±100×");
  });
  test("on-chain names follow D-30: Sagitta <SYM> UP / DOWN", () => {
    expect(N.tokenName("PONS", N.UP)).toBe("Sagitta PONS UP");
    expect(N.tokenName("$PONS!", N.DOWN)).toBe("Sagitta PONS DOWN");
  });
  test("side names parse back: on-chain, display and plain ASCII", () => {
    expect(N.parseSideName("Sagitta PONS UP")).toEqual({ base: "PONS", side: N.UP, leverage: null });
    expect(N.parseSideName("Sagitta PONS DOWN")).toEqual({ base: "PONS", side: N.DOWN, leverage: null });
    expect(N.parseSideName("Pons Family 100× DOWN")).toEqual({ base: "Pons Family", side: N.DOWN, leverage: 100 });
    expect(N.parseSideName("PUMP 100x UP")).toEqual({ base: "PUMP", side: N.UP, leverage: 100 }); // scripts/e2e.ts
    expect(N.parseSideName("PONS")).toBeNull();
    expect(N.parseSideName("Sagitta  UP")).toBeNull();
    expect(N.parseSideName(`Sagitta ${"A".repeat(N.SIDE_NAME_PARSE_MAX)} UP`)).toBeNull(); // no side token is that long
    expect(N.parseSideName(`${"🏹".repeat(N.NAME_MAX)} 10000× DOWN`)?.side).toBe(N.DOWN); // the longest display name fits
    for (const side of N.SIDES) {
      const asset = { symbol: "PONS", name: "Pons" };
      expect(N.parseSideName(N.sideName(asset, side))?.side).toBe(side);
      expect(N.parseSideName(N.tokenName(asset.symbol, side))).toEqual({ base: "PONS", side, leverage: null });
      expect(N.parseSideSymbol(N.sideSymbol(asset.symbol, side))).toEqual({ base: "PONS", side });
    }
    expect(N.parseSideSymbol("UPUP")).toEqual({ base: "UP", side: N.UP });
    expect(N.parseSideSymbol("UP")).toBeNull();
    expect(N.parseSideSymbol("PONS")).toBeNull();
  });
  test("parseFeed splits a Chainlink description", () => {
    expect(N.parseFeed("TSLA / USD")).toEqual({ base: "TSLA", quote: "USD" });
    expect(N.parseFeed("ETH/USD")).toEqual({ base: "ETH", quote: "USD" });
    expect(N.parseFeed(" XAU / USD ")).toEqual({ base: "XAU", quote: "USD" });
    expect(N.parseFeed("BRK.B / USD")).toEqual({ base: "BRKB", quote: "USD" });
    expect(N.parseFeed("ETH")).toBeNull();
    expect(N.parseFeed(" / USD")).toBeNull();
    expect(N.parseFeed("A / B / C")).toBeNull();
    expect(N.parseFeed("ETH\n/\nUSD")).toEqual({ base: "ETH", quote: "USD" });
  });
  test("parseFeed reads chain 4663's description shapes", () => {
    const stock = (s: string) => ["NVDA", "AMD", "I"].includes(s);
    expect(N.parseFeed("Robinhood AAPL / USD")).toEqual({ base: "AAPL", quote: "USD" });
    expect(N.parseFeed("Robinhood GOOGL / USD")).toEqual({ base: "GOOGL", quote: "USD" }); // was "RobinhoodGOO"
    expect(N.parseFeed("Robinhood DELL-USD")).toEqual({ base: "DELL", quote: "USD" }); // was null
    expect(N.parseFeed("Robinhood BRK-B-USD")).toEqual({ base: "BRKB", quote: "USD" }); // the last dash separates
    expect(N.parseFeed("WSTETH / STETH Exchange Rate")).toEqual({ base: "WSTETH", quote: "STETH" }); // was "STETHExchang"
    expect(N.parseFeed("syrupUSDG / USDG Exchange Rate")).toEqual({ base: "syrupUSDG", quote: "USDG" });
    expect(N.parseFeed("WEETH/EETH exchange rate")).toEqual({ base: "WEETH", quote: "EETH" });
    // "RH" glued to an equity ticker drops only when the caller says the rest is a stock token
    expect(N.parseFeed("RHNVDA / USD", stock)).toEqual({ base: "NVDA", quote: "USD" });
    expect(N.parseFeed("RHNVDA / USD")).toEqual({ base: "RHNVDA", quote: "USD" });
    expect(N.parseFeed("RHO / USD", stock)).toEqual({ base: "RHO", quote: "USD" }); // "O" is no stock: a symbol of its own
    expect(N.parseFeed("Robinhood RHI / USD", stock)).toEqual({ base: "RHI", quote: "USD" }); // the mark appears once
    expect(N.parseFeed("RH / USD", stock)).toEqual({ base: "RH", quote: "USD" });
    // Chainlink's around-the-clock stock feeds: a pair of their own beside the 24/5 one
    expect(N.parseFeed("Robinhood TSLA (24/7)", stock)).toEqual({ base: "TSLA247", quote: "USD" });
    // only a whole trailing "Exchange Rate" word pair drops
    expect(N.parseFeed("FOO / BARExchange Rate")).toEqual({ base: "FOO", quote: "BARExchangeR" });
    for (const bad of ["Robinhood ", "Robinhood DELL", "Exchange Rate", "/ USD Exchange Rate", "Robinhood -USD", "DELL-"]) expect(N.parseFeed(bad)).toBeNull();
  });
  test("every chain 4663 feed parses to its packages/config key, and their slugs are distinct", () => {
    expect(CHAINLINK_FEEDS.length).toBe(62); // 58 in their assets' hours and 4 around-the-clock stock feeds
    const stocks = new Set(STOCK_TOKENS.map((t) => t.symbol));
    const pairs = new Set<string>();
    for (const f of CHAINLINK_FEEDS) {
      // the snapshot drops a glued "RH" for an equity feed whose rest is a Robinhood stock token
      const parsed = N.parseFeed(f.description, (s) => f.marketHours === "us_equities_24/5" && stocks.has(s));
      const [base, quote = "USD"] = f.key.split("/");
      expect([f.key, parsed?.base.toLowerCase(), parsed?.quote.toLowerCase()]).toEqual([f.key, N.cleanSymbol(base).toLowerCase(), N.cleanSymbol(quote).toLowerCase()]);
      pairs.add(`${parsed!.base}-${parsed!.quote}`.toLowerCase());
    }
    expect(pairs.size).toBe(CHAINLINK_FEEDS.length);
    for (const slug of ["aapl-usd", "googl-usd", "dell-usd", "sgov-usd", "usar-usd", "nvda-usd", "amd-usd", "wsteth-steth", "syrupusdg-usdg", "weeth-eeth", "weeth-usd"]) {
      expect([slug, pairs.has(slug)]).toEqual([slug, true]);
    }
  });
  test("parsing a hostile name or description stays fast (no backtracking over long input)", () => {
    const long = 200_000;
    const inputs: [string, () => unknown][] = [
      ["on-chain", () => N.parseSideName(`Sagitta X${" ".repeat(long)}Y`)],
      ["display", () => N.parseSideName(`X${" ".repeat(long)}Y`)],
      ["feed spaces", () => N.parseFeed(`a${" ".repeat(long)}/`)],
      ["feed letters", () => N.parseFeed("a".repeat(long))],
      ["symbol", () => N.parseSideSymbol(`${"A".repeat(long)}X`)],
      ["clean", () => N.cleanName(` ${"\u200b ".repeat(long)}`, "X")],
    ];
    for (const [name, run] of inputs) {
      const t = performance.now();
      run();
      // Quadratic would take tens of seconds. All six took 210 ms together on CI's 1-vCPU runner, so 5 s still catches it.
      expect([name, performance.now() - t < 5_000]).toEqual([name, true]);
    }
  });
});

const addr = (tail: string, head = "5a9177a") => `0x${head}${"0".repeat(40 - head.length - tail.length)}${tail}`;
const DAY = 86_400;
const T0 = 1_793_000_000;
const ethUsd: MarketIdentity = { address: addr("e71100000001"), kind: "feed", symbol: "ETH", quote: "USD", asset: addr("1", "78f3556b"), listedAt: T0 + 30 * DAY };
const ethUsdOld: MarketIdentity = { ...ethUsd, address: addr("e71100000000"), live: false, listedAt: T0 };
const tsla: MarketIdentity = { address: addr("75a100000001"), kind: "feed", symbol: "TSLA", quote: "USD", listedAt: T0 + 2 * DAY };
const pons: MarketIdentity = { address: addr("1a2b3c4d5e6f"), kind: "coin", symbol: "PONS", asset: "0x39dBED3a2bd333467115dE45665cC57F813C4571", listedAt: T0 + DAY };
const ponsFake: MarketIdentity = { address: addr("999999999999"), kind: "coin", symbol: "PONS", asset: addr("f00d", "dead"), listedAt: T0 + 3 * DAY };
const ethCoin: MarketIdentity = { address: addr("eeee00000001"), kind: "coin", symbol: "ETH", asset: addr("e", "beef"), listedAt: T0 + 4 * DAY };
const markets = [ethUsd, ethUsdOld, tsla, pons, ponsFake, ethCoin];

// Siblings: a second live market on the ETH / USD feed and a second on the PONS coin, each its own contract.
const ethUsd2: MarketIdentity = { ...ethUsd, address: addr("e71100000002"), listedAt: T0 + 31 * DAY };
const pons2: MarketIdentity = { ...pons, address: addr("2b3c4d5e6f70"), listedAt: T0 + 5 * DAY };
const board = [...markets, ethUsd2, pons2];

describe("/m/:key slugs", () => {
  test("coin markets always carry their market's tag; a feed market alone on its feed slugs as base-quote", () => {
    expect(N.marketSlug(pons)).toBe("pons-1a2b3c4d5e6f");
    expect(N.marketSlug(pons, board)).toBe("pons-1a2b3c4d5e6f");
    expect(N.marketPath(pons)).toBe("/m/pons-1a2b3c4d5e6f");
    expect(N.marketSlug({ ...pons, symbol: "$Pons!" })).toBe("pons-1a2b3c4d5e6f");
    expect(N.marketSlug(tsla, markets)).toBe("tsla-usd");
    expect(N.marketPath(tsla, markets)).toBe("/m/tsla-usd");
    expect(N.slugTag("0xABCDEF0123456789ABCDEF0123456789ABCDEF01")).toBe("6789abcdef01");
    expect(N.SLUG_TAG_LENGTH).toBe(12); // 48 bits: a 32-bit tag grinds in seconds
    expect(() => N.slugTag("0x1234")).toThrow(RangeError);
  });
  test("parseMarketKey", () => {
    expect(N.parseMarketKey(pons.address.toUpperCase().replace("0X", "0x"))).toEqual({ type: "address", address: pons.address });
    expect(N.parseMarketKey("PONS-1A2B3C4D5E6F/")).toEqual({ type: "slug", base: "pons", quote: null, tag: "1a2b3c4d5e6f" });
    expect(N.parseMarketKey("eth-usd")).toEqual({ type: "slug", base: "eth", quote: "usd", tag: null });
    expect(N.parseMarketKey("eth-usd-e71100000001")).toEqual({ type: "slug", base: "eth", quote: "usd", tag: "e71100000001" });
    expect(N.parseMarketKey("deadbeef")).toEqual({ type: "slug", base: "deadbeef", quote: null, tag: null });
    expect(N.parseMarketKey("deadbeef-cafebabe0000")).toEqual({ type: "slug", base: "deadbeef", quote: null, tag: "cafebabe0000" });
    expect(N.parseMarketKey("pons-1a2b3c4d")).toEqual({ type: "slug", base: "pons", quote: "1a2b3c4d", tag: null }); // 8 hex is no tag
    // "0x123" is a legal coin symbol under D-30, so a short hex key is a symbol, never a partial address
    expect(N.parseMarketKey("0x123")).toEqual({ type: "slug", base: "0x123", quote: null, tag: null });
    for (const bad of ["", "-", "a--b", "a-b-c", "a-b-c-d", "pons_1", "../etc", "toolongsymbolxx", `0x${"a".repeat(41)}`]) {
      expect(N.parseMarketKey(bad)).toBeNull();
    }
  });
  test("every market's own slug and address find it, and its slug parses back to its own parts", () => {
    for (const all of [markets, board]) {
      for (const m of all) {
        const slug = N.marketSlug(m, all);
        expect([slug, N.resolveMarketKey(slug, all)]).toEqual([slug, { type: "found", market: m }]);
        expect(N.resolveMarketKey(N.marketSlug(m), all)).toEqual({ type: "found", market: m }); // the tagged form, without the board
        expect(N.resolveMarketKey(m.address, all)).toEqual({ type: "found", market: m });
        const k = N.parseMarketKey(slug)!;
        expect(k.type).toBe("slug");
        if (k.type !== "slug") continue;
        expect(k.base).toBe(N.cleanSymbol(m.symbol).toLowerCase());
        expect(k.quote).toBe(m.kind === "feed" ? (m.quote ?? "USD").toLowerCase() : null);
        expect(k.tag === null || k.tag === N.slugTag(m.address)).toBe(true);
      }
    }
  });
  test("a feed's slug picks the live version; a tag picks a version", () => {
    expect(N.resolveMarketKey("eth-usd", markets)).toEqual({ type: "found", market: ethUsd });
    expect(N.marketSlug(ethUsd, markets)).toBe("eth-usd");
    expect(N.marketSlug(ethUsdOld, markets)).toBe("eth-usd-e71100000000");
    expect(N.resolveMarketKey("eth-usd-e71100000000", markets)).toEqual({ type: "found", market: ethUsdOld });
    // two live markets on the feed are siblings, not look-alikes: the first listed leads instead of a chooser
    const oldLive = { ...ethUsdOld, live: true };
    expect(N.resolveMarketKey("eth-usd", [ethUsd, oldLive])).toEqual({ type: "found", market: oldLive });
    expect(N.resolveMarketKey("btc-usd", markets)).toEqual({ type: "none" });
  });
  test("a pasted coin or feed address finds its market", () => {
    expect(N.resolveMarketKey(pons.asset!, markets)).toEqual({ type: "found", market: pons });
    expect(N.resolveMarketKey(ethUsd.asset!, markets)).toEqual({ type: "found", market: ethUsd }); // the live version
    expect(N.resolveMarketKey(addr("123", "77"), markets)).toEqual({ type: "none" });
  });
  test("a bare symbol finds a feed first, and a coin only through a pin", () => {
    expect(N.resolveMarketKey("eth", markets)).toEqual({ type: "found", market: ethUsd }); // never the ETH memecoin
    expect(N.resolveMarketKey("tsla", markets)).toEqual({ type: "found", market: tsla });
    expect(N.resolveMarketKey("pons", markets)).toEqual({ type: "choose", candidates: [pons, ponsFake] });
    expect(N.resolveMarketKey("pons", [ponsFake])).toEqual({ type: "choose", candidates: [ponsFake] }); // one look-alike is still a choice
    expect(N.resolveMarketKey("PONS", markets, { pons: pons.address.toUpperCase().replace("0X", "0x") })).toEqual({ type: "found", market: pons });
    expect(N.resolveMarketKey("nope", markets)).toEqual({ type: "none" });
    // feeds on one asset in two quotes are a choice, not a guess
    const ethEur: MarketIdentity = { ...ethUsd, address: addr("e7110000e0e0"), quote: "EUR", listedAt: T0 };
    expect(N.resolveMarketKey("eth", [ethUsd, ethEur])).toEqual({ type: "choose", candidates: [ethUsd, ethEur] });
    expect(N.resolveMarketKey("eth-eur", [ethUsd, ethEur])).toEqual({ type: "found", market: ethEur });
  });
  test("a ground tag collision is a choice, even against a frozen market, unless a pin names one of them", () => {
    const frozen = { ...pons, live: false };
    const twin = { ...ponsFake, address: addr("1a2b3c4d5e6f", "badbad") };
    expect(N.resolveMarketKey("pons-1a2b3c4d5e6f", [frozen, twin])).toEqual({ type: "choose", candidates: [frozen, twin] });
    expect(N.resolveMarketKey("pons-1a2b3c4d5e6f", [frozen])).toEqual({ type: "found", market: frozen });
    // the hero coin's official link stays its own: the pin wins the collision, whichever is live or listed first
    expect(N.resolveMarketKey("pons-1a2b3c4d5e6f", [twin, pons], { PONS: pons.address })).toEqual({ type: "found", market: pons });
    expect(N.resolveMarketKey("pons-1a2b3c4d5e6f", [twin, pons], { pons: twin.address.toUpperCase().replace("0X", "0x") })).toEqual({ type: "found", market: twin });
    // a pin for another symbol, or for neither twin, decides nothing
    expect(N.resolveMarketKey("pons-1a2b3c4d5e6f", [frozen, twin], { eth: frozen.address }).type).toBe("choose");
    expect(N.resolveMarketKey("pons-1a2b3c4d5e6f", [frozen, twin], { pons: ponsFake.address }).type).toBe("choose");
  });
  test("garbage finds nothing", () => {
    for (const k of ["", "/", "a-b-c", "<script>"]) expect(N.resolveMarketKey(k, markets)).toEqual({ type: "none" });
  });
});

describe("siblings: several markets on one coin or one feed", () => {
  test("two coin markets on one coin keep their own tagged slugs, and the coin's address finds its lead", () => {
    expect(N.marketSlug(pons, board)).toBe("pons-1a2b3c4d5e6f");
    expect(N.marketSlug(pons2, board)).toBe("pons-2b3c4d5e6f70");
    expect(N.resolveMarketKey("pons-2b3c4d5e6f70", board)).toEqual({ type: "found", market: pons2 });
    expect(N.resolveMarketKey(pons.asset!, board)).toEqual({ type: "found", market: pons }); // listed first
    expect(N.resolveMarketKey(pons.asset!, [pons2, { ...pons, live: false }])).toEqual({ type: "found", market: pons2 });
    // a pin on the coin (the house market the record names) beats the lead, by its symbol and by the coin's address
    expect(N.resolveMarketKey("pons", board, { pons: pons2.address })).toEqual({ type: "found", market: pons2 });
    expect(N.resolveMarketKey(pons.asset!, board, { pons: pons2.address.toUpperCase().replace("0X", "0x") })).toEqual({ type: "found", market: pons2 });
    // a pin on another coin changes nothing here
    expect(N.resolveMarketKey(pons.asset!, board, { pons: ponsFake.address })).toEqual({ type: "found", market: pons });
    // a bare coin symbol is still a choice among every PONS, siblings and look-alikes alike, unless pinned
    expect(N.resolveMarketKey("pons", board)).toEqual({ type: "choose", candidates: [pons, ponsFake, pons2] });
  });
  test("two feed markets on one feed: the lead takes eth-usd, the other eth-usd-<tag>", () => {
    expect(N.marketSlug(ethUsd, board)).toBe("eth-usd");
    expect(N.marketSlug(ethUsd2, board)).toBe("eth-usd-e71100000002");
    expect(N.marketPath(ethUsd2, board)).toBe("/m/eth-usd-e71100000002");
    expect(N.resolveMarketKey("eth-usd", board)).toEqual({ type: "found", market: ethUsd });
    expect(N.resolveMarketKey("ETH-USD", board)).toEqual({ type: "found", market: ethUsd });
    expect(N.resolveMarketKey("eth", board)).toEqual({ type: "found", market: ethUsd });
    expect(N.resolveMarketKey(ethUsd.asset!, board)).toEqual({ type: "found", market: ethUsd });
    expect(N.resolveMarketKey("eth-usd-e71100000002", board)).toEqual({ type: "found", market: ethUsd2 });
    // the lead's own tagged slug finds it too, so a link that must never move can carry the tag
    expect(N.resolveMarketKey("eth-usd-e71100000001", board)).toEqual({ type: "found", market: ethUsd });
    // without the board, every feed market gets its tagged slug, which always finds it
    expect(N.marketSlug(ethUsd)).toBe("eth-usd-e71100000001");
    expect(N.marketSlug(ethUsd2, [ethUsd2])).toBe("eth-usd");
  });
  test("the lead is the first-listed market that still takes mints, else the first listed", () => {
    expect(N.leadMarket([ethUsd2, ethUsd, ethUsdOld])).toBe(ethUsd); // the old version no longer takes mints
    expect(N.leadMarket([ethUsd2, { ...ethUsd, live: false }, ethUsdOld])).toBe(ethUsd2);
    const allRetired = [ethUsd2, ethUsd, ethUsdOld].map((m) => ({ ...m, live: false }));
    expect(N.leadMarket(allRetired)?.address).toBe(ethUsdOld.address);
    expect(N.leadMarket([])).toBeNull();
    // listed in the same second: the lower address leads, in any input order
    const sameSecond = { ...ethUsd2, listedAt: ethUsd.listedAt };
    expect(N.leadMarket([sameSecond, ethUsd])).toBe(ethUsd);
    expect(N.leadMarket([ethUsd, sameSecond])).toBe(ethUsd);
    expect(N.compareListing(ethUsd, { ...ethUsd, address: ethUsd.address.toUpperCase().replace("0X", "0x") })).toBe(0);
  });
  test("the lead is stable: input order, pots and new listings never move it, and a pause does not either", () => {
    const later: MarketIdentity = { ...ethUsd, address: addr("e71100000003"), listedAt: T0 + 90 * DAY };
    const shuffled = [ethUsd2, later, ethUsdOld, ethUsd];
    expect(N.resolveMarketKey("eth-usd", shuffled)).toEqual({ type: "found", market: ethUsd });
    expect(N.resolveMarketKey("eth-usd", [...shuffled].reverse())).toEqual({ type: "found", market: ethUsd });
    // a pause can lift, so a paused market stays live (live is false only once sunset or frozen)
    expect(N.marketSlug({ ...ethUsd, live: true }, shuffled)).toBe("eth-usd");
    // once the lead retires for good, eth-usd moves to the next-listed live market, and the old lead keeps its tag
    const retired = shuffled.map((m) => (m === ethUsd ? { ...m, live: false } : m));
    expect(N.resolveMarketKey("eth-usd", retired)).toEqual({ type: "found", market: ethUsd2 });
    expect(N.marketSlug(retired.find((m) => m.address === ethUsd.address)!, retired)).toBe("eth-usd-e71100000001");
    expect(N.resolveMarketKey("eth-usd-e71100000001", retired).type).toBe("found");
  });
});

// Stock-token markets (the Solana line's slug rules): a token's own symbol is its slug, siblings share the token's
// relayed feed (the identity's asset), and two tokens whose symbols differ only in case are different tokens.
const tslaFeed = addr("7e1a", "fee0");
const tslax1: MarketIdentity = { address: addr("75a1a0000001"), kind: "stock", symbol: "TSLAx", asset: tslaFeed, listedAt: T0 + DAY };
const tslax2: MarketIdentity = { ...tslax1, address: addr("75a1a0000002"), listedAt: T0 + 2 * DAY };
const tslaon: MarketIdentity = { address: addr("75a1a0000003"), kind: "stock", symbol: "TSLAon", asset: addr("7e1b", "fee0"), listedAt: T0 + 3 * DAY };

describe("/m/:key slugs for stock tokens", () => {
  test("a stock token's lead takes its own symbol as the slug, each other market on the token its tag", () => {
    const all = [tslax1, tslax2, tslaon];
    expect(N.marketSlug(tslax1, all)).toBe("tslax");
    expect(N.marketSlug(tslax2, all)).toBe("tslax-75a1a0000002");
    expect(N.marketSlug(tslaon, all)).toBe("tslaon");
    expect(N.marketSlug(tslax2)).toBe("tslax-75a1a0000002");
    expect(N.marketPath(tslax1, all)).toBe("/m/tslax");
    // the lead passes on only when it stops taking mints for good
    expect(N.marketSlug(tslax2, [{ ...tslax1, live: false }, tslax2])).toBe("tslax");
    for (const m of all) {
      expect(N.resolveMarketKey(N.marketSlug(m, all), all)).toEqual({ type: "found", market: m });
      expect(N.resolveMarketKey(m.address, all)).toEqual({ type: "found", market: m });
    }
    // the feed a token's markets read finds their lead
    expect(N.resolveMarketKey(tslaFeed.toUpperCase().replace("0X", "0x"), all)).toEqual({ type: "found", market: tslax1 });
    // a bare symbol finds a feed first, then a stock token's lead
    expect(N.resolveMarketKey("TSLAx", all)).toEqual({ type: "found", market: tslax1 });
    expect(N.resolveMarketKey("tsla", [...all, tsla])).toEqual({ type: "found", market: tsla });
  });

  test("stock tokens whose symbols differ only in case are different tokens: siblings share a feed, never a lowercase symbol", () => {
    // both in config's stock list: xStocks' ConocoPhillips and Backpack's copper miners ETF
    const conoco: MarketIdentity = { address: addr("c0c0a0000001"), kind: "stock", symbol: "COPx", asset: addr("c0", "feed1"), listedAt: T0 + DAY };
    const conoco2: MarketIdentity = { ...conoco, address: addr("c0c0a0000003"), listedAt: T0 + 3 * DAY };
    const copper: MarketIdentity = { address: addr("c0c0a0000002"), kind: "stock", symbol: "COPX", asset: addr("c0", "feed2"), listedAt: T0 + 2 * DAY };
    // alone, a token's lead takes the plain slug
    expect(N.marketSlug(conoco, [conoco, conoco2])).toBe("copx");
    expect(N.marketSlug(copper, [copper])).toBe("copx");
    // together, neither token's market takes it, and nothing passes as the other's sibling
    const all = [conoco, conoco2, copper];
    expect(N.marketSlug(conoco, all)).toBe("copx-c0c0a0000001");
    expect(N.marketSlug(copper, all)).toBe("copx-c0c0a0000002");
    expect(N.marketSlug(conoco2, all)).toBe("copx-c0c0a0000003");
    // the bare slug offers each token's lead; a feed, a tag or an address finds its own
    expect(N.resolveMarketKey("copx", all)).toEqual({ type: "choose", candidates: [conoco, copper] });
    expect(N.resolveMarketKey("COPX", all)).toEqual({ type: "choose", candidates: [conoco, copper] });
    expect(N.resolveMarketKey(copper.asset!, all)).toEqual({ type: "found", market: copper });
    expect(N.resolveMarketKey("copx-c0c0a0000002", all)).toEqual({ type: "found", market: copper });
    // a token's lead frozen for good passes the lead to its own sibling, never to the other token
    expect(N.resolveMarketKey(conoco.asset!, [{ ...conoco, live: false }, conoco2, copper])).toEqual({ type: "found", market: conoco2 });
  });

  test("a reserved name (a stock token's or a feed's, or a side symbol on one) lists no coin to choose from; a tagged slug and a pin still find theirs", () => {
    const names = new Set(["TSLAX", "TSLA", "SOL"]);
    const reserved = (name: string) => N.reservedName(name, (k) => names.has(k), (k) => k === "NVDA");
    const copy: MarketIdentity = { address: addr("c09900000001"), kind: "coin", symbol: "tslax", asset: addr("c099", "beef"), listedAt: T0 };
    const solup: MarketIdentity = { address: addr("c09900000002"), kind: "coin", symbol: "SOLUP", asset: addr("c098", "beef"), listedAt: T0 };
    const own: MarketIdentity = { address: addr("c09900000003"), kind: "coin", symbol: "DELTA", asset: addr("c097", "beef"), listedAt: T0 };
    const all = [copy, solup, own];
    for (const name of ["tslax", "TSLA", "solup", "nvdaup"]) expect(N.resolveMarketKey(name, all, {}, reserved), name).toEqual({ type: "none" });
    // without the predicate, as before: each copy is a choice
    expect(N.resolveMarketKey("tslax", all)).toEqual({ type: "choose", candidates: [copy] });
    expect(N.resolveMarketKey("delta", all, {}, reserved)).toEqual({ type: "choose", candidates: [own] });
    expect(N.resolveMarketKey("tslax-c09900000001", all, {}, reserved)).toEqual({ type: "found", market: copy });
    expect(N.resolveMarketKey("tslax", all, { tslax: copy.address }, reserved)).toEqual({ type: "found", market: copy });
    // a stock token's own market still answers its name
    expect(N.resolveMarketKey("tslax", [...all, tslax1], {}, reserved)).toEqual({ type: "found", market: tslax1 });
  });

  test("allowKey, reservedName and cleanMarketRef", () => {
    expect([N.allowKey("TSLAx"), N.allowKey("brk.b"), N.allowKey(" $sol / usd "), N.allowKey("--")]).toEqual(["TSLAX", "BRKB", "SOLUSD", ""]);
    const allow = (k: string) => k === "TSLA" || k === "SOL";
    expect(["TSLA", "tsla", "TSLAUP", "tsladn", "SOL", "soldn"].map((n) => N.reservedName(n, allow))).toEqual([true, true, true, true, true, true]);
    expect(["TSLAX", "TSLAUPX", "BONK", "BONKUP", "", "UP"].map((n) => N.reservedName(n, allow))).toEqual([false, false, false, false, false, false]);
    // a listed stock's or feed's stem reserves its side symbols, not the stem itself
    expect([N.reservedName("BRKBUP", allow, (k) => k === "BRKB"), N.reservedName("BRKB", allow, (k) => k === "BRKB")]).toEqual([true, false]);
    const cases = [["VRTX", "VRTX"], [" $VRTX ", "VRTX"], ["$ VRTX", "VRTX"], ["VRTX/", "VRTX"], ["VRTX / ", "VRTX"], ["$$VRTX", "$VRTX"], ["", ""]] as const;
    for (const [ref, clean] of cases) expect(N.cleanMarketRef(ref), ref).toBe(clean);
  });
});

describe("memecoins across origins: a coin is named by its stem and its origin", () => {
  const bonkSol: MarketIdentity = { address: addr("b0b0b0b0b001"), kind: "coin", symbol: "BONK", asset: addr("f1", "feed01"), origin: "solana", listedAt: T0 + DAY };
  const bonkRh: MarketIdentity = { address: addr("b0b0b0b0b002"), kind: "coin", symbol: "BONK", asset: addr("f2", "feed02"), origin: "robinhood", listedAt: T0 + 2 * DAY };
  const bonkEly: MarketIdentity = { address: addr("b0b0b0b0b003"), kind: "coin", symbol: "Bonk", asset: addr("c0", "c01e"), origin: "elysium", listedAt: T0 + 3 * DAY };
  const bonkSol2: MarketIdentity = { ...bonkSol, address: addr("b0b0b0b0b004"), asset: addr("f4", "feed04"), listedAt: T0 + 4 * DAY };
  const tslaEly: MarketIdentity = { address: addr("75a1e1e1e1e1"), kind: "coin", symbol: "TSLA", asset: addr("c7", "c0de"), origin: "elysium", listedAt: T0 + 5 * DAY };
  const coins = [bonkSol, bonkRh, bonkEly, bonkSol2, tslaEly, tsla, pons];

  test("a memecoin's slug is its stem, its origin and its tag; one with no origin keeps <stem>-<tag>", () => {
    expect(N.marketSlug(bonkSol)).toBe("bonk-solana-b0b0b0b0b001");
    expect(N.marketSlug(bonkRh, coins)).toBe("bonk-robinhood-b0b0b0b0b002");
    expect(N.marketPath(bonkEly)).toBe("/m/bonk-elysium-b0b0b0b0b003");
    expect(N.marketSlug(pons)).toBe("pons-1a2b3c4d5e6f");
    expect(N.parseMarketKey("bonk-robinhood-b0b0b0b0b002")).toEqual({ type: "slug", base: "bonk", quote: "robinhood", tag: "b0b0b0b0b002" });
    expect(["solana", "robinhood", "elysium"].every((o) => N.isOriginSlug(o))).toBe(true);
    expect(N.isOriginSlug("usd") || N.isOriginSlug(null) || N.isOriginSlug("Solana")).toBe(false);
  });

  test("each coin's own slug, its slug without the origin, and its address find it", () => {
    for (const m of [bonkSol, bonkRh, bonkEly, bonkSol2, tslaEly]) {
      const r = N.resolveMarketKey(N.marketSlug(m, coins), coins, {}, N.reservedStem);
      expect(r.type === "found" ? r.market : r).toBe(m);
      const bare = N.resolveMarketKey(`${N.cleanSymbol(m.symbol).toLowerCase()}-${N.slugTag(m.address)}`, coins);
      expect(bare.type === "found" ? bare.market : bare).toBe(m);
      const byAddress = N.resolveMarketKey(m.address, coins);
      expect(byAddress.type === "found" ? byAddress.market : byAddress).toBe(m);
    }
    // the right tag under another origin finds nothing
    expect(N.resolveMarketKey("bonk-robinhood-b0b0b0b0b001", coins).type).toBe("none");
  });

  test("<stem>-<origin> lists that origin's coins of the stem to choose from; a bare stem lists every origin's", () => {
    const sol = N.resolveMarketKey("bonk-solana", coins);
    expect(sol.type === "choose" ? sol.candidates : sol).toEqual([bonkSol, bonkSol2]);
    const ely = N.resolveMarketKey("bonk-elysium", coins);
    expect(ely.type === "choose" ? ely.candidates : ely).toEqual([bonkEly]);
    expect(N.resolveMarketKey("pepe-solana", coins).type).toBe("none");
    const all = N.resolveMarketKey("bonk", coins);
    expect(all.type === "choose" ? all.candidates : all).toEqual([bonkSol, bonkRh, bonkEly, bonkSol2]);
    // a pin decides among them, as for a bare symbol
    const pinned = N.resolveMarketKey("bonk-solana", coins, { bonk: bonkSol2.address });
    expect(pinned.type === "found" ? pinned.market : pinned).toBe(bonkSol2);
  });

  test("a Montra coin whose symbol collides with a stock's: the bare name is the stock's, the origin's name lists the coin", () => {
    expect(N.reservedStem("TSLA")).toBe(true);
    const bare = N.resolveMarketKey("tsla", coins, {}, N.reservedStem);
    expect(bare.type === "found" ? bare.market : bare).toBe(tsla);
    const coinsOnly = coins.filter((m) => m.kind === "coin");
    expect(N.resolveMarketKey("tsla", coinsOnly, {}, N.reservedStem)).toEqual({ type: "none" });
    const named = N.resolveMarketKey("tsla-elysium", coinsOnly, {}, N.reservedStem);
    expect(named.type === "choose" ? named.candidates : named).toEqual([tslaEly]);
    expect(N.coinLabel(tslaEly.symbol, "elysium")).toBe("TSLA · Elysium");
  });

  test("labels: the stem, then the origin's name", () => {
    expect(N.coinLabel("$Bonk!", "solana")).toBe("Bonk · Solana");
    expect(N.coinLabel("HEY", "robinhood")).toBe("HEY · Robinhood Chain");
    expect(["solana", "robinhood", "elysium"].map((o) => N.originName(o as "solana"))).toEqual(["Solana", "Robinhood Chain", "Elysium"]);
  });

  test("reserved stems: every stock's and crypto feed's stem as the Registry has it, and the house stems, in any case; nothing else", () => {
    const listed = N.listedStems();
    expect(listed.size).toBeGreaterThan(500);
    for (const s of ["TSLA", "tsla", "BRKB", "NVDA", "BTC", "sol", "JUP", "LBTCXR", "USDAI"]) expect(N.reservedStem(s), s).toBe(true);
    for (const s of ["BONK", "WIF", "PEPE", "HEY", "LBTC", "TSLAx", "CUP", "WSOL", "SAGITTAUP", ""]) expect(N.reservedStem(s), s).toBe(false);
    expect(N.relayedStemProblem("BONK")).toBeNull();
    expect(N.relayedStemProblem("tsla")).toMatch(/a stock's or a crypto feed's \(TSLA\)/);
    expect(N.relayedStemProblem("BTC")).toMatch(/never lists under it/);
    for (const bad of ["", "TOOLONGSTEM13", "BO NK", "BONK!", "BÖNK"]) expect(N.relayedStemProblem(bad), bad).toMatch(/is not 1 to 12 letters and digits/);
  });

  test("the set is the Registry's own stems: config's entries' stems, and a stock's ticker cut to 12 as stockStem cuts it", async () => {
    const { relayedEntries } = await import("@sagitta/config/feed-identity");
    expect([...N.listedStems()].sort()).toEqual([...new Set(relayedEntries().map((e) => N.allowKey(e.stem)))].sort());
    // a 13-character ticker lists under its first 12 (ListingLib's cut), so that is the stem a coin may not take
    const long = N.stemsOf([{ ticker: "ABCDEFGHIJKLM" }, { ticker: "BRK.BABCDEFGHI" }], [{ key: "XR" }]);
    expect([...long].sort()).toEqual(["ABCDEFGHIJKL", "BRKBABCDEFGH", "XR"]);
    expect(long.has("ABCDEFGHIJKLM")).toBe(false);
  });

  test("the house stems (owner default): SAGITTA, HYPE, WHYPE, ETH and WETH, in any case, refused for a relayed coin", () => {
    expect([...N.HOUSE_STEMS]).toEqual(["SAGITTA", "HYPE", "WHYPE", "ETH", "WETH"]);
    for (const s of ["SAGITTA", "Sagitta", "hype", "WHYPE", "eth", "WETH"]) {
      expect(N.reservedStem(s), s).toBe(true);
      expect(N.relayedStemProblem(s), s).toMatch(new RegExp(`the house token's or a native coin's \\(${N.allowKey(s)}\\), so a relayed coin never lists under it`));
    }
    // a Montra coin named SAGITTA lists (its side tokens take its own symbol) and is labelled with its origin
    expect(N.coinLabel("SAGITTA", "elysium")).toBe("SAGITTA · Elysium");
  });
});
