// The house token's burn sizing (core.md §7.2): packages/sdk/src/house.ts, re-exported here under the names the scripts
// have always used (the box's burn lane shares the implementation), plus the printed-words helper `eth`.

export {
  DEPTH_SPEND_BPS as MAX_SPEND_BPS,
  DEPTH_SPEND_CAP as MAX_SPEND_CAP,
  DEPTH_SPEND_STEP as MAX_SPEND_STEP,
  DEPTH_SPEND_SUGGEST_BPS as MAX_SPEND_SUGGEST_BPS,
  depthSqrtP,
  fullRangeEth,
  fullRangeTicks,
  HOUSE_ABI,
  lockedDepth,
  maxSpendRule,
  maxSpendSuggestion,
  positionTicks,
  type HouseRead as Read,
  type LockedDepth,
} from "@sagitta/sdk";

/** Wei as ETH with up to 6 decimals, for the printed words. */
export function eth(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} ETH`;
}
