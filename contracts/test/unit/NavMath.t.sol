// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {Mul512} from "../utils/Mul512.sol";

/// Rounding toward the pots for NAV mints and redemptions, and the share-inflation defence of the virtual pair.
contract NavMathTest is Test {
    /// A pot and supply with a virtual pair, bounded to keep every result inside uint256.
    struct Side {
        uint256 pot;
        uint256 supply;
        uint256 v;
        uint256 a;
    }

    function _side(uint256 pot, uint256 supply, uint256 v, uint256 a) internal pure returns (Side memory s) {
        s.v = bound(v, 1, 1e18);
        s.a = bound(a, 1, 1e30);
        s.pot = bound(pot, 0, 1e30);
        s.supply = bound(supply, 0, 2 ** 150);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Examples
    // ------------------------------------------------------------------------------------------------------------

    function test_firstMintAtNav0() public pure {
        // V = 1e9 shares backed by A = 1e9 wei: NAV0 = 1 wei per share base unit.
        assertEq(NavMath.sharesForMint(1e18, 0, 0, 1e9, 1e9), 1e18);
        assertEq(NavMath.navWad(0, 0, 1e9, 1e9), 1e18);
    }

    /// T11: a donation before the first mint cannot round a later depositor down to nothing.
    function test_donationCannotInflateShares() public pure {
        // An attacker donates 100 ETH to an empty side with V = 1e9, A = 1e9; a victim then deposits 1 ETH.
        uint256 shares = NavMath.sharesForMint(1e18, 100e18, 0, 1e9, 1e9);
        assertGt(shares, 0);
        // The victim's shares are worth their deposit, less under one share's worth at the mint NAV
        // ((100e18 + A) / V, about 1e11 wei). The donation stays with the virtual shares, i.e. in the pot.
        uint256 worth = NavMath.ethForRedeem(shares, 101e18, shares, 1e9, 1e9);
        assertLe(worth, 1e18);
        assertApproxEqAbs(worth, 1e18, 1e11 + 2);
    }

    /// After repeated wipe-outs the supply can grow without bound. Redemption stays exact because the products are
    /// 512-bit: here shares · (pot + A) is about 2^262 and would overflow a plain uint256 multiply.
    function test_hugeSupplyStillRedeems() public pure {
        uint256 supply = 2 ** 200;
        uint256 eth = NavMath.ethForRedeem(supply / 2, 10e18, supply, 1e9, 1e9);
        assertApproxEqAbs(eth, (10e18 + 1e9) / 2, 1);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Fuzzed invariants
    // ------------------------------------------------------------------------------------------------------------

    /// Mints round shares down, exactly: shares = floor(net · (supply + V) / (pot + A)).
    function testFuzz_sharesForMintIsFloor(uint256 net, uint256 pot, uint256 supply, uint256 v, uint256 a) public pure {
        Side memory s = _side(pot, supply, v, a);
        net = bound(net, 0, 1e30);
        uint256 shares = NavMath.sharesForMint(net, s.pot, s.supply, s.v, s.a);
        assertTrue(Mul512.le(shares, s.pot + s.a, net, s.supply + s.v), "never more than net buys");
        assertTrue(Mul512.lt(net, s.supply + s.v, shares + 1, s.pot + s.a), "exactly the floor");
    }

    /// Redemptions round ETH down, exactly: eth = floor(shares · (pot + A) / (supply + V)).
    function testFuzz_ethForRedeemIsFloor(uint256 shares, uint256 pot, uint256 supply, uint256 v, uint256 a)
        public
        pure
    {
        Side memory s = _side(pot, supply, v, a);
        shares = bound(shares, 0, s.supply);
        uint256 eth = NavMath.ethForRedeem(shares, s.pot, s.supply, s.v, s.a);
        assertTrue(Mul512.le(eth, s.supply + s.v, shares, s.pot + s.a), "never more than NAV pays");
        assertTrue(Mul512.lt(shares, s.pot + s.a, eth + 1, s.supply + s.v), "exactly the floor");
    }

    /// Minting and immediately redeeming the same shares never returns more than was deposited.
    function testFuzz_mintThenRedeemNeverGains(uint256 net, uint256 pot, uint256 supply, uint256 v, uint256 a)
        public
        pure
    {
        Side memory s = _side(pot, supply, v, a);
        net = bound(net, 0, 1e30);
        uint256 shares = NavMath.sharesForMint(net, s.pot, s.supply, s.v, s.a);
        uint256 eth = NavMath.ethForRedeem(shares, s.pot + net, s.supply + shares, s.v, s.a);
        assertLe(eth, net);
    }

    /// A mint never lowers the NAV that existing holders see.
    function testFuzz_mintKeepsNav(uint256 net, uint256 pot, uint256 supply, uint256 v, uint256 a) public pure {
        Side memory s = _side(pot, supply, v, a);
        net = bound(net, 0, 1e30);
        uint256 shares = NavMath.sharesForMint(net, s.pot, s.supply, s.v, s.a);
        // (pot + net + A) / (supply + shares + V) >= (pot + A) / (supply + V)
        assertTrue(Mul512.le(s.pot + s.a, s.supply + shares + s.v, s.pot + net + s.a, s.supply + s.v));
    }

    /// A redemption, capped at the pot as the Market does, never lowers the NAV that remaining holders see.
    function testFuzz_redeemKeepsNav(uint256 shares, uint256 pot, uint256 supply, uint256 v, uint256 a) public pure {
        Side memory s = _side(pot, supply, v, a);
        shares = bound(shares, 0, s.supply);
        uint256 eth = NavMath.ethForRedeem(shares, s.pot, s.supply, s.v, s.a);
        if (eth > s.pot) eth = s.pot;
        // (pot - eth + A) / (supply - shares + V) >= (pot + A) / (supply + V)
        assertTrue(Mul512.le(s.pot + s.a, s.supply - shares + s.v, s.pot - eth + s.a, s.supply + s.v));
    }

    /// The payout exceeds the pot only when the pot has fallen below its virtual backing, and then by less than A.
    function testFuzz_redeemExcessBoundedByA(uint256 shares, uint256 pot, uint256 supply, uint256 v, uint256 a)
        public
        pure
    {
        Side memory s = _side(pot, supply, v, a);
        shares = bound(shares, 0, s.supply);
        uint256 eth = NavMath.ethForRedeem(shares, s.pot, s.supply, s.v, s.a);
        if (eth > s.pot) {
            assertTrue(Mul512.lt(s.pot, s.v, s.supply, s.a), "only below the virtual backing");
            assertLt(eth - s.pot, s.a);
        }
    }

    /// navWad agrees with the mint price: buying with exactly one NAV's worth gets about one whole share.
    function testFuzz_navWadIsFloor(uint256 pot, uint256 supply, uint256 v, uint256 a) public pure {
        Side memory s = _side(pot, supply, v, a);
        uint256 nav = NavMath.navWad(s.pot, s.supply, s.v, s.a);
        assertTrue(Mul512.le(nav, s.supply + s.v, s.pot + s.a, 1e18));
        assertTrue(Mul512.lt(s.pot + s.a, 1e18, nav + 1, s.supply + s.v));
    }
}
