// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// C3a review, lens B (core.md §4.6, design v3 §5).
///
/// B1: a loss-run freeze, once due, settles every ticket committed by that moment on its own target: a proven one
/// fills, a Lost one settles ForcedLost with the forfeit, one that can still be proven is waited for (and one past its
/// window with no later reading waits for one, like any Pending ticket). Only then does the market freeze, and tickets
/// committed after the moment settle Forced at the frozen NAV, so no commit extends the wait. The review's
/// sacrificial-head PoC (a tiny Lost head bought a forfeit-free option on a 50 ETH ticket behind it) is inverted here.
///
/// verify-f1: a ForcedLost redeem settles as a Lost one, so it exits at the frozen NAV, never the last applied one
/// (VF1-1, the PoC inverted); neither it nor a ticket committed after the due moment beats the frozen NAV (VF1-4); a
/// sole withholder's choice among the remaining targets is a disclosed residual, a forfeit per drop (VF1-2).
///
/// B2: the retire barrier's reading pays its poster one proof fee from the market's burn share (capped at it; a
/// rejected poster's stays in burn), collectFees keeps that much back until Frozen, and a lost freeze reading re-latches
/// at the lost barrier plus PROOF_WINDOW, whoever executes when. The review's relatch PoC is inverted here.
contract MarketFreezeDueTest is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;
    address internal eve = makeAddr("eve");
    address internal dave = makeAddr("dave");

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
        vm.deal(eve, 1_000 ether);
        vm.deal(dave, 100 ether);
    }

    function _forfeit(uint256 x) internal pure returns (uint256) {
        return (x * 200 + 9_999) / 10_000;
    }

    // ───────────────────────────── B1 ─────────────────────────────

    /// The PoC inverted. Eve commits a tiny C1, then a 50 ETH C2, and withholds C1's target. C1's loss makes the freeze
    /// due and C1 settles ForcedLost; C2 is not refunded whole: it waits for its own target, then fills on it if anyone
    /// posts it, or settles ForcedLost with a 1 ETH forfeit if nobody does.
    function test_sacrificialHeadNoLongerFreesTheTicketBehind() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        uint256 before = eve.balance;
        uint256 c1 = _mintV4(m, eve, UP, 0.001 ether);
        vm.warp(t1 + 5);
        uint256 c2 = _mintV4(m, eve, UP, 50 ether);
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 5000);
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(c1, _forfeit(0.001 ether) + FEE, 0, FEE);
        _exec(m);
        // C1 settled ForcedLost; the freeze is due but C2's target can still be proven (until t1 + 126): it waits
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "not frozen over a provable ticket");
        assertEq(m.state().lastLossAt, t1 + 125, "due from this moment");
        (, bool pending) = m.ticket(c2);
        assertTrue(pending, "C2 waits for its own target");
        uint256 snap = vm.snapshotState();

        // unfavourable for C2: its target stays unposted past its window, so it is Lost and forfeits like C1
        vm.warp(t1 + 126);
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(c2, _forfeit(50 ether) + FEE, 0, FEE);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        uint256 cost = before - eve.balance;
        assertEq(cost, 2 * uint256(FEE) + _forfeit(0.001 ether) + _forfeit(50 ether), "the 50 ETH ticket forfeits too");
        assertGe(cost, 1 ether, "dropping it costs 2% of it");
        assertTrue(_solvent(m));

        // favourable for C2: anyone posts its target, and it fills on it before the market freezes
        vm.revertToState(snap);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(t1 + 6), 900, dave);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        IMarket.Execution memory e = _executionOf(c2);
        assertFalse(e.forced, "a Normal fill");
        assertEq(e.readingTime, t1 + 6);
        assertEq(m.owed(dave), FEE, "its poster earns its fee");
        assertGt(_shares(m, UP, eve), 0);
        assertTrue(_solvent(m));
    }

    /// freezeDue() (C3a, for the app and the keeper): false through the run, true from the Lost that takes it to
    /// MAX_WAIT while the freeze still waits on a provable ticket (status() still Active), false once Frozen.
    function test_freezeDueView() public {
        assertFalse(m.freezeDue());
        uint256 runStart = _matureLossRun(m, carol);
        assertFalse(m.freezeDue(), "one loss short of MAX_WAIT");
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, eve, UP, 0.001 ether);
        vm.warp(t1 + 5);
        _mintV4(m, eve, UP, 1 ether);
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 5000);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        assertTrue(m.freezeDue(), "due while the second ticket waits for its target");
        vm.warp(t1 + 126);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertFalse(m.freezeDue(), "done");
    }

    /// The same option with the withholder posting only readings older than C2's target, so that C2's target is past
    /// its window with no later reading: C2 is then Pending, not Lost, and it waits as any Pending ticket does (never
    /// Forced at the bound). The first later reading anyone posts makes it Lost: ForcedLost, forfeit included. Only a
    /// week with no reading at all (MAX_WAIT, as everywhere) settles it Forced without a forfeit.
    function test_aPastWindowTargetWithNoLaterReadingWaitsForOne() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, eve, UP, 0.001 ether);
        vm.warp(t1 + 5);
        uint256 c2 = _mintV4(m, eve, UP, 50 ether);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 2), 1000); // later than C1's target, earlier than C2's
        vm.warp(t1 + 130);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        (, bool pending) = m.ticket(c2);
        assertTrue(pending, "not Forced at the window's end");
        vm.warp(t1 + 1 days);
        _exec(m);
        (, pending) = m.ticket(c2);
        assertTrue(pending, "still waiting: nobody posted anything later");
        uint256 snap = vm.snapshotState();

        // the keeper's unblock chore posts a fresh reading: C2 is Lost and forfeits
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        uint256 burn0 = m.state().accruedBurn;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.state().accruedBurn, burn0 + _forfeit(50 ether) + FEE);

        // the backstop: a week with no reading at all freezes Silent, and C2 then settles Forced (no forfeit)
        vm.revertToState(snap);
        vm.warp(t1 + 5 + MAX_WAIT);
        uint256 bal = eve.balance;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(eve.balance, bal + 50 ether + FEE, "Pending-Silent: gross and fee back");
    }

    /// Commits after the freeze fell due never extend the wait: the market freezes once the tickets committed by then
    /// are settled, and the later ones settle Forced at the frozen NAV (a mint's gross and fee back, a redeem at the
    /// frozen NAV with its fee credited back), even when their own targets are proven.
    function test_laterCommitsNeverExtendTheWait() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether); // its target withheld
        vm.warp(t1 + 100);
        uint256 c2 = _mintV4(m, bob, DOWN, 0.01 ether); // target t1 + 101, provable until t1 + 221
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m); // the freeze falls due at t1 + 125
        uint256 due = m.state().lastLossAt;
        assertEq(due, t1 + 125);
        vm.warp(t1 + 130);
        uint256 balA = alice.balance;
        uint256 c3 = _mintV4(m, alice, UP, 0.02 ether);
        uint256 c4 = _redeemV4(m, alice, UP, 1e15);
        vm.warp(t1 + 150);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 101), 1010); // C2's target
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 131), 1020); // C3's and C4's: never applies
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen), "frozen once C2 settled, before C3's window ends");
        assertEq(m.state().lastTime, t1 + 101, "the frozen NAV is C2's reading");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertFalse(_execution(logs, c2).forced, "C2 filled on its own target");
        assertTrue(_execution(logs, c4).forced, "C4 Forced at the frozen NAV");
        assertTrue(_refunded(logs, c3, IMarket.RefundReason.Unmatured), "C3 refunded");
        assertEq(alice.balance, balA - FEE + _execution(logs, c4).net, "C3's gross and fee back, C4's payout");
        assertEq(m.owed(alice), FEE, "C4's fee credited back");
        assertTrue(_solvent(m));
        assertEq(m.state().escrow, 0);
    }

    /// The wait is bounded by one proof window after the freeze fell due: a ticket committed in that very second (after
    /// the call that made it due) is waited for until its target's window closes, and no longer.
    function test_theWaitEndsOneProofWindowAfterTheFreezeFellDue() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether);
        vm.warp(t1 + 125);
        uint256 d = block.timestamp;
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(d - 1), 1000);
        // a pending ticket keeps the queue open across the trigger so the freeze is due but not yet done
        uint256 c2 = _mintV4(m, bob, DOWN, 0.01 ether); // committed at d, before the execute: target d + 1
        _exec(m);
        assertEq(m.state().lastLossAt, d);
        uint256 c3 = _mintV4(m, alice, DOWN, 0.01 ether); // also committed at d, after it: target d + 1
        vm.warp(d + 120);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(d + 119), 1000);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "d + 1 can still be proven");
        vm.warp(d + 121);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen), "one proof window after the freeze fell due");
        (, bool p2) = m.ticket(c2);
        (, bool p3) = m.ticket(c3);
        assertFalse(p2 || p3);
        assertTrue(_solvent(m));
    }

    /// needsWork: with the freeze due and every ticket committed by then settled or matured, the next advance freezes
    /// (silent), as a budget-1 execute that applies the last target shows.
    function test_needsWorkFlagsADueFreeze() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether);
        vm.warp(t1 + 5);
        _mintV4(m, bob, DOWN, 0.01 ether);
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 6), 1010);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        vm.prank(keeper);
        IMarket.Progress memory p = m.execute(1, keeper); // C1 ForcedLost, then C2's target applies
        assertTrue(p.more);
        IMarket.Work memory w = m.needsWork();
        assertTrue(w.executable && w.silent);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
    }

    /// In Sunset, a post-latch ticket committed before the freeze fell due waits on the retire barrier; once due, a Lost
    /// retire barrier freezes the market (no re-latch), and the post-latch ticket settles Forced at the frozen NAV.
    function test_aLostRetireBarrierFreezesOnceDue() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether);
        registry.setRetired(address(m), true);
        vm.warp(t1 + 10);
        m.retire();
        vm.warp(t1 + 15);
        uint256 post = _redeemV4(m, alice, UP, 1e15);
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset), "waits for the freeze reading (t1 + 11)");
        vm.warp(t1 + 135);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IMarket.Relatched.selector, "no re-latch once due");
            assertTrue(logs[i].topics[0] != IMarket.Forfeited.selector, "the freeze reading is no ticket's own");
        }
        assertTrue(_execution(logs, post).forced);
    }

    // ───────────────────────────── B2 ─────────────────────────────

    /// The freeze reading pays its poster one proof fee from the burn share, on top of the fees of the tickets it
    /// matures (here one, committed in the latch's second).
    function test_freezeReadingPaysItsPoster() public {
        registry.setRetired(address(m), true);
        _warp(5);
        uint256 r = block.timestamp;
        m.retire();
        _redeemV4(m, alice, UP, 1e15); // in the latch's second: matured by the freeze reading
        uint256 burn0 = m.state().accruedBurn;
        assertGe(burn0, FEE);
        vm.warp(r + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(r + 1), 1100, dave);
        vm.recordLogs();
        vm.expectEmit(address(m));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IMarket.ProofFeesPaid(uint40(r + 1), dave, 1, 2 * uint256(FEE));
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.owed(dave), 2 * uint256(FEE), "its ticket's fee and the barrier's");
        IMarket.FeeSplit memory fs = _splitOf(vm.getRecordedLogs());
        assertEq(m.state().accruedBurn, burn0 - FEE + fs.burn + fs.bountyShare - fs.executorBounty + fs.mechToBurn);
        assertTrue(_solvent(m));
    }

    /// The barrier's fee is capped at the burn share the market holds, and a rejected poster's stays in burn.
    function test_barrierFeeIsCappedAndARejectedPosterGetsNone() public {
        registry.setRetired(address(m), true);
        _warp(5);
        uint256 r = block.timestamp;
        m.retire();
        uint256 snap = vm.snapshotState();
        // accrued burn below one proof fee: the poster gets what there is
        _setAccruedBurn(FEE / 3);
        vm.warp(r + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(r + 1), 1100, dave);
        _exec(m);
        assertEq(m.owed(dave), FEE / 3);
        assertEq(m.state().accruedBurn, 0, "never more than the burn share held");
        assertTrue(_solvent(m));
        // a rejected poster (the market itself): nothing moves
        vm.revertToState(snap);
        uint256 burn0 = m.state().accruedBurn;
        uint256 owed0 = m.state().totalOwed;
        vm.warp(r + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(r + 1), 1100, address(m));
        vm.expectEmit(address(m));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IMarket.ProofFeesPaid(uint40(r + 1), address(m), 0, 0);
        _exec(m);
        assertEq(m.state().accruedBurn, burn0);
        assertEq(m.state().totalOwed, owed0);
    }

    /// The relatch PoC inverted. Eve withholds the freeze reading R + 1 and waits for a moment she likes. The re-latch
    /// is R + 120 (target R + 121) whenever anyone executes: at R + 200 or at R + 230 the same second, so she picks no
    /// moment, and the reading of R + 121 freezes the market and pays its poster.
    function test_relatchIsFixedByTheLostBarrierAndPaysItsPoster() public {
        _mintV4(m, eve, UP, 10 ether);
        _postTarget(oracle, block.timestamp, 1000);
        _exec(m);
        registry.setRetired(address(m), true);
        vm.warp(block.timestamp + 5);
        uint256 r = block.timestamp;
        m.retire();
        uint256 snap = vm.snapshotState();
        for (uint256 i; i < 2; ++i) {
            vm.revertToState(snap);
            vm.warp(r + 200 + 30 * i); // eve's chosen moment
            // forge-lint: disable-next-line(unsafe-typecast)
            _postBy(oracle, uint32(block.timestamp - 1), 3000, eve);
            vm.expectEmit(address(m));
            // forge-lint: disable-next-line(unsafe-typecast)
            emit IMarket.Relatched(uint40(r + 120), 0);
            vm.prank(eve);
            m.execute(1, eve);
            assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
            assertEq(m.needsWork().barrier, r + 120);
        }
        // a third-party prover posts R + 121 at its true price and earns the barrier's fee
        uint256 burn0 = m.state().accruedBurn;
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(r + 121), 1200, dave);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.state().lastTime, r + 121, "frozen at the fixed second's reading, not at eve's moment");
        assertEq(m.state().lastTickWad, 1200e18);
        assertEq(m.owed(dave), FEE, "the re-latched reading's poster is paid");
        assertEq(m.state().accruedBurn, burn0 - FEE);
    }

    /// A late advance steps through every re-latch second already lost, one PROOF_WINDOW at a time, to the first one
    /// that is not; a posted one stops the walk and freezes the market at it.
    function test_aLateAdvanceStepsThroughLostRelatchSeconds() public {
        registry.setRetired(address(m), true);
        _warp(5);
        uint256 r = block.timestamp;
        m.retire();
        uint256 snap = vm.snapshotState();
        vm.warp(r + 500);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IMarket.Relatched.selector) {
                (uint40 t,) = abi.decode(logs[i].data, (uint40, uint16));
                assertEq(t, r + 120 * (++n), "one proof window per step");
            }
        }
        assertEq(n, 4, "R + 120, + 240, + 360 lost; R + 480 still provable");
        assertEq(m.needsWork().barrier, r + 480);
        // a third party had posted R + 241: the walk stops there
        vm.revertToState(snap);
        vm.warp(r + 300);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(r + 241), 1300, dave);
        vm.warp(r + 500);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.state().lastTime, r + 241);
        assertEq(m.owed(dave), FEE);
    }

    /// collectFees keeps one proof fee of the burn share on a V4 market until it is Frozen; needsWork reports what it
    /// would send.
    function test_collectFeesKeepsOneProofFeeUntilFrozen() public {
        uint256 a0 = m.state().accruedBurn;
        assertGt(a0, FEE);
        assertEq(m.needsWork().accruedBurn, a0 - FEE);
        uint256 vault0 = address(burnVault).balance;
        assertEq(m.collectFees(), a0 - FEE);
        assertEq(address(burnVault).balance, vault0 + a0 - FEE);
        assertEq(m.state().accruedBurn, FEE);
        assertEq(m.collectFees(), 0, "the reserve stays");
        assertEq(m.needsWork().accruedBurn, 0);
        // frozen (no proofs for a week): everything goes
        _mintV4(m, carol, UP, 0.01 ether);
        vm.warp(block.timestamp + MAX_WAIT + 1);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.collectFees(), FEE);
        assertEq(m.state().accruedBurn, 0);
    }

    // ───────────────────────────── verify-f1 (VF1-1, VF1-2, VF1-4) ─────────────────────────────

    /// The set-up of verify-f1's PoCs: eve holds 5 ETH of UP, then a loss run is brought to the brink of its freeze and
    /// carol's 0.001 ETH mint at t1 is the loss that makes it due (its target withheld).
    function _vf1() internal returns (uint256 t1) {
        _mintV4(m, eve, UP, 5 ether);
        _postTarget(oracle, block.timestamp, 1000);
        _exec(m);
        uint256 runStart = _matureLossRun(m, carol);
        t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether);
    }

    /// Everything `who` holds here: its balance, what it is owed and its UP shares at the market's payout (the frozen
    /// NAV once Frozen).
    function _wealth(address who) internal view returns (uint256) {
        return who.balance + m.owed(who) + m.accountSnapshot(who).upPayout;
    }

    /// VF1-1, verify-f1's PoC inverted. Eve redeems all her UP before the due moment and withholds her own target while
    /// dave's later target, a 1% move against UP at 100x, is posted. Her redeem used to settle ForcedLost at the last
    /// applied NAV, escaping the move for the 2% forfeit, over 1 ETH better than posting her own target. Now it settles
    /// as a Lost redeem: the slice goes to burn and the rest of her shares come back to exit at the frozen NAV, so
    /// withholding pays less than posting.
    function test_forcedLostRedeemNoLongerEscapesTheMove() public {
        uint256 t1 = _vf1();
        vm.warp(t1 + 5);
        uint256 sh = _shares(m, UP, eve);
        uint256 r = _redeemV4(m, eve, UP, sh);
        vm.warp(t1 + 10);
        _mintV4(m, dave, DOWN, 0.01 ether); // an honest ticket behind her
        uint256 snap = vm.snapshotState();

        // withheld: eve's target t1 + 6 is never posted; dave's t1 + 11 is, at tick 1100 (UP loses)
        vm.warp(t1 + 130);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 11), 1100);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertTrue(_refunded(vm.getRecordedLogs(), r, IMarket.RefundReason.Unmatured), "ForcedLost: her shares back");
        assertEq(_shares(m, UP, eve), sh - _forfeit(sh), "less the 2% slice");
        uint256 withheld = _wealth(eve);
        uint256 kept = m.accountSnapshot(eve).upPayout;

        // honest: her own target is posted at the true price
        vm.revertToState(snap);
        vm.warp(t1 + 20);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 6), 1100);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 11), 1100);
        vm.warp(t1 + 130);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(_shares(m, UP, eve), 0, "her redeem filled on its own target");
        uint256 honest = _wealth(eve);
        assertLt(withheld, honest, "withholding her own target pays less than posting it");
        assertGt(honest - withheld, kept / 100, "by about the 2% forfeit of what she kept");
    }

    /// VF1-4: a ForcedLost redeem never beats the frozen NAV. Whatever the price dave's target applies and whatever part
    /// of her UP eve commits, withholding her target leaves her no better off than never committing and exiting at the
    /// frozen NAV with everyone else: worse by the forfeit and the proof fee.
    function testFuzz_forcedLostRedeemNeverBeatsTheFrozenNav(int24 tick, uint256 pct) public {
        tick = int24(bound(tick, 900, 1100));
        pct = bound(pct, 1, 100);
        uint256 t1 = _vf1();
        vm.warp(t1 + 5);
        uint256 snap = vm.snapshotState();
        uint256 sh = _shares(m, UP, eve) * pct / 100;
        uint256[2] memory wealth;
        for (uint256 branch; branch < 2; ++branch) {
            if (branch == 1) vm.revertToState(snap);
            vm.warp(t1 + 5);
            if (branch == 0) _redeemV4(m, eve, UP, sh); // withheld below: ForcedLost
            vm.warp(t1 + 10);
            _mintV4(m, dave, DOWN, 0.01 ether);
            vm.warp(t1 + 130);
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(oracle, uint32(t1 + 11), tick);
            _exec(m);
            assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
            assertTrue(_solvent(m));
            wealth[branch] = _wealth(eve);
        }
        assertLe(wealth[0] + FEE, wealth[1], "the ForcedLost redeem never beats holding to the frozen NAV");
    }

    /// VF1-4: a ticket committed after the due moment never beats the frozen NAV either. Alice's redeem, committed
    /// once the freeze is due, settles Forced at the frozen NAV with its fee back, exactly what a Frozen commit of the
    /// same shares gets afterwards, whatever price its own target (never applied) carries.
    function testFuzz_postDueTargetNeverBeatsTheFrozenNav(int24 tick) public {
        tick = int24(bound(tick, 500, 1500));
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether); // its target withheld
        vm.warp(t1 + 100);
        _mintV4(m, bob, DOWN, 0.01 ether); // target t1 + 101, provable until t1 + 221
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m); // the freeze falls due at t1 + 125
        assertTrue(m.freezeDue());
        vm.warp(t1 + 130);
        uint256 snap = vm.snapshotState();
        uint256 sh = _shares(m, UP, alice) / 4;
        uint256 c4 = _redeemV4(m, alice, UP, sh); // after the due moment: target t1 + 131
        vm.warp(t1 + 150);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 101), 1010); // bob's target
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 131), tick); // alice's: never applies
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        IMarket.Execution memory e = _execution(vm.getRecordedLogs(), c4);
        assertTrue(e.forced, "Forced at the frozen NAV");
        assertEq(m.owed(alice), FEE, "its fee back");

        // the same shares by a Frozen commit after the freeze
        vm.revertToState(snap);
        vm.warp(t1 + 150);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 101), 1010);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        uint256 c5 = _redeemV4(m, alice, UP, sh);
        vm.recordLogs();
        _exec(m);
        assertEq(e.net, _execution(vm.getRecordedLogs(), c5).net, "exactly the frozen NAV's payout");
    }

    /// VF1-2, a disclosed residual with no contract fix (core.md §4.6, the design's §13, docs checklist G2): while a
    /// freeze is due, a sole poster sees the prices of the tickets the freeze waits for and can choose which of them
    /// sets the frozen NAV, by posting one and letting the others go Lost. Each price it drops costs the ticket behind
    /// it the forfeit; the keeper posts every target committed by the due moment and pages on any miss.
    function test_soleWithholderChoosesTheFrozenNavAtAForfeitPerDrop() public {
        uint256 t1 = _vf1();
        uint256[3] memory id;
        vm.warp(t1 + 10);
        id[0] = _mintV4(m, eve, DOWN, 0.001 ether); // target t1 + 11
        vm.warp(t1 + 50);
        id[1] = _mintV4(m, eve, DOWN, 0.001 ether); // target t1 + 51
        vm.warp(t1 + 90);
        id[2] = _mintV4(m, eve, DOWN, 0.001 ether); // target t1 + 91
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 124), 1000); // a later reading: carol's ticket is Lost
        _exec(m);
        assertTrue(m.freezeDue());
        int24[3] memory px = [int24(1050), int24(950), int24(1020)]; // UP wins when the tick falls
        uint256 snap = vm.snapshotState();
        uint256 best;
        uint256 worst = type(uint256).max;
        for (uint256 pick; pick < 3; ++pick) {
            vm.revertToState(snap);
            vm.warp(t1 + 92); // every price is known; the first window closes at t1 + 131
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(oracle, uint32([t1 + 11, t1 + 51, t1 + 91][pick]), px[pick]);
            vm.warp(t1 + 212);
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(oracle, uint32(t1 + 211), 1000); // makes the dropped ones Lost
            uint256 burn0 = m.state().accruedBurn;
            vm.recordLogs();
            _exec(m);
            assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
            Vm.Log[] memory logs = vm.getRecordedLogs();
            for (uint256 j; j < 3; ++j) {
                if (j != pick) {
                    assertTrue(_refunded(logs, id[j], IMarket.RefundReason.Unmatured), "dropped: ForcedLost");
                }
            }
            assertGe(m.state().accruedBurn - burn0, 2 * (_forfeit(0.001 ether) + FEE), "a forfeit per dropped price");
            uint256 v = m.accountSnapshot(eve).upPayout;
            if (v > best) best = v;
            if (v < worst) worst = v;
        }
        assertGt(best, worst, "the residual: the choice moves the frozen NAV");
    }

    /// VF1-4: needsWork reports retirable while a due freeze has nothing left to wait for (it used to return before
    /// reading it).
    function test_needsWorkReportsRetirableWhileAFreezeIsDue() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether);
        vm.warp(t1 + 5);
        _mintV4(m, bob, DOWN, 0.01 ether);
        vm.warp(t1 + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t1 + 6), 1010);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(block.timestamp - 1), 1000);
        vm.prank(keeper);
        m.execute(1, keeper);
        registry.setRetired(address(m), true);
        IMarket.Work memory w = m.needsWork();
        assertTrue(w.silent, "the due freeze");
        assertTrue(w.retirable, "and retirable");
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _executionOf(uint256 id) internal view returns (IMarket.Execution memory) {
        return _execution(vm.getRecordedLogs(), id);
    }

    function _execution(Vm.Log[] memory logs, uint256 id) internal view returns (IMarket.Execution memory e) {
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Executed.selector
                    && uint256(logs[i].topics[1]) == id
            ) {
                e = abi.decode(logs[i].data, (IMarket.Execution));
                seen = true;
            }
        }
        assertTrue(seen, "executed");
    }

    function _refunded(Vm.Log[] memory logs, uint256 id, IMarket.RefundReason why) internal view returns (bool) {
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Refunded.selector
                    && uint256(logs[i].topics[1]) == id
            ) {
                (, IMarket.RefundReason r) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                return r == why;
            }
        }
        return false;
    }

    function _splitOf(Vm.Log[] memory logs) internal view returns (IMarket.FeeSplit memory fs) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.FeesAccrued.selector) {
                IMarket.FeeSplit memory x = abi.decode(logs[i].data, (IMarket.FeeSplit));
                fs.burn += x.burn;
                fs.bountyShare += x.bountyShare;
                fs.executorBounty += x.executorBounty;
                fs.mechToBurn += x.mechToBurn;
            }
        }
    }

    /// accruedBurn is the low 128 bits of slot 5 (core.md §3.1); lowering it keeps I1.
    function _setAccruedBurn(uint256 x) internal {
        bytes32 slot = bytes32(uint256(5));
        uint256 w = uint256(vm.load(address(m), slot));
        vm.store(address(m), slot, bytes32((w & ~uint256(type(uint128).max)) | x));
    }
}
