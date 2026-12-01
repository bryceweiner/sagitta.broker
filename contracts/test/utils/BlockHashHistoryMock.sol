// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";

/// @title BlockHashHistoryMock
/// @notice Test double for Robinhood Chain's EIP-2935 block-hash history contract at
/// 0x0000F90827F1C53a10cb7A02335B175320002935, indexed by L2 block number.
/// @dev It replicates the deployed runtime step for step. That runtime is 133 bytes, kept as
/// {BlockHashHistoryHarness.DEPLOYED_RUNTIME} (codehash 0xceef1f6a…43ff), and is EIP-2935's contract with two changes:
/// `NUMBER` is replaced by `ArbSys(0x64).arbBlockNumber()`, and the window grows from 8191 to 393,168 (8191 × 48).
/// - Read path (any caller but SYSTEM_ADDRESS). There is no function selector: calldata must be exactly one 32-byte
///   big-endian block number `n`, or the call reverts. `current` is read with a staticcall to
///   `ArbSys.arbBlockNumber()`, and a failed staticcall reverts. The call returns `sload(n % 393168)` when
///   `current - 393168 <= n <= current - 1` and reverts otherwise.
/// - Every revert carries empty data. The read path does not check CALLVALUE, so it accepts ETH.
/// - Write path (caller 0xff…fe). This is Nitro's per-block system call: it stores calldata word 0 (the parent hash) at
///   slot `(arbBlockNumber() - 1) % 393168`, without checking the calldata length.
/// The behaviour was confirmed on mainnet with eth_call at block 105,064,549: blocks B-1 and B-393168 were served,
/// while B, B+1, B-393169, and 0-, 31-, 33- and 36-byte calldata all reverted with empty data.
contract BlockHashHistoryMock {
    fallback() external payable {
        assembly ("memory-safe") {
            // arbBlockNumber() selector, right-aligned so its 4 bytes sit at memory 28..31.
            mstore(0x00, 0xa3b1b31d)
            if eq(caller(), 0xfffffffffffffffffffffffffffffffffffffffe) {
                if iszero(staticcall(gas(), 0x64, 28, 4, 0x00, 0x20)) { revert(0, 0) }
                sstore(mod(sub(mload(0x00), 1), 393168), calldataload(0))
                stop()
            }
            if iszero(eq(calldatasize(), 32)) { revert(0, 0) }
            let requested := calldataload(0)
            if iszero(staticcall(gas(), 0x64, 28, 4, 0x00, 0x20)) { revert(0, 0) }
            let current := mload(0x00)
            // Wrapping arithmetic, as in the deployed code.
            if gt(requested, sub(current, 1)) { revert(0, 0) }
            if gt(sub(current, requested), 393168) { revert(0, 0) }
            mstore(0x00, sload(mod(requested, 393168)))
            return(0x00, 0x20)
        }
    }
}

/// @notice Installs the history contract (the mock, or the deployed runtime itself) and writes block hashes into its ring.
/// @dev The contract reads the current L2 block from ArbSys, so install {ArbSysHarness} as well (or use {L2Chain}).
library BlockHashHistoryHarness {
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;
    /// @dev The caller Nitro uses for the per-block system call that writes the parent hash.
    address internal constant SYSTEM_ADDRESS = 0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE;
    /// @dev Blocks served: [current - WINDOW, current - 1]. About 11 h at 0.1 s blocks.
    uint256 internal constant WINDOW = 393_168;
    /// @dev eth_getCode(HISTORY) on Robinhood Chain mainnet, 2026-11-03.
    bytes internal constant DEPLOYED_RUNTIME =
        hex"3373fffffffffffffffffffffffffffffffffffffffe1460605760203603605c575f3563a3b1b31d5f5260205f6004601c60645afa15605c575f51600181038211605c57816205ffd0910311605c576205ffd09006545f5260205ff35b5f5ffd5b5f356205ffd0600163a3b1b31d5f5260205f6004601c60645afa15605c575f5103065500";
    bytes32 internal constant DEPLOYED_CODEHASH = 0xceef1f6ad6c0cb7eb8fb15678abf11da3ce0d3a7c7106aa900c5930e556a43ff;

    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @notice Etches {BlockHashHistoryMock} at the history address. Storage is kept, so on a fork the mock serves the
    /// chain's real ring.
    function install() internal {
        VM.etch(HISTORY, type(BlockHashHistoryMock).runtimeCode);
        VM.label(HISTORY, "BlockHashHistory");
    }

    /// @notice Etches the deployed runtime itself, byte for byte.
    function installDeployed() internal {
        VM.etch(HISTORY, DEPLOYED_RUNTIME);
        VM.label(HISTORY, "BlockHashHistory");
    }

    /// @notice The ring slot that holds block `l2BlockNumber`'s hash.
    function slotOf(uint256 l2BlockNumber) internal pure returns (bytes32) {
        return bytes32(l2BlockNumber % WINDOW);
    }

    /// @notice Writes block `l2BlockNumber`'s hash into the ring, as the system call at the start of the next block does.
    /// It overwrites block `l2BlockNumber - WINDOW`, which shares the slot.
    function setBlockHash(uint256 l2BlockNumber, bytes32 blockHash) internal {
        VM.store(HISTORY, slotOf(l2BlockNumber), blockHash);
    }

    /// @notice Calls the history contract the way a reader would. `ok` is false when the call reverts.
    function get(uint256 l2BlockNumber) internal view returns (bool ok, bytes32 blockHash) {
        bytes memory ret;
        (ok, ret) = HISTORY.staticcall(abi.encode(l2BlockNumber));
        if (ok && ret.length == 32) blockHash = abi.decode(ret, (bytes32));
    }
}
