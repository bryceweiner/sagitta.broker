// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Robinhood Chain (4663) addresses the fork tests read. packages/config/src/rh.ts is the only source of
///         addresses: each constant names its rh.ts key after `rh:`, or `core.md` when rh.ts does not list it yet (the
///         launch feeds of core.md §7.4 arrive in rh.ts with the feed list), or `probe` for a contract the tests
///         identify on chain themselves. packages/config/src/rh-sol.test.ts checks every tagged constant.
library RhAddresses {
    address internal constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73; // rh: TOKENS.weth
    address internal constant V3_FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA; // rh: UNISWAP.v3.factory
    address internal constant PONS = 0x39dBED3a2bd333467115dE45665cC57F813C4571; // rh: PONS.token
    address internal constant PONS_WETH_POOL = 0x10CC6BD38112cAc182db90B6a71d8Bb5939526bA; // rh: PONS.tokenPool
    address internal constant ETH_USD_PROXY = 0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9; // core.md: ETH/USD
    /// @dev USDC/USD's proxyAddress (a launch feed: every chain-4663 feed lists): its 2026-07-30 phase switch is the
    ///      only one on chain 4663. The fork test checks its description() and phaseId().
    address internal constant USDC_USD_PROXY = 0x9e6f4605992a899eE2999999F3Ec80C41F452546; // probe: USDC / USD
    address internal constant STOCK_FACTORY = 0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046; // rh: ROBINHOOD.stockFactory
    address internal constant CHAINLINK_PROXY_OWNER = 0xeE27D5Ae494300902D90454e8630A3F1C68c9C52; // rh: CHAINLINK.proxyOwner
    /// @dev The NVIDIA Robinhood stock token (Pons V2's FLY/NVDA quote): it answers uid(), and the StockFactory maps it
    ///      back to itself.
    address internal constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC; // rh: PONS_V2_POOLS.0.quote
    /// @dev wstETH/stETH's proxyAddress: an exchange-rate feed answering with 18 decimals.
    address internal constant WSTETH_STETH_PROXY = 0x8E3Eb706B170c8FD1DdcD402932D952887736f9A; // rh: LAUNCH_FEEDS.51.proxy
}
