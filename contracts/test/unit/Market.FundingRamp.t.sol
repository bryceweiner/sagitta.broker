// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// V4-22 (O-14; core.md §4.6): on a V4 market the funding share is a ramp in the pot split, so one ticket moves a later
/// ticket's funding share by at most 0.675 times its own share of the pots it changes (I51). The smaller-pot switch
/// moved the
/// whole 90% (2.16% of the later ticket's gross) for a crossing of any size. Every test here runs one ticket (or one
/// donation) both ways from the same state and compares a later ticket's FeesAccrued.toOtherPot. Only the fixture,
/// SettleMath's five-argument mint and redeem and IMarket are used, so this file also compiles against the tree before
/// V4-22, where the PoCs and both fuzzes fail (the switch: 0.1124 ETH steered in each PoC; the fuzzes after 7–49 and
/// 0–30 passing runs over 8 seeds).
contract MarketFundingRampTest is V4MarketFixture {
    /// @dev The ramp's bound constant 0.9 · (R + 1) / (4(R − 1)) at R = 2, in millionths.
    uint256 internal constant K_E6 = 675_000;
    int24 internal constant TICK = 1000;

    address internal oracle;
    IMarketApi internal m;
    address internal eve = makeAddr("eve");
    address internal dave = makeAddr("dave");

    /// @dev The later ticket is a redeem (alice's UP or bob's DOWN shares) instead of carol's mint.
    bool internal laterRedeem;

    struct World {
        uint256 toOther;
        uint256 mech;
        uint256 up;
        uint256 down;
        // the pots the funding rule read for the later ticket: its own pot after it settles, with all of its cut, and
        // the other pot
        uint256 own;
        uint256 other;
    }

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, TICK);
        vm.deal(alice, 1_000 ether);
        vm.deal(bob, 1_000 ether);
        vm.deal(carol, 1_000 ether);
        vm.deal(eve, 1_000 ether);
        vm.deal(dave, 1_000 ether);
        _mintV4(m, alice, UP, 50 ether);
        _mintV4(m, bob, DOWN, 50 ether);
        _mintV4(m, eve, UP, 2 ether);
        _mintV4(m, dave, DOWN, 2 ether);
        _postTarget(oracle, block.timestamp, TICK);
        _exec(m);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// Donates to one side so that DOWN = UP · (1 + bps / 10,000). No reading moves: every one here is at TICK.
    function _setGap(int256 bps) internal {
        IMarket.State memory s = m.state();
        (uint256 up, uint256 down) = (s.upPot, s.downPot);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 num = uint256(10_000 + bps);
        uint256 wantDown = up * num / 10_000;
        vm.startPrank(carol);
        if (wantDown > down) m.donate{value: wantDown - down}(DOWN);
        else if (down * 10_000 / num > up) m.donate{value: down * 10_000 / num - up}(UP);
        vm.stopPrank();
    }

    function _gap(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    /// Ticket `id`'s FeesAccrued among the recorded logs.
    function _feesOf(Vm.Log[] memory logs, uint256 id) internal view returns (IMarket.FeeSplit memory f) {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(m) || l.topics[0] != IMarket.FeesAccrued.selector) continue;
            if (uint256(l.topics[1]) == id) return abi.decode(l.data, (IMarket.FeeSplit));
        }
        revert("FeesAccrued");
    }

    /// Ticket `id`'s Executed among the recorded logs.
    function _execOf(Vm.Log[] memory logs, uint256 id) internal view returns (IMarket.Execution memory) {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(m) || l.topics[0] != IMarket.Executed.selector) continue;
            if (uint256(l.topics[1]) == id) return abi.decode(l.data, (IMarket.Execution));
        }
        revert("Executed");
    }

    /// One world: eve's ticket at t0 (a mint of `tauAmt` wei into `tauSide`, or a UP redeem of `tauAmt` shares; with
    /// `tauAmt` 0, no ticket and a donation of `donation` wei to DOWN after the later commit instead), carol's mint of
    /// `lAmt` into `lSide` at t0 + 5 (with `laterRedeem`, a redeem of `lAmt` of alice's UP or bob's DOWN shares).
    /// Posted: both targets at TICK. Withheld: eve's target Lost (or no donation).
    function _world(
        bool tauMint,
        IMarket.Side tauSide,
        uint256 tauAmt,
        uint256 donation,
        IMarket.Side lSide,
        uint256 lAmt,
        bool post
    ) internal returns (World memory w) {
        uint256 t0 = block.timestamp + 10;
        vm.warp(t0);
        if (tauAmt != 0) {
            if (tauMint) _mintV4(m, eve, tauSide, tauAmt);
            else _redeemV4(m, eve, UP, tauAmt);
        }
        vm.warp(t0 + 5);
        uint256 later =
            laterRedeem ? _redeemV4(m, lSide == UP ? alice : bob, lSide, lAmt) : _mintV4(m, carol, lSide, lAmt);
        if (post) {
            if (donation != 0) {
                vm.prank(alice);
                m.donate{value: donation}(DOWN);
            }
            vm.warp(t0 + 20);
            // casting to 'uint32' is safe because t0 is a test timestamp, far below 2^32
            // forge-lint: disable-next-line(unsafe-typecast)
            if (tauAmt != 0) _post(oracle, uint32(t0 + 1), TICK);
        } else {
            vm.warp(t0 + 125);
        }
        // casting to 'uint32' is safe because t0 is a test timestamp, far below 2^32
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(t0 + 6), TICK);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        IMarket.FeeSplit memory f = _feesOf(logs, later);
        (w.toOther, w.mech) = (f.toOtherPot, f.toOwnPot + f.toOtherPot + f.mechToBurn);
        (w.up, w.down) = (m.state().upPot, m.state().downPot);
        // Executed carries the pots right after the later ticket: its own pot kept toOwn of the cut, the other took toOther
        IMarket.Execution memory e = _execOf(logs, later);
        (uint256 ownAfter, uint256 otherAfter) = e.side == UP ? (e.upPot, e.downPot) : (e.downPot, e.upPot);
        (w.own, w.other) = (ownAfter + f.toOtherPot + f.mechToBurn, otherAfter - f.toOtherPot);
        assertEq(address(m).balance, m.liabilities(), "balance == liabilities");
    }

    function _twoWorlds(
        bool tauMint,
        IMarket.Side tauSide,
        uint256 tauAmt,
        uint256 donation,
        IMarket.Side lSide,
        uint256 lAmt
    ) internal returns (World memory post, World memory hold) {
        uint256 snap = vm.snapshotState();
        post = _world(tauMint, tauSide, tauAmt, donation, lSide, lAmt, true);
        vm.revertToState(snap);
        hold = _world(tauMint, tauSide, tauAmt, donation, lSide, lAmt, false);
        vm.revertToState(snap);
    }

    /// I51's bound on a later ticket's toOther for a ticket or donation moving `eth` wei of pots, both pots at least
    /// `minPot` in either world: mech · 0.675 · eth / minPot, plus rounding.
    function _rampBound(uint256 mech, uint256 eth, uint256 minPot) internal pure returns (uint256) {
        return mech * K_E6 * eth / (1e6 * minPot) + 2;
    }

    /// carol's UP mint whose own pot after it lands `above` wei over DOWN: UP + net + mech = DOWN + above, where
    /// net + mech = gross − 0.4 · fee = 0.984 · gross (no referrer).
    function _landingMint(uint256 above) internal view returns (uint256) {
        IMarket.State memory s = m.state();
        return (uint256(s.downPot) + above - s.upPot) * 1000 / 984;
    }

    // ───────────────────────────── the PoCs, inverted ─────────────────────────────

    /// O-14's PoC inverted. DOWN leads by 5 ETH; carol's later UP mint (about 5.09 ETH) lands UP 0.004 ETH above DOWN.
    /// eve's 0.01 ETH DOWN mint, committed first, adds about 0.0096 ETH to DOWN. Under the smaller-pot switch a lone
    /// poster who
    /// holds DOWN withholds it (eve's forfeit: 0.0002 ETH) and carol's whole funding share, 0.9 of her pots' cut
    /// (0.11 ETH), goes to DOWN instead of staying in UP. On the ramp the two worlds differ by about 1.4e-5 ETH.
    function test_withheldCrossingNoLongerSteersALaterTicket() public {
        _setGap(1000); // DOWN = 1.1 · UP: about 5.2 ETH ahead
        uint256 h = _landingMint(0.004 ether);
        (World memory post, World memory hold) = _twoWorlds(true, DOWN, 0.01 ether, 0, UP, h);
        assertEq(post.mech, hold.mech, "the same pots' cut");
        uint256 minPot = m.state().upPot < m.state().downPot ? m.state().upPot : m.state().downPot;
        console2.log("carol's gross (wei)", h);
        console2.log("toOther posted", post.toOther);
        console2.log("toOther withheld", hold.toOther);
        console2.log("steered (wei)", _gap(post.toOther, hold.toOther));
        assertLe(_gap(post.toOther, hold.toOther), _rampBound(post.mech, 0.01 ether, minPot), "within eve's own share");
    }

    /// The same flip with no lone poster: alice, a UP holder, donates 0.01 ETH to DOWN after carol's commit, so that
    /// carol's UP mint lands below DOWN and the smaller-pot switch keeps her whole funding share (0.11 ETH) in UP, for
    /// 0.01 ETH.
    /// On the ramp the donation moves carol's funding share by about 1.5e-5 ETH.
    function test_donationNoLongerSteersALaterTicket() public {
        _setGap(1000);
        uint256 h = _landingMint(0.004 ether);
        (World memory post, World memory hold) = _twoWorlds(true, UP, 0, 0.01 ether, UP, h);
        uint256 minPot = m.state().upPot < m.state().downPot ? m.state().upPot : m.state().downPot;
        console2.log("toOther with the donation", post.toOther);
        console2.log("toOther without", hold.toOther);
        assertLe(
            _gap(post.toOther, hold.toOther), _rampBound(post.mech, 0.01 ether, minPot), "within the donation's share"
        );
    }

    // ───────────────────────────── the differential fuzz ─────────────────────────────

    /// A V4 book with DOWN = UP · (1 ± 5%) and no moves; eve's ticket is a mint of [minMint, 2 ETH] into either side or a
    /// redeem of [1%, 100%] of her 2 ETH of UP. The later ticket is carol's mint of [0.01, 6 ETH] into either side, or a
    /// redeem of [0.1%, 10%] of alice's UP or bob's DOWN. Its funding share moves by at most 0.675 × (|ΔO| / O + |ΔX| /
    /// X) of its pots' cut (I51), O being its own pot after it settles and X the other, as each world's logs give them,
    /// cross-multiplied (a redeem's cut differs a little between the worlds), plus rounding. A later mint is also held to
    /// 0.675 × (eve's ETH / the smaller pot): eve's ETH is her gross, and a redeem's also moves its funding share, so the
    /// pots move by at most 1.05 times it. Fails within a few dozen runs on the switch, wherever the later ticket's own
    /// pot after it lands within eve's ETH of the other, on either path.
    function testFuzz_laterFundingMovesByTheTicketsOwnShare(
        int256 gapBps,
        bool tauMint,
        bool tauUp,
        uint256 tauAmt,
        bool laterUp,
        uint256 lAmt,
        bool redeemLater
    ) public {
        _setGap(bound(gapBps, -500, 500));
        uint256 eth;
        if (tauMint) {
            tauAmt = bound(tauAmt, MIN_MINT, 2 ether);
            eth = tauAmt;
        } else {
            uint256 held = _shares(m, UP, eve);
            tauAmt = held * bound(tauAmt, 1, 100) / 100;
            IMarket.State memory s = m.state();
            eth = tauAmt * (uint256(s.upPot) + A) / (uint256(s.upSupply) + V);
        }
        if (redeemLater) {
            laterRedeem = true;
            lAmt = _shares(m, laterUp ? UP : DOWN, laterUp ? alice : bob) * bound(lAmt, 10, 1_000) / 10_000;
        } else {
            lAmt = bound(lAmt, 0.01 ether, 6 ether);
        }
        IMarket.State memory s0 = m.state();
        uint256 minPot = (s0.upPot < s0.downPot ? s0.upPot : s0.downPot) - eth;
        (World memory post, World memory hold) =
            _twoWorlds(tauMint, tauUp ? UP : DOWN, tauAmt, 0, laterUp ? UP : DOWN, lAmt);
        // I51 on the pots the rule read, in 1e18: |ΔO| / min O + |ΔX| / min X, O after the later ticket settles
        uint256 sh = _share(post.own, hold.own) + _share(post.other, hold.other);
        assertLe(
            _gap(post.toOther * hold.mech, hold.toOther * post.mech),
            post.mech * hold.mech * K_E6 * sh / 1e24 + post.mech + hold.mech,
            "a later funding share within the ticket's share of the pots the rule read"
        );
        if (redeemLater) return;
        assertEq(post.mech, hold.mech, "the same pots' cut");
        assertLe(
            _gap(post.toOther, hold.toOther),
            _rampBound(post.mech, eth * 105 / 100, minPot),
            "a later funding share within the ticket's own share"
        );
    }

    /// I51 at the settlement level: two books whose pots differ by a ticket's ETH (up to 10% of either pot, in or out),
    /// pots within ±20% of each other, supplies far above MIN_LIVE_SUPPLY (participation 1); a later mint or redeem on
    /// either. The share of its pots' cut sent to the other pot moves by at most 0.675 × (|ΔO| / O + |ΔX| / X), O and X
    /// the pots the rule reads (the own pot after the ticket with all of its cut, and the other), cross-multiplied, plus
    /// rounding. The binary rule fails wherever the two books sit on opposite sides of even.
    function testFuzz_splitMovesByTheTicketsOwnShare(
        uint256 pot,
        uint256 ratio,
        uint256 dOwn,
        uint256 dOther,
        uint8 signs,
        uint256 amt,
        bool isMint
    ) public pure {
        SettleMath.Book memory b1;
        b1.ownPot = bound(pot, 1e15, 1_000 ether);
        b1.otherPot = b1.ownPot * bound(ratio, 8_000, 12_000) / 10_000;
        (b1.ownSupply, b1.otherSupply) = (1e21, 1e21);
        SettleMath.Book memory b2 = SettleMath.Book(b1.ownPot, b1.otherPot, b1.ownSupply, b1.otherSupply);
        uint256 x = b1.ownPot * bound(dOwn, 0, 1_000) / 10_000;
        b2.ownPot = signs & 1 == 0 ? b1.ownPot + x : b1.ownPot - x;
        x = b1.otherPot * bound(dOther, 0, 1_000) / 10_000;
        b2.otherPot = signs & 2 == 0 ? b1.otherPot + x : b1.otherPot - x;
        if (isMint) amt = bound(amt, 1e15, b1.ownPot / 10 + 1e15);
        else amt = bound(amt, 1, b1.ownSupply / 10);
        (uint256 t1, uint256 m1, uint256 o1) = _later(isMint, amt, b1);
        (uint256 t2, uint256 m2, uint256 o2) = _later(isMint, amt, b2);
        // shares in 1e18: |ΔO| / min O + |ΔX| / min X, rounded up
        uint256 sh = _share(o1, o2) + _share(b1.otherPot, b2.otherPot);
        uint256 bnd = m1 * m2 * K_E6 / 1e6 * sh / 1e18 + m1 + m2;
        assertLe(_gap(t1 * m2, t2 * m1), bnd, "a later split within the ticket's own share");
    }

    /// (toOther, the pots' cut, the own pot the rule reads) of a later mint of `amt` wei or redeem of `amt` shares.
    function _later(bool isMint, uint256 amt, SettleMath.Book memory b)
        internal
        pure
        returns (uint256 toOther, uint256 mech, uint256 own)
    {
        SettleMath.Consts memory k = SettleMath.Consts(V, A, DUST, MIN_LIVE);
        if (isMint) {
            SettleMath.Mint memory r = SettleMath.mint(amt, b, false, k, true);
            mech = r.split.toOwn + r.split.toOther + r.mechToBurn;
            own = b.ownPot + r.split.net + mech;
            toOther = r.split.toOther;
        } else {
            SettleMath.Redeem memory r = SettleMath.redeem(amt, b, false, k, true);
            mech = r.split.toOwn + r.split.toOther + r.mechToBurn;
            own = b.ownPot + mech - r.gross;
            toOther = r.split.toOther;
        }
    }

    function _share(uint256 a, uint256 b) internal pure returns (uint256) {
        uint256 lo = a < b ? a : b;
        return (_gap(a, b) * 1e18 + lo - 1) / lo;
    }
}
