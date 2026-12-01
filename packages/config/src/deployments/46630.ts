// The testnet staging deployment (chain 46630), written by contracts/script/staging/StagingDeploy.s.sol. Only a
// testnet build imports this module: the package's main entry never does, so no mainnet build carries a testnet address.
import raw from "./46630.json";
import { parseDeployment } from "./types";

export const STAGING_CHAIN_ID = 46_630;

/** The staging deployment, or null until StagingDeploy has run (the committed record says "pending"). */
export const STAGING_DEPLOYMENT = parseDeployment(raw, STAGING_CHAIN_ID);

/**
 * The first block a staging listing can be in: the block of the timelock's "execute setup batch" (tx 0x4f6e6f93…, in
 * contracts/deployments/46630/gas.jsonl), whose addVersion made the factory a live version. No MarketCreated can come
 * before it, so the keeper's factory-log fallback scans from here when no indexer is running. A redeploy only moves
 * the true first block later, so an old value here is never too late: it only scans more.
 */
export const STAGING_FIRST_LISTING_BLOCK = 151_403_236;

/**
 * Where the indexer starts on staging: the block the staging Registry was deployed in (its constructor's FeedOwnerSet,
 * MinMintSet and RedeemParamsSet, tx 0x3f70974964c4da4f5cb93f209c71bd10a5d0be802ad41a16f9601f06d4fbc487), with that
 * Registry. StagingDeploy does not write it into the record, so it is kept here; after a redeploy (a new Registry in
 * the record) set both, or the box refuses to index (deployments.test.ts checks they agree).
 */
export const STAGING_START = { registry: "0x2743D593Aff80ca303455576eA1787Cc07A3e810", block: 151_400_299 } as const;

/** STAGING_START's block when `registry` is the Registry it was taken for, else null (a redeployed record). */
export function stagingStartBlock(registry: string): number | null {
  return registry.toLowerCase() === STAGING_START.registry.toLowerCase() ? STAGING_START.block : null;
}
