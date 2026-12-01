// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice One transaction that pushes the pool, commits a mint, pokes, and reverts the push (core.md §4.1 (a)).
contract MockPushCommitRevert {
    function run(IMarketApi m, V3PoolMock pool, int24 push, int24 back) external payable returns (uint256 id) {
        pool.swap(push);
        id = m.commitMint{value: msg.value}(IMarket.Side.Up, address(this), address(0), address(0));
        m.poke();
        pool.swap(back);
    }

    receive() external payable {}
}

/// @notice (a) No atomic push (I13), on the real stack and V3PoolMock: a push and its revert inside one transaction,
///         with a commit and a poke between them, move no market; a push held across a second boundary is read, and
///         pays (the allowed game). The Pool path is dormant on Elysium (no pool listings); this keeps its rule
///         pinned. Robinhood Chain's fork run of the same attack on a live pool was dropped with the RH fork suites
///         (docs/port-map.md).
contract AtomicPushTest is CoreFixture {
    IMarketApi internal m;
    V3PoolMock internal pool;

    function setUp() public {
        _deployStack();
        (m, pool,) = _poolMarket("PEPE", 100, 1024);
        _openPool(m, pool, 1 ether);
        // the base is current: the newest pair reads the live tick
        _pair(pool, 100);
        m.poke();
        _warp(5);
    }

    function test_pushInCommitTxMovesNothing() public {
        (uint256 up0, uint256 down0) = m.pots();
        int256 base = m.state().lastTickWad;
        MockPushCommitRevert a = new MockPushCommitRevert();
        vm.deal(address(a), 1 ether);
        vm.recordLogs();
        uint256 id = a.run{value: 0.1 ether}(m, pool, 2_000, 100);
        _assertNothingPaid(vm.getRecordedLogs());
        (uint256 up1, uint256 down1) = m.pots();
        assertEq(up1, up0, "the push paid nothing");
        assertEq(down1, down0);
        assertEq(m.state().lastTickWad, base, "every reading visible in the push's second closed before it");
        // the ticket matures at the end of the push's second: the reverted tick, never the push
        _warp(1);
        pool.touch();
        _warp(1);
        pool.touch();
        vm.recordLogs();
        _exec(m);
        _assertNothingPaid(vm.getRecordedLogs());
        assertGt(m.state().head, id, "the ticket filled");
        assertEq(m.state().lastTickWad, base, "T_end of the push's second is the reverted tick");
        assertGt(_shares(m, UP, address(a)), 0);
    }

    /// The allowed play: a push held through the end of its second is that second's T_end, and the next write
    /// records it, so a poke after that write pays the move.
    function test_pushHeldAcrossSecondBoundaryIsPaid() public {
        (uint256 up0, uint256 down0) = m.pots();
        pool.swap(400);
        _warp(1);
        pool.swap(100); // the revert, a second later, writes the held tick
        m.poke();
        assertEq(m.state().lastTickWad, 400e18, "the held push is the reading");
        (uint256 up1, uint256 down1) = m.pots();
        assertTrue(up1 != up0 && down1 != down0, "the held push paid");
        assertEq(up1 + down1, up0 + down0, "pot to pot only");
    }

    function _assertNothingPaid(Vm.Log[] memory logs) internal view {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,,,, uint256 paid,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            assertEq(paid, 0, "a reading paid");
        }
    }
}
