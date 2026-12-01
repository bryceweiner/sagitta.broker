// Prices from a V3 pool's sqrtPriceX96, as the coin's price in ETH per whole coin.

const TWO_96 = 2 ** 96;

/**
 * ETH per whole coin at `sqrtPriceX96`. sqrtPriceX96² / 2^192 is token1 per token0 in raw units; WETH has 18 decimals.
 * A float: charts and candles. Exact amounts stay bigints elsewhere.
 */
export function ethPerCoin(sqrtPriceX96: bigint, wethIsToken0: boolean, coinDecimals: number): number {
  const r = Number(sqrtPriceX96) / TWO_96;
  const token1PerToken0 = r * r;
  const raw = wethIsToken0 ? 1 / token1PerToken0 : token1PerToken0;
  return raw * 10 ** (coinDecimals - 18);
}
