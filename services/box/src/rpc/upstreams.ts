// The RPC upstreams the box may use, with the limits measured on 2026-11-03/04 (docs/owner-checklist.md, "Now 0"
// and "Plan deltas": chain facts and RPC use).
//
// The client sends one call per HTTP request to every upstream: OrbitFlare's free plan allows a batch size of 1,
// and single calls let each one fall back on its own.

import type { Secret } from "../secret";

export interface UpstreamSpec {
  /** Printable name. Logs, /health and response headers only ever show this, never the URL. */
  name: string;
  /** Full endpoint URL, including any key. */
  url: Secret;
  ratePerSec: number;
  burst: number;
  maxInFlight: number;
  /** Inclusive block span one eth_getLogs may cover (toBlock − fromBlock + 1). */
  maxLogSpan: number;
  maxLogsInFlight: number;
  /** Addresses one log filter may carry; larger filters are split into several calls. */
  maxLogAddresses?: number;
  timeoutMs: number;
  logsTimeoutMs: number;
  /**
   * Request headers carrying a key (Pinax's X-Api-Key, the Robinhood Chain provider's X-API-Key): secrets, revealed only
   * into this upstream's requests, which follow no redirect.
   */
  headers?: Readonly<Record<string, Secret>>;
  /**
   * Taken only when a call names it (`only`): never in the fallback order and never probed. The deep-archive upstream
   * for late proofs (Pinax), whose free quota is spent only then.
   */
  reserved?: boolean;
}

export type UpstreamLimits = Omit<UpstreamSpec, "name" | "url">;

const TIMEOUTS = { timeoutMs: 10_000, logsTimeoutMs: 20_000 } as const;

export const LIMITS = {
  /**
   * OrbitFlare free plan (Amsterdam host, key as ?api_key=): 25 req/s, batch size 1, one eth_getLogs in flight,
   * eth_getLogs over at most 150 blocks inclusive (with real blockTimestamp), archive eth_call.
   * rate 22/s + burst 3 keeps any sliding second at or below 25.
   */
  orbitflare: { ratePerSec: 22, burst: 3, maxInFlight: 8, maxLogSpan: 150, maxLogsInFlight: 1, ...TIMEOUTS },
  /**
   * The official endpoint: ~3 req/s, wide log queries time out above 10k logs, log blockTimestamp reads 0, state
   * ~6,000 blocks back. It returned 403 (Cloudflare 1010) to a default client User-Agent, so every call sends ours.
   */
  official: { ratePerSec: 2, burst: 1, maxInFlight: 2, maxLogSpan: 1_000, maxLogsInFlight: 1, ...TIMEOUTS },
  /** PublicNode: no key, no tight rate limit, a ~90-block window and at most 10 addresses per log filter. */
  publicnode: { ratePerSec: 5, burst: 2, maxInFlight: 4, maxLogSpan: 90, maxLogsInFlight: 2, maxLogAddresses: 10, ...TIMEOUTS },
  /**
   * Pinax (owner, 2026-11-08): a deep archive the prover asks only for a proof past the public reach (about tau + 8 s),
   * through `only`; a low rate, so its free quota is spent only then. Never in the fallback order (reserved).
   */
  pinax: { ratePerSec: 1, burst: 2, maxInFlight: 2, maxLogSpan: 1, maxLogsInFlight: 1, timeoutMs: 4_000, logsTimeoutMs: 4_000 },
  /** The official testnet endpoint (staging, P2.7). Limits unmeasured; kept as polite as the mainnet one. */
  testnet: { ratePerSec: 3, burst: 2, maxInFlight: 2, maxLogSpan: 1_000, maxLogsInFlight: 1, ...TIMEOUTS },
  /**
   * Elysium: the box's provider endpoint (ELYSIUM_RPC_URL, its own key on each box). Its plan's limits are not written
   * down yet, so it is held to a free tier's polite share until they are: 10 calls a second and a burst of 2.
   */
  elysium: { ratePerSec: 10, burst: 2, maxInFlight: 6, maxLogSpan: 1_000, maxLogsInFlight: 1, ...TIMEOUTS },
  /** Kinetiq's public endpoint: shared by every user and not meant for production traffic, so the fallback only. */
  kinetiq: { ratePerSec: 2, burst: 1, maxInFlight: 2, maxLogSpan: 1_000, maxLogsInFlight: 1, ...TIMEOUTS },
  /**
   * Solana: Helius on the owner's paid plan (the shared HELIUS_API_KEY), at the Solana line's per-process share: 20 a
   * second and a burst of 5, 12 in flight. Log limits do not apply to Solana.
   */
  helius: { ratePerSec: 20, burst: 5, maxInFlight: 12, maxLogSpan: 1, maxLogsInFlight: 1, ...TIMEOUTS },
  /** api.mainnet-beta.solana.com and PublicNode: keyless fallbacks at 4 a second, as the Solana line holds them. */
  solanaPublic: { ratePerSec: 4, burst: 2, maxInFlight: 4, maxLogSpan: 1, maxLogsInFlight: 1, ...TIMEOUTS },
  /**
   * Robinhood Chain as a memecoin origin (ELYSIUM_RH_RPC_URL, ELYSIUM_RH_ARCHIVE_RPC_URL: the signer's Pons marks and the
   * watchdog's rechecks). Their plans' limits are unverified (docs/params-elysium.md, "Memecoins"), so each is held to a
   * free tier's polite share, as Elysium's provider is: 10 calls a second and a burst of 2.
   */
  rhProvider: { ratePerSec: 10, burst: 2, maxInFlight: 6, maxLogSpan: 1_000, maxLogsInFlight: 1, ...TIMEOUTS },
} as const satisfies Record<string, UpstreamLimits>;
