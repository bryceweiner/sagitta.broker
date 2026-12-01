// Elysium testnet (chain 99801). Only testnet tooling and a staging build import this module, as
// `@sagitta/config/elysium-testnet`; the mainnet module never does.

import { ELYSIUM_TESTNET_DEPLOYMENT } from "./deployments/99801";
import type { ElysiumDeployment } from "./deployments/types";
import { ELYSIUM_INFRA, ELYSIUM_NITRO, type ElysiumUpstream } from "./elysium";
import type { Address } from "./rh";

export const ELYSIUM_TESTNET = {
  id: 99_801,
  name: "Elysium Testnet",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  publicRpc: "https://testnet-rpc.elysium.kinetiq.xyz",
  explorer: "https://elysium.kinetiq.xyz/testnet-explorer",
  /** HyperEVM's testnet. */
  parentChainId: 998,
  minBaseFeeWei: 100_000_000n,
} as const;

/**
 * Staging's two upstreams, as on mainnet: its provider endpoint (ELYSIUM_TESTNET_RPC_URL), then Kinetiq's public one
 * (ELYSIUM_TESTNET_PUBLIC_RPC_URL in its place for a local node).
 */
export const ELYSIUM_TESTNET_RPC: readonly ElysiumUpstream[] = [
  { name: "provider", env: "ELYSIUM_TESTNET_RPC_URL" },
  { name: "kinetiq", url: ELYSIUM_TESTNET.publicRpc, override: "ELYSIUM_TESTNET_PUBLIC_RPC_URL" },
];

/**
 * What testnet 99801 has (eth_getCode on 2026-11-27): Multicall3, CreateX and the EIP-2935 contract at their mainnet
 * addresses, and its own WHYPE. Safe 1.4.1, Montra and the PoolManager Montra uses have nothing there, so staging runs
 * the Safe flow and the burn on a mainnet fork.
 */
export const ELYSIUM_TESTNET_CONTRACTS = {
  whype: "0xCD57F65c2B0e5881CFC2E609F7CD53b746E1F234",
  multicall3: ELYSIUM_INFRA.multicall3,
  createX: ELYSIUM_INFRA.createX,
  blockHashHistory: ELYSIUM_NITRO.blockHashHistory,
} as const satisfies Record<string, Address>;

/** The testnet's own endpoints: its RPC host and its explorer's path (mainnet's explorer sits beside it on one host). */
export const ELYSIUM_TESTNET_HOSTS = [ELYSIUM_TESTNET.publicRpc.replace(/^https?:\/\//, "").replace(/\/.*$/, ""), "elysium.kinetiq.xyz/testnet-explorer"] as const;

/**
 * Every string that marks a build as Elysium testnet: the chain id (decimal and hex), the testnet's endpoints, its WHYPE,
 * and every contract the staging record names (the core with its SignerSet, the Market's four facets, V4StateRoots, the
 * V4MarketFactory and the HYPE/USD display feed, the Safe, the launch feeds and the burn's contracts when it has them). Left out on purpose:
 * the contracts testnet shares with mainnet (Multicall3, CreateX, the EIP-2935 history) and the accounts (deployer,
 * guardian, sentinel, signers), which a mainnet page may show. Addresses are lowercase; the app's build check
 * (app/scripts/check-build.ts) reads them with @sagitta/config/testnet's findTestnetMarkers, which compares without case.
 */
export function elysiumTestnetMarkers(d: ElysiumDeployment | null = ELYSIUM_TESTNET_DEPLOYMENT): string[] {
  const out = new Set<string>([String(ELYSIUM_TESTNET.id), `0x${ELYSIUM_TESTNET.id.toString(16)}`, ...ELYSIUM_TESTNET_HOSTS, ELYSIUM_TESTNET_CONTRACTS.whype.toLowerCase()]);
  if (d) {
    const { marketFacets, v4StateRoots, v4Factory, ...core } = d.core;
    const contracts: Address[] = [
      d.weth,
      ...Object.values(core),
      ...marketFacets,
      ...(v4StateRoots ? [v4StateRoots] : []),
      ...(v4Factory ? [v4Factory] : []),
      d.governance.safe,
      ...d.feeds.map((f) => f.feed),
      ...(d.burn ? [d.burn.token, d.burn.oracle, d.burn.priceSource, d.burn.burner] : []),
    ];
    for (const a of contracts) out.add(a.toLowerCase());
  }
  return [...out];
}
