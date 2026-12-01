// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 §5.3 "Loss" (I14) after the fix round: Pool losses are per ticket (O-8). A barrier whose own anchor is
/// overwritten before its pair is applied or secured is refunded whole, fee-free and bounty-free, on its own, with its
/// own Refunded(ReadingLost); the next ticket is checked on its own anchor and fills on its own pair. A commit into a
/// waiting queue secures the maturing pairs already stored for it (V2F-17), so no outage of the ring can drop a stored
/// reading from the path of a later ticket. A lost retire pair re-latches the retire barrier, so the move merges into
/// the next pair and a latch-second mint behind it fills there (fix round 3; before, the market froze unpaid and the
/// mint refunded Unmatured, V2F-10). Rings of 4 and 8 slots make losses cheap to reach.
contract MarketLostTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    function _setUpRing(uint16 cardinality, uint256 each) internal {
        _deployCore();
        pool = _newPool(0, cardinality);
        m = _listPool(pool, true);
        _openBoth(m, pool, each);
    }

    /// `n` plain writes, one per second.
    function _writes(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            _warp(1);
            pool.touch();
        }
    }

    // ───────────────────────────── F1 and V2F-17: a stored reading never leaves a later ticket's path ─────────────

    /// Regression for review 2's F1 (PriorF1.t.sol::test_F1_refundRunReexposesReadyRedeemToPushedMove). T1, a dust UP
    /// mint, heads the queue; bob commits T2, a full DOWN redeem, after T1's pair is stored, so his commit secures T1's
    /// reading; T2's own pair is then stored at the base. alice, the UP holder, holds a +100 push across a second
    /// boundary while overwriting T1's anchor, then pokes. bob exits exactly as a prompt keeper would have paid him:
    /// T1 fills on its secured reading, T2 on its own pair, and the pushed pair applies only after he is out. Under the
    /// old refund run bob got his shares back and DOWN paid the push (63% of his exit).
    function test_F1_readyRedeemExitsOnItsOwnPairThroughAnOutage() public {
        _setUpRing(8, 10 ether);
        uint256 bobShares = _shares(m, DOWN, bob);
        uint256 t1 = _mint(m, carol, UP, 0.001 ether);
        (IMarket.Ticket memory tk1,) = m.ticket(t1);
        _writes(2); // T1's pair (w1, w2) is stored at the base
        _warp(1);
        uint256 t2 = _redeem(m, bob, DOWN, bobShares); // secures T1's reading
        (IMarket.Ticket memory tk2,) = m.ticket(t2);
        _writes(2); // T2's pair (w3, w4) at the base
        uint256 snap = vm.snapshotState();

        uint256 b0 = bob.balance;
        _exec(m);
        uint256 promptPayout = bob.balance - b0;
        assertGt(promptPayout, 9.4 ether, "prompt exit ~ 9.45 ETH");

        vm.revertToState(snap);
        _writes(2); // w5, w6
        _warp(1);
        pool.swap(100); // w7 records tick 0; the tick is now +100
        _warp(1);
        pool.touch(); // w8 = T_end(w7) = +100, on T1's anchor index
        (uint32 tsK1,,,) = pool.observations(tk1.anchor);
        assertGt(tsK1, tk1.commitTime, "T1's anchor is overwritten (its reading is secured)");
        (uint32 tsK2,,,) = pool.observations(tk2.anchor);
        assertLe(tsK2, tk2.commitTime, "T2's anchor intact");

        b0 = bob.balance;
        vm.recordLogs();
        vm.prank(alice);
        m.poke();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(bob.balance - b0, promptPayout, "bob exits at the prompt NAV");
        assertEq(_shares(m, DOWN, bob), 0, "no shares handed back");
        assertEq(_reason(logs, t1), -1, "T1 filled on its secured reading");
        assertEq(_reason(logs, t2), -1, "T2 filled on its own pair");
        assertEq(_lostCount(logs), 0, "nothing refunded ReadingLost");
        assertTrue(_solvent(m));
    }

    /// V2F-17's own scenario on an 8-slot ring. T1 (a dust UP mint) matures on a pair reading +50 ticks; T2 (a large UP
    /// redeem) commits after that pair is stored, which secures it, and matures on a pair back at the base. Executed
    /// promptly, T2 runs base -> +50 -> base. Left alone until T1's anchor is overwritten, it runs the same path: no
    /// executor can make it skip the +50 reading (about 18% more), and nobody is refunded.
    function test_laterTicketKeepsTheHeadsReadingThroughAnOutage() public {
        _setUpRing(8, 10 ether);
        uint256 sh = _shares(m, UP, alice);
        uint256 t1 = _mint(m, carol, UP, 0.001 ether);
        _warp(1);
        pool.swap(50); // w1: T_end = 50
        _warp(1);
        pool.touch(); // w2: T1's pair is stored
        _warp(1);
        uint256 t2 = _redeem(m, alice, UP, sh); // secures T1's +50 reading
        _warp(1);
        pool.swap(0); // w3: T_end = 0
        _warp(1);
        pool.touch(); // w4: T2's pair is stored
        uint256 snap = vm.snapshotState();

        uint256 a0 = alice.balance;
        _exec(m);
        uint256 promptPayout = alice.balance - a0;
        assertGt(promptPayout, 0);

        vm.revertToState(snap);
        _writes(4); // w5..w8: T1's anchor is overwritten; its reading was secured
        vm.recordLogs();
        a0 = alice.balance;
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(alice.balance - a0, promptPayout, "the same path, the same exit");
        assertEq(_reason(logs, t1), -1);
        assertEq(_reason(logs, t2), -1);
        assertTrue(_solvent(m));
    }

    /// A secured reading outlives any number of ring overwrites: T1's pair is secured by T2's commit, the ring then
    /// turns twice, and T1 still fills on it (its readingTime is its own pair's older write). T2, whose own anchor went
    /// with the ring, is refunded on its own.
    function test_securedReadingSurvivesTheRing() public {
        _setUpRing(4, 1 ether);
        uint256 t1 = _mint(m, carol, UP, 0.01 ether);
        _warp(1);
        pool.swap(30);
        uint32 aTs = uint32(block.timestamp); // T1's maturing write
        _warp(1);
        pool.touch();
        _warp(1);
        uint256 t2 = _mint(m, bob, DOWN, 0.01 ether); // secures T1
        _writes(8);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_reason(logs, t1), -1, "T1 filled");
        assertEq(_readingTime(logs, t1), aTs, "on its own secured pair");
        assertEq(_reason(logs, t2), int256(uint256(uint8(IMarket.RefundReason.ReadingLost))), "T2 refunded alone");
        assertTrue(_solvent(m));
    }

    // ───────────────────────────── per-ticket refunds (O-8) ─────────────────────────────

    /// T1 is still Pending when T2 commits one write later, so nothing is secured. The ring then overwrites T1's anchor
    /// and not T2's: T1 is refunded on its own, and T2, whose own pair is intact and Ready, fills on that pair.
    function test_lostHeadRefundsAloneAndTheNextFillsOnItsOwnPair() public {
        _setUpRing(4, 1 ether);
        uint256 t1 = _mint(m, carol, UP, 0.01 ether);
        _warp(1);
        pool.touch(); // w1: T1's maturing write, its pair still Pending
        uint256 t2 = _mint(m, bob, UP, 0.02 ether); // T2's anchor is w1
        _warp(1);
        pool.swap(20);
        uint32 t2a = uint32(block.timestamp); // w2: T2's maturing write (T1's pair is (w1, w2))
        _warp(1);
        pool.touch(); // w3
        _warp(1);
        pool.touch(); // w4: on T1's anchor index; T2's anchor (w1) is intact until w5
        uint256 c0 = carol.balance;
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_reason(logs, t1), int256(uint256(uint8(IMarket.RefundReason.ReadingLost))));
        assertEq(carol.balance - c0, 0.01 ether, "T1's gross back, fee-free");
        assertEq(_reason(logs, t2), -1, "T2 fills");
        assertEq(_readingTime(logs, t2), t2a, "on its own pair");
        assertEq(_lostCount(logs), 1, "one refund, one event");
        assertTrue(_solvent(m));
    }

    /// Lost tickets refund one by one, each with its own event, across split budgets. A ticket committed after the loss
    /// happened (before anyone noticed) is checked on its own anchor and fills on its own pair: no run sweeps it
    /// (review 2, oracle Low: LossRun.t.sol::test_lateCommitBeforeDetectionIsSwept).
    function test_lostTicketsRefundEachOnItsOwnAcrossSplitBudgets() public {
        _setUpRing(4, 1 ether);
        uint256 first = _mint(m, carol, UP, 0.01 ether);
        for (uint256 i; i < 4; ++i) {
            _mint(m, carol, DOWN, 0.01 ether);
        }
        _writes(4); // the five share one anchor, now overwritten
        assertTrue(m.needsWork().lost, "the loss is visible");
        uint256 late = _mint(m, bob, UP, 0.01 ether); // after the loss, before anyone acts on it
        uint256 c0 = carol.balance;
        vm.recordLogs();
        vm.prank(keeper);
        IMarket.Progress memory p = m.execute(2, keeper);
        assertTrue(p.more);
        assertEq(p.tickets, 2);
        assertEq(_lostCount(vm.getRecordedLogs()), 2, "each refund its own event");
        vm.prank(keeper);
        m.execute(2, keeper);
        vm.prank(keeper);
        m.execute(1, keeper);
        assertEq(carol.balance - c0, 0.05 ether);
        (uint64 head,) = m.queue();
        assertEq(head, late, "only the late ticket waits");
        uint256 b0 = _shares(m, UP, bob);
        _pair(pool, 0);
        vm.recordLogs();
        _exec(m);
        assertEq(_reason(vm.getRecordedLogs(), late), -1, "the late ticket fills on its own pair");
        assertGt(_shares(m, UP, bob), b0);
        (, bool firstPending) = m.ticket(first);
        assertFalse(firstPending, "the lost head is settled");
        assertTrue(_solvent(m));
    }

    /// A lost redeem gets its shares back from custody; a lost mint its gross; neither pays a fee or a bounty, and
    /// needsWork reports the loss before anyone acts on it.
    function test_lostHeadRefundsMintAndRedeem() public {
        _setUpRing(4, 1 ether);
        uint256 sh = _shares(m, DOWN, bob);
        _redeem(m, bob, DOWN, sh / 2);
        _mint(m, carol, UP, 0.02 ether);
        _writes(4);
        IMarket.Work memory w = m.needsWork();
        assertTrue(w.lost);
        assertTrue(!w.executable);
        uint256 burn0 = m.state().accruedBurn;
        uint256 k0 = m.owed(keeper);
        uint256 c0 = carol.balance;
        _exec(m);
        assertEq(_shares(m, DOWN, bob), sh);
        assertEq(carol.balance - c0, 0.02 ether);
        assertEq(m.state().accruedBurn, burn0);
        assertEq(m.owed(keeper), k0);
        w = m.needsWork();
        assertTrue(!w.lost && !w.executable);
    }

    /// No hidden boundary (review 2, quality Low: SilentLossBoundary.t.sol). execute(0) on a market whose head is lost
    /// emits nothing and changes nothing; the loss is folded only from the head's own Refunded(ReadingLost), and a
    /// ticket committed in between fills on its own pair, as the indexer's fold says.
    function test_lossIsFoldedFromEachTicketsOwnEvent() public {
        _setUpRing(8, 1 ether);
        uint256 t1 = _mint(m, carol, UP, 0.01 ether);
        _writes(9); // T1's anchor is overwritten
        assertTrue(m.needsWork().lost);
        IMarket.State memory s0 = m.state();
        vm.recordLogs();
        vm.prank(keeper);
        IMarket.Progress memory p = m.execute(0, keeper);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].emitter != address(m), "no event");
        }
        assertTrue(p.more);
        assertEq(keccak256(abi.encode(m.state())), keccak256(abi.encode(s0)), "no state change");
        uint256 t2 = _mint(m, alice, UP, 0.01 ether);
        _writes(2);
        vm.recordLogs();
        _exec(m);
        logs = vm.getRecordedLogs();
        assertEq(_reason(logs, t1), int256(uint256(uint8(IMarket.RefundReason.ReadingLost))));
        assertEq(_reason(logs, t2), -1, "T2 executed on its own pair");
    }

    // ───────────────────────────── the retire barrier ─────────────────────────────

    /// The freeze pair itself is lost (fix round 3, oracle Medium): the market no longer freezes unpaid, which forgave
    /// the stored move. A poke re-latches the retire barrier at that moment (Relatched, pots unchanged), and the next
    /// pair freezes the market with the whole move since the last applied reading merged into it, exactly what
    /// applying the freeze pair in time pays while the price holds.
    function test_lostRetirePairRelatchesAndMergesTheMove() public {
        _setUpRing(4, 1 ether);
        registry.setRetired(address(m), true);
        m.retire();
        (uint256 up0, uint256 down0) = m.pots();
        _warp(1);
        pool.swap(500);
        uint256 snap = vm.snapshotState();
        // in time: the freeze pair reads +500
        _writes(1);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        (uint256 upPrompt, uint256 downPrompt) = m.pots();
        assertGt(upPrompt, up0, "the move paid UP");

        vm.revertToState(snap);
        _writes(3); // the ring turns past retireAnchor: the freeze pair is gone
        (uint16 newest,) = _index();
        vm.expectEmit(address(m));
        emit IMarket.Relatched(uint40(block.timestamp), newest);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset), "a lost freeze pair no longer freezes");
        (uint256 up1, uint256 down1) = m.pots();
        assertEq(up1, up0);
        assertEq(down1, down0);
        assertEq(m.needsWork().barrier, uint40(block.timestamp), "the barrier is the re-latch");
        _writes(2);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        (uint256 up2, uint256 down2) = m.pots();
        assertEq(up2, upPrompt, "the stored move is merged, never forgiven");
        assertEq(down2, downPrompt);
    }

    function _index() internal view returns (uint16 i, uint16 c) {
        return (pool.index(), pool.cardinality());
    }

    /// Sunset (review 2, oracle Low: LossRun.t.sol::test_sunsetLossSweepsPostLatchRedeems). retire() secures the
    /// pre-latch head's stored pair, so the ring overwriting its anchor loses nothing; and a post-latch redeem is never
    /// refunded ReadingLost: it waits for the retire barrier and settles at the frozen NAV.
    function test_postLatchRedeemSettlesAtTheFreezeNotReadingLost() public {
        _setUpRing(8, 1 ether);
        uint256 t1 = _mint(m, carol, UP, 0.01 ether);
        _writes(2); // T1's pair is stored
        _warp(1);
        registry.setRetired(address(m), true);
        m.retire(); // secures T1's reading
        uint256 sh = _shares(m, DOWN, bob);
        uint256 r = _redeem(m, bob, DOWN, sh / 2);
        _writes(6); // T1's anchor is overwritten; the retire pair is intact
        vm.recordLogs();
        uint256 b0 = bob.balance;
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(_reason(logs, t1), -1, "the pre-latch mint filled on its secured reading");
        assertEq(_reason(logs, r), -1, "the post-latch redeem settled at the frozen NAV");
        assertGt(bob.balance, b0);
        assertEq(_lostCount(logs), 0);
    }

    /// V2F-10: a mint committed in the latch's own second, before retire(), sits behind the retire barrier and fills
    /// at the freeze reading. Fix round 3: a lost retire pair re-latches instead of freezing, so the mint is no longer
    /// refunded Unmatured; it fills at the re-latched freeze reading, which was written after its commit.
    function test_latchSecondMintFillsAtTheRelatchedFreeze() public {
        _setUpRing(4, 1 ether);
        uint256 id = _mint(m, carol, UP, 0.01 ether);
        registry.setRetired(address(m), true);
        m.retire();
        (IMarket.Ticket memory t,) = m.ticket(id);
        assertEq(m.state().retireTime, t.commitTime); // the latch in the commit's own second
        uint256 snap = vm.snapshotState();

        // in time: the freeze reading matures the latch-second mint, which fills
        _pair(pool, 0);
        uint256 s0 = _shares(m, UP, carol);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertGt(_shares(m, UP, carol), s0);

        // lost: re-latched, then the next pair freezes and the mint fills there, never refunded
        vm.revertToState(snap);
        _writes(4);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
        _writes(2);
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(_reason(logs, id), -1, "the latch-second mint filled");
        assertGt(_shares(m, UP, carol), s0);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// -1 executed, a RefundReason, or -2 when the ticket did not settle in these logs.
    function _reason(Vm.Log[] memory logs, uint256 id) internal view returns (int256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            if (logs[i].topics[0] == IMarket.Executed.selector && uint256(logs[i].topics[1]) == id) return -1;
            if (logs[i].topics[0] == IMarket.Refunded.selector && uint256(logs[i].topics[1]) == id) {
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                return int256(uint256(uint8(why)));
            }
        }
        return -2;
    }

    function _readingTime(Vm.Log[] memory logs, uint256 id) internal view returns (uint40) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Executed.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            return abi.decode(logs[i].data, (IMarket.Execution)).readingTime;
        }
        revert("not executed");
    }

    function _lostCount(Vm.Log[] memory logs) internal view returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Refunded.selector) continue;
            (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
            if (why == IMarket.RefundReason.ReadingLost) ++n;
        }
    }
}
