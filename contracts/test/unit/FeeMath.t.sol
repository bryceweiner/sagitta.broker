// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, stdError} from "forge-std/Test.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {MathHarness} from "../utils/MathHarness.sol";
import {Mul512} from "../utils/Mul512.sol";

/// The fee split, the funding rule from the post-mint pots, gross-based cap fills, executor bounties, and the whole
/// mint and redeem execution order (cap fill, split, NAV after the mech credit) with rounding toward the pots.
contract FeeMathTest is Test {
    // ------------------------------------------------------------------------------------------------------------
    // Examples
    // ------------------------------------------------------------------------------------------------------------

    function test_mintSplit_noReferrer() public pure {
        // 1 ETH into a 10 ETH side against a 1 ETH side: the other pot is smaller, so it gets 90% of the pots' cut.
        FeeMath.Split memory s = FeeMath.mintSplit(1e18, 10e18, 1e18, false, true);
        assertEq(s.fee, 0.04e18);
        assertEq(s.net, 0.96e18);
        assertEq(s.burn, 0.012e18, "30%");
        assertEq(s.bounty, 0.004e18, "10%");
        assertEq(s.referrer, 0);
        assertEq(s.toOther, 0.0216e18, "90% of the 60%");
        assertEq(s.toOwn, 0.0024e18);
    }

    function test_mintSplit_withReferrer() public pure {
        FeeMath.Split memory s = FeeMath.mintSplit(1e18, 0, 5e18, true, true);
        assertEq(s.burn, 0.008e18, "20%");
        assertEq(s.bounty, 0.004e18, "10%");
        assertEq(s.referrer, 0.004e18, "10%");
        // The minted side is the smaller one after the mint (0.984 < 5), so the whole 60% stays with it.
        assertEq(s.toOwn, 0.024e18);
        assertEq(s.toOther, 0);
    }

    function test_mintSplit_fundingRuleBoundary() public pure {
        // Post-mint own pot = 1 + 0.96 + 0.024 = 1.984 ETH. Funding needs the other pot strictly smaller.
        assertEq(FeeMath.mintSplit(1e18, 1e18, 1.984e18, false, true).toOther, 0, "equal pots: no funding");
        assertEq(FeeMath.mintSplit(1e18, 1e18, 1.984e18 - 1, false, true).toOther, 0.0216e18, "one wei smaller");
        assertEq(FeeMath.mintSplit(1e18, 1e18, 0, false, false).toOther, 0, "an empty side gets no funding");
    }

    function test_redeemSplit() public pure {
        // Redeem 1 ETH gross from a 10 ETH side against a 1 ETH side.
        FeeMath.Split memory s = FeeMath.redeemSplit(1e18, 10e18, 1e18, true);
        assertEq(s.fee, 0.04e18);
        assertEq(s.net, 0.96e18, "paid to the recipient");
        assertEq(s.burn, 0.012e18);
        assertEq(s.bounty, 0.004e18);
        assertEq(s.referrer, 0, "redemptions carry no referrer share");
        assertEq(s.toOther, 0.0216e18);
        assertEq(s.toOwn, 0.0024e18);
    }

    function test_redeemSplit_revertsWhenThePotCannotPay() public {
        // The pot pays payout - mech = 1 - 0.024 ETH; one wei less in the pot cannot cover it.
        MathHarness h = new MathHarness();
        h.redeemSplit(1e18, 0.976e18, 0, true);
        vm.expectRevert(stdError.arithmeticError);
        h.redeemSplit(1e18, 0.976e18 - 1, 0, true);
    }

    function test_roundingDustGoesToThePots() public pure {
        // 1 wei: the fee rounds up to 1 wei, and the pots take all of it.
        FeeMath.Split memory s = FeeMath.mintSplit(1, 0, 0, true, true);
        assertEq(s.fee, 1);
        assertEq(s.net, 0);
        assertEq(s.toOwn + s.toOther, 1);
        // 26 wei: fee ceil(1.04) = 2; 30% and 10% of 2 round down to 0.
        s = FeeMath.mintSplit(26, 0, 0, false, true);
        assertEq(s.fee, 2);
        assertEq(s.burn + s.bounty, 0);
        assertEq(s.toOwn + s.toOther, 2);
    }

    function test_capFill() public pure {
        (uint256 fill, uint256 refund) = FeeMath.capFill(1e18, 0);
        assertEq(fill, 0, "cap full: nothing fills");
        assertEq(refund, 1e18);
        (fill, refund) = FeeMath.capFill(1e18, 0.48e18);
        assertEq(fill, 0.5e18, "partial: the gross whose net is the headroom");
        assertEq(refund, 0.5e18, "refunded fee-free");
        (fill, refund) = FeeMath.capFill(1e18, 0.96e18);
        assertEq(fill, 1e18, "exactly fits");
        assertEq(refund, 0);
        (fill, refund) = FeeMath.capFill(1e18, type(uint256).max);
        assertEq(fill, 1e18, "no cap");
        assertEq(refund, 0);
    }

    function test_executorBounty() public pure {
        assertEq(FeeMath.executorBounty(0.001e18, 0.004e18), 0.001e18, "capped at the fixed bounty");
        assertEq(FeeMath.executorBounty(0.001e18, 0.0004e18), 0.0004e18, "capped at the ticket's own share");
        assertEq(FeeMath.executorBounty(0.001e18, 0), 0, "a refund pays no bounty");
    }

    // ------------------------------------------------------------------------------------------------------------
    // Fuzzed invariants
    // ------------------------------------------------------------------------------------------------------------

    /// Mint: the parts sum to the fee, the fee is 4% rounded up, burn/bounty/referrer are their shares rounded
    /// down (so the pots get at least 60%), and the funding rule reads the post-mint pots.
    function testFuzz_mintSplit(uint256 fill, uint256 own, uint256 other, bool ref, bool live) public pure {
        fill = bound(fill, 0, 2 ** 128);
        own = bound(own, 0, 2 ** 128);
        other = bound(other, 0, 2 ** 130);
        FeeMath.Split memory s = FeeMath.mintSplit(fill, own, other, ref, live);
        assertEq(s.net + s.fee, fill);
        assertEq(s.toOwn + s.toOther + s.burn + s.bounty + s.referrer, s.fee, "parts sum to the fee");
        assertGe(s.fee * 10_000, fill * 400, "fee >= 4%");
        if (s.fee > 0) assertLt((s.fee - 1) * 10_000, fill * 400, "fee is the ceiling");
        assertEq(s.burn, s.fee * (ref ? 2_000 : 3_000) / 10_000);
        assertEq(s.bounty, s.fee * 1_000 / 10_000);
        assertEq(s.referrer, ref ? s.fee * 1_000 / 10_000 : 0);
        uint256 mech = s.toOwn + s.toOther;
        assertGe(mech * 10_000, s.fee * 6_000, "pots get at least 60%");
        if (live && other < own + s.net + mech) assertEq(s.toOther, mech * 9_000 / 10_000);
        else assertEq(s.toOther, 0);
    }

    /// Redeem: the same split without a referrer; the funding rule reads the own pot after it pays.
    function testFuzz_redeemSplit(uint256 payout, uint256 own, uint256 other, bool live) public pure {
        payout = bound(payout, 0, 2 ** 128);
        own = bound(own, payout, 2 ** 129);
        other = bound(other, 0, 2 ** 130);
        FeeMath.Split memory s = FeeMath.redeemSplit(payout, own, other, live);
        assertEq(s.net + s.fee, payout);
        assertEq(s.toOwn + s.toOther + s.burn + s.bounty, s.fee, "parts sum to the fee");
        assertEq(s.referrer, 0);
        assertGe(s.fee * 10_000, payout * 400, "fee >= 4%");
        if (s.fee > 0) assertLt((s.fee - 1) * 10_000, payout * 400, "fee is the ceiling");
        assertEq(s.burn, s.fee * 3_000 / 10_000);
        assertEq(s.bounty, s.fee * 1_000 / 10_000);
        uint256 mech = s.toOwn + s.toOther;
        if (live && other < own + mech - payout) assertEq(s.toOther, mech * 9_000 / 10_000);
        else assertEq(s.toOther, 0);
    }

    /// The splits never revert and always sum, at any magnitude short of a pot overflow.
    function testFuzz_splitsSumAtAnyMagnitude(uint256 amount, uint256 own, uint256 other, bool ref, bool live)
        public
        pure
    {
        own = bound(own, 0, type(uint256).max - amount);
        FeeMath.Split memory m = FeeMath.mintSplit(amount, own, other, ref, live);
        assertEq(m.toOwn + m.toOther + m.burn + m.bounty + m.referrer, m.fee);
        assertEq(m.net + m.fee, amount);
        uint256 payout = bound(amount, 0, type(uint256).max / 2);
        FeeMath.Split memory r = FeeMath.redeemSplit(payout, payout, other, live);
        assertEq(r.toOwn + r.toOther + r.burn + r.bounty, r.fee);
        assertEq(r.net + r.fee, payout);
    }

    /// Cap fills: fill + refund = gross; all of it fills when it fits; otherwise the fill is the smallest gross whose
    /// net is exactly the headroom, so the fee applies only to gross that buys something.
    function testFuzz_capFill(uint256 gross, uint256 headroom) public pure {
        (uint256 fill, uint256 refund) = FeeMath.capFill(gross, headroom);
        assertEq(fill + refund, gross);
        if (gross - FeeMath.feeOf(gross) <= headroom) {
            assertEq(fill, gross, "fits: fills entirely");
        } else {
            assertEq(fill - FeeMath.feeOf(fill), headroom, "net equals the headroom");
            if (fill > 0) assertLt(fill - 1 - FeeMath.feeOf(fill - 1), headroom, "smallest such fill");
        }
    }

    /// The same over realistic amounts with the cap partially full.
    function testFuzz_capFillPartial(uint256 gross, uint256 headroom) public pure {
        gross = bound(gross, 0, 1e30);
        headroom = bound(headroom, 0, gross - FeeMath.feeOf(gross));
        (uint256 fill, uint256 refund) = FeeMath.capFill(gross, headroom);
        assertEq(fill + refund, gross);
        assertEq(fill - FeeMath.feeOf(fill), headroom);
    }

    /// The executor bounty never exceeds the fixed cap or the ticket's own bounty share.
    function testFuzz_executorBounty(uint256 fixedBounty, uint256 bountyShare) public pure {
        uint256 b = FeeMath.executorBounty(fixedBounty, bountyShare);
        assertLe(b, fixedBounty);
        assertLe(b, bountyShare);
        assertTrue(b == fixedBounty || b == bountyShare);
    }

    /// A side's state for the flow tests: its pot, the other pot, its share supply and the virtual pair.
    struct State {
        uint256 own;
        uint256 other;
        uint256 supply;
        uint256 v;
        uint256 a;
    }

    function _bound(State memory st) internal pure {
        st.own = bound(st.own, 0, 1e30);
        st.other = bound(st.other, 0, 1e30);
        st.supply = bound(st.supply, 0, 2 ** 150);
        st.v = bound(st.v, 1, 1e18);
        st.a = bound(st.a, 1, 1e30);
    }

    /// A whole mint in the plan's order: cap fill on gross, fee split, credit the pots, price the shares at the
    /// side's NAV after its mech credit, add the net. Value is conserved, the net respects the cap, existing holders'
    /// NAV never falls, and the minter's shares are worth at most the net.
    function testFuzz_mintFlow(uint256 gross, uint256 headroom, State memory st, bool ref, bool live) public pure {
        _bound(st);
        gross = bound(gross, 0, 1e30);
        headroom = bound(headroom, 0, 2e30);

        (uint256 fill, uint256 refund) = FeeMath.capFill(gross, headroom);
        FeeMath.Split memory s = FeeMath.mintSplit(fill, st.own, st.other, ref, live);
        uint256 shares = NavMath.sharesForMint(s.net, st.own + s.toOwn, st.supply, st.v, st.a);
        uint256 newPot = st.own + s.toOwn + s.net;

        assertEq(refund + s.net + s.toOwn + s.toOther + s.burn + s.bounty + s.referrer, gross, "value conserved");
        assertLe(s.net, headroom, "the net respects the cap");
        assertTrue(
            Mul512.le(st.own + st.a, st.supply + shares + st.v, newPot + st.a, st.supply + st.v),
            "holders' NAV never falls"
        );
        assertLe(
            NavMath.ethForRedeem(shares, newPot, st.supply + shares, st.v, st.a), s.net, "minter gets at most the net"
        );
    }

    /// A whole redemption: payout at NAV, capped so the pot keeps dust, then the split. Value is conserved, the pot
    /// keeps at least dust, and the remaining holders' NAV never falls.
    function testFuzz_redeemFlow(uint256 shares, uint256 dust, State memory st, bool live) public pure {
        _bound(st);
        st.supply = bound(st.supply, 1, 2 ** 150);
        dust = bound(dust, 0, st.own);
        shares = bound(shares, 0, st.supply);

        uint256 payout = NavMath.ethForRedeem(shares, st.own, st.supply, st.v, st.a);
        if (payout > st.own - dust) payout = st.own - dust;
        FeeMath.Split memory s = FeeMath.redeemSplit(payout, st.own, st.other, live);
        uint256 newPot = st.own - payout + s.toOwn;

        assertEq(s.net + s.toOwn + s.toOther + s.burn + s.bounty, payout, "value conserved");
        assertGe(newPot, dust, "the pot keeps dust");
        assertTrue(
            Mul512.le(st.own + st.a, st.supply - shares + st.v, newPot + st.a, st.supply + st.v),
            "holders' NAV never falls"
        );
    }
}
