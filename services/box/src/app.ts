// Wires one box process: the database, RPC routing, alerts, the keeper, backups, and the API server with its
// nightly jobs. main.ts runs it with the real environment, cli.ts uses the core without the server, and the tests
// run it against fake upstreams on localhost.

import type { Database } from "bun:sqlite";
import { INFRA, SAGITTA } from "@sagitta/config";
import { ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { proofsDue, watchSourceId } from "@sagitta/indexer";
import { HYPE_USD, short, type HeaderAdapter } from "@sagitta/sdk";
import { Alerts } from "./alerts/alerts";
import { Healthchecks } from "./alerts/healthchecks";
import type { AlertText } from "./alerts/format";
import { AlertNames } from "./alerts/names";
import { type TelegramOptions, TelegramSender } from "./alerts/telegram";
import { Gate } from "./api/gate";
import { healthHandler } from "./api/health";
import { NO_STORE } from "./api/http";
import { ApiKeys, keyRoutes } from "./api/keys";
import { Memo } from "./api/memo";
import { clientIp, WindowLimiter } from "./api/ratelimit";
import { Router } from "./api/router";
import { sessionRoutes, type SiteTokens, siteSessions } from "./api/session";
import { Backups } from "./backup/snapshot";
import { type BoxConfig, closedOnly, indexerDbPath, relayPosters, relayRuns, siteHostsServed } from "./config";
import { elysiumRecord, sdkDeployment, v4MarketFactory } from "./deployment";
import { BOX_MIGRATIONS, Kv, pruneKeeperRounds, pruneSpentChallenges } from "./db/schema";
import { migrate, openDatabase } from "./db/sqlite";
import { BURN_LANE, burnChores } from "./keeper/burn";
import { sdkChain } from "./keeper/chain";
import { chainHeadChore, keeperBalanceChore, peerSilent, peerWatchChore } from "./keeper/chores";
import { FeeLift } from "./keeper/lift";
import { ChoreRegistry, type ChoreContext, KeeperLoop, SEND_LANE, type Signer } from "./keeper/loop";
import { forfeitWatchChore } from "./keeper/makewhole";
import { proverFeesChore, SpendCap } from "./keeper/spend";
import { NEW_MARKET_POLL_MS, PROVE_FETCH_LANE, PROVE_MARKETS_LANE, PROVE_WATCH_LANE, PROVER_LANE, proverChores, proveWatchChore } from "./keeper/prover";
import { BlockTimes, liveProverChain } from "./keeper/v4chain";
import { ponsHooksChore, quoteSquatChore } from "./keeper/watch";
import { governanceWatchId, indexedLogs, indexerStore, type IndexerStore } from "./indexed";
import { MarketDirectory } from "./keeper/markets";
import { KeySigner } from "./keeper/signer";
import { liveSweepChain, sweepChore } from "./keeper/sweep";
import { marketChores, registrySource } from "./keeper/work";
import { liveRelayChain, RELAY_LANE, RELAYED_POST_GAS, relayChores } from "./keeper/relay";
import { Sentinel, sentinelWatchChore } from "./keeper/sentinel";
import { liveWatchChain, watchdogChores } from "./keeper/watchdog";
import { poolWatchChores } from "./keeper/watchdog-pool";
import { LedgerReader } from "./signer/pumpswap";
import { issuerReader, sqliteSupplyBook, sqliteTimeBook } from "./signer/actions";
import { liveElysiumReads, RegistryMarkets, SAFE_HEAD_LAG as RELAY_SAFE_LAG } from "./signer/chain";
import { SignerClient } from "./signer/client";
import { fetchCandleAt } from "./signer/hyperliquid";
import { bindRpc as bindSolanaRpc } from "./rpc/solana";
import { governanceChore } from "./keeper/governance";
import { liveListingChain } from "./listings/chain";
import { DEFAULT_LISTINGS_POLICY, floorOf, LISTINGS_LANE, listingChores, pullTargetOf, stockWatchChore } from "./listings/chores";
import { relayedSignerSet } from "./sagitta/module";
import { createLogger, errorMessage, type Logger } from "./log";
import type { BoxDeps, BoxModule } from "./module";
import { RpcClient, type RpcClientOptions } from "./rpc/client";
import { isSolanaUpstreamFault } from "./rpc/errors";
import { houseOfRecord } from "./sagitta/v4";
import { bindRpc } from "./rpc/logs";
import { boxChain } from "./rpc/viem";
import { Scheduler } from "./sched";
import type { Secret } from "./secret";
import { loadAppBuild } from "./site/files";
import { closedFront, describeSite, hostOf, siteHandler } from "./site/front";
import { loadLanding } from "./site/landing";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface CoreOptions {
  modules?: readonly BoxModule[];
  log?: Logger;
  /** Replaces fetch for every outbound call (tests point it at fakes; production leaves it unset). */
  fetch?: FetchLike;
  /** The keeper's signer. Default: a KeySigner on KEEPER_PRIVATE_KEY when it is set, else none. */
  signer?: Signer | null;
  /** The sentinel's own sender (tests), else a KeySigner on `sentinelKey`, else none: its fires page instead. */
  sentinel?: Signer | null;
  /** The sentinel's key (sentinel.key, the keeper box's systemd credential), read by main.ts. */
  sentinelKey?: Secret | null;
  /** Run backups in a Bun Worker. Default true. */
  backupInWorker?: boolean;
  rpcOptions?: Partial<Omit<RpcClientOptions, "userAgent" | "log">>;
  telegramOptions?: Partial<Omit<TelegramOptions, "userAgent" | "log">>;
  /**
   * Rehearsals only (services/box/scripts/rehearse-elysium.ts): the headers the prover builds proofs on, in place of the
   * node's own (an anvil fork's headers carry no state root; scripts/lib/fork-proof.ts). Never set on a box.
   */
  proverHeaders?: HeaderAdapter;
  /**
   * Rehearsals only: the keeper loop's clock (its chores' schedules, the burn's windows), set to follow an anvil fork whose
   * time has been moved ahead. Default Date.now.
   */
  now?: () => number;
}

export interface Core {
  deps: BoxDeps;
  keeper: KeeperLoop;
  /** The keeper's market list (null without a deployment and a keeper address). */
  directory: MarketDirectory | null;
  /** The V4MarketFactory's market list (null without v4 contracts on this chain). */
  v4Directory: MarketDirectory | null;
  /** The indexer's store as the keeper reads it (read-only), or null without a deployment. */
  indexer: IndexerStore | null;
  /** The keeper's signer (a KeySigner on KEEPER_PRIVATE_KEY), or null. */
  signer: Signer | null;
  backups: Backups;
  telegram: TelegramSender | null;
  modules: readonly BoxModule[];
  close(): Promise<void>;
}

/**
 * The start-up alert: what this box runs, and the new deployment record when the Registry changed since the last start
 * (a redeploy: the indexer then rebuilds its history, and the governance watch may meet addresses the old record lacked).
 */
export function startAlert(config: Pick<BoxConfig, "revision" | "role" | "keeper" | "deployment">, previousRegistry: string | null): AlertText {
  const role = config.role === "api" ? "the API box" : "the keeper box";
  const keeper = config.keeper.enabled ? `keeper ${config.keeper.role}${config.keeper.dryRun ? ", dry run" : ""}` : "keeper off";
  const now = config.deployment?.core.registry ?? null;
  return {
    headline: `the box restarted on revision ${config.revision.slice(0, 12)}`,
    what:
      previousRegistry && now
        ? `It runs as ${role} (${keeper}) on a new deployment record: Registry ${short(previousRegistry)} before, ${short(now)} now. The indexer rebuilds its history from the new record.`
        : `It runs as ${role} (${keeper}).`,
    users: "A restart takes seconds; nothing is lost.",
    todo: "No action needed after a deploy. Several of these within minutes mean a crash loop: read the box's log.",
  };
}

/** Everything but the HTTP server and the schedules. */
export function buildCore(config: BoxConfig, o: CoreOptions = {}): Core {
  const modules = o.modules ?? [];
  const log = o.log ?? createLogger({ level: config.logLevel });
  const fetchOpt = o.fetch ? { fetch: o.fetch } : {};
  const db = openDatabase(config.dbPath);
  migrate(db, "box", BOX_MIGRATIONS);
  for (const m of modules) if (m.migrations?.length) migrate(db, m.name, m.migrations);
  const kv = new Kv(db);

  const rpc = new RpcClient(config.upstreams, { userAgent: config.userAgent, log: log.child("rpc"), ...fetchOpt, ...o.rpcOptions });
  const telegram = config.telegram
    ? new TelegramSender(config.telegram, { log: log.child("telegram"), userAgent: config.userAgent, ...fetchOpt, ...o.telegramOptions })
    : null;
  // the indexer module writes indexer.sqlite beside box.sqlite; the keeper reads its rows, read-only (and the alerts
  // read market tickers from it)
  const store = config.deployment ? indexerStore(indexerDbPath(config)) : null;
  const names = new AlertNames({
    network: config.network,
    chain: config.chain,
    deployment: config.deployment,
    watch: config.governanceWatch,
    keeper: config.keeper.address,
    peer: config.keeper.peerAddress,
    indexer: store ? () => store.db() : null,
    // Elysium: the SignerSet, named and decoded with its own ABI (its setGuardian and pause share the Registry's
    // selectors, so the governance alerts would otherwise read them as Registry calls)
    signerSet: relayedSignerSet(config),
  });
  const alerts = new Alerts({ log: log.child("alerts"), telegram, label: config.network, names });
  const healthchecks = new Healthchecks(config.healthchecks, { log: log.child("healthchecks"), userAgent: config.userAgent, ...fetchOpt });
  const limiter = new WindowLimiter({ windowMs: config.chainReads.windowMs, max: config.chainReads.maxPerWindow });
  const deps: BoxDeps = { config, db, kv, rpc, log, alerts, healthchecks, memo: new Memo(), limiter };

  const backups = new Backups({ config, kv, log: log.child("backup"), alerts, healthchecks, inWorker: o.backupInWorker ?? true });

  const keeperRpc = bindRpc(rpc, "keeper");
  let directory: MarketDirectory | null = null;
  // the send lane (retire, execute, collect-fees, claim): its own short cadence and the gas cap as a rolling 60 s budget
  const registry = new ChoreRegistry().lane({ name: SEND_LANE, loopMs: config.keeper.sendLoopMs, roundGasCap: config.keeper.roundGasCap }).register(chainHeadChore());
  const api = config.role === "api";
  if (config.keeper.address) registry.register(keeperBalanceChore(config.keeper.address, config.keeper.minBalanceWei));
  // both keys need funding (design §7.1): each box also watches the other box's keeper
  if (config.keeper.peerAddress) {
    registry.register(keeperBalanceChore(config.keeper.peerAddress, config.keeper.minBalanceWei, { name: "peer-balance", who: "the other box's keeper" }));
    // the standby's alarms page only while the keeper box looks silent (its nonce has not moved while work was due)
    if (config.keeper.role === "standby") registry.register(peerWatchChore(config.keeper.peerAddress));
  }
  const escalate = (ctx: ChoreContext) => config.keeper.role === "primary" || peerSilent(ctx);
  const house = [config.keeper.address, config.keeper.peerAddress].filter((a): a is `0x${string}` => !!a);
  let v4Directory: MarketDirectory | null = null;
  // on Elysium (config.ts relayRuns), every factory version's markets from the Registry's MarketRegistered events: one
  // scan in the box's sqlite that the market chores share with the relay, the watchdog, the stock watch and the listings,
  // so a version the timelock adds later is executed, retired, collected and claimed as the record's own factory is
  const relayed = config.elysium.deployment;
  const elysiumMarkets = config.deployment && relayed && relayRuns(config) ? new RegistryMarkets(db, { registry: relayed.registry, fromBlock: relayed.fromBlock }) : null;
  // the scan read on toward the safe head at most every 10 s, whichever chore asks first (a new market's first ticket
  // waits FEED_LAG before it needs a round)
  let scannedAt = Number.NEGATIVE_INFINITY;
  const scanMarkets = async (ctx: ChoreContext, markets: RegistryMarkets): Promise<RegistryMarkets> => {
    if (ctx.now() - scannedAt >= 10_000) {
      const head = Number(BigInt(await ctx.rpc.call<`0x${string}`>("eth_blockNumber", [], { signal: ctx.signal })));
      await markets.refresh(ctx.rpc, head - RELAY_SAFE_LAG, ctx.signal);
      scannedAt = ctx.now();
    }
    return markets;
  };
  if (config.deployment && config.keeper.address) {
    // the market chores (keeper/work.ts): the markets from the indexer's store, else the factory's logs; the chain is the
    // box's own (Elysium on every production box, config.ts `chain`)
    const deployment = sdkDeployment(config.deployment, INFRA.multicall3);
    const chain = boxChain(config);
    const k = config.keeper;
    // V4StateRoots and its PoolManager (the burn's proven pool prices on both chains), and the V4MarketFactory: on
    // Robinhood Chain with its own market directory, on Elysium the record's version 2 (Montra coins), whose markets
    // come from the Registry's scan (elysiumMarkets) like every other version's
    const v4 = config.deployment.v4;
    const v4Factory = v4MarketFactory(config.deployment);
    const v4FactoryAddress = v4Factory?.factory ?? v4?.factory ?? null;
    directory = new MarketDirectory({ factory: deployment.core.factory, registry: deployment.core.registry, fromBlock: k.marketsFromBlock, indexerDb: store });
    // the V4MarketFactory's markets: the indexer's Registry rows under its own factory, else its own MarketCreated logs
    if (v4Factory) v4Directory = new MarketDirectory({ factory: v4Factory.factory, registry: deployment.core.registry, fromBlock: k.marketsFromBlock, indexerDb: store, kvKey: "keeper.markets.v4" });
    const v4Dir = v4Directory;
    // on Elysium, the Registry's scan (elysiumMarkets, above) as a second source of markets
    registry.register(
      ...marketChores({
        deployment,
        directory,
        ...(elysiumMarkets ? { sources: [registrySource(elysiumMarkets, RELAY_SAFE_LAG)] } : {}),
        chain: (ctx) => sdkChain({ rpc: ctx.rpc, bulk: ctx.bulkRpc, deployment, chain, signal: ctx.signal }),
        ...(v4Dir && v4Factory ? { extra: [{ directory: v4Dir, chain: (ctx: ChoreContext) => sdkChain({ rpc: ctx.rpc, bulk: ctx.bulkRpc, deployment, chain, signal: ctx.signal, factory: v4Factory.factory }) }] } : {}),
        policy: {
          keeper: k.address!,
          requireProfit: k.requireProfit,
          marginBps: k.marginBps,
          maxTickets: k.maxTickets,
          maxSends: k.maxSends,
          minClaimWei: k.minClaimWei,
          minCollectWei: k.minCollectWei,
          feedTicketWei: k.feedTicketWei,
          waiverBudgetWei: k.waiverBudgetWei,
          // every Feed market on this line reads a relayed feed: its execute's bounty pays for the round's post too
          postGas: RELAYED_POST_GAS,
          // the standby's retires, executes and fee collections wait for its delay (keeper/work.ts)
          ...(k.role === "standby" ? { standbyDelayMs: k.standby.execMs } : {}),
        },
      }),
    );
    // the treasury sweep and the standby's top-up (keeper/sweep.ts): the keeper box alone, never the API box's standby
    if (config.sweep.enabled && config.role === "keeper" && k.role === "primary") {
      const safe = deployment.governance.safe;
      const dirs = [directory, ...(v4Dir ? [v4Dir] : [])];
      registry.register(
        sweepChore({
          keeper: k.address!,
          peer: k.peerAddress,
          treasury: config.treasury ?? safe,
          allowed: [safe, ...(config.treasury ? [config.treasury] : [])],
          floatWei: config.sweep.floatWei,
          minWei: config.sweep.minWei,
          topUpLowWei: config.sweep.topUpLowWei,
          topUpTargetWei: config.sweep.topUpTargetWei,
          keepWei: k.minBalanceWei,
          chain: (ctx) =>
            liveSweepChain({
              rpc: ctx.rpc,
              signal: ctx.signal,
              keeperChain: sdkChain({ rpc: ctx.rpc, bulk: ctx.bulkRpc, deployment, chain, signal: ctx.signal }),
              markets: [...new Set([...dirs.flatMap((d) => d.list(ctx.kv)), ...(elysiumMarkets?.markets() ?? [])])],
              deployment,
              burnVault: deployment.core.burnVault,
            }),
        }),
      );
    }
    // the lanes on proven pool prices (design §7): the burn on V4StateRoots, wherever the record has it; beside a
    // V4MarketFactory also the v4 markets' prover, its alarm and the make-whole check (on Elysium, Montra coins' markets
    // and $SAGITTA's own, from the Registry's scan; on Robinhood Chain, the factory's directory)
    if (v4) {
      const v4Deployment = { ...deployment, stateRoots: v4.stateRoots };
      const times = new BlockTimes();
      const deep = config.upstreams.some((u) => u.name === "pinax");
      // the prover's reads at their own priority: each upstream holds a share back for them (rpc/limiter.ts), so the
      // indexer's backfill after a restart cannot starve a proof due within seconds
      const proverRpc = bindRpc(rpc, "prover");
      const proverChain = (ctx: ChoreContext) =>
        liveProverChain({
          rpc: ctx.rpc,
          proverRpc,
          chain,
          stateRoots: v4.stateRoots,
          poolManager: v4.poolManager,
          signal: ctx.signal,
          times,
          prefer: config.prover.prefer,
          deepUpstream: deep ? "pinax" : null,
          ...(o.proverHeaders ? { headers: o.proverHeaders } : {}),
        });
      // Robinhood Chain: the V4MarketFactory's directory; Elysium: the Registry's V4 markets (version 2), the scan the
      // market chores and the relay refresh (the prover's own prove-markets finds a new one within seconds meanwhile)
      const v4Markets = (ctx: ChoreContext) => (v4Dir ? v4Dir.list(ctx.kv) : elysiumMarkets && v4FactoryAddress ? elysiumMarkets.v4Markets() : []);
      // one net-spend cap for the prover's posts and the burn lane's grid posts (it pages once)
      const netCap = config.prover.netCapWei ? new SpendCap("net", config.prover.netCapWei) : null;
      // one last-chance lift and base-fee alarm for both lanes (keeper/lift.ts): it pages once
      const lift = new FeeLift({ ceilingWei: config.prover.maxFeeWei, multipleBps: config.prover.lift?.multipleBps ?? 0, maxWei: config.prover.lift?.maxWei ?? 0n });
      const liftLane = config.prover.lift ? { liftMaxFeeWei: config.prover.lift.maxWei } : {};
      // the income credited to this box's keeper, for the caps' net (keeper/spend.ts): the proof fees on the v4
      // markets and the BurnVault's grid fees
      if (config.prover.enabled || config.burn.enabled) {
        registry.register(proverFeesChore({ keeper: k.address!, markets: config.prover.enabled ? v4Markets : () => [], burnVault: config.burn.enabled ? deployment.core.burnVault : null }));
      }
      // config.ts turns the prover on only beside a V4MarketFactory
      if (config.prover.enabled && v4FactoryAddress) {
        registry.lane({ name: PROVER_LANE, loopMs: config.prover.loopMs, roundGasCap: config.prover.gasCap, capWindowMs: 60_000, maxFeeWei: config.prover.maxFeeWei, ...liftLane });
        // the fetches in a lane of their own: never behind a post, an estimate or the signer's queue
        registry.lane({ name: PROVE_FETCH_LANE, loopMs: 250 });
        registry.lane({ name: PROVE_WATCH_LANE, loopMs: 2_000 });
        // new markets from the factory's nonce, in a lane of its own: a slow scan never holds a post
        registry.lane({ name: PROVE_MARKETS_LANE, loopMs: NEW_MARKET_POLL_MS });
        const { prove, fetch, markets: newMarkets } = proverChores({
          deployment: v4Deployment,
          markets: v4Markets,
          chain: proverChain,
          keeper: k.address!,
          role: k.role,
          standbyMs: k.standby.proveMs,
          order: config.prover.order,
          loopMs: config.prover.loopMs,
          deep,
          v4Factory: v4FactoryAddress,
          netCap,
          maxFeeWei: config.prover.maxFeeWei,
          lift,
        });
        registry.register(
          prove,
          fetch,
          newMarkets,
          proveWatchChore({
            role: k.role,
            healthchecks,
            escalate,
            // where this box runs the indexer: its v4 targets, unproven, on markets not Frozen
            indexed: store
              ? (fromTau, toTau) => {
                  const db = store.db();
                  if (!db) return [];
                  try {
                    const frozen = new Set(db.query<{ market: string }, []>("SELECT market FROM market_state WHERE status = 2").all().map((r) => r.market));
                    return proofsDue(db, { sinceTau: fromTau, limit: 2_000 })
                      .filter((d) => d.tau <= toTau && !d.posted && !frozen.has(d.market))
                      .map((d) => ({ oracle: d.oracle, tau: d.tau }));
                  } catch {
                    return [];
                  }
                }
              : null,
          }),
        );
      }
      if (config.burn.enabled) {
        registry.lane({ name: BURN_LANE, loopMs: 1_000, roundGasCap: config.keeper.roundGasCap, maxFeeWei: config.prover.maxFeeWei, ...liftLane });
        registry.register(
          ...burnChores({
            deployment: v4Deployment,
            burnVault: deployment.core.burnVault,
            chain: proverChain,
            keeper: k.address!,
            role: k.role,
            standbyMs: k.standby.burnMs,
            minWei: config.burn.minWei,
            // the switch-on's market (none on launch day, when sagitta.json holds the token alone); the lane itself
            // waits on the vault: it does nothing until the timelock has set its token, price source and burner
            houseMarket: houseOfRecord(config.network, SAGITTA)?.market ?? null,
            deep,
            gridCapWei: config.prover.gridCapWei,
            netCap,
            maxFeeWei: config.prover.maxFeeWei,
            lift,
          }),
        );
      }
      if (v4Dir || (elysiumMarkets && v4FactoryAddress)) registry.register(forfeitWatchChore({ markets: v4Markets, fromBlock: k.marketsFromBlock, house, escalate }));
    }
    // the relay (keeper/relay.ts), the watchdog, the sentinel and the stock watch, on Elysium once its record is deployed
    // and is the relay's deployment (config.ts relayRuns); off on the Robinhood Chain tests' chains
    const ed = config.elysium.deployment;
    if (ed && relayRuns(config)) {
      const relayChain = chain;
      const signerClient = new SignerClient({ socket: config.elysium.signerSocket });
      // every factory version's markets by the feed they read, from the Registry's MarketRegistered events, read on
      // toward the safe head at most every 10 s: the one scan the market chores and the listings read too (above)
      const registered = elysiumMarkets!;
      const feedMarkets = async (ctx: ChoreContext): Promise<Map<`0x${string}`, `0x${string}`[]>> => (await scanMarkets(ctx, registered)).feeds();
      // the memecoin pool feeds the Registry listed (PoolFeedListed), from the same scan: each one's origin and pool
      const poolFeeds = async (ctx: ChoreContext) => (await scanMarkets(ctx, registered)).poolFeeds();
      // the HYPE/USD display feed: the record's, else the SignerSet's predicted feed once it has code
      let hypeFeed: `0x${string}` | null = ed.hypeUsd;
      let hypeAskedAt = Number.NEGATIVE_INFINITY;
      const hypeUsd = async (ctx: ChoreContext): Promise<`0x${string}` | null> => {
        if (hypeFeed || ctx.now() - hypeAskedAt < 600_000) return hypeFeed;
        hypeAskedAt = ctx.now();
        const reads = liveElysiumReads({ rpc: ctx.rpc, chain: relayChain, markets: null }).signerSet!;
        const feed = await reads.predictFeed(ed.signerSet, HYPE_USD.source, HYPE_USD.decimals, HYPE_USD.description, ctx.signal);
        const code = await ctx.rpc.call<`0x${string}`>("eth_getCode", [feed, "latest"], { signal: ctx.signal });
        if (code && code !== "0x") hypeFeed = feed;
        return hypeFeed;
      };
      registry.lane({ name: RELAY_LANE, loopMs: 2_000, roundGasCap: config.keeper.roundGasCap, capWindowMs: 60_000 });
      registry.register(
        ...relayChores({
          keeper: k.address!,
          role: k.role,
          signer: signerClient,
          chain: (ctx) => liveRelayChain({ rpc: ctx.rpc, chain: relayChain, signal: ctx.signal, multicall3: ELYSIUM_INFRA.multicall3 }),
          feedMarkets,
          hypeUsd,
          poolFeeds,
          lastChanceTipWei: config.elysium.tip.lastChanceWei,
        }),
      );
      const sentinelSigner = o.sentinel ?? (o.sentinelKey ? new KeySigner({ rpc: keeperRpc, chainId: config.chainId, key: o.sentinelKey, log: log.child("sentinel-signer"), alerts, stuckMs: config.keeper.stuckMs }) : null);
      const sentinel = new Sentinel({
        sender: sentinelSigner,
        address: sentinelSigner?.address ?? null,
        signerSet: ed.signerSet,
        dryRun: config.keeper.dryRun,
        log: log.child("sentinel"),
        alerts,
        reads: { call: (to, data, signal) => keeperRpc.call(`eth_call`, [{ to, data }, "latest"], { signal }) },
        tipWei: config.elysium.tip.lastChanceWei,
      });
      // the box holding the sentinel's key checks it before any fire needs it: the SignerSet names it, and its float
      if (sentinelSigner) registry.register(sentinelWatchChore({ signerSet: ed.signerSet, registry: ed.registry, address: sentinelSigner.address }));
      // the watchdog's Solana reads (a stock round's blockId time, the issuer's data), at the keeper's priority
      const solana = bindSolanaRpc(new RpcClient(config.solana.upstreams, { userAgent: config.userAgent, log: log.child("solana-rpc"), probeIntervalMs: 0, faults: isSolanaUpstreamFault, ...fetchOpt }), "keeper");
      const issuer = issuerReader(solana, { times: sqliteTimeBook(db), book: sqliteSupplyBook(db), walk: { fetchBudget: 1_000, timeMs: 60_000 } });
      const fetchFn = o.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
      registry.register(
        ...watchdogChores({
          role: k.role,
          sentinel,
          signer: signerClient,
          pause: config.elysium.watchdogPause,
          chain: (ctx) => liveWatchChain({ rpc: ctx.rpc, reads: liveElysiumReads({ rpc: ctx.rpc, chain: relayChain, markets: null }), signal: ctx.signal }),
          // every feed a market of any version reads, and the HYPE/USD feed, which none reads; the memecoin pool feeds
          // are the pool watchdog's (below)
          feeds: async (ctx) => {
            const out = new Map(await feedMarkets(ctx));
            for (const f of (await poolFeeds(ctx)).keys()) out.delete(f);
            const hype = await hypeUsd(ctx).catch(() => null);
            if (hype && !out.has(hype)) out.set(hype, []);
            return out;
          },
          // both boxes' keepers: config refuses a box with a peer that does not name it (config.ts relayPeerProblem)
          posters: relayPosters(config),
          chainId: config.elysium.chainId,
          fromBlock: ed.fromBlock,
          issuer,
          hype: { candle: (atMs, signal) => fetchCandleAt(fetchFn, atMs, signal) },
        }),
      );
      // the memecoin pool rounds, every 5 s (keeper/watchdog-pool.ts): Solana's finalized ledger on its own reader,
      // Robinhood Chain on its own upstreams (config.ts rhOrigin) and the archive apart, at the keeper's priority
      const rhRpc = bindRpc(new RpcClient(config.rhOrigin.upstreams, { userAgent: config.userAgent, log: log.child("rh-rpc"), ...fetchOpt }), "keeper");
      const rhArchive = config.rhOrigin.archive ? bindRpc(new RpcClient([config.rhOrigin.archive], { userAgent: config.userAgent, log: log.child("rh-archive"), probeIntervalMs: 0, ...fetchOpt }), "keeper") : null;
      registry.lane({ name: "watchdog-pool", loopMs: 5_000 });
      registry.register(
        ...poolWatchChores({
          role: k.role,
          sentinel,
          signer: signerClient,
          pause: config.elysium.watchdogPause,
          chain: (ctx) => liveWatchChain({ rpc: ctx.rpc, reads: liveElysiumReads({ rpc: ctx.rpc, chain: relayChain, markets: null }), signal: ctx.signal }),
          feeds: feedMarkets,
          poolFeeds,
          elysium: (ctx) => liveElysiumReads({ rpc: ctx.rpc, chain: relayChain, markets: null, registry: ed.registry }),
          signerSet: ed.signerSet,
          posters: relayPosters(config),
          chainId: config.elysium.chainId,
          fromBlock: ed.fromBlock,
          sources: { solana: new LedgerReader(solana), robinhood: rhRpc, pons: null },
          archive: rhArchive,
        }),
      );
      // the listing floor's 10-minute watch (listings/chores.ts): the keeper box, where the sentinel's key is
      const jupiterKey = config.solana.jupiterKey?.reveal() ?? null;
      registry.register(
        stockWatchChore({
          role: k.role,
          deployment,
          chainId: config.chainId,
          dataDir: config.dataDir,
          // the deploy.sh target whose state directory holds the delistings this box writes (its alerts' `listings pull`)
          pullTarget: pullTargetOf(config.network, config.role === "keeper"),
          chain: (ctx) => liveListingChain({ rpc: ctx.rpc, chain: relayChain, registry: deployment.core.registry, timelock: deployment.core.timelock, factory: deployment.core.factory, signerSet: ed.signerSet, multicall3: ELYSIUM_INFRA.multicall3, signal: ctx.signal }),
          // every factory version's markets, from the relay's Registry scan
          markets: async (ctx) => [...new Set([...(await feedMarkets(ctx)).values()].flat())],
          floor: async (mints, signal) => floorOf({ ...(o.fetch ? { fetch: o.fetch } : {}), jupiterKey }, mints, BigInt(await solana.call<number>("getSlot", [{ commitment: "confirmed" }], { signal })), signal),
          sentinel,
        }),
      );
    }
    // the watches over contracts Sagitta does not control (keeper/watch.ts), on the API box (one copy of each alert):
    // Robinhood Chain's mainnet only, whose Pons stacks and Uniswap V3 factory they read (Elysium has neither)
    if (api && config.chain === "robinhood" && config.network === "mainnet") {
      const watchChain = (ctx: ChoreContext) => liveProverChain({ rpc: ctx.rpc, chain, stateRoots: (v4?.stateRoots ?? deployment.core.registry) as `0x${string}`, signal: ctx.signal, times: new BlockTimes() });
      registry.register(ponsHooksChore({ chain: watchChain }));
      const dirs = [directory, ...(v4Dir ? [v4Dir] : [])];
      registry.register(
        quoteSquatChore({
          chain: watchChain,
          markets: (ctx) => [...new Set(dirs.flatMap((d) => d.list(ctx.kv)))],
          registry: deployment.core.registry,
          timelock: deployment.core.timelock,
          chainId: config.chainId,
          dataDir: config.dataDir,
          ratio: config.squatRatio,
        }),
      );
    }
  } else {
    log.info("keeper: no market jobs", { why: config.deployment ? "no keeper address (KEEPER_ADDRESS or KEEPER_PRIVATE_KEY)" : "no deployment on this chain yet" });
  }
  // governance alerts: every scheduled, cancelled and executed timelock operation, role and delay changes, the Safe's
  // own changes (keeper/governance.ts), from the deployment record, else from WATCH_* during the setup's 72 h
  const watched = config.deployment
    ? { timelock: config.deployment.core.timelock, safe: config.deployment.governance.safe, registry: config.deployment.core.registry, burnVault: config.deployment.core.burnVault, fromBlock: config.keeper.marketsFromBlock }
    : config.governanceWatch;
  if (watched && api) {
    registry.register(
      governanceChore({
        ...watched,
        v4Factory: v4MarketFactory(config.deployment)?.factory ?? null,
        chainId: config.chainId,
        // a scheduled listable setFeed is checked by feed identity against the deployment's SignerSet, as the
        // listings check it (none known off Elysium: every listable setFeed is critical there)
        signerSet: relayedSignerSet(config),
        // the indexer's rows (the module watches the record's timelock and Safe); WATCH_* has no indexer
        indexed: store && config.deployment ? indexedLogs(store, watchSourceId(governanceWatchId(watched.timelock, watched.safe))) : null,
      }),
    );
  }
  // Elysium's automatic stock listings (listings/chores.ts), on the API box once Elysium's record is deployed and is the
  // relay's deployment (config.ts relayRuns): reads at the indexer's priority, sends through the keeper. The floor reads
  // Jupiter's prices and Solana's tip; listing rounds come from this box's price signer. listings-launch lists the
  // markets of the record's launch feeds
  const listed = config.elysium.deployment;
  if (listed && config.deployment && config.listings.enabled && api && relayedSignerSet(config) && relayRuns(config)) {
    const deployment = sdkDeployment(config.deployment, ELYSIUM_INFRA.multicall3);
    const chain = boxChain(config);
    const listingRpc = bindRpc(rpc, "indexer");
    const solanaRpc = bindSolanaRpc(new RpcClient(config.solana.upstreams, { userAgent: config.userAgent, log: log.child("solana-rpc"), probeIntervalMs: 0, faults: isSolanaUpstreamFault, ...fetchOpt }), "indexer");
    const jupiterKey = config.solana.jupiterKey?.reveal() ?? null;
    // listings-watch and listings-execute in one lane of their own (never at once), with a gas budget of their own
    registry.lane({ name: LISTINGS_LANE, roundGasCap: config.keeper.roundGasCap });
    registry.register(
      ...listingChores({
        deployment,
        signerSet: listed.signerSet,
        chainId: config.chainId,
        keeper: config.keeper.address,
        dataDir: config.dataDir,
        pullTarget: pullTargetOf(config.network, config.role === "keeper"),
        chain: (ctx) => liveListingChain({ rpc: listingRpc, chain, registry: deployment.core.registry, timelock: deployment.core.timelock, factory: deployment.core.factory, signerSet: listed.signerSet, multicall3: ELYSIUM_INFRA.multicall3, signal: ctx.signal }),
        floor: async (mints, signal) => floorOf({ ...(o.fetch ? { fetch: o.fetch } : {}), jupiterKey }, mints, BigInt(await solanaRpc.call<number>("getSlot", [{ commitment: "confirmed" }], { signal })), signal),
        signer: new SignerClient({ socket: config.elysium.signerSocket }),
        lastChanceTipWei: config.elysium.tip.lastChanceWei,
        healthchecks,
        launchFeeds: () => elysiumRecord(config.deployment)?.feeds ?? [],
        // a feed's markets, every version's, from the Registry's scan: a relisted feed whose markets all retired gets one
        ...(elysiumMarkets ? { feedMarkets: async (ctx: ChoreContext, feed: `0x${string}`) => (await scanMarkets(ctx, elysiumMarkets)).of(feed) } : {}),
        policy: {
          ...DEFAULT_LISTINGS_POLICY,
          dryRun: config.listings.dryRun,
          pollMs: config.listings.pollMs,
          maxPerBatch: config.listings.maxPerBatch,
          maxOpen: config.listings.maxOpen,
          maxMarketsPerRound: config.listings.maxMarketsPerRound,
          expireMs: config.listings.expireMs,
          coolOffMs: config.listings.expireMs,
          recheckMs: config.listings.recheckMs,
        },
      }),
    );
  }
  for (const m of modules) if (m.chores) registry.register(...m.chores(deps));
  const signer =
    o.signer !== undefined
      ? o.signer
      : config.keeper.privateKey
        ? new KeySigner({ rpc: keeperRpc, chainId: config.chainId, key: config.keeper.privateKey, log: log.child("signer"), alerts, stuckMs: config.keeper.stuckMs })
        : null;
  const keeper = new KeeperLoop({
    registry,
    rpc: keeperRpc,
    // long log scans (the fallbacks past the indexer's rows) at the indexer's priority, behind the keeper's own calls
    bulkRpc: bindRpc(rpc, "indexer"),
    db,
    kv,
    log: log.child("keeper"),
    alerts,
    healthchecks,
    dryRun: config.keeper.dryRun,
    loopMs: config.keeper.loopMs,
    sendLoopMs: config.keeper.sendLoopMs,
    signer,
    roundGasCap: config.keeper.roundGasCap,
    // the send and listings lanes' fee ceiling; the prove and burn lanes declare their own (PROVER_MAX_FEE_GWEI)
    maxFeeWei: config.keeper.maxFeeWei,
    ...(o.now ? { now: o.now } : {}),
  });

  return {
    deps,
    keeper,
    directory,
    v4Directory,
    indexer: store,
    signer,
    backups,
    telegram,
    modules,
    async close() {
      await keeper.stop();
      for (const m of [...modules].reverse()) {
        try {
          await m.stop?.();
        } catch (err) {
          log.warn("module stop failed", { module: m.name, err: errorMessage(err) });
        }
      }
      if (telegram) {
        await telegram.flush(5_000);
        telegram.stop();
      }
      store?.close();
      db.close();
    },
  };
}

/** Daily housekeeping before the backup: prune old keeper rounds and spent key challenges, let SQLite optimise, truncate the WAL. */
export function maintenance(db: Database, log: Logger): void {
  try {
    const pruned = pruneKeeperRounds(db, 7 * 24 * 60 * 60_000);
    const challenges = pruneSpentChallenges(db);
    db.exec("PRAGMA optimize");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    log.info("maintenance done", { keeper_rounds_pruned: pruned, spent_challenges_pruned: challenges });
  } catch (err) {
    log.warn("maintenance failed", { err: errorMessage(err) });
  }
}

export interface BoxOptions extends CoreOptions {
  /** Start the keeper loop. Default: KEEPER_ENABLED. */
  keeper?: boolean;
  /** Arm the nightly maintenance and backup. Default true. */
  schedules?: boolean;
}

export interface Box extends Core {
  readonly url: string;
  readonly router: Router;
  /** The free API keys (api/keys.ts). */
  readonly keys: ApiKeys;
  /** The front gate every HTTP request passes (api/gate.ts). In-process callers never do. */
  readonly gate: Gate;
  /** The site tokens (api/session.ts), or null while site sessions are off (no TURNSTILE_SECRET_KEY). */
  readonly sites: SiteTokens | null;
  stop(): Promise<void>;
}

/** A page's link-preview meta from the box's own GET /api/page, in-process, counted as the visitor's (`ip`) request. */
async function ownPageMeta(router: Router, path: string, ip: string): Promise<unknown> {
  const res = await router.handle(new Request(`http://127.0.0.1/api/page?path=${encodeURIComponent(path)}`, { headers: { accept: "application/json" } }), ip);
  return res.ok ? res.json() : null;
}

export async function createBox(config: BoxConfig, o: BoxOptions = {}): Promise<Box> {
  if (closedOnly(config)) throw new Error("COMING_SOON is on with nothing behind it yet (no deployment record or WATCH_* setup): main.ts runs createClosedBox (site/closed.ts)");
  const core = buildCore(config, o);
  const { deps } = core;
  const { log, db } = deps;
  const startedAt = Date.now();

  const { limits } = config;
  const keys = new ApiKeys({ db, chainId: config.chainId, domain: limits.domain, issuePerAddress: limits.issuePerAddress, issuePerIp: limits.issuePerIp, keyLimit: limits.key, windowMs: limits.windowMs });
  // site sessions: a Turnstile check on one of the site's hosts buys a site token; without the secret no one is the site
  const { tokens: sites, turnstile } = siteSessions({ config, db, log: log.child("session"), ...(o.fetch ? { fetch: o.fetch } : {}) });
  const gate = new Gate({ limits, keys, sites, local: config.local });
  const router = new Router(log.child("api"), { gate });
  const health = healthHandler({
    config,
    db,
    rpc: deps.rpc,
    keeper: config.keeper.enabled ? core.keeper : null,
    backups: core.backups,
    startedAt,
    kv: deps.kv,
    signer: core.signer,
    modules: core.modules,
    mode: config.comingSoon ? "coming_soon" : null,
  });
  router.get("/health", health, { description: "Liveness and component checks" });
  // the keeper box (BOX_ROLE=keeper) serves /health on loopback only: no keys, no sessions, no API
  if (config.role === "api") {
    keyRoutes(router, { keys });
    sessionRoutes(router, { tokens: sites, turnstile, limit: limits.site, windowMs: limits.windowMs });
    for (const m of core.modules) m.routes?.(router, deps);
  }
  // the site's hosts (mainnet's API box: sagitta.broker and www): the app build shipped with the release, else the
  // landing page; every other host is the API, exactly as before (site/front.ts). With COMING_SOON on, the closed front
  // answers every request instead (the landing page, 401, and the box's own /health with the checks above), and the
  // box behind it runs as usual
  const hosts = siteHostsServed(config);
  const closed = config.comingSoon
    ? closedFront({ hosts, landing: loadLanding(), health: () => health(new Request("http://127.0.0.1/health"), { url: new URL("http://127.0.0.1/health"), params: {}, ip: "127.0.0.1" }) })
    : null;
  const build = hosts.length && !closed ? loadAppBuild(config.siteDir) : null;
  const site = hosts.length && !closed ? siteHandler({ build, landing: loadLanding() }) : null;
  describeSite(log.child("site"), hosts, build, config.siteDir, closed !== null);

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: 1024 * 1024,
    // seconds; above an API call's worst case (a few 10 s upstream attempts), below Cloudflare's 100 s
    idleTimeout: 60,
    fetch: (req, srv) => {
      const peer = srv.requestIP(req)?.address ?? null;
      if (closed) return closed(req, peer);
      const ip = clientIp(req, peer, config.trustCloudflare);
      if (site && hosts.includes(hostOf(req))) return site(req, (path) => ownPageMeta(router, path, ip));
      return router.handle(req, ip);
    },
    error: (err) => {
      log.error("server error", { err: errorMessage(err) });
      return new Response('{"error":"internal error"}', {
        status: 500,
        headers: { "content-type": "application/json", "cache-control": NO_STORE, "access-control-allow-origin": "*" },
      });
    },
  });

  for (const m of core.modules) await m.start?.(deps);
  if (o.keeper ?? config.keeper.enabled) core.keeper.start();

  const scheduler = new Scheduler(log.child("sched"));
  if (o.schedules ?? true) {
    scheduler.daily("backup", config.backup.hourUtc, config.backup.minuteUtc, async () => {
      maintenance(db, log);
      await core.backups.run();
    });
    // the box was down at backup time (or this is its first day): catch up shortly after start
    if (core.backups.overdue(25 * 60 * 60_000)) scheduler.once("backup catch-up", 10 * 60_000, () => core.backups.run());
  }

  let stopped = false;
  return {
    ...core,
    url: `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${server.port}`,
    router,
    keys,
    gate,
    sites,
    async stop() {
      if (stopped) return;
      stopped = true;
      scheduler.stop();
      // finish in-flight requests, but do not wait on idle keep-alive connections for long
      await Promise.race([server.stop(), Bun.sleep(10_000)]);
      await server.stop(true);
      await core.close();
    },
  };
}
