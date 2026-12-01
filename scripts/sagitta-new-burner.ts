#!/usr/bin/env bun
// Elysium's new burner batch (docs/decisions.md, "BurnVault batches on Elysium"): after contracts/script/NewBurner.s.sol
// has deployed a V4BurnPrice and a V4Burner for the BurnVault's house pool, it reads the vault and writes the one-call
// Safe batch, scheduleBatch([setPriceSource, setBurner, setMaxSpend]) on the BurnVault (no setToken: the launch setup set
// the token), that `safe.ts batch` checks before the Ledger is asked: both modules rebuilt from contracts/out byte for
// byte, the burner's skim plus its allowance under the floor discount, maxSpend within 0.15% of the house pool's Montra
// seed depth. It sends nothing; without --write it writes nothing.
//
// usage: bun scripts/sagitta-new-burner.ts --chain 99901 --price <V4BurnPrice> --burner <V4Burner> [--wei <maxSpend>]
//                                          [--rpc <url>] [--write] [--out <dir>]
//
//   --wei   maxSpend in wei (default the vault's current maxSpend; safe.ts batch refuses it above the bound, and
//           scripts/sagitta-max-spend.ts --chain 99901 prints a current value)
//   The salt is opSalt("sagitta.burn.switchOn", payloads, bump) at the first bump the timelock has not done. With
//   --write: <out>/new-burner.safe.json (out: DEPLOY_DIR's <chain>).
//
// Environment: the deployment record (safe.ts's: packages/config's 99901.json, ELYSIUM_RECORD_FILE over it, or
// DEPLOY_DIR's core.json while it is pending), ELYSIUM_SAFE_ADDRESS (the record's Safe) and ELYSIUM_RPC_URL (never
// printed; else Kinetiq's public endpoint).

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getAddress, isAddress, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { ELYSIUM } from "@sagitta/config/elysium";
import { chainFlag, connectStaging, fail, hostOf, rpcFor } from "./staging/lib/chain";
import { outputDir, readGoverned } from "./staging/lib/files";
import type { OpRef } from "./staging/lib/batch";
import { newBurnerBatchJson, switchOnPayloads, switchOnSalt } from "./lib/switch-on";

const ABI = parseAbi([
  "function symbol() view returns (string)",
  "function token() view returns (address)",
  "function burner() view returns (address)",
  "function priceSource() view returns (address)",
  "function maxSpend() view returns (uint256)",
  "function getMinDelay() view returns (uint256)",
  "function hashOperationBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) pure returns (bytes32)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);

const { values: v } = parseArgs({
  args: Bun.argv.slice(2),
  options: { chain: { type: "string" }, rpc: { type: "string" }, price: { type: "string" }, burner: { type: "string" }, wei: { type: "string" }, write: { type: "boolean", default: false }, out: { type: "string" } },
  strict: true,
});

let chainId: number;
try {
  chainId = chainFlag(v.chain ?? String(ELYSIUM.id), [ELYSIUM.id]);
} catch (err) {
  fail(`${(err as Error).message} (the testnet has no Montra, so no burn)`);
}
const price = v.price && isAddress(v.price) ? getAddress(v.price) : fail("--price <V4BurnPrice>: the address NewBurner.s.sol printed");
const burner = v.burner && isAddress(v.burner) ? getAddress(v.burner) : fail("--burner <V4Burner>: the address NewBurner.s.sol printed");
const s = await connectStaging(rpcFor(chainId, v.rpc), chainId);
const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) =>
  s.client.readContract({ address, abi: ABI, functionName, args } as never) as Promise<T>;
const g = await readGoverned(chainId);
if (!g.burnVault) fail(`chain ${chainId}'s record names no BurnVault`);
const burnVault = g.burnVault;
console.log(`chain ${chainId}${s.anvil ? " (anvil fork)" : ""} at ${hostOf(s.url)}; ${v.write ? "writes the batch file" : "dry run: nothing is written"}; nothing is sent`);

const [token, oldBurner, oldPrice, current] = await Promise.all([read<Address>(burnVault, "token"), read<Address>(burnVault, "burner"), read<Address>(burnVault, "priceSource"), read<bigint>(burnVault, "maxSpend")]);
if (getAddress(token) === zeroAddress) fail("the BurnVault has no token: the launch setup sets it");
const symbol = await read<string>(token, "symbol").catch(() => "?");
const maxSpend = v.wei === undefined ? current : /^\d+$/.test(v.wei) ? BigInt(v.wei) : fail("--wei is a whole number of wei");
for (const [what, a] of [["the price source", price], ["the burner", burner]] as const) {
  const code = await s.client.getCode({ address: a });
  if (!code || code === "0x") fail(`${what} ${a} has no code on chain ${chainId}: deploy it with contracts/script/NewBurner.s.sol first`);
}
console.log(`BurnVault ${burnVault}: token ${symbol} ${getAddress(token)}; price source ${getAddress(oldPrice)} -> ${price}; burner ${getAddress(oldBurner)} -> ${burner}; maxSpend ${current} -> ${maxSpend} wei`);

const payloads = switchOnPayloads({ priceSource: price, burner, maxSpend });
const delay = await read<bigint>(g.timelock, "getMinDelay");
const now = (await s.client.getBlock()).timestamp;
const opState = async (op: OpRef) => {
  const opId = await read<Hex>(g.timelock, "hashOperationBatch", [op.payloads.map(() => op.target), op.payloads.map(() => 0n), [...op.payloads], zeroHash, op.salt]);
  const ts = await read<bigint>(g.timelock, "getTimestamp", [opId]);
  return { id: opId, state: ts === 0n ? ("unset" as const) : ts === 1n ? ("done" as const) : ts <= now ? ("ready" as const) : ("pending" as const) };
};
const salt = await switchOnSalt(burnVault, payloads, opState).catch((err: Error) => fail(err.message));
console.log(`  scheduleBatch on the BurnVault: setPriceSource, setBurner, setMaxSpend; delay ${delay} s, salt ${salt.salt} (bump ${salt.bump}), operation ${salt.id}`);
if (salt.state !== "unset") console.log(`  note: this operation is already ${salt.state} on the timelock: execute it once ready (safe.ts batch-execute)`);
if (!v.write) {
  console.log("\nDry run: nothing was written. With --write it writes new-burner.safe.json.");
  process.exit(0);
}
const out = resolve(v.out ?? outputDir(chainId));
mkdirSync(out, { recursive: true });
const file = `${out}/new-burner.safe.json`;
await Bun.write(file, newBurnerBatchJson({ chainId, timelock: g.timelock, burnVault, delay, priceSource: price, burner, maxSpend, symbol, createdAt: Date.now(), bump: salt.bump }));
console.log(`  wrote ${file}`);
console.log("\nNext, from contracts/ (one Ledger signature; safe.ts rebuilds both modules from contracts/out first):");
console.log(`  bun ../scripts/staging/safe.ts batch --chain ${chainId} --file ${file}`);
console.log(`  # after ${delay} s: bun ../scripts/staging/safe.ts batch-execute --chain ${chainId} --file ${file}`);
