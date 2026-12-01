// Robinhood Chain's feed identity, kept for the Robinhood Chain tooling that has not moved to Elysium yet
// (scripts/staging/safe.ts batch, the config snapshot and the launch-feed check). Elysium's feeds are relayed feeds of
// the signer set, checked by ./feed-identity (`@sagitta/config/feed-identity`); the box's listings and governance
// alerts use that one.
//
// Which Chainlink feed a proxy is, and what a listable Registry.setFeed of it must say (core.md §7.4). One function for
// every off-chain check: scripts/staging/safe.ts batch (on the Mac, with Chainlink's directory fetched there), the box's
// automatic listings and its governance alerts.
//
// The trust anchor is Chainlink's own published directory for chain 4663 (CHAINLINK.directory): a listable proxy must be
// an entry's primary proxyAddress, never a secondaryProxyAddress, and its aggregator() must be that entry's
// contractAddress. A feed of the pinned snapshot (CHAINLINK_FEEDS) is also accepted when the directory does not list it,
// with the snapshot's aggregator. Nothing a contract reports about itself proves it is Chainlink's: a constructor can
// write any storage (the owner slot, the phase and aggregator slots) and then return Chainlink's exact runtime code, so
// a copy has Chainlink's code hash and owner() without any ownership transfer. The code hash and owner are checked too,
// as sanity checks only.
//
// The directory entry also fixes what the Registry entry says: a 24/5 stock feed ("Robinhood TSLA / USD") lists in the
// Equity24x5 class with the stock's symbol as its stem; an around-the-clock one ("Robinhood TSLA (24/7)") in the Crypto
// class with the stem TSLA247; any other feed with the directory's own symbol and class. Platform-free and pure.

import { CHAINLINK, feedClassOf, feedSymbol, isAlwaysOnStock, type Address } from "./rh";
import { CHAINLINK_FEEDS, type ChainlinkFeed } from "./rh-chainlink";
import { printable } from "./text";

/** IRegistry.FeedClass. */
export const FEED_CLASS = { Crypto: 0, Equity24x5: 1 } as const;

/** The name and base asset Chainlink gives its around-the-clock stock feeds. */
export const ALWAYS_ON_NAME = /^Robinhood ([A-Z0-9.]{1,12}) \(24\/7\)$/;
const ALWAYS_ON_BASE = /^crypto-([A-Z0-9.]{1,12})\.247$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";

export { printable };

/** One directory entry with a proxy, as far as the checks use it. Addresses are checked as hex, not checksummed. */
export interface DirectoryFeed {
  readonly name: string;
  /** proxyAddress: the feed's primary proxy, the only one that lists. */
  readonly proxy: Address;
  /** secondaryProxyAddress (Chainlink's SVR proxy): it reads the same aggregator and never lists. */
  readonly secondaryProxy: Address | null;
  /** contractAddress: the aggregator the proxy should point at. */
  readonly aggregator: Address | null;
  readonly decimals: number | null;
  /** docs.marketHours: "us_equities_24/5", "Crypto", or null when the entry has none. */
  readonly marketHours: string | null;
  /** docs.hidden: the entry is not shown on docs.chain.link. */
  readonly hidden: boolean;
  readonly attributeType: string | null;
  /**
   * One of Chainlink's around-the-clock Robinhood stock feeds ("Robinhood TSLA (24/7)", base crypto-TSLA.247, listed
   * hidden with no market hours): it reports at all hours, so it lists in the Crypto class, with no weekend closure.
   */
  readonly alwaysOn: boolean;
}

const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.length <= max ? v : null);

/** Chainlink's directory: every entry that names a proxy. Malformed entries are reported by index, never trusted. */
export function parseChainlinkDirectory(raw: unknown): { feeds: DirectoryFeed[]; problems: string[] } {
  const problems: string[] = [];
  if (!Array.isArray(raw)) return { feeds: [], problems: ["the directory is not a list"] };
  const feeds: DirectoryFeed[] = [];
  const seen = new Set<string>();
  raw.forEach((x: unknown, i) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return void problems.push(`entry ${i}: not an object`);
    const e = x as Record<string, unknown>;
    if (e.proxyAddress === null || e.proxyAddress === undefined) return;
    if (typeof e.proxyAddress !== "string" || !ADDRESS.test(e.proxyAddress)) return void problems.push(`entry ${i}: proxyAddress is not an address`);
    const proxy = e.proxyAddress as Address;
    if (seen.has(proxy.toLowerCase())) return void problems.push(`entry ${i}: proxy ${proxy} listed twice`);
    seen.add(proxy.toLowerCase());
    const docs = e.docs && typeof e.docs === "object" && !Array.isArray(e.docs) ? (e.docs as Record<string, unknown>) : {};
    const name = str(e.name);
    if (name === null) return void problems.push(`entry ${i}: no name`);
    const named = ALWAYS_ON_NAME.exec(name);
    const based = typeof docs.baseAssetEntityId === "string" ? ALWAYS_ON_BASE.exec(docs.baseAssetEntityId) : null;
    const alwaysOn = docs.hidden === true && !!named && !!based && named[1] === based[1] && docs.marketHours === undefined;
    const secondary = typeof e.secondaryProxyAddress === "string" && ADDRESS.test(e.secondaryProxyAddress) ? (e.secondaryProxyAddress as Address) : null;
    feeds.push({
      name,
      proxy,
      secondaryProxy: secondary,
      aggregator: typeof e.contractAddress === "string" && ADDRESS.test(e.contractAddress) ? (e.contractAddress as Address) : null,
      decimals: Number.isInteger(e.decimals) && (e.decimals as number) >= 0 && (e.decimals as number) <= 36 ? (e.decimals as number) : null,
      marketHours: str(docs.marketHours, 40),
      hidden: docs.hidden === true,
      attributeType: str(docs.attributeType, 40),
      alwaysOn,
    });
  });
  return { feeds, problems };
}

/**
 * The stock symbol a Robinhood equity feed's name names: "Robinhood AAPL / USD", "RHAMD / USD" and "Robinhood DELL-USD"
 * name AAPL, AMD and DELL. The "RH" prefix is dropped only without "Robinhood " in front and when the rest is a known
 * stock symbol, so a stock whose own symbol starts with RH keeps it ("Robinhood RHI / USD" is RHI). "Robinhood TSLA
 * (24/7)" names TSLA. Null: not a USD-quoted name.
 */
export function stockSymbolOf(name: string, known: ReadonlySet<string>): string | null {
  const always = ALWAYS_ON_NAME.exec(name.trim());
  if (always) return always[1]!.toUpperCase();
  const m = /^(Robinhood\s+)?([A-Za-z0-9.]{1,15})\s*(?:\/|-)\s*USD$/.exec(name.trim());
  if (!m) return null;
  const base = m[2]!.toUpperCase();
  if (known.has(base)) return base;
  if (!m[1] && base.startsWith("RH") && known.has(base.slice(2))) return base.slice(2);
  return base;
}

/**
 * Whether runtime `code` holds `address`'s 20 bytes at any byte offset (script/DeployCore.sol's _codeContains): an
 * aggregator whose code embeds the proxy's own address is refused. Null when the code was not read.
 */
export function codeContainsAddress(code: string | null | undefined, address: string): boolean | null {
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code)) return null;
  const hay = code.slice(2).toLowerCase();
  const needle = address.slice(2).toLowerCase();
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) if (i % 2 === 0) return true;
  return false;
}

export type FeedKind = "stock-24/5" | "stock-24/7" | "other";

/** What Chainlink says a proxy is, and what its Registry entry must say. */
export interface FeedIdentity {
  readonly proxy: Address;
  /** Chainlink's name for it (printable). */
  readonly name: string;
  /** Where it was found: Chainlink's directory, or only the pinned snapshot (CHAINLINK_FEEDS). */
  readonly source: "directory" | "pinned";
  readonly kind: FeedKind;
  /** The stock's symbol, for a stock feed. */
  readonly stock: string | null;
  /** The Robinhood stock token it prices (null when no single token has the symbol). */
  readonly token: Address | null;
  /** The Registry class and stem it must list with. */
  readonly feedClass: 0 | 1;
  readonly stem: string;
  /** The aggregator Chainlink names for it. */
  readonly aggregator: Address | null;
}

/** What a proxy reports on chain, read by the caller. */
export interface ProxyReading {
  readonly codeHash: string | null;
  readonly owner: string | null;
  readonly aggregator: string | null;
  readonly description: string | null;
  /** Whether the aggregator's runtime code holds the proxy's address (codeContainsAddress); null when not read. */
  readonly aggregatorEmbedsProxy: boolean | null;
}

export interface IdentityContext {
  /** Chainlink's directory, parsed; null when it could not be read (then only the pinned feeds are known). */
  readonly directory: readonly DirectoryFeed[] | null;
  /** Registry.feedOwner(). */
  readonly feedOwner: string;
  /** Robinhood stock tokens by upper-case symbol. */
  readonly stocks: ReadonlyMap<string, readonly Address[]>;
}

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const PINNED_SECONDARIES = new Set(CHAINLINK_FEEDS.flatMap((f) => (f.svrProxy ? [f.svrProxy.toLowerCase()] : [])));
const NAME = /^(?:Robinhood\s+)?(.+?)\s*(?:\/|-)\s*([A-Za-z]+)(\s+Exchange Rate)?$/;

function fromPinned(f: ChainlinkFeed, stocks: IdentityContext["stocks"]): Omit<FeedIdentity, "proxy" | "name" | "source" | "aggregator"> {
  const always = isAlwaysOnStock(f);
  const kind: FeedKind = always ? "stock-24/7" : f.class === "equity" && f.marketHours === "us_equities_24/5" ? "stock-24/5" : "other";
  const stock = kind === "other" ? null : always ? f.key.replace(/247$/, "") : f.key;
  const listed = stock ? (stocks.get(stock.toUpperCase()) ?? []) : [];
  return {
    kind,
    stock,
    token: f.token ?? (listed.length === 1 ? listed[0]! : null),
    feedClass: feedClassOf(f.marketHours) === "Equity24x5" ? FEED_CLASS.Equity24x5 : FEED_CLASS.Crypto,
    stem: feedSymbol(f),
  };
}

function fromDirectory(d: DirectoryFeed, stocks: IdentityContext["stocks"], problems: string[]): Omit<FeedIdentity, "proxy" | "name" | "source" | "aggregator"> | null {
  const name = d.name.trim();
  const tokenOf = (stock: string) => {
    const listed = stocks.get(stock.toUpperCase()) ?? [];
    return listed.length === 1 ? listed[0]! : null;
  };
  const always = ALWAYS_ON_NAME.exec(name);
  if (always) {
    const stock = always[1]!;
    return { kind: "stock-24/7", stock, token: tokenOf(stock), feedClass: FEED_CLASS.Crypto, stem: `${stock.replace(/[^A-Za-z0-9]/g, "")}247` };
  }
  if (d.marketHours === "us_equities_24/5") {
    const stock = stockSymbolOf(name, new Set(stocks.keys()));
    if (!stock) {
      problems.push(`Chainlink names it "${printable(name)}", which does not read as a USD price of one stock`);
      return null;
    }
    return { kind: "stock-24/5", stock, token: tokenOf(stock), feedClass: FEED_CLASS.Equity24x5, stem: stock.replace(/[^A-Za-z0-9]/g, "") };
  }
  const m = NAME.exec(name);
  if (!m) {
    problems.push(`Chainlink's name "${printable(name)}" does not read as a price of one asset`);
    return null;
  }
  const base = m[1]!.toUpperCase();
  const quote = m[2]!.toUpperCase();
  const rate = d.attributeType === "exchange_rate" || !!m[3];
  const key = quote === "USD" ? base : `${base}/${quote}`;
  return { kind: "other", stock: null, token: null, feedClass: FEED_CLASS.Crypto, stem: feedSymbol({ key, class: rate ? "exchange-rate" : "crypto" }) };
}

/** Whether the proxy's own description() names the feed Chainlink's entry names ("RHTSLA / USD" and "Robinhood TSLA / USD" do). */
function namesTheSame(description: string | null, name: string, d: Pick<FeedIdentity, "kind" | "stock">): boolean {
  const said = (description ?? "").trim();
  if (said === name) return true;
  if (d.kind === "stock-24/7") return ALWAYS_ON_NAME.exec(said)?.[1] === d.stock;
  if (d.kind === "stock-24/5") return !ALWAYS_ON_NAME.test(said) && stockSymbolOf(said, new Set([d.stock!])) === d.stock;
  const a = NAME.exec(said);
  const b = NAME.exec(name);
  return !!a && !!b && a[1]!.toUpperCase() === b[1]!.toUpperCase() && a[2]!.toUpperCase() === b[2]!.toUpperCase() && !!a[3] === !!b[3];
}

/**
 * Who `proxy` is, from Chainlink's directory or the pinned snapshot, and every way its on-chain reading disagrees: a
 * secondary (SVR) proxy, a proxy Chainlink does not publish, another aggregator than Chainlink names, an aggregator
 * whose code holds the proxy's address, another description than Chainlink's name, and (sanity only) another code hash
 * than Chainlink's proxy code or another owner than the feed owner. `identity` is null when the proxy is not Chainlink's.
 */
export function feedIdentity(proxy: string, reading: ProxyReading, ctx: IdentityContext): { identity: FeedIdentity | null; problems: string[] } {
  const p = proxy.toLowerCase();
  const directorySecondary = ctx.directory?.some((f) => same(f.secondaryProxy, p)) ?? false;
  if (PINNED_SECONDARIES.has(p) || directorySecondary) {
    return { identity: null, problems: [`${proxy} is a secondary (SVR) proxy of a Chainlink feed: only the directory's primary proxyAddress lists`] };
  }
  const d = ctx.directory?.find((f) => f.proxy.toLowerCase() === p);
  const pin = CHAINLINK_FEEDS.find((f) => f.proxy.toLowerCase() === p);
  if (!d && !pin) {
    const why = ctx.directory ? "" : " (the directory could not be read)";
    return { identity: null, problems: [`${proxy} is not a proxyAddress in Chainlink's published directory for chain 4663${why}, nor a pinned feed (CHAINLINK_FEEDS)`] };
  }
  const problems: string[] = [];
  const source = d ? "directory" : "pinned";
  const name = (d ? d.name : pin!.description).trim();
  const aggregator = d ? d.aggregator : pin!.aggregator;
  if (!aggregator) problems.push("Chainlink's directory gives no contractAddress (aggregator) for it");
  else if (!same(reading.aggregator, aggregator) || reading.aggregator === ZERO) {
    problems.push(`aggregator() is ${reading.aggregator ?? "unreadable"}, ${d ? "Chainlink's directory" : "the pinned snapshot"} names ${aggregator}`);
  }
  if (reading.aggregatorEmbedsProxy === null) problems.push("the aggregator's code could not be read");
  else if (reading.aggregatorEmbedsProxy) problems.push("the aggregator's code holds the proxy's own address");
  if (reading.codeHash !== CHAINLINK.proxyCodeHash) problems.push(`the proxy's code hash ${reading.codeHash ?? "none"} is not Chainlink's proxy code`);
  if (!same(reading.owner, ctx.feedOwner)) problems.push(`owner() is ${reading.owner ?? "unreadable"}, not the Registry's feed owner ${ctx.feedOwner}`);
  const derived = pin ? fromPinned(pin, ctx.stocks) : fromDirectory(d!, ctx.stocks, problems);
  if (!derived) return { identity: null, problems };
  if (!namesTheSame(reading.description, name, derived)) problems.push(`description() is "${printable(reading.description ?? "unreadable")}", which does not name what Chainlink calls "${printable(name)}"`);
  if (!/^[A-Za-z0-9]{1,12}$/.test(derived.stem)) problems.push(`its stem ${printable(derived.stem)} is not 1 to 12 letters and digits`);
  return { identity: { proxy: proxy as Address, name: printable(name), source, aggregator, ...derived }, problems };
}

/**
 * Everything wrong with a listable Registry.setFeed of `proxy` under `feedClass` and `stem`: feedIdentity's problems,
 * then the class and stem Chainlink's entry fixes. Empty when it may be signed.
 */
export function listableSetFeedProblems(
  proxy: string,
  feedClass: number,
  stem: string,
  reading: ProxyReading,
  ctx: IdentityContext,
): { identity: FeedIdentity | null; problems: string[] } {
  const { identity, problems } = feedIdentity(proxy, reading, ctx);
  if (!identity) return { identity, problems };
  const cls = (c: number) => (c === FEED_CLASS.Equity24x5 ? "Equity24x5 (1)" : c === FEED_CLASS.Crypto ? "Crypto (0)" : `${c}`);
  if (feedClass !== identity.feedClass) problems.push(`"${identity.name}" lists in the ${cls(identity.feedClass)} class, not ${cls(feedClass)}`);
  if (stem !== identity.stem) problems.push(`"${identity.name}" lists with the stem ${identity.stem}, not ${printable(stem, 24)}`);
  return { identity, problems };
}

/**
 * The longest a listing batch may wait for its signature (written by the box or by listing-batch.ts): the box stops
 * tracking an unsigned batch after LISTINGS_EXPIRE_DAYS (at most 7), and safe.ts batch refuses one older than this.
 */
export const LISTING_BATCH_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** A listing operation's delay may exceed the timelock's minimum by at most this (seconds). */
export const LISTING_DELAY_SLACK_S = 3_600;
