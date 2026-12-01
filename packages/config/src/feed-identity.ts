// Which relayed feed an address is, and what a listable Registry.setFeed of it must say (docs/decisions.md, "Elysium
// line": "Feed identity"). One function for every off-chain check of a feed: the box's automatic listings, its
// governance alerts on every scheduled setFeed, and the launch list the deploy reads. Every Elysium market prices from a
// RelayedFeed (contracts/src/relay/RelayedFeed.sol) whose rounds the signer set signs.
//
// The trust anchor is the deployment record's SignerSet. A feed is valid only as that SignerSet's own deployment for a
// listed source: its address must be SignerSet.predictFeed(source, decimals, description) for an entry of the stock
// list (sol-stocks.ts) or of the 13 Chainlink feeds (sol-chainlink.ts), with the entry's own decimals and description.
// CREATE2 makes that address commit to the SignerSet, RelayedFeed's code and all three values, so no other contract can
// stand there, and no feed of the same source deployed with other values passes. The feed's own owner(), source(),
// decimals() and description() are checked as well, as sanity checks: owner() must be the record's SignerSet.
//
// The entry also fixes what the Registry entry says (the Solana line's naming rules): a stock token lists in the
// Equity24x5 class, with the letters and digits of its underlying's ticker as its stem (TSLA for xStocks' TSLAx, Ondo's
// TSLAon and Backpack's TSLA alike, so their side tokens share TSLAUP and TSLADN; BRKB for BRK.B), at 18 decimals
// (floor(price × 1e18)) and with the description "<symbol> / USD" (TSLAx / USD); a Chainlink feed lists in the Crypto
// class with its key as its stem, at its own decimals and with Chainlink's name for it as the description.
//
// A memecoin's pool feed (kind "pool"; docs/decisions.md, "Elysium memecoins") is on no list: anyone deploys and lists one
// (SignerSet.deployFeed, Registry.listPoolFeed), and the signers attest it with its first round. Its identity is its pool's:
// a pool feed is valid when it is the SignerSet's deployment for a relayed origin (Solana or Robinhood Chain) and a pool
// there, at 18 decimals, with the canonical description "STEM / SOL" or "STEM / ETH" (origins.ts, Registry.listPoolFeed's
// rules); it lists in the Pool class under the description's stem (poolFeedIdentity). Which coin the stem names is the
// signers' check, never this one.
// Platform-free and pure.

import { base58Decode, base58Encode } from "./base58";
import { isRelayedOrigin, originOfId, POOL_FEED_DECIMALS, poolDescription, poolOfWord, poolSource, poolStemOf, poolWordOf, type RelayedOriginKey } from "./origins";
import type { Address } from "./rh";
import { SOL_CHAINLINK_FEEDS, type SolChainlinkFeed } from "./sol-chainlink";
import { SOL_STOCK_TOKENS, type SolStockToken } from "./sol-stocks";
import type { IssuerKey } from "./solana";
import { printable } from "./text";

export { printable };

export type Hex32 = `0x${string}`;

/** IRegistry.FeedClass (IMarket.FeedClass): Pool is a memecoin's pool feed, whose rounds mature at POOL_LAG (15 s). */
export const FEED_CLASS = { Crypto: 0, Equity24x5: 1, Pool: 2 } as const;
export type FeedClassName = keyof typeof FEED_CLASS;
/** The classes a listed source's feed lists in: a stock token's Equity24x5, a Chainlink feed's Crypto (a pool feed's is Pool). */
export type ListedClassName = Exclude<FeedClassName, "Pool">;

/** A relayed stock answer's decimals: floor(price × 1e18) of Jupiter's price literal. */
export const STOCK_DECIMALS = 18;
/** RelayedFeed's MAX_DECIMALS: FeedMath gives no valid tick past it. */
export const MAX_FEED_DECIMALS = 18;
/** The Registry's stem rule (_symbolOk): 1 to 12 ASCII letters and digits. */
export const STEM = /^[A-Za-z0-9]{1,12}$/;

/** A Solana source the signer set relays, as its feed is deployed and listed. */
export interface RelayedEntry {
  /** stock: a stock token's Jupiter price; chainlink: copied rounds of one of the 13 Chainlink feeds. */
  readonly kind: "stock" | "chainlink";
  /** The Solana account the feed relays, base58: a stock token's mint, or a Chainlink feed (transmissions) account. */
  readonly account: string;
  /** The account's 32 bytes, the feed's `source`. */
  readonly source: Hex32;
  readonly decimals: number;
  /** The feed's description(): "<symbol> / USD" for a stock token, Chainlink's name for a feed. */
  readonly description: string;
  /** The Registry entry's stem (the side tokens' symbols less UP and DN). */
  readonly stem: string;
  readonly feedClass: ListedClassName;
  /** A stock token's own symbol (TSLAx, TSLAon, Backpack's TSLA), or a feed's key. */
  readonly symbol: string;
  /** The underlying's ticker every issuer's token on it shares (TSLA), or a feed's key. */
  readonly ticker: string;
  /** The token's name, or the feed's name. */
  readonly name: string;
  /** A stock token's issuer; null for a feed. */
  readonly issuer: IssuerKey | null;
}

/**
 * A memecoin's pool feed, as it is deployed and listed (kind "pool"): RelayedEntry's fields, so code reading both reads
 * one shape, with the pool's origin and its pool word.
 */
export interface PoolEntry {
  readonly kind: "pool";
  /** The pool as its origin writes it: a PumpSwap pool account (base58), or a Uniswap v4 PoolId on Robinhood Chain (hex). */
  readonly account: string;
  /** The pool's source word (origins.ts poolSource). */
  readonly source: Hex32;
  /** 18 (Registry.POOL_FEED_DECIMALS). */
  readonly decimals: number;
  /** "STEM / SOL" or "STEM / ETH". */
  readonly description: string;
  readonly stem: string;
  readonly feedClass: "Pool";
  /** The stem, as symbol, ticker and name: the coin's own symbol and name are the origin chain's to read. */
  readonly symbol: string;
  readonly ticker: string;
  readonly name: string;
  readonly issuer: null;
  /** The origin chain: Solana (a Pump.fun coin) or Robinhood Chain (a Pons coin). */
  readonly origin: RelayedOriginKey;
  /** Registry.listPoolFeed's `pool`: the pool account's 32 bytes, or the PoolId. */
  readonly pool: Hex32;
}

/** A Solana account (base58) as the feed's `source` word, or null when it is not 32 bytes of base58. */
export function sourceOfAccount(account: string): Hex32 | null {
  const b = base58Decode(account);
  if (!b || b.length !== 32) return null;
  return `0x${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** A `source` word back to its Solana account, or null when it is not 32 bytes of hex. */
export function accountOfSource(source: string): string | null {
  if (!/^0x[0-9a-fA-F]{64}$/.test(source)) return null;
  return base58Encode(Uint8Array.from(source.slice(2).match(/../g)!.map((h) => Number.parseInt(h, 16))));
}

/** A stock's stem: the letters and digits of its underlying's ticker, at most 12 (ListingLib's sanitizer: BRK.B is BRKB). */
export function stockStem(ticker: string): string {
  return ticker.replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
}

/** A stock token's relayed feed. */
export function stockEntry(t: SolStockToken): RelayedEntry {
  const source = sourceOfAccount(t.mint);
  if (!source) throw new RangeError(`the stock list's mint ${t.mint} is not 32 bytes of base58`);
  return {
    kind: "stock",
    account: t.mint,
    source,
    decimals: STOCK_DECIMALS,
    description: `${t.symbol} / USD`,
    stem: stockStem(t.ticker),
    feedClass: "Equity24x5",
    symbol: t.symbol,
    ticker: t.ticker,
    name: t.name,
    issuer: t.issuer,
  };
}

/** A Chainlink feed's relayed feed (its rounds copied as they are). */
export function chainlinkEntry(f: SolChainlinkFeed): RelayedEntry {
  const source = sourceOfAccount(f.feed);
  if (!source) throw new RangeError(`the Chainlink feed account ${f.feed} is not 32 bytes of base58`);
  return {
    kind: "chainlink",
    account: f.feed,
    source,
    decimals: f.decimals,
    description: f.name,
    stem: f.key,
    feedClass: "Crypto",
    symbol: f.key,
    ticker: f.key,
    name: f.name,
    issuer: null,
  };
}

/**
 * A memecoin's pool feed on its origin: the pool (a PumpSwap pool account, in base58 or as its 32-byte word as
 * PoolFeedListed reports it; a v4 PoolId in hex) and the stem its description names, at 18 decimals, in the Pool class.
 * Its `account` is the pool as its origin writes it (base58 on Solana). Null when the pool is not one of its origin's
 * (poolWordOf) or the stem breaks the rule (1 to 12 ASCII letters and digits).
 */
export function poolEntry(origin: RelayedOriginKey, pool: string, stem: string): PoolEntry | null {
  if (!isRelayedOrigin(origin)) return null;
  const word = poolWordOf(origin, pool);
  const description = poolDescription(stem, origin);
  if (!word || !description) return null;
  return {
    kind: "pool",
    account: origin === "solana" ? poolOfWord("solana", word)! : word,
    source: poolSource(origin, word),
    decimals: POOL_FEED_DECIMALS,
    description,
    stem,
    feedClass: "Pool",
    symbol: stem,
    ticker: stem,
    name: stem,
    issuer: null,
    origin,
    pool: word,
  };
}

let entries: { list: readonly RelayedEntry[]; bySource: Map<string, RelayedEntry>; byAccount: Map<string, RelayedEntry> } | null = null;

function table(): NonNullable<typeof entries> {
  if (entries) return entries;
  const list = [...SOL_CHAINLINK_FEEDS.map(chainlinkEntry), ...SOL_STOCK_TOKENS.map(stockEntry)];
  entries = { list, bySource: new Map(list.map((e) => [e.source.toLowerCase(), e])), byAccount: new Map(list.map((e) => [e.account, e])) };
  return entries;
}

/** Every listed source: the 13 Chainlink feeds, then the stock list (which ones list is the listing floor's call). */
export function relayedEntries(): readonly RelayedEntry[] {
  return table().list;
}

/** The listed entry whose source is this word, or null. */
export function entryOfSource(source: string): RelayedEntry | null {
  return table().bySource.get(source.toLowerCase()) ?? null;
}

/** The listed entry relaying this Solana account (a mint or a Chainlink feed account), or null. */
export function entryOfAccount(account: string): RelayedEntry | null {
  return table().byAccount.get(account) ?? null;
}

/** What a feed address reports on chain, read by the caller (the box: services/box/src/listings/chain.ts readFeed). */
export interface RelayedFeedReading {
  /** The address holds code. */
  readonly code: boolean;
  readonly owner: string | null;
  readonly source: string | null;
  readonly decimals: number | null;
  readonly description: string | null;
  /**
   * The record's SignerSet's predictFeed(source, decimals, description) for the entry the feed's source() names, with
   * that entry's decimals and description; null when it was not read. For a source no entry has, a reader may give the
   * predictFeed of the feed's own source, decimals and description (scripts/staging safe.ts does, for a memecoin's pool
   * feed), or null; feedIdentity reads it only for a listed entry.
   */
  readonly predicted: string | null;
}

export interface IdentityContext {
  /** The deployment record's SignerSet: every relayed feed's deployer and owner, and the Registry's feed owner. */
  readonly signerSet: string;
}

/** What a valid feed is: its listed entry, at its address. */
export interface FeedIdentity extends RelayedEntry {
  readonly feed: Address;
}

/** What a valid pool feed is: its pool's entry, at its address. */
export interface PoolFeedIdentity extends PoolEntry {
  readonly feed: Address;
}

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Which listed source `feed` relays, and every way it is not the signer set's deployment for it: no contract there, a
 * source() no entry of the stock list or the 13 feeds has, an address that is not SignerSet.predictFeed of the entry's
 * source, decimals and description, and (sanity checks) an owner() other than the SignerSet, other decimals() or another
 * description() than the entry's. `identity` is null when no entry has the feed's source.
 */
export function feedIdentity(feed: string, reading: RelayedFeedReading, ctx: IdentityContext): { identity: FeedIdentity | null; problems: string[] } {
  if (!reading.code) return { identity: null, problems: [`there is no contract at ${feed}: no relayed feed has been deployed there (SignerSet.deployFeed puts a listed source's feed at its predicted address)`] };
  if (reading.source === null) return { identity: null, problems: [`${feed}'s source() did not read: it is not a relayed feed`] };
  const entry = entryOfSource(reading.source);
  if (!entry) {
    const account = accountOfSource(reading.source);
    return { identity: null, problems: [`${feed} relays ${account ?? printable(reading.source, 70)}, which is neither a token of the stock list nor one of the 13 Chainlink feeds`] };
  }
  const problems: string[] = [];
  const what = `${entry.symbol} (${entry.kind === "stock" ? `stock token ${entry.account}` : `Chainlink feed ${entry.account}`})`;
  if (reading.predicted === null) problems.push(`the signer set's predictFeed for ${what} did not read`);
  else if (!same(reading.predicted, feed)) {
    problems.push(`${feed} is not the signer set's feed for ${what}: SignerSet.predictFeed(its source, ${entry.decimals}, "${printable(entry.description, 60)}") is ${reading.predicted}`);
  }
  if (!same(reading.owner, ctx.signerSet)) problems.push(`owner() is ${reading.owner ?? "unreadable"}, not the deployment's signer set ${ctx.signerSet}`);
  if (reading.decimals !== entry.decimals) problems.push(`decimals() is ${reading.decimals ?? "unreadable"}, ${what} relays at ${entry.decimals}`);
  if (reading.description !== entry.description) problems.push(`description() is "${printable(reading.description ?? "unreadable", 60)}", not "${printable(entry.description, 60)}"`);
  return { identity: { ...entry, feed: feed as Address }, problems };
}

/**
 * Which pool feed `feed` is, for a pool its caller names (PoolFeedListed's origin and pool words exactly as the event
 * reports them, or a listing's key and pool account): the SignerSet's own deployment for that relayed origin and pool, at
 * 18 decimals, with the canonical description. Every way it is not: an origin other than Solana and Robinhood Chain (by
 * key or by its id word), a pool that is not one of its origin's (a Solana pool as base58 or its 32-byte word, a
 * PoolId as hex), no contract there, a description that is not "STEM / SOL" or "STEM / ETH" for the origin (identity null),
 * then a source() other than the pool's source word, other decimals(), an address that is not SignerSet.predictFeed of
 * the pool's source, 18 and the description (the reader's `predicted` for the feed's own values), and an owner() other
 * than the SignerSet. The identity lists in the Pool class under the description's stem.
 */
export function poolFeedIdentity(
  feed: string,
  claim: { readonly origin: string; readonly pool: string },
  reading: RelayedFeedReading,
  ctx: IdentityContext,
): { identity: PoolFeedIdentity | null; problems: string[] } {
  const byId = originOfId(claim.origin);
  const origin = isRelayedOrigin(claim.origin) ? claim.origin : isRelayedOrigin(byId) ? byId : null;
  if (!origin) return { identity: null, problems: [`${printable(claim.origin, 70)} is not a relayed origin: a pool feed relays a Solana or a Robinhood Chain pool`] };
  if (!poolWordOf(origin, claim.pool)) {
    return { identity: null, problems: [`${printable(claim.pool, 70)} is not a ${origin === "solana" ? "Solana pool account (32 bytes of base58, or its 32-byte word in hex)" : "Uniswap v4 PoolId (32 bytes of hex)"}`] };
  }
  if (!reading.code) return { identity: null, problems: [`there is no contract at ${feed}: no pool feed has been deployed there`] };
  const stem = reading.description === null ? null : poolStemOf(reading.description, origin);
  if (stem === null) {
    const quote = origin === "solana" ? "SOL" : "ETH";
    return { identity: null, problems: [`description() is ${reading.description === null ? "unreadable" : `"${printable(reading.description, 60)}"`}, not "STEM / ${quote}" with a stem of 1 to 12 letters and digits`] };
  }
  const entry = poolEntry(origin, claim.pool, stem)!;
  const problems: string[] = [];
  const what = `the ${origin === "solana" ? "Solana" : "Robinhood Chain"} pool ${entry.account}`;
  if (reading.source === null) problems.push("source() did not read");
  else if (!same(reading.source, entry.source)) problems.push(`source() is ${printable(reading.source, 70)}, not ${what}'s source word ${entry.source}`);
  if (reading.decimals !== entry.decimals) problems.push(`decimals() is ${reading.decimals ?? "unreadable"}, a pool feed relays at ${entry.decimals}`);
  if (reading.predicted === null) problems.push(`the signer set's predictFeed for ${what} did not read`);
  else if (!same(reading.predicted, feed)) {
    problems.push(`${feed} is not the signer set's feed for ${what}: SignerSet.predictFeed(its source, ${entry.decimals}, "${printable(entry.description, 60)}") is ${reading.predicted}`);
  }
  if (!same(reading.owner, ctx.signerSet)) problems.push(`owner() is ${reading.owner ?? "unreadable"}, not the deployment's signer set ${ctx.signerSet}`);
  return { identity: { ...entry, feed: feed as Address }, problems };
}

/**
 * Everything wrong with a listable Registry.setFeed of `feed` under `feedClass` and `stem`: feedIdentity's problems, then
 * the class and stem the entry fixes. Empty when it may be signed.
 */
export function listableSetFeedProblems(
  feed: string,
  feedClass: number,
  stem: string,
  reading: RelayedFeedReading,
  ctx: IdentityContext,
): { identity: FeedIdentity | null; problems: string[] } {
  const { identity, problems } = feedIdentity(feed, reading, ctx);
  if (!identity) return { identity, problems };
  const cls = (c: number) => (c === FEED_CLASS.Equity24x5 ? "Equity24x5 (1)" : c === FEED_CLASS.Crypto ? "Crypto (0)" : c === FEED_CLASS.Pool ? "Pool (2)" : `${c}`);
  const want = FEED_CLASS[identity.feedClass];
  if (feedClass !== want) problems.push(`${identity.symbol} lists in the ${cls(want)} class, not ${cls(feedClass)}`);
  if (stem !== identity.stem) problems.push(`${identity.symbol} lists with the stem ${identity.stem}, not ${printable(stem, 24)}`);
  if (!STEM.test(identity.stem)) problems.push(`its stem ${printable(identity.stem, 24)} is not 1 to 12 letters and digits`);
  if (identity.decimals > MAX_FEED_DECIMALS) problems.push(`its ${identity.decimals} decimals are more than a feed may carry (${MAX_FEED_DECIMALS})`);
  return { identity, problems };
}

/** One launch feed as the deploy reads it (script/Deploy.s.sol's ELYSIUM_LAUNCH_FEEDS: a JSON array of these). */
export interface LaunchFeedSpec {
  readonly symbol: string;
  readonly source: Hex32;
  readonly feedClass: ListedClassName;
  readonly decimals: number;
  readonly description: string;
}

/** An entry as a launch-list row: its stem as the symbol, its source, class, decimals and description. */
export function launchSpecOf(e: RelayedEntry): LaunchFeedSpec {
  return { symbol: e.stem, source: e.source, feedClass: e.feedClass, decimals: e.decimals, description: e.description };
}
