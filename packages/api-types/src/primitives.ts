// Shared building blocks for every endpoint. EVM values travel as strings (addresses, hashes, calldata, wei) and display
// amounts as JSON numbers.
import { z } from "zod";
import { ELYSIUM, ELYSIUM_TOKENS } from "@sagitta/config/elysium";

/** A 20-byte address, any case. The API sends EIP-55 checksummed addresses. */
export const Address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "a 0x-prefixed 20-byte hex address")
  .meta({ description: "20-byte address, 0x-prefixed hex (EIP-55 checksummed in responses)", examples: [ELYSIUM_TOKENS.whype] });

/**
 * A market as the site's /m/:key names it: its address, or a slug. The pattern accepts exactly the keys
 * `parseMarketKey` (packages/sdk names.ts) reads, in their plain form (no surrounding space, no trailing slash); the
 * server resolves one against the board. A coin market's slug always carries the last 12 hex of its address. Several
 * markets can sit on one feed or one stock token, so `btc-usd` and `tslax` name the lead (the first-listed market still
 * taking mints) and each other market on it carries its tag.
 */
export const MarketKey = z
  .string()
  .regex(/^(?:0[xX][0-9a-fA-F]{40}|[A-Za-z0-9]{1,12}(?:-[A-Za-z0-9]{1,12})?(?:-[0-9a-fA-F]{12})?)$/, "a market address or a /m/:key slug")
  .meta({
    description:
      "A market: its address, or its /m/:key slug. `tslax` is the lead market on xStocks' TSLAx (the first-listed one still taking mints) and `tslax-1a2b3c4d5e6f` another market on that token; `btc-usd` is the BTC / USD feed's lead market and `btc-usd-1a2b3c4d5e6f` another market on that feed",
    examples: ["tslax", "tslax-1a2b3c4d5e6f", "btc-usd"],
  });

/** Calldata or any byte string: 0x plus an even number of hex digits. */
export const Hex = z
  .string()
  .regex(/^0x(?:[0-9a-fA-F]{2})*$/, "0x-prefixed hex bytes")
  .meta({ description: "0x-prefixed hex bytes (calldata)", examples: ["0x"] });

/** 32 bytes: a CREATE2 salt, a pool id or an init-code hash. */
export const Bytes32 = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "0x-prefixed 32-byte hex")
  .meta({ description: "32 bytes, 0x-prefixed hex" });

/**
 * A transaction hash, in fields named `sig`.
 */
export const TxHash = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "0x-prefixed 32-byte transaction hash")
  .meta({ description: "Transaction hash" });

/** A non-negative integer amount in base units (wei, share units or token units) as a decimal string: uint256 fits. */
export const Wei = z
  .string()
  .regex(/^(?:0|[1-9][0-9]*)$/, "a non-negative integer as a decimal string")
  .max(78)
  .meta({ description: "Unsigned integer in base units (wei unless stated), as a decimal string", examples: ["50000000000000000"] });

/** A signed integer amount in base units as a decimal string (net flows). */
export const SignedWei = z
  .string()
  .regex(/^(?:0|-?[1-9][0-9]*)$/, "an integer as a decimal string")
  .max(79)
  .meta({ description: "Signed integer in base units (wei), as a decimal string", examples: ["-1200000000000000"] });

/** Unix time in seconds. */
export const UnixSeconds = z.int().nonnegative().meta({ description: "Unix time, seconds" });
/** Unix time in milliseconds (the `at` stamp of cached snapshots). */
export const UnixMillis = z.int().nonnegative().meta({ description: "Unix time, milliseconds" });

/**
 * The chain a box serves: Elysium in production. A positive integer rather than one literal, so a staging box can
 * report its own chain without the production schema naming it.
 */
export const ChainId = z.int().positive().meta({ description: `Chain id (${ELYSIUM.id}: Elysium)`, examples: [ELYSIUM.id] });

/** A side as words. */
export const Side = z.enum(["UP", "DOWN"]).meta({ description: "Market side" });
/** A side as the feed and leaderboards number it: 0 = UP, 1 = DOWN. */
export const SideIndex = z.union([z.literal(0), z.literal(1)]).meta({ description: "Side index: 0 = UP, 1 = DOWN" });

/**
 * What a market trades, stocks first (@sagitta/sdk MARKET_CATEGORIES): a stock token's relayed feed is a stock, and a
 * relayed Chainlink feed crypto, stable or other by its own class (entryCategory); a pool market is a memecoin. The
 * dormant Robinhood Chain rows keep their own rule (rhMarketCategory), which the public description leaves out.
 */
export const Category = z
  .enum(["stock", "crypto", "memecoin", "stable", "other"])
  .meta({ description: "Asset category: stock (a tokenized stock from xStocks, Ondo or Backpack, priced by its relayed feed), crypto, memecoin (a pool market), stable or other" });
/** The three categories the UI filters on (@sagitta/sdk FILTER_CATEGORIES); stable and other show under All. */
export const Cat = z.enum(["stock", "crypto", "memecoin"]).meta({ description: "Category filter: stock, crypto or memecoin" });

/** A ratio or price that may be undefined (0/0), sent as null because JSON has no NaN or Infinity. */
export const nullableNumber = z.number().nullable();

/**
 * A whole-number query parameter, read as `min(hi, max(lo, Number(x) || fallback))`:
 * empty, junk or 0 takes the default, anything out of range clamps, and the result is truncated to an integer. The
 * document shows the canonical range.
 */
export const clampedInt = (lo: number, hi: number, fallback: number) =>
  z.coerce
    .string<string | number>()
    .transform((s) => Math.trunc(Math.min(hi, Math.max(lo, Number(s) || fallback))))
    .meta({ type: "integer", minimum: lo, maximum: hi });

/** Every non-2xx JSON body. */
export const ErrorBody = z
  .object({ error: z.string().meta({ description: "What went wrong, in words" }) })
  .meta({ description: "Error body (sent with Cache-Control: no-store)" });

export type Address = z.output<typeof Address>;
export type MarketKey = z.output<typeof MarketKey>;
export type Hex = z.output<typeof Hex>;
export type Bytes32 = z.output<typeof Bytes32>;
export type TxHash = z.output<typeof TxHash>;
export type Wei = z.output<typeof Wei>;
export type SignedWei = z.output<typeof SignedWei>;
export type UnixSeconds = z.output<typeof UnixSeconds>;
export type UnixMillis = z.output<typeof UnixMillis>;
export type ChainId = z.output<typeof ChainId>;
export type Side = z.output<typeof Side>;
export type SideIndex = z.output<typeof SideIndex>;
export type Category = z.output<typeof Category>;
export type Cat = z.output<typeof Cat>;
export type ErrorBody = z.output<typeof ErrorBody>;
