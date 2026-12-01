#!/usr/bin/env bun
// Robinhood Chain's record writer, kept for the dormant chain-4663 record: on the Elysium line, Deploy.s.sol writes
// Elysium's core.json (docs/decisions.md, "Deploy record"), which a writer of its own turns into 99901.json and
// 99801.json; this script reads main's chain-4663 core.json and refuses any other chain.
//
// Writes the mainnet deployment record, src/deployments/4663.json, from the launch deploy's own outputs. Run it once
// Deploy.s.sol's run() has deployed and bootstrapped (the launch setup applied and the Registry sealed in one
// transaction) and recordBootstrap() has written that transaction into core.json (docs/runbooks/mainnet.md, "The
// mainnet record"):
//
//   bun scripts/mainnet-record.ts --core ../../contracts/deployments/4663/core.json \
//       --broadcast ../../contracts/broadcast/Deploy.s.sol/4663/run-latest.json [--check] [--write]
//
// --core       script/Deploy.s.sol's core.json (the five contracts, the side-token implementation, version 2's
//              V4StateRoots, V4MarketFactory and their implementations, the proof fee, deployer, Safe, guardian, and
//              the bootstrap's transaction and block)
// --broadcast  forge's broadcast record of that run: the first receipt's block is the record's startBlock, where the
//              indexer and the keeper's market scan begin (no Sagitta event can come before it). --start-block <n>
//              gives it directly instead.
// --check      reads the chain (RH_RPC_URL if set, never printed, else the official endpoint): code at every core and
//              version-2 address, the Registry's and BurnVault's timelock, both factories' registry, the V4MarketFactory's
//              roots and version (2 on the Registry), the roots' PoolManager, the Registry's proof fee and quote
//              allowlist, the Registry sealed, the bootstrap's receipt (status 1, to the Registry, from the deployer,
//              in core.json's block, and its Registry events exactly the launch setup: both versions, the tunables,
//              the guardian, the proof fee, each quote, blocked coin and feed once, Sealed(true), nothing else), chain
//              id 4663, and the start block's existence. Read-only.
// --write      writes the record (otherwise it prints it and writes nothing). Nothing is written if any check fails.
//
// Everything else in the record comes from src/rh.ts: WETH, Uniswap V3, the quote tokens (QUOTE_TOKENS), the
// Chainlink feed owner and requester gate,
// the deploy's launch set (launchFeedsAt(core.json's launchTime), each feed its own source), PONS as the hero coin, and
// every feed-priced stock token
// (blocked by the bootstrap).

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { getAddress, keccak256, toHex, type Hex } from "viem";
import { parseDeployment } from "../src/deployments/types";
import { CHAINLINK, CHAINLINK_FEEDS, FEED_PRICED_TOKENS, launchFeedsAt, MAINNET, PONS, QUOTE_TOKENS, STOCK_TOKENS, STOCKS, TOKENS, UNISWAP, type Address } from "../src/rh";

/** keccak256 of the canonical UniswapV3Pool creation code; mainnet's PONS/WETH 1% pool address checks it. */
export const V3_POOL_INIT_CODE_HASH = "0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54";

/** The fields script/Deploy.s.sol writes to core.json that the record takes. */
export type CoreJson = {
  chainId: string | number;
  deployer: string;
  safe: string;
  guardian: string;
  timelock: string;
  burnVault: string;
  registry: string;
  marketImpl: string;
  factory: string;
  sideImpl: string;
  /** run()'s block time: it decides each stock's 24/5 or 24/7 feed (rh.ts launchFeedsAt). */
  launchTime: number;
  /** Version 2 (C3): V4StateRoots, its pool-oracle implementation, the V4MarketFactory and its side-token
   * implementation, the PoolManager, and the proof fee the setup sets. */
  stateRoots: string;
  oracleImpl: string;
  v4Factory: string;
  v4SideImpl: string;
  poolManager: string;
  proofFee: number | string;
  /** The bootstrap: the one transaction that applied the launch setup and sealed the Registry (recordBootstrap()). */
  bootstrapTx: string;
  bootstrapBlock: number;
};

const ADDR = /^0x[0-9a-fA-F]{40}$/;

function addr(o: Record<string, unknown>, k: string): Address {
  const v = o[k];
  if (typeof v !== "string" || !ADDR.test(v) || /^0x0{40}$/.test(v)) throw new Error(`core.json: ${k} is not a nonzero address`);
  return getAddress(v);
}

/** The record for a core.json and a start block: plain JSON, checked by parseDeployment before it is returned. */
export function buildMainnetRecord(core: Record<string, unknown>, startBlock: number, timelockDelay = 72 * 3600): Record<string, unknown> {
  if (String(core.chainId) !== String(MAINNET.id)) throw new Error(`core.json: chainId is ${String(core.chainId)}, not ${MAINNET.id}`);
  if (!Number.isSafeInteger(startBlock) || startBlock <= 0) throw new Error("the start block must be a positive integer");
  // the launch set is the one run() scheduled: never decided again here
  const launchTime = Number(core.launchTime);
  if (core.launchTime === undefined || !Number.isSafeInteger(launchTime) || launchTime <= 0) throw new Error("core.json: no launchTime (run()'s block time, which decides the launch set)");
  // version 2 is part of every mainnet deploy: a core.json without it came from a deploy before it
  if (core.v4Factory === undefined) throw new Error("core.json: no v4Factory (written by a deploy without version 2)");
  if (getAddress(addr(core, "poolManager")) !== getAddress(UNISWAP.v4.poolManager)) throw new Error(`core.json: poolManager is not ${UNISWAP.v4.poolManager}`);
  const proofFee = String(core.proofFee);
  if (!/^[1-9][0-9]{0,29}$/.test(proofFee)) throw new Error("core.json: proofFee is not a positive wei amount");
  // the launch setup is the deploy's bootstrap: its transaction is recorded before the record is written
  if (typeof core.bootstrapTx !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(core.bootstrapTx)) throw new Error("core.json: no bootstrap transaction (run Deploy.s.sol's recordBootstrap() after run())");
  const bootstrapBlock = Number(core.bootstrapBlock);
  if (!Number.isSafeInteger(bootstrapBlock) || bootstrapBlock < startBlock) throw new Error("core.json: the bootstrap block is not a block at or after the start block");
  const byKey = new Map(CHAINLINK_FEEDS.map((f) => [f.key, f]));
  const stockBySymbol = new Map(STOCK_TOKENS.map((t) => [t.address.toLowerCase(), t]));
  const record = {
    chainId: MAINNET.id,
    status: "deployed",
    startBlock,
    deployer: addr(core, "deployer"),
    weth: TOKENS.weth,
    core: {
      timelock: addr(core, "timelock"),
      burnVault: addr(core, "burnVault"),
      registry: addr(core, "registry"),
      marketImpl: addr(core, "marketImpl"),
      factory: addr(core, "factory"),
      sideImpl: addr(core, "sideImpl"),
    },
    v4: {
      stateRoots: addr(core, "stateRoots"),
      oracleImpl: addr(core, "oracleImpl"),
      factory: addr(core, "v4Factory"),
      sideImpl: addr(core, "v4SideImpl"),
      poolManager: addr(core, "poolManager"),
      proofFee,
    },
    quotes: Object.entries(QUOTE_TOKENS).map(([symbol, address]) => ({ symbol, address })),
    governance: { safe: addr(core, "safe"), guardian: addr(core, "guardian"), timelockDelay },
    uniswapV3: {
      factory: UNISWAP.v3.factory,
      nonfungiblePositionManager: UNISWAP.v3.nonfungiblePositionManager,
      swapRouter02: UNISWAP.v3.swapRouter02,
      quoterV2: UNISWAP.v3.quoterV2,
      positionDescriptor: UNISWAP.v3.positionDescriptor,
      poolInitCodeHash: V3_POOL_INIT_CODE_HASH,
    },
    feedOwner: CHAINLINK.proxyOwner,
    requesterGate: CHAINLINK.requesterAccessController,
    coins: [{ symbol: "PONS", name: "Pons", address: PONS.token, pool: PONS.tokenPool, fee: PONS.v1.poolFee, designated: true }],
    // the deploy's own launch set: core.json's launchTime decides each stock's 24/5 or 24/7 feed (rh.ts launchFeedsAt)
    feeds: launchFeedsAt(launchTime).map((f) => ({
      symbol: f.symbol,
      description: byKey.get(f.key)!.description,
      feedId: `${toHex("SAGITTA.FEED")}${f.proxy.slice(2).toLowerCase()}` as Hex,
      proxy: f.proxy,
      aggregator: f.aggregator,
      decimals: f.decimals,
      feedClass: f.feedClass,
      source: f.proxy,
    })),
    stocks: {
      factory: STOCKS.factory,
      tokens: Object.values(FEED_PRICED_TOKENS)
        .map((a) => stockBySymbol.get(a.toLowerCase()))
        .filter((t): t is NonNullable<typeof t> => t !== undefined)
        .map((t) => ({ symbol: t.symbol, address: t.address, uid: t.uid, blocked: true })),
    },
  };
  // the same loader every consumer uses: a record it would refuse is never written
  parseDeployment(record, MAINNET.id);
  return record;
}

/** The first receipt's block in a forge broadcast record (run-latest.json). */
export function firstBlock(broadcast: unknown): number {
  const receipts = (broadcast as { receipts?: { blockNumber?: string | number }[] })?.receipts;
  if (!Array.isArray(receipts) || receipts.length === 0) throw new Error("broadcast: no receipts");
  const blocks = receipts.map((r) => Number(typeof r.blockNumber === "string" ? BigInt(r.blockNumber) : r.blockNumber));
  if (blocks.some((b) => !Number.isSafeInteger(b) || b <= 0)) throw new Error("broadcast: a receipt has no block number");
  return Math.min(...blocks);
}

/** The record as the committed file holds it: one key per line at the top, nested values on one line each. */
export function formatRecord(record: Record<string, unknown>): string {
  const lines = Object.entries(record).map(([k, v]) => {
    if (Array.isArray(v)) return `  ${JSON.stringify(k)}: [\n${v.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]`;
    if (k === "stocks" && v && typeof v === "object") {
      const st = v as { factory: string; tokens: unknown[] };
      return `  "stocks": {"factory": ${JSON.stringify(st.factory)}, "tokens": [\n${st.tokens.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]}`;
    }
    return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

/** Sealed(bool), the Registry's event when the bootstrap ends its bootstrapper's power. */
export const SEALED_TOPIC = keccak256(toHex("Sealed(bool)"));

/** The Registry events a launch bootstrap emits (IRegistry), by topic. */
export const BOOTSTRAP_TOPICS = {
  VersionAdded: keccak256(toHex("VersionAdded(uint16,address,address,address)")),
  MinMintSet: keccak256(toHex("MinMintSet(uint256)")),
  RedeemParamsSet: keccak256(toHex("RedeemParamsSet((uint96,uint96,uint32))")),
  GuardianSet: keccak256(toHex("GuardianSet(address)")),
  ProofFeeSet: keccak256(toHex("ProofFeeSet(uint256)")),
  QuoteSet: keccak256(toHex("QuoteSet(address,bool)")),
  CoinBlocked: keccak256(toHex("CoinBlocked(address)")),
  FeedSet: keccak256(toHex("FeedSet(bytes32,address,uint8,bool,bytes12)")),
  Sealed: SEALED_TOPIC,
} as const;

/** IMarket.FeedClass. */
const FEED_CLASS_ID: Record<string, number> = { Crypto: 0, Equity24x5: 1 };

/** What the launch bootstrap's receipt must hold, exactly: from the record (its contracts, guardian, proof fee, quotes and
 * launch set) and rh.ts's FEED_PRICED_TOKENS (main's LaunchConfig.blockedCoins(), launch-sol.test.ts there). */
export type BootstrapExpectation = {
  readonly registry: string;
  readonly factories: readonly string[];
  readonly guardian: string;
  readonly proofFee: bigint;
  readonly quotes: readonly string[];
  readonly blocked: readonly string[];
  readonly feeds: readonly { readonly feedId: string; readonly proxy: string; readonly feedClass: string; readonly symbol: string }[];
};

export function expectedBootstrap(record: Record<string, unknown>): BootstrapExpectation {
  const core = record.core as Record<string, string>;
  const v4 = record.v4 as Record<string, string>;
  const gov = record.governance as Record<string, string>;
  return {
    registry: core.registry!,
    factories: [core.factory!, v4.factory!],
    guardian: gov.guardian!,
    proofFee: BigInt(v4.proofFee!),
    quotes: (record.quotes as { address: string }[]).map((q) => q.address),
    blocked: Object.values(FEED_PRICED_TOKENS),
    feeds: (record.feeds as { feedId: string; proxy: string; feedClass: string; symbol: string }[]).map((f) => ({ feedId: f.feedId, proxy: f.proxy, feedClass: f.feedClass, symbol: f.symbol })),
  };
}

/**
 * Everything in the bootstrap receipt's Registry logs that is not exactly the launch setup: the two versions (1 the
 * MarketFactory, 2 the V4MarketFactory), one MinMintSet and one RedeemParamsSet, the guardian, the proof fee, each quote
 * listable, each blocked coin, each feed (its id, proxy, class, stem, listable) and one Sealed(true), each exactly once,
 * and no other Registry event. The state reads above find each expected entry; this also refuses an extra one.
 */
export function bootstrapLogProblems(logs: readonly { address: string; topics: readonly string[]; data: string }[], e: BootstrapExpectation): string[] {
  const problems: string[] = [];
  const lc = (x: string) => x.toLowerCase();
  const addr = (topic: string | undefined) => (topic ? `0x${topic.slice(26)}`.toLowerCase() : "");
  const words = (data: string) => (data.startsWith("0x") ? data.slice(2) : data).match(/.{64}/g) ?? [];
  const seen = { versions: [] as string[], quotes: [] as string[], coins: [] as string[], feeds: [] as string[] };
  const counts: Record<string, number> = {};
  const topicName = new Map(Object.entries(BOOTSTRAP_TOPICS).map(([k, v]) => [lc(v), k]));
  for (const l of logs) {
    if (lc(l.address) !== lc(e.registry)) continue;
    const name = topicName.get(lc(l.topics[0] ?? ""));
    if (!name) {
      problems.push(`the bootstrap emitted a Registry event outside the launch setup (topic ${l.topics[0] ?? "none"})`);
      continue;
    }
    counts[name] = (counts[name] ?? 0) + 1;
    const w = words(l.data);
    if (name === "VersionAdded") seen.versions.push(`${BigInt(l.topics[1] ?? "0x0")}:${addr(l.topics[2])}`);
    else if (name === "GuardianSet" && addr(l.topics[1]) !== lc(e.guardian)) problems.push(`the bootstrap set the guardian ${addr(l.topics[1])}, not ${e.guardian}`);
    else if (name === "ProofFeeSet" && BigInt(`0x${w[0] ?? "0"}`) !== e.proofFee) problems.push(`the bootstrap set the proof fee ${BigInt(`0x${w[0] ?? "0"}`)}, not ${e.proofFee}`);
    else if (name === "QuoteSet") seen.quotes.push(`${addr(l.topics[1])}:${BigInt(`0x${w[0] ?? "0"}`)}`);
    else if (name === "CoinBlocked") seen.coins.push(addr(l.topics[1]));
    else if (name === "FeedSet") seen.feeds.push(`${lc(l.topics[1] ?? "")}:${addr(l.topics[2])}:${BigInt(`0x${w[0] ?? "0"}`)}:${BigInt(`0x${w[1] ?? "0"}`)}:${lc(w[2] ?? "")}`);
    else if (name === "Sealed" && BigInt(`0x${w[0] ?? "0"}`) !== 1n) problems.push("the bootstrap sealed with Sealed(false)");
  }
  for (const n of ["MinMintSet", "RedeemParamsSet", "GuardianSet", "ProofFeeSet", "Sealed"]) {
    if ((counts[n] ?? 0) !== 1) problems.push(`the bootstrap emitted ${counts[n] ?? 0} ${n}, not 1`);
  }
  const compare = (what: string, got: string[], want: string[]) => {
    const g = [...got].sort();
    const w = [...want].sort();
    const missing = w.filter((x, i) => w.indexOf(x) === i && g.filter((y) => y === x).length < w.filter((y) => y === x).length);
    const extra = g.filter((x, i) => g.indexOf(x) === i && g.filter((y) => y === x).length > w.filter((y) => y === x).length);
    if (missing.length) problems.push(`the bootstrap lacks ${missing.length} expected ${what}: ${missing.join(", ")}`);
    if (extra.length) problems.push(`the bootstrap holds ${extra.length} ${what} beyond the launch setup: ${extra.join(", ")}`);
  };
  compare("version(s)", seen.versions, e.factories.map((f, i) => `${i + 1}:${lc(f)}`));
  compare("quote(s)", seen.quotes, e.quotes.map((q) => `${lc(q)}:1`));
  compare("blocked coin(s)", seen.coins, e.blocked.map(lc));
  compare(
    "feed(s)",
    seen.feeds,
    e.feeds.map((f) => `${lc(f.feedId)}:${lc(f.proxy)}:${FEED_CLASS_ID[f.feedClass] ?? -1}:1:${toHex(f.symbol).slice(2).padEnd(64, "0")}`),
  );
  return problems;
}

async function check(record: Record<string, unknown>, boot: { tx: Hex; block: number }): Promise<string[]> {
  const { endpoint, rpc } = await import("./lib");
  const e = endpoint();
  const problems: string[] = [];
  const chain = await rpc<Hex>(e, "eth_chainId", []);
  if (Number(BigInt(chain)) !== MAINNET.id) problems.push(`the endpoint is chain ${Number(BigInt(chain))}, not ${MAINNET.id}`);
  const core = record.core as Record<string, Address>;
  const v4 = record.v4 as Record<string, string>;
  const v4Addresses = Object.fromEntries(Object.entries(v4).filter(([k]) => k !== "proofFee")) as Record<string, Address>;
  for (const [where, group] of [["core", core], ["v4", v4Addresses]] as const) {
    for (const [k, a] of Object.entries(group)) {
      const code = await rpc<Hex>(e, "eth_getCode", [a, "latest"]);
      if (code === "0x") problems.push(`${where}.${k} ${a}: no code`);
    }
  }
  const call = async (to: Address, selector: Hex) => `0x${(await rpc<Hex>(e, "eth_call", [{ to, data: selector }, "latest"])).slice(26)}`.toLowerCase();
  const timelock = core.timelock!.toLowerCase();
  // timelock() 0xd33219b4; registry() 0x7b103999
  if ((await call(core.registry!, "0xd33219b4")) !== timelock) problems.push("Registry.timelock() is not core.timelock");
  if ((await call(core.burnVault!, "0xd33219b4")) !== timelock) problems.push("BurnVault.timelock() is not core.timelock");
  if ((await call(core.factory!, "0x7b103999")) !== core.registry!.toLowerCase()) problems.push("MarketFactory.registry() is not core.registry");
  // version 2: V4MarketFactory.registry() 0x7b103999, roots() 0x393fe1cd, version() 0x54fd4d50; V4StateRoots.poolManager()
  // 0xdc4c90d3; Registry.versionOfFactory(address) 0x7c8b0cf8, proofFee() 0xcd1e330a, quoteListable(address) 0x46b0266a
  const word = async (to: Address, data: Hex) => BigInt(await rpc<Hex>(e, "eth_call", [{ to, data }, "latest"]));
  const arg = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
  if ((await call(v4Addresses.factory!, "0x7b103999")) !== core.registry!.toLowerCase()) problems.push("V4MarketFactory.registry() is not core.registry");
  if ((await call(v4Addresses.factory!, "0x393fe1cd")) !== v4Addresses.stateRoots!.toLowerCase()) problems.push("V4MarketFactory.roots() is not v4.stateRoots");
  if ((await word(v4Addresses.factory!, "0x54fd4d50")) !== 2n) problems.push("V4MarketFactory.version() is not 2");
  if ((await call(v4Addresses.stateRoots!, "0xdc4c90d3")) !== v4Addresses.poolManager!.toLowerCase()) problems.push("V4StateRoots.poolManager() is not v4.poolManager");
  if ((await word(core.registry!, `0x7c8b0cf8${arg(v4Addresses.factory!)}`)) !== 2n) problems.push("the Registry does not hold the V4MarketFactory as version 2 (has the bootstrap run?)");
  if ((await word(core.registry!, "0xcd1e330a")) !== BigInt(v4.proofFee!)) problems.push(`Registry.proofFee() is not ${v4.proofFee}`);
  for (const q of record.quotes as { symbol: string; address: Address }[]) {
    if ((await word(core.registry!, `0x46b0266a${arg(q.address)}`)) !== 1n) problems.push(`the Registry does not list ${q.symbol} as a quote`);
  }
  // the bootstrap (owner, 2026-11-10): Registry.isSealed() 0x631f9852, bootstrapper() 0x786e0838; Sealed(bool)
  if ((await word(core.registry!, "0x631f9852")) !== 1n) problems.push("the Registry is not sealed");
  if ((await call(core.registry!, "0x786e0838")) !== (record.deployer as string).toLowerCase()) problems.push("the Registry's bootstrapper is not core.json's deployer");
  const receipt = await rpc<{ status: Hex; to: string | null; from: string; blockNumber: Hex; logs: { address: string; topics: Hex[]; data: Hex }[] } | null>(e, "eth_getTransactionReceipt", [boot.tx]);
  if (receipt === null) problems.push(`the bootstrap transaction ${boot.tx} has no receipt`);
  else {
    if (receipt.status !== "0x1") problems.push("the bootstrap transaction failed");
    if (receipt.to?.toLowerCase() !== core.registry!.toLowerCase()) problems.push("the bootstrap transaction did not go to the Registry");
    if (receipt.from.toLowerCase() !== (record.deployer as string).toLowerCase()) problems.push("the bootstrap transaction was not the deployer's");
    if (Number(BigInt(receipt.blockNumber)) !== boot.block) problems.push(`the bootstrap transaction is in block ${Number(BigInt(receipt.blockNumber))}, not core.json's ${boot.block}`);
    // exactly the launch setup: every expected version, tunable, quote, blocked coin and feed, once, and nothing else
    problems.push(...bootstrapLogProblems(receipt.logs, expectedBootstrap(record)));
  }
  const block = await rpc<unknown>(e, "eth_getBlockByNumber", [`0x${(record.startBlock as number).toString(16)}`, false]);
  if (block === null) problems.push(`block ${record.startBlock as number} does not exist`);
  // stderr: stdout carries only the record, so it can be redirected to a file
  console.error(`checked on chain via ${e.name}: ${Object.keys(core).length + Object.keys(v4Addresses).length} contracts, the wiring of both versions, the proof fee, the quotes, the seal and the bootstrap's receipt, and the start block`);
  return problems;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { core: { type: "string" }, broadcast: { type: "string" }, "start-block": { type: "string" }, check: { type: "boolean" }, write: { type: "boolean" } },
    strict: true,
  });
  const fail = (m: string): never => {
    console.error(`mainnet-record: ${m}`);
    process.exit(1);
  };
  if (!values.core) fail("--core <core.json> is required (script/Deploy.s.sol writes it under DEPLOY_DIR/4663/)");
  if (!values.broadcast === !values["start-block"]) fail("give exactly one of --broadcast <run-latest.json> and --start-block <n>");
  const core = JSON.parse(await Bun.file(values.core!).text()) as Record<string, unknown>;
  const start = values["start-block"] ? Number(values["start-block"]) : firstBlock(JSON.parse(await Bun.file(values.broadcast!).text()));
  const record = buildMainnetRecord(core, start);
  const text = formatRecord(record);
  if (values.check) {
    const problems = await check(record, { tx: core.bootstrapTx as Hex, block: Number(core.bootstrapBlock) });
    for (const p of problems) console.error(`problem: ${p}`);
    if (problems.length) fail("nothing written");
  }
  if (!values.write) {
    process.stdout.write(text);
    console.error("(printed only: add --write to write src/deployments/4663.json)");
  } else {
    writeFileSync(fileURLToPath(new URL("../src/deployments/4663.json", import.meta.url)), text);
    console.log(`wrote src/deployments/4663.json: start block ${start}, registry ${(record.core as CoreJson).registry}`);
  }
}
