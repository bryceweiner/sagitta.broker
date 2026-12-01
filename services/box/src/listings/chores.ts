// Automatic stock listings on Elysium (docs/decisions.md, "Elysium line": "Stock list"): the Solana line's listing floor
// and watch (its keeper/lanes/listings.ts: floorOf, FLOOR, WATCH_FAILS) on the Robinhood Chain line's listing pipeline (a
// daily diff, a Safe batch file, the owner signs with safe.ts, the keeper executes after the timelock's delay and lists).
// Every price is a relayed feed's (feed-identity.ts), so a listing is: the stock token's RelayedFeed deployed by the
// SignerSet (anyone may), a first round on it, a verified setFeed through the timelock, and one market.
//
// Four chores, in the keeper's loop. listings-watch, listings-execute and listings-launch share the listings lane
// (LISTINGS_LANE): each reads or saves the whole listings state, so they never run at once:
// - listings-watch (daily, resumable): every token of config's stock list checked against Jupiter's Price API (floorOf):
//   it qualifies while its blockId is at most 1,500 slots behind Solana's tip and at least $10,000 of liquidity backs it
//   (FLOOR). Each qualifying token whose feed the Registry does not list yet is prepared, its feed deployed and given a
//   first round (a listing round asked of the price signer and posted by the keeper) when it has none, and checked: feed
//   identity (the signer set's own feed for its entry, with the class and stem the entry fixes) and the setFeed
//   simulated from the timelock. Each result is saved as it lands, so a poll cut short resumes; a token not ready within
//   POLL_MAX_MS is held until the next poll. The ones that pass go into one Safe Transaction Builder batch (a timelock
//   schedule of setFeed each, salts fixed per feed, the timelock's own delay), at most LISTINGS_MAX_PER_BATCH, written
//   to the box's state directory and told to ops with its file and hash; scripts/staging/safe.ts batch is the signing
//   path. Anything held is an ops alert, told once per reason (again weekly). A token the Registry has but switched off
//   (delisted) is proposed again as a relisting: the same setFeed, listable, under a content salt (relistOp), since its
//   FEED_SALT operation is done on the timelock or never ran (a launch feed), as the Solana line proposes any delisted
//   token again.
// - listings-execute (every minute): each listing follows its setFeed operation on the timelock (an unsigned batch
//   expires after LISTINGS_EXPIRE_DAYS, a cancelled one is dropped, a feed switched off is closed; each frees its
//   LISTINGS_MAX_OPEN slot, and an expired or cancelled one may be proposed again after a cool-off). From the batch to
//   the execution it is checked again every LISTINGS_RECHECK_MINUTES and right before an execution (the floor, feed
//   identity, the simulation): a check that fails is told at once, with the exact cancel command and the time left, and
//   that listing is never executed here. While its stock's market rests (floorRests: an Ondo token over a weekend or a
//   US market holiday, by the SDK's calendar) its floor is not checked, since the price stands still, and nothing of it
//   is executed or listed until a check after the session opens passes. Once it passes and is ready, the keeper
//   executes it (the timelock's executor is open), then lists its market (createFeedMarket, with the factory's seed and
//   salts bound to the keeper) once the feed holds a round fresh enough to list on (a listing round first when it does
//   not), unless the feed already has a market that takes mints (a relisted token's markets all retired with its
//   delisting, so it gets a new one).
// - listings-launch (every 10 minutes): the launch batch's markets, as the Solana line's feed-list and stock-list chores
//   listed them: each launch feed of the deployment record the Registry has listable with no market that takes mints
//   gets one from the keeper (a listing round first when its round is too old), at most LISTINGS_MAX_MARKETS_PER_ROUND a
//   run; a stock token only while it passes the floor, a copied Chainlink feed as it is.
// - stock-watch (every 10 minutes, the keeper box): each Active stock market's token against the floor, but not while
//   its stock's market rests (floorRests: Ondo's 24/5 tokens from Friday 20:00 to Sunday 20:00 US Eastern and on US
//   market holidays, by the SDK's calendar, and for SESSION_GRACE_S after a session opens). After WATCH_FAILS failed
//   checks in a row the sentinel pauses the new mints of each of the token's markets not paused yet, at once, a market
//   listed on it since its first pause included (exits keep working), and a delisting batch is written once (setFeed,
//   not listable); a pause that did not happen is paged as such (the guardian pauses from the Ledger) and tried again on
//   the next check; a paused market that leaves Active (retired once the delisting ran) is forgotten, and with the last
//   one the token's batch and count; once the token passes WATCH_FAILS checks in a row again, ops are told to cancel the
//   delisting and unpause each market the watch paused. Each alert carries the commands that act:
//   deploy.sh listings pull keeper with the file and its sha256, safe.ts batch, safe.ts cancel --id and one safe.ts op
//   schedule unpause per market (delistingCommands).
//
// Dry run (LISTINGS_DRY_RUN, on by default, or the keeper's own DRY_RUN, under which nothing the keeper sends leaves the
// box: listingsDry): the run works on its own state (KV_DRY_STATE, never the live listings'), batches go to
// listings/dry-run/ and the alert says there is nothing to sign; nothing is sent (a token whose feed is not deployed yet
// is held, saying what a live box would send). So `cli.ts keeper-once`, a dry run on the running box's own kv, never
// moves the live listings. The stock watch follows the keeper's DRY_RUN alone, the sentinel's: there its pauses are only
// logged, so it keeps its counts, pauses and delistings apart (KV_DRY_WATCH, never the live watch's), writes its batches
// to listings/dry-run/ and pages what it would do, nothing sent.

import { type IssuerKey, JUPITER, SOL_STOCK_TOKENS, type SolStockToken } from "@sagitta/config/solana";
import { entryOfAccount, entryOfSource, FEED_CLASS, listableSetFeedProblems, printable, stockEntry, type RelayedEntry } from "@sagitta/config/feed-identity";
import { LISTING_BATCH_MAX_AGE_MS } from "@sagitta/config";
import { feedId as feedIdOfProxy, isSessionOpen, POST_WINDOW, registryAbi, relayedFeedAbi, type SagittaDeployment, short, stockHours, tx as build, txContext } from "@sagitta/sdk";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, type Address, type Hex } from "viem";
import { type AlertText, plainError } from "../alerts/format";
import type { Healthchecks } from "../alerts/healthchecks";
import { errorMessage } from "../log";
import type { Chore, ChoreContext } from "../keeper/loop";
import { LAST_CHANCE_S, POST_GAS_LIMIT } from "../keeper/relay";
import { firedWords, held, pauseTarget, SCOPE, type Fired, type Sentinel } from "../keeper/sentinel";
import type { SignerApi } from "../signer/client";
import { entriesOf, type FetchLike } from "../signer/jupiter";
import { LISTING_FRESH_S } from "../signer/service";
import { delistOp, executeCall, firstOpenBump, relistOp, safeBatchJson, setFeedOp, type Op } from "./batch";
import { DEPLOY_FEED_GAS, deployFeedCall, type FeedFacts, type ListingChain } from "./chain";

// ───────────── the listing floor (the Solana line's keeper/lanes/listings.ts) ─────────────

/**
 * The stock listing floor: a fresh `blockId` (S4's 1,500 slots) and real liquidity, at least $10,000 at each check (owner,
 * 2026-11-15: loosened from S4's $25,000 so more stock tokens list; the freshness and the three-failed-checks quick stop
 * stay).
 */
export const FLOOR = { maxAgeSlots: 1_500n, minLiquidityUsd: 10_000 } as const;
/** A stock watch fails a token after this many failed checks in a row. */
export const WATCH_FAILS = 3;

export interface FloorCheck {
  readonly fresh: boolean;
  readonly liquid: boolean;
  readonly blockId: bigint | null;
  readonly liquidity: number;
}

export interface FloorOptions {
  readonly fetch?: FetchLike;
  readonly jupiterKey: string | null;
  /** Sleep between Jupiter calls (tests pass 0). Default: the key's rate. */
  readonly gapMs?: number;
  /** Sleep before asking again after a 429, times the attempt, unless Jupiter names one (Retry-After). Default: the gap, at least 1 s. */
  readonly retryMs?: number;
}

/** Calls of one batch at most, when Jupiter answers 429 (its rate, which the box's price signer shares). */
export const FLOOR_TRIES = 3;

/** Jupiter's word on each mint (50 to a call): fresh and liquid by the floor, at the cluster's slot. */
export async function floorOf(o: FloorOptions, mints: readonly string[], slot: bigint, signal?: AbortSignal): Promise<Map<string, FloorCheck>> {
  const out = new Map<string, FloorCheck>();
  const f = o.fetch ?? ((url, init) => fetch(url, init));
  const gap = o.gapMs ?? Math.ceil(1000 / (o.jupiterKey ? JUPITER.freeRps : JUPITER.keylessRps));
  const retry = o.retryMs ?? Math.max(gap, 1_000);
  for (let i = 0; i < mints.length; i += JUPITER.maxIds) {
    const ids = mints.slice(i, i + JUPITER.maxIds);
    const headers: Record<string, string> = { accept: "application/json" };
    if (o.jupiterKey) headers[JUPITER.keyHeader] = o.jupiterKey;
    let res: Response;
    for (let attempt = 1; ; attempt++) {
      res = await f(`${JUPITER.price}?ids=${ids.join(",")}`, { headers, ...(signal ? { signal } : {}) });
      // rate-limited (the box's price signer samples on the same key, or keyless on the same address): ask again later
      if (res.status !== 429 || attempt >= FLOOR_TRIES) break;
      const after = Number(res.headers.get("retry-after"));
      await Bun.sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 10_000) : retry * attempt);
    }
    if (!res.ok) throw new Error(`Jupiter Price API: HTTP ${res.status}`);
    const entries = entriesOf(await res.text());
    for (const m of ids) {
      const e = entries.get(m);
      const block = e ? /"blockId"\s*:\s*(\d+)/.exec(e)?.[1] : undefined;
      const liquidity = e ? Number(/"liquidity"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(e)?.[1] ?? "0") : 0;
      const blockId = block ? BigInt(block) : null;
      out.set(m, { fresh: blockId !== null && slot - blockId <= FLOOR.maxAgeSlots, liquid: liquidity >= FLOOR.minLiquidityUsd, blockId, liquidity });
    }
    if (gap && i + JUPITER.maxIds < mints.length) await Bun.sleep(gap);
  }
  return out;
}

/** A floor check that passes: fresh and liquid. */
export const passes = (f: FloorCheck | undefined): boolean => !!f?.fresh && !!f.liquid;

/** A floor check in words, for an alert. */
export const floorWords = (f: FloorCheck | undefined): string =>
  f ? `blockId ${f.blockId ?? "none"}${f.fresh ? "" : " (stale)"}, liquidity $${Math.round(f.liquidity).toLocaleString("en-US")}${f.liquid ? "" : " (thin)"}` : "no Jupiter entry";

/**
 * How long a reopened session's tokens rest still: the floor's freshness window (1,500 slots, about ten minutes) and
 * some, so a token checked just after its stock's market opens has had time to trade.
 */
export const SESSION_GRACE_S = 15 * 60;

/**
 * Whether a stock token's floor says nothing now: its stock's market is closed by the SDK's calendar (@sagitta/sdk
 * hours.ts, the line's one calendar: Ondo's 24/5 tokens rest from Friday 20:00 to Sunday 20:00 US Eastern and on every
 * US market holiday), or opened less than SESSION_GRACE_S ago. Its Jupiter price stands still then, since nothing trades
 * it, so a stale blockId is no sign of a dead token: the stock watch and the listings' rechecks leave its floor alone
 * until it trades again. xStocks' and Backpack's tokens trade around the clock and never rest.
 */
export function floorRests(issuer: IssuerKey | null, nowS: number): boolean {
  if (issuer === null) return false;
  const hours = stockHours(issuer);
  return !isSessionOpen(hours, nowS) || !isSessionOpen(hours, nowS - SESSION_GRACE_S);
}

/** A stock token's issuer by its mint: config's stock list, else the one its feed's entry names (null: none known). */
const issuerOfMint = (tokens: readonly SolStockToken[], mint: string, entry?: RelayedEntry | null): IssuerKey | null =>
  tokens.find((t) => t.mint === mint)?.issuer ?? entry?.issuer ?? entryOfAccount(mint)?.issuer ?? null;

// ───────────── the pipeline ─────────────

export interface ListingsPolicy {
  /** Write batches and alerts, but nothing to sign and no sends. */
  readonly dryRun: boolean;
  /** Between polls of the stock list. Default one day. */
  readonly pollMs: number;
  /** Candidates per batch. */
  readonly maxPerBatch: number;
  /** Listings written but not yet listed (or ended), at most; past it no new batch is written and ops are told. */
  readonly maxOpen: number;
  /** createFeedMarket calls per round. */
  readonly maxMarketsPerRound: number;
  /** Open listings checked at once. */
  readonly checkConcurrency: number;
  /** An unsigned batch expires after this long (at most 7 days: safe.ts batch refuses an older file). */
  readonly expireMs: number;
  /** Each open listing is checked again at least this often, from its batch to its execution. */
  readonly recheckMs: number;
  /** An expired or cancelled listing may be proposed again after this long. */
  readonly coolOffMs: number;
  /** A poll waits this long at most for its candidates' feeds to be ready; the rest are held until the next poll. */
  readonly pollMaxMs: number;
}

export const DEFAULT_LISTINGS_POLICY: Omit<ListingsPolicy, "dryRun"> = {
  pollMs: 24 * 60 * 60_000,
  maxPerBatch: 5,
  maxOpen: 10,
  maxMarketsPerRound: 2,
  checkConcurrency: 3,
  expireMs: 7 * 24 * 60 * 60_000,
  coolOffMs: 7 * 24 * 60 * 60_000,
  recheckMs: 10 * 60_000,
  pollMaxMs: 2 * 60 * 60_000,
};

/** A market the stock watch looks at: its address, the feed it reads and its status (IMarket.Status: 0 Active). */
export interface ListedMarket {
  readonly market: Address;
  readonly feed: Address;
  readonly status: number;
}

/**
 * The infra/box/deploy.sh target whose state directory holds a box's listing files, for the alerts' `listings pull`:
 * the API box's (ely-production, or staging's ely-staging) or the keeper box's (ely-keeper, ely-staging-keeper).
 */
export type PullTarget = "ely-production" | "ely-keeper" | "ely-staging" | "ely-staging-keeper";

/** This box's deploy.sh target, by its network and its role (BOX_ROLE): the testnet's are staging's. */
export const pullTargetOf = (network: string, keeperBox: boolean): PullTarget =>
  network === "testnet" ? (keeperBox ? "ely-staging-keeper" : "ely-staging") : keeperBox ? "ely-keeper" : "ely-production";

/** A box target by chain alone, where the box did not say: Elysium's testnet is staging's. */
const pullTargetByChain = (chainId: number, keeperBox: boolean): PullTarget => pullTargetOf(chainId === 99_801 ? "testnet" : "mainnet", keeperBox);

export interface ListingChoreOptions {
  readonly deployment: SagittaDeployment;
  /** The deployment's SignerSet: every listed feed is its own deployment (feed identity's anchor). */
  readonly signerSet: Address;
  readonly chainId: number;
  /** The keeper: every simulation's sender, the poster of listing rounds, the lister of every market. Null: no sends. */
  readonly keeper: Address | null;
  /** The box's state directory: batches go to <dataDir>/listings. */
  readonly dataDir: string;
  /**
   * This box's deploy.sh target, which the batch alert's `listings pull` names (pullTargetOf); default the API box of
   * the chain (ely-production, or ely-staging on the testnet).
   */
  readonly pullTarget?: PullTarget;
  readonly chain: (ctx: ChoreContext) => ListingChain;
  /** The floor of each mint now (floorOf at Solana's tip). */
  readonly floor: (mints: readonly string[], signal: AbortSignal) => Promise<Map<string, FloorCheck>>;
  /** The price signer, for listing rounds (null: none on this box, so no feed is given a first round here). */
  readonly signer: SignerApi | null;
  /** The tip a last-chance post pays (config.ts `elysium.tip.lastChanceWei`). */
  readonly lastChanceTipWei?: bigint;
  /** The stock list (default config's). */
  readonly tokens?: () => readonly SolStockToken[];
  readonly healthchecks?: Pick<Healthchecks, "ping"> | null;
  readonly policy: ListingsPolicy;
  /**
   * The bootstrap's launch feeds (the deployment record's `feeds`): listings-launch lists one market on each the Registry
   * has listable with none that takes mints, as the Solana line's feed-list and stock-list chores listed the launch batch.
   */
  readonly launchFeeds?: () => readonly LaunchFeed[];
  /**
   * The Feed markets the Registry registered on `feed`, every factory version's, as far as the box's scan of its
   * MarketRegistered events has read (signer/chain.ts RegistryMarkets), or null when this box keeps no scan. A feed that
   * was listed before (its listing nonce above 0) gets a new market when none of these takes mints: a delisted token's
   * markets retire for good, so after its relisting it has none. Without the scan any market listed before counts.
   */
  readonly feedMarkets?: (ctx: ChoreContext, feed: Address) => readonly Address[] | null | Promise<readonly Address[] | null>;
}

/** One launch feed of the deployment record: the source it relays, its feed and its stem. */
export interface LaunchFeed {
  readonly source: Hex;
  readonly feed: Address;
  readonly symbol: string;
}

/** Open states count against LISTINGS_MAX_OPEN; the rest are ended. */
export type ListingState = "awaiting-signature" | "scheduled" | "executed" | "listed" | "expired" | "cancelled" | "closed";
const OPEN: readonly ListingState[] = ["awaiting-signature", "scheduled", "executed"];
export const isOpen = (l: Pick<ListingRecord, "state">) => OPEN.includes(l.state);

/** One automatic listing, from its batch to its market. */
export interface ListingRecord {
  readonly feedId: Hex;
  /** The stock token's RelayedFeed. */
  readonly proxy: Address;
  /** The token's mint (its entry in config's stock list). */
  readonly mint: string;
  readonly symbol: string;
  readonly stem: string;
  readonly description: string;
  /** IRegistry.FeedClass. */
  readonly feedClass: number;
  /** The setFeed operation. */
  readonly ops: readonly Op[];
  readonly batch: string;
  readonly batchSha256: string;
  readonly createdAt: number;
  state: ListingState;
  market?: Address;
  remindedAt?: number;
  /** When it left the open states. */
  endedAt?: number;
  /** When it was last checked, and what failed then (empty or absent: it passed). */
  checkedAt?: number;
  failing?: string[];
}

/** A poll in progress: the candidates it found and each one's result as it landed (a poll cut short resumes). */
interface Poll {
  readonly startedAt: number;
  readonly qualifying: number;
  readonly of: number;
  /** relist: the Registry has the feed, switched off (a delisted token that qualifies again). */
  readonly candidates: readonly { readonly mint: string; readonly feed: Address; readonly feedId: Hex; readonly relist?: boolean }[];
  /** By mint: done (checked: `why` empty when it passed), or not ready yet (`why` says what it waits for). */
  results: Record<string, { done: boolean; why: string[]; at: number }>;
}

export interface ListingsState {
  listings: ListingRecord[];
  lastPollAt?: number;
  /** Mint → the reason last told to ops, so a held token is told once per reason (again weekly). */
  held: Record<string, { why: string; at: number }>;
  poll?: Poll;
}

export const KV_STATE = "listings.state";
export const KV_DRY_STATE = "listings.dry-run.state";
/** The stock watch's counts (positive: failed checks in a row; negative: passes), pauses and delisting batches, by mint. */
export const KV_WATCH = "listings.watch";
/** A dry run's stock watch (DRY_RUN: the sentinel only logs): its own counts, pauses and batches, never the live watch's. */
export const KV_DRY_WATCH = "listings.dry-run.watch";
const WEEK_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const ALERT_EVERY_MS = 6 * 60 * 60_000;
/** How long one listings-watch run works on candidates before it saves its place (its timeout is 300 s). */
const WATCH_BUDGET_MS = 240_000;

/** An ops alert at most every 6 h per key, across restarts (kv), for conditions that persist round after round. */
function throttled(ctx: ChoreContext, key: string, a: AlertText, level: "warn" | "error" = "warn"): void {
  const k = `alert.listings.${key}.at`;
  if (ctx.now() - Number(ctx.kv.get(k) ?? 0) < ALERT_EVERY_MS) return;
  ctx.kv.set(k, String(ctx.now()));
  ctx.alerts[level](a);
}

/**
 * Whether a listings run is a dry run: LISTINGS_DRY_RUN, or the keeper's own DRY_RUN, under which every send comes back
 * "dry-run" (cli.ts keeper-once forces it, on the running box's own kv). A dry run reads and writes its own state
 * (KV_DRY_STATE) and batch directory, so a token it could not prepare (it sends nothing) is never held in the live
 * listings, and their daily poll never closes on its word.
 */
export const listingsDry = (ctx: Pick<ChoreContext, "dryRun">, p: Pick<ListingsPolicy, "dryRun">): boolean => p.dryRun || ctx.dryRun;

export function loadState(ctx: Pick<ChoreContext, "kv">, dry: boolean): ListingsState {
  const s = ctx.kv.getJson<ListingsState>(dry ? KV_DRY_STATE : KV_STATE);
  return { listings: s?.listings ?? [], held: s?.held ?? {}, ...(s?.lastPollAt !== undefined ? { lastPollAt: s.lastPollAt } : {}), ...(s?.poll ? { poll: s.poll } : {}) };
}

/**
 * Saves the whole listings state, unless the run's time is up: a run that outlived its timeout keeps going until it
 * notices, and a late save would overwrite what the next listings-lane run wrote.
 */
function saveState(ctx: Pick<ChoreContext, "kv"> & Partial<Pick<ChoreContext, "signal">>, dry: boolean, s: ListingsState) {
  if (ctx.signal?.aborted) return;
  ctx.kv.setJson(dry ? KV_DRY_STATE : KV_STATE, s);
}

/**
 * The lane listings-watch and listings-execute share. Each loads the whole listings state and saves it whole, so
 * they must never run at once: one lane runs them one after the other. Its own gas cap (app.ts).
 */
export const LISTINGS_LANE = "listings";

/** A side-token salt bound to the keeper: its first 20 bytes are the lister (LibClone.checkStartsWith). */
export function listerSalt(keeper: Address, feedId: Hex, side: "up" | "down", nonce: bigint): Hex {
  const tail = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "string" }, { type: "uint256" }], [feedId, side, nonce])).slice(2, 26);
  return `0x${keeper.slice(2).toLowerCase()}${tail}` as Hex;
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const LISTING_BATCH_MAX_AGE_DAYS = LISTING_BATCH_MAX_AGE_MS / DAY_MS;

/** The plain-language ops alert for a new batch: what it lists, its file and hash, and the one signing path. */
export function batchAlert(o: { dry: boolean; listings: readonly ListingRecord[]; ops: readonly Op[]; file: string; sha256: string; delay: bigint; chainId: number; pullTarget?: PullTarget }): AlertText {
  const again = (l: ListingRecord) => (l.ops.some((x) => x.label.endsWith("listable again")) ? ", delisted before: listable again" : "");
  const names = o.listings.map((l) => `${l.symbol} (stock token ${l.mint}, relayed feed ${l.proxy}, stem ${l.stem}${again(l)})`).join("; ");
  const hours = Number(o.delay) / 3600;
  const base = o.file.split("/").pop()!;
  const n = o.listings.length;
  return {
    headline: o.dry ? `a dry-run listing batch for ${n} stock token(s) was written: nothing to sign` : `${n} new stock token(s) can be listed: a batch is ready to sign`,
    what: `Automatic listing: ${n} stock token(s) passed the listing floor (Jupiter's price at most ${FLOOR.maxAgeSlots} slots old, at least $${FLOOR.minLiquidityUsd.toLocaleString("en-US")} of liquidity) and every check of their relayed feeds: ${names}. The batch schedules ${o.ops.length} timelock operation(s) (${o.ops.map((x) => x.kind).join(", ")}) with the ${hours} h delay, in one Safe transaction.`,
    users: `Nothing changes until the batch is signed and its ${hours} h delay passes; then the keeper lists one market per token.`,
    todo: o.dry
      ? "A dry run (LISTINGS_DRY_RUN, or the keeper's DRY_RUN): this shows what a live box would ask for. Do not sign it."
      : `To list, on the Mac: infra/box/deploy.sh listings pull ${o.pullTarget ?? pullTargetByChain(o.chainId, false)} ${base} ${o.sha256}, then cd contracts && bun ../scripts/staging/safe.ts batch --chain ${o.chainId} --file ../${base} (one Ledger signature; read its lines before signing). Sign within ${Math.round(LISTING_BATCH_MAX_AGE_DAYS)} days. Until it runs, the keeper checks each listing again every few minutes and alerts at once if one fails.`,
    links: [`File: ${o.file} (sha256 ${o.sha256})`],
  };
}

/**
 * Runs `fn` over `items`, `limit` at a time; results in order. Once one call throws, no new item starts, and
 * `stopped()` (passed to each call) turns true, so a call still in flight writes nothing after the run has failed.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, stopped: () => boolean) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const stopped = () => failed;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, stopped);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

/** How long an expired or cancelled listing is still watched for its setFeed showing up on the timelock after all. */
const READOPT_MS = 30 * 24 * 60 * 60_000;
const readoptable = (l: Pick<ListingRecord, "state" | "endedAt" | "createdAt">, now: number) =>
  (l.state === "expired" || l.state === "cancelled") && now - (l.endedAt ?? l.createdAt) < READOPT_MS;

/** The listing's setFeed operation: the listing's outcome follows it alone. */
export const primaryOp = (l: Pick<ListingRecord, "ops">): Op => l.ops.find((x) => x.kind === "setFeed")!;

/** What a listing round came to: posted (or, in a dry run, planned), or why not. */
type RoundOutcome = { ok: true; planned: boolean } | { ok: false; why: string };

/**
 * A listing round for `feed` (`entry` names what it relays): asked of the price signer (it signs one only while the feed
 * holds no round fresh enough to list on) and posted by the keeper at once. The signer's `wait` instead (the feed's
 * round is fresh enough after all, or a copied price holds: its Chainlink feed's live round carries the feed's last
 * answer, and a held price is never copied) means the feed's round lists as it is. A round in its window's last
 * LAST_CHANCE_S (by the chain's clock when it is sent) is a last chance: it must land, and it tips. In a dry run
 * (LISTINGS_DRY_RUN, or the keeper's own DRY_RUN: listingsDry) the signer is asked without signing and nothing is sent.
 */
async function listingRound(ctx: ChoreContext, o: Pick<ListingChoreOptions, "signer" | "keeper" | "lastChanceTipWei" | "policy">, chain: ListingChain, entry: RelayedEntry, feed: Address): Promise<RoundOutcome> {
  if (!o.signer) return { ok: false, why: "no price signer on this box for its listing round" };
  if (!o.keeper) return { ok: false, why: "no keeper address to post its listing round" };
  const ask = { feed, poster: o.keeper, listing: true, dryRun: listingsDry(ctx, o.policy) };
  let r: Awaited<ReturnType<SignerApi["stock"]>>;
  try {
    r = await (entry.kind === "stock" ? o.signer.stock({ kind: "stock", ...ask }, ctx.signal) : o.signer.feed({ kind: "feed", ...ask }, ctx.signal));
  } catch (err) {
    return { ok: false, why: `the price signer did not answer: ${errorMessage(err)}` };
  }
  if (!r.round) {
    // `wait` on a listing (signer/protocol.ts): the feed's round lists as it is, fresh enough or a copied price that holds
    const asIs = r.refused.find((x) => x.cause === "wait");
    if (asIs) {
      ctx.log.info(`listings: ${entry.symbol} lists on its feed's round as it is: ${printable(asIs.why, 300)}`);
      return { ok: true, planned: false };
    }
    return { ok: false, why: `the price signer gave no listing round: ${r.refused[0]?.why ?? "no reason given"}` };
  }
  if (listingsDry(ctx, o.policy)) {
    ctx.log.info(`DRY listings: post the listing round of ${entry.symbol} observed at ${r.round.observedAt}`);
    return { ok: true, planned: true };
  }
  const sigs = (r.signature ?? `0x${"00".repeat(65)}`) as Hex;
  const data = encodeFunctionData({ abi: relayedFeedAbi, functionName: "post", args: [BigInt(r.round.answer), r.round.observedAt, BigInt(r.round.ref), r.round.flags, sigs] });
  // the chain's clock now, not the run's start: a run works through many listings, one send after another
  const nowS = (await chain.head()).time;
  const lastChance = BigInt(nowS) + LAST_CHANCE_S >= BigInt(r.round.observedAt) + POST_WINDOW;
  const sent = await ctx.send({
    label: `post the listing round of ${entry.symbol} observed at ${r.round.observedAt}`,
    to: feed,
    data,
    gas: POST_GAS_LIMIT,
    ...(lastChance ? { mustLand: true, lift: true, ...(o.lastChanceTipWei !== undefined ? { tipWei: o.lastChanceTipWei } : {}) } : {}),
  });
  if (sent.status === "sent") return { ok: true, planned: false };
  if (sent.status === "dry-run") return { ok: true, planned: true };
  return { ok: false, why: `its listing round did not land (${sent.status}${"reason" in sent ? `: ${sent.reason}` : ""})` };
}

/** What listing one market came to: sent, counted against the round's limit (a send or a dry run's plan), or neither. */
type ListOutcome = { readonly listed: boolean; readonly counted: boolean };

/**
 * Whether a listable feed already has a market that takes mints. None when its Registry listing nonce is 0 (no market
 * was ever listed on it); else whether one of its markets, from the box's scan of the Registry's MarketRegistered events
 * (`feedMarkets`), is Active. A delisted token's markets retire for good (Sunset, then Frozen) once its feed is switched
 * off, so after its relisting the feed has a listing nonce above 0 and no market that takes mints, and gets a new one.
 * null while the scan has read fewer of the feed's markets than the nonce counts, or a status did not read: the caller
 * asks again on its next run. With no scan on the box, any market listed before counts.
 */
async function hasLiveMarket(ctx: ChoreContext, o: Pick<ListingChoreOptions, "feedMarkets">, chain: ListingChain, feed: Address, nonce: bigint): Promise<boolean | null> {
  if (nonce === 0n) return false;
  const markets = o.feedMarkets ? await o.feedMarkets(ctx, feed) : null;
  if (!markets) return true;
  if (BigInt(markets.length) < nonce) return null;
  const read = await chain.markets(markets);
  if (read.length < markets.length) return null;
  return read.some((m) => m.status === 0);
}

/**
 * One market on a listable feed with none that takes mints (`nonce` its Registry listing nonce, which the side tokens'
 * salts take, so a relisted feed's new market never reuses its first one's): a listing round first when the feed
 * holds none fresh enough to list on (a market starts from its feed's newest round, as the Solana line asked for one;
 * a copied price that holds lists on the feed's round as it is), then MarketFactory.createFeedMarket from the keeper
 * with the seed, simulated before it is sent. A failure is alerted, throttled, and tried again on the next run.
 */
async function listMarket(
  ctx: ChoreContext,
  o: Pick<ListingChoreOptions, "signer" | "keeper" | "lastChanceTipWei" | "policy" | "deployment">,
  chain: ListingChain,
  keeper: Address,
  m: { readonly feedId: Hex; readonly proxy: Address; readonly symbol: string; readonly entry: RelayedEntry | null; readonly nonce: bigint },
  nowS: number,
): Promise<ListOutcome> {
  const p = o.policy;
  const facts = await chain.feed(m.proxy);
  if (m.entry && (!facts.latest || BigInt(facts.latest.observedAt) + LISTING_FRESH_S <= BigInt(nowS))) {
    const r = await listingRound(ctx, o, chain, m.entry, m.proxy);
    if (!r.ok) {
      throttled(ctx, `round.${m.feedId}`, {
        headline: `the ${m.symbol} market waits for a listing round`,
        what: `Its feed holds no round fresh enough to list on, and none was posted: ${printable(r.why, 300)}. The keeper tries again every round.`,
        users: `The ${m.symbol} market waits.`,
        todo: "No action needed unless it lasts; then check the price signer's log.",
      });
      return { listed: false, counted: false };
    }
    if (r.planned) {
      ctx.log.info(`DRY listings: a listing round, then createFeedMarket ${m.symbol}`);
      return { listed: false, counted: true };
    }
  }
  const seedWei = await chain.seedWei();
  const t = build.createFeedMarket(txContext(o.deployment), { feedId: m.feedId, lister: keeper, seedWei, upSalt: listerSalt(keeper, m.feedId, "up", m.nonce), downSalt: listerSalt(keeper, m.feedId, "down", m.nonce) });
  const sim = await chain.simulate(keeper, t.to, t.data, t.value);
  if (!sim.ok) {
    throttled(ctx, `list.${m.feedId}`, {
      headline: `the ${m.symbol} market cannot be listed yet`,
      what: `Listing it would revert: ${plainError(sim.error)}. The keeper tries again every round.`,
      users: `The ${m.symbol} market waits.`,
      todo: "No action needed unless it lasts; then read the detail line.",
      detail: String(sim.error),
    });
    return { listed: false, counted: false };
  }
  if (listingsDry(ctx, p)) {
    ctx.log.info(`DRY listings: createFeedMarket ${m.symbol}`);
    return { listed: false, counted: true };
  }
  const gas = await chain.estimateGas(keeper, t.to, t.data, t.value);
  const sent = await ctx.send({ label: `createFeedMarket ${m.symbol}`, to: t.to, data: t.data, value: t.value, gas: (gas * 125n) / 100n });
  return { listed: sent.status === "sent", counted: sent.status === "sent" || sent.status === "dry-run" };
}

/** The listing chores: listings-watch, listings-execute and listings-launch. */
export function listingChores(o: ListingChoreOptions): Chore[] {
  const d = o.deployment;
  const p = o.policy;
  const registry = getAddress(d.core.registry);
  const timelock = getAddress(d.core.timelock);
  const tokens = o.tokens ?? (() => SOL_STOCK_TOKENS);

  /**
   * Every check of one listing: feed identity (the signer set's own feed for the entry, its class and stem) and the
   * setFeed simulated from the timelock, the very call the timelock will make. Empty when it may be signed or run. A
   * read that does not answer (the feed, or the simulation) throws, never reads as a failed check: the caller asks again.
   */
  async function check(chain: ListingChain, entry: RelayedEntry, feed: Address, feedId: Hex, facts: FeedFacts): Promise<string[]> {
    const { problems } = listableSetFeedProblems(feed, FEED_CLASS[entry.feedClass], entry.stem, facts, { signerSet: o.signerSet });
    if (problems.length) return problems;
    if (!facts.latest) return ["its feed holds no round yet (setFeed needs a positive latest answer)"];
    const op = setFeedOp(registry, { feedId, stem: entry.stem, symbol: entry.symbol, proxy: feed }, FEED_CLASS[entry.feedClass]);
    const sim = await chain.simulate(timelock, registry, op.data);
    return sim.ok ? [] : [`Registry.setFeed reverts from the timelock (${printable(sim.error, 200)})`];
  }

  /**
   * One candidate of a poll: its feed deployed (SignerSet.deployFeed) and given a first round when it has none, then
   * checked. Not done while a step is missing (each tried again on the poll's next run).
   */
  async function prepare(ctx: ChoreContext, chain: ListingChain, c: Poll["candidates"][number]): Promise<{ done: boolean; why: string[] }> {
    const entry = entryOfAccount(c.mint);
    if (!entry || entry.kind !== "stock") return { done: true, why: [`${c.mint} is not a token of the stock list`] };
    let facts = await chain.feed(c.feed);
    if (!facts.code) {
      if (!o.keeper) return { done: false, why: ["its relayed feed is not deployed yet (this box has no keeper address to deploy it)"] };
      // a dry run (LISTINGS_DRY_RUN, or the keeper's DRY_RUN) sends nothing, so the token cannot be checked this poll:
      // held, saying what a live box would do
      const dry = { done: true, why: ["not ready in a dry run: a live box would deploy its relayed feed and post a first round on it"] };
      if (listingsDry(ctx, p)) {
        ctx.log.info(`DRY listings: deploy the relayed feed of ${entry.symbol}`);
        return dry;
      }
      const sent = await ctx.send({ label: `deploy the relayed feed of ${entry.symbol}`, to: getAddress(o.signerSet), data: deployFeedCall(entry), gas: DEPLOY_FEED_GAS });
      if (sent.status === "dry-run") return dry;
      if (sent.status !== "sent") return { done: false, why: [`deploying its relayed feed did not land (${sent.status})`] };
      facts = await chain.feed(c.feed);
    }
    if (!facts.latest) {
      const r = await listingRound(ctx, o, chain, entry, c.feed);
      if (!r.ok) return { done: false, why: [r.why] };
      if (r.planned) return { done: true, why: ["not ready in a dry run: a live box would post its first round"] };
      facts = await chain.feed(c.feed);
    }
    return { done: true, why: await check(chain, entry, c.feed, c.feedId, facts) };
  }

  /**
   * Moves each listing on from its setFeed operation's state on the timelock: an unsigned batch past
   * LISTINGS_EXPIRE_DAYS expires; a scheduled setFeed gone back to unset was cancelled; a done setFeed whose feed is no
   * longer listable is closed. Each ends the listing and frees its slot. An expired or cancelled listing whose setFeed
   * shows up on the timelock after all (the Safe signed it late, or scheduled it again) is tracked again.
   */
  async function refresh(ctx: ChoreContext, chain: ListingChain, state: ListingsState): Promise<Map<Hex, bigint>> {
    const watched = state.listings.filter((l) => isOpen(l) || readoptable(l, ctx.now()));
    const ts = watched.length ? await chain.opTimestamps(watched.flatMap((l) => l.ops.map((x) => x.id))) : new Map<Hex, bigint>();
    const done = watched.filter((l) => (ts.get(primaryOp(l).id) ?? 0n) === 1n);
    const listable = done.length ? await chain.registryFeeds(done.map((l) => l.feedId)) : new Map();
    for (const l of watched) {
      const t = ts.get(primaryOp(l).id) ?? 0n;
      const end = (s: ListingState, text: string) => {
        l.state = s;
        l.endedAt = ctx.now();
        ctx.alerts.info({ headline: `the ${l.symbol} listing ended: it ${text.split(";")[0]}`, what: `The ${l.symbol} listing ${text}.`, users: `No ${l.symbol} market is listed from it.`, todo: "No action needed." });
      };
      if (l.state === "expired" || l.state === "cancelled") {
        if (t === 0n) continue;
        const was = l.state;
        l.state = t === 1n ? "executed" : "scheduled";
        delete l.endedAt;
        ctx.alerts.warn({
          headline: `the ${l.symbol} listing is back on the timelock`,
          what: `Its setFeed is on the timelock again after the listing ${was === "expired" ? "expired unsigned" : "was cancelled"} (the Safe signed it late, or scheduled it again). It is tracked again: checked every few minutes and run when ready if it passes.`,
          users: `If it passes, the keeper lists a ${l.symbol} market once it runs.`,
          todo: "No action needed if you meant to schedule it; otherwise cancel it from the Safe.",
          links: [`operation ${primaryOp(l).id}`],
        });
        continue;
      }
      if (l.state === "awaiting-signature") {
        if (t === 0n && ctx.now() - l.createdAt >= p.expireMs) end("expired", `expired unsigned after ${Math.round(p.expireMs / DAY_MS)} days (${l.batch}); it may be proposed again after the cool-off`);
        else if (t !== 0n) l.state = t === 1n ? "executed" : "scheduled";
      } else if (l.state === "scheduled") {
        if (t === 0n) end("cancelled", "was cancelled on the timelock; it may be proposed again after the cool-off");
        else if (t === 1n) l.state = "executed";
      }
      if (l.state === "executed" && t === 1n && !listable.get(l.feedId)?.listable) {
        end("closed", "is no longer listable on the Registry (switched off); it will not be proposed again");
      }
    }
    return ts;
  }

  /** Writes one batch for the candidates that passed, records each listing and tells ops. */
  async function writeBatch(ctx: ChoreContext, chain: ListingChain, take: readonly { entry: RelayedEntry; feed: Address; feedId: Hex; relist?: boolean }[], state: ListingsState): Promise<{ file: string; ops: number }> {
    // a new feed's listing under its FEED_SALT; a delisted feed's relisting under its content salt, at the first bump the
    // timelock has not done
    const perListing: { c: (typeof take)[number]; ops: Op[] }[] = [];
    for (const c of take) {
      const ref = { feedId: c.feedId, stem: c.entry.stem, symbol: c.entry.symbol, proxy: c.feed };
      const cls = FEED_CLASS[c.entry.feedClass];
      perListing.push({ c, ops: [c.relist ? await firstOpenBump((bump) => relistOp(registry, ref, cls, bump), (ids) => chain.opTimestamps(ids)) : setFeedOp(registry, ref, cls)] });
    }
    // an operation the timelock already knows (pending, ready or done) is never scheduled again
    const all = perListing.flatMap((x) => x.ops);
    const ts = await chain.opTimestamps(all.map((x) => x.id));
    const toSchedule = all.filter((x) => (ts.get(x.id) ?? 0n) === 0n);
    const delay = await chain.minDelay();
    const stamp = new Date(ctx.now()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const dry = listingsDry(ctx, p);
    const dir = join(o.dataDir, "listings", ...(dry ? ["dry-run"] : []));
    const file = join(dir, `${stamp}-${take.map((x) => x.entry.symbol.replace(/[^A-Za-z0-9]/g, "")).join("-").slice(0, 60)}.safe.json`);
    const json = safeBatchJson(toSchedule, {
      chainId: o.chainId,
      timelock,
      delay,
      createdAt: ctx.now(),
      name: `Sagitta: list ${take.map((x) => x.entry.symbol).join(", ")}`,
      description: `Schedules ${toSchedule.length} timelock operation(s) (setFeed of new stock tokens' relayed feeds${take.some((x) => x.relist) ? ", or listable again of delisted ones" : ""}) with the ${delay} s delay. Sign only with scripts/staging/safe.ts batch, within 7 days.`,
    });
    const sha256 = sha256Hex(json);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, json, { mode: 0o640 });
    const records: ListingRecord[] = perListing.map(({ c, ops }) => ({
      feedId: c.feedId,
      proxy: c.feed,
      mint: c.entry.account,
      symbol: c.entry.symbol,
      stem: c.entry.stem,
      description: c.entry.description,
      feedClass: FEED_CLASS[c.entry.feedClass],
      ops,
      batch: file,
      batchSha256: sha256,
      createdAt: ctx.now(),
      state: "awaiting-signature",
      checkedAt: ctx.now(),
    }));
    state.listings.push(...records);
    if (toSchedule.length > 0) ctx.alerts.warn(batchAlert({ dry, listings: records, ops: toSchedule, file, sha256, delay, chainId: o.chainId, ...(o.pullTarget ? { pullTarget: o.pullTarget } : {}) }));
    else {
      ctx.alerts.info({
        headline: `the listings for ${take.map((x) => x.entry.symbol).join(", ")} are already on the timelock`,
        what: "Every operation they need is already scheduled.",
        users: "The keeper checks them and runs them when ready, then lists the markets.",
        todo: "No action needed.",
      });
    }
    return { file, ops: toSchedule.length };
  }

  const watch: Chore = {
    name: "listings-watch",
    lane: LISTINGS_LANE,
    sends: true,
    everyMs: 10 * 60_000,
    timeoutMs: 300_000,
    async run(ctx) {
      const dry = listingsDry(ctx, p);
      const state = loadState(ctx, dry);
      const chain = o.chain(ctx);
      if (!state.poll) {
        if (state.lastPollAt !== undefined && ctx.now() - state.lastPollAt < p.pollMs) return { note: "the stock list was checked recently" };
        // the floor, for every token of the stock list
        const all = tokens();
        let floor: Map<string, FloorCheck>;
        try {
          floor = await o.floor(all.map((t) => t.mint), ctx.signal);
        } catch (err) {
          throttled(ctx, "floor", {
            headline: "the stock tokens' prices could not be checked",
            what: "The daily check for stock tokens that qualify to list could not read Jupiter's prices or Solana's tip. It tries again every 10 minutes.",
            users: "New stock tokens wait to be listed; nothing else is affected.",
            todo: "No action needed unless it lasts a day.",
            detail: errorMessage(err),
          });
          throw err;
        }
        const qualifying = all.filter((t) => passes(floor.get(t.mint)));
        // each qualifying token's feed (the SignerSet's predicted address) and its Registry entry
        const entries = qualifying.map(stockEntry);
        const feeds = await chain.predict(entries);
        const ids = feeds.map((f) => feedIdOfProxy(f) as Hex);
        const onRegistry = await chain.registryFeeds(ids);
        // taken: an open listing, or an ended one still in its cool-off. A listed (or closed) record does not hold its
        // token once the feed is switched off: a delisted token that qualifies again is proposed again, as the Solana
        // line proposes any delisted token, whoever listed it (the box, or the launch bootstrap)
        const cooling = (l: ListingRecord) => (l.state === "expired" || l.state === "cancelled") && ctx.now() - (l.endedAt ?? l.createdAt) < p.coolOffMs;
        const taken = (feed: Address) => state.listings.some((l) => l.proxy.toLowerCase() === feed.toLowerCase() && (isOpen(l) || cooling(l)));
        const ZERO = "0x0000000000000000000000000000000000000000";
        const candidates = entries
          .map((e, i) => ({ mint: e.account, feed: feeds[i]!, feedId: ids[i]!, relist: !!onRegistry.get(ids[i]!) && onRegistry.get(ids[i]!)!.proxy.toLowerCase() !== ZERO }))
          .filter((c) => !onRegistry.get(c.feedId)?.listable && !taken(c.feed));
        // a token proposed again replaces its ended record (a relisted token's listed or closed one too)
        state.listings = state.listings.filter((l) => !candidates.some((c) => c.feedId === l.feedId) || isOpen(l));
        state.poll = { startedAt: ctx.now(), qualifying: qualifying.length, of: all.length, candidates, results: {} };
        saveState(ctx, dry, state);
      }
      const poll = state.poll!;
      // each candidate prepared and checked, one at a time (a feed's deployment and its round are sends), its result
      // saved as it lands, within the run's budget; one not ready yet is tried again on the next run
      const deadline = ctx.now() + WATCH_BUDGET_MS;
      for (const c of poll.candidates) {
        if (poll.results[c.mint]?.done) continue;
        if (ctx.now() >= deadline || ctx.signal.aborted) break;
        let r: { done: boolean; why: string[] };
        try {
          r = await prepare(ctx, chain, c);
        } catch (err) {
          // a read that did not answer (its feed, or the setFeed's simulation): not ready, tried again on the next run
          r = { done: false, why: [`a read did not answer: ${errorMessage(err)}`] };
        }
        poll.results[c.mint] = { ...r, at: ctx.now() };
        saveState(ctx, dry, state);
      }
      const waiting = poll.candidates.filter((c) => !poll.results[c.mint]?.done);
      if (waiting.length && ctx.now() - poll.startedAt < p.pollMaxMs && !ctx.signal.aborted) {
        return { note: `stock list: ${poll.qualifying} of ${poll.of} qualify, ${poll.candidates.length} new; ${poll.candidates.length - waiting.length} checked, ${waiting.length} not ready yet`, nextInMs: 30_000 };
      }
      // the poll closes: the ones that passed go into a batch, the rest are held and told
      const passed: { entry: RelayedEntry; feed: Address; feedId: Hex; relist?: boolean }[] = [];
      const failed: { mint: string; symbol: string; why: string }[] = [];
      for (const c of poll.candidates) {
        const r = poll.results[c.mint];
        const entry = entryOfAccount(c.mint);
        const symbol = entry?.symbol ?? c.mint;
        if (!r) failed.push({ mint: c.mint, symbol, why: "not checked before the poll closed" });
        else if (!r.done) failed.push({ mint: c.mint, symbol, why: `not ready: ${r.why.join("; ")}` });
        else if (r.why.length) failed.push({ mint: c.mint, symbol, why: r.why[0]!.startsWith("not ready") ? r.why.join("; ") : `fails a check: ${r.why.join("; ")}` });
        else if (entry) passed.push({ entry, feed: c.feed, feedId: c.feedId, ...(c.relist ? { relist: true } : {}) });
      }
      for (const h of failed) {
        const last = state.held[h.mint];
        if (last && last.why === h.why && ctx.now() - last.at < WEEK_MS) continue;
        state.held[h.mint] = { why: h.why, at: ctx.now() };
        ctx.alerts.warn({
          headline: `a qualifying stock token is not listed automatically: ${printable(h.symbol, 24)}`,
          what: `Stock token ${h.mint} was held back: ${printable(h.why, 600)}.`,
          users: "Nothing was scheduled; no market is listed on it yet.",
          todo: "No action needed if it says it is not ready: the next daily check tries it again. Otherwise decide by hand whether to list it.",
        });
      }
      const open = state.listings.filter(isOpen).length;
      const room = Math.max(0, p.maxOpen - open);
      if (passed.length > room) {
        ctx.alerts.warn({
          headline: `${passed.length} stock token(s) passed, but only ${room} can be proposed now`,
          what: `${open} listing(s) are still open, and at most ${p.maxOpen} may be (LISTINGS_MAX_OPEN).`,
          users: "The rest wait for the next daily check.",
          todo: "Sign or let the open batches expire; raise LISTINGS_MAX_OPEN only if you want more in flight.",
        });
      }
      const batch = passed.slice(0, Math.min(room, p.maxPerBatch));
      let note = `stock list: ${poll.qualifying} of ${poll.of} qualify, ${poll.candidates.length} new, ${failed.length} held`;
      if (batch.length) {
        const written = await writeBatch(ctx, chain, batch, state);
        note += `; batch ${written.file} with ${written.ops} operation(s)`;
      }
      state.lastPollAt = ctx.now();
      delete state.poll;
      saveState(ctx, dry, state);
      void o.healthchecks?.ping("listings", "success", note);
      return { note };
    },
  };

  const execute: Chore = {
    name: "listings-execute",
    sends: true,
    // with listings-watch, never beside it; once a minute (the timelock's 72 h make seconds irrelevant)
    lane: LISTINGS_LANE,
    everyMs: 60_000,
    timeoutMs: 300_000,
    async run(ctx) {
      const dry = listingsDry(ctx, p);
      const state = loadState(ctx, dry);
      if (!state.listings.some((l) => isOpen(l) || readoptable(l, ctx.now()))) return { note: "no listing in progress" };
      // without a keeper address the listings are still followed and checked (and alerted on); nothing is sent
      const keeper = o.keeper;
      const chain = o.chain(ctx);
      const ts = await refresh(ctx, chain, state);
      const nowS = (await chain.head()).time;
      let executed = 0;
      let markets = 0;
      const at = (op: Op) => ts.get(op.id) ?? 0n;
      const scheduledOf = (l: ListingRecord) => l.ops.filter((op) => at(op) > 1n);
      const readyOf = (l: ListingRecord) => scheduledOf(l).filter((op) => at(op) <= BigInt(nowS));
      const openNow = state.listings.filter(isOpen);
      for (const l of openNow) {
        if (l.state === "awaiting-signature" && !dry && ctx.now() - (l.remindedAt ?? l.createdAt) >= DAY_MS) {
          // the Safe has not scheduled it yet: remind ops once a day
          l.remindedAt = ctx.now();
          ctx.alerts.info({
            headline: `the ${l.symbol} listing is waiting for the Safe's signature`,
            what: `Its batch ${l.batch} is not signed yet. It expires unsigned ${Math.round(p.expireMs / DAY_MS)} days after it was written.`,
            users: `No ${l.symbol} market is listed until it is signed and its delay passes.`,
            todo: `Sign it if you want the listing (sha256 ${l.batchSha256}), or let it expire.`,
          });
        }
      }
      // checked again from the batch's writing to the execution: every LISTINGS_RECHECK_MINUTES, and right before any
      // execution, all before anything is sent: the floor, then each listing's feed and its simulation. A check that
      // fails is told at once, with the time left; nothing of the listing is executed then
      const due = openNow.filter((l) => {
        const opened = l.state === "awaiting-signature" || scheduledOf(l).length > 0 || !!l.failing?.length;
        return opened && (readyOf(l).length > 0 || ctx.now() - (l.checkedAt ?? 0) >= p.recheckMs);
      });
      // a token whose stock's market rests (floorRests: an Ondo token over a weekend or a holiday, by the SDK's
      // calendar, or just after its session opens) has a price that stands still: its floor is not checked then, and
      // nothing of its listing is executed or listed until a check after the session opens passes
      const wallS = Math.floor(ctx.now() / 1000);
      const resting = new Set(openNow.filter((l) => floorRests(issuerOfMint(tokens(), l.mint), wallS)).map((l) => l.feedId));
      const floorDue = due.filter((l) => !resting.has(l.feedId));
      const floor = floorDue.length ? await o.floor(floorDue.map((l) => l.mint), ctx.signal) : new Map<string, FloorCheck>();
      await mapLimit(due, p.checkConcurrency, async (l, stopped) => {
        const entry = entryOfAccount(l.mint);
        const why: string[] = [];
        if (!resting.has(l.feedId) && !passes(floor.get(l.mint))) why.push(`it no longer passes the listing floor (${floorWords(floor.get(l.mint))})`);
        if (!entry) why.push(`${l.mint} is no longer a token of the stock list`);
        else why.push(...(await check(chain, entry, l.proxy, l.feedId, await chain.feed(l.proxy))));
        if (stopped()) return;
        l.checkedAt = ctx.now();
        if (why.length) {
          l.failing = why;
          const words = printable(why.join("; "), 600);
          if (l.state === "awaiting-signature") {
            throttled(
              ctx,
              `unsigned.${l.feedId}`,
              {
                headline: `do NOT sign ${l.batch}: ${l.symbol} no longer passes its checks`,
                what: `${l.symbol} failed a check since the batch was written: ${words}.`,
                users: "Nothing changes for users while it stays unsigned.",
                todo: `Do not sign it (sha256 ${l.batchSha256}). It expires unsigned; nothing else to do.`,
              },
              "error",
            );
          }
          for (const op of scheduledOf(l)) {
            const left = Number(at(op)) - nowS;
            const when = left <= 0 ? "it is ready now, and anyone may execute it" : `anyone may execute it in ${(left / 3600).toFixed(1)} h`;
            throttled(
              ctx,
              `recheck.${op.id}`,
              {
                headline: `CANCEL operation ${short(op.id)}: the ${l.symbol} listing no longer passes its checks`,
                what: `${op.label} failed a check: ${words}; ${when}.`,
                users: `If it runs, a ${l.symbol} market could be listed on a feed that no longer passes; the keeper itself never runs it.`,
                todo: `Cancel it from the Mac before it is ready: cd contracts && bun ../scripts/staging/safe.ts cancel --chain ${o.chainId} --id ${op.id} (one Ledger signature).`,
              },
              "error",
            );
          }
        } else delete l.failing;
        saveState(ctx, dry, state);
      });
      // the sends, one listing at a time, only for listings that passed (a ready one was checked in this run), its floor
      // included: a resting token's listing waits for its session
      for (const l of openNow) {
        if (l.failing?.length || !keeper || resting.has(l.feedId)) continue;
        for (const op of readyOf(l)) {
          const data = executeCall(op);
          const sim = await chain.simulate(keeper, timelock, data);
          if (!sim.ok) {
            throttled(
              ctx,
              `revert.${op.id}`,
              {
                headline: `CANCEL operation ${short(op.id)}: running it would fail`,
                what: `${op.label} would revert if run: ${plainError(sim.error)}.`,
                users: `No ${l.symbol} market is listed from it.`,
                todo: `Cancel it from the Mac: cd contracts && bun ../scripts/staging/safe.ts cancel --chain ${o.chainId} --id ${op.id}`,
                detail: printable(sim.error, 200),
              },
              "error",
            );
            continue;
          }
          if (dry) {
            ctx.log.info(`DRY listings: execute ${op.label}`);
            continue;
          }
          const gas = await chain.estimateGas(keeper, timelock, data);
          const sent = await ctx.send({ label: `execute ${op.label}`, to: timelock, data, gas: (gas * 125n) / 100n });
          if (sent.status === "sent" || sent.status === "dry-run") executed++;
        }
        // the feed is listable once its setFeed is done: list one market on it, unless one that takes mints is already
        // there (a relisted token's markets all retired with its delisting, so it gets a new one)
        const setFeed = primaryOp(l);
        const after = (await chain.opTimestamps([setFeed.id])).get(setFeed.id);
        if (after !== 1n) continue;
        if (l.state === "scheduled" || l.state === "awaiting-signature") l.state = "executed";
        const feed = (await chain.registryFeeds([l.feedId])).get(l.feedId);
        if (!feed?.listable) continue;
        const nonce = await chain.listingNonce(l.feedId);
        const live = await hasLiveMarket(ctx, o, chain, l.proxy, nonce);
        if (live === null) {
          ctx.log.info(`listings: ${l.symbol}'s feed has had ${nonce} market(s), and the box's scan of the Registry has not read them all yet: asked again next run`);
          continue;
        }
        if (live) {
          l.state = "listed";
          ctx.alerts.info({ headline: `${l.symbol} already has a market: nothing to list`, users: "Nothing changes for users.", todo: "No action needed." });
          continue;
        }
        if (markets >= p.maxMarketsPerRound) continue;
        const out = await listMarket(ctx, o, chain, keeper, { feedId: l.feedId, proxy: l.proxy, symbol: l.symbol, entry: entryOfAccount(l.mint), nonce }, nowS);
        if (out.counted) markets++;
        if (out.listed) {
          l.state = "listed";
          ctx.alerts.info({ headline: `listed a new market: ${l.symbol}`, what: `The keeper listed the ${l.symbol} market (stock token ${l.mint}).`, users: "It is on the board and takes tickets.", todo: "No action needed." });
        }
      }
      saveState(ctx, dry, state);
      const left = state.listings.filter(isOpen).length;
      const waiting = resting.size ? `, ${resting.size} waiting for their stock's session` : "";
      return { note: `${executed} operation(s) executed, ${markets} market(s) listed, ${left} listing(s) open${waiting}${keeper ? "" : " (no keeper address: checked, nothing sent)"}` };
    },
  };

  /**
   * The launch batch's markets (the Solana line's feed-list and stock-list): every launch feed of the record the Registry
   * has listable with no market that takes mints (never listed, or relisted after a delisting retired its markets) gets
   * one from the keeper, at most LISTINGS_MAX_MARKETS_PER_ROUND a run. A copied
   * Chainlink feed lists as it is; a stock token lists only while it passes the listing floor, and waits otherwise (a
   * user lister may list it first). A feed one of this lane's own listings is taking to its market is left to it.
   */
  const launch: Chore = {
    name: "listings-launch",
    sends: true,
    lane: LISTINGS_LANE,
    everyMs: 10 * 60_000,
    timeoutMs: 300_000,
    async run(ctx) {
      const feeds = o.launchFeeds?.() ?? [];
      if (!feeds.length) return { note: "the record names no launch feed" };
      const keeper = o.keeper;
      if (!keeper) return { note: "no keeper address on this box: the launch markets wait" };
      const chain = o.chain(ctx);
      const dry = listingsDry(ctx, p);
      const state = loadState(ctx, dry);
      const own = new Set(state.listings.filter(isOpen).map((l) => l.feedId.toLowerCase()));
      const rows = feeds.map((f) => ({ ...f, feed: getAddress(f.feed), feedId: feedIdOfProxy(f.feed) as Hex, entry: entryOfSource(f.source) }));
      const onRegistry = await chain.registryFeeds(rows.map((r) => r.feedId));
      const listable = rows.filter((r) => {
        const on = onRegistry.get(r.feedId);
        return !!on?.listable && on.proxy.toLowerCase() === r.feed.toLowerCase() && !own.has(r.feedId.toLowerCase());
      });
      // a feed with no market that takes mints: never listed, or delisted and relisted (its markets retired)
      const bare: ((typeof listable)[number] & { nonce: bigint })[] = [];
      let unscanned = 0;
      for (const r of listable) {
        const nonce = await chain.listingNonce(r.feedId);
        const live = await hasLiveMarket(ctx, o, chain, r.feed, nonce);
        if (live === false) bare.push({ ...r, nonce });
        else if (live === null) unscanned++;
      }
      // never "every one with its market" (launch-batch.ts's done) while the scan has not read a feed's markets
      const scan = unscanned ? `; ${unscanned} wait for the box's scan of the Registry's markets` : "";
      if (!bare.length) return { note: unscanned ? `${listable.length} launch feed(s) listable${scan}` : `${listable.length} launch feed(s) listable, every one with its market` };
      // a stock token lists only while it passes the floor; a copied Chainlink feed has no floor, so a floor that does not
      // read (Jupiter refusing or down) holds back only the stock tokens, tried again next run
      const mints = bare.flatMap((r) => (r.entry?.kind === "stock" ? [r.entry.account] : []));
      let floor = new Map<string, FloorCheck>();
      let unread: string | null = null;
      if (mints.length) {
        try {
          floor = await o.floor(mints, ctx.signal);
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          unread = printable(errorMessage(err), 200);
          throttled(ctx, "launch.floor", {
            headline: "the launch batch's stock tokens wait: their prices could not be checked",
            what: `The listing floor of ${mints.length} launch stock token(s) did not read (${unread}). The copied feeds list as usual; the keeper tries the floor again every run.`,
            users: "Those stock tokens' markets wait; nothing else is affected.",
            todo: "No action needed unless it lasts an hour; then check Jupiter's status and the box's JUPITER_API_KEY.",
          });
        }
      }
      const due = bare.filter((r) => r.entry?.kind !== "stock" || passes(floor.get(r.entry.account)));
      const nowS = (await chain.head()).time;
      let markets = 0;
      for (const r of due) {
        if (markets >= p.maxMarketsPerRound) break;
        const name = r.entry ? (r.entry.kind === "stock" ? r.entry.symbol : r.entry.description) : r.symbol;
        // the side tokens' salts take the feed's listing nonce: a relisted feed's first market used the nonce-0 salts
        const out = await listMarket(ctx, o, chain, keeper, { feedId: r.feedId, proxy: r.feed, symbol: name, entry: r.entry, nonce: r.nonce }, nowS);
        if (out.counted) markets++;
        if (out.listed) {
          ctx.alerts.info({
            headline: `listed a launch market: ${name}`,
            what: `The keeper listed the ${name} market on its launch feed ${r.feed} (${r.entry?.kind === "stock" ? `stock token ${r.entry.account}` : "a Chainlink feed copied from Solana"}).`,
            users: "It is on the board and takes tickets.",
            todo: "No action needed.",
          });
        }
      }
      const waiting = bare.length - due.length;
      const more = due.length > markets ? `; ${due.length - markets} more on a later run` : "";
      const held = !waiting ? "" : unread ? `; ${waiting} stock token(s) wait: the listing floor did not read (${unread})` : `; ${waiting} stock token(s) below the listing floor wait`;
      return { note: `${markets} launch market(s) ${dry ? "planned" : "listed"} of ${due.length} to list${more}${held}${scan}` };
    },
  };

  return [watch, execute, launch];
}

// ───────────── the stock watch (the Solana line's stock-watch) ─────────────

export interface StockWatchOptions {
  readonly role: "primary" | "standby";
  readonly deployment: Pick<SagittaDeployment, "core">;
  readonly chainId: number;
  readonly dataDir: string;
  readonly chain: (ctx: ChoreContext) => ListingChain;
  /**
   * The markets the keeper looks after: every factory version's, from the Registry's MarketRegistered events (the relay's
   * list); the chain reads each one's feed and status.
   */
  readonly markets: (ctx: ChoreContext) => readonly Address[] | Promise<readonly Address[]>;
  readonly floor: (mints: readonly string[], signal: AbortSignal) => Promise<Map<string, FloorCheck>>;
  readonly sentinel: Sentinel;
  readonly tokens?: () => readonly SolStockToken[];
  /**
   * This box's deploy.sh target (pullTargetOf), which the delisting alerts' `listings pull` names: the watch runs on the
   * primary keeper, the keeper box's (ely-keeper, ely-staging-keeper) or a lone API box's; default the chain's keeper box.
   */
  readonly pullTarget?: PullTarget;
}

/**
 * The watch's memory, by mint: failed (positive) or passed (negative) checks in a row, the markets the sentinel paused
 * and the token's delisting batch.
 */
interface WatchState {
  fails: Record<string, number>;
  /**
   * The markets the sentinel paused (or, in a dry run, would have), lowercase, by mint: a token is paused while it has
   * any. Each market is paused on its own, so one listed on a paused token since is paused too, and one that leaves
   * Active (retired once its delisting ran, or frozen) is forgotten, since it never takes a mint again.
   */
  paused: Record<string, string[]>;
  /** Each paused token's delisting batch: its file, the file's sha256 and the operation's id (a bare path from before). */
  delisting: Record<string, string | Delisting>;
}

/**
 * The watch's memory from the kv. A state from before the pauses were kept by market (`paused` a list of mints) takes
 * each such token's markets now Active (`activeOf`) as the ones it paused, as that watch paused every one it saw.
 */
function loadWatch(raw: (Omit<WatchState, "paused"> & { paused?: string[] | Record<string, string[]> }) | undefined, activeOf: (mint: string) => readonly Address[]): WatchState {
  const w = raw ?? { fails: {}, paused: {}, delisting: {} };
  const paused: Record<string, string[]> = Array.isArray(w.paused) ? Object.fromEntries(w.paused.map((m) => [m, activeOf(m).map((x) => x.toLowerCase())])) : { ...(w.paused ?? {}) };
  for (const [mint, ms] of Object.entries(paused)) if (!ms.length) delete paused[mint];
  return { fails: { ...(w.fails ?? {}) }, paused, delisting: { ...(w.delisting ?? {}) } };
}

/** The unpause commands one alert prints in full (each about 210 characters). */
const UNPAUSE_COMMANDS_MAX = 8;

/** A delisting batch the stock watch wrote, with what ops need to pull, sign or cancel it. */
interface Delisting {
  readonly file: string;
  readonly sha256: string;
  readonly id: Hex;
}

/**
 * The commands that act on a token's delisting, as the alerts print them: pull the batch from the box whose stock watch
 * wrote it (`target`'s state directory: the keeper box's, by default the chain's), sign it with safe.ts, or cancel it by
 * its id; and, once the token qualifies again, unpause each of its markets through the timelock.
 */
export function delistingCommands(chainId: number, d: string | Delisting | undefined, markets: readonly Address[] = [], target: PullTarget = pullTargetByChain(chainId, true)): { sign: string; cancel: string; unpause: string[] } {
  const known = d && typeof d !== "string" ? d : null;
  const base = known ? known.file.split("/").pop()! : "<its batch file>";
  const sign = known
    ? `on the Mac: infra/box/deploy.sh listings pull ${target} ${base} ${known.sha256}, then cd contracts && bun ../scripts/staging/safe.ts batch --chain ${chainId} --file ../${base} (one Ledger signature; read its line before signing)`
    : `on the Mac: cd contracts && bun ../scripts/staging/safe.ts batch --chain ${chainId} --file <its batch file> (fetched with infra/box/deploy.sh listings pull ${target})`;
  const cancel = `cd contracts && bun ../scripts/staging/safe.ts cancel --chain ${chainId} --id ${known ? known.id : "<its operation id>"}`;
  // one command per market, as many as an alert holds (Telegram's 4,000 characters); the rest by address
  const command = (m: Address) => `cd contracts && bun ../scripts/staging/safe.ts op schedule --chain ${chainId} --call ${encodeFunctionData({ abi: registryAbi, functionName: "unpause", args: [SCOPE.market, pauseTarget("market", m)] }).toLowerCase()}`;
  const unpause = markets.slice(0, UNPAUSE_COMMANDS_MAX).map(command);
  if (markets.length > UNPAUSE_COMMANDS_MAX) unpause.push(`the same for ${markets.length - UNPAUSE_COMMANDS_MAX} more market(s), each with its own address: ${markets.slice(UNPAUSE_COMMANDS_MAX).join(", ")}`);
  return { sign, cancel, unpause };
}

/**
 * stock-watch: every 10 minutes on the keeper box, each Active stock market's token against the listing floor; after
 * WATCH_FAILS failed checks in a row the sentinel pauses the new mints of each of its markets not paused yet (a market
 * listed on the token since its first pause included) and a delisting batch is written, once per token.
 */
export function stockWatchChore(o: StockWatchOptions): Chore {
  const registry = getAddress(o.deployment.core.registry);
  const tokens = o.tokens ?? (() => SOL_STOCK_TOKENS);
  /** Each feed's listed source (immutable: a feed relays one source for good). */
  const entries = new Map<string, RelayedEntry | null>();
  return {
    name: "stock-watch",
    everyMs: 10 * 60_000,
    timeoutMs: 120_000,
    async run(ctx) {
      if (o.role !== "primary") return { note: "the keeper box watches" };
      const chain = o.chain(ctx);
      const list = await o.markets(ctx);
      const read = list.length ? await chain.markets(list) : [];
      // Feed markets that take mints (IMarket.Status Active; MarketKind Feed is 1)
      const active: ListedMarket[] = read.filter((m) => m.kind === 1 && m.status === 0);
      // markets that left Active (Sunset, Frozen): neither takes a mint again, ever
      const left = new Set(read.filter((m) => m.status !== 0).map((m) => m.market.toLowerCase()));
      for (const m of active) {
        const k = m.feed.toLowerCase();
        if (entries.has(k)) continue;
        // kept once source() has read; a read that failed (thrown, or a view read as null) is tried again at the next
        // check, so a market is never dropped from the watch for good over one failed read, nor holds the others up
        let facts: FeedFacts;
        try {
          facts = await chain.feed(m.feed);
        } catch {
          continue;
        }
        if (facts.source !== null) entries.set(k, entryOfSource(facts.source));
      }
      const byMint = new Map<string, { entry: RelayedEntry; feed: Address; markets: Address[] }>();
      for (const m of active) {
        const e = entries.get(m.feed.toLowerCase());
        if (!e || e.kind !== "stock") continue;
        const row = byMint.get(e.account) ?? { entry: e, feed: m.feed, markets: [] };
        row.markets.push(m.market);
        byMint.set(e.account, row);
      }
      // a dry run (DRY_RUN: the sentinel only logs) keeps its own counts, pauses and batches, as the listings keep theirs
      // (KV_DRY_STATE): a pause it only logged must never stop the live watch's real one
      const dry = ctx.dryRun;
      const w = loadWatch(ctx.kv.getJson(dry ? KV_DRY_WATCH : KV_WATCH), (mint) => byMint.get(mint)?.markets ?? []);
      // a paused market that left Active (retired once the token's delisting ran, or frozen) is forgotten; a token none of
      // whose paused markets is left is done with its pause, its delisting batch (run, or with nothing left to stop) and
      // its count, so a market listed on it later, after a relisting, is watched afresh and a later failure writes a fresh
      // delisting batch (at the next salt bump, when the last one ran)
      let forgot = false;
      for (const [mint, ms] of Object.entries(w.paused)) {
        const still = ms.filter((m) => !left.has(m));
        if (still.length === ms.length) continue;
        forgot = true;
        if (still.length) {
          w.paused[mint] = still;
          continue;
        }
        delete w.paused[mint];
        delete w.delisting[mint];
        delete w.fails[mint];
      }
      if (!byMint.size) {
        if (forgot) ctx.kv.setJson(dry ? KV_DRY_WATCH : KV_WATCH, w);
        return { note: "no stock market listed" };
      }
      // Ondo's 24/5 tokens follow their stock's session (the SDK's calendar: closed from Friday 20:00 to Sunday 20:00 US
      // Eastern and on US market holidays): their prices stand still while it is closed and until they trade again after
      // it opens (floorRests), so they are not watched then, and their counts wait as they are
      const wallS = Math.floor(ctx.now() / 1000);
      const resting = [...byMint.keys()].filter((m) => floorRests(issuerOfMint(tokens(), m, byMint.get(m)!.entry), wallS));
      const watched = [...byMint.keys()].filter((m) => !resting.includes(m));
      const floor = watched.length ? await o.floor(watched, ctx.signal) : new Map<string, FloorCheck>();
      const notes: string[] = [];
      for (const mint of watched) {
        const f = floor.get(mint);
        const ok = passes(f);
        // failed checks in a row count up, passes down, each run starting from the first of its kind (the Solana line's
        // count, with a token's first pass after failures counted as one, so recovery takes WATCH_FAILS passes)
        w.fails[mint] = ok ? Math.min(0, w.fails[mint] ?? 0) - 1 : Math.max(0, w.fails[mint] ?? 0) + 1;
        const { entry, feed, markets } = byMint.get(mint)!;
        const was = w.paused[mint] ?? [];
        // each market on its own: one listed on the token since its other markets were paused is paused too
        const open = markets.filter((mk) => !was.includes(mk.toLowerCase()));
        if (!ok && w.fails[mint]! >= WATCH_FAILS && open.length) {
          const reason = `stock ${mint} failed its floor ${WATCH_FAILS} times in a row (${floorWords(f)})${was.length ? `; ${open.length === 1 ? "this market was" : "these markets were"} listed on it since its other markets were paused` : ""}`;
          const fired: { market: Address; fired: Fired }[] = [];
          for (const mk of open) fired.push({ market: mk, fired: await o.sentinel.pause("market", reason, mk) });
          // each market whose pause holds is kept; one whose pause did not happen is fired again at the next check
          const holding = fired.filter((x) => held(x.fired)).map((x) => x.market.toLowerCase());
          if (holding.length) w.paused[mint] = [...was, ...holding];
          const holds = holding.length === fired.length;
          // the delisting batch, once per token
          const before = w.delisting[mint];
          let batchNote = before ? `The delisting batch was written before: ${typeof before === "string" ? before : before.file}.` : "";
          if (!before) {
            const feedId = feedIdOfProxy(feed) as Hex;
            // at the first bump the timelock has not done: a token delisted, relisted and delisted again takes the next
            const op = await firstOpenBump((bump) => delistOp(registry, { feedId, stem: entry.stem, symbol: entry.symbol, proxy: feed }, FEED_CLASS[entry.feedClass], bump), (ids) => chain.opTimestamps(ids));
            const delay = await chain.minDelay();
            const dir = join(o.dataDir, "listings", ...(dry ? ["dry-run"] : []));
            // named for its operation too: a token delisted again the same day gets a file of its own
            const file = join(dir, `${new Date(ctx.now()).toISOString().slice(0, 10)}-delist-${entry.symbol.replace(/[^A-Za-z0-9]/g, "")}-${op.id.slice(2, 10)}.safe.json`);
            const json = safeBatchJson([op], {
              chainId: o.chainId,
              timelock: getAddress(o.deployment.core.timelock),
              delay,
              createdAt: ctx.now(),
              name: `Sagitta: delist ${entry.symbol}`,
              description: `Schedules setFeed ${entry.stem} (${entry.symbol}) not listable: its markets stop minting and become retirable; holders keep their exits.`,
            });
            mkdirSync(dir, { recursive: true });
            writeFileSync(file, json, { mode: 0o640 });
            w.delisting[mint] = { file, sha256: sha256Hex(json), id: op.id };
            batchNote = `A delisting batch was written: ${file} (sha256 ${sha256Hex(json)}, operation ${op.id}).`;
          }
          const cmd = delistingCommands(o.chainId, w.delisting[mint], [], o.pullTarget);
          const words = fired.map((x) => `${short(x.market)}: ${firedWords(x.fired)}`).join("; ");
          if (holds && fired.every((x) => x.fired.status === "dry-run")) {
            // only logged: paused in the dry run's own state, and the page says nothing was sent
            ctx.alerts.error({
              headline: `a dry run would pause a stock market: ${entry.symbol} has an old price or thin liquidity`,
              what: `${reason}. The sentinel's pause: ${words}. ${batchNote}`,
              users: "Nothing was sent: this box runs with DRY_RUN on, so its markets still take new mints.",
              todo: "DRY_RUN is on: this shows what a live box would do. Do not sign the batch. If the token is stale or thin, pause its markets with the guardian from the Ledger.",
            });
            notes.push(`would pause ${entry.symbol}`);
          } else if (holds) {
            ctx.alerts.error({
              headline: `a stock market was paused: ${entry.symbol} has an old price or thin liquidity`,
              what: `${reason}. The sentinel's pause: ${words}; exits keep working. ${batchNote}`,
              users: "Holders can still exit; new positions wait.",
              todo: `Sign the delisting ${cmd.sign}; or, if the token recovers, leave it unsigned and unpause its markets through the timelock once it qualifies again.`,
            });
            notes.push(`paused ${entry.symbol}`);
          } else {
            ctx.alerts.error({
              headline: `the sentinel did NOT pause a stale stock market: ${entry.symbol}`,
              what: `${reason}. The sentinel's pause: ${words}. The stock watch tries again at its next check. ${batchNote}`,
              users: "New mints are NOT paused yet on that market.",
              todo: "Now, from the Ledger: the guardian's instant pause of the market. Then fund or fix the sentinel (its key on the keeper box, its float).",
            });
            notes.push(`the pause of ${entry.symbol} did NOT happen`);
          }
        }
        const pausedHere = (w.paused[mint] ?? []).map((m) => getAddress(m));
        if (ok && pausedHere.length && w.fails[mint]! <= -WATCH_FAILS) {
          const d = w.delisting[mint];
          // a delisting the timelock already ran: its markets retire (and are forgotten at the next check), so there is
          // nothing to cancel or unpause
          const ran = !dry && !!d && typeof d !== "string" && ((await chain.opTimestamps([d.id])).get(d.id) ?? 0n) === 1n;
          const cmd = delistingCommands(o.chainId, d, pausedHere, o.pullTarget);
          if (dry) {
            ctx.alerts.info({
              headline: `a stock the dry run would have paused qualifies again: ${entry.symbol}`,
              what: `It has passed its floor ${WATCH_FAILS} checks in a row since the dry run's pause.`,
              users: "Nothing changes: the dry run paused nothing.",
              todo: "No action needed: DRY_RUN is on.",
            });
          } else if (ran) {
            ctx.alerts.info({
              headline: `a delisted stock qualifies again: ${entry.symbol}`,
              what: `It has passed its floor ${WATCH_FAILS} checks in a row, but its delisting already ran (operation ${(d as Delisting).id}): its markets retire, and holders keep their exits.`,
              users: "Its markets take no new positions.",
              todo: "No action needed: once it passes the listing floor, the daily listings propose it again (a relisting batch to sign), and the keeper lists a market on it after the delay.",
            });
          } else {
            ctx.alerts.warn({
              headline: `a paused stock qualifies again: ${entry.symbol}`,
              what: `It has passed its floor ${WATCH_FAILS} checks in a row since the pause.`,
              users: "New mints stay paused until the timelock unpauses.",
              todo: `Cancel its delisting if it was scheduled (${cmd.cancel}), then schedule the unpause of each market the watch paused: ${cmd.unpause.join("; ")} (and op execute each after the delay).`,
            });
          }
          // a later failure pauses afresh and writes a fresh delisting batch (at the next salt bump, when this one ran)
          delete w.paused[mint];
          delete w.delisting[mint];
        }
      }
      ctx.kv.setJson(dry ? KV_DRY_WATCH : KV_WATCH, w);
      const rest = resting.length ? `, ${resting.length} resting (their stock's session is closed or just opened)` : "";
      return { note: `${watched.length} stock token(s) watched${rest}${notes.length ? `; ${notes.join(", ")}` : ""}` };
    },
  };
}
