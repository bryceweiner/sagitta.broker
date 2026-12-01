// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// C9 contracts review, "Lost discovered late" (Low; core.md §4.6). A V4 barrier whose target is Lost but which nobody
/// advanced past for MAX_WAIT used to start a loss run at its own time while lastLossAt was the block time, so one late
/// loss made the run's freeze due at once and settled the ticket ForcedLost; after a total prover outage longer than
/// MAX_WAIT, whoever acted first decided whether every queued ticket paid the forfeit (a poke: Silent, none; a post
/// first: ForcedLost, 2% each). Now a barrier that has waited MAX_WAIT freezes Silent whether its target is Pending or
/// Lost, recording no loss, and a loss run starts at the block time of its first loss, the clock lastLossAt and GAP
/// use, so a loss found late never counts the wait before it into the run.
contract MarketLateLossTest is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
    }

    function _count(Vm.Log[] memory logs, bytes32 sig) internal view returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == sig) ++n;
        }
    }

    function _freezeReason(Vm.Log[] memory logs) internal view returns (IMarket.FreezeReason why, bool found) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Frozen.selector) {
                (why,,) = abi.decode(logs[i].data, (IMarket.FreezeReason, uint256, uint256));
                found = true;
            }
        }
    }

    /// carol's mint at `c` whose target nobody posts, and a later reading posted 125 s on: its target is Lost.
    function _lostMint(uint256 gross) internal returns (uint256 c) {
        c = block.timestamp;
        _mintV4(m, carol, UP, gross);
        vm.warp(c + 125);
        _post(oracle, uint32(block.timestamp - 1), 1000);
    }

    /// A Lost found promptly: refunded less the forfeit, and its loss run starts now (the block time of the loss).
    function test_lostFoundPromptlyStartsARunAtItsBlockTime() public {
        _lostMint(0.01 ether);
        IMarket.Work memory w = m.needsWork();
        assertTrue(w.lost && !w.silent, "needsWork: lost");
        vm.recordLogs();
        _exec(m);
        assertEq(_count(vm.getRecordedLogs(), IMarket.Forfeited.selector), 1);
        IMarket.State memory st = m.state();
        assertEq(st.lastLossAt, block.timestamp);
        assertEq(st.cursor, block.timestamp, "the run starts at the loss's block time, not the barrier's");
        assertFalse(m.freezeDue());
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
    }

    /// The review's PoC inverted: the same single Lost, first advanced past a week after its commit, freezes the market
    /// Silent as a Pending barrier would, with no forfeit and no loss recorded; the mint gets its gross and fee back.
    function test_lostFoundAfterMaxWaitFreezesSilentWithoutForfeit() public {
        uint256 bal = carol.balance;
        uint256 c = _lostMint(0.01 ether);
        vm.warp(c + 7 days);
        IMarket.Work memory w = m.needsWork();
        assertTrue(w.silent && !w.lost, "needsWork: silent, as the advance acts");
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (IMarket.FreezeReason why, bool froze) = _freezeReason(logs);
        assertTrue(froze);
        assertEq(uint8(why), uint8(IMarket.FreezeReason.Silent));
        assertEq(_count(logs, IMarket.Forfeited.selector), 0, "no forfeit");
        assertEq(carol.balance, bal, "gross and proof fee back");
        assertEq(m.state().lastLossAt, 0, "no loss recorded");
        assertTrue(_solvent(m));
    }

    /// One second short of MAX_WAIT the barrier is Lost and settles as one, but its run starts now: one more loss
    /// within GAP does not make the freeze due (before C9 the run started at the commit second, so it did).
    function test_lostFoundJustBeforeMaxWaitStartsAFreshRun() public {
        uint256 c = _lostMint(0.01 ether);
        vm.warp(c + 7 days - 1);
        vm.recordLogs();
        _exec(m);
        assertEq(_count(vm.getRecordedLogs(), IMarket.Forfeited.selector), 1, "Lost, with its forfeit");
        assertEq(m.state().cursor, block.timestamp);
        // a second loss an hour later: the run is an hour old, nowhere near MAX_WAIT
        vm.warp(block.timestamp + 1 hours);
        _lostMint(0.01 ether);
        _exec(m);
        assertEq(m.state().lastLossAt, block.timestamp);
        assertFalse(m.freezeDue(), "two losses an hour apart never make a freeze due");
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
    }

    /// The review's outage PoC inverted: after a total prover outage longer than MAX_WAIT, a poke first and a post
    /// first end the same: Silent, no forfeit, the same balances.
    function test_outageOrderNoLongerPicksTheForfeit() public {
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 1 ether);
        vm.warp(c + 10);
        _mintV4(m, carol, DOWN, 1 ether);
        vm.warp(c + 7 days + 1);
        uint256 snap = vm.snapshotState();

        // a poke first
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory a = vm.getRecordedLogs();
        uint256 balA = carol.balance;
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));

        vm.revertToState(snap);
        // the first prover back posts a reading first: both targets are Lost now
        _post(oracle, uint32(block.timestamp - 1), 1000);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory b = vm.getRecordedLogs();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));

        (IMarket.FreezeReason whyA,) = _freezeReason(a);
        (IMarket.FreezeReason whyB,) = _freezeReason(b);
        assertEq(uint8(whyA), uint8(IMarket.FreezeReason.Silent));
        assertEq(uint8(whyB), uint8(IMarket.FreezeReason.Silent));
        assertEq(_count(a, IMarket.Forfeited.selector), 0);
        assertEq(_count(b, IMarket.Forfeited.selector), 0, "no forfeit either way");
        assertEq(carol.balance, balA, "the order picks nothing");
        assertEq(m.state().lastLossAt, 0);
    }

    /// Once a loss-run freeze is due, a ticket committed by then whose target goes Lost but which nobody advanced past
    /// for MAX_WAIT settles Forced with no forfeit, as a Pending one does, instead of ForcedLost.
    function test_dueFreezeTicketFoundLostAfterMaxWaitSettlesForced() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether); // its loss makes the freeze due
        vm.warp(t1 + 100);
        uint256 dave = _mintV4(m, bob, DOWN, 0.01 ether); // committed before the due moment, still provable then
        vm.warp(t1 + 130);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m);
        assertTrue(m.freezeDue(), "due");
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "waiting for bob's own target");
        (, bool pending) = m.ticket(dave);
        assertTrue(pending);
        // nobody advances for a week: bob's target is long Lost (a later reading exists)
        vm.warp(t1 + 100 + 7 days);
        uint256 bal = bob.balance;
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(_count(logs, IMarket.Forfeited.selector), 0, "Forced, not ForcedLost");
        assertEq(bob.balance, bal + 0.01 ether + FEE, "bob's gross and proof fee back");
    }

    /// A retire barrier whose freeze reading is Lost, first advanced past a week after the latch, freezes the market
    /// Silent with no re-latch and no loss recorded.
    function test_lostRetireBarrierAfterMaxWaitFreezesSilent() public {
        registry.setRetired(address(m), true);
        vm.warp(block.timestamp + 10);
        uint256 r = block.timestamp;
        m.retire();
        vm.warp(r + 150);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        vm.warp(r + 7 days);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (IMarket.FreezeReason why, bool froze) = _freezeReason(logs);
        assertTrue(froze);
        assertEq(uint8(why), uint8(IMarket.FreezeReason.Silent));
        assertEq(_count(logs, IMarket.Relatched.selector), 0, "no re-latch");
        assertEq(m.state().lastLossAt, 0, "no loss recorded");
    }

    /// Pool markets keep their rule (O-8): a ticket whose anchor was overwritten is refunded whole on its own whenever
    /// it is found, a week late included, and the market stays Active (a Pool loss proves the pool was written).
    function test_poolLostFoundAfterMaxWaitIsStillRefundedOnItsOwn() public {
        V3PoolMock pool = _newPool(0, 4);
        IMarketApi pm = _listPool(pool, true);
        _openBoth(pm, pool, 1 ether);
        uint256 bal = carol.balance;
        _mint(pm, carol, UP, 0.01 ether);
        for (uint256 i; i < 6; ++i) {
            _warp(1);
            pool.touch();
        }
        vm.warp(block.timestamp + 7 days);
        assertTrue(pm.needsWork().lost, "Lost");
        _exec(pm);
        assertEq(uint8(pm.status()), uint8(IMarket.Status.Active), "a Pool loss never freezes");
        assertEq(carol.balance, bal, "refunded whole");
    }
}
