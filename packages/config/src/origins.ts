// The memecoin origins (docs/decisions.md, "Elysium memecoins"): the three chains memecoin markets come from, each named
// by its CAIP-2 chain id, and how a relayed coin's pool feed is named on Elysium. Pump.fun coins are relayed from Solana
// mainnet (their canonical PumpSwap pool, quoted in wrapped SOL) and Pons coins from Robinhood Chain (their native-ETH
// Uniswap v4 pool): both list as pool feeds (Registry.listPoolFeed, in the Pool class). Montra coins are Elysium's own and
// list as V4 markets on proven pool readings (V4MarketFactory), so Elysium is an origin with no pool feed.
//
// A pool feed's source word is keccak256(abi.encode("sagitta.pool.v1", origin, pool)), the tag ABI-encoded as a string:
// `origin` is keccak256 of the origin's CAIP-2 id, `pool` a PumpSwap pool account's 32 bytes or a v4 PoolId. Its
// RelayedFeed answers at 18 decimals with the description "STEM / SOL" (Solana) or "STEM / ETH" (Robinhood Chain), the
// stem 1 to 12 ASCII letters and digits. These are Registry.listPoolFeed's and _poolStem's rules byte for byte:
// contracts/test/unit/PoolFeeds.t.sol pins two source words from cast, and RelayedVectors.t.sol lists the SDK's words and
// descriptions on the Registry itself (contracts/test/vectors/relayed.json, "pool").
//
// Platform-free: keccak-256 from @noble/hashes, run at call time only (nothing is computed at load, so a bundle that
// imports this module and uses none of it keeps none of it). Of this package's modules it imports base58.ts's functions
// alone: a top-level read of another module's constant keeps that module in every bundle (the site's build check holds it
// to that), which is why the signer's Robinhood Chain upstreams live in rh.ts (ELYSIUM_RH_RPC, ELYSIUM_RH_ARCHIVE_RPC).

import { keccak_256 } from "@noble/hashes/sha3";
import { base58Decode, base58Encode } from "./base58";

export type Hex32 = `0x${string}`;

/** The memecoin origins, as the API's `origin` names them on memecoin rows. */
export type OriginKey = "solana" | "robinhood" | "elysium";
/** The origins whose coins are relayed: their pools' readings list as pool feeds. */
export type RelayedOriginKey = Exclude<OriginKey, "elysium">;

export interface Origin {
  readonly key: OriginKey;
  /** The CAIP-2 chain id: Solana mainnet by its genesis hash's first 32 characters, an EVM chain as eip155 and its id. */
  readonly caip2: string;
  /** keccak256 of the CAIP-2 id's bytes: the `origin` word Registry.listPoolFeed takes (Solana and Robinhood Chain only). */
  readonly id: Hex32;
  /** The chain's name, as the origin badge shows it. */
  readonly name: string;
  /** The launchpad its coins come from. */
  readonly launchpad: string;
  /** How its coins price on Elysium: `relayed`, a pool feed's signed rounds; `proven`, proven pool readings (V4 markets). */
  readonly path: "relayed" | "proven";
  /** The quote a coin's price is in, and a pool feed's description ends in: its pools' quote (owner, 2026-11-30). */
  readonly quote: "SOL" | "ETH" | "HYPE";
  /**
   * For display only: a coin's decimals on its origin (every Pump.fun mint has 6; Pons coins, like M0's probe's, 18; a
   * Montra coin's own decimals() is read on chain) and its quote's (wrapped SOL 9, ETH and HYPE 18). A pool round's answer is
   * the raw-unit price × 1e18, so the price per whole coin is the answer × 10^(coin − quote) (@sagitta/sdk poolPrice).
   */
  readonly coinDecimals: number;
  readonly quoteDecimals: number;
}

/**
 * The three origins. The ids are the Registry's ORIGIN_SOLANA and ORIGIN_ROBINHOOD (origins.test.ts recomputes every id
 * from its CAIP-2 id); Elysium's names no pool feed, since a Montra coin lists as a V4 market, and is kept for the badge.
 */
export const ORIGINS = {
  solana: {
    key: "solana",
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    id: "0xac34a2a57879dd323ecc7d6ac5bde5aa2b94a61ed44d88a13859b549ff6d580d",
    name: "Solana",
    launchpad: "Pump.fun",
    path: "relayed",
    quote: "SOL",
    coinDecimals: 6,
    quoteDecimals: 9,
  },
  robinhood: {
    key: "robinhood",
    caip2: "eip155:4663",
    id: "0x4c583a970094e332eaa480a6f7478093ea9b680af9ffceecda5867d8bb2afb4a",
    name: "Robinhood Chain",
    launchpad: "Pons",
    path: "relayed",
    quote: "ETH",
    coinDecimals: 18,
    quoteDecimals: 18,
  },
  elysium: {
    key: "elysium",
    caip2: "eip155:99901",
    id: "0xc2814ed399d60bdd0db01a414d64103b43b6b6659c77196e206e8dbd90ec091f",
    name: "Elysium",
    launchpad: "Montra",
    path: "proven",
    quote: "HYPE",
    coinDecimals: 18,
    quoteDecimals: 18,
  },
} as const satisfies Readonly<Record<OriginKey, Origin>>;

/** Every origin, in badge order. */
export const ORIGIN_KEYS: readonly OriginKey[] = ["solana", "robinhood", "elysium"];
/** The relayed origins: the two Registry.listPoolFeed accepts. */
export const RELAYED_ORIGIN_KEYS: readonly RelayedOriginKey[] = ["solana", "robinhood"];

export const isOriginKey = (s: unknown): s is OriginKey => typeof s === "string" && (ORIGIN_KEYS as readonly string[]).includes(s);
export const isRelayedOrigin = (s: unknown): s is RelayedOriginKey => typeof s === "string" && (RELAYED_ORIGIN_KEYS as readonly string[]).includes(s);

/** The origin an `origin` word names (PoolFeedListed's, listPoolFeed's), in any case, or null. */
export function originOfId(id: string): OriginKey | null {
  const want = id.toLowerCase();
  return ORIGIN_KEYS.find((k) => ORIGINS[k].id === want) ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Pool feeds
// ---------------------------------------------------------------------------------------------------------------

/** listPoolFeed's tag (Registry.POOL_SOURCE_TAG): the source word ABI-encodes it as a string. */
export const POOL_SOURCE_TAG = "sagitta.pool.v1";
/** A pool feed's decimals (Registry.POOL_FEED_DECIMALS): its answer is the price × 1e18. */
export const POOL_FEED_DECIMALS = 18;

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const hexOf = (b: Uint8Array): Hex32 => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
const bytesOf = (h: string): Uint8Array => Uint8Array.from(h.slice(2).match(/../g)!.map((x) => Number.parseInt(x, 16)));
const asciiBytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

/**
 * A pool as listPoolFeed's `pool` word, or null when it is none, lowercase hex. A Robinhood Chain pool is its v4 PoolId,
 * 32 bytes of hex. A Solana pool is its PumpSwap pool account, either as the account (32 bytes of base58, canonical, so
 * the word maps back to the same account) or as the word itself, 32 bytes of hex, as PoolFeedListed reports it: the two
 * never overlap, since "0" is not a base58 character.
 */
export function poolWordOf(origin: RelayedOriginKey, pool: string): Hex32 | null {
  if (HEX32.test(pool)) return isRelayedOrigin(origin) ? (pool.toLowerCase() as Hex32) : null;
  if (origin !== "solana") return null;
  const b = base58Decode(pool);
  return b && b.length === 32 && base58Encode(b) === pool ? hexOf(b) : null;
}

/** A pool word back to the pool as its origin writes it: a base58 account on Solana, the PoolId's hex on Robinhood Chain. */
export function poolOfWord(origin: RelayedOriginKey, word: string): string | null {
  if (!HEX32.test(word)) return null;
  return origin === "robinhood" ? word.toLowerCase() : base58Encode(bytesOf(word));
}

/**
 * A pool feed's source word, as Registry.listPoolFeed computes it: keccak256(abi.encode("sagitta.pool.v1", origin, pool)),
 * the encoding's five words (the string's offset 0x60, the origin's id, the pool word, the tag's length 15, the tag
 * right-padded). Throws RangeError on a pool word that is not 32 bytes of hex.
 */
export function poolSource(origin: RelayedOriginKey, pool: string): Hex32 {
  if (!isRelayedOrigin(origin)) throw new RangeError(`${String(origin)} is not a relayed origin`);
  if (!HEX32.test(pool)) throw new RangeError(`a pool word is 32 bytes of hex, not ${pool}`);
  const tag = asciiBytes(POOL_SOURCE_TAG);
  const enc = new Uint8Array(32 * 5);
  enc[31] = 0x60;
  enc.set(bytesOf(ORIGINS[origin].id), 32);
  enc.set(bytesOf(pool), 64);
  enc[127] = tag.length;
  enc.set(tag, 128);
  return hexOf(keccak_256(enc));
}

/** The stem rule (Registry._symbolOk, _poolStem): 1 to 12 ASCII letters and digits. */
const STEM = /^[A-Za-z0-9]{1,12}$/;

/** A pool feed's description for a stem on its origin, "BONK / SOL" or "BONK / ETH", or null when the stem breaks the rule. */
export function poolDescription(stem: string, origin: RelayedOriginKey): string | null {
  return isRelayedOrigin(origin) && STEM.test(stem) ? `${stem} / ${ORIGINS[origin].quote}` : null;
}

/**
 * Registry._poolStem: the stem of a pool feed's description on its origin, or null for a description of any other shape.
 * The description is the stem (1 to 12 ASCII letters and digits, any case) then exactly " / SOL" on Solana or " / ETH" on
 * Robinhood Chain; the Registry reads bytes, and a character outside ASCII fails here as its bytes fail there.
 */
export function poolStemOf(description: string, origin: RelayedOriginKey): string | null {
  if (!isRelayedOrigin(origin)) return null;
  const suffix = ` / ${ORIGINS[origin].quote}`;
  if (!description.endsWith(suffix)) return null;
  const stem = description.slice(0, -suffix.length);
  return STEM.test(stem) ? stem : null;
}
