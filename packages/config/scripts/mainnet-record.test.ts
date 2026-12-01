import { describe, expect, test } from "bun:test";
import { getAddress } from "viem";
import { parseDeployment } from "../src/deployments/types";
import { MAINNET_DEPLOYMENT, MAINNET_START_BLOCK } from "../src/deployments/4663";
import raw from "../src/deployments/4663.json";
import { ALWAYS_ON_FEEDS, FEED_PRICED_TOKENS, LAUNCH_FEEDS, QUOTE_TOKENS, STOCK_TOKENS, UNISWAP } from "../src/rh";
import { toHex } from "viem";
import { BOOTSTRAP_TOPICS, bootstrapLogProblems, buildMainnetRecord, expectedBootstrap, firstBlock, formatRecord } from "./mainnet-record";

const A = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const core = {
  chainId: "4663",
  deployer: A(1),
  safe: A(2),
  guardian: A(3),
  timelock: A(4),
  burnVault: A(5),
  registry: A(6),
  marketImpl: A(7),
  factory: A(8),
  sideImpl: A(9),
  launchTime: 1_794_045_887,
  stateRoots: A(10),
  oracleImpl: A(11),
  v4Factory: A(12),
  v4SideImpl: A(13),
  poolManager: UNISWAP.v4.poolManager,
  proofFee: 160_000_000_000_000,
  bootstrapTx: `0x${"ab".repeat(32)}`,
  bootstrapBlock: 123_460,
};

test("the committed mainnet record is pending until the launch deploy, or a full deployment with its start block", () => {
  if (MAINNET_DEPLOYMENT === null) {
    expect(raw as unknown).toEqual({ chainId: 4663, status: "pending" });
    expect(MAINNET_START_BLOCK).toBeNull();
    return;
  }
  expect(MAINNET_DEPLOYMENT.chainId).toBe(4663);
  expect(MAINNET_START_BLOCK).toBeGreaterThan(0);
  expect(MAINNET_DEPLOYMENT.governance.timelockDelay).toBe(72 * 3600);
});

test("buildMainnetRecord: core.json plus rh.ts, every launch feed its own source, every feed-priced stock token blocked", () => {
  const r = buildMainnetRecord(core, 123_456);
  const d = parseDeployment(r, 4663)!;
  expect(d.startBlock).toBe(123_456);
  expect(d.core.registry).toBe(A(6));
  expect(d.governance).toEqual({ safe: A(2), guardian: A(3), timelockDelay: 259_200 });
  expect(d.feeds).toHaveLength(LAUNCH_FEEDS.length);
  for (const f of d.feeds) {
    expect(f.source).toBe(f.proxy);
    expect(f.feedId.toLowerCase()).toBe(`0x534147495454412e46454544${f.proxy.slice(2).toLowerCase()}`);
  }
  const stockAddresses = new Set(STOCK_TOKENS.map((t) => t.address.toLowerCase()));
  const feedPricedStocks = Object.values(FEED_PRICED_TOKENS).filter((a) => stockAddresses.has(a.toLowerCase()));
  expect(d.stocks.tokens.map((t) => t.address)).toEqual(feedPricedStocks);
  expect(d.stocks.tokens.every((t) => t.blocked)).toBe(true);
  expect(d.uniswapV3.nftDescriptor).toBeUndefined();
  // version 2 and the quotes the setup allowlisted
  expect(d.v4).toEqual({ stateRoots: A(10), oracleImpl: A(11), factory: A(12), sideImpl: A(13), poolManager: getAddress(UNISWAP.v4.poolManager), proofFee: "160000000000000" });
  expect(d.quotes).toEqual(Object.entries(QUOTE_TOKENS).map(([symbol, address]) => ({ symbol, address })));
  // the file form parses back to the same record
  expect(JSON.parse(formatRecord(r))).toEqual(r);
});

test("buildMainnetRecord refuses another chain, a bad address and a bad start block", () => {
  expect(() => buildMainnetRecord({ ...core, chainId: "46630" }, 1)).toThrow(/not 4663/);
  expect(() => buildMainnetRecord({ ...core, registry: "0x1234" }, 1)).toThrow(/registry/);
  expect(() => buildMainnetRecord({ ...core, factory: `0x${"0".repeat(40)}` }, 1)).toThrow(/factory/);
  expect(() => buildMainnetRecord(core, 0)).toThrow(/start block/);
  // the launch set is never decided again: a core.json without launchTime is refused
  const { launchTime: _, ...noTime } = core;
  expect(() => buildMainnetRecord(noTime, 1)).toThrow(/no launchTime/);
  // version 2 is part of every mainnet deploy, on the real PoolManager, with a proof fee
  const { v4Factory: _v, ...noV4 } = core;
  expect(() => buildMainnetRecord(noV4, 1)).toThrow(/no v4Factory/);
  expect(() => buildMainnetRecord({ ...core, poolManager: A(14) }, 1)).toThrow(/poolManager is not/);
  expect(() => buildMainnetRecord({ ...core, proofFee: 0 }, 1)).toThrow(/proofFee/);
  expect(() => buildMainnetRecord({ ...core, stateRoots: "0x12" }, 1)).toThrow(/stateRoots/);
  // the launch setup is the deploy's bootstrap: its transaction must be recorded (recordBootstrap()), at or after the
  // start block
  expect(() => buildMainnetRecord({ ...core, bootstrapTx: "pending", bootstrapBlock: "pending" }, 1)).toThrow(/no bootstrap transaction/);
  const { bootstrapTx: _b, ...noBoot } = core;
  expect(() => buildMainnetRecord(noBoot, 1)).toThrow(/no bootstrap transaction/);
  expect(() => buildMainnetRecord(core, 123_461)).toThrow(/bootstrap block/);
});

test("firstBlock takes the earliest receipt of a forge broadcast record", () => {
  expect(firstBlock({ receipts: [{ blockNumber: "0x10" }, { blockNumber: "0xa" }, { blockNumber: 12 }] })).toBe(10);
  expect(() => firstBlock({ receipts: [] })).toThrow(/no receipts/);
  expect(() => firstBlock({})).toThrow(/no receipts/);
});

test("the record lists the deploy's launch set: each stock's 24/7 feed once core.json's launchTime makes it eligible", () => {
  const before = parseDeployment(buildMainnetRecord({ ...core, launchTime: Math.min(...ALWAYS_ON_FEEDS.map((a) => a.eligibleAt)) - 1 }, 1), 4663)!;
  expect(before.feeds.some((f) => f.symbol === "TSLA247")).toBe(false);
  const after = parseDeployment(buildMainnetRecord({ ...core, launchTime: Math.max(...ALWAYS_ON_FEEDS.map((a) => a.eligibleAt)) }, 1), 4663)!;
  expect(after.feeds).toHaveLength(58);
  expect(after.feeds.find((f) => f.symbol === "TSLA247")).toMatchObject({ description: "Robinhood TSLA (24/7)", feedClass: "Crypto" });
  expect(after.feeds.some((f) => f.symbol === "TSLA")).toBe(false);
});

describe("the bootstrap receipt holds exactly the launch setup (mainnet-record --check)", () => {
  const record = buildMainnetRecord(core, 123_456);
  const e = expectedBootstrap(record);
  const word = (x: bigint | string) => (typeof x === "bigint" ? x.toString(16) : x.slice(2).toLowerCase()).padStart(64, "0");
  const topicAddr = (a: string) => `0x${word(a)}`;
  type Log = { address: string; topics: string[]; data: string };
  const log = (topic: string, topics: string[], data: string[] = []): Log => ({ address: e.registry, topics: [topic, ...topics], data: `0x${data.join("")}` });
  const launchLogs = (): Log[] => [
    log(BOOTSTRAP_TOPICS.VersionAdded, [`0x${word(1n)}`, topicAddr(e.factories[0]!)], [word(A(20)), word(A(21))]),
    log(BOOTSTRAP_TOPICS.VersionAdded, [`0x${word(2n)}`, topicAddr(e.factories[1]!)], [word(A(20)), word(A(22))]),
    log(BOOTSTRAP_TOPICS.MinMintSet, [], [word(10n ** 15n)]),
    log(BOOTSTRAP_TOPICS.RedeemParamsSet, [], [word(5n * 10n ** 12n), word(3n * 10n ** 14n), word(50_000n)]),
    log(BOOTSTRAP_TOPICS.GuardianSet, [topicAddr(e.guardian)]),
    log(BOOTSTRAP_TOPICS.ProofFeeSet, [], [word(e.proofFee)]),
    ...e.quotes.map((q) => log(BOOTSTRAP_TOPICS.QuoteSet, [topicAddr(q)], [word(1n)])),
    ...e.blocked.map((c) => log(BOOTSTRAP_TOPICS.CoinBlocked, [topicAddr(c)])),
    ...e.feeds.map((f) =>
      log(BOOTSTRAP_TOPICS.FeedSet, [f.feedId, topicAddr(f.proxy)], [word(f.feedClass === "Crypto" ? 0n : 1n), word(1n), toHex(f.symbol).slice(2).padEnd(64, "0")]),
    ),
    log(BOOTSTRAP_TOPICS.Sealed, [], [word(1n)]),
  ];

  test("the launch setup's own events pass", () => {
    expect(e.blocked).toHaveLength(38);
    expect(e.feeds).toHaveLength(LAUNCH_FEEDS.length);
    expect(e.quotes).toHaveLength(2);
    expect(bootstrapLogProblems(launchLogs(), e)).toEqual([]);
    // another contract's logs in the same receipt are not the Registry's
    expect(bootstrapLogProblems([...launchLogs(), { ...log(BOOTSTRAP_TOPICS.CoinBlocked, [topicAddr(A(99))]), address: A(98) }], e)).toEqual([]);
  });

  test("one feed, quote or blocked coin more, or one fewer, is refused", () => {
    const extraFeed = [...launchLogs(), log(BOOTSTRAP_TOPICS.FeedSet, [`0x${"53".repeat(12)}${"77".repeat(20)}`, topicAddr(A(77))], [word(0n), word(1n), toHex("XTRA").slice(2).padEnd(64, "0")])];
    expect(bootstrapLogProblems(extraFeed, e).join("; ")).toMatch(/1 feed\(s\) beyond the launch setup/);
    const extraQuote = [...launchLogs(), log(BOOTSTRAP_TOPICS.QuoteSet, [topicAddr(A(55))], [word(1n)])];
    expect(bootstrapLogProblems(extraQuote, e).join("; ")).toMatch(/1 quote\(s\) beyond the launch setup/);
    const extraCoin = [...launchLogs(), log(BOOTSTRAP_TOPICS.CoinBlocked, [topicAddr(A(56))])];
    expect(bootstrapLogProblems(extraCoin, e).join("; ")).toMatch(/1 blocked coin\(s\) beyond/);
    const fewer = launchLogs().filter((l) => !(l.topics[0] === BOOTSTRAP_TOPICS.CoinBlocked && l.topics[1] === topicAddr(e.blocked[0]!)));
    expect(bootstrapLogProblems(fewer, e).join("; ")).toMatch(/lacks 1 expected blocked coin/);
  });

  test("a wrong class, stem, guardian, proof fee or version, a second seal, or a foreign event is refused", () => {
    const logs = launchLogs();
    const i = logs.findIndex((l) => l.topics[0] === BOOTSTRAP_TOPICS.FeedSet);
    const wrongClass = logs.map((l, k) => (k === i ? { ...l, data: `0x${word(9n)}${l.data.slice(66)}` } : l));
    expect(bootstrapLogProblems(wrongClass, e).join("; ")).toMatch(/feed\(s\) beyond the launch setup/);
    const g = logs.findIndex((l) => l.topics[0] === BOOTSTRAP_TOPICS.GuardianSet);
    expect(bootstrapLogProblems(logs.map((l, k) => (k === g ? log(BOOTSTRAP_TOPICS.GuardianSet, [topicAddr(A(66))]) : l)), e).join("; ")).toMatch(/guardian/);
    const f = logs.findIndex((l) => l.topics[0] === BOOTSTRAP_TOPICS.ProofFeeSet);
    expect(bootstrapLogProblems(logs.map((l, k) => (k === f ? log(BOOTSTRAP_TOPICS.ProofFeeSet, [], [word(1n)]) : l)), e).join("; ")).toMatch(/proof fee/);
    expect(bootstrapLogProblems([...logs, log(BOOTSTRAP_TOPICS.VersionAdded, [`0x${word(3n)}`, topicAddr(A(33))])], e).join("; ")).toMatch(/version\(s\) beyond/);
    expect(bootstrapLogProblems([...logs, log(BOOTSTRAP_TOPICS.Sealed, [], [word(1n)])], e).join("; ")).toMatch(/2 Sealed, not 1/);
    expect(bootstrapLogProblems([...logs, log(`0x${"ee".repeat(32)}`, [])], e).join("; ")).toMatch(/outside the launch setup/);
  });
});
