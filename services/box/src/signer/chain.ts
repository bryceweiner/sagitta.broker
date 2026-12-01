// What the signer reads from Elysium for a request (S9b review's rule, kept: a socket client is never trusted to
// choose what is signed): the relayed feed itself (its owner, which must be the signer set; the Solana account it
// relays; its decimals; its newest rounds, each round's ref read from the round's storage word), the markets that read
// it, found from the Registry's MarketRegistered events (every factory version registers each of its markets there,
// with the listing's kind and source: a Feed market's source is the feed), each market's needsWork() barrier, the
// SignerSet's own reads (the Registry it is bound to, the feed it predicts for a source), and Elysium's newest block
// time. Memecoins (M3): the Registry's PoolFeedListed events, folded beside the markets (a pool feed's origin and pool:
// its source word is a hash, so the event is where a keeper finds them), and a pool feed's own reads (the Registry's
// poolFeedOf and entry, the feed's description, whether an address holds code). The live reads go through the box's
// routing; the tests stand in a fake.

import type { Database } from "bun:sqlite";
import { originOfId, poolOfWord, type RelayedOriginKey } from "@sagitta/config/origins";
import { decodeStoredRound, MarketKind, MarketStatus, marketAbi, read, readAll, registryAbi, relayedFeedAbi, roundIdOf, roundNumberOf, roundSlotOf, signerSetAbi, type StoredRound } from "@sagitta/sdk";
import { type Address, type Chain, createPublicClient, custom, decodeEventLog, getAddress, type Hex, toEventSelector } from "viem";
import type { BoundRpc } from "../rpc/logs";
import type { RefusalCause } from "./protocol";

/** A request the signer will not sign, with why and its cause (protocol.ts RefusalCause). */
export class Refusal extends Error {
  constructor(
    readonly why: string,
    readonly category: RefusalCause = "rule",
  ) {
    super(why);
    this.name = "Refusal";
  }
}

/** A feed's round: its number (1, 2, …), and its stored fields. */
export interface FeedRound extends StoredRound {
  readonly n: bigint;
}

/** A relayed feed as the signer reads it. */
export interface FeedFacts {
  readonly feed: Address;
  /** RelayedFeed.owner(): the SignerSet that deployed it. */
  readonly owner: Address;
  /** The Solana account it relays (bytes32). */
  readonly source: Hex;
  readonly decimals: number;
  /** The newest round, or null before the first. */
  readonly latest: FeedRound | null;
}

/** A market reading a feed, with what it waits for: needsWork().barrier (0 when nothing waits, or Frozen). */
export interface MarketWait {
  readonly market: Address;
  readonly barrier: number;
}

export interface ElysiumReads {
  /** The feed's facts and newest round. */
  feed(feed: Address, signal?: AbortSignal): Promise<FeedFacts>;
  /** Round `n` of the feed, or null past the newest. */
  round(feed: Address, n: bigint, signal?: AbortSignal): Promise<FeedRound | null>;
  /**
   * The markets that read the feed and their barriers. Throws Refusal (cause `rpc`) while the market list is still
   * being read.
   */
  markets(feed: Address, signal?: AbortSignal): Promise<MarketWait[]>;
  /**
   * Every feed a Feed market of any version reads while one of them is not Frozen (the signer's walker keeps their stock
   * mints walked; a feed whose markets are all frozen needs no round again). Throws Refusal (cause `rpc`) while the
   * market list is still being read. Optional: reads without it list none.
   */
  marketFeeds?(signal?: AbortSignal): Promise<Address[]>;
  /** Elysium's newest block time (unix seconds). */
  tipTime(signal?: AbortSignal): Promise<number>;
  /**
   * The SignerSet's reads: the Registry it is bound to, the feed it deploys for a source, decimals and description, and
   * whether a key is one of its active signers.
   */
  signerSet?: SignerSetReads;
  /**
   * The Registry's pool feed for a pool's source word (poolFeedOf) and, when there is one, its entry (feed()): null when
   * the pool has no feed listed. Optional: reads without it sign no pool round.
   */
  poolFeedOf?(source: Hex, signal?: AbortSignal): Promise<PoolFeedEntry | null>;
  /** A relayed feed's description(). Optional, as above. */
  description?(feed: Address, signal?: AbortSignal): Promise<string>;
  /** Whether an address holds code. Optional, as above. */
  code?(address: Address, signal?: AbortSignal): Promise<boolean>;
}

/** A pool's listed feed: its id (ListingLib.feedId of its proxy), its proxy, its class and whether it lists. */
export interface PoolFeedEntry {
  readonly feedId: Hex;
  readonly proxy: Address;
  readonly feedClass: number;
  readonly listable: boolean;
}

export interface SignerSetReads {
  registry(set: Address, signal?: AbortSignal): Promise<Address>;
  predictFeed(set: Address, source: Hex, decimals: number, description: string, signal?: AbortSignal): Promise<Address>;
  /** SignerSet.isSigner(account): an active signer, whose signature a post counts (the sentinel or the guardian removes one). */
  isSigner(set: Address, account: Address, signal?: AbortSignal): Promise<boolean>;
}

/**
 * The feed's rounds observed at or after `since`, newest last, read back from the newest while they are (at most
 * `max`): what the thresholds at or after `since` can be matured by.
 */
export async function roundsSince(reads: Pick<ElysiumReads, "round">, feed: Address, latest: FeedRound | null, since: bigint, max = 16, signal?: AbortSignal): Promise<FeedRound[]> {
  const out: FeedRound[] = [];
  let r = latest;
  while (r && BigInt(r.observedAt) >= since && out.length < max) {
    out.unshift(r);
    r = r.n > 1n ? await reads.round(feed, r.n - 1n, signal) : null;
  }
  return out;
}

/** Registry's MarketRegistered(market indexed, version indexed, listingKey indexed, record). */
export const MARKET_REGISTERED = toEventSelector(registryAbi.find((x) => x.type === "event" && x.name === "MarketRegistered")!);

/** One market as the Registry registered it: its factory version, its kind and its source (a Feed market's feed). */
export interface RegisteredMarket {
  readonly market: Address;
  readonly version: number;
  readonly kind: number;
  readonly source: Address;
}

/** A MarketRegistered log's market, version, kind and source (the record's listing), or null for any other log. */
export function registeredMarketOf(log: { topics: readonly Hex[]; data: Hex }): RegisteredMarket | null {
  if (log.topics[0]?.toLowerCase() !== MARKET_REGISTERED) return null;
  try {
    const { args } = decodeEventLog({ abi: registryAbi, eventName: "MarketRegistered", topics: log.topics as [Hex, ...Hex[]], data: log.data });
    const a = args as unknown as { market: Address; version: number; record: { listing: { kind: number; source: Address } } };
    return { market: getAddress(a.market), version: Number(a.version), kind: Number(a.record.listing.kind), source: getAddress(a.record.listing.source) };
  } catch {
    return null;
  }
}

/** Registry's PoolFeedListed(feedId indexed, feed indexed, origin indexed, pool). */
export const POOL_FEED_LISTED = toEventSelector(registryAbi.find((x) => x.type === "event" && x.name === "PoolFeedListed")!);

/** A pool feed as the Registry listed it: the feed, its id, its origin and its pool (as the origin writes it). */
export interface ListedPoolFeed {
  readonly feed: Address;
  readonly feedId: Hex;
  readonly origin: RelayedOriginKey;
  /** A PumpSwap pool account (base58) or a v4 PoolId (lower-case hex). */
  readonly pool: string;
  readonly block: number;
}

/** A PoolFeedListed log's feed, id, origin and pool, or null for any other log (or an origin no relayed one). */
export function poolFeedListedOf(log: { topics: readonly Hex[]; data: Hex; blockNumber?: Hex }): ListedPoolFeed | null {
  if (log.topics[0]?.toLowerCase() !== POOL_FEED_LISTED || log.topics.length < 4) return null;
  try {
    const { args } = decodeEventLog({ abi: registryAbi, eventName: "PoolFeedListed", topics: log.topics as [Hex, ...Hex[]], data: log.data });
    const a = args as unknown as { feedId: Hex; feed: Address; origin: Hex; pool: Hex };
    const origin = originOfId(a.origin);
    if (origin !== "solana" && origin !== "robinhood") return null;
    const pool = poolOfWord(origin, a.pool);
    if (!pool) return null;
    return { feed: getAddress(a.feed), feedId: a.feedId.toLowerCase() as Hex, origin, pool, block: log.blockNumber ? Number(BigInt(log.blockNumber)) : 0 };
  } catch {
    return null;
  }
}

/**
 * Every market of the deployment by the feed it reads, whatever factory version listed it: the Registry's
 * MarketRegistered events from the deployment's first block (each factory version registers every market it creates
 * with the Registry, in the same transaction), scanned forward and kept in sqlite with the cursor, so a restart scans
 * only what came since, and a version added later through the timelock is followed with no change here. One refresh scans
 * at most `maxBlocks`, window by window (`windowBlocks`), saving its place after each, and starts no window once it has
 * run for `budgetMs`, as the keeper's MarketDirectory does: a box far behind the deployment's first block (the public
 * endpoint alone serves 2 calls a second, 1,000 blocks each) catches up over several refreshes, and a caller's deadline
 * that cuts a scan short (the relay chore's 45 s) costs only the window it cut. The signer refuses while its list is
 * still behind the safe head. One scan runs at a time: a request that arrives while one runs shares it, so requests the
 * keeper stopped waiting for (the server finishes each one) never pile up scans of the same blocks while a long list
 * catches up.
 */
export class RegistryMarkets {
  readonly #db: Database;
  readonly #registry: string;
  readonly #from: number;
  readonly #maxBlocks: number;
  readonly #windowBlocks: number;
  readonly #budgetMs: number;
  readonly #clock: () => number;
  /** The scan in flight, shared by every request that arrives while it runs. */
  #scanning: Promise<boolean> | null = null;

  /**
   * maxBlocks: most blocks one refresh reads (default 200,000). windowBlocks: blocks per saved window (default 20,000).
   * budgetMs: how long one refresh keeps starting windows (default 30 s, under the relay chore's 45 s). clock: the
   * budget's clock (default Date.now).
   */
  constructor(db: Database, o: { registry: Address; fromBlock: number; maxBlocks?: number; windowBlocks?: number; budgetMs?: number; clock?: () => number }) {
    this.#db = db;
    this.#registry = o.registry.toLowerCase();
    this.#from = o.fromBlock;
    this.#maxBlocks = o.maxBlocks ?? 200_000;
    this.#windowBlocks = o.windowBlocks ?? 20_000;
    this.#budgetMs = o.budgetMs ?? 30_000;
    this.#clock = o.clock ?? Date.now;
    db.exec(
      "CREATE TABLE IF NOT EXISTS registry_markets (registry TEXT NOT NULL, market TEXT NOT NULL, version INTEGER NOT NULL, kind INTEGER NOT NULL, source TEXT NOT NULL, PRIMARY KEY (registry, market)) STRICT",
    );
    db.exec("CREATE INDEX IF NOT EXISTS registry_markets_source ON registry_markets (registry, source)");
    db.exec("CREATE TABLE IF NOT EXISTS registry_markets_cursor (registry TEXT PRIMARY KEY, block INTEGER NOT NULL) STRICT");
    // the pool feeds the Registry listed (PoolFeedListed), folded by the same scan: every Registry that lists pool feeds
    // is a deployment since memecoins (M1), so its cursor starts with this table
    db.exec(
      "CREATE TABLE IF NOT EXISTS registry_pool_feeds (registry TEXT NOT NULL, feed TEXT NOT NULL, feed_id TEXT NOT NULL, origin TEXT NOT NULL, pool TEXT NOT NULL, block INTEGER NOT NULL, PRIMARY KEY (registry, feed)) STRICT",
    );
  }

  /** The Registry the list belongs to (lowercase). */
  get registry(): Address {
    return this.#registry as Address;
  }

  /** The last block scanned (the first block less one before any scan). */
  get cursor(): number {
    return this.#db.query<{ block: number }, [string]>("SELECT block FROM registry_markets_cursor WHERE registry = ?").get(this.#registry)?.block ?? this.#from - 1;
  }

  /** Scans the Registry's logs on toward `safeHead`; true once caught up. A call while a scan runs shares that scan. */
  refresh(rpc: Pick<BoundRpc, "getLogs">, safeHead: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.#scanning) {
      this.#scanning = this.#scan(rpc, safeHead, signal).finally(() => {
        this.#scanning = null;
      });
    }
    return this.#scanning;
  }

  async #scan(rpc: Pick<BoundRpc, "getLogs">, safeHead: number, signal?: AbortSignal): Promise<boolean> {
    const first = this.cursor + 1;
    if (first > safeHead) return true;
    const last = Math.min(safeHead, first + this.#maxBlocks - 1);
    const put = this.#db.query("INSERT OR IGNORE INTO registry_markets (registry, market, version, kind, source) VALUES (?, ?, ?, ?, ?)");
    const putPool = this.#db.query("INSERT OR IGNORE INTO registry_pool_feeds (registry, feed, feed_id, origin, pool, block) VALUES (?, ?, ?, ?, ?, ?)");
    const move = this.#db.query("INSERT INTO registry_markets_cursor (registry, block) VALUES (?, ?) ON CONFLICT (registry) DO UPDATE SET block = excluded.block");
    const started = this.#clock();
    for (let from = first; from <= last; ) {
      // past the budget no window starts (the first always does, so every refresh moves on): the next refresh goes on
      if (from > first && this.#clock() - started >= this.#budgetMs) return false;
      const to = Math.min(last, from + this.#windowBlocks - 1);
      const logs = await rpc.getLogs({ fromBlock: from, toBlock: to, address: this.#registry as Address, topics: [[MARKET_REGISTERED, POOL_FEED_LISTED]] }, signal ? { signal } : {});
      // the window's markets and pool feeds and the cursor past it in one transaction: a scan cut short later keeps this
      // window
      this.#db.transaction(() => {
        for (const l of logs) {
          if (l.removed || l.address.toLowerCase() !== this.#registry) continue;
          const m = registeredMarketOf(l);
          if (m) put.run(this.#registry, m.market.toLowerCase(), m.version, m.kind, m.source.toLowerCase());
          const p = poolFeedListedOf(l);
          if (p) putPool.run(this.#registry, p.feed.toLowerCase(), p.feedId, p.origin, p.pool, p.block);
        }
        move.run(this.#registry, to);
      })();
      from = to + 1;
    }
    return last >= safeHead;
  }

  /** The Feed markets reading `feed`, of every version, as far as the scan has read. */
  of(feed: Address): Address[] {
    return this.#db
      .query<{ market: string }, [string, string, number]>("SELECT market FROM registry_markets WHERE registry = ? AND source = ? AND kind = ? ORDER BY market")
      .all(this.#registry, feed.toLowerCase(), MarketKind.Feed)
      .map((r) => getAddress(r.market));
  }

  /** Every market of every version and kind, lowercase, as far as the scan has read (the keeper's market chores). */
  markets(): Address[] {
    return this.#db.query<{ market: string }, [string]>("SELECT market FROM registry_markets WHERE registry = ? ORDER BY market").all(this.#registry).map((r) => r.market as Address);
  }

  /**
   * The V4 markets (kind V4) of every version, lowercase, as far as the scan has read: version 2's (V4MarketFactory,
   * Montra coins), which the v4 prover, its alarm and the make-whole check watch.
   */
  v4Markets(): Address[] {
    return this.#db
      .query<{ market: string }, [string, number]>("SELECT market FROM registry_markets WHERE registry = ? AND kind = ? ORDER BY market")
      .all(this.#registry, MarketKind.V4)
      .map((r) => r.market as Address);
  }

  /** Every pool feed the Registry listed, by feed, as far as the scan has read. */
  poolFeeds(): Map<Address, ListedPoolFeed> {
    const rows = this.#db
      .query<{ feed: string; feed_id: string; origin: string; pool: string; block: number }, [string]>("SELECT feed, feed_id, origin, pool, block FROM registry_pool_feeds WHERE registry = ? ORDER BY block, feed")
      .all(this.#registry);
    return new Map(rows.map((r) => [getAddress(r.feed), { feed: getAddress(r.feed), feedId: r.feed_id as Hex, origin: r.origin as RelayedOriginKey, pool: r.pool, block: r.block }]));
  }

  /** Every Feed market of every version, by the feed it reads, as far as the scan has read. */
  feeds(): Map<Address, Address[]> {
    const out = new Map<Address, Address[]>();
    const rows = this.#db.query<{ market: string; source: string }, [string, number]>("SELECT market, source FROM registry_markets WHERE registry = ? AND kind = ? ORDER BY source, market").all(this.#registry, MarketKind.Feed);
    for (const r of rows) {
      const feed = getAddress(r.source);
      out.set(feed, [...(out.get(feed) ?? []), getAddress(r.market)]);
    }
    return out;
  }
}

/** Blocks below the head the market scan stops at, as the keeper's directory does. */
export const SAFE_HEAD_LAG = 20;

export interface LiveReadsOptions {
  /** Elysium, at the signer's priority. */
  readonly rpc: BoundRpc;
  readonly chain: Chain;
  /** The deployment's Registry and its markets' scan, or null (no deployment: every feed reads as unread by markets). */
  readonly markets: RegistryMarkets | null;
  /** The deployment's Registry for the pool feed reads, when `markets` does not name it. */
  readonly registry?: Address;
}

/** The live reads over the box's routing. */
export function liveElysiumReads(o: LiveReadsOptions): ElysiumReads {
  const client = (signal?: AbortSignal) =>
    createPublicClient({
      chain: o.chain,
      transport: custom({ request: ({ method, params }: { method: string; params?: unknown }) => o.rpc.call(method, Array.isArray(params) ? params : params === undefined ? [] : [params], signal ? { signal } : {}) }, { retryCount: 0 }),
    });
  /** The market list scanned up to the safe head, else Refusal (cause `rpc`): it is still being read. */
  const caughtUp = async (markets: RegistryMarkets, signal?: AbortSignal): Promise<void> => {
    const head = Number(BigInt(await o.rpc.call<Hex>("eth_blockNumber", [], signal ? { signal } : {})));
    if (!(await markets.refresh(o.rpc, head - SAFE_HEAD_LAG, signal))) throw new Refusal(`the market list is still being read (to block ${markets.cursor} of ${head - SAFE_HEAD_LAG})`, "rpc");
  };
  const word = async (feed: Address, n: bigint, signal?: AbortSignal): Promise<StoredRound> =>
    decodeStoredRound(await o.rpc.call<Hex>("eth_getStorageAt", [feed, roundSlotOf(n), "latest"], signal ? { signal } : {}));
  const roundOf = async (feed: Address, n: bigint, signal?: AbortSignal): Promise<FeedRound | null> => {
    if (n < 1n) return null;
    const c = client(signal);
    const [rd, w] = await Promise.all([c.readContract({ address: feed, abi: relayedFeedAbi, functionName: "getRoundData", args: [roundIdOf(n)] }), word(feed, n, signal)]);
    if (rd[3] === 0n) return null;
    // the getter and the stored word must agree on the round (a word read at another block, or a layout this code does
    // not know, is never taken for its ref)
    if (w.answer !== rd[1] || BigInt(w.observedAt) !== rd[2] || BigInt(w.postedAt) !== rd[3] || BigInt(w.flags) !== rd[4]) throw new Refusal(`the feed's round ${n} does not read the same from its storage`, "rpc");
    return { n, ...w };
  };
  return {
    async feed(feed, signal) {
      const c = client(signal);
      const [owner, source, decimals, latest] = await readAll(c, [read(feed, relayedFeedAbi, "owner"), read(feed, relayedFeedAbi, "source"), read(feed, relayedFeedAbi, "decimals"), read(feed, relayedFeedAbi, "latestRoundData")] as const);
      const n = roundNumberOf(latest[0]);
      return { feed, owner, source, decimals, latest: n === 0n ? null : await roundOf(feed, n, signal) };
    },
    round: roundOf,
    async markets(feed, signal) {
      if (!o.markets) return [];
      await caughtUp(o.markets, signal);
      const markets = o.markets.of(feed);
      if (!markets.length) return [];
      const work = await readAll(client(signal), markets.map((m) => read(m, marketAbi, "needsWork")));
      return markets.map((m, i) => ({ market: m, barrier: Number((work[i] as { barrier: number }).barrier) }));
    },
    async marketFeeds(signal) {
      if (!o.markets) return [];
      await caughtUp(o.markets, signal);
      const feeds = [...o.markets.feeds()];
      const markets = feeds.flatMap(([, ms]) => ms);
      if (!markets.length) return [];
      // each market's status at one block (Active, Sunset or Frozen): a Sunset market still waits for rounds until it
      // freezes, a Frozen one never reads its feed again (review, 2026-11-30: a busy mint whose markets all retired was
      // walked for good)
      const status = await readAll(client(signal), markets.map((m) => read(m, marketAbi, "status")));
      const live = new Set(markets.filter((_, i) => Number(status[i]) !== MarketStatus.Frozen));
      return feeds.filter(([, ms]) => ms.some((m) => live.has(m))).map(([feed]) => feed);
    },
    async tipTime(signal) {
      const b = await o.rpc.call<{ timestamp?: string } | null>("eth_getBlockByNumber", ["latest", false], signal ? { signal } : {});
      if (!b?.timestamp) throw new Error("Elysium's newest block did not read");
      return Number(BigInt(b.timestamp));
    },
    async poolFeedOf(source, signal) {
      const registry = (o.registry ?? o.markets?.registry) as Address | undefined;
      if (!registry) throw new Refusal("no Registry to read a pool feed from", "rule");
      const c = client(signal);
      const id = await c.readContract({ address: registry, abi: registryAbi, functionName: "poolFeedOf", args: [source] });
      if (BigInt(id) === 0n) return null;
      const f = (await c.readContract({ address: registry, abi: registryAbi, functionName: "feed", args: [id] })) as { proxy: Address; feedClass: number; listable: boolean };
      return { feedId: id.toLowerCase() as Hex, proxy: getAddress(f.proxy), feedClass: Number(f.feedClass), listable: f.listable };
    },
    async description(feed, signal) {
      return await client(signal).readContract({ address: feed, abi: relayedFeedAbi, functionName: "description" });
    },
    async code(address, signal) {
      const c = await o.rpc.call<Hex>("eth_getCode", [address, "latest"], signal ? { signal } : {});
      return !!c && c !== "0x";
    },
    signerSet: {
      async registry(set, signal) {
        return getAddress(await client(signal).readContract({ address: set, abi: signerSetAbi, functionName: "registry" }));
      },
      async predictFeed(set, source, decimals, description, signal) {
        return getAddress(await client(signal).readContract({ address: set, abi: signerSetAbi, functionName: "predictFeed", args: [source, decimals, description] }));
      },
      async isSigner(set, account, signal) {
        return await client(signal).readContract({ address: set, abi: signerSetAbi, functionName: "isSigner", args: [account] });
      },
    },
  };
}
