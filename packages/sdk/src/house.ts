// The house token's burn sizing (core.md §7.2): maxSpend is at most 0.15% of the ETH depth locked full range in its
// Pons V2 pool, and at most the BurnVault's ceiling (DEPTH_SPEND_CAP: 10 HYPE on Elysium, 0.1 ETH on Robinhood Chain). The V4Burner caps every burn's move at 15 bp of sqrtP from
// the proven fresh price; a buy of s ETH against the locked full-range ETH depth x0 = L·2^96/sqrtP lowers sqrtP to
// sqrtP/(1 + s/x0), so s <= 0.15%·x0 stays inside that cap on the locked liquidity alone (any other liquidity only
// deepens the pool). scripts/staging/lib/batch.ts refuses a setMaxSpend above that bound (maxSpendRule), and the box's
// burn lane alerts when the depth no longer supports the vault's maxSpend. A burn at the bound moves sqrtP 14.98 bp of
// the 15 bp cap, too thin a margin against the price drifting between the proof and the burn, so the switch-on suggests
// 80% of it (maxSpendSuggestion: 0.12% of the locked depth, the same cap and ceiling), which moves sqrtP about
// 12 bp. Moved from scripts/lib/house.ts (which re-exports it under its old names) so the box's burn lane and the
// scripts share one implementation. Platform-free: viem and @sagitta/config only.
//
// The locked position: Pons V2's launch locker for the stack holds the graduation's PositionManager NFT
// (lockedPositions(token)); getPoolAndPositionInfo names its pool and ticks (full range, the stack's widest usable
// ticks) and getPositionLiquidity its liquidity. sqrtP is the price the depth is valued at: the higher of the live
// sqrtP and the proven one (depthSqrtP; C3a verify-f2 VF2-3). ETH depth is L·2^96/sqrtP, so the higher sqrtP is the
// lower depth: a live value can only lower the reading (rule zero), and a buy push that lowers the live sqrtP cannot
// raise the bound. On Elysium the house pool is a Montra launch and the locked position is Montra's seed (montraDepth,
// below), in HYPE.

import { PONS, UNISWAP, type PoolKey } from "@sagitta/config";
import { MONTRA, MONTRA_LAUNCH } from "@sagitta/config/elysium";
import { parseAbi, type Address, type Hex } from "viem";
import { decodeV4Slot0, poolId, v4Slots } from "./v4";

/** 0.15% of the locked depth (the bound safe.ts enforces). */
export const DEPTH_SPEND_BPS = 15n;
/** The switch-on's suggestion: 80% of the bound's 0.15%, so 0.12% of the locked depth. */
export const DEPTH_SPEND_SUGGEST_BPS = 12n;
/**
 * The BurnVault's maxSpend ceiling on mainnet, its immutable MAX_SPEND_CEILING (contracts/script/LaunchConfig.sol): 10
 * HYPE on Elysium (docs/params-elysium.md; Robinhood Chain's was 0.1 ETH).
 */
export const DEPTH_SPEND_CAP = 10n ** 19n;
/** Suggestions are rounded down to a whole micro-ether, so they read cleanly in the batch. */
export const DEPTH_SPEND_STEP = 10n ** 12n;
const Q96 = 1n << 96n;

/** v4-core TickMath's MIN_TICK and MAX_TICK. */
const MIN_TICK = -887_272;
const MAX_TICK = 887_272;

export const HOUSE_ABI = parseAbi([
  "function newest() view returns (bool set, uint32 tau, int24 tick, uint160 sqrtPriceX96)",
  "function freshSqrtP() view returns (uint160)",
  "function lockedPositions(address token) view returns (uint256)",
  "function getPoolAndPositionInfo(uint256 tokenId) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, uint256 info)",
  "function getPositionLiquidity(uint256 tokenId) view returns (uint128)",
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
]);

/** The ETH (currency0) a full-range position of liquidity L holds at sqrtP: L·2^96/sqrtP. */
export function fullRangeEth(liquidity: bigint, sqrtPriceX96: bigint): bigint {
  if (sqrtPriceX96 <= 0n) throw new Error("sqrtPriceX96 must be positive");
  return (liquidity * Q96) / sqrtPriceX96;
}

/**
 * The sqrtP a maxSpend bound values the locked depth at: the highest of the proven prices given (the oracle's newest
 * Ready reading, the price source's freshSqrtP, a reading just proven) and the live sqrtP. Null without any proven price:
 * a live price alone may never set it. Unread values are null.
 */
export function depthSqrtP(p: { readonly live: bigint | null; readonly proven: readonly (bigint | null)[] }): bigint | null {
  let best: bigint | null = null;
  for (const x of p.proven) if (x !== null && x > 0n && (best === null || x > best)) best = x;
  if (best === null) return null;
  return p.live !== null && p.live > best ? p.live : best;
}

/** min(bps of the depth, `cap` (DEPTH_SPEND_CAP unless given), the vault's ceiling), rounded down to a micro-ether. */
function capped(depthWei: bigint, bps: bigint, ceiling: bigint, cap: bigint = DEPTH_SPEND_CAP): bigint {
  let m = (depthWei * bps) / 10_000n;
  if (m > cap) m = cap;
  if (m > ceiling) m = ceiling;
  return m - (m % DEPTH_SPEND_STEP);
}

/** The bound: min(0.15% of the depth, DEPTH_SPEND_CAP, the vault's ceiling), rounded down to a micro-ether. */
export function maxSpendRule(depthWei: bigint, ceiling: bigint = DEPTH_SPEND_CAP): bigint {
  return capped(depthWei, DEPTH_SPEND_BPS, ceiling);
}

/** The switch-on's suggestion: min(0.12% of the depth, DEPTH_SPEND_CAP, the vault's ceiling), rounded down to a micro-ether. */
export function maxSpendSuggestion(depthWei: bigint, ceiling: bigint = DEPTH_SPEND_CAP): bigint {
  return capped(depthWei, DEPTH_SPEND_SUGGEST_BPS, ceiling);
}

/** The full-range ticks a Pons V2 graduation uses at `tickSpacing` (PonsV2LaunchFactory._fullRangeTicks). */
export function fullRangeTicks(tickSpacing: number): { lower: number; upper: number } {
  return { lower: Math.trunc(MIN_TICK / tickSpacing) * tickSpacing, upper: Math.trunc(MAX_TICK / tickSpacing) * tickSpacing };
}

const int24 = (v: bigint): number => {
  const x = Number(v & 0xffffffn);
  return x >= 0x800000 ? x - 0x1000000 : x;
};

/** PositionManager's PositionInfo: tickLower at bits 8-31, tickUpper at bits 32-55 (v4-periphery PositionInfoLibrary). */
export function positionTicks(info: bigint): { lower: number; upper: number } {
  return { lower: int24(info >> 8n), upper: int24(info >> 32n) };
}

export type LockedDepth = { tokenId: bigint; liquidity: bigint; sqrtPriceX96: bigint; depthWei: bigint; stack: "A" | "B"; locker: Address };

/** A contract read: viem's readContract bound to a client (HOUSE_ABI's functions). */
export type HouseRead = <T>(address: Address, functionName: string, args?: readonly unknown[]) => Promise<T>;

/**
 * The locked full-range ETH depth of `key`'s pool for `coin`: the stack's locker position, checked to be this very pool
 * at full range. `sqrtPriceX96` is the price to value it at (depthSqrtP's); without one, the pool's StateView price,
 * which only an off-chain suggestion may use.
 */
export async function lockedDepth(read: HouseRead, coin: Address, key: PoolKey, sqrtPriceX96?: bigint): Promise<LockedDepth> {
  const i = PONS.v2.stacks.findIndex((s) => s.hook.toLowerCase() === key.hooks.toLowerCase());
  if (i < 0) throw new Error(`the pool's hook ${key.hooks} is neither Pons V2 stack's`);
  const stack = PONS.v2.stacks[i]!;
  const locker = stack.locker as Address;
  const pm = UNISWAP.v4.positionManager as Address;
  const tokenId = await read<bigint>(locker, "lockedPositions", [coin]);
  if (tokenId === 0n) throw new Error(`the stack's locker ${locker} holds no position for ${coin}`);
  const [k, info] = await read<readonly [PoolKey, bigint]>(pm, "getPoolAndPositionInfo", [tokenId]);
  if (poolId(k) !== poolId(key)) throw new Error(`the locked position ${tokenId} is in another pool`);
  const ticks = positionTicks(info);
  const want = fullRangeTicks(key.tickSpacing);
  if (ticks.lower !== want.lower || ticks.upper !== want.upper) throw new Error(`the locked position ${tokenId} is not full range (${ticks.lower}..${ticks.upper})`);
  const liquidity = await read<bigint>(pm, "getPositionLiquidity", [tokenId]);
  const sp = sqrtPriceX96 ?? (await read<readonly [bigint, number, number, number]>(UNISWAP.v4.stateView as Address, "getSlot0", [poolId(key) as Hex]))[0];
  return { tokenId, liquidity, sqrtPriceX96: sp, depthWei: fullRangeEth(liquidity, sp), stack: i === 0 ? "A" : "B", locker };
}

// ───────────────────────────── the house pool on Montra (Elysium) ─────────────────────────────
//
// On Elysium $SAGITTA launches on Montra: one Uniswap v4 pool against native HYPE whose launch hook holds the whole
// supply as one locked seed position (docs/elysium-feasibility.md). That seed is the analogue of the Pons locker's
// full-range position above: its liquidity is fixed at the launch, so its HYPE depth at a price cannot be raised by
// anyone, and other positions only deepen the pool. On Elysium the rule's only cap is the vault's own ceiling (10 HYPE,
// read from the vault, which DEPTH_SPEND_CAP copies), so the box passes it as `cap` too.

/** What the burn reads of a Montra launch: the hook's views and the PoolManager's extsload. */
export const MONTRA_HOOK_ABI = parseAbi([
  "function poolKey(bytes32 poolId) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))",
  "function quoteOf(bytes32 poolId) view returns (address)",
  "function currentBuyFeeRate(bytes32 poolId) view returns (uint256)",
  "function poolConfig(bytes32 poolId) view returns ((uint24 totalFeePips, uint24 lpFeePips, uint24 protocolFeePips, bool exists, bool quoteIsCurrency0, bool liquiditySealed, bool seeded, bool feeLocked, uint40 earlyBuyFeeUntil, int24 graduationTick, int24 lpLineTick, uint8 stage, uint32 lpCrossedAt, uint16 lpHeldSeconds, uint24 totalFeeMinPips, uint24 totalFeeMaxPips, address liquidityPolicy, int24 seedTickLower, int24 seedTickUpper, uint24 earlyBuyFeeStartPips, uint32 earlyBuyFeeWindow, uint128 seedLiquidity, address recipient))",
  "function extsload(bytes32 slot) view returns (bytes32)",
]);

/** The fields of Montra's poolConfig the burn reads. */
export type MontraPoolConfig = {
  readonly exists: boolean;
  readonly quoteIsCurrency0: boolean;
  readonly totalFeePips: number;
  readonly earlyBuyFeeUntil: number;
  readonly seedTickLower: number;
  readonly seedTickUpper: number;
  readonly seedLiquidity: bigint;
};

/** A Montra launch's pool key: native HYPE as currency0, the token, the dynamic-fee flag, tick spacing 200, the hook. */
export function montraPoolKey(token: Address, hook: Address = MONTRA.hook): PoolKey {
  return { currency0: "0x0000000000000000000000000000000000000000", currency1: token, fee: MONTRA_LAUNCH.dynamicFee, tickSpacing: MONTRA_LAUNCH.tickSpacing, hooks: hook };
}

/** The buy fee in pips (1e6 = 100%) as V4Burner turns it into its skim: bps, rounded up. */
export function buyFeeBps(pips: bigint): bigint {
  return (pips + 99n) / 100n;
}

export type MontraDepth = {
  /**
   * The seed's liquidity counted: min(seedLiquidity, the pool's active liquidity) inside the seed's ticks; the seed's own
   * liquidity while the price sits at the seed's upper tick (`atTop`), which a buy crosses into at once; 0 elsewhere.
   */
  readonly liquidity: bigint;
  readonly sqrtPriceX96: bigint;
  readonly depthWei: bigint;
  /** The live tick sits inside the seed's ticks [seedTickLower, seedTickUpper). */
  readonly inRange: boolean;
  /**
   * The live tick is the seed's upper tick: where every Montra pool opens, with no active liquidity, until its first buy
   * (or where a sell has pushed the price back). The position counts as inactive there (its ticks are half-open), but a
   * buy crosses that tick first and meets the whole seed, so the seed is what a burn meets.
   */
  readonly atTop: boolean;
};

/**
 * The HYPE depth a Montra pool's locked seed carries at `sqrtPriceX96` (depthSqrtP's price: the higher of the live and
 * proven sqrtP), L·2^96/sqrtP with L the seed's liquidity: inside the seed's ticks never above the pool's live active
 * liquidity, at the seed's upper tick the seed itself (a new pool before its first buy has no active liquidity, yet its
 * first buy crosses into the seed at once: E7's live fork measured a burn there against exactly this depth), and 0
 * outside the seed. The price can only lower the reading, the active liquidity only caps it, and nothing raises it above
 * the seed's locked liquidity (rule zero); a pool the hook does not know throws.
 */
export async function montraDepth(read: HouseRead, poolManager: Address, key: PoolKey, sqrtPriceX96: bigint): Promise<MontraDepth> {
  if (sqrtPriceX96 <= 0n) throw new Error("sqrtPriceX96 must be positive");
  const id = poolId(key);
  const cfg = await read<MontraPoolConfig>(key.hooks, "poolConfig", [id]);
  if (!cfg.exists) throw new Error(`Montra's hook ${key.hooks} knows no pool ${id}`);
  const slots = v4Slots(id);
  const slot0 = decodeV4Slot0(BigInt(await read<Hex>(poolManager, "extsload", [slots.slot0])));
  const active = BigInt(await read<Hex>(poolManager, "extsload", [slots.liquidity])) & ((1n << 128n) - 1n);
  const inRange = slot0.tick >= cfg.seedTickLower && slot0.tick < cfg.seedTickUpper;
  const atTop = slot0.tick === cfg.seedTickUpper;
  const seed = BigInt(cfg.seedLiquidity);
  const liquidity = inRange ? (seed < active ? seed : active) : atTop ? seed : 0n;
  return { liquidity, sqrtPriceX96, depthWei: (liquidity * Q96) / sqrtPriceX96, inRange, atTop };
}

/** The bound with the vault's ceiling as its only cap (Elysium): min(0.15% of the depth, `ceiling`), in micro-units. */
export function montraSpendRule(depthWei: bigint, ceiling: bigint): bigint {
  return capped(depthWei, DEPTH_SPEND_BPS, ceiling, ceiling);
}

/** The suggestion with the vault's ceiling as its only cap (Elysium): min(0.12% of the depth, `ceiling`). */
export function montraSpendSuggestion(depthWei: bigint, ceiling: bigint): bigint {
  return capped(depthWei, DEPTH_SPEND_SUGGEST_BPS, ceiling, ceiling);
}

// ───────────────────────────── a quote route's depth (the thin-pool watch) ─────────────────────────────

/**
 * A Uniswap V3 pool's depth on its quote side, for the thin-pool watch and the pin batch's words (an alert, never a
 * market price): the quote reserve its active liquidity stands for at sqrtP (L·2^96/sqrtP when the quote is token0,
 * L·sqrtP/2^96 when it is token1), at most the pool's quote balance. The balance only lowers the reading, so a donation
 * to a thin pool cannot make it look deep (rule zero's reading of live values).
 */
export function v3QuoteDepth(o: { readonly sqrtPriceX96: bigint; readonly liquidity: bigint; readonly quoteIsToken0: boolean; readonly balance: bigint | null }): bigint {
  if (o.sqrtPriceX96 <= 0n) return 0n;
  const virtual = o.quoteIsToken0 ? (o.liquidity * Q96) / o.sqrtPriceX96 : (o.liquidity * o.sqrtPriceX96) / Q96;
  return o.balance !== null && o.balance < virtual ? o.balance : virtual;
}
