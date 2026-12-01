// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";

/// V4-22's funding ramp (core.md §4.6, I51): on a V4 market a ticket sends floor(mech · 0.9 · clamp((2·own − other) /
/// (own + other), 0, 1)) to the other pot, own being its own pot after the ticket with all of its cut, then at the
/// receiving side's participation (V4-21). Its ends equal the smaller-pot switch exactly, Pool and Feed keep the
/// switch, and the
/// ramp is 0.675-Lipschitz in each pot's relative change.
contract FundingRampMathTest is Test {
    uint256 internal constant DUST = 1e9;
    uint256 internal constant V = 1e9;
    uint256 internal constant A = 1e9;
    uint256 internal constant MIN_LIVE = 1e12;
    /// @dev I51's constant 0.9 · (R + 1) / (4(R − 1)) at R = 2, in millionths.
    uint256 internal constant K_E6 = 675_000;

    function _switch(uint256 mech) internal pure returns (uint256) {
        return mech * 9000 / 10_000;
    }

    /// |a − b| / min(a, b) in 1e18, rounded up.
    function _share(uint256 a, uint256 b) internal pure returns (uint256) {
        uint256 lo = a < b ? a : b;
        uint256 d = a > b ? a - b : b - a;
        return (d * 1e18 + lo - 1) / lo;
    }

    /// The ends, to the wei: at own ≥ 2·other the ramp sends the whole 90% exactly (mintSplit's switch value), at own ≤
    /// other / 2 nothing, and one wei inside either end it follows the formula.
    function test_rampEndsMatchTheSwitch() public pure {
        // a mint whose switch fires: the ramp's 2:1 end must equal it
        FeeMath.Split memory s = FeeMath.mintSplit(1 ether + 7, 100 ether, 0, false, true);
        uint256 mech = s.toOwn + s.toOther;
        uint256 own = 100 ether + s.net + mech;
        assertEq(FeeMath.fundingRamp(mech, own, 0), s.toOther, "an empty other pot: the switch's 90%");
        uint256 own2 = own - own % 2; // even, so own2 / 2 is exactly half
        assertEq(FeeMath.fundingRamp(mech, own2, own2 / 2), s.toOther, "2:1 exactly: the switch's 90%");
        assertEq(FeeMath.fundingRamp(mech, own2, own2 / 20), s.toOther, "20:1: the switch's 90%");
        uint256 o = own2 / 2 + 1;
        assertEq(FeeMath.fundingRamp(mech, own2, o), mech * 9 * (2 * own2 - o) / (10 * (own2 + o)), "a wei inside 2:1");
        o = own2 / 2 + own2 / 100;
        assertLt(FeeMath.fundingRamp(mech, own2, o), s.toOther, "inside 2:1: less than 90%");
        assertEq(FeeMath.fundingRamp(mech, own, 2 * own), 0, "1:2 exactly: none");
        assertEq(FeeMath.fundingRamp(mech, own, 50 * own), 0, "1:50: none");
        assertEq(FeeMath.fundingRamp(mech, 0, 0), 0, "both pots empty: none");
        assertEq(FeeMath.fundingRamp(1e30, own, 2 * own - 1), 1e30 * 9 / (10 * (3 * own - 1)), "inside 1:2");
        assertEq(FeeMath.fundingRamp(mech, own, own), mech * 45 / 100, "even pots: 45%");
    }

    /// core.md §4.6's table at R = 2: own / other of 0.6, 0.8, 1, 1.25 and 1.5 send 11.25%, 30%, 45%, 60% and 72% of
    /// mech, exactly on these pots.
    function test_rampValues() public pure {
        uint256 mech = 1 ether;
        uint256[5] memory own = [uint256(6 ether), 8 ether, 10 ether, 12.5 ether, 15 ether];
        uint256[5] memory want = [uint256(0.1125 ether), 0.3 ether, 0.45 ether, 0.6 ether, 0.72 ether];
        for (uint256 i; i < 5; ++i) {
            assertEq(FeeMath.fundingRamp(mech, own[i], 10 ether), want[i], "the table");
        }
    }

    /// The ramp is the clamp form, floor(mech · 9 · clamp(2·own − other, 0, own + other) / (10 · (own + other))),
    /// computed here without its branches.
    function testFuzz_rampIsTheClampFormula(uint256 mech, uint256 own, uint256 other) public pure {
        mech = bound(mech, 0, 2 ** 100);
        own = bound(own, 0, 2 ** 120);
        other = bound(other, 0, 2 ** 120);
        uint256 d = own + other;
        uint256 n = 2 * own > other ? 2 * own - other : 0;
        if (n > d) n = d;
        uint256 want = d == 0 ? 0 : mech * 9 * n / (10 * d);
        assertEq(FeeMath.fundingRamp(mech, own, other), want);
    }

    /// Pool and Feed: mintSplit and redeemSplit, which V4-22 leaves untouched, are the smaller-pot switch exactly.
    function testFuzz_poolAndFeedKeepTheSwitch(uint256 fill, uint256 ownPot, uint256 otherPot, bool referred, bool live)
        public
        pure
    {
        fill = bound(fill, 0, 2 ** 95);
        ownPot = bound(ownPot, 0, 2 ** 95);
        otherPot = bound(otherPot, 0, 2 ** 96);
        FeeMath.Split memory a = FeeMath.mintSplit(fill, ownPot, otherPot, referred, live);
        uint256 mech = a.toOwn + a.toOther;
        assertEq(a.toOther, live && otherPot < ownPot + a.net + mech ? _switch(mech) : 0, "mint: the switch");
        uint256 payout = bound(fill, 0, ownPot);
        a = FeeMath.redeemSplit(payout, ownPot, otherPot, live);
        mech = a.toOwn + a.toOther;
        assertEq(a.toOther, live && otherPot < ownPot + mech - payout ? _switch(mech) : 0, "redeem: the switch");
    }

    /// Capped at the switch's 90%, non-decreasing in the own pot, non-increasing in the other, and the switch's value
    /// at its ends.
    function testFuzz_rampIsMonotoneAndCapped(uint256 mech, uint256 own, uint256 other, uint256 d) public pure {
        mech = bound(mech, 0, 2 ** 100);
        own = bound(own, 0, 2 ** 110);
        other = bound(other, 0, 2 ** 110);
        d = bound(d, 0, 2 ** 110);
        uint256 r = FeeMath.fundingRamp(mech, own, other);
        assertLe(r, _switch(mech), "at most 90%");
        assertGe(FeeMath.fundingRamp(mech, own + d, other), r, "non-decreasing in the own pot");
        assertLe(FeeMath.fundingRamp(mech, own, other + d), r, "non-increasing in the other pot");
        // both pots empty sits on both ends' lines and sends none
        if (own >= 2 * other && own != 0) assertEq(r, _switch(mech), "the 2:1 end");
        if (2 * own <= other) assertEq(r, 0, "the 1:2 end");
    }

    /// I51's lemma on any two books, no closeness assumed: the funding share moves by at most 0.675 · mech · (|ΔO| / min
    /// O + |ΔX| / min X), plus a wei of rounding each way. The switch has no such bound: one wei across even moves 90%.
    function testFuzz_rampIsLipschitzInThePotShares(uint256 mech, uint256 o1, uint256 x1, uint256 o2, uint256 x2)
        public
        pure
    {
        mech = bound(mech, 1, 2 ** 96);
        o1 = bound(o1, DUST, 2 ** 96);
        o2 = bound(o2, DUST, 2 ** 96);
        x1 = bound(x1, DUST, 2 ** 96);
        x2 = bound(x2, DUST, 2 ** 96);
        uint256 r1 = FeeMath.fundingRamp(mech, o1, x1);
        uint256 r2 = FeeMath.fundingRamp(mech, o2, x2);
        uint256 sh = _share(o1, o2) + _share(x1, x2);
        // the exact bound, floored, plus a wei for each floor of r1 and r2
        uint256 bnd = mech * K_E6 * sh / 1e24 + 2;
        assertLe(r1 > r2 ? r1 - r2 : r2 - r1, bnd, "0.675-Lipschitz in the pot shares");
    }

    /// On V4, SettleMath takes the ramp's share and then the receiving side's participation (V4-21), the rest staying
    /// in the own cut; a redeem's is also at its own side's participation after the fill, and a Frozen one sends none.
    function test_rampThenParticipation() public pure {
        SettleMath.Consts memory k = SettleMath.Consts(V, A, DUST, MIN_LIVE);
        SettleMath.Book memory b = SettleMath.Book(10 ether, 9 ether, 1e21, 3e11);
        SettleMath.Mint memory x = SettleMath.mint(0.1 ether, b, false, k, true);
        FeeMath.Split memory s = FeeMath.mintSplit(0.1 ether, 10 ether, 9 ether, false, false);
        uint256 ramp = FeeMath.fundingRamp(s.toOwn, 10 ether + s.net + s.toOwn, 9 ether);
        assertGt(ramp, 0);
        assertLt(ramp, _switch(s.toOwn), "inside the ramp: less than the switch's 90%");
        assertEq(x.split.toOther, SettleMath.participate(ramp, 3e11, V, MIN_LIVE), "mint: the ramp, then participation");
        assertEq(x.split.toOwn + x.split.toOther + x.mechToBurn, s.toOwn, "mint: the parts sum to mech");

        // a redeem leaving its side below MIN_LIVE_SUPPLY: both factors apply
        b = SettleMath.Book(10 ether, 9 ether, 1.2e12, 3e11);
        SettleMath.Redeem memory r = SettleMath.redeem(0.3e12, b, false, k, true);
        s = FeeMath.redeemSplit(r.gross, 10 ether, 9 ether, false);
        ramp = FeeMath.fundingRamp(s.toOwn, 10 ether + s.toOwn - r.gross, 9 ether);
        uint256 want = SettleMath.participate(SettleMath.participate(ramp, 0.9e12, V, MIN_LIVE), 3e11, V, MIN_LIVE);
        assertGt(want, 0);
        assertEq(r.split.toOther, want, "redeem: the ramp, then both participations");
        assertEq(SettleMath.redeem(0.3e12, b, true, k, true).split.toOther, 0, "a Frozen redeem sends none");
    }
}
