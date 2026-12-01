// Sagitta's own mainnet deployment on Elysium, as the published site shows it. The deploy's core.json becomes one record
// per chain, packages/config/src/deployments/<chainId>.json (packages/config/scripts/elysium-record.ts, typed
// ElysiumDeployment in packages/config): `{ chainId, status: "pending" }` until the deploy, then `status: "deployed"`
// with every address, in this shape (docs/decisions.md, "Elysium records"):
//
//   { chainId, status, startBlock, timelockDelay, weth,
//     core: { timelock, burnVault, registry, signerSet, marketImpl, marketFacets: [exec, commit, settle, misc], factory,
//             sideImpl, v4StateRoots, hypeUsd },
//     feeds: [{ symbol, source, feed, decimals, description, feedClass }],
//     burn: { token, poolId, oracle, priceSource, burner, skimBps, maxSpend } | null,
//     governance: { safe, guardian, sentinel, signers, threshold } }
//
// The Contracts page's Deployments section renders the mainnet record (src/components/Deployments.astro): every
// contract's name and role, with its address once the record has it and "—" before; the price signers and their
// threshold; and the launch feeds. A pending or absent record never throws: it renders the names with no addresses.
// The published site never reads a testnet record, or another chain's.
import { ELYSIUM } from "./chain";

/** Where the mainnet record lives, relative to the repository root. */
export const MAINNET_RECORD = `packages/config/src/deployments/${ELYSIUM.id}.json`;

/** A 20-byte address in hex. */
export type Address = `0x${string}`;

export interface DeploymentRow {
  name: string;
  address: Address;
  role: string;
}

/** A field's path in the record: its group, its key and, for a list, the entry. */
export type RecordPath = readonly [group: string, key: string, index?: number];

/** The rows of the Contracts page's Deployments table: a label, the record's field path and what the contract does. */
export const DEPLOYMENT_ROWS: readonly (readonly [name: string, path: RecordPath, role: string])[] = [
  ["Registry", ["core", "registry"], "Versions, pauses, the feed list, the bounded settings and every market (MarketRegistered)"],
  ["MarketFactory (version 1)", ["core", "factory"], "Lists a market on any feed the timelock has added"],
  ["Market", ["core", "marketImpl"], "The router every market is a clone of: it sends each call to the facet that holds it"],
  ["MarketExec", ["core", "marketFacets", 0], "The Market's facet for execute and poke"],
  ["MarketCommit", ["core", "marketFacets", 1], "The Market's facet for commits and tips"],
  ["MarketSettle", ["core", "marketFacets", 2], "The Market's facet for settlement and the views"],
  ["MarketMisc", ["core", "marketFacets", 3], "The Market's facet for the rest: conversions, claims, retirement and fee collection"],
  ["SideToken implementation", ["core", "sideImpl"], "The code every side token is a clone of"],
  ["SignerSet", ["core", "signerSet"], "The price signers and their threshold; deploys and owns every relayed feed"],
  ["HYPE / USD feed", ["core", "hypeUsd"], "The relayed feed of HYPE in US dollars, for the site's dollar figures; no market reads it"],
  ["BurnVault", ["core", "burnVault"], "Receives every market's burn share and buys and burns $SAGITTA with it"],
  ["V4StateRoots", ["core", "v4StateRoots"], "Checks block headers and stores each proven second's root, for the burn's grid readings"],
  ["SagittaTimelock", ["core", "timelock"], "Every tunable setting, behind a 72-hour delay"],
  ["$SAGITTA", ["burn", "token"], "The house token the burn vault buys and burns"],
  ["$SAGITTA pool oracle", ["burn", "oracle"], "Stores each proven grid reading of $SAGITTA's Montra pool"],
  ["V4BurnPrice", ["burn", "priceSource"], "The burn vault's price source: the price floor from four proven grid readings"],
  ["V4Burner", ["burn", "burner"], "Buys $SAGITTA for the burn vault in its Montra pool, within the move cap"],
  ["Treasury Safe", ["governance", "safe"], "Proposes and cancels on the timelock"],
  ["Guardian", ["governance", "guardian"], "Can pause new mints and tips, and remove a price signer"],
  ["Sentinel", ["governance", "sentinel"], "Can pause new mints and tips, and remove a price signer; Sagitta's watchdog fires it"],
];

/** The feed classes a launch feed may have: Chainlink's crypto feeds trade around the clock, stock tokens 24/5. */
export const FEED_CLASSES = ["Crypto", "Equity24x5"] as const;
export type FeedClass = (typeof FEED_CLASSES)[number];

/** One launch feed: a relayed feed the signer set deployed, which the bootstrap listed. */
export interface LaunchFeed {
  /** The Registry entry's stem: the side tokens' symbols less UP and DN. Stocks of different issuers share one. */
  symbol: string;
  /** The Solana account it relays, as its 32 bytes: a stock token's mint, or a Chainlink feed account. */
  source: `0x${string}`;
  /** The relayed feed. */
  feed: Address;
  decimals: number;
  description: string;
  feedClass: FeedClass;
}

/** Everything the Deployments section shows of a deployed record. */
export interface Deployment {
  rows: DeploymentRow[];
  /** The price signers' keys, and how many must sign a round. */
  signers: Address[];
  threshold: number;
  /** $SAGITTA's Montra pool, by its pool id, or null when the record has no burn. */
  poolId: `0x${string}` | null;
  feeds: LaunchFeed[];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ZERO = /^0x0{40}$/;

/** A path as the error messages print it: "core.marketFacets[2]". */
const pathText = ([group, key, index]: RecordPath) => `${group}.${key}${index === undefined ? "" : `[${index}]`}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The Deployments section for a raw record, or null while it is absent or pending: a pending record is never read past
 * its chain and status. Throws on anything else (a record for another chain, an unknown status, a missing or malformed
 * field of a deployed record), so a bad record fails the build. A deployed record on Elysium's mainnet must carry the
 * burn block, since the deploy requires the house token there; on another chain the burn may be null, and its rows
 * then read "—".
 */
export function deployment(raw: unknown, chainId: number = ELYSIUM.id): Deployment | null {
  if (raw === undefined) return null;
  const where = `deployments/${chainId}.json`;
  if (!isObject(raw)) throw new Error(`${where}: not an object`);
  if (raw.chainId !== chainId) throw new Error(`${where}: chainId is not ${chainId}`);
  if (raw.status === "pending") return null;
  if (raw.status !== "deployed") throw new Error(`${where}: status is neither "pending" nor "deployed"`);
  const fail = (path: string, why: string): never => {
    throw new Error(`${where}: ${path} ${why}`);
  };
  for (const group of ["core", "governance"]) if (!isObject(raw[group])) fail(group, "is not an object");
  const burn = raw.burn ?? null;
  if (burn === null && chainId === ELYSIUM.id) fail("burn", "is missing: the mainnet deploy always sets up the burn");
  if (burn !== null && !isObject(burn)) fail("burn", "is neither an object nor null");
  const facets = (raw.core as Record<string, unknown>).marketFacets;
  if (!Array.isArray(facets) || facets.length !== 4) fail("core.marketFacets", "is not a list of the four facets");

  const rows: DeploymentRow[] = [];
  for (const [name, path, role] of DEPLOYMENT_ROWS) {
    const [group, key, index] = path;
    const holder = group === "burn" ? burn : raw[group];
    if (holder === null) continue; // a burn-less record off mainnet: Deployments.astro shows "—"
    const value = (holder as Record<string, unknown>)[key];
    const at = index === undefined ? value : Array.isArray(value) ? value[index] : undefined;
    if (typeof at !== "string" || !ADDRESS.test(at) || ZERO.test(at)) fail(pathText(path), "is not a nonzero address");
    rows.push({ name, address: at as Address, role });
  }

  const gov = raw.governance as Record<string, unknown>;
  const signers = gov.signers;
  if (!Array.isArray(signers) || signers.length === 0) fail("governance.signers", "is not a list of the price signers");
  (signers as unknown[]).forEach((s, i) => {
    if (typeof s !== "string" || !ADDRESS.test(s) || ZERO.test(s)) fail(`governance.signers[${i}]`, "is not a nonzero address");
  });
  const threshold = gov.threshold;
  if (typeof threshold !== "number" || !Number.isInteger(threshold) || threshold < 1 || threshold > (signers as unknown[]).length) {
    fail("governance.threshold", "is not between 1 and the number of signers");
  }

  let poolId: `0x${string}` | null = null;
  if (burn !== null) {
    const id = (burn as Record<string, unknown>).poolId;
    if (typeof id !== "string" || !WORD.test(id)) fail("burn.poolId", "is not a 32-byte pool id");
    poolId = id as `0x${string}`;
  }

  if (!Array.isArray(raw.feeds)) fail("feeds", "is not a list");
  const sources = new Set<string>();
  const feeds = (raw.feeds as unknown[]).map((f, i): LaunchFeed => {
    const p = `feeds[${i}]`;
    if (!isObject(f)) return fail(p, "is not an object");
    const { symbol, source, feed, decimals, description, feedClass } = f;
    if (typeof symbol !== "string" || !/^[A-Za-z0-9]{1,12}$/.test(symbol)) fail(`${p}.symbol`, "is not 1 to 12 letters and digits");
    // a stem may repeat (stock tokens of different issuers share a ticker); a source may not
    if (typeof source !== "string" || !WORD.test(source)) fail(`${p}.source`, "is not a 32-byte source");
    if (sources.has((source as string).toLowerCase())) fail(`${p}.source`, "appears twice");
    sources.add((source as string).toLowerCase());
    if (typeof feed !== "string" || !ADDRESS.test(feed) || ZERO.test(feed)) fail(`${p}.feed`, "is not a nonzero address");
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) fail(`${p}.decimals`, "is not 0 to 18");
    if (typeof description !== "string" || description === "") fail(`${p}.description`, "is not a description");
    if (!FEED_CLASSES.includes(feedClass as FeedClass)) fail(`${p}.feedClass`, `is not one of ${FEED_CLASSES.join(", ")}`);
    return {
      symbol: symbol as string,
      source: source as `0x${string}`,
      feed: feed as Address,
      decimals: decimals as number,
      description: description as string,
      feedClass: feedClass as FeedClass,
    };
  });

  return { rows, signers: signers as Address[], threshold: threshold as number, poolId, feeds };
}

/** The Deployments table's rows of a deployed record, or null while it is absent or pending (see `deployment`). */
export function deploymentRows(raw: unknown, chainId: number = ELYSIUM.id): DeploymentRow[] | null {
  return deployment(raw, chainId)?.rows ?? null;
}

/** A row of the Deployments table as the page renders it: the address is null while the record is absent or pending. */
export interface DeploymentTableRow {
  name: string;
  address: Address | null;
  role: string;
}

/**
 * Every row of the Deployments table, in order, with each address from a deployed record, or null for each while it is
 * absent or pending (and for the burn's rows on a burn-less record off mainnet).
 */
export function deploymentTable(raw: unknown, chainId: number = ELYSIUM.id): DeploymentTableRow[] {
  const rows = deploymentRows(raw, chainId) ?? [];
  const byName = new Map(rows.map((r) => [r.name, r.address]));
  return DEPLOYMENT_ROWS.map(([name, , role]) => ({ name, address: byName.get(name) ?? null, role }));
}
