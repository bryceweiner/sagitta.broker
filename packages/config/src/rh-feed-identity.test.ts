// rh-feed-identity.ts: Chainlink's directory as the anchor of a Robinhood Chain feed's identity, and the class and stem it
// fixes.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getAddress } from "viem";
import {
  CHAINLINK,
  CHAINLINK_FEEDS,
  codeContainsAddress,
  FEED_CLASS,
  feedClassOf,
  feedIdentity,
  feedSymbol,
  listableSetFeedProblems,
  parseChainlinkDirectory,
  printable,
  STOCK_TOKENS,
  stockSymbolOf,
  type Address,
  type IdentityContext,
  type ProxyReading,
} from "./index";

const FX = JSON.parse(readFileSync(new URL("../../../services/box/test/fixtures/listings.json", import.meta.url), "utf8")) as { directory: unknown[] };
const DIR = parseChainlinkDirectory(FX.directory).feeds;
const STOCKS = new Map<string, Address[]>();
for (const t of STOCK_TOKENS) STOCKS.set(t.symbol.toUpperCase(), [...(STOCKS.get(t.symbol.toUpperCase()) ?? []), t.address]);
const CTX: IdentityContext = { directory: DIR, feedOwner: CHAINLINK.proxyOwner, stocks: STOCKS };
const reading = (o: Partial<ProxyReading> & { aggregator: string; description: string }): ProxyReading => ({
  codeHash: CHAINLINK.proxyCodeHash,
  owner: CHAINLINK.proxyOwner,
  aggregatorEmbedsProxy: false,
  ...o,
});
const TSLA247 = CHAINLINK_FEEDS.find((f) => f.key === "TSLA247")!;
const TSLA = CHAINLINK_FEEDS.find((f) => f.key === "TSLA")!;

describe("feed identity", () => {
  test("every pinned feed is Chainlink's, with its snapshot class and stem, through the recorded directory", () => {
    expect(DIR).toHaveLength(62);
    for (const f of CHAINLINK_FEEDS) {
      const { identity, problems } = feedIdentity(f.proxy, reading({ aggregator: f.aggregator, description: f.description }), CTX);
      expect(problems).toEqual([]);
      expect(identity).toMatchObject({ source: "directory", stem: feedSymbol(f), feedClass: feedClassOf(f.marketHours) === "Equity24x5" ? 1 : 0 });
    }
  });

  test("a directory-only entry gets the same class, stem and stock token the snapshot derives", () => {
    // each recorded entry moved to a proxy the snapshot does not pin: the directory alone decides
    CHAINLINK_FEEDS.forEach((f, i) => {
      const e = DIR.find((d) => d.proxy.toLowerCase() === f.proxy.toLowerCase())!;
      const proxy = getAddress(`0x${(0xfeed0000 + i).toString(16).padStart(40, "0")}`);
      const ctx = { ...CTX, directory: [{ ...e, proxy, secondaryProxy: null }] };
      const { identity, problems } = feedIdentity(proxy, reading({ aggregator: f.aggregator, description: f.description }), ctx);
      expect(problems).toEqual([]);
      expect(identity!.source).toBe("directory");
      expect([f.key, identity!.stem, identity!.feedClass]).toEqual([f.key, feedSymbol(f), feedClassOf(f.marketHours) === "Equity24x5" ? 1 : 0]);
      if (f.class === "equity") expect(identity!.token).toBe(f.token);
    });
  });

  test("a forged proxy (Chainlink's code hash and owner, any address) is not Chainlink's: the directory decides", () => {
    // the reviewer's forgery: storage written by a constructor, then Chainlink's runtime code returned
    const forged = getAddress("0x00000000000000000000000000000000f04ed001");
    const r = reading({ aggregator: getAddress("0x00000000000000000000000000000000000fa4e1"), description: "Robinhood TSLA (24/7)" });
    const { identity, problems } = listableSetFeedProblems(forged, 0, "TSLA247", r, CTX);
    expect(identity).toBeNull();
    expect(problems.join()).toMatch(/not a proxyAddress in Chainlink's published directory/);
    // without the directory only the pinned feeds are known, and the message says why
    expect(feedIdentity(forged, r, { ...CTX, directory: null }).problems.join()).toMatch(/directory could not be read/);
  });

  test("secondary (SVR) proxies never list: the directory's and the snapshot's", () => {
    const svr = getAddress("0xE7Ea55A0F579a80c7110fb30E949A416Cd7735d2"); // TSLA (24/7)'s secondary
    expect(TSLA247.svrProxy).toBe(svr);
    const r = reading({ aggregator: TSLA247.aggregator, description: TSLA247.description });
    expect(feedIdentity(svr, r, CTX).problems.join()).toMatch(/secondary \(SVR\) proxy/);
    expect(feedIdentity(svr, r, { ...CTX, directory: null }).problems.join()).toMatch(/secondary \(SVR\) proxy/);
    const other = getAddress("0x00000000000000000000000000000000000c0de2");
    const withSecondary = [{ ...DIR[0]!, secondaryProxy: other }];
    expect(feedIdentity(other, r, { ...CTX, directory: withSecondary }).problems.join()).toMatch(/secondary/);
  });

  test("each disagreement with Chainlink's entry is named", () => {
    const base = reading({ aggregator: TSLA247.aggregator, description: TSLA247.description });
    const has = (r: Partial<ProxyReading>, re: RegExp) => expect(feedIdentity(TSLA247.proxy, { ...base, ...r }, CTX).problems.join(" | ")).toMatch(re);
    has({ aggregator: "0x0000000000000000000000000000000000000002" }, /Chainlink's directory names/);
    has({ aggregatorEmbedsProxy: true }, /holds the proxy's own address/);
    has({ aggregatorEmbedsProxy: null }, /could not be read/);
    has({ description: "Robinhood NVDA (24/7)" }, /does not name/);
    has({ codeHash: `0x${"11".repeat(32)}` }, /not Chainlink's proxy code/);
    has({ owner: "0x0000000000000000000000000000000000000001" }, /feed owner/);
    // the snapshot's aggregator when the directory does not list the feed
    const pinnedOnly = { ...CTX, directory: DIR.filter((d) => d.proxy !== TSLA247.proxy) };
    expect(feedIdentity(TSLA247.proxy, base, pinnedOnly)).toMatchObject({ identity: { source: "pinned" }, problems: [] });
  });

  test("class and stem are bound to the feed: 24/5 stock, around-the-clock stock, anything else", () => {
    const r24x7 = reading({ aggregator: TSLA247.aggregator, description: TSLA247.description });
    expect(listableSetFeedProblems(TSLA247.proxy, 0, "TSLA247", r24x7, CTX).problems).toEqual([]);
    expect(listableSetFeedProblems(TSLA247.proxy, 1, "TSLA247", r24x7, CTX).problems.join()).toMatch(/Crypto \(0\) class, not Equity24x5/);
    expect(listableSetFeedProblems(TSLA247.proxy, 0, "TSLA", r24x7, CTX).problems.join()).toMatch(/stem TSLA247, not TSLA/);
    const r24x5 = reading({ aggregator: TSLA.aggregator, description: TSLA.description });
    expect(listableSetFeedProblems(TSLA.proxy, 1, "TSLA", r24x5, CTX).problems).toEqual([]);
    expect(listableSetFeedProblems(TSLA.proxy, 0, "TSLA", r24x5, CTX).problems.join()).toMatch(/Equity24x5 \(1\) class/);
    expect(listableSetFeedProblems(TSLA.proxy, 1, "TSLAX", r24x5, CTX).problems.join()).toMatch(/stem TSLA, not TSLAX/);
    const eth = CHAINLINK_FEEDS.find((f) => f.key === "ETH")!;
    const rEth = reading({ aggregator: eth.aggregator, description: eth.description });
    expect(listableSetFeedProblems(eth.proxy, FEED_CLASS.Crypto, "ETH", rEth, CTX).problems).toEqual([]);
    expect(listableSetFeedProblems(eth.proxy, FEED_CLASS.Crypto, "WETH", rEth, CTX).problems.join()).toMatch(/stem ETH/);
    const rate = CHAINLINK_FEEDS.find((f) => f.class === "exchange-rate")!;
    const rRate = reading({ aggregator: rate.aggregator, description: rate.description });
    expect(listableSetFeedProblems(rate.proxy, 0, feedSymbol(rate), rRate, CTX).problems).toEqual([]);
    expect(feedSymbol(rate)).toMatch(/XR$/);
  });

  test("helpers: printable text, the RH prefix, code that holds an address", () => {
    expect(printable("Robinhood TSLA / USD\n\u001b[31mSIGN‮")).toBe("Robinhood TSLA / USD??[31mSIGN?");
    expect(printable("x".repeat(200), 10)).toBe("xxxxxxxxxx...");
    expect(stockSymbolOf("RHAMD / USD", new Set(["AMD"]))).toBe("AMD");
    expect(stockSymbolOf("Robinhood RHI / USD", new Set(["I", "RHI"]))).toBe("RHI");
    const a = "0x00000000000000000000000000000000000abcde";
    expect(codeContainsAddress(`0x6080${a.slice(2)}00`, a)).toBe(true);
    expect(codeContainsAddress(`0x608${a.slice(2)}000`, a)).toBe(false); // not at a byte boundary
    expect(codeContainsAddress("0x6080", a)).toBe(false);
    expect(codeContainsAddress(null, a)).toBeNull();
  });
});
