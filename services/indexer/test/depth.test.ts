import { describe, expect, test } from "bun:test";
import { amount0Delta, amount1Delta, coinToWei, isqrt, pushCost, Q96, targetSqrtPrice, withFee } from "../src/uniswap/depth";
import { ethPerCoin } from "../src/uniswap/price";
import { loadV3Fixture } from "./fixtures";

const fx = loadV3Fixture();

describe("isqrt", () => {
  test("floors exactly", () => {
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 10n ** 40n, 2n ** 255n - 1n, (2n ** 160n) ** 2n]) {
      const r = isqrt(n);
      expect(r * r <= n).toBe(true);
      expect((r + 1n) * (r + 1n) > n).toBe(true);
    }
  });
});

describe("amount deltas (Uniswap SqrtPriceMath)", () => {
  test("round up is floor + at most 1 and order-free", () => {
    const L = 87552399068172886399479n;
    const a = 8194426740551681695066578139908n;
    const b = 8235296952893146442075882263361n;
    for (const f of [amount0Delta, amount1Delta]) {
      const down = f(L, a, b, false);
      const up = f(L, a, b, true);
      expect(up - down >= 0n && up - down <= 1n).toBe(true);
      expect(f(L, b, a, true)).toBe(up);
    }
    // getAmount1Delta is L·Δ√P/Q96: exact when it divides.
    expect(amount1Delta(Q96, 5n, 9n, true)).toBe(4n);
  });

  test("fee is grossed up the way SwapMath does it", () => {
    // 1% pool: fee = ceil(x · 10,000 / 990,000)
    expect(withFee(990_000n, 10_000)).toBe(1_000_000n);
    expect(withFee(1n, 10_000)).toBe(2n);
    expect(withFee(0n, 10_000)).toBe(0n);
  });
});

describe("target sqrt price", () => {
  test("moves the coin's ETH price by the asked bps, both token orders", () => {
    const s = BigInt(fx.state.sqrtPriceX96);
    for (const wethIsToken0 of [true, false]) {
      const p0 = ethPerCoin(s, wethIsToken0, 18);
      for (const bps of [100, -100, 50, -250]) {
        const p1 = ethPerCoin(targetSqrtPrice(s, wethIsToken0, bps), wethIsToken0, 18);
        expect(p1 / p0).toBeCloseTo(1 + bps / 10_000, 12);
      }
    }
  });

  test("equals the price limits recorded for QuoterV2", () => {
    const s = BigInt(fx.state.sqrtPriceX96);
    const wethIsToken0 = fx.pool.token0.toLowerCase() === fx.pool.coin.toLowerCase() ? false : true;
    for (const q of fx.state.quotes) {
      expect(targetSqrtPrice(s, wethIsToken0, q.direction === "up" ? q.bps : -q.bps).toString()).toBe(q.sqrtPriceLimitX96);
    }
  });
});

describe("manipulation cost on the recorded PONS/WETH pool", () => {
  const wethIsToken0 = fx.pool.token0.toLowerCase() !== fx.pool.coin.toLowerCase();
  const cost = pushCost({ wethIsToken0, feePips: fx.pool.fee }, BigInt(fx.state.sqrtPriceX96), BigInt(fx.state.liquidity), 100);

  test("PONS sits above WETH, so WETH is token0", () => {
    expect(wethIsToken0).toBe(true);
  });

  test("matches QuoterV2's exact-output cost for each push, up to its liquidity changes", () => {
    // QuoterV2 (eth_call at the recorded block, price limit = our target) walks initialized ticks; the estimate holds
    // the in-range L fixed. The down push crossed no initialized tick and matches to the wei. The up push (the price
    // falls through tick 92,800) left a position's range, so liquidity fell along the path and the real push is a
    // little cheaper: here the estimate overstates, by 0.03%. Had liquidity risen along the path, it would understate.
    const up = fx.state.quotes.find((q) => q.direction === "up")!;
    const down = fx.state.quotes.find((q) => q.direction === "down")!;
    expect(cost.downCoin).toBe(BigInt(down.amountIn));
    const rel = Number(cost.upWei - BigInt(up.amountIn)) / Number(BigInt(up.amountIn));
    expect(rel).toBeGreaterThan(0); // overstated: the unsafe direction, so the figure is never shown as a floor
    expect(rel).toBeLessThan(0.001);
  });

  test("the headline is the cheaper push, and down is valued at the pre-push price", () => {
    expect(cost.costWei).toBe(cost.upWei < cost.downWei ? cost.upWei : cost.downWei);
    expect(cost.downWei).toBe(coinToWei(cost.downCoin, BigInt(fx.state.sqrtPriceX96), true));
    // Symmetric to first order: a 1% push costs about the same either way.
    expect(Number(cost.upWei) / Number(cost.downWei)).toBeGreaterThan(0.95);
    expect(Number(cost.upWei) / Number(cost.downWei)).toBeLessThan(1.05);
  });

  test("first-order check: cost ≈ L·√P·(√1.01 − 1)/(1 − fee) in wei", () => {
    const L = Number(BigInt(fx.state.liquidity));
    const sqrtWethPerCoin = Q96Number / Number(BigInt(fx.state.sqrtPriceX96)); // √(WETH raw per coin raw)
    const approx = (L * sqrtWethPerCoin * (Math.sqrt(1.01) - 1)) / 0.99;
    expect(Number(cost.upWei) / approx).toBeCloseTo(1, 6);
  });
});

const Q96Number = 2 ** 96;

describe("price", () => {
  test("recorded swaps price PONS in ETH", () => {
    const s = BigInt(fx.state.sqrtPriceX96);
    const p = ethPerCoin(s, true, 18);
    // ~1e-4 ETH per PONS on 2026-11-04 (tick 92881 → 1.0001^-92881)
    expect(p).toBeCloseTo(1.0001 ** -fx.state.tick, 7);
  });

  test("decimals shift the price", () => {
    const s = isqrt(Q96 * Q96 * 4n); // token1 per token0 = 4
    expect(ethPerCoin(s, false, 18)).toBeCloseTo(4, 12); // WETH is token1: 4 WETH per coin
    expect(ethPerCoin(s, true, 18)).toBeCloseTo(0.25, 12);
    expect(ethPerCoin(s, false, 6)).toBeCloseTo(4e-12, 24); // 6-decimal coin: 4 WETH-wei per coin-unit
  });
});
