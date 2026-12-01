// $SAGITTA, the house token the BurnVault buys and burns.
//
// On Elysium it launches on Montra, a Uniswap v4 pool against native HYPE that exists from the launch (no curve, no
// graduation), before the deploy, and the deploy's launch setup sets the BurnVault's token, price source (V4BurnPrice on
// the pool's V4PoolOracle), burner (V4Burner) and maxSpend, so burns run from launch with no market on the token
// (docs/decisions.md, "Burn start"). The Elysium deployment record's `burn` block (written by
// scripts/elysium-record.ts from the deploy's core.json) is where the app and the box read it: `houseTokenOfRecord`
// gives the token alone, from the deploy on (null before it, and on a deployment with no house token, as testnet
// staging's). No market lists on $SAGITTA on Elysium, so it is never the house market there.
//
// sagitta.json (`SAGITTA`) is the Robinhood Chain line's record, in three stages (houseStage), and stays `{ "token":
// null }` on this line, where only the dormant chain-4663 scripts and the box's Robinhood Chain tests read it:
// - "none": `token` is null. Nothing about the house token is live.
// - "token": launch day there: the address alone, before its coin graduated.
// - "switched-on": after its coin graduated: scripts/sagitta-switch-on.ts wrote the contracts it deployed and the
//   market it listed beside the token, all together.

import raw from "./sagitta.json";
import type { Address } from "./rh";

/**
 * The part of an Elysium deployment record (deployments/types.ts ElysiumDeployment) houseTokenOfRecord reads, structural
 * so this module, which the package's main entry exports, reaches no deployment record.
 */
export type HouseRecordLike = { readonly status: "pending" | "deployed"; readonly burn: { readonly token: Address } | null };

export type HouseToken = {
  /** $SAGITTA's contract address, or null until it exists. */
  readonly token: Address | null;
  /** The rest is written with the token by the switch-on. */
  readonly symbol?: string;
  /** The Pons V2 stack it launched on, and its pool's id (keccak256 of the native-ETH pool key). */
  readonly stack?: "A" | "B";
  readonly poolId?: `0x${string}`;
  /** Its V4PoolOracle (V4StateRoots' clone for the pool), V4BurnPrice, V4Burner, and its version-2 market. */
  readonly oracle?: Address;
  readonly burnPrice?: Address;
  readonly burner?: Address;
  readonly market?: Address;
  /** The maxSpend the switch-on suggested, in wei, as a decimal string. */
  readonly maxSpend?: string;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ADDRESS_FIELDS = ["oracle", "burnPrice", "burner", "market"] as const;
/** What the switch-on writes beside the token, always together (its market too when it listed one). */
const SWITCH_ON_FIELDS = ["symbol", "stack", "poolId", "oracle", "burnPrice", "burner", "maxSpend"] as const;

/** Checks sagitta.json's shape and returns it typed; throws on anything malformed, so a bad write fails at load. */
export function parseHouseToken(value: unknown): HouseToken {
  const fail = (what: string): never => {
    throw new Error(`sagitta.json: ${what}`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("is not an object");
  const o = value as Record<string, unknown>;
  const allowed = new Set(["token", "symbol", "stack", "poolId", "maxSpend", ...ADDRESS_FIELDS]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) fail(`unknown field ${k}`);
  if (o.token === null) {
    if (Object.keys(o).length !== 1) fail("holds details but no token");
    return { token: null };
  }
  if (typeof o.token !== "string" || !ADDRESS.test(o.token) || /^0x0{40}$/.test(o.token)) fail("token is neither null nor a nonzero address");
  const out: Record<string, unknown> = { token: o.token };
  for (const k of ADDRESS_FIELDS) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== "string" || !ADDRESS.test(o[k] as string)) fail(`${k} is not an address`);
    out[k] = o[k];
  }
  if (o.symbol !== undefined) {
    if (typeof o.symbol !== "string" || !/^[\x20-\x7e]{1,32}$/.test(o.symbol)) fail("symbol is not 1 to 32 printable characters");
    out.symbol = o.symbol;
  }
  if (o.stack !== undefined) {
    if (o.stack !== "A" && o.stack !== "B") fail('stack is neither "A" nor "B"');
    out.stack = o.stack;
  }
  if (o.poolId !== undefined) {
    if (typeof o.poolId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.poolId)) fail("poolId is not 32 bytes of hex");
    out.poolId = o.poolId;
  }
  if (o.maxSpend !== undefined) {
    if (typeof o.maxSpend !== "string" || !/^[0-9]{1,30}$/.test(o.maxSpend)) fail("maxSpend is not a decimal wei amount");
    out.maxSpend = o.maxSpend;
  }
  // the token alone (launch day), or the token with the whole switch-on record: never part of it
  if (Object.keys(out).length > 1) {
    const missing = SWITCH_ON_FIELDS.filter((k) => out[k] === undefined);
    if (missing.length) fail(`holds part of the switch-on's record: ${missing.join(", ")} missing`);
  }
  return out as HouseToken;
}

/** Where the record stands (see the top of this file): no token, the token alone, or switched on. */
export type HouseStage = "none" | "token" | "switched-on";

export function houseStage(h: HouseToken): HouseStage {
  if (h.token === null) return "none";
  return h.burner !== undefined && h.burnPrice !== undefined ? "switched-on" : "token";
}

/** $SAGITTA as the committed sagitta.json records it (the Robinhood Chain line's record; see the top of this file). */
export const SAGITTA: HouseToken = parseHouseToken(raw);

/**
 * $SAGITTA on Elysium, from the deployment record's burn block (the BurnVault's launch setup): the token alone, at the
 * "token" stage, since no market lists on it there and its burn runs from the launch setup. Null before the deploy, on a
 * record still pending, and on a deployment whose vault was sealed with no setup (no house token, as testnet staging).
 */
export function houseTokenOfRecord(record: HouseRecordLike | null | undefined): HouseToken {
  return { token: record && record.status === "deployed" && record.burn ? record.burn.token : null };
}

/** The BurnVault's burn window: a burn runs only in the first BURN_OPEN seconds of each BURN_PERIOD (BurnVault.sol). */
export const BURN_PERIOD = 600;
export const BURN_OPEN = 10;
