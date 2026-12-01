// The keeper's fee cap: max(0.04 gwei, 2 × ArbGasInfo.getMinimumGasPrice, 2 × the latest block's base fee), read again
// every round, and never above the lane's own ceiling: the prove and burn lanes' PROVER_MAX_FEE_GWEI, 1 gwei by default
// on Elysium, whose base fee never falls below 0.5 gwei (keeper/spend.ts caps the hour's net), and the send, listings
// and relay lanes' KEEPER_MAX_FEE_GWEI, 1 gwei. The minimum alone (0.02 gwei, so a 0.04 gwei cap) priced
// every send below the base fee whenever it rose (its p90 is about 0.25 gwei, spikes pass 0.5), and Nitro refuses a
// transaction whose fee cap is under the base fee: every v4 post of such a spike would miss its window. Twice the base
// fee rides out a doubling before inclusion; a transaction pays only the base fee it meets (no tip).

import { ARBITRUM } from "@sagitta/config";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import type { BoundRpc } from "../rpc/logs";

/** ArbGasInfo precompile, from @sagitta/config (the only place addresses live). */
export const ARB_GAS_INFO = ARBITRUM.arbGasInfo;

export const FEE_CAP_FLOOR_WEI = 40_000_000n; // 0.04 gwei

const abi = parseAbi(["function getMinimumGasPrice() view returns (uint256)"]);

/** max(the floor, 2 × the minimum gas price, 2 × the base fee), at most `ceiling` when one is given. */
export function feeCapWei(minimumGasPriceWei: bigint, baseFeeWei = 0n, ceiling?: bigint): bigint {
  let cap = FEE_CAP_FLOOR_WEI;
  if (2n * minimumGasPriceWei > cap) cap = 2n * minimumGasPriceWei;
  if (2n * baseFeeWei > cap) cap = 2n * baseFeeWei;
  return ceiling !== undefined && ceiling < cap ? ceiling : cap;
}

export async function readMinimumGasPrice(rpc: BoundRpc, signal?: AbortSignal): Promise<bigint> {
  const data = encodeFunctionData({ abi, functionName: "getMinimumGasPrice" });
  const out = await rpc.call<`0x${string}`>("eth_call", [{ to: ARB_GAS_INFO, data }, "latest"], signal ? { signal } : {});
  return decodeFunctionResult({ abi, functionName: "getMinimumGasPrice", data: out });
}

/** The latest block's base fee (0 when the node reports none). */
export async function readBaseFee(rpc: BoundRpc, signal?: AbortSignal): Promise<bigint> {
  const b = await rpc.call<{ baseFeePerGas?: string } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
  return b?.baseFeePerGas ? BigInt(b.baseFeePerGas) : 0n;
}

/** The fee cap now: the minimum gas price and the latest base fee, read together. */
export async function readFeeCap(rpc: BoundRpc, signal?: AbortSignal): Promise<{ cap: bigint; minimum: bigint; baseFee: bigint }> {
  const [minimum, baseFee] = await Promise.all([readMinimumGasPrice(rpc, signal), readBaseFee(rpc, signal)]);
  return { cap: feeCapWei(minimum, baseFee), minimum, baseFee };
}
