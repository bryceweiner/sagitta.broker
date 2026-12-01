// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Deploy} from "../Deploy.s.sol";
import {StagingConfig} from "./StagingConfig.sol";

/// @title StagingDeploy
/// @notice Staging on Elysium's testnet (chain 99801, docs/runbooks/testnet-staging.md): mainnet's deploy
///         (script/Deploy.s.sol) run as it is, two passes and the same checks, with the testnet's own parameters:
///         - its WHYPE (StagingConfig.WETH) in mainnet's place;
///         - no V4StateRoots, no V4MarketFactory and no burn: the testnet has no Montra (docs/decisions.md, "Testnet
///           99801 and Uniswap v4"), so the BurnVault is sealed with no setup in pass 2 and only version 1 lists (the
///           burn and Montra's V4 markets are rehearsed on a mainnet fork, docs/decisions.md "Staging");
///         - a short timelock delay, ELYSIUM_STAGING_TIMELOCK_DELAY seconds (default 300; SagittaTimelock's 72 h floor
///           binds on mainnet only);
///         - as the timelock's proposer and canceller, ELYSIUM_STAGING_PROPOSER, a staging account in the Safe's place:
///           the testnet has no Safe 1.4.1, so staging's timelock operations are scheduled and cancelled by that key
///           directly (scripts/staging/safe.ts's staging proposer path, after the same checks; the executor is open),
///           and the Safe flow itself is rehearsed on the mainnet fork.
///         Everything else is mainnet's: the launch list from ELYSIUM_LAUNCH_FEEDS (default
///         deployments/99801/launch-feeds.json, written by services/box/scripts/launch-feeds.ts; the same Solana mainnet
///         prices, relayed, no stand-ins), the SignerSet with ELYSIUM_SENTINEL and ELYSIUM_SIGNERS (staging's own signer
///         key), the HYPE/USD display feed, pass 1 stopping until services/box/scripts/first-rounds.ts has posted each
///         launch feed's first round, pass 2 bootstrapping and sealing, `recordBootstrap()` and `verify()`. core.json
///         lands in deployments/99801/, from which packages/config/scripts/elysium-record.ts writes the staging record
///         (packages/config/src/deployments/99801.json).
///
///             ELYSIUM_STAGING_PROPOSER=<staging proposer> GUARDIAN=<g> ELYSIUM_SENTINEL=<s> ELYSIUM_SIGNERS=<staging
///               signer> forge script script/staging/StagingDeploy.s.sol --rpc-url elysium_testnet --broadcast --slow \
///               --account <the staging deployer's keystore account> --sender <its address>
///
///         --sender is the account's own address (`cast wallet address --account <it>`): forge takes run()'s
///         msg.sender, the deployer, from it, never from the keystore, and the preflight refuses Foundry's default sender.
///
///         It runs on chain 99801 only (an anvil node started with --chain-id 99801 included); the mainnet script
///         refuses 99801 in turn. SAFE and ELYSIUM_HOUSE_TOKEN are not read.
contract StagingDeploy is Deploy {
    function _scriptFile() internal pure override returns (string memory) {
        return "StagingDeploy.s.sol";
    }

    function _params() internal view override returns (Params memory) {
        return _stagingParams(
            vm.envAddress("ELYSIUM_STAGING_PROPOSER"),
            vm.envAddress("GUARDIAN"),
            vm.envAddress("ELYSIUM_SENTINEL"),
            vm.envAddress("ELYSIUM_SIGNERS", ","),
            vm.envOr("ELYSIUM_SIGNER_THRESHOLD", uint256(1)),
            vm.envOr("ELYSIUM_STAGING_TIMELOCK_DELAY", StagingConfig.DEFAULT_DELAY)
        );
    }

    /// @notice Mainnet's parameters with the testnet's WHYPE, no PoolManager, no house token, `delay`, and `proposer`
    ///         holding the Safe's roles; the same key checks as mainnet's run.
    function _stagingParams(
        address proposer,
        address guardian,
        address sentinel,
        address[] memory signers,
        uint256 threshold,
        uint256 delay
    ) internal view returns (Params memory p) {
        require(
            block.chainid == StagingConfig.TESTNET_CHAIN_ID,
            "StagingDeploy: Elysium testnet (chain 99801) only; mainnet's deploy is script/Deploy.s.sol"
        );
        require(proposer != address(0), "ELYSIUM_STAGING_PROPOSER: the staging timelock's proposer");
        require(delay != 0, "ELYSIUM_STAGING_TIMELOCK_DELAY: more than 0 s");
        p = _mainnetParams(proposer, guardian, sentinel, signers, threshold);
        p.weth = StagingConfig.WETH;
        p.poolManager = address(0);
        p.minDelay = delay;
        p.houseToken = address(0);
        _checkKeys(p);
    }
}
