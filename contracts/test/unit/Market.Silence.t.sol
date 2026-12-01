// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 §5.3 "Silence" (I15) on Pool markets, and V2F-06 / V2F-15: a barrier with no maturing reading for
/// MAX_WAIT freezes the market Silent, so a dust ticket on a quiet pool can arm it. Nothing in the Market can tell a
/// griefer's ticket from an honest one, so the defence is the keeper's: needsWork() reports the barrier, the deadline
/// is barrier + MAX_WAIT, and two writes before it (two 1-unit burns in consecutive seconds) mature the ticket instead.
contract MarketSilenceTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
    }

    function test_silentPoolFreezesAfterMaxWait() public {
        uint256 id = _mint(m, carol, UP, MIN_MINT);
        (IMarket.Ticket memory t,) = m.ticket(id);
        _warp(MAX_WAIT - 1);
        IMarket.Work memory w = m.needsWork();
        assertEq(w.barrier, t.commitTime);
        assertTrue(!w.silent);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        _warp(1);
        w = m.needsWork();
        assertTrue(w.silent);
        (uint256 up, uint256 down) = m.pots();
        uint256 c0 = carol.balance;
        vm.expectEmit(address(m));
        emit IMarket.Frozen(IMarket.FreezeReason.Silent, up, down);
        vm.expectEmit(address(m));
        emit IMarket.Refunded(id, carol, MIN_MINT, IMarket.RefundReason.Unmatured);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(carol.balance - c0, MIN_MINT);
        // holders exit at the frozen NAV
        _redeem(m, alice, UP, _shares(m, UP, alice));
        _exec(m);
        assertEq(_shares(m, UP, alice), 0);
    }

    /// V2F-06 / V2F-15: the keeper's touch at day 6 (two writes) matures the dust ticket, and the market never
    /// freezes.
    function test_touchBeforeDeadlineAvertsSilentFreeze() public {
        uint256 id = _mint(m, carol, UP, MIN_MINT);
        _warp(6 days);
        IMarket.Work memory w = m.needsWork();
        assertTrue(w.barrier != 0 && !w.silent && !w.readingReady);
        pool.touch();
        _warp(1);
        pool.touch();
        w = m.needsWork();
        assertTrue(w.readingReady);
        _warp(1 days);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        assertGt(_shares(m, UP, carol), 0);
        assertTrue(!m.matured(id));
        assertEq(m.needsWork().barrier, 0);
    }

    /// A quiet Sunset market freezes Silent at retireTime + MAX_WAIT; one write pair after the latch freezes it
    /// Retired instead (V2F-06's touch right after retire()).
    function test_quietSunsetFreezesSilentUnlessTouched() public {
        registry.setRetired(address(m), true);
        m.retire();
        uint256 snap = vm.snapshotState();
        _warp(MAX_WAIT);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        vm.revertToState(snap);
        _warp(1);
        pool.touch();
        _warp(1);
        pool.touch();
        vm.expectEmit(true, false, false, false, address(m));
        emit IMarket.Frozen(IMarket.FreezeReason.Retired, 0, 0);
        vm.prank(keeper);
        m.poke();
    }

    /// A due ticket is never forced: maturity wins over the deadline when both hold.
    function test_maturedTicketExecutesNormallyPastDeadline() public {
        _mint(m, carol, UP, MIN_MINT);
        _warp(MAX_WAIT + 1);
        pool.touch();
        _warp(1);
        pool.touch();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        assertGt(_shares(m, UP, carol), 0);
    }
}
