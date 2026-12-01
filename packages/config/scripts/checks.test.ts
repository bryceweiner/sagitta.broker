import { describe, expect, test } from "bun:test";
import { collectAddresses, q, readDirectory, row } from "./checks";

const ETH_USD = "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9";
const ETH_USD_SVR = "0x5058aDee53b04e374d8bEDbAD634Bc4778F50b22";

/** The fields the snapshot reads, shaped like the directory's ETH / USD entry. */
const entry = (over: Record<string, unknown> = {}, docs: Record<string, unknown> = {}) => ({
  name: "ETH / USD",
  proxyAddress: ETH_USD.toLowerCase(),
  secondaryProxyAddress: ETH_USD_SVR,
  decimals: 8,
  heartbeat: 86400,
  threshold: 0.5,
  docs: { assetClass: "Crypto", marketHours: "Crypto", attributeType: "cex_price", ...docs },
  ...over,
});

const read = (raw: unknown) => {
  const problems: string[] = [];
  return { feeds: readDirectory(raw, problems), problems };
};

describe("readDirectory", () => {
  test("accepts a well-formed entry and checksums its addresses", () => {
    const { feeds, problems } = read([entry()]);
    expect(problems).toEqual([]);
    expect(feeds).toEqual([
      { proxy: ETH_USD, svrProxy: ETH_USD_SVR, decimals: 8, heartbeat: 86400, threshold: 0.5, marketHours: "24/7", rate: false, stable: false, alwaysOn: false },
    ]);
  });

  test("reads the class labels it knows", () => {
    const { feeds } = read([
      entry({}, { assetClass: "Equity", assetSubClass: "US", marketHours: "us_equities_24/5", attributeType: "other" }),
      entry({}, { assetSubClass: "Stablecoin" }),
      entry({}, { assetClass: undefined, attributeType: "exchange_rate" }),
    ]);
    expect(feeds.map((f) => [f.marketHours, f.stable, f.rate])).toEqual([
      ["us_equities_24/5", false, false],
      ["24/7", true, false],
      ["24/7", false, true],
    ]);
  });

  test("reads Chainlink's around-the-clock stock feeds: hidden, no market hours, base crypto-<SYM>.247", () => {
    const always = (name: string, base: string, extra: Record<string, unknown> = {}) =>
      entry({ name }, { marketHours: undefined, assetClass: undefined, assetSubClass: undefined, attributeType: undefined, hidden: true, baseAssetEntityId: base, ...extra });
    const { feeds, problems } = read([always("Robinhood TSLA (24/7)", "crypto-TSLA.247")]);
    expect(problems).toEqual([]);
    expect(feeds.map((f) => [f.marketHours, f.alwaysOn])).toEqual([["24/7", true]]);
    // the name and the base must agree, and nothing else may be labelled
    expect(read([always("Robinhood TSLA (24/7)", "crypto-NVDA.247")]).problems[0]).toMatch(/docs.marketHours/);
    expect(read([always("Robinhood TSLA (24/7)", "crypto-TSLA.247", { attributeType: "other" })]).problems[0]).toMatch(/docs.attributeType/);
    expect(read([always("Robinhood TSLA (24/7)", "crypto-TSLA.247", { hidden: false })]).problems[0]).toMatch(/docs.marketHours/);
  });

  test("skips an entry without a proxy", () => {
    expect(read([entry({ proxyAddress: null })])).toEqual({ feeds: [], problems: [] });
  });

  // Each of these would otherwise reach the generated file or the classification.
  const rejected: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["a heartbeat carrying code", { heartbeat: "86400, evil: globalThis.process.exit(1)" }],
    ["a heartbeat in a string", { heartbeat: "86400" }],
    ["a fractional heartbeat", { heartbeat: 1.5 }],
    ["a zero heartbeat", { heartbeat: 0 }],
    ["a threshold carrying code", { threshold: "0.5 }, ...(() => { throw 1 })(), {" }],
    ["a non-finite threshold", { threshold: Infinity }],
    ["a NaN threshold", { threshold: NaN }],
    ["a negative threshold", { threshold: -1 }],
    ["fractional decimals", { decimals: 8.5 }],
    ["a short proxy", { proxyAddress: ETH_USD.slice(0, -1) }],
    ["a proxy that is not a string", { proxyAddress: 42 }],
    ["a malformed SVR proxy", { secondaryProxyAddress: `${ETH_USD_SVR}0` }],
    ["an empty SVR proxy", { secondaryProxyAddress: "" }],
    ["unknown market hours", {}, { marketHours: "forex_24/5" }],
    ["missing market hours", {}, { marketHours: undefined }],
    ["an unknown asset class", {}, { assetClass: "Commodity" }],
    ["an unknown sub-class", {}, { assetSubClass: "Gold" }],
    ["an unknown attribute type", {}, { attributeType: "nav" }],
  ];
  for (const [name, over, docs] of rejected)
    test(`rejects ${name}`, () => {
      const { feeds, problems } = read([entry(over, docs)]);
      expect(feeds).toEqual([]);
      expect(problems.length).toBe(1);
      expect(problems[0]).toStartWith('directory[0] "ETH / USD": unexpected ');
    });

  test("keeps the good entries next to a bad one, and reports the bad one", () => {
    const { feeds, problems } = read([entry(), entry({ heartbeat: "x" }), null, 7]);
    expect(feeds.length).toBe(1);
    expect(problems).toEqual(['directory[1] "ETH / USD": unexpected heartbeat "x"', "directory[2]: not an object", "directory[3]: not an object"]);
  });

  test("a directory that is not a list is a problem, not a crash", () => {
    expect(read({ feeds: [] })).toEqual({ feeds: [], problems: ['Chainlink directory: expected a list, got {"feeds":[]}'] });
  });

  test("messages escape control characters", () => {
    const { problems } = read([entry({ heartbeat: "\u001b[2J" })]);
    expect(problems[0]).not.toContain("\u001b");
    expect(problems[0]).toContain("\\u001b");
  });
});

describe("collectAddresses", () => {
  test("returns well-formed addresses and reports every other 0x string", () => {
    const problems: string[] = [];
    const found = collectAddresses(
      { ok: ETH_USD, short: ETH_USD.slice(0, -1), long: `${ETH_USD}0`, padded: ` ${ETH_USD}`, capitalX: `0X${ETH_USD.slice(2)}`, list: [ETH_USD_SVR, "0x"], url: "https://x" },
      "rh",
      problems,
    );
    expect(found).toEqual([
      ["rh.ok", ETH_USD],
      ["rh.list[0]", ETH_USD_SVR],
    ]);
    expect(problems.map((p) => p.split(":")[0])).toEqual(["rh.short", "rh.long", "rh.padded", "rh.capitalX", "rh.list[1]"]);
  });
});

describe("q and row", () => {
  test("a hostile string is written as one string literal", () => {
    const payload = '"}, evil: globalThis.process.exit(1), x: {" `${1}`';
    const line = row({ description: payload, heartbeat: 86400 });
    expect(line).toBe(`  { description: ${JSON.stringify(payload)}, heartbeat: 86400 },`);
    expect(JSON.parse(line.slice("  { description: ".length, line.indexOf(", heartbeat: ")))).toBe(payload);
  });

  test("refuses values and keys that are not plain literals", () => {
    expect(() => q(NaN)).toThrow();
    expect(() => q(Infinity)).toThrow();
    expect(() => q({} as never)).toThrow();
    expect(() => q(undefined as never)).toThrow();
    expect(() => row({ "a: 1, b": 2 })).toThrow();
    expect(q(null)).toBe("null");
    expect(q(false)).toBe("false");
  });
});
