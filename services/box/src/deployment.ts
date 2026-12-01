// The deployment the box runs against, from its chain's record through one typed adapter (docs/decisions.md, "The box
// on Elysium", shared decision 4). On Elysium's networks (99901, 99801) the record is packages/config's
// ElysiumDeployment (shared decision 2); the Robinhood Chain record (Deployment) stays for the Robinhood Chain tests,
// which keep the dormant code tested. Every consumer reads the common fields (the core, the governance Safe and
// guardian, WHYPE or WETH, the first block); the fields one chain alone has sit behind `record`, or in `v4` and `relay`:
//
// - `v4`: V4StateRoots and the PoolManager it proves against (the burn's proven pool prices on both chains), and the
//   V4MarketFactory: on Elysium the record's `core.v4Factory` (version 2, Montra coins' V4 markets: the prover, its
//   alarm and the make-whole check run on it), on Robinhood Chain with its side-token implementation too.
// - `relay`: Elysium's SignerSet, the HYPE/USD display feed and every relayed feed the record lists.

import type { Deployment, ElysiumDeployment } from "@sagitta/config/deployments";
import { elysiumRelayedFeeds } from "@sagitta/config/deployments";
import { MONTRA } from "@sagitta/config/elysium";
import { elysiumSagittaDeployment, type SagittaDeployment } from "@sagitta/sdk";

type Address = `0x${string}`;

/** The two chain families the box knows: Elysium (its networks in production) and Robinhood Chain (the RH tests only). */
export type BoxChain = "elysium" | "robinhood";

export interface BoxDeployment {
  readonly chainId: number;
  readonly status: "deployed";
  /** The deployment's first block: where the indexer and the market scans start (Robinhood Chain's staging record keeps its own). */
  readonly startBlock?: number;
  /** WHYPE on Elysium, WETH on Robinhood Chain: the Registry's weth(). */
  readonly weth: Address;
  readonly core: {
    readonly timelock: Address;
    readonly burnVault: Address;
    readonly registry: Address;
    readonly marketImpl: Address;
    /** The Market router's four facets [exec, commit, settle, misc], when the record names them (Elysium's always does). */
    readonly marketFacets?: readonly Address[];
    readonly factory: Address;
    readonly sideImpl: Address;
  };
  readonly governance: { readonly safe: Address; readonly guardian: Address; readonly timelockDelay: number };
  /**
   * V4StateRoots and its PoolManager; the V4MarketFactory (Elysium's version 2 from the record's core.v4Factory, which
   * names no side-token implementation, so `v4MarketFactory` stays null there and the API lists no v4 block yet).
   */
  readonly v4?: { readonly stateRoots: Address; readonly poolManager: Address; readonly oracleImpl?: Address; readonly proofFee?: string; readonly factory?: Address; readonly sideImpl?: Address };
  /** Elysium: the SignerSet, the HYPE/USD display feed, and every relayed feed the record lists (HYPE/USD first). */
  readonly relay?: { readonly signerSet: Address; readonly hypeUsd: Address; readonly feeds: readonly Address[] };
  /** The record it came from, for what one chain alone has (Robinhood Chain's Chainlink feeds, coins and stock factory). */
  readonly record: { readonly chain: "robinhood"; readonly deployment: Deployment } | { readonly chain: "elysium"; readonly deployment: ElysiumDeployment };
}

/**
 * Elysium's record as the box's deployment, once its bootstrap is recorded (status "deployed"); null before. V4StateRoots
 * stands on Montra's PoolManager (packages/config elysium.ts MONTRA, which the record writer holds core.json to), with
 * the V4MarketFactory on it (`v4Factory`, null exactly when the roots are).
 */
export function elysiumBoxDeployment(e: ElysiumDeployment | null): BoxDeployment | null {
  if (!e || e.status !== "deployed") return null;
  const c = e.core;
  return {
    chainId: e.chainId,
    status: "deployed",
    startBlock: e.startBlock,
    weth: e.weth,
    core: { timelock: c.timelock, burnVault: c.burnVault, registry: c.registry, marketImpl: c.marketImpl, marketFacets: c.marketFacets, factory: c.factory, sideImpl: c.sideImpl },
    governance: { safe: e.governance.safe, guardian: e.governance.guardian, timelockDelay: e.timelockDelay },
    ...(c.v4StateRoots ? { v4: { stateRoots: c.v4StateRoots, poolManager: MONTRA.poolManager, ...(c.v4Factory ? { factory: c.v4Factory } : {}) } } : {}),
    relay: { signerSet: c.signerSet, hypeUsd: c.hypeUsd, feeds: elysiumRelayedFeeds(e) },
    record: { chain: "elysium", deployment: e },
  };
}

/** The Robinhood Chain record as the box's deployment (the RH tests' networks). */
export function robinhoodBoxDeployment(d: Deployment | null): BoxDeployment | null {
  if (!d) return null;
  return {
    chainId: d.chainId,
    status: "deployed",
    ...(d.startBlock === undefined ? {} : { startBlock: d.startBlock }),
    weth: d.weth,
    core: d.core,
    governance: d.governance,
    ...(d.v4 ? { v4: d.v4 } : {}),
    record: { chain: "robinhood", deployment: d },
  };
}

/** The Robinhood Chain record behind a deployment, or null on Elysium. */
export function robinhoodRecord(d: BoxDeployment | null | undefined): Deployment | null {
  return d?.record.chain === "robinhood" ? d.record.deployment : null;
}

/** Elysium's record behind a deployment, or null on Robinhood Chain. */
export function elysiumRecord(d: BoxDeployment | null | undefined): ElysiumDeployment | null {
  return d?.record.chain === "elysium" ? d.record.deployment : null;
}

/**
 * The V4MarketFactory with its side-token implementation (Robinhood Chain's records); null on Elysium, whose record
 * names no side-token implementation for it: the keeper takes Elysium's factory from `v4.factory` (app.ts).
 */
export function v4MarketFactory(d: BoxDeployment | null | undefined): { readonly factory: Address; readonly sideImpl: Address } | null {
  return d?.v4?.factory && d.v4.sideImpl ? { factory: d.v4.factory, sideImpl: d.v4.sideImpl } : null;
}

/**
 * The deployment as the SDK takes it (SagittaDeployment), with Multicall3, the governance Safe the sweep pays and, on
 * Elysium, the relay's addresses the payee guard refuses: a `v4` block only where a V4MarketFactory exists, so no v4
 * listing is built or verified on Elysium.
 */
export function sdkDeployment(d: BoxDeployment, multicall3: Address): SagittaDeployment & Pick<BoxDeployment, "governance"> {
  // Elysium's record through the SDK's own adapter, so the box and the app read it the same way
  if (d.record.chain === "elysium") return { ...elysiumSagittaDeployment(d.record.deployment, multicall3), governance: d.governance };
  const factory = v4MarketFactory(d);
  return { chainId: d.chainId, weth: d.weth, core: d.core, multicall3, governance: d.governance, ...(factory ? { v4: factory } : {}) };
}
