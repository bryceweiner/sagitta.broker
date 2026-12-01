#!/usr/bin/env bun
// Switches on $SAGITTA once its contract address exists (docs/runbooks/mainnet.md, section 12): it checks the coin,
// deploys what its burn needs, lists its market on version 2, records it in packages/config, sizes maxSpend, and writes
// the one Safe batch that points the BurnVault at it. A dry run by default: it reads, proves and simulates, and sends
// nothing until --send.
//
// usage: bun scripts/sagitta-switch-on.ts --ca <address> [--rpc <url>] [--from <address> | --send --account <keystore>]
//                                         [--out <dir>] [--config <sagitta.json>] [--fork [--anvil-account <n>]]
//
//   0. The record (packages/config/src/sagitta.json, or --config): no token, or this same token (the launch-day step,
//      scripts/sagitta-token.ts, §12.0, writes it alone; an earlier switch-on's market is kept). Another token stops it.
//   1. The coin: code; not blocked on the Registry; a graduated Pons V2 launch on stack A or B with a native-ETH pair,
//      by the V4MarketFactory's own probes (canonicalV4: phase PoolCreated, ETH pair, the stack's tick spacing, the
//      hook's registration of that very pool); its pool initialized; the BurnVault's token unset or already this coin.
//   2. Its V4PoolOracle through V4StateRoots.deployPoolOracle (unless it exists), V4BurnPrice(oracle) and
//      V4Burner(BurnVault, PoolManager, price source), each from contracts/out (forge build at the deployed commit:
//      it first compares core.json's BurnVault and V4StateRoots with contracts/out, immutables masked, and V4BurnPrice's
//      and V4Burner's solc metadata source hashes with the ones core.json recorded at deploy, lib/build.ts).
//   3. The $SAGITTA market: createV4Market with a fresh proof of the pool's last second posted first in the same
//      transaction (lib/prove.ts; the seed), salts bound to the sender.
//   4. packages/config/src/sagitta.json: the token and what was deployed for it (the token-only record grows into this).
//   5. maxSpend: the suggestion, 80% of the rule's bound: min(0.12% of the ETH locked full range in the pool by the Pons
//      locker, valued at the higher of the proven seed price and the live one (the lower depth); the cap (MAX_SPEND_CAP); the vault's
//      ceiling), rounded down to a micro-ether
//      (lib/house.ts maxSpendSuggestion). The bound itself, 0.15%, is printed beside it: safe.ts refuses above it.
//   6. <out>/switch-on.safe.json: scheduleBatch on the BurnVault (setToken unless set, setPriceSource, setBurner,
//      setMaxSpend), printed call by call, under the switch-on's salt at the first bump the timelock has not done (a
//      switch-on run again with the same calls gets a fresh salt); sign it with `safe.ts batch`, which checks every
//      call on chain again.
//
// A dry run predicts the deployment addresses from the sender's nonce (--from, else DEPLOYER_ADDRESS), proves the pool's
// last second and simulates the listing with that proof, prints the batch it would write, and writes nothing.
//
// Environment: RH_RPC_URL (never printed; else the official endpoint), DEPLOY_DIR (as Deploy.s.sol's: the directory
// under contracts/ holding 4663/core.json; default "deployments"), DEPLOYER_ADDRESS (a dry run's sender).
// --fork (an anvil fork of chain 4663 only, for the rehearsal): proofs through the fork's hash source at 0x64
// (lib/fork-proof.ts), and anvil's development account --anvil-account (default 4) as the sender.

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { PONS, UNISWAP, parseHouseToken, type PoolKey } from "@sagitta/config";
import {
  concat,
  decodeEventLog,
  encodeAbiParameters,
  getAddress,
  getContractAddress,
  isAddress,
  parseAbi,
  zeroAddress,
  zeroHash,
  type Abi,
  type Account,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import type { OpRef } from "./staging/lib/batch";
import { buildMismatch, buildProbes, type RuntimeArtifact } from "./staging/lib/build";
import { connectStaging, anvilAccount, fail, hostOf, rpcFor, wallet } from "./staging/lib/chain";
import { CONTRACTS, outputDir, parseCore, REPO } from "./staging/lib/files";
import { keystoreAccount } from "./staging/lib/keys";
import { forkHeaders } from "./lib/fork-proof";
import { depthSqrtP, eth, HOUSE_ABI, lockedDepth, MAX_SPEND_BPS, MAX_SPEND_CAP, MAX_SPEND_SUGGEST_BPS, maxSpendRule, maxSpendSuggestion } from "./lib/house";
import { latestPair, nodeHeaders, proveSlot0, rootProof, type ProofRpc, type V4Proof } from "./lib/prove";
import { switchOnBatchJson, switchOnPayloads, switchOnPrior, switchOnSalt, type SwitchOn } from "./lib/switch-on";
import { poolId } from "./lib/v4";

const ABI = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function coinBlocked(address token) view returns (bool)",
  "function listed(address coin) view returns (bool)",
  "function proofFee() view returns (uint256)",
  "function canonicalV4(address coin) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool designated)",
  "function seedWei() view returns (uint256)",
  "function createV4Market(address coin, bytes32 upSalt, bytes32 downSalt, (uint32 tau, bytes headerB, bytes headerNext, bytes[] accountProof) rootProof, bytes[] slot0Proof) payable returns (address market, address upToken, address downToken)",
  "function poolOracle((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key) view returns (address)",
  "function oracleOf(bytes32 poolId) view returns (address)",
  "function deployPoolOracle((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key) returns (address)",
  "function token() view returns (address)",
  "function maxSpendCeiling() view returns (uint256)",
  "function gridFee() view returns (uint256)",
  "function getMinDelay() view returns (uint256)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
  "error NotGraduated(address coin, uint256 phase)",
  "error BadStack(address coin)",
  "error HookNotRegistered(bytes32 poolId)",
  "error QuoteNotListable(address quote)",
  "error NoPool()",
  "error PonsProbeFailed(address target)",
]);

const { values: v } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    ca: { type: "string" },
    rpc: { type: "string" },
    send: { type: "boolean", default: false },
    account: { type: "string" },
    out: { type: "string" },
    config: { type: "string" },
    fork: { type: "boolean", default: false },
    "anvil-account": { type: "string" },
    from: { type: "string" },
  },
  strict: true,
});

if (!v.ca || !isAddress(v.ca) || /^0x0{40}$/.test(v.ca)) fail("--ca <address>: $SAGITTA's contract address");
const CA = getAddress(v.ca);
const s = await connectStaging(rpcFor(4663, v.rpc), 4663);
if (v.fork && !s.anvil) fail("--fork is for an anvil fork of chain 4663 only (the rehearsal); this node is not anvil");
if (s.anvil && !v.fork) fail("this node is an anvil fork: pass --fork (its headers carry no state root; proofs go through the rehearsal's hash source)");
const rpc: ProofRpc = { call: (method, params) => s.client.request({ method: method as never, params: params as never }) as never };
const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
  s.client.readContract({ address, abi: [...ABI, ...HOUSE_ABI], functionName, args } as never) as Promise<T>;

const coreFile = `${outputDir(4663)}/core.json`;
const coreRaw = (await Bun.file(coreFile).exists()) ? ((await Bun.file(coreFile).json()) as Record<string, unknown>) : fail(`${coreFile} does not exist (DEPLOY_DIR)`);
const g = parseCore(coreRaw, 4663);
if (!g.burnVault || !g.v4Factory || !g.stateRoots) fail(`${coreFile} names no BurnVault, V4MarketFactory or V4StateRoots: the deploy before version 2`);
const out = resolve(v.out ?? outputDir(4663));
const configPath = resolve(v.config ?? `${REPO}packages/config/src/sagitta.json`);
console.log(`chain 4663${s.anvil ? " (anvil fork)" : ""} at ${hostOf(s.url)}; ${v.send ? "SENDING" : "dry run: nothing is sent or written"}`);
console.log(`core.json: Registry ${g.registry}, BurnVault ${g.burnVault}, V4StateRoots ${g.stateRoots}, V4MarketFactory ${g.v4Factory}`);

const step = (n: string) => console.log(`\n== ${n}`);

// ───────────────────────────── 0. the record ─────────────────────────────

step(`0. the record ${configPath}`);
const prior = await (async () => {
  const f = Bun.file(configPath);
  const prev: unknown = (await f.exists()) ? await f.json().catch(() => fail(`${configPath} is not JSON`)) : null;
  try {
    return switchOnPrior(prev, CA);
  } catch (err) {
    return fail((err as Error).message);
  }
})();
console.log(`  ${prior.note}`);

// ───────────────────────────── 1. the coin ─────────────────────────────

step(`1. the coin ${CA}`);
if ((await s.client.getCode({ address: CA })) === undefined) fail(`${CA} has no code`);
const symbol = await read<string>(CA, "symbol").catch(() => fail(`${CA} answers no symbol()`));
if (!/^[\x20-\x7e]{1,32}$/.test(symbol)) fail(`${CA}'s symbol is not 1 to 32 printable characters`);
if (await read<boolean>(g.registry, "coinBlocked", [CA])) fail(`${symbol} is blocked as a coin on the Registry: its market could not mint`);
let key: PoolKey;
try {
  const [k, designated] = await read<readonly [PoolKey, boolean]>(g.v4Factory, "canonicalV4", [CA]);
  key = { currency0: getAddress(k.currency0), currency1: getAddress(k.currency1), fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) };
  if (designated) console.log("  note: its pool is designated by a pin or an earlier binding");
} catch (err) {
  fail(`the V4MarketFactory refuses ${symbol}: ${(err as Error).message.split("\n").find((l) => /Error:|reverted/.test(l)) ?? (err as Error).message}`);
}
const stackIndex = PONS.v2.stacks.findIndex((st) => getAddress(st.hook) === key.hooks);
if (key.currency0 !== zeroAddress || key.currency1 !== CA || stackIndex < 0) fail(`${symbol}'s canonical pool is not (native ETH, ${symbol}) on a Pons V2 hook`);
const stack = stackIndex === 0 ? "A" : "B";
const id = poolId(key);
const [sp0] = await read<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, "getSlot0", [id]);
if (sp0 === 0n) fail(`${symbol}'s pool ${id} is not initialized`);
const vaultToken = getAddress(await read<Address>(g.burnVault, "token"));
if (vaultToken !== zeroAddress && vaultToken !== CA) fail(`the BurnVault's token is already ${vaultToken}, not ${symbol}: setToken is one-way`);
console.log(`  ${symbol}: a graduated Pons V2 coin on stack ${stack}, native-ETH pool ${id} (fee ${key.fee}, spacing ${key.tickSpacing}, hook ${key.hooks}), initialized; not blocked`);
console.log(`  BurnVault token: ${vaultToken === zeroAddress ? "unset (the batch sets it)" : `${symbol} already`}`);

// ───────────────────────────── 2-3. deployments and the listing ─────────────────────────────

const dryFrom = v.from ?? process.env.DEPLOYER_ADDRESS;
const sender: Account | Address = v.send
  ? v.fork
    ? anvilAccount(s, Number(v["anvil-account"] ?? 4))
    : await keystoreAccount(v.account ?? fail("--send needs --account <keystore>: the Foundry keystore account that pays (e.g. sagitta-deployer)"))
  : v.fork
    ? anvilAccount(s, Number(v["anvil-account"] ?? 4)).address
    : dryFrom && isAddress(dryFrom)
      ? getAddress(dryFrom)
      : fail("a dry run needs --from <address> or DEPLOYER_ADDRESS: the sender whose nonce predicts the addresses");
const from = typeof sender === "string" ? sender : sender.address;
const w = typeof sender === "string" ? null : wallet(s, sender);
const artifact = async (name: string): Promise<Hex> => {
  const f = Bun.file(`${CONTRACTS}out/${name}.sol/${name}.json`);
  if (!(await f.exists())) fail(`contracts/out/${name}.sol/${name}.json is missing: run forge build in contracts/ first`);
  return ((await f.json()) as { bytecode: { object: Hex } }).bytecode.object;
};
async function sent(label: string, hash: Hex): Promise<TransactionReceipt> {
  const r = await s.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") fail(`${label}: the transaction ${hash} reverted`);
  console.log(`  ${label}: ${r.gasUsed} gas (${hash})`);
  return r;
}
const forkSend = async (to: Address, data: Hex) => {
  const acct = typeof sender === "string" ? anvilAccount(s, Number(v["anvil-account"] ?? 4)) : sender;
  await sent("certify the child header at the fork's hash source", await wallet(s, acct).sendTransaction({ account: acct, chain: s.chain, to, data }));
};

step("2. the pool oracle, the price source and the burner");
{
  // the modules are built from contracts/out, and safe.ts rebuilds them from it: it must be the deployed commit's build
  const why = await buildMismatch(buildProbes(g), {
    code: (address) => s.client.getCode({ address }),
    async artifact(contract) {
      try {
        return (await Bun.file(`${CONTRACTS}out/${contract}.sol/${contract}.json`).json()) as RuntimeArtifact;
      } catch {
        return null;
      }
    },
  }, g.switchOnSources);
  if (why) fail(why);
  console.log("  contracts/out is the deployed build (core.json's BurnVault and V4StateRoots match it, immutables aside, and V4BurnPrice's and V4Burner's sources are the ones core.json recorded)");
}
let nonce = await s.client.getTransactionCount({ address: from, blockTag: "pending" });
let oracle = getAddress(await read<Address>(g.stateRoots, "oracleOf", [id]));
const predictedOracle = getAddress(await read<Address>(g.stateRoots, "poolOracle", [key]));
if (oracle === zeroAddress) {
  if (w) {
    await sent("V4StateRoots.deployPoolOracle", await w.writeContract({ account: sender as Account, chain: s.chain, address: g.stateRoots, abi: ABI, functionName: "deployPoolOracle", args: [key] }));
    oracle = getAddress(await read<Address>(g.stateRoots, "oracleOf", [id]));
  } else {
    const { result } = await s.client.simulateContract({ account: from, address: g.stateRoots, abi: ABI, functionName: "deployPoolOracle", args: [key] });
    oracle = getAddress(result);
    nonce++;
  }
  if (oracle !== predictedOracle) fail(`the oracle landed at ${oracle}, not V4StateRoots' prediction ${predictedOracle}`);
}
console.log(`  V4PoolOracle ${oracle}${w ? "" : " (predicted)"}`);
const deploy = async (name: string, args: Hex): Promise<Address> => {
  const data = concat([await artifact(name), args]);
  if (w) {
    const r = await sent(`deploy ${name}`, await w.sendTransaction({ account: sender as Account, chain: s.chain, data }));
    return getAddress(r.contractAddress ?? fail(`${name}: no contract address in the receipt`));
  }
  const at = getContractAddress({ from, nonce: BigInt(nonce++) });
  return at;
};
const priceSource = await deploy("V4BurnPrice", encodeAbiParameters([{ type: "address" }], [oracle]));
console.log(`  V4BurnPrice ${priceSource}${w ? "" : " (predicted from the sender's nonce)"}`);
const burner = await deploy("V4Burner", encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [g.burnVault, UNISWAP.v4.poolManager as Address, priceSource]));
console.log(`  V4Burner ${burner}${w ? "" : " (predicted from the sender's nonce)"}`);

step(`3. the ${symbol} market on version 2, its seed proven in the same transaction`);
const already = await read<boolean>(g.registry, "listed", [CA]);
let market: Address | null = null;
let proof: V4Proof;
{
  const { tau, b, next } = await latestPair(rpc);
  proof = await proveSlot0(rpc, key, tau, b, next, v.fork ? forkHeaders(rpc, forkSend) : nodeHeaders);
  console.log(`  proof of second ${tau} (block ${proof.blockNumber}): tick ${proof.tick}, sqrtPriceX96 ${proof.sqrtPriceX96}`);
}
if (already) {
  console.log(`  ${symbol} is already listed on the Registry: no second listing (sagitta.json keeps its market)`);
} else {
  const seed = await read<bigint>(g.v4Factory, "seedWei");
  const salt = (n: number) => `${from.toLowerCase()}${n.toString(16).padStart(24, "0")}` as Hex;
  const args = [CA, salt(1), salt(2), rootProof(proof), proof.slot0Proof] as const;
  if (w) {
    const r = await sent("createV4Market", await w.writeContract({ account: sender as Account, chain: s.chain, address: g.v4Factory, abi: ABI, functionName: "createV4Market", args, value: seed }));
    // MarketCreated's full ABI (its tuple) from the build, to find the market among the receipt's logs
    const factoryAbi = ((await Bun.file(`${CONTRACTS}out/V4MarketFactory.sol/V4MarketFactory.json`).json()) as { abi: Abi }).abi;
    for (const log of r.logs) {
      if (getAddress(log.address) !== g.v4Factory) continue;
      try {
        const e = decodeEventLog({ abi: factoryAbi, data: log.data, topics: log.topics }) as { eventName: string; args: { market?: Address } };
        if (e.eventName === "MarketCreated" && e.args.market) market = getAddress(e.args.market);
      } catch {
        // another event
      }
    }
    if (!market) fail("createV4Market emitted no MarketCreated");
    console.log(`  listed: ${market}, proof fee ${await read<bigint>(g.registry, "proofFee")} wei, seed ${seed} wei`);
  } else {
    const { result } = await s.client.simulateContract({ account: from, address: g.v4Factory, abi: ABI, functionName: "createV4Market", args, value: seed, stateOverride: [{ address: from, balance: 10n ** 18n }] });
    console.log(`  simulated: the listing would create ${result[0]} (salts ${salt(1)}, ${salt(2)})`);
  }
}

// ───────────────────────────── 4-6. the record, maxSpend and the batch ─────────────────────────────

step("4. maxSpend from the locked full-range depth");
// VF2-3: valued at the higher of the live sqrtP and the proven one, the lower depth (a live value only lowers it)
const [liveNow] = await read<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, "getSlot0", [id]);
const valueAt = depthSqrtP({ live: liveNow, proven: [proof.sqrtPriceX96] }) ?? fail("no proven price to value the locked depth at");
const depth = await lockedDepth(read, CA, key, valueAt);
const ceiling = await read<bigint>(g.burnVault, "maxSpendCeiling");
const bound = maxSpendRule(depth.depthWei, ceiling);
const maxSpend = maxSpendSuggestion(depth.depthWei, ceiling);
const pct = (bps: bigint) => `${Number(bps) / 100}%`;
console.log(`  the ${stack} locker ${depth.locker} holds position ${depth.tokenId}: liquidity ${depth.liquidity}, full range`);
console.log(`  valued at sqrtP ${valueAt}: the higher of the proven ${proof.sqrtPriceX96} and the live ${liveNow} (the lower depth)`);
console.log(`  locked ETH depth at that price: ${eth(depth.depthWei)}; ${pct(MAX_SPEND_BPS)} is ${eth((depth.depthWei * MAX_SPEND_BPS) / 10_000n)}; ceiling ${eth(ceiling)}`);
console.log(`  the rule's bound: ${eth(bound)} (${bound} wei; min(${pct(MAX_SPEND_BPS)} of the depth, ${eth(MAX_SPEND_CAP)}, the ceiling): safe.ts batch refuses a maxSpend above it)`);
console.log(`  suggested maxSpend: ${eth(maxSpend)} (${maxSpend} wei; min(${pct(MAX_SPEND_SUGGEST_BPS)} of the depth, ${eth(MAX_SPEND_CAP)}, the ceiling): 80% of the bound's ${pct(MAX_SPEND_BPS)}, for margin under the burner's 15 bp cap)`);
if (maxSpend === 0n) fail("the locked depth is too small for any spend");
// the burn pays for its own price (owner, 2026-11-08): each grid reading it uses earns its poster gridFee, once
const gridFee = await read<bigint>(g.burnVault, "gridFee");
console.log(`  grid fee: each of the four grid readings a burn uses pays its poster ${eth(gridFee)} (${gridFee} wei, fixed at deploy) from the vault, once: up to ${eth(4n * gridFee)} for the first burn, then about ${eth(gridFee)} a window while burns run every window`);

step("5. the record and the Safe batch");
const sw: SwitchOn = { ...(vaultToken === zeroAddress ? { token: CA } : {}), priceSource, burner, maxSpend };
const delay = await read<bigint>(g.timelock, "getMinDelay");
const payloads = switchOnPayloads(sw);
// the salt: the first bump whose operation the timelock has not done (the same calls run again get a fresh one)
const now = (await s.client.getBlock()).timestamp;
const opState = async (op: OpRef) => {
  const id = await read<Hex>(g.timelock, "hashOperationBatch", [op.payloads.map(() => op.target), op.payloads.map(() => 0n), [...op.payloads], zeroHash, op.salt]);
  const at = await read<bigint>(g.timelock, "getTimestamp", [id]);
  return { id, state: at === 0n ? ("unset" as const) : at === 1n ? ("done" as const) : at <= now ? ("ready" as const) : ("pending" as const) };
};
const switchSalt = await switchOnSalt(g.burnVault, payloads, opState).catch((err: Error) => fail(err.message));
const lines = [
  ...(sw.token ? [`setToken(${CA})  ${symbol}, one-way`] : []),
  `setPriceSource(${priceSource})  V4BurnPrice(oracle ${oracle})`,
  `setBurner(${burner})  V4Burner(BurnVault, PoolManager, ${priceSource})`,
  `setMaxSpend(${maxSpend})  ${eth(maxSpend)}`,
];
console.log(`  scheduleBatch on the BurnVault ${g.burnVault}, delay ${delay} s, salt ${switchSalt.salt} (bump ${switchSalt.bump}), operation ${switchSalt.id}:`);
lines.forEach((l, i) => console.log(`    ${i + 1}. ${l}\n       ${payloads[i]}`));
if (switchSalt.state !== "unset") {
  console.log(`  note: this very operation is already ${switchSalt.state} on the timelock: safe.ts batch will not schedule it again; execute it once ready (safe.ts batch-execute), or cancel it first`);
}
const record = {
  token: CA,
  symbol,
  stack,
  poolId: id,
  oracle,
  burnPrice: priceSource,
  burner,
  ...(market ? { market } : {}),
  maxSpend: maxSpend.toString(),
};
if (!w) {
  console.log(`\nDry run: nothing was sent or written${v.fork ? " (on the fork, but for the hash source's certification)" : ""}. With --send it writes ${configPath} and ${out}/switch-on.safe.json:`);
  console.log(`  ${JSON.stringify(record)}`);
  process.exit(0);
}
// keep a market an earlier run listed (the record held this token: step 0)
if (!market && prior.market) (record as Record<string, unknown>).market = prior.market;
parseHouseToken(record);
await Bun.write(configPath, `${JSON.stringify(record, null, 2)}\n`);
mkdirSync(out, { recursive: true });
const batchFile = `${out}/switch-on.safe.json`;
await Bun.write(batchFile, switchOnBatchJson({ chainId: 4663, timelock: g.timelock, burnVault: g.burnVault, delay, s: sw, symbol, createdAt: Date.now(), bump: switchSalt.bump }));
await Bun.write(`${out}/switch-on.json`, `${JSON.stringify({ ...record, priceSqrtX96: proof.sqrtPriceX96.toString(), tau: proof.tau, depthWei: depth.depthWei.toString(), lockedPosition: depth.tokenId.toString() }, null, 2)}\n`);
console.log(`  wrote ${configPath}`);
console.log(`  wrote ${batchFile}`);
console.log("\nNext, from contracts/ (one Ledger signature; safe.ts checks every call on chain first):");
console.log(`  bun ../scripts/staging/safe.ts batch --chain 4663 --file ${batchFile}`);
console.log(`  # after ${delay} s: bun ../scripts/staging/safe.ts batch-execute --chain 4663 --file ${batchFile}`);
