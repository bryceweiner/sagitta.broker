// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {Mul512} from "../utils/Mul512.sol";

/// Known values of the keep factor and the loss payment, the spec's worked examples, and fuzzed invariants of both.
/// Expected constants come from 60-digit Python (decimal module).
contract KeepMathTest is Test {
    uint256 internal constant WAD = 1e18;

    /// @dev |Δtick| of a move by ratio r, as ln(r) / ln(1.0001) × 1e18, rounded down.
    uint256 internal constant TICKS_1_PCT = 99_508_283_614_192_134_455; // 1.01
    uint256 internal constant TICKS_5_PCT = 487_926_036_369_840_373_190; // 1.05
    uint256 internal constant TICKS_0_7_PCT = 69_759_625_112_993_425_467; // 1.007
    uint256 internal constant TICKS_7_2_PCT = 695_295_388_938_071_869_926; // 1.072
    uint256 internal constant TICKS_8_PCT = 769_648_891_240_541_369_606; // 1.08
    uint256 internal constant TICKS_2_01_PCT = 199_016_567_228_384_268_911; // 1.0201 = 1.01^2

    // ------------------------------------------------------------------------------------------------------------
    // known values
    // ------------------------------------------------------------------------------------------------------------

    /// A 1% rise (99.5 ticks) at L = 100 keeps (1/1.01)^100 within 1e-9.
    function test_keepFactorL100() public pure {
        uint256 keep = KeepMath.keepWad(100, TICKS_1_PCT);
        // (1/1.01)^100 = 0.369711212329119261180
        assertApproxEqAbs(keep, 369_711_212_329_119_261, 1e9, "within 1e-9");
        assertEq(keep / 1e13, 36_971, "the spec's 0.36971");
    }

    /// Solady's expWad against f64: within want · 1e-12 + 1e-18 of exp(-y) at each point, and 0
    /// at y = 44.
    function test_expMatches() public pure {
        uint128[13] memory ys = [uint128(0), 1e9, 1e14, 1e16, 3e17, 69e16, 7e17, 1e18, 25e17, 5e18, 10e18, 20e18, 40e18];
        // floor(exp(-y) × 1e18)
        uint128[13] memory wants = [
            uint128(1e18),
            999_999_999_000_000_000,
            999_900_004_999_833_337,
            990_049_833_749_168_053,
            740_818_220_681_717_866,
            501_576_069_066_055_533,
            496_585_303_791_409_514,
            367_879_441_171_442_321,
            82_084_998_623_898_795,
            6_737_946_999_085_467,
            45_399_929_762_484,
            2_061_153_622,
            4
        ];
        for (uint256 i; i < ys.length; ++i) {
            uint256 got = uint256(FixedPointMathLib.expWad(-int256(uint256(ys[i]))));
            assertApproxEqAbs(got, wants[i], wants[i] / 1e12 + 1, vm.toString(uint256(ys[i])));
        }
        assertEq(FixedPointMathLib.expWad(-44e18), 0);
    }

    /// The loss payment at keep factors of one, zero and a quarter.
    function test_lossAndKeep() public pure {
        assertEq(KeepMath.lossPayment(1_000_000, WAD, 0), 0);
        assertEq(KeepMath.lossPayment(1_000_000, 0, 0), 1_000_000);
        assertEq(KeepMath.lossPayment(1_000_000, WAD / 4, 0), 750_000);
    }

    // ------------------------------------------------------------------------------------------------------------
    // The spec's worked examples
    // ------------------------------------------------------------------------------------------------------------

    /// "At L = 100 a 1% move pays 63% of the losing pot and a 5% move pays 99%."
    function test_spec_payoutsAt100x() public pure {
        assertEq(KeepMath.lossPayment(1e18, KeepMath.keepWad(100, TICKS_1_PCT), 0) / 1e16, 63);
        assertEq(KeepMath.lossPayment(1e18, KeepMath.keepWad(100, TICKS_5_PCT), 0) / 1e16, 99);
    }

    /// "Half the losing pot moves on a 0.7% TWAP change. At 10× the same half takes 7.2%."
    function test_spec_halfPot() public pure {
        assertEq(KeepMath.keepWad(100, TICKS_0_7_PCT) / 1e15, 497); // keeps 0.4978
        assertEq(KeepMath.keepWad(10, TICKS_7_2_PCT) / 1e15, 498); // keeps 0.4989
    }

    /// "If UP holds 1 ETH and DOWN holds 9 ETH, a 1% rise pays UP 5.67 ETH."
    function test_spec_skewPaysTheLonelySide() public pure {
        assertEq(KeepMath.lossPayment(9e18, KeepMath.keepWad(100, TICKS_1_PCT), 0) / 1e16, 567);
    }

    /// "On a 4 ETH pool at 100×, an 8% push takes 99.95% of a 1 ETH losing pot."
    function test_spec_eightPercentPush() public pure {
        assertEq(KeepMath.lossPayment(1e18, KeepMath.keepWad(100, TICKS_8_PCT), 0) / 1e14, 9995);
    }

    /// "Moves compound. Two 1% rises pay the same as one 2.01% rise."
    function test_spec_movesCompound() public pure {
        uint256 k = KeepMath.keepWad(100, TICKS_1_PCT);
        assertApproxEqAbs(k * k / WAD, KeepMath.keepWad(100, TICKS_2_01_PCT), 8);
    }

    /// No move, or no leverage, keeps everything; past expWad's zero threshold, nothing.
    function test_keepEdges() public pure {
        assertEq(KeepMath.keepWad(100, 0), WAD);
        assertEq(KeepMath.keepWad(0, TICKS_5_PCT), WAD);
        assertEq(KeepMath.keepWad(0, type(uint256).max), WAD);
        assertEq(KeepMath.keepWad(100, 1), WAD, "a 1e-18 tick move rounds to no move");
        assertEq(KeepMath.keepWad(100, 887_272e18 * 2), 0);
        assertEq(KeepMath.keepWad(type(uint256).max, type(uint256).max), 0, "saturates instead of reverting");
        assertEq(KeepMath.lossPayment(5e9, 0, 1e9), 4e9, "a full loss still leaves dust");
        assertEq(KeepMath.lossPayment(1e9, 0, 1e9), 0, "a pot at dust pays nothing");
        assertEq(KeepMath.lossPayment(1e18, WAD + 1, 0), 0, "keep above 1 is clamped");
    }

    // ------------------------------------------------------------------------------------------------------------
    // Fuzzed invariants
    // ------------------------------------------------------------------------------------------------------------

    /// keepWad never reverts and stays in [0, 1e18], for any inputs.
    function testFuzz_keepInRange(uint256 leverage, uint256 dTickWad) public pure {
        assertLe(KeepMath.keepWad(leverage, dTickWad), WAD);
    }

    /// The keep factor is non-increasing in |Δtick|, over the whole uint256 domain.
    function testFuzz_keepMonotoneInDTick(uint256 leverage, uint256 d1, uint256 d2) public pure {
        if (d1 > d2) (d1, d2) = (d2, d1);
        assertGe(KeepMath.keepWad(leverage, d1), KeepMath.keepWad(leverage, d2));
    }

    /// The same over realistic moves (where the keep is strictly between 0 and 1), including adjacent inputs.
    function testFuzz_keepMonotoneInDTickRealistic(uint256 leverage, uint256 d1, uint256 step) public pure {
        leverage = bound(leverage, 1, 100);
        d1 = bound(d1, 0, 5_000e18);
        uint256 d2 = d1 + bound(step, 0, 1e18);
        assertGe(KeepMath.keepWad(leverage, d1), KeepMath.keepWad(leverage, d2));
        assertGe(KeepMath.keepWad(leverage, d1), KeepMath.keepWad(leverage, d1 + 1));
    }

    /// The keep factor is non-increasing in leverage.
    function testFuzz_keepMonotoneInLeverage(uint256 l1, uint256 l2, uint256 dTickWad) public pure {
        l1 = bound(l1, 0, 1_000);
        l2 = bound(l2, 0, 1_000);
        if (l1 > l2) (l1, l2) = (l2, l1);
        dTickWad = bound(dTickWad, 0, 2 * 887_272e18);
        assertGe(KeepMath.keepWad(l1, dTickWad), KeepMath.keepWad(l2, dTickWad));
    }

    /// Two moves in a row keep the same as one combined move, to within a few wei.
    function testFuzz_movesCompound(uint256 leverage, uint256 a, uint256 b) public pure {
        leverage = bound(leverage, 1, 100);
        a = bound(a, 0, 3_000e18);
        b = bound(b, 0, 3_000e18);
        uint256 twoSteps = KeepMath.keepWad(leverage, a) * KeepMath.keepWad(leverage, b) / WAD;
        assertApproxEqAbs(twoSteps, KeepMath.keepWad(leverage, a + b), 8);
    }

    /// The loss payment never takes the loser below dust, and never exceeds the pot.
    function testFuzz_lossPaymentKeepsDust(uint256 loserPot, uint256 keep, uint256 dust) public pure {
        uint256 payment = KeepMath.lossPayment(loserPot, keep, dust);
        assertLe(payment, loserPot);
        if (loserPot <= dust) assertEq(payment, 0);
        else assertGe(loserPot - payment, dust);
    }

    /// The loss payment rounds down: the loser never pays more than loserPot · (1 - keep), and pays exactly its
    /// floor unless the dust cap binds.
    function testFuzz_lossPaymentRoundsDown(uint256 loserPot, uint256 keep, uint256 dust) public pure {
        keep = bound(keep, 0, WAD);
        uint256 payment = KeepMath.lossPayment(loserPot, keep, dust);
        assertTrue(Mul512.le(payment, WAD, loserPot, WAD - keep), "pays at most the exact amount");
        if (loserPot > dust && payment < loserPot - dust) {
            assertTrue(Mul512.lt(loserPot, WAD - keep, payment + 1, WAD), "and exactly its floor");
        }
    }

    /// A larger keep never pays more.
    function testFuzz_lossPaymentMonotoneInKeep(uint256 loserPot, uint256 k1, uint256 k2, uint256 dust) public pure {
        if (k1 > k2) (k1, k2) = (k2, k1);
        assertGe(KeepMath.lossPayment(loserPot, k1, dust), KeepMath.lossPayment(loserPot, k2, dust));
    }
}
