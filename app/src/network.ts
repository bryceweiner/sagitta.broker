// The network this build trades on. This file is the production one: Elysium mainnet, and nothing else.
//
// `bun run build:staging` (`vite build --mode staging`) swaps in ./network.staging.ts at build time, through the
// stagingNetwork plugin in vite.config.ts. Nothing imports network.staging.ts by name, so a production bundle never
// holds it. Read the network through config.ts (CHAIN, BUILD, DEPLOYMENT), never from either file directly.
import type { ElysiumDeployment } from "@sagitta/config/deployments";
import { ELYSIUM_DEPLOYMENT } from "@sagitta/config/deployments/99901";
import { ELYSIUM, ELYSIUM_BROWSER_RPCS } from "@sagitta/config/elysium";

/** What the app reads about a chain. */
export type ChainInfo = {
  readonly id: number;
  readonly name: string;
  /** The chain's native coin: every pot, fee and payout is in it. */
  readonly nativeCurrency: { readonly name: string; readonly symbol: string; readonly decimals: number };
  readonly publicRpc: string;
  readonly explorer: string;
};

export type Network = {
  /** "staging" only in the staging build (staging.sagitta.broker, behind Cloudflare Access). */
  readonly build: "production" | "staging";
  readonly chain: ChainInfo;
  /**
   * The public JSON-RPC endpoints a visitor's browser reads the chain from, in order. Each visitor calls them directly,
   * on its own IP's allowance; nothing of ours goes with the calls.
   */
  readonly rpcs: readonly string[];
  /** The core contracts on that chain, or null until its deployment record says deployed. */
  readonly deployment: ElysiumDeployment | null;
};

/**
 * Mainnet: Elysium (chain 99901), its browser endpoints (packages/config ELYSIUM_BROWSER_RPCS: Kinetiq's public one,
 * then the second endpoint the owner supplies, once set there), and the mainnet deployment record
 * (packages/config/src/deployments/99901.json): null while it says "pending", the core contracts once the launch deploy
 * writes it. The build needs no other change at launch.
 */
export const NETWORK: Network = { build: "production", chain: ELYSIUM, rpcs: ELYSIUM_BROWSER_RPCS, deployment: ELYSIUM_DEPLOYMENT };
