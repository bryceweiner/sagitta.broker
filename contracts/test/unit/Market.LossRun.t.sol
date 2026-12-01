// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// W3 (C3; core.md §4.6, I43, scenario B): V4 loss runs. A Lost more than GAP = 6 h after the previous one starts a new
/// run at its block time (C9: the clock lastLossAt and GAP use, not the barrier's time); a Lost at runStart + MAX_WAIT
/// or later freezes Silent; nothing else starts or resets a run.
/// So a targeted denial (one user's targets withheld while every other target applies) still freezes, isolated losses
/// never accumulate, and while a run is open no idle reading applies.
contract MarketLossRunTest is V4MarketFixture {
    uint256 internal constant HOUR = 3600;
    address internal oracle;
    IMarketApi internal m;

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
        // carol holds UP shares to redeem in rounds
        _mintV4(m, carol, UP, 1 ether);
        _postTarget(oracle, block.timestamp, 1000);
        _exec(m);
    }

    /// One round at its start time: carol commits a redeem whose target nobody posts, alice commits a mint five seconds
    /// later whose target is posted, an idle-fresh reading is posted too, and after carol's window closed an execute
    /// settles carol Lost and fills alice. Returns carol's ticket id.
    function _denialRound(int24 tick) internal returns (uint256 id) {
        uint256 t = block.timestamp;
        id = _redeemV4(m, carol, UP, 1e15);
        vm.warp(t + 5);
        _mintV4(m, alice, DOWN, 0.001 ether);
        vm.warp(t + 10);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t + 6), tick); // alice's target
        vm.warp(t + 121);
        _post(oracle, uint32(block.timestamp - 1), tick + 500); // fresh, idle-age: must never apply during the run
        _exec(m);
    }

    /// I43: a prover that lets every other target apply but denies carol's still freezes the market once the run of
    /// losses (each at most GAP after the last) reaches MAX_WAIT; carol's redeem then settles ForcedLost, with the
    /// forfeit, as a Lost redeem (VF1-1: its slice of shares to burn, the rest back to exit at the frozen NAV), and the
    /// frozen NAV is a target reading, never an idle one chosen during the run. B1: alice's mint of the
    /// last round was committed before the freeze fell due and its own target is proven, so it fills on that reading
    /// before the market freezes (it used to settle Forced at the previous round's NAV).
    function test_targetedDenialWithOtherFillsStillFreezes() public {
        uint256 t0 = block.timestamp;
        uint256 rounds;
        uint256 lastId;
        uint256 aliceId;
        while (m.status() == IMarket.Status.Active) {
            vm.warp(t0 + rounds * 5 * HOUR);
            vm.recordLogs();
            // forge-lint: disable-next-line(unsafe-typecast)
            lastId = _denialRound(int24(int256(1000 + rounds)));
            aliceId = lastId + 1;
            ++rounds;
            assertLt(rounds, 40, "it froze");
        }
        IMarket.State memory st = m.state();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertGe(block.timestamp, t0 + 7 days, "only once the run reached MAX_WAIT");
        assertEq(st.cursor, t0 + 121, "the run started at the first loss's block time");
        // carol's last redeem settled ForcedLost, as a Lost redeem: 2% of its shares to burn with the fee, the rest back
        // (Refunded Unmatured), never Executed at the last applied NAV
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool forfeited;
        bool executed;
        bool returned;
        bool aliceFilled;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IMarket.Executed.selector && uint256(logs[i].topics[1]) == aliceId) {
                aliceFilled = !abi.decode(logs[i].data, (IMarket.Execution)).forced;
            }
            if (logs[i].topics[0] == IMarket.Forfeited.selector && uint256(logs[i].topics[1]) == lastId) {
                (, uint256 shares,) = abi.decode(logs[i].data, (uint256, uint256, uint256));
                assertGt(shares, 0, "ForcedLost forfeits a slice of its shares, as Lost");
                forfeited = true;
            }
            if (logs[i].topics[0] == IMarket.Refunded.selector && uint256(logs[i].topics[1]) == lastId) {
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                returned = why == IMarket.RefundReason.Unmatured;
            }
            if (logs[i].topics[0] == IMarket.Executed.selector && uint256(logs[i].topics[1]) == lastId) {
                executed = true;
            }
        }
        assertTrue(forfeited && returned, "ForcedLost: the slice forfeited, the rest of its shares back");
        assertFalse(executed, "never paid at the last applied NAV");
        assertTrue(aliceFilled, "B1: a proven target behind the Lost one fills before the freeze");
        // scenario B: the frozen reading is the last round's target of alice's mint (t + 6), not the fresh idle one
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(st.lastTickWad, int256(1000 + rounds - 1) * 1e18);
        assertEq(st.lastObs, t0 + (rounds - 1) * 5 * HOUR + 6);
        assertTrue(_solvent(m));
    }

    /// I43: losses more than GAP apart never accumulate, over 60 days.
    function test_isolatedLossesWeeksApartNeverFreeze() public {
        uint256 t0 = block.timestamp;
        for (uint256 k; k < 206; ++k) {
            vm.warp(t0 + k * 7 * HOUR);
            uint256 c = block.timestamp;
            _mintV4(m, carol, UP, 0.001 ether);
            vm.warp(c + 125);
            _post(oracle, uint32(block.timestamp - 1), 1000);
            _exec(m);
            assertEq(m.state().cursor, c + 125, "each loss starts its own run, at its block time");
        }
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        assertGt(block.timestamp, t0 + 59 days);
    }

    /// Losses exactly GAP apart chain (a run is open while now <= lastLossAt + GAP) and freeze at MAX_WAIT; one second
    /// more apart and each starts a new run, so none freezes.
    function test_lossesJustUnderGapChain() public {
        assertEq(_lossesEvery(GAP, 40), true);
    }

    function test_lossJustOverGapStartsANewRun() public {
        assertEq(_lossesEvery(GAP + 1, 40), false);
    }

    /// Losses processed exactly `spacing` apart; returns whether the market froze within `n` of them.
    function _lossesEvery(uint256 spacing, uint256 n) internal returns (bool froze) {
        uint256 first = block.timestamp + 200;
        for (uint256 k; k < n; ++k) {
            uint256 at_ = first + k * spacing;
            vm.warp(at_ - 130);
            _mintV4(m, carol, UP, 0.001 ether);
            vm.warp(at_ - 5);
            _post(oracle, uint32(block.timestamp - 1), 1000);
            vm.warp(at_);
            _exec(m);
            assertEq(m.state().lastLossAt, at_);
            if (m.status() == IMarket.Status.Frozen) {
                assertGe(at_, first + 7 days, "a freeze needs the run to reach MAX_WAIT from the first loss");
                return true;
            }
        }
    }

    /// A retire barrier's Lost re-latches and counts into the run like a ticket's.
    function test_relatchesCountIntoTheRun() public {
        registry.setRetired(address(m), true);
        vm.warp(block.timestamp + 10);
        uint256 r = block.timestamp;
        m.retire();
        vm.warp(r + 150);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m);
        IMarket.State memory st = m.state();
        assertEq(st.lastLossAt, block.timestamp);
        assertEq(st.cursor, r + 150, "the run starts at the lost freeze reading's block time");
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
    }

    /// I43: with no proofs at all a barrier waits MAX_WAIT and the market freezes Silent; nothing is forfeited and the
    /// proof fees come back.
    function test_noProofsFreezeSilent() public {
        uint256 bal = carol.balance;
        _mintV4(m, carol, UP, 0.01 ether);
        vm.warp(block.timestamp + 7 days + 1);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IMarket.Forfeited.selector, "no forfeit on silence");
        }
        assertEq(carol.balance, bal, "gross and fee back");
        assertEq(m.state().lastLossAt, 0);
    }

    /// I42, scenario B: while a run is open no idle reading applies, through a poke or a commit; once GAP has passed
    /// since the last loss one does.
    function test_noIdleApplyWhileARunIsOpen() public {
        _mintV4(m, carol, UP, 0.001 ether);
        vm.warp(block.timestamp + 125);
        _post(oracle, uint32(block.timestamp - 1), 1500);
        _exec(m); // Lost; queue empty
        uint40 obs = m.state().lastObs;
        vm.warp(block.timestamp + 1);
        _post(oracle, uint32(block.timestamp - 1), 1600);
        vm.prank(keeper);
        m.poke();
        assertEq(m.state().lastObs, obs, "no idle reading during the run");
        _mintV4(m, bob, DOWN, 0.001 ether);
        assertEq(m.state().lastObs, obs, "nor through a commit's sync");
        // bob's target fills normally: barrier readings are not idle ones
        _postTarget(oracle, block.timestamp, 1700);
        _exec(m);
        assertEq(m.state().lastTickWad, 1700e18);
        vm.warp(m.state().lastLossAt + GAP + 1);
        _post(oracle, uint32(block.timestamp - 1), 1800);
        vm.prank(keeper);
        m.poke();
        assertEq(m.state().lastTickWad, 1800e18, "after the run, idle readings apply again");
    }
}
