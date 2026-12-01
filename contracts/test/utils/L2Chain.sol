// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ArbSysHarness} from "./ArbSysMock.sol";
import {BlockHashHistoryHarness} from "./BlockHashHistoryMock.sol";

/// @notice One-call setup for code that reads Robinhood Chain's L2 clock and block hashes: the ArbSys mock at 0x64 and
/// the EIP-2935 history mock, kept consistent the way the chain keeps them.
/// @dev Keep the L2 number apart from `block.number` (the L1 number on Robinhood Chain). A test whose L2 number equals
/// `block.number` cannot catch code that reads the wrong one.
library L2Chain {
    /// @notice Installs both mocks with the current L2 block `l2BlockNumber`.
    function install(uint256 l2BlockNumber) internal {
        ArbSysHarness.install(l2BlockNumber);
        BlockHashHistoryHarness.install();
    }

    function blockNumber() internal view returns (uint256) {
        return ArbSysHarness.blockNumber();
    }

    function setBlockNumber(uint256 l2BlockNumber) internal {
        ArbSysHarness.setBlockNumber(l2BlockNumber);
    }

    function advance(uint256 blocks) internal {
        ArbSysHarness.advance(blocks);
    }

    /// @notice Records block `l2BlockNumber`'s hash in both sources. Each source still applies its own window:
    /// 256 blocks for arbBlockHash, 393,168 for the history contract.
    function setBlockHash(uint256 l2BlockNumber, bytes32 blockHash) internal {
        ArbSysHarness.setBlockHash(l2BlockNumber, blockHash);
        BlockHashHistoryHarness.setBlockHash(l2BlockNumber, blockHash);
    }
}
