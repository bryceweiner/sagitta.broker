#!/usr/bin/env bun
// Reads, from the live chain, the Elysium facts this line is built on (docs/elysium-feasibility.md): the chain id and
// ArbOS version, the block time, the fee floor, the contract size limits, code at every address in
// packages/config/src/elysium.ts, a Nitro header's hash against ArbSys and the EIP-2935 history, a Montra pool's slot0
// proven from a header and eth_getProof at the PoolManager's pools slot (the burn's price path), the PoolManager's build
// against Robinhood Chain's, and the units of Montra's buy fee. Read-only: eth_call simulations and reads only.
//
// --record <dir> also writes the proven slot0 as a fixture for contracts/test/fork/ElysiumFixtures.t.sol.
// Exits 1 when a check fails. The block-hash and pools-slot checks also run as forge tests on a fork of the chain
// (contracts/test/fork/ElysiumBlockHash.t.sol and ElysiumPoolsSlot.t.sol, FORK=1).
//
// --meme runs the memecoin checks instead (scripts/elysium/meme.ts; docs/params-elysium.md, "Memecoins"): a graduated
// pump.fun coin's canonical PumpSwap pool and its vaults' finalized history over a window, priced at 5 s marks; a
// graduated Pons V2 coin's record and pool on Robinhood Chain with its slot0 proven at each mark of a window; Montra's
// stage, sell fee and early-buy window on live launches and in the hook's code; the Uniswap v4 PoolManagers on testnet
// 99801; and one sample of each origin chain's finality. With --record <dir> it writes those as fixtures
// (services/box/test/fixtures/meme), each only when its own checks pass; --only names the probes to run. --finality <minutes> samples the origin chains' finality every 30 s instead, and
// with --record writes the samples.
//
// usage: bun scripts/elysium/probe.ts [--rpc <url>] [--pool <poolId>] [--record <dir>]
//        bun scripts/elysium/probe.ts --meme [--pump <mint>] [--pons <coin>] [--window <s>] [--only pumpswap,pons,montra,testnet] [--record <dir>]
//        bun scripts/elysium/probe.ts --finality <minutes> [--record <dir>]

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { UNISWAP } from "@sagitta/config";
import { ELYSIUM, ELYSIUM_INFRA, ELYSIUM_NITRO, ELYSIUM_TOKENS, MONTRA } from "@sagitta/config/elysium";
import { latestPair, nodeHeaders, poolId, proveSlot0, type PoolKey } from "@sagitta/sdk";
import { decodeFunctionResult, encodeFunctionData, keccak256, pad, parseAbi, stringToHex, toHex, type Address, type Hex } from "viem";
import { encodeHeader } from "../lib/header";
import { sampleFinality, sampleOverTime, summarize } from "./finality";
import { montraProbe, pumpswapProbe, ponsProbe, testnetV4Probe } from "./meme";
import { envEndpoint, PUBLICNODE, Rpc, type Endpoint } from "../lib/rpc";

const { values: opts } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    rpc: { type: "string" },
    pool: { type: "string" },
    record: { type: "string" },
    meme: { type: "boolean" },
    pump: { type: "string" },
    pons: { type: "string" },
    window: { type: "string" },
    finality: { type: "string" },
    only: { type: "string" },
  },
  strict: true,
});

if (opts.finality) {
  const minutes = Number(opts.finality);
  if (!(minutes > 0)) throw new Error("--finality takes a number of minutes");
  const samples = await sampleOverTime(minutes, 30);
  const summary = summarize(samples);
  console.log(JSON.stringify(summary, null, 2));
  if (opts.record) {
    mkdirSync(opts.record, { recursive: true });
    const file = join(opts.record, `finality-${new Date(samples[0]!.at).toISOString().slice(0, 10)}.json`);
    const fixture = {
      description: "Each origin chain's finality sampled every 30 s from public endpoints (Solana's confirmed and finalized tips and block times against this machine's clock; Robinhood Chain's and Elysium's latest, safe and finalized blocks). Written by scripts/elysium/probe.ts --finality <minutes> --record.",
      recordedAt: new Date().toISOString(),
      summary,
      samples,
    };
    writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`wrote ${file}`);
  }
  process.exit(0);
}

if (opts.meme) {
  const results: { name: string; ok: boolean; detail: string }[] = [];
  const mcheck = (name: string, ok: boolean, detail: string) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "ok  " : "FAIL"}  ${name}: ${detail}`);
  };
  const windowS = Number(opts.window ?? "60");
  if (!(windowS >= 60 && windowS % 5 === 0)) throw new Error("--window takes seconds, a multiple of 5 and at least 60");
  const fixtures: [string, unknown][] = [];
  const only = opts.only ? new Set(opts.only.split(",")) : null;
  const run = async (name: string, f: () => Promise<{ fixture: unknown; file: string }>) => {
    if (only && !only.has(name.split(" ")[0]!.toLowerCase())) return;
    const before = results.filter((c) => !c.ok).length;
    try {
      const r = await f();
      // a probe whose checks failed records nothing, so no fixture carries a partial window
      if (results.filter((c) => !c.ok).length === before) fixtures.push([r.file, r.fixture]);
      else console.log(`  ${name}: a check failed, so its fixture is not written`);
    } catch (err) {
      mcheck(name, false, (err as Error).message);
    }
  };
  // one sample of each origin chain's finality
  const fs = await sampleFinality();
  if (fs.solana) mcheck("Solana: the finalized tip's block time behind this machine's clock", fs.solana.finalized.lagS < 60, `${fs.solana.finalized.lagS.toFixed(1)} s (slot ${fs.solana.finalized.slot}; confirmed ${fs.solana.confirmed.lagS.toFixed(1)} s)`);
  if (fs.rh) mcheck("Robinhood Chain: the head behind the clock, and safe and finalized behind the head", true, `head ${fs.rh.latest.lagS.toFixed(1)} s; safe ${fs.rh.latest.timestamp - fs.rh.safe.timestamp} s; finalized ${fs.rh.latest.timestamp - fs.rh.finalized.timestamp} s (parent chain ${fs.rh.latest.l1 !== null && fs.rh.finalized.l1 !== null ? fs.rh.latest.l1 - fs.rh.finalized.l1 : "?"} blocks)`);
  if (fs.elysium) mcheck("Elysium: the head behind the clock", fs.elysium.latest.lagS < 3, `${fs.elysium.latest.lagS.toFixed(1)} s`);
  await run("PumpSwap", async () => {
    const r = await pumpswapProbe({ mint: opts.pump, windowS, check: mcheck });
    const f = r.fixture as { finalized: { slot: number } };
    return { fixture: r.fixture, file: `pumpswap-${f.finalized.slot}.json` };
  });
  await run("Pons V2", async () => {
    const r = await ponsProbe({ coin: opts.pons, windowS: 60, check: mcheck });
    const f = r.fixture as { marks: { block: { number: number } }[] };
    return { fixture: r.fixture, file: `pons-${f.marks[0]?.block.number ?? "none"}.json` };
  });
  await run("Montra", async () => {
    const r = await montraProbe({ span: 20_000, check: mcheck });
    const f = r.fixture as { span: { to: number } };
    return { fixture: r.fixture, file: `montra-${f.span.to}.json` };
  });
  await run("testnet 99801", async () => {
    const r = await testnetV4Probe({ check: mcheck });
    return { fixture: r.fixture, file: "testnet-v4.json" };
  });
  if (opts.record) {
    mkdirSync(opts.record, { recursive: true });
    for (const [file, fixture] of fixtures) {
      writeFileSync(join(opts.record, file), `${JSON.stringify(fixture, null, 2)}\n`);
      console.log(`wrote ${join(opts.record, file)}`);
    }
  }
  const failed = results.filter((c) => !c.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} memecoin checks pass`);
  process.exit(failed.length ? 1 : 0);
}

const endpoint: Endpoint = opts.rpc
  ? { name: new URL(opts.rpc).host, url: opts.rpc, minIntervalMs: 0 }
  : process.env.ELYSIUM_RPC_URL
    ? envEndpoint("ELYSIUM_RPC_URL", process.env.ELYSIUM_RPC_URL)
    : { name: "kinetiq public", url: ELYSIUM.publicRpc, minIntervalMs: 100 };
const rpc = new Rpc(endpoint);
const rh = new Rpc(PUBLICNODE);

type Check = { readonly name: string; readonly ok: boolean; readonly detail: string };
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}: ${detail}`);
};

const hex = (n: bigint): Hex => toHex(n);
const call = (to: Address, data: Hex, block: Hex | "latest" = "latest") => rpc.call<Hex>("eth_call", [{ to, data }, block]);
/** An eth_call creation: its error message, or null when it succeeds. */
async function createError(initcode: Hex): Promise<string | null> {
  try {
    await rpc.call<Hex>("eth_call", [{ from: "0x000000000000000000000000000000000000dEaD", gas: hex(50_000_000n), data: initcode }, "latest"]);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

const REGISTRY_ABI = parseAbi(["function get(bytes32) view returns (address)", "function hooks() view returns (address[])"]);
const HOOK_ABI = parseAbi([
  "function poolKey(bytes32) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))",
  "function quoteOf(bytes32) view returns (address)",
  "function currentBuyFeeRate(bytes32) view returns (uint256)",
  "function poolConfig(bytes32) view returns ((uint24 totalFeePips, uint24 lpFeePips, uint24 protocolFeePips, bool exists, bool quoteIsCurrency0, bool liquiditySealed, bool seeded, bool feeLocked, uint40 earlyBuyFeeUntil, int24 graduationTick, int24 lpLineTick, uint8 stage, uint32 lpCrossedAt, uint16 lpHeldSeconds, uint24 totalFeeMinPips, uint24 totalFeeMaxPips, address liquidityPolicy, int24 seedTickLower, int24 seedTickUpper, uint24 earlyBuyFeeStartPips, uint32 earlyBuyFeeWindow, uint128 seedLiquidity, address recipient))",
]);
const LENS_ABI = parseAbi([
  "struct Key { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct Config { uint24 totalFeePips; uint24 lpFeePips; uint24 protocolFeePips; bool exists; bool quoteIsCurrency0; bool liquiditySealed; bool seeded; bool feeLocked; uint40 earlyBuyFeeUntil; int24 graduationTick; int24 lpLineTick; uint8 stage; uint32 lpCrossedAt; uint16 lpHeldSeconds; uint24 totalFeeMinPips; uint24 totalFeeMaxPips; address liquidityPolicy; int24 seedTickLower; int24 seedTickUpper; uint24 earlyBuyFeeStartPips; uint32 earlyBuyFeeWindow; uint128 seedLiquidity; address recipient; }",
  "struct PoolView { Key key; Config config; uint160 sqrtPriceX96; int24 tick; uint24 poolLpFee; uint128 activeLiquidity; uint24 totalFee; uint24 lpFee; uint24 protocolFee; uint24 creatorFee; uint256 effectiveTotalFee; uint24 buyFee; uint256 buyEffectiveTotalFee; uint24 coreProtocolFeeZeroForOne; uint24 coreProtocolFeeOneForZero; uint256 pendingCreator; uint256 tab; uint256 harvestableQuote; uint256 harvestableToken; uint256 pendingProtocol; uint256 graduationProgressBps; uint256 lpLineProgressBps; uint256 lpLineHeldSeconds; uint256 lpLineHoldSeconds; }",
  "function poolView(address hook, bytes32 poolId) view returns (PoolView)",
]);
const FEE_ACCRUED = keccak256(stringToHex("FeeAccrued(bytes32,bool,int256,uint256,uint256)"));
const registryGet = async (key: string) =>
  decodeFunctionResult({ abi: REGISTRY_ABI, functionName: "get", data: await call(MONTRA.registry, encodeFunctionData({ abi: REGISTRY_ABI, functionName: "get", args: [pad(stringToHex(key), { dir: "right", size: 32 })] })) });

// ---- the chain
const chainId = BigInt(await rpc.call<Hex>("eth_chainId", []));
check("chain id", chainId === BigInt(ELYSIUM.id), `${chainId}`);
const arbos = BigInt(await call(ELYSIUM_NITRO.arbSys, "0x051038f2")) - 55n;
check("ArbOS version", arbos >= 61n, `${arbos}`);
const head = await rpc.call<{ number: Hex; timestamp: Hex; baseFeePerGas: Hex }>("eth_getBlockByNumber", ["latest", false]);
const SPAN = 20_000n;
const back = await rpc.call<{ timestamp: Hex }>("eth_getBlockByNumber", [hex(BigInt(head.number) - SPAN), false]);
const blockTime = Number(BigInt(head.timestamp) - BigInt(back.timestamp)) / Number(SPAN);
check("block time", blockTime > 0 && blockTime < 0.5, `${blockTime.toFixed(3)} s over the last ${SPAN} blocks`);
const minGas = BigInt(await call(ELYSIUM_NITRO.arbGasInfo, "0xf918379a"));
check("minimum base fee", minGas === ELYSIUM.minBaseFeeWei, `${Number(minGas) / 1e9} gwei (ArbGasInfo)`);
const fees: bigint[] = [];
for (let i = 0n; i < 24n; i++) {
  const b = await rpc.call<{ baseFeePerGas: Hex }>("eth_getBlockByNumber", [hex(BigInt(head.number) - i * 25_000n), false]);
  fees.push(BigInt(b.baseFeePerGas));
}
fees.sort((a, b) => (a < b ? -1 : 1));
const gwei = (w: bigint) => (Number(w) / 1e9).toFixed(4);
check("base fee, 24 samples over ~1 day", fees[0]! >= minGas, `min ${gwei(fees[0]!)}, median ${gwei(fees[12]!)}, max ${gwei(fees[23]!)} gwei`);
const fh = await rpc.call<{ reward: Hex[][] }>("eth_feeHistory", ["0x400", "latest", [50, 95]]);
const tips = fh.reward.map((r) => BigInt(r[1]!)).sort((a, b) => (a < b ? -1 : 1));
check("priority fees, last 1,024 blocks", true, `p95 of blocks' p95 tip: ${gwei(tips[Math.floor(tips.length * 0.95)] ?? 0n)} gwei`);

// ---- contract limits (creation simulations)
const runtime = (n: number): Hex => `0x62${n.toString(16).padStart(6, "0")}6000f3`;
const initcode = (n: number): Hex => `0x60006000f3${"00".repeat(n - 5)}`;
check("runtime limit", (await createError(runtime(24_576))) === null && (await createError(runtime(24_577))) !== null, "24,576 bytes deploy, 24,577 do not");
check("initcode limit", (await createError(initcode(49_152))) === null && (await createError(initcode(49_153))) !== null, "49,152 bytes deploy, 49,153 do not");

// ---- code at every configured address
const addresses: [string, Address][] = [
  ["Multicall3", ELYSIUM_INFRA.multicall3],
  ["CreateX", ELYSIUM_INFRA.createX],
  ["Permit2", ELYSIUM_INFRA.permit2],
  ["Safe 1.4.1 singleton", ELYSIUM_INFRA.safe.singletonL2v141],
  ["Safe 1.4.1 proxy factory", ELYSIUM_INFRA.safe.proxyFactoryV141],
  ["Safe 1.4.1 fallback handler", ELYSIUM_INFRA.safe.compatibilityFallbackHandlerV141],
  ["Safe 1.4.1 MultiSendCallOnly", ELYSIUM_INFRA.safe.multiSendCallOnlyV141],
  ["WHYPE", ELYSIUM_TOKENS.whype],
  ["EIP-2935 history", ELYSIUM_NITRO.blockHashHistory],
  ["Montra registry", MONTRA.registry],
  ["Montra's PoolManager", MONTRA.poolManager],
  ["Montra's launch hook", MONTRA.hook],
];
for (const [name, a] of addresses) {
  const code = await rpc.call<Hex>("eth_getCode", [a, "latest"]);
  check(`code: ${name}`, code.length > 2, `${(code.length - 2) / 2} bytes at ${a}`);
}

// ---- the header's hash, three ways
const pair = await latestPair(rpc);
let headerOk = true;
try {
  encodeHeader(pair.b);
} catch {
  headerOk = false;
}
const n = BigInt(pair.b.number);
const viaArbSys = await call(ELYSIUM_NITRO.arbSys, `0x2b407a82${pad(hex(n)).slice(2)}` as Hex);
const viaHistory = await call(ELYSIUM_NITRO.blockHashHistory, pad(hex(n)));
check("header RLP hashes to the block hash", headerOk, `block ${n}: the 16 London fields`);
check("ArbSys.arbBlockHash = block hash", viaArbSys.toLowerCase() === pair.b.hash.toLowerCase(), viaArbSys);
check("EIP-2935 history = block hash", viaHistory.toLowerCase() === pair.b.hash.toLowerCase(), viaHistory);

// ---- Montra
const pm = await registryGet("poolManager");
check("Montra's registry names the configured PoolManager", pm.toLowerCase() === MONTRA.poolManager.toLowerCase(), pm);
const hooks = decodeFunctionResult({ abi: REGISTRY_ABI, functionName: "hooks", data: await call(MONTRA.registry, encodeFunctionData({ abi: REGISTRY_ABI, functionName: "hooks" })) });
check("Montra's known hooks", hooks.length > 0, hooks.join(", "));
// the burn's house pool key names MONTRA.hook (contracts/script/LaunchConfig.sol MONTRA_HOOK), so the registry must too
check("Montra's registry names the configured hook", hooks.some((h) => h.toLowerCase() === MONTRA.hook.toLowerCase()), MONTRA.hook);
const hook: Address = MONTRA.hook;
const hookCall = <F extends "poolKey" | "quoteOf" | "currentBuyFeeRate" | "poolConfig">(functionName: F, id: Hex, block: Hex | "latest" = "latest") =>
  call(hook, encodeFunctionData({ abi: HOOK_ABI, functionName, args: [id] } as never), block).then((data) => decodeFunctionResult({ abi: HOOK_ABI, functionName, data } as never));

/** The busiest graduated pool quoted in native HYPE over the last 2,000 blocks, unless --pool names one. */
async function pickPool(): Promise<Hex> {
  if (opts.pool) return opts.pool as Hex;
  const logs = await rpc.call<{ topics: Hex[] }[]>("eth_getLogs", [{ address: hook, topics: [FEE_ACCRUED], fromBlock: hex(BigInt(head.number) - 2_000n), toBlock: head.number }]);
  const count = new Map<Hex, number>();
  for (const l of logs) count.set(l.topics[1]!, (count.get(l.topics[1]!) ?? 0) + 1);
  for (const [id] of [...count].sort((a, b) => b[1] - a[1])) {
    const quote = (await hookCall("quoteOf", id)) as Address;
    const cfg = (await hookCall("poolConfig", id)) as { stage: number };
    if (BigInt(quote) === 0n && cfg.stage >= 2) return id;
  }
  throw new Error("no graduated HYPE-quoted Montra pool traded in the last 2,000 blocks");
}
const id = await pickPool();
const key = (await hookCall("poolKey", id)) as PoolKey;
check("the pool key hashes to its id", poolId(key).toLowerCase() === id.toLowerCase(), `${id}: currency0 ${key.currency0}, fee ${toHex(key.fee)}, tick spacing ${key.tickSpacing}, hook ${key.hooks}`);
check("the pool is quoted in native HYPE as currency0", BigInt(key.currency0) === 0n, key.currency0);
const rate = (await hookCall("currentBuyFeeRate", id)) as bigint;
const cfg = (await hookCall("poolConfig", id)) as { totalFeePips: number; lpFeePips: number; earlyBuyFeeUntil: number };
check("Montra's buy fee is in pips (1e6 = 100%)", rate === BigInt(cfg.totalFeePips) && rate <= 100_000n, `currentBuyFeeRate ${rate} = totalFeePips ${cfg.totalFeePips} (LP part ${cfg.lpFeePips})`);

// ---- the burn's price path: slot0 at keccak(poolId, 6), proven from the header
const proof = await proveSlot0(rpc, key, pair.tau, pair.b, pair.next, nodeHeaders, MONTRA.poolManager);
check("slot0 proven at the pools slot (6)", proof.sqrtPriceX96 > 0n, `block ${proof.blockNumber}, tick ${proof.tick}, sqrtPriceX96 ${proof.sqrtPriceX96}`);
const lens = await registryGet("lens");
const view = decodeFunctionResult({ abi: LENS_ABI, functionName: "poolView", data: await call(lens, encodeFunctionData({ abi: LENS_ABI, functionName: "poolView", args: [hook, id] }), hex(proof.blockNumber)) });
check("the proven slot0 is what Montra's lens reads", view.sqrtPriceX96 === proof.sqrtPriceX96 && view.tick === proof.tick, `lens ${lens} at block ${proof.blockNumber}: tick ${view.tick}`);
const reach = BigInt(head.number) - 20_000n;
let deepOk = true;
try {
  await rpc.call("eth_getProof", [MONTRA.poolManager, [], hex(reach)]);
} catch {
  deepOk = false;
}
check("eth_getProof 20,000 blocks back", deepOk, `block ${reach}`);

// ---- the PoolManager's build: Elysium's and Robinhood Chain's runtime code, each with its own address masked
const mask = (code: Hex, self: Address) => code.toLowerCase().replaceAll(self.slice(2).toLowerCase(), "0".repeat(40));
const elyCode = await rpc.call<Hex>("eth_getCode", [MONTRA.poolManager, "latest"]);
let sameBuild = "Robinhood Chain's endpoint did not answer";
let buildOk = false;
try {
  const rhCode = await rh.call<Hex>("eth_getCode", [UNISWAP.v4.poolManager, "latest"]);
  buildOk = keccak256(mask(elyCode, MONTRA.poolManager) as Hex) === keccak256(mask(rhCode, UNISWAP.v4.poolManager as Address) as Hex);
  sameBuild = buildOk ? "byte for byte Robinhood Chain's, apart from its own address" : `differs from Robinhood Chain's (${(elyCode.length - 2) / 2} vs ${(rhCode.length - 2) / 2} bytes)`;
} catch {
  /* reported below */
}
check("PoolManager build", buildOk, sameBuild);

if (opts.record) {
  mkdirSync(opts.record, { recursive: true });
  const file = join(opts.record, `${proof.blockNumber}.json`);
  const fixture = {
    description: "Elysium mainnet header and eth_getProof output for a Montra pool's slot0. Written by scripts/elysium/probe.ts --record.",
    chainId: Number(chainId),
    recordedAt: new Date().toISOString(),
    block: { number: Number(proof.blockNumber), hash: pair.b.hash, tau: proof.tau, headerRlp: proof.headerB, next: { number: Number(BigInt(pair.next.number)), hash: pair.next.hash, headerRlp: proof.headerNext } },
    poolManager: { address: MONTRA.poolManager, stateRoot: proof.stateRoot, storageRoot: proof.storageRoot, accountProof: proof.accountProof },
    pool: { poolId: id, key: { ...key, fee: Number(key.fee) }, slot0Proof: proof.slot0Proof, sqrtPriceX96: proof.sqrtPriceX96.toString(), tick: proof.tick, buyFeePips: Number(rate) },
  };
  writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${file}`);
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length} of ${checks.length} checks pass (${endpoint.name})`);
process.exit(failed.length ? 1 : 0);
