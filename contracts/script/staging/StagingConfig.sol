// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Elysium testnet's (chain 99801) configuration for script/staging/StagingDeploy.s.sol.
/// @dev packages/config/src/elysium-testnet.ts is the only source of addresses: each address constant names its key
///      after `elysium-testnet:`, and packages/config/src/staging-sol.test.ts checks them. The testnet shares CreateX,
///      Multicall3 and the EIP-2935 history with mainnet at the same addresses (LaunchConfig's CREATEX serves both), has
///      its own WHYPE, and has no Safe 1.4.1, no Montra and no PoolManager (eth_getCode, 2026-11-27): staging deploys
///      no V4StateRoots and burns nothing, and its timelock's proposer is a staging account in the Safe's place
///      (docs/decisions.md, "Staging").
library StagingConfig {
    /// @notice Elysium's testnet.
    uint256 internal constant TESTNET_CHAIN_ID = 99_801;
    /// @notice The testnet's WHYPE, the Registry's and the Market's WETH there.
    address internal constant WETH = 0xCD57F65c2B0e5881CFC2E609F7CD53b746E1F234; // elysium-testnet: ELYSIUM_TESTNET_CONTRACTS.whype
    /// @notice The staging timelock's delay unless ELYSIUM_STAGING_TIMELOCK_DELAY names another: five minutes, so a
    ///         listing or a signer change runs through the timelock within a staging session. SagittaTimelock's 72 h
    ///         floor binds on Elysium mainnet only.
    uint256 internal constant DEFAULT_DELAY = 300;
}
