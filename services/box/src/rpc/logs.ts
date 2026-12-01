// eth_getLogs over any block range, within each upstream's limits.
//
// The range is cut into inclusive chunks of the serving upstream's span (150 blocks on OrbitFlare) and read one
// chunk at a time, which also keeps OrbitFlare at one log query in flight. A chunk that fails for range-related
// reasons (too many results, a timeout, a span no remaining upstream takes) is split in half and retried. A range
// is all or nothing: any chunk that still fails fails the whole call, so callers never advance over a gap.

import { toQuantity } from "../util";
import { isRangeFault, UpstreamsFailed } from "./errors";
import { type CallOptions, type RpcClient, sortLogs } from "./client";
import type { Priority } from "./limiter";

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export interface LogFilter {
  fromBlock: number | bigint;
  toBlock: number | bigint;
  address?: Address | readonly Address[];
  topics?: readonly (Hex | readonly Hex[] | null)[];
}

/** A log as the node returns it. `blockTimestamp` is real on OrbitFlare and 0 on the official endpoint. */
export interface RpcLog {
  address: Address;
  blockHash: Hex;
  blockNumber: Hex;
  data: Hex;
  logIndex: Hex;
  removed?: boolean;
  topics: Hex[];
  transactionHash: Hex;
  transactionIndex: Hex;
  blockTimestamp?: Hex;
}

export interface GetLogsOptions extends CallOptions {
  /** Chunk span; default the span of the upstream the first chunk would go to. */
  span?: number;
  /** How many times a failing chunk may be halved. Default 8 (150 blocks down to 1). */
  maxSplits?: number;
}

export async function getLogs(rpc: RpcClient, filter: LogFilter, o: GetLogsOptions): Promise<RpcLog[]> {
  const from = BigInt(filter.fromBlock);
  const to = BigInt(filter.toBlock);
  if (from < 0n || to < from) throw new RangeError(`getLogs: bad range ${from}..${to}`);
  const span = BigInt(Math.max(1, Math.floor(o.span ?? rpc.logSpan(o.only))));
  const base: Record<string, unknown> = {};
  if (filter.address !== undefined) base.address = filter.address;
  if (filter.topics !== undefined) base.topics = filter.topics;

  const read = async (a: bigint, b: bigint, splits: number): Promise<RpcLog[]> => {
    try {
      const logs = await rpc.call<RpcLog[]>("eth_getLogs", [{ ...base, fromBlock: toQuantity(a), toBlock: toQuantity(b) }], o);
      if (!Array.isArray(logs)) throw new TypeError("eth_getLogs: result is not an array");
      return logs;
    } catch (err) {
      if (!(err instanceof UpstreamsFailed) || err.busy || a === b || splits <= 0 || !err.attempts.some(isRangeFault)) throw err;
      const mid = a + (b - a) / 2n;
      return [...(await read(a, mid, splits - 1)), ...(await read(mid + 1n, b, splits - 1))];
    }
  };

  const out: RpcLog[] = [];
  for (let a = from; a <= to; a += span) {
    const b = a + span - 1n < to ? a + span - 1n : to;
    out.push(...(await read(a, b, o.maxSplits ?? 8)));
  }
  return sortLogs(out);
}

/** An RpcClient with a fixed priority, as handed to one component (the keeper, the indexer, the API). */
export interface BoundRpc {
  readonly priority: Priority;
  call<T = unknown>(method: string, params?: readonly unknown[], o?: Omit<CallOptions, "priority">): Promise<T>;
  callWithMeta<T = unknown>(method: string, params?: readonly unknown[], o?: Omit<CallOptions, "priority">): Promise<{ result: T; via: string }>;
  getLogs(filter: LogFilter, o?: Omit<GetLogsOptions, "priority">): Promise<RpcLog[]>;
  /** One call raced across the first two upstreams (RpcClient.hedged); a plain call where the bound RPC cannot. */
  hedged?<T = unknown>(method: string, params?: readonly unknown[], o?: Omit<CallOptions, "priority"> & { hedgeMs?: number }): Promise<T>;
  /** Whether an upstream of this name is configured (the deep archive). */
  has?(name: string): boolean;
}

export function bindRpc(rpc: RpcClient, priority: Priority): BoundRpc {
  return {
    priority,
    call: (method, params = [], o = {}) => rpc.call(method, params, { ...o, priority }),
    callWithMeta: (method, params = [], o = {}) => rpc.callWithMeta(method, params, { ...o, priority }),
    getLogs: (filter, o = {}) => getLogs(rpc, filter, { ...o, priority }),
    hedged: (method, params = [], o = {}) => rpc.hedged(method, params, { ...o, priority }),
    has: (name) => rpc.has(name),
  };
}
