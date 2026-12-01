// Box configuration from the environment, validated once at startup and never logged.
//
// loadConfig() always takes the environment as an argument (main.ts passes process.env), so tests never read a
// real .env. Problems are reported by variable name only, never with a value. Every key, token and endpoint URL is
// wrapped in Secret. Unset optional features (OrbitFlare, Telegram, Healthchecks, R2) are switched off cleanly;
// half-set ones are errors.

import { ISSUE_DEFAULTS, LIMIT_WINDOW_S, SITE_DEFAULTS, TIER_DEFAULTS } from "@sagitta/api-types";
import { houseStage, MAINNET, SAGITTA, type HouseToken } from "@sagitta/config";
import { ELYSIUM, ELYSIUM_RPC, ELYSIUM_TIP, type ElysiumUpstream } from "@sagitta/config/elysium";
import { ELYSIUM_RH_ARCHIVE_RPC, ELYSIUM_RH_RPC } from "@sagitta/config";
import { ELYSIUM_TESTNET, ELYSIUM_TESTNET_RPC } from "@sagitta/config/elysium-testnet";
import { keyedRpcUrl, SOLANA_RPC } from "@sagitta/config/solana";
import type { Deployment, ElysiumDeployment } from "@sagitta/config/deployments";
import { MAINNET_DEPLOYMENT, MAINNET_START_BLOCK } from "@sagitta/config/deployments/4663";
import { STAGING_DEPLOYMENT, STAGING_FIRST_LISTING_BLOCK } from "@sagitta/config/deployments/46630";
import { ELYSIUM_DEPLOYMENT } from "@sagitta/config/deployments/99901";
import { ELYSIUM_TESTNET_DEPLOYMENT } from "@sagitta/config/deployments/99801";
import { TESTNET } from "@sagitta/config/testnet";
import { dirname, join } from "node:path";
import { privateKeyToAddress } from "viem/accounts";
import pkg from "../package.json" with { type: "json" };
import { type BoxChain, type BoxDeployment, elysiumBoxDeployment, elysiumRecord, robinhoodBoxDeployment } from "./deployment";
import { type Level, LEVELS } from "./log";
import { LIMITS, type UpstreamSpec } from "./rpc/upstreams";
import { Secret } from "./secret";

export type Env = Readonly<Record<string, string | undefined>>;
export type Network = "mainnet" | "testnet";
export type Address = `0x${string}`;
export type { BoxChain, BoxDeployment } from "./deployment";

export const VERSION: string = pkg.version;

export interface TelegramConfig {
  token: Secret;
  apiBase: string;
  chats: { ops: string; feed: string | null };
}

export interface R2Config {
  /** https://<account id>.r2.cloudflarestorage.com: a URL, so a Secret like every other endpoint. */
  endpoint: Secret;
  bucket: string;
  accessKeyId: Secret;
  secretAccessKey: Secret;
  /** Key prefix inside the bucket, ending in "/". */
  prefix: string;
}

/**
 * The API's tiers (api/gate.ts): calls per window per IP for callers without a key, per key with one, and per site
 * token for the site's own pages, under a per-IP ceiling across tokens (siteIp). session: POST /api/session calls per
 * window per IP. siteHosts: the hostnames a Turnstile check may have been passed on (exact, or `*.<host>` for any one
 * label under a host: the staging Pages previews). session is counted per IP, an IPv6 caller by its /48; sessionGlobal
 * for the whole box.
 */
export interface LimitsConfig {
  windowMs: number;
  site: number;
  siteIp: number;
  session: number;
  /** Turnstile checks per window for the whole box (API_SESSION_GLOBAL_LIMIT). */
  sessionGlobal: number;
  /**
   * Cache misses per window per IP on the share-card routes (/api/og renders, /api/page meta), which are otherwise exempt
   * from the gate (API_CARD_MISS_LIMIT): a hit costs nothing, a miss renders or rebuilds.
   */
  cardMiss: number;
  key: number;
  external: number;
  siteHosts: readonly string[];
  /** Free keys issued per IP, and per address, per day. */
  issuePerIp: number;
  issuePerAddress: number;
  /** The host key challenges name: api.sagitta.broker, or api-staging.sagitta.broker on testnet. */
  domain: string;
}

/**
 * Each network's site hosts, when SITE_HOSTS is unset: where its pages are served, so where Turnstile runs. Testnet's
 * are this line's staging app, which deploys to the Pages project `sagitta-ely` (infra/pages/deploy.sh ely-staging):
 * staging.sagitta.broker and the project's pages.dev hosts (its staging alias and each deployment's own URL). Never the
 * Robinhood Chain line's project (`sagitta`, sagitta-39c.pages.dev). Cloudflare adds a suffix when a project's name is
 * taken as a subdomain: when `sagitta-ely`'s host is not sagitta-ely.pages.dev, ELYSIUM_STAGING_SITE_HOSTS names it.
 */
export const DEFAULT_SITE_HOSTS: Readonly<Record<Network, readonly string[]>> = {
  mainnet: ["sagitta.broker", "www.sagitta.broker"],
  testnet: ["staging.sagitta.broker", "*.sagitta-ely.pages.dev"],
};

/** Cloudflare Turnstile (owner, 2026-11-07): its secret key turns site sessions on (api/session.ts). */
export interface TurnstileConfig {
  secret: Secret;
}

/** Which half of the two-box split this process is (design §7.1): the API box, or the keeper box (no API, no indexer). */
export type BoxRole = "api" | "keeper";
/** The keeper's part: the primary acts at once; the standby (on the API box) only on work still undone after a delay. */
export type KeeperRole = "primary" | "standby";
/** A jittered delay: each wait is drawn uniformly from [min, max] ms. */
export type DelayRange = readonly [number, number];

export interface BoxConfig {
  /** BOX_ROLE: "api" (the API, the indexer, the alerts and the keeper) or "keeper" (the keeper and its alerts only). */
  role: BoxRole;
  /**
   * COMING_SOON (owner, 2026-11-09): the closed front. It closes only the public surface: the site's hosts get the
   * landing page (site/landing.ts) and every other request answers 401 Unauthorized, but a /health asked on loopback by
   * the box itself (site/front.ts). Behind it the box runs as usual (the keeper, prover, indexer, listings, alerts,
   * backups, the governance watch and the signer) once it has something to run: a deployment record, or the setup's
   * WATCH_* contracts. Before either (closedOnly), the process is the closed front alone: no database, keeper, RPC or
   * key. Off by default. Only `infra/box/deploy.sh coming-soon on|off` flips it on the box.
   */
  comingSoon: boolean;
  /**
   * BOX_SITE_DIR: the app's production build the site's hosts serve while COMING_SOON is off (site/files.ts). Default:
   * the release's site/ directory, which `deploy.sh ely-production` fills from app/dist when that build passes check-build.
   * Without a build there, the site's hosts get the landing page.
   */
  siteDir: string;
  /** BOX_NETWORK: production ("mainnet") or staging ("testnet"). */
  network: Network;
  /**
   * The chain the box runs on (docs/decisions.md, "The box on Elysium", shared decision 4): Elysium, always, in
   * production (mainnet 99901, testnet 99801). Robinhood Chain (4663, 46630) remains only for the Robinhood Chain tests,
   * which ask for it through loadConfig's `records.chain`; no variable selects it.
   */
  chain: BoxChain;
  chainId: number;
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  revision: string;
  logLevel: Level;
  /** Take the client IP from CF-Connecting-IP: the box listens on loopback, behind the Cloudflare Tunnel. */
  trustCloudflare: boolean;
  /**
   * A box only this machine can reach: BOX_HOST is loopback and BOX_TRUST_CLOUDFLARE=0 (no tunnel in front). Only such a
   * box may use Cloudflare's Turnstile test secrets and example.com (the test keys' hostname) as a site host, and only
   * there may a site session be asked for from a plain-http localhost page.
   */
  local: boolean;
  userAgent: string;
  /** Blocks per indexer eth_getLogs when set (INDEXER_CHUNK_BLOCKS); null keeps the indexer's default. */
  indexerChunk: number | null;
  /**
   * The box's RPC upstreams on its chain. Elysium: its provider endpoint (ELYSIUM_RPC_URL, or ELYSIUM_TESTNET_RPC_URL on
   * testnet), then Kinetiq's public one (the `elysium` block's). Robinhood Chain (its tests): OrbitFlare, the official
   * endpoint, PublicNode and Pinax, or the testnet's endpoint.
   */
  upstreams: UpstreamSpec[];
  /**
   * The per-IP budget of upstream calls that API requests reading the chain for their caller may spend (the arena's who,
   * pools and POSTs; search): CHAIN_READS, fixed. The box's RPC serves only its own components, never an HTTP caller.
   */
  chainReads: { windowMs: number; maxPerWindow: number };
  limits: LimitsConfig;
  /** Site sessions (POST /api/session and the site tier): null when TURNSTILE_SECRET_KEY is unset, and then no one is the site. */
  turnstile: TurnstileConfig | null;
  /**
   * privateKey: KEEPER_PRIVATE_KEY, the keeper's signing key. It is generated on the box (`infra/box/deploy.sh keys
   * <target>` writes /etc/<user>/keeper.env, root 0600; staging's two boxes make theirs at their first deploy) and never
   * comes from the Mac's .env. address is KEEPER_ADDRESS, or the key's address when only the key is set; the two must
   * agree when both are.
   */
  keeper: {
    enabled: boolean;
    dryRun: boolean;
    /** The cadence of every lane but the send lane (KEEPER_LOOP_MS): the watch and scan chores. */
    loopMs: number;
    /** The send lane's cadence (KEEPER_SEND_MS): how often retire and execute read needsWork() and send what is due. */
    sendLoopMs: number;
    /** How long a send may stay pending before the signer checks it and replaces it at a higher fee (KEEPER_STUCK_MS). */
    stuckMs: number;
    address: Address | null;
    privateKey: Secret | null;
    minBalanceWei: bigint;
    /**
     * The market chores' economics (keeper/work.ts). requireProfit: send a bounty-paying call only when its simulated
     * bounty covers its gas cost plus marginBps (KEEPER_REQUIRE_PROFIT; on by default on mainnet, off on testnet, where
     * staging always sends). Claims and fee collections follow the same rule, above minClaimWei and minCollectWei.
     */
    requireProfit: boolean;
    marginBps: number;
    /**
     * The gas the send lane's sends may reserve in any 60 s (KEEPER_ROUND_GAS_CAP, a rolling budget however often its
     * rounds run); the listings lane has a budget of the same size per round of its own.
     */
    roundGasCap: bigint;
    /** execute(maxTickets): at most 64, the Market's own cap. */
    maxTickets: number;
    /** Sends one market chore may make in one round. */
    maxSends: number;
    minClaimWei: bigint;
    minCollectWei: bigint;
    /** A Feed market's backlog is walked unpaid when a waiting ticket is worth at least this (core.md §11.1). */
    feedTicketWei: bigint;
    /**
     * The gas those unpaid Feed executes may spend over a rolling 24 h (KEEPER_WAIVER_BUDGET_ETH, default 0.1 HYPE):
     * reached, ops are told once and a big ticket waits for a paying call until the day's spend drops. 0: no unpaid
     * Feed executes at all.
     */
    waiverBudgetWei: bigint;
    /** The first block a MarketCreated can be in, for the factory-log fallback (default: the chain's record's). */
    marketsFromBlock: number | null;
    /** KEEPER_ROLE: primary (the keeper box) or standby (the API box: acts only on work still undone after a delay). */
    role: KeeperRole;
    /**
     * The standby's delays (design §7.2): a v4 target is posted only if still unposted STANDBY_PROVE_DELAY_MS after
     * its second; an execute only once its market has stayed due STANDBY_EXEC_DELAY_MS; a grid reading and a window's
     * burn only if still undone STANDBY_BURN_DELAY_MS into the window. Ignored by a primary.
     */
    standby: { proveMs: DelayRange; execMs: DelayRange; burnMs: DelayRange };
    /** KEEPER_PEER_ADDRESS: the other box's keeper, whose balance this box watches too (both keys need funding). */
    peerAddress: Address | null;
    /** The most a send-lane or listings send pays a gas unit (KEEPER_MAX_FEE_GWEI, default 1 gwei). */
    maxFeeWei: bigint;
  };
  /**
   * The v4 prover (keeper/prover.ts): a lane of its own every PROVER_LOOP_MS that posts every v4 target second within
   * its fetch deadline, with its own gas budget (PROVER_GAS_CAP per rolling 60 s) and its own alarm. On wherever the
   * deployment has v4 contracts, unless PROVER_ENABLED=0. order: PROVE_ORDER, exposure (the default) or time.
   */
  prover: {
    enabled: boolean;
    loopMs: number;
    gasCap: bigint;
    order: "exposure" | "time";
    /**
     * The most a prove or burn send pays a gas unit (PROVER_MAX_FEE_GWEI, default 1 gwei: Elysium's base fee never falls
     * below its 0.5 gwei floor, which the Robinhood Chain line's 0.5 gwei default would never clear). On Elysium the
     * burn's grid readings and Montra coins' V4 proofs use it: a solitary grid post (445,452 gas as a transaction) then
     * costs at most about 4.5e14 wei of HYPE against the 2.4e14 grid fee the BurnVault credits it (a V4 ticket's proof fee
     * is the same 2.4e14), and the rolling hour's net spend cap below bounds the grid's (docs/params-elysium.md, "Keeper
     * settings").
     */
    maxFeeWei: bigint;
    /**
     * The rolling hour's net spend (gas on posts and no-ops less the fees credited for them) the prover and the burn's
     * grid posts may reach together (PROVER_NET_SPEND_CAP_ETH, default 0.5 HYPE: above the grid's own cap, which shares it).
     */
    netCapWei: bigint;
    /**
     * The last-chance lift (keeper/lift.ts, owner 2026-11-09): a prove or burn send past tau + 60 s, or for a due freeze,
     * may pay up to multipleBps / 10,000 times the base fee (PROVER_LIFT_MULTIPLE, 2), at most maxWei (PROVER_LIFT_MAX_GWEI,
     * 3 gwei), within the net-spend cap. Null: off (PROVER_LIFT_MULTIPLE=0, or a lift ceiling not above maxFeeWei).
     */
    lift: { multipleBps: number; maxWei: bigint } | null;
    /** The burn grid's posts' gas an hour, net of the grid fees the BurnVault credits the keeper (BURN_GRID_SPEND_CAP_ETH, 0.05 HYPE). */
    gridCapWei: bigint;
    /** Upstreams the prover asks first (PROVER_PREFER; default: the standby prefers "official", so one stall hits one box). */
    prefer: readonly string[];
  };
  /**
   * The burn lane (keeper/burn.ts): the four grid readings ahead of each window and buyAndBurn inside it, while the
   * vault's next spend is at least BURN_MIN_ETH (default 0.005 HYPE) and five grid fees; the keeper's grid fees claimed
   * when worth the gas; the hourly locked-depth check. BURN_ENABLED, on by default on mainnet.
   */
  burn: { enabled: boolean; minWei: bigint };
  /** SQUAT_RATIO: a quote route's bound pool this many times thinner than another pool on the same quote alerts (keeper/watch.ts). */
  squatRatio: number;
  /** TREASURY_SAFE: the Safe the make-whole batches pay from and the sweep pays to (default: the deployment's governance Safe). */
  treasury: Address | null;
  /**
   * The treasury sweep and the standby top-up (keeper/sweep.ts), on the keeper box only (BOX_ROLE=keeper): first, the
   * API box's keeper (KEEPER_PEER_ADDRESS) is topped up to topUpTargetWei once it is below topUpLowWei
   * (KEEPER_TOPUP_LOW_ETH 0.5, KEEPER_TOPUP_TARGET_ETH 1); then, at most once a day, the keeper's own claims made, its
   * balance above floatWei (KEEPER_SWEEP_FLOAT_ETH, 2.5) goes to the treasury Safe when that is at least minWei
   * (KEEPER_SWEEP_MIN_ETH, 0.25). Amounts in HYPE on this line (docs/params-elysium.md, "Keeper settings").
   * KEEPER_SWEEP_ENABLED: on by default on mainnet, off on testnet; never on the API box. A dry run (DRY_RUN) only logs
   * what it would send.
   */
  sweep: { enabled: boolean; floatWei: bigint; minWei: bigint; topUpLowWei: bigint; topUpTargetWei: bigint };
  /**
   * Automatic stock listings (listings/chores.ts): the daily check of config's stock list against the listing floor
   * that writes a Safe batch for each qualifying token's verified relayed feed, and the executions and listings after
   * the timelock's delay; they run once the box's chain is Elysium, on the API box. On by default on the mainnet API box
   * (once a deployment exists), off on testnet and always off on the keeper box (BOX_ROLE=keeper, where LISTINGS_ENABLED
   * is ignored and named as such only when set); dry run unless LISTINGS_DRY_RUN=0.
   */
  listings: {
    enabled: boolean;
    dryRun: boolean;
    pollMs: number;
    maxPerBatch: number;
    maxOpen: number;
    maxMarketsPerRound: number;
    /** An unsigned batch expires after this long (LISTINGS_EXPIRE_DAYS, 1 to 7), and an expired feed waits as long again. */
    expireMs: number;
    /** Each open listing is checked again at least this often until it is executed (LISTINGS_RECHECK_MINUTES). */
    recheckMs: number;
  };
  /**
   * The contracts the governance alerts watch while the chain's deployment record is still pending: the launch's
   * timelock, Safe, Registry and BurnVault from Deploy.s.sol's core.json (WATCH_*), so the box alerts during the
   * setup's 72 h. Ignored once a record exists. Null when unset.
   */
  governanceWatch: { timelock: Address; safe: Address; registry: Address; burnVault: Address; fromBlock: number } | null;
  /**
   * The core contracts on this chain, from its record through the box's adapter (deployment.ts): Elysium's
   * deployments/99901 or 99801 once deployed (null while pending); the Robinhood Chain tests' 4663 or 46630.
   */
  deployment: BoxDeployment | null;
  /**
   * Elysium (docs/decisions.md, "Elysium line"): the chain the relay posts to and reads, by BOX_NETWORK (mainnet 99901,
   * testnet 99801); its two RPC upstreams, the box's provider endpoint (ELYSIUM_RPC_URL, or ELYSIUM_TESTNET_RPC_URL on
   * testnet) then Kinetiq's public one; the priority tip, since Elysium orders transactions by priority fee (none on an
   * ordinary send, ELYSIUM_LAST_CHANCE_TIP_GWEI on a last chance, default 0.1: a relayed round in the last 15 s of its
   * post window, and every sentinel fire); and the relay's settings. On Elysium (every production box) it is the box's
   * own chain, and the relay's chores register once its record is deployed (app.ts, `relayRuns`); the Robinhood Chain
   * tests keep it beside their own chain, where the relay stays off.
   */
  elysium: ElysiumConfig;
  /**
   * Solana mainnet, which the signer and the watchdog read (Jupiter's block ids and their block times, the issuers' mint
   * histories, the Chainlink feed accounts): Helius by the shared HELIUS_API_KEY (ELYSIUM_SOLANA_RPC_URL, a whole URL,
   * over it), then the public endpoints; and the box's Jupiter key (the shared JUPITER_API_KEY), or null: keyless at half
   * the rate.
   */
  solana: { upstreams: UpstreamSpec[]; jupiterKey: Secret | null };
  /**
   * Robinhood Chain as a memecoin origin (Pons coins, docs/params-elysium.md "Memecoins"), which the signer proves marks
   * on and the watchdog rechecks them on: its own keyed endpoint (ELYSIUM_RH_RPC_URL, a whole URL that carries its key,
   * or ELYSIUM_RH_RPC_API_KEY in an X-API-Key header to that origin only), then the official one; and an archive endpoint
   * (ELYSIUM_RH_ARCHIVE_RPC_URL, the header too when it shares the origin) for state older than those keep (a mark
   * proven late, the watchdog's recheck), or null. Never the Robinhood Chain line's own upstreams (RH_*, ORBITFLARE_*).
   */
  rhOrigin: { upstreams: UpstreamSpec[]; archive: UpstreamSpec | null };
  telegram: TelegramConfig | null;
  /** Healthchecks ping URLs by check name, from HC_PING_<NAME>. */
  healthchecks: ReadonlyMap<string, Secret>;
  r2: R2Config | null;
  /** publicKey: BACKUP_PUBLIC_KEY, the key each snapshot is sealed to (backup/seal.ts); unset, snapshots go up as plain gzip. */
  backup: { hourUtc: number; minuteUtc: number; minFreeBytes: number; publicKey?: string };
  /** Non-fatal findings, by variable name (e.g. an unknown BOX_* variable). */
  warnings: readonly string[];
  /**
   * What a mainnet box runs without (backups to R2, Healthchecks checks): printed loudly by check-config and alerted at
   * start, since nothing outside the box would notice the loss. Empty on testnet.
   */
  gaps: readonly string[];
}

/** BoxConfig's `elysium`: Elysium's chain, its upstreams, the tip and the relay's settings. */
export interface ElysiumConfig {
  chainId: number;
  upstreams: UpstreamSpec[];
  /** The priority fee per gas an ordinary send tips, and a last-chance one (keeper/signer.ts). */
  tip: { wei: bigint; lastChanceWei: bigint };
  /** Elysium's deployment record for the network (packages/config deployments/99901 or 99801), or null while pending. */
  record: ElysiumDeployment | null;
  /**
   * The deployment the relay signs and posts for: Elysium's record once it is deployed; before that, from the deploy's
   * core.json (as WATCH_* does for the governance watch): ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY and ELYSIUM_FROM_BLOCK,
   * all three or none (beside a deployed record they may only repeat it). Null: no relay.
   */
  deployment: RelayDeployment | null;
  /** The price signer's socket (ELYSIUM_SIGNER_SOCKET, default /run/sagitta-ely-signer/signer.sock). */
  signerSocket: string;
  /**
   * The watchdog's brake on a round that does not recompute (ELYSIUM_WATCHDOG_PAUSE): pause new mints everywhere
   * (`global`, the default, as on the Solana line) or only on the markets reading the feed (`market`).
   */
  watchdogPause: "global" | "market";
}

/**
 * The Elysium deployment the relay, the watchdog and the signer serve: the SignerSet (it owns every relayed feed and
 * deploys them), the Registry (every factory version's markets register with it, so its MarketRegistered events name
 * every market of every version), the first block a round or a market can be in, and the HYPE/USD display feed (null:
 * the SignerSet's predicted feed for config's ELYSIUM_HYPE_USD, read from the chain). Today it comes from
 * ELYSIUM_SIGNER_SET, ELYSIUM_REGISTRY and ELYSIUM_FROM_BLOCK (core.json's signerSet, registry and startBlock); once the
 * box reads Elysium's deployment record, from the record's core.signerSet, core.registry, startBlock and core.hypeUsd.
 */
export interface RelayDeployment {
  readonly signerSet: Address;
  readonly registry: Address;
  readonly fromBlock: number;
  readonly hypeUsd: Address | null;
}

/** Where the price signer's socket is, unless ELYSIUM_SIGNER_SOCKET says otherwise. */
export const DEFAULT_SIGNER_SOCKET = "/run/sagitta-ely-signer/signer.sock";

/**
 * This box's systemd unit (infra/box, E9): the API box's sagitta-ely-box (staging's sagitta-ely-box-staging), the keeper
 * box's sagitta-ely-keeper (staging's sagitta-ely-staging-keeper). An operator line an alert prints names it, never the
 * other lines' units on the same boxes (sagitta-box, sagitta-keeper).
 */
export function boxUnit(c: Pick<BoxConfig, "network" | "role">): string {
  if (c.network === "testnet") return c.role === "keeper" ? "sagitta-ely-staging-keeper" : "sagitta-ely-box-staging";
  return c.role === "keeper" ? "sagitta-ely-keeper" : "sagitta-ely-box";
}

/** This box's infra/box/deploy.sh target, which an alert's `deploy.sh env <target>` and deploy lines name. */
export function boxTarget(c: Pick<BoxConfig, "network" | "role">): "ely-production" | "ely-keeper" | "ely-staging" | "ely-staging-keeper" {
  if (c.network === "testnet") return c.role === "keeper" ? "ely-staging-keeper" : "ely-staging";
  return c.role === "keeper" ? "ely-keeper" : "ely-production";
}

/**
 * The .env prefix deploy.sh reads this box's own settings from (`ELYSIUM_<NAME>` becomes the box's `<NAME>`): mainnet's
 * API box ELYSIUM_, its keeper box ELYSIUM_KEEPER_BOX_ for its bucket key and checks (ELYSIUM_ for the rest), staging's
 * ELYSIUM_STAGING_ and ELYSIUM_STAGING_KEEPER_BOX_.
 */
export function envPrefix(c: Pick<BoxConfig, "network" | "role">, own = false): string {
  const base = c.network === "testnet" ? "ELYSIUM_STAGING_" : "ELYSIUM_";
  return own && c.role === "keeper" ? `${base}KEEPER_BOX_` : base;
}

/**
 * The posters the relay's rounds may come from: this box's keeper and the other box's (KEEPER_PEER_ADDRESS). Each
 * box's signer signs only for its own box's keeper (ELYSIUM_SIGNER_POSTERS there), so these two are every poster the
 * signer set signs for, and the watchdog fires the sentinel on a round from any other.
 */
export function relayPosters(c: Pick<BoxConfig, "keeper">): Address[] {
  return [c.keeper.address, c.keeper.peerAddress].filter((a): a is Address => !!a);
}

/**
 * Whether the relay, its watchdog and the sentinel run on this box (and, with them, every other Elysium lane: the stock
 * watch, the listings, the readings ledger, the share prices, governance's feed identity): the box's own chain is
 * Elysium (every production box is) and its deployment record's Registry is the relay deployment's, which it is once the
 * network's record is deployed, the relay's deployment then being the record's. Before the record (a pending network) and
 * on the Robinhood Chain tests' chains, never. This is the one place that decides it.
 */
export function relayRuns(c: Pick<BoxConfig, "chainId" | "deployment" | "elysium">): boolean {
  const ed = c.elysium.deployment;
  return !!ed && !!c.deployment && c.chainId === c.elysium.chainId && c.deployment.core.registry.toLowerCase() === ed.registry.toLowerCase();
}

/**
 * Why the relay and the watchdog cannot run on this box as configured, or null. Two boxes run them (the keeper box's
 * primary, the API box's standby), and each box's keeper posts rounds: the watchdog takes a round from any poster but the
 * two keepers for a key that signed for someone else and fires the sentinel. So a box with a peer (the keeper box, or
 * the API box's standby) must name it in KEEPER_PEER_ADDRESS, or the other box's first round would remove its signer and
 * pause every market. A lone API box (primary, no keeper box yet) has no other poster.
 */
export function relayPeerProblem(c: Pick<BoxConfig, "role" | "keeper">): string | null {
  if (c.keeper.peerAddress) return null;
  if (c.role === "keeper") return "the keeper box's watchdog takes the API box's keeper for the other poster of the relay's rounds: set KEEPER_PEER_ADDRESS to it, or the API box's first round fires the sentinel";
  if (c.keeper.role === "standby") return "the standby's watchdog takes the keeper box's keeper for the other poster of the relay's rounds: set KEEPER_PEER_ADDRESS to it, or the keeper box's rounds read as mismatches";
  return null;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid box configuration:\n  ${problems.join("\n  ")}`);
    this.name = "ConfigError";
  }
}

/** The release's site/ directory: <release>/site, three levels above src/ (deploy.sh puts the app's build there). */
export const DEFAULT_SITE_DIR = join(import.meta.dir, "..", "..", "..", "site");

/** The indexer's store, beside box.sqlite: the indexer module writes it, the keeper reads it (read-only). */
export function indexerDbPath(c: Pick<BoxConfig, "dbPath">): string {
  return join(dirname(c.dbPath), "indexer.sqlite");
}

/** Every variable the box reads, for typo warnings and the docs. HC_PING_<NAME> is matched by pattern. */
export const KNOWN_VARIABLES = [
  "BOX_ROLE",
  "COMING_SOON",
  "BOX_SITE_DIR",
  "BOX_NETWORK",
  "BOX_HOST",
  "BOX_PORT",
  "BOX_DATA_DIR",
  "BOX_REVISION",
  "BOX_TRUST_CLOUDFLARE",
  "LOG_LEVEL",
  "ORBITFLARE_RH_URL",
  "ORBITFLARE_RH_LICENSE_KEY",
  "RH_PUBLIC_RPC_URL",
  "RH_PUBLICNODE_URL",
  "RH_TESTNET_RPC_URL",
  "RH_TESTNET_RATE",
  "INDEXER_CHUNK_BLOCKS",
  "SITE_HOSTS",
  "TURNSTILE_SECRET_KEY",
  "API_SITE_LIMIT",
  "API_SITE_IP_LIMIT",
  "API_SESSION_LIMIT",
  "API_SESSION_GLOBAL_LIMIT",
  "API_CARD_MISS_LIMIT",
  "API_KEY_LIMIT",
  "API_EXTERNAL_LIMIT",
  "API_LIMIT_WINDOW_MS",
  "API_KEY_ISSUE_IP_LIMIT",
  "API_KEY_ISSUE_ADDRESS_LIMIT",
  "KEEPER_ENABLED",
  "KEEPER_LOOP_MS",
  "KEEPER_SEND_MS",
  "KEEPER_STUCK_MS",
  "KEEPER_ADDRESS",
  "KEEPER_PRIVATE_KEY",
  "KEEPER_MIN_BALANCE_ETH",
  "KEEPER_REQUIRE_PROFIT",
  "KEEPER_PROFIT_MARGIN_BPS",
  "KEEPER_ROUND_GAS_CAP",
  "KEEPER_MAX_TICKETS",
  "KEEPER_MAX_SENDS",
  "KEEPER_MIN_CLAIM_ETH",
  "KEEPER_MIN_COLLECT_ETH",
  "KEEPER_FEED_MIN_TICKET_ETH",
  "KEEPER_WAIVER_BUDGET_ETH",
  "KEEPER_MARKETS_FROM_BLOCK",
  "KEEPER_ROLE",
  "KEEPER_PEER_ADDRESS",
  "STANDBY_PROVE_DELAY_MS",
  "STANDBY_EXEC_DELAY_MS",
  "STANDBY_BURN_DELAY_MS",
  "PROVER_ENABLED",
  "PROVER_LOOP_MS",
  "PROVER_GAS_CAP",
  "PROVE_ORDER",
  "BURN_ENABLED",
  "BURN_MIN_ETH",
  "SQUAT_RATIO",
  "TREASURY_SAFE",
  "KEEPER_SWEEP_ENABLED",
  "KEEPER_SWEEP_FLOAT_ETH",
  "KEEPER_SWEEP_MIN_ETH",
  "KEEPER_TOPUP_LOW_ETH",
  "KEEPER_TOPUP_TARGET_ETH",
  "ORBITFLARE_RATE",
  "PINAX_API_KEY",
  "PINAX_RH_URL",
  "PROVER_MAX_FEE_GWEI",
  "PROVER_NET_SPEND_CAP_ETH",
  "PROVER_LIFT_MULTIPLE",
  "PROVER_LIFT_MAX_GWEI",
  "BURN_GRID_SPEND_CAP_ETH",
  "KEEPER_MAX_FEE_GWEI",
  "PROVER_PREFER",
  "DRY_RUN",
  "LISTINGS_ENABLED",
  "LISTINGS_DRY_RUN",
  "LISTINGS_POLL_HOURS",
  "LISTINGS_MAX_PER_BATCH",
  "LISTINGS_MAX_OPEN",
  "LISTINGS_MAX_MARKETS_PER_ROUND",
  "LISTINGS_EXPIRE_DAYS",
  "LISTINGS_RECHECK_MINUTES",
  "WATCH_TIMELOCK",
  "WATCH_SAFE",
  "WATCH_REGISTRY",
  "WATCH_BURNVAULT",
  "WATCH_FROM_BLOCK",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_OPS_CHAT_ID",
  "TELEGRAM_FEED_CHAT_ID",
  "TELEGRAM_API_URL",
  "HC_PING_BASE_URL",
  "CLOUDFLARE_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "R2_ENDPOINT",
  "R2_PREFIX",
  "BACKUP_AT_UTC",
  "BACKUP_MIN_FREE_MB",
  "BACKUP_PUBLIC_KEY",
  "ELYSIUM_RPC_URL",
  "ELYSIUM_TESTNET_RPC_URL",
  "ELYSIUM_PUBLIC_RPC_URL",
  "ELYSIUM_TESTNET_PUBLIC_RPC_URL",
  "ELYSIUM_LAST_CHANCE_TIP_GWEI",
  "ELYSIUM_SIGNER_SET",
  "ELYSIUM_REGISTRY",
  "ELYSIUM_FROM_BLOCK",
  "ELYSIUM_SIGNER_SOCKET",
  "ELYSIUM_WATCHDOG_PAUSE",
  "ELYSIUM_SENTINEL_KEY_FILE",
  "ELYSIUM_SIGNER_ROLE",
  "ELYSIUM_SIGNER_POSTERS",
  "ELYSIUM_SIGNER_KEY_FILE",
  "ELYSIUM_SIGNER_WALK_RPS",
  "ELYSIUM_SIGNER_ISSUER_READ",
  "ELYSIUM_SIGNER_MINT_WALK_MINTS",
  "ELYSIUM_SOLANA_RPC_URL",
  "ELYSIUM_RH_RPC_URL",
  "ELYSIUM_RH_ARCHIVE_RPC_URL",
  "ELYSIUM_RH_RPC_API_KEY",
  "ELYSIUM_HC_PING_SIGNER",
  "HELIUS_API_KEY",
  "JUPITER_API_KEY",
] as const;

/**
 * The ELYSIUM_* variables the price signer reads (signer/main.ts) beyond the box's own: its role, the posters it signs
 * for, its key file (tests and a local run), its walker's rate, its read of the issuers' actions and the mints it reads by
 * the mint walk whatever that says (signer/env.ts), and its Healthchecks check. The box reads the same env file and
 * passes over them.
 */
export const SIGNER_VARIABLES = ["ELYSIUM_SIGNER_ROLE", "ELYSIUM_SIGNER_POSTERS", "ELYSIUM_SIGNER_KEY_FILE", "ELYSIUM_SIGNER_WALK_RPS", "ELYSIUM_SIGNER_ISSUER_READ", "ELYSIUM_SIGNER_MINT_WALK_MINTS", "ELYSIUM_HC_PING_SIGNER"] as const;

/** Robinhood Chain's upstream variables: read only by the Robinhood Chain tests' boxes, and named when set on Elysium. */
export const RH_UPSTREAM_VARIABLES = ["ORBITFLARE_RH_URL", "ORBITFLARE_RH_LICENSE_KEY", "ORBITFLARE_RATE", "RH_PUBLIC_RPC_URL", "RH_PUBLICNODE_URL", "RH_TESTNET_RPC_URL", "RH_TESTNET_RATE", "PINAX_API_KEY", "PINAX_RH_URL"] as const;

/** Variables the box no longer reads, each with why: a stale one in an env file is named, never silently ignored. */
const RETIRED: Readonly<Record<string, string>> = {
  LISTINGS_DIRECTORY_URL: "LISTINGS_DIRECTORY_URL: no longer read: listings follow the stock list against the listing floor, not Chainlink's directory; remove it",
  ELYSIUM_FACTORY: "ELYSIUM_FACTORY: no longer read: the relay finds every factory version's markets from the Registry; set ELYSIUM_REGISTRY (core.json's registry) instead",
  HC_PING_SIGNER: "HC_PING_SIGNER: the Solana line's name; this line's signer pings ELYSIUM_HC_PING_SIGNER",
  SITE_ORIGINS: "SITE_ORIGINS: no longer read: an Origin grants nothing, the site tier needs a site token (SITE_HOSTS names the site's hosts)",
  RELAY_IP_LIMIT: "RELAY_IP_LIMIT: no longer read: the box serves no RPC over HTTP (owner, 2026-11-07); remove it",
  RELAY_IP_WINDOW_MS: "RELAY_IP_WINDOW_MS: no longer read: the box serves no RPC over HTTP (owner, 2026-11-07); remove it",
};

/**
 * Upstream calls per window per IP that the API routes reading the chain for their caller may spend (api/ratelimit.ts
 * WindowLimiter, charged before any of it runs: the arena's ARENA_COST, search's SEARCH_COST). Fixed: 40 wallet books,
 * or a dozen listings checked, every 10 s from one address is well past what a page or a program needs.
 */
export const CHAIN_READS = { windowMs: 10_000, maxPerWindow: 120 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z]\w{4,31})$/;

class Reader {
  readonly problems: string[] = [];
  constructor(readonly env: Env) {}

  problem(name: string, message: string) {
    this.problems.push(`${name}: ${message}`);
  }

  str(name: string): string | undefined {
    const v = this.env[name]?.trim();
    return v ? v : undefined;
  }

  int(name: string, def: number, min: number, max: number): number {
    const raw = this.str(name);
    if (raw === undefined) return def;
    const n = Number(raw);
    if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
      this.problem(name, `must be an integer from ${min} to ${max}`);
      return def;
    }
    return n;
  }

  bool(name: string, def: boolean): boolean {
    const raw = this.str(name)?.toLowerCase();
    if (raw === undefined) return def;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    this.problem(name, "must be 1 or 0");
    return def;
  }

  oneOf<T extends string>(name: string, values: readonly T[], def: T): T {
    const raw = this.str(name);
    if (raw === undefined) return def;
    if ((values as readonly string[]).includes(raw)) return raw as T;
    this.problem(name, `must be one of ${values.join(", ")}`);
    return def;
  }

  /** A decimal ETH amount as wei (KEEPER_*_ETH), or `def` when unset. */
  ether(name: string, def: bigint): bigint {
    const raw = this.str(name);
    if (raw === undefined) return def;
    const wei = etherToWei(raw);
    if (wei === null) {
      this.problem(name, "must be a decimal HYPE amount such as 0.01");
      return def;
    }
    return wei;
  }

  /** A decimal gwei amount as wei (PROVER_MAX_FEE_GWEI), or `def` when unset; at most `maxGwei`. */
  gwei(name: string, def: bigint, maxGwei: number): bigint {
    const raw = this.str(name);
    if (raw === undefined) return def;
    const m = /^(\d{1,6})(?:\.(\d{1,9}))?$/.exec(raw);
    const wei = m ? BigInt(m[1]!) * 10n ** 9n + BigInt((m[2] ?? "").padEnd(9, "0")) : -1n;
    if (wei <= 0n || wei > BigInt(maxGwei) * 10n ** 9n) {
      this.problem(name, `must be a gwei amount above 0 and at most ${maxGwei}, such as 3 or 0.5`);
      return def;
    }
    return wei;
  }

  /** A decimal multiple such as 2 or 1.5 as basis points (PROVER_LIFT_MULTIPLE), or `def` when unset; 0 or from 1 to `max`. */
  multiple(name: string, defBps: number, max: number): number {
    const raw = this.str(name);
    if (raw === undefined) return defBps;
    const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(raw);
    const bps = m ? Number(m[1]) * 10_000 + Number((m[2] ?? "").padEnd(2, "0")) * 100 : NaN;
    if (!(bps === 0 || (bps >= 10_000 && bps <= max * 10_000))) {
      this.problem(name, `must be 0 (off) or a multiple from 1 to ${max}, such as 2 or 1.5`);
      return defBps;
    }
    return bps;
  }

  /** "4000-7000" (ms, drawn uniformly) or one number; both ends within [min, max]. */
  range(name: string, def: DelayRange, min: number, max: number): DelayRange {
    const raw = this.str(name);
    if (raw === undefined) return def;
    const m = /^(\d{1,9})(?:\s*-\s*(\d{1,9}))?$/.exec(raw);
    const lo = m ? Number(m[1]) : NaN;
    const hi = m ? Number(m[2] ?? m[1]) : NaN;
    if (!m || lo < min || hi > max || lo > hi) {
      this.problem(name, `must be milliseconds such as 4000-7000 (from ${min} to ${max}, low end first)`);
      return def;
    }
    return [lo, hi];
  }

  /** A 20-byte hex address, or null when unset. */
  address(name: string): Address | null {
    const raw = this.str(name);
    if (raw === undefined) return null;
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
      this.problem(name, "must be a 20-byte hex address");
      return null;
    }
    return raw as Address;
  }

  url(name: string, def?: string): string | undefined {
    const raw = this.str(name);
    if (raw === undefined) return def;
    const why = urlProblem(raw);
    if (why) {
      this.problem(name, why);
      return def;
    }
    return raw;
  }
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

function urlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be a URL";
  }
  if (u.username || u.password) return "must not carry credentials";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && isLoopback(u.hostname)) return null;
  return "must be https (plain http only for localhost)";
}

/** "0.01" ETH as wei, without floating point. */
function etherToWei(raw: string): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(raw);
  if (!m) return null;
  return BigInt(m[1] ?? "0") * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0"));
}

function upstreamsFrom(r: Reader, network: Network): UpstreamSpec[] {
  if (network === "testnet") {
    // RH_TESTNET_RATE raises the testnet upstream's calls per second, for a local node (the local-stack e2e's anvil)
    const rate = r.int("RH_TESTNET_RATE", LIMITS.testnet.ratePerSec, 1, 1_000);
    const scaled = rate === LIMITS.testnet.ratePerSec ? {} : { ratePerSec: rate, burst: Math.max(LIMITS.testnet.burst, Math.ceil(rate / 2)), maxInFlight: Math.max(LIMITS.testnet.maxInFlight, Math.ceil(rate / 4)), maxLogsInFlight: Math.max(LIMITS.testnet.maxLogsInFlight, Math.ceil(rate / 25)) };
    return [{ name: "testnet", url: new Secret(r.url("RH_TESTNET_RPC_URL", TESTNET.publicRpc) ?? TESTNET.publicRpc), ...LIMITS.testnet, ...scaled }];
  }
  const list: UpstreamSpec[] = [];
  const rawBase = r.str("ORBITFLARE_RH_URL");
  const base = r.url("ORBITFLARE_RH_URL"); // an invalid URL is reported here
  const key = r.str("ORBITFLARE_RH_LICENSE_KEY");
  if (base && key) {
    new Secret(key); // registers the bare key for log scrubbing too
    const u = new URL(base);
    u.searchParams.set("api_key", key);
    // ORBITFLARE_RATE splits one key's 25 calls a second between the two boxes (keeper box 14, API box 7): a split rate
    // takes a burst of 2, so (14 + 2) + (7 + 2) = 25 in any sliding second; alone, 22 + 3 as measured
    const split = r.str("ORBITFLARE_RATE") !== undefined;
    const rate = r.int("ORBITFLARE_RATE", LIMITS.orbitflare.ratePerSec, 1, 21);
    list.push({ name: "orbitflare", url: new Secret(u.toString()), ...LIMITS.orbitflare, ratePerSec: rate, burst: split ? 2 : LIMITS.orbitflare.burst });
  } else if ((rawBase && base) || (!rawBase && key)) {
    r.problem("ORBITFLARE_RH_URL, ORBITFLARE_RH_LICENSE_KEY", "set both, or neither to skip OrbitFlare");
  }
  list.push({ name: "official", url: new Secret(r.url("RH_PUBLIC_RPC_URL", MAINNET.publicRpc) ?? MAINNET.publicRpc), ...LIMITS.official });
  list.push({ name: "publicnode", url: new Secret(r.url("RH_PUBLICNODE_URL", MAINNET.publicNodeRpc) ?? MAINNET.publicNodeRpc), ...LIMITS.publicnode });
  // Pinax (owner, 2026-11-08): the deep archive for proofs past the public reach, reserved (only by name), key in a header
  const pinaxKey = r.str("PINAX_API_KEY");
  if (pinaxKey) {
    const key = new Secret(pinaxKey); // registered for scrubbing before anything could echo it
    if (!/^[\w.-]{16,256}$/.test(pinaxKey)) r.problem("PINAX_API_KEY", "does not look like a Pinax API key");
    const url = r.url("PINAX_RH_URL", "https://robinhood.rpc.pinax.network/v1/") ?? "https://robinhood.rpc.pinax.network/v1/";
    list.push({ name: "pinax", url: new Secret(url), headers: { "X-Api-Key": key }, reserved: true, ...LIMITS.pinax });
  } else if (r.str("PINAX_RH_URL")) r.problem("PINAX_RH_URL", "set PINAX_API_KEY too, or neither");
  return list;
}

/**
 * An Elysium upstream from its row: a provider's URL from its variable (skipped while unset), a keyless one as it is or
 * as its override variable gives it (a local node).
 */
function elysiumUpstream(r: Reader, row: ElysiumUpstream, limits: (typeof LIMITS)["elysium" | "kinetiq"]): UpstreamSpec | null {
  const url = row.env ? r.url(row.env) : row.override ? r.url(row.override, row.url) : row.url;
  if (!url) return null;
  if (row.env) new Secret(url); // a provider's URL carries its key: registered for log scrubbing
  return { name: row.name, url: new Secret(url), ...limits };
}

function elysiumFrom(r: Reader, network: Network, override?: ElysiumDeployment | null): ElysiumConfig {
  const rows = network === "mainnet" ? ELYSIUM_RPC : ELYSIUM_TESTNET_RPC;
  const upstreams = rows.map((row) => elysiumUpstream(r, row, row.env ? LIMITS.elysium : LIMITS.kinetiq)).filter((u): u is UpstreamSpec => u !== null);
  const names = ["ELYSIUM_SIGNER_SET", "ELYSIUM_REGISTRY", "ELYSIUM_FROM_BLOCK"] as const;
  const set = names.filter((n) => r.str(n) !== undefined);
  let deployment: ElysiumConfig["deployment"] = null;
  if (set.length === names.length) {
    const signerSet = r.address("ELYSIUM_SIGNER_SET");
    const registry = r.address("ELYSIUM_REGISTRY");
    const fromBlock = r.int("ELYSIUM_FROM_BLOCK", 0, 1, Number.MAX_SAFE_INTEGER);
    if (signerSet && registry) deployment = { signerSet, registry, fromBlock, hypeUsd: null };
  } else if (set.length) r.problem(names.join(", "), "set all three (core.json's signerSet, registry and startBlock), or none");
  // Elysium's deployment record, once deployed, is the relay's deployment: ELYSIUM_* may only repeat it
  const record = override !== undefined ? override : network === "mainnet" ? ELYSIUM_DEPLOYMENT : ELYSIUM_TESTNET_DEPLOYMENT;
  if (record) {
    const ofRecord = { signerSet: record.core.signerSet, registry: record.core.registry, fromBlock: record.startBlock, hypeUsd: record.core.hypeUsd };
    if (deployment && (deployment.signerSet.toLowerCase() !== ofRecord.signerSet.toLowerCase() || deployment.registry.toLowerCase() !== ofRecord.registry.toLowerCase())) {
      r.problem(names.join(", "), `name another deployment than Elysium's record (signer set ${ofRecord.signerSet}, registry ${ofRecord.registry}): unset them`);
    }
    deployment = ofRecord;
  }
  return {
    chainId: network === "mainnet" ? ELYSIUM.id : ELYSIUM_TESTNET.id,
    upstreams,
    tip: { wei: ELYSIUM_TIP.wei, lastChanceWei: r.gwei("ELYSIUM_LAST_CHANCE_TIP_GWEI", ELYSIUM_TIP.lastChanceWei, 10) },
    record,
    deployment,
    signerSocket: r.str("ELYSIUM_SIGNER_SOCKET") ?? DEFAULT_SIGNER_SOCKET,
    watchdogPause: r.oneOf("ELYSIUM_WATCHDOG_PAUSE", ["global", "market"] as const, "global"),
  };
}

/** Solana mainnet's upstreams for the relay: Helius when its key (or ELYSIUM_SOLANA_RPC_URL) is set, then the public ones. */
function solanaFrom(r: Reader): BoxConfig["solana"] {
  const upstreams: UpstreamSpec[] = [];
  for (const k of SOLANA_RPC.keyed) {
    const keyed = keyedRpcUrl(k, r.env);
    if (!keyed) continue;
    const bare = k.key ? r.str(k.key.env) : undefined;
    if (bare) new Secret(bare); // the bare key is scrubbed from logs too
    new Secret(keyed.url);
    const why = urlProblem(keyed.url);
    if (why) {
      r.problem(keyed.from, why);
      continue;
    }
    upstreams.push({ name: k.name, url: new Secret(keyed.url), ...LIMITS.helius });
  }
  SOLANA_RPC.public.forEach((url, i) => upstreams.push({ name: i === 0 ? "solana" : `solana-${i + 1}`, url: new Secret(url), ...LIMITS.solanaPublic }));
  const jupiter = r.str("JUPITER_API_KEY");
  return { upstreams, jupiterKey: jupiter ? new Secret(jupiter) : null };
}

/**
 * Robinhood Chain's upstreams as a memecoin origin: ELYSIUM_RH_RPC_URL, then the official endpoint; the archive, or none.
 * A provider that takes its key in a header (SolidRPC) gets ELYSIUM_RH_RPC_API_KEY as X-API-Key on ELYSIUM_RH_RPC_URL's
 * origin only, and on ELYSIUM_RH_ARCHIVE_RPC_URL's when it is the same origin: never on the official endpoint or any other
 * upstream (the RPC client sends a keyed header with no redirect to follow).
 */
function rhOriginFrom(r: Reader): BoxConfig["rhOrigin"] {
  const raw = r.str("ELYSIUM_RH_RPC_API_KEY");
  const key = raw ? new Secret(raw) : null; // registered for scrubbing before anything could echo it
  if (raw && !/^[\x21-\x7e]{8,1024}$/.test(raw)) r.problem("ELYSIUM_RH_RPC_API_KEY", "does not look like an API key (8 to 1024 printable characters, no spaces)");
  let keyedOrigin: string | null = null;
  const spec = (row: ElysiumUpstream, limits: (typeof LIMITS)["rhProvider" | "official"]): UpstreamSpec | null => {
    const url = row.env ? r.url(row.env) : row.url;
    if (!url) return null;
    if (row.env) new Secret(url); // a provider's URL carries its key: registered for log scrubbing
    const origin = new URL(url).origin;
    if (row.env === "ELYSIUM_RH_RPC_URL") keyedOrigin = origin;
    const keyed = key !== null && row.env !== undefined && origin === keyedOrigin;
    return { name: `rh-${row.name}`, url: new Secret(url), ...limits, ...(keyed ? { headers: { "X-API-Key": key } } : {}) };
  };
  const upstreams = ELYSIUM_RH_RPC.map((row) => spec(row, row.env ? LIMITS.rhProvider : LIMITS.official)).filter((u): u is UpstreamSpec => u !== null);
  if (key && keyedOrigin === null) r.problem("ELYSIUM_RH_RPC_API_KEY", "set ELYSIUM_RH_RPC_URL too (the key is sent to its origin only), or neither");
  return { upstreams, archive: spec(ELYSIUM_RH_ARCHIVE_RPC, LIMITS.rhProvider) };
}

/** An upstream's name for check-config, with "keyed by header" when it carries one (never the key). */
export const upstreamLabel = (u: UpstreamSpec): string => (u.headers ? `${u.name} (keyed by header)` : u.name);

function telegramFrom(r: Reader): TelegramConfig | null {
  const token = r.str("TELEGRAM_BOT_TOKEN");
  const ops = r.str("TELEGRAM_OPS_CHAT_ID");
  const feed = r.str("TELEGRAM_FEED_CHAT_ID");
  if (!token && !ops && !feed) return null;
  if (!token || !ops) {
    r.problem("TELEGRAM_BOT_TOKEN, TELEGRAM_OPS_CHAT_ID", "set both (TELEGRAM_FEED_CHAT_ID is optional), or none to turn alerts off");
    return null;
  }
  if (!/^\d{5,16}:[\w-]{30,}$/.test(token)) r.problem("TELEGRAM_BOT_TOKEN", "does not look like a bot token");
  if (!CHAT_ID.test(ops)) r.problem("TELEGRAM_OPS_CHAT_ID", "must be a numeric chat id or an @channel name");
  if (feed && !CHAT_ID.test(feed)) r.problem("TELEGRAM_FEED_CHAT_ID", "must be a numeric chat id or an @channel name");
  const apiBase = (r.url("TELEGRAM_API_URL", "https://api.telegram.org") ?? "https://api.telegram.org").replace(/\/+$/, "");
  return { token: new Secret(token), apiBase, chats: { ops, feed: feed ?? null } };
}

/**
 * The Healthchecks checks this line added carry the ELYSIUM_ prefix (CLAUDE.md's env-name rule): ELYSIUM_HC_PING_<NAME>
 * is the check <name>. Their plain HC_PING_<NAME> is the Solana line's (its signer pings HC_PING_SIGNER), never read here.
 */
export const ELYSIUM_CHECKS: readonly string[] = ["SIGNER"];

function healthchecksFrom(r: Reader): Map<string, Secret> {
  const base = (r.url("HC_PING_BASE_URL", "https://hc-ping.com") ?? "https://hc-ping.com").replace(/\/+$/, "");
  const checks = new Map<string, Secret>();
  for (const [name, value] of Object.entries(r.env).sort(([a], [b]) => a.localeCompare(b))) {
    const plain = /^HC_PING_([A-Z0-9_]+)$/.exec(name);
    const ely = /^ELYSIUM_HC_PING_([A-Z0-9_]+)$/.exec(name);
    const m = plain && !ELYSIUM_CHECKS.includes(plain[1]!) ? plain : ely && ELYSIUM_CHECKS.includes(ely[1]!) ? ely : null;
    const v = value?.trim();
    if (!m?.[1] || name === "HC_PING_BASE_URL" || !v) continue;
    const check = m[1].toLowerCase();
    if (UUID.test(v)) {
      new Secret(v);
      checks.set(check, new Secret(`${base}/${v}`));
    } else if (urlProblem(v) === null) {
      checks.set(check, new Secret(v.replace(/\/+$/, "")));
    } else {
      r.problem(name, "must be a Healthchecks ping URL or a check UUID");
    }
  }
  return checks;
}

/** BACKUP_PUBLIC_KEY: base64 SPKI DER of an RSA key (infra/box/backup-key.ts prints one); checked fully when a backup seals. */
function backupKeyFrom(r: Reader): { publicKey?: string } {
  const v = r.str("BACKUP_PUBLIC_KEY");
  if (v === undefined) return {};
  if (!/^[A-Za-z0-9+/]{300,}={0,2}$/.test(v.trim())) {
    r.problem("BACKUP_PUBLIC_KEY", "must be the base64 public key infra/box/backup-key.ts prints (an RSA key of 3072 bits or more)");
    return {};
  }
  return { publicKey: v.trim() };
}

function r2From(r: Reader): R2Config | null {
  const keyId = r.str("R2_ACCESS_KEY_ID");
  const secret = r.str("R2_SECRET_ACCESS_KEY");
  if (!keyId && !secret) return null; // backups skip cleanly; CLOUDFLARE_ACCOUNT_ID alone is normal before launch
  if (!keyId || !secret) {
    r.problem("R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY", "set both, or neither to skip backups");
    return null;
  }
  let endpoint = r.url("R2_ENDPOINT");
  if (!endpoint) {
    const account = r.str("CLOUDFLARE_ACCOUNT_ID");
    if (!account) r.problem("CLOUDFLARE_ACCOUNT_ID", "required for R2 backups: the endpoint is https://<account id>.r2.cloudflarestorage.com");
    else if (!/^[0-9a-f]{32}$/i.test(account)) r.problem("CLOUDFLARE_ACCOUNT_ID", "must be 32 hex characters");
    else {
      new Secret(account.toLowerCase()); // kept out of logs as well
      endpoint = `https://${account.toLowerCase()}.r2.cloudflarestorage.com`;
    }
  }
  const bucket = r.str("R2_BUCKET") ?? "sagitta-backups";
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) r.problem("R2_BUCKET", "must be a bucket name (3-63 of a-z, 0-9 and -)");
  let prefix = (r.str("R2_PREFIX") ?? "box/").replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  if (!/^[\w./-]*$/.test(prefix)) r.problem("R2_PREFIX", "may use only letters, digits, _ . / and -");
  if (!endpoint) return null;
  return { endpoint: new Secret(endpoint.replace(/\/+$/, "")), bucket, accessKeyId: new Secret(keyId), secretAccessKey: new Secret(secret), prefix };
}

const HOST = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;

/** The hostname siteverify names for every token made with Cloudflare's test keys. */
const TEST_HOSTNAME = "example.com";
/** Cloudflare's documented Turnstile test secrets: always pass, always fail, always "already spent". */
export const TURNSTILE_TEST_SECRETS: readonly string[] = ["1x0000000000000000000000000000000AA", "2x0000000000000000000000000000000AA", "3x0000000000000000000000000000000AA"];

/** SITE_HOSTS: hostnames separated by commas or spaces, `*.` only leftmost (one label under that host). */
function siteHostsFrom(r: Reader, network: Network, local: boolean): readonly string[] {
  const raw = r.str("SITE_HOSTS");
  if (raw === undefined) return DEFAULT_SITE_HOSTS[network];
  const list = raw.split(/[\s,]+/).filter((x) => x.length > 0).map((x) => x.toLowerCase().replace(/\.$/, ""));
  for (const h of list) {
    if (!HOST.test(h)) {
      r.problem("SITE_HOSTS", "each must be a hostname such as sagitta.broker, or *.example.pages.dev for one label under a host");
      return DEFAULT_SITE_HOSTS[network];
    }
  }
  if (!local && list.includes(TEST_HOSTNAME)) {
    r.problem("SITE_HOSTS", `${TEST_HOSTNAME} is the hostname of Cloudflare's test keys, which anyone can pass: only a local box (BOX_HOST loopback, BOX_TRUST_CLOUDFLARE=0) may list it`);
    return DEFAULT_SITE_HOSTS[network];
  }
  return [...new Set(list)];
}

/** TURNSTILE_SECRET_KEY: site sessions on, or null (off). The value is never echoed, even when malformed. */
function turnstileFrom(r: Reader, local: boolean): TurnstileConfig | null {
  const raw = r.str("TURNSTILE_SECRET_KEY");
  if (!raw) return null;
  const secret = new Secret(raw); // registered for scrubbing before anything could echo it
  if (!/^\S{10,512}$/.test(raw)) {
    r.problem("TURNSTILE_SECRET_KEY", "must be the widget's secret key from the Cloudflare dashboard (Turnstile)");
    return null;
  }
  if (!local && TURNSTILE_TEST_SECRETS.includes(raw)) {
    r.problem("TURNSTILE_SECRET_KEY", "is one of Cloudflare's test secrets, which decide every check the same way: only a local box (BOX_HOST loopback, BOX_TRUST_CLOUDFLARE=0) may use one");
    return null;
  }
  return { secret };
}

/** KEEPER_PRIVATE_KEY as a Secret, with its address; null when unset. The value is never echoed, even when malformed. */
function keeperKeyFrom(r: Reader): { key: Secret; address: Address } | null {
  const raw = r.str("KEEPER_PRIVATE_KEY");
  if (!raw) return null;
  new Secret(raw); // registered for scrubbing before anything could echo it
  const hex = raw.startsWith("0x") ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    r.problem("KEEPER_PRIVATE_KEY", "must be a 32-byte hex private key");
    return null;
  }
  new Secret(hex.slice(2)); // the bare hex is scrubbed from logs too
  try {
    return { key: new Secret(hex), address: privateKeyToAddress(hex as `0x${string}`) };
  } catch {
    r.problem("KEEPER_PRIVATE_KEY", "is not a valid secp256k1 private key");
    return null;
  }
}

/** WATCH_TIMELOCK, WATCH_SAFE, WATCH_REGISTRY, WATCH_BURNVAULT and WATCH_FROM_BLOCK: all set, or none. */
function watchFrom(r: Reader): BoxConfig["governanceWatch"] {
  const names = ["WATCH_TIMELOCK", "WATCH_SAFE", "WATCH_REGISTRY", "WATCH_BURNVAULT"] as const;
  const vals = names.map((n) => r.str(n));
  const from = r.str("WATCH_FROM_BLOCK");
  if (vals.every((v) => v === undefined) && from === undefined) return null;
  if (vals.some((v) => v === undefined) || from === undefined) {
    r.problem("WATCH_TIMELOCK, WATCH_SAFE, WATCH_REGISTRY, WATCH_BURNVAULT, WATCH_FROM_BLOCK", "set all five (from Deploy.s.sol's core.json and the deploy's first block), or none");
    return null;
  }
  const bad = names.filter((_, i) => !/^0x[0-9a-fA-F]{40}$/.test(vals[i]!));
  for (const n of bad) r.problem(n, "must be a 20-byte hex address");
  const block = r.int("WATCH_FROM_BLOCK", 0, 1, Number.MAX_SAFE_INTEGER);
  if (bad.length) return null;
  const [timelock, safe, registry, burnVault] = vals as string[];
  return { timelock: timelock as Address, safe: safe as Address, registry: registry as Address, burnVault: burnVault as Address, fromBlock: block };
}

/**
 * The box's configuration. Production passes the environment alone: the box runs on Elysium, by BOX_NETWORK mainnet
 * (99901) or testnet (99801), from that network's committed record (docs/decisions.md, "The box on Elysium"). Tests may
 * pass `records`: `elysium` replaces the network's committed Elysium record (`null`: none deployed yet); `chain:
 * "robinhood"` runs the box on Robinhood Chain instead (4663 or 46630, its own upstreams and records), for the Robinhood
 * Chain tests of the dormant code, where `mainnet` replaces the committed 4663 record (`null`: the time before it). No
 * variable selects Robinhood Chain.
 */
export function loadConfig(env: Env, records: { readonly mainnet?: Deployment | null; readonly elysium?: ElysiumDeployment | null; readonly chain?: BoxChain } = {}): BoxConfig {
  const chain: BoxChain = records.chain ?? "elysium";
  const mainnetRecord = records.mainnet === undefined ? MAINNET_DEPLOYMENT : records.mainnet;
  const mainnetStart = records.mainnet === undefined ? MAINNET_START_BLOCK : (records.mainnet?.startBlock ?? null);
  const r = new Reader(env);
  const role = r.oneOf("BOX_ROLE", ["api", "keeper"] as const, "api");
  const network = r.oneOf("BOX_NETWORK", ["mainnet", "testnet"] as const, "mainnet");
  const elysium = elysiumFrom(r, network, records.elysium);
  const host = r.str("BOX_HOST") ?? "127.0.0.1";
  if (!/^[\w.:[\]-]{1,253}$/.test(host)) r.problem("BOX_HOST", "must be a hostname or an IP address");
  // 8787 for mainnet and 8788 for staging, as in infra/box/cloudflared.yml.tmpl; 0 picks a free port (tests)
  const port = r.int("BOX_PORT", network === "mainnet" ? 8787 : 8788, 0, 65_535);
  const trustCloudflare = r.bool("BOX_TRUST_CLOUDFLARE", true);
  const local = isLoopback(host) && !trustCloudflare;
  const dataDir = r.str("BOX_DATA_DIR") ?? env.STATE_DIRECTORY?.split(":")[0]?.trim() ?? "./data";
  const revision = r.str("BOX_REVISION") ?? "dev";
  if (!/^[\w.+-]{1,64}$/.test(revision)) r.problem("BOX_REVISION", "must be a short git revision or tag");

  const backupAt = r.str("BACKUP_AT_UTC") ?? "03:00";
  const at = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(backupAt);
  if (!at) r.problem("BACKUP_AT_UTC", "must be HH:MM (UTC, 24-hour)");

  const keeperAddress = r.str("KEEPER_ADDRESS");
  if (keeperAddress && !/^0x[0-9a-fA-F]{40}$/.test(keeperAddress)) r.problem("KEEPER_ADDRESS", "must be a 20-byte hex address");
  const keeperKey = keeperKeyFrom(r);
  if (keeperKey && keeperAddress && keeperAddress.toLowerCase() !== keeperKey.address.toLowerCase()) {
    r.problem("KEEPER_ADDRESS, KEEPER_PRIVATE_KEY", "the key is not KEEPER_ADDRESS's: unset KEEPER_ADDRESS, or fix the key");
  }
  // a Robinhood Chain testnet box runs against the staging deployment record; one that is still pending names no
  // contract. An Elysium testnet box starts without its record, as a mainnet box does (the signer serves the deploy's
  // first rounds before the record exists): it runs no market job until the record is deployed
  if (chain === "robinhood" && network === "testnet" && STAGING_DEPLOYMENT === null) {
    r.problem("BOX_NETWORK", "testnet needs packages/config/src/deployments/46630.json deployed (StagingDeploy's broadcast writes it)");
  }
  // HYPE amounts on this line (docs/params-elysium.md, "Keeper settings"): the low-balance alert at half the standby's
  // top-up mark, as on the Robinhood Chain line (0.01 against 0.02 there)
  const minBalanceRaw = r.str("KEEPER_MIN_BALANCE_ETH") ?? "0.25";
  const minBalanceWei = etherToWei(minBalanceRaw);
  if (minBalanceWei === null) r.problem("KEEPER_MIN_BALANCE_ETH", "must be a decimal HYPE amount such as 0.25");
  const mainnet = network === "mainnet";
  const fromBlock = r.int("KEEPER_MARKETS_FROM_BLOCK", -1, 0, Number.MAX_SAFE_INTEGER);

  // the chain's record through the box's adapter: Elysium's once deployed; the Robinhood Chain tests' own
  const deployment = chain === "elysium" ? elysiumBoxDeployment(elysium.record) : robinhoodBoxDeployment(network === "testnet" ? STAGING_DEPLOYMENT : mainnetRecord);
  const keeperRole = r.oneOf("KEEPER_ROLE", ["primary", "standby"] as const, "primary");
  if (role === "keeper" && keeperRole === "standby") r.problem("BOX_ROLE, KEEPER_ROLE", "the keeper box is the primary: its standby runs on the API box (KEEPER_ROLE=standby there)");
  const comingSoon = r.bool("COMING_SOON", false);
  if (comingSoon && role === "keeper") r.problem("COMING_SOON", "the keeper box (BOX_ROLE=keeper) has no site or API to close: only the API box takes it");
  const config: BoxConfig = {
    role,
    comingSoon,
    siteDir: r.str("BOX_SITE_DIR") ?? DEFAULT_SITE_DIR,
    network,
    chain,
    chainId: chain === "elysium" ? elysium.chainId : network === "mainnet" ? MAINNET.id : TESTNET.id,
    host,
    port,
    dataDir,
    dbPath: join(dataDir, "box.sqlite"),
    revision,
    logLevel: r.oneOf("LOG_LEVEL", LEVELS, "info"),
    trustCloudflare,
    local,
    userAgent: `sagitta-box/${VERSION} (+https://sagitta.broker)`,
    // Elysium: its provider endpoint, then Kinetiq's public one (the same two the signer and the relay read)
    upstreams: chain === "elysium" ? elysium.upstreams : upstreamsFrom(r, network),
    // blocks per indexer eth_getLogs (capped by each upstream's span); unset keeps the indexer's 150. Wider for a local
    // node with sparse logs (the local-stack e2e)
    indexerChunk: r.int("INDEXER_CHUNK_BLOCKS", 0, 0, 5_000) || null,
    chainReads: CHAIN_READS,
    limits: {
      windowMs: r.int("API_LIMIT_WINDOW_MS", LIMIT_WINDOW_S * 1000, 1_000, 3_600_000),
      site: r.int("API_SITE_LIMIT", TIER_DEFAULTS.site, 1, 1_000_000),
      siteIp: r.int("API_SITE_IP_LIMIT", SITE_DEFAULTS.perIp, 1, 10_000_000),
      session: r.int("API_SESSION_LIMIT", SITE_DEFAULTS.sessionsPerIp, 1, 100_000),
      sessionGlobal: r.int("API_SESSION_GLOBAL_LIMIT", SITE_DEFAULTS.sessionsGlobal, 1, 1_000_000),
      cardMiss: r.int("API_CARD_MISS_LIMIT", CARD_MISS_DEFAULT, 1, 1_000_000),
      key: r.int("API_KEY_LIMIT", TIER_DEFAULTS.key, 1, 1_000_000),
      external: r.int("API_EXTERNAL_LIMIT", TIER_DEFAULTS.external, 1, 1_000_000),
      siteHosts: siteHostsFrom(r, network, local),
      issuePerIp: r.int("API_KEY_ISSUE_IP_LIMIT", ISSUE_DEFAULTS.perIp, 1, 10_000),
      issuePerAddress: r.int("API_KEY_ISSUE_ADDRESS_LIMIT", ISSUE_DEFAULTS.perAddress, 1, 10_000),
      domain: network === "mainnet" ? "api.sagitta.broker" : "api-staging.sagitta.broker",
    },
    turnstile: turnstileFrom(r, local),
    keeper: {
      enabled: r.bool("KEEPER_ENABLED", true),
      // safe by default: sending needs DRY_RUN=0 and KEEPER_PRIVATE_KEY (the KeySigner, keeper/signer.ts)
      dryRun: r.bool("DRY_RUN", true),
      loopMs: r.int("KEEPER_LOOP_MS", 60_000, 2_000, 3_600_000),
      // one needsWork() multicall per round while nothing is due: a due execute goes out within seconds
      sendLoopMs: r.int("KEEPER_SEND_MS", 5_000, 1_000, 60_000),
      stuckMs: r.int("KEEPER_STUCK_MS", 25_000, 5_000, 600_000),
      address: keeperAddress && /^0x[0-9a-fA-F]{40}$/.test(keeperAddress) ? (keeperAddress as Address) : (keeperKey?.address ?? null),
      privateKey: keeperKey?.key ?? null,
      minBalanceWei: minBalanceWei ?? 25n * 10n ** 16n,
      // staging always sends (the owner's rule); mainnet only when the bounty pays for the gas
      requireProfit: r.bool("KEEPER_REQUIRE_PROFIT", mainnet),
      marginBps: r.int("KEEPER_PROFIT_MARGIN_BPS", 2_000, 0, 100_000),
      roundGasCap: BigInt(r.int("KEEPER_ROUND_GAS_CAP", 10_000_000, 100_000, 1_000_000_000)),
      maxTickets: r.int("KEEPER_MAX_TICKETS", 64, 1, 64),
      maxSends: r.int("KEEPER_MAX_SENDS", 16, 1, 256),
      // HYPE amounts on this line (docs/params-elysium.md, "Keeper settings"): the Robinhood Chain line's 0.001 and 0.01
      // ETH in dollars
      minClaimWei: r.ether("KEEPER_MIN_CLAIM_ETH", mainnet ? 25n * 10n ** 15n : 0n),
      minCollectWei: r.ether("KEEPER_MIN_COLLECT_ETH", mainnet ? 25n * 10n ** 16n : 0n),
      // every ticket from minMint up is walked
      feedTicketWei: r.ether("KEEPER_FEED_MIN_TICKET_ETH", 5n * 10n ** 16n),
      waiverBudgetWei: r.ether("KEEPER_WAIVER_BUDGET_ETH", 10n ** 17n),
      // Elysium: the record's first block; Robinhood Chain's tests: the staging record's first listing, or the mainnet record's
      marketsFromBlock: fromBlock >= 0 ? fromBlock : chain === "elysium" ? (deployment?.startBlock ?? null) : network === "testnet" ? STAGING_FIRST_LISTING_BLOCK : mainnetStart,
      role: keeperRole,
      standby: {
        proveMs: r.range("STANDBY_PROVE_DELAY_MS", [4_000, 7_000], 1_000, 9_000),
        execMs: r.range("STANDBY_EXEC_DELAY_MS", [20_000, 40_000], 5_000, 600_000),
        burnMs: r.range("STANDBY_BURN_DELAY_MS", [4_000, 6_000], 1_000, 9_000),
      },
      peerAddress: r.address("KEEPER_PEER_ADDRESS"),
      maxFeeWei: r.gwei("KEEPER_MAX_FEE_GWEI", 10n ** 9n, 100),
    },
    prover: {
      // v4 markets exist only beside a V4MarketFactory: Elysium's version 2 (Montra coins, the record's core.v4Factory) or
      // the Robinhood Chain tests' records; the testnet record has none, so no prover lane starts there
      enabled: r.bool("PROVER_ENABLED", true) && !!deployment?.v4?.factory,
      loopMs: r.int("PROVER_LOOP_MS", 1_000, 250, 10_000),
      // a post every second for a minute at up to ~660k gas each (a multi-pool aggregate3 included)
      gasCap: BigInt(r.int("PROVER_GAS_CAP", 40_000_000, 500_000, 1_000_000_000)),
      order: r.oneOf("PROVE_ORDER", ["exposure", "time"] as const, "exposure"),
      // 1 gwei: Elysium's base fee floor is 0.5 gwei, which RH's 0.5 gwei ceiling would never clear
      maxFeeWei: r.gwei("PROVER_MAX_FEE_GWEI", 10n ** 9n, 100),
      // 0.5 HYPE an hour: the Robinhood Chain line's 0.02 ETH in dollars, and above the grid's own cap, which shares it
      netCapWei: r.ether("PROVER_NET_SPEND_CAP_ETH", 5n * 10n ** 17n),
      lift: liftFrom(r),
      gridCapWei: r.ether("BURN_GRID_SPEND_CAP_ETH", 5n * 10n ** 16n),
      // Robinhood Chain's standby asked the official endpoint first, so one stall hit one box; on Elysium each box has its
      // own provider key, asked first anyway
      prefer: (r.str("PROVER_PREFER") ?? (chain === "robinhood" && keeperRole === "standby" && network === "mainnet" ? "official" : "")).split(/[\s,]+/).filter(Boolean),
    },
    burn: {
      enabled: r.bool("BURN_ENABLED", mainnet),
      // 0.005 HYPE: about four times the five grid fees a burn can credit (5 × 2.4e14), the Robinhood Chain line's ratio
      // (0.003 ETH against 5 × 1.6e14), and well under the launch maxSpend
      minWei: r.ether("BURN_MIN_ETH", 5n * 10n ** 15n),
    },
    squatRatio: r.int("SQUAT_RATIO", 10, 2, 1_000_000),
    treasury: r.address("TREASURY_SAFE"),
    // the keeper box alone sweeps (never the API box's standby); staging only when asked
    sweep: {
      enabled: role === "keeper" && r.bool("KEEPER_SWEEP_ENABLED", mainnet),
      floatWei: r.ether("KEEPER_SWEEP_FLOAT_ETH", 25n * 10n ** 17n),
      minWei: r.ether("KEEPER_SWEEP_MIN_ETH", 25n * 10n ** 16n),
      topUpLowWei: r.ether("KEEPER_TOPUP_LOW_ETH", 5n * 10n ** 17n),
      topUpTargetWei: r.ether("KEEPER_TOPUP_TARGET_ETH", 10n ** 18n),
    },
    listings: {
      // the API box's alone: deploy.sh gives the keeper box no LISTINGS_* name, so its default follows the role
      enabled: role !== "keeper" && r.bool("LISTINGS_ENABLED", mainnet),
      dryRun: r.bool("LISTINGS_DRY_RUN", true),
      pollMs: r.int("LISTINGS_POLL_HOURS", 24, 1, 168) * 3_600_000,
      maxPerBatch: r.int("LISTINGS_MAX_PER_BATCH", 5, 1, 20),
      maxOpen: r.int("LISTINGS_MAX_OPEN", 10, 1, 100),
      maxMarketsPerRound: r.int("LISTINGS_MAX_MARKETS_PER_ROUND", 2, 1, 10),
      // at most 7: scripts/staging/safe.ts batch refuses a batch written more than 7 days ago
      expireMs: r.int("LISTINGS_EXPIRE_DAYS", 7, 1, 7) * 86_400_000,
      recheckMs: r.int("LISTINGS_RECHECK_MINUTES", 10, 1, 60) * 60_000,
    },
    governanceWatch: watchFrom(r),
    deployment,
    elysium,
    solana: solanaFrom(r),
    rhOrigin: rhOriginFrom(r),
    telegram: telegramFrom(r),
    healthchecks: healthchecksFrom(r),
    r2: r2From(r),
    backup: {
      hourUtc: at ? Number(at[1]) : 3,
      minuteUtc: at ? Number(at[2]) : 0,
      minFreeBytes: r.int("BACKUP_MIN_FREE_MB", 256, 16, 1_000_000) * 1024 * 1024,
      ...backupKeyFrom(r),
    },
    warnings: [],
    gaps: [],
  };
  if (config.sweep.topUpTargetWei <= config.sweep.topUpLowWei) r.problem("KEEPER_TOPUP_LOW_ETH, KEEPER_TOPUP_TARGET_ETH", "the top-up target must be above the low mark");
  if (config.sweep.minWei === 0n) r.problem("KEEPER_SWEEP_MIN_ETH", "must be above 0, so dust is never swept");
  // the lift raises nothing unless its ceiling is above the normal one
  const liftInert = config.prover.lift !== null && config.prover.lift.maxWei <= config.prover.maxFeeWei;
  if (liftInert) config.prover.lift = null;
  // two primaries would both act at once: the API box with a peer keeper is the standby (deploy.sh env ely-production
  // writes KEEPER_ROLE=standby once ELYSIUM_KEEPER_BOX_ADDRESS is set, as env ely-staging does for staging's)
  if (role === "api" && keeperRole === "primary" && config.keeper.peerAddress) {
    r.problem("KEEPER_ROLE, KEEPER_PEER_ADDRESS", "the API box has a peer keeper (the keeper box), so it is the standby: set KEEPER_ROLE=standby, or unset KEEPER_PEER_ADDRESS while there is no keeper box");
  }
  // the relay and its watchdog run wherever the relay has a deployment: the watchdog must know both boxes' keepers
  const peer = config.elysium.deployment ? relayPeerProblem(config) : null;
  if (peer) r.problem("KEEPER_PEER_ADDRESS", peer);
  for (const n of config.prover.prefer) {
    if (!config.upstreams.some((u) => u.name === n && !u.reserved)) r.problem("PROVER_PREFER", `names ${JSON.stringify(n.slice(0, 20))}, not an upstream of this box (${config.upstreams.filter((u) => !u.reserved).map((u) => u.name).join(", ")})`);
  }
  if (r.problems.length > 0) throw new ConfigError(r.problems);

  const known = new Set<string>(KNOWN_VARIABLES);
  // ELYSIUM_HC_PING_<NAME> is a pattern too (healthchecksFrom); the deploy's own ELYSIUM_* inputs never reach a box
  const warnings = Object.keys(env)
    .filter((k) => (/^(BOX|KEEPER|RELAY|BACKUP|API|SITE|LISTINGS|WATCH|PROVER|PROVE|BURN|STANDBY|SQUAT|TREASURY|ELYSIUM)_/.test(k) || k in RETIRED) && !known.has(k) && !/^ELYSIUM_HC_PING_/.test(k))
    .sort()
    .map((k) => RETIRED[k] ?? `${k}: not a variable the box reads (typo?)`);
  if (config.trustCloudflare && !isLoopback(host)) warnings.push("BOX_TRUST_CLOUDFLARE: on while BOX_HOST is not loopback, so CF-Connecting-IP can be forged");
  if (config.deployment && config.governanceWatch) warnings.push("WATCH_*: ignored, the deployment record names the contracts; remove them");
  if (config.keeper.peerAddress && config.keeper.address && config.keeper.peerAddress.toLowerCase() === config.keeper.address.toLowerCase()) {
    warnings.push("KEEPER_PEER_ADDRESS: is this box's own keeper; it names the other box's (each box signs with its own key)");
  }
  if (config.role === "keeper" && r.bool("LISTINGS_ENABLED", false)) warnings.push("LISTINGS_ENABLED: ignored on the keeper box (BOX_ROLE=keeper): listings run on the API box");
  if (config.role === "api" && r.bool("KEEPER_SWEEP_ENABLED", false)) warnings.push("KEEPER_SWEEP_ENABLED: ignored on the API box: only the keeper box sweeps to the treasury and tops the standby up");
  if (network === "testnet" && config.listings.enabled) warnings.push("LISTINGS_ENABLED: on for testnet, which has no Safe: scripts/staging/safe.ts batch --chain 99801 schedules the listings' batches from staging's proposer (docs/runbooks/testnet-staging.md)");
  // Robinhood Chain's upstreams mean nothing to a box on Elysium: named, so a stale env file is not mistaken for a working one
  if (chain === "elysium") {
    const rh = RH_UPSTREAM_VARIABLES.filter((k) => r.str(k) !== undefined);
    if (rh.length) warnings.push(`${rh.join(", ")}: Robinhood Chain's upstreams, not read on Elysium (this box reads ${network === "mainnet" ? "ELYSIUM_RPC_URL" : "ELYSIUM_TESTNET_RPC_URL"}); remove them`);
  }
  if (liftInert) warnings.push("PROVER_LIFT_MAX_GWEI: not above PROVER_MAX_FEE_GWEI, so the last-chance lift is off");
  // the burn's grid posts count against both caps (keeper/burn.ts): the grid's own is the one docs/params-elysium.md sizes
  if (config.burn.enabled && config.prover.gridCapWei > 0n && config.prover.netCapWei > 0n && config.prover.netCapWei < config.prover.gridCapWei) {
    warnings.push("PROVER_NET_SPEND_CAP_ETH: below BURN_GRID_SPEND_CAP_ETH, so the net cap the burn's grid posts share binds first and the grid's own cap is never reached; raise it (0.5 HYPE by default)");
  }
  return { ...config, warnings, gaps: mainnetGaps(config) };
}

/** Share-card cache misses per window per IP (API_CARD_MISS_LIMIT's default): a crawler's burst, not a sweep. */
export const CARD_MISS_DEFAULT = 60;

/** PROVER_LIFT_MULTIPLE (default 2) and PROVER_LIFT_MAX_GWEI (default 3): the last-chance lift, or null when off. */
function liftFrom(r: Reader): { multipleBps: number; maxWei: bigint } | null {
  const multipleBps = r.multiple("PROVER_LIFT_MULTIPLE", 20_000, 10);
  const maxWei = r.gwei("PROVER_LIFT_MAX_GWEI", 3n * 10n ** 9n, 100);
  return multipleBps === 0 ? null : { multipleBps, maxWei };
}

/**
 * What a mainnet box runs without that nothing outside it would notice: backups (R2), and each Healthchecks check this
 * box pings (scripts/healthchecks.ts lists them). The keeper box backs up too (deploy.sh env ely-keeper, R2_PREFIX
 * ely-keeper/). The names are the box's own; `safeguardTodo` says where each comes from in the Mac's .env.
 */
export function mainnetGaps(
  c: Pick<BoxConfig, "network" | "role" | "r2" | "healthchecks" | "prover" | "listings" | "deployment" | "keeper"> & Partial<Pick<BoxConfig, "comingSoon" | "governanceWatch" | "backup">>,
): string[] {
  // the closed front alone keeps no data and runs no job: nothing for a backup or a check to watch
  if (c.network !== "mainnet" || closedOnly({ comingSoon: c.comingSoon ?? false, deployment: c.deployment, governanceWatch: c.governanceWatch ?? null })) return [];
  const gaps: string[] = [];
  if (!c.r2) gaps.push(`R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY: unset on mainnet, so ${c.role === "keeper" ? "the keeper box's" : "this box's"} database (the prover's log, the make-whole verdicts, the keys) is not backed up`);
  else if (c.backup && !c.backup.publicKey) gaps.push("BACKUP_PUBLIC_KEY: unset on mainnet, so the nightly snapshots go to the bucket unencrypted (infra/box/backup-key.ts makes the key pair)");
  const want = ["keeper", "backup", ...(c.role === "api" ? ["indexer"] : []), ...(c.prover.enabled ? ["prover"] : []), ...(c.role === "api" && c.listings.enabled && c.deployment ? ["listings"] : [])];
  const missing = want.filter((n) => !c.healthchecks.has(n));
  if (missing.length === want.length) gaps.push("HC_PING_*: no Healthchecks check on mainnet, so nothing outside the box notices it stop");
  else if (missing.length) gaps.push(`${missing.map((n) => `HC_PING_${n.toUpperCase()}`).join(", ")}: unset on mainnet, so nothing outside the box notices ${missing.length === 1 ? "that part" : "those parts"} stop`);
  return gaps;
}

/**
 * What an operator does about a gap (main.ts's start alert): this line's .env names, which deploy.sh maps onto the box's
 * (the plain R2_*, BACKUP_PUBLIC_KEY and HC_PING_* in .env are another line's and never reach this box), then this box's
 * own env and deploy targets.
 */
export function safeguardTodo(c: Pick<BoxConfig, "network" | "role">): string {
  const own = envPrefix(c, true);
  const t = boxTarget(c);
  return `Set it in the Mac's .env under this line's names (.env.example's Elysium section): the bucket key ${own}R2_ACCESS_KEY_ID and ${own}R2_SECRET_ACCESS_KEY, the sealing key ${envPrefix(c)}BACKUP_PUBLIC_KEY (infra/box/backup-key.ts makes the pair), each check ${own}HC_PING_<NAME> (bun services/box/scripts/healthchecks.ts lists them). Then infra/box/deploy.sh env ${t} and deploy.sh ${t}.`;
}

/**
 * COMING_SOON with nothing behind it yet (no deployment record, no WATCH_* setup to watch): main.ts runs the closed front
 * alone (site/closed.ts). With either, it runs the whole box behind the closed front (createBox).
 */
export function closedOnly(c: Pick<BoxConfig, "comingSoon" | "deployment" | "governanceWatch">): boolean {
  return c.comingSoon && !c.deployment && !c.governanceWatch;
}

/**
 * The hosts this box serves the site on (site/front.ts): mainnet's API box only, sagitta.broker and www. Staging's site
 * is on Pages, and the keeper box serves nothing, so neither serves one.
 */
export const SITE_HOSTS_SERVED: readonly string[] = ["sagitta.broker", "www.sagitta.broker"];

export function siteHostsServed(c: Pick<BoxConfig, "network" | "role">): readonly string[] {
  return c.network === "mainnet" && c.role === "api" ? SITE_HOSTS_SERVED : [];
}

/**
 * check-config's line on $SAGITTA: what the box sees and what that means for the burn. On Elysium, the deployment
 * record's burn block (the BurnVault's launch setup, docs/decisions.md "Burn start"): from the launch deploy on it names
 * the token, its Montra pool, the price source, the burner and the launch maxSpend, and burns run from it with no market
 * on the token; before the deploy there is none, and a deployment whose vault was sealed with no setup (testnet staging)
 * burns nothing until the timelock sets it. On Robinhood Chain (its tests), packages/config's sagitta.json: on its
 * launch day the record holds the token alone, so the API shows no burn panel and the burn lane waits on the vault until
 * the switch-on and its timelock batch.
 */
export function houseLine(c: Pick<BoxConfig, "network" | "chain" | "deployment">, h: HouseToken): string {
  if (c.chain === "elysium") {
    if (!c.deployment) return "$SAGITTA comes with the launch deploy: its record's burn block names it (no deployed record yet); the burn lane waits on the BurnVault";
    const b = elysiumRecord(c.deployment)?.burn ?? null;
    if (!b) return "no house token in the record: the BurnVault was sealed with no setup, so nothing burns until the timelock sets its token, price source and burner";
    return `token ${b.token} on its Montra pool ${b.poolId} (the record's burn block): the BurnVault burns it from the launch setup on, price source ${b.priceSource}, burner ${b.burner} (skim ${b.skimBps} bps), maxSpend ${b.maxSpend} wei as the launch setup set it; no market lists on it, so no house market`;
  }
  const network = c.network;
  if (network !== "mainnet") return "none on this network ($SAGITTA is on mainnet only)";
  const stage = houseStage(h);
  if (stage === "none") return "$SAGITTA has no token yet (sagitta.json): no burn panel; burns start after the switch-on";
  if (stage === "token") return `token set (${h.token}); burns start after the switch-on: no market, price source or burner in sagitta.json yet, so no burn panel shows and the burn lane waits on the BurnVault`;
  return `switched on: token ${h.token}, ${h.market ? `market ${h.market}` : "its market found by the coin"}, price source ${h.burnPrice}, burner ${h.burner}; its market carries the burn panel, and burns run once the timelock has pointed the BurnVault at them`;
}

/**
 * check-config's prover line when the prover is off, with its reason: no v4 contracts at all; V4StateRoots without a
 * V4MarketFactory (no v4 market to prove: the burn lane posts the house pool's grid readings itself); or
 * PROVER_ENABLED=0 beside a V4MarketFactory (Elysium's version 2, or the Robinhood Chain tests' records).
 */
export function proverOff(c: Pick<BoxConfig, "deployment">): string {
  if (!c.deployment?.v4) return "off (no v4 contracts on this chain)";
  if (!c.deployment.v4.factory) return "off: no V4MarketFactory on this chain, so no v4 market to prove (the burn lane posts the house pool's grid readings itself)";
  return "off (PROVER_ENABLED=0)";
}

/** A printable summary with no values that could be secret: feature switches, names and non-secret settings. */
export function describeConfig(c: BoxConfig, house: HouseToken = SAGITTA): string[] {
  const on = (b: boolean) => (b ? "on" : "off");
  const pad = (k: string) => k.padEnd(13);
  const ms = (d: DelayRange) => `${d[0] / 1000}-${d[1] / 1000} s`;
  if (closedOnly(c)) {
    // the closed front alone runs none of the rest, so the rest is not described as if it would run
    return [
      `${pad("mode")}COMING_SOON: the landing page on ${siteHostsServed(c).join(" ") || "no host (none is served on this network)"}, 401 Unauthorized for every other request; the closed front alone (no deployment record or WATCH_* setup yet): no keeper, prover, indexer, listings, database, chain read or key`,
      `${pad("network")}${c.network} (chain ${c.chainId})`,
      `${pad("listen")}${c.host}:${c.port}`,
      `${pad("revision")}${c.revision}`,
      ...c.gaps.map((w) => `${pad("WARNING")}${w}`),
      ...c.warnings.map((w) => `${pad("warning")}${w}`),
    ];
  }
  const hosts = siteHostsServed(c);
  return [
    `${pad("role")}${c.role === "keeper" ? "keeper box (no API, no indexer)" : "api box"}, keeper ${c.keeper.role}${c.keeper.role === "standby" ? ` (acts on work still undone: proofs after ${ms(c.keeper.standby.proveMs)}, executes after ${ms(c.keeper.standby.execMs)}, burns after ${ms(c.keeper.standby.burnMs)})` : ""}`,
    ...(c.role === "api"
      ? [
          c.comingSoon
            ? `${pad("mode")}COMING_SOON: the landing page on ${hosts.join(" ") || "no host (none is served on this network)"}, 401 Unauthorized for every other request (but the box's own /health); behind it, everything below runs as usual`
            : `${pad("mode")}live (COMING_SOON off)${hosts.length ? `: ${hosts.join(" ")} serve the app build in ${c.siteDir}, or the landing page while it holds none` : ""}`,
        ]
      : []),
    `${pad("network")}${c.network} (chain ${c.chainId})`,
    `${pad("listen")}${c.host}:${c.port}`,
    `${pad("data")}${c.dbPath}`,
    `${pad("revision")}${c.revision}`,
    `${pad("upstreams")}${c.upstreams.map((u) => (u.reserved ? `${u.name} (late proofs only)` : u.name)).join(", ")}`,
    `${pad("chain reads")}${c.chainReads.maxPerWindow} upstream calls per ${c.chainReads.windowMs / 1000} s per IP for the API routes that read the chain for a caller`,
    `${pad("api limits")}per ${c.limits.windowMs / 1000} s: ${c.limits.external} per IP without a key, ${c.limits.key} per key, ${c.limits.site} per site token and ${c.limits.siteIp} per IP across them; keys ${c.limits.issuePerIp}/day per IP, ${c.limits.issuePerAddress}/day per address`,
    `${pad("site")}${c.turnstile ? `sessions on (Turnstile, passed on ${c.limits.siteHosts.join(" ")}), ${c.limits.session} new sessions per IP and ${c.limits.sessionGlobal} in all per ${c.limits.windowMs / 1000} s` : "sessions off (TURNSTILE_SECRET_KEY unset): no one gets the site tier"}`,
    `${pad("keeper")}${on(c.keeper.enabled)}, ${c.keeper.dryRun ? "dry run" : "live"}, sends every ${c.keeper.sendLoopMs / 1000} s, watch lanes every ${c.keeper.loopMs / 1000} s${c.keeper.address ? ", balance watch on" : ""}${c.keeper.privateKey ? `, key for ${c.keeper.address}` : ", no key"}`,
    `${pad("keeper econ")}${c.keeper.requireProfit ? `sends when what a call earns covers gas + ${c.keeper.marginBps / 100}% (a v4 execute counts the keeper's own proof fees); unpaid Chainlink executes (a ticket of ${Number(c.keeper.feedTicketWei) / 1e18} HYPE or more) ${c.keeper.waiverBudgetWei > 0n ? `up to ${Number(c.keeper.waiverBudgetWei) / 1e18} HYPE of gas a day` : "off (KEEPER_WAIVER_BUDGET_ETH=0)"}` : "always sends (no profit check)"}, ${c.keeper.roundGasCap} gas a minute, ${c.keeper.maxSends} sends per chore, execute(${c.keeper.maxTickets})`,
    `${pad("treasury")}${
      c.sweep.enabled
        ? `${c.keeper.dryRun ? "dry run: logs what it would send; " : ""}${c.keeper.peerAddress ? `tops the API box's keeper up to ${Number(c.sweep.topUpTargetWei) / 1e18} HYPE below ${Number(c.sweep.topUpLowWei) / 1e18} HYPE, then ` : "no peer keeper to top up (KEEPER_PEER_ADDRESS unset); "}sweeps the balance above ${Number(c.sweep.floatWei) / 1e18} HYPE (KEEPER_SWEEP_FLOAT_ETH) to ${c.treasury ? `TREASURY_SAFE ${c.treasury}` : c.deployment ? `the record's Safe ${c.deployment.governance.safe}` : "the record's Safe (no record yet: nothing to sweep to)"} at most once a day, from ${Number(c.sweep.minWei) / 1e18} HYPE`
        : c.role === "keeper"
          ? "no sweep or top-up (KEEPER_SWEEP_ENABLED off)"
          : "no sweep or top-up on the API box (the keeper box does both)"
    }`,
    `${pad("prover")}${c.prover.enabled ? `on, every ${c.prover.loopMs} ms, ${c.prover.gasCap} gas a minute, at most ${Number(c.prover.maxFeeWei) / 1e9} gwei${c.prover.lift ? ` (a last chance up to ${c.prover.lift.multipleBps / 10_000}× the base fee, at most ${Number(c.prover.lift.maxWei) / 1e9} gwei)` : ", no last-chance lift"}, net spend at most ${Number(c.prover.netCapWei) / 1e18} HYPE an hour (grid ${Number(c.prover.gridCapWei) / 1e18} HYPE), order by ${c.prover.order}${c.prover.prefer.length ? `, asks ${c.prover.prefer.join(", ")} first` : ""}${c.upstreams.some((u) => u.name === "pinax") ? ", late proofs from pinax" : ""}` : proverOff(c)}`,
    `${pad("burn")}${c.burn.enabled ? `on while the next spend is at least ${Number(c.burn.minWei) / 1e18} HYPE${c.deployment?.v4 ? `; its grid posts at most ${Number(c.prover.maxFeeWei) / 1e9} gwei${c.prover.lift ? ` (a last chance up to ${Number(c.prover.lift.maxWei) / 1e9} gwei)` : ""}, spending at most ${Number(c.prover.gridCapWei) / 1e18} HYPE an hour net of their grid fees (BURN_GRID_SPEND_CAP_ETH) within the net cap of ${Number(c.prover.netCapWei) / 1e18} HYPE an hour (PROVER_NET_SPEND_CAP_ETH)` : ""}` : "off"}${c.keeper.peerAddress ? `; peer keeper ${c.keeper.peerAddress} watched` : ""}`,
    `${pad("house")}${houseLine(c, house)}`,
    `${pad("markets")}${c.deployment ? `the indexer, else factory logs ${c.keeper.marketsFromBlock === null ? "(no start block: indexer only)" : `from block ${c.keeper.marketsFromBlock}`}` : "none (no deployment)"}`,
    `${pad("deployment")}${c.deployment ? `chain ${c.deployment.chainId}, registry ${c.deployment.core.registry}${c.deployment.relay ? `, signer set ${c.deployment.relay.signerSet}` : ""}` : c.chain === "elysium" && c.elysium.record ? `the record is ${c.elysium.record.status} (registry ${c.elysium.record.core.registry}): no market job until it is deployed` : "none on this chain yet"}`,
    `${pad("elysium")}chain ${c.elysium.chainId} via ${c.elysium.upstreams.map((u) => u.name).join(", ") || "no upstream"}; tips ${Number(c.elysium.tip.lastChanceWei) / 1e9} gwei on a last chance; relay ${c.elysium.deployment ? `for signer set ${c.elysium.deployment.signerSet}, registry ${c.elysium.deployment.registry} (every factory version's markets) from block ${c.elysium.deployment.fromBlock}${relayRuns(c) ? "" : c.chainId === c.elysium.chainId ? ", waiting for the network's record to be deployed" : `, off on this test chain (${c.chainId})`}` : "off (no deployed record and no ELYSIUM_SIGNER_SET)"}, watchdog pauses ${c.elysium.watchdogPause === "global" ? "every market" : "the feed's markets"} and takes rounds from ${relayPosters(c).join(", ") || "no keeper"}`,
    `${pad("solana")}${c.solana.upstreams.map((u) => u.name).join(", ")}; Jupiter ${c.solana.jupiterKey ? "keyed" : "keyless"}`,
    `${pad("rh origin")}${c.rhOrigin.upstreams.map(upstreamLabel).join(", ")}${c.rhOrigin.archive ? `; archive ${upstreamLabel(c.rhOrigin.archive)}` : "; no archive (ELYSIUM_RH_ARCHIVE_RPC_URL)"}`,
    `${pad("governance")}${c.deployment ? "alerts on the record's timelock and Safe" : c.governanceWatch ? `watching the setup: timelock ${c.governanceWatch.timelock} from block ${c.governanceWatch.fromBlock}` : "off (no deployment record and no WATCH_*)"}`,
    `${pad("listings")}${c.listings.enabled ? `${c.deployment ? "on" : "on once a deployment exists"}, ${c.listings.dryRun ? "dry run (batches written, nothing to sign, no sends)" : "live"}, the stock list every ${c.listings.pollMs / 3_600_000} h, ${c.listings.maxPerBatch} per batch, ${c.listings.maxOpen} open at most` : c.role === "keeper" ? "off on the keeper box (they run on the API box)" : "off"}`,
    `${pad("telegram")}${c.telegram ? `ops${c.telegram.chats.feed ? " + feed" : ""}` : "off"}`,
    `${pad("healthchecks")}${c.healthchecks.size ? [...c.healthchecks.keys()].join(", ") : "off"}`,
    `${pad("backups")}${c.r2 ? `R2 bucket ${c.r2.bucket}, daily ${String(c.backup.hourUtc).padStart(2, "0")}:${String(c.backup.minuteUtc).padStart(2, "0")} UTC` : "off (R2 not configured)"}`,
    ...c.gaps.map((w) => `${pad("WARNING")}${w}`),
    ...c.warnings.map((w) => `${pad("warning")}${w}`),
  ];
}
