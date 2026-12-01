// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ArbSysHarness} from "../utils/ArbSysMock.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";

/// @dev Values observed with eth_call on Robinhood Chain mainnet at block 105,064,549 (2026-11-03).
library MainnetHistory {
    uint256 internal constant BLOCK = 105_064_549;
    bytes32 internal constant HASH_BLOCK_MINUS_1 = 0x4e113b5bb0ddffe253d6924d81af2b2fe529625d7a6ba8b94775304535c3ffd5;
    /// The oldest block served: BLOCK - 393,168 = 104,671,381.
    bytes32 internal constant HASH_OLDEST = 0x064d1bef774c3aebfa1dbd4e66d0d8bd9792359456518e9fc4cef709c87b2d72;
}

contract BlockHashHistoryMockTest is Test {
    address internal constant HISTORY = BlockHashHistoryHarness.HISTORY;
    uint256 internal constant WINDOW = BlockHashHistoryHarness.WINDOW;
    uint256 internal constant B = MainnetHistory.BLOCK;
    /// The deployed runtime, etched at a second address for differential tests.
    address internal deployed = makeAddr("deployed history runtime");

    function setUp() public {
        L2Chain.install(B);
        vm.etch(deployed, BlockHashHistoryHarness.DEPLOYED_RUNTIME);
        _storeInBoth(B - 1, MainnetHistory.HASH_BLOCK_MINUS_1);
        _storeInBoth(B - WINDOW, MainnetHistory.HASH_OLDEST);
    }

    /// Differential tests need the mock and the deployed runtime to hold the same ring.
    function _storeInBoth(uint256 n, bytes32 h) internal {
        BlockHashHistoryHarness.setBlockHash(n, h);
        vm.store(deployed, BlockHashHistoryHarness.slotOf(n), h);
    }

    function _call(address target, bytes memory data) internal view returns (bool ok, bytes memory ret) {
        (ok, ret) = target.staticcall(data);
    }

    function _assertRevertsEmpty(bytes memory data) internal view {
        (bool ok, bytes memory ret) = _call(HISTORY, data);
        assertFalse(ok);
        assertEq(ret.length, 0);
    }

    function test_deployedRuntime_isPinned() public pure {
        assertEq(BlockHashHistoryHarness.DEPLOYED_RUNTIME.length, 133);
        assertEq(keccak256(BlockHashHistoryHarness.DEPLOYED_RUNTIME), BlockHashHistoryHarness.DEPLOYED_CODEHASH);
        assertEq(WINDOW, 8191 * 48);
    }

    function test_get_newestBlock() public view {
        (bool ok, bytes32 h) = BlockHashHistoryHarness.get(B - 1);
        assertTrue(ok);
        assertEq(h, MainnetHistory.HASH_BLOCK_MINUS_1);
    }

    function test_get_oldestBlock() public view {
        (bool ok, bytes32 h) = BlockHashHistoryHarness.get(B - WINDOW);
        assertTrue(ok);
        assertEq(h, MainnetHistory.HASH_OLDEST);
    }

    function test_get_belowWindow_revertsEmpty() public view {
        _assertRevertsEmpty(abi.encode(B - WINDOW - 1));
    }

    function test_get_currentAndFuture_revertEmpty() public view {
        _assertRevertsEmpty(abi.encode(B));
        _assertRevertsEmpty(abi.encode(B + 1));
        _assertRevertsEmpty(abi.encode(type(uint256).max));
    }

    function test_get_wrongCalldataLength_revertsEmpty() public view {
        _assertRevertsEmpty("");
        // B - 1 is far below 2**248, so the cast keeps its value.
        // forge-lint: disable-next-line(unsafe-typecast)
        _assertRevertsEmpty(abi.encodePacked(uint248(B - 1))); // 31 bytes
        _assertRevertsEmpty(abi.encodePacked(B - 1, uint8(0))); // 33 bytes
        _assertRevertsEmpty(abi.encodeWithSelector(bytes4(0x2b407a82), B - 1)); // a selector plus a word: 36 bytes
        _assertRevertsEmpty(abi.encode(B - 1, B - 2)); // 64 bytes
    }

    function test_get_acceptsEth() public {
        vm.deal(address(this), 1 ether);
        (bool ok, bytes memory ret) = HISTORY.call{value: 1 wei}(abi.encode(B - 1));
        assertTrue(ok);
        assertEq(abi.decode(ret, (bytes32)), MainnetHistory.HASH_BLOCK_MINUS_1);
        (bool okDeployed,) = deployed.call{value: 1 wei}(abi.encode(B - 1));
        assertTrue(okDeployed);
    }

    function test_get_unsetSlotInWindowIsZero() public view {
        (bool ok, bytes32 h) = BlockHashHistoryHarness.get(B - 2);
        assertTrue(ok);
        assertEq(h, bytes32(0));
    }

    function test_ring_blocksOneWindowApartShareASlot() public {
        assertEq(BlockHashHistoryHarness.slotOf(B), BlockHashHistoryHarness.slotOf(B - WINDOW));
        // Writing block B (at the start of B + 1 on chain) evicts B - WINDOW, which also leaves the window.
        BlockHashHistoryHarness.setBlockHash(B, keccak256("block B"));
        ArbSysHarness.advance(1);
        (bool ok, bytes32 h) = BlockHashHistoryHarness.get(B);
        assertTrue(ok);
        assertEq(h, keccak256("block B"));
        _assertRevertsEmpty(abi.encode(B - WINDOW));
    }

    function test_get_revertsWithoutArbSys() public {
        vm.etch(ArbSysHarness.ARB_SYS, hex"fe"); // what a fork of the chain holds at 0x64
        _assertRevertsEmpty(abi.encode(B - 1));
        (bool ok, bytes memory ret) = _call(deployed, abi.encode(B - 1));
        assertFalse(ok);
        assertEq(ret.length, 0);
    }

    function test_systemCall_writesTheParentHash() public {
        bytes32 parent = keccak256("parent of B");
        vm.prank(BlockHashHistoryHarness.SYSTEM_ADDRESS);
        (bool ok,) = HISTORY.call(abi.encode(parent));
        assertTrue(ok);
        assertEq(vm.load(HISTORY, BlockHashHistoryHarness.slotOf(B - 1)), parent);
        (, bytes32 h) = BlockHashHistoryHarness.get(B - 1);
        assertEq(h, parent);
    }

    function test_installDeployed_servesTheSameRing() public {
        BlockHashHistoryHarness.installDeployed();
        assertEq(HISTORY.codehash, BlockHashHistoryHarness.DEPLOYED_CODEHASH);
        (bool ok, bytes32 h) = BlockHashHistoryHarness.get(B - 1);
        assertTrue(ok);
        assertEq(h, MainnetHistory.HASH_BLOCK_MINUS_1);
    }

    /// The mock and the deployed runtime agree on every block number and every current L2 block. Both use wrapping
    /// arithmetic, so at current = 0 (never on chain) block 0 and the top WINDOW values of uint256 count as served.
    function testFuzz_get_matchesDeployedRuntime(uint256 current, uint256 requested, bytes32 stored) public {
        if (requested % 3 == 0 && current > 0) requested = current - 1 - (requested % (WINDOW + 2) % current);
        ArbSysHarness.setBlockNumber(current);
        _storeInBoth(requested, stored);
        (bool okMock, bytes memory retMock) = _call(HISTORY, abi.encode(requested));
        (bool okDeployed, bytes memory retDeployed) = _call(deployed, abi.encode(requested));
        assertEq(okMock, okDeployed);
        assertEq(retMock, retDeployed);
        bool served;
        unchecked {
            served = requested <= current - 1 && current - requested <= WINDOW;
        }
        assertEq(okMock, served);
        if (okMock) assertEq(abi.decode(retMock, (bytes32)), stored);
    }

    /// On a live chain (current >= 1) the window is exactly [current - WINDOW, current - 1].
    function testFuzz_get_window(uint64 current, uint256 requested) public {
        current = uint64(bound(current, 1, type(uint64).max));
        requested = bound(requested, current > WINDOW + 8 ? current - WINDOW - 8 : 0, uint256(current) + 8);
        ArbSysHarness.setBlockNumber(current);
        (bool ok,) = BlockHashHistoryHarness.get(requested);
        assertEq(ok, requested < current && current - requested <= WINDOW);
    }

    function testFuzz_anyCalldata_matchesDeployedRuntime(bytes calldata data, uint256 current) public {
        ArbSysHarness.setBlockNumber(current);
        (bool okMock, bytes memory retMock) = _call(HISTORY, data);
        (bool okDeployed, bytes memory retDeployed) = _call(deployed, data);
        assertEq(okMock, okDeployed);
        assertEq(retMock, retDeployed);
    }

    function testFuzz_systemCall_matchesDeployedRuntime(uint256 current, bytes calldata data) public {
        ArbSysHarness.setBlockNumber(current);
        vm.prank(BlockHashHistoryHarness.SYSTEM_ADDRESS);
        (bool okMock,) = HISTORY.call(data);
        vm.prank(BlockHashHistoryHarness.SYSTEM_ADDRESS);
        (bool okDeployed,) = deployed.call(data);
        assertTrue(okMock);
        assertTrue(okDeployed);
        bytes32 slot;
        unchecked {
            slot = bytes32((current - 1) % WINDOW);
        }
        assertEq(vm.load(HISTORY, slot), vm.load(deployed, slot));
        assertEq(vm.load(HISTORY, slot), bytes32(data.length >= 32 ? bytes32(data[:32]) : _leftAligned(data)));
    }

    function _leftAligned(bytes calldata data) internal pure returns (bytes32 word) {
        for (uint256 i; i < data.length; ++i) {
            word |= bytes32(data[i]) >> (8 * i);
        }
    }
}
