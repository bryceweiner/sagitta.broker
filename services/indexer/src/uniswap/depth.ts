// The amount deltas between two sqrt prices, moved from Raydium's Q64 to Uniswap V3's Q96 and Uniswap's rounding
// (SqrtPriceMath.getAmount0Delta / getAmount1Delta; inputs round up), plus the "manipulation cost" the site shows:
// the ETH it takes to push a memecoin's ETH price by 1%, from the pool's in-range liquidity now (the plugin keeps it:
// the latest swap's, moved by every later Mint and Burn whose range holds the current tick).
//
// The estimate holds that `L` fixed for the whole move, so it is an estimate, not a bound:
// - exact when the push crosses no initialized tick (full-range liquidity only: Pons V1 locks its launch liquidity so);
// - too high when liquidity falls along the path (the push leaves positions' ranges), because the real push is cheaper;
// - too low when liquidity rises along the path (the push enters positions' ranges).
// So it can overstate the cost, the unsafe direction for a safety number: copy must never call it a floor ("at least").

export const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const PIPS = 1_000_000n;

const divUp = (a: bigint, b: bigint): bigint => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** Floor square root of a non-negative bigint (Newton's method). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError("isqrt of a negative number");
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** token0 between sqrt prices `a` and `b` (either order): L·Q96·(b − a) / (a·b). Uniswap's getAmount0Delta. */
export function amount0Delta(L: bigint, a: bigint, b: bigint, roundUp: boolean): bigint {
  if (a > b) [a, b] = [b, a];
  if (a <= 0n) throw new RangeError("sqrt price must be positive");
  const num1 = L << 96n;
  const num2 = b - a;
  return roundUp ? divUp(divUp(num1 * num2, b), a) : (num1 * num2) / b / a;
}

/** token1 between sqrt prices `a` and `b` (either order): L·(b − a) / Q96. Uniswap's getAmount1Delta. */
export function amount1Delta(L: bigint, a: bigint, b: bigint, roundUp: boolean): bigint {
  if (a > b) [a, b] = [b, a];
  return roundUp ? divUp(L * (b - a), Q96) : (L * (b - a)) / Q96;
}

/** An exact-output swap step's input with its fee: SwapMath.computeSwapStep's amountIn + feeAmount. */
export const withFee = (amountIn: bigint, feePips: number): bigint => amountIn + divUp(amountIn * BigInt(feePips), PIPS - BigInt(feePips));

/**
 * The sqrt price at which the coin's ETH price has moved by `bps` (signed: +100 is up 1%, −100 down 1%).
 * With WETH as token1 the coin's ETH price is (sqrtP/Q96)², so sqrtP scales by √(1 + bps/1e4); with WETH as token0 the
 * coin's ETH price is the inverse, so sqrtP scales by 1/√(1 + bps/1e4). Floors, like any price limit.
 */
export function targetSqrtPrice(sqrtPriceX96: bigint, wethIsToken0: boolean, bps: number): bigint {
  if (!Number.isInteger(bps) || bps <= -10_000) throw new RangeError(`bad bps ${bps}`);
  const num = 10_000n + BigInt(bps);
  const sq = sqrtPriceX96 * sqrtPriceX96;
  return wethIsToken0 ? isqrt((sq * 10_000n) / num) : isqrt((sq * num) / 10_000n);
}

export type PoolSide = {
  /** Whether WETH is the pool's token0 (its address sorts below the coin's). */
  readonly wethIsToken0: boolean;
  /** The pool fee in pips (Pons V1 pools: 10,000 = 1%). */
  readonly feePips: number;
};

export type PushCost = {
  readonly bps: number;
  /** ETH (wei), fee included, that lifts the coin's ETH price by `bps`. */
  readonly upWei: bigint;
  /** Coin (raw units), fee included, that drops the coin's ETH price by `bps`. */
  readonly downCoin: bigint;
  /** That coin's worth in ETH (wei) at the price before the push. */
  readonly downWei: bigint;
  /** The cheaper of the two pushes: the site's "manipulation cost". */
  readonly costWei: bigint;
};

/** The coin's worth in WETH (both raw) at sqrt price `sqrtPriceX96`. */
export function coinToWei(coin: bigint, sqrtPriceX96: bigint, wethIsToken0: boolean): bigint {
  const sq = sqrtPriceX96 * sqrtPriceX96;
  return wethIsToken0 ? (coin * Q192) / sq : (coin * sq) / Q192;
}

/**
 * The cost to push the price `bps` either way with in-range liquidity `L` held fixed: exact without tick crossings, too
 * high when liquidity falls along the path, too low when it rises (see the file note).
 */
export function pushCost(pool: PoolSide, sqrtPriceX96: bigint, L: bigint, bps = 100): PushCost {
  if (bps <= 0) throw new RangeError("bps is a size: pass it positive");
  const up = targetSqrtPrice(sqrtPriceX96, pool.wethIsToken0, bps);
  const down = targetSqrtPrice(sqrtPriceX96, pool.wethIsToken0, -bps);
  // Up: WETH in. Down: coin in. Which delta that is depends on which side WETH sits.
  const upIn = pool.wethIsToken0 ? amount0Delta(L, up, sqrtPriceX96, true) : amount1Delta(L, sqrtPriceX96, up, true);
  const downIn = pool.wethIsToken0 ? amount1Delta(L, sqrtPriceX96, down, true) : amount0Delta(L, down, sqrtPriceX96, true);
  const upWei = withFee(upIn, pool.feePips);
  const downCoin = withFee(downIn, pool.feePips);
  const downWei = coinToWei(downCoin, sqrtPriceX96, pool.wethIsToken0);
  return { bps, upWei, downCoin, downWei, costWei: upWei < downWei ? upWei : downWei };
}
