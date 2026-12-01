#!/usr/bin/env bun
// The burn's emergency stop (docs/decisions.md, "BurnVault batches on Elysium"; the Robinhood Chain line's runbook,
// section 12.6, for chain 4663; C3a verify-f3 VF3-2): it reads the BurnVault and writes the one-call Safe batch,
// schedule(BurnVault.setBurner(0)), that `safe.ts batch` checks before the Ledger is asked. Once executed, every
// buyAndBurn reverts NoBurner; the vault keeps its coin, token, price source and maxSpend, and a burner batch names a
// burner again (on Elysium a new burner batch, on chain 4663 a switch-on without setToken). It sends nothing; without
// --write it writes nothing.
//
// usage: bun scripts/sagitta-burn-stop.ts [--chain 99901|99801|4663] [--rpc <url>] [--write] [--out <dir>]
//
//   --chain defaults to Elysium mainnet, 99901: this line's (chain 4663's mode is dormant here, docs/decisions.md).
//   The salt is opSalt("sagitta.burn.stop", [payload], bump) at the first bump the timelock has not done. With --write:
//   <out>/burn-stop.safe.json (out: DEPLOY_DIR's <chain>).
//
// Environment: on Elysium (99901, the default, or its testnet 99801) the deployment record (safe.ts's: packages/config's
// <chain>.json, ELYSIUM_RECORD_FILE over it, or DEPLOY_DIR's core.json while it is pending), ELYSIUM_SAFE_ADDRESS (the
// record's Safe) and ELYSIUM_RPC_URL or ELYSIUM_TESTNET_RPC_URL (never printed; else Kinetiq's public endpoint). On
// chain 4663 RH_RPC_URL (never printed; else the official endpoint) and DEPLOY_DIR (as Deploy.s.sol's: the directory
// under contracts/ holding 4663/core.json; default "deployments").

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getAddress, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import type { OpRef } from "./staging/lib/batch";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { chainFlag, connectStaging, fail, hostOf, isElysium, rpcFor } from "./staging/lib/chain";
import { outputDir, parseCore, readGoverned, type Governed } from "./staging/lib/files";
import { burnStopBatchJson, burnStopSalt } from "./lib/switch-on";

const ABI = parseAbi([
  "function symbol() view returns (string)",
  "function token() view returns (address)",
  "function burner() view returns (address)",
  "function getMinDelay() view returns (uint256)",
  "function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);

const { values: v } = parseArgs({
  args: Bun.argv.slice(2),
  options: { chain: { type: "string" }, rpc: { type: "string" }, write: { type: "boolean", default: false }, out: { type: "string" } },
  strict: true,
});

let chainId: number;
try {
  chainId = chainFlag(v.chain ?? String(ELYSIUM.id), [ELYSIUM.id, ELYSIUM_TESTNET.id, 4663]);
} catch (err) {
  fail((err as Error).message);
}
const coin = isElysium(chainId) ? "HYPE" : "ETH";
const s = await connectStaging(rpcFor(chainId, v.rpc), chainId);
const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
  s.client.readContract({ address, abi: ABI, functionName, args } as never) as Promise<T>;

// the governed core: Elysium's record (safe.ts's own read), or chain 4663's core.json
let g: Governed;
if (isElysium(chainId)) g = await readGoverned(chainId);
else {
  const coreFile = `${outputDir(4663)}/core.json`;
  const coreRaw = (await Bun.file(coreFile).exists()) ? ((await Bun.file(coreFile).json()) as Record<string, unknown>) : fail(`${coreFile} does not exist (DEPLOY_DIR)`);
  g = parseCore(coreRaw, 4663);
}
if (!g.burnVault) fail(`chain ${chainId}'s record names no BurnVault`);
const burnVault = g.burnVault;
console.log(`chain ${chainId}${s.anvil ? " (anvil fork)" : ""} at ${hostOf(s.url)}; ${v.write ? "writes the batch file" : "dry run: nothing is written"}; nothing is sent`);

const [token, burner] = await Promise.all([read<Address>(burnVault, "token"), read<Address>(burnVault, "burner")]);
if (getAddress(burner) === zeroAddress) fail("the BurnVault has no burner: burns are already off");
const symbol = await read<string>(token, "symbol").catch(() => "?");
console.log(`BurnVault ${burnVault}: token ${symbol} ${getAddress(token)}, burner ${getAddress(burner)}`);

const delay = await read<bigint>(g.timelock, "getMinDelay");
const now = (await s.client.getBlock()).timestamp;
const opState = async (op: OpRef) => {
  const opId = await read<Hex>(g.timelock, "hashOperation", [op.target, 0n, op.payloads[0]!, zeroHash, op.salt]);
  const ts = await read<bigint>(g.timelock, "getTimestamp", [opId]);
  return { id: opId, state: ts === 0n ? ("unset" as const) : ts === 1n ? ("done" as const) : ts <= now ? ("ready" as const) : ("pending" as const) };
};
const salt = await burnStopSalt(burnVault, opState).catch((err: Error) => fail(err.message));
console.log(`  schedule on the BurnVault: setBurner(0), delay ${delay} s, salt ${salt.salt} (bump ${salt.bump}), operation ${salt.id}`);
if (salt.state !== "unset") console.log(`  note: this operation is already ${salt.state} on the timelock: execute it once ready (safe.ts batch-execute)`);
if (!v.write) {
  console.log("\nDry run: nothing was written. With --write it writes burn-stop.safe.json.");
  process.exit(0);
}
const out = resolve(v.out ?? outputDir(chainId));
mkdirSync(out, { recursive: true });
const file = `${out}/burn-stop.safe.json`;
await Bun.write(file, burnStopBatchJson({ chainId, timelock: g.timelock, burnVault, delay, symbol, createdAt: Date.now(), bump: salt.bump }));
console.log(`  wrote ${file}`);
console.log("\nNext, from contracts/ (one Ledger signature; safe.ts checks the call on chain first):");
console.log(`  bun ../scripts/staging/safe.ts batch --chain ${chainId} --file ${file}`);
console.log(`  # after ${delay} s: bun ../scripts/staging/safe.ts batch-execute --chain ${chainId} --file ${file}`);
console.log(`  (the vault keeps its ${coin}; a burner batch names a burner again)`);
