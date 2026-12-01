// Sagitta's Elysium mainnet deployment (chain 99901). The committed record is the bare "pending" stub until the launch
// deploy; then scripts/elysium-record.ts writes it from script/Deploy.s.sol's core.json (the core with its SignerSet, the
// Market's facets and the HYPE/USD feed, V4StateRoots without a factory, the launch feeds, the burn's launch values and
// the governance keys), and every consumer picks it up with no code change.
import raw from "./99901.json";
import { parseElysiumDeployment } from "./types";

export const ELYSIUM_CHAIN_ID = 99_901;

/** The record as written (pending or deployed), or null while the committed file is the bare pending stub. */
export const ELYSIUM_RECORD = parseElysiumDeployment(raw, ELYSIUM_CHAIN_ID);

/** The Elysium mainnet deployment once its bootstrap is recorded ("deployed"), else null. */
export const ELYSIUM_DEPLOYMENT = ELYSIUM_RECORD?.status === "deployed" ? ELYSIUM_RECORD : null;

/** Where the indexer and the box's market scans start on Elysium: the deployment's first block, or null before it. */
export const ELYSIUM_START_BLOCK: number | null = ELYSIUM_DEPLOYMENT?.startBlock ?? null;
