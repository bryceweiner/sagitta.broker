// lib/house.ts: the burn's sizing rule and the Pons locker's position, on fakes.
import { describe, expect, test } from "bun:test";
import { PONS, UNISWAP, type PoolKey } from "@sagitta/config";
import { getAddress, zeroAddress, type Address } from "viem";
import { depthSqrtP, eth, fullRangeEth, fullRangeTicks, lockedDepth, maxSpendRule, maxSpendSuggestion, positionTicks, type Read } from "./house";

const Q96 = 1n << 96n;
const COIN = getAddress("0x98dcc6f9b8298ae1a225b8df1519e7565d45672d");
const KEY: PoolKey = { currency0: zeroAddress, currency1: COIN, fee: 0, tickSpacing: 200, hooks: getAddress(PONS.v2.stacks[0].hook) };

describe("the sizing rule", () => {
  test("full-range ETH is L·2^96/sqrtP; maxSpend is 0.15% of it, at most the cap (10 HYPE) and the ceiling, in micro-ether", () => {
    expect(fullRangeEth(10n ** 18n, Q96)).toBe(10n ** 18n);
    expect(fullRangeEth(10n ** 18n, 2n * Q96)).toBe(5n * 10n ** 17n);
    expect(() => fullRangeEth(1n, 0n)).toThrow();
    // GHOSTDEX on 2026-11-08: about 4.055 ETH locked full range
    expect(maxSpendRule(4_055_000_000_000_000_000n)).toBe(6_082_000_000_000_000n);
    expect(maxSpendRule(10n ** 21n)).toBe(15n * 10n ** 17n);
    expect(maxSpendRule(10n ** 22n)).toBe(10n ** 19n);
    expect(maxSpendRule(10n ** 21n, 5n * 10n ** 16n)).toBe(5n * 10n ** 16n);
    expect(maxSpendRule(1_000_000n)).toBe(0n);
    // at the bound a buy moves sqrtP by 1 - 1/(1 + 0.0015): 14.98 bp, inside the burner's 15 bp cap
    expect(1 - 1 / 1.0015).toBeLessThan(0.0015);
  });

  test("the switch-on suggests 80% of the bound: 0.12% of the depth, the same cap and ceiling, in micro-ether", () => {
    expect(maxSpendSuggestion(4_055_000_000_000_000_000n)).toBe(4_866_000_000_000_000n);
    expect(maxSpendSuggestion(4n * 10n ** 18n)).toBe(4_800_000_000_000_000n);
    expect(maxSpendSuggestion(4n * 10n ** 18n) * 10n).toBe(maxSpendRule(4n * 10n ** 18n) * 8n);
    expect(maxSpendSuggestion(10n ** 21n)).toBe(12n * 10n ** 17n);
    expect(maxSpendSuggestion(10n ** 22n)).toBe(10n ** 19n);
    expect(maxSpendSuggestion(10n ** 21n, 5n * 10n ** 16n)).toBe(5n * 10n ** 16n);
    expect(maxSpendSuggestion(1_000_000n)).toBe(0n);
    // never above the bound safe.ts enforces
    for (const d of [0n, 10n ** 15n, 3_845_414_000_000_000_000n, 83n * 10n ** 18n, 84n * 10n ** 18n, 10n ** 22n]) expect(maxSpendSuggestion(d)).toBeLessThanOrEqual(maxSpendRule(d));
    // a buy at the suggestion moves sqrtP by 1 - 1/(1 + 0.0012): 11.99 bp, 3 bp inside the burner's 15 bp cap
    expect(1 - 1 / 1.0012).toBeLessThan(0.0012);
    expect(0.0015 - (1 - 1 / 1.0012)).toBeGreaterThan(0.0003);
  });

  test("VF2-3: the depth is valued at the higher of the live and proven sqrtP, so a live value only ever lowers it", () => {
    const P = 1000n * Q96;
    // a buy push lowers the live sqrtP (the token dearer): the proven price still values the depth, so the bound cannot rise
    expect(depthSqrtP({ live: P - 10n ** 20n, proven: [P] })).toBe(P);
    // a cheaper live price (sqrtP above the proven one) lowers the depth
    expect(depthSqrtP({ live: P + 1n, proven: [P] })).toBe(P + 1n);
    // the higher of the proven readings (the oracle's newest, the price source's freshSqrtP)
    expect(depthSqrtP({ live: P, proven: [P + 5n, null, P + 3n] })).toBe(P + 5n);
    expect(depthSqrtP({ live: null, proven: [null, P] })).toBe(P);
    // no proven price: none at all, a live price never sets it alone
    expect(depthSqrtP({ live: P, proven: [null, null] })).toBeNull();
    expect(depthSqrtP({ live: P, proven: [] })).toBeNull();
    expect(depthSqrtP({ live: P, proven: [0n] })).toBeNull();
    // ETH depth is L·2^96/sqrtP: the higher sqrtP is the lower depth, so the bound is never above either valuation
    const L = 4n * 10n ** 18n * 1000n;
    const live = P - P / 100n;
    const at = depthSqrtP({ live, proven: [P] })!;
    expect(fullRangeEth(L, at)).toBeLessThanOrEqual(fullRangeEth(L, live));
    expect(maxSpendRule(fullRangeEth(L, at))).toBeLessThan(maxSpendRule(fullRangeEth(L, live)));
  });

  test("Pons V2's full-range ticks and PositionManager's packed ticks", () => {
    expect(fullRangeTicks(200)).toEqual({ lower: -887_200, upper: 887_200 });
    expect(fullRangeTicks(60)).toEqual({ lower: -887_220, upper: 887_220 });
    // TT's locked position (4150894) on 2026-11-08
    expect(positionTicks(88461462212301640180012887402672785593867346432299843920401815860698441736192n)).toEqual({ lower: -887_200, upper: 887_200 });
  });

  test("eth() prints up to six decimals", () => {
    expect(eth(6_082_000_000_000_000n)).toBe("0.006082 ETH");
    expect(eth(10n ** 17n)).toBe("0.1 ETH");
    expect(eth(2n * 10n ** 18n)).toBe("2 ETH");
  });
});

describe("lockedDepth", () => {
  const info = (lower: number, upper: number) => (BigInt.asUintN(24, BigInt(upper)) << 32n) | (BigInt.asUintN(24, BigInt(lower)) << 8n);
  const fake = (o: { tokenId?: bigint; key?: PoolKey; ticks?: [number, number] } = {}): Read =>
    (async (address: Address, fn: string) => {
      if (fn === "lockedPositions") {
        expect(getAddress(address)).toBe(getAddress(PONS.v2.stacks[0].locker));
        return o.tokenId ?? 4_224_844n;
      }
      if (fn === "getPoolAndPositionInfo") {
        expect(getAddress(address)).toBe(getAddress(UNISWAP.v4.positionManager));
        const [l, u] = o.ticks ?? [-887_200, 887_200];
        return [o.key ?? KEY, info(l, u)];
      }
      if (fn === "getPositionLiquidity") return 10n ** 18n;
      if (fn === "getSlot0") return [Q96, 0, 0, 0];
      throw new Error(fn);
    }) as Read;

  test("the stack's locker position, full range in this very pool, valued at the given price (else StateView's)", async () => {
    const d = await lockedDepth(fake(), COIN, KEY, 2n * Q96);
    expect(d).toMatchObject({ tokenId: 4_224_844n, liquidity: 10n ** 18n, depthWei: 5n * 10n ** 17n, stack: "A" });
    expect((await lockedDepth(fake(), COIN, KEY)).depthWei).toBe(10n ** 18n);
  });

  test("refused: no locked position, another pool, a narrow range, an unknown hook", async () => {
    await expect(lockedDepth(fake({ tokenId: 0n }), COIN, KEY)).rejects.toThrow(/holds no position/);
    await expect(lockedDepth(fake({ key: { ...KEY, tickSpacing: 60 } }), COIN, KEY)).rejects.toThrow(/another pool/);
    await expect(lockedDepth(fake({ ticks: [-1000, 1000] }), COIN, KEY)).rejects.toThrow(/not full range/);
    await expect(lockedDepth(fake(), COIN, { ...KEY, hooks: COIN })).rejects.toThrow(/neither Pons V2 stack/);
  });
});
