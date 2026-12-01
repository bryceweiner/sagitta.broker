// Sagitta's Elysium testnet deployment (chain 99801), staging's. Only a testnet build and testnet tooling import this
// module: the package's main entry never does, so no mainnet build carries a testnet address. The bare "pending" stub
// until the staging deploy's core.json is written into it (scripts/elysium-record.ts).
import raw from "./99801.json";
import { parseElysiumDeployment } from "./types";

export const ELYSIUM_TESTNET_CHAIN_ID = 99_801;

/** The record as written (pending or deployed), or null while the committed file is the bare pending stub. */
export const ELYSIUM_TESTNET_RECORD = parseElysiumDeployment(raw, ELYSIUM_TESTNET_CHAIN_ID);

/** The Elysium testnet deployment once its bootstrap is recorded ("deployed"), else null. */
export const ELYSIUM_TESTNET_DEPLOYMENT = ELYSIUM_TESTNET_RECORD?.status === "deployed" ? ELYSIUM_TESTNET_RECORD : null;

/** Where the indexer and the box's market scans start on the testnet: the deployment's first block, or null before it. */
export const ELYSIUM_TESTNET_START_BLOCK: number | null = ELYSIUM_TESTNET_DEPLOYMENT?.startBlock ?? null;
