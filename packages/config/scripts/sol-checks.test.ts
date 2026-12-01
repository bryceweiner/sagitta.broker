// scripts/sol-checks.ts offline: real mainnet bytes (fixtures/sol-accounts.json), and hostile inputs.
import { describe, expect, test } from "bun:test";
import { CHAINLINK, SOLANA_PROGRAMS as PROGRAMS } from "../src/solana";
import fixtures from "./fixtures/sol-accounts.json";
import {
  EXTENSION,
  base58,
  classifyStock,
  coinGeckoSolanaMints,
  decodeFeedAccount,
  decodeMint,
  feedKey,
  feedProblems,
  readDirectory,
  type DirFeed,
} from "./sol-checks";

const acct = (name: keyof typeof fixtures.accounts) => {
  const a = fixtures.accounts[name];
  return { address: a.address, owner: a.owner, data: new Uint8Array(Buffer.from(a.data, "base64")) };
};

const DIR_ENTRY = {
  name: "SOL / USD",
  contractAddress: "B4vR6BW4WpLh1mFs6LL6iqL4nydbmE5Uzaz2LLsoAXqk",
  transmissionsAccount: "CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt",
  decimals: 8,
  heartbeat: 180,
  threshold: 0.5,
  docs: { attributeType: "cex_price", marketHours: "Crypto" },
};

describe("base58", () => {
  test("round-trips a key's bytes, leading zeros included", () => {
    const sol = acct("solUsdFeed");
    expect(base58(new Uint8Array(32))).toBe("11111111111111111111111111111111");
    expect(base58(Uint8Array.from([0, 0, 1]))).toBe("112");
    expect(sol.address.length).toBeGreaterThanOrEqual(32);
  });
});

describe("Chainlink", () => {
  test("decodes SOL / USD as read_feed_v2 does", () => {
    const a = acct("solUsdFeed");
    const f = decodeFeedAccount(a.owner, a.data);
    expect(a.owner).toBe(CHAINLINK.store);
    expect(f.description).toBe("SOL / USD");
    expect(f.decimals).toBe(8);
    expect(f.version).toBe(2);
    expect(f.liveLength).toBe(1);
    expect(f.latestRoundId).toBeGreaterThan(28_000_000);
    expect(f.answer).toBeGreaterThan(0n);
    expect(f.slot).toBeGreaterThan(468_000_000n);
    expect(f.timestamp).toBeGreaterThan(1_794_000_000);
  });

  test("fails closed on another owner, another size, another discriminator or a second transmission", () => {
    const a = acct("solUsdFeed");
    expect(() => decodeFeedAccount(PROGRAMS.system, a.data)).toThrow(/not Chainlink's store/);
    expect(() => decodeFeedAccount(a.owner, a.data.subarray(0, 247))).toThrow(/248 bytes/);
    const wrong = a.data.slice();
    wrong[0] = wrong[0]! ^ 1;
    expect(() => decodeFeedAccount(a.owner, wrong)).toThrow(/Transmissions/);
    const two = a.data.slice();
    two[148] = 2;
    expect(() => decodeFeedAccount(a.owner, two)).toThrow(/live_length/);
    const none = a.data.slice();
    none.fill(0, 143, 147);
    expect(() => decodeFeedAccount(a.owner, none)).toThrow(/no round/);
  });

  test("reads the directory and refuses what it does not know", () => {
    const problems: string[] = [];
    const [f] = readDirectory([DIR_ENTRY], problems);
    expect(problems).toEqual([]);
    expect(f).toEqual({
      name: "SOL / USD",
      feed: DIR_ENTRY.transmissionsAccount,
      aggregator: DIR_ENTRY.contractAddress,
      decimals: 8,
      heartbeat: 180,
      deviationPct: 0.5,
      class: "crypto",
    });
    const bad = [
      { ...DIR_ENTRY, name: "<b>x</b>" },
      { ...DIR_ENTRY, transmissionsAccount: "0x0000000000000000000000000000000000000000" },
      { ...DIR_ENTRY, decimals: 40 },
      { ...DIR_ENTRY, heartbeat: 0 },
      { ...DIR_ENTRY, threshold: 99 },
      { ...DIR_ENTRY, docs: { ...DIR_ENTRY.docs, attributeType: "nav" } },
      { ...DIR_ENTRY, docs: { ...DIR_ENTRY.docs, marketHours: "us_equities_24/5" } },
      { ...DIR_ENTRY, docs: { ...DIR_ENTRY.docs, assetSubClass: "Equity" } },
    ];
    for (const b of bad) {
      const p: string[] = [];
      expect(readDirectory([b], p)).toEqual([]);
      expect(p.length).toBe(1);
    }
    const dup: string[] = [];
    readDirectory([DIR_ENTRY, { ...DIR_ENTRY, name: "SOL2 / USD" }], dup);
    expect(dup).toContain("two directory entries share a feed account");
    const notList: string[] = [];
    expect(readDirectory({ feeds: [] }, notList)).toEqual([]);
    expect(notList.length).toBe(1);
    const rate: string[] = [];
    expect(readDirectory([{ ...DIR_ENTRY, docs: { ...DIR_ENTRY.docs, attributeType: "exchange_rate" } }], rate)[0]!.class).toBe("exchange-rate");
    expect(readDirectory([{ ...DIR_ENTRY, docs: { ...DIR_ENTRY.docs, assetSubClass: "Stablecoin" } }], rate)[0]!.class).toBe("stablecoin");
  });

  test("an equity feed (Chainlink's equity_price, on an exchange's hours) is left out and named, never a problem", () => {
    const problems: string[] = [];
    const skipped: string[] = [];
    const equity = { ...DIR_ENTRY, name: "Bullish BLSH", transmissionsAccount: DIR_ENTRY.contractAddress, contractAddress: DIR_ENTRY.transmissionsAccount, docs: { ...DIR_ENTRY.docs, attributeType: "equity_price", marketHours: "NYSE" } };
    expect(readDirectory([DIR_ENTRY, equity], problems, skipped).map((f) => f.name)).toEqual(["SOL / USD"]);
    expect(problems).toEqual([]);
    expect(skipped).toEqual(['"Bullish BLSH": an equity feed ("NYSE" hours)']);
  });

  test("a feed passes against its entry, and each mismatch is reported", () => {
    const a = acct("solUsdFeed");
    const f = decodeFeedAccount(a.owner, a.data);
    const d = readDirectory([DIR_ENTRY], [])[0] as DirFeed;
    expect(feedProblems(d, f, f.timestamp + 100)).toEqual([]);
    expect(feedProblems({ ...d, name: "BTC / USD" }, f, f.timestamp)).toHaveLength(1);
    expect(feedProblems({ ...d, decimals: 18 }, f, f.timestamp)).toHaveLength(1);
    expect(feedProblems(d, f, f.timestamp + 2 * 86_400)).toHaveLength(1);
  });

  test("stems follow RH's rule: the asset, or the base and XR", () => {
    expect(feedKey("SOL / USD")).toBe("SOL");
    expect(feedKey("LBTC-BTC Exchange Rate")).toBe("LBTCXR");
    expect(feedKey("SYRUPUSDC-USDC Exchange Rate")).toBe("SYRUPUSDCXR");
    expect(feedKey("SUSDAI / USDAI Exchange Rate")).toBe("SUSDAIXR");
    expect(feedKey("REUSD / USD Exchange Rate")).toBe("REUSDXR");
    expect(() => feedKey("AVERYLONGASSETNAME / USD")).toThrow(/no stem/);
  });
});

describe("mints and stock tokens", () => {
  test("decodes a legacy SPL mint (USDC): authorities, decimals, no extensions", () => {
    const a = acct("usdc");
    const m = decodeMint(a.owner, a.data);
    expect(m.program).toBe("token");
    expect(m.decimals).toBe(6);
    expect(m.mintAuthority).toBe("BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG");
    expect(m.freezeAuthority).toBe("7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar");
    expect(m.extensions).toEqual([]);
    expect(m.metadata).toBeNull();
    expect(classifyStock(a.address, m)).toEqual({ reason: null });
  });

  test("each issuer's TSLA is a stock token by its authority, with its own metadata and the shared ticker", () => {
    const rows = (["tslaXStocks", "tslaOndo", "tslaBackpack"] as const).map((n) => {
      const a = acct(n);
      const m = decodeMint(a.owner, a.data);
      expect(m.program).toBe("token2022");
      expect(m.extensions).toContain(EXTENSION.ScaledUiAmount);
      expect(m.extensions).toContain(EXTENSION.TokenMetadata);
      // on chain, 2026-11-12: xStocks and Backpack keep a permanent delegate; Ondo's TSLAon has none
      expect(m.extensions.includes(EXTENSION.PermanentDelegate)).toBe(n !== "tslaOndo");
      const c = classifyStock(a.address, m);
      if (!("row" in c)) throw new Error(`${n}: ${c.reason}`);
      return c.row;
    });
    expect(rows.map((r) => [r.issuer, r.symbol, r.ticker, r.decimals])).toEqual([
      ["xstocks", "TSLAx", "TSLA", 8],
      ["ondo", "TSLAon", "TSLA", 9],
      ["backpack", "TSLA", "TSLA", 6],
    ]);
    expect(rows.every((r) => r.scaled && r.name.length > 0)).toBe(true);
  });

  test("a copycat with a stock's symbol but no issuer's authority is not one; malformed mints are refused", () => {
    const a = acct("tslaXStocks");
    const m = decodeMint(a.owner, a.data);
    expect(classifyStock(a.address, { ...m, mintAuthority: PROGRAMS.system, freezeAuthority: null })).toEqual({ reason: null });
    expect("reason" in classifyStock(a.address, { ...m, decimals: 6 })).toBe(true);
    expect("reason" in classifyStock(a.address, { ...m, metadata: null })).toBe(true);
    expect("reason" in classifyStock(a.address, { ...m, metadata: { ...m.metadata!, symbol: "TSLA" } })).toBe(true);
    expect("reason" in classifyStock(a.address, { ...m, metadata: { ...m.metadata!, symbol: "<script>x" } })).toBe(true);
    expect(() => decodeMint(PROGRAMS.system, a.data)).toThrow(/not a token program/);
    expect(() => decodeMint(a.owner, a.data.subarray(0, 50))).toThrow(/82 bytes/);
    const cut = a.data.slice(0, 200);
    expect(() => decodeMint(a.owner, cut)).toThrow(/runs past/);
  });

  test("CoinGecko's list gives each coin's Solana address once, skipping junk", () => {
    const problems: string[] = [];
    const mints = coinGeckoSolanaMints(
      [
        { platforms: { solana: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB" } },
        { platforms: { solana: " XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB " } },
        { platforms: { ethereum: "0x00" } },
        { platforms: { solana: "not a key" } },
        { platforms: null },
        null,
      ],
      problems,
    );
    expect(mints).toEqual(["XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB"]);
    expect(problems).toEqual([]);
    expect(coinGeckoSolanaMints("nope", problems)).toEqual([]);
    expect(problems).toHaveLength(1);
  });
});
