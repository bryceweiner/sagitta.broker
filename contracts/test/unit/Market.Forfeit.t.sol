// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// W4 (C3; core.md §5.2-5.5, I49): the drop forfeit. A ticket settled because its own target was Lost gives its proof
/// fee and FORFEIT_BPS = 2% of its principal to accrued burn (a redeem's slice in shares, redeemed at the current NAV),
/// returns the rest to refundTo, credits no other account and lowers no other holder's NAV; ForcedLost at a loss-run
/// freeze too, a redeem exactly as a Lost one (VF1-1). Nothing else forfeits. Every row of the cherry-pick table (§5.3) is a case here.
contract MarketForfeitTest is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;
    address internal dave = makeAddr("dave");

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
        vm.deal(dave, 100 ether);
        _mintV4(m, carol, UP, 1 ether);
        _postTarget(oracle, block.timestamp, 1000);
        _exec(m);
        _warp(10);
    }

    /// Withholds the target of a ticket committed now: after 125 s a later reading exists, so it is Lost.
    function _loseTarget() internal {
        vm.warp(block.timestamp + 125);
        _post(oracle, uint32(block.timestamp - 1), 1000);
    }

    /// §5.3 "withhold, nobody posts, a later reading appears": a Lost mint returns gross less 2%; the 2% and the fee
    /// go to burn; nobody's owed balance moves; the pots never held the gross.
    function test_lostMintForfeits() public {
        uint256 g = 0.1 ether;
        uint256 bal = carol.balance;
        IMarket.State memory s0 = m.state();
        uint256 id = _mintV4(m, carol, UP, g);
        _loseTarget();
        uint256 f = g * 200 / 10_000;
        uint256 owedKeeper = m.owed(keeper);
        uint256 owedProver = m.owed(prover);
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(id, f + FEE, 0, FEE);
        vm.expectEmit(address(m));
        emit IMarket.Refunded(id, carol, g - f, IMarket.RefundReason.ReadingLost);
        _exec(m);
        IMarket.State memory s1 = m.state();
        assertEq(carol.balance, bal - f - FEE, "gross less 2%, and no fee back");
        assertEq(s1.accruedBurn, s0.accruedBurn + f + FEE);
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.downPot, s0.downPot);
        assertEq(s1.escrow, 0);
        assertEq(m.owed(keeper), owedKeeper, "no bounty on a Lost ticket");
        assertEq(m.owed(prover), owedProver, "no poster earns a Lost ticket's fee");
        assertTrue(_solvent(m));
    }

    /// A Lost redeem gives 2% of its shares, redeemed at NAV (rounded toward the pot), with its fee; the rest of its
    /// shares come back; no other holder's NAV falls.
    function test_lostRedeemSliceLowersNoNav() public {
        uint256 sh = 1e17;
        ISideToken up = _token(m, UP);
        uint256 held = up.balanceOf(carol);
        uint256 nav0 = m.nav(UP);
        IMarket.State memory s0 = m.state();
        uint256 id = _redeemV4(m, carol, UP, sh);
        _loseTarget();
        uint256 fs = sh * 200 / 10_000;
        uint256 eth = SettleMath.redeem(fs, _bookOf(s0), false, SettleMath.Consts(V, A, DUST, MIN_LIVE)).gross;
        // the raw slice: NavMath.ethForRedeem, capped; SettleMath.redeem's gross is the same before its fee
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(id, eth + FEE, fs, FEE);
        _exec(m);
        IMarket.State memory s1 = m.state();
        assertEq(up.balanceOf(carol), held - fs, "the rest of the shares back");
        assertEq(s1.upSupply, s0.upSupply - fs);
        assertEq(s1.upPot, s0.upPot - eth);
        assertEq(s1.downPot, s0.downPot, "the other side untouched");
        assertEq(s1.accruedBurn, s0.accruedBurn + eth + FEE);
        assertGe(m.nav(UP), nav0, "no NAV falls: rounded toward the pot");
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
    }

    /// §5.3 "the committer posts its own proof": it fills, and the committer earns its own fee as poster.
    function test_selfPostFillsWithoutForfeit() public {
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(c + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(c + 1), 1010, carol);
        vm.recordLogs();
        _exec(m);
        _assertNoForfeit();
        assertEq(m.owed(carol), FEE, "its own fee, as the poster");
    }

    /// §5.3 "the committer withholds, another prover posts": it fills.
    function test_thirdPartyPostFills() public {
        uint256 c = block.timestamp;
        uint256 id = _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(c + 100);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(c + 1), 1010, dave);
        vm.warp(c + 400);
        vm.recordLogs();
        _exec(m);
        _assertNoForfeit();
        (, bool pending) = m.ticket(id);
        assertFalse(pending);
        assertEq(m.owed(dave), FEE);
    }

    /// §5.3 "withhold, and no later reading is ever posted": Pending until the keeper's unblock chore posts a fresh
    /// reading, then Lost with the forfeit.
    function test_unblockChoreMakesItLost() public {
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(c + 3 hours);
        IMarket.Progress memory p = _exec(m);
        assertEq(p.tickets, 0, "Pending: no later reading");
        _post(oracle, uint32(block.timestamp - 1), 1000); // the unblock chore
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool forfeited;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IMarket.Forfeited.selector) forfeited = true;
        }
        assertTrue(forfeited);
    }

    /// ForcedLost for a mint: the Lost head at a loss-run freeze refunds gross less 2% (Unmatured), fee to burn.
    function test_forcedLostMint() public {
        uint256 t0 = block.timestamp;
        // losses every 5 h for a week: each a mint by carol
        for (uint256 k; k < 40 && m.status() == IMarket.Status.Active; ++k) {
            vm.warp(t0 + k * 5 hours);
            uint256 id = _mintV4(m, carol, UP, 0.01 ether);
            _loseTarget();
            if (block.timestamp >= t0 + 7 days) {
                uint256 f = uint256(0.01 ether) * 200 / 10_000;
                vm.expectEmit(address(m));
                emit IMarket.Forfeited(id, f + FEE, 0, FEE);
                vm.expectEmit(address(m));
                emit IMarket.Refunded(id, carol, 0.01 ether - f, IMarket.RefundReason.Unmatured);
            }
            _exec(m);
        }
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertTrue(_solvent(m));
    }

    /// An old-epoch redeem that is Lost: its 2% slice converts through the epoch pools (carry), then is redeemed at the
    /// current NAV; the rest of its old-epoch tokens come back; the pools stay exact.
    function test_oldEpochRedeemSlice() public {
        _brink(UP, carol);
        // the next UP mint rolls the side
        uint256 c = block.timestamp;
        _mintV4(m, dave, UP, 0.01 ether);
        _postTarget(oracle, c, 1000);
        _exec(m);
        (uint256 e,) = m.epoch(UP);
        assertEq(e, 1, "rolled");
        ISideToken old = ISideToken(m.epochInfo(UP, 0).token);
        uint256 held = old.balanceOf(carol);
        uint256 sh = held / 3;
        IMarket.EpochInfo memory p0 = m.epochInfo(UP, 0);
        IMarket.State memory s0 = m.state();
        vm.prank(carol);
        m.commitRedeemEpoch{value: FEE}(UP, 0, sh, carol, address(0));
        _loseTarget();
        _exec(m);
        // B3: rounded up
        uint256 fs = (sh * 200 + 9_999) / 10_000;
        IMarket.EpochInfo memory p1 = m.epochInfo(UP, 0);
        uint256 units = SettleMath.carry(fs, p0.rest, p0.claim);
        assertEq(p1.rest, p0.rest - fs, "the slice left the pool");
        assertEq(p1.claim, p0.claim - units);
        assertEq(old.balanceOf(carol), held - fs, "the rest back, in epoch-0 tokens");
        assertEq(m.state().upSupply, s0.upSupply - units);
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
    }

    /// V4-21 with a closed epoch (VF3-1's cap, V4-20, retired): UP crushed, brought to the brink and rolled, then dave
    /// (the roller) redeems all his epoch-1 units and carol enough epoch-0 tokens that epoch 0's claim, now UP's whole
    /// supply, sits 5e9 units above MIN_LIVE_SUPPLY; a UP-winning move pumps the NAV. carol's Lost redeem of all her
    /// epoch-0 tokens forfeits exactly ceil(2%) of them, carried through the pool (about 2e10 units, past the room that
    /// used to cap it), burns exactly those tokens, and takes UP below MIN_LIVE_SUPPLY (one SideLive(false)), where it
    /// keeps playing: the next move pays at UP's participation.
    function test_oldEpochSliceIsExactCeil2Percent() public {
        // crush UP: the tick rises 5000 (UP wins when it falls)
        _mintV4(m, dave, DOWN, 0.01 ether);
        _postTarget(oracle, block.timestamp, 6000);
        _exec(m);
        _warp(10);
        _brink(UP, carol);
        _mintV4(m, dave, UP, 0.01 ether);
        _postTarget(oracle, block.timestamp, 6000);
        _exec(m);
        (uint256 e,) = m.epoch(UP);
        assertEq(e, 1, "rolled");
        _warp(10);
        IMarket.EpochInfo memory p = m.epochInfo(UP, 0);
        uint256 x = (p.claim - MIN_LIVE - 5e9) * p.rest / p.claim;
        _redeemV4(m, dave, UP, _shares(m, UP, dave));
        vm.prank(carol);
        m.commitRedeemEpoch{value: FEE}(UP, 0, x, carol, address(0));
        _postTarget(oracle, block.timestamp, 6000);
        _exec(m);
        uint256 room = m.state().upSupply - MIN_LIVE;
        assertEq(m.state().upSupply, m.epochInfo(UP, 0).claim, "epoch 0's claim is the whole supply");
        assertApproxEqAbs(room, 5e9, 2);
        _warp(10);
        _mintV4(m, dave, DOWN, 1 ether);
        _postTarget(oracle, block.timestamp, 5900);
        _exec(m);
        _warp(10);
        ISideToken old = ISideToken(m.epochInfo(UP, 0).token);
        uint256 held = old.balanceOf(carol);
        vm.prank(carol);
        uint256 id = m.commitRedeemEpoch{value: FEE}(UP, 0, held, carol, address(0));
        _loseTarget();
        IMarket.EpochInfo memory p0 = m.epochInfo(UP, 0);
        IMarket.State memory s0 = m.state();
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (,, uint256 eth, uint256 fs,) = _settledIn(logs, id);
        assertEq(fs, (held * 200 + 9_999) / 10_000, "exactly ceil(2%) of the tokens");
        uint256 units = SettleMath.carry(fs, p0.rest, p0.claim);
        assertGt(units, room, "past the room the cap used to stop at");
        IMarket.State memory s1 = m.state();
        assertEq(s1.upSupply, s0.upSupply - units);
        assertLt(s1.upSupply, MIN_LIVE, "below MIN_LIVE_SUPPLY: participation under 1");
        assertFalse(m.isLive(UP));
        uint256 crossings;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.SideLive.selector) {
                (bool live, uint256 supply) = abi.decode(logs[i].data, (bool, uint256));
                assertTrue(!live && supply == s1.upSupply, "SideLive(false) at the slice's supply");
                ++crossings;
            }
        }
        assertEq(crossings, 1, "one SideLive for the one crossing");
        IMarket.EpochInfo memory p1 = m.epochInfo(UP, 0);
        assertEq(p1.rest, p0.rest - fs, "the tokens burned are the ones carried");
        assertEq(p1.claim, p0.claim - units);
        assertEq(old.balanceOf(carol), held - fs, "the rest back, in epoch-0 tokens");
        assertEq(s1.accruedBurn, s0.accruedBurn + eth, "the slice's ETH and the fee to burn");
        assertEq(s1.upPot, s0.upPot - (eth - FEE));
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
        // UP still plays, at its participation: a UP-losing move pays rho(min supply) x lossPayment
        _warp(10);
        _mintV4(m, dave, DOWN, 0.01 ether);
        IMarket.State memory s2 = m.state();
        _postTarget(oracle, block.timestamp, 6000);
        vm.recordLogs();
        _exec(m);
        uint256 full = KeepMath.lossPayment(s2.upPot, KeepMath.keepWad(100, 100e18), DUST);
        uint256 sMin = s2.upSupply < s2.downSupply ? s2.upSupply : s2.downSupply;
        assertEq(
            _paidOf(vm.getRecordedLogs()), SettleMath.participate(full, sMin, V, MIN_LIVE), "paid at participation"
        );
        assertTrue(_solvent(m));
    }

    /// The sum of every Rebalanced.paid among `logs`.
    function _paidOf(Vm.Log[] memory logs) internal view returns (uint256 paid) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,,,, uint256 p,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            paid += p;
        }
    }

    /// Quarantine of a Lost ticket (its settlement reverts) returns everything: no forfeit, fee owed back.
    function test_quarantineOfALostTicketReturnsEverything() public {
        IMarket.State memory s0 = m.state();
        uint256 id = _redeemV4(m, carol, UP, 1e17);
        _loseTarget();
        (, address up) = m.epoch(UP);
        vm.mockCallRevert(up, abi.encodeWithSelector(ISideToken.transfer.selector), "nope");
        vm.expectEmit(address(m));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IMarket.Quarantined(id, carol, IMarket.Kind.Redeem, UP, 1e17, bytes4("nope"));
        _exec(m);
        assertEq(m.owed(carol), FEE, "the fee owed back, no forfeit");
        (address to,, uint256 shares,) = m.stuckReturn(id);
        assertEq(to, carol);
        assertEq(shares, 1e17);
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.accruedBurn, s0.accruedBurn);
    }

    /// I49 fuzzed: whatever tickets surround a Lost one, its settlement raises only accrued burn: the poster, the
    /// executor, the counterparties and another market on the same oracle are unchanged, and no NAV falls.
    function testFuzz_forfeitNeverRaisesAnyAccountButBurn(uint256 seed, uint256 g, bool redeem) public {
        g = bound(g, MIN_MINT, 2 ether);
        IMarketApi other = _listV4(oracle, FEE, 1000);
        _openBothV4(other, 1 ether, 1000);
        _warp(3);
        uint256 c = block.timestamp;
        uint256 id = redeem ? _redeemV4(m, carol, UP, bound(seed, 1e15, 2e17)) : _mintV4(m, carol, UP, g);
        // others behind it, in later seconds
        vm.warp(c + 2);
        _mintV4(m, alice, DOWN, 0.01 ether);
        _redeemV4(m, bob, DOWN, 1e15);
        vm.warp(c + 125);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 10), 1000 + int24(int256(seed % 40)));
        IMarket.State memory s0 = m.state();
        uint256[4] memory owed0 = [m.owed(prover), m.owed(keeper), m.owed(alice), m.owed(bob)];
        uint256 navUp = m.nav(UP);
        uint256 navDown = m.nav(DOWN);
        IMarket.State memory o0 = other.state();
        vm.prank(keeper);
        m.execute(1, keeper); // the Lost head alone
        (, bool pending) = m.ticket(id);
        assertFalse(pending);
        IMarket.State memory s1 = m.state();
        assertEq(m.owed(prover), owed0[0]);
        assertEq(m.owed(keeper), owed0[1]);
        assertEq(m.owed(alice), owed0[2]);
        assertEq(m.owed(bob), owed0[3]);
        assertEq(s1.downPot, s0.downPot, "the other side");
        assertGt(s1.accruedBurn, s0.accruedBurn);
        assertGe(m.nav(UP), navUp);
        assertGe(m.nav(DOWN), navDown);
        IMarket.State memory o1 = other.state();
        assertEq(o1.upPot, o0.upPot);
        assertEq(o1.downPot, o0.downPot);
        assertEq(o1.accruedBurn, o0.accruedBurn);
        assertTrue(_solvent(m));
    }

    // ───────────────────────────── B3: rounding ─────────────────────────────

    /// B3: every forfeit rounds up, never toward the dropper: a mint's 2% of a gross that is not a multiple of 50, and
    /// a redeem's slice of a share count that is not (it used to be 0 below 50 shares).
    function test_forfeitRoundsUp() public {
        uint256 g = 0.01 ether + 1;
        uint256 f = (g * 200 + 9_999) / 10_000;
        assertGt(f * 10_000, g * 200, "a remainder");
        uint256 id = _mintV4(m, carol, UP, g);
        _loseTarget();
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(id, f + FEE, 0, FEE);
        vm.expectEmit(address(m));
        emit IMarket.Refunded(id, carol, g - f, IMarket.RefundReason.ReadingLost);
        _exec(m);
        _warp(10);
        uint256 sh = 1e15 + 49;
        ISideToken up = _token(m, UP);
        uint256 held = up.balanceOf(carol);
        id = _redeemV4(m, carol, UP, sh);
        _loseTarget();
        _exec(m);
        assertEq(up.balanceOf(carol), held - (2e13 + 1), "ceil(2% of 1e15 + 49) = 2e13 + 1 shares forfeited");
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
    }

    /// B3 fuzzed: a Lost mint's forfeit is FORFEIT_BPS of its gross rounded up, never past the gross, and the rest of
    /// the gross comes back.
    function testFuzz_forfeitNeverRoundsTowardTheDropper(uint256 g) public {
        g = bound(g, MIN_MINT, 5 ether);
        uint256 bal = carol.balance;
        uint256 burn0 = m.state().accruedBurn;
        _mintV4(m, carol, UP, g);
        _loseTarget();
        _exec(m);
        uint256 f = m.state().accruedBurn - burn0 - FEE;
        assertGe(f * 10_000, g * 200, "never below 2%");
        assertLt(f * 10_000, g * 200 + 10_000, "at most one wei above");
        assertEq(carol.balance, bal - f - FEE, "the rest of the gross back");
    }

    // ───────────────────────────── ForcedLost redeems (VF1-1) ─────────────────────────────

    /// VF1-1: a ForcedLost redeem (its own target Lost as the loss run's freeze falls due) settles as a Lost redeem: the
    /// ceil(2%) slice of its shares redeemed at the current NAV to burn with its fee, the rest of its shares back to
    /// carol (Refunded with Unmatured, as a ForcedLost mint's), no Executed and no ETH at the last applied NAV. She then
    /// exits at the frozen NAV like every other holder, by a Frozen commit (no fee).
    function test_forcedLostRedeem() public {
        uint256 runStart = _matureLossRun(m, carol);
        vm.warp(runStart + MAX_WAIT - 60);
        uint256 sh = 1e17 + 7;
        ISideToken up = _token(m, UP);
        uint256 id = _redeemV4(m, carol, UP, sh);
        uint256 held = up.balanceOf(carol);
        IMarket.State memory s0 = m.state();
        uint256 nav0 = m.nav(UP);
        uint256 fs = (sh * 200 + 9_999) / 10_000;
        uint256 eth = SettleMath.redeem(fs, _bookOf(s0), false, SettleMath.Consts(V, A, DUST, MIN_LIVE)).gross;
        _loseTarget();
        uint256 bal = carol.balance;
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(id, eth + FEE, fs, FEE);
        vm.expectEmit(address(m));
        emit IMarket.Refunded(id, carol, sh - fs, IMarket.RefundReason.Unmatured);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            bool executed = logs[i].topics[0] == IMarket.Executed.selector && uint256(logs[i].topics[1]) == id;
            assertFalse(executed, "no Executed: nothing paid at the last applied NAV");
        }
        IMarket.State memory s1 = m.state();
        assertEq(carol.balance, bal, "no ETH");
        assertEq(up.balanceOf(carol), held + sh - fs, "the rest of her shares back");
        assertEq(s1.accruedBurn, s0.accruedBurn + eth + FEE, "the slice and the fee to burn");
        assertEq(s1.upPot, s0.upPot - eth);
        assertEq(s1.upSupply, s0.upSupply - fs);
        assertEq(s1.downPot, s0.downPot);
        assertGe(m.nav(UP), nav0, "no NAV falls: rounded toward the pot");
        assertEq(s1.escrow, 0);
        assertEq(m.owed(carol), 0, "nothing credited back");
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
        // she exits at the frozen NAV like any holder: a Frozen commit of what she holds, exactly its frozen payout
        uint256 all = up.balanceOf(carol);
        uint256 want = SettleMath.redeem(all, _bookOf(s1), true, SettleMath.Consts(V, A, DUST, MIN_LIVE)).split.net;
        assertEq(m.accountSnapshot(carol).upPayout, want);
        _redeemV4(m, carol, UP, all);
        _exec(m);
        assertEq(carol.balance, bal + want);
        assertTrue(_solvent(m));
    }

    /// VF1-1 with an old epoch: the ForcedLost redeem's slice of epoch-0 tokens converts through the epoch pool first
    /// (carry, the pools exact) and is redeemed at the current NAV; the rest of its epoch-0 tokens go back to carol.
    function test_forcedLostRedeemOfAClosedEpoch() public {
        _brink(UP, carol);
        uint256 c = block.timestamp;
        _mintV4(m, dave, UP, 0.01 ether);
        _postTarget(oracle, c, 1000);
        _exec(m);
        (uint256 ep,) = m.epoch(UP);
        assertEq(ep, 1, "rolled");
        ISideToken old = ISideToken(m.epochInfo(UP, 0).token);
        uint256 runStart = _matureLossRun(m, dave);
        vm.warp(runStart + MAX_WAIT - 60);
        uint256 sh = old.balanceOf(carol) / 3;
        IMarket.EpochInfo memory p0 = m.epochInfo(UP, 0);
        vm.prank(carol);
        uint256 id = m.commitRedeemEpoch{value: FEE}(UP, 0, sh, carol, address(0));
        IMarket.State memory s0 = m.state();
        uint256 fs = (sh * 200 + 9_999) / 10_000;
        uint256 units = SettleMath.carry(fs, p0.rest, p0.claim);
        uint256 eth = SettleMath.redeem(units, _bookOf(s0), false, SettleMath.Consts(V, A, DUST, MIN_LIVE)).gross;
        _loseTarget();
        uint256 bal = carol.balance;
        uint256 oldHeld = old.balanceOf(carol);
        vm.expectEmit(address(m));
        emit IMarket.Forfeited(id, eth + FEE, fs, FEE);
        vm.expectEmit(address(m));
        emit IMarket.Refunded(id, carol, sh - fs, IMarket.RefundReason.Unmatured);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(carol.balance, bal, "no ETH");
        assertEq(old.balanceOf(carol), oldHeld + sh - fs, "the rest of her epoch-0 tokens back");
        IMarket.EpochInfo memory p1 = m.epochInfo(UP, 0);
        assertEq(p1.rest, p0.rest - fs, "the pool moved by the slice alone");
        assertEq(p1.claim, p0.claim - units);
        assertEq(old.balanceOf(address(m)), 0, "the custody emptied: the slice burned, the rest returned");
        assertEq(m.state().upPot, s0.upPot - eth);
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
    }

    /// Quarantine of a ForcedLost ticket (its settlement reverts) returns everything, as for any unmatured ticket: its
    /// shares wait for reclaim, its fee is owed back, nothing is forfeited, and the freeze still follows.
    function test_quarantineOfAForcedLostRedeem() public {
        uint256 runStart = _matureLossRun(m, carol);
        vm.warp(runStart + MAX_WAIT - 60);
        IMarket.State memory s0 = m.state();
        uint256 id = _redeemV4(m, carol, UP, 1e17);
        _loseTarget();
        (, address up) = m.epoch(UP);
        vm.mockCallRevert(up, abi.encodeWithSelector(ISideToken.burn.selector), "nope");
        vm.expectEmit(address(m));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IMarket.Quarantined(id, carol, IMarket.Kind.Redeem, UP, 1e17, bytes4("nope"));
        _exec(m);
        vm.clearMockedCalls();
        // the reverted settlement's Forfeited never lands (recorded logs would still show it): accrued burn is unchanged
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.owed(carol), FEE, "the fee owed back");
        (address to,, uint256 shares,) = m.stuckReturn(id);
        assertEq(to, carol);
        assertEq(shares, 1e17);
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.accruedBurn, s0.accruedBurn);
        assertEq(s1.escrow, 0);
        m.reclaim(id);
        assertTrue(_solvent(m));
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// The Executed, FeesAccrued and Forfeited logs of ticket `id` among the recorded logs.
    function _settled(uint256 id)
        internal
        view
        returns (IMarket.Execution memory e, IMarket.FeeSplit memory fs, uint256 eth, uint256 shares, uint256 fee)
    {
        return _settledIn(vm.getRecordedLogs(), id);
    }

    function _settledIn(Vm.Log[] memory logs, uint256 id)
        internal
        view
        returns (IMarket.Execution memory e, IMarket.FeeSplit memory fs, uint256 eth, uint256 shares, uint256 fee)
    {
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics.length < 2 || uint256(logs[i].topics[1]) != id) {
                continue;
            }
            bytes32 sig = logs[i].topics[0];
            if (sig == IMarket.Executed.selector) e = abi.decode(logs[i].data, (IMarket.Execution));
            if (sig == IMarket.FeesAccrued.selector) fs = abi.decode(logs[i].data, (IMarket.FeeSplit));
            if (sig == IMarket.Forfeited.selector) {
                (eth, shares, fee) = abi.decode(logs[i].data, (uint256, uint256, uint256));
                seen = true;
            }
        }
        assertTrue(seen, "Forfeited");
    }

    function _assertNoForfeit() internal view {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IMarket.Forfeited.selector, "no forfeit");
        }
    }

    function _bookOf(IMarket.State memory s) internal pure returns (SettleMath.Book memory b) {
        (b.ownPot, b.ownSupply, b.otherPot, b.otherSupply) = (s.upPot, s.upSupply, s.downPot, s.downSupply);
    }

    /// Market.Epochs' brink: UP's supply raised to MAX_SUPPLY - 2^100 at a fixed pot, the units minted to `holder`.
    function _brink(IMarket.Side s, address holder) internal {
        bytes32 slot = bytes32(uint256(uint8(s)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        uint256 supply = (w >> 96) & type(uint128).max;
        uint256 target = SettleMath.MAX_SUPPLY - (1 << 100);
        (, address token) = m.epoch(s);
        vm.prank(address(m));
        ISideToken(token).mint(holder, target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
    }
}
