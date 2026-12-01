// Sagitta's mainnet deployment (chain 4663). The record is "pending" until the launch deploy; then
// scripts/mainnet-record.ts writes it from script/Deploy.s.sol's core.json and the deploy's first block, and every
// consumer (the app, the box, the docs) picks it up with no code change.
import raw from "./4663.json";
import { parseDeployment } from "./types";

export const MAINNET_CHAIN_ID = 4663;

/** The mainnet deployment, or null while the committed record says "pending". */
export const MAINNET_DEPLOYMENT = parseDeployment(raw, MAINNET_CHAIN_ID);

/** Where the indexer and the keeper's market scan start on mainnet: the record's first block, or null while pending. */
export const MAINNET_START_BLOCK: number | null = MAINNET_DEPLOYMENT?.startBlock ?? null;
