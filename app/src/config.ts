// Site constants. Chain constants (ids, RPCs, addresses) come from @sagitta/config, the only place addresses live:
// the core contracts in Elysium's deployment records, and $SAGITTA in the same record's burn block.
// The house token's helpers through their own module: the package's main entry carries Robinhood Chain's lists, which
// this bundle never needs (check-build.ts holds the bundle to carrying none of them)
import { houseStage, houseTokenOfRecord, parseHouseToken, type HouseToken } from "@sagitta/config/sagitta";
import type { Address } from "./data/types";
import { NETWORK } from "./network";

export const SITE_URL = "https://sagitta.broker";
export const DOCS_URL = "https://docs.sagitta.broker";
/** Every client reads through the public API (owner checklist, "API and web"). Vite defines it at build time; the
 *  fallback is for code that runs unbuilt (the unit tests). Whether the board is the mock instead is the build's
 *  choice (`--mode mock`, dev only): `MOCK` in ./data. */
export const API_URL = typeof __SAGITTA_API__ === "string" ? __SAGITTA_API__ : "https://api.sagitta.broker";
/**
 * Cloudflare Turnstile (owner, 2026-11-07): the page passes its invisible check and trades the token for a site token
 * (src/session), which gets the site's budget at the API. The key is defined per build (scripts/build-mode.ts); the
 * fallback, for code that runs unbuilt (the unit tests), is Cloudflare's always-pass test key.
 */
export const TURNSTILE_SITE_KEY = typeof __TURNSTILE_SITE_KEY__ === "string" ? __TURNSTILE_SITE_KEY__ : "1x00000000000000000000BB";
/** Turnstile's script: the one third-party script the site loads (scripts/build-mode.ts names the same URL). */
export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
/** The global the script calls once loaded, and the exact URL the page loads (index.html preloads the same one). */
export const TURNSTILE_ONLOAD = "sagittaTurnstileLoaded";
export const TURNSTILE_LOAD_URL = `${TURNSTILE_SCRIPT}&onload=${TURNSTILE_ONLOAD}`;

export const X_HANDLE = "sagittabroker";
export const X_URL = `https://x.com/${X_HANDLE}`;
export const TELEGRAM_URL = "https://t.me/sagittabroker";
/** The source code. Public at launch (docs/runbooks/mainnet.md §7.1); the site goes live at the same step. */
export const GITHUB_URL = "https://github.com/bryceweiner/sagitta.broker";

/**
 * The chain the site trades on: Elysium (99901). The production build knows mainnet only: the staging build
 * (`bun run build:staging`) swaps ./network.ts for ./network.staging.ts at build time, the one app file that imports
 * `@sagitta/config/elysium-testnet` (the production build fails on any testnet marker in its output:
 * packages/config/scripts/no-testnet.ts, and a source-level test in packages/config holds every other file to it).
 */
export const CHAIN = NETWORK.chain;
/** "staging" only in the staging build. */
export const BUILD = NETWORK.build;
/** The core contracts on CHAIN, or null until they are deployed there. */
export const DEPLOYMENT = NETWORK.deployment;
/**
 * Where the site reads the chain (owner, 2026-11-07: each visitor's browser reads the chain's public endpoints on its own
 * IP's allowance): the network's endpoints, in order (src/network.ts: Kinetiq's public RPC, then the second endpoint the
 * owner supplies, when there is one), called straight from the visitor's browser with nothing of ours attached
 * (wallet/chain.ts falls back from the first to the next). Most numbers come from the API instead. A test build may swap
 * in one endpoint of its own (SAGITTA_CHAIN_RPC; a production build refuses it).
 */
export const CHAIN_RPCS: readonly string[] = typeof __SAGITTA_CHAIN_RPC__ === "string" && __SAGITTA_CHAIN_RPC__ ? [__SAGITTA_CHAIN_RPC__] : NETWORK.rpcs;

/** Fixed for both market kinds (owner, 2026-11-04). */
export const LEVERAGE = 100;
/** 4% in, 4% out. */
export const FEE = 0.04;
/** 60% pots, 30% burn, 10% bounties; with a referrer 60 / 20 / 10 / 10. */
export const FEE_SPLIT = { pots: 60, burn: 30, bounty: 10 } as const;
export const FEE_SPLIT_REF = { pots: 60, burn: 20, bounty: 10, referrer: 10 } as const;

/** Polling floor: no client polls faster (owner checklist, "RPC use"). No websockets anywhere. */
export const POLL_MIN_MS = 4_000;
export const POLL_MS = 10_000;
/**
 * The chain's own polls (owner, 2026-11-07: "chain polls slow to every 10–15 s"), against the public endpoint's per-IP
 * limit (Kinetiq does not publish one; its docs call the endpoint not meant for production traffic, so the site keeps to
 * these slow polls, under one call a second for an open page, and the second endpoint takes over when the first fails):
 * the open market's pots and NAV every 10 s, the wallet's own holdings every 15 s. Everything else comes from the API.
 */
export const CHAIN_VIEW_MS = 10_000;
export const CHAIN_ACCOUNT_MS = 15_000;
/**
 * A wallet's portfolio (/me and /p/:wallet): one API call (GET /api/portfolio), the indexer's holdings at the board's
 * NAV, every 30 s. No chain read: the open market's ticket reads its own market live (CHAIN_ACCOUNT_MS).
 */
export const PORTFOLIO_MS = 30_000;

/**
 * Smallest commit the ticket offers before the chain's own minimum is read (the Registry's mintGate): minMint's default
 * in docs/params-elysium.md, 0.05 HYPE.
 */
export const MIN_MINT_WEI = 5n * 10n ** 16n;
/** Smallest redeem by value before the market's own minRedeem is read: its default, 0.0001 HYPE. */
export const MIN_REDEEM_WEI = 10n ** 14n;
/**
 * What Max on Buy leaves in the wallet for gas: a ~135k-gas commit at over 7 gwei, many times Elysium's 0.5 gwei
 * floor (docs/elysium-feasibility.md).
 */
export const GAS_RESERVE_WEI = 10n ** 15n;

/**
 * $SAGITTA as this build reads it: the deployment record's burn block (packages/config houseTokenOfRecord: the house
 * token the deploy's launch setup gave the BurnVault, from the deploy on; none before it), or, in the mock board's build
 * only, the stand-in SAGITTA_MOCK_HOUSE names (vite.config.ts: an address for the token alone, or "none"). Empty in
 * every other build, so the committed record is what ships. The token alone either way: no market lists on it here.
 */
const HOUSE_RECORD: HouseToken = typeof __SAGITTA_HOUSE__ === "string" && __SAGITTA_HOUSE__ ? parseHouseToken(JSON.parse(__SAGITTA_HOUSE__)) : houseTokenOfRecord(DEPLOYMENT);

/** The house coin as the site shows it. */
export type House = {
  readonly symbol: "SAGITTA";
  /** $SAGITTA's address once the deployment record's burn block names it (launch day on), else null. */
  readonly address: Address | null;
  /**
   * A market on it is listed and recorded (the Robinhood Chain line's switch-on record). Never on Elysium, where no
   * market lists on $SAGITTA (the burn runs from the launch setup without one); the field stays for that shape.
   */
  readonly listed: boolean;
  /**
   * The switch-on's own market, once a record names it (`market`): the house link and pin open exactly this one, so a
   * market someone else listed on the coin first never takes them. Null on Elysium, and when a record names no market
   * (it kept an earlier lister's): then the coin's lead market stands in.
   */
  readonly market: Address | null;
};

/**
 * The house coin from the record (packages/config/src/sagitta.ts). $SAGITTA launches on Montra (a Uniswap v4 pool
 * against native HYPE, with no curve and no graduation) before the deploy, and the burn runs from the deploy's launch
 * setup; no market lists on it here. Once the launch deploy's record is written (its burn block names the token), the
 * production build names it: the coin strip and the burn vault show, burns counted from the first. The staging build
 * (testnet, where it does not exist) has no address and no market.
 */
export function houseOf(record: HouseToken, build: "production" | "staging"): House {
  if (build !== "production" || record.token === null) return { symbol: "SAGITTA", address: null, listed: false, market: null };
  const listed = houseStage(record) === "switched-on";
  return { symbol: "SAGITTA", address: record.token, listed, market: listed && record.market ? record.market : null };
}

export const HOUSE: House = houseOf(HOUSE_RECORD, NETWORK.build);
/**
 * The coin of the board's house market: $SAGITTA once a market on it is listed and recorded, else none (always on
 * Elysium: no market lists on $SAGITTA, so no market is pinned as the house's or carries the hero chip). Matched by
 * address, never by ticker: listing is permissionless and a ticker is the coin's own symbol(), so anyone can list a
 * copycat.
 */
export const houseCoin = (h: House): Address | null => (h.listed && h.address ? h.address : null);
export const HOUSE_COIN: Address | null = houseCoin(HOUSE);
/**
 * The one house market among the house coin's markets (the house link's, the pin's, the coin strip's): the recorded
 * market when a record names one, and none while it is not among them (never a sibling in its place); `lead` of them
 * only when no market is recorded. On Elysium there is none (HOUSE_COIN is null).
 */
export function pickHouseMarket<T>(coinMarkets: readonly T[], keyOf: (m: T) => string, h: Pick<House, "market">, lead: (ms: readonly T[]) => T | null): T | null {
  if (h.market) return coinMarkets.find((m) => sameAddress(keyOf(m), h.market)) ?? null;
  return lead(coinMarkets);
}
/**
 * Feed markets every visitor gets pinned. Feeds list only from the timelocked allowlist, one per underlying, so no
 * lister can copy one; they are matched by their Chainlink pair until packages/config carries the proxy addresses.
 * A feed can carry several markets (siblings), and every market on a pinned feed is pinned.
 */
export const DEFAULT_FEED_PINS: readonly string[] = ["BTC / USD", "SOL / USD"];

export const sameAddress = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export const explorerTx = (hash: string) => `${CHAIN.explorer}/tx/${hash}`;
export const explorerAddress = (address: string) => `${CHAIN.explorer}/address/${address}`;

/** The public JSON endpoints the onboarding card links (its first five; links.test.tsx checks each is documented). */
export const API_ENDPOINTS = ["/api", "/api/markets", "/api/feed", "/api/winners", "/api/leaders", "/api/price"] as const;
