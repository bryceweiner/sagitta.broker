// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ArbSysHarness, ArbSysMock} from "../utils/ArbSysMock.sol";

/// @dev Values observed with eth_call on Robinhood Chain mainnet at block 105,064,549 (2026-11-03).
library MainnetArbSys {
    uint256 internal constant BLOCK = 105_064_549;
    bytes32 internal constant HASH_BLOCK_MINUS_1 = 0x4e113b5bb0ddffe253d6924d81af2b2fe529625d7a6ba8b94775304535c3ffd5;
    bytes32 internal constant HASH_BLOCK_MINUS_256 = 0x2aa1a8b8bfd4e795cd93793a5b8529ada37dc65d879cbe0ac9b34f02009624cb;
    /// arbBlockHash(BLOCK - 257)
    bytes internal constant REVERT_BELOW_WINDOW =
        hex"d5dc642d00000000000000000000000000000000000000000000000000000000064327640000000000000000000000000000000000000000000000000000000006432865";
    /// arbBlockHash(BLOCK)
    bytes internal constant REVERT_CURRENT =
        hex"d5dc642d00000000000000000000000000000000000000000000000000000000064328650000000000000000000000000000000000000000000000000000000006432865";
    /// arbBlockHash(2**64)
    bytes internal constant REVERT_ABOVE_UINT64 =
        hex"d5dc642d00000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000000000000006432865";
    uint256 internal constant ARBOS_VERSION = 116;
}

contract ArbSysMockTest is Test {
    ArbSysMock internal arbSys;

    function setUp() public {
        arbSys = ArbSysHarness.install(MainnetArbSys.BLOCK);
        ArbSysHarness.setBlockHash(MainnetArbSys.BLOCK - 1, MainnetArbSys.HASH_BLOCK_MINUS_1);
        ArbSysHarness.setBlockHash(MainnetArbSys.BLOCK - 256, MainnetArbSys.HASH_BLOCK_MINUS_256);
    }

    function _arbBlockHash(uint256 n) internal view returns (bool ok, bytes memory ret) {
        (ok, ret) = address(arbSys).staticcall(abi.encodeCall(ArbSysMock.arbBlockHash, (n)));
    }

    function test_installsAt0x64() public view {
        assertEq(address(arbSys), address(0x64));
        assertGt(address(0x64).code.length, 0);
    }

    function test_arbBlockNumber_isTheL2NumberNotBlockNumber() public {
        vm.roll(23_712_345); // an L1-sized number
        assertEq(arbSys.arbBlockNumber(), MainnetArbSys.BLOCK);
        assertTrue(block.number != arbSys.arbBlockNumber());
    }

    function test_arbOSVersion_isArbOS61() public view {
        assertEq(arbSys.arbOSVersion(), MainnetArbSys.ARBOS_VERSION);
    }

    function test_selector_isInvalidBlockNumber() public pure {
        assertEq(ArbSysMock.InvalidBlockNumber.selector, bytes4(0xd5dc642d));
        assertEq(ArbSysMock.arbBlockNumber.selector, bytes4(0xa3b1b31d));
        assertEq(ArbSysMock.arbBlockHash.selector, bytes4(0x2b407a82));
        assertEq(ArbSysMock.arbOSVersion.selector, bytes4(0x051038f2));
    }

    function test_arbBlockHash_servesTheWindowEdges() public view {
        assertEq(arbSys.arbBlockHash(MainnetArbSys.BLOCK - 1), MainnetArbSys.HASH_BLOCK_MINUS_1);
        assertEq(arbSys.arbBlockHash(MainnetArbSys.BLOCK - 256), MainnetArbSys.HASH_BLOCK_MINUS_256);
    }

    function test_arbBlockHash_unsetHashInWindowIsZero() public view {
        assertEq(arbSys.arbBlockHash(MainnetArbSys.BLOCK - 2), bytes32(0));
    }

    function test_arbBlockHash_belowWindow_revertsLikeMainnet() public view {
        (bool ok, bytes memory ret) = _arbBlockHash(MainnetArbSys.BLOCK - 257);
        assertFalse(ok);
        assertEq(ret, MainnetArbSys.REVERT_BELOW_WINDOW);
    }

    function test_arbBlockHash_current_revertsLikeMainnet() public view {
        (bool ok, bytes memory ret) = _arbBlockHash(MainnetArbSys.BLOCK);
        assertFalse(ok);
        assertEq(ret, MainnetArbSys.REVERT_CURRENT);
    }

    function test_arbBlockHash_aboveUint64_revertsLikeMainnet() public view {
        (bool ok, bytes memory ret) = _arbBlockHash(2 ** 64);
        assertFalse(ok);
        assertEq(ret, MainnetArbSys.REVERT_ABOVE_UINT64);
    }

    function test_arbBlockHash_future_reverts() public {
        vm.expectRevert(
            abi.encodeWithSelector(ArbSysMock.InvalidBlockNumber.selector, MainnetArbSys.BLOCK + 1, MainnetArbSys.BLOCK)
        );
        arbSys.arbBlockHash(MainnetArbSys.BLOCK + 1);
    }

    function test_arbBlockHash_maxUint_revertsWithoutOverflow() public {
        vm.expectRevert(
            abi.encodeWithSelector(ArbSysMock.InvalidBlockNumber.selector, type(uint256).max, MainnetArbSys.BLOCK)
        );
        arbSys.arbBlockHash(type(uint256).max);
    }

    function test_advance_slidesTheWindow() public {
        ArbSysHarness.advance(1);
        assertEq(arbSys.arbBlockNumber(), MainnetArbSys.BLOCK + 1);
        // BLOCK - 256 is now 257 blocks back.
        vm.expectRevert(
            abi.encodeWithSelector(
                ArbSysMock.InvalidBlockNumber.selector, MainnetArbSys.BLOCK - 256, MainnetArbSys.BLOCK + 1
            )
        );
        arbSys.arbBlockHash(MainnetArbSys.BLOCK - 256);
    }

    function test_arbBlockHash_earlyChain() public {
        ArbSysHarness.setBlockNumber(0);
        vm.expectRevert(abi.encodeWithSelector(ArbSysMock.InvalidBlockNumber.selector, 0, 0));
        arbSys.arbBlockHash(0);
        ArbSysHarness.setBlockNumber(1);
        assertEq(arbSys.arbBlockHash(0), bytes32(0));
    }

    /// The window is exactly [current - 256, current - 1] with requested < 2^64, and every miss reverts with
    /// InvalidBlockNumber(requested, current).
    function testFuzz_arbBlockHash_window(uint64 current, uint256 requested) public {
        requested = bound(requested, 0, uint256(current) + 512);
        if (requested % 7 == 0) requested = uint256(type(uint64).max) + 1 + (requested % 1000);
        ArbSysHarness.setBlockNumber(current);
        bool inWindow = requested <= type(uint64).max && requested < current && requested + 256 >= current;
        (bool ok, bytes memory ret) = _arbBlockHash(requested);
        assertEq(ok, inWindow);
        if (!ok) {
            assertEq(ret, abi.encodeWithSelector(ArbSysMock.InvalidBlockNumber.selector, requested, uint256(current)));
        }
    }
}
