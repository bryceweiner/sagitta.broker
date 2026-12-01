// The indexer and the API as box modules (README "Plugging in a component"). The indexer module opens its own store
// beside box.sqlite (indexer.sqlite: the indexer migrates its own tables, and the whole store can be rebuilt from the
// chain), hands the engine one upstream per box upstream (each pinned to it, so a chunk's head, headers and logs come
// from one node), registers the Sagitta contracts from the deployment record, and runs the poll loop. The store is
// bound to the chain and the record's Registry, BurnVault and start block: a store indexed for anything else (a staging
// redeploy, a data dir from another chain) is wiped and rebuilt from the chain, with an alert. Beside it, the Uniswap V3
// plugin indexes each Pool market's pool (Swap, Mint, Burn) from the market's listing block. The API module
// registers the read endpoints, the portfolio and the price-proof endpoints on the box's router; both read the same store. The og module (../og) draws
// the share cards and answers the link-preview meta from the API's market snapshot. On the API box the API module also
// samples every market's display price about every 15 s for the charts (samples.ts), in box.sqlite.

import type { Database } from "bun:sqlite";
import { CHAINLINK, INFRA, SAGITTA } from "@sagitta/config";
import { ELYSIUM_HYPE_USD } from "@sagitta/config/elysium";
import { MAINNET_START_BLOCK } from "@sagitta/config/deployments/4663";
import { stagingStartBlock } from "@sagitta/config/deployments/46630";
import { type AuditReport, BusyError as IndexerBusyError, Indexer, openDb, RpcError as IndexerRpcError, sagittaPoolSources, SagittaPlugin, type SagittaOptions, UniswapV3Plugin, WatchPlugin, type RpcUpstream, type WatchedContract } from "@sagitta/indexer";
import type { Address } from "viem";
import { short } from "@sagitta/sdk";
import { type AlertText, plainError } from "../alerts/format";
import type { Router } from "../api/router";
import { type BoxConfig, boxUnit, indexerDbPath } from "../config";
import { robinhoodRecord, sdkDeployment, v4MarketFactory } from "../deployment";
import { governanceWatchId } from "../indexed";
import { GOVERNANCE_TOPICS } from "../keeper/governance";
import { madeWholeOf } from "../keeper/makewhole";
import { errorMessage, type Logger } from "../log";
import type { BoxDeps, BoxModule } from "../module";
import { RpcClient as RpcClientImpl, type RpcClient } from "../rpc/client";
import { RpcError, UpstreamsFailed, isRangeFault, isSolanaUpstreamFault } from "../rpc/errors";
import { bindRpc as bindEvmRpc } from "../rpc/logs";
import { bindRpc as bindSolanaRpc } from "../rpc/solana";
import { solanaScaled } from "./relayed";
import { DisplaySampler, liveSampleSources, SAMPLE_EVERY_MS, SAMPLE_KEEP_S, SAMPLE_MIGRATIONS, samplesByMarket } from "./samples";
import { boxPublicClient } from "../rpc/viem";
import { ogModule } from "../og/module";
import { SagittaApi, type ApiDeployment } from "./context";
import { arenaRoutes } from "./arena";
import { portfolioRoutes } from "./portfolio";
import { proveRoutes } from "./prove";
import { readRoutes } from "./reads";
import { tokenRoutes, type TokenServiceOptions } from "./tokens";
import { houseOfRecord } from "./v4";

/**
 * One indexer upstream per box upstream but a reserved one (Pinax, the prover's deep archive, whose free quota is never
 * spent on logs), pinned to it (`only`), at the indexer's priority. A chain answer keeps its
 * code; a range-type failure reads as -32005, so the engine halves the chunk; an upstream with no capacity for the call
 * (the box's limiter answered busy) is a BusyError, which the engine neither cools down nor counts as an error; any
 * other failure is an upstream fault.
 */
export function indexerUpstreams(rpc: RpcClient, config: Pick<BoxConfig, "upstreams">): RpcUpstream[] {
  return config.upstreams.filter((spec) => !spec.reserved).map((spec) => ({
    name: spec.name,
    maxLogRange: spec.maxLogSpan,
    ...(spec.maxLogAddresses ? { maxLogAddresses: spec.maxLogAddresses } : {}),
    async request(method: string, params: readonly unknown[]) {
      try {
        return await rpc.call(method, params, { priority: "indexer", only: spec.name });
      } catch (err) {
        if (err instanceof RpcError) throw new IndexerRpcError(err.message, err.code, undefined, err.data);
        if (err instanceof UpstreamsFailed) {
          const a = err.attempts[0];
          if (err.busy) throw new IndexerBusyError(`${spec.name}: ${err.message}`);
          if (method === "eth_getLogs" && err.attempts.some(isRangeFault)) throw new IndexerRpcError(`${spec.name}: log range too large`, -32005);
          throw new IndexerRpcError(err.message, a?.code, a?.status);
        }
        throw new IndexerRpcError(errorMessage(err));
      }
    },
  }));
}

/**
 * The SignerSet whose feeds this box indexes and serves (the readings ledger, the relayed rows): its deployment's
 * (config.ts `elysium.deployment`), once the box's chain is Elysium; null elsewhere, so a Robinhood Chain box indexes no
 * relayed feed.
 */
export function relayedSignerSet(config: Pick<BoxConfig, "chainId"> & Partial<Pick<BoxConfig, "elysium">>): Address | null {
  const ed = config.elysium?.deployment;
  return ed && config.chainId === config.elysium?.chainId ? ed.signerSet : null;
}

/**
 * The Sagitta plugin's options for this box's deployment, from `startBlock`: the Registry and BurnVault, bound to the
 * box's chain; V4StateRoots' RootPosted and every pool oracle it deploys, where the record has it (the burn's grid
 * readings on Elysium, v4 markets on Robinhood Chain); and on Elysium the readings ledger, from the SignerSet's
 * FeedDeployed and every RelayedFeed's Posted. Null without a deployment.
 */
export function sagittaPluginOptions(config: Pick<BoxConfig, "chainId" | "deployment" | "keeper"> & Partial<Pick<BoxConfig, "elysium">>, startBlock: number): SagittaOptions | null {
  const d = config.deployment;
  if (!d) return null;
  const signerSet = relayedSignerSet(config);
  return {
    registry: d.core.registry,
    burnVault: d.core.burnVault,
    startBlock,
    chainId: config.chainId,
    onStoreMismatch: "reset",
    exclude: config.keeper.address ? [config.keeper.address] : [],
    ...(d.v4 ? { v4StateRoots: d.v4.stateRoots } : {}),
    ...(signerSet ? { signerSet } : {}),
  };
}

/** A tick older than this means the indexer's loop is stuck: Healthchecks stops getting pings, /health says stale. */
export const INDEXER_TICK_STALE_MS = 2 * 60_000;

/** The indexer's part of /health (and of the box's own checks): its lag, its last tick, its audit, its filter. */
export function indexerHealth(ix: Indexer, now = Date.now()) {
  const s = ix.status();
  const t = s.lastTick;
  const fresh = !!t && now - t.at <= INDEXER_TICK_STALE_MS;
  return {
    state: !t ? "starting" : !fresh ? "stale" : s.lastError ? "error" : t.caughtUp ? "ok" : "behind",
    head: s.head,
    safe_head: s.safeHead,
    lag_blocks: t ? t.lag : null,
    last_tick_at: t ? new Date(t.at).toISOString() : null,
    last_tick_age_s: t ? Math.round((now - t.at) / 1000) : null,
    caught_up: t?.caughtUp ?? false,
    error: s.lastError ? s.lastError.slice(0, 200) : null,
    quarantined: s.quarantined.map((q) => q.source),
    filter_addresses: s.filterAddresses,
    audit: s.audit
      ? {
          checked_to: s.audit.block,
          last: s.audit.last ? { at: new Date(s.audit.last.at).toISOString(), from: s.audit.last.from, to: s.audit.last.to, upstream: s.audit.last.upstream, action: s.audit.last.action } : null,
        }
      : null,
  };
}

/**
 * The ops alert for an audit run that found the store and a second upstream disagreeing, or null. `where` names this
 * box's unit and the indexer's store, for the rebuild an alert that gave up asks for.
 */
export function auditAlert(r: AuditReport, where?: { unit: string; store: string }): { level: "warn" | "error"; alert: AlertText } | null {
  const what = () => {
    const parts = [];
    if (r.missingCount) parts.push(`${r.missingCount} log(s) ${r.upstream} has and the store lacks (first at block ${r.missing[0]?.block}, index ${r.missing[0]?.logIndex})`);
    if (r.extraCount) parts.push(`${r.extraCount} log(s) the store has and ${r.upstream} lacks (first at block ${r.extra[0]?.block})`);
    if (r.error) parts.push(r.error);
    return parts.join("; ");
  };
  const range = `blocks ${r.from}-${r.to}`;
  const served = `served by ${r.servedBy.join(", ") || "-"}`;
  if (r.action === "rollback") {
    return {
      level: "warn",
      alert: {
        headline: `the indexer found a gap in its logs and is reading ${range} again`,
        what: `A second RPC provider (${r.upstream}) disagrees with what the store holds for ${range}: ${what()}. It rolled back to block ${r.from - 1} to read them again (try ${r.tries}).`,
        users: "The site may show a few events late; nothing on chain is affected.",
        todo: "No action needed unless it repeats.",
        detail: `audit ${range} ${served}`,
      },
    };
  }
  if (r.action === "gave-up") {
    return {
      level: "error",
      alert: {
        headline: `the indexer's logs for ${range} still disagree with ${r.upstream} after ${r.tries} re-reads`,
        what: `It gave up on the range and moved on: ${what()}.`,
        users: "The site may miss or double-count events from those blocks (charts, portfolios, the feed); nothing on chain is affected.",
        todo: `Compare both RPC providers' eth_getLogs for those blocks; if the store is short, rebuild it once the provider is fixed: ${where ? `sudo systemctl stop ${where.unit}, move ${where.store} (and its -wal and -shm) aside, then sudo systemctl start ${where.unit}` : "stop this box's unit, move its indexer.sqlite aside and start it again"}; the indexer reads the chain again from the record's first block (infra/box/README.md, "Restore from a backup").`,
        detail: `audit ${range} ${served}`,
      },
    };
  }
  return null;
}

const indexerLog = (log: Logger) => ({
  info: (msg: string, data?: Record<string, unknown>) => log.info(msg, flat(data)),
  warn: (msg: string, data?: Record<string, unknown>) => log.warn(msg, flat(data)),
  error: (msg: string, data?: Record<string, unknown>) => log.error(msg, flat(data)),
});
const flat = (d?: Record<string, unknown>) =>
  d ? Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v === "object" && v !== null ? JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) : (v as string)])) : undefined;

/**
 * The deployment as the SDK and the API take it: the record through the box's adapter, plus Multicall3 (the same address
 * on both chains). On Elysium: the core with the Market's facets and the relay (the payee guard refuses both), no v4
 * block (no V4MarketFactory). On Robinhood Chain (its tests): the v4 block, and the record's Chainlink feeds, coins, stock
 * factory and Uniswap V3 factory, which its token catalog reads.
 */
export function apiDeployment(config: Pick<BoxConfig, "deployment">): ApiDeployment | null {
  const d = config.deployment;
  if (!d) return null;
  const rh = robinhoodRecord(d);
  const factory = v4MarketFactory(d);
  return {
    ...sdkDeployment(d, INFRA.multicall3),
    ...(factory && d.v4 ? { v4: { ...factory, stateRoots: d.v4.stateRoots, poolManager: d.v4.poolManager } } : {}),
    ...(rh ? { feeds: rh.feeds, coins: rh.coins, stocks: rh.stocks, uniswapV3: rh.uniswapV3 } : {}),
  };
}

export interface SagittaModuleOptions {
  /** The first block to index (default: STAGING_START on testnet; the mainnet record's startBlock on mainnet). */
  readonly startBlock?: number;
  /** The store's path (default: indexer.sqlite beside box.sqlite). */
  readonly dbPath?: string;
}

/** The indexer and the API, sharing one store. */
export function sagittaModules(o: SagittaModuleOptions = {}): BoxModule[] {
  const state: {
    db: Database | null;
    api: SagittaApi | null;
    indexer: Indexer | null;
    ctl: AbortController | null;
    loop: Promise<void> | null;
    watch: ReturnType<typeof setInterval> | null;
    samples: { timer: ReturnType<typeof setInterval>; sampler: DisplaySampler } | null;
  } = {
    db: null,
    api: null,
    indexer: null,
    ctl: null,
    loop: null,
    watch: null,
    samples: null,
  };
  const paged = new Set<string>();

  const indexer: BoxModule = {
    name: "indexer",
    start(deps: BoxDeps) {
      const { config } = deps;
      const log = deps.log.child("indexer");
      const d = config.deployment;
      if (!d) {
        log.info("no Sagitta deployment on this chain yet: indexing is off");
        return;
      }
      // Elysium: the record's own first block (scripts/elysium-record.ts writes it from core.json). Robinhood Chain's
      // tests: the staging start block only for the Registry it was taken for (a redeployed record needs its own), and
      // mainnet's record's own start block (packages/config/scripts/mainnet-record.ts writes both together)
      const rhTestnet = config.chain === "robinhood" && config.network === "testnet";
      const startBlock = o.startBlock ?? (config.chain === "elysium" ? (d.startBlock ?? null) : rhTestnet ? stagingStartBlock(d.core.registry) : (d.startBlock ?? MAINNET_START_BLOCK));
      if (startBlock === null) {
        const why = rhTestnet ? `the staging record's Registry ${d.core.registry} is not STAGING_START's: set its deploy block in packages/config/src/deployments/46630.ts` : "no start block for this deployment";
        log.warn(`${why}: indexing is off`);
        if (rhTestnet) {
          deps.alerts.warn({
            headline: "the indexer is off on this box",
            what: `It cannot start: ${why}.`,
            users: "The site's market data (boards, charts, portfolios) is not updated; trading on chain is not affected.",
            todo: "Set the record's deploy block and redeploy the box.",
          });
        }
        return;
      }
      state.db = openDb(o.dbPath ?? indexerDbPath(config));
      const ix = new Indexer({
        db: state.db,
        upstreams: indexerUpstreams(deps.rpc, config),
        log: indexerLog(log),
        ...(config.indexerChunk ? { chunkSize: config.indexerChunk } : {}),
        // a closed range re-read from an upstream that served none of it, once a minute: at most 4 eth_getLogs a run
        audit: {},
        onAudit: (r) => {
          const a = auditAlert(r, { unit: boxUnit(config), store: o.dbPath ?? indexerDbPath(config) });
          if (a) deps.alerts[a.level](a.alert);
          else if (r.action === "skipped") log.info("indexer audit skipped ahead", { from: r.from, to: r.to });
        },
      });
      const plugin = new SagittaPlugin(sagittaPluginOptions(config, startBlock)!);
      ix.use(plugin);
      // each Pool market's V3 pool, from its listing block: its swaps feed /api/poolvol, /api/poolapr and the candles
      ix.use(new UniswapV3Plugin({ discover: sagittaPoolSources, weth: d.weth, ...(robinhoodRecord(d)?.uniswapV3 ? { factory: robinhoodRecord(d)!.uniswapV3.factory } : {}) }));
      // the raw logs the keeper's chores read instead of scanning them again: the governance alerts' timelock and Safe
      // (the listings follow config's stock list, so no stock factory is watched)
      const watched: WatchedContract[] = [
        { id: governanceWatchId(d.core.timelock, d.governance.safe), addresses: [d.core.timelock, d.governance.safe], topic0: GOVERNANCE_TOPICS, startBlock },
      ];
      ix.use(new WatchPlugin(watched));
      // a store for another deployment (a redeploy, another chain) is wiped and rebuilt: expected after a deploy with a new
      // record; one more line says when the history is whole again
      let rebuilding = false;
      if (plugin.storeReset) {
        const was = plugin.storeReset.from;
        const what = was ? `chain ${was.chainId ?? "unknown"}, Registry ${was.registry}, from block ${was.startBlock}` : "an unbound store";
        log.warn("the indexer store was for another deployment: wiped, reindexing", { was: what, registry: d.core.registry, startBlock });
        const names = deps.alerts.names;
        deps.alerts.info({
          headline: "the indexer is rebuilding its history for a new deployment",
          what: `Its store held ${was ? `the deployment with Registry ${short(was.registry)}${was.chainId && was.chainId !== config.chainId ? ` on chain ${was.chainId}` : ""}` : "no deployment"}; this box's record has Registry ${short(d.core.registry)}. It wiped the store and reads the chain again from block ${startBlock}.`,
          users: "Prices, tickets and pots on chain are not affected; the site's history (charts, portfolios, the feed) fills in as it catches up.",
          todo: "No action needed: this is expected after a deploy with a new record. A Resolved line follows once it has caught up.",
          links: [names.explorer.block(startBlock) ? `from block ${names.explorer.block(startBlock)}` : null],
          detail: `was ${what}`,
        });
        rebuilding = true;
      }
      state.indexer = ix;
      state.ctl = new AbortController();
      state.loop = ix.run(state.ctl.signal).catch((err) => {
        log.error("indexer stopped", { err: errorMessage(err) });
        deps.alerts.error({
          headline: "the indexer stopped",
          what: `Its loop ended with an error (${plainError(errorMessage(err))}) and does not restart by itself.`,
          users: "The site's market data stops updating; trading on chain is not affected.",
          todo: `Restart the box (sudo systemctl restart ${boxUnit(config)}) and check its log (sudo journalctl -u ${boxUnit(config)}).`,
          detail: errorMessage(err),
        });
      });
      // health: ping while it keeps up (a fresh tick, caught up, no error), page once per quarantined source and once per
      // market whose metadata keeps failing, and say when the log filter splits into one more call per chunk
      let lastTickAt: number | null = null;
      let filterTold = 0;
      state.watch = setInterval(() => {
        const s = ix.status();
        const per = Math.ceil(s.filterAddresses / s.maxFilterAddresses);
        if (per > 1 && per > filterTold) {
          filterTold = per;
          deps.alerts.info({
            headline: `the indexer's log reads now go out as ${per} calls`,
            what: `It follows ${s.filterAddresses} addresses (each epoch's side tokens add two), and an RPC provider takes at most ${s.maxFilterAddresses} per log read.`,
            users: "Nothing changes for users; it reads the chain a little more.",
            todo: "No action needed.",
          });
        }
        for (const q of s.quarantined) {
          if (paged.has(q.source)) continue;
          paged.add(q.source);
          deps.alerts.warn({
            headline: `the indexer set one of its sources aside: ${q.source}`,
            what: `It kept failing (${plainError(q.error)}), so the indexer stopped reading it; the others go on.`,
            users: "The data from that source stops updating on the site; nothing on chain is affected.",
            todo: "Check the detail line; restarting the box tries it again.",
            detail: q.error,
          });
        }
        for (const p of [...paged]) if (!s.quarantined.some((q) => q.source === p) && !p.startsWith("meta:")) paged.delete(p);
        try {
          const failing = state.db ? plugin.metaFailures(state.db) : [];
          for (const f of failing) {
            if (f.tries < 3 || paged.has(`meta:${f.market}`)) continue;
            paged.add(`meta:${f.market}`);
            deps.alerts.warn({
              headline: `the indexer cannot read the details of ${deps.alerts.names.market(f.market)}`,
              what: `Its name and symbols could not be read ${f.tries} times (${plainError(f.error)}). It retries with a back-off; the other markets go on.`,
              users: "The market may show without its name on the site; it keeps trading.",
              todo: "No action needed unless it lasts.",
              detail: f.error,
            });
          }
        } catch (err) {
          log.warn("indexer: metadata failures not read", { err: errorMessage(err) });
        }
        // only for a tick since the last look: a loop stuck in a tick keeps its last (good) report forever
        const t = s.lastTick;
        const fresh = !!t && t.at !== lastTickAt && Date.now() - t.at <= INDEXER_TICK_STALE_MS;
        if (t) lastTickAt = t.at;
        if (fresh && t.caughtUp && !s.lastError) void deps.healthchecks.ping("indexer");
        if (rebuilding && t?.caughtUp) {
          rebuilding = false;
          deps.alerts.resolved({ headline: "the indexer has rebuilt its history and is caught up", users: "The site's history is complete again." });
        }
      }, 60_000);
    },
    health() {
      return state.indexer ? indexerHealth(state.indexer) : null;
    },
    async stop() {
      if (state.watch) clearInterval(state.watch);
      state.ctl?.abort();
      await state.loop;
      state.db?.close();
      state.db = null;
    },
  };

  const api: BoxModule = {
    name: "api",
    // the display samples' table (samples.ts), in box.sqlite
    migrations: SAMPLE_MIGRATIONS,
    routes(router: Router, deps: BoxDeps) {
      state.api = sagittaApi(deps, () => state.db);
      sagittaRoutes(router, state.api);
    },
    start(deps: BoxDeps) {
      // the display samples, on the box that serves the API (main.ts runs no module on the keeper box), once it serves
      // Elysium's relayed markets
      if (deps.config.role !== "api" || !relayedSignerSet(deps.config)) return;
      const sampler = displaySampler(deps, () => state.db);
      const log = deps.log.child("samples");
      const timer = setInterval(() => {
        sampler.tick(AbortSignal.timeout(SAMPLE_EVERY_MS - 1_000)).catch((err) => log.warn("display samples: a tick failed", { err: errorMessage(err) }));
      }, SAMPLE_EVERY_MS);
      state.samples = { timer, sampler };
    },
    stop() {
      if (state.samples) {
        clearInterval(state.samples.timer);
        state.samples.sampler.close();
      }
      state.samples = null;
    },
  };

  // the share cards (/api/og, /api/page) read the API's snapshot
  return [indexer, api, ogModule(() => state.api)];
}

/** The API's context from the box's: the live client on the box's routing at the "api" priority. */
export function sagittaApi(deps: Pick<BoxDeps, "config" | "rpc" | "memo" | "log"> & Partial<Pick<BoxDeps, "limiter" | "db">>, db: () => Database | null): SagittaApi {
  const { config } = deps;
  const deployment = apiDeployment(config);
  const boxDb = deps.db ?? null;
  // the coin's USD price for /api/price and every USD figure: on Elysium the record's HYPE/USD display feed (shared
  // decision 1: null past its 2 h stale limit); on Robinhood Chain's tests Chainlink's ETH/USD (the staging record's ETH
  // feed on its testnet)
  const relay = config.deployment?.relay;
  const hypeUsd = relay
    ? { feed: relay.hypeUsd, decimals: ELYSIUM_HYPE_USD.decimals, staleS: ELYSIUM_HYPE_USD.staleS }
    : config.chain !== "robinhood"
      ? null
      : config.network === "mainnet"
        ? { feed: CHAINLINK.ethUsd as Address, decimals: 8, staleS: null }
        : (() => {
            const f = deployment?.feeds?.find((x) => x.symbol === "ETH");
            return f ? { feed: f.proxy, decimals: f.decimals, staleS: null } : null;
          })();
  return new SagittaApi({
    db,
    deployment,
    chainId: config.chainId,
    client: boxPublicClient(deps.rpc, config, "api"),
    memo: deps.memo,
    exclude: config.keeper.address ? [config.keeper.address] : [],
    hypeUsd,
    // $SAGITTA once the switch-on wrote its record (mainnet only): its market's burn panel and the keeper's burn grid.
    // Launch day's record (the token alone) gives none: no market, price source or burner exists for it yet
    house: houseOfRecord(config.network, SAGITTA),
    log: deps.log.child("sagitta-api"),
    limiter: deps.limiter ?? null,
    // a forfeited ticket the house paid back (the make-whole table in the box's own database): forfeit.made_whole
    madeWholeOf: deps.db ? madeWholeOf(deps.db) : null,
    // Elysium: the relayed stock tokens' ScaledUiAmount schedules from Solana, for their share prices
    scaled: relayedSignerSet(config) && config.solana?.upstreams.length ? solanaScaled(bindSolanaRpc(new RpcClientImpl(config.solana.upstreams, { userAgent: config.userAgent, log: deps.log.child("solana-rpc"), probeIntervalMs: 0, faults: isSolanaUpstreamFault }), "api")) : null,
    // the display samples of the last 7 days (samples.ts), for the charts only
    displaySamples: boxDb ? (nowS: number) => samplesByMarket(boxDb, nowS - SAMPLE_KEEP_S) : null,
  });
}

/**
 * The display sampler (samples.ts) on this box: Jupiter on the box's key, Solana and Robinhood Chain on their own
 * upstreams at the API's priority, writing box.sqlite and reading the indexer's store.
 */
export function displaySampler(deps: Pick<BoxDeps, "config" | "db" | "log">, indexer: () => Database | null): DisplaySampler {
  const { config } = deps;
  const opts = { userAgent: config.userAgent, probeIntervalMs: 0 };
  const solana = config.solana.upstreams.length ? bindSolanaRpc(new RpcClientImpl(config.solana.upstreams, { ...opts, log: deps.log.child("solana-rpc"), faults: isSolanaUpstreamFault }), "api") : null;
  const rh = config.rhOrigin.upstreams.length ? bindEvmRpc(new RpcClientImpl(config.rhOrigin.upstreams, { ...opts, log: deps.log.child("rh-rpc") }), "api") : null;
  return new DisplaySampler({
    db: deps.db,
    indexer,
    sources: liveSampleSources({ solana, rh, jupiterKey: config.solana.jupiterKey?.reveal() ?? null }),
    log: deps.log.child("samples"),
  });
}

export function sagittaRoutes(router: Router, api: SagittaApi, tokens: TokenServiceOptions = {}): void {
  readRoutes(router, api);
  tokenRoutes(router, api, tokens);
  proveRoutes(router, api);
  portfolioRoutes(router, api);
  // the trading API (public; its board view feeds only the /arena page)
  arenaRoutes(router, api);
}
