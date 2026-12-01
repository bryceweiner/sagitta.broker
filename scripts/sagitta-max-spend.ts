#!/usr/bin/env bun
// A later change of the burn's maxSpend (docs/decisions.md, "BurnVault batches on Elysium"; the Robinhood Chain line's
// runbook, section 12.5, for chain 4663; C3a verify-f2 VF2-3): it reads the switched-on BurnVault, values the locked
// depth of its token's pool at the higher of the live sqrtP and the proven one (the pool oracle's newest reading and
// the price source's freshSqrtP: the lower depth, so a live value only lowers it), and writes the one-call Safe batch,
// schedule(BurnVault.setMaxSpend(m)), that `safe.ts batch` checks against the same bound before the Ledger is asked. It
// sends nothing; without --write it writes nothing.
//
// usage: bun scripts/sagitta-max-spend.ts [--chain 99901|99801|4663] [--rpc <url>] [--wei <maxSpend>] [--write] [--out <dir>]
//
//   --chain defaults to Elysium mainnet, 99901: this line's (chain 4663's mode is dormant here, docs/decisions.md).
//   The locked depth: on Elysium (99901, or its testnet 99801) the house token's Montra pool's locked seed in HYPE
//   (@sagitta/sdk montraDepth: inside the seed capped by the active liquidity, the seed itself at its upper tick before
//   the first buy, 0 outside it), the pool checked against Montra's hook and its live price read from the PoolManager;
//   on chain 4663 the Pons locker's full-range position in ETH (lib/house.ts lockedDepth).
//   m is the suggestion, 80% of the rule's bound: min(0.12% of the depth, the cap, the vault's ceiling) (on Elysium the
//   vault's ceiling alone, montraSpendSuggestion), rounded down to a micro-unit, or --wei, refused above the bound
//   itself (0.15%) and when it equals the current maxSpend. The salt is opSalt("sagitta.burn.setMaxSpend", [payload],
//   bump) at the first bump the timelock has not done. With --write: <out>/max-spend.safe.json (out: DEPLOY_DIR's
//   <chain>).
//
// Environment: on chain 4663 RH_RPC_URL (never printed; else the official endpoint) and DEPLOY_DIR (as Deploy.s.sol's:
// the directory under contracts/ holding 4663/core.json; default "deployments"). On Elysium the deployment record
// (safe.ts's: packages/config's <chain>.json, ELYSIUM_RECORD_FILE over it, or DEPLOY_DIR's core.json while it is
// pending), ELYSIUM_SAFE_ADDRESS (the record's Safe) and ELYSIUM_RPC_URL or ELYSIUM_TESTNET_RPC_URL (never printed; else
// Kinetiq's public endpoint).

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { UNISWAP, type PoolKey } from "@sagitta/config";
import { ELYSIUM, MONTRA } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { MONTRA_HOOK_ABI, montraDepth, montraPoolKey, montraSpendRule, montraSpendSuggestion } from "@sagitta/sdk";
import { getAddress, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import type { OpRef } from "./staging/lib/batch";
import { chainFlag, connectStaging, fail, hostOf, isElysium, rpcFor } from "./staging/lib/chain";
import { outputDir, parseCore, readGoverned, type Governed } from "./staging/lib/files";
import { depthSqrtP, eth, HOUSE_ABI, lockedDepth, MAX_SPEND_BPS, MAX_SPEND_CAP, MAX_SPEND_SUGGEST_BPS, maxSpendRule, maxSpendSuggestion } from "./lib/house";
import { maxSpendBatchJson, maxSpendSalt } from "./lib/switch-on";
import { decodeV4Slot0, poolId, v4Slots } from "./lib/v4";

const ABI = parseAbi([
  "function symbol() view returns (string)",
  "function token() view returns (address)",
  "function priceSource() view returns (address)",
  "function burner() view returns (address)",
  "function maxSpend() view returns (uint256)",
  "function maxSpendCeiling() view returns (uint256)",
  "function canonicalV4(address coin) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool designated)",
  "function oracleOf(bytes32 poolId) view returns (address)",
  "function getMinDelay() view returns (uint256)",
  "function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);

const { values: v } = parseArgs({
  args: Bun.argv.slice(2),
  options: { chain: { type: "string" }, rpc: { type: "string" }, wei: { type: "string" }, write: { type: "boolean", default: false }, out: { type: "string" } },
  strict: true,
});

let chainId: number;
try {
  chainId = chainFlag(v.chain ?? String(ELYSIUM.id), [ELYSIUM.id, ELYSIUM_TESTNET.id, 4663]);
} catch (err) {
  fail((err as Error).message);
}
const elysium = isElysium(chainId);
/** Wei in the chain's coin, for the printed words. */
const coin = (wei: bigint) => (elysium ? eth(wei).replace(/ ETH$/, " HYPE") : eth(wei));
const s = await connectStaging(rpcFor(chainId, v.rpc), chainId);
const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
  s.client.readContract({ address, abi: [...ABI, ...HOUSE_ABI], functionName, args } as never) as Promise<T>;
const tryRead = async <T>(address: Address, functionName: string, args: readonly unknown[] = []): Promise<T | null> => {
  try {
    return await read<T>(address, functionName, args);
  } catch {
    return null;
  }
};
const readMontra = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
  s.client.readContract({ address, abi: MONTRA_HOOK_ABI, functionName, args } as never) as Promise<T>;

// the governed core: Elysium's record (safe.ts's own read), or chain 4663's core.json
let g: Governed;
if (elysium) g = await readGoverned(chainId);
else {
  const coreFile = `${outputDir(4663)}/core.json`;
  const coreRaw = (await Bun.file(coreFile).exists()) ? ((await Bun.file(coreFile).json()) as Record<string, unknown>) : fail(`${coreFile} does not exist (DEPLOY_DIR)`);
  g = parseCore(coreRaw, 4663);
  if (!g.v4Factory) fail(`${coreFile} names no V4MarketFactory`);
}
if (!g.burnVault || !g.stateRoots) fail(`chain ${chainId}'s record names no BurnVault or V4StateRoots`);
const burnVault = g.burnVault;
const stateRoots = g.stateRoots;
console.log(`chain ${chainId}${s.anvil ? " (anvil fork)" : ""} at ${hostOf(s.url)}; ${v.write ? "writes the batch file" : "dry run: nothing is written"}; nothing is sent`);

// the vault, set up, and its token's pool
const [token, priceSource, burner, current, ceiling] = await Promise.all([
  read<Address>(burnVault, "token"),
  read<Address>(burnVault, "priceSource"),
  read<Address>(burnVault, "burner"),
  read<bigint>(burnVault, "maxSpend"),
  read<bigint>(burnVault, "maxSpendCeiling"),
]);
if ([token, priceSource, burner].some((a) => getAddress(a) === zeroAddress)) {
  fail(elysium ? "the BurnVault has no burn set up (no token, price source or burner): the launch setup names them, or a new burner batch after a burn stop" : "the BurnVault is not switched on yet: its first maxSpend comes with the switch-on (sagitta-switch-on.ts)");
}
const symbol = (await tryRead<string>(token, "symbol")) ?? "?";
let key: PoolKey;
if (elysium) {
  // the house token's Montra launch, as the deploy's _checkHouse holds it: the hook knows it and quotes native HYPE
  key = montraPoolKey(getAddress(token));
  const known = await readMontra<PoolKey>(MONTRA.hook as Address, "poolKey", [poolId(key)]).catch(() => null);
  if (!known || poolId(known) !== poolId(key)) fail(`Montra's hook knows no pool ${poolId(key)} for ${symbol}: the BurnVault's token is not a Montra launch against native HYPE`);
  const quote = await readMontra<Address>(MONTRA.hook as Address, "quoteOf", [poolId(key)]).catch(() => null);
  if (quote === null || getAddress(quote) !== zeroAddress) fail(`${symbol}'s Montra pool is not quoted in native HYPE`);
} else {
  const [k] = await read<readonly [PoolKey, boolean]>(g.v4Factory!, "canonicalV4", [token]).catch((err: Error) => fail(`canonicalV4 refuses ${token}: ${err.message.split("\n")[0]}`));
  key = { currency0: getAddress(k.currency0), currency1: getAddress(k.currency1), fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) };
  if (key.currency0 !== zeroAddress || key.currency1 !== getAddress(token)) fail(`${symbol}'s canonical pool is not paired with native ETH`);
}
const id = poolId(key);
const oracle = getAddress(await read<Address>(stateRoots, "oracleOf", [id]));
if (oracle === zeroAddress) fail(`V4StateRoots has no pool oracle for ${symbol}'s pool ${id}`);

// the depth at the higher of the live and the proven sqrtP
let live: bigint | null;
if (elysium) {
  const w = await readMontra<Hex>(MONTRA.poolManager as Address, "extsload", [v4Slots(id).slot0]).catch(() => null);
  const sp = w ? decodeV4Slot0(BigInt(w)).sqrtPriceX96 : 0n;
  live = sp > 0n ? sp : null;
} else {
  const slot0 = await tryRead<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, "getSlot0", [id]);
  live = slot0 && slot0[0] > 0n ? slot0[0] : null;
}
const newest = await tryRead<readonly [boolean, number, number, bigint]>(oracle, "newest");
const fresh = await tryRead<bigint>(priceSource, "freshSqrtP");
const proven = [newest && newest[0] ? newest[3] : null, fresh && fresh > 0n ? fresh : null];
const at = depthSqrtP({ live, proven }) ?? fail(`${symbol}'s pool has no proven price (no oracle reading, freshSqrtP Stale): post one first`);
let depthWei: bigint;
let depthWords: string;
let bound: bigint;
let suggested: bigint;
const pct = (bps: bigint) => `${Number(bps) / 100}%`;
if (elysium) {
  const d = await montraDepth(readMontra, MONTRA.poolManager as Address, key, at).catch((err: Error) => fail(`${symbol}'s Montra seed could not be read: ${err.message.split("\n")[0]}`));
  depthWei = d.depthWei;
  depthWords = `its Montra pool's locked seed, the price ${d.inRange ? "inside the seed" : d.atTop ? "at the seed's top, before the first buy, which crosses into it at once" : "outside the seed, where no burn fits the 15 bp cap"}`;
  bound = montraSpendRule(depthWei, ceiling);
  suggested = montraSpendSuggestion(depthWei, ceiling);
} else {
  const d = await lockedDepth(read, getAddress(token), key, at);
  depthWei = d.depthWei;
  depthWords = `position ${d.tokenId}`;
  bound = maxSpendRule(depthWei, ceiling);
  suggested = maxSpendSuggestion(depthWei, ceiling);
}
const cap = elysium ? "the ceiling" : `${eth(MAX_SPEND_CAP)}, the ceiling`;
console.log(`${symbol} ${getAddress(token)}: pool ${id}, oracle ${oracle}, price source ${getAddress(priceSource)}`);
console.log(`  sqrtP: live ${live ?? "unread"}, the oracle's newest ${proven[0] ?? "none"}, freshSqrtP ${proven[1] ?? "Stale"}; valued at ${at} (the higher: the lower depth)`);
console.log(`  locked ${elysium ? "HYPE" : "ETH"} depth: ${coin(depthWei)} (${depthWords}); ceiling ${coin(ceiling)}`);
console.log(`  the rule's bound: ${coin(bound)} (min(${pct(MAX_SPEND_BPS)} of the depth, ${cap}): safe.ts batch refuses above it)`);
console.log(`  suggested maxSpend: ${coin(suggested)} (${suggested} wei; min(${pct(MAX_SPEND_SUGGEST_BPS)} of the depth, ${cap}))`);
console.log(`  current maxSpend: ${coin(current)} (${current} wei)`);

let m = suggested;
if (v.wei !== undefined) {
  if (!/^[0-9]+$/.test(v.wei)) fail("--wei takes a whole number of wei");
  m = BigInt(v.wei);
}
if (m === 0n) fail(`maxSpend 0 leaves nothing to burn (to stop burns: scripts/sagitta-burn-stop.ts${elysium ? ` --chain ${chainId}` : ", the runbook's 12.6"})`);
if (m > bound) fail(`maxSpend ${coin(m)} is above the rule's bound ${coin(bound)}`);
if (m === current) fail(`maxSpend is already ${coin(m)}: nothing to change`);

const delay = await read<bigint>(g.timelock, "getMinDelay");
const now = (await s.client.getBlock()).timestamp;
const opState = async (op: OpRef) => {
  const opId = await read<Hex>(g.timelock, "hashOperation", [op.target, 0n, op.payloads[0]!, zeroHash, op.salt]);
  const ts = await read<bigint>(g.timelock, "getTimestamp", [opId]);
  return { id: opId, state: ts === 0n ? ("unset" as const) : ts === 1n ? ("done" as const) : ts <= now ? ("ready" as const) : ("pending" as const) };
};
const salt = await maxSpendSalt(burnVault, m, opState).catch((err: Error) => fail(err.message));
console.log(`  schedule on the BurnVault ${burnVault}: setMaxSpend(${m}) ${coin(m)}, delay ${delay} s, salt ${salt.salt} (bump ${salt.bump}), operation ${salt.id}`);
if (salt.state !== "unset") console.log(`  note: this operation is already ${salt.state} on the timelock: execute it once ready (safe.ts batch-execute), or cancel it first`);
if (!v.write) {
  console.log("\nDry run: nothing was written. With --write it writes max-spend.safe.json.");
  process.exit(0);
}
const out = resolve(v.out ?? outputDir(chainId));
mkdirSync(out, { recursive: true });
const file = `${out}/max-spend.safe.json`;
await Bun.write(file, maxSpendBatchJson({ chainId, timelock: g.timelock, burnVault, delay, maxSpend: m, symbol, createdAt: Date.now(), bump: salt.bump, unit: elysium ? "HYPE" : "ETH" }));
console.log(`  wrote ${file}`);
console.log("\nNext, from contracts/ (one Ledger signature; safe.ts checks the call on chain first):");
console.log(`  bun ../scripts/staging/safe.ts batch --chain ${chainId} --file ${file}`);
console.log(`  # after ${delay} s: bun ../scripts/staging/safe.ts batch-execute --chain ${chainId} --file ${file}`);
