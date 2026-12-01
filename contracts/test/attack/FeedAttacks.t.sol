// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {RequestableAggregatorMock, EACProxyMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice (f) on the real stack: a stale, closed or switching feed gives no free entry or exit (I15, I36), and steps of
///         1.22× or more that the signers flag STEP (P1.1 delta 1: MAX_STEP_TICK_WAD = 2,000e18) apply unpaid and never
///         stall a market.
contract FeedAttacksTest is CoreFixture {
    int256 internal constant P = 3_000e8;

    IMarketApi internal m;
    EACProxyMock internal proxy;
    RequestableAggregatorMock internal agg;

    function setUp() public {
        _deployStack();
    }

    function _crypto() internal {
        bytes32 id;
        (proxy, agg, id) = _allowFeed("ETH", IMarket.FeedClass.Crypto, P);
        m = _listFeed(id);
        _open();
    }

    function _equity() internal {
        bytes32 id;
        (proxy, agg, id) = _allowFeed("NVDA", IMarket.FeedClass.Equity24x5, P);
        m = _listFeed(id);
        _open();
    }

    function _open() internal {
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _round(agg, P + 1e8, 61);
        _exec(m);
        require(m.isLive(UP) && m.isLive(DOWN), "both sides live");
    }

    /// The reading time of `id`'s execution in `logs` (0 if it did not execute).
    function _readingTime(Vm.Log[] memory logs, uint256 id) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Executed.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            return abi.decode(logs[i].data, (IMarket.Execution)).readingTime;
        }
        return 0;
    }

    function _paidIn(Vm.Log[] memory logs) internal view returns (uint256 paid) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,,,, uint256 p,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            paid += p;
        }
    }

    // ───────────────────────────── staleness ─────────────────────────────

    /// A mint committed while the feed is 5 h stale, with a 3% move already on CEXes, fills after the round that
    /// prints the move has paid the existing holders, never at the stale print.
    function test_staleFeedGivesNoFreeEntry() public {
        _crypto();
        _warp(5 hours);
        (uint256 up0,) = m.pots();
        uint256 id = _mint(m, carol, UP, 0.5 ether);
        uint256 c = block.timestamp;
        // the round printing the move lands 30 s later: inside FEED_LAG, it pays but matures nothing
        _round(agg, P * 103 / 100, 30);
        vm.recordLogs();
        _exec(m);
        assertEq(_readingTime(vm.getRecordedLogs(), id), 0, "no fill at a round observed within FEED_LAG");
        (uint256 up1,) = m.pots();
        assertGt(up1, up0, "the move paid the holders already in");
        _round(agg, P * 1031 / 1000, 60);
        vm.recordLogs();
        _exec(m);
        uint256 t = _readingTime(vm.getRecordedLogs(), id);
        assertGt(t, c, "filled at a round observed more than FEED_LAG after the commit");
    }

    /// A redeem committed while the feed is stale exits only after the move prints: the redeemer bears it.
    function test_staleFeedGivesNoFreeExit() public {
        _crypto();
        _warp(5 hours);
        uint256 sh = _shares(m, DOWN, bob);
        (, uint256 down0) = m.pots();
        uint256 id = _redeem(m, bob, DOWN, sh);
        _round(agg, P * 103 / 100, 30);
        _exec(m);
        (, uint256 down1) = m.pots();
        assertLt(down1, down0, "DOWN paid the move before the redeem could leave");
        assertEq(m.state().head, id, "the redeem still waits");
        _round(agg, P * 1031 / 1000, 60);
        uint256 before = bob.balance;
        _exec(m);
        assertGt(bob.balance, before);
        assertLt(bob.balance - before, 1 ether * 96 / 100, "exited at the post-move NAV, less the fee");
    }

    // ───────────────────────────── closures ─────────────────────────────

    /// I15: an 80 h equity closure never freezes; the round that ends it, flagged CLOSURE, pays the gap but matures
    /// nothing; the next in-session round matures the waiting ticket.
    function test_80hClosureNeverFreezes() public {
        _equity();
        uint256 lastObs = block.timestamp;
        _warp(10 hours);
        uint256 id = _mint(m, carol, UP, 0.5 ether);
        uint256 c = block.timestamp;
        _warp(70 hours);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "80 h < MAX_WAIT: no freeze");
        // the opening round, 80 h after the last one and flagged CLOSURE: pays the gap, matures nothing new
        _round(agg, P * 101 / 100, 0, FeedReading.CLOSURE);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertGt(_paidIn(logs), 0, "the gap move paid");
        assertEq(_readingTime(logs, id), 0, "the closure-ending round matures nothing new");
        assertEq(m.state().lastTime, lastObs - FEED_LAG, "its maturity time stays the last one");
        _round(agg, P * 1012 / 1000, 300);
        vm.recordLogs();
        _exec(m);
        assertEq(_readingTime(vm.getRecordedLogs(), id), block.timestamp - FEED_LAG, "the in-session round fills it");
        assertGt(block.timestamp - FEED_LAG, c);
    }

    /// I15: a feed whose rounds stop (deprecation) freezes Silent MAX_WAIT after the head ticket's commit; its mint
    /// refunds, every redeem settles at the one frozen NAV.
    function test_deprecatedFeedFreezesAfterMaxWait() public {
        _crypto();
        uint256 mid = _mint(m, carol, UP, 0.5 ether);
        uint256 rid = _redeem(m, alice, UP, _shares(m, UP, alice));
        _warp(MAX_WAIT - 1);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        _warp(1);
        uint256 carolBefore = carol.balance;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(carol.balance - carolBefore, 0.5 ether, "the unmatured mint refunds whole");
        assertGt(m.state().head, rid);
        assertTrue(mid < rid);
    }

    // ───────────────────────────── phase changes ─────────────────────────────

    /// A phase switch with a parallel run: the old phase drains, the new phase's rounds observed at or before lastObs
    /// are consumed as Older, and the ticket fills at the first new-phase round observed after FEED_LAG.
    function test_phaseChangeOverlapConsumedInOrder() public {
        _crypto();
        uint256 lastObs = block.timestamp;
        RequestableAggregatorMock agg2 = new RequestableAggregatorMock(18, address(requesterGate));
        // the new aggregator ran in parallel: two rounds observed before lastObs, at 18 decimals
        agg2.setRound(1, (P + 2e8) * 1e10, lastObs - 100, lastObs - 100);
        agg2.setRound(2, (P + 3e8) * 1e10, lastObs - 50, lastObs - 50);
        proxy.addPhase(address(agg2));
        _warp(10);
        uint256 id = _mint(m, carol, UP, 0.5 ether);
        _warp(200);
        agg2.setRound(3, (P + 4e8) * 1e10, block.timestamp, block.timestamp);
        _warp(1);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 older;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.ReadingSkipped.selector) {
                (IMarket.SkipReason why) = abi.decode(logs[i].data, (IMarket.SkipReason));
                if (why == IMarket.SkipReason.Older) ++older;
            }
        }
        assertEq(older, 2, "the overlap is consumed as Older");
        assertEq(_readingTime(logs, id), block.timestamp - 1 - FEED_LAG, "filled at the first new-phase round");
        assertEq(m.state().cursor, (uint256(2) << 32) | 3, "the cursor moved to phase 2 round 3");
    }

    // ───────────────────────────── steps ─────────────────────────────

    /// A step round (>= 1.22×, flagged STEP) applies and matures tickets but pays nothing.
    function test_stepRoundMaturesTickets() public {
        _crypto();
        uint256 id = _mint(m, carol, UP, 0.5 ether);
        (uint256 up0, uint256 down0) = m.pots();
        _round(agg, P * 2, 61, FeedReading.STEP);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_paidIn(logs), 0, "a step pays nothing");
        assertGt(_readingTime(logs, id), 0, "a step round matures the ticket");
        (uint256 up1, uint256 down1) = m.pots();
        assertGe(down1, down0, "the losing side paid nothing (it only took the mint's funding share)");
        assertGt(up1, up0, "only the mint's own money arrived");
    }

    /// An unflagged move of the same size pays like any other: only a reading the signers flag is a candidate for the
    /// step rule (readings post on demand, so size alone cannot tell a corporate action from a quiet token's merged
    /// move).
    function test_unflaggedBigMovePays() public {
        _crypto();
        uint256 id = _mint(m, carol, UP, 0.5 ether);
        _round(agg, P * 2, 61);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertGt(_paidIn(logs), 0, "an unflagged 2x move pays");
        assertGt(_readingTime(logs, id), 0, "and matures the ticket");
        // a STEP flag on a move under 2,000 ticks changes nothing either: it pays
        vm.recordLogs();
        _round(agg, P * 2 * 11 / 10, 61, FeedReading.STEP);
        m.poke();
        assertGt(_paidIn(vm.getRecordedLogs()), 0, "a flagged 10% move pays");
    }

    /// I15: flagged steps every hour for 8 days, each applied unpaid and each maturing the waiting tickets: never a
    /// freeze.
    function test_persistentStepNeverFreezes() public {
        _crypto();
        int256 price = P;
        for (uint256 h; h < 8 * 24; ++h) {
            if (h % 12 == 0) _mint(m, carol, h % 24 == 0 ? UP : DOWN, 0.05 ether);
            price = h % 2 == 0 ? price * 13 / 10 : price * 10 / 13;
            _round(agg, price, 1 hours, FeedReading.STEP);
            if (h % 6 == 0) _exec(m);
        }
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "steps never freeze a market");
        assertEq(m.state().head, m.state().tail, "every ticket matured on a step round");
    }

    /// V2-25: an unadjusted split shown on either side of its ratio (2:1 with a ±1% share move, 3:2, 3:1, 1:10), in
    /// either leg order, applies unpaid both ways when the signers flag both legs STEP.
    function test_unadjustedSplitAppliesUnpaid() public {
        _crypto();
        int256[6] memory num = [int256(99), 101, 2, 1, 1, 10];
        int256[6] memory den = [int256(200), 200, 3, 3, 10, 1];
        for (uint256 i; i < 6; ++i) {
            (uint256 up0, uint256 down0) = m.pots();
            int256 shown = P * num[i] / den[i];
            _round(agg, shown, 3_600, FeedReading.STEP);
            m.poke();
            // the catch-up, back near P; casting to 'int256' is safe because i < 6
            // forge-lint: disable-next-line(unsafe-typecast)
            _round(agg, P + int256(i + 1), 3_600, FeedReading.STEP);
            m.poke();
            (uint256 up1, uint256 down1) = m.pots();
            assertEq(up1, up0, "a split leg paid UP");
            assertEq(down1, down0, "a split leg paid DOWN");
        }
    }

    /// The 1e8 launch bug: the jump and its fix, flagged STEP, apply unpaid; a real 1% move between them, and one
    /// after, pay.
    function test_scaleBugAppliesUnpaidThenPaysRealMoves() public {
        _crypto();
        vm.recordLogs();
        _round(agg, P * 1e8, 3_600, FeedReading.STEP);
        m.poke();
        assertEq(_paidIn(vm.getRecordedLogs()), 0, "the 1e8 jump is unpaid");
        vm.recordLogs();
        _round(agg, P * 1e8 * 101 / 100, 3_600);
        m.poke();
        assertGt(_paidIn(vm.getRecordedLogs()), 0, "a real move at the wrong scale pays");
        vm.recordLogs();
        _round(agg, P * 101 / 100, 3_600, FeedReading.STEP);
        m.poke();
        assertEq(_paidIn(vm.getRecordedLogs()), 0, "the fix is unpaid");
        vm.recordLogs();
        _round(agg, P * 102 / 100, 3_600);
        m.poke();
        assertGt(_paidIn(vm.getRecordedLogs()), 0, "real moves pay again");
    }
}
