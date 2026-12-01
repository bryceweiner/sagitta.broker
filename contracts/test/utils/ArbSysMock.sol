// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";

/// @title ArbSysMock
/// @notice Test double for Nitro's ArbSys precompile at 0x64. Forge and anvil have no Arbitrum precompiles: on a fork of
/// Robinhood Chain the account at 0x64 holds the single byte 0xfe, so every call to it fails.
/// @dev Mirrors the reads Sagitta uses, as observed with eth_call on mainnet at block 105,064,549 (2026-11-03):
/// - `arbBlockNumber()` is the L2 block being executed (in eth_call, the block tag). `block.number` is the L1 number.
/// - `arbBlockHash(n)` serves the 256 blocks `[current - 256, current - 1]`. Anything else, including `n >= 2^64`,
///   reverts with `InvalidBlockNumber(n, current)` (selector 0xd5dc642d).
/// - `arbOSVersion()` returns 55 + the ArbOS version: 116 on ArbOS 61.
/// State lives in storage behind test-only setters, because `vm.etch` runs no constructor. Install it with
/// {ArbSysHarness}. An in-window block whose hash was never set reads as zero.
contract ArbSysMock {
    error InvalidBlockNumber(uint256 requested, uint256 current);

    uint256 internal _arbBlockNumber;
    uint256 internal _arbOsVersion;
    mapping(uint256 blockNumber => bytes32) internal _blockHashes;

    function arbBlockNumber() external view returns (uint256) {
        return _arbBlockNumber;
    }

    /// @dev Nitro (precompiles/ArbSys.go): reverts unless `requested` fits in uint64 and
    /// `current - 256 <= requested < current`.
    function arbBlockHash(uint256 arbBlockNum) external view returns (bytes32) {
        uint256 current = _arbBlockNumber;
        if (arbBlockNum > type(uint64).max || arbBlockNum >= current || arbBlockNum + 256 < current) {
            revert InvalidBlockNumber(arbBlockNum, current);
        }
        return _blockHashes[arbBlockNum];
    }

    // The precompile's own name, kept for its selector (0x051038f2).
    // forge-lint: disable-next-line(mixed-case-function)
    function arbOSVersion() external view returns (uint256) {
        return _arbOsVersion;
    }

    // Test-only setters; the real precompile has none of these.

    function setArbBlockNumber(uint256 blockNumber) external {
        _arbBlockNumber = blockNumber;
    }

    function setArbBlockHash(uint256 blockNumber, bytes32 blockHash) external {
        _blockHashes[blockNumber] = blockHash;
    }

    function setArbOsVersion(uint256 version) external {
        _arbOsVersion = version;
    }
}

/// @notice Installs {ArbSysMock} at 0x64 and drives it from tests.
/// @dev `vm.etch` applies to the active fork only: install after `vm.createSelectFork`, and again after switching forks.
library ArbSysHarness {
    address internal constant ARB_SYS = 0x0000000000000000000000000000000000000064;
    /// @dev arbOSVersion() on Robinhood Chain mainnet (ArbOS 61), read 2026-11-03.
    uint256 internal constant RH_ARBOS_VERSION = 116;

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice Etches the mock at 0x64 with L2 block number `l2BlockNumber` and Robinhood Chain's ArbOS version.
    function install(uint256 l2BlockNumber) internal returns (ArbSysMock arbSys) {
        VM.etch(ARB_SYS, type(ArbSysMock).runtimeCode);
        VM.label(ARB_SYS, "ArbSys");
        arbSys = ArbSysMock(ARB_SYS);
        arbSys.setArbOsVersion(RH_ARBOS_VERSION);
        arbSys.setArbBlockNumber(l2BlockNumber);
    }

    function blockNumber() internal view returns (uint256) {
        return ArbSysMock(ARB_SYS).arbBlockNumber();
    }

    function setBlockNumber(uint256 l2BlockNumber) internal {
        ArbSysMock(ARB_SYS).setArbBlockNumber(l2BlockNumber);
    }

    /// @notice Moves the L2 block number forward by `blocks`.
    function advance(uint256 blocks) internal {
        setBlockNumber(blockNumber() + blocks);
    }

    /// @notice Records block `l2BlockNumber`'s hash. Reads still apply the 256-block window.
    function setBlockHash(uint256 l2BlockNumber, bytes32 blockHash) internal {
        ArbSysMock(ARB_SYS).setArbBlockHash(l2BlockNumber, blockHash);
    }
}
