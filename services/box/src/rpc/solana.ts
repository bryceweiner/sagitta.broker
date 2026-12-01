// The Solana reads of the relay (signer/actions.ts, signer/chainlink.ts, signer/clock.ts and the watchdog): a second
// RpcClient on Solana mainnet's upstreams (config.ts `solana`), bound to a priority as the box binds its own. The signer
// keeps reading Solana for Jupiter's block ids, block times, the issuers' mint histories and the Chainlink feed
// accounts, whichever Elysium chain it signs for. Every request goes through RpcClient (priorities, limits, fallbacks),
// never to an endpoint directly; its head probe (eth_blockNumber) is off for these upstreams, and it classifies errors
// with the Solana line's table (errors.ts isSolanaUpstreamFault: a skipped or cleaned-up slot, a node behind, a minimum
// context slot not reached move on to the next upstream), not the EVM rules.

import type { CallOptions, RpcClient } from "./client";
import type { Priority } from "./limiter";

/** An RpcClient with a fixed priority, as one Solana reader takes it. */
export interface BoundRpc {
  readonly priority: Priority;
  call<T = unknown>(method: string, params?: readonly unknown[], o?: Omit<CallOptions, "priority">): Promise<T>;
  callWithMeta<T = unknown>(method: string, params?: readonly unknown[], o?: Omit<CallOptions, "priority">): Promise<{ result: T; via: string }>;
  /** Whether an upstream of this name is configured. */
  has(name: string): boolean;
}

export function bindRpc(rpc: RpcClient, priority: Priority): BoundRpc {
  return {
    priority,
    call: (method, params = [], o = {}) => rpc.call(method, params, { ...o, priority }),
    callWithMeta: (method, params = [], o = {}) => rpc.callWithMeta(method, params, { ...o, priority }),
    has: (name) => rpc.has(name),
  };
}
