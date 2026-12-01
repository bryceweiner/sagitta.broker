// Market parameters the mock uses, and the leverage the ticket's estimates use. V, A, DUST and MIN_LIVE_SUPPLY are the
// launch values (core.md §12, the SDK's PLACEHOLDER_PARAMS, contracts/script/LaunchConfig.sol); the estimates read
// each market's own (MarketView.consts, lib/quote.ts), and fall back to these same values until the chain is read.
import { PLACEHOLDER_PARAMS } from "@sagitta/sdk";

/** Fixed leverage, both market kinds. */
export const L = 100n;
/** Virtual shares. */
export const V = PLACEHOLDER_PARAMS.virtualShares;
/** Virtual assets. */
export const A = PLACEHOLDER_PARAMS.virtualAssets;
/** The losing pot always keeps at least this much. */
export const DUST = PLACEHOLDER_PARAMS.dust;
/** A side with less real supply than this takes no moves and no funding share. */
export const MIN_LIVE = PLACEHOLDER_PARAMS.minLiveSupply;
