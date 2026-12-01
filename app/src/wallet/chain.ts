// Elysium for viem and wagmi, from @sagitta/config: mainnet (99901) in the production build, its testnet in the
// staging build (config.ts CHAIN, which the build's network module sets), with HYPE as the native coin. Browser reads go
// straight to the network's public endpoint (owner, 2026-11-07), each visitor on its own IP's allowance. Nothing of ours
// rides along: no site token, no header, no cookie, no referrer. pollingInterval is 4 s for the rare on-demand waits (a
// receipt after a send): viem's default for a chain with fast blocks is far shorter, which the owner checklist rules out
// ("RPC use"). The site's own chain polls are slower still (config.ts CHAIN_VIEW_MS, CHAIN_ACCOUNT_MS).
//
// A public endpoint that answers 429 (or a JSON-RPC "limit exceeded") rests for its Retry-After, else 10 s doubling to
// 2 minutes, and every call skips it meanwhile: the fallback goes to the next endpoint at once, and when all of them
// rest, a read fails fast, so a page keeps what it shows (or the API's numbers) instead of hammering the limit.
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { defineChain, fallback, http, type Transport } from "viem";
import { CHAIN, CHAIN_RPCS, POLL_MIN_MS } from "../config";

export const elysium = defineChain({
  id: CHAIN.id,
  name: CHAIN.name,
  nativeCurrency: CHAIN.nativeCurrency,
  rpcUrls: { default: { http: [CHAIN_RPCS[0] ?? CHAIN.publicRpc] } },
  blockExplorers: { default: { name: `${CHAIN.name} explorer`, url: CHAIN.explorer } },
  // Multicall3 sits at its usual address on both chains (docs/elysium-feasibility.md)
  contracts: { multicall3: { address: ELYSIUM_INFRA.multicall3 } },
});

export const POLLING_INTERVAL = POLL_MIN_MS;

/** How long an endpoint rests after a rate limit without a Retry-After, doubling per refusal in a row, and the cap. */
export const REST_MS = { first: 10_000, max: 120_000 } as const;

/** An endpoint resting after a rate limit: calls skip it until `until`. */
export class Resting extends Error {
  override readonly name = "Resting";
  constructor(readonly url: string, readonly until: number) {
    super(`${new URL(url).host} is resting after a rate limit`);
  }
}

/** Whether `e` (or its cause) is a call that went nowhere because every endpoint rests after a rate limit. */
export function isResting(e: unknown): boolean {
  for (let x = e as { cause?: unknown } | undefined, i = 0; x && i < 8; x = x.cause as typeof x, i++) if (x instanceof Resting) return true;
  return false;
}

type Rest = { until: number; strikes: number };
/** Per endpoint, shared by every client on the page (wagmi's and the reader's), so one 429 rests it for all. */
const rests = new Map<string, Rest>();

type ErrorLike = { status?: unknown; code?: unknown; details?: unknown; shortMessage?: unknown; message?: unknown; headers?: unknown; cause?: unknown };

/**
 * Whether `e` (or anything in its cause chain) is a rate limit: HTTP 429, JSON-RPC -32005 (limit exceeded) or 429, or
 * a node's own words for one. Only the node's words are read (viem's `details`), never a message that quotes the
 * request body.
 */
export function rateLimited(e: unknown): { retryAfterMs: number | null } | null {
  for (let x = e as ErrorLike | undefined, i = 0; x && i < 8; x = x.cause as ErrorLike | undefined, i++) {
    const words = typeof x.details === "string" ? x.details : typeof x.shortMessage === "string" ? x.shortMessage : x.cause === undefined && typeof x.message === "string" ? x.message : "";
    const limited = x.status === 429 || x.code === -32005 || x.code === 429 || /rate.?limit|too many requests/i.test(words);
    if (!limited) continue;
    const h = x.headers as { get?: (k: string) => string | null } | undefined;
    const ra = Number(h?.get?.("retry-after"));
    return { retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : null };
  }
  return null;
}

/** When the endpoint at `url` may be asked again (0: now). */
export function restingUntil(url: string): number {
  return rests.get(url)?.until ?? 0;
}

/** Forget every rest (tests). */
export function resetRests(): void {
  rests.clear();
}

/**
 * A rate limit from `url`: it rests for `retryAfterMs`, else 10 s doubling with each refusal in a row, up to 2 minutes.
 * Signals that arrive while it already rests (calls that were in flight, one 429 seen twice) extend nothing further.
 */
function limit(url: string, retryAfterMs: number | null, now: number): void {
  const r = rests.get(url);
  const active = !!r && r.until > now;
  const strikes = active ? r.strikes : (r?.strikes ?? 0) + 1;
  const wait = Math.max(1_000, Math.min(REST_MS.max, retryAfterMs ?? REST_MS.first * 2 ** (strikes - 1)));
  rests.set(url, { until: Math.max(active ? r.until : 0, now + wait), strikes });
}

/**
 * One public endpoint: plain fetch (no credentials, no referrer, no header but viem's content type), one call per
 * request, no retries of its own, and a rest after a rate limit: an HTTP 429 (seen on the response itself, whatever its
 * body says), or a JSON-RPC "limit exceeded".
 */
export function publicEndpoint(url: string, o: { fetchFn?: typeof fetch; now?: () => number } = {}): Transport {
  const now = o.now ?? Date.now;
  const inner = http(url, {
    batch: false,
    retryCount: 0,
    timeout: 10_000,
    fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer", mode: "cors" },
    onFetchResponse: (res) => {
      if (res.status !== 429) return;
      const ra = Number(res.headers.get("retry-after"));
      limit(url, Number.isFinite(ra) && ra > 0 ? ra * 1000 : null, now());
    },
    ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
  });
  return (opts) => {
    const t = inner(opts);
    const request = (async (args: Parameters<typeof t.request>[0], options?: Parameters<typeof t.request>[1]) => {
      const r = rests.get(url);
      if (r && r.until > now()) throw new Resting(url, r.until);
      try {
        const out = await t.request(args, options);
        rests.delete(url);
        return out;
      } catch (e) {
        const limited = rateLimited(e);
        if (limited) limit(url, limited.retryAfterMs, now());
        throw e;
      }
    }) as typeof t.request;
    return { ...t, request };
  };
}

/**
 * The site's chain transport: the network's public endpoints in order (CHAIN_RPCS), each with its rest after a rate
 * limit; a call that fails on one goes to the next at once, and a call no endpoint answered is not retried.
 */
export function transport(urls: readonly string[] = CHAIN_RPCS, o: { fetchFn?: typeof fetch; now?: () => number } = {}): Transport {
  const endpoints = urls.map((u) => publicEndpoint(u, o));
  if (endpoints.length === 1) return endpoints[0]!;
  return fallback(endpoints, { retryCount: 0 });
}
