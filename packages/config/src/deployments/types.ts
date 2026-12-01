// Sagitta's own deployments, one JSON record per chain (`<chainId>.json`, written by the deploy scripts), and the typed
// loader every package reads them through. A record is either "pending" (nothing deployed yet) or "deployed" with every
// address the app, the box and the docs use. Each chain's record has its own module (`./46630`), and the package's main
// entry imports none of them, so a build only ever carries the records it imports.

import type { Address, FeedClassName } from "../rh";

export type Hex32 = `0x${string}`;

export type DeployedCoin = {
  readonly symbol: string;
  readonly name: string;
  readonly address: Address;
  /** The coin's WETH pool on the deployment's Uniswap V3 factory. */
  readonly pool: Address;
  readonly fee: number;
  /** The coin names its pool through liquidityPool() (a designated listing). */
  readonly designated: boolean;
};

/**
 * A test coin with one hookless native-ETH Uniswap v4 pool, pinned by the setup for version 2 (the testnet, which has no
 * Pons V2): the pool key is (native ETH, the coin, fee, tickSpacing, no hook).
 */
export type DeployedV4Coin = {
  readonly symbol: string;
  readonly name: string;
  readonly address: Address;
  /** keccak256 of the pool key (v4-core PoolId). */
  readonly poolId: Hex32;
  /** The pool's V4PoolOracle, the Registry's pin for the coin. */
  readonly oracle: Address;
  readonly fee: number;
  readonly tickSpacing: number;
  /** The staging tool that funds and trades the pool through the PoolManager. */
  readonly poolTool: Address;
};

export type DeployedFeed = {
  /** The side-token stem (the Registry entry's symbol). */
  readonly symbol: string;
  readonly description: string;
  /** The Registry's feed id: "SAGITTA.FEED" ‖ proxy. */
  readonly feedId: Hex32;
  readonly proxy: Address;
  readonly aggregator: Address;
  readonly decimals: number;
  readonly feedClass: FeedClassName;
  /** The chain-4663 Chainlink proxy whose answers this feed mirrors. */
  readonly source: Address;
};

export type DeployedStock = {
  readonly symbol: string;
  readonly address: Address;
  readonly uid: Hex32;
  /** Blocked by the launch setup (as feed-priced stock tokens are), else refused by the StockFactory check. */
  readonly blocked: boolean;
};

export type Deployment = {
  readonly chainId: number;
  readonly status: "deployed";
  /**
   * The first block of the deployment (its first contract's), where the indexer and the keeper's market scan start.
   * The mainnet record carries it (scripts/mainnet-record.ts); the staging record keeps its own in 46630.ts.
   */
  readonly startBlock?: number;
  readonly deployer: Address;
  readonly weth: Address;
  readonly core: {
    readonly timelock: Address;
    readonly burnVault: Address;
    readonly registry: Address;
    readonly marketImpl: Address;
    readonly factory: Address;
    readonly sideImpl: Address;
  };
  /**
   * Version 2 (Uniswap v4 listings on proven readings): V4StateRoots, its pool-oracle implementation, the
   * V4MarketFactory and its side-token implementation, the PoolManager the roots prove against, and the proof fee the
   * setup set. The mainnet record always carries it; a deployment without v4 (the testnet) has none.
   */
  readonly v4?: {
    readonly stateRoots: Address;
    readonly oracleImpl: Address;
    readonly factory: Address;
    readonly sideImpl: Address;
    readonly poolManager: Address;
    /** Wei, as a decimal string (it does not fit a safe integer). */
    readonly proofFee: string;
  };
  /** Version 2's pinned test coins (the testnet only; mainnet's v4 coins list on their Pons V2 pools). */
  readonly v4Coins?: readonly DeployedV4Coin[];
  /** The quote tokens other than ETH the setup allowlisted (Registry.setQuote), by symbol. */
  readonly quotes?: readonly { readonly symbol: string; readonly address: Address }[];
  readonly governance: {
    /** The 1-of-1 Safe: proposer and canceller on the timelock (the executor is open: anyone executes). */
    readonly safe: Address;
    readonly guardian: Address;
    /** Seconds. */
    readonly timelockDelay: number;
  };
  readonly uniswapV3: {
    readonly factory: Address;
    readonly nonfungiblePositionManager: Address;
    readonly swapRouter02: Address;
    readonly quoterV2: Address;
    readonly positionDescriptor: Address;
    /** The NFTDescriptor library the staging deploy links; mainnet's Uniswap deployment does not list it. */
    readonly nftDescriptor?: Address;
    readonly poolInitCodeHash: Hex32;
  };
  /** owner() of every feed proxy the Registry accepts on this chain. */
  readonly feedOwner: Address;
  readonly requesterGate: Address;
  readonly coins: readonly DeployedCoin[];
  readonly feeds: readonly DeployedFeed[];
  readonly stocks: { readonly factory: Address; readonly tokens: readonly DeployedStock[] };
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;

class Reader {
  constructor(readonly where: string) {}

  fail(path: string, what: string): never {
    throw new Error(`${this.where}: ${path} ${what}`);
  }

  obj(v: unknown, path: string): Record<string, unknown> {
    if (typeof v !== "object" || v === null || Array.isArray(v)) this.fail(path, "is not an object");
    return v as Record<string, unknown>;
  }

  arr(v: unknown, path: string): unknown[] {
    if (!Array.isArray(v) || v.length === 0) this.fail(path, "is not a non-empty array");
    return v;
  }

  str(o: Record<string, unknown>, k: string, path: string): string {
    const v = o[k];
    if (typeof v !== "string" || v.length === 0) this.fail(`${path}.${k}`, "is not a non-empty string");
    return v;
  }

  addr(o: Record<string, unknown>, k: string, path: string): Address {
    const v = this.str(o, k, path);
    if (!ADDRESS.test(v) || /^0x0{40}$/.test(v)) this.fail(`${path}.${k}`, "is not a nonzero 20-byte address");
    return v as Address;
  }

  hex32(o: Record<string, unknown>, k: string, path: string): Hex32 {
    const v = this.str(o, k, path);
    if (!HEX32.test(v)) this.fail(`${path}.${k}`, "is not 32 bytes of hex");
    return v as Hex32;
  }

  int(o: Record<string, unknown>, k: string, path: string): number {
    const v = o[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) this.fail(`${path}.${k}`, "is not a non-negative integer");
    return v;
  }

  bool(o: Record<string, unknown>, k: string, path: string): boolean {
    const v = o[k];
    if (typeof v !== "boolean") this.fail(`${path}.${k}`, "is not a boolean");
    return v;
  }
}

/**
 * Checks a raw record against `chainId` and returns it typed: null while it is pending, the deployment once deployed.
 * Throws on anything else, so a malformed record fails at load time and never reaches a client.
 */
export function parseDeployment(raw: unknown, chainId: number): Deployment | null {
  const r = new Reader(`deployments/${chainId}.json`);
  const o = r.obj(raw, "record");
  if (o.chainId !== chainId) r.fail("chainId", `is not ${chainId}`);
  if (o.status === "pending") return null;
  if (o.status !== "deployed") r.fail("status", 'is neither "pending" nor "deployed"');
  const core = r.obj(o.core, "core");
  const gov = r.obj(o.governance, "governance");
  const uni = r.obj(o.uniswapV3, "uniswapV3");
  const stocks = r.obj(o.stocks, "stocks");
  const v4 = o.v4 === undefined ? undefined : r.obj(o.v4, "v4");
  return {
    chainId,
    status: "deployed",
    ...(o.startBlock === undefined ? {} : { startBlock: r.int(o, "startBlock", "record") }),
    deployer: r.addr(o, "deployer", "record"),
    weth: r.addr(o, "weth", "record"),
    core: {
      timelock: r.addr(core, "timelock", "core"),
      burnVault: r.addr(core, "burnVault", "core"),
      registry: r.addr(core, "registry", "core"),
      marketImpl: r.addr(core, "marketImpl", "core"),
      factory: r.addr(core, "factory", "core"),
      sideImpl: r.addr(core, "sideImpl", "core"),
    },
    ...(v4 === undefined
      ? {}
      : {
          v4: {
            stateRoots: r.addr(v4, "stateRoots", "v4"),
            oracleImpl: r.addr(v4, "oracleImpl", "v4"),
            factory: r.addr(v4, "factory", "v4"),
            sideImpl: r.addr(v4, "sideImpl", "v4"),
            poolManager: r.addr(v4, "poolManager", "v4"),
            proofFee: /^[1-9][0-9]{0,29}$/.test(String(v4.proofFee)) ? String(v4.proofFee) : r.fail("v4.proofFee", "is not a positive decimal wei amount"),
          },
        }),
    ...(o.v4Coins === undefined
      ? {}
      : {
          v4Coins: r.arr(o.v4Coins, "v4Coins").map((v, i) => {
            const c = r.obj(v, `v4Coins[${i}]`);
            const p = `v4Coins[${i}]`;
            return {
              symbol: r.str(c, "symbol", p),
              name: r.str(c, "name", p),
              address: r.addr(c, "address", p),
              poolId: r.hex32(c, "poolId", p),
              oracle: r.addr(c, "oracle", p),
              fee: r.int(c, "fee", p),
              tickSpacing: r.int(c, "tickSpacing", p),
              poolTool: r.addr(c, "poolTool", p),
            };
          }),
        }),
    ...(o.quotes === undefined
      ? {}
      : {
          quotes: r.arr(o.quotes, "quotes").map((v, i) => {
            const q = r.obj(v, `quotes[${i}]`);
            return { symbol: r.str(q, "symbol", `quotes[${i}]`), address: r.addr(q, "address", `quotes[${i}]`) };
          }),
        }),
    governance: {
      safe: r.addr(gov, "safe", "governance"),
      guardian: r.addr(gov, "guardian", "governance"),
      timelockDelay: r.int(gov, "timelockDelay", "governance"),
    },
    uniswapV3: {
      factory: r.addr(uni, "factory", "uniswapV3"),
      nonfungiblePositionManager: r.addr(uni, "nonfungiblePositionManager", "uniswapV3"),
      swapRouter02: r.addr(uni, "swapRouter02", "uniswapV3"),
      quoterV2: r.addr(uni, "quoterV2", "uniswapV3"),
      positionDescriptor: r.addr(uni, "positionDescriptor", "uniswapV3"),
      ...(uni.nftDescriptor === undefined ? {} : { nftDescriptor: r.addr(uni, "nftDescriptor", "uniswapV3") }),
      poolInitCodeHash: r.hex32(uni, "poolInitCodeHash", "uniswapV3"),
    },
    feedOwner: r.addr(o, "feedOwner", "record"),
    requesterGate: r.addr(o, "requesterGate", "record"),
    coins: r.arr(o.coins, "coins").map((v, i) => {
      const c = r.obj(v, `coins[${i}]`);
      const p = `coins[${i}]`;
      return {
        symbol: r.str(c, "symbol", p),
        name: r.str(c, "name", p),
        address: r.addr(c, "address", p),
        pool: r.addr(c, "pool", p),
        fee: r.int(c, "fee", p),
        designated: r.bool(c, "designated", p),
      };
    }),
    feeds: r.arr(o.feeds, "feeds").map((v, i) => {
      const f = r.obj(v, `feeds[${i}]`);
      const p = `feeds[${i}]`;
      const cls = r.str(f, "feedClass", p);
      const feedClass: FeedClassName =
        cls === "Crypto" || cls === "Equity24x5" ? cls : r.fail(`${p}.feedClass`, "is neither Crypto nor Equity24x5");
      return {
        symbol: r.str(f, "symbol", p),
        description: r.str(f, "description", p),
        feedId: r.hex32(f, "feedId", p),
        proxy: r.addr(f, "proxy", p),
        aggregator: r.addr(f, "aggregator", p),
        decimals: r.int(f, "decimals", p),
        feedClass,
        source: r.addr(f, "source", p),
      };
    }),
    stocks: {
      factory: r.addr(stocks, "factory", "stocks"),
      tokens: r.arr(stocks.tokens, "stocks.tokens").map((v, i) => {
        const t = r.obj(v, `stocks.tokens[${i}]`);
        const p = `stocks.tokens[${i}]`;
        return { symbol: r.str(t, "symbol", p), address: r.addr(t, "address", p), uid: r.hex32(t, "uid", p), blocked: r.bool(t, "blocked", p) };
      }),
    },
  };
}


// ---------------------------------------------------------------------------------------------------------------
// Elysium (chains 99901 and 99801)
// ---------------------------------------------------------------------------------------------------------------

/** One launch feed the deploy listed: a RelayedFeed the SignerSet deployed, as core.json's `feeds` row. */
export type ElysiumFeed = {
  /** The Registry entry's stem (the side tokens' symbols less UP and DN). Stock tokens of different issuers share one. */
  readonly symbol: string;
  /** The source it relays, as its 32 bytes: a stock token's mint or a Chainlink feed account. No two feeds share one. */
  readonly source: Hex32;
  /** The RelayedFeed: the Registry's proxy for it, and the price source every market on it reads. */
  readonly feed: Address;
  readonly decimals: number;
  readonly description: string;
  readonly feedClass: FeedClassName;
};

/**
 * The burn's launch values (BurnVault.bootstrap before the seal): the house token, its Montra pool's id, the pool's
 * V4PoolOracle, the price source (V4BurnPrice), the burner (V4Burner) with its skim, and the vault's max spend.
 */
export type ElysiumBurn = {
  readonly token: Address;
  readonly poolId: Hex32;
  readonly oracle: Address;
  readonly priceSource: Address;
  readonly burner: Address;
  /** V4Burner.skimBps(): Montra's buy fee in basis points, which the burner keeps back from each spend. */
  readonly skimBps: number;
  /** BurnVault.maxSpend(), in wei, as a decimal string (it does not fit a safe integer). */
  readonly maxSpend: string;
};

/**
 * An Elysium deployment record (docs/decisions.md, "Deploy record", shared decision 2), written from script/Deploy.s.sol's
 * core.json by scripts/elysium-record.ts. Its shape is the decision's: the chain, the status ("pending" until the
 * bootstrap is recorded, then "deployed"), the first block, the timelock's delay, WHYPE, the core (the SignerSet, the
 * Market's four facets, V4StateRoots and the HYPE/USD display feed among it), the launch feeds as an array (a stem may
 * repeat), the burn's launch values (null until a deploy sets them) and the governance keys. Two fields more than the
 * decision lists: `core.sideImpl` (the MarketFactory's side-token implementation), because every SDK read and build of a
 * market's tokens needs it, and `core.v4Factory` (the memecoins plan: V4MarketFactory, version 2, which lists Montra
 * coins' V4 markets on V4StateRoots). No Uniswap V3, coins, quotes, requester gate or stock factory: every other market
 * is a Feed market on a relayed feed.
 */
export type ElysiumDeployment = {
  readonly chainId: number;
  readonly status: "pending" | "deployed";
  /** The first block of the deployment (Elysium's own number), where the indexer and the box's market scans start. */
  readonly startBlock: number;
  /** The timelock's minimum delay, in seconds. */
  readonly timelockDelay: number;
  /** WHYPE: the Registry's weth(). */
  readonly weth: Address;
  readonly core: {
    readonly timelock: Address;
    readonly burnVault: Address;
    readonly registry: Address;
    /** The price signers and their threshold: every relayed feed's deployer and owner, the Registry's feed owner and guardian. */
    readonly signerSet: Address;
    /** The Market router, the implementation every market clone points to. */
    readonly marketImpl: Address;
    /** The router's four facets, in its order: [exec, commit, settle, misc]. */
    readonly marketFacets: readonly [Address, Address, Address, Address];
    readonly factory: Address;
    /** The side-token implementation the MarketFactory clones (its sideImpl()). */
    readonly sideImpl: Address;
    /** V4StateRoots on Montra's PoolManager, the burn's proven pool prices; null on a deploy without a PoolManager. */
    readonly v4StateRoots: Address | null;
    /**
     * V4MarketFactory (version 2) on V4StateRoots: Montra coins' V4 markets, $SAGITTA's among them; null exactly when
     * V4StateRoots is (testnet staging, which has no Montra).
     */
    readonly v4Factory: Address | null;
    /** The HYPE/USD display feed (never in the Registry: no market settles on it). */
    readonly hypeUsd: Address;
  };
  /** The launch feeds, in the launch list's order. */
  readonly feeds: readonly ElysiumFeed[];
  readonly burn: ElysiumBurn | null;
  readonly governance: {
    /** The 1-of-1 Safe: proposer and canceller on the timelock (the executor is open). */
    readonly safe: Address;
    /** The guardian key (the Ledger) the SignerSet forwards pauses and signer removals from. */
    readonly guardian: Address;
    /** The sentinel's hot key on the keeper box: it may remove a signer and pause, nothing else. */
    readonly sentinel: Address;
    /** The first price signers. */
    readonly signers: readonly Address[];
    readonly threshold: number;
  };
};

const STEM = /^[A-Za-z0-9]{1,12}$/;
const WEI = /^[1-9][0-9]{0,29}$/;

/**
 * Checks a raw Elysium record against `chainId` and returns it typed, or null while the committed file is the bare
 * pending stub (`{"chainId", "status": "pending"}`: no deploy has run). A record the writer wrote carries every field
 * whatever its status. Throws on anything malformed, so a bad record fails at load time and never reaches a client.
 */
export function parseElysiumDeployment(raw: unknown, chainId: number): ElysiumDeployment | null {
  const r = new Reader(`deployments/${chainId}.json`);
  const o = r.obj(raw, "record");
  if (o.chainId !== chainId) r.fail("chainId", `is not ${chainId}`);
  if (o.status !== "pending" && o.status !== "deployed") r.fail("status", 'is neither "pending" nor "deployed"');
  if (o.status === "pending" && Object.keys(o).length === 2) return null;
  const core = r.obj(o.core, "core");
  const gov = r.obj(o.governance, "governance");
  const facets = r.arr(core.marketFacets, "core.marketFacets");
  if (facets.length !== 4) r.fail("core.marketFacets", "is not the router's four facets [exec, commit, settle, misc]");
  const facetList = facets.map((_, i) => r.addr(facets as unknown as Record<string, unknown>, String(i), "core.marketFacets")) as unknown as readonly [Address, Address, Address, Address];
  if (new Set(facetList.map((a) => a.toLowerCase())).size !== 4) r.fail("core.marketFacets", "names one facet twice");
  const signers = r.arr(gov.signers, "governance.signers").map((_, i) => r.addr(gov.signers as Record<string, unknown>, String(i), "governance.signers"));
  if (new Set(signers.map((a) => a.toLowerCase())).size !== signers.length) r.fail("governance.signers", "names one signer twice");
  const threshold = r.int(gov, "threshold", "governance");
  if (threshold < 1 || threshold > signers.length) r.fail("governance.threshold", "is not from 1 to the number of signers");
  const sources = new Set<string>();
  const feeds = r.arr(o.feeds, "feeds").map((v, i): ElysiumFeed => {
    const p = `feeds[${i}]`;
    const f = r.obj(v, p);
    const cls = r.str(f, "feedClass", p);
    const feedClass: FeedClassName = cls === "Crypto" || cls === "Equity24x5" ? cls : r.fail(`${p}.feedClass`, "is neither Crypto nor Equity24x5");
    const symbol = r.str(f, "symbol", p);
    if (!STEM.test(symbol)) r.fail(`${p}.symbol`, "is not 1 to 12 letters and digits");
    const source = r.hex32(f, "source", p);
    // a stem may repeat (stock tokens of different issuers on one ticker), a source may not (shared decision 3)
    if (sources.has(source.toLowerCase())) r.fail(`${p}.source`, "repeats an earlier feed's source");
    sources.add(source.toLowerCase());
    const decimals = r.int(f, "decimals", p);
    if (decimals > 18) r.fail(`${p}.decimals`, "is more than 18");
    return { symbol, source, feed: r.addr(f, "feed", p), decimals, description: r.str(f, "description", p), feedClass };
  });
  const burn = o.burn === undefined || o.burn === null ? null : r.obj(o.burn, "burn");
  const v4StateRoots = core.v4StateRoots === null ? null : r.addr(core, "v4StateRoots", "core");
  const v4Factory = core.v4Factory === null ? null : r.addr(core, "v4Factory", "core");
  if ((v4Factory === null) !== (v4StateRoots === null)) r.fail("core.v4Factory", "and core.v4StateRoots are not both set or both null (version 2 stands on V4StateRoots)");
  return {
    chainId,
    status: o.status as ElysiumDeployment["status"],
    startBlock: r.int(o, "startBlock", "record"),
    timelockDelay: r.int(o, "timelockDelay", "record"),
    weth: r.addr(o, "weth", "record"),
    core: {
      timelock: r.addr(core, "timelock", "core"),
      burnVault: r.addr(core, "burnVault", "core"),
      registry: r.addr(core, "registry", "core"),
      signerSet: r.addr(core, "signerSet", "core"),
      marketImpl: r.addr(core, "marketImpl", "core"),
      marketFacets: facetList,
      factory: r.addr(core, "factory", "core"),
      sideImpl: r.addr(core, "sideImpl", "core"),
      v4StateRoots,
      v4Factory,
      hypeUsd: r.addr(core, "hypeUsd", "core"),
    },
    feeds,
    burn:
      burn === null
        ? null
        : {
            token: r.addr(burn, "token", "burn"),
            poolId: r.hex32(burn, "poolId", "burn"),
            oracle: r.addr(burn, "oracle", "burn"),
            priceSource: r.addr(burn, "priceSource", "burn"),
            burner: r.addr(burn, "burner", "burn"),
            skimBps: r.int(burn, "skimBps", "burn"),
            maxSpend: WEI.test(String(burn.maxSpend)) ? String(burn.maxSpend) : r.fail("burn.maxSpend", "is not a positive decimal wei amount"),
          },
    governance: {
      safe: r.addr(gov, "safe", "governance"),
      guardian: r.addr(gov, "guardian", "governance"),
      sentinel: r.addr(gov, "sentinel", "governance"),
      signers,
      threshold,
    },
  };
}

/** "SAGITTA.FEED" in hex: a Registry feed id is these 12 bytes, then the feed's 20 (ListingLib.feedId). */
export const FEED_ID_PREFIX = "0x534147495454412e46454544";

/** The Registry's feed id of a relayed feed: "SAGITTA.FEED" ‖ its address. */
export function elysiumFeedId(feed: Address): Hex32 {
  return `${FEED_ID_PREFIX}${feed.slice(2).toLowerCase()}` as Hex32;
}

/**
 * Every relayed feed a record names (the HYPE/USD display feed, then the launch feeds): contracts owned by the SignerSet
 * with no receive(), which no payment may name.
 */
export function elysiumRelayedFeeds(d: Pick<ElysiumDeployment, "core" | "feeds">): Address[] {
  return [d.core.hypeUsd, ...d.feeds.map((f) => f.feed)];
}
