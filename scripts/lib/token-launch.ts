// $SAGITTA's launch day on Elysium (docs/decisions.md, "Burn start"): $SAGITTA launches on Montra, then the deploy,
// whose launch setup starts its burn (the BurnVault's bootstrap names the modules on its Montra pool). Before the deploy
// scripts/sagitta-token.ts checks the coin's pool key here, as the deploy's preflight does on chain
// (contracts/script/DeployCore.sol _checkHouse). Nothing is written for the site: the deploy's record names the token
// in its burn block (packages/config houseTokenOfRecord), which the site and the box read.
//
// The pool key check: a Montra launch's key is (native HYPE, the coin, the dynamic-fee flag, tick spacing 200,
// MONTRA.hook) (@sagitta/sdk montraPoolKey); Montra's registry still names that hook and the configured PoolManager;
// the hook's poolKey(poolId) is exactly the key (the hook knows the pool), its quoteOf is native HYPE and its
// poolConfig says the pool exists with the quote as currency0; the pool is initialized on the PoolManager; and the
// buy fee V4Burner will read (currentBuyFeeRate, pips) leaves its skim plus its 3% allowance under the BurnVault's 15%
// floor discount. It also reads when the pool's early-buy surcharge ends: the deploy builds the burner only after it.
// While that window runs, currentBuyFeeRate carries the surcharge, which decays to the pool's base fee (poolConfig's
// totalFeePips) at earlyBuyFeeUntil (read on chain 2026-11-28: 878,000 pips 7 s into a 60 s window from 99%, 30,000
// from its last second on), so the check weighs the base fee then: the fee the burner reads once it can be built.

import { MONTRA } from "@sagitta/config/elysium";
import { type PoolKey } from "@sagitta/config";
import { buyFeeBps, decodeV4Slot0, MONTRA_HOOK_ABI, montraPoolKey, poolId, v4Slots, type MontraPoolConfig } from "@sagitta/sdk";
import { decodeFunctionResult, encodeFunctionData, getAddress, pad, parseAbi, stringToHex, zeroAddress, type Address, type Hex } from "viem";

/** One eth_call: the reply's bytes, or a throw (a revert, a node fault). */
export type Call = (to: Address, data: Hex) => Promise<Hex>;

/** V4Burner.ALLOW_BPS and the BurnVault's FLOOR_DISCOUNT_BPS (contracts/script/LaunchConfig.sol). */
export const ALLOW_BPS = 300n;
export const FLOOR_DISCOUNT_BPS = 1_500n;

const REGISTRY_ABI = parseAbi(["function get(bytes32 key) view returns (address)", "function hooks() view returns (address[])"]);

/** What the check found: the key and its id, the buy fee in pips and as V4Burner's skim, the early-buy window's end. */
export type HousePool = {
  readonly key: PoolKey;
  readonly id: Hex;
  /** The buy fee V4Burner reads (pips): currentBuyFeeRate, or while the early-buy window runs the base fee it decays to. */
  readonly buyFeePips: bigint;
  /** currentBuyFeeRate now (pips): above buyFeePips while the early-buy surcharge runs. */
  readonly liveBuyFeePips: bigint;
  readonly skimBps: bigint;
  /** Unix seconds; 0 when the pool has no early-buy surcharge. */
  readonly earlyBuyFeeUntil: number;
  readonly sqrtPriceX96: bigint;
};

/** A refusal of the coin's pool, in words. */
export class PoolRefused extends Error {}

/**
 * The coin's Montra pool, checked as the deploy's preflight checks it: throws PoolRefused naming the first check that
 * fails, or the read that could not be made. `nowS` is the chain's time (unix seconds), against the early-buy window.
 */
export async function montraPoolCheck(call: Call, coin: Address, nowS: number = Math.floor(Date.now() / 1000)): Promise<HousePool> {
  const read = async <T>(to: Address, abi: typeof MONTRA_HOOK_ABI | typeof REGISTRY_ABI, functionName: string, args: readonly unknown[] = []): Promise<T> => {
    const data = encodeFunctionData({ abi, functionName, args } as never);
    let reply: Hex;
    try {
      reply = await call(to, data);
    } catch (err) {
      throw new PoolRefused(`${functionName} on ${to} failed: ${firstLine(err as Error)}`);
    }
    return decodeFunctionResult({ abi, functionName, data: reply } as never) as T;
  };
  const hook = getAddress(MONTRA.hook);
  const hooks = await read<readonly Address[]>(MONTRA.registry, REGISTRY_ABI, "hooks");
  if (!hooks.some((h) => getAddress(h) === hook)) throw new PoolRefused(`Montra's registry no longer names the hook ${hook} (it names ${hooks.join(", ") || "none"}): check elysium.ts MONTRA before the deploy`);
  const pm = await read<Address>(MONTRA.registry, REGISTRY_ABI, "get", [pad(stringToHex("poolManager"), { dir: "right", size: 32 })]);
  if (getAddress(pm) !== getAddress(MONTRA.poolManager)) throw new PoolRefused(`Montra's registry names the PoolManager ${pm}, not ${MONTRA.poolManager}`);
  const key = montraPoolKey(getAddress(coin));
  const id = poolId(key);
  const known = await read<PoolKey>(hook, MONTRA_HOOK_ABI, "poolKey", [id]);
  if (poolId(known) !== id) throw new PoolRefused(`Montra's hook knows no pool ${id} for ${coin}: the coin is not a Montra launch against native HYPE`);
  const quote = await read<Address>(hook, MONTRA_HOOK_ABI, "quoteOf", [id]);
  if (getAddress(quote) !== zeroAddress) throw new PoolRefused(`the pool is quoted in ${quote}, not native HYPE: the burn buys it with HYPE`);
  const cfg = await read<MontraPoolConfig>(hook, MONTRA_HOOK_ABI, "poolConfig", [id]);
  if (!cfg.exists || !cfg.quoteIsCurrency0) throw new PoolRefused("Montra's poolConfig does not have the pool, with native HYPE as currency0");
  const slot0 = decodeV4Slot0(BigInt(await read<Hex>(getAddress(MONTRA.poolManager), MONTRA_HOOK_ABI, "extsload", [v4Slots(id).slot0])));
  if (slot0.sqrtPriceX96 === 0n) throw new PoolRefused("the pool is not initialized on the PoolManager");
  const liveBuyFeePips = await read<bigint>(hook, MONTRA_HOOK_ABI, "currentBuyFeeRate", [id]);
  // V4Burner reads the fee only from earlyBuyFeeUntil on, when the surcharge is gone and the rate is the base fee
  const earlyBuyFeeUntil = Number(cfg.earlyBuyFeeUntil);
  const buyFeePips = earlyBuyFeeUntil > nowS ? BigInt(cfg.totalFeePips) : liveBuyFeePips;
  const skimBps = buyFeeBps(buyFeePips);
  if (skimBps + ALLOW_BPS >= FLOOR_DISCOUNT_BPS) throw new PoolRefused(`the buy fee (${Number(buyFeePips) / 1e4}%${buyFeePips === liveBuyFeePips ? "" : ", once the early-buy surcharge is over"}) plus the burner's 3% allowance reach the vault's 15% floor discount: no burn could clear the floor`);
  return { key, id, buyFeePips, liveBuyFeePips, skimBps, earlyBuyFeeUntil, sqrtPriceX96: slot0.sqrtPriceX96 };
}

function firstLine(err: Error): string {
  return (err.message.split("\n").find((l) => /Error:|reverted|revert/.test(l)) ?? err.message.split("\n")[0] ?? "").slice(0, 200);
}
