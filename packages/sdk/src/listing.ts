// The pure parts of a listing, bit-exact with contracts/src/core/lib/ListingLib.sol (core.md v2 §6.2, D-20, D-30):
// listing keys, the market clone's CREATE2 salt, and the side tokens' names. A listing key keys a nonce, not a lock:
// any number of markets list on one coin, pool or feed, the n-th at marketSalt(key, n). The clone args are market.ts's
// encodeMarketArgs (MarketArgs.sol). contracts/test/vectors/listing.json (written by
// scripts/gen-listing-vectors.ts) pins this file and the Solidity library to each other.
//
// Platform-free: BigInt and Uint8Array only, with keccak-256 from @noble/hashes. Hex outputs are lowercase.

import { keccak_256 } from "@noble/hashes/sha3";

import type { Hex } from "./market";
// D-30's stem limits: one definition, shared with the display names.
import { SYMBOL_FALLBACK, SYMBOL_MAX } from "./names";

/** A market's source kind, as the Market's `kind` clone arg numbers it (IMarket.MarketKind; V4 since C3). */
export const MarketKind = { Pool: 0, Feed: 1, V4: 2 } as const;
export type MarketKind = (typeof MarketKind)[keyof typeof MarketKind];

/** The high 96 bits of every feed id: "SAGITTA.FEED" in ASCII. */
export const FEED_TAG: Hex = "0x534147495454412e46454544";


export type SideNames = {
  readonly upName: string;
  readonly upSymbol: string;
  readonly downName: string;
  readonly downSymbol: string;
};

function bytesOf(hex: Hex, size: number, what: string): Uint8Array {
  const body = hex.slice(2);
  if (!/^[0-9a-fA-F]*$/.test(body) || body.length !== size * 2) {
    throw new RangeError(`${what}: expected ${size} bytes of hex, got ${hex}`);
  }
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = Number.parseInt(body.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function hexOf(bytes: Uint8Array): Hex {
  let s = "0x";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s as Hex;
}

function uintBytes(value: bigint, size: number, what: string): Uint8Array {
  if (value < 0n || value >= 1n << BigInt(8 * size)) throw new RangeError(`${what}: ${value} is not a uint${8 * size}`);
  const out = new Uint8Array(size);
  let v = value;
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** A Pool market's listing key: the coin, zero-extended to 32 bytes. */
export function coinKey(coin: Hex): Hex {
  const out = new Uint8Array(32);
  out.set(bytesOf(coin, 20, "coin"), 12);
  return hexOf(out);
}

/** A Feed market's listing key and allowlist id: FEED_TAG ‖ proxy. */
export function feedId(proxy: Hex): Hex {
  const out = new Uint8Array(32);
  out.set(bytesOf(FEED_TAG, 12, "tag"), 0);
  out.set(bytesOf(proxy, 20, "proxy"), 12);
  return hexOf(out);
}

/** Whether a 32-byte key is a feed id (its high 96 bits are FEED_TAG). */
export function isFeedId(id: Hex): boolean {
  return hexOf(bytesOf(id, 32, "id").slice(0, 12)) === FEED_TAG;
}

/** The proxy a feed id names (its low 160 bits). */
export function proxyOf(id: Hex): Hex {
  return hexOf(bytesOf(id, 32, "id").slice(12));
}

/**
 * The market clone's CREATE2 salt: keccak256(abi.encode(listingKey, nonce)), nonce a uint32 (D-20): the key's listing
 * nonce before this listing (Registry.listingNonce), so the n-th market on a coin or feed has its own address.
 */
export function marketSalt(listingKey: Hex, nonce: bigint): Hex {
  const data = new Uint8Array(64);
  data.set(bytesOf(listingKey, 32, "listingKey"), 0);
  if (nonce < 0n || nonce > 0xffff_ffffn) throw new RangeError(`nonce: ${nonce} is not a uint32`);
  data.set(uintBytes(nonce, 32, "nonce"), 32);
  return hexOf(keccak_256(data));
}

/**
 * A symbol stem: the raw symbol's [A-Za-z0-9] bytes in order, at most SYMBOL_MAX of them, or SYMBOL_FALLBACK when
 * none survive (D-30). Every other byte, multi-byte UTF-8 included, is dropped.
 */
export function sanitizeSymbol(raw: Uint8Array): string {
  let out = "";
  for (const c of raw) {
    if (out.length === SYMBOL_MAX) break;
    if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) out += String.fromCharCode(c);
  }
  return out.length === 0 ? SYMBOL_FALLBACK : out;
}

/** A side token's name or symbol fits SideToken's 31-byte packing (ListingLib.NAME_MAX). */
export const TOKEN_NAME_MAX = 31;

function fit(stem: string, suffix: string): string {
  if (!/^[\x00-\x7f]*$/.test(stem)) throw new RangeError(`epochNames: ${stem} is not ASCII (stems always are)`);
  const room = TOKEN_NAME_MAX - suffix.length;
  if (room < 0) throw new RangeError(`epochNames: suffix ${suffix} is longer than ${TOKEN_NAME_MAX} bytes`);
  return (stem.length > room ? stem.slice(0, room) : stem) + suffix;
}

/**
 * ListingLib.epochNames (fix round 4, core.md §5.12): a later epoch's side-token names, epoch 0's name with " #n" and
 * its symbol with "n", each stem cut so that the result fits 31 bytes. The stems are ASCII (sideNames of a sanitized
 * stem), so a character is a byte.
 */
export function epochNames(name0: string, symbol0: string, n: bigint): { name: string; symbol: string } {
  if (n < 0n) throw new RangeError(`epochNames: ${n} is negative`);
  const num = n.toString();
  return { name: fit(name0, ` #${num}`), symbol: fit(symbol0, num) };
}

/**
 * ListingLib.epochSalt (fix round 4): the CREATE2 salt a market deploys its epoch-n token of `side` with,
 * side << 32 | n. No vanity; the first 20 bytes are zero, and only the market (the deployer) can deploy there.
 */
export function epochSalt(side: 0 | 1, n: bigint): Hex {
  return hexOf(uintBytes((BigInt(side) << 32n) | uintBigint(n, 32, "epochSalt n"), 32, "epochSalt"));
}

function uintBigint(value: bigint, bits: number, what: string): bigint {
  if (value < 0n || value >= 1n << BigInt(bits)) throw new RangeError(`${what}: ${value} is not a uint${bits}`);
  return value;
}

/** The side tokens' names from a stem (D-30). */
export function sideNames(sym: string): SideNames {
  return {
    upName: `Sagitta ${sym} UP`,
    upSymbol: `${sym}UP`,
    downName: `Sagitta ${sym} DOWN`,
    downSymbol: `${sym}DN`,
  };
}
