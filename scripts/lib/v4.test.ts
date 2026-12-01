import { describe, expect, test } from "bun:test";
import { PONS, PONS_V2_POOLS } from "@sagitta/config";
import { decodeUint128, decodeV3Slot0, decodeV4Slot0, poolId, v4Slots } from "./v4";
import { loadFixtures } from "./fixtures";

/**
 * Read on mainnet, 2026-11-03. TT/ETH and VAUBAN/USDG are the hook's PoolRegistered topics (blocks 104,616,786 and
 * 104,275,310). FLY/NVDA's id reads registered in hook.launches(poolId), and StateView.getSlot0 shows it initialized.
 */
const POOL_IDS: Record<string, string> = {
  "FLY/NVDA": "0xe6925f7bdedf22c2714c749d0ff208ce9e4bc1540938fa2b9ab2379486322edd",
  "TT/ETH": "0xc39369cd5de175e036a6250964ce0ca071410ba50ebd9c77e5506962c718b948",
  "VAUBAN/USDG": "0x9233fd6c4d49ef180b7c2672025bdc430200c4a1ad9e52acacd78243271bcf7d",
};

describe("v4 pool keys", () => {
  test("every sample pool's key hashes to its registered poolId", () => {
    for (const pool of PONS_V2_POOLS) expect(poolId(pool.key)).toBe(POOL_IDS[pool.name] as `0x${string}`);
  });

  test("keys are sorted and use the live Pons V2 hook and tick spacing", () => {
    const live = PONS.v2.stacks[0];
    for (const { key, coin, quote } of PONS_V2_POOLS) {
      expect(BigInt(key.currency0) < BigInt(key.currency1)).toBe(true);
      expect([key.currency0, key.currency1].sort()).toEqual([coin, quote].sort());
      expect(key.hooks).toBe(live.hook);
      expect(key.tickSpacing).toBe(live.tickSpacing);
      expect(key.fee).toBe(0);
    }
  });

  test("FLY trades against NVDA, not ETH", () => {
    const fly = PONS_V2_POOLS.find((p) => p.name === "FLY/NVDA");
    expect(fly?.key.currency0).toBe("0x2fC7f9E2911f20b2C4660d2AEf808aa91bDdb3D3");
    expect(fly?.quote).toBe("0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC");
  });

  test("slot0 and liquidity keys", () => {
    const slots = v4Slots(POOL_IDS["FLY/NVDA"] as `0x${string}`);
    expect(slots.slot0).toBe("0xf6f64bdda5e7d1eab26de26be25c74d7a878ca4219d0cd9c9855d0d00664fae6");
    expect(slots.liquidity).toBe("0xf6f64bdda5e7d1eab26de26be25c74d7a878ca4219d0cd9c9855d0d00664fae9");
  });
});

describe("word decoders", () => {
  test("v4 slot0 (FLY/NVDA, read on mainnet)", () => {
    const s = decodeV4Slot0(0x000000000000000000fd66780000000000000000000d17a3eeaf76553e01394dn);
    expect(s).toEqual({ sqrtPriceX96: 15827674102475806203787597n, tick: -170376, protocolFee: 0, lpFee: 0 });
  });

  test("v4 slot0 fee fields", () => {
    const word = (3000n << 208n) | (25n << 184n) | (0x000001n << 160n) | 1n;
    expect(decodeV4Slot0(word)).toEqual({ sqrtPriceX96: 1n, tick: 1, protocolFee: 25, lpFee: 3000 });
  });

  test("v3 slot0 (PONS/WETH, read on mainnet)", () => {
    const s = decodeV3Slot0(0x0001664e204e203dde016c65000000000000006a1050d78e2ce7440fedbc9ccbn);
    expect(s).toEqual({
      sqrtPriceX96: 8403234718666197581482201750731n,
      tick: 93285,
      observationIndex: 15838,
      observationCardinality: 20000,
      observationCardinalityNext: 20000,
      feeProtocol: 102,
      unlocked: true,
    });
  });

  test("uint128 mask", () => {
    expect(decodeUint128((1n << 200n) | 5n)).toBe(5n);
  });

  for (const { file, fixture } of loadFixtures()) {
    test(`${file}: recorded keys and decoded words agree with the helpers`, () => {
      for (const pool of fixture.pools) {
        const slots = v4Slots(pool.poolId);
        expect(slots.slot0).toBe(pool.slot0Key);
        expect(slots.liquidity).toBe(pool.liquidityKey);
        const s = decodeV4Slot0(BigInt(pool.slot0.raw));
        expect(s.sqrtPriceX96.toString()).toBe(pool.slot0.sqrtPriceX96);
        expect(s.tick).toBe(pool.slot0.tick);
        expect(decodeUint128(BigInt(pool.liquidity.raw)).toString()).toBe(pool.liquidity.value);
      }
    });
  }
});
