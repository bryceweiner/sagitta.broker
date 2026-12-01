// Uniswap v4 PoolManager storage keys and word decoders (packages/sdk/src/v4.ts, re-exported here), plus the V3 pool
// words the fixtures carry.

export { decodeV4Slot0, poolId, poolStateSlot, slotPlus, v4Slots, type V4Slot0 } from "@sagitta/sdk";

const MASK_160 = (1n << 160n) - 1n;
const MASK_128 = (1n << 128n) - 1n;
const MASK_24 = (1n << 24n) - 1n;
const MASK_16 = (1n << 16n) - 1n;
const MASK_8 = (1n << 8n) - 1n;

function int24(raw: bigint): number {
  const v = Number(raw & MASK_24);
  return v >= 0x800000 ? v - 0x1000000 : v;
}

/** Uniswap V3 pool storage: slot0 at 0, liquidity at 4 (immutables take no slots). */
export const V3_SLOTS = { slot0: 0n, liquidity: 4n } as const;

export type V3Slot0 = {
  sqrtPriceX96: bigint;
  tick: number;
  observationIndex: number;
  observationCardinality: number;
  observationCardinalityNext: number;
  feeProtocol: number;
  unlocked: boolean;
};

/** V3 Slot0: sqrtPriceX96 0-159, tick 160-183, observationIndex 184-199, cardinality 200-215, next 216-231, feeProtocol 232-239, unlocked 240. */
export function decodeV3Slot0(word: bigint): V3Slot0 {
  return {
    sqrtPriceX96: word & MASK_160,
    tick: int24(word >> 160n),
    observationIndex: Number((word >> 184n) & MASK_16),
    observationCardinality: Number((word >> 200n) & MASK_16),
    observationCardinalityNext: Number((word >> 216n) & MASK_16),
    feeProtocol: Number((word >> 232n) & MASK_8),
    unlocked: ((word >> 240n) & MASK_8) !== 0n,
  };
}

export function decodeUint128(word: bigint): bigint {
  return word & MASK_128;
}
