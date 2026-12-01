// Multicall3 aggregate3 through one eth_call: many view reads for one request against the upstream's rate limit.

import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { INFRA } from "@sagitta/config";
import { ethCall, type Address, type Hex, type RpcUpstream } from "./rpc";

export const MULTICALL3 = INFRA.multicall3 as Address;

export const MULTICALL3_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);

export type Call = { readonly target: Address; readonly data: Hex };

/** Each call's return data, or null where that call reverted. Calls are sent `perCall` at a time. */
export async function multicall(u: RpcUpstream, calls: readonly Call[], o: { block?: number | "latest"; perCall?: number } = {}): Promise<(Hex | null)[]> {
  const out: (Hex | null)[] = [];
  const per = o.perCall ?? 100;
  for (let i = 0; i < calls.length; i += per) {
    const part = calls.slice(i, i + per);
    const data = encodeFunctionData({
      abi: MULTICALL3_ABI,
      functionName: "aggregate3",
      args: [part.map((c) => ({ target: c.target, allowFailure: true, callData: c.data }))],
    });
    const results = decodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", data: await ethCall(u, MULTICALL3, data, o.block ?? "latest") });
    if (results.length !== part.length) throw new Error(`multicall: ${results.length} results for ${part.length} calls`);
    for (const r of results) out.push(r.success ? r.returnData : null);
  }
  return out;
}
