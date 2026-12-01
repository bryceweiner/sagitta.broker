#!/usr/bin/env bun
// $SAGITTA's launch day on Elysium (docs/decisions.md, "Burn start"): $SAGITTA launches on Montra, then the deploy, whose
// launch setup starts the burn on the coin's Montra pool, then the seal. This checks the coin Montra launched as the
// deploy's preflight will (contracts/script/DeployCore.sol _checkHouse) and prints the ELYSIUM_HOUSE_TOKEN the deploy
// takes. It writes nothing and never sends a transaction: the site and the box read the house token from the deploy's
// record, whose burn block names it (packages/config houseTokenOfRecord; scripts/elysium-record.ts writes the record
// from core.json), so nothing about the coin is recorded before the deploy.
//
// usage: bun scripts/sagitta-token.ts --ca <address> [--rpc <url>]
//
//   1. The coin: code; a printable symbol().
//   2. Its Montra pool (lib/token-launch.ts montraPoolCheck): Montra's registry still names the configured hook and
//      PoolManager; the hook knows the pool (native HYPE, the coin, the dynamic-fee flag, tick spacing 200) and quotes
//      it in native HYPE; the pool is initialized; its buy fee leaves the burner's skim and 3% allowance under the
//      vault's 15% floor discount. And when the pool's early-buy surcharge ends: the deploy builds the burner only after,
//      so while it runs the fee weighed is the base fee the surcharge decays to, not the surcharged rate.
//   3. The BurnVault, once the deploy's core.json exists: its token unset, or already this coin.
//
// Environment: ELYSIUM_RPC_URL (never printed; else Kinetiq's public endpoint), DEPLOY_DIR (as Deploy.s.sol's: the
// directory under contracts/ holding 99901/core.json; default "deployments").

import { parseArgs } from "node:util";
import { ELYSIUM } from "@sagitta/config/elysium";
import { createPublicClient, getAddress, http, isAddress, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { fail, hostOf } from "./staging/lib/chain";
import { outputDir } from "./staging/lib/files";
import { montraPoolCheck, PoolRefused } from "./lib/token-launch";

const ABI = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)", "function token() view returns (address)"]);

const { values: v } = parseArgs({
  args: Bun.argv.slice(2),
  options: { ca: { type: "string" }, rpc: { type: "string" } },
  strict: true,
});

if (!v.ca || !isAddress(v.ca) || /^0x0{40}$/.test(v.ca)) fail("--ca <address>: $SAGITTA's contract address, as Montra returned it");
const CA = getAddress(v.ca);
const url = v.rpc ?? process.env.ELYSIUM_RPC_URL ?? ELYSIUM.publicRpc;
const client = createPublicClient({ transport: http(url) });
const chainId = await client.getChainId();
if (chainId !== ELYSIUM.id) fail(`the endpoint is chain ${chainId}, not Elysium (${ELYSIUM.id})`);
const read = <T>(address: Address, functionName: string, args: readonly unknown[] = []) => client.readContract({ address, abi: ABI, functionName, args } as never) as Promise<T>;
console.log(`Elysium (${chainId}) at ${hostOf(url)}; nothing is written and no transaction is sent`);

const checked: string[] = [];
const step = (n: string) => console.log(`\n== ${n}`);

step(`1. the coin ${CA}`);
if ((await client.getCode({ address: CA })) === undefined) fail(`${CA} has no code: check the CA`);
const symbol = await read<string>(CA, "symbol").catch(() => fail(`${CA} answers no symbol()`));
if (!/^[\x20-\x7e]{1,32}$/.test(symbol)) fail(`${CA}'s symbol is not 1 to 32 printable characters`);
const decimals = await read<number>(CA, "decimals").catch(() => null);
console.log(`  ${symbol}${decimals === null ? "" : `, ${decimals} decimals`}: code and a printable symbol`);
if (symbol !== "SAGITTA") console.log(`  note: its symbol is ${symbol}, not SAGITTA: check the CA is the coin you launched`);
checked.push(`code, symbol ${symbol}`);

step("2. its Montra pool");
const call = async (to: Address, data: Hex): Promise<Hex> => (await client.call({ to, data })).data ?? "0x";
// the chain's time, against the pool's early-buy window (the deploy and V4Burner weigh it the same way)
const now = Number((await client.getBlock()).timestamp);
const pool = await montraPoolCheck(call, CA, now).catch((err: Error) => fail(err instanceof PoolRefused ? err.message : `the pool could not be read: ${err.message}`));
console.log(`  pool ${pool.id}: native HYPE against ${symbol}, fee field ${pool.key.fee} (dynamic), tick spacing ${pool.key.tickSpacing}, hook ${pool.key.hooks}`);
console.log(`  buy fee ${Number(pool.buyFeePips) / 1e4}%: the burner allows ${pool.skimBps} bps for it, plus 3%, under the vault's 15% floor discount`);
if (pool.earlyBuyFeeUntil > now) console.log(`  its early-buy surcharge runs until ${new Date(pool.earlyBuyFeeUntil * 1000).toISOString()} (the buy fee is ${Number(pool.liveBuyFeePips) / 1e4}% now): the deploy's second pass builds the burner only after it, at the base fee above`);
checked.push(`a Montra launch quoted in native HYPE, pool ${pool.id}, buy fee ${Number(pool.buyFeePips) / 1e4}%`);

step("3. the BurnVault");
const coreFile = `${outputDir(ELYSIUM.id)}/core.json`;
if (await Bun.file(coreFile).exists()) {
  const core = (await Bun.file(coreFile).json()) as { burnVault?: string };
  if (!core.burnVault || !isAddress(core.burnVault)) fail(`${coreFile} names no BurnVault`);
  const vaultToken = getAddress(await read<Address>(getAddress(core.burnVault), "token"));
  if (vaultToken !== zeroAddress && vaultToken !== CA) fail(`the BurnVault's token is already ${vaultToken}, not ${symbol}: its token is set once`);
  console.log(`  its token: ${vaultToken === zeroAddress ? "unset (the deploy's launch setup sets it)" : `${symbol} already`}`);
  checked.push(`the BurnVault ${core.burnVault}: token ${vaultToken === zeroAddress ? "unset" : "already this coin"}`);
} else {
  console.log(`  no ${coreFile} yet: the deploy comes next, with ELYSIUM_HOUSE_TOKEN=${CA}`);
}

console.log(`\nChecked: ${checked.join("; ")}.`);
console.log(`The deploy takes it as ELYSIUM_HOUSE_TOKEN=${CA}. Its record's burn block then names it for the site and the box.`);
