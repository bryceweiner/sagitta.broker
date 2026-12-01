// viem on the box's routing. The keeper, the indexer and the API use viem for ABI work; every request it makes goes
// through RpcClient (priorities, limits, fallbacks), never to an endpoint directly.

import { INFRA, MAINNET } from "@sagitta/config";
import { ELYSIUM, ELYSIUM_INFRA } from "@sagitta/config/elysium";
import { ELYSIUM_TESTNET } from "@sagitta/config/elysium-testnet";
import { TESTNET } from "@sagitta/config/testnet";
import { createPublicClient, custom, defineChain } from "viem";
import type { RpcClient } from "./client";
import type { Priority } from "./limiter";

export const robinhood = defineChain({
  id: MAINNET.id,
  name: MAINNET.name,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [MAINNET.publicRpc] } },
  blockExplorers: { default: { name: "Blockscout", url: MAINNET.explorer } },
  contracts: { multicall3: { address: INFRA.multicall3 } },
});

export const robinhoodTestnet = defineChain({
  id: TESTNET.id,
  name: TESTNET.name,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [TESTNET.publicRpc] } },
  blockExplorers: { default: { name: "Explorer", url: TESTNET.explorer } },
  testnet: true,
});

/** Elysium (chain 99901, native HYPE): the chain the relay posts to and its signer reads. */
export const elysium = defineChain({
  id: ELYSIUM.id,
  name: ELYSIUM.name,
  nativeCurrency: ELYSIUM.nativeCurrency,
  rpcUrls: { default: { http: [ELYSIUM.publicRpc] } },
  blockExplorers: { default: { name: "Explorer", url: ELYSIUM.explorer } },
  contracts: { multicall3: { address: ELYSIUM_INFRA.multicall3 } },
});

export const elysiumTestnet = defineChain({
  id: ELYSIUM_TESTNET.id,
  name: ELYSIUM_TESTNET.name,
  nativeCurrency: ELYSIUM_TESTNET.nativeCurrency,
  rpcUrls: { default: { http: [ELYSIUM_TESTNET.publicRpc] } },
  blockExplorers: { default: { name: "Explorer", url: ELYSIUM_TESTNET.explorer } },
  contracts: { multicall3: { address: ELYSIUM_INFRA.multicall3 } },
  testnet: true,
});

/** A viem transport that sends every request through `rpc` at one priority. Retries are RpcClient's, not viem's. */
export function boxTransport(rpc: RpcClient, priority: Priority) {
  return custom(
    {
      request: ({ method, params }: { method: string; params?: unknown }) =>
        rpc.call(method, Array.isArray(params) ? params : params === undefined ? [] : [params], { priority }),
    },
    { retryCount: 0, name: `sagitta box (${priority})` },
  );
}

/**
 * The viem chain of the box's own network: Elysium (99901, or the testnet's 99801) on every production box; Robinhood
 * Chain (4663, 46630) for its tests (config.ts `chain`).
 */
export function boxChain(c: { readonly chain: "elysium" | "robinhood"; readonly network: "mainnet" | "testnet" }) {
  if (c.chain === "elysium") return c.network === "mainnet" ? elysium : elysiumTestnet;
  return c.network === "mainnet" ? robinhood : robinhoodTestnet;
}

/** A viem public client on the box's routing; polls no faster than every 4 s (viem's default is far shorter). */
export function boxPublicClient(rpc: RpcClient, c: { readonly chain: "elysium" | "robinhood"; readonly network: "mainnet" | "testnet" }, priority: Priority) {
  return createPublicClient({
    chain: boxChain(c),
    transport: boxTransport(rpc, priority),
    pollingInterval: 4_000,
  });
}
