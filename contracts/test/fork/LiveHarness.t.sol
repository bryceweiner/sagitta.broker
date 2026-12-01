// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ArbSysHarness, ArbSysMock} from "../utils/ArbSysMock.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";

/// @notice Checks the harness against a live Robinhood Chain fork. These tests need the network, so they skip unless
/// FORK=1 and RH_RPC_URL are set:
///     FORK=1 RH_RPC_URL=<node> forge test --match-path 'test/fork/*'
/// @dev Public endpoints keep state only ~64-110 blocks back, so each test forks a few blocks behind head. Forge keeps
/// L2 numbering for chain 4663, so on the fork `block.number` is the L2 number and `blockhash(n)` returns the node's L2
/// block hashes. That makes blockhash a ground truth to compare the history contract against.
contract LiveHarnessTest is Test {
    address internal constant HISTORY = BlockHashHistoryHarness.HISTORY;
    uint256 internal constant WINDOW = BlockHashHistoryHarness.WINDOW;
    uint256 internal constant HEAD_LAG = 5;

    bool internal live;
    uint256 internal forkBlock;

    function setUp() public {
        live = vm.envOr("FORK", false);
        if (!live) return;
        string memory url = vm.rpcUrl("rh");
        forkBlock = _uint(vm.rpc(url, "eth_blockNumber", "[]")) - HEAD_LAG;
        vm.createSelectFork(url, forkBlock);
    }

    modifier onlyLive() {
        if (!live) vm.skip(true, "needs the network: set FORK=1 and RH_RPC_URL");
        _;
    }

    function test_fork_isRobinhoodChainAtItsL2Number() public onlyLive {
        assertEq(block.chainid, 4663);
        // If forge ever reports the L1 number here, blockhash() stops being an L2 oracle for the tests below.
        assertEq(block.number, forkBlock, "forge no longer keeps L2 numbering for chain 4663");
    }

    function test_fork_arbSysIsMissingUntilInstalled() public onlyLive {
        assertEq(ArbSysHarness.ARB_SYS.code, hex"fe");
        (bool ok,) = ArbSysHarness.ARB_SYS.staticcall(abi.encodeCall(ArbSysMock.arbBlockNumber, ()));
        assertFalse(ok);
        ArbSysHarness.install(forkBlock);
        assertEq(ArbSysMock(ArbSysHarness.ARB_SYS).arbBlockNumber(), forkBlock);
    }

    /// The chain's history contract is still the runtime the mock replicates.
    function test_fork_historyRuntimeIsPinned() public onlyLive {
        assertEq(HISTORY.codehash, BlockHashHistoryHarness.DEPLOYED_CODEHASH);
        assertEq(HISTORY.code, BlockHashHistoryHarness.DEPLOYED_RUNTIME);
    }

    /// With ArbSys installed, the real history contract serves the chain's L2 hashes over its full window.
    function test_fork_realHistoryServesL2Hashes() public onlyLive {
        ArbSysHarness.install(forkBlock);
        _assertServesBlockhashes();
        _assertWindowEdges();
    }

    /// The mock etched over the real contract keeps the forked ring and answers the same way.
    function test_fork_mockServesTheForkedRing() public onlyLive {
        ArbSysHarness.install(forkBlock);
        (, bytes32 oldestReal) = BlockHashHistoryHarness.get(forkBlock - WINDOW);
        BlockHashHistoryHarness.install();
        _assertServesBlockhashes();
        _assertWindowEdges();
        (, bytes32 oldestMock) = BlockHashHistoryHarness.get(forkBlock - WINDOW);
        assertEq(oldestMock, oldestReal);
    }

    function _assertServesBlockhashes() internal view {
        uint256[5] memory back = [uint256(1), 2, 17, 100, 256];
        for (uint256 i; i < back.length; ++i) {
            uint256 n = forkBlock - back[i];
            (bool ok, bytes32 h) = BlockHashHistoryHarness.get(n);
            assertTrue(ok);
            assertEq(h, blockhash(n));
            assertTrue(h != bytes32(0));
        }
    }

    function _assertWindowEdges() internal view {
        (bool okCurrent,) = BlockHashHistoryHarness.get(forkBlock);
        assertFalse(okCurrent);
        (bool okOldest, bytes32 oldest) = BlockHashHistoryHarness.get(forkBlock - WINDOW);
        assertTrue(okOldest);
        assertTrue(oldest != bytes32(0));
        (bool okBelow,) = BlockHashHistoryHarness.get(forkBlock - WINDOW - 1);
        assertFalse(okBelow);
    }

    /// vm.rpc returns a JSON-RPC quantity as its big-endian bytes.
    function _uint(bytes memory data) internal pure returns (uint256 out) {
        for (uint256 i; i < data.length; ++i) {
            out = (out << 8) | uint8(data[i]);
        }
    }
}
