// Robinhood Chain testnet (chain 46630) and what staging finds there. Only testnet tooling (scripts/staging, the box's
// staging instance) and a staging build import this module, as `@sagitta/config/testnet`. The package's main entry
// never does, so a production build carries no testnet name, endpoint or address. `testnetMarkers()` lists what a
// production build must never contain; scripts/no-testnet.ts fails the app and docs builds on any of them.

import { STAGING_DEPLOYMENT } from "./deployments/46630";
import type { Deployment } from "./deployments/types";
import { ARBITRUM, INFRA, UNISWAP, type Address } from "./rh";

export const TESTNET = {
  id: 46630,
  name: "Robinhood Chain Testnet",
  publicRpc: "https://rpc.testnet.chain.robinhood.com",
  explorer: "https://explorer.testnet.chain.robinhood.com",
} as const;

/**
 * What testnet 46630 has (eth_getCode on 2026-11-04, 2026-11-06 and 2026-11-09). Uniswap v4, Permit2, Multicall3,
 * CreateX, Safe 1.4.1 (singleton, ProxyFactory, CompatibilityFallbackHandler, MultiSendCallOnly) and the EIP-2935
 * contract sit at their mainnet addresses; the v4 PoolManager's and StateView's runtime code is byte for byte mainnet's,
 * so staging's version 2 proves against the same PoolManager (StagingConfig pins its code hash). Uniswap V2 and V3, Universal Router 2.1.2, Pons, the StockFactory, USDG and Chainlink have
 * nothing at the mainnet addresses, and Chainlink's directory has no testnet list, so staging deploys V3 and stand-in
 * feeds itself. The testnet v4 PositionManager's WETH9() is the mainnet WETH address, which has no code there: its
 * wrap/unwrap actions fail on testnet, while native-ETH pools work.
 */
export const TESTNET_CONTRACTS = {
  weth: "0x7943e237c7F95DA44E0301572D358911207852Fa",
  permit2: UNISWAP.permit2,
  multicall3: INFRA.multicall3,
  createX: INFRA.createX,
  safe: INFRA.safe,
  blockHashHistory: ARBITRUM.blockHashHistory,
  uniswapV4: {
    poolManager: UNISWAP.v4.poolManager,
    positionManager: UNISWAP.v4.positionManager,
    stateView: UNISWAP.v4.stateView,
    quoter: UNISWAP.v4.quoter,
    universalRouter: UNISWAP.v4.universalRouter,
    positionDescriptor: UNISWAP.v4.positionDescriptor,
    reservesLens: UNISWAP.v4.reservesLens,
  },
} as const;

/** The domain every testnet endpoint sits under (rpc., explorer., faucet.). */
export const TESTNET_HOST = "testnet.chain.robinhood.com";

/**
 * Every string that marks a build as testnet: the chain id (decimal and hex), the testnet hostnames, testnet WETH, and
 * every contract the staging deployment record names (the core, version 2, the Safe, Uniswap V3, the stand-in feeds, the
 * coins, pools and v4 test coins, the stock stand-ins). Left out on purpose: addresses testnet shares with mainnet (the v4 stack, Safe 1.4.1,
 * CreateX, the Chainlink feeds the stand-ins mirror) and the accounts (deployer, guardian), which a mainnet page may
 * show. Addresses are lowercase; `findTestnetMarkers` compares without case.
 */
export function testnetMarkers(d: Deployment | null = STAGING_DEPLOYMENT): string[] {
  const out = new Set<string>([String(TESTNET.id), `0x${TESTNET.id.toString(16)}`, TESTNET_HOST, TESTNET_CONTRACTS.weth.toLowerCase()]);
  if (d) {
    const contracts: Address[] = [
      d.weth,
      ...Object.values(d.core),
      d.governance.safe,
      d.uniswapV3.factory,
      d.uniswapV3.nonfungiblePositionManager,
      d.uniswapV3.swapRouter02,
      d.uniswapV3.quoterV2,
      d.uniswapV3.positionDescriptor,
      ...(d.uniswapV3.nftDescriptor ? [d.uniswapV3.nftDescriptor] : []),
      d.requesterGate,
      ...d.coins.flatMap((c) => [c.address, c.pool]),
      ...d.feeds.flatMap((f) => [f.proxy, f.aggregator]),
      d.stocks.factory,
      ...d.stocks.tokens.map((t) => t.address),
      // version 2's own contracts (the PoolManager is mainnet's too, so it is left out)
      ...(d.v4 ? [d.v4.stateRoots, d.v4.oracleImpl, d.v4.factory, d.v4.sideImpl] : []),
      ...(d.v4Coins ?? []).flatMap((c) => [c.address, c.oracle, c.poolTool]),
    ];
    for (const a of contracts) out.add(a.toLowerCase());
  }
  return [...out];
}

/**
 * The testnet markers `text` contains. A number or hex marker counts only on its own (not inside a longer run of
 * letters and digits, such as an asset hash); an address also counts without its 0x (as calldata carries it).
 */
export function findTestnetMarkers(text: string, markers: readonly string[] = testnetMarkers()): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (const m of markers) {
    if (/^0x[0-9a-f]{40}$/.test(m)) {
      if (lower.includes(m.slice(2))) found.push(m);
    } else if (/^(?:0x)?[0-9a-f]+$/.test(m)) {
      const re = new RegExp(`(?<![0-9a-z])${m}(?![0-9a-z])`);
      if (re.test(lower)) found.push(m);
    } else if (lower.includes(m.toLowerCase())) {
      found.push(m);
    }
  }
  return found;
}
