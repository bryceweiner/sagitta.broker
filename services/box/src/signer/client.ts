// The keeper's side of the signer socket (signer/server.ts): the relay chore asks for rounds, the watchdog reads the
// signer's log, its samples and its Chainlink observations. Over the unix socket in production; in process in the tests
// and the local dry run.

import type { AuditEntry, FeedRequest, HealthResponse, HypeRequest, ObservedResponse, PonsMarkJson, PoolAuditEntry, PoolRequest, SampleResponse, SignResponse, StockRequest } from "./protocol";

/** A memecoin pool a ticket's round waits on, as `/v1/hot` names it to the signer's followers. */
export interface HotPool {
  readonly origin: "solana" | "robinhood";
  readonly pool: string;
  /** The rounds (their times T) due on it. */
  readonly due?: readonly number[];
}

export interface SignerApi {
  stock(req: StockRequest, signal?: AbortSignal): Promise<SignResponse>;
  feed(req: FeedRequest, signal?: AbortSignal): Promise<SignResponse>;
  /** The HYPE/USD display feed's next round, when one is due. */
  hype(req: HypeRequest, signal?: AbortSignal): Promise<SignResponse>;
  /** A memecoin pool feed's next round. */
  pool(req: PoolRequest, signal?: AbortSignal): Promise<SignResponse>;
  /**
   * Stock tokens and Chainlink feed accounts with open thresholds: the samplers read them often for a while; and the
   * memecoin pools a ticket's round waits on, which the signer's followers follow for a while.
   */
  hot(mints: readonly string[], feeds: readonly string[], signal?: AbortSignal, pools?: readonly HotPool[]): Promise<void>;
  log(feed: string, ref?: string, signal?: AbortSignal): Promise<AuditEntry[]>;
  /** What the signer signed for a pool feed at `observedAt` (with each round's marks), or its newest rounds. */
  poolLog(feed: string, observedAt?: number, signal?: AbortSignal): Promise<PoolAuditEntry[]>;
  /** The signer's proof of a Pons pool's slot0 at mark `m`, or null. */
  ponsMark(pool: string, m: number, signal?: AbortSignal): Promise<PonsMarkJson | null>;
  sample(mint: string, blockId: bigint, signal?: AbortSignal): Promise<SampleResponse>;
  observed(account: string, round: bigint, signal?: AbortSignal): Promise<ObservedResponse>;
  health(signal?: AbortSignal): Promise<HealthResponse>;
}

/** A client over a request handler: `fetch` with Bun's `unix` option, or the handler itself in process. */
export class SignerClient implements SignerApi {
  readonly #send: (path: string, init: RequestInit) => Promise<Response>;

  constructor(o: { socket: string } | { handler: (req: Request) => Promise<Response> }) {
    if ("socket" in o) {
      const socket = o.socket;
      this.#send = (path, init) => fetch(`http://signer${path}`, { ...init, unix: socket } as RequestInit);
    } else {
      const handler = o.handler;
      this.#send = (path, init) => handler(new Request(`http://signer${path}`, init));
    }
  }

  async #json<T>(path: string, init: RequestInit): Promise<T> {
    const res = await this.#send(path, init);
    const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok || !body) throw new Error(`the signer answered ${res.status}${body?.error ? `: ${body.error}` : ""}`);
    return body;
  }

  #post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return this.#json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  }

  stock(req: StockRequest, signal?: AbortSignal): Promise<SignResponse> {
    return this.#post("/v1/stock", req, signal);
  }

  feed(req: FeedRequest, signal?: AbortSignal): Promise<SignResponse> {
    return this.#post("/v1/feed", req, signal);
  }

  hype(req: HypeRequest, signal?: AbortSignal): Promise<SignResponse> {
    return this.#post("/v1/hype", req, signal);
  }

  pool(req: PoolRequest, signal?: AbortSignal): Promise<SignResponse> {
    return this.#post("/v1/pool", req, signal);
  }

  async hot(mints: readonly string[], feeds: readonly string[], signal?: AbortSignal, pools?: readonly HotPool[]): Promise<void> {
    await this.#post("/v1/hot", { mints, feeds, ...(pools?.length ? { pools } : {}) }, signal);
  }

  async poolLog(feed: string, observedAt?: number, signal?: AbortSignal): Promise<PoolAuditEntry[]> {
    const q = new URLSearchParams({ feed, ...(observedAt !== undefined ? { observedAt: String(observedAt) } : {}) });
    return (await this.#json<{ entries: PoolAuditEntry[] }>(`/v1/pool-log?${q}`, { method: "GET", ...(signal ? { signal } : {}) })).entries;
  }

  async ponsMark(pool: string, m: number, signal?: AbortSignal): Promise<PonsMarkJson | null> {
    const q = new URLSearchParams({ pool, m: String(m) });
    return (await this.#json<{ mark: PonsMarkJson | null }>(`/v1/mark?${q}`, { method: "GET", ...(signal ? { signal } : {}) })).mark;
  }

  async log(feed: string, ref?: string, signal?: AbortSignal): Promise<AuditEntry[]> {
    const q = new URLSearchParams({ feed, ...(ref ? { ref } : {}) });
    return (await this.#json<{ entries: AuditEntry[] }>(`/v1/log?${q}`, { method: "GET", ...(signal ? { signal } : {}) })).entries;
  }

  sample(mint: string, blockId: bigint, signal?: AbortSignal): Promise<SampleResponse> {
    const q = new URLSearchParams({ mint, blockId: blockId.toString() });
    return this.#json(`/v1/sample?${q}`, { method: "GET", ...(signal ? { signal } : {}) });
  }

  observed(account: string, round: bigint, signal?: AbortSignal): Promise<ObservedResponse> {
    const q = new URLSearchParams({ account, round: round.toString() });
    return this.#json(`/v1/round?${q}`, { method: "GET", ...(signal ? { signal } : {}) });
  }

  health(signal?: AbortSignal): Promise<HealthResponse> {
    return this.#json("/v1/health", { method: "GET", ...(signal ? { signal } : {}) });
  }
}
