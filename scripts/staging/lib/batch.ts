// The checks `safe.ts batch` (and `batch-execute`) make on a listing batch before the Ledger is asked: a Safe
// Transaction Builder file whose every transaction schedules one timelock operation on the Registry. The shape alone
// proves nothing (a schedule never runs its inner call), so each call is checked for what it does. A feed's identity
// comes from Chainlink's published directory, which safe.ts fetches itself on the Mac (never through the box), or from
// the pinned CHAINLINK_FEEDS (@sagitta/config feed-identity.ts); the proxy's code hash and owner are sanity checks only.
//
//   setFeed    schedule(Registry.setFeed(id, {proxy, class, listable: true, stem})): the proxy is a primary
//              proxyAddress in Chainlink's directory (or a pinned feed), never a secondary (SVR) proxy, its aggregator()
//              the entry's contractAddress, its aggregator's code free of the proxy's address, its description naming the
//              same feed, Chainlink's code hash and the feed owner; the class and stem the entry fixes (a 24/5 stock:
//              Equity24x5 and the stock's symbol; "(24/7)": Crypto and <SYM>247; anything else: the directory's symbol and
//              class); not on the Registry yet; the salt keccak256(abi.encode(FEED_SALT, id))
//   blockCoin  schedule(Registry.blockCoin(token)): the Robinhood stock token StockFactory.tokenAddress(token.uid())
//              names, not blocked yet; the salt keccak256(abi.encode(BLOCK_SALT, token))
//   pair       scheduleBatch([setFeed of a stock's around-the-clock feed, setFeed listable false of the same stock's
//              listed 24/5 feed]) under the 24/7 feed's salt: one operation, so both run or neither ("24/7 only"). The
//              two feeds price the same stock token; the 24/5 entry is kept as it is on the Registry but for listable.
//              A switch-off is accepted nowhere else
//   addVersion schedule(Registry.addVersion(f)): f is core.json's V4MarketFactory, numbered the Registry's next version
//              (2), on this Registry, the same Market implementation as version 1, reading core.json's V4StateRoots on
//              the real PoolManager, with its own side-token implementation, not a version yet
//   setQuote   schedule(Registry.setQuote(token, listable)): a pinned quote token (rh.ts QUOTE_TOKENS: USDG, cbBTC)
//              with code, whose flag the call changes
//   setProofFee schedule(Registry.setProofFee(x)): x within the Registry's bounds [2e13, 1e15] and not the current fee
//   pinQuotePool schedule(Registry.pinQuotePool(coin, quote, pool)): a pinned quote token, the pool a standard-tier
//              Uniswap V3 pool of exactly (coin, quote) (getPool at its own fee names it), not the route's pin already;
//              the route's bound pool and both pools' quote-side depths read again now and printed, the pool at least
//              PIN_MIN_RATIO (2) times the bound one's depth (liquidity added to steer the box's watch and then removed
//              fails here) (the box's thin-pool watch writes one when a route is bound to a pool much thinner than
//              another on the same quote). The route's markets on any
//              other pool stop minting once it runs (holders keep their exits)
//              (each of these four under the salt opSalt(its tag, [payload], bump))
//   switch-on  scheduleBatch([setToken (when the vault has none), setPriceSource, setBurner, setMaxSpend]) to the
//              BurnVault under opSalt("sagitta.burn.switchOn", payloads, bump): the token a graduated Pons V2 coin on
//              its native-ETH pool (the V4MarketFactory's own canonicalV4 probes), not blocked, with a V4StateRoots
//              pool oracle; contracts/out the build of the deployed code (lib/build.ts: core.json's BurnVault and
//              V4StateRoots compared with it, immutables masked, and V4BurnPrice's and V4Burner's solc metadata source
//              hashes, imports included, against the ones core.json recorded at deploy); the price source's code exactly
//              V4BurnPrice(that oracle) and the burner's exactly V4Burner(BurnVault, PoolManager, that price source),
//              each rebuilt from contracts/out by a creation eth_call and compared byte for byte; maxSpend above 0 and at
//              most min(0.15% of the locked full-range ETH depth, 0.1 ETH, the vault's ceiling), recomputed now from the
//              Pons locker's position valued at the higher of the live sqrtP and the proven one (the oracle's newest
//              reading, the price source's freshSqrtP: the lower depth, so a live value only lowers it; lib/house.ts
//              depthSqrtP; sagitta-switch-on.ts suggests 80% of that bound, for margin). The line names the vault's
//              gridFee (an immutable): what each grid reading the price source uses pays its poster, once
//   setMaxSpend schedule(BurnVault.setMaxSpend(m)) under opSalt("sagitta.burn.setMaxSpend", [payload], bump), once the
//              vault is switched on (token, price source and burner set): m above 0, a change, at most the vault's
//              ceiling and the same bound as the switch-on's, recomputed now from the locked position valued the same
//              way with the vault's own price source (sagitta-max-spend.ts writes it)
//   burnStop   schedule(BurnVault.setBurner(0)) under opSalt("sagitta.burn.stop", [payload], bump), the emergency stop
//              (sagitta-burn-stop.ts writes it): the vault has a burner now. Every buyAndBurn then reverts NoBurner; the
//              vault keeps its ETH, token, price source and maxSpend, and a switch-on batch (without setToken) names a
//              burner again. No other single BurnVault call is accepted, and `safe.ts op` takes none (opRefusal)
//   the bump   these seven shapes' salts come from their content, so the same content again (a fee set back to an
//              earlier value, a quote flipped back, a switch-on run again) would be an operation the timelock has
//              already done, which it never schedules again. The writer takes the first bump, from 0, whose operation
//              is not done on the timelock (opSaltFor); the check accepts exactly that bump (every smaller one done),
//              at most OP_SALT_MAX_BUMP. Bump 0 is the salt without a bump
//   every call value 0, no predecessor, a delay from the timelock's minimum to an hour more, not on the timelock yet
//              (batch) or ready (batch-execute), and each call simulated as the timelock (eth_call; a switch-on call
//              with the token the batch sets before it written into the vault's storage)
//   the file   for the chain asked; to sign, written in the last 7 days (createdAt): the box stops tracking a batch
//              left unsigned longer, so one signed later would run with no one watching it
//
// On Elysium (chains 99901 and 99801, `relayed`: the record's SignerSet) every feed is a RelayedFeed, so a setFeed's
// feed is checked by the relayed feed identity instead (@sagitta/config/feed-identity: SignerSet.predictFeed of an entry
// of the stock list or of the 13 Chainlink feeds, its owner() the SignerSet, its source, decimals and description the
// entry's; the class and stem the entry fixes), never by Chainlink's directory, and the Registry's feed owner must be
// that SignerSet. Three setFeed shapes, each one operation on its own:
//   setFeed    listable, a feed not on the Registry yet, under keccak256(abi.encode(FEED_SALT, id)) (the box's listing)
//   delist     listable false of a listed relayed feed, its class and stem kept, under opSalt(DELIST_TAG, [payload],
//              bump) (the box's stock watch, after 3 failed floor checks: its markets stop minting and become
//              retirable; holders keep their exits)
//   relist     listable again of a feed on the Registry but switched off, its class and stem kept, under
//              opSalt(RELIST_TAG, [payload], bump) (a delisted token that qualifies again; its FEED_SALT operation is
//              done, and a done operation is never scheduled again)
// No blockCoin, 24/7 pair, addVersion, setQuote or pinQuotePool: no Robinhood stock token, Chainlink equity feed,
// V4MarketFactory or quote pool is on Elysium. The BurnVault's shapes there (E7 fix round): the deploy's launch setup
// gave the vault its token, price source, burner and maxSpend, so there is no switch-on; the house pool is $SAGITTA's
// Montra launch (@sagitta/sdk montraPoolKey: native HYPE, the token, the dynamic-fee flag, tick spacing 200, Montra's
// hook), which Montra's hook must know and quote in native HYPE, with V4StateRoots' pool oracle for it:
//   setMaxSpend schedule(BurnVault.setMaxSpend(m)) under opSalt("sagitta.burn.setMaxSpend", [payload], bump): the vault
//              set up, m above 0, a change, at most the vault's ceiling and 0.15% of the HYPE depth of the pool's locked
//              seed, recomputed now (montraDepth at the higher of the live sqrtP, read from the PoolManager, and the
//              proven one: inside the seed capped by the active liquidity, the seed itself at its upper tick before the
//              first buy, 0 outside it) (sagitta-max-spend.ts --chain 99901 writes it)
//   burnStop   as on chain 4663 (sagitta-burn-stop.ts --chain 99901 writes it)
//   new burner scheduleBatch([setPriceSource, setBurner, setMaxSpend]) under opSalt("sagitta.burn.switchOn", payloads,
//              bump), no setToken (the launch setup set it): a new burner after a burn stop, or for a new pool fee (the
//              box's burn-depth warns when Montra's fee rises above the burner's skim). contracts/out the build of the
//              deployed code (core.json's switchOnSources, which safe.ts reads beside the record); the price source
//              exactly V4BurnPrice(the pool's oracle) and the burner exactly V4Burner(BurnVault, Montra's PoolManager,
//              that price source), each rebuilt by a creation eth_call (the burner reads the hook's fee as it is built,
//              so it matches only at the fee it was built for); its skim plus V4Burner's 3% allowance under the vault's
//              15% floor discount; maxSpend within the same bound as setMaxSpend's.
// It returns a line per operation in words, every untrusted text made printable: what a person reads before signing.
// Reads go through `BatchReads`, so the tests run it on fakes.

import {
  FEED_CLASS,
  FEED_PRICED_TOKENS,
  feedIdentity,
  LISTING_BATCH_MAX_AGE_MS,
  LISTING_DELAY_SLACK_S,
  listableSetFeedProblems,
  printable,
  QUOTE_TOKENS,
  SAGITTA,
  STOCK_TOKENS,
  UNISWAP,
  type DirectoryFeed,
  type FeedIdentity,
  type IdentityContext,
  type PoolKey,
} from "@sagitta/config";
import { feedIdentity as relayedFeedIdentity, listableSetFeedProblems as relayedSetFeedProblems, type RelayedFeedReading } from "@sagitta/config/feed-identity";
import { MONTRA } from "@sagitta/config/elysium";
import { montraPoolKey, montraSpendRule, montraSpendSuggestion } from "@sagitta/sdk";
import { decodeFunctionData, encodeAbiParameters, getAddress, keccak256, parseAbi, toBytes, toFunctionSelector, toHex, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { depthSqrtP, eth, maxSpendRule, maxSpendSuggestion } from "../../lib/house";
import { ALLOW_BPS, FLOOR_DISCOUNT_BPS } from "../../lib/token-launch";
import { poolId } from "../../lib/v4";

/** script/DeployCore.sol's FEED_SALT and the box's BLOCK_SALT (services/box/src/listings/batch.ts). */
export const FEED_SALT: Hex = keccak256(toBytes("sagitta.core.v1.setFeed"));
export const BLOCK_SALT: Hex = keccak256(toBytes("sagitta.listings.v1.blockCoin"));
export const feedSalt = (feedId: Hex): Hex => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [FEED_SALT, feedId]));
export const blockSalt = (token: Address): Hex => keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }], [BLOCK_SALT, token]));
const FEED_TAG = toHex("SAGITTA.FEED"); // the high 12 bytes of every Registry feed id
/** Elysium's delisting and relisting salt tags (services/box/src/listings/batch.ts DELIST_TAG and RELIST_TAG). */
export const DELIST_TAG = "sagitta.listings.v1.delist";
export const RELIST_TAG = "sagitta.listings.v1.relist";

export const SCHEDULE_ABI = parseAbi([
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
]);
export const REGISTRY_CALLS = parseAbi([
  "function setFeed(bytes32 feedId, (address proxy, uint8 feedClass, bool listable, bytes12 symbol) feed)",
  "function blockCoin(address token)",
  "function addVersion(address factory)",
  "function setQuote(address token, bool listable)",
  "function setProofFee(uint256 proofFee)",
  "function pinQuotePool(address coin, address quote, address pool)",
]);
export const BURN_VAULT_CALLS = parseAbi([
  "function setToken(address token)",
  "function setPriceSource(address source)",
  "function setBurner(address burner)",
  "function setMaxSpend(uint256 maxSpend)",
]);

/** Registry.setProofFee's bounds (Registry.sol PROOF_FEE_LO and PROOF_FEE_HI). */
export const PROOF_FEE_LO = 2n * 10n ** 13n;
export const PROOF_FEE_HI = 10n ** 15n;
/** The salt tags of the governance shapes added with version 2. */
export const OP_TAGS = {
  addVersion: "sagitta.v4.addVersion",
  setQuote: "sagitta.quotes.setQuote",
  setProofFee: "sagitta.registry.setProofFee",
  pinQuotePool: "sagitta.quotes.pinQuotePool",
  switchOn: "sagitta.burn.switchOn",
  setMaxSpend: "sagitta.burn.setMaxSpend",
  burnStop: "sagitta.burn.stop",
} as const;
/** The most a salt is bumped: the same operation's content done on the timelock more often than that is refused. */
export const OP_SALT_MAX_BUMP = 16;
/**
 * One salt per operation's content: keccak256(abi.encode(keccak256(tag), keccak256(abi.encode(payloads)))) at bump 0,
 * and keccak256(abi.encode(keccak256(tag), keccak256(abi.encode(payloads)), uint256(bump))) at a bump above 0, for the
 * same content once the timelock has done it under the smaller bumps.
 */
export function opSalt(tag: string, payloads: readonly Hex[], bump = 0): Hex {
  if (!Number.isSafeInteger(bump) || bump < 0) throw new Error(`a salt bump is a whole number from 0, not ${bump}`);
  const content = keccak256(encodeAbiParameters([{ type: "bytes[]" }], [payloads]));
  const tagHash = keccak256(toBytes(tag));
  if (bump === 0) return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [tagHash, content]));
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }], [tagHash, content, BigInt(bump)]));
}
/**
 * The salt a writer uses: the first bump, from 0, whose operation is not done on the timelock (`opState` reads it), with
 * that operation's id and state. checkBatch accepts this salt and no other. Throws past OP_SALT_MAX_BUMP.
 */
export async function opSaltFor(
  tag: string,
  op: Omit<OpRef, "salt">,
  opState: BatchReads["opState"],
): Promise<{ salt: Hex; bump: number; id: Hex; state: OpState }> {
  for (let bump = 0; bump <= OP_SALT_MAX_BUMP; bump++) {
    const salt = opSalt(tag, op.payloads, bump);
    const { id, state } = await opState({ ...op, salt });
    if (state !== "done") return { salt, bump, id, state };
  }
  throw new Error(`the timelock has done this ${tag} operation under every salt bump from 0 to ${OP_SALT_MAX_BUMP}`);
}
/** BurnVault storage slot 1 holds the token (BurnVault.sol's layout): what a switch-on's setToken writes. */
export const BURN_VAULT_TOKEN_SLOT: Hex = `0x${"0".repeat(63)}1`;

/** "expired": ready longer than SagittaTimelock's GRACE: it can no longer run, and only a cancel clears it. */
export type OpState = "unset" | "pending" | "ready" | "expired" | "done";

/** One timelock operation: a single call (hashOperation) or a batch (hashOperationBatch), every call to `target`. */
export interface OpRef {
  readonly batch: boolean;
  readonly target: Address;
  readonly payloads: readonly Hex[];
  readonly salt: Hex;
}

export interface BatchReads {
  minDelay(): Promise<bigint>;
  /** The timelock's id and state of the operation (value 0, no predecessor). */
  opState(op: OpRef): Promise<{ id: Hex; state: OpState }>;
  /** Registry.feed(id): proxy 0 when there is no entry. */
  registryFeed(id: Hex): Promise<{ proxy: Address; listable: boolean; feedClass: number; symbol: Hex }>;
  feedOwner(): Promise<Address>;
  coinBlocked(token: Address): Promise<boolean>;
  /** The proxy's views, and whether its aggregator's code holds the proxy's address (null when unread). */
  proxy(proxy: Address): Promise<{
    codeHash: Hex | null;
    owner: Address | null;
    aggregator: Address | null;
    description: string | null;
    decimals: number | null;
    aggregatorEmbedsProxy: boolean | null;
  }>;
  /** The token's symbol, and the address StockFactory.tokenAddress(token.uid()) names (null when either read fails). */
  stock(token: Address): Promise<{ symbol: string | null; factoryAddress: Address | null }>;
  /**
   * Why `data` sent to `target` from the timelock would revert (eth_call), or null when it would succeed; `overrides`
   * writes storage words first (the state an earlier call of the same batch leaves).
   */
  asTimelock(target: Address, data: Hex, overrides?: readonly StorageOverride[]): Promise<string | null>;
  /** The Registry's version count, proof fee and version 1's Market implementation. */
  registryState(): Promise<{ versionCount: number; proofFee: bigint; marketImpl1: Address | null }>;
  /** The Registry's version number of `factory` (0 when it is none). */
  versionOf(factory: Address): Promise<number>;
  /** A factory's views (null when they cannot be read). */
  factory(f: Address): Promise<FactoryInfo | null>;
  /** V4StateRoots' PoolManager (null when unread). */
  rootsPoolManager(roots: Address): Promise<Address | null>;
  /** Whether the Registry lists `token` as a quote now. */
  quoteListable(token: Address): Promise<boolean>;
  /** A token's code, symbol and decimals. */
  token(token: Address): Promise<{ hasCode: boolean; symbol: string | null; decimals: number | null }>;
  /** The BurnVault's settings. */
  burnVault(): Promise<{ token: Address; priceSource: Address; burner: Address; maxSpend: bigint; ceiling: bigint; gridFee: bigint }>;
  /** The V4MarketFactory's canonicalV4(coin): the pool key, or the reason it refuses. */
  canonicalV4(coin: Address): Promise<{ key: PoolKey; designated: boolean } | { error: string }>;
  /** V4StateRoots.oracleOf(poolId). */
  oracleOf(id: Hex): Promise<Address>;
  /**
   * Why contracts/out is not the build of the deployed code (lib/build.ts buildMismatch: core.json's modules against
   * their artifacts, immutables masked), or null when it is. Asked before anything is rebuilt from contracts/out.
   */
  build(): Promise<string | null>;
  /**
   * Whether `address`'s code is exactly what `contract` (V4BurnPrice or V4Burner, from contracts/out) deploys with these
   * constructor arguments (a creation eth_call); null when it cannot be checked.
   */
  deployedAs(address: Address, contract: "V4BurnPrice" | "V4Burner", args: Hex): Promise<boolean | null>;
  /**
   * The locked full-range ETH depth of the coin's Pons V2 pool valued at `sqrtPriceX96` (lib/house.ts lockedDepth);
   * null when unreadable.
   */
  lockedDepth(coin: Address, key: PoolKey, sqrtPriceX96: bigint): Promise<{ depthWei: bigint; liquidity: bigint; tokenId: bigint } | null>;
  /**
   * The prices a maxSpend bound values the depth at: the pool's live sqrtP (StateView on chain 4663, the PoolManager's
   * slot0 on Elysium), `oracle`'s newest reading and `priceSource`'s freshSqrtP (Stale before the grid readings exist);
   * null for each that cannot be read.
   */
  sqrtPrices(key: PoolKey, oracle: Address, priceSource: Address): Promise<{ live: bigint | null; newest: bigint | null; fresh: bigint | null }>;
  /** A V3 pool's tokens and fee (null when it is not one), and the factory's getPool for (a, b, fee). */
  v3Pool(pool: Address): Promise<{ token0: Address; token1: Address; fee: number } | null>;
  v3GetPool(a: Address, b: Address, fee: number): Promise<Address>;
  /** The Registry's route of (coin, quote): its bound pool (coinPoolFor) and its pin (pinnedPoolFor). */
  route(coin: Address, quote: Address): Promise<{ bound: Address; pin: Address }>;
  /** A V3 pool's quote-side depth: min(the active liquidity's virtual reserve, its quote balance); null when unread. */
  quoteDepth(pool: Address, quote: Address): Promise<bigint | null>;
  /**
   * Elysium: what a feed reports (its code, owner(), source(), decimals(), description()) and the SignerSet's
   * predictFeed for the entry its source names (feed identity's reading), or, for a source no entry has (a memecoin's
   * pool feed), for its own source, decimals and description. Needed only with BatchOptions.relayed.
   */
  relayedFeed?(feed: Address): Promise<RelayedFeedReading>;
  /** Elysium: the Registry's poolFeedOf(source), the feed id listPoolFeed listed for a pool source (0 for none). */
  poolFeedOf?(source: Hex): Promise<Hex>;
  /**
   * Elysium: what Montra's hook says of the pool `key`: its poolKey(poolId) and quoteOf(poolId), each null when its
   * read fails. Needed only for the BurnVault's shapes with BatchOptions.relayed.
   */
  montraPool?(key: PoolKey): Promise<{ known: PoolKey | null; quote: Address | null }>;
  /**
   * Elysium: the HYPE depth of the pool's locked seed valued at `sqrtPriceX96` (@sagitta/sdk montraDepth); null when it
   * cannot be read.
   */
  montraDepth?(key: PoolKey, sqrtPriceX96: bigint): Promise<{ depthWei: bigint; inRange: boolean; atTop: boolean } | null>;
  /** Elysium: a V4Burner's skimBps() (the pool's buy fee as it was built), or null when it cannot be read. */
  burnerSkim?(burner: Address): Promise<bigint | null>;
}

export type StorageOverride = { readonly address: Address; readonly slot: Hex; readonly value: Hex };

export type FactoryInfo = {
  readonly version: number;
  readonly registry: Address;
  readonly roots: Address | null;
  readonly marketImpl: Address;
  readonly sideImpl: Address;
  readonly sideImplFactory: Address | null;
  readonly seedWei: bigint;
};

export class BatchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BatchRefused";
  }
}

export interface CheckedCall extends OpRef {
  readonly to: Address;
  /** The schedule call the Safe makes. */
  readonly data: Hex;
  readonly id: Hex;
  readonly kind: "setFeed" | "blockCoin" | "pair" | "addVersion" | "setQuote" | "setProofFee" | "pinQuotePool" | "switchOn" | "setMaxSpend" | "burnStop" | "delist" | "relist";
  readonly line: string;
  /** setFeed and pair: the feed id createFeedMarket lists once the operation is done. */
  readonly feedId?: Hex;
}

export interface BatchOptions {
  readonly chainId: number;
  readonly timelock: Address;
  readonly registry: Address;
  readonly mode: "schedule" | "execute";
  /** Chainlink's directory as safe.ts fetched it, parsed; null when it could not be read (only pinned feeds pass). */
  readonly directory: readonly DirectoryFeed[] | null;
  /** Now, unix ms: the file's age is checked against it before signing. */
  readonly nowMs: number;
  /** core.json's BurnVault, V4StateRoots and V4MarketFactory (chain 4663); without them those shapes are refused. */
  readonly burnVault?: Address;
  readonly stateRoots?: Address;
  readonly v4Factory?: Address;
  /** The recorded $SAGITTA token a mainnet setToken must name; default sagitta.json's (SAGITTA.token). */
  readonly houseToken?: Address | null;
  /** Elysium (chains 99901 and 99801): the record's SignerSet, whose relayed feeds every setFeed names (see above). */
  readonly relayed?: { readonly signerSet: Address };
}

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const ZERO = "0x0000000000000000000000000000000000000000";
const DAY_MS = 86_400_000;
const stemText = (symbol: Hex): string => {
  const hex = symbol.slice(2);
  let s = "";
  for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  return s.replace(/\0+$/, "");
};
const className = (c: number) => (c === FEED_CLASS.Equity24x5 ? "Equity24x5 (24/5)" : c === POOL_CLASS ? "Pool (a memecoin's pool reading)" : "Crypto (24/7)");
/** IMarket.FeedClass.Pool: a memecoin's relayed pool reading, listed by Registry.listPoolFeed. */
const POOL_CLASS = 2;
/** listPoolFeed's description: the stem, then the origin's quote (SOL for a Solana pool, ETH for a Robinhood Chain one). */
const POOL_DESCRIPTION = /^([A-Za-z0-9]{1,12}) \/ (SOL|ETH)$/;
/** A pool feed's decimals (Registry.POOL_FEED_DECIMALS). */
const POOL_DECIMALS = 18;

/**
 * Elysium's setFeed of a relayed feed (see the header): a listing (listable, not on the Registry), a relisting (listable,
 * on the Registry switched off) or a delisting (not listable, listed now), each checked by the relayed feed identity
 * against the record's SignerSet and, for the last two, holding the class and stem the Registry already has.
 */
async function relayedSetFeed(
  id: Hex,
  f: { readonly proxy: Address; readonly feedClass: number; readonly listable: boolean; readonly symbol: Hex },
  signerSet: Address,
  r: BatchReads,
  refuse: (why: string) => never,
): Promise<{ kind: "setFeed" | "delist" | "relist"; id: Hex; text: string }> {
  const proxy = getAddress(f.proxy);
  if (id.toLowerCase() !== `${FEED_TAG}${proxy.slice(2)}`.toLowerCase()) refuse(`feed id ${id} is not the Registry's id of ${proxy}`);
  if (f.feedClass !== FEED_CLASS.Crypto && f.feedClass !== FEED_CLASS.Equity24x5 && f.feedClass !== POOL_CLASS) refuse(`feed class ${f.feedClass} is neither Crypto (0), Equity24x5 (1) nor Pool (2)`);
  const stem = stemText(f.symbol);
  if (!/^[A-Za-z0-9]{1,12}$/.test(stem)) refuse(`the stem ${JSON.stringify(printable(stem, 24))} is not 1 to 12 letters and digits`);
  if (!r.relayedFeed) return refuse("this run cannot read relayed feeds");
  const reading = await r.relayedFeed(proxy);
  const on = await r.registryFeed(id);
  if (f.feedClass === POOL_CLASS) return poolSetFeed(id, proxy, f.listable, stem, signerSet, reading, on, r, refuse);
  const onRegistry = on.proxy !== ZERO;
  const keeps = () => {
    if (!same(on.proxy, proxy)) refuse(`the Registry's entry ${id} names ${on.proxy}, not ${proxy}`);
    if (on.feedClass !== f.feedClass || on.symbol.toLowerCase() !== f.symbol.toLowerCase()) refuse("it must keep the feed's class and stem as they are on the Registry");
  };
  if (f.listable) {
    const { identity, problems } = relayedSetFeedProblems(proxy, f.feedClass, stem, reading, { signerSet });
    if (!identity || problems.length) return refuse(`setFeed ${printable(stem, 24)} of ${proxy}: ${problems.join("; ")}`);
    const what = `${identity.symbol}, "${printable(identity.description, 60)}" (${identity.kind === "stock" ? `stock token ${identity.account}` : `Chainlink feed ${identity.account}`}), relayed feed ${proxy} of the SignerSet ${signerSet}, ${identity.decimals} decimals, class ${className(f.feedClass)}`;
    if (!onRegistry) return { kind: "setFeed", id, text: `setFeed ${stem}: ${what}` };
    if (on.listable) refuse(`the feed ${proxy} is already listable on the Registry`);
    keeps();
    return { kind: "relist", id, text: `relist ${stem}: ${what}, listable again (its delisting is undone; a new market lists on it once this runs)` };
  }
  if (!onRegistry || !on.listable) refuse(`it switches off ${proxy}, which is not a listed feed`);
  keeps();
  const { identity, problems } = relayedFeedIdentity(proxy, reading, { signerSet });
  if (!identity || problems.length) return refuse(`it switches off ${proxy}: ${problems.join("; ")}`);
  return {
    kind: "delist",
    id,
    text: `delist ${stem}: setFeed ${identity.symbol} ("${printable(identity.description, 60)}", relayed feed ${proxy}) not listable: its markets stop minting and become retirable; holders keep their exits`,
  };
}

/**
 * Elysium's setFeed of a memecoin's pool feed (class 2): never a new listing (a pool feed lists through
 * Registry.listPoolFeed, signer-attested), only the delisting of a listed pool feed or the relisting, in its own class, of
 * one the timelock delisted, each keeping the entry's class and stem. The identity is the pool's: the feed is the
 * SignerSet's own deployment for its source, 18 decimals and its "STEM / SOL" or "STEM / ETH" description (its address is
 * that predictFeed), owned by the SignerSet, and the Registry's poolFeedOf(source) is this very feed, the one feed
 * listPoolFeed listed for the pool.
 */
async function poolSetFeed(
  id: Hex,
  proxy: Address,
  listable: boolean,
  stem: string,
  signerSet: Address,
  reading: RelayedFeedReading,
  on: { readonly proxy: Address; readonly listable: boolean; readonly feedClass: number; readonly symbol: Hex },
  r: BatchReads,
  refuse: (why: string) => never,
): Promise<{ kind: "delist" | "relist"; id: Hex; text: string }> {
  if (on.proxy === ZERO) return refuse(`a pool feed lists through Registry.listPoolFeed, never a timelock setFeed: ${proxy} has no entry`);
  if (!same(on.proxy, proxy)) refuse(`the Registry's entry ${id} names ${on.proxy}, not ${proxy}`);
  if (on.feedClass !== POOL_CLASS || stemText(on.symbol) !== stem) refuse("it must keep the feed's class and stem as they are on the Registry");
  if (listable && on.listable) refuse(`the feed ${proxy} is already listable on the Registry`);
  if (!listable && !on.listable) refuse(`it switches off ${proxy}, which is not a listed feed`);
  const problems: string[] = [];
  if (!reading.code) problems.push(`there is no contract at ${proxy}`);
  if (!same(reading.owner, signerSet)) problems.push(`owner() is ${reading.owner ?? "unreadable"}, not the deployment's signer set ${signerSet}`);
  if (reading.decimals !== POOL_DECIMALS) problems.push(`decimals() is ${reading.decimals ?? "unreadable"}, not a pool feed's ${POOL_DECIMALS}`);
  const form = reading.description === null ? null : POOL_DESCRIPTION.exec(reading.description);
  if (!form) problems.push(`description() is ${JSON.stringify(printable(reading.description ?? "unreadable", 60))}, not "STEM / SOL" or "STEM / ETH"`);
  else if (form[1] !== stem) problems.push(`its description names the stem ${form[1]}, the Registry's entry ${stem}`);
  if (!same(reading.predicted, proxy)) problems.push(`it is not the SignerSet's feed for its own source, decimals and description (predictFeed is ${reading.predicted ?? "unread"})`);
  if (reading.source === null) problems.push("source() did not read");
  else if (!/^0x[0-9a-fA-F]{64}$/.test(reading.source)) problems.push(`source() is ${printable(reading.source, 70)}, not a 32-byte word`);
  else if (!r.poolFeedOf) problems.push("this run cannot read the Registry's pool feeds");
  else {
    const held = await r.poolFeedOf(reading.source as Hex);
    if (held.toLowerCase() !== id.toLowerCase()) problems.push(`the Registry's feed for its pool source ${reading.source} is ${held}, not ${id}: it is not that pool's listed feed`);
  }
  if (problems.length) refuse(`${listable ? "it relists" : "it switches off"} the pool feed ${proxy}: ${problems.join("; ")}`);
  const what = `${stem}, "${printable(reading.description ?? "", 60)}" (a memecoin's pool feed, source ${reading.source}), relayed feed ${proxy} of the SignerSet ${signerSet}`;
  return listable
    ? { kind: "relist", id, text: `relist ${stem}: ${what}, listable again in the Pool class (its delisting is undone; a new market lists on it once this runs)` }
    : { kind: "delist", id, text: `delist ${stem}: setFeed ${what} not listable: its markets stop minting and become retirable; holders keep their exits` };
}

/** Every check above; throws BatchRefused naming the transaction and the reason, else the operations with a line each. */
export async function checkBatch(doc: unknown, o: BatchOptions, r: BatchReads): Promise<CheckedCall[]> {
  const d = doc as { chainId?: unknown; createdAt?: unknown; transactions?: unknown };
  if (!d || typeof d !== "object") throw new BatchRefused("the file is not a Safe Transaction Builder batch");
  if (String(d.chainId) !== String(o.chainId)) throw new BatchRefused(`the batch is for chain ${printable(d.chainId, 20)}, not ${o.chainId}`);
  if (o.mode === "schedule") {
    const at = typeof d.createdAt === "number" && Number.isFinite(d.createdAt) ? d.createdAt : null;
    if (at === null) throw new BatchRefused("the batch has no createdAt (unix ms): only a batch the box or listing-batch.ts wrote is signed");
    if (at > o.nowMs + 10 * 60_000) throw new BatchRefused(`the batch's createdAt ${new Date(at).toISOString()} is in the future`);
    if (o.nowMs - at > LISTING_BATCH_MAX_AGE_MS) {
      throw new BatchRefused(
        `the batch was written ${((o.nowMs - at) / DAY_MS).toFixed(1)} days ago, more than ${LISTING_BATCH_MAX_AGE_MS / DAY_MS}: the box no longer tracks it, so nothing would check or execute it. The box proposes the feed again after its cool-off, or build a fresh batch with listing-batch.ts`,
      );
    }
  }
  const txs = d.transactions;
  if (!Array.isArray(txs) || txs.length === 0) throw new BatchRefused("the batch holds no transactions");
  const delay = await r.minDelay();
  const feedOwner = await r.feedOwner();
  // Elysium: the SignerSet is the Registry's feed owner, and the anchor of every feed's identity
  if (o.relayed && !same(feedOwner, o.relayed.signerSet)) throw new BatchRefused(`the Registry's feed owner is ${feedOwner}, not the record's SignerSet ${o.relayed.signerSet}: check the record`);

  // Robinhood stock tokens by symbol: the snapshot's, then each token this batch blocks once its identity reads true
  const stocks = new Map<string, Address[]>();
  const addStock = (symbol: string, a: Address) => {
    const k = symbol.toUpperCase();
    const list = stocks.get(k) ?? [];
    if (!list.some((x) => same(x, a))) list.push(getAddress(a));
    stocks.set(k, list);
  };
  for (const t of STOCK_TOKENS) addStock(t.symbol, t.address);
  const decoded = txs.map((raw) => {
    try {
      return decodeFunctionData({ abi: SCHEDULE_ABI, data: (raw as { data?: Hex }).data ?? "0x" });
    } catch {
      return null;
    }
  });
  for (const outer of decoded) {
    if (outer?.functionName !== "schedule") continue;
    try {
      const inner = decodeFunctionData({ abi: REGISTRY_CALLS, data: outer.args[2] });
      if (inner.functionName !== "blockCoin") continue;
      const token = getAddress(inner.args[0]);
      const s = await r.stock(token);
      if (s.symbol && same(s.factoryAddress, token) && /^[A-Za-z0-9.]{1,15}$/.test(s.symbol)) addStock(s.symbol, token);
    } catch {
      // refused below, with its reason
    }
  }
  const ictx: IdentityContext = { directory: o.directory, feedOwner, stocks };

  const out: CheckedCall[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of txs.entries()) {
    const t = raw as { to?: unknown; value?: unknown; data?: unknown };
    const refuse = (why: string): never => {
      throw new BatchRefused(`transaction ${i}: ${why}`);
    };
    if (typeof t.to !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(t.to) || getAddress(t.to) !== getAddress(o.timelock)) refuse(`not to the timelock ${o.timelock}`);
    if (String(t.value ?? "0") !== "0") refuse("it carries value");
    if (typeof t.data !== "string" || !/^0x[0-9a-fA-F]+$/.test(t.data)) refuse("no call data");
    const outer = decoded[i];
    if (!outer) return refuse("neither a timelock schedule nor a scheduleBatch call");
    const isBatch = outer.functionName === "scheduleBatch";
    const targets = isBatch ? outer.args[0] : [outer.args[0]];
    const values = isBatch ? outer.args[1] : [outer.args[1]];
    const payloads = isBatch ? outer.args[2] : [outer.args[2]];
    const [predecessor, salt, opDelay] = [outer.args[3], outer.args[4], outer.args[5]];
    const toVault = !!o.burnVault && targets.length > 0 && targets.every((x) => same(x, o.burnVault));
    if (!toVault && targets.some((x) => getAddress(x) !== getAddress(o.registry))) {
      refuse(
        `it schedules a call to another contract than the Registry ${o.registry}${o.burnVault ? ` or the BurnVault ${o.burnVault}` : ""}${o.relayed && targets.some((x) => same(x, o.relayed!.signerSet)) ? ` (a SignerSet call goes through \`safe.ts op schedule --to signerSet\`, one call a Safe transaction, which checks it against the SignerSet)` : ""}`,
      );
    }
    if (values.some((v) => v !== 0n) || predecessor !== zeroHash) refuse("a value or a predecessor");
    if (opDelay < delay) refuse(`its delay ${opDelay} s is below the timelock's ${delay} s`);
    if (opDelay > delay + BigInt(LISTING_DELAY_SLACK_S)) refuse(`its delay ${opDelay} s is more than the timelock's ${delay} s plus ${LISTING_DELAY_SLACK_S} s`);
    const calls = toVault
      ? []
      : payloads.map((p) => {
          try {
            return decodeFunctionData({ abi: REGISTRY_CALLS, data: p });
          } catch {
            return refuse("it schedules a Registry call other than setFeed, blockCoin, addVersion, setQuote, setProofFee or pinQuotePool");
          }
        });
    /** Storage the timelock simulation writes before each payload (a switch-on's setToken, for the calls after it). */
    let overrides: (readonly StorageOverride[])[] = payloads.map(() => []);
    const target = getAddress(toVault ? o.burnVault! : o.registry);
    /** A content salt: the bump its writer takes (opSaltFor), the first whose operation the timelock has not done. */
    let bumped = false;
    const contentSalt = async (tag: string, what: string): Promise<void> => {
      bumped = true;
      for (let bump = 0; bump <= OP_SALT_MAX_BUMP; bump++) {
        const want = opSalt(tag, payloads, bump);
        // its own state (unset to schedule, ready to execute) is checked below, as every operation's is
        if (salt.toLowerCase() === want.toLowerCase()) return;
        const { id, state } = await r.opState({ batch: isBatch, target, payloads, salt: want });
        if (state !== "done") {
          refuse(
            `salt ${salt} is not ${what}'s salt ${want}${bump ? ` (bump ${bump}: every smaller bump's operation is done on the timelock, operation ${id} is ${state})` : ""}: write the batch again with that salt (lib/batch.ts opSaltFor picks it)`,
          );
        }
      }
      refuse(`salt ${salt} is not ${what}'s salt, and the timelock has done this content under every bump from 0 to ${OP_SALT_MAX_BUMP}`);
    };

    let line: string;
    let feedId: Hex | undefined;
    let kind: CheckedCall["kind"];
    /** A listable setFeed: every identity check, then the class and stem Chainlink's entry fixes. */
    const listable = async (call: (typeof calls)[number]): Promise<{ id: Hex; identity: FeedIdentity; stem: string; text: string }> => {
      if (call.functionName !== "setFeed") return refuse("expected a Registry.setFeed");
      const [id, f] = call.args;
      const proxy = getAddress(f.proxy);
      if (id.toLowerCase() !== `${FEED_TAG}${proxy.slice(2)}`.toLowerCase()) refuse(`feed id ${id} is not the Registry's id of ${proxy}`);
      if (f.feedClass !== FEED_CLASS.Crypto && f.feedClass !== FEED_CLASS.Equity24x5) refuse(`feed class ${f.feedClass} is neither Crypto (0) nor Equity24x5 (1)`);
      const stem = stemText(f.symbol);
      if (!/^[A-Za-z0-9]{1,12}$/.test(stem)) refuse(`the stem ${JSON.stringify(printable(stem, 24))} is not 1 to 12 letters and digits`);
      const on = await r.registryFeed(id);
      if (on.proxy !== ZERO) refuse(`the feed ${proxy} is already on the Registry (listable ${on.listable})`);
      const p = await r.proxy(proxy);
      const { identity, problems } = listableSetFeedProblems(proxy, f.feedClass, stem, p, ictx);
      if (!identity || problems.length) return refuse(`setFeed ${printable(stem, 24)} of ${proxy}: ${problems.join("; ")}`);
      const where = identity.source === "directory" ? "Chainlink's directory" : "the pinned snapshot";
      const stock = identity.stock ? `, stock ${identity.stock} token ${identity.token ?? "(none known)"}` : "";
      return {
        id,
        identity,
        stem,
        text: `setFeed ${stem}: "${identity.name}" (${where}), proxy ${proxy}, aggregator ${p.aggregator}, ${p.decimals ?? "?"} decimals, class ${className(f.feedClass)}${stock}`,
      };
    };

    if (toVault && !isBatch) {
      let call: ReturnType<typeof decodeFunctionData<typeof BURN_VAULT_CALLS>> | null = null;
      try {
        call = decodeFunctionData({ abi: BURN_VAULT_CALLS, data: payloads[0]! });
      } catch {
        // refused below
      }
      if (call?.functionName === "setBurner" && same(call.args[0], zeroAddress)) {
        line = await burnStop(o, r, refuse);
        await contentSalt(OP_TAGS.burnStop, "the burn stop");
        kind = "burnStop";
      } else if (call?.functionName === "setMaxSpend") {
        // Elysium: the bound on the house pool's Montra seed; chain 4663: on the Pons locker's position
        line = o.relayed ? await montraSetMaxSpend(call.args[0], o, r, refuse) : await setMaxSpend(call.args[0], o, r, refuse);
        await contentSalt(OP_TAGS.setMaxSpend, "setMaxSpend");
        kind = "setMaxSpend";
      } else {
        return refuse(
          o.relayed
            ? "a single BurnVault call other than setMaxSpend or setBurner(0): on Elysium the BurnVault's modules change only through the new burner batch (one scheduleBatch: setPriceSource, setBurner, setMaxSpend)"
            : "a single BurnVault call other than setMaxSpend or setBurner(0): the BurnVault's token and modules change only through the switch-on batch (one scheduleBatch: setToken, setPriceSource, setBurner, setMaxSpend)",
        );
      }
    } else if (toVault) {
      // Elysium: a new burner (the launch setup set the token); chain 4663: the switch-on
      const sw = o.relayed ? await montraNewBurner(payloads, o, r, refuse) : await switchOn(payloads, o, r, refuse);
      await contentSalt(OP_TAGS.switchOn, o.relayed ? "the new burner batch" : "the switch-on");
      [kind, line, overrides] = ["switchOn", sw.line, sw.overrides];
    } else if (o.relayed && !(!isBatch && (calls[0]!.functionName === "setFeed" || calls[0]!.functionName === "setProofFee"))) {
      return refuse(`${isBatch ? "a scheduleBatch" : `Registry.${calls[0]!.functionName}`} on Elysium: only a relayed feed's setFeed (a listing, a delisting or a relisting, each alone) and setProofFee are signed here (no Robinhood stock token, 24/7 pair, V4MarketFactory or quote pool is on Elysium)`);
    } else if (o.relayed && calls[0]!.functionName === "setFeed") {
      const s = await relayedSetFeed(calls[0]!.args[0], calls[0]!.args[1], o.relayed.signerSet, r, refuse);
      if (s.kind === "setFeed") {
        if (salt.toLowerCase() !== feedSalt(s.id).toLowerCase()) refuse(`salt ${salt} is not the feed's salt ${feedSalt(s.id)}`);
      } else await contentSalt(s.kind === "delist" ? DELIST_TAG : RELIST_TAG, s.kind === "delist" ? "the delisting" : "the relisting");
      [kind, line] = [s.kind, s.text];
      if (s.kind !== "delist") feedId = s.id;
    } else if (!isBatch && calls[0]!.functionName === "addVersion") {
      line = await addVersion(calls[0]!.args[0], o, r, refuse);
      await contentSalt(OP_TAGS.addVersion, "addVersion");
      kind = "addVersion";
    } else if (!isBatch && calls[0]!.functionName === "setQuote") {
      const [token, on] = calls[0]!.args;
      line = await setQuote(token, on, r, refuse);
      await contentSalt(OP_TAGS.setQuote, "setQuote");
      kind = "setQuote";
    } else if (!isBatch && calls[0]!.functionName === "setProofFee") {
      line = await setProofFee(calls[0]!.args[0], r, refuse);
      await contentSalt(OP_TAGS.setProofFee, "setProofFee");
      kind = "setProofFee";
    } else if (!isBatch && calls[0]!.functionName === "pinQuotePool") {
      const [coin, quote, pool] = calls[0]!.args;
      line = await pinQuotePool(coin, quote, pool, r, refuse);
      await contentSalt(OP_TAGS.pinQuotePool, "pinQuotePool");
      kind = "pinQuotePool";
    } else if (!isBatch && calls[0]!.functionName === "setFeed") {
      if (!calls[0]!.args[1].listable) refuse("setFeed listable false: a switch-off is scheduled only together with the 24/7 listing it makes way for, as one operation (scheduleBatch)");
      const s = await listable(calls[0]!);
      if (salt.toLowerCase() !== feedSalt(s.id).toLowerCase()) refuse(`salt ${salt} is not the feed's salt ${feedSalt(s.id)}`);
      [kind, feedId, line] = ["setFeed", s.id, s.text];
    } else if (!isBatch) {
      const call = calls[0]!;
      if (call.functionName !== "blockCoin") return refuse("expected Registry.blockCoin");
      const token = getAddress(call.args[0]);
      if (salt.toLowerCase() !== blockSalt(token).toLowerCase()) refuse(`salt ${salt} is not the token's salt ${blockSalt(token)}`);
      const s = await r.stock(token);
      if (!same(s.factoryAddress, token)) refuse(`${token} is not a Robinhood stock token (StockFactory.tokenAddress(uid) is ${s.factoryAddress ?? "unreadable"}); blocking a coin is permanent`);
      if (await r.coinBlocked(token)) refuse(`${token} (${printable(s.symbol ?? "?", 20)}) is already blocked`);
      [kind, line] = ["blockCoin", `blockCoin ${printable(s.symbol ?? "?", 20)}: the Robinhood stock token ${token} (permanent: it never lists as a pool coin)`];
    } else {
      // the "24/7 only" pair: the around-the-clock feed listed and the same stock's 24/5 feed switched off, as one
      if (calls.length !== 2) refuse(`a scheduleBatch of ${calls.length} calls: the only batch accepted is the 24/7 pair (two setFeed calls)`);
      const s = await listable(calls[0]!);
      if (s.identity.kind !== "stock-24/7") refuse(`a scheduleBatch whose first call lists "${s.identity.name}": only a stock's around-the-clock feed is listed in a pair`);
      if (salt.toLowerCase() !== feedSalt(s.id).toLowerCase()) refuse(`salt ${salt} is not the 24/7 feed's salt ${feedSalt(s.id)}`);
      const off = calls[1]!;
      if (off.functionName !== "setFeed" || off.args[1].listable) return refuse("the pair's second call must be setFeed listable false of the stock's 24/5 feed");
      const [offId, f] = off.args;
      const proxy = getAddress(f.proxy);
      if (offId.toLowerCase() !== `${FEED_TAG}${proxy.slice(2)}`.toLowerCase()) refuse(`feed id ${offId} is not the Registry's id of ${proxy}`);
      const onReg = await r.registryFeed(offId);
      if (!onReg.listable || !same(onReg.proxy, proxy)) refuse(`it switches off ${proxy}, which is not a listed feed`);
      if (onReg.feedClass !== f.feedClass || onReg.symbol.toLowerCase() !== f.symbol.toLowerCase()) refuse("the switch-off must keep the feed's class and symbol as they are on the Registry");
      // the 24/5 feed is named by Chainlink too, and prices the very token the 24/7 feed prices
      const old = feedIdentity(proxy, await r.proxy(proxy), ictx).identity;
      if (!old) refuse(`it switches off ${proxy}, which is neither in Chainlink's directory nor a pinned feed`);
      if (old!.kind !== "stock-24/5") refuse(`it switches off "${old!.name}", which is not a stock's 24/5 feed`);
      if (!s.identity.token || !old!.token) refuse(`the stock token of "${s.identity.name}" or "${old!.name}" is not known (STOCK_TOKENS, or a blockCoin in this batch)`);
      if (!same(s.identity.token, old!.token)) refuse(`"${s.identity.name}" prices ${s.identity.token}, but "${old!.name}" prices ${old!.token}: a pair is one stock`);
      [kind, feedId] = ["pair", s.id];
      line = `pair ${s.stem} on, ${stemText(f.symbol)} off (one operation, both or neither): ${s.text}; and switch off setFeed ${stemText(f.symbol)} = "${old!.name}", proxy ${proxy} (its markets stop minting and become retirable; holders keep their exits)`;
    }

    const key = `${payloads.join(",").toLowerCase()}:${salt.toLowerCase()}`;
    if (seen.has(key)) refuse("the same operation twice");
    seen.add(key);
    const ref: OpRef = { batch: isBatch, target, payloads, salt };
    const { id, state } = await r.opState(ref);
    if (o.mode === "schedule" && state !== "unset") {
      refuse(`operation ${id} is already ${state} on the timelock${state === "done" && bumped ? ": the same content again takes the next salt bump, so write the batch again (lib/batch.ts opSaltFor picks it)" : ""}`);
    }
    if (o.mode === "execute" && state !== "ready") refuse(`operation ${id} is ${state}, not ready`);
    // each call as the operation runs it: a batch runs its calls in order, in one transaction, so a later call sees
    // what an earlier one wrote (the switch-on's token)
    for (const [k, p] of payloads.entries()) {
      const why = await r.asTimelock(target, p, overrides[k]);
      if (why) refuse(`the ${toVault ? "BurnVault" : "Registry"} call reverts when the timelock makes it (${printable(why, 200)})`);
    }
    out.push({ to: getAddress(o.timelock), data: t.data as Hex, id, ...ref, kind: kind!, line: `${line!}; operation ${id}`, ...(feedId ? { feedId } : {}) });
  }
  return out;
}

type Refuse = (why: string) => never;

/** addVersion(f): core.json's V4MarketFactory, wired to this Registry, version 1's implementation and V4StateRoots. */
async function addVersion(factory: Address, o: BatchOptions, r: BatchReads, refuse: Refuse): Promise<string> {
  const f = getAddress(factory);
  if (!o.v4Factory || !o.stateRoots) return refuse("addVersion: core.json names no V4MarketFactory and V4StateRoots on this chain");
  if (!same(f, o.v4Factory)) refuse(`addVersion names ${f}, not the deployed V4MarketFactory ${o.v4Factory} (core.json)`);
  if ((await r.versionOf(f)) !== 0) refuse(`${f} is already a version on the Registry`);
  const reg = await r.registryState();
  const info = (await r.factory(f)) ?? refuse(`${f}'s views could not be read`);
  if (info.version !== reg.versionCount + 1) refuse(`the factory is numbered ${info.version}, but the Registry's next version is ${reg.versionCount + 1}`);
  if (!same(info.registry, o.registry)) refuse(`the factory names the Registry ${info.registry}, not ${o.registry}`);
  if (!same(info.roots, o.stateRoots)) refuse(`the factory reads V4StateRoots ${info.roots ?? "(none)"}, not core.json's ${o.stateRoots}`);
  if (!reg.marketImpl1 || !same(info.marketImpl, reg.marketImpl1)) refuse(`the factory clones ${info.marketImpl}, not version 1's Market implementation ${reg.marketImpl1 ?? "(none)"}`);
  if (!same(info.sideImplFactory, f)) refuse("the factory's side-token implementation does not name it");
  const pm = await r.rootsPoolManager(o.stateRoots);
  if (!same(pm, UNISWAP.v4.poolManager)) refuse(`V4StateRoots proves against ${pm ?? "(unread)"}, not the PoolManager ${UNISWAP.v4.poolManager}`);
  return `addVersion ${info.version}: the V4MarketFactory ${f} (listings of graduated Pons V2 coins on their Uniswap v4 pools, priced by proven readings through V4StateRoots ${o.stateRoots} on the PoolManager ${pm}); the same Market implementation ${info.marketImpl} as version 1; seed ${info.seedWei} wei`;
}

/** setQuote(token, listable): a pinned quote token whose flag this changes. */
async function setQuote(token: Address, on: boolean, r: BatchReads, refuse: Refuse): Promise<string> {
  const t = getAddress(token);
  const pinned = Object.entries(QUOTE_TOKENS).find(([, a]) => same(a, t));
  if (!pinned) refuse(`setQuote of ${t}: only the pinned quote tokens (${Object.entries(QUOTE_TOKENS).map(([k, a]) => `${k} ${a}`).join(", ")}) are accepted`);
  const info = await r.token(t);
  if (!info.hasCode) refuse(`${t} has no code`);
  if ((await r.quoteListable(t)) === on) refuse(`${pinned![0]} is already ${on ? "a listable quote" : "not a listable quote"}: nothing to change`);
  const name = `${printable(info.symbol ?? pinned![0], 20)} (${t}, ${info.decimals ?? "?"} decimals)`;
  return on
    ? `setQuote ${pinned![0]} listable: ${name}; coins may list Pool and V4 markets priced in it, on their ${pinned![0]} pools`
    : `setQuote ${pinned![0]} not listable: ${name}; every market priced in it stops minting and becomes retirable (holders keep their exits), and new listings in it are refused`;
}

/** A pin must move a route to a pool at least this many times deeper (quote side) than its bound one, read at signing. */
export const PIN_MIN_RATIO = 2n;

/** The standard V3 fee tiers (MarketFactory's TIER_100 … TIER_10000). */
const V3_TIERS = [100, 500, 3_000, 10_000] as const;

/** pinQuotePool(coin, quote, pool): a pinned quote token's route moved to a standard-tier V3 pool of exactly that pair. */
async function pinQuotePool(coin: Address, quote: Address, pool: Address, r: BatchReads, refuse: Refuse): Promise<string> {
  const [c, q, p] = [getAddress(coin), getAddress(quote), getAddress(pool)];
  const pinned = Object.entries(QUOTE_TOKENS).find(([, a]) => same(a, q));
  if (!pinned) refuse(`pinQuotePool on ${q}: only the pinned quote tokens' routes (${Object.entries(QUOTE_TOKENS).map(([k, a]) => `${k} ${a}`).join(", ")}) are pinned this way`);
  if (same(p, zeroAddress)) refuse("pinQuotePool to address 0 removes a pin: not a shape this accepts");
  const info = (await r.v3Pool(p)) ?? refuse(`${p} is not a Uniswap V3 pool (its token0, token1 and fee could not be read)`);
  const pair = [info.token0, info.token1];
  if (!(pair.some((x) => same(x, c)) && pair.some((x) => same(x, q)))) refuse(`the pool ${p} trades ${info.token0}/${info.token1}, not ${c}/${q}`);
  if (!(V3_TIERS as readonly number[]).includes(info.fee)) refuse(`the pool's fee ${info.fee} is not a standard tier (${V3_TIERS.join(", ")})`);
  if (!same(await r.v3GetPool(c, q, info.fee), p)) refuse(`the V3 factory's getPool(${c}, ${q}, ${info.fee}) is not ${p}: not the canonical pool of that tier`);
  const route = await r.route(c, q);
  if (same(route.pin, p)) refuse(`the route ${c}/${pinned![0]} is already pinned to ${p}`);
  const [depth, boundDepth] = await Promise.all([r.quoteDepth(p, q), same(route.bound, zeroAddress) ? Promise.resolve(null) : r.quoteDepth(route.bound, q)]);
  if (depth === null) refuse(`the pool ${p}'s quote depth could not be read now`);
  if (!same(route.bound, zeroAddress)) {
    if (boundDepth === null) refuse(`the bound pool ${route.bound}'s quote depth could not be read now`);
    if (depth! < PIN_MIN_RATIO * boundDepth!) refuse(`the pool ${p} holds ${depth} of the quote now, less than ${PIN_MIN_RATIO}× the bound pool's ${boundDepth}: the depth the batch was written for is gone`);
  }
  const t = await r.token(q);
  const units = (x: bigint | null) => (x === null ? "unread" : `${(Number(x) / 10 ** (t.decimals ?? 18)).toLocaleString("en-US", { maximumFractionDigits: 2 })} ${pinned![0]}`);
  const bound = same(route.bound, zeroAddress) ? "no bound pool yet" : `bound to ${route.bound} (quote depth ${units(boundDepth)})`;
  const was = same(route.pin, zeroAddress) ? "no pin" : `pinned to ${route.pin}`;
  return `pinQuotePool ${c}/${pinned![0]} to the ${info.fee / 10_000}% V3 pool ${p} (quote depth ${units(depth)}); the route is ${bound}, ${was}. Once it runs, the route's markets on any other pool stop minting and become retirable (holders keep their exits), and later listings use this pool`;
}

/** setProofFee(x): within the Registry's bounds, and a change. */
async function setProofFee(x: bigint, r: BatchReads, refuse: Refuse): Promise<string> {
  if (x < PROOF_FEE_LO || x > PROOF_FEE_HI) refuse(`setProofFee ${x} wei is outside the Registry's bounds [${PROOF_FEE_LO}, ${PROOF_FEE_HI}]`);
  const { proofFee } = await r.registryState();
  if (x === proofFee) refuse(`the proof fee is already ${x} wei: nothing to change`);
  const gas = x / 340_000_000n; // a solitary post's gas it covers at 0.34 gwei (the Aug-Nov p95 base fee)
  return `setProofFee ${eth(x)} (${x} wei, within [${PROOF_FEE_LO}, ${PROOF_FEE_HI}]; now ${proofFee}): V4 markets listed after it copy it into their terms, markets already listed keep theirs; at 0.34 gwei it pays for ${gas} gas of proving per ticket`;
}

/**
 * The BurnVault switch-on batch: [setToken], setPriceSource, setBurner, setMaxSpend, each checked on chain. Returns the
 * line in words and, per payload, the storage the simulation writes first (the token, for the calls after setToken).
 */
async function switchOn(payloads: readonly Hex[], o: BatchOptions, r: BatchReads, refuse: Refuse): Promise<{ line: string; overrides: (readonly StorageOverride[])[] }> {
  const calls = payloads.map((p) => {
    try {
      return decodeFunctionData({ abi: BURN_VAULT_CALLS, data: p });
    } catch {
      return refuse("it schedules a BurnVault call other than setToken, setPriceSource, setBurner or setMaxSpend");
    }
  });
  const names = calls.map((c) => c.functionName).join(", ");
  const withToken = names === "setToken, setPriceSource, setBurner, setMaxSpend";
  if (!withToken && names !== "setPriceSource, setBurner, setMaxSpend") {
    refuse(`a BurnVault batch of ${names}: the switch-on is setToken (unless the vault has its token), setPriceSource, setBurner and setMaxSpend, in that order`);
  }
  if (!o.v4Factory || !o.stateRoots || !o.burnVault) return refuse("the switch-on: core.json names no V4MarketFactory, V4StateRoots or BurnVault on this chain");
  const arg = (name: string): Address | bigint => calls.find((c) => c.functionName === name)!.args[0] as Address | bigint;
  const vault = await r.burnVault();
  let token: Address;
  if (withToken) {
    token = getAddress(arg("setToken") as Address);
    if (!same(vault.token, zeroAddress)) refuse(`the BurnVault's token is already ${vault.token} (set once): leave setToken out`);
    // one-way: on mainnet it takes only the token the committed record names (sagitta.json, section 12.0's token step),
    // never just any coin that passes the structural checks below
    const recorded = o.houseToken !== undefined ? o.houseToken : SAGITTA.token;
    if (o.chainId === 4663 && !recorded) refuse("sagitta.json records no $SAGITTA token yet (section 12.0's token step writes it): setToken is one-way, so it takes only the recorded token");
    if (o.chainId === 4663 && !same(token, recorded)) refuse(`setToken ${token} is not the recorded $SAGITTA token ${recorded} (sagitta.json): setToken is one-way`);
  } else {
    if (same(vault.token, zeroAddress)) refuse("the BurnVault has no token yet: the switch-on must set it first");
    token = getAddress(vault.token);
  }
  // the token: a graduated Pons V2 coin on its native-ETH pool, by the V4MarketFactory's own probes
  const canon = await r.canonicalV4(token);
  if ("error" in canon) return refuse(`${token} is not a coin version 2 lists on a Pons V2 pool: canonicalV4 refuses it (${printable(canon.error, 160)})`);
  const key = canon.key;
  if (!same(key.currency0, zeroAddress) || !same(key.currency1, token)) refuse(`${token}'s canonical pool is not paired with native ETH (${key.currency0}, ${key.currency1})`);
  if (await r.coinBlocked(token)) refuse(`${token} is blocked as a coin on the Registry`);
  const info = await r.token(token);
  const sym = printable(info.symbol ?? "?", 20);
  const id = poolId(key);
  const oracle = await r.oracleOf(id);
  if (same(oracle, zeroAddress)) refuse(`V4StateRoots has no pool oracle for ${sym}'s pool ${id} yet: run sagitta-switch-on.ts first`);
  // the modules: exactly the code our build deploys for this oracle, this vault and this price source
  const price = getAddress(arg("setPriceSource") as Address);
  const burner = getAddress(arg("setBurner") as Address);
  if (same(burner, zeroAddress)) refuse("setBurner(0) disables burns: not a switch-on");
  // contracts/out must be the build of the deployed code, or the rebuilds below compare against another commit's
  const build = await r.build();
  if (build) refuse(build);
  const priceOk = await r.deployedAs(price, "V4BurnPrice", encodeAbiParameters([{ type: "address" }], [oracle]));
  if (priceOk === null) refuse(`the price source ${price} could not be checked (build contracts/ first: forge build)`);
  if (!priceOk) refuse(`the price source ${price} is not V4BurnPrice(${oracle}) byte for byte`);
  const burnerArgs = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [o.burnVault, UNISWAP.v4.poolManager as Address, price]);
  const burnerOk = await r.deployedAs(burner, "V4Burner", burnerArgs);
  if (burnerOk === null) refuse(`the burner ${burner} could not be checked (build contracts/ first: forge build)`);
  if (!burnerOk) refuse(`the burner ${burner} is not V4Burner(BurnVault ${o.burnVault}, PoolManager, ${price}) byte for byte`);
  // the spend cap: at most 0.15% of the locked full-range ETH depth, 0.1 ETH and the vault's ceiling, recomputed now
  // (the switch-on suggests 80% of it, 0.12%; this bound is the refusal)
  const m = arg("setMaxSpend") as bigint;
  const b = await spendBound(m, { token, key, oracle, priceSource: price, ceiling: vault.ceiling, sym }, r, refuse);
  const { depth, rule, suggested } = b;
  if (m > rule) refuse(`maxSpend ${eth(m)} is above the rule's ${eth(rule)} (0.15% of the locked depth ${eth(depth.depthWei)} at sqrtP ${b.sqrtP}, at most 0.1 ETH): run sagitta-switch-on.ts again for a current value`);
  const overrides = calls.map((_, k) => (withToken && k > 0 ? [{ address: getAddress(o.burnVault!), slot: BURN_VAULT_TOKEN_SLOT, value: encodeAbiParameters([{ type: "address" }], [token]) }] : []));
  const parts = [
    ...(withToken ? [`setToken ${sym} ${token} (one-way: the BurnVault buys and burns only this token, for good)`] : [`(the BurnVault's token is already ${sym} ${token})`]),
    `setPriceSource ${price} = V4BurnPrice(oracle ${oracle}) byte for byte, the floor from four proven grid readings of the pool ${id}, each of which earns its poster the vault's grid fee of ${eth(vault.gridFee)} once (fixed at deploy)`,
    `setBurner ${burner} = V4Burner(this BurnVault, the PoolManager, that price source) byte for byte, each burn's move capped at 15 bp of sqrtP`,
    `setMaxSpend ${eth(m)} (${m} wei; the rule allows ${eth(rule)}: 0.15% of the locked full-range depth ${eth(depth.depthWei)} of position ${depth.tokenId}, valued at sqrtP ${b.sqrtP} (${b.priced}), at most 0.1 ETH; the switch-on suggests ${eth(suggested)}, 0.12% for margin under the 15 bp cap)`,
  ];
  return { line: `switch-on for ${sym} (${token}, its Pons V2 pool ${id}${canon.designated ? ", already bound to its markets" : ""}): ${parts.join("; ")}`, overrides };
}

/**
 * The maxSpend bound now (VF2-3): the locked full-range depth valued at the higher of the live sqrtP and the proven one
 * (`oracle`'s newest reading, `priceSource`'s freshSqrtP), so a live value only lowers it; refuses 0, a spend above the
 * vault's ceiling, and a depth or price it cannot read. Returns the depth, the rule's bound, the suggestion and the
 * valuation in words.
 */
async function spendBound(
  m: bigint,
  c: { token: Address; key: PoolKey; oracle: Address; priceSource: Address; ceiling: bigint; sym: string },
  r: BatchReads,
  refuse: Refuse,
): Promise<{ depth: { depthWei: bigint; tokenId: bigint }; rule: bigint; suggested: bigint; sqrtP: bigint; priced: string }> {
  if (m === 0n) refuse("setMaxSpend(0) leaves nothing to burn");
  if (m > c.ceiling) refuse(`maxSpend ${m} is above the BurnVault's ceiling ${c.ceiling}`);
  const p = await r.sqrtPrices(c.key, c.oracle, c.priceSource);
  const sqrtP = depthSqrtP({ live: p.live, proven: [p.newest, p.fresh] }) ?? refuse(`${c.sym}'s pool has no proven price to value the locked depth at (the oracle's newest reading and the price source's freshSqrtP are both unreadable): maxSpend cannot be checked`);
  const depth = (await r.lockedDepth(c.token, c.key, sqrtP)) ?? refuse(`${c.sym}'s locked full-range position could not be read: maxSpend cannot be checked`);
  const priced = `the higher of live ${p.live ?? "unread"}, the oracle's newest ${p.newest ?? "unread"} and freshSqrtP ${p.fresh ?? "unread"}`;
  return { depth, rule: maxSpendRule(depth.depthWei, c.ceiling), suggested: maxSpendSuggestion(depth.depthWei, c.ceiling), sqrtP, priced };
}

/**
 * setMaxSpend(m) on its own, once the vault is switched on (§12.5 of the runbook): above 0, a change, at most the vault's
 * ceiling and the switch-on's bound recomputed now (spendBound, with the vault's own price source).
 */
async function setMaxSpend(m: bigint, o: BatchOptions, r: BatchReads, refuse: Refuse): Promise<string> {
  if (!o.v4Factory || !o.stateRoots || !o.burnVault) return refuse("setMaxSpend: core.json names no V4MarketFactory, V4StateRoots or BurnVault on this chain");
  const vault = await r.burnVault();
  if (same(vault.token, zeroAddress) || same(vault.priceSource, zeroAddress) || same(vault.burner, zeroAddress)) {
    refuse("the BurnVault is not switched on (no token, price source or burner): its first maxSpend comes with the switch-on batch");
  }
  if (m === vault.maxSpend) refuse(`maxSpend is already ${eth(m)}: nothing to change`);
  const token = getAddress(vault.token);
  const canon = await r.canonicalV4(token);
  if ("error" in canon) return refuse(`${token} is not a coin version 2 lists on a Pons V2 pool: canonicalV4 refuses it (${printable(canon.error, 160)})`);
  const key = canon.key;
  if (!same(key.currency0, zeroAddress) || !same(key.currency1, token)) refuse(`${token}'s canonical pool is not paired with native ETH (${key.currency0}, ${key.currency1})`);
  const sym = printable((await r.token(token)).symbol ?? "?", 20);
  const id = poolId(key);
  const oracle = await r.oracleOf(id);
  if (same(oracle, zeroAddress)) refuse(`V4StateRoots has no pool oracle for ${sym}'s pool ${id}`);
  const b = await spendBound(m, { token, key, oracle, priceSource: getAddress(vault.priceSource), ceiling: vault.ceiling, sym }, r, refuse);
  if (m > b.rule) refuse(`maxSpend ${eth(m)} is above the rule's ${eth(b.rule)} (0.15% of the locked depth ${eth(b.depth.depthWei)} at sqrtP ${b.sqrtP}, at most 0.1 ETH): run sagitta-max-spend.ts for a current value`);
  return `setMaxSpend ${sym}: ${eth(vault.maxSpend)} to ${eth(m)} (${m} wei; the rule allows ${eth(b.rule)}: 0.15% of the locked full-range depth ${eth(b.depth.depthWei)} of position ${b.depth.tokenId}, valued at sqrtP ${b.sqrtP} (${b.priced}), at most 0.1 ETH; the suggestion is ${eth(b.suggested)}, 0.12% for margin under the 15 bp cap)`;
}

/**
 * The emergency stop (runbook 12.6, VF3-2): setBurner(0) on its own. Refused when the vault has no burner (burns are
 * already off). The line names the burner it unsets and what stays.
 */
async function burnStop(o: BatchOptions, r: BatchReads, refuse: Refuse): Promise<string> {
  const vault = await r.burnVault();
  if (same(vault.burner, zeroAddress)) refuse("setBurner(0): the BurnVault has no burner, so burns are already off");
  const sym = printable((await r.token(getAddress(vault.token))).symbol ?? "?", 20);
  const amount = o.relayed ? hype : eth;
  return `stop burns: setBurner(0) on the BurnVault ${o.burnVault} (it unsets the burner ${getAddress(vault.burner)} of ${sym}, so every buyAndBurn reverts NoBurner; the vault keeps its ${o.relayed ? "HYPE" : "ETH"}, its token ${getAddress(vault.token)}, its price source and maxSpend ${amount(vault.maxSpend)}; ${o.relayed ? "a new burner batch (setPriceSource, setBurner, setMaxSpend)" : "a switch-on batch without setToken"} names a burner again)`;
}

/** Wei as HYPE with up to 6 decimals: Elysium's words. */
const hype = (wei: bigint): string => eth(wei).replace(/ ETH$/, " HYPE");

/**
 * Elysium: the BurnVault's token on its Montra pool, as the deploy's _checkHouse holds it: Montra's hook knows the pool
 * (its poolKey(poolId) is exactly montraPoolKey(token)) and quotes it in native HYPE, and V4StateRoots has its oracle.
 */
async function montraHouse(token: Address, r: BatchReads, refuse: Refuse): Promise<{ key: PoolKey; id: Hex; oracle: Address }> {
  if (!r.montraPool) return refuse("Montra's hook cannot be read here: the house pool cannot be checked");
  const key = montraPoolKey(token);
  const id = poolId(key);
  const p = await r.montraPool(key);
  if (!p.known || poolId(p.known) !== id) refuse(`Montra's hook ${MONTRA.hook} knows no pool ${id} for ${token}: the BurnVault's token is not a Montra launch against native HYPE`);
  if (p.quote === null || !same(p.quote, zeroAddress)) refuse(`the pool ${id} is not quoted in native HYPE (quoteOf ${p.quote ?? "unread"})`);
  const oracle = await r.oracleOf(id);
  if (same(oracle, zeroAddress)) refuse(`V4StateRoots has no pool oracle for the house pool ${id}`);
  return { key, id, oracle: getAddress(oracle) };
}

/**
 * Elysium's maxSpend bound now: 0.15% of the HYPE depth of the house pool's locked Montra seed (montraDepth), valued at
 * the higher of the live sqrtP and the proven one (the oracle's newest reading, the price source's freshSqrtP), so a
 * live value only lowers it, and capped by the vault's ceiling; refuses 0, a spend above the ceiling, and a depth or
 * price it cannot read. Returns the depth, the rule's bound, the suggestion (0.12%) and the valuation in words.
 */
async function montraSpendBound(
  m: bigint,
  c: { key: PoolKey; oracle: Address; priceSource: Address; ceiling: bigint; sym: string },
  r: BatchReads,
  refuse: Refuse,
): Promise<{ depthWei: bigint; rule: bigint; suggested: bigint; sqrtP: bigint; priced: string; where: string }> {
  if (m === 0n) refuse("setMaxSpend(0) leaves nothing to burn (to stop burns: setBurner(0), the burn stop)");
  if (m > c.ceiling) refuse(`maxSpend ${m} is above the BurnVault's ceiling ${c.ceiling}`);
  const p = await r.sqrtPrices(c.key, c.oracle, c.priceSource);
  const sqrtP = depthSqrtP({ live: p.live, proven: [p.newest, p.fresh] }) ?? refuse(`${c.sym}'s pool has no proven price to value the seed's depth at (the oracle's newest reading and the price source's freshSqrtP are both unreadable): maxSpend cannot be checked`);
  if (!r.montraDepth) return refuse("the Montra seed cannot be read here: maxSpend cannot be checked");
  const d = (await r.montraDepth(c.key, sqrtP)) ?? refuse(`${c.sym}'s Montra seed could not be read: maxSpend cannot be checked`);
  const where = d.inRange ? "inside the seed" : d.atTop ? "at the seed's top, before the first buy, which crosses into it at once" : "outside the seed, where no burn fits the 15 bp cap";
  const priced = `the higher of live ${p.live ?? "unread"}, the oracle's newest ${p.newest ?? "unread"} and freshSqrtP ${p.fresh ?? "unread"}`;
  return { depthWei: d.depthWei, rule: montraSpendRule(d.depthWei, c.ceiling), suggested: montraSpendSuggestion(d.depthWei, c.ceiling), sqrtP, priced, where };
}

/**
 * Elysium's setMaxSpend(m) on its own: the vault set up (its launch setup, or a new burner batch after a burn stop),
 * above 0, a change, at most the vault's ceiling and the Montra seed's bound recomputed now (montraSpendBound, with the
 * vault's own price source).
 */
async function montraSetMaxSpend(m: bigint, o: BatchOptions, r: BatchReads, refuse: Refuse): Promise<string> {
  if (!o.stateRoots || !o.burnVault) return refuse("setMaxSpend: the record names no V4StateRoots or BurnVault on this chain");
  const vault = await r.burnVault();
  if (same(vault.token, zeroAddress) || same(vault.priceSource, zeroAddress) || same(vault.burner, zeroAddress)) {
    refuse("the BurnVault has no burn set up (no token, price source or burner): the launch setup names them, or a new burner batch after a burn stop");
  }
  if (m === vault.maxSpend) refuse(`maxSpend is already ${hype(m)}: nothing to change`);
  const token = getAddress(vault.token);
  const sym = printable((await r.token(token)).symbol ?? "?", 20);
  const h = await montraHouse(token, r, refuse);
  const b = await montraSpendBound(m, { key: h.key, oracle: h.oracle, priceSource: getAddress(vault.priceSource), ceiling: vault.ceiling, sym }, r, refuse);
  if (m > b.rule) refuse(`maxSpend ${hype(m)} is above the rule's ${hype(b.rule)} (0.15% of the Montra seed's depth ${hype(b.depthWei)} at sqrtP ${b.sqrtP}, the price ${b.where}): run sagitta-max-spend.ts --chain ${o.chainId} for a current value`);
  return `setMaxSpend ${sym}: ${hype(vault.maxSpend)} to ${hype(m)} (${m} wei; the rule allows ${hype(b.rule)}: 0.15% of the HYPE depth ${hype(b.depthWei)} of its Montra pool's locked seed, the price ${b.where}, valued at sqrtP ${b.sqrtP} (${b.priced}), at most the vault's ceiling ${hype(vault.ceiling)}; the suggestion is ${hype(b.suggested)}, 0.12% for margin under the 15 bp cap)`;
}

/**
 * Elysium's new burner batch: setPriceSource, setBurner, setMaxSpend (no setToken: the launch setup set it), each
 * checked on chain as the deploy's _checkBurn checks the launch setup's modules, and the price source and burner rebuilt
 * from contracts/out byte for byte. No storage overrides: no call writes what a later one reads.
 */
async function montraNewBurner(payloads: readonly Hex[], o: BatchOptions, r: BatchReads, refuse: Refuse): Promise<{ line: string; overrides: (readonly StorageOverride[])[] }> {
  const calls = payloads.map((p) => {
    try {
      return decodeFunctionData({ abi: BURN_VAULT_CALLS, data: p });
    } catch {
      return refuse("it schedules a BurnVault call other than setPriceSource, setBurner or setMaxSpend");
    }
  });
  const names = calls.map((c) => c.functionName).join(", ");
  if (names !== "setPriceSource, setBurner, setMaxSpend") refuse(`a BurnVault batch of ${names}: on Elysium the launch setup set the vault's token, so a new burner is setPriceSource, setBurner and setMaxSpend, in that order`);
  if (!o.stateRoots || !o.burnVault) return refuse("a new burner: the record names no V4StateRoots or BurnVault on this chain");
  const arg = (name: string): Address | bigint => calls.find((c) => c.functionName === name)!.args[0] as Address | bigint;
  const vault = await r.burnVault();
  if (same(vault.token, zeroAddress)) refuse("the BurnVault has no token: on Elysium the deploy's launch setup sets it");
  const token = getAddress(vault.token);
  const sym = printable((await r.token(token)).symbol ?? "?", 20);
  const h = await montraHouse(token, r, refuse);
  const price = getAddress(arg("setPriceSource") as Address);
  const burner = getAddress(arg("setBurner") as Address);
  if (same(burner, zeroAddress)) refuse("setBurner(0) disables burns: the burn stop is its own operation");
  // contracts/out must be the build of the deployed code, or the rebuilds below compare against another commit's
  const build = await r.build();
  if (build) refuse(build);
  const priceOk = await r.deployedAs(price, "V4BurnPrice", encodeAbiParameters([{ type: "address" }], [h.oracle]));
  if (priceOk === null) refuse(`the price source ${price} could not be checked (build contracts/ first: forge build)`);
  if (!priceOk) refuse(`the price source ${price} is not V4BurnPrice(${h.oracle}) byte for byte`);
  const burnerArgs = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [o.burnVault, MONTRA.poolManager as Address, price]);
  const burnerOk = await r.deployedAs(burner, "V4Burner", burnerArgs);
  if (burnerOk === null) refuse(`the burner ${burner} could not be checked (build contracts/ first: forge build)`);
  if (!burnerOk) refuse(`the burner ${burner} is not V4Burner(BurnVault ${o.burnVault}, Montra's PoolManager, ${price}) byte for byte (it reads the pool's buy fee as it is built, so it matches only at the fee it was built for)`);
  const skim = r.burnerSkim ? await r.burnerSkim(burner) : null;
  if (skim === null) return refuse(`the burner ${burner}'s skimBps() could not be read`);
  if (skim + ALLOW_BPS >= FLOOR_DISCOUNT_BPS) refuse(`the burner's skim ${skim} bps plus its ${ALLOW_BPS} bps allowance reach the vault's ${FLOOR_DISCOUNT_BPS} bps floor discount: no burn could clear the floor`);
  const m = arg("setMaxSpend") as bigint;
  const b = await montraSpendBound(m, { key: h.key, oracle: h.oracle, priceSource: price, ceiling: vault.ceiling, sym }, r, refuse);
  if (m > b.rule) refuse(`maxSpend ${hype(m)} is above the rule's ${hype(b.rule)} (0.15% of the Montra seed's depth ${hype(b.depthWei)} at sqrtP ${b.sqrtP}, the price ${b.where})`);
  const parts = [
    `setPriceSource ${price} = V4BurnPrice(oracle ${h.oracle}) byte for byte, the floor from four proven grid readings of the pool ${h.id}, each of which earns its poster the vault's grid fee of ${hype(vault.gridFee)} once (fixed at deploy)`,
    `setBurner ${burner} = V4Burner(this BurnVault, Montra's PoolManager, that price source) byte for byte, its skim ${skim} bps (Montra's buy fee as it was built) plus 3% under the 15% floor discount, each burn's move capped at 15 bp of sqrtP`,
    `setMaxSpend ${hype(m)} (${m} wei; the rule allows ${hype(b.rule)}: 0.15% of the HYPE depth ${hype(b.depthWei)} of its Montra seed, the price ${b.where}, valued at sqrtP ${b.sqrtP} (${b.priced}), at most the vault's ceiling; ${hype(b.suggested)} suggested, 0.12% for margin under the 15 bp cap)`,
  ];
  return { line: `a new burner for ${sym} (${token}, its Montra pool ${h.id}; the burner it replaces: ${getAddress(vault.burner)}): ${parts.join("; ")}`, overrides: payloads.map(() => []) };
}

/**
 * `safe.ts op` (C3a verify-f3 VF3-2): why it refuses `call` to `target`, or null when it sends it. Every BurnVault
 * timelock call has a checked shape here and goes through `safe.ts batch` only: setToken, setPriceSource and setBurner
 * through the switch-on (sagitta-switch-on.ts), setMaxSpend alone (sagitta-max-spend.ts), setBurner(0) as the emergency
 * stop (sagitta-burn-stop.ts). Nothing else on the BurnVault takes the timelock, so op sends it nothing. On Elysium
 * (`relayed`) a Registry setFeed is refused too: only `safe.ts batch` checks it by the relayed feed identity.
 */
export function opRefusal(target: "Registry" | "BurnVault", call: Hex, o: { readonly relayed?: boolean } = {}): string | null {
  if (target !== "BurnVault") {
    // by selector, so a setFeed whose arguments do not decode is refused all the same
    if (o.relayed && call.slice(0, 10).toLowerCase() === toFunctionSelector(REGISTRY_CALLS[0])) {
      return "setFeed goes through `safe.ts batch` on Elysium (the box writes the listing, delisting and relisting batches; listing-batch.ts one by hand), which checks it by the relayed feed identity; op takes no setFeed there";
    }
    return null;
  }
  // by selector, so a call whose arguments do not decode is named all the same
  const fn = BURN_VAULT_CALLS.find((f) => toFunctionSelector(f) === call.slice(0, 10).toLowerCase())?.name ?? null;
  let stop = false;
  try {
    const c = decodeFunctionData({ abi: BURN_VAULT_CALLS, data: call });
    stop = c.functionName === "setBurner" && same(c.args[0] as Address, zeroAddress);
  } catch {
    // named by its selector above, if it is one of the BurnVault's
  }
  const why =
    fn === "setMaxSpend"
      ? `setMaxSpend goes through \`safe.ts batch\` (scripts/sagitta-max-spend.ts${o.relayed ? " --chain <99901|99801>" : ""} writes it), which checks it against the locked depth`
      : stop
        ? `setBurner(0), the emergency stop, goes through \`safe.ts batch\` (scripts/sagitta-burn-stop.ts${o.relayed ? " --chain <99901|99801>" : ""} writes it)`
        : fn && o.relayed
          ? `${fn} goes through \`safe.ts batch\`${fn === "setToken" ? ", and on Elysium never: the launch setup set the token" : " as part of a new burner batch (setPriceSource, setBurner, setMaxSpend), which checks both modules byte for byte and maxSpend"}`
          : fn
            ? `${fn} goes through \`safe.ts batch\` as part of the switch-on (scripts/sagitta-switch-on.ts writes it), which checks the token, both modules byte for byte and maxSpend`
            : "the BurnVault's only timelock calls are setToken, setPriceSource, setBurner and setMaxSpend";
  return `${why}; op takes no BurnVault call`;
}

const SETUP_CALLS = parseAbi([
  "function addVersion(address factory)",
  "function setMinMint(uint256 minMint)",
  "function setRedeemParams((uint96 minRedeem, uint96 execBountyCap, uint32 pushStipend) p)",
  "function setGuardian(address guardian)",
  "function setProofFee(uint256 proofFee)",
  "function setQuote(address token, bool listable)",
  "function blockCoin(address token)",
  "function pinPool(address coin, address pool)",
]);

/**
 * The deploy's setup batch (operations.json's setupBatch payloads) in words, one line per call, for `safe.ts status` and
 * `schedule` to print before the Ledger is asked. Names come from rh.ts; a call it does not know is shown as such.
 */
export function describeSetup(payloads: readonly Hex[], o: { factory?: Address; v4Factory?: Address } = {}): string[] {
  const name = (a: Address) => {
    const quote = Object.entries(QUOTE_TOKENS).find(([, t]) => same(t, a));
    if (quote) return quote[0];
    const fed = Object.entries(FEED_PRICED_TOKENS).find(([, t]) => same(t, a));
    return fed ? `${fed[0]}'s token` : a;
  };
  let versions = 0;
  return payloads.map((p) => {
    let c: ReturnType<typeof decodeFunctionData<typeof SETUP_CALLS>>;
    try {
      c = decodeFunctionData({ abi: SETUP_CALLS, data: p });
    } catch {
      return `an unknown call ${p.slice(0, 10)}`;
    }
    switch (c.functionName) {
      case "addVersion": {
        const f = getAddress(c.args[0]);
        versions++;
        const what = same(f, o.v4Factory) ? "the V4MarketFactory (v4 listings on proven readings)" : same(f, o.factory) ? "the MarketFactory (V3 pools and Chainlink feeds)" : "a factory core.json does not name";
        return `addVersion ${versions}: ${what} ${f}`;
      }
      case "setMinMint":
        return `setMinMint ${eth(c.args[0])}`;
      case "setRedeemParams":
        return `setRedeemParams: minRedeem ${c.args[0].minRedeem} wei, execBountyCap ${c.args[0].execBountyCap} wei, pushStipend ${c.args[0].pushStipend} gas`;
      case "setGuardian":
        return `setGuardian ${c.args[0]} (it may pause mints only)`;
      case "setProofFee":
        return `setProofFee ${eth(c.args[0])} (${c.args[0]} wei; each v4 commit pays it to the prover of its reading)`;
      case "setQuote":
        return `setQuote ${name(getAddress(c.args[0]))} ${getAddress(c.args[0])} ${c.args[1] ? "listable" : "not listable"}`;
      case "blockCoin":
        return `blockCoin ${name(getAddress(c.args[0]))} ${getAddress(c.args[0])}`;
      case "pinPool":
        return `pinPool ${c.args[0]} to ${c.args[1]}`;
    }
  });
}

/**
 * The SignerSet's timelock calls (contracts/src/relay/SignerSet.sol): only the timelock adds a signer, sets the threshold
 * and names the guardian and the sentinel; it may also remove a signer, which the guardian and the sentinel do at once.
 * On Elysium `safe.ts op --to signerSet` schedules and executes exactly these, one a Safe transaction.
 */
export const SIGNER_SET_CALLS = parseAbi([
  "function addSigner(address signer)",
  "function removeSigner(address signer)",
  "function setThreshold(uint256 m)",
  "function setGuardian(address guardian)",
  "function setSentinel(address sentinel)",
]);

/** SignerSet.MAX_SIGNERS. */
export const MAX_SIGNERS = 16n;

/** What `safe.ts op --to signerSet` reads before it signs: the SignerSet as it stands, the Safe, the timelock and its roles. */
export interface SignerSetState {
  readonly activeCount: bigint;
  readonly threshold: bigint;
  readonly guardian: Address;
  readonly sentinel: Address;
  readonly safe: Address;
  readonly timelock: Address;
  /** Whether `a` is an active signer. */
  readonly isSigner: (a: Address) => boolean;
  /** Whether `a` holds any role on the timelock (proposer, canceller, executor or admin). */
  readonly timelockRole: (a: Address) => boolean;
}

/**
 * Why `safe.ts op --to signerSet` refuses to schedule `call` now, or null. It takes the SignerSet's five timelock calls
 * only, none that would change nothing (a key already active or already named, the threshold it already has), and holds
 * the keys to the deploy's own rules: a price signer is a key of its own (never the guardian, the sentinel, the Safe or
 * the timelock), the threshold runs from 1 to the active signers and stays 1 (every round the relay posts carries one
 * signature), and the guardian (the Ledger) and the sentinel (the keeper box's hot key) are two keys, neither zero, a
 * price signer, the Safe, the timelock or a holder of a timelock role.
 */
export function signerSetProblem(call: Hex, s: SignerSetState): string | null {
  let c: ReturnType<typeof decodeFunctionData<typeof SIGNER_SET_CALLS>>;
  try {
    c = decodeFunctionData({ abi: SIGNER_SET_CALLS, data: call });
  } catch {
    return "the SignerSet's timelock calls are addSigner, removeSigner, setThreshold, setGuardian and setSentinel; op takes no other (pause is the guardian's and the sentinel's own, from their keys)";
  }
  switch (c.functionName) {
    case "addSigner": {
      const k = getAddress(c.args[0]);
      if (same(k, zeroAddress)) return "addSigner(0): the zero address is no key";
      if (s.isSigner(k)) return `${k} is already an active signer: addSigner would change nothing`;
      if (s.activeCount >= MAX_SIGNERS) return `the SignerSet already has ${MAX_SIGNERS} active signers, the most it takes: remove one first`;
      const taken = (
        [
          ["the guardian", s.guardian],
          ["the sentinel", s.sentinel],
          ["the Safe", s.safe],
          ["the timelock", s.timelock],
        ] as const
      ).find(([, a]) => same(k, a));
      if (taken) return `${k} is ${taken[0]}: a price signer is a key of its own (a box's signer.key)`;
      return null;
    }
    case "removeSigner": {
      const k = getAddress(c.args[0]);
      return s.isSigner(k) ? null : `${k} is not an active signer: removeSigner would change nothing`;
    }
    case "setThreshold": {
      const m = c.args[0];
      if (m === 0n || m > s.activeCount) return `setThreshold(${m}): the threshold runs from 1 to the active signers, ${s.activeCount} now`;
      // this line's relay posts each round with one signature, its box's signer's alone (the plan: one a round)
      if (m > 1n) return `setThreshold(${m}): every round the relay posts carries one signature, so a threshold above 1 would stop every round until the timelock lowered it again`;
      return m === s.threshold ? `the threshold is already ${m}` : null;
    }
    case "setGuardian":
    case "setSentinel": {
      const role = c.functionName === "setGuardian" ? "guardian" : "sentinel";
      const k = getAddress(c.args[0]);
      if (same(k, zeroAddress)) return `${c.functionName}(0) would leave the SignerSet with no ${role} to remove a signer and pause mints at once: name the new key`;
      if (same(k, role === "guardian" ? s.guardian : s.sentinel)) return `${k} is already the ${role}`;
      if (same(k, role === "guardian" ? s.sentinel : s.guardian)) return `${k} is the ${role === "guardian" ? "sentinel" : "guardian"}: the guardian (the Ledger) and the sentinel (the keeper box's hot key) are two keys`;
      if (s.isSigner(k)) return `${k} is an active price signer: the ${role} is a key of its own`;
      if (same(k, s.safe) || same(k, s.timelock)) return `the ${role} is a key, never the Safe or the timelock`;
      if (s.timelockRole(k)) return `${k} holds a role on the timelock: the ${role} holds none (the deploy's own rule)`;
      return null;
    }
  }
}
