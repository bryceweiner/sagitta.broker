// lib/batch.ts: what `safe.ts batch` refuses before the Ledger is asked. Fakes only; nothing calls out.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHAINLINK, CHAINLINK_FEEDS, LISTING_BATCH_MAX_AGE_MS, parseChainlinkDirectory, QUOTE_TOKENS, UNISWAP, type DirectoryFeed, type PoolKey } from "@sagitta/config";
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, padHex, parseAbi, toBytes, toHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import {
  BLOCK_SALT,
  blockSalt,
  BURN_VAULT_CALLS,
  BURN_VAULT_TOKEN_SLOT,
  checkBatch,
  DELIST_TAG,
  describeSetup,
  FEED_SALT,
  feedSalt,
  OP_SALT_MAX_BUMP,
  OP_TAGS,
  opRefusal,
  opSalt,
  opSaltFor,
  REGISTRY_CALLS,
  RELIST_TAG,
  SCHEDULE_ABI,
  type BatchReads,
  type FactoryInfo,
  type OpRef,
  type OpState,
  type StorageOverride,
} from "./lib/batch";
import { burnStopBatchJson, burnStopPayload, switchOnBatchJson, switchOnPayloads, switchOnSalt } from "../lib/switch-on";
import { montraPoolKey, poolId } from "@sagitta/sdk";

const TL = getAddress("0x00000000000000000000000000000000000000a1");
const REG = getAddress("0x00000000000000000000000000000000000000a2");
const PROXY = getAddress("0x00000000000000000000000000000000000adbe1");
const TOKEN = getAddress("0x232B8ed6377BE97813853B0Ac104c4Cda8378d1B");
const OWNER = getAddress(CHAINLINK.proxyOwner);
const ID = `${toHex("SAGITTA.FEED")}${PROXY.slice(2).toLowerCase()}` as Hex;
const NOW = 1_800_000_000_000;
const AGG = getAddress("0x00000000000000000000000000000000000a99e1");

const setFeed = (o: { listable?: boolean; cls?: number; stem?: string } = {}) =>
  encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [ID, { proxy: PROXY, feedClass: o.cls ?? 1, listable: o.listable ?? true, symbol: padHex(toHex(o.stem ?? "ADBE"), { size: 12, dir: "right" }) }] });
const blockCoin = (t: Address = TOKEN) => encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "blockCoin", args: [t] });
const sched = (data: Hex, salt: Hex, o: { target?: Address; delay?: bigint } = {}) =>
  encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "schedule", args: [o.target ?? REG, 0n, data, zeroHash, salt, o.delay ?? 259_200n] });
const doc = (...txs: { to?: Address; data: Hex }[]) => ({ chainId: "4663", createdAt: NOW - 3_600_000, transactions: txs.map((t) => ({ to: t.to ?? TL, value: "0", data: t.data })) });
const good = () => doc({ data: sched(blockCoin(), blockSalt(TOKEN)) }, { data: sched(setFeed(), feedSalt(ID)) });

const SESSION_PROXY = getAddress("0x0000000000000000000000000000000000075a01");
const ALWAYS_PROXY = getAddress("0x0000000000000000000000000000000000075a02");
const DESCRIPTIONS: Record<string, string> = { [PROXY]: "Robinhood ADBE / USD", [SESSION_PROXY]: "RHTSLA / USD", [ALWAYS_PROXY]: "Robinhood TSLA (24/7)" };
const dirFeed = (proxy: Address, name: string, o: Partial<DirectoryFeed> = {}): DirectoryFeed => ({
  name,
  proxy,
  secondaryProxy: null,
  aggregator: AGG,
  decimals: 8,
  marketHours: "us_equities_24/5",
  hidden: false,
  attributeType: "other",
  alwaysOn: false,
  ...o,
});
/** Chainlink's directory as safe.ts would have fetched it: the three feeds these tests list or switch off. */
const DIRECTORY: DirectoryFeed[] = [
  dirFeed(PROXY, "Robinhood ADBE / USD"),
  dirFeed(SESSION_PROXY, "Robinhood TSLA / USD"),
  dirFeed(ALWAYS_PROXY, "Robinhood TSLA (24/7)", { marketHours: null, hidden: true, attributeType: null, alwaysOn: true }),
];
type Opts = {
  chainId: number;
  timelock: Address;
  registry: Address;
  mode: "schedule" | "execute";
  directory: readonly DirectoryFeed[] | null;
  nowMs: number;
  burnVault?: Address;
  stateRoots?: Address;
  v4Factory?: Address;
  houseToken?: Address | null;
  relayed?: { signerSet: Address };
};
const BV = getAddress("0x00000000000000000000000000000000000000b1");
const ROOTS = getAddress("0x00000000000000000000000000000000000000b2");
const V4F = getAddress("0x00000000000000000000000000000000000000b3");
const IMPL = getAddress("0x00000000000000000000000000000000000000b4");
const SIDE = getAddress("0x00000000000000000000000000000000000000b5");
const ORACLE = getAddress("0x00000000000000000000000000000000000000b6");
const PRICE = getAddress("0x00000000000000000000000000000000000000b7");
const BURNER = getAddress("0x00000000000000000000000000000000000000b8");
const HOUSE = getAddress("0x98dcc6f9b8298ae1a225b8df1519e7565d45672d");
const HOOK_A = getAddress("0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044");
const HOUSE_KEY: PoolKey = { currency0: zeroAddress, currency1: HOUSE, fee: 0, tickSpacing: 200, hooks: HOOK_A };
const O: Opts = { chainId: 4663, timelock: TL, registry: REG, mode: "schedule", directory: DIRECTORY, nowMs: NOW, burnVault: BV, stateRoots: ROOTS, v4Factory: V4F, houseToken: getAddress("0x98dcc6f9b8298ae1a225b8df1519e7565d45672d") };

type Reads = Partial<{
  state: OpState;
  /** An operation's own state (else `state`, else unset): the salt bump's tests. */
  stateOf: (op: OpRef) => OpState | undefined;
  /** lib/build.ts's verdict on contracts/out (null: the deployed build). */
  build: string | null;
  onRegistry: boolean;
  codeHash: Hex;
  owner: Address;
  aggregator: Address;
  embeds: boolean | null;
  description: string;
  factory: Address;
  blocked: boolean;
  reverts: string;
  sessionListed: boolean;
  // version 2 and the BurnVault
  versionCount: number;
  proofFee: bigint;
  versionOf: number;
  v4: Partial<FactoryInfo> | null;
  poolManager: Address | null;
  quoteListable: boolean;
  vaultToken: Address;
  canonical: { key: PoolKey; designated: boolean } | { error: string };
  oracle: Address;
  priceOk: boolean | null;
  burnerOk: boolean | null;
  depthWei: bigint | null;
  simulated: { target: Address; data: Hex; overrides: readonly StorageOverride[] }[];
  // VF2-3: the prices the depth is valued at (null: unread), the sqrtP each depth read was valued at, the vault's state
  live: bigint | null;
  newest: bigint | null;
  fresh: bigint | null;
  valuedAt: bigint[];
  vaultPrice: Address;
  vaultBurner: Address;
  vaultMaxSpend: bigint;
  // pinQuotePool: the pool's tokens and fee (null: not a V3 pool), getPool's answer, the route, the depths
  v3: { token0: Address; token1: Address; fee: number } | null;
  getPool: Address;
  route: { bound: Address; pin: Address };
  depths: Record<string, bigint | null>;
}>;
/** The proven sqrtP of the fakes, and the locked liquidity that holds 4 ETH full range at it (L·2^96/sqrtP). */
const P = 1000n * (1n << 96n);
const LOCKED = 4n * 10n ** 21n;
function reads(o: Reads = {}): BatchReads {
  return {
    minDelay: async () => 259_200n,
    opState: async (op) => ({ id: keccak256(`0x${op.batch ? "01" : "00"}${op.target.slice(2)}${op.payloads.map((p) => p.slice(2)).join("")}${op.salt.slice(2)}` as Hex), state: o.stateOf?.(op) ?? o.state ?? "unset" }),
    registryFeed: async (id) =>
      id.toLowerCase().endsWith(SESSION_PROXY.slice(2).toLowerCase())
        ? { proxy: SESSION_PROXY, listable: o.sessionListed ?? true, feedClass: 1, symbol: padHex(toHex("TSLA"), { size: 12, dir: "right" }) }
        : id.toLowerCase().endsWith(PROXY.slice(2).toLowerCase()) && o.onRegistry
          ? { proxy: PROXY, listable: true, feedClass: 1, symbol: padHex(toHex("ADBE"), { size: 12, dir: "right" }) }
          : { proxy: "0x0000000000000000000000000000000000000000", listable: false, feedClass: 0, symbol: "0x" },
    feedOwner: async () => OWNER,
    coinBlocked: async () => o.blocked ?? false,
    proxy: async (p) => ({
      codeHash: o.codeHash ?? (CHAINLINK.proxyCodeHash as Hex),
      owner: o.owner ?? OWNER,
      aggregator: o.aggregator ?? AGG,
      description: o.description ?? DESCRIPTIONS[p] ?? "?",
      decimals: 8,
      aggregatorEmbedsProxy: o.embeds === undefined ? false : o.embeds,
    }),
    stock: async () => ({ symbol: "ADBE", factoryAddress: o.factory ?? TOKEN }),
    asTimelock: async (target, data, overrides = []) => {
      o.simulated?.push({ target, data, overrides });
      return o.reverts ?? null;
    },
    registryState: async () => ({ versionCount: o.versionCount ?? 1, proofFee: o.proofFee ?? 160_000_000_000_000n, marketImpl1: IMPL }),
    versionOf: async () => o.versionOf ?? 0,
    factory: async () => (o.v4 === null ? null : { version: 2, registry: REG, roots: ROOTS, marketImpl: IMPL, sideImpl: SIDE, sideImplFactory: V4F, seedWei: 2_000_000_000n, ...o.v4 }),
    rootsPoolManager: async () => (o.poolManager === undefined ? getAddress(UNISWAP.v4.poolManager) : o.poolManager),
    quoteListable: async () => o.quoteListable ?? false,
    token: async (t) => ({ hasCode: true, symbol: same(t, HOUSE) ? "GHOSTDEX" : "USDG", decimals: same(t, HOUSE) ? 18 : 6 }),
    burnVault: async () => ({ token: o.vaultToken ?? zeroAddress, priceSource: o.vaultPrice ?? zeroAddress, burner: o.vaultBurner ?? zeroAddress, maxSpend: o.vaultMaxSpend ?? 0n, ceiling: 10n ** 17n, gridFee: 160_000_000_000_000n }),
    canonicalV4: async () => o.canonical ?? { key: HOUSE_KEY, designated: false },
    oracleOf: async () => o.oracle ?? ORACLE,
    build: async () => o.build ?? null,
    deployedAs: async (_a, contract) => (contract === "V4BurnPrice" ? (o.priceOk === undefined ? true : o.priceOk) : o.burnerOk === undefined ? true : o.burnerOk),
    lockedDepth: async (_c, _k, sp) => {
      o.valuedAt?.push(sp);
      return o.depthWei === null ? null : { depthWei: o.depthWei ?? (LOCKED << 96n) / sp, liquidity: LOCKED, tokenId: 4_224_844n };
    },
    sqrtPrices: async () => ({ live: o.live === undefined ? P : o.live, newest: o.newest === undefined ? P : o.newest, fresh: o.fresh === undefined ? P : o.fresh }),
    v3Pool: async () => (o.v3 === undefined ? { token0: TOKEN, token1: getAddress(QUOTE_TOKENS.USDG), fee: 3_000 } : o.v3),
    v3GetPool: async () => o.getPool ?? DEEP,
    route: async () => o.route ?? { bound: THIN, pin: zeroAddress },
    quoteDepth: async (pool) => (o.depths ?? { [DEEP]: 50_000_000_000n, [THIN]: 120_000_000n })[pool] ?? null,
  };
}
const DEEP = getAddress("0x00000000000000000000000000000000000000d1");
const THIN = getAddress("0x00000000000000000000000000000000000000d2");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const refused = async (d: unknown, r: BatchReads, re: RegExp, o: Partial<Opts> = {}) => expect(checkBatch(d, { ...O, ...o }, r)).rejects.toThrow(re);

describe("safe.ts batch's checks (lib/batch.ts)", () => {
  test("the salts are the deploy script's and the box's (the staging operations.json Deploy.s.sol wrote)", () => {
    expect(FEED_SALT).toBe(keccak256(toBytes("sagitta.core.v1.setFeed")));
    expect(BLOCK_SALT).toBe(keccak256(toBytes("sagitta.listings.v1.blockCoin")));
    const ops = JSON.parse(readFileSync(new URL("../../contracts/deployments/46630/operations.json", import.meta.url), "utf8")) as { feeds: { salt: Hex; payload: Hex }[] };
    for (const f of ops.feeds) expect(feedSalt(`0x${f.payload.slice(10, 74)}` as Hex)).toBe(f.salt);
  });

  test("a good batch passes with a line in words per call", async () => {
    const calls = await checkBatch(good(), O, reads());
    expect(calls.map((c) => c.kind)).toEqual(["blockCoin", "setFeed"]);
    expect(calls[0]!.line).toContain("blockCoin ADBE: the Robinhood stock token");
    expect(calls[1]!.line).toContain('setFeed ADBE: "Robinhood ADBE / USD" (Chainlink\'s directory)');
    expect(calls[1]!.line).toContain("class Equity24x5");
    expect(calls[1]!.feedId).toBe(ID);
    expect(calls.every((c) => !c.batch && c.payloads.length === 1)).toBe(true);
  });

  test("each refusal", async () => {
    await refused(doc({ data: sched(setFeed({ listable: false }), feedSalt(ID)) }), reads(), /only together with the 24\/7 listing/);
    await refused(good(), reads({ onRegistry: true }), /already on the Registry/);
    await refused(good(), reads({ codeHash: `0x${"11".repeat(32)}` }), /Chainlink's proxy code/);
    await refused(good(), reads({ owner: TL }), /feed owner/);
    await refused(good(), reads({ aggregator: TL }), /Chainlink's directory names/);
    await refused(good(), reads({ embeds: true }), /holds the proxy's own address/);
    await refused(good(), reads({ embeds: null }), /aggregator's code could not be read/);
    await refused(good(), reads({ description: "Robinhood MSFT / USD" }), /does not name/);
    await refused(doc({ data: sched(setFeed({ cls: 0 }), feedSalt(ID)) }), reads(), /Equity24x5 \(1\) class, not Crypto/);
    await refused(doc({ data: sched(setFeed({ stem: "ADBX" }), feedSalt(ID)) }), reads(), /stem ADBE, not ADBX/);
    await refused(doc({ data: sched(setFeed(), padHex("0x01", { size: 32 })) }), reads(), /not the feed's salt/);
    await refused(doc({ data: sched(setFeed({ stem: "BAD-STEM" }), feedSalt(ID)) }), reads(), /not 1 to 12 letters/);
    await refused(doc({ data: sched(setFeed({ cls: 2 }), feedSalt(ID)) }), reads(), /neither Crypto/);
    await refused(doc({ data: sched(blockCoin(), blockSalt(TOKEN)) }), reads({ factory: REG }), /not a Robinhood stock token/);
    await refused(doc({ data: sched(blockCoin(), padHex("0x02", { size: 32 })) }), reads(), /not the token's salt/);
    await refused(good(), reads({ blocked: true }), /already blocked/);
    await refused(good(), reads({ state: "pending" }), /already pending/);
    await refused(good(), reads({ reverts: "BadFeed" }), /reverts when the timelock makes it \(BadFeed\)/);
    await refused(doc({ data: sched(setFeed(), feedSalt(ID), { target: TL }) }), reads(), /another contract than the Registry/);
    await refused(doc({ to: REG, data: sched(setFeed(), feedSalt(ID)) }), reads(), /not to the timelock/);
    await refused(doc({ data: sched(setFeed(), feedSalt(ID), { delay: 60n }) }), reads(), /below the timelock's/);
    await refused(doc({ data: sched(setFeed(), feedSalt(ID), { delay: 259_200n + 3_601n }) }), reads(), /plus 3600 s/);
    expect(await checkBatch(doc({ data: sched(setFeed(), feedSalt(ID), { delay: 259_200n + 3_600n }) }), O, reads())).toHaveLength(1);
    const pin = encodeFunctionData({ abi: parseAbi(["function pinPool(address coin, address pool)"]), functionName: "pinPool", args: [TOKEN, REG] });
    await refused(doc({ data: sched(pin, zeroHash) }), reads(), /a Registry call other than setFeed, blockCoin, addVersion, setQuote, setProofFee or pinQuotePool/);
    await refused({ ...good(), chainId: "46630" }, reads(), /chain 46630/);
    await refused(doc({ data: sched(blockCoin(), blockSalt(TOKEN)) }, { data: sched(blockCoin(), blockSalt(TOKEN)) }), reads(), /the same operation twice/);
  });

  test("the file's age: signed only within 7 days of createdAt, which it must have; an execution of a scheduled batch is not aged", async () => {
    const { createdAt: _, ...noDate } = good();
    await refused(noDate, reads(), /no createdAt/);
    await refused({ ...good(), createdAt: NOW - LISTING_BATCH_MAX_AGE_MS - 60_000 }, reads(), /days ago, more than 7: the box no longer tracks it/);
    await refused({ ...good(), createdAt: NOW + 3_600_000 }, reads(), /in the future/);
    expect(await checkBatch({ ...good(), createdAt: NOW - LISTING_BATCH_MAX_AGE_MS + 60_000 }, O, reads())).toHaveLength(2);
    expect(await checkBatch({ ...good(), createdAt: NOW - 30 * 86_400_000 }, { ...O, mode: "execute" }, reads({ state: "ready" }))).toHaveLength(2);
  });

  test("batch-execute needs every operation ready", async () => {
    await refused(good(), reads({ state: "pending" }), /pending, not ready/, { mode: "execute" });
    expect(await checkBatch(good(), { ...O, mode: "execute" }, reads({ state: "ready" }))).toHaveLength(2);
  });

  test("untrusted text is printed with every control character replaced", async () => {
    const err = await checkBatch(good(), O, reads({ description: "Robinhood ADBE / USD\n\u001b[2Jsign me\u202e" })).catch((e: Error) => e.message);
    expect(err).toContain("Robinhood ADBE / USD??[2Jsign me?");
    expect(err).not.toMatch(/[\n\u001b\u202e]/);
  });
});

describe("a forged proxy (the review's proof of concept)", () => {
  // A constructor wrote owner = Chainlink's feed owner and the aggregator slots, then returned Chainlink's runtime code:
  // the copy has Chainlink's code hash, owner() and a "Robinhood TSLA (24/7)" description at an address of its own.
  const FORGED = getAddress("0x00000000000000000000000000000000f04ed001");
  const REAL = CHAINLINK_FEEDS.find((f) => f.key === "TSLA247")!;
  const recorded = JSON.parse(readFileSync(new URL("../../services/box/test/fixtures/listings.json", import.meta.url), "utf8")) as { directory: unknown[] };
  const directory = parseChainlinkDirectory(recorded.directory).feeds;
  const sym = (t: string) => padHex(toHex(t), { size: 12, dir: "right" });
  const id = (p: Address) => `${toHex("SAGITTA.FEED")}${p.slice(2).toLowerCase()}` as Hex;
  const listing = (p: Address) => doc({ data: sched(encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [id(p), { proxy: p, feedClass: 0, listable: true, symbol: sym("TSLA247") }] }), feedSalt(id(p))) });
  const forgedReads = (aggregator: Address): BatchReads => ({ ...reads({ aggregator, description: "Robinhood TSLA (24/7)" }) });

  test("refused: Chainlink's directory does not name it, whatever its code hash and owner say", async () => {
    await refused(listing(FORGED), forgedReads(getAddress("0x00000000000000000000000000000000000fa4e1")), /not a proxyAddress in Chainlink's published directory/, { directory });
    // even pointing at the real aggregator, and with the directory unreadable (only the pinned feeds then pass)
    await refused(listing(FORGED), forgedReads(REAL.aggregator), /not a proxyAddress/, { directory });
    await refused(listing(FORGED), forgedReads(REAL.aggregator), /directory could not be read/, { directory: null });
  });

  test("the real feed passes, and its secondary (SVR) proxy, same code, owner and description, is refused", async () => {
    const calls = await checkBatch(listing(REAL.proxy), { ...O, directory }, forgedReads(REAL.aggregator));
    expect(calls[0]!.line).toContain('setFeed TSLA247: "Robinhood TSLA (24/7)" (Chainlink\'s directory)');
    await refused(listing(REAL.svrProxy!), forgedReads(REAL.aggregator), /secondary \(SVR\) proxy/, { directory });
  });
});

describe("the \"24/7 only\" pair: one operation", () => {
  const id = (p: Address) => `${toHex("SAGITTA.FEED")}${p.slice(2).toLowerCase()}` as Hex;
  const sym = (t: string) => padHex(toHex(t), { size: 12, dir: "right" });
  const on = (o: { cls?: number; stem?: string; proxy?: Address } = {}) =>
    encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [id(o.proxy ?? ALWAYS_PROXY), { proxy: o.proxy ?? ALWAYS_PROXY, feedClass: o.cls ?? 0, listable: true, symbol: sym(o.stem ?? "TSLA247") }] });
  const off = (o: { cls?: number; stem?: string; proxy?: Address } = {}) =>
    encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [id(o.proxy ?? SESSION_PROXY), { proxy: o.proxy ?? SESSION_PROXY, feedClass: o.cls ?? 1, listable: false, symbol: sym(o.stem ?? "TSLA") }] });
  const batchSched = (payloads: Hex[], salt: Hex, delay = 259_200n) =>
    encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "scheduleBatch", args: [payloads.map(() => REG), payloads.map(() => 0n), payloads, zeroHash, salt, delay] });
  const pair = (a: Hex = on(), b: Hex = off(), salt: Hex = feedSalt(id(ALWAYS_PROXY))) => doc({ data: batchSched([a, b], salt) });

  test("accepted: the 24/7 feed listed in the Crypto class with its own stem and the same stock's 24/5 feed switched off, as one operation", async () => {
    const calls = await checkBatch(pair(), O, reads());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "pair", batch: true, feedId: id(ALWAYS_PROXY) });
    expect(calls[0]!.payloads).toEqual([on(), off()]);
    expect(calls[0]!.line).toContain("pair TSLA247 on, TSLA off (one operation, both or neither)");
    expect(calls[0]!.line).toContain('setFeed TSLA247: "Robinhood TSLA (24/7)"');
    expect(calls[0]!.line).toContain("class Crypto (24/7)");
    expect(calls[0]!.line).toContain('switch off setFeed TSLA = "Robinhood TSLA / USD"');
    expect(calls[0]!.line).toContain("holders keep their exits");
  });

  test("refused: a switch-off on its own, another salt, another stock, a feed not listed, a changed entry, the 24/7 feed's class or stem", async () => {
    await refused(doc({ data: sched(off(), feedSalt(id(SESSION_PROXY))) }), reads(), /only together with the 24\/7 listing it makes way for, as one operation/);
    // two separate schedules (the old shape): the switch-off could run alone, so it is refused
    await refused(doc({ data: sched(on(), feedSalt(id(ALWAYS_PROXY))) }, { data: sched(off(), feedSalt(id(SESSION_PROXY))) }), reads(), /only together/);
    await refused(pair(on(), off(), feedSalt(id(SESSION_PROXY))), reads(), /not the 24\/7 feed's salt/);
    await refused(pair(), reads({ sessionListed: false }), /not a listed feed/);
    await refused(pair(on(), off({ stem: "TSLAX" })), reads(), /keep the feed's class and symbol/);
    await refused(pair(on({ cls: 1 }), off()), reads(), /Crypto \(0\) class, not Equity24x5/);
    await refused(pair(on({ stem: "TSLA" }), off()), reads(), /stem TSLA247, not TSLA/);
    // ADBE's listed feed switched off by TSLA's 24/7 feed: another stock token
    const adbeOff = encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [ID, { proxy: PROXY, feedClass: 1, listable: false, symbol: sym("ADBE") }] });
    await refused(pair(on(), adbeOff), reads({ onRegistry: true }), /a pair is one stock/);
    // a 24/5 listing in the first place is not a pair
    await refused(pair(setFeed(), off(), feedSalt(ID)), reads(), /only a stock's around-the-clock feed is listed in a pair/);
    await refused(doc({ data: batchSched([on(), off(), off()], feedSalt(id(ALWAYS_PROXY))) }), reads(), /scheduleBatch of 3 calls/);
    await refused(doc({ data: batchSched([on(), off()], feedSalt(id(ALWAYS_PROXY)), 999_999n) }), reads(), /plus 3600 s/);
  });

  test("the operation is the timelock's batch: executed once ready", async () => {
    await refused(pair(), reads({ state: "pending" }), /pending, not ready/, { mode: "execute" });
    const calls = await checkBatch(pair(), { ...O, mode: "execute" }, reads({ state: "ready" }));
    expect(calls.map((c) => [c.kind, c.batch, c.payloads.length])).toEqual([["pair", true, 2]]);
  });
});

describe("the version-2 shapes: addVersion, setQuote, setProofFee", () => {
  const call = (fn: "addVersion" | "setQuote" | "setProofFee", args: readonly unknown[]) => encodeFunctionData({ abi: REGISTRY_CALLS, functionName: fn, args } as never) as Hex;
  const one = (fn: "addVersion" | "setQuote" | "setProofFee", args: readonly unknown[], tag: string, salt?: Hex) => {
    const data = call(fn, args);
    return doc({ data: sched(data, salt ?? opSalt(tag, [data])) });
  };
  const add = (f: Address = V4F, salt?: Hex) => one("addVersion", [f], OP_TAGS.addVersion, salt);
  const quote = (t: Address = getAddress(QUOTE_TOKENS.USDG), on = true) => one("setQuote", [t, on], OP_TAGS.setQuote);
  const fee = (x: bigint) => one("setProofFee", [x], OP_TAGS.setProofFee);

  test("accepted, each printed in words", async () => {
    const [a] = await checkBatch(add(), O, reads());
    expect(a!.kind).toBe("addVersion");
    expect(a!.line).toContain(`addVersion 2: the V4MarketFactory ${V4F}`);
    expect(a!.line).toContain(`through V4StateRoots ${ROOTS} on the PoolManager ${getAddress(UNISWAP.v4.poolManager)}`);
    expect(a!.line).toContain(`the same Market implementation ${IMPL} as version 1`);
    const [q] = await checkBatch(quote(), O, reads());
    expect(q!.line).toContain(`setQuote USDG listable: USDG (${getAddress(QUOTE_TOKENS.USDG)}, 6 decimals)`);
    const [off] = await checkBatch(quote(getAddress(QUOTE_TOKENS.USDG), false), O, reads({ quoteListable: true }));
    expect(off!.line).toContain("every market priced in it stops minting and becomes retirable (holders keep their exits)");
    const [cb] = await checkBatch(quote(getAddress(QUOTE_TOKENS.CBBTC)), O, reads());
    expect(cb!.line).toContain("setQuote CBBTC listable");
    const [f] = await checkBatch(fee(2n * 10n ** 14n), O, reads());
    expect(f!.kind).toBe("setProofFee");
    expect(f!.line).toContain("setProofFee 0.0002 ETH (200000000000000 wei, within [20000000000000, 1000000000000000]; now 160000000000000)");
    expect(f!.line).toContain("markets already listed keep theirs");
  });

  test("refused: a factory other than core.json's, or miswired; a quote not pinned or unchanged; a fee out of bounds or unchanged; another salt", async () => {
    await refused(add(REG), reads(), /not the deployed V4MarketFactory/);
    await refused(add(), reads(), /core.json names no V4MarketFactory/, { v4Factory: undefined, stateRoots: undefined });
    await refused(add(), reads({ versionOf: 2 }), /already a version/);
    await refused(add(), reads({ versionCount: 2 }), /next version is 3/);
    await refused(add(), reads({ v4: { registry: TL } }), /names the Registry/);
    await refused(add(), reads({ v4: { roots: TL } }), /reads V4StateRoots/);
    await refused(add(), reads({ v4: { marketImpl: TL } }), /not version 1's Market implementation/);
    await refused(add(), reads({ v4: { sideImplFactory: TL } }), /side-token implementation does not name it/);
    await refused(add(), reads({ poolManager: TL }), /not the PoolManager/);
    await refused(add(), reads({ v4: null }), /could not be read/);
    await refused(add(V4F, padHex("0x05", { size: 32 })), reads(), /not addVersion's salt/);
    await refused(quote(TOKEN), reads(), /only the pinned quote tokens/);
    await refused(quote(), reads({ quoteListable: true }), /already a listable quote/);
    await refused(fee(10n ** 13n), reads(), /outside the Registry's bounds/);
    await refused(fee(10n ** 15n + 1n), reads(), /outside the Registry's bounds/);
    expect(await checkBatch(fee(10n ** 15n), O, reads())).toHaveLength(1);
    await refused(fee(160_000_000_000_000n), reads(), /already 160000000000000 wei/);
    await refused(quote(), reads({ reverts: "BadQuote" }), /reverts when the timelock makes it \(BadQuote\)/);
  });
});

describe("pinQuotePool: a quote route moved off a thin bound pool (the box's thin-pool watch writes it)", () => {
  const USDG = getAddress(QUOTE_TOKENS.USDG);
  const call = (coin: Address, quote: Address, pool: Address) => encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "pinQuotePool", args: [coin, quote, pool] }) as Hex;
  const one = (o: { coin?: Address; quote?: Address; pool?: Address; salt?: Hex } = {}) => {
    const data = call(o.coin ?? TOKEN, o.quote ?? USDG, o.pool ?? DEEP);
    return doc({ data: sched(data, o.salt ?? opSalt(OP_TAGS.pinQuotePool, [data])) });
  };

  test("accepted with the route and both depths in words, under its content salt", async () => {
    const [c] = await checkBatch(one(), O, reads());
    expect(c!.kind).toBe("pinQuotePool");
    expect(c!.line).toContain(`pinQuotePool ${TOKEN}/USDG to the 0.3% V3 pool ${DEEP} (quote depth 50,000 USDG)`);
    expect(c!.line).toContain(`bound to ${THIN} (quote depth 120 USDG), no pin`);
    expect(c!.line).toContain("stop minting and become retirable (holders keep their exits)");
    // the same content again, once done on the timelock, takes the next bump
    const data = call(TOKEN, USDG, DEEP);
    const done = (op: OpRef) => (same(op.salt, opSalt(OP_TAGS.pinQuotePool, op.payloads, 0)) ? ("done" as const) : undefined);
    expect((await checkBatch(one({ salt: opSalt(OP_TAGS.pinQuotePool, [data], 1) }), O, reads({ stateOf: done })))[0]!.kind).toBe("pinQuotePool");
  });

  test("refused: a quote not pinned, not a V3 pool of the pair, a non-standard tier, not getPool's, pinned already, another salt, a revert", async () => {
    await refused(one({ quote: TOKEN }), reads(), /only the pinned quote tokens' routes/);
    await refused(one({ pool: zeroAddress }), reads(), /removes a pin/);
    await refused(one(), reads({ v3: null }), /not a Uniswap V3 pool/);
    await refused(one(), reads({ v3: { token0: TOKEN, token1: getAddress(QUOTE_TOKENS.CBBTC), fee: 3_000 } }), /not .*\/0x/);
    await refused(one(), reads({ v3: { token0: TOKEN, token1: USDG, fee: 2_500 } }), /not a standard tier/);
    await refused(one(), reads({ getPool: THIN }), /not the canonical pool of that tier/);
    await refused(one(), reads({ route: { bound: THIN, pin: DEEP } }), /already pinned/);
    await refused(one({ salt: opSalt(OP_TAGS.setQuote, [call(TOKEN, USDG, DEEP)]) }), reads(), /not pinQuotePool's salt/);
    await refused(one(), reads({ reverts: "OnlyTimelock" }), /reverts when the timelock makes it/);
    // the depth is read again at signing: liquidity added to steer the box's watch and then withdrawn fails here
    await refused(one(), reads({ depths: { [DEEP]: 200_000_000n, [THIN]: 120_000_000n } }), /less than 2× the bound pool's/);
    await refused(one(), reads({ depths: { [THIN]: 120_000_000n } }), /could not be read now/);
  });
});

describe("the BurnVault switch-on batch", () => {
  const vcall = (fn: "setToken" | "setPriceSource" | "setBurner" | "setMaxSpend", arg: unknown) => encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: fn, args: [arg] } as never) as Hex;
  const M = 6_000_000_000_000_000n; // 0.006 ETH: 0.15% of a 4 ETH depth
  const payloads = (o: { token?: boolean; price?: Address; burner?: Address; max?: bigint; order?: number[] } = {}) => {
    const all = [vcall("setToken", HOUSE), vcall("setPriceSource", o.price ?? PRICE), vcall("setBurner", o.burner ?? BURNER), vcall("setMaxSpend", o.max ?? M)];
    const list = o.token === false ? all.slice(1) : all;
    return o.order ? o.order.map((i) => list[i]!) : list;
  };
  const batchSched = (ps: Hex[], salt?: Hex, target: Address = BV) =>
    encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "scheduleBatch", args: [ps.map(() => target), ps.map(() => 0n), ps, zeroHash, salt ?? opSalt(OP_TAGS.switchOn, ps), 259_200n] });
  const sw = (o: Parameters<typeof payloads>[0] = {}, salt?: Hex) => doc({ data: batchSched(payloads(o), salt) });

  test("accepted: one operation to the BurnVault, every call in words, the token written for the calls after setToken", async () => {
    const simulated: { target: Address; data: Hex; overrides: readonly StorageOverride[] }[] = [];
    const calls = await checkBatch(sw(), O, reads({ simulated }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "switchOn", batch: true, target: BV });
    const line = calls[0]!.line;
    expect(line).toContain(`switch-on for GHOSTDEX (${HOUSE}`);
    expect(line).toContain("setToken GHOSTDEX");
    expect(line).toContain(`setPriceSource ${PRICE} = V4BurnPrice(oracle ${ORACLE}) byte for byte`);
    expect(line).toContain("each of which earns its poster the vault's grid fee of 0.00016 ETH once (fixed at deploy)");
    expect(line).toContain(`setBurner ${BURNER} = V4Burner(this BurnVault, the PoolManager, that price source) byte for byte`);
    expect(line).toContain("setMaxSpend 0.006 ETH (6000000000000000 wei; the rule allows 0.006 ETH: 0.15% of the locked full-range depth 4 ETH");
    // the bound is the refusal; the switch-on suggests 80% of it (0.12%), shown beside it
    expect(line).toContain("the switch-on suggests 0.0048 ETH, 0.12% for margin under the 15 bp cap");
    // every call simulated as the timelock against the BurnVault; after setToken, with the token in slot 1
    expect(simulated.map((x) => x.target)).toEqual([BV, BV, BV, BV]);
    expect(simulated[0]!.overrides).toEqual([]);
    for (const x of simulated.slice(1)) expect(x.overrides).toEqual([{ address: BV, slot: BURN_VAULT_TOKEN_SLOT, value: encodeAbiParameters([{ type: "address" }], [HOUSE]) }]);
    // once the vault has its token, the batch leaves setToken out
    const later = await checkBatch(sw({ token: false }), O, reads({ vaultToken: HOUSE }));
    expect(later[0]!.line).toContain("(the BurnVault's token is already GHOSTDEX");
    expect(await checkBatch(sw(), { ...O, mode: "execute" }, reads({ state: "ready" }))).toHaveLength(1);
  });

  test("refused on mainnet: a setToken of anything but the recorded $SAGITTA token, or before it is recorded", async () => {
    await refused(sw(), reads(), /not the recorded \$SAGITTA token/, { ...O, houseToken: getAddress("0x00000000000000000000000000000000000000c0") });
    await refused(sw(), reads(), /records no \$SAGITTA token yet/, { ...O, houseToken: null });
  });

  test("refused: the shape, the token, the modules' code, the spend cap, the salt", async () => {
    await refused(sw({ order: [1, 0, 2, 3] }), reads(), /in that order/);
    await refused(doc({ data: batchSched([vcall("setMaxSpend", M)]) }), reads(), /a BurnVault batch of setMaxSpend/);
    await refused(doc({ data: sched(vcall("setBurner", BURNER), opSalt(OP_TAGS.switchOn, [vcall("setBurner", BURNER)]), { target: BV }) }), reads(), /a single BurnVault call other than setMaxSpend/);
    await refused(sw(), reads({ vaultToken: TOKEN }), /already .* \(set once\): leave setToken out/);
    await refused(sw({ token: false }), reads(), /no token yet/);
    await refused(sw(), reads({ canonical: { error: "NotGraduated(0x98, 0)" } }), /canonicalV4 refuses it \(NotGraduated/);
    await refused(sw(), reads({ canonical: { key: { ...HOUSE_KEY, currency0: getAddress(QUOTE_TOKENS.USDG), currency1: HOUSE }, designated: false } }), /not paired with native ETH/);
    await refused(sw(), reads({ blocked: true }), /blocked as a coin/);
    await refused(sw(), reads({ oracle: zeroAddress }), /no pool oracle/);
    await refused(sw(), reads({ priceOk: false }), /is not V4BurnPrice\(.*\) byte for byte/);
    await refused(sw(), reads({ priceOk: null }), /could not be checked \(build contracts/);
    // contracts/out from another commit: refused up front, before the modules are rebuilt from it
    const stale = "contracts/out does not match the deployed code: check out the deployed commit and run forge build (the BurnVault at 0xb1: byte 7 differs)";
    await refused(sw(), reads({ build: stale, priceOk: false }), /^transaction 0: contracts\/out does not match the deployed code: check out the deployed commit and run forge build/);
    await refused(sw(), reads({ burnerOk: false }), /is not V4Burner\(BurnVault .*\) byte for byte/);
    await refused(sw({ burner: zeroAddress }), reads(), /disables burns/);
    await refused(sw({ max: 0n }), reads(), /leaves nothing to burn/);
    await refused(sw({ max: M + 1n }), reads(), /above the rule's 0.006 ETH/);
    await refused(sw({ max: 2n * 10n ** 17n }), reads({ depthWei: 10n ** 21n }), /above the BurnVault's ceiling/);
    await refused(sw(), reads({ depthWei: null }), /could not be read: maxSpend cannot be checked/);
    await refused(sw(), reads({ newest: null, fresh: null }), /no proven price to value the locked depth at/);
    await refused(sw({}, padHex("0x07", { size: 32 })), reads(), /not the switch-on's salt/);
    await refused(sw(), reads(), /core.json names no V4MarketFactory/, { v4Factory: undefined, stateRoots: undefined });
    // without core.json's BurnVault, a call to it is a call to another contract
    await refused(sw(), reads(), /another contract than the Registry/, { burnVault: undefined });
    // a batch mixing the BurnVault and the Registry
    const mixed = encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "scheduleBatch", args: [[BV, REG], [0n, 0n], payloads().slice(0, 2), zeroHash, zeroHash, 259_200n] });
    await refused(doc({ data: mixed }), reads(), /another contract than the Registry/);
    await refused(sw(), reads({ reverts: "TokenMismatch" }), /the BurnVault call reverts when the timelock makes it \(TokenMismatch\)/);
  });
});

describe("VF2-3: the bound values the locked depth at the higher of the live and proven sqrtP", () => {
  const vcall = (fn: "setToken" | "setPriceSource" | "setBurner" | "setMaxSpend", arg: unknown) => encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: fn, args: [arg] } as never) as Hex;
  const M = 6_000_000_000_000_000n; // 0.006 ETH: 0.15% of the 4 ETH the fakes lock at P
  const sw = (max: bigint) => {
    const ps = [vcall("setToken", HOUSE), vcall("setPriceSource", PRICE), vcall("setBurner", BURNER), vcall("setMaxSpend", max)];
    return doc({ data: encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "scheduleBatch", args: [ps.map(() => BV), ps.map(() => 0n), ps, zeroHash, opSalt(OP_TAGS.switchOn, ps), 259_200n] }) });
  };

  test("a buy push (the live sqrtP below the proven one) cannot raise the bound; a cheaper live price lowers it", async () => {
    const valuedAt: bigint[] = [];
    // pushed: at the live price the depth would read 8 ETH and allow 0.012 ETH; the proven price still values it
    expect(await checkBatch(sw(M), O, reads({ live: P / 2n, valuedAt }))).toHaveLength(1);
    expect(valuedAt).toEqual([P]);
    await refused(sw(M + 10n ** 12n), reads({ live: P / 2n }), /above the rule's 0.006 ETH/);
    // cheaper live (sqrtP 2P): the depth reads 2 ETH, so 0.003 ETH is the bound
    await refused(sw(M), reads({ live: 2n * P }), /above the rule's 0.003 ETH \(0.15% of the locked depth 2 ETH/);
    // the higher of the oracle's newest and freshSqrtP among the proven prices
    await refused(sw(M), reads({ newest: 2n * P, live: P }), /above the rule's 0.003 ETH/);
    await refused(sw(M), reads({ fresh: 2n * P, live: null }), /above the rule's 0.003 ETH/);
    expect(await checkBatch(sw(M), O, reads({ live: null, fresh: null }))).toHaveLength(1);
  });
});

describe("VF2-3: a later setMaxSpend, one checked call to the BurnVault (runbook 12.5)", () => {
  const set = (m: bigint) => encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: "setMaxSpend", args: [m] });
  const one = (m: bigint, salt?: Hex) => doc({ data: sched(set(m), salt ?? opSalt(OP_TAGS.setMaxSpend, [set(m)]), { target: BV }) });
  const on = (o: Reads = {}) => reads({ vaultToken: HOUSE, vaultPrice: PRICE, vaultBurner: BURNER, vaultMaxSpend: 4_800_000_000_000_000n, ...o });
  const M = 6_000_000_000_000_000n;

  test("accepted: the change in words, the bound recomputed with the vault's own price source; executed once ready", async () => {
    const valuedAt: bigint[] = [];
    const calls = await checkBatch(one(M), O, on({ valuedAt }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "setMaxSpend", batch: false, target: BV, salt: opSalt(OP_TAGS.setMaxSpend, [set(M)]) });
    expect(calls[0]!.line).toContain("setMaxSpend GHOSTDEX: 0.0048 ETH to 0.006 ETH (6000000000000000 wei; the rule allows 0.006 ETH: 0.15% of the locked full-range depth 4 ETH");
    expect(valuedAt).toEqual([P]);
    // lowering it is a change too
    expect((await checkBatch(one(10n ** 15n), O, on()))[0]!.kind).toBe("setMaxSpend");
    expect(await checkBatch(one(M), { ...O, mode: "execute" }, on({ state: "ready" }))).toHaveLength(1);
  });

  test("refused: not switched on, no change, 0, above the ceiling or the bound (a buy push never raises it), no proven price, another salt", async () => {
    await refused(one(M), reads(), /not switched on/);
    await refused(one(M), on({ vaultBurner: zeroAddress }), /not switched on/);
    await refused(one(4_800_000_000_000_000n), on(), /already 0.0048 ETH: nothing to change/);
    await refused(one(0n), on(), /leaves nothing to burn/);
    await refused(one(2n * 10n ** 17n), on({ depthWei: 10n ** 21n }), /above the BurnVault's ceiling/);
    await refused(one(M + 10n ** 12n), on(), /above the rule's 0.006 ETH/);
    await refused(one(M + 10n ** 12n), on({ live: P / 2n }), /above the rule's 0.006 ETH/);
    await refused(one(M), on({ live: 2n * P }), /above the rule's 0.003 ETH/);
    await refused(one(M), on({ newest: null, fresh: null }), /no proven price/);
    await refused(one(M), on({ depthWei: null }), /could not be read/);
    await refused(one(M), on({ canonical: { error: "PonsProbeFailed(0xe5)" } }), /canonicalV4 refuses it/);
    await refused(one(M, padHex("0x07", { size: 32 })), on(), /not setMaxSpend's salt/);
    await refused(one(M, opSalt(OP_TAGS.switchOn, [set(M)])), on(), /not setMaxSpend's salt/);
    await refused(one(M), on(), /core.json names no V4MarketFactory/, { v4Factory: undefined, stateRoots: undefined });
    // the same content again once the timelock has done it: the next bump, and only it
    const done = (op: OpRef) => (same(op.salt, opSalt(OP_TAGS.setMaxSpend, op.payloads, 0)) ? ("done" as const) : undefined);
    expect((await checkBatch(one(M, opSalt(OP_TAGS.setMaxSpend, [set(M)], 1)), O, on({ stateOf: done })))[0]!.kind).toBe("setMaxSpend");
    await refused(one(M), on({ stateOf: done }), /already done on the timelock|operation .* is already done/);
  });
});

describe("VF3-2: the emergency stop, setBurner(0) alone (runbook 12.6)", () => {
  const stop = burnStopPayload();
  const one = (salt?: Hex) => doc({ data: sched(stop, salt ?? opSalt(OP_TAGS.burnStop, [stop]), { target: BV }) });
  const on = (o: Reads = {}) => reads({ vaultToken: HOUSE, vaultPrice: PRICE, vaultBurner: BURNER, vaultMaxSpend: 4_800_000_000_000_000n, ...o });

  test("accepted while the vault has a burner: what it unsets and what stays, in words; simulated as the timelock; executed once ready", async () => {
    const simulated: { target: Address; data: Hex; overrides: readonly StorageOverride[] }[] = [];
    const calls = await checkBatch(one(), O, on({ simulated }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "burnStop", batch: false, target: BV, payloads: [stop], salt: opSalt(OP_TAGS.burnStop, [stop]) });
    expect(calls[0]!.line).toContain(`stop burns: setBurner(0) on the BurnVault ${BV} (it unsets the burner ${BURNER} of GHOSTDEX, so every buyAndBurn reverts NoBurner`);
    expect(calls[0]!.line).toContain("maxSpend 0.0048 ETH; a switch-on batch without setToken names a burner again");
    expect(simulated).toEqual([{ target: BV, data: stop, overrides: [] }]);
    expect(await checkBatch(one(), { ...O, mode: "execute" }, on({ state: "ready" }))).toHaveLength(1);
    // the file sagitta-burn-stop.ts writes passes the same checks
    const file = JSON.parse(burnStopBatchJson({ chainId: 4663, timelock: TL, burnVault: BV, delay: 259_200n, symbol: "GHOSTDEX", createdAt: NOW - 60_000 }));
    expect((await checkBatch(file, O, on())).map((c) => c.kind)).toEqual(["burnStop"]);
  });

  test("refused: burns already off, another salt, a reverting call, a burner other than 0, no BurnVault in core.json", async () => {
    await refused(one(), reads(), /no burner, so burns are already off/);
    await refused(one(), on({ vaultBurner: zeroAddress }), /burns are already off/);
    await refused(one(padHex("0x07", { size: 32 })), on(), /not the burn stop's salt/);
    await refused(one(opSalt(OP_TAGS.setMaxSpend, [stop])), on(), /not the burn stop's salt/);
    await refused(one(), on({ reverts: "OnlyTimelock" }), /the BurnVault call reverts when the timelock makes it \(OnlyTimelock\)/);
    const other = encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: "setBurner", args: [BURNER] });
    await refused(doc({ data: sched(other, opSalt(OP_TAGS.burnStop, [other]), { target: BV }) }), on(), /a single BurnVault call other than setMaxSpend or setBurner\(0\)/);
    await refused(one(), on(), /another contract than the Registry/, { burnVault: undefined });
    // the same stop again once the timelock has done it (a stop, a switch-on, another stop): the next bump, and only it
    const done = (op: OpRef) => (same(op.salt, opSalt(OP_TAGS.burnStop, op.payloads, 0)) ? ("done" as const) : undefined);
    expect((await checkBatch(one(opSalt(OP_TAGS.burnStop, [stop], 1)), O, on({ stateOf: done })))[0]!.kind).toBe("burnStop");
    await refused(one(), on({ stateOf: done }), /already done on the timelock|operation .* is already done/);
  });
});

describe("VF3-2: safe.ts op takes no BurnVault call (opRefusal)", () => {
  const v = (fn: "setToken" | "setPriceSource" | "setBurner" | "setMaxSpend", arg: unknown) => encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: fn, args: [arg] } as never) as Hex;

  test("every BurnVault timelock call is refused with the batch path it takes; anything else to the BurnVault too", () => {
    expect(opRefusal("BurnVault", v("setToken", HOUSE))).toMatch(/^setToken goes through `safe.ts batch` as part of the switch-on \(scripts\/sagitta-switch-on.ts writes it\).*; op takes no BurnVault call$/);
    expect(opRefusal("BurnVault", v("setPriceSource", PRICE))).toMatch(/^setPriceSource goes through `safe.ts batch` as part of the switch-on/);
    expect(opRefusal("BurnVault", v("setBurner", BURNER))).toMatch(/^setBurner goes through `safe.ts batch` as part of the switch-on/);
    expect(opRefusal("BurnVault", v("setBurner", zeroAddress))).toMatch(/^setBurner\(0\), the emergency stop, goes through `safe.ts batch` \(scripts\/sagitta-burn-stop.ts writes it\)/);
    expect(opRefusal("BurnVault", v("setMaxSpend", 1n))).toMatch(/^setMaxSpend goes through `safe.ts batch` \(scripts\/sagitta-max-spend.ts writes it\)/);
    // a known selector whose arguments do not decode is still named; an unknown one is refused all the same
    expect(opRefusal("BurnVault", v("setToken", HOUSE).slice(0, 10) as Hex)).toMatch(/^setToken goes through/);
    expect(opRefusal("BurnVault", "0xdeadbeef")).toMatch(/only timelock calls are setToken, setPriceSource, setBurner and setMaxSpend; op takes no BurnVault call$/);
    expect(opRefusal("BurnVault", encodeFunctionData({ abi: parseAbi(["function buyAndBurn()"]), functionName: "buyAndBurn" }))).toMatch(/op takes no BurnVault call$/);
    // the Registry's calls are op's (an unpause after a guardian pause, a pin)
    const unpause = encodeFunctionData({ abi: parseAbi(["function unpause(uint8 scope, bytes32 key)"]), functionName: "unpause", args: [2, zeroHash] });
    expect(opRefusal("Registry", unpause)).toBeNull();
    expect(opRefusal("Registry", v("setMaxSpend", 1n))).toBeNull();
    // on Elysium a setFeed is checked by the relayed feed identity, which only `safe.ts batch` applies; an unpause stays op's
    const setFeed = encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [zeroHash, { proxy: zeroAddress, feedClass: 1, listable: true, symbol: "0x54534c410000000000000000" }] });
    expect(opRefusal("Registry", setFeed)).toBeNull();
    expect(opRefusal("Registry", setFeed, { relayed: true })).toMatch(/^setFeed goes through `safe.ts batch` on Elysium .*; op takes no setFeed there$/);
    expect(opRefusal("Registry", setFeed.slice(0, 10) as Hex, { relayed: true })).toMatch(/^setFeed goes through/);
    expect(opRefusal("Registry", unpause, { relayed: true })).toBeNull();
    // on Elysium the BurnVault's calls name Elysium's shapes and writers: no switch-on there
    expect(opRefusal("BurnVault", v("setMaxSpend", 1n), { relayed: true })).toMatch(/^setMaxSpend goes through `safe.ts batch` \(scripts\/sagitta-max-spend.ts --chain <99901\|99801> writes it\)/);
    expect(opRefusal("BurnVault", v("setBurner", zeroAddress), { relayed: true })).toMatch(/sagitta-burn-stop.ts --chain <99901\|99801> writes it/);
    expect(opRefusal("BurnVault", v("setBurner", BURNER), { relayed: true })).toMatch(/^setBurner goes through `safe.ts batch` as part of a new burner batch \(setPriceSource, setBurner, setMaxSpend\).*; op takes no BurnVault call$/);
    expect(opRefusal("BurnVault", v("setToken", HOUSE), { relayed: true })).toMatch(/^setToken goes through `safe.ts batch`, and on Elysium never: the launch setup set the token; op takes no BurnVault call$/);
  });
});

describe("the switch-on file sagitta-switch-on.ts writes passes the same checks", () => {
  test("switchOnBatchJson round trip", async () => {
    const file = JSON.parse(switchOnBatchJson({ chainId: 4663, timelock: TL, burnVault: BV, delay: 259_200n, s: { token: HOUSE, priceSource: PRICE, burner: BURNER, maxSpend: 6_000_000_000_000_000n }, symbol: "GHOSTDEX", createdAt: NOW - 60_000 }));
    const calls = await checkBatch(file, O, reads());
    expect(calls.map((c) => c.kind)).toEqual(["switchOn"]);
  });
});

describe("the salt bump: the same content again, once the timelock has done it", () => {
  const fee = (x: bigint) => encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setProofFee", args: [x] });
  const FEE = fee(2n * 10n ** 14n); // a fee set before, then changed, now set back
  const feeDoc = (salt: Hex) => doc({ data: sched(FEE, salt) });
  const content = keccak256(encodeAbiParameters([{ type: "bytes[]" }], [[FEE]]));
  const tag = keccak256(toBytes(OP_TAGS.setProofFee));
  /** The timelock has done the fee's operation under these bumps. */
  const doneAt = (...bumps: number[]) => (op: OpRef) => (bumps.some((b) => same(op.salt, opSalt(OP_TAGS.setProofFee, op.payloads, b))) ? ("done" as const) : undefined);

  test("bump 0 is the salt without a bump, unchanged; a bump folds its number in", () => {
    const legacy = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [tag, content]));
    expect(opSalt(OP_TAGS.setProofFee, [FEE])).toBe(legacy);
    expect(opSalt(OP_TAGS.setProofFee, [FEE], 0)).toBe(legacy);
    expect(opSalt(OP_TAGS.setProofFee, [FEE], 1)).toBe(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }], [tag, content, 1n])));
    expect(new Set([0, 1, 2, 3].map((b) => opSalt(OP_TAGS.setProofFee, [FEE], b))).size).toBe(4);
    expect(() => opSalt(OP_TAGS.setProofFee, [FEE], -1)).toThrow(/whole number/);
    expect(() => opSalt(OP_TAGS.setProofFee, [FEE], 1.5)).toThrow(/whole number/);
  });

  test("a done bump-0 operation: the writer takes bump 1 and the check accepts it, and only it", async () => {
    const r = reads({ stateOf: doneAt(0) });
    const pick = await opSaltFor(OP_TAGS.setProofFee, { batch: false, target: REG, payloads: [FEE] }, r.opState);
    expect(pick).toMatchObject({ bump: 1, salt: opSalt(OP_TAGS.setProofFee, [FEE], 1), state: "unset" });
    const [c] = await checkBatch(feeDoc(pick.salt), O, r);
    expect(c).toMatchObject({ kind: "setProofFee", salt: pick.salt });
    // the bump-0 salt names the operation already done: refused, saying why
    await refused(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE])), r, /already done on the timelock: the same content again takes the next salt bump/);
    // nothing done: bump 0, as before
    expect((await opSaltFor(OP_TAGS.setProofFee, { batch: false, target: REG, payloads: [FEE] }, reads().opState)).bump).toBe(0);
    expect(await checkBatch(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE])), O, reads())).toHaveLength(1);
  });

  test("refused: a skipped bump, or a bump above 0 while bump 0 is not done", async () => {
    // bump 2 while bump 1 is not done: the writer would have taken bump 1
    await refused(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE], 2)), reads({ stateOf: doneAt(0) }), /is not setProofFee's salt 0x[0-9a-f]{64} \(bump 1: every smaller bump's operation is done on the timelock, operation 0x[0-9a-f]{64} is unset\)/);
    await refused(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE], 1)), reads(), /is not setProofFee's salt/);
    // bumps 0 and 1 done: bump 2 passes, bump 1 is the done operation
    expect(await checkBatch(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE], 2)), O, reads({ stateOf: doneAt(0, 1) }))).toHaveLength(1);
    await refused(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE], 1)), reads({ stateOf: doneAt(0, 1) }), /already done on the timelock/);
  });

  test("past the last bump the writer stops and the check refuses", async () => {
    const all = reads({ stateOf: doneAt(...Array.from({ length: OP_SALT_MAX_BUMP + 1 }, (_, b) => b)) });
    await expect(opSaltFor(OP_TAGS.setProofFee, { batch: false, target: REG, payloads: [FEE] }, all.opState)).rejects.toThrow(/every salt bump from 0 to 16/);
    await refused(feeDoc(opSalt(OP_TAGS.setProofFee, [FEE], OP_SALT_MAX_BUMP + 1)), all, /every bump from 0 to 16/);
  });

  test("the same holds for setQuote flipped back, and for executing a bumped operation once ready", async () => {
    const q = encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setQuote", args: [getAddress(QUOTE_TOKENS.USDG), true] });
    const qDone = (op: OpRef) => (same(op.salt, opSalt(OP_TAGS.setQuote, op.payloads, 0)) ? ("done" as const) : undefined);
    const pick = await opSaltFor(OP_TAGS.setQuote, { batch: false, target: REG, payloads: [q] }, reads({ stateOf: qDone }).opState);
    expect(pick.bump).toBe(1);
    expect(await checkBatch(doc({ data: sched(q, pick.salt) }), O, reads({ stateOf: qDone }))).toHaveLength(1);
    await refused(doc({ data: sched(q, opSalt(OP_TAGS.setQuote, [q])) }), reads({ stateOf: qDone }), /already done on the timelock/);
    // batch-execute: bump 0 done, bump 1 ready
    const ready = (op: OpRef) => qDone(op) ?? "ready";
    expect(await checkBatch(doc({ data: sched(q, pick.salt) }), { ...O, mode: "execute" }, reads({ stateOf: ready }))).toHaveLength(1);
  });

  test("the switch-on run again with the same calls: sagitta-switch-on.ts writes bump 1, which safe.ts accepts", async () => {
    const s = { token: HOUSE, priceSource: PRICE, burner: BURNER, maxSpend: 6_000_000_000_000_000n };
    const payloads = switchOnPayloads(s);
    const swDone = (op: OpRef) => (same(op.salt, opSalt(OP_TAGS.switchOn, op.payloads, 0)) ? ("done" as const) : undefined);
    const r = reads({ stateOf: swDone });
    const pick = await switchOnSalt(BV, payloads, r.opState);
    expect(pick).toMatchObject({ bump: 1, salt: opSalt(OP_TAGS.switchOn, payloads, 1) });
    const file = (bump: number) => JSON.parse(switchOnBatchJson({ chainId: 4663, timelock: TL, burnVault: BV, delay: 259_200n, s, symbol: "GHOSTDEX", createdAt: NOW - 60_000, bump }));
    expect((await checkBatch(file(pick.bump), O, r)).map((c) => c.kind)).toEqual(["switchOn"]);
    await refused(file(0), r, /already done on the timelock: the same content again takes the next salt bump/);
    await refused(file(2), r, /is not the switch-on's salt .* \(bump 1/);
  });
});

describe("the setup batch in words (safe.ts schedule)", () => {
  test("each of the deploy's calls, in order", () => {
    const enc = (sig: string, args: readonly unknown[]) => encodeFunctionData({ abi: parseAbi([sig]), args } as never) as Hex;
    const V1 = getAddress("0x00000000000000000000000000000000000000c1");
    const lines = describeSetup(
      [
        enc("function addVersion(address)", [V1]),
        enc("function setMinMint(uint256)", [10n ** 15n]),
        enc("function setRedeemParams((uint96,uint96,uint32))", [[5_000_000_000_000n, 300_000_000_000_000n, 50_000]]),
        enc("function setGuardian(address)", [TL]),
        enc("function addVersion(address)", [V4F]),
        enc("function setProofFee(uint256)", [160_000_000_000_000n]),
        enc("function setQuote(address,bool)", [getAddress(QUOTE_TOKENS.USDG), true]),
        enc("function setQuote(address,bool)", [getAddress(QUOTE_TOKENS.CBBTC), true]),
        enc("function blockCoin(address)", [getAddress(QUOTE_TOKENS.USDG)]),
        enc("function unpause(uint8,bytes32)", [0, zeroHash]),
      ],
      { factory: V1, v4Factory: V4F },
    );
    expect(lines).toEqual([
      `addVersion 1: the MarketFactory (V3 pools and Chainlink feeds) ${V1}`,
      "setMinMint 0.001 ETH",
      "setRedeemParams: minRedeem 5000000000000 wei, execBountyCap 300000000000000 wei, pushStipend 50000 gas",
      `setGuardian ${TL} (it may pause mints only)`,
      `addVersion 2: the V4MarketFactory (v4 listings on proven readings) ${V4F}`,
      "setProofFee 0.00016 ETH (160000000000000 wei; each v4 commit pays it to the prover of its reading)",
      `setQuote USDG ${getAddress(QUOTE_TOKENS.USDG)} listable`,
      `setQuote CBBTC ${getAddress(QUOTE_TOKENS.CBBTC)} listable`,
      `blockCoin USDG ${getAddress(QUOTE_TOKENS.USDG)}`,
      expect.stringMatching(/^an unknown call 0x/),
    ]);
  });
});

// ───────────── Elysium: relayed feeds, checked by feed identity (safe.ts batch --chain 99901|99801) ─────────────

describe("Elysium: the box's own listing, delisting and relisting batches pass; anything else is refused", async () => {
  const box = await import("../../services/box/src/listings/batch");
  const { entryOfSource, launchSpecOf, stockEntry } = await import("@sagitta/config/feed-identity");
  const { SOL_STOCK_TOKENS } = await import("@sagitta/config/solana");
  const SET = getAddress("0x0000000000000000000000000000000000005e75");
  const FEED = getAddress("0x00000000000000000000000000000000000f00d1");
  const FID = `${toHex("SAGITTA.FEED")}${FEED.slice(2).toLowerCase()}` as Hex;
  const tslax = stockEntry(SOL_STOCK_TOKENS.find((t) => t.symbol === "TSLAx")!);
  const ELY: Opts & { relayed: { signerSet: Address } } = { chainId: 99_901, timelock: TL, registry: REG, mode: "schedule", directory: null, nowMs: NOW, relayed: { signerSet: SET } };
  const ref = { feedId: FID, stem: tslax.stem, symbol: tslax.symbol, proxy: FEED };
  type BoxOp = ReturnType<typeof box.setFeedOp>;
  const file = (...ops: BoxOp[]) => JSON.parse(box.safeBatchJson(ops, { chainId: 99_901, timelock: TL, delay: 259_200n, createdAt: NOW - 3_600_000, name: "t", description: "t" })) as unknown;
  /** The feed as feed identity reads it: the SignerSet's own feed for TSLAx, and the Registry's entry for it. */
  const relayed = (o: { registry?: "none" | "listed" | "off"; owner?: Address; predicted?: Address; description?: string; feedOwner?: Address; stateOf?: (op: OpRef) => OpState | undefined } = {}): BatchReads => ({
    ...reads(o.stateOf ? { stateOf: o.stateOf } : {}),
    feedOwner: async () => o.feedOwner ?? SET,
    registryFeed: async () =>
      (o.registry ?? "none") === "none" ? { proxy: zeroAddress, listable: false, feedClass: 0, symbol: "0x" } : { proxy: FEED, listable: o.registry === "listed", feedClass: 1, symbol: box.stemBytes(tslax.stem) },
    relayedFeed: async () => ({ code: true, owner: o.owner ?? SET, source: tslax.source, decimals: 18, description: o.description ?? tslax.description, predicted: o.predicted ?? FEED }),
  });
  const ely = (d: unknown, r: BatchReads, o: Partial<typeof ELY> = {}) => checkBatch(d, { ...ELY, ...o }, r);

  test("the tags are the box's", () => {
    expect([DELIST_TAG, RELIST_TAG]).toEqual([box.DELIST_TAG, box.RELIST_TAG]);
    expect(launchSpecOf(entryOfSource(tslax.source)!).symbol).toBe("TSLA");
  });

  test("a listing: the box's setFeed of a new relayed feed under its FEED_SALT, in words", async () => {
    const calls = await ely(file(box.setFeedOp(REG, ref, 1)), relayed());
    expect(calls.map((c) => c.kind)).toEqual(["setFeed"]);
    expect(calls[0]!.line).toContain(`setFeed TSLA: TSLAx, "TSLAx / USD" (stock token ${tslax.account}), relayed feed ${FEED} of the SignerSet ${SET}, 18 decimals, class Equity24x5`);
    expect(calls[0]!.feedId).toBe(FID);
    // on the testnet's chain too, from its own file
    const t = JSON.parse(box.safeBatchJson([box.setFeedOp(REG, ref, 1)], { chainId: 99_801, timelock: TL, delay: 259_200n, createdAt: NOW - 3_600_000, name: "t", description: "t" }));
    expect(await ely(t, relayed(), { chainId: 99_801 })).toHaveLength(1);
  });

  test("the stock watch's delisting: listable false of a listed relayed feed, under its content salt", async () => {
    const calls = await ely(file(box.delistOp(REG, ref, 1)), relayed({ registry: "listed" }));
    expect(calls[0]).toMatchObject({ kind: "delist" });
    expect(calls[0]!.line).toContain(`delist TSLA: setFeed TSLAx ("TSLAx / USD", relayed feed ${FEED}) not listable`);
    expect(calls[0]!.feedId).toBeUndefined();
    // a second delisting of the same feed (delisted, relisted, delisted) takes the next bump, which the box picks
    const done = box.delistOp(REG, ref, 1, 0);
    const stateOf = (op: OpRef): OpState | undefined => (op.salt === done.salt ? "done" : undefined);
    const next = await box.firstOpenBump((b) => box.delistOp(REG, ref, 1, b), async (ids) => new Map(ids.map((id) => [id, id === done.id ? 1n : 0n])));
    expect(next.salt).toBe(box.delistOp(REG, ref, 1, 1).salt);
    expect(await ely(file(next), relayed({ registry: "listed", stateOf }))).toHaveLength(1);
    await expect(ely(file(done), relayed({ registry: "listed", stateOf }))).rejects.toThrow(/already done/);
  });

  test("a delisted token's relisting: listable again, its class and stem kept, under its content salt", async () => {
    const calls = await ely(file(box.relistOp(REG, ref, 1)), relayed({ registry: "off" }));
    expect(calls[0]).toMatchObject({ kind: "relist", feedId: FID });
    expect(calls[0]!.line).toContain("relist TSLA: TSLAx");
    // under the listing's FEED_SALT it is refused (that operation is done, or never ran for a launch feed)
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed({ registry: "off" }))).rejects.toThrow(/not the relisting's salt/);
  });

  test("each refusal on Elysium", async () => {
    // feed identity: another owner, another feed than the SignerSet's prediction, another description
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed({ owner: TL }))).rejects.toThrow(/not the deployment's signer set/);
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed({ predicted: PROXY }))).rejects.toThrow(/is not the signer set's feed for TSLAx/);
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed({ description: "TSLA / USD" }))).rejects.toThrow(/description\(\)/);
    // the class and stem the entry fixes
    await expect(ely(file(box.setFeedOp(REG, ref, 0)), relayed())).rejects.toThrow(/Equity24x5 \(1\) class/);
    await expect(ely(file(box.setFeedOp(REG, { ...ref, stem: "TSLAX" }, 1)), relayed())).rejects.toThrow(/stem TSLA, not TSLAX/);
    // the Registry's feed owner must be the record's SignerSet
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed({ feedOwner: TL }))).rejects.toThrow(/feed owner is .* not the record's SignerSet/);
    // a listing of a feed already listable; a delisting of one not listed; a relisting of a listed one
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed({ registry: "listed" }))).rejects.toThrow(/already listable/);
    await expect(ely(file(box.delistOp(REG, ref, 1)), relayed({ registry: "off" }))).rejects.toThrow(/not a listed feed/);
    await expect(ely(file(box.relistOp(REG, ref, 1)), relayed({ registry: "listed" }))).rejects.toThrow(/already listable/);
    // a delisting that changes the stem
    await expect(ely(file(box.delistOp(REG, { ...ref, stem: "TSLB" }, 1)), relayed({ registry: "listed" }))).rejects.toThrow(/keep the feed's class and stem/);
    // Robinhood Chain's shapes have no place on Elysium
    const onEly = (...txs: Hex[]) => ({ chainId: "99901", createdAt: NOW - 3_600_000, transactions: txs.map((data) => ({ to: TL, value: "0", data })) });
    await expect(ely(onEly(sched(blockCoin(), blockSalt(TOKEN))), relayed())).rejects.toThrow(/Registry.blockCoin on Elysium/);
    const pair = encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "scheduleBatch", args: [[REG, REG], [0n, 0n], [box.setFeedOp(REG, ref, 0).data, box.delistOp(REG, ref, 1).data], zeroHash, feedSalt(FID), 259_200n] });
    await expect(ely(onEly(pair), relayed())).rejects.toThrow(/a scheduleBatch on Elysium/);
    // a file for the other chain
    await expect(ely(file(box.setFeedOp(REG, ref, 1)), relayed(), { chainId: 99_801 })).rejects.toThrow(/chain 99901, not 99801/);
  });

  // a memecoin's pool feed (class 2), listed by Registry.listPoolFeed: the SignerSet's own feed for its pool source
  const POOL_FEED = getAddress("0x00000000000000000000000000000000000f00d2");
  const PID = `${toHex("SAGITTA.FEED")}${POOL_FEED.slice(2).toLowerCase()}` as Hex;
  const SOURCE = keccak256(toBytes("a pool source"));
  const pref = { feedId: PID, stem: "BONK", symbol: "BONK", proxy: POOL_FEED };
  const pooled = (o: { registry?: "none" | "listed" | "off"; held?: Hex; owner?: Address; predicted?: Address; decimals?: number; description?: string; cls?: number; source?: string | null } = {}): BatchReads => ({
    ...reads(),
    feedOwner: async () => SET,
    registryFeed: async () =>
      (o.registry ?? "listed") === "none" ? { proxy: zeroAddress, listable: false, feedClass: 0, symbol: "0x" } : { proxy: POOL_FEED, listable: o.registry !== "off", feedClass: o.cls ?? 2, symbol: box.stemBytes("BONK") },
    relayedFeed: async () => ({ code: true, owner: o.owner ?? SET, source: o.source === undefined ? SOURCE : o.source, decimals: o.decimals ?? 18, description: o.description ?? "BONK / SOL", predicted: o.predicted ?? POOL_FEED }),
    poolFeedOf: async () => o.held ?? PID,
  });
  /** A timelock setFeed of the pool feed under `salt` (the box builds no new class-2 listing, so it is written here). */
  const poolSetFeedOp = (listable: boolean, cls = 2, salt: Hex = feedSalt(PID)): BoxOp => {
    const data = encodeFunctionData({ abi: REGISTRY_CALLS, functionName: "setFeed", args: [PID, { proxy: POOL_FEED, feedClass: cls, listable, symbol: box.stemBytes("BONK") }] });
    return { kind: "setFeed", label: "pool setFeed", target: REG, data, salt, id: box.operationId(REG, data, salt) };
  };

  test("a memecoin pool feed's delisting, and its relisting in the Pool class, pass on the pool's identity", async () => {
    const del = await ely(file(box.delistOp(REG, pref, 2)), pooled({ registry: "listed" }));
    expect(del[0]).toMatchObject({ kind: "delist" });
    expect(del[0]!.line).toContain(`delist BONK: setFeed BONK, "BONK / SOL" (a memecoin's pool feed, source ${SOURCE}), relayed feed ${POOL_FEED}`);
    const rel = await ely(file(box.relistOp(REG, pref, 2)), pooled({ registry: "off" }));
    expect(rel[0]).toMatchObject({ kind: "relist", feedId: PID });
    expect(rel[0]!.line).toContain("listable again in the Pool class");
    // a Robinhood Chain pool's feed reads "STEM / ETH"
    expect(await ely(file(box.delistOp(REG, pref, 2)), pooled({ registry: "listed", description: "BONK / ETH" }))).toHaveLength(1);
  });

  test("each refusal of a memecoin pool feed's setFeed", async () => {
    // a new class-2 listing by the timelock: a pool feed lists through listPoolFeed
    await expect(ely(file(poolSetFeedOp(true)), pooled({ registry: "none" }))).rejects.toThrow(/lists through Registry.listPoolFeed, never a timelock setFeed/);
    // the pool's identity: another pool's feed, another owner, not the SignerSet's own feed, other decimals, another form
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ held: ID }))).rejects.toThrow(/is not that pool's listed feed/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ held: zeroHash }))).rejects.toThrow(/is not that pool's listed feed/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ owner: TL }))).rejects.toThrow(/not the deployment's signer set/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ predicted: PROXY }))).rejects.toThrow(/not the SignerSet's feed for its own source/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ decimals: 8 }))).rejects.toThrow(/not a pool feed's 18/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ description: "BONK / USDC" }))).rejects.toThrow(/not "STEM \/ SOL" or "STEM \/ ETH"/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ description: "WIF / SOL" }))).rejects.toThrow(/names the stem WIF/);
    // its source must read, as a 32-byte word
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ source: null }))).rejects.toThrow(/source\(\) did not read/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ source: "0x1234" }))).rejects.toThrow(/not a 32-byte word/);
    // the entry's class and stem are kept: a relisting may not move it to another class, nor a delisting of another class
    await expect(ely(file(box.relistOp(REG, pref, 0)), pooled({ registry: "off" }))).rejects.toThrow(/feed identity|neither a token|keep the feed's class/);
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ registry: "listed", cls: 0 }))).rejects.toThrow(/keep the feed's class and stem/);
    // a delisting of a feed not listed, a relisting of a listed one
    await expect(ely(file(box.delistOp(REG, pref, 2)), pooled({ registry: "off" }))).rejects.toThrow(/not a listed feed/);
    await expect(ely(file(box.relistOp(REG, pref, 2)), pooled({ registry: "listed" }))).rejects.toThrow(/already listable/);
    // a relisting under the listing's FEED_SALT
    await expect(ely(file(poolSetFeedOp(true)), pooled({ registry: "off" }))).rejects.toThrow(/not the relisting's salt/);
  });
});

// ───────────── Elysium: the BurnVault's shapes on the house pool, a Montra launch (E7 fix round) ─────────────

describe("Elysium: setMaxSpend, the burn stop and a new burner on the house token's Montra pool", () => {
  const SET = getAddress("0x0000000000000000000000000000000000005e75");
  const ELY: Opts = { chainId: 99_901, timelock: TL, registry: REG, mode: "schedule", directory: null, nowMs: NOW, relayed: { signerSet: SET }, burnVault: BV, stateRoots: ROOTS };
  const KEY = montraPoolKey(HOUSE);
  const NEW_PRICE = getAddress("0x00000000000000000000000000000000000000c7");
  const NEW_BURNER = getAddress("0x00000000000000000000000000000000000000c8");
  const vcall = (fn: "setToken" | "setPriceSource" | "setBurner" | "setMaxSpend", arg: unknown) => encodeFunctionData({ abi: BURN_VAULT_CALLS, functionName: fn, args: [arg] } as never) as Hex;
  const onEly = (data: Hex, chainId = "99901") => ({ chainId, createdAt: NOW - 3_600_000, transactions: [{ to: TL, value: "0", data }] });
  const one = (data: Hex, tag: string, salt?: Hex) => onEly(sched(data, salt ?? opSalt(tag, [data]), { target: BV }));
  const batch = (ps: Hex[], salt?: Hex) =>
    onEly(encodeFunctionData({ abi: SCHEDULE_ABI, functionName: "scheduleBatch", args: [ps.map(() => BV), ps.map(() => 0n), ps, zeroHash, salt ?? opSalt(OP_TAGS.switchOn, ps), 259_200n] }));
  /** A new pool's opening state: 42.27 HYPE of seed depth at its opening price, at the seed's top before the first buy. */
  const OPEN_DEPTH = 42_271_571_026_374_657_220n;
  type Ely = {
    known?: PoolKey | null;
    quote?: Address | null;
    depth?: { depthWei: bigint; inRange: boolean; atTop: boolean } | null;
    skim?: bigint | null;
    vault?: Partial<{ token: Address; priceSource: Address; burner: Address; maxSpend: bigint }>;
    build?: string | null;
    priceOk?: boolean | null;
    burnerOk?: boolean | null;
    simulated?: { target: Address; data: Hex; overrides: readonly StorageOverride[] }[];
  };
  const ely = (o: Ely = {}): BatchReads => ({
    ...reads({ build: o.build ?? null, ...(o.priceOk !== undefined ? { priceOk: o.priceOk } : {}), ...(o.burnerOk !== undefined ? { burnerOk: o.burnerOk } : {}), ...(o.simulated ? { simulated: o.simulated } : {}) }),
    feedOwner: async () => SET,
    burnVault: async () => ({ token: HOUSE, priceSource: PRICE, burner: BURNER, maxSpend: 5n * 10n ** 16n, ceiling: 10n ** 19n, gridFee: 240_000_000_000_000n, ...o.vault }),
    montraPool: async () => ({ known: o.known === undefined ? KEY : o.known, quote: o.quote === undefined ? zeroAddress : o.quote }),
    montraDepth: async () => (o.depth === undefined ? { depthWei: OPEN_DEPTH, inRange: false, atTop: true } : o.depth),
    burnerSkim: async () => (o.skim === undefined ? 300n : o.skim),
    canonicalV4: async () => ({ error: "no V4MarketFactory on Elysium" }),
  });
  const check = (d: unknown, r: BatchReads, o: Partial<Opts> = {}) => checkBatch(d, { ...ELY, ...o }, r);
  /** 0.15% of 42.27 HYPE, to the micro-HYPE. */
  const RULE = 63_407_000_000_000_000n;

  test("setMaxSpend: the Montra seed's bound, at the top of the seed before the first buy, in HYPE", async () => {
    const m = 6n * 10n ** 16n;
    const calls = await check(one(vcall("setMaxSpend", m), OP_TAGS.setMaxSpend), ely());
    expect(calls[0]).toMatchObject({ kind: "setMaxSpend", batch: false, target: BV });
    const line = calls[0]!.line;
    expect(line).toContain("setMaxSpend GHOSTDEX: 0.05 HYPE to 0.06 HYPE (60000000000000000 wei; the rule allows 0.063407 HYPE: 0.15% of the HYPE depth 42.271571 HYPE of its Montra pool's locked seed");
    expect(line).toContain("the price at the seed's top, before the first buy, which crosses into it at once");
    expect(line).toContain("the suggestion is 0.050725 HYPE, 0.12% for margin under the 15 bp cap");
    expect(line).not.toMatch(/ETH|Pons|locker/);
    // inside the seed, on the testnet's chain too
    const inside = await check(onEly(sched(vcall("setMaxSpend", m), opSalt(OP_TAGS.setMaxSpend, [vcall("setMaxSpend", m)]), { target: BV }), "99801"), ely({ depth: { depthWei: OPEN_DEPTH, inRange: true, atTop: false } }), { chainId: 99_801 });
    expect(inside[0]!.line).toContain("the price inside the seed");
  });

  test("setMaxSpend: each refusal", async () => {
    const set = (m: bigint, salt?: Hex) => one(vcall("setMaxSpend", m), OP_TAGS.setMaxSpend, salt);
    await expect(check(set(RULE + 1n), ely())).rejects.toThrow(/above the rule's 0.063407 HYPE \(0.15% of the Montra seed's depth 42.271571 HYPE .*\): run sagitta-max-spend.ts --chain 99901/);
    await expect(check(set(0n), ely())).rejects.toThrow(/leaves nothing to burn \(to stop burns: setBurner\(0\)/);
    await expect(check(set(5n * 10n ** 16n), ely())).rejects.toThrow(/already 0.05 HYPE: nothing to change/);
    await expect(check(set(2n * 10n ** 19n), ely())).rejects.toThrow(/above the BurnVault's ceiling/);
    await expect(check(set(10n ** 16n), ely({ vault: { burner: zeroAddress } }))).rejects.toThrow(/no burn set up/);
    // outside the seed nothing fits
    await expect(check(set(10n ** 16n), ely({ depth: { depthWei: 0n, inRange: false, atTop: false } }))).rejects.toThrow(/above the rule's 0 HYPE .*outside the seed, where no burn fits the 15 bp cap/);
    await expect(check(set(10n ** 16n), ely({ depth: null }))).rejects.toThrow(/Montra seed could not be read/);
    // the house pool: a token Montra's hook does not know, or does not quote in native HYPE
    await expect(check(set(10n ** 16n), ely({ known: { ...KEY, tickSpacing: 60 } }))).rejects.toThrow(/knows no pool .* not a Montra launch against native HYPE/);
    await expect(check(set(10n ** 16n), ely({ known: null }))).rejects.toThrow(/knows no pool/);
    await expect(check(set(10n ** 16n), ely({ quote: getAddress(QUOTE_TOKENS.USDG) }))).rejects.toThrow(/not quoted in native HYPE/);
    await expect(check(set(10n ** 16n), ely({ quote: null }))).rejects.toThrow(/not quoted in native HYPE \(quoteOf unread\)/);
    await expect(check(set(10n ** 16n), { ...ely(), oracleOf: async () => zeroAddress })).rejects.toThrow(/no pool oracle for the house pool/);
    // no V4StateRoots in the record, or the wrong salt
    await expect(check(set(10n ** 16n), ely(), { stateRoots: undefined })).rejects.toThrow(/names no V4StateRoots or BurnVault/);
    await expect(check(set(10n ** 16n, padHex("0x07", { size: 32 })), ely())).rejects.toThrow(/not setMaxSpend's salt/);
  });

  test("the burn stop on Elysium, in HYPE, naming the new burner batch that re-arms it", async () => {
    const stop = vcall("setBurner", zeroAddress);
    const calls = await check(one(stop, OP_TAGS.burnStop), ely());
    expect(calls[0]!.kind).toBe("burnStop");
    expect(calls[0]!.line).toContain("the vault keeps its HYPE");
    expect(calls[0]!.line).toContain("maxSpend 0.05 HYPE; a new burner batch (setPriceSource, setBurner, setMaxSpend) names a burner again");
  });

  test("a new burner: setPriceSource, setBurner, setMaxSpend, the modules rebuilt byte for byte, the skim under the floor", async () => {
    const ps = [vcall("setPriceSource", NEW_PRICE), vcall("setBurner", NEW_BURNER), vcall("setMaxSpend", 5n * 10n ** 16n)];
    const simulated: { target: Address; data: Hex; overrides: readonly StorageOverride[] }[] = [];
    const calls = await check(batch(ps), ely({ simulated }));
    expect(calls[0]).toMatchObject({ kind: "switchOn", batch: true, target: BV });
    const line = calls[0]!.line;
    expect(line).toContain(`a new burner for GHOSTDEX (${HOUSE}, its Montra pool ${poolId(KEY)}; the burner it replaces: ${BURNER})`);
    expect(line).toContain(`setPriceSource ${NEW_PRICE} = V4BurnPrice(oracle ${ORACLE}) byte for byte`);
    expect(line).toContain(`setBurner ${NEW_BURNER} = V4Burner(this BurnVault, Montra's PoolManager, that price source) byte for byte, its skim 300 bps`);
    expect(line).toContain("setMaxSpend 0.05 HYPE (50000000000000000 wei; the rule allows 0.063407 HYPE");
    // no call writes what a later one reads: no storage written before any
    expect(simulated.map((x) => x.overrides)).toEqual([[], [], []]);
  });

  test("a new burner: each refusal", async () => {
    const ps = (o: { price?: Address; burner?: Address; max?: bigint } = {}) => [vcall("setPriceSource", o.price ?? NEW_PRICE), vcall("setBurner", o.burner ?? NEW_BURNER), vcall("setMaxSpend", o.max ?? 5n * 10n ** 16n)];
    // a setToken has no place on Elysium (the launch setup set it), nor any other order
    await expect(check(batch([vcall("setToken", HOUSE), ...ps()]), ely())).rejects.toThrow(/on Elysium the launch setup set the vault's token, so a new burner is setPriceSource, setBurner and setMaxSpend/);
    await expect(check(batch([ps()[1]!, ps()[0]!, ps()[2]!]), ely())).rejects.toThrow(/in that order/);
    await expect(check(batch(ps({ burner: zeroAddress })), ely())).rejects.toThrow(/burn stop is its own operation/);
    await expect(check(batch(ps()), ely({ build: "contracts/out does not match the deployed code: x" }))).rejects.toThrow(/contracts\/out does not match the deployed code/);
    await expect(check(batch(ps()), ely({ priceOk: false }))).rejects.toThrow(/is not V4BurnPrice\(.*\) byte for byte/);
    await expect(check(batch(ps()), ely({ burnerOk: false }))).rejects.toThrow(/is not V4Burner\(BurnVault .*, Montra's PoolManager, .*\) byte for byte \(it reads the pool's buy fee as it is built/);
    await expect(check(batch(ps()), ely({ burnerOk: null }))).rejects.toThrow(/could not be checked/);
    await expect(check(batch(ps()), ely({ skim: 1_200n }))).rejects.toThrow(/skim 1200 bps plus its 300 bps allowance reach the vault's 1500 bps floor discount/);
    await expect(check(batch(ps()), ely({ skim: null }))).rejects.toThrow(/skimBps\(\) could not be read/);
    await expect(check(batch(ps({ max: RULE + 1n })), ely())).rejects.toThrow(/above the rule's 0.063407 HYPE/);
    await expect(check(batch(ps()), ely({ vault: { token: zeroAddress } }))).rejects.toThrow(/no token: on Elysium the deploy's launch setup sets it/);
    await expect(check(batch(ps(), padHex("0x07", { size: 32 })), ely())).rejects.toThrow(/not the new burner batch's salt/);
    // a single setBurner of a module is refused: modules change only through the batch
    await expect(check(one(vcall("setBurner", NEW_BURNER), OP_TAGS.switchOn), ely())).rejects.toThrow(/on Elysium the BurnVault's modules change only through the new burner batch/);
  });
});
