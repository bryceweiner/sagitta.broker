// Minimal JSON-RPC client for read-only calls, with per-endpoint pacing and 429 back-off.

import { MAINNET } from "@sagitta/config";

export type Endpoint = {
  /** Printable name. Never print `url`: an endpoint from the environment may carry a key. */
  readonly name: string;
  readonly url: string;
  /** Minimum gap between the end of one call and the start of the next. */
  readonly minIntervalMs: number;
};

/** PublicNode serves state (and eth_getProof) only ~64 blocks back but has no tight rate limit. */
export const PUBLICNODE: Endpoint = { name: "publicnode", url: MAINNET.publicNodeRpc, minIntervalMs: 0 };

/** The official endpoint allows ~20 requests/min (one per 3 s) and eth_getProof only ~110 blocks back. */
export const OFFICIAL: Endpoint = { name: "official", url: MAINNET.publicRpc, minIntervalMs: 3_100 };

const RATE_LIMIT_WAIT_MS = 30_000;
const MAX_RATE_LIMIT_RETRIES = 3;
const TIMEOUT_MS = 30_000;

/** An endpoint from an environment variable: printed by variable name and host only. */
export function envEndpoint(variable: string, url: string, minIntervalMs = 0): Endpoint {
  return { name: `${variable} (${new URL(url).host})`, url, minIntervalMs };
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

type RpcResponse<T> = { result?: T; error?: { code: number; message: string; data?: unknown } };

export class Rpc {
  private lastCallEnd = 0;
  private id = 0;

  constructor(readonly endpoint: Endpoint) {}

  async call<T>(method: string, params: readonly unknown[]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastCallEnd + this.endpoint.minIntervalMs - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      let res: Response;
      try {
        res = await fetch(this.endpoint.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        throw new RpcError(`${this.endpoint.name} ${method}: ${(err as Error).message}`);
      } finally {
        this.lastCallEnd = Date.now();
      }
      if (res.status === 429) {
        if (attempt >= MAX_RATE_LIMIT_RETRIES) throw new RpcError(`${this.endpoint.name} ${method}: HTTP 429, giving up`);
        console.warn(`${this.endpoint.name} ${method}: HTTP 429, waiting ${RATE_LIMIT_WAIT_MS / 1000} s`);
        await Bun.sleep(RATE_LIMIT_WAIT_MS);
        continue;
      }
      if (!res.ok) throw new RpcError(`${this.endpoint.name} ${method}: HTTP ${res.status}`);
      const body = (await res.json()) as RpcResponse<T>;
      if (body.error) {
        throw new RpcError(`${this.endpoint.name} ${method}: ${body.error.message}`, body.error.code, body.error.data);
      }
      if (body.result === undefined) throw new RpcError(`${this.endpoint.name} ${method}: empty response`);
      return body.result;
    }
  }
}
