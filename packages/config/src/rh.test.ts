import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import * as rh from "./rh";
import * as testnet from "./testnet";
import { TESTNET } from "./testnet";

/** Keys whose 0x values are 32-byte ids. Every other 0x string must be a 20-byte address. */
const BYTES32_KEYS = new Set(["uid", "proxyCodeHash"]);

type Hex = { path: string; key: string; value: string };

/** Every string that starts like a hex literal (`0x`, `0X`, or after spaces), whatever its length. */
function hexStrings(value: unknown, path = "rh", key = "", out: Hex[] = []): Hex[] {
  if (typeof value === "string") {
    if (/^\s*0x/i.test(value)) out.push({ path, key, value });
  } else if (Array.isArray(value)) value.forEach((v, i) => hexStrings(v, `${path}[${i}]`, key, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) hexStrings(v, `${path}.${k}`, k, out);
  return out;
}

/** Paths of the malformed ones: an address that is not 0x and 40 hex digits, or a uid that is not 0x and 64. */
function malformed(value: unknown): string[] {
  return hexStrings(value)
    .filter(({ key, value: v }) => !(BYTES32_KEYS.has(key) ? /^0x[0-9a-fA-F]{64}$/ : /^0x[0-9a-fA-F]{40}$/).test(v))
    .map(({ path }) => path);
}

// rh.ts and the testnet module (whose functions are skipped: only constants are walked)
const all = [...hexStrings(rh), ...hexStrings({ TESTNET: testnet.TESTNET, TESTNET_CONTRACTS: testnet.TESTNET_CONTRACTS }, "testnet")]
  .filter(({ key }) => !BYTES32_KEYS.has(key))
  .map(({ path, value }) => [path, value] as const);

test("every 0x string is a 20-byte address, apart from the 32-byte stock uids", () => {
  expect(all.length).toBeGreaterThan(300);
  expect(malformed(rh)).toEqual([]);
  expect(malformed({ TESTNET: testnet.TESTNET, TESTNET_CONTRACTS: testnet.TESTNET_CONTRACTS })).toEqual([]);
});

test("the address check catches a malformed 0x string", () => {
  const a = rh.TOKENS.weth;
  const sample = {
    ok: a,
    short: a.slice(0, -1),
    long: `${a}0`,
    padded: ` ${a}`,
    capitalX: `0X${a.slice(2)}`,
    nonHex: `${a.slice(0, -1)}g`,
    list: [a, "0x"],
    uid: `0x${"0".repeat(32)}${"a".repeat(32)}`,
    uidAsAddress: { uid: a },
    addressAsUid: `0x${"0".repeat(32)}${"a".repeat(32)}`,
  };
  expect(malformed(sample)).toEqual(["rh.short", "rh.long", "rh.padded", "rh.capitalX", "rh.nonHex", "rh.list[1]", "rh.uidAsAddress.uid", "rh.addressAsUid"]);
});

test("every mixed-case address carries a valid EIP-55 checksum", () => {
  for (const [path, a] of all) {
    const hex = a.slice(2);
    if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) continue;
    expect(getAddress(a), path).toBe(a as `0x${string}`);
  }
});

test("chain ids", () => {
  expect(rh.MAINNET.id).toBe(4663);
  expect(TESTNET.id).toBe(46630);
  expect("TESTNET" in rh).toBe(false);
  expect("TESTNET_CONTRACTS" in rh).toBe(false);
});

describe("Uniswap", () => {
  test("V3 periphery is filled in", () => {
    expect(rh.UNISWAP.v3.nonfungiblePositionManager).toMatch(/^0x/);
    expect(rh.UNISWAP.v3.swapRouter02).toMatch(/^0x/);
    expect(rh.UNISWAP.v3.tickLens).toMatch(/^0x/);
  });
  test("tick spacing per fee tier matches the factory", () => {
    expect(rh.UNISWAP.v3.tickSpacing[rh.PONS.v1.poolFee]).toBe(200);
  });
});

describe("Chainlink feeds", () => {
  const feeds = rh.CHAINLINK_FEEDS;

  test("62 feeds with unique keys and proxies: 58 in their assets' hours and 4 around-the-clock stock feeds", () => {
    expect(feeds.length).toBe(62);
    expect(feeds.filter(rh.isAlwaysOnStock).map((f) => f.key).sort()).toEqual(["GOOGL247", "NVDA247", "SNDK247", "TSLA247"]);
    expect(new Set(feeds.map((f) => f.key)).size).toBe(feeds.length);
    const proxies = feeds.flatMap((f) => [f.proxy, ...(f.svrProxy ? [f.svrProxy] : [])]).map((a) => a.toLowerCase());
    expect(new Set(proxies).size).toBe(proxies.length);
  });

  test("Chainlink's around-the-clock stock feeds: Robinhood <SYM> (24/7), market hours 24/7, the stock's own token, keyed <SYM>247", () => {
    for (const f of feeds.filter(rh.isAlwaysOnStock)) {
      const sym = f.key.replace(/247$/, "");
      expect(f.description).toBe(`Robinhood ${sym} (24/7)`);
      expect(f.token).toBe(feeds.find((x) => x.key === sym)!.token);
      expect(f.since).toBeGreaterThan(1_790_000_000);
    }
    expect(rh.ALWAYS_ON_FEEDS.map((a) => [a.symbol, a.replaces, a.feedClass])).toEqual([
      ["GOOGL247", "GOOGL", "Crypto"],
      ["NVDA247", "NVDA", "Crypto"],
      ["SNDK247", "SNDK", "Crypto"],
      ["TSLA247", "TSLA", "Crypto"],
    ]);
  });

  test("the launch rule: a stock's 24/7 feed replaces its 24/5 feed once it has 30 days of rounds", () => {
    const first = Math.min(...rh.ALWAYS_ON_FEEDS.map((a) => a.eligibleAt));
    const last = Math.max(...rh.ALWAYS_ON_FEEDS.map((a) => a.eligibleAt));
    // before: the 58 launch feeds as they are
    expect(rh.launchFeedsAt(first - 1)).toEqual(rh.LAUNCH_FEEDS);
    // after: the same 58 slots, the four stocks on their 24/7 feeds, nothing else changed
    const after = rh.launchFeedsAt(last);
    expect(after).toHaveLength(58);
    expect(after.filter((f) => f.key.endsWith("247")).map((f) => f.key).sort()).toEqual(["GOOGL247", "NVDA247", "SNDK247", "TSLA247"]);
    expect(after.some((f) => ["TSLA", "NVDA", "GOOGL", "SNDK"].includes(f.key))).toBe(false);
    expect(new Set(after.map((f) => f.symbol)).size).toBe(58);
    // eligibility is the first round plus 30 days (2026-11-06 + 30 days: early December 2026)
    for (const a of rh.ALWAYS_ON_FEEDS) expect(a.eligibleAt).toBe(feeds.find((f) => f.key === a.key)!.since + 30 * 86_400);
  });

  test("35 equity feeds on US-equities hours, each with its stock token", () => {
    const equity = feeds.filter((f) => f.class === "equity" && !rh.isAlwaysOnStock(f));
    expect(equity.length).toBe(35);
    const bySymbol = new Map(rh.STOCK_TOKENS.map((s) => [s.symbol, s]));
    for (const f of equity) {
      expect(f.marketHours, f.key).toBe("us_equities_24/5");
      expect(f.token, f.key).not.toBeNull();
      expect(bySymbol.get(f.key)?.address, f.key).toBe(f.token!);
      expect(bySymbol.get(f.key)?.listed, f.key).toBe(true);
    }
  });

  test("every other feed runs around the clock", () => {
    for (const f of feeds.filter((x) => x.class !== "equity")) expect(f.marketHours, f.key).toBe("24/7");
  });

  test("decimals: 18 for exchange rates, 8 for USD prices", () => {
    for (const f of feeds) expect(f.decimals, f.key).toBe(f.class === "exchange-rate" ? 18 : 8);
  });

  test("each feed records the aggregator and phase it was read at", () => {
    for (const f of feeds) {
      expect(f.aggregator, f.key).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(Number.isInteger(f.phase) && f.phase >= 1, f.key).toBe(true);
    }
  });

  test("heartbeat and deviationPct are plain numbers", () => {
    for (const f of feeds) {
      expect(Number.isSafeInteger(f.heartbeat) && f.heartbeat > 0, f.key).toBe(true);
      expect(Number.isFinite(f.deviationPct) && f.deviationPct >= 0 && f.deviationPct <= 100, f.key).toBe(true);
    }
  });

  test("GLD is the only round-the-clock feed for a stock token", () => {
    expect(feeds.filter((f) => f.class === "commodity").map((f) => f.key)).toEqual(["GLD"]);
    expect(feeds.find((f) => f.key === "GLD")?.token).toBe(rh.STOCK_TOKENS.find((s) => s.symbol === "GLD")!.address);
  });

  test("the named feeds the market model needs are present", () => {
    const keys = new Set(feeds.map((f) => f.key));
    for (const k of ["ETH", "BTC", "LINK", "GLD", "NVDA", "TSLA", "SPY", "QQQ"]) expect(keys.has(k), k).toBe(true);
    expect(feeds.find((f) => f.key === "ETH")?.proxy).toBe(rh.CHAINLINK.ethUsd);
    expect(rh.CHAINLINK.sequencerUptime).toBeNull();
  });
});

describe("stock tokens", () => {
  test("unique symbols, addresses and uids", () => {
    const s = rh.STOCK_TOKENS;
    expect(s.length).toBeGreaterThanOrEqual(212);
    expect(new Set(s.map((x) => x.symbol)).size).toBe(s.length);
    expect(new Set(s.map((x) => x.address.toLowerCase())).size).toBe(s.length);
    expect(new Set(s.map((x) => x.uid.toLowerCase())).size).toBe(s.length);
  });

  test("uids are 16-byte values left-padded to 32 bytes", () => {
    for (const x of rh.STOCK_TOKENS) expect(x.uid, x.symbol).toMatch(/^0x0{32}[0-9a-f]{32}$/);
  });

  test("the PONS_V2_POOLS NVDA quote is the NVDA stock token", () => {
    const nvda = rh.STOCK_TOKENS.find((x) => x.symbol === "NVDA");
    expect(nvda?.address).toBe(rh.PONS_V2_POOLS[0].quote);
  });
});

test("Pons V2: the live stack's locker and escrow match the top-level fields", () => {
  expect(rh.PONS.v2.stacks[0].locker).toBe(rh.PONS.v2.locker);
  expect(rh.PONS.v2.stacks[0].feeEscrow).toBe(rh.PONS.v2.feeEscrow);
});
