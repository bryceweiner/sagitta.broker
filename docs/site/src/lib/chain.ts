// Elysium's chain facts as the pages print them: the network's name, chain ID, native coin, public endpoint and
// explorer. Every value comes from packages/config, the one place Sagitta keeps chain constants
// (`@sagitta/config/elysium`); this module only shapes them for the pages. It holds mainnet only: the testnet's facts are
// read from `@sagitta/config/elysium-testnet` by the two staging-only components (src/components/ChainTable.astro and
// TestnetContracts.astro), so no shipped source imports the testnet module. Contract addresses never go here: the pages
// render those from packages/config directly (src/components/ChainContracts.astro).
import { ELYSIUM as CHAIN } from "@sagitta/config/elysium";

/** Elysium mainnet: Kinetiq's Arbitrum Orbit chain for Hyperliquid. */
export const ELYSIUM = {
  id: CHAIN.id,
  name: CHAIN.name,
  coin: CHAIN.nativeCurrency.symbol,
  publicRpc: CHAIN.publicRpc,
  explorer: CHAIN.explorer,
  /** Seconds per block, as Kinetiq states it. */
  blockTime: CHAIN.blockTime,
  /** The chain the rollup settles to: HyperEVM, chain 999. */
  parentChain: "HyperEVM",
  parentChainId: CHAIN.parentChainId,
  /** ArbGasInfo.getMinimumGasPrice(), in gwei: the base fee never falls below it. */
  minBaseFeeGwei: Number(CHAIN.minBaseFeeWei) / 1e9,
  /** EIP-170's runtime cap and EIP-3860's initcode cap, which Elysium enforces. */
  maxRuntimeBytes: CHAIN.maxRuntimeBytes,
} as const;

/** An address's page on the Elysium explorer. */
export const explorerAddress = (address: string) => `${ELYSIUM.explorer}/address/${address}`;

/** An explorer URL without its scheme, as link text: "elysium.kinetiq.xyz/explorer". */
export const bareUrl = (url: string) => url.replace(/^https:\/\//, "");
