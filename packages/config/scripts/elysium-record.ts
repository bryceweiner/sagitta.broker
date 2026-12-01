#!/usr/bin/env bun
// Elysium's record writer (docs/decisions.md, "Deploy record", shared decision 2): src/deployments/99901.json (mainnet)
// or 99801.json (testnet) from the deploy's own core.json. Run it once Deploy.s.sol's second pass has bootstrapped and
// sealed and recordBootstrap() has written the bootstrap's transaction into core.json (its status then reads "deployed"):
//
//   bun scripts/elysium-record.ts --core ../../contracts/deployments/99901/core.json [--check] [--write]
//
// --core   script/Deploy.s.sol's core.json, which carries every field the record takes: the chain, the status, the
//          first block, the timelock's delay, WHYPE, the core's addresses (the SignerSet, the Market's four facets, the
//          side-token implementation, the HYPE/USD display feed, V4StateRoots as `stateRoots` and the V4MarketFactory
//          on it as `v4Factory`), the governance keys, the
//          burn's launch values (the BurnVault's launch setup: the house token, its Montra pool's id, the pool oracle,
//          the price source, the burner, its skim and maxSpend; null with no house token) and the launch feeds as rows.
// --check  reads the chain (ELYSIUM_RPC_URL, or ELYSIUM_TESTNET_RPC_URL on 99801, if set and never printed; else
//          Kinetiq's public endpoint): code at every address; the timelock's delay; the Registry's timelock, WHYPE and
//          guardian (the SignerSet), its seal once deployed; the BurnVault's timelock; the MarketFactory's Registry and
//          side-token implementation; the router's four facets in order; the SignerSet's Registry, guardian, sentinel,
//          threshold and signers; every launch feed and the HYPE/USD feed at the SignerSet's predicted address for its
//          source, decimals and description; every launch feed listed under its stem and class, and HYPE/USD in no
//          entry; V4StateRoots on Montra's PoolManager; the V4MarketFactory on those roots and the Registry, version 2
//          once deployed; with a burn block, the BurnVault sealed with exactly its token,
//          price source, burner and maxSpend, the pool oracle V4StateRoots' own for the house pool, V4BurnPrice on that
//          oracle and token, V4Burner on the house token's Montra pool with its skim, and once deployed the Registry's
//          pin of the house token on that oracle (the bootstrap's, so its own market lists); the first block's existence.
//          Read-only.
// --write  writes the record (otherwise it prints it and writes nothing). Nothing is written if any check fails.
//
// Offline, before any read: the record's shape is the type every consumer loads it with (parseElysiumDeployment);
// WHYPE is the chain's; V4StateRoots stands on Montra's PoolManager, with the V4MarketFactory on it (both or neither);
// the timelock's delay on mainnet is at least the
// 72 h floor; a deployed record has its bootstrap recorded; a burn block stands on V4StateRoots, its pool id the house
// token's Montra pool and its skim in basis points; and every launch feed is a listed source (feed identity:
// an entry of the stock list or of the 13 Chainlink feeds) with the stem, decimals, description and class its entry
// fixes, a stem repeating only across issuers (shared decision 3).

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, getAddress, keccak256, stringToHex, toBytes, type Hex } from "viem";
import { parseElysiumDeployment, elysiumFeedId, type ElysiumDeployment } from "../src/deployments/types";
import { ELYSIUM, ELYSIUM_HYPE_USD, ELYSIUM_TOKENS, MONTRA, MONTRA_LAUNCH } from "../src/elysium";
import { ELYSIUM_TESTNET, ELYSIUM_TESTNET_CONTRACTS } from "../src/elysium-testnet";
import { entryOfSource, FEED_CLASS, launchSpecOf } from "../src/feed-identity";
import type { Address } from "../src/rh";

/** The timelock's floor on Elysium mainnet (SagittaTimelock's MIN_DELAY on chain 99901). */
export const MAINNET_MIN_DELAY = 72 * 3600;

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

function addr(o: Record<string, unknown>, k: string, where = "core.json"): Address {
  const v = o[k];
  if (typeof v !== "string" || !ADDR.test(v) || /^0x0{40}$/.test(v)) throw new Error(`${where}: ${k} is not a nonzero address`);
  return getAddress(v);
}

function int(o: Record<string, unknown>, k: string, where = "core.json", min = 1): number {
  const v = typeof o[k] === "string" && /^\d+$/.test(o[k] as string) ? Number(o[k]) : o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) throw new Error(`${where}: ${k} is not ${min === 0 ? "a non-negative" : "a positive"} integer`);
  return v;
}

/** The HYPE/USD display feed's source word: keccak256 of its label's UTF-8 bytes. */
export const HYPE_USD_SOURCE = keccak256(toBytes(ELYSIUM_HYPE_USD.sourceLabel));

/**
 * A Montra launch's pool id for `token`: keccak256 of the v4 pool key (native HYPE, the token, the dynamic-fee flag, tick
 * spacing 200, Montra's hook), as the deploy's `_houseKey` and the SDK's `montraPoolKey` build it. Lowercase hex.
 */
export function montraPoolId(token: Address): Hex {
  const key = [ELYSIUM_TOKENS.hype, getAddress(token), MONTRA_LAUNCH.dynamicFee, MONTRA_LAUNCH.tickSpacing, getAddress(MONTRA.hook)] as const;
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], key)).toLowerCase() as Hex;
}

/**
 * The record for a core.json: plain JSON in shared decision 2's shape (the keys in its order), checked offline and by
 * parseElysiumDeployment, the loader every consumer uses, before it is returned.
 */
export function buildElysiumRecord(core: Record<string, unknown>): Record<string, unknown> {
  const chainId = Number(core.chainId);
  if (chainId !== ELYSIUM.id && chainId !== ELYSIUM_TESTNET.id) throw new Error(`core.json: chainId is ${String(core.chainId)}, not Elysium's ${ELYSIUM.id} or its testnet's ${ELYSIUM_TESTNET.id}`);
  const status = core.status;
  if (status !== "pending" && status !== "deployed") throw new Error('core.json: status is neither "pending" nor "deployed"');
  // block 0 only on a local node, whose first deploy transaction is its first block
  const startBlock = int(core, "startBlock", "core.json", 0);
  // a deployed core.json has its bootstrap recorded (Deploy.s.sol recordBootstrap())
  if (status === "deployed") {
    if (typeof core.bootstrapTx !== "string" || !HASH.test(core.bootstrapTx)) throw new Error("core.json: deployed, but no bootstrap transaction (run Deploy.s.sol's recordBootstrap())");
    if (int(core, "bootstrapBlock", "core.json", 0) < startBlock) throw new Error("core.json: the bootstrap block is before the start block");
  }
  const timelockDelay = int(core, "timelockDelay");
  if (chainId === ELYSIUM.id && timelockDelay < MAINNET_MIN_DELAY) throw new Error(`core.json: timelockDelay ${timelockDelay} is below the mainnet floor of ${MAINNET_MIN_DELAY} s`);
  const weth = addr(core, "weth");
  const whype = chainId === ELYSIUM.id ? ELYSIUM_TOKENS.whype : ELYSIUM_TESTNET_CONTRACTS.whype;
  if (weth !== getAddress(whype)) throw new Error(`core.json: weth is not the chain's WHYPE ${whype}`);
  const facets = core.marketFacets;
  if (!Array.isArray(facets) || facets.length !== 4) throw new Error("core.json: marketFacets is not the router's four facets [exec, commit, settle, misc]");
  const marketFacets = facets.map((_, i) => addr(facets as unknown as Record<string, unknown>, String(i), "core.json marketFacets"));
  // V4StateRoots exists only on a deploy with a PoolManager, and that one is Montra's
  const stateRoots = core.stateRoots === undefined ? null : addr(core, "stateRoots");
  if (stateRoots && addr(core, "poolManager") !== getAddress(MONTRA.poolManager)) throw new Error(`core.json: poolManager is not Montra's ${MONTRA.poolManager}`);
  // the V4MarketFactory (version 2, Montra coins) stands on V4StateRoots: a deploy with a PoolManager makes both
  const v4Factory = core.v4Factory === undefined ? null : addr(core, "v4Factory");
  if (stateRoots && !v4Factory) throw new Error("core.json: V4StateRoots with no v4Factory (written by a deploy before version 2: deploy again)");
  if (v4Factory && !stateRoots) throw new Error("core.json: a v4Factory on a deploy without V4StateRoots (version 2 stands on it)");
  const gov = core.governance as Record<string, unknown> | undefined;
  if (!gov || typeof gov !== "object") throw new Error("core.json: no governance block");
  if (addr(gov, "safe", "core.json governance") !== addr(core, "safe") || addr(gov, "guardian", "core.json governance") !== addr(core, "guardian")) throw new Error("core.json: the governance block's Safe or guardian is not the deploy's");
  const signers = Array.isArray(gov.signers) ? gov.signers.map((_, i) => addr(gov.signers as Record<string, unknown>, String(i), "core.json governance.signers")) : [];
  const feeds = core.feeds;
  if (!Array.isArray(feeds) || feeds.length === 0) throw new Error("core.json: no launch feeds");
  const rows = feeds.map((v, i) => {
    const f = v as Record<string, unknown>;
    const where = `core.json feeds[${i}]`;
    const source = typeof f.source === "string" && HASH.test(f.source) ? (f.source.toLowerCase() as Hex) : null;
    if (!source) throw new Error(`${where}: source is not 32 bytes of hex`);
    if (source === HYPE_USD_SOURCE) throw new Error(`${where}: is the HYPE/USD display feed's source, which no launch feed may be`);
    // feed identity: the source is a listed entry, and the row says what its entry fixes
    const entry = entryOfSource(source);
    if (!entry) throw new Error(`${where}: source ${source} is neither a stock token of the list nor one of the 13 Chainlink feeds`);
    const spec = launchSpecOf(entry);
    const row = { symbol: f.symbol, source, feed: addr(f, "feed", where), decimals: f.decimals, description: f.description, feedClass: f.feedClass };
    for (const k of ["symbol", "decimals", "description", "feedClass"] as const) {
      if (row[k] !== spec[k]) throw new Error(`${where}: ${k} is ${JSON.stringify(row[k])}, but ${entry.symbol}'s entry fixes ${JSON.stringify(spec[k])}`);
    }
    return row;
  });
  const burn = core.burn === undefined || core.burn === null ? null : (core.burn as Record<string, unknown>);
  if (burn !== null) {
    // the burn the BurnVault's launch setup started (Deploy.s.sol _burnJson): its pool oracle is V4StateRoots' clone,
    // on the house token's Montra pool
    if (!stateRoots) throw new Error("core.json: a burn block on a deploy without V4StateRoots (the burn's pool oracle is its clone)");
    const want = montraPoolId(addr(burn, "token", "core.json burn"));
    if (typeof burn.poolId !== "string" || burn.poolId.toLowerCase() !== want) throw new Error(`core.json: burn.poolId is not the house token's Montra pool ${want} (native HYPE, the token, the dynamic-fee flag, tick spacing 200, Montra's hook)`);
  }
  const record = {
    chainId,
    status,
    startBlock,
    timelockDelay,
    weth,
    core: {
      timelock: addr(core, "timelock"),
      burnVault: addr(core, "burnVault"),
      registry: addr(core, "registry"),
      signerSet: addr(core, "signerSet"),
      marketImpl: addr(core, "marketImpl"),
      marketFacets,
      factory: addr(core, "factory"),
      sideImpl: addr(core, "sideImpl"),
      v4StateRoots: stateRoots,
      v4Factory,
      hypeUsd: addr(core, "hypeUsd"),
    },
    feeds: rows,
    burn:
      burn === null
        ? null
        : {
            token: addr(burn, "token", "core.json burn"),
            poolId: burn.poolId,
            oracle: addr(burn, "oracle", "core.json burn"),
            priceSource: addr(burn, "priceSource", "core.json burn"),
            burner: addr(burn, "burner", "core.json burn"),
            skimBps: burn.skimBps,
            maxSpend: String(burn.maxSpend),
          },
    governance: { safe: addr(gov, "safe", "core.json governance"), guardian: addr(gov, "guardian", "core.json governance"), sentinel: addr(gov, "sentinel", "core.json governance"), signers, threshold: gov.threshold },
  };
  if (record.burn && (typeof record.burn.skimBps !== "number" || record.burn.skimBps > 10_000)) throw new Error("core.json: burn.skimBps is not basis points");
  // the same loader every consumer uses: a record it would refuse is never written
  parseElysiumDeployment(record, chainId);
  return record;
}

/** The record as the committed file holds it: one key per line at the top, nested objects on one line, a row per line. */
export function formatElysiumRecord(record: Record<string, unknown>): string {
  const lines = Object.entries(record).map(([k, v]) => {
    if (Array.isArray(v)) return `  ${JSON.stringify(k)}: [\n${v.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]`;
    return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

/** The view calls --check makes, each with what its answer must be. Pure, so the expectations are tested offline. */
export type RecordRead = { readonly to: Address; readonly sig: string; readonly args?: readonly unknown[]; readonly what: string; readonly want: unknown };

export function recordReads(d: ElysiumDeployment): RecordRead[] {
  const c = d.core;
  const g = d.governance;
  const lc = (a: string) => a.toLowerCase();
  const reads: RecordRead[] = [
    { to: c.timelock, sig: "getMinDelay() view returns (uint256)", what: "the timelock's minimum delay", want: BigInt(d.timelockDelay) },
    { to: c.registry, sig: "timelock() view returns (address)", what: "Registry.timelock()", want: lc(c.timelock) },
    { to: c.registry, sig: "weth() view returns (address)", what: "Registry.weth()", want: lc(d.weth) },
    { to: c.registry, sig: "guardian() view returns (address)", what: "Registry.guardian() (the SignerSet, from the launch setup)", want: lc(c.signerSet) },
    { to: c.burnVault, sig: "timelock() view returns (address)", what: "BurnVault.timelock()", want: lc(c.timelock) },
    { to: c.factory, sig: "registry() view returns (address)", what: "MarketFactory.registry()", want: lc(c.registry) },
    { to: c.factory, sig: "sideImpl() view returns (address)", what: "MarketFactory.sideImpl()", want: lc(c.sideImpl) },
    { to: c.marketImpl, sig: "facets() view returns (address, address, address, address)", what: "the router's facets()", want: c.marketFacets.map(lc) },
    { to: c.signerSet, sig: "registry() view returns (address)", what: "SignerSet.registry() (bound)", want: lc(c.registry) },
    { to: c.signerSet, sig: "timelock() view returns (address)", what: "SignerSet.timelock()", want: lc(c.timelock) },
    { to: c.signerSet, sig: "guardian() view returns (address)", what: "SignerSet.guardian()", want: lc(g.guardian) },
    { to: c.signerSet, sig: "sentinel() view returns (address)", what: "SignerSet.sentinel()", want: lc(g.sentinel) },
    { to: c.signerSet, sig: "threshold() view returns (uint256)", what: "SignerSet.threshold()", want: BigInt(g.threshold) },
    ...g.signers.map((s) => ({ to: c.signerSet, sig: "isSigner(address) view returns (bool)", args: [s], what: `SignerSet.isSigner(${s})`, want: true })),
    {
      to: c.signerSet,
      sig: "predictFeed(bytes32, uint8, string) view returns (address)",
      args: [HYPE_USD_SOURCE, ELYSIUM_HYPE_USD.decimals, ELYSIUM_HYPE_USD.description],
      what: "the SignerSet's predicted HYPE/USD feed",
      want: lc(c.hypeUsd),
    },
    { to: c.registry, sig: "feed(bytes32) view returns ((address, uint8, bool, bytes12))", args: [elysiumFeedId(c.hypeUsd)], what: "the Registry's entry for the HYPE/USD feed (none)", want: ["0x0000000000000000000000000000000000000000", 0, false, "0x000000000000000000000000"] },
  ];
  for (const f of d.feeds) {
    reads.push({ to: c.signerSet, sig: "predictFeed(bytes32, uint8, string) view returns (address)", args: [f.source, f.decimals, f.description], what: `the SignerSet's predicted feed for ${f.symbol} (${f.description})`, want: lc(f.feed) });
    const stem = stringToHex(f.symbol, { size: 12 });
    reads.push({ to: c.registry, sig: "feed(bytes32) view returns ((address, uint8, bool, bytes12))", args: [elysiumFeedId(f.feed)], what: `the Registry's entry for ${f.symbol} (${f.description})`, want: [lc(f.feed), FEED_CLASS[f.feedClass], true, stem] });
  }
  if (d.status === "deployed") reads.push({ to: c.registry, sig: "isSealed() view returns (bool)", what: "Registry.isSealed()", want: true });
  if (c.v4StateRoots) reads.push({ to: c.v4StateRoots, sig: "poolManager() view returns (address)", what: "V4StateRoots.poolManager()", want: lc(MONTRA.poolManager) });
  // version 2 (Montra coins): on V4StateRoots and the Registry, and added by the bootstrap once deployed
  if (c.v4Factory && c.v4StateRoots) {
    reads.push(
      { to: c.v4Factory, sig: "version() view returns (uint16)", what: "V4MarketFactory.version()", want: 2 },
      { to: c.v4Factory, sig: "registry() view returns (address)", what: "V4MarketFactory.registry()", want: lc(c.registry) },
      { to: c.v4Factory, sig: "roots() view returns (address)", what: "V4MarketFactory.roots()", want: lc(c.v4StateRoots) },
    );
    if (d.status === "deployed") reads.push({ to: c.registry, sig: "versionOfFactory(address) view returns (uint16)", args: [c.v4Factory], what: "Registry.versionOfFactory(the V4MarketFactory)", want: 2 });
  }
  // the burn the vault's launch setup started: the vault sealed with it, its four values, and the modules wired to the
  // house token's Montra pool (the deploy's _checkVault and _checkBurn, read back). maxSpend is the launch setup's: a
  // later setMaxSpend through the timelock makes this read differ, by design
  const b = d.burn;
  if (b && c.v4StateRoots) {
    reads.push(
      { to: c.burnVault, sig: "isSealed() view returns (bool)", what: "BurnVault.isSealed() (sealed by its launch setup)", want: true },
      { to: c.burnVault, sig: "token() view returns (address)", what: "BurnVault.token() (the house token)", want: lc(b.token) },
      { to: c.burnVault, sig: "priceSource() view returns (address)", what: "BurnVault.priceSource()", want: lc(b.priceSource) },
      { to: c.burnVault, sig: "burner() view returns (address)", what: "BurnVault.burner()", want: lc(b.burner) },
      { to: c.burnVault, sig: "maxSpend() view returns (uint256)", what: "BurnVault.maxSpend() (the launch setup's)", want: BigInt(b.maxSpend) },
      { to: c.v4StateRoots, sig: "oracleOf(bytes32) view returns (address)", args: [b.poolId], what: "V4StateRoots.oracleOf(the house pool)", want: lc(b.oracle) },
      { to: b.priceSource, sig: "oracle() view returns (address)", what: "V4BurnPrice.oracle()", want: lc(b.oracle) },
      { to: b.priceSource, sig: "token() view returns (address)", what: "V4BurnPrice.token()", want: lc(b.token) },
      { to: b.burner, sig: "token() view returns (address)", what: "V4Burner.token()", want: lc(b.token) },
      {
        to: b.burner,
        sig: "key() view returns ((address, address, uint24, int24, address))",
        what: "V4Burner.key() (the house token's Montra pool)",
        want: [ELYSIUM_TOKENS.hype, lc(b.token), MONTRA_LAUNCH.dynamicFee, MONTRA_LAUNCH.tickSpacing, lc(MONTRA.hook)],
      },
      { to: b.burner, sig: "skimBps() view returns (uint256)", what: "V4Burner.skimBps() (Montra's buy fee as it was built)", want: BigInt(b.skimBps) },
    );
    // the bootstrap's pin of the house token on that oracle (owner, 2026-11-30: its own market lists on launch day); a
    // later pin through the timelock makes this read differ, by design
    if (d.status === "deployed") reads.push({ to: c.registry, sig: "pinnedPool(address) view returns (address)", args: [b.token], what: "Registry.pinnedPool(the house token) (the bootstrap's pin)", want: lc(b.oracle) });
  }
  return reads;
}

/** An answer as comparable plain data: addresses lowercase, tuples as arrays. */
function plain(v: unknown): unknown {
  if (typeof v === "string") return /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v;
  if (Array.isArray(v)) return v.map(plain);
  return v;
}

async function check(d: ElysiumDeployment): Promise<string[]> {
  const { elysiumEndpoint, multiRead, rpc } = await import("./lib");
  const e = elysiumEndpoint(d.chainId);
  const problems: string[] = [];
  const chain = await rpc<Hex>(e, "eth_chainId", []);
  if (Number(BigInt(chain)) !== d.chainId) problems.push(`the endpoint is chain ${Number(BigInt(chain))}, not ${d.chainId}`);
  const c = d.core;
  const addresses: [string, Address][] = [
    ["core.timelock", c.timelock],
    ["core.burnVault", c.burnVault],
    ["core.registry", c.registry],
    ["core.signerSet", c.signerSet],
    ["core.marketImpl", c.marketImpl],
    ...c.marketFacets.map((a, i): [string, Address] => [`core.marketFacets[${i}]`, a]),
    ["core.factory", c.factory],
    ["core.sideImpl", c.sideImpl],
    ["core.hypeUsd", c.hypeUsd],
    ...(c.v4StateRoots ? [["core.v4StateRoots", c.v4StateRoots] as [string, Address]] : []),
    ...(c.v4Factory ? [["core.v4Factory", c.v4Factory] as [string, Address]] : []),
    ...d.feeds.map((f, i): [string, Address] => [`feeds[${i}] ${f.symbol}`, f.feed]),
    ...(d.burn ? ([["burn.oracle", d.burn.oracle], ["burn.priceSource", d.burn.priceSource], ["burn.burner", d.burn.burner]] as [string, Address][]) : []),
  ];
  for (const [where, a] of addresses) {
    if ((await rpc<Hex>(e, "eth_getCode", [a, "latest"])) === "0x") problems.push(`${where} ${a}: no code`);
  }
  const reads = recordReads(d);
  const out = await multiRead(e, reads, "latest");
  reads.forEach((r, i) => {
    const got = out[i]!;
    if (!got.ok) return void problems.push(`${r.what}: the read failed`);
    if (JSON.stringify(plain(got.value), (_k, v) => (typeof v === "bigint" ? v.toString() : v)) !== JSON.stringify(plain(r.want), (_k, v) => (typeof v === "bigint" ? v.toString() : v))) problems.push(`${r.what}: not what the record says`);
  });
  const block = await rpc<unknown>(e, "eth_getBlockByNumber", [`0x${d.startBlock.toString(16)}`, false]);
  if (block === null) problems.push(`block ${d.startBlock} does not exist`);
  // stderr: stdout carries only the record, so it can be redirected to a file
  console.error(`checked on chain via ${e.name}: ${addresses.length} contracts' code, ${reads.length} reads and the start block`);
  return problems;
}

if (import.meta.main) {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: { core: { type: "string" }, check: { type: "boolean" }, write: { type: "boolean" } }, strict: true });
  const fail = (m: string): never => {
    console.error(`elysium-record: ${m}`);
    process.exit(1);
  };
  if (!values.core) fail("--core <core.json> is required (script/Deploy.s.sol writes it under DEPLOY_DIR/<chainId>/)");
  let record: Record<string, unknown>;
  try {
    record = buildElysiumRecord(JSON.parse(await Bun.file(values.core!).text()) as Record<string, unknown>);
  } catch (err) {
    fail((err as Error).message);
  }
  const typed = parseElysiumDeployment(record!, record!.chainId as number)!;
  if (values.check) {
    const problems = await check(typed);
    for (const p of problems) console.error(`problem: ${p}`);
    if (problems.length) fail("nothing written");
  }
  const file = `src/deployments/${typed.chainId}.json`;
  if (typed.status === "pending") console.error(`note: core.json is still "pending" (no bootstrap recorded): consumers read the record only once it is "deployed"`);
  if (!values.write) {
    process.stdout.write(formatElysiumRecord(record!));
    console.error(`(printed only: add --write to write ${file})`);
  } else {
    writeFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), formatElysiumRecord(record!));
    console.log(`wrote ${file}: ${typed.status}, start block ${typed.startBlock}, registry ${typed.core.registry}, ${typed.feeds.length} launch feeds`);
  }
}
