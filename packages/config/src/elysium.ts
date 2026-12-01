// Elysium constants: Kinetiq's Arbitrum Orbit L2 for Hyperliquid, whose native coin is HYPE. Every address below was
// read on chain 99901 on 2026-11-27 (eth_getCode; EIP-55 checksummed); docs/elysium-feasibility.md records how, and
// `bun scripts/elysium/probe.ts` reads them again. This module holds mainnet only: the testnet's constants are in
// ./elysium-testnet (`@sagitta/config/elysium-testnet`), which only testnet tooling imports.

import type { Address } from "./rh";

export const ELYSIUM = {
  id: 99_901,
  name: "Elysium",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  /** Kinetiq's public endpoint. Shared by every user, and not meant for production traffic (Kinetiq's docs). */
  publicRpc: "https://rpc.elysium.kinetiq.xyz",
  explorer: "https://elysium.kinetiq.xyz/explorer",
  /** The parent chain, which the rollup settles to: HyperEVM. A Nitro header's `l1BlockNumber` is its height. */
  parentChainId: 999,
  /** Seconds per block, as Kinetiq states it (one block per 100 ms). */
  blockTime: 0.1,
  /** ArbGasInfo.getMinimumGasPrice(): the base fee never falls below it. */
  minBaseFeeWei: 500_000_000n,
  /** Contract size limits (eth_call creation probes): EIP-170's runtime cap and EIP-3860's initcode cap. */
  maxRuntimeBytes: 24_576,
  maxInitcodeBytes: 49_152,
} as const;

/**
 * An RPC upstream the box routes Elysium calls through. A provider's URL carries its key, so it comes from the box's
 * environment (`env`, a whole URL) and is never printed; Kinetiq's public endpoint is keyless (`url`).
 */
export interface ElysiumUpstream {
  readonly name: string;
  /** The variable holding the endpoint's whole URL (a provider's, key included). */
  readonly env?: string;
  /** A keyless endpoint. */
  readonly url?: string;
  /**
   * A variable that replaces the keyless endpoint's URL when set (a local node: the box's tests and a local rehearsal),
   * as RH_PUBLIC_RPC_URL replaced Robinhood Chain's official endpoint.
   */
  readonly override?: string;
}

/**
 * The box's two Elysium upstreams, in order: the box's own provider endpoint (ELYSIUM_RPC_URL: each box its own key, so
 * one box's quota never stalls the other's), then Kinetiq's public endpoint as the fallback (ELYSIUM_PUBLIC_RPC_URL in its
 * place for a local node). The public endpoint alone serves tests and probes; it is shared by every user and not meant
 * for production traffic.
 */
export const ELYSIUM_RPC: readonly ElysiumUpstream[] = [
  { name: "provider", env: "ELYSIUM_RPC_URL" },
  { name: "kinetiq", url: ELYSIUM.publicRpc, override: "ELYSIUM_PUBLIC_RPC_URL" },
];

/**
 * The second endpoint visitors' browsers read Elysium from, behind Kinetiq's public one: null until the owner supplies one
 * (docs/owner-checklist.md, Elysium item 11; never item 7, the plan's "free second Elysium RPC key", which is the boxes'
 * own ELYSIUM_RPC_URL). Browsers call it directly, so it ships in the bundle and is public: a provider's browser
 * endpoint (its key limited to the site's origin) or a keyless public one, never a box's key. Setting it
 * here is the whole change: the app's network (app/src/network.ts), its Content-Security-Policy and its build check read
 * ELYSIUM_BROWSER_RPCS (app/scripts/build-mode.ts NETWORK_RPCS must list the same, which check-build.test.ts holds), and
 * the browser falls back to it whenever the first rests after a rate limit (app/src/wallet/chain.ts).
 */
export const ELYSIUM_BROWSER_RPC_BACKUP: string | null = null;

/**
 * Why a browser endpoint cannot stand behind Kinetiq's, or null when it can: an https URL with a host of its own (not
 * Kinetiq's) and no credentials in its authority.
 */
export function browserRpcProblem(url: string): string | null {
  // read by pattern, not URL: this package is platform-free (no web or Node globals)
  const authorityOf = (u: string) => /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i.exec(u);
  const m = authorityOf(url);
  if (!m) return "is not a URL";
  if (m[1]!.toLowerCase() !== "https") return "is not https";
  if (m[2]!.includes("@")) return "carries credentials in its authority";
  if (m[2]!.toLowerCase() === authorityOf(ELYSIUM.publicRpc)![2]!.toLowerCase()) return "is Kinetiq's own endpoint";
  return null;
}

/** The public endpoints a visitor's browser reads Elysium from, in order: Kinetiq's, then the owner's second when set. */
export const ELYSIUM_BROWSER_RPCS: readonly string[] = [ELYSIUM.publicRpc, ...(ELYSIUM_BROWSER_RPC_BACKUP ? [ELYSIUM_BROWSER_RPC_BACKUP] : [])];

/**
 * The priority fee the keeper's sends tip (Elysium orders transactions by priority fee: docs/elysium-feasibility.md;
 * tips ran at about 0 on 2026-11-28). An ordinary send tips nothing. Two sends tip `lastChanceWei` per gas so they land
 * ahead of untipped traffic: a relayed round posted in the last 15 s of its 60 s post window (services/box
 * keeper/relay.ts), and every sentinel fire (keeper/sentinel.ts: a signer removal or a pause). No other send tips: the
 * burn's grid posts and the prover's freeze lifts raise their fee cap under the last-chance lift (keeper/lift.ts) and
 * tip nothing. 0.1 gwei on a 75,000-gas post is 0.0000075 HYPE (docs/params-elysium.md, "Keeper settings").
 */
export const ELYSIUM_TIP = { wei: 0n, lastChanceWei: 100_000_000n } as const;

/**
 * Nitro specifics, at the addresses Robinhood Chain uses. `block.number` and `blockhash()` are parent-chain values here
 * too: never use them for L2 logic.
 */
export const ELYSIUM_NITRO = {
  /** ArbSys: arbBlockNumber() 0xa3b1b31d, arbBlockHash(uint256) 0x2b407a82 (last 256 L2 blocks), arbOSVersion(). */
  arbSys: "0x0000000000000000000000000000000000000064",
  /** ArbGasInfo: getMinimumGasPrice() 0xf918379a. */
  arbGasInfo: "0x000000000000000000000000000000000000006C",
  /** The EIP-2935 history contract, indexed by L2 block number; it answers about 393,000 blocks back. */
  blockHashHistory: "0x0000F90827F1C53a10cb7A02335B175320002935",
  blockHashHistoryLength: 393_168,
} as const;

export const ELYSIUM_TOKENS = {
  /** Native HYPE as a Uniswap v4 currency. */
  hype: "0x0000000000000000000000000000000000000000",
  /** Wrapped HYPE (Kinetiq's contract list; look-alikes exist, so only this address). */
  whype: "0xbA876237B0F021A6c6D852d6c26E107997cC5E81",
} as const satisfies Record<string, Address>;

export const ELYSIUM_INFRA = {
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
  /** Deterministic deployments, as on Robinhood Chain. */
  createX: "0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
  /** Safe 1.4.1 at its canonical addresses (code on 99901, 2026-11-27); the testnet has none. */
  safe: {
    singletonL2v141: "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",
    proxyFactoryV141: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67",
    compatibilityFallbackHandlerV141: "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99",
    multiSendCallOnlyV141: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",
  },
} as const;

/**
 * The deploy's launch list (docs/decisions.md, "Launch list cap"; contracts/script/LaunchConfig.sol MAX_LAUNCH_FEEDS and
 * MAX_TX_GAS copy these, launch-sol.test.ts). Pass 2 lists every launch feed in one Registry.bootstrap transaction, and
 * Elysium caps a transaction at `maxTxGas` (ArbGasInfo.getGasAccountingParams' maxTxGasLimit, read on 99901 on
 * 2026-11-29; its L1 calldata price was 0). At about 73,000 gas a feed, `maxFeeds` take about 15M, under the cap with
 * forge's 130% gas estimate. The launch-list writer keeps the 13 Chainlink feeds and the most liquid stock tokens up to
 * `maxFeeds`; any stock token past it lists later through the timelock, as a new token does.
 */
export const ELYSIUM_LAUNCH = { maxFeeds: 200, maxTxGas: 32_000_000 } as const;

/**
 * Montra, the launchpad $SAGITTA launches on. A launch is one Uniswap v4 pool against native HYPE with Montra's launch
 * hook (dynamic-fee flag, tick spacing 200), holding the whole supply as one locked position. Montra's other contracts
 * are read from its registry (`get(bytes32)`, the key's ASCII right-padded), whose `poolManager` entry is pinned here.
 */
export const MONTRA = {
  registry: "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7",
  /** Uniswap v4's PoolManager on Elysium, where every Montra pool lives. */
  poolManager: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1",
  /**
   * Montra's launch hook, the registry's only `hooks()` entry (2026-11-28): every launch's pool key names it, its
   * `poolKey(poolId)` and `poolConfig(poolId)` describe the pool, and `currentBuyFeeRate(poolId)` is the buy fee in pips
   * it keeps on the HYPE leg (docs/elysium-feasibility.md).
   */
  hook: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC",
} as const satisfies Record<string, Address>;

/**
 * A Montra launch's pool key besides its token and MONTRA.hook: native HYPE as currency0, the dynamic-fee flag as its
 * fee (the hook sets each swap's fee) and tick spacing 200. contracts/script/LaunchConfig.sol copies these.
 */
export const MONTRA_LAUNCH = { dynamicFee: 0x800000, tickSpacing: 200 } as const;

/**
 * A Montra pool's stage, `poolConfig(poolId).stage` (Montra's LaunchHook.Stage; docs/decisions.md, "Montra's stage and
 * fees"): Below, then Crossed once a swap leaves the price past the graduation line (a sell back under it uncrosses it),
 * Graduated once the first swap of a later transaction confirms it (for good, with a Graduated(poolId) event; a pool
 * registered with no graduation offset is graduated from birth), then LpCrossed and LpActive.
 */
export const MONTRA_STAGE = { Below: 0, Crossed: 1, Graduated: 2, LpCrossed: 3, LpActive: 4 } as const;

/**
 * A Montra coin lists on its launch pool once that pool's stage is at least this (Montra.GRADUATED: stage >= 2, which
 * nothing undoes). contracts/src/core/lib/Montra.sol copies it (montra-sol.test.ts).
 */
export const MONTRA_GRADUATED = MONTRA_STAGE.Graduated;

/**
 * HYPE/USD for display (owner, 2026-11-28: "Use a free public source and create our own oracle on-chain to be
 * consumed"): a RelayedFeed the SignerSet deploys in the deploy's first pass, whose rounds the relay posts from
 * Hyperliquid's public HYPE mid price. It feeds the box's GET /api/price and, through it, the app, the share cards and
 * the CLIs. It is never registered in the Registry, so no market lists or settles on it. The feed's source word is
 * keccak256 of `sourceLabel`'s UTF-8 bytes; contracts/script/LaunchConfig.sol's HYPE_USD_* copy these
 * (launch-sol.test.ts).
 */
export const ELYSIUM_HYPE_USD = {
  sourceLabel: "hyperliquid:HYPE/USD",
  decimals: 8,
  description: "HYPE / USD",
  /**
   * The source (docs/decisions.md, "HYPE/USD"): Hyperliquid's public info API, POST {"type":"allMids"}, HYPE's mid (a
   * decimal string). A round's answer is floor(mid × 1e8) in integers, its observedAt the fetch time (unix seconds), its
   * ref the fetch time in milliseconds, and its flags 0.
   */
  info: "https://api.hyperliquid.xyz/info",
  coin: "HYPE",
  /** The cross-check: CoinGecko's free simple price; a mid more than `crossCheckBps` from it, when it answers, is refused. */
  crossCheck: "https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid&vs_currencies=usd",
  crossCheckId: "hyperliquid",
  crossCheckBps: 200,
  /** The cadence: a round once the mid has moved `moveBps` from the last posted answer, or `heartbeatS` after its observation. */
  moveBps: 50,
  heartbeatS: 3_600,
  /**
   * The watchdog: a posted answer must lie inside one of Hyperliquid's 1-minute candles (candleSnapshot, interval "1m")
   * its mid can come from, each [low, high] widened by `candleSlackBps`: every minute that [ref - 3 s, ref + 6 s] touches
   * (ref the fetch time in milliseconds; the fetch's 3 s limit, widened by the signer's 3 s clock gate either side), so
   * one candle, or two across a minute's end. On a miss it reads them again `recheckS` later and fires the sentinel if
   * it still misses.
   */
  candleSlackBps: 100,
  recheckS: 60,
  /** GET /api/price serves the feed's answer as USD per HYPE, and null once its observation is older than this. */
  staleS: 7_200,
} as const;
