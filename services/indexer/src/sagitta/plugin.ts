// The Sagitta handlers (plan P2.2): the Registry, every MarketFactory version (from VersionAdded), every Market (from
// MarketRegistered, the core's single discovery source, and MarketCreated) and every side token of every epoch (the
// listing's two, then each EpochRolled's), decoded with the SDK's generated ABIs. Each event has its own
// handler, and the tables are the ones the plan's P2.2 lists (schema.ts).
//
// - market_state is the replay fold of core.md §11.2, checked against state() by the live test: Seeded, Committed,
//   Executed, Refunded, Quarantined, Credited, Claimed, FeesAccrued, DeadPotSwept, FeesCollected, Rebalanced,
//   ReadingSkipped, Donated, Retired, Frozen and EpochRolled each move it. SideLive is not folded: the Market emits it
//   after the supply moved and before the Executed that carries the same move. A Pool market's securing cursor is
//   not folded (core.md: the fold does not need it), so `cursor` is a Feed market's only, and it is null (unknown)
//   until the market consumes its first round: Seeded does not carry the cursor seed() set.
// - Positions are the basis per market, side and wallet, through packages/sdk's PositionBook (running
//   average cost; README "The event contract for pnl.ts"), keyed by epoch too: a Converted moves the basis from one
//   epoch to the next, unrealized. A convert that yields no shares (an amount under one unit after the hops) is a
//   realized loss of its basis, recorded as a redeem that paid nothing. The handlers stage pos_event rows; afterChunk
//   folds them in global order once every source of the market (the market and each of its tokens) has reached a
//   block, because the engine runs each source's handler on its own.
// - A reorg deletes above the fork point, restores each snapshot table's newest surviving row, reverses the balances,
//   and replays the positions of every market that had position events above it. afterChunk prunes the snapshot logs
//   (market_state_log, epoch_log) below `stateLogBlocks` under the lowest Sagitta cursor, keeping each market's (and
//   each epoch's) newest row there: a rollback never reaches below it.
// - The store is bound to its chain and deployment (sagitta_meta: chain id, Registry, BurnVault, start block), and the
//   Registry's and the BurnVault's source ids carry their addresses. attach() refuses a store indexed for another
//   binding, or wipes the Sagitta data and the cursors with `onStoreMismatch: "reset"` (the store is rebuilt from the
//   chain), so a redeployed Registry never inherits the old one's cursor, markets or positions.
//
// - V4 markets (kind 2, C3; core.md §4.6): the fold adds the proof fee to escrow at a commit and takes it out when the
//   maturing reading pays its poster (ProofFeesPaid: tickets × proofFee from escrow, the rest from accrued burn; all to
//   burn for a rejected poster, told apart by the Credited(Prover) just before it), on a Forced or quarantined
//   settlement (Credited ProofFeeRefund, or the quarantine's credit), and at a forfeit (Forfeited: a mint's slice and
//   fee, a redeem's fee, its slice of shares out of escrowShares and supply, their ETH out of the pot). It replays the
//   loss run (lastLossAt and its start in `cursor`) from each Forfeited, each quarantine of a Lost ticket (a reverted
//   settlement forfeits nothing, so no Forfeited) and V4 Relatched as Market._lossRun does. Not
//   seen: a Lost retire barrier that brings its run to MAX_WAIT freezes the market with no event of its own, so the
//   two fields can differ from state() after such a freeze (neither is read once Frozen). Each V4 market's oracle
//   (its source) is a template of its own (ReadingPosted -> v4_reading), V4StateRoots (when configured) gives the roots
//   and the pool keys, and the BurnVault's settings, its burner's Burned and the Registry's quote, pin and proof-fee
//   events are logged. proof_due keeps every target a V4 market waits on.
//
// - Elysium's readings ledger: with the SignerSet configured, its FeedDeployed (relayed_feed: each feed's Solana source,
//   decimals and description) and, from each feed's deployment, that RelayedFeed's Posted (relayed_round: every round
//   as signed, with its poster), each feed a template of its own. A refresh recovers each round's signers from the
//   posting transaction: the post's own signatures over the round's EIP-712 digest (packages/sdk relayed.ts).
// - Memecoins: the Registry's PoolFeedListed (pool_feed: each pool feed's feed id, origin word and pool word), so a
//   Feed market on a Pool-class feed is a memecoin of a known origin and pool (the box's rows).

import {
  addShares,
  convertThrough,
  emptyPosition,
  marketAbi,
  marketFactoryAbi,
  navE36,
  PositionBook,
  positionKey,
  registryAbi,
  removeShares,
  sideTokenAbi,
  burnVaultAbi,
  afterLoss,
  freezeDueAt,
  poolId as v4PoolId,
  v4BurnerAbi,
  v4PoolOracleAbi,
  v4StateRootsAbi,
  postDigest,
  relayedFeedAbi,
  signerSetAbi,
  unpackSignatures,
  type Position,
  type PositionEvent,
  type PositionStore,
  type Realized,
} from "@sagitta/sdk";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, recoverAddress, type Abi } from "viem";
import type { Database } from "../db";
import { jsonText, migrate, resetAudit } from "../db";
import { ConfigError, type ChildSource, type ChunkContext, type IndexedLog, type IndexerPlugin, type LogSource, type RefreshContext } from "../engine";
import { ethCall, type Address, type Hex } from "../rpc";
import { ContractEventsPlugin, type ContractDef, type DecodedEvent, type EventHandler, type TradeEvent } from "./events";
import { SAGITTA_DATA_TABLES, SAGITTA_MIGRATIONS } from "./schema";

export const FACTORY_TEMPLATE = "sagitta-factory";
export const MARKET_TEMPLATE = "sagitta-market";
export const TOKEN_TEMPLATE = "sagitta-token";
export const ORACLE_TEMPLATE = "sagitta-v4-oracle";
export const BURNER_TEMPLATE = "sagitta-burner";
/** Elysium: a RelayedFeed the SignerSet deployed (its Posted events). */
export const RELAYED_FEED_TEMPLATE = "sagitta-relayed-feed";
/** A relayed feed's source id: its rounds are complete up to this source's cursor. */
export const relayedFeedSourceId = (feed: string) => `${RELAYED_FEED_TEMPLATE}:${feed.toLowerCase()}`;
/** A round whose signers did not recover is tried again after this, doubling, until SIGNERS_MAX_TRIES. */
const SIGNERS_RETRY_MS = 30_000;
/** Tries after which a round's signers stay unknown (a post through another contract: tried once). */
export const SIGNERS_MAX_TRIES = 6;

/** The source ids the engine gives a market and its tokens (`<template>:<address>`). */
export const marketSourceId = (market: string) => `${MARKET_TEMPLATE}:${market.toLowerCase()}`;
export const tokenSourceId = (token: string) => `${TOKEN_TEMPLATE}:${token.toLowerCase()}`;
/** A MarketFactory version's source (spawned from VersionAdded). */
export const factorySourceId = (factory: string) => `${FACTORY_TEMPLATE}:${factory.toLowerCase()}`;
/**
 * The Registry's source id. Its "listed" trade events (MarketRegistered) name every market of every factory version,
 * and its cursor says how far they are complete: the keeper's market list reads both.
 */
export const registrySourceId = (registry: string) => `sagitta:registry:${registry.toLowerCase()}`;

const ZERO = "0x0000000000000000000000000000000000000000";
/** A failed metadata read is retried after this, doubling per failure, up to META_RETRY_MAX_MS. */
const META_RETRY_MS = 30_000;
const META_RETRY_MAX_MS = 60 * 60_000;

/** IMarket.RefundReason, in words (api-types FeedEvent.reason). */
export const REFUND_REASONS = ["unmatured", "zero shares", "supply cap", "below live", "reading lost"] as const;
const READING_LOST = 4;
/** IMarket.CreditReason. */
const CREDIT_QUARANTINED = 3;
const CREDIT_PROVER = 4;
const CREDIT_PROOF_FEE_REFUND = 5;

export type SagittaOptions = {
  readonly registry: Address;
  readonly burnVault?: Address;
  /** First block to index the Registry and the BurnVault from (the deployment's). */
  readonly startBlock: number;
  /**
   * Accounts whose side-token moves are not trades (the keeper, say): PositionBook's `exclude`. The
   * markets' own custody is left out of the position events already.
   */
  readonly exclude?: readonly Address[];
  /**
   * V4StateRoots (the deployment's v4.stateRoots): its RootPosted and PoolOracleDeployed are indexed, and every pool
   * oracle it deploys from then on. Without it each V4 market's oracle is still indexed (from its listing).
   */
  readonly v4StateRoots?: Address;
  /**
   * Elysium: the SignerSet (the deployment's core.signerSet). Its FeedDeployed events are indexed, and every RelayedFeed
   * it deploys from then on, whose Posted events are the readings ledger.
   */
  readonly signerSet?: Address;
  /** Rounds whose signers a refresh recovers at most (one eth_getTransactionByHash each). Default 50. */
  readonly signersPerRefresh?: number;
  /** Markets whose metadata a refresh reads at most (params(), the coin's decimals). Default 20. */
  readonly metaPerRefresh?: number;
  /** The chain the store indexes, recorded in its binding (sagitta_meta). */
  readonly chainId?: number;
  /**
   * A store bound to another chain, Registry, BurnVault or start block (or holding Sagitta data from before stores
   * were bound): "throw" (default) refuses it with a StoreMismatchError; "reset" wipes its Sagitta data and cursors
   * (and the stored block hashes, when the chain differs or is unknown), so the indexer rebuilds it from `startBlock`.
   */
  readonly onStoreMismatch?: "throw" | "reset";
  /**
   * Blocks of snapshot history (market_state_log, epoch_log) kept below the lowest Sagitta cursor; older rows go but
   * each market's newest. At least the engine's maxRollback. Default 10,000.
   */
  readonly stateLogBlocks?: number;
};

/** What a store was indexed for (sagitta_meta). */
export type StoreBinding = {
  readonly chainId: number | null;
  /** Lowercase. */
  readonly registry: string;
  readonly burnVault: string | null;
  readonly startBlock: number;
};

const bindingText = (b: StoreBinding) =>
  `chain ${b.chainId ?? "unknown"}, Registry ${b.registry}, BurnVault ${b.burnVault ?? "none"}, from block ${b.startBlock}`;

/** attach() found a store indexed for another chain or deployment, and `onStoreMismatch` is "throw". */
export class StoreMismatchError extends ConfigError {
  constructor(
    readonly stored: StoreBinding | null,
    readonly wanted: StoreBinding,
  ) {
    super(
      stored
        ? `the indexer store was indexed for ${bindingText(stored)}, not ${bindingText(wanted)}: use another store, or reset it`
        : `the indexer store holds Sagitta data with no binding (indexed before stores were bound), not provably ${bindingText(wanted)}: use another store, or reset it`,
    );
    this.name = "StoreMismatchError";
  }
}

/** The binding a store records, or null when it records none. */
export function storeBinding(db: Database): StoreBinding | null {
  const rows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM sagitta_meta").all();
  if (rows.length === 0) return null;
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const chain = m.get("chain_id");
  return { chainId: chain ? Number(chain) : null, registry: m.get("registry") ?? "", burnVault: m.get("burn_vault") || null, startBlock: Number(m.get("start_block") ?? 0) };
}

function writeBinding(db: Database, b: StoreBinding): void {
  const put = db.query("INSERT INTO sagitta_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  if (b.chainId !== null) put.run("chain_id", String(b.chainId));
  put.run("registry", b.registry);
  put.run("burn_vault", b.burnVault ?? "");
  put.run("start_block", String(b.startBlock));
}

/**
 * Wipe a store's Sagitta data: every Sagitta table, the Sagitta cursors and spawned children, the binding, and with
 * `chain` the stored block hashes too (they belong to another chain). The indexer then rebuilds from its start block.
 */
export function resetSagittaStore(db: Database, o: { chain: boolean }): void {
  db.transaction(() => {
    // before the cursors go: the log audit restarts above the highest of them
    resetAudit(db);
    for (const t of SAGITTA_DATA_TABLES) db.query(`DELETE FROM ${t}`).run();
    db.query("DELETE FROM cursor WHERE source LIKE 'sagitta%'").run();
    db.query("DELETE FROM child_source WHERE id LIKE 'sagitta%'").run();
    db.query("DELETE FROM sagitta_meta").run();
    if (o.chain) db.query("DELETE FROM block").run();
  })();
}

// ---------- the fold's state ----------

type Pair<T> = [T, T];

/** A market's state() as the fold keeps it. */
export type FoldState = {
  status: number;
  pot: Pair<bigint>;
  supply: Pair<bigint>;
  escrowShares: Pair<bigint>;
  escrow: bigint;
  totalOwed: bigint;
  accruedBurn: bigint;
  head: number;
  tail: number;
  lastTickWad: bigint;
  lastTime: number;
  lastObs: number;
  /** Feed: phase << 32 | round of the last consumed round. Pool: null (the securing pointer is not folded). */
  cursor: bigint | null;
  retireTime: number;
  epoch: Pair<number>;
  readings: number;
  /** V4: state().lastLossAt (0 before the first Lost); `cursor` is then the loss run's start. */
  lastLossAt: number;
};

const freshState = (): FoldState => ({
  status: 0,
  pot: [0n, 0n],
  supply: [0n, 0n],
  escrowShares: [0n, 0n],
  escrow: 0n,
  totalOwed: 0n,
  accruedBurn: 0n,
  head: 0,
  tail: 0,
  lastTickWad: 0n,
  lastTime: 0,
  lastObs: 0,
  cursor: null,
  retireTime: 0,
  epoch: [0, 0],
  readings: 0,
  lastLossAt: 0,
});

type StateRow = {
  status: number;
  up_pot: string;
  down_pot: string;
  up_supply: string;
  down_supply: string;
  up_escrow_shares: string;
  down_escrow_shares: string;
  escrow: string;
  total_owed: string;
  accrued_burn: string;
  head: number;
  tail: number;
  last_tick_wad: string;
  last_time: number;
  last_obs: number;
  cursor: string | null;
  retire_time: number;
  up_epoch: number;
  down_epoch: number;
  readings: number;
  last_loss_at: number;
};

export function stateOf(r: StateRow): FoldState {
  return {
    status: r.status,
    pot: [BigInt(r.up_pot), BigInt(r.down_pot)],
    supply: [BigInt(r.up_supply), BigInt(r.down_supply)],
    escrowShares: [BigInt(r.up_escrow_shares), BigInt(r.down_escrow_shares)],
    escrow: BigInt(r.escrow),
    totalOwed: BigInt(r.total_owed),
    accruedBurn: BigInt(r.accrued_burn),
    head: r.head,
    tail: r.tail,
    lastTickWad: BigInt(r.last_tick_wad),
    lastTime: r.last_time,
    lastObs: r.last_obs,
    cursor: r.cursor === null ? null : BigInt(r.cursor),
    retireTime: r.retire_time,
    epoch: [r.up_epoch, r.down_epoch],
    readings: r.readings,
    lastLossAt: r.last_loss_at ?? 0,
  };
}

const STATE_COLUMNS =
  "status, up_pot, down_pot, up_supply, down_supply, up_escrow_shares, down_escrow_shares, escrow, total_owed, accrued_burn, head, tail, last_tick_wad, last_time, last_obs, cursor, retire_time, up_epoch, down_epoch, readings, last_loss_at";

function stateValues(s: FoldState): (string | number | null)[] {
  return [
    s.status,
    s.pot[0].toString(),
    s.pot[1].toString(),
    s.supply[0].toString(),
    s.supply[1].toString(),
    s.escrowShares[0].toString(),
    s.escrowShares[1].toString(),
    s.escrow.toString(),
    s.totalOwed.toString(),
    s.accruedBurn.toString(),
    s.head,
    s.tail,
    s.lastTickWad.toString(),
    s.lastTime,
    s.lastObs,
    s.cursor === null ? null : s.cursor.toString(),
    s.retireTime,
    s.epoch[0],
    s.epoch[1],
    s.readings,
    s.lastLossAt,
  ];
}

type MarketMeta = { kind: number | null; virtual_shares: string | null; virtual_assets: string | null; min_live_supply: string | null };

/** Feed: Chainlink's round id (phase << 64 | round) as the Market's cursor (phase << 32 | round). */
export const feedCursor = (roundId: bigint): bigint => ((roundId >> 64n) << 32n) | (roundId & 0xffff_ffffn);

/** IMarket.MarketKind in words (the listed event's data). */
const KIND_WORDS = ["pool", "feed", "v4"] as const;

const big = (x: unknown): bigint => BigInt(x as bigint | number | string);
const num = (x: unknown): number => Number(x as bigint | number);
const low = (a: unknown): Address => String(a).toLowerCase() as Address;
const side01 = (x: unknown): 0 | 1 => (Number(x) === 1 ? 1 : 0);
const sub = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);

/** A RelayedFeed.post call's arguments (answer, observedAt, ref, flags, sigs), or null for any other input. */
function postArgs(input: Hex): readonly [bigint, number, bigint, number, Hex] | null {
  try {
    const d = decodeFunctionData({ abi: relayedFeedAbi, data: input });
    return d.functionName === "post" ? (d.args as unknown as readonly [bigint, number, bigint, number, Hex]) : null;
  } catch {
    return null;
  }
}

/** The PositionBook's market key: a market's epoch 0 is the market itself, a later epoch `<market>#<epoch>`. */
export const bookMarket = (market: string, epoch: number): string => (epoch === 0 ? market.toLowerCase() : `${market.toLowerCase()}#${epoch}`);
const parseBookMarket = (m: string): { market: string; epoch: number } => {
  const i = m.indexOf("#");
  return i < 0 ? { market: m, epoch: 0 } : { market: m.slice(0, i), epoch: Number(m.slice(i + 1)) };
};

// ---------- the plugin ----------

export class SagittaPlugin implements IndexerPlugin {
  readonly name = "sagitta";
  readonly migrations = SAGITTA_MIGRATIONS;
  readonly templates: Readonly<Record<string, (child: ChildSource) => LogSource>>;
  private readonly events: ContractEventsPlugin;
  private readonly exclude: readonly string[];
  private readonly metaPerRefresh: number;
  private readonly stateLogBlocks: number;
  /** The snapshot logs are pruned below this height already (afterChunk). */
  private prunedTo = 0;
  private db: Database | null = null;
  /** The newest market event folded, per market: a handler reads the Credited (or Forfeited) right before its own. */
  private readonly prev = new Map<string, { eventName: string; args: Readonly<Record<string, unknown>>; block: number; logIndex: number }>();
  /** What this plugin's store is bound to. */
  readonly binding: StoreBinding;
  /** Set when attach() wiped a store bound to something else (`onStoreMismatch: "reset"`): what it held, and now. */
  storeReset: { readonly from: StoreBinding | null; readonly to: StoreBinding } | null = null;

  constructor(readonly o: SagittaOptions) {
    this.exclude = (o.exclude ?? []).map((a) => a.toLowerCase());
    this.metaPerRefresh = o.metaPerRefresh ?? 20;
    this.stateLogBlocks = Math.max(1, o.stateLogBlocks ?? 10_000);
    this.binding = { chainId: o.chainId ?? null, registry: o.registry.toLowerCase(), burnVault: o.burnVault?.toLowerCase() ?? null, startBlock: o.startBlock };
    this.events = new ContractEventsPlugin({
      templates: {
        [FACTORY_TEMPLATE]: { abi: marketFactoryAbi as Abi, handlers: { MarketCreated: (ev, ctx) => this.onMarketCreated(ev, ctx) } },
        [MARKET_TEMPLATE]: this.marketDef(),
        [TOKEN_TEMPLATE]: { abi: sideTokenAbi as Abi, handlers: { Transfer: (ev, ctx) => this.onTransfer(ev, ctx) } },
        [ORACLE_TEMPLATE]: { abi: v4PoolOracleAbi as Abi, handlers: { ReadingPosted: (ev, ctx) => this.onReadingPosted(ev, ctx) } },
        [BURNER_TEMPLATE]: { abi: v4BurnerAbi as Abi, handlers: { Burned: (ev, ctx) => this.onBurned(ev, ctx) } },
        [RELAYED_FEED_TEMPLATE]: { abi: relayedFeedAbi as Abi, handlers: { Posted: (ev, ctx) => this.onPosted(ev, ctx) } },
      },
    });
    this.templates = this.events.templates;
    const reg = (name: string): EventHandler => (ev, ctx) => this.onRegistry(name, ev, ctx);
    this.events.register({
      // the address in the id: another Registry never resumes this one's cursor (registrySourceId)
      id: `registry:${this.binding.registry}`,
      abi: registryAbi as Abi,
      addresses: [o.registry],
      startBlock: o.startBlock,
      handlers: Object.fromEntries(
        [
          "VersionAdded",
          "VersionSunset",
          "MarketRegistered",
          "MarketSunset",
          "Paused",
          "Unpaused",
          "MinMintSet",
          "RedeemParamsSet",
          "FeedSet",
          "CoinBlocked",
          "PoolPinned",
          "GuardianSet",
          "FeedOwnerSet",
        ].map((n) => [n, reg(n)]),
      ),
    });
    // The topics the v4 step added are sources of their own (new ids, so new cursors): a store indexed before the step
    // has its registry and burn-vault cursors past events those sources never asked for, and these read them from the
    // start block. Keep each source's topic set as it is: adding a topic to a source with a cursor never backfills it.
    this.events.register({
      id: `registry-v4:${this.binding.registry}`,
      abi: registryAbi as Abi,
      addresses: [o.registry],
      startBlock: o.startBlock,
      handlers: Object.fromEntries(["ProofFeeSet", "QuoteSet", "QuotePoolPinned"].map((n) => [n, reg(n)])),
    });
    // Memecoins: the Registry's pool feeds (PoolFeedListed), a source of its own for the same reason
    this.events.register({
      id: `registry-pool:${this.binding.registry}`,
      abi: registryAbi as Abi,
      addresses: [o.registry],
      startBlock: o.startBlock,
      handlers: { PoolFeedListed: reg("PoolFeedListed") },
    });
    if (o.burnVault) {
      this.events.register({
        id: `burn-vault:${this.binding.burnVault}`,
        abi: burnVaultAbi as Abi,
        addresses: [o.burnVault],
        startBlock: o.startBlock,
        handlers: { Deposited: (ev, ctx) => this.onVault(ev, ctx), BoughtAndBurned: (ev, ctx) => this.onVault(ev, ctx) },
      });
      this.events.register({
        id: `burn-vault-v4:${this.binding.burnVault}`,
        abi: burnVaultAbi as Abi,
        addresses: [o.burnVault],
        startBlock: o.startBlock,
        handlers: {
          TokenSet: (ev, ctx) => this.onVaultSetting(ev, ctx),
          PriceSourceSet: (ev, ctx) => this.onVaultSetting(ev, ctx),
          BurnerSet: (ev, ctx) => this.onVaultSetting(ev, ctx),
          MaxSpendSet: (ev, ctx) => this.onVaultSetting(ev, ctx),
          GridFeeCredited: (ev, ctx) => this.onGridFee(ev, ctx),
          Claimed: (ev, ctx) => this.onGridFee(ev, ctx),
        },
      });
    }
    if (o.v4StateRoots) {
      this.events.register({
        id: `v4-roots:${o.v4StateRoots.toLowerCase()}`,
        abi: v4StateRootsAbi as Abi,
        addresses: [o.v4StateRoots],
        startBlock: o.startBlock,
        handlers: { RootPosted: (ev, ctx) => this.onRootPosted(ev, ctx), PoolOracleDeployed: (ev, ctx) => this.onOracleDeployed(ev, ctx) },
      });
    }
    if (o.signerSet) {
      this.events.register({
        id: `signer-set:${o.signerSet.toLowerCase()}`,
        abi: signerSetAbi as Abi,
        addresses: [o.signerSet],
        startBlock: o.startBlock,
        handlers: { FeedDeployed: (ev, ctx) => this.onFeedDeployed(ev, ctx) },
      });
    }
  }

  attach(db: Database): void {
    migrate(db, this.events.name, this.events.migrations);
    this.bind(db);
    this.db = db;
  }

  /** Check the store's binding against this plugin's: record it on a fresh store, refuse or wipe another's. */
  private bind(db: Database): void {
    const want = this.binding;
    const stored = storeBinding(db);
    if (stored === null) {
      const held = db.query<{ n: number }, []>("SELECT (SELECT COUNT(*) FROM market) + (SELECT COUNT(*) FROM cursor WHERE source LIKE 'sagitta%') AS n").get()?.n ?? 0;
      if (held === 0) return writeBinding(db, want);
    } else {
      const chainOk = stored.chainId === null || want.chainId === null || stored.chainId === want.chainId;
      if (chainOk && stored.registry === want.registry && stored.burnVault === want.burnVault && stored.startBlock === want.startBlock) {
        if (stored.chainId === null && want.chainId !== null) writeBinding(db, want);
        return;
      }
    }
    if ((this.o.onStoreMismatch ?? "throw") === "throw") throw new StoreMismatchError(stored, want);
    const sameChain = stored !== null && stored.chainId !== null && stored.chainId === want.chainId;
    resetSagittaStore(db, { chain: !sameChain });
    writeBinding(db, want);
    this.storeReset = { from: stored, to: want };
  }

  sources(): readonly LogSource[] {
    return this.events.sources();
  }

  // ---------- Registry and factory ----------

  private onRegistry(name: string, { args, log }: DecodedEvent, ctx: ChunkContext): TradeEvent | null {
    ctx.db
      .query("INSERT INTO registry_log (block_number, log_index, ts, tx_hash, event, args) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, name, jsonText(args));
    if (name === "VersionAdded") {
      ctx.spawn({ template: FACTORY_TEMPLATE, address: low(args.factory), createdBlock: log.blockNumber, args: { version: num(args.version) } });
      return null;
    }
    if (name === "PoolFeedListed") {
      // a memecoin's pool feed: its origin and pool words, as the event reports them (one feed per pool, ever)
      ctx.db
        .query("INSERT INTO pool_feed (feed, feed_id, origin, pool, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(low(args.feed), String(args.feedId).toLowerCase(), String(args.origin).toLowerCase(), String(args.pool).toLowerCase(), log.blockNumber, log.logIndex, log.timestamp, log.transactionHash);
      return null;
    }
    if (name !== "MarketRegistered") return null;
    const rec = args.record as { listing: Record<string, unknown>; version: number; createdAt: number };
    const l = rec.listing;
    const market = low(args.market);
    const kind = num(l.kind);
    this.upsertMarket(ctx.db, log, {
      address: market,
      kind,
      source: low(l.source),
      coin: kind !== 1 ? low(l.coin) : null,
      feed_id: kind === 1 ? String(l.feedId).toLowerCase() : null,
      listing_key: String(l.listingKey).toLowerCase(),
      up_token: low(l.upToken),
      down_token: low(l.downToken),
      version: num(rec.version),
      lister: low(l.lister),
      underlying: low(l.underlying) === ZERO ? null : low(l.underlying),
      quote: kind === 1 ? null : low(l.quote ?? ZERO),
    });
    this.discover(ctx, log, market, low(l.upToken), low(l.downToken));
    if (kind === 2) this.spawnOracle(ctx, low(l.source), log.blockNumber);
    return { kind: "listed", market, actor: low(l.lister), data: { version: num(rec.version), kind: KIND_WORDS[kind] ?? `kind ${kind}`, source: low(l.source) } };
  }

  private onMarketCreated({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    const c = args.created as Record<string, unknown>;
    const market = low(args.market);
    const kind = num(c.kind);
    this.upsertMarket(ctx.db, log, {
      address: market,
      kind,
      source: low(c.source),
      coin: kind !== 1 ? low(c.coin) : null,
      feed_id: kind === 1 ? String(c.feedId).toLowerCase() : null,
      quote: kind === 1 ? null : low(c.quote ?? ZERO),
      listing_key: String(c.listingKey).toLowerCase(),
      up_token: low(c.upToken),
      down_token: low(c.downToken),
      up_on_rise: c.upOnRise ? 1 : 0,
      feed_class: num(c.feedClass),
      fee: num(c.fee),
      designated: c.designated ? 1 : 0,
      symbol: String(c.symbol),
      up_name: String(c.upName),
      up_symbol: String(c.upSymbol),
      down_name: String(c.downName),
      down_symbol: String(c.downSymbol),
      version: num(c.version),
      factory: log.address,
      lister: low(c.lister),
    });
    this.discover(ctx, log, market, low(c.upToken), low(c.downToken));
    if (kind === 2) this.spawnOracle(ctx, low(c.source), log.blockNumber);
    return null;
  }

  // ---------- V4: roots, oracles, the burner ----------

  private spawnOracle(ctx: ChunkContext, oracle: Address, block: number): void {
    ctx.spawn({ template: ORACLE_TEMPLATE, address: oracle, createdBlock: block });
  }

  private onOracleDeployed({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    const k = args.key as { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string };
    const oracle = low(args.oracle);
    ctx.db
      .query("INSERT INTO v4_pool (oracle, pool_id, currency0, currency1, fee, tick_spacing, hooks, block_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(oracle, String(args.poolId).toLowerCase(), low(k.currency0), low(k.currency1), num(k.fee), num(k.tickSpacing), low(k.hooks), log.blockNumber);
    this.spawnOracle(ctx, oracle, log.blockNumber);
    return null;
  }

  private onRootPosted({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    ctx.db
      .query(
        "INSERT INTO v4_root (tau, l2_block, block_hash, storage_root, poster, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(num(args.tau), num(args.blockNumber), String(args.blockHash), String(args.storageRoot), low(args.poster), log.blockNumber, log.logIndex, log.timestamp, log.transactionHash);
    return null;
  }

  private onReadingPosted({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    ctx.db
      .query(
        "INSERT INTO v4_reading (oracle, tau, tick, sqrt_price_x96, poster, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(log.address, num(args.tau), num(args.tick), big(args.sqrtPriceX96).toString(), low(args.poster), log.blockNumber, log.logIndex, log.timestamp, log.transactionHash);
    return null;
  }

  private onVaultSetting({ eventName, args, log }: DecodedEvent, ctx: ChunkContext): null {
    ctx.db
      .query("INSERT INTO vault_log (block_number, log_index, ts, tx_hash, contract, event, args) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, log.address, eventName, jsonText(args));
    if (eventName === "BurnerSet" && low(args.burner) !== ZERO) ctx.spawn({ template: BURNER_TEMPLATE, address: low(args.burner), createdBlock: log.blockNumber });
    return null;
  }

  /** The BurnVault's GridFeeCredited (a grid reading's poster credited the fee) and Claimed (a poster collecting). */
  private onGridFee({ eventName, args, log }: DecodedEvent, ctx: ChunkContext): null {
    const put = ctx.db.query(
      "INSERT INTO grid_fee (block_number, log_index, ts, tx_hash, kind, tau, account, recipient, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    );
    if (eventName === "GridFeeCredited") put.run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, "credit", num(args.tau), low(args.poster), null, big(args.amount).toString());
    else put.run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, "claim", null, low(args.account), low(args.to), big(args.amount).toString());
    return null;
  }

  // ---------- Elysium: the readings ledger ----------

  /** SignerSet.FeedDeployed: the feed, the source it relays, and its rounds from here on. */
  private onFeedDeployed({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    const feed = low(args.feed);
    ctx.db
      .query("INSERT INTO relayed_feed (feed, source, decimals, description, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(feed, String(args.source).toLowerCase(), num(args.decimals), String(args.description), log.blockNumber, log.logIndex, log.timestamp, log.transactionHash);
    ctx.spawn({ template: RELAYED_FEED_TEMPLATE, address: feed, createdBlock: log.blockNumber });
    return null;
  }

  /** RelayedFeed.Posted: one round as signed, by its number on the feed. */
  private onPosted({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    ctx.db
      .query(
        `INSERT INTO relayed_round (feed, round, answer, observed_at, ref, flags, poster, block_number, log_index, ts, tx_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(log.address, num(args.roundId), big(args.answer).toString(), num(args.observedAt), big(args.ref).toString(), num(args.flags), low(args.poster), log.blockNumber, log.logIndex, log.timestamp, log.transactionHash);
    return null;
  }

  /**
   * Each round's signers, from its posting transaction: a direct post() of this round to this feed, its signatures
   * recovered over the round's digest for its poster (as SignerSet.verify reads them). A post through another contract
   * names no signatures in its input: its signers stay unknown. A transaction that does not read is tried again with a
   * back-off, SIGNERS_MAX_TRIES times. Needs the store's chain id (the digest's domain).
   */
  private async recoverSigners(ctx: RefreshContext): Promise<string[]> {
    const chainId = this.o.chainId;
    if (!this.o.signerSet || chainId === undefined) return [];
    const todo = ctx.db
      .query<{ feed: string; round: number; answer: string; observed_at: number; ref: string; flags: number; poster: string; tx_hash: string; signers_tries: number }, [number, number, number]>(
        `SELECT feed, round, answer, observed_at, ref, flags, poster, tx_hash, signers_tries FROM relayed_round
         WHERE signers IS NULL AND signers_tries < ? AND (signers_retry_at IS NULL OR signers_retry_at <= ?) ORDER BY block_number, log_index LIMIT ?`,
      )
      .all(SIGNERS_MAX_TRIES, ctx.now, this.o.signersPerRefresh ?? 50);
    const failed: string[] = [];
    for (const r of todo) {
      let signers: string[] | null = null;
      let final = false;
      try {
        const tx = (await ctx.upstream.request("eth_getTransactionByHash", [r.tx_hash])) as { to?: string | null; input?: string } | null;
        if (!tx || typeof tx.input !== "string") throw new Error(`transaction ${r.tx_hash} did not read`);
        final = true;
        const a = tx.to && low(tx.to) === r.feed ? postArgs(tx.input as Hex) : null;
        if (a && a[0] === BigInt(r.answer) && Number(a[1]) === r.observed_at && a[2] === BigInt(r.ref) && Number(a[3]) === r.flags) {
          const digest = postDigest({ feed: r.feed as Address, chainId, answer: a[0], observedAt: a[1], ref: a[2], flags: Number(a[3]), poster: r.poster as Address });
          signers = (await Promise.all(unpackSignatures(a[4]).map((signature) => recoverAddress({ hash: digest, signature })))).map(low);
        }
      } catch (err) {
        if (!final) failed.push(`${r.feed} round ${r.round}: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      }
      if (signers) ctx.db.query("UPDATE relayed_round SET signers = ?, signers_retry_at = NULL WHERE feed = ? AND round = ?").run(JSON.stringify(signers), r.feed, r.round);
      else if (final) ctx.db.query("UPDATE relayed_round SET signers_tries = ? WHERE feed = ? AND round = ?").run(SIGNERS_MAX_TRIES, r.feed, r.round);
      else {
        const retryAt = ctx.now + SIGNERS_RETRY_MS * 2 ** r.signers_tries;
        ctx.db.query("UPDATE relayed_round SET signers_tries = signers_tries + 1, signers_retry_at = ? WHERE feed = ? AND round = ?").run(retryAt, r.feed, r.round);
      }
    }
    return failed;
  }

  private onBurned({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    ctx.db
      .query("INSERT INTO burn (block_number, log_index, ts, tx_hash, kind, contract, account, eth, burned) VALUES (?, ?, ?, ?, 'burned', ?, NULL, ?, ?) ON CONFLICT DO NOTHING")
      .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, log.address, big(args.ethIn).toString(), big(args.tokensOut).toString());
    return null;
  }

  /** Columns either listing event knows; each fills what it carries and keeps the rest. */
  private upsertMarket(db: Database, log: IndexedLog, m: Record<string, string | number | null>): void {
    const cols = Object.keys(m);
    db.query(
      `INSERT INTO market (${cols.join(", ")}, created_block, created_at, created_tx) VALUES (${cols.map(() => "?").join(", ")}, ?, ?, ?)
       ON CONFLICT (address) DO UPDATE SET ${cols.filter((c) => c !== "address").map((c) => `${c} = COALESCE(excluded.${c}, market.${c})`).join(", ")}`,
    ).run(...cols.map((c) => m[c]!), log.blockNumber, log.timestamp, log.transactionHash);
  }

  /** The market's source, its two epoch-0 tokens' sources and rows (idempotent: both listing events call it). */
  private discover(ctx: ChunkContext, log: IndexedLog, market: Address, up: Address, down: Address): void {
    ctx.spawn({ template: MARKET_TEMPLATE, address: market, createdBlock: log.blockNumber });
    for (const [side, token] of [up, down].entries()) {
      ctx.db.query("INSERT INTO side_token (token, market, side, epoch, created_block) VALUES (?, ?, ?, 0, ?) ON CONFLICT DO NOTHING").run(token, market, side, log.blockNumber);
      ctx.db.query("INSERT INTO epoch (market, side, epoch, token, rest, claim) VALUES (?, ?, 0, ?, '0', '0') ON CONFLICT DO NOTHING").run(market, side, token);
      ctx.spawn({ template: TOKEN_TEMPLATE, address: token, createdBlock: log.blockNumber, args: { market, side, epoch: 0 } });
    }
    ctx.db.query("INSERT INTO pos_fold (market, block) VALUES (?, ?) ON CONFLICT DO NOTHING").run(market, log.blockNumber - 1);
  }

  private onVault({ eventName, args, log }: DecodedEvent, ctx: ChunkContext): TradeEvent | null {
    const put = ctx.db.query(
      "INSERT INTO burn (block_number, log_index, ts, tx_hash, kind, contract, account, eth, burned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
    );
    if (eventName === "Deposited") {
      put.run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, "deposit", log.address, low(args.from), big(args.amount).toString(), null);
      return null;
    }
    put.run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, "burn", log.address, low(args.caller), big(args.ethSpent).toString(), big(args.burned).toString());
    return { kind: "burn", market: log.address, actor: low(args.caller), eth: big(args.ethSpent), tokens: big(args.burned), data: { burner: low(args.burner), minOut: args.minOut, floorOut: args.floorOut } };
  }

  // ---------- markets ----------

  private marketDef(): ContractDef {
    const h = (f: (ev: DecodedEvent, ctx: ChunkContext, s: FoldState) => TradeEvent | null | void): EventHandler => (ev, ctx) => {
      const market = ev.log.address;
      const s = this.loadState(ctx.db, market);
      const before = jsonText(stateValues(s));
      const out = f(ev, ctx, s);
      if (jsonText(stateValues(s)) !== before) this.saveState(ctx.db, market, ev.log, s);
      this.prev.set(market, { eventName: ev.eventName, args: ev.args, block: ev.log.blockNumber, logIndex: ev.log.logIndex });
      return out ?? null;
    };
    return {
      abi: marketAbi as Abi,
      handlers: {
        Seeded: h((ev, ctx, s) => this.onSeeded(ev, ctx, s)),
        Committed: h((ev, ctx, s) => this.onCommitted(ev, ctx, s)),
        ReferrerBound: h((ev, ctx) => this.onReferrerBound(ev, ctx)),
        Executed: h((ev, ctx, s) => this.onExecuted(ev, ctx, s)),
        Refunded: h((ev, ctx, s) => this.onRefunded(ev, ctx, s)),
        Quarantined: h((ev, ctx, s) => this.onQuarantined(ev, ctx, s)),
        Reclaimed: h((ev, ctx) => this.onReclaimed(ev, ctx)),
        FeesAccrued: h((ev, ctx, s) => this.onFeesAccrued(ev, ctx, s)),
        Credited: h(({ args }, _ctx, s) => {
          s.totalOwed += big(args.amount);
          // V4: an unmatured redeem's proof fee leaves escrow, back to its refundTo (Forced, or quarantined)
          if (num(args.reason) === CREDIT_PROOF_FEE_REFUND) s.escrow = sub(s.escrow, big(args.amount));
        }),
        Claimed: h(({ args, log }, _ctx, s) => {
          s.totalOwed = sub(s.totalOwed, big(args.amount));
          return { kind: "claim", market: log.address, actor: low(args.account), eth: big(args.amount), data: { to: low(args.to) } };
        }),
        Rebalanced: h((ev, ctx, s) => this.onRebalanced(ev, ctx, s)),
        ReadingSkipped: h((ev, ctx, s) => this.onSkipped(ev, ctx, s)),
        DeadPotSwept: h(({ args }, _ctx, s) => {
          s.accruedBurn += big(args.amount);
          // out of the pot: a redeem's Executed then sets both pots anyway; a forfeit slice's has no event that does
          const side = side01(args.side);
          s.pot[side] = sub(s.pot[side], big(args.amount));
        }),
        Donated: h(({ args, log }, _ctx, s) => {
          s.pot = [big(args.upPot), big(args.downPot)];
          return { kind: "donate", market: log.address, actor: low(args.from), side: side01(args.side), eth: big(args.amount) };
        }),
        FeesCollected: h(({ args, log }, ctx, s) => {
          s.accruedBurn = 0n;
          ctx.db
            .query("INSERT INTO burn (block_number, log_index, ts, tx_hash, kind, contract, account, eth, burned) VALUES (?, ?, ?, ?, 'collect', ?, NULL, ?, NULL) ON CONFLICT DO NOTHING")
            .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, log.address, big(args.amount).toString());
          return { kind: "collect", market: log.address, eth: big(args.amount) };
        }),
        Retired: h(({ args, log }, ctx, s) => {
          s.status = 1;
          s.retireTime = num(args.retireTime);
          // V4: the retire barrier's target, retireTime + 1
          this.proofDue(ctx, log, s.retireTime + 1, "retire", null, 0n);
          return { kind: "retire", market: log.address, data: { retireTime: num(args.retireTime) } };
        }),
        Relatched: h(({ args, log }, ctx, s) => {
          const time = num(args.time);
          // V4 (B2): the lost freeze reading re-latched the retire barrier; its loss joins the run; the new target
          if (this.kindOf(ctx.db, log.address) === 2) {
            this.loss(s, log.timestamp);
            this.proofDue(ctx, log, time + 1, "relatch", null, 0n);
          }
          return { kind: "relatch", market: log.address, data: { time, anchor: num(args.anchor) } };
        }),
        Frozen: h(({ args, log }, _ctx, s) => {
          s.status = 2;
          s.pot = [big(args.upPot), big(args.downPot)];
          return { kind: "freeze", market: log.address, data: { reason: num(args.reason) === 0 ? "retired" : "silent" } };
        }),
        EpochRolled: h((ev, ctx, s) => this.onRolled(ev, ctx, s)),
        Converted: h((ev, ctx) => this.onConverted(ev, ctx)),
        ProofFeesPaid: h((ev, ctx, s) => this.onProofFeesPaid(ev, ctx, s)),
        Forfeited: h((ev, ctx, s) => this.onForfeited(ev, ctx, s)),
      },
    };
  }

  /** The market event folded just before `log` in the same transaction frame, when it was `eventName`. */
  private prevOf(log: IndexedLog, eventName: string): Readonly<Record<string, unknown>> | null {
    const p = this.prev.get(log.address);
    return p && p.eventName === eventName && p.block === log.blockNumber && p.logIndex === log.logIndex - 1 ? p.args : null;
  }

  /** Market._lossRun on a Lost barrier at block time `now` (a new run starts then, C9), unless the run's freeze is due. */
  private loss(s: FoldState, now: number): void {
    const runStart = Number(s.cursor ?? 0n);
    const next = afterLoss({ lastLossAt: s.lastLossAt, runStart }, now);
    s.lastLossAt = next.lastLossAt;
    s.cursor = BigInt(next.runStart);
  }

  /** A target a V4 market waits on (proof_due): its second, its kind, the ticket and its value (exposure). */
  private proofDue(ctx: ChunkContext, log: IndexedLog, tau: number, kind: "ticket" | "retire" | "relatch", ticket: number | null, value: bigint): void {
    const m = ctx.db.query<{ kind: number | null; source: string }, [string]>("SELECT kind, source FROM market WHERE address = ?").get(log.address);
    if (m?.kind !== 2) return;
    ctx.db
      .query("INSERT INTO proof_due (block_number, log_index, market, oracle, tau, kind, ticket, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(log.blockNumber, log.logIndex, log.address, m.source, tau, kind, ticket, value.toString());
  }

  /**
   * V4: the reading of `tau` matured `tickets` tickets from the head; their fees (tickets × proofFee, each recorded at
   * its commit) leave escrow. A Credited(Prover) right before it means the poster was paid: `amount` beyond the fees
   * came from accrued burn (the retire barrier's fee). Without one the poster was a rejected account: the fees went to
   * burn (or nothing moved at all, amount 0).
   */
  private onProofFeesPaid({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const n = num(args.tickets);
    const amount = big(args.amount);
    const fee = this.ticketFee(ctx.db, log.address, s.head);
    const held = fee * BigInt(n);
    const credit = this.prevOf(log, "Credited");
    const credited = credit !== null && num(credit.reason) === CREDIT_PROVER;
    const fromBurn = credited ? sub(amount, held) : 0n;
    s.escrow = sub(s.escrow, held);
    if (credited) s.accruedBurn = sub(s.accruedBurn, fromBurn);
    else s.accruedBurn += held;
    ctx.db
      .query(
        `INSERT INTO prover_earnings (block_number, log_index, ts, tx_hash, market, tau, poster, tickets, amount, from_burn, credited)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, log.address, num(args.tau), low(args.poster), n, amount.toString(), fromBurn.toString(), credited ? 1 : 0);
    return { kind: "prove", market: log.address, actor: low(args.poster), eth: amount, data: { tau: num(args.tau), tickets: n, fromBurn, credited } };
  }

  /** The proof fee ticket `id` paid at its commit (every matured ticket paid the market's one fee). */
  private ticketFee(db: Database, market: string, id: number): bigint {
    const r = db.query<{ proof_fee: string | null }, [string, number]>("SELECT proof_fee FROM ticket WHERE market = ? AND id = ?").get(market, id);
    if (r?.proof_fee && r.proof_fee !== "0") return BigInt(r.proof_fee);
    const m = db.query<{ proof_fee: string | null }, [string]>("SELECT proof_fee FROM market WHERE address = ?").get(market);
    return m?.proof_fee ? BigInt(m.proof_fee) : 0n;
  }

  /**
   * V4: ticket `id` settled because its own target was Lost. A mint's slice and fee leave escrow (its Refunded takes
   * the rest of the gross). A redeem's fee leaves escrow; its slice of shares leaves escrowShares (current epoch) and the
   * side's supply (an old epoch's carried through the pools first), and their ETH (ethToBurn - proofFee) leaves the
   * pot. All of ethToBurn accrues to burn. The loss joins the run (Market._lossRun, at the loss's block time).
   */
  private onForfeited({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const id = num(args.id);
    const ethToBurn = big(args.ethToBurn);
    const fs = big(args.sharesForfeited);
    const fee = big(args.proofFee);
    const t = ctx.db
      .query<{ kind: number; side: number; owner: string; refund_to: string; epoch: number; commit_time: number }, [string, number]>(
        "SELECT kind, side, owner, refund_to, epoch, commit_time FROM ticket WHERE market = ? AND id = ?",
      )
      .get(log.address, id);
    const kind = t?.kind ?? 0;
    const side = side01(t?.side ?? 0);
    s.accruedBurn += ethToBurn;
    if (kind === 0) s.escrow = sub(s.escrow, ethToBurn);
    else {
      s.escrow = sub(s.escrow, fee);
      let units = fs;
      if (t && t.epoch === s.epoch[side]) s.escrowShares[side] = sub(s.escrowShares[side], fs);
      else if (t) units = this.carryPools(ctx.db, log, side, t.epoch, s.epoch[side], fs) ?? fs;
      s.supply[side] = sub(s.supply[side], units);
      s.pot[side] = sub(s.pot[side], sub(ethToBurn, fee));
      // the slice leaves its owner's position for no ETH: a realized loss of its basis
      if (t && fs > 0n) this.posEvent(ctx.db, log, 0, { kind: "redeem", side, epoch: t.epoch, account: low(t.owner), shares: fs, eth: 0n });
    }
    this.loss(s, log.timestamp);
    ctx.db.query("UPDATE ticket SET forfeit_eth = ?, forfeit_shares = ? WHERE market = ? AND id = ?").run(ethToBurn.toString(), fs.toString(), log.address, id);
    ctx.db
      .query(
        `INSERT INTO forfeit (block_number, log_index, ts, tx_hash, market, ticket, kind, side, owner, refund_to, eth_to_burn, shares_forfeited, proof_fee, mode)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT DO NOTHING`,
      )
      .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, log.address, id, kind, side, low(t?.owner ?? ZERO), low(t?.refund_to ?? ZERO), ethToBurn.toString(), fs.toString(), fee.toString());
    return {
      kind: "forfeit",
      market: log.address,
      actor: low(t?.refund_to ?? ZERO),
      side,
      ticket: BigInt(id),
      eth: ethToBurn,
      ...(fs > 0n ? { tokens: fs } : {}),
      data: { kind: kind === 0 ? "mint" : "redeem", proofFee: fee, sharesForfeited: fs },
    };
  }

  private onSeeded({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const dust = big(args.dust);
    s.pot = [dust, dust];
    s.lastTickWad = big(args.tickWad);
    s.lastTime = num(args.time);
    s.lastObs = num(args.obs);
    // V4: the loss run's start (cursor) and lastLossAt are 0 from the seed on
    if (this.kindOf(ctx.db, log.address) === 2) {
      s.cursor = 0n;
      s.lastLossAt = 0;
    }
    ctx.db.query("UPDATE market SET dust = COALESCE(dust, ?) WHERE address = ?").run(dust.toString(), log.address);
    this.reading(ctx.db, log, { kind: "seed", time: s.lastTime, obs: s.lastObs, tick_wad: s.lastTickWad.toString(), up_pot: dust.toString(), down_pot: dust.toString() });
    return { kind: "seed", market: log.address, data: { tickWad: s.lastTickWad, time: s.lastTime, obs: s.lastObs, dust } };
  }

  private onCommitted({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const info = args.info as Record<string, unknown>;
    const id = num(args.id);
    const kind = num(info.kind);
    const side = side01(info.side);
    const amount = big(info.amount);
    const epoch = num(info.epoch);
    const referrer = low(info.referrer);
    // V4: the proof fee rode on the commit (0 on Pool and Feed markets and while Frozen)
    const fee = info.fee === undefined ? 0n : big(info.fee);
    ctx.db
      .query(
        `INSERT INTO ticket (market, id, kind, side, owner, recipient, refund_to, referrer, amount, value, epoch, commit_time, anchor, commit_block, commit_log,
           commit_tx, commit_ts, status, proof_fee) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        log.address,
        id,
        kind,
        side,
        low(args.owner),
        low(args.recipient),
        low(info.refundTo),
        referrer === ZERO ? null : referrer,
        amount.toString(),
        big(info.value).toString(),
        epoch,
        num(info.commitTime),
        num(info.anchor),
        log.blockNumber,
        log.logIndex,
        log.transactionHash,
        log.timestamp,
        fee.toString(),
      );
    s.tail = Math.max(s.tail, id + 1);
    s.escrow += fee;
    if (kind === 0) s.escrow += amount;
    else if (epoch === s.epoch[side]) s.escrowShares[side] += amount;
    // V4: the ticket's target, commitTime + 1 (a Frozen commit's never applies, so it is due nobody)
    if (fee > 0n) this.proofDue(ctx, log, num(info.commitTime) + 1, "ticket", id, big(info.value));
    return {
      kind: "commit",
      market: log.address,
      actor: low(args.recipient),
      side,
      ticket: BigInt(id),
      ...(kind === 0 ? { eth: amount } : { tokens: amount }),
      data: {
        kind: kind === 0 ? "mint" : "redeem",
        owner: low(args.owner),
        value: big(info.value),
        epoch,
        commitTime: num(info.commitTime),
        refundTo: low(info.refundTo),
        ...(fee > 0n ? { proofFee: fee } : {}),
      },
    };
  }

  private onReferrerBound({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    ctx.db
      .query("INSERT INTO referral (market, recipient, referrer, block_number, log_index, ts, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(log.address, low(args.recipient), low(args.referrer), log.blockNumber, log.logIndex, log.timestamp, log.transactionHash);
    return null;
  }

  private ticket(db: Database, market: string, id: number) {
    return db
      .query<{ kind: number; side: number; owner: string; recipient: string; refund_to: string; amount: string; epoch: number; commit_time: number }, [string, number]>(
        "SELECT kind, side, owner, recipient, refund_to, amount, epoch, commit_time FROM ticket WHERE market = ? AND id = ?",
      )
      .get(market, id);
  }

  private settle(db: Database, log: IndexedLog, id: number, status: string, cols: Record<string, string | number | null>): void {
    const keys = Object.keys(cols);
    db.query(
      `UPDATE ticket SET status = ?, settled_block = ?, settled_log = ?, settled_tx = ?, settled_ts = ?${keys.map((k) => `, ${k} = ?`).join("")} WHERE market = ? AND id = ?`,
    ).run(status, log.blockNumber, log.logIndex, log.transactionHash, log.timestamp, ...keys.map((k) => cols[k]!), log.address, id);
  }

  private onExecuted({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const e = args.execution as Record<string, unknown>;
    const id = num(args.id);
    const kind = num(e.kind);
    const side = side01(e.side);
    const shares = big(e.shares);
    const gross = big(e.gross);
    const net = big(e.net);
    const fillEpoch = num(e.epoch);
    const t = this.ticket(ctx.db, log.address, id);
    this.settle(ctx.db, log, id, "filled", {
      shares: shares.toString(),
      gross: gross.toString(),
      fee: big(e.fee).toString(),
      net: net.toString(),
      nav_e36: big(e.navE36).toString(),
      reading_time: num(e.readingTime),
      fill_epoch: fillEpoch,
      forced: e.forced ? 1 : 0,
      beneficiary: low(args.beneficiary),
    });
    s.pot = [big(e.upPot), big(e.downPot)];
    s.head = Math.max(s.head, id + 1);
    if (kind === 0) {
      s.escrow = sub(s.escrow, gross);
      s.supply[side] += shares;
      this.posEvent(ctx.db, log, 0, { kind: "mint", side, epoch: fillEpoch, account: low(args.recipient), shares, eth: gross });
    } else {
      const epoch = t?.epoch ?? fillEpoch;
      const amount = t ? BigInt(t.amount) : shares;
      if (epoch === s.epoch[side]) s.escrowShares[side] = sub(s.escrowShares[side], amount);
      else this.carryPools(ctx.db, log, side, epoch, s.epoch[side], amount);
      s.supply[side] = sub(s.supply[side], shares);
      if (t) this.posEvent(ctx.db, log, 0, { kind: "redeem", side, epoch, account: low(t.owner), shares: amount, eth: net });
    }
    return {
      kind: kind === 0 ? "buy" : "sell",
      market: log.address,
      actor: low(args.recipient),
      side,
      tokens: shares,
      eth: kind === 0 ? gross : net,
      ticket: BigInt(id),
      data: { gross, fee: big(e.fee), net, navE36: big(e.navE36), readingTime: num(e.readingTime), forced: !!e.forced, beneficiary: low(args.beneficiary), epoch: fillEpoch },
    };
  }

  private onRefunded({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const id = num(args.id);
    const reason = num(args.reason);
    const amount = big(args.amount);
    const to = low(args.to);
    const t = this.ticket(ctx.db, log.address, id);
    // V4: a Forfeited right before it: the ticket's own target was Lost (ReadingLost), or Lost at a due loss-run
    // freeze (Unmatured: ForcedLost); either way it is a lost ticket, refunded less its forfeit
    const forfeited = this.prevOf(log, "Forfeited");
    const lost = reason === READING_LOST || (forfeited !== null && num(forfeited.id) === id);
    if (forfeited !== null && num(forfeited.id) === id) {
      ctx.db
        .query("UPDATE forfeit SET mode = ? WHERE market = ? AND ticket = ? AND block_number = ?")
        .run(reason === READING_LOST ? "lost" : "forced_lost", log.address, id, log.blockNumber);
    }
    this.settle(ctx.db, log, id, lost ? "lost" : "refunded", { refund_reason: reason, refunded_to: to, refund_amount: amount.toString() });
    s.head = Math.max(s.head, id + 1);
    const side = side01(t?.side ?? 0);
    const mint = (t?.kind ?? 0) === 0;
    if (mint) s.escrow = sub(s.escrow, amount);
    else {
      if (t!.epoch === s.epoch[side]) s.escrowShares[side] = sub(s.escrowShares[side], amount);
      // the shares come back from custody: to refundTo, so the basis follows them when that is someone else
      if (low(t!.owner) !== to) this.posEvent(ctx.db, log, 0, { kind: "transfer", side, epoch: t!.epoch, account: low(t!.owner), other: to, shares: amount });
    }
    return {
      kind: "refund",
      market: log.address,
      actor: to,
      side,
      ticket: BigInt(id),
      ...(mint ? { eth: amount } : { tokens: amount }),
      data: { reason: REFUND_REASONS[reason] ?? `reason ${reason}`, kind: mint ? "mint" : "redeem" },
    };
  }

  /**
   * A ticket whose settlement reverted: its gross (and a V4 unmatured ticket's fee) owed back, a redeem's shares held for
   * reclaim. V4: a quarantine in Lost or ForcedLost mode came after Market._lossRun, which the advance runs before the
   * settlement, so the loss joins the run here as a Forfeited's would (a quarantine forfeits nothing, so none is
   * emitted). Such a ticket is the one a quarantine finds unmatured (commitTime ≥ lastTime) while the market is not
   * Frozen: a matured one settles Normal, and an unmatured one in a Frozen market settles Forced.
   */
  private onQuarantined({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const id = num(args.id);
    const amount = big(args.amount);
    const side = side01(args.side);
    const t = this.ticket(ctx.db, log.address, id);
    if (t && s.status !== 2 && t.commit_time >= s.lastTime && this.kindOf(ctx.db, log.address) === 2) this.loss(s, log.timestamp);
    this.settle(ctx.db, log, id, "quarantined", { error_selector: String(args.errorSelector), refunded_to: low(args.to), refund_amount: amount.toString() });
    s.head = Math.max(s.head, id + 1);
    // V4: an unmatured mint's proof fee is owed back with its gross (the quarantine's credit is gross + fee)
    const credit = num(args.kind) === 0 ? this.prevOf(log, "Credited") : null;
    const fee = credit !== null && num(credit.reason) === CREDIT_QUARANTINED ? sub(big(credit.amount), amount) : 0n;
    if (num(args.kind) === 0) s.escrow = sub(s.escrow, amount + fee);
    else if ((t?.epoch ?? s.epoch[side]) === s.epoch[side]) s.escrowShares[side] = sub(s.escrowShares[side], amount);
    return { kind: "quarantine", market: log.address, actor: low(args.to), side, ticket: BigInt(id), data: { kind: num(args.kind) === 0 ? "mint" : "redeem", amount, errorSelector: args.errorSelector } };
  }

  private onReclaimed({ args, log }: DecodedEvent, ctx: ChunkContext): TradeEvent {
    const id = num(args.id);
    const to = low(args.to);
    const shares = big(args.shares);
    const side = side01(args.side);
    const t = this.ticket(ctx.db, log.address, id);
    ctx.db
      .query("UPDATE ticket SET reclaimed_block = ?, reclaimed_tx = ?, reclaimed_to = ?, reclaimed_shares = ? WHERE market = ? AND id = ?")
      .run(log.blockNumber, log.transactionHash, to, shares.toString(), log.address, id);
    if (t && low(t.owner) !== to) this.posEvent(ctx.db, log, 0, { kind: "transfer", side, epoch: t.epoch, account: low(t.owner), other: to, shares });
    return { kind: "reclaim", market: log.address, actor: to, side, tokens: shares, ticket: BigInt(id) };
  }

  private onFeesAccrued({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): null {
    const f = args.split as Record<string, unknown>;
    const id = num(args.id);
    const referrer = low(args.referrer);
    const v = (k: string) => big(f[k]);
    ctx.db
      .query(
        `INSERT INTO fee (block_number, log_index, ts, market, ticket, kind, side, referrer, fee, to_own_pot, to_other_pot, burn, bounty_share, executor_bounty,
           referrer_amount, mech_to_burn) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        log.blockNumber,
        log.logIndex,
        log.timestamp,
        log.address,
        id,
        num(f.kind),
        num(f.side),
        referrer === ZERO ? null : referrer,
        ...["fee", "toOwnPot", "toOtherPot", "burn", "bountyShare", "executorBounty", "referrerAmount", "mechToBurn"].map((k) => v(k).toString()),
      );
    s.accruedBurn += v("burn") + sub(v("bountyShare"), v("executorBounty")) + v("mechToBurn");
    if (referrer !== ZERO && v("referrerAmount") > 0n) {
      const t = this.ticket(ctx.db, log.address, id);
      ctx.db
        .query("INSERT INTO referral_hit (block_number, log_index, ts, tx_hash, market, ticket, referrer, funder, deposit, fee) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(log.blockNumber, log.logIndex, log.timestamp, log.transactionHash, log.address, id, referrer, t ? low(t.recipient) : ZERO, t?.amount ?? "0", v("referrerAmount").toString());
    }
    return null;
  }

  private onRebalanced({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const time = num(args.time);
    const paid = big(args.paid);
    const upWins = !!args.upWins;
    s.lastTickWad = big(args.tickWad);
    if (time > s.lastTime) s.lastTime = time;
    s.lastObs = num(args.obs);
    if (this.kindOf(ctx.db, log.address) === 1) s.cursor = feedCursor(big(args.roundId));
    s.pot = [big(args.upPot), big(args.downPot)];
    s.readings++;
    this.reading(ctx.db, log, {
      kind: "rebalance",
      time,
      obs: s.lastObs,
      round_id: big(args.roundId).toString(),
      tick_wad: s.lastTickWad.toString(),
      du_wad: big(args.duWad).toString(),
      up_wins: upWins ? 1 : 0,
      paid: paid.toString(),
      up_pot: s.pot[0].toString(),
      down_pot: s.pot[1].toString(),
    });
    return {
      kind: paid > 0n ? "rebalance" : "reanchor",
      market: log.address,
      eth: paid,
      data: { from: upWins ? 1 : 0, to: upWins ? 0 : 1, paid, tickWad: s.lastTickWad, duWad: big(args.duWad), time, obs: s.lastObs, roundId: big(args.roundId) },
    };
  }

  private onSkipped({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    if (this.kindOf(ctx.db, log.address) === 1) s.cursor = feedCursor(big(args.roundId));
    this.reading(ctx.db, log, { kind: "skip", round_id: big(args.roundId).toString(), skip_reason: num(args.reason) });
    return { kind: "skip", market: log.address, data: { roundId: big(args.roundId), reason: ["older", "invalid", "held", "empty phases"][num(args.reason)] ?? num(args.reason) } };
  }

  private onRolled({ args, log }: DecodedEvent, ctx: ChunkContext, s: FoldState): TradeEvent {
    const side = side01(args.side);
    const epoch = num(args.epoch);
    const token = low(args.token);
    const rest = big(args.rest);
    const claim = big(args.claim);
    s.epoch[side] = epoch;
    s.supply[side] = claim;
    s.escrowShares[side] = 0n;
    this.setPool(ctx.db, log, side, epoch - 1, rest, claim);
    ctx.db.query("INSERT INTO epoch (market, side, epoch, token, rest, claim) VALUES (?, ?, ?, ?, '0', '0') ON CONFLICT DO NOTHING").run(log.address, side, epoch, token);
    ctx.db.query("INSERT INTO side_token (token, market, side, epoch, created_block) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").run(token, log.address, side, epoch, log.blockNumber);
    ctx.spawn({ template: TOKEN_TEMPLATE, address: token, createdBlock: log.blockNumber, args: { market: log.address, side, epoch } });
    return { kind: "roll", market: log.address, side, data: { epoch, token, rest, claim } };
  }

  private onConverted({ args, log }: DecodedEvent, ctx: ChunkContext): TradeEvent {
    const side = side01(args.side);
    const from = num(args.fromEpoch);
    const to = num(args.toEpoch);
    const amount = big(args.amount);
    const shares = big(args.shares);
    this.carryPools(ctx.db, log, side, from, to, amount);
    this.posEvent(ctx.db, log, 0, { kind: "convert", side, epoch: from, toEpoch: to, account: low(args.account), shares: amount, toShares: shares });
    return { kind: "convert", market: log.address, actor: low(args.account), side, tokens: amount, data: { fromEpoch: from, toEpoch: to, amount, shares } };
  }

  // ---------- side tokens ----------

  private onTransfer({ args, log }: DecodedEvent, ctx: ChunkContext): null {
    const token = log.address;
    const from = low(args.from);
    const to = low(args.to);
    const amount = big(args.amount);
    ctx.db
      .query("INSERT INTO token_transfer (block_number, log_index, token, sender, receiver, amount) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(log.blockNumber, log.logIndex, token, from, to, amount.toString());
    this.moveBalance(ctx.db, token, from, -amount);
    this.moveBalance(ctx.db, token, to, amount);
    const t = ctx.db
      .query<{ market: string; side: number; epoch: number }, [string]>("SELECT market, side, epoch FROM side_token WHERE token = ?")
      .get(token);
    // mints, burns and moves into or out of the market's custody are the mint, redeem and refund events' (pnl.ts)
    if (t && from !== ZERO && to !== ZERO && from !== t.market && to !== t.market && from !== to && amount > 0n) {
      this.posEvent(ctx.db, log, 0, { kind: "transfer", side: side01(t.side), epoch: t.epoch, account: from, other: to, shares: amount }, t.market);
    }
    return null;
  }

  private moveBalance(db: Database, token: string, account: string, delta: bigint): void {
    const row = db.query<{ amount: string }, [string, string]>("SELECT amount FROM balance WHERE token = ? AND account = ?").get(token, account);
    const next = BigInt(row?.amount ?? "0") + delta;
    if (next === 0n) db.query("DELETE FROM balance WHERE token = ? AND account = ?").run(token, account);
    else db.query("INSERT INTO balance (token, account, amount) VALUES (?, ?, ?) ON CONFLICT (token, account) DO UPDATE SET amount = excluded.amount").run(token, account, next.toString());
  }

  // ---------- helpers ----------

  private kindOf(db: Database, market: string): number | null {
    return db.query<{ kind: number | null }, [string]>("SELECT kind FROM market WHERE address = ?").get(market)?.kind ?? null;
  }

  private reading(db: Database, log: IndexedLog, r: Record<string, string | number | null>): void {
    const keys = Object.keys(r);
    db.query(
      `INSERT INTO reading (market, block_number, log_index, ts, ${keys.join(", ")}) VALUES (?, ?, ?, ?, ${keys.map(() => "?").join(", ")}) ON CONFLICT DO NOTHING`,
    ).run(log.address, log.blockNumber, log.logIndex, log.timestamp, ...keys.map((k) => r[k]!));
  }

  private posEvent(
    db: Database,
    log: IndexedLog,
    seq: number,
    e: { kind: string; side: 0 | 1; epoch: number; account: string; other?: string; toEpoch?: number; shares: bigint; toShares?: bigint; eth?: bigint },
    market: string = log.address,
  ): void {
    db.query(
      `INSERT INTO pos_event (market, block_number, log_index, seq, ts, tx_hash, kind, side, epoch, account, other, to_epoch, shares, to_shares, eth)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    ).run(
      market,
      log.blockNumber,
      log.logIndex,
      seq,
      log.timestamp,
      log.transactionHash,
      e.kind,
      e.side,
      e.epoch,
      e.account,
      e.other ?? null,
      e.toEpoch ?? null,
      e.shares.toString(),
      e.toShares?.toString() ?? null,
      e.eth?.toString() ?? null,
    );
  }

  private setPool(db: Database, log: IndexedLog, side: number, epoch: number, rest: bigint, claim: bigint): void {
    db.query("INSERT INTO epoch_log (market, side, epoch, block_number, log_index, rest, claim) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").run(
      log.address,
      side,
      epoch,
      log.blockNumber,
      log.logIndex,
      rest.toString(),
      claim.toString(),
    );
    db.query("UPDATE epoch SET rest = ?, claim = ? WHERE market = ? AND side = ? AND epoch = ?").run(rest.toString(), claim.toString(), log.address, side, epoch);
  }

  /**
   * A conversion through the pools of epochs [from, to) (convert, a redeem of an older epoch at its execution, or a
   * forfeit slice of one). Returns the units it carries into `to`, or null when the indexer cannot tell.
   */
  private carryPools(db: Database, log: IndexedLog, side: number, from: number, to: number, amount: bigint): bigint | null {
    if (from >= to) return amount;
    const rows = db
      .query<{ epoch: number; rest: string; claim: string }, [string, number, number, number]>(
        "SELECT epoch, rest, claim FROM epoch WHERE market = ? AND side = ? AND epoch >= ? AND epoch < ? ORDER BY epoch",
      )
      .all(log.address, side, from, to);
    if (rows.length !== to - from) return null; // an epoch the indexer never saw roll: leave the pools as they are
    let out;
    try {
      out = convertThrough(amount, rows.map((r) => ({ rest: BigInt(r.rest), claim: BigInt(r.claim) })));
    } catch {
      return null; // more than a pool holds: the fold started late; state() reads stay the reference
    }
    out.pools.forEach((p, i) => this.setPool(db, log, side, rows[i]!.epoch, p.rest, p.claim));
    return out.shares;
  }

  private loadState(db: Database, market: string): FoldState {
    const row = db.query<StateRow, [string]>(`SELECT ${STATE_COLUMNS} FROM market_state WHERE market = ?`).get(market);
    return row ? stateOf(row) : freshState();
  }

  private saveState(db: Database, market: string, log: IndexedLog, s: FoldState): void {
    const vals = stateValues(s);
    db.query(
      `INSERT INTO market_state_log (market, block_number, log_index, ts, ${STATE_COLUMNS}) VALUES (?, ?, ?, ?, ${vals.map(() => "?").join(", ")})
       ON CONFLICT (market, block_number, log_index) DO UPDATE SET ${STATE_COLUMNS.split(", ")
         .map((c) => `${c} = excluded.${c}`)
         .join(", ")}`,
    ).run(market, log.blockNumber, log.logIndex, log.timestamp, ...vals);
    this.writeCurrent(db, market);
  }

  /** market_state from the newest snapshot, with NAV and liveness once the market's params are known. */
  private writeCurrent(db: Database, market: string): void {
    const row = db
      .query<StateRow & { block_number: number; log_index: number; ts: number }, [string]>(
        `SELECT block_number, log_index, ts, ${STATE_COLUMNS} FROM market_state_log WHERE market = ? ORDER BY block_number DESC, log_index DESC LIMIT 1`,
      )
      .get(market);
    if (!row) {
      db.query("DELETE FROM market_state WHERE market = ?").run(market);
      return;
    }
    const s = stateOf(row);
    const meta = db.query<MarketMeta, [string]>("SELECT kind, virtual_shares, virtual_assets, min_live_supply FROM market WHERE address = ?").get(market);
    let nav: [string | null, string | null] = [null, null];
    let live: [number | null, number | null] = [null, null];
    if (meta?.virtual_shares && meta.virtual_assets && meta.min_live_supply) {
      const v = BigInt(meta.virtual_shares);
      const a = BigInt(meta.virtual_assets);
      const min = BigInt(meta.min_live_supply);
      nav = [navE36(s.pot[0], s.supply[0], v, a).toString(), navE36(s.pot[1], s.supply[1], v, a).toString()];
      live = [s.supply[0] >= min ? 1 : 0, s.supply[1] >= min ? 1 : 0];
    }
    const vals = stateValues(s);
    db.query(
      `INSERT INTO market_state (market, block_number, log_index, ts, ${STATE_COLUMNS}, up_nav_e36, down_nav_e36, up_live, down_live)
       VALUES (?, ?, ?, ?, ${vals.map(() => "?").join(", ")}, ?, ?, ?, ?)
       ON CONFLICT (market) DO UPDATE SET block_number = excluded.block_number, log_index = excluded.log_index, ts = excluded.ts, ${STATE_COLUMNS.split(", ")
         .map((c) => `${c} = excluded.${c}`)
         .join(", ")}, up_nav_e36 = excluded.up_nav_e36, down_nav_e36 = excluded.down_nav_e36, up_live = excluded.up_live, down_live = excluded.down_live`,
    ).run(market, row.block_number, row.log_index, row.ts, ...vals, nav[0], nav[1], live[0], live[1]);
  }

  // ---------- refresh: the immutables a handler cannot read ----------

  /**
   * Reads each new market's params() (and a Pool coin's decimals). A market whose read fails is skipped with its error
   * recorded (metaFailures) and retried with a back-off, so it never holds back the markets after it; the refresh
   * throws once at the end, naming the failures, for the engine's log.
   */
  async refresh(ctx: RefreshContext): Promise<void> {
    // Elysium: the signers of the rounds posted since (each failure retried with a back-off, never holding back the rest)
    const unsigned = await this.recoverSigners(ctx);
    const todo = ctx.db
      .query<{ address: string; kind: number | null; coin: string | null; source: string | null; meta_tries: number }, [number, number]>(
        "SELECT address, kind, coin, source, meta_tries FROM market WHERE meta_at IS NULL AND (meta_retry_at IS NULL OR meta_retry_at <= ?) ORDER BY meta_tries, created_block LIMIT ?",
      )
      .all(ctx.now, this.metaPerRefresh);
    const failed: string[] = [];
    for (const m of todo) {
      try {
        const raw = await ethCall(ctx.upstream, m.address as Address, encodeFunctionData({ abi: marketAbi, functionName: "params" }));
        const p = decodeFunctionResult({ abi: marketAbi, functionName: "params", data: raw });
        let decimals: number | null = null;
        // V4: the clone's proof fee (config()) and the pool's key (the oracle's key(), unless V4StateRoots gave it)
        let proofFee: string | null = null;
        let key: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string } | null = null;
        if (m.kind === 2) {
          const c = decodeFunctionResult({ abi: marketAbi, functionName: "config", data: await ethCall(ctx.upstream, m.address as Address, encodeFunctionData({ abi: marketAbi, functionName: "config" })) });
          proofFee = c.proofFee.toString();
          const known = ctx.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM v4_pool WHERE oracle = ?").get(String(m.source))?.n ?? 0;
          if (m.source && known === 0) {
            key = decodeFunctionResult({ abi: v4PoolOracleAbi, functionName: "key", data: await ethCall(ctx.upstream, m.source as Address, encodeFunctionData({ abi: v4PoolOracleAbi, functionName: "key" })) });
          }
        }
        if (m.kind !== 1 && m.coin) {
          const d = await ethCall(ctx.upstream, m.coin as Address, encodeFunctionData({ abi: ERC20_DECIMALS, functionName: "decimals" })).catch(() => null);
          decimals = d && d !== "0x" ? Number(decodeFunctionResult({ abi: ERC20_DECIMALS, functionName: "decimals", data: d })) : null;
        }
        ctx.db.transaction(() => {
          ctx.db
            .query(
              "UPDATE market SET dust = ?, virtual_shares = ?, virtual_assets = ?, min_live_supply = ?, coin_decimals = ?, meta_at = ?, meta_error = NULL WHERE address = ?",
            )
            .run(p.dust.toString(), p.virtualShares.toString(), p.virtualAssets.toString(), p.minLiveSupply.toString(), decimals, ctx.now, m.address);
          if (proofFee !== null) ctx.db.query("UPDATE market SET proof_fee = ? WHERE address = ?").run(proofFee, m.address);
          if (key && m.source) {
            const k = { currency0: low(key.currency0), currency1: low(key.currency1), fee: num(key.fee), tickSpacing: num(key.tickSpacing), hooks: low(key.hooks) };
            ctx.db
              .query("INSERT INTO v4_pool (oracle, pool_id, currency0, currency1, fee, tick_spacing, hooks, block_number) VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT DO NOTHING")
              .run(m.source, v4PoolId(k as never).toLowerCase(), k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks);
          }
          this.writeCurrent(ctx.db, m.address);
        })();
      } catch (err) {
        const why = err instanceof Error ? err.message.slice(0, 300) : String(err);
        const retryAt = ctx.now + Math.min(META_RETRY_MAX_MS, META_RETRY_MS * 2 ** m.meta_tries);
        ctx.db.query("UPDATE market SET meta_error = ?, meta_tries = meta_tries + 1, meta_retry_at = ? WHERE address = ?").run(why, retryAt, m.address);
        failed.push(`${m.address}: ${why}`);
      }
    }
    if (failed.length) throw new Error(`metadata of ${failed.length} market(s) not read, retried later: ${failed.join("; ").slice(0, 600)}`);
    if (unsigned.length) throw new Error(`the signers of ${unsigned.length} relayed round(s) not read, retried later: ${unsigned.join("; ").slice(0, 600)}`);
  }

  /** Markets whose metadata read keeps failing (each retried with a back-off), for the box to alert on. */
  metaFailures(db: Database): { market: string; error: string; tries: number }[] {
    return db
      .query<{ address: string; meta_error: string; meta_tries: number }, []>("SELECT address, meta_error, meta_tries FROM market WHERE meta_at IS NULL AND meta_error IS NOT NULL")
      .all()
      .map((r) => ({ market: r.address, error: r.meta_error, tries: r.meta_tries }));
  }

  // ---------- the position fold ----------

  afterChunk(ctx: { readonly db: Database }): void {
    const db = ctx.db;
    this.pruneLogs(db);
    const markets = db
      .query<{ market: string; block: number }, []>("SELECT f.market, f.block FROM pos_fold f JOIN market m ON m.address = f.market")
      .all();
    if (markets.length === 0) return;
    const book = this.book(db);
    for (const { market, block } of markets) {
      const mark = this.watermark(db, market);
      if (mark === null || mark <= block) continue;
      this.foldRange(db, book, market, block, mark);
      db.query("UPDATE pos_fold SET block = ? WHERE market = ?").run(mark, market);
    }
  }

  /**
   * Drop snapshot rows (market_state_log, epoch_log) more than `stateLogBlocks` below the lowest Sagitta cursor, but
   * each market's (and each epoch pool's) newest row at or below that height: a rollback goes at most the engine's
   * maxRollback below a cursor, and restores the newest row at or below its fork point. Runs once the height has
   * moved by a tenth of the window, so a backfill does not rescan the logs every chunk.
   */
  private pruneLogs(db: Database): void {
    const floor = db.query<{ c: number | null }, []>("SELECT MIN(block) AS c FROM cursor WHERE source LIKE 'sagitta%'").get()?.c ?? null;
    if (floor === null) return;
    const h = floor - this.stateLogBlocks;
    if (h <= 0 || h < this.prunedTo + Math.max(1, Math.floor(this.stateLogBlocks / 10))) return;
    db.query(
      `DELETE FROM market_state_log WHERE block_number < ?1 AND EXISTS (SELECT 1 FROM market_state_log n WHERE n.market = market_state_log.market
         AND n.block_number <= ?1 AND (n.block_number, n.log_index) > (market_state_log.block_number, market_state_log.log_index))`,
    ).run(h);
    db.query(
      `DELETE FROM epoch_log WHERE block_number < ?1 AND EXISTS (SELECT 1 FROM epoch_log n WHERE n.market = epoch_log.market AND n.side = epoch_log.side
         AND n.epoch = epoch_log.epoch AND n.block_number <= ?1 AND (n.block_number, n.log_index) > (epoch_log.block_number, epoch_log.log_index))`,
    ).run(h);
    this.prunedTo = h;
  }

  /** The block every source of `market` (the market and each of its tokens) has reached. */
  private watermark(db: Database, market: string): number | null {
    const tokens = db.query<{ token: string }, [string]>("SELECT token FROM side_token WHERE market = ?").all(market);
    const ids = [marketSourceId(market), ...tokens.map((t) => tokenSourceId(t.token))];
    const row = db
      .query<{ n: number; c: number | null }, string[]>(`SELECT COUNT(*) AS n, MIN(block) AS c FROM cursor WHERE source IN (${ids.map(() => "?").join(", ")})`)
      .get(...ids);
    return row && row.n === ids.length ? row.c : null;
  }

  private book(db: Database): PositionBook {
    return new PositionBook({ dedupe: false, exclude: this.exclude, store: sqlStore(db) });
  }

  private foldRange(db: Database, book: PositionBook, market: string, after: number, upTo: number): void {
    const rows = db
      .query<PosEventRow, [string, number, number]>(
        "SELECT * FROM pos_event WHERE market = ? AND block_number > ? AND block_number <= ? ORDER BY block_number, log_index, seq",
      )
      .all(market, after, upTo);
    for (const r of rows) {
      const realized = this.applyEvent(db, book, r);
      realized.forEach((x, i) => putRealized(db, r, i, x));
    }
  }

  private applyEvent(db: Database, book: PositionBook, r: PosEventRow): Realized[] {
    const id = `${r.tx_hash}:${r.log_index}:${r.seq}`;
    const side = side01(r.side);
    const m = bookMarket(r.market, r.epoch);
    const shares = BigInt(r.shares);
    if (r.kind === "mint" || r.kind === "redeem") {
      return book.apply({ kind: r.kind, id, ts: r.ts, account: r.account, market: m, side, shares, eth: BigInt(r.eth ?? "0") } as PositionEvent);
    }
    if (r.kind === "transfer") return book.apply({ kind: "transfer", id, ts: r.ts, from: r.account, to: r.other!, market: m, side, shares });
    // convert: the basis moves from one epoch to the next, unrealized (a gift to oneself in new units)
    if (this.exclude.includes(r.account) || shares <= 0n) return [];
    const store = sqlStore(db);
    const src = store.get(positionKey(r.account, m, side)) ?? emptyPosition(r.account, m, side);
    const toShares = BigInt(r.to_shares ?? "0");
    if (toShares <= 0n) {
      // the hops rounded the amount to nothing: the shares are gone for no ETH, a realized loss of their whole basis
      const { position, disposal: d } = removeShares(src, shares, 0n, r.ts);
      store.set(positionKey(r.account, m, side), position);
      if (d.cost <= 0n) return [];
      return [{ id, ts: r.ts, account: position.account, market: m, side, kind: "redeem", shares: d.shares, cost: d.cost, out: 0n, gain: -d.cost, ret: -1, holdS: d.holdS }];
    }
    const { position, disposal } = removeShares(src, shares, null, r.ts);
    store.set(positionKey(r.account, m, side), position);
    const to = bookMarket(r.market, r.to_epoch ?? r.epoch + 1);
    const dst = store.get(positionKey(r.account, to, side)) ?? emptyPosition(r.account, to, side);
    let costed = shares > 0n ? (toShares * disposal.shares) / shares : 0n;
    if (costed === 0n && disposal.cost > 0n) costed = toShares;
    const next = addShares(dst, toShares, disposal.cost, r.ts, toShares - costed);
    store.set(positionKey(r.account, to, side), dst.shares === 0n && src.opened > 0 ? { ...next, opened: src.opened } : next);
    return [];
  }

  // ---------- reorgs ----------

  rollback(db: Database, forkPoint: number): void {
    this.events.rollback(db, forkPoint);
    const f = forkPoint;
    const touched = (sql: string) => db.query<{ market: string }, [number]>(sql).all(f).map((r) => r.market);
    const replay = new Set(touched("SELECT DISTINCT market FROM pos_event WHERE block_number > ?"));
    const states = new Set(touched("SELECT DISTINCT market FROM market_state_log WHERE block_number > ?"));
    const pools = db
      .query<{ market: string; side: number; epoch: number }, [number]>("SELECT DISTINCT market, side, epoch FROM epoch_log WHERE block_number > ?")
      .all(f);

    // balances: undo each transfer above the fork, newest first
    const transfers = db
      .query<{ token: string; sender: string; receiver: string; amount: string }, [number]>(
        "SELECT token, sender, receiver, amount FROM token_transfer WHERE block_number > ? ORDER BY block_number DESC, log_index DESC",
      )
      .all(f);
    for (const t of transfers) {
      this.moveBalance(db, t.token, t.sender, BigInt(t.amount));
      this.moveBalance(db, t.token, t.receiver, -BigInt(t.amount));
    }
    for (const table of [
      "token_transfer",
      "pos_event",
      "market_state_log",
      "epoch_log",
      "fee",
      "referral_hit",
      "referral",
      "burn",
      "reading",
      "registry_log",
      "v4_pool",
      "v4_reading",
      "v4_root",
      "proof_due",
      "prover_earnings",
      "forfeit",
      "vault_log",
      "grid_fee",
      "relayed_feed",
      "relayed_round",
      "pool_feed",
    ]) {
      db.query(`DELETE FROM ${table} WHERE block_number > ?`).run(f);
    }
    // tickets: committed above the fork go; settled or reclaimed above it go back to how they stood
    db.query("DELETE FROM ticket WHERE commit_block > ?").run(f);
    db.query(
      `UPDATE ticket SET status = 'pending', settled_block = NULL, settled_log = NULL, settled_tx = NULL, settled_ts = NULL, shares = NULL, gross = NULL, fee = NULL,
         net = NULL, nav_e36 = NULL, reading_time = NULL, fill_epoch = NULL, forced = NULL, beneficiary = NULL, refund_reason = NULL, refunded_to = NULL,
         refund_amount = NULL, error_selector = NULL, forfeit_eth = NULL, forfeit_shares = NULL WHERE settled_block > ?`,
    ).run(f);
    db.query("UPDATE ticket SET reclaimed_block = NULL, reclaimed_tx = NULL, reclaimed_to = NULL, reclaimed_shares = NULL WHERE reclaimed_block > ?").run(f);
    // markets listed above the fork go with everything of theirs
    const dead = touched("SELECT address AS market FROM market WHERE created_block > ?");
    for (const m of dead) {
      for (const [table, col] of [
        ["market_state", "market"],
        ["position", "market"],
        ["realized", "market"],
        ["pos_fold", "market"],
        ["epoch", "market"],
        ["ticket", "market"],
      ] as const) {
        db.query(`DELETE FROM ${table} WHERE ${col} = ?`).run(m);
      }
      states.delete(m);
      replay.delete(m);
    }
    db.query("DELETE FROM side_token WHERE created_block > ?").run(f);
    db.query("DELETE FROM epoch WHERE NOT EXISTS (SELECT 1 FROM side_token s WHERE s.token = epoch.token)").run();
    db.query("DELETE FROM market WHERE created_block > ?").run(f);
    for (const p of pools) {
      const last = db
        .query<{ rest: string; claim: string }, [string, number, number]>(
          "SELECT rest, claim FROM epoch_log WHERE market = ? AND side = ? AND epoch = ? ORDER BY block_number DESC, log_index DESC LIMIT 1",
        )
        .get(p.market, p.side, p.epoch);
      db.query("UPDATE epoch SET rest = ?, claim = ? WHERE market = ? AND side = ? AND epoch = ?").run(last?.rest ?? "0", last?.claim ?? "0", p.market, p.side, p.epoch);
    }
    for (const m of states) this.writeCurrent(db, m);

    // positions: replay every market that had position events above the fork, up to where it stood
    db.query("UPDATE pos_fold SET block = ? WHERE block > ?").run(f, f);
    const book = this.book(db);
    for (const m of replay) {
      db.query("DELETE FROM position WHERE market = ?").run(m);
      db.query("DELETE FROM realized WHERE market = ?").run(m);
      const created = db.query<{ created_block: number }, [string]>("SELECT created_block FROM market WHERE address = ?").get(m)?.created_block ?? 0;
      const upTo = db.query<{ block: number }, [string]>("SELECT block FROM pos_fold WHERE market = ?").get(m)?.block ?? f;
      this.foldRange(db, book, m, created - 1, upTo);
    }
  }
}

const ERC20_DECIMALS = [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] }] as const;

type PosEventRow = {
  market: string;
  block_number: number;
  log_index: number;
  seq: number;
  ts: number;
  tx_hash: string;
  kind: "mint" | "redeem" | "transfer" | "convert";
  side: number;
  epoch: number;
  account: string;
  other: string | null;
  to_epoch: number | null;
  shares: string;
  to_shares: string | null;
  eth: string | null;
};

function putRealized(db: Database, r: PosEventRow, i: number, x: Realized): void {
  const { epoch } = parseBookMarket(x.market);
  db.query(
    `INSERT INTO realized (market, block_number, log_index, seq, ts, tx_hash, side, epoch, account, kind, shares, cost, out, gain, sign, ret, hold_s)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).run(
    r.market,
    r.block_number,
    r.log_index,
    r.seq * 16 + i,
    x.ts,
    r.tx_hash,
    x.side,
    epoch,
    x.account,
    x.kind,
    x.shares.toString(),
    x.cost.toString(),
    x.out.toString(),
    x.gain.toString(),
    x.gain > 0n ? 1 : x.gain < 0n ? -1 : 0,
    Number.isFinite(x.ret) ? x.ret : 0,
    x.holdS,
  );
}

type PositionRow = {
  market: string;
  side: number;
  epoch: number;
  account: string;
  shares: string;
  unbased: string;
  cost: string;
  paid_in: string;
  paid_out: string;
  realized: string;
  opened: number;
  first: number;
  last: number;
  n: number;
};

export function positionOf(r: PositionRow): Position & { epoch: number; base: string } {
  return {
    account: r.account,
    market: bookMarket(r.market, r.epoch),
    base: r.market,
    epoch: r.epoch,
    side: side01(r.side),
    shares: BigInt(r.shares),
    unbased: BigInt(r.unbased),
    cost: BigInt(r.cost),
    paidIn: BigInt(r.paid_in),
    paidOut: BigInt(r.paid_out),
    realized: BigInt(r.realized),
    opened: r.opened,
    first: r.first,
    last: r.last,
    n: r.n,
  };
}

/** PositionBook's store over the position table: the book's keys are positionKey(account, bookMarket, side). */
function sqlStore(db: Database): PositionStore {
  return {
    get(key) {
      const [m, side, account] = splitKey(key);
      const { market, epoch } = parseBookMarket(m);
      const row = db
        .query<PositionRow, [string, number, number, string]>("SELECT * FROM position WHERE market = ? AND side = ? AND epoch = ? AND account = ?")
        .get(market, side, epoch, account);
      return row ? positionOf(row) : undefined;
    },
    set(_key, p) {
      const { market, epoch } = parseBookMarket(p.market);
      db.query(
        `INSERT INTO position (market, side, epoch, account, shares, unbased, cost, paid_in, paid_out, realized, opened, first, last, n)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (market, side, epoch, account) DO UPDATE SET shares = excluded.shares, unbased = excluded.unbased, cost = excluded.cost,
           paid_in = excluded.paid_in, paid_out = excluded.paid_out, realized = excluded.realized, opened = excluded.opened, first = excluded.first,
           last = excluded.last, n = excluded.n`,
      ).run(
        market,
        p.side,
        epoch,
        p.account,
        p.shares.toString(),
        p.unbased.toString(),
        p.cost.toString(),
        p.paidIn.toString(),
        p.paidOut.toString(),
        p.realized.toString(),
        p.opened,
        p.first,
        p.last,
        p.n,
      );
    },
    *values() {
      for (const r of db.query<PositionRow, []>("SELECT * FROM position").all()) yield positionOf(r);
    },
  };
}

/** positionKey's `<market>:<side>:<account>`, where the market may carry `#<epoch>`. */
function splitKey(key: string): [string, number, string] {
  const a = key.lastIndexOf(":");
  const b = key.lastIndexOf(":", a - 1);
  return [key.slice(0, b), Number(key.slice(b + 1, a)), key.slice(a + 1)];
}
