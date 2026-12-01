// JSON-RPC upstreams for the indexer.
//
// The box injects its own upstreams (token buckets with keeper > indexer > API > probe priority, OrbitFlare first, then
// the official RPC and PublicNode). The indexer only needs `request`, plus two optional limits it plans its log queries
// around. `httpUpstream` is the small default: one HTTP endpoint, an explicit User-Agent (the official RPC answered
// Python's default one with a Cloudflare 403 on 2026-11-04), serialized and paced calls, and a short 429 back-off.

import { MAINNET } from "@sagitta/config";

export type Hex = `0x${string}`;
export type Address = `0x${string}`;

export interface RpcUpstream {
  /** Printable name for logs and stats. Never the URL: a URL from the environment may carry a key. */
  readonly name: string;
  /** Inclusive block span this upstream serves per eth_getLogs (OrbitFlare 150, dRPC 101). Unset means no stated limit. */
  readonly maxLogRange?: number;
  /** Addresses per eth_getLogs filter (PublicNode 10). Unset means no stated limit. */
  readonly maxLogAddresses?: number;
  /** One JSON-RPC call. Resolves with `result`; rejects with an RpcError on a JSON-RPC, HTTP or transport failure. */
  request(method: string, params: readonly unknown[]): Promise<unknown>;
}

export class RpcError extends Error {
  constructor(
    message: string,
    /** JSON-RPC error code, when the upstream sent one. */
    readonly code?: number,
    /** HTTP status, when the failure was an HTTP one. */
    readonly status?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/**
 * The upstream had no capacity for the call (the box's rate limiter answered busy): contention, not a failure. The
 * engine neither cools the upstream down for it nor counts it as the tick's error.
 */
export class BusyError extends RpcError {
  constructor(message: string) {
    super(message);
    this.name = "BusyError";
  }
}

export const isBusy = (err: unknown): boolean => err instanceof BusyError;

export const USER_AGENT = "sagitta-indexer/0.1 (+https://sagitta.broker)";

export type HttpUpstreamOptions = {
  readonly name: string;
  readonly url: string;
  readonly userAgent?: string;
  /** Minimum gap between the end of one call and the start of the next. */
  readonly minIntervalMs?: number;
  readonly timeoutMs?: number;
  /** Retries after an HTTP 429 before giving up (the caller then falls through to its next upstream). */
  readonly maxRetries429?: number;
  readonly maxLogRange?: number;
  readonly maxLogAddresses?: number;
  /** For tests. */
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  readonly sleep?: (ms: number) => Promise<void>;
};

type RpcResponse = { result?: unknown; error?: { code: number; message: string; data?: unknown } };

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One HTTP JSON-RPC endpoint. Calls run one at a time, `minIntervalMs` apart. */
export function httpUpstream(o: HttpUpstreamOptions): RpcUpstream {
  const doFetch = o.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const sleep = o.sleep ?? sleepMs;
  const minInterval = o.minIntervalMs ?? 0;
  const timeoutMs = o.timeoutMs ?? 20_000;
  const maxRetries = o.maxRetries429 ?? 2;
  let lastEnd = 0;
  let id = 0;
  let queue: Promise<unknown> = Promise.resolve();

  async function once(method: string, params: readonly unknown[]): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const wait = lastEnd + minInterval - Date.now();
      if (wait > 0) await sleep(wait);
      let res: Response;
      try {
        res = await doFetch(o.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", "user-agent": o.userAgent ?? USER_AGENT },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new RpcError(`${o.name} ${method}: ${(err as Error).message}`);
      } finally {
        lastEnd = Date.now();
      }
      if (res.status === 429 && attempt < maxRetries) {
        const after = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new RpcError(`${o.name} ${method}: HTTP ${res.status}`, undefined, res.status);
      let body: RpcResponse;
      try {
        body = (await res.json()) as RpcResponse;
      } catch {
        throw new RpcError(`${o.name} ${method}: response is not JSON`, undefined, res.status);
      }
      if (body.error) throw new RpcError(`${o.name} ${method}: ${body.error.message}`, body.error.code, res.status, body.error.data);
      if (!("result" in body)) throw new RpcError(`${o.name} ${method}: no result`);
      return body.result;
    }
  }

  return {
    name: o.name,
    maxLogRange: o.maxLogRange,
    maxLogAddresses: o.maxLogAddresses,
    request(method, params) {
      const run = queue.then(
        () => once(method, params),
        () => once(method, params),
      );
      queue = run.catch(() => undefined);
      return run;
    },
  };
}

/**
 * The official Robinhood Chain endpoint, keyless: the default for tests and the recorder. It allows ~3 requests/s, up to
 * 10k logs per eth_getLogs, and returns log `blockTimestamp` as 0, so the indexer reads block headers for timestamps.
 */
export function officialUpstream(o: Partial<HttpUpstreamOptions> = {}): RpcUpstream {
  return httpUpstream({ name: "official", url: MAINNET.publicRpc, minIntervalMs: 350, ...o });
}

// ---------- typed calls ----------
// Block heights are JS numbers: chain 4663 is near 1.06e8 and gains ~3e8 a year, far below 2^53.

export type BlockHeader = { number: number; hash: Hex; parentHash: Hex; timestamp: number };

/** A log as eth_getLogs returns it (hex quantities). */
export type RpcLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  removed?: boolean;
  /** Real on OrbitFlare; "0x0" on the official RPC. */
  blockTimestamp?: Hex;
};

export const toHex = (n: bigint | number): Hex => `0x${n.toString(16)}`;

const quantity = (x: unknown, what: string): number => {
  if (typeof x !== "string" || !/^0x[0-9a-fA-F]+$/.test(x)) throw new RpcError(`bad ${what}: ${String(x).slice(0, 40)}`);
  return Number(BigInt(x));
};

export async function blockNumber(u: RpcUpstream): Promise<number> {
  return quantity(await u.request("eth_blockNumber", []), "eth_blockNumber result");
}

export async function getBlockHeader(u: RpcUpstream, n: number): Promise<BlockHeader | null> {
  const b = (await u.request("eth_getBlockByNumber", [toHex(n), false])) as {
    number: Hex;
    hash: Hex;
    parentHash: Hex;
    timestamp: Hex;
  } | null;
  if (!b) return null;
  const header = {
    number: quantity(b.number, "block number"),
    hash: b.hash.toLowerCase() as Hex,
    parentHash: b.parentHash.toLowerCase() as Hex,
    timestamp: quantity(b.timestamp, "block timestamp"),
  };
  if (header.number !== n) throw new RpcError(`${u.name} eth_getBlockByNumber: asked ${n}, got ${header.number}`);
  return header;
}

export type LogFilter = {
  readonly addresses: readonly Address[];
  readonly topic0: readonly Hex[];
  readonly fromBlock: number;
  readonly toBlock: number;
};

export async function getLogs(u: RpcUpstream, f: LogFilter): Promise<RpcLog[]> {
  const filter = {
    address: f.addresses.length === 1 ? f.addresses[0] : [...f.addresses],
    topics: [f.topic0.length === 1 ? f.topic0[0] : [...f.topic0]],
    fromBlock: toHex(f.fromBlock),
    toBlock: toHex(f.toBlock),
  };
  const logs = await u.request("eth_getLogs", [filter]);
  if (!Array.isArray(logs)) throw new RpcError(`${u.name} eth_getLogs: result is not an array`);
  return logs as RpcLog[];
}

export async function ethCall(u: RpcUpstream, to: Address, data: Hex, block: number | bigint | "latest" = "latest"): Promise<Hex> {
  const out = await u.request("eth_call", [{ to, data }, block === "latest" ? block : toHex(block)]);
  if (typeof out !== "string" || !out.startsWith("0x")) throw new RpcError(`${u.name} eth_call: result is not hex`);
  return out as Hex;
}

// ---------- error classes the planner reacts to ----------

/** The upstream refused the filter as too wide (range or result count). The planner halves the span and retries. */
export function isRangeError(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  if (err.code === -32005 || err.code === -32614) return true;
  return /block range|range (is )?too (large|wide|big)|range.*exceed|exceeds? .*range|too many (results|logs|blocks)|more than \d+ (results|logs)|query returned more than|response size|limit exceeded|max(imum)? (block )?range/i.test(
    err.message,
  );
}

/** -32602 (invalid params): PublicNode's answer to a filter it won't take. The plan says fall through to the next upstream. */
export function isInvalidParams(err: unknown): boolean {
  return err instanceof RpcError && err.code === -32602;
}
