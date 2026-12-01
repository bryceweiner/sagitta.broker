// What every Sagitta endpoint shares: the indexer's store, the deployment, the live client, the memo cache, and the
// one market snapshot the board, the leaders and the proofs due all read (memoized 5 s fresh, 60 s stale, and pinned
// so per-wallet keys never evict it), and the per-IP limit on the chain reads a call
// makes for its caller (the box's per-IP chain-read budget, a WindowLimiter charged in upstream calls).

import type { Database } from "bun:sqlite";
import { ELYSIUM } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import type { OriginKey } from "@sagitta/config/origins";
import { burnVaultState, registryState, sagittaMarkets, marketReadings, v4Pool, type RegistryState, type SagittaMarket } from "@sagitta/indexer";
import { burnVaultAbi, readMarkets, type MarketView, type SagittaDeployment } from "@sagitta/sdk";
import type { Address, PublicClient } from "viem";
import { HttpError } from "../api/http";
import type { Memo } from "../api/memo";
import { ipKey, type WindowLimiter } from "../api/ratelimit";
import type { Logger } from "../log";
import { errorMessage } from "../log";
import { fromFold, fromView, marketRow, priceAt, quoteOf, type FeedMeta, type MarketNow, type RelayedRow, type RowContext } from "./rows";
import { readingStatusOf, relayedRows, relayedStockMints, SCALED_EVERY_MS, type ScaledReader } from "./relayed";
import type { ScaledUi } from "../signer/actions";
import type { BurnTotals, Market, ProofStatus } from "@sagitta/api-types";
import type { V4Pool } from "@sagitta/indexer";
import { burnPanel, HOOK_FEES_ABI, houseMarket, proofStatus, quoteFeed, type BurnLive, type HouseToken } from "./v4";
import { costEth, keepSamples, proveV4State, v3Depth, v4Depth, v4WindowReadings, type ProvenV4State } from "./depth";
import type { PoolKey } from "@sagitta/sdk";

/** Whether a chain id is one of Elysium's networks (99901, 99801), where every market reads a relayed feed and no coin lists. */
export const isElysiumChain = (chainId: number): boolean => chainId === ELYSIUM.id || chainId === ELYSIUM_TESTNET.id;

/** The deployment the API serves: the SDK's shape, plus what @sagitta/config's records add when they have it. */
export type ApiDeployment = SagittaDeployment & {
  readonly governance?: { readonly guardian: Address };
  readonly feeds?: readonly { readonly proxy: Address; readonly description: string; readonly feedClass: string; readonly symbol: string; readonly decimals: number }[];
  /**
   * Version 2 (v4 listings), when the record carries it: besides the SDK's factory and side-token implementation,
   * V4StateRoots (where a second's root is stored) and the PoolManager the roots prove against.
   */
  readonly v4?: { readonly stateRoots?: Address; readonly poolManager?: Address };
};

/** The live client's part the API uses (a viem PublicClient on the box's routing at the "api" priority). */
export type ApiClient = Pick<PublicClient, "readContract" | "multicall" | "getBlockNumber" | "call" | "getBalance"> & {
  readonly chain?: PublicClient["chain"];
  /** Raw JSON-RPC (POST prove fetches a proof's blocks and eth_getProof with it). */
  readonly request?: PublicClient["request"];
};

import type { MadeWhole } from "../keeper/makewhole";

export interface SagittaApiOptions {
  /** The indexer's store; null while there is no deployment on this chain. */
  readonly db: () => Database | null;
  readonly deployment: ApiDeployment | null;
  readonly chainId: number;
  /** Live reads; null serves everything from the indexer's fold. */
  readonly client: ApiClient | null;
  readonly memo: Memo;
  /** Accounts left out of the boards (the keeper, the house). */
  readonly exclude?: readonly Address[];
  /**
   * The USD price of the chain's coin, a feed with Chainlink's latestRoundData: on Elysium the record's HYPE/USD display
   * feed (core.hypeUsd, shared decision 1), whose round's startedAt is its observation, so a round older than staleS (2 h)
   * reads as no price; on Robinhood Chain's tests Chainlink's ETH/USD (staleS null). /api/price serves it, and every USD
   * figure the API prints is priced with it. None: /api/price answers 502 and the USD figures are null.
   */
  readonly hypeUsd?: { readonly feed: Address; readonly decimals: number; readonly staleS: number | null } | null;
  /** The site the summaries link to. */
  readonly site?: string;
  /** The house token ($SAGITTA, config SAGITTA): its market carries the burn panel, and /api/proofs-due its burn grid. */
  readonly house?: HouseToken | null;
  readonly log?: Logger;
  /** Unix ms. */
  readonly now?: () => number;
  /**
   * Per-IP limit on the requests that read the chain for their caller (POST /api/prove, search), charged in the upstream
   * calls each one may make: the box's chain-read budget (config.ts CHAIN_READS). None: unlimited (tests).
   */
  readonly limiter?: WindowLimiter | null;
  /**
   * The house's make-whole of a forfeited ticket, once paid: { eth (wei), at (unix s), sig (the Safe transaction) }, from
   * the box's make_whole table (keeper/makewhole.ts madeWholeOf); null when not paid. The feed's refund events fill
   * forfeit.made_whole from it. None: never.
   */
  readonly madeWholeOf?: ((market: string, ticket: number | bigint) => MadeWhole | null) | null;
  /**
   * Elysium: reads the relayed stock tokens' ScaledUiAmount schedules from Solana (relayed.ts solanaScaled), for their
   * share prices. None: every stock price shows unscaled (its multiplier taken as 1).
   */
  readonly scaled?: ScaledReader | null;
  /**
   * Every market's display samples (samples.ts samplesByMarket) as of unix second `nowS`: [unix seconds, raw price], oldest
   * first, by market address. For the charts only: no row price, ticket or settlement reads them. None: no samples.
   */
  readonly displaySamples?: ((nowS: number) => ReadonlyMap<string, readonly (readonly [number, number])[]>) | null;
}

export interface Snapshot {
  readonly at: number;
  readonly markets: readonly SagittaMarket[];
  readonly now: ReadonlyMap<string, MarketNow>;
  readonly views: ReadonlyMap<string, MarketView>;
  readonly rows: ReadonlyMap<string, Market>;
  readonly registry: RegistryState;
  readonly feeds: ReadonlyMap<string, FeedMeta>;
  /** Elysium: the relayed feeds the SignerSet deployed, by feed address (lowercase); empty elsewhere. */
  readonly relayed: ReadonlyMap<string, RelayedRow>;
  /** The memecoin origin of this chain's V4 markets: elysium on Elysium (Montra coins), else null. */
  readonly v4Origin?: OriginKey | null;
  /** "live" when every market's state came from the chain now. */
  readonly via: "live" | "fold";
  /** The burn vault's balance and totals (BurnVault.totals() when the chain is read, else as indexed). */
  readonly burnTotals: BurnTotals | null;
}

export class SagittaApi {
  readonly o: SagittaApiOptions;
  readonly feeds: ReadonlyMap<string, FeedMeta>;

  constructor(o: SagittaApiOptions) {
    this.o = o;
    this.feeds = new Map(
      (o.deployment?.feeds ?? []).map((f) => [f.proxy.toLowerCase(), { proxy: f.proxy, description: f.description, equity: /equity/i.test(f.feedClass) }]),
    );
  }

  now(): number {
    return this.o.now?.() ?? Date.now();
  }

  nowS(): number {
    return Math.floor(this.now() / 1000);
  }

  /** The memecoin origin of this chain's V4 markets: Montra coins on Elysium's networks, none elsewhere. */
  v4Origin(): OriginKey | null {
    return isElysiumChain(this.o.chainId) ? "elysium" : null;
  }

  /** The store, or a 503 while this box indexes no deployment. */
  db(): Database {
    const db = this.o.db();
    if (!db) throw new HttpError(503, "no Sagitta deployment is indexed on this chain");
    return db;
  }

  /** The store or null (the endpoints that answer empty without a deployment). */
  dbOrNull(): Database | null {
    return this.o.db();
  }

  /** The live client, or a 400 when this box cannot read the chain. */
  client(): ApiClient {
    if (!this.o.client) throw new HttpError(400, "the API cannot read the chain right now; try again");
    return this.o.client;
  }

  deployment(): ApiDeployment {
    if (!this.o.deployment) throw new HttpError(400, "no Sagitta deployment on this chain");
    return this.o.deployment;
  }

  /** Charge `units` upstream calls to the caller's IP, or a 429 with Retry-After once its window is spent. */
  charge(ip: string, units: number): void {
    const t = this.o.limiter?.take(ipKey(ip), units);
    if (t && !t.ok) throw new HttpError(429, "slow down", { "retry-after": String(t.retryAfterS) });
  }

  /** Every market's state: live (readMarkets with the mint gate), else the fold. Memoized 5 s fresh, 60 s stale. */
  snapshot(): Promise<Snapshot> {
    return this.o.memo.memo<Snapshot>("sagitta:snapshot", 5_000, 60_000, async () => {
      const db = this.o.db();
      const markets = db ? sagittaMarkets(db) : [];
      const registry = db ? registryState(db) : emptyRegistry();
      const views = new Map<string, MarketView>();
      let via: Snapshot["via"] = "fold";
      if (this.o.client && this.o.deployment && markets.length > 0) {
        try {
          const out = await readMarkets(this.o.client, markets.map((m) => m.address), { registry: this.o.deployment.core.registry }, this.o.deployment);
          out.forEach((v) => views.set(v.address.toLowerCase(), v));
          via = "live";
        } catch (err) {
          this.o.log?.warn("live market read failed; serving the fold", { err: errorMessage(err) });
        }
      }
      const tokens = (m: SagittaMarket) => (side: 0 | 1, epoch: number): Address | null =>
        db?.query<{ token: string }, [string, number, number]>("SELECT token FROM epoch WHERE market = ? AND side = ? AND epoch = ?").get(m.address, side, epoch)?.token as Address | null ?? null;
      const now = new Map<string, MarketNow>();
      for (const m of markets) {
        const v = views.get(m.address);
        const n = v ? fromView(v) : fromFold(m, tokens(m));
        if (n) now.set(m.address, n);
      }
      const nowS = this.nowS();
      // V4 markets' pools and proof status, the house token's burn panel, and the quote markets' reference prices
      const v4 = new Map<string, { pool: V4Pool | null; proof: ProofStatus }>();
      if (db) for (const m of markets) if (m.kind === 2 && now.has(m.address)) v4.set(m.address, proofStatus(db, m, now.get(m.address)!));
      const house = houseMarket(markets, this.o.house);
      // the vault's balance, totalOwed and totals() read once, for the house panel and the board's burn totals
      const vault = await this.vaultLive();
      const burn = db && house ? { market: house.address, panel: burnPanel(db, house, nowS, { ...vault, ...(await this.burnLive(house, v4.get(house.address)?.pool ?? null)) }) } : null;
      const quoteUsd = new Map<string, number>();
      let ethUsd: number | null = null;
      for (const m of markets) {
        const q = quoteOf(m, registry);
        if (!q.token || quoteUsd.has(q.token.toLowerCase())) continue;
        const feed = quoteFeed(q);
        const usd = feed ? await this.usd(feed.proxy, feed.decimals) : null;
        if (usd !== null) quoteUsd.set(q.token.toLowerCase(), usd);
        if (ethUsd === null && usd !== null && this.o.hypeUsd) ethUsd = await this.usd(this.o.hypeUsd.feed, this.o.hypeUsd.decimals);
      }
      // each pool market's manipulation cost (depth.ts): its pool's thinnest point in the trailing 24 h, in ETH
      const depth = new Map<string, number | null>();
      if (db) {
        for (const m of markets) {
          if (m.kind === 1) continue;
          const q = quoteOf(m, registry);
          depth.set(m.address, await this.depthEth(db, m, q.token ? { quoteUsd: quoteUsd.get(q.token.toLowerCase()) ?? null, ethUsd, decimals: q.decimals } : null).catch(() => null));
        }
      }
      // Elysium: the relayed feeds (the readings ledger's), each stock token's share-price scale (1 ÷ its multiplier),
      // the reading status
      const relayed = db ? relayedRows(db, await this.scaledNow(db), nowS) : new Map<string, RelayedRow>();
      const reading = (m: SagittaMarket, n: MarketNow) => (db ? readingStatusOf(db, m, n) : null);
      const v4Origin = this.v4Origin();
      const ctx: RowContext = { registry, feeds: this.feeds, relayed, reading, now: nowS, v4, burn, ethUsd, quoteUsd, depth, v4Origin };
      const rows = new Map<string, Market>();
      for (const m of markets) {
        const n = now.get(m.address);
        if (n) rows.set(m.address, marketRow(m, n, ctx));
      }
      return { at: this.now(), markets, now, views, rows, registry, feeds: this.feeds, relayed, v4Origin, via, burnTotals: burnTotalsOf(db, vault, rows, house) };
    }, { pin: true });
  }

  /**
   * The relayed stock tokens' ScaledUiAmount schedules, read from Solana every SCALED_EVERY_MS (kept an hour if a read
   * fails); empty without a reader or a relayed stock token.
   */
  private async scaledNow(db: Database): Promise<ReadonlyMap<string, ScaledUi | null>> {
    const read = this.o.scaled;
    if (!read) return new Map();
    const mints = relayedStockMints(db);
    if (!mints.length) return new Map();
    try {
      return await this.o.memo.memo<ReadonlyMap<string, ScaledUi | null>>(`sagitta:scaled:${Bun.hash(mints.join(",")).toString(36)}`, SCALED_EVERY_MS, 3_600_000, () => read(mints), { pin: true });
    } catch (err) {
      this.o.log?.warn("stock multipliers not read; share prices show unscaled", { err: errorMessage(err) });
      return new Map();
    }
  }

  /**
   * A pool market's manipulation cost in ETH (depth.ts), memoized per pool (60 s fresh): a V3 pool's from the indexer's
   * record; a v4 pool's from proven state, its samples carried from one refresh to the next. `quote` converts a quote
   * pool's cost to ETH (reference only); null for the ETH route.
   */
  async depthEth(db: Database, m: SagittaMarket, quote: { readonly quoteUsd: number | null; readonly ethUsd: number | null; readonly decimals: number } | null): Promise<number | null> {
    const nowS = this.nowS();
    if (m.kind === 0) {
      if (quote) return null;
      return this.o.memo.memo<number | null>(`sagitta:depth:v3:${m.source.toLowerCase()}`, 60_000, 300_000, async () => {
        const d = v3Depth(db, m.source, nowS);
        return d ? Number(d.costWei) / 1e18 : null;
      }, { pin: true });
    }
    if (m.kind !== 2 || !m.coin) return null;
    const coin = m.coin;
    type V4Memo = { samples: ProvenV4State[]; cost: bigint | null; quote: Address | null };
    const v = await this.o.memo.memo<V4Memo>(`sagitta:depth:v4:${m.source.toLowerCase()}`, 60_000, 600_000, async (prev) => {
      const pool = v4Pool(db, m.source);
      if (!pool) return { samples: prev?.samples ?? [], cost: null, quote: null };
      const key: PoolKey = { currency0: pool.currency0, currency1: pool.currency1, fee: pool.fee, tickSpacing: pool.tickSpacing, hooks: pool.hooks };
      const client = this.o.client;
      const rpc = client?.request ? { call: <T>(method: string, params: readonly unknown[]) => client.request!({ method, params } as never) as Promise<T> } : null;
      const sample = rpc ? await proveV4State(rpc, key, this.o.deployment?.v4?.poolManager).catch((err) => {
        this.o.log?.warn("v4 depth: no proven state", { pool: pool.poolId, err: errorMessage(err) });
        return null;
      }) : null;
      const samples = keepSamples(prev?.samples ?? [], sample, sample?.ts ?? nowS);
      const d = v4Depth({ key, coin, readings: v4WindowReadings(db, m.source, nowS), samples });
      return { samples, cost: d?.cost ?? null, quote: d?.quote ?? null };
    }, { pin: true });
    if (v.cost === null || v.quote === null) return null;
    return costEth(v.cost, v.quote, quote?.decimals ?? 18, { quote: quote?.quoteUsd ?? null, eth: quote?.ethUsd ?? null });
  }

  /** A Chainlink proxy's latest answer in USD (memoized 15 s fresh, 2 min stale), or null when it cannot be read. */
  private async usd(proxy: Address, decimals: number): Promise<number | null> {
    const client = this.o.client;
    if (!client) return null;
    try {
      return await this.o.memo.memo<number>(`sagitta:usd:${proxy.toLowerCase()}`, 15_000, 120_000, async () => {
        const r = await client.readContract({ address: proxy, abi: ROUND_ABI, functionName: "latestRoundData" });
        const usd = Number(r[1]) / 10 ** decimals;
        if (!(usd > 0)) throw new Error("no price");
        return usd;
      }, { pin: true });
    } catch {
      return null;
    }
  }

  /** The vault's live part: its balance, totalOwed and totals() (each null when unread; nothing without chain access). */
  private async vaultLive(): Promise<BurnLive> {
    const client = this.o.client;
    const vault = this.o.deployment?.core.burnVault;
    if (!client || !vault) return {};
    // each read on its own: one that fails (or a client without it) leaves that figure unread, never the snapshot
    const soft = <T>(f: () => Promise<T>): Promise<T | null> => Promise.resolve().then(f).catch(() => null);
    const [vaultBalance, totalOwed, totals] = await Promise.all([
      soft(() => client.getBalance({ address: vault })),
      soft(() => client.readContract({ address: vault, abi: burnVaultAbi, functionName: "totalOwed" })),
      soft(() => client.readContract({ address: vault, abi: burnVaultAbi, functionName: "totals" })),
    ]);
    return { vaultBalance, totalOwed, totals: totals ? { deposited: totals[0], spent: totals[1], burned: totals[2] } : null };
  }

  /** The burn panel's live part beyond the vault: the Pons hook's pending fees in the coin (null when unread). */
  private async burnLive(house: SagittaMarket, pool: V4Pool | null): Promise<BurnLive> {
    const client = this.o.client;
    if (!client) return {};
    const out: { pendingFees?: bigint | null; pendingTax?: bigint | null } = {};
    if (pool && pool.hooks !== "0x0000000000000000000000000000000000000000" && house.coin) {
      const args = [pool.poolId, house.coin] as const;
      out.pendingFees = await client.readContract({ address: pool.hooks, abi: HOOK_FEES_ABI, functionName: "pendingFees", args }).catch(() => null);
      out.pendingTax = await client.readContract({ address: pool.hooks, abi: HOOK_FEES_ABI, functionName: "pendingCreatorTax", args }).catch(() => null);
    }
    return out;
  }

  /**
   * A market's applied readings as [unix seconds, price], oldest first (its sparkline and chart); `scale` multiplies
   * each (a relayed stock's every point a share price: 1 ÷ the multiplier in force now).
   */
  series(m: SagittaMarket, limit = 500, scale = 1): [number, number][] {
    const db = this.o.db();
    if (!db) return [];
    const out: [number, number][] = [];
    for (const r of marketReadings(db, m.address, { limit })) {
      if (r.tickWad === null) continue;
      const p = priceAt(m, r.tickWad);
      if (p !== null && Number.isFinite(p)) out.push([r.obs ?? r.ts, p * scale]);
    }
    return out;
  }

  /**
   * Every market's display samples by address (samples.ts), [unix seconds, raw price] oldest first: each takes its row's
   * display scale as its applied readings do. Empty without them, or when they cannot be read (the box serves on).
   */
  displaySamples(): ReadonlyMap<string, readonly (readonly [number, number])[]> {
    try {
      return this.o.displaySamples?.(this.nowS()) ?? new Map();
    } catch (err) {
      this.o.log?.warn("display samples not read; the charts show the applied readings", { err: errorMessage(err) });
      return new Map();
    }
  }

  /** The ticker of a market address (the board's), or a short form of the address. */
  async tickers(): Promise<Map<string, string>> {
    const s = await this.snapshot();
    return new Map(s.markets.map((m) => [m.address, s.rows.get(m.address)?.ticker ?? m.symbol ?? m.address.slice(0, 8)]));
  }
}

/**
 * The board's burn totals: the vault's balance and BurnVault.totals() as read (or, unread, as the indexer folded the
 * vault's events), and the burn share the markets still hold. The burned total is in the house token's whole coins,
 * null until the house token is set.
 */
export function burnTotalsOf(db: Database | null, live: BurnLive, rows: ReadonlyMap<string, Market>, house: SagittaMarket | null): BurnTotals | null {
  const v = db ? burnVaultState(db) : null;
  const balance = live.vaultBalance ?? v?.balance ?? null;
  const deposited = live.totals?.deposited ?? v?.deposited ?? null;
  const spent = live.totals?.spent ?? v?.spent ?? null;
  if (balance === null || deposited === null || spent === null) return null;
  const burned = live.totals?.burned ?? v?.burned ?? 0n;
  const token = v?.token ?? null;
  const unit = 10 ** (house?.coinDecimals ?? 18);
  let accrued = 0;
  for (const r of rows.values()) accrued += r.accrued_burn_hype;
  return {
    vault_hype: Number(balance) / 1e18,
    deposited_hype: Number(deposited) / 1e18,
    spent_hype: Number(spent) / 1e18,
    burned_coin: token || house ? Number(burned) / unit : null,
    accrued_hype: accrued,
  };
}

export function emptyRegistry(): RegistryState {
  return {
    versions: [],
    paused: false,
    pausedMarkets: new Set(),
    pausedFeeds: new Set(),
    sunsetMarkets: new Set(),
    guardian: null,
    blockedCoins: new Set(),
    closedFeeds: new Set(),
    minMint: null,
    proofFee: null,
    quotes: new Map(),
    pins: new Map(),
    quotePins: new Map(),
  };
}

const ROUND_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;
