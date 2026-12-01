// Read-only JSON-RPC client for the backtest pulls: one call in flight per endpoint, a minimum gap between calls,
// timeouts, and back-off on HTTP 429 and transient failures. Keys travel only in headers or in a URL that is never
// printed; every error message is scrubbed.

import { MAINNET } from "@sagitta/config";
import { requireEnv, scrub } from "./env";

export type Endpoint = {
  /** Printable name; never the URL. */
  readonly name: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Minimum gap between the end of one call and the start of the next. */
  readonly minGapMs: number;
  readonly timeoutMs: number;
  /** Open a fresh connection per call (a reset keep-alive socket once wedged a long Pinax pull). */
  readonly fresh?: boolean;
};

const USER_AGENT = "sagitta-backtest/0.1 (+https://sagitta.broker)";

/** Pinax archive (Robinhood Chain): wide eth_getLogs with real blockTimestamp. The key goes in a header. */
export function pinax(): Endpoint {
  return {
    name: "pinax",
    url: "https://robinhood.rpc.pinax.network/v1/",
    headers: { "X-Api-Key": requireEnv("PINAX_API_KEY") },
    minGapMs: 0,
    timeoutMs: 45_000,
    fresh: true,
  };
}

/** OrbitFlare archive: state reads (eth_call at any depth). One call in flight; 25 req/s cap. */
export function orbitflare(): Endpoint {
  const base = requireEnv("ORBITFLARE_RH_URL").replace(/\/+$/, "");
  const key = requireEnv("ORBITFLARE_RH_LICENSE_KEY");
  const sep = base.includes("?") ? "&" : "?";
  return {
    name: "orbitflare",
    url: `${base}${sep}api_key=${encodeURIComponent(key)}`,
    headers: {},
    minGapMs: 45,
    timeoutMs: 60_000,
  };
}

/** The official endpoint: ~3 req/s, 10k logs per call, blockTimestamp always 0. Needs a User-Agent. */
export function official(): Endpoint {
  return { name: "official", url: MAINNET.publicRpc, headers: {}, minGapMs: 400, timeoutMs: 60_000 };
}

export function endpointByName(name: string): Endpoint {
  if (name === "pinax") return pinax();
  if (name === "orbitflare") return orbitflare();
  if (name === "official") return official();
  throw new Error(`unknown endpoint ${name}`);
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "RpcError";
  }
  /** Too much work for one call: the caller should shrink the request. */
  get tooBig(): boolean {
    const m = this.message.toLowerCase();
    return (
      this.httpStatus === 504 ||
      this.httpStatus === 502 ||
      this.httpStatus === 413 ||
      m.includes("timeout") ||
      m.includes("timed out") ||
      m.includes("exceed") ||
      m.includes("too many") ||
      m.includes("limit") ||
      m.includes("range") ||
      m.includes("response size")
    );
  }
}

type Body<T> = { result?: T; error?: { code: number; message: string } };

export type CallStats = { ms: number; bytes: number };

export class Rpc {
  private chain: Promise<unknown> = Promise.resolve();
  private lastEnd = 0;
  private id = 0;
  calls = 0;
  bytes = 0;

  constructor(readonly ep: Endpoint) {}

  /** One JSON-RPC call; serialized per endpoint. Retries 429 and transient network failures; throws RpcError. */
  call<T>(method: string, params: readonly unknown[], timeoutMs?: number): Promise<{ result: T } & CallStats> {
    const run = async () => this.callNow<T>(method, params, timeoutMs ?? this.ep.timeoutMs);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private async callNow<T>(method: string, params: readonly unknown[], timeoutMs: number) {
    let transient = 0;
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastEnd + this.ep.minGapMs - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      const t0 = performance.now();
      let res: Response;
      let text: string;
      // One watchdog covers the request and the body read: a stalled body must not hang the pull.
      const ctrl = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, timeoutMs);
      const aborted = new Promise<never>((_, reject) =>
        ctrl.signal.addEventListener("abort", () => reject(new Error("watchdog timeout"))),
      );
      try {
        res = await Promise.race([
          fetch(this.ep.url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": USER_AGENT,
              ...(this.ep.fresh ? { connection: "close" } : {}),
              ...this.ep.headers,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
            signal: ctrl.signal,
            ...(this.ep.fresh ? { keepalive: false } : {}),
          }),
          aborted,
        ]);
        text = await Promise.race([res.text(), aborted]);
      } catch (err) {
        this.lastEnd = Date.now();
        const msg = scrub(err);
        // A timeout is a size signal for getLogs; let the caller shrink. Other network errors: retry a few times.
        if (timedOut || msg.toLowerCase().includes("timeout") || msg.toLowerCase().includes("timed out")) {
          throw new RpcError(`${this.ep.name} ${method}: timeout after ${timeoutMs} ms`, undefined, 504);
        }
        // eth_getLogs gets two quick retries: a repeated reset usually means an oversized response, which the
        // caller answers by shrinking the range. Other calls get five.
        const limit = method === "eth_getLogs" ? 2 : 5;
        if (++transient <= limit) {
          console.warn(`${this.ep.name} ${method}: ${msg.slice(0, 120)}; retry ${transient}/${limit}`);
          await Bun.sleep(1000 * 2 ** transient);
          continue;
        }
        throw new RpcError(`${this.ep.name} ${method}: ${msg}`);
      } finally {
        clearTimeout(timer);
      }
      this.lastEnd = Date.now();
      this.calls++;
      this.bytes += text.length;
      const ms = performance.now() - t0;
      if (res.status === 429) {
        if (attempt >= 8) throw new RpcError(`${this.ep.name} ${method}: HTTP 429, giving up`, undefined, 429);
        await Bun.sleep(Math.min(60_000, 3_000 * 2 ** Math.min(attempt, 4)));
        continue;
      }
      if (res.status >= 500 && res.status !== 504 && res.status !== 502 && ++transient <= 5) {
        await Bun.sleep(1000 * 2 ** transient);
        continue;
      }
      let body: Body<T>;
      try {
        body = JSON.parse(text) as Body<T>;
      } catch {
        throw new RpcError(
          `${this.ep.name} ${method}: HTTP ${res.status}, non-JSON body: ${scrub(text.slice(0, 200))}`,
          undefined,
          res.status,
        );
      }
      if (body.error) {
        const m = scrub(body.error.message);
        if (/rate|too many requests|429/i.test(m) && attempt < 8) {
          await Bun.sleep(Math.min(60_000, 3_000 * 2 ** Math.min(attempt, 4)));
          continue;
        }
        throw new RpcError(`${this.ep.name} ${method}: ${m}`, body.error.code, res.status);
      }
      if (!res.ok) throw new RpcError(`${this.ep.name} ${method}: HTTP ${res.status}`, undefined, res.status);
      if (body.result === undefined) throw new RpcError(`${this.ep.name} ${method}: empty response`);
      return { result: body.result, ms, bytes: text.length };
    }
  }
}

export const hex = (n: number | bigint) => `0x${n.toString(16)}`;
