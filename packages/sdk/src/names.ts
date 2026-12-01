// Sides, market and side names, and the /m/:key slugs. Pure and platform-free.
//
// On chain (docs/design/core.md D-30, feat/core-interfaces), a memecoin market's side tokens are named
// `Sagitta <SYM> UP` / `Sagitta <SYM> DOWN` with symbols `<SYM>UP` / `<SYM>DN`; leverage is left to display.
// `cleanSymbol` and `tokenName` mirror that rule and must be re-checked against MarketFactory when P1.3 lands.
// The display names add the leverage: `<Name> 100× UP`.
//
// Memecoins come from three origins (docs/decisions.md, "Elysium memecoins"): Pump.fun coins relayed from Solana, Pons
// coins relayed from Robinhood Chain, Montra coins on Elysium. A coin is named by its stem and its origin: its slug
// carries both (`bonk-solana-1a2b3c4d5e6f`) and its label too (`BONK · Solana`), so two coins of one stem on two chains
// never share a name. A relayed coin's stem never collides with a stock's or a crypto feed's (reservedStem: the signers
// refuse its listing round); a Montra coin's side tokens take its own symbol, so one named TSLA lists, labelled with its
// origin like every memecoin.

import { stockStem } from "@sagitta/config/feed-identity";
import { ORIGIN_KEYS, ORIGINS, type OriginKey } from "@sagitta/config/origins";
import { SOL_CHAINLINK_FEEDS, SOL_STOCK_TOKENS } from "@sagitta/config/solana";

/** A market side. UP is 0 and DOWN is 1, as in the core contracts' side index. */
export type Side = 0 | 1;
export const UP = 0 as const;
export const DOWN = 1 as const;
export const SIDES: readonly [typeof UP, typeof DOWN] = [UP, DOWN];

/** The words that always travel with a side (never colour alone). */
export const SIDE_WORDS = ["UP", "DOWN"] as const;
/** Side-token symbol suffixes: `<SYM>UP`, `<SYM>DN`. */
export const SIDE_SUFFIXES = ["UP", "DN"] as const;
export const SIDE_ARROWS = ["▲", "▼"] as const;

/** Display leverage: every market is a fixed, uncapped 100× (owner, 2026-11-04). */
export const LEVERAGE = 100;

export function otherSide(side: Side): Side {
  return side === UP ? DOWN : UP;
}

/** Reads a side from a query value or label: "up", "UP", "u", "0" or 0; "down", "dn", "d", "1" or 1. */
export function parseSide(x: unknown): Side | null {
  const s = String(x ?? "").trim().toLowerCase();
  if (s === "up" || s === "u" || s === "0") return UP;
  if (s === "down" || s === "dn" || s === "d" || s === "1") return DOWN;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Symbols and names
// ---------------------------------------------------------------------------------------------------------------

/** A side-token symbol keeps at most this many characters of the coin's symbol (D-30). */
export const SYMBOL_MAX = 12;
/** The symbol used when a coin's own has no usable character (D-30). */
export const SYMBOL_FALLBACK = "COIN";
/** Display names keep at most this many code points. */
export const NAME_MAX = 32;

/** A coin symbol as the factory keeps it: only [A-Za-z0-9], at most 12 characters, else "COIN". Case is kept. */
export function cleanSymbol(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, SYMBOL_MAX) || SYMBOL_FALLBACK;
}

// C0 and C1 controls, plus every character that renders as nothing and so can spoof a name: Unicode's
// Default_Ignorable_Code_Point set as explicit ranges (soft hyphen, combining grapheme joiner, Arabic letter mark,
// the Hangul fillers, Khmer inherent vowels, Mongolian variation selectors and vowel separator, zero-width
// characters, bidi marks, embeddings, overrides and isolates, invisible operators, variation selectors, the BOM,
// shorthand and musical format controls, and the tag block), plus the Braille blank and the interlinear annotation
// marks. Explicit ranges rather than \p{…}, so every engine (Bun, browsers, Hermes) drops the same characters.
const INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;

/**
 * A token name made safe to show: invisible and control characters dropped, whitespace collapsed, at most
 * NAME_MAX code points. Falls back to `fallback` when nothing is left.
 */
export function cleanName(raw: string | null | undefined, fallback: string): string {
  // whitespace (tabs and newlines included) becomes a space before the invisible characters go
  const s = String(raw ?? "").replace(/\s/g, " ").replace(INVISIBLE, "").replace(/ {2,}/g, " ").trim();
  const cps = [...s];
  return (cps.length > NAME_MAX ? cps.slice(0, NAME_MAX).join("").trimEnd() : s) || fallback;
}

/** What a market is on: a coin (memecoin markets) or a Chainlink feed's base asset (feed markets). */
export interface Asset {
  symbol: string;
  /** The coin's ERC-20 name, or the asset's display name ("Tesla", "Gold"). Optional: the symbol stands in. */
  name?: string | null;
}

/** `$PONS`: how copy names the asset ("If $PONS +1%"). */
export function ticker(symbol: string): string {
  return `$${cleanSymbol(symbol)}`;
}

/** `$PONS ±100×`: the market's name in titles and cards. */
export function marketName(symbol: string, leverage = LEVERAGE): string {
  return `${ticker(symbol)} ±${leverage}×`;
}

/** `PONSUP` / `PONSDN`: a side token's symbol. */
export function sideSymbol(symbol: string, side: Side): string {
  return cleanSymbol(symbol) + SIDE_SUFFIXES[side];
}

/** `Pons 100× UP` / `Pons 100× DOWN`: a side's display name. */
export function sideName(asset: Asset, side: Side, leverage = LEVERAGE): string {
  return `${cleanName(asset.name, cleanSymbol(asset.symbol))} ${leverage}× ${SIDE_WORDS[side]}`;
}

/** `Sagitta PONS UP` / `Sagitta PONS DOWN`: the side token's on-chain ERC-20 name (D-30). */
export function tokenName(symbol: string, side: Side): string {
  return `Sagitta ${cleanSymbol(symbol)} ${SIDE_WORDS[side]}`;
}

/**
 * The longest name `parseSideName` reads. Every form it reads is far shorter (D-30 names stay under 30 characters,
 * display names under 80), and the cap keeps its patterns from backtracking for long on an arbitrary token's name.
 */
export const SIDE_NAME_PARSE_MAX = 96;

/**
 * Reads a side token's name back into its asset and side. Takes the on-chain form (`Sagitta PONS UP`), the display
 * form (`Pons 100× DOWN`) and the plain ASCII form (`PONS 100x UP`). `leverage` is null for the on-chain form. Null for
 * anything else, including names longer than SIDE_NAME_PARSE_MAX.
 */
export function parseSideName(name: string): { base: string; side: Side; leverage: number | null } | null {
  const s = name.trim();
  if (s.length > SIDE_NAME_PARSE_MAX) return null;
  const onchain = /^Sagitta\s+(\S.*?)\s+(UP|DOWN)$/.exec(s);
  if (onchain) return { base: onchain[1]!, side: onchain[2] === "UP" ? UP : DOWN, leverage: null };
  const shown = /^(\S.*?)\s+(\d+(?:\.\d+)?)\s*[x×]\s*(UP|DOWN)$/i.exec(s);
  if (shown) return { base: shown[1]!, side: shown[3]!.toUpperCase() === "UP" ? UP : DOWN, leverage: Number(shown[2]) };
  return null;
}

/** Reads `PONSUP` / `PONSDN` back into the coin symbol and side. */
export function parseSideSymbol(symbol: string): { base: string; side: Side } | null {
  const m = /^([A-Za-z0-9]+?)(UP|DN)$/.exec(symbol.trim());
  return m ? { base: m[1]!, side: m[2] === "UP" ? UP : DOWN } : null;
}

const ROBINHOOD = /^Robinhood\s/i;
const EXCHANGE_RATE = "exchange rate";

/**
 * Splits a Chainlink feed description into cleaned base and quote symbols. It reads every shape chain 4663's feeds
 * use, as packages/config's snapshot keys them:
 * - `BTC / USD`;
 * - `Robinhood AAPL / USD` and `Robinhood DELL-USD`: a leading "Robinhood " is dropped;
 * - `WSTETH / STETH Exchange Rate`: a trailing " Exchange Rate" is dropped;
 * - `RHNVDA / USD`: some Robinhood equity feeds glue "RH" to the ticker instead. Pass `stock`, true for a Robinhood
 *   stock-token symbol on an equity feed (packages/config's STOCK_TOKENS), and the prefix is dropped when the rest is
 *   one. Without it, or after a "Robinhood " word, the prefix stays: a symbol of its own can start with RH.
 *
 * The separator is one "/", spaces optional, or else the last "-". Each side needs a letter or digit, and is cleaned
 * with cleanSymbol. Null otherwise. Linear in the input, so a long description cannot stall it.
 */
export function parseFeed(description: string, stock?: (symbol: string) => boolean): { base: string; quote: string } | null {
  let s = description.trim();
  const robinhood = ROBINHOOD.test(s);
  if (robinhood) s = s.slice("Robinhood".length).trimStart();
  // Chainlink's around-the-clock stock feeds: "Robinhood TSLA (24/7)" is TSLA247 / USD, a pair of its own beside TSLA / USD
  const always = robinhood ? /^([A-Za-z0-9.]{1,12}) \(24\/7\)$/.exec(s) : null;
  if (always) return { base: cleanSymbol(`${always[1]!}247`), quote: "USD" };
  const end = s.length - EXCHANGE_RATE.length;
  if (end > 0 && s.slice(end).toLowerCase() === EXCHANGE_RATE && /\s/.test(s[end - 1]!)) s = s.slice(0, end).trimEnd();
  let base: string;
  let quote: string;
  if (s.includes("/")) {
    const parts = s.split("/");
    if (parts.length !== 2) return null;
    [base, quote] = parts as [string, string];
  } else {
    const at = s.lastIndexOf("-");
    if (at < 0) return null;
    [base, quote] = [s.slice(0, at), s.slice(at + 1)];
  }
  if (!/[A-Za-z0-9]/.test(base) || !/[A-Za-z0-9]/.test(quote)) return null;
  base = base.trim();
  if (!robinhood && stock && /^RH./i.test(base) && stock(base.slice(2).toUpperCase())) base = base.slice(2);
  return { base: cleanSymbol(base), quote: cleanSymbol(quote) };
}

// ---------------------------------------------------------------------------------------------------------------
// /m/:key
// ---------------------------------------------------------------------------------------------------------------

/**
 * `coin`: a memecoin market priced from its own pool. `stock`: a stock-token market (one token of an issuer, priced
 * through its relayed feed). `feed`: a crypto feed's market (a Chainlink feed, read directly or relayed).
 */
export type MarketKind = "coin" | "stock" | "feed";

/** What the slug rules need to know about a market. */
export interface MarketIdentity {
  /** The market contract. */
  address: string;
  kind: MarketKind;
  /** The coin's symbol, the stock token's own symbol ("TSLAx"), or the feed's base asset. */
  symbol: string;
  /** Feed markets: the feed's quote ("USD"). Ignored for coin and stock markets. */
  quote?: string;
  /**
   * The coin (coin markets), or the feed a stock or feed market reads, so a pasted contract address finds its market.
   * A stock market's siblings are the markets on the same token, which reads one relayed feed: without it a stock market
   * has none.
   */
  asset?: string;
  /**
   * False once the market stops taking mints for good: a sunset or frozen market or version. Both are one-way. A
   * paused market is still live, because a pause can lift. Defaults to true.
   */
  live?: boolean;
  /** When the market was listed, unix seconds (the Registry's `MarketRecord.createdAt`). Orders siblings for the lead. */
  listedAt: number;
  /**
   * A coin market's origin chain (solana, robinhood or elysium): its slug and label carry it. Ignored for stock and feed
   * markets; a coin market without one (Robinhood Chain's own rows) keeps the slug `<stem>-<tag>`.
   */
  origin?: OriginKey;
}

/**
 * Hex characters of the market address that tag a slug: 48 bits. A lister can grind a market's address through its
 * side-token salts, and 32 bits would take seconds on one GPU; 48 take days.
 */
export const SLUG_TAG_LENGTH = 12;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TAG = new RegExp(`^[0-9a-f]{${SLUG_TAG_LENGTH}}$`);
const SLUG_PART = /^[a-z0-9]{1,12}$/;

export function isAddress(s: string): boolean {
  return ADDRESS.test(s);
}

/** The slug tag: the market address's last 12 hex characters, lowercase. */
export function slugTag(address: string): string {
  if (!isAddress(address)) throw new RangeError(`not an address: ${address}`);
  return address.slice(-SLUG_TAG_LENGTH).toLowerCase();
}

const lower = (s: string | undefined) => (s ?? "").toLowerCase();
const sameMarket = (a: MarketIdentity, b: MarketIdentity) => lower(a.address) === lower(b.address);
/** A feed market's slug without its tag: `btc-usd`. Every market on one feed shares it. */
const feedPair = (m: MarketIdentity) => `${cleanSymbol(m.symbol).toLowerCase()}-${cleanSymbol(m.quote ?? "USD").toLowerCase()}`;
/** The slug a market's lead takes: a feed's pair (`btc-usd`), a stock token's symbol (`tslax`). Coins have none. */
const leadSlug = (m: MarketIdentity) => (m.kind === "feed" ? feedPair(m) : cleanSymbol(m.symbol).toLowerCase());
/**
 * A stock token's identity, for grouping siblings: the feed it reads (one relayed feed per token). Two tokens whose
 * symbols differ only in case (xStocks' COPx and Backpack's COPX) share a lowercase slug but are different tokens. A
 * market without one stands alone.
 */
const tokenOf = (m: MarketIdentity) => (m.asset ? `feed:${lower(m.asset)}` : `market:${lower(m.address)}`);

/** Listing order: listing time, then the lower market address for two markets listed in the same second. */
export function compareListing(a: MarketIdentity, b: MarketIdentity): number {
  if (a.listedAt !== b.listedAt) return a.listedAt - b.listedAt;
  const x = lower(a.address);
  const y = lower(b.address);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * The lead of a set of siblings (the markets on one feed, one stock token or one coin): the first-listed market that
 * still takes mints, else the first listed. It reads only public data that never changes back (listing times, addresses, and
 * sunsets and freezes, which are one-way), never pots, volume or a sort. So a new listing never takes the lead, and
 * the lead passes on only when it stops taking mints for good, to the next-listed market that still does. Null for
 * no markets.
 */
export function leadMarket<T extends MarketIdentity>(siblings: readonly T[]): T | null {
  let first: T | null = null;
  let live: T | null = null;
  for (const m of siblings) {
    if (!first || compareListing(m, first) < 0) first = m;
    if (m.live !== false && (!live || compareListing(m, live) < 0)) live = m;
  }
  return live ?? first;
}

/** Whether a slug part names a memecoin origin (`bonk-solana-1a2b3c4d5e6f`, `bonk-elysium`). */
export const isOriginSlug = (part: string | null | undefined): part is OriginKey => (ORIGIN_KEYS as readonly string[]).includes(part ?? "");

/**
 * The market's slug.
 * - A coin market: `bonk-solana-1a2b3c4d5e6f`, its stem, its origin and its tag (`pons-1a2b3c4d5e6f` with no origin),
 *   always with its tag. A coin's symbol is anyone's to copy.
 * - A stock market: `tslax` for its token's lead market (stock tokens are listed by the timelock), `tslax-1a2b3c4d5e6f`
 *   for each other market on the token. Siblings are the markets on one token's feed. When two tokens' symbols differ
 *   only in case (COPx and COPX), neither takes the plain slug, which then offers both (`resolveMarketKey`'s choose).
 * - A feed market: `btc-usd` for the feed's lead market (`leadMarket` over every market on that feed in `board`),
 *   and `btc-usd-1a2b3c4d5e6f` for each other market on the feed. Several markets can sit on one feed.
 *
 * Without `board`, a stock or feed market gets its tagged slug, which finds it whatever else is listed.
 */
export function marketSlug(m: MarketIdentity, board?: readonly MarketIdentity[]): string {
  if (m.kind === "coin") return `${cleanSymbol(m.symbol).toLowerCase()}-${isOriginSlug(m.origin) ? `${m.origin}-` : ""}${slugTag(m.address)}`;
  const slug = leadSlug(m);
  if (board) {
    const others = board.filter((x) => x.kind === m.kind && leadSlug(x) === slug && !sameMarket(x, m));
    const same = m.kind === "stock" ? others.filter((x) => tokenOf(x) === tokenOf(m)) : others;
    const shared = m.kind === "stock" && same.length < others.length;
    const lead = leadMarket([...same, m]);
    if (!shared && lead && sameMarket(lead, m)) return slug;
  }
  return `${slug}-${slugTag(m.address)}`;
}

/** The market page's path, `/m/<slug>`; `board` as for `marketSlug`. */
export function marketPath(m: MarketIdentity, board?: readonly MarketIdentity[]): string {
  return `/m/${marketSlug(m, board)}`;
}

/** A parsed /m/:key: an address, or a slug of a base symbol with an optional feed quote and an optional tag. */
export type MarketKey =
  | { type: "address"; address: string }
  | { type: "slug"; base: string; quote: string | null; tag: string | null };

/**
 * A market's name as a caller types it, cleaned once for every step that reads it (the trading API's resolver and the
 * CLI's alike): one leading `$` and the trailing slashes a copied path leaves are dropped, and the rest trimmed. What
 * is left is what parseMarketKey reads, so a check that compares the name exactly compares the slug's own spelling.
 */
export function cleanMarketRef(ref: string): string {
  return ref.trim().replace(/^\$/, "").trim().replace(/[\s/]+$/, "");
}

/** Parses /m/:key. Case-insensitive; null when it is neither an address nor a slug. */
export function parseMarketKey(key: string): MarketKey | null {
  const k = key.trim().replace(/\/$/, "").toLowerCase();
  if (isAddress(k)) return { type: "address", address: k };
  const parts = k.split("-");
  if (parts.some((p) => !SLUG_PART.test(p))) return null;
  const tag = parts.length >= 2 && TAG.test(parts.at(-1)!) ? parts.pop()! : null;
  if (parts.length === 1) return { type: "slug", base: parts[0]!, quote: null, tag };
  if (parts.length === 2) return { type: "slug", base: parts[0]!, quote: parts[1]!, tag };
  return null;
}

/** A /m/:key lookup: one market, several to choose from, or none. */
export type MarketMatch<T> = { type: "found"; market: T } | { type: "choose"; candidates: T[] } | { type: "none" };

/**
 * A name as an allowlist holds it: its letters and digits, upper-cased, so no spelling of an allowlisted name differs
 * from another (TSLAx, tslax and TSLA.x are one name).
 */
export function allowKey(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/**
 * Whether a coin never answers `name` by name: a stock token's or a feed's symbol or ticker (`allowlisted`, asked by
 * allowKey), whether or not it has a market, or a side symbol (TSLAUP, in any case) on one of those or on the stem of
 * a stock or feed market that is listed (`stems`, asked by allowKey). Anyone can list a coin under any symbol, so the
 * site holds coins to the same rule as the stock and feed lists; the lists are the caller's (the site passes config's
 * lists and its board's own stock and feed markets).
 */
export function reservedName(name: string, allowlisted: (key: string) => boolean, stems: (key: string) => boolean = () => false): boolean {
  const key = allowKey(name);
  if (!key) return false;
  if (allowlisted(key)) return true;
  const sided = parseSideSymbol(name.trim().toUpperCase());
  if (!sided) return false;
  const base = allowKey(sided.base);
  return allowlisted(base) || stems(base);
}

// ---------------------------------------------------------------------------------------------------------------
// Memecoins: reserved stems and origin labels
// ---------------------------------------------------------------------------------------------------------------

let listedStemSet: ReadonlySet<string> | null = null;

/**
 * The stems a stock list and a feed list list under on the Registry, by allowKey: each stock's stockStem (its ticker's
 * letters and digits cut to 12, the stem every issuer's token on it shares: TSLA, BRKB for BRK.B) and each feed's key
 * (BTC, SOL, LBTCXR).
 */
export function stemsOf(stocks: readonly { readonly ticker: string }[], feeds: readonly { readonly key: string }[]): ReadonlySet<string> {
  return new Set([...stocks.map((t) => stockStem(t.ticker)), ...feeds.map((f) => f.key)].map(allowKey).filter((k) => k !== ""));
}

/** The stems config's stock tokens and its 13 crypto feeds list under (stemsOf of the two lists), built on first use. */
export function listedStems(): ReadonlySet<string> {
  return (listedStemSet ??= stemsOf(SOL_STOCK_TOKENS, SOL_CHAINLINK_FEEDS));
}

/**
 * The stems no relayed coin takes beside the stock and feed stems (owner default, 2026-12-01, at the memecoins kernel's
 * review): the house token's, SAGITTA, whose own market's side tokens are SAGITTAUP and SAGITTADN; Elysium's native coin
 * and its wrapper, HYPE and WHYPE; and ETH and WETH, which would read as a native coin or a quote.
 */
export const HOUSE_STEMS = ["SAGITTA", "HYPE", "WHYPE", "ETH", "WETH"] as const;

/**
 * Whether a memecoin's stem is reserved, in any case (docs/decisions.md, "Elysium memecoins": colliding stems refused): a
 * stock's or a crypto feed's stem (listedStems), whose side tokens it would share, or one of HOUSE_STEMS. A relayed coin
 * (Pump.fun, Pons) with such a stem never lists, since the signers refuse its listing round (relayedStemProblem); a Montra
 * coin's side tokens are named from its own symbol, so one with such a symbol lists, and its market is labelled with its
 * origin (coinLabel), as every memecoin's is.
 */
export function reservedStem(stem: string): boolean {
  const key = allowKey(stem);
  return key !== "" && (listedStems().has(key) || (HOUSE_STEMS as readonly string[]).includes(key));
}

/** Why the signers refuse a relayed coin's stem, or null: not 1 to 12 ASCII letters and digits (the Registry's rule), or reserved. */
export function relayedStemProblem(stem: string): string | null {
  if (!/^[A-Za-z0-9]{1,12}$/.test(stem)) return `the stem ${JSON.stringify(stem)} is not 1 to 12 letters and digits`;
  const key = allowKey(stem);
  if (listedStems().has(key)) return `the stem ${stem} is a stock's or a crypto feed's (${key}), so a relayed coin never lists under it`;
  if ((HOUSE_STEMS as readonly string[]).includes(key)) return `the stem ${stem} is the house token's or a native coin's (${key}), so a relayed coin never lists under it`;
  return null;
}

/** An origin's name, as the badge and every memecoin's label show it: Solana, Robinhood Chain or Elysium. */
export function originName(origin: OriginKey): string {
  return ORIGINS[origin].name;
}

/** `BONK · Solana`: a memecoin named by its stem and its origin, as every memecoin market is labelled. */
export function coinLabel(symbol: string, origin: OriginKey): string {
  return `${cleanSymbol(symbol)} · ${originName(origin)}`;
}

/** Siblings, which are all genuinely on one coin, one stock token or one feed: their lead. */
function lead<T extends MarketIdentity>(xs: readonly T[]): MarketMatch<T> {
  const m = leadMarket(xs);
  return m ? { type: "found", market: m } : { type: "none" };
}

/**
 * Finds the market a /m/:key names. Siblings, which share a coin, a stock token or a feed, resolve to their lead
 * (`leadMarket`); look-alikes, which only share a symbol, are never guessed between:
 * - A market address finds that market. A coin or feed address finds the market `pins` names on it, if any (the house
 *   market's own, which a sibling listed first never displaces), else the lead of the markets on it.
 * - A tagged slug (`pons-1a2b3c4d5e6f`, `tslax-1a2b3c4d5e6f`, `btc-usd-1a2b3c4d5e6f`) finds the market whose symbol
 *   (and feed quote) and tag all match. A tag can still be ground, so two matches come back to choose from, whichever
 *   is live, unless `pins` names one of them: a look-alike cannot turn a pinned market's own link into a chooser. A
 *   memecoin's (`bonk-solana-1a2b3c4d5e6f`) matches its stem, its origin and its tag; the same without its origin still
 *   finds it.
 * - `bonk-solana` names that origin's coins of that stem: the pinned one, else them to choose from (never one found by
 *   name alone, since anyone can list a coin with any symbol), a stem that collides with a stock's or a feed's included,
 *   since the origin says it is a coin.
 * - `btc-usd` finds the lead of that feed's markets; `tslax` the lead of that stock token's.
 * - A bare symbol finds a feed market on that asset first, then a stock token's lead (both are listed by the
 *   timelock): the lead of its markets, or a choice when the asset has feeds in more than one quote. Two stock tokens
 *   whose symbols differ only in case (COPx and COPX) both answer `copx`: each token's lead comes back to choose from.
 *   A coin market is found from a bare symbol only through `pins` (symbol → market address, e.g. the hero coin from
 *   config); otherwise its candidates come back to choose from, because anyone can list a coin with any symbol, unless
 *   `reserved` says no coin answers that name (a stock token's or a feed's name, or such a side symbol: `reservedName`),
 *   when there is nothing to choose from. A tagged slug still finds its one market, whatever its symbol spells.
 */
export function resolveMarketKey<T extends MarketIdentity>(
  key: string,
  markets: readonly T[],
  pins: Readonly<Record<string, string>> = {},
  reserved?: (name: string) => boolean,
): MarketMatch<T> {
  const k = parseMarketKey(key);
  if (!k) return { type: "none" };
  if (k.type === "address") {
    const own = markets.find((m) => lower(m.address) === k.address);
    if (own) return { type: "found", market: own };
    const on = markets.filter((m) => lower(m.asset) === k.address);
    const pin = on.find((m) => Object.values(pins).some((p) => lower(p) === lower(m.address)));
    return pin ? { type: "found", market: pin } : lead(on);
  }
  const sym = (m: T) => cleanSymbol(m.symbol).toLowerCase();
  const quote = (m: T) => cleanSymbol(m.quote ?? "USD").toLowerCase();
  const feeds = markets.filter((m) => m.kind === "feed" && sym(m) === k.base && (k.quote === null || quote(m) === k.quote));
  const pinned = lower(Object.entries(pins).find(([s]) => s.toLowerCase() === k.base)?.[1]);
  const isPinned = (m: T) => pinned !== "" && lower(m.address) === pinned;
  // a memecoin's origin in the quote's place: that origin's coins of the stem
  const origin = isOriginSlug(k.quote) ? k.quote : null;
  const ofOrigin = origin ? markets.filter((m) => m.kind === "coin" && m.origin === origin && sym(m) === k.base) : [];
  if (k.tag !== null) {
    const pool = origin ? ofOrigin : k.quote === null ? markets.filter((m) => m.kind !== "feed" && sym(m) === k.base) : feeds;
    const tagged = pool.filter((m) => isAddress(m.address) && slugTag(m.address) === k.tag);
    // A tag can be ground, so a collision is the reader's choice, never the live one by default; only a pin decides.
    if (tagged.length > 1) {
      const pin = tagged.find(isPinned);
      return pin ? { type: "found", market: pin } : { type: "choose", candidates: tagged };
    }
    return tagged.length === 1 ? { type: "found", market: tagged[0]! } : { type: "none" };
  }
  if (origin) {
    const pin = ofOrigin.find(isPinned);
    if (pin) return { type: "found", market: pin };
    return ofOrigin.length === 0 ? { type: "none" } : { type: "choose", candidates: ofOrigin };
  }
  if (k.quote !== null) return lead(feeds);
  if (feeds.length > 0) return new Set(feeds.map(quote)).size === 1 ? lead(feeds) : { type: "choose", candidates: feeds };
  const stocks = markets.filter((m) => m.kind === "stock" && sym(m) === k.base);
  if (stocks.length > 0) {
    const tokens = new Map<string, T[]>();
    for (const m of stocks) tokens.set(tokenOf(m), [...(tokens.get(tokenOf(m)) ?? []), m]);
    if (tokens.size === 1) return lead(stocks);
    return { type: "choose", candidates: [...tokens.values()].map((xs) => leadMarket(xs)!).sort(compareListing) };
  }
  const pin = markets.find(isPinned);
  if (pin) return { type: "found", market: pin };
  // a name no coin answers (a stock's or a feed's, or such a side symbol): nothing to choose from
  if (reserved?.(k.base)) return { type: "none" };
  const coins = markets.filter((m) => m.kind === "coin" && sym(m) === k.base);
  return coins.length === 0 ? { type: "none" } : { type: "choose", candidates: coins };
}
