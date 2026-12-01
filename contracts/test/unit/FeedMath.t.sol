// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MathHarness} from "../utils/MathHarness.sol";

/// core.md v2 §10 FeedMath suite: Chainlink answers as ticks, maturity times and the step bound. Expected constants
/// come from 60-digit Python (decimal module). The shared vectors (MathVectors.t.sol) pin the TypeScript mirror.
contract FeedMathTest is Test {
    int256 internal constant WAD = 1e18;
    int256 internal constant MAX_TICK_WAD = 887_272e18;

    /// @dev ln(r) / ln(1.0001) × 1e18 for split ratios and the record round, rounded toward zero.
    int256 internal constant TICKS_5_4 = 2_231_547_083_058_318_038_847;
    int256 internal constant TICKS_6_5 = 1_823_306_727_198_672_895_318;
    int256 internal constant TICKS_3_2 = 4_054_853_810_256_990_934_165;
    int256 internal constant TICKS_12_1_PCT = 1_142_268_550_520_478_318_852;

    MathHarness internal h;

    function setUp() public {
        h = new MathHarness();
    }

    function _tick(int256 answer, uint256 decimals) internal pure returns (int256 t) {
        bool ok;
        (ok, t) = FeedMath.tickWad(answer, decimals);
        assertTrue(ok, "valid answer");
    }

    // ------------------------------------------------------------------------------------------------------------
    // tickWad
    // ------------------------------------------------------------------------------------------------------------

    /// ETH at 2,285.6167 USD (228,561,670,000 at 8 decimals): ln(P)/ln(1.0001) = 77,347.778706180724405e18. With the
    /// contracts' truncated ln(1.0001) the tick is 3.36e-15 relative higher, 77,347.778706180983790744e18; lnWad's
    /// approximation adds under 2e-15 tick.
    function test_tickWadMatchesLnOverLn10001() public pure {
        int256 t = _tick(228_561_670_000, 8);
        assertEq(t, 77_347_778_706_180_983_789_191, "bit-exact with the TypeScript mirror");
        assertApproxEqAbs(t, 77_347_778_706_180_983_790_744, 2_000, "spec value, exact ln");
        assertApproxEqRel(t, 77_347_778_706_180_724_405_019, 4e3, "exact ln(P)/ln(1.0001), within 4e-15");
    }

    /// The same price at any decimals is the same tick: the answer is scaled to 18 decimals first.
    function test_tickWadIgnoresDecimalsOfOnePrice() public pure {
        int256 t = _tick(228_561_670_000, 8);
        assertEq(_tick(2_285_616_700_000_000_000_000, 18), t);
        assertEq(_tick(2_285_616_700, 6), t);
    }

    /// The five exchange-rate feeds answer with 18 decimals (wstETH/stETH, syrupUSDC/USDC, syrupUSDT/USDT,
    /// syrupUSDG/USDG and weETH/eETH, read on 2026-11-04): each tick is bit-exact with the TypeScript mirror and within
    /// 4e-15 of the exact ln(rate)/ln(1.0001) (60-digit reference).
    function test_exchangeRateAnswersAt18Decimals() public pure {
        int256[5] memory answers = [
            int256(1_248_342_765_338_037_509),
            1_191_292_387_698_243_689,
            1_151_096_043_016_928_026,
            1_017_540_986_177_037_720,
            1_107_242_862_044_553_851
        ];
        int256[5] memory mirror = [
            int256(2_218_279_746_098_899_018_823),
            1_750_475_096_831_432_145_860,
            1_407_216_049_774_455_151_575,
            173_897_882_098_678_961_082,
            1_018_781_108_046_602_404_512
        ];
        int256[5] memory exact = [
            int256(2_218_279_746_098_891_580_644),
            1_750_475_096_831_426_285_229,
            1_407_216_049_774_450_436_332,
            173_897_882_098_678_383_306,
            1_018_781_108_046_598_993_537
        ];
        for (uint256 i; i < 5; ++i) {
            int256 t = _tick(answers[i], 18);
            assertEq(t, mirror[i], "bit-exact with the TypeScript mirror");
            assertApproxEqRel(t, exact[i], 4e3, "exact ln(rate)/ln(1.0001), within 4e-15");
        }
        // a 0.05% rate step (the deviation threshold) is 4.9995 ticks: at 100× it pays about 4.9% of the losing pot
        int256 du = _tick(1_248_967_000_000_000_000, 18) - _tick(1_248_342_765_338_037_509, 18);
        assertApproxEqAbs(du, 4_999_507_028_256_816_000, 1e9, "ln(1.0005) / ln(1.0001)");
    }

    /// Decimals only scale: an answer at d <= 18 decimals and the same price at 18 decimals give the same tick and the
    /// same validity, for every answer that fits the 2^191 bound once scaled.
    function testFuzz_eighteenDecimalsSameTickAsFewer(uint256 answer, uint8 decimals) public pure {
        uint256 d = bound(decimals, 0, 18);
        uint256 scale = 10 ** (18 - d);
        answer = bound(answer, 1, (FeedMath.ANSWER_BOUND - 1) / scale);
        // casting to 'int256' is safe because answer · scale < 2^191
        // forge-lint: disable-next-line(unsafe-typecast)
        (bool okD, int256 tD) = FeedMath.tickWad(int256(answer), d);
        // forge-lint: disable-next-line(unsafe-typecast)
        (bool ok18, int256 t18) = FeedMath.tickWad(int256(answer * scale), 18);
        assertEq(okD, ok18);
        assertEq(tD, t18);
    }

    /// The keep factor on a feed: a 1% round is 99.508 ticks and keeps 0.369711 of the losing pot at 100×.
    function test_onePercentRoundKeeps0_369711() public pure {
        int256 du = _tick(101_000_000, 8) - _tick(100_000_000, 8);
        // ln(1.01)/ln(1.0001) = 99.508283614192e18 with the exact constant
        assertApproxEqAbs(du, 99_508_283_614_192_134_455, 1e6, "99.508 ticks");
        // casting to 'uint256' is safe because du > 0
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 keep = KeepMath.keepWad(100, uint256(du));
        assertEq(keep / 1e12, 369_711, "keeps 0.369711");
        // (1/1.01)^100 = 0.369711212329119261
        assertApproxEqAbs(keep, 369_711_212_329_119_261, 1e6, "exp(-100 |dln P|) to 1e-12");
    }

    function test_rejectsNonPositive() public pure {
        (bool ok, int256 t) = FeedMath.tickWad(0, 8);
        assertFalse(ok);
        assertEq(t, 0);
        (ok, t) = FeedMath.tickWad(-1, 8);
        assertFalse(ok);
        assertEq(t, 0);
        (ok, t) = FeedMath.tickWad(type(int256).min, 0);
        assertFalse(ok);
        assertEq(t, 0);
    }

    function test_rejectsAnswerAtOrAbove2pow191() public pure {
        for (uint256 d; d <= 18; ++d) {
            (bool ok, int256 t) = FeedMath.tickWad(int256(FeedMath.ANSWER_BOUND), d);
            assertFalse(ok);
            assertEq(t, 0);
            (ok, t) = FeedMath.tickWad(type(int256).max, d);
            assertFalse(ok);
            assertEq(t, 0);
        }
        // just below the bound the inputs are valid, and only the tick range decides
        (bool ok2, int256 t2) = FeedMath.tickWad(int256(FeedMath.ANSWER_BOUND - 1), 18);
        assertFalse(ok2, "P = 3.1e39 is past 1.0001^887272");
        assertGt(t2, MAX_TICK_WAD);
    }

    function test_rejectsDecimalsAbove18() public pure {
        uint256[4] memory ds = [uint256(19), 20, 255, type(uint256).max];
        for (uint256 i; i < ds.length; ++i) {
            (bool ok, int256 t) = FeedMath.tickWad(100_000_000, ds[i]);
            assertFalse(ok);
            assertEq(t, 0);
        }
        assertTrue(_tick(1, 18) < 0, "18 decimals is valid");
    }

    /// 1.0001^887272 is about 3.4e38: P = 1e38 is in range and P = 1e39 is past it. The lower bound cannot be reached:
    /// the smallest price, 1e-18, is -414,486 ticks.
    function test_rejectsTickBeyondMaxTick() public pure {
        (bool ok, int256 t) = FeedMath.tickWad(1e38, 0);
        assertTrue(ok);
        assertLt(t, MAX_TICK_WAD);
        (ok, t) = FeedMath.tickWad(1e39, 0);
        assertFalse(ok);
        assertGt(t, MAX_TICK_WAD, "the out-of-range tick is returned");
        (ok, t) = FeedMath.tickWad(1, 18);
        assertTrue(ok);
        assertApproxEqAbs(t, -414_486e18, 1e18);
    }

    /// Nothing in tickWad can revert, for any answer and decimals.
    function testFuzz_tickNeverReverts(int256 answer, uint256 decimals) public view {
        (bool ok, int256 t) = h.feedTickWad(answer, decimals);
        // casting to 'uint256' is safe because answer > 0 is tested first
        // forge-lint: disable-next-line(unsafe-typecast)
        if (answer <= 0 || uint256(answer) >= FeedMath.ANSWER_BOUND || decimals > 18) {
            assertFalse(ok);
            assertEq(t, 0);
        } else {
            assertEq(ok, t <= MAX_TICK_WAD && t >= -MAX_TICK_WAD);
        }
    }

    /// lnWad is monotonic, so the tick never falls as the answer rises.
    function testFuzz_tickMonotonicInAnswer(uint256 a, uint256 b, uint8 decimals) public pure {
        uint256 d = bound(decimals, 0, 18);
        a = bound(a, 1, FeedMath.ANSWER_BOUND - 1);
        b = bound(b, a, FeedMath.ANSWER_BOUND - 1);
        // casting to 'int256' is safe because both are below 2^191
        // forge-lint: disable-next-line(unsafe-typecast)
        (, int256 ta) = FeedMath.tickWad(int256(a), d);
        // forge-lint: disable-next-line(unsafe-typecast)
        (, int256 tb) = FeedMath.tickWad(int256(b), d);
        assertLe(ta, tb);
    }

    /// An independent check of the logarithm: 1.0001^tick, through expWad, gives the price back to 1e-12.
    function testFuzz_tickInvertsThroughExp(uint256 answer, uint8 decimals) public pure {
        uint256 d = bound(decimals, 0, 18);
        // prices from 1e-8 to 1e12 at d decimals
        uint256 lo = d >= 8 ? 10 ** (d - 8) : 1;
        answer = bound(answer, lo, 10 ** (d + 12));
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 t = _tick(int256(answer), d);
        // tick · ln(1.0001) is ln(P), so exp of it times 1e18 is the 18-decimal price
        // casting to 'int256' is safe because LN_1_0001_WAD < 2^47
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 lnP = t * int256(KeepMath.LN_1_0001_WAD) / WAD;
        uint256 back = uint256(FixedPointMathLib.expWad(lnP));
        uint256 want = answer * 10 ** (18 - d);
        // 1e-12 relative, or 2 wei: expWad rounds to the wei, which is more than 1e-12 of a price below 1e-6 (integrator
        // fix: the bare relative bound failed intermittently, e.g. answer 11,904 at 10 decimals was 1 wei short)
        uint256 tol = want / 1e12 > 2 ? want / 1e12 : 2;
        assertApproxEqAbs(back, want, tol, "1e-12 relative or 2 wei");
    }

    // ------------------------------------------------------------------------------------------------------------
    // isStep
    // ------------------------------------------------------------------------------------------------------------

    /// 2,000 ticks is a step and one wei-tick less is not; 2,231 (core.md's bound) and 2,230 are both steps now.
    function test_stepBoundary() public pure {
        assertTrue(FeedMath.isStep(2_000e18));
        assertTrue(FeedMath.isStep(-2_000e18));
        assertFalse(FeedMath.isStep(2_000e18 - 1));
        assertFalse(FeedMath.isStep(-2_000e18 + 1));
        assertTrue(FeedMath.isStep(2_231e18));
        assertTrue(FeedMath.isStep(2_230e18));
        assertFalse(FeedMath.isStep(0));
        assertTrue(FeedMath.isStep(type(int256).min), "no overflow at int256's end");
        assertTrue(FeedMath.isStep(type(int256).max));
    }

    /// V2F-16/18: a 5:4 split is a step with 231 ticks of margin either way, even when the share moves 2% against it,
    /// as is 3:2 shown against a 20% share move (the same 1.25×). A 6:5 split pays (R3), 177 ticks below the bound;
    /// the largest real round (12.1%) pays with 1.75× of log headroom.
    function test_stepBoundClearsSplitRatios() public pure {
        int256 fiveFour = _tick(500_000_000, 8) - _tick(400_000_000, 8);
        assertApproxEqRel(fiveFour, TICKS_5_4, 4e3, "the LN_1_0001_WAD truncation: 3.36e-15 relative");
        assertTrue(FeedMath.isStep(fiveFour) && FeedMath.isStep(-fiveFour));
        int256 twoPct = 198_036_174_110_431_576_554; // ln(1.02)/ln(1.0001)
        assertTrue(FeedMath.isStep(fiveFour - twoPct) && FeedMath.isStep(-fiveFour + twoPct));
        assertTrue(FeedMath.isStep(TICKS_3_2 - TICKS_6_5));
        assertFalse(FeedMath.isStep(TICKS_6_5) || FeedMath.isStep(-TICKS_6_5));
        assertFalse(FeedMath.isStep(TICKS_12_1_PCT) || FeedMath.isStep(-TICKS_12_1_PCT));
        assertGt(FeedMath.MAX_STEP_TICK_WAD * 100, TICKS_12_1_PCT * 175, "1.75x headroom over the record round");
        // the equity launch bug, 1e8× then back: 184,216 ticks each way
        int256 bug = _tick(3_884_600_000_000_000_000, 8) - _tick(38_892_615_000, 8);
        assertTrue(FeedMath.isStep(bug) && FeedMath.isStep(-bug));
    }

    function testFuzz_isStepIsSymmetric(int256 du) public pure {
        vm.assume(du != type(int256).min);
        assertEq(FeedMath.isStep(du), FeedMath.isStep(-du));
        assertEq(FeedMath.isStep(du), FixedPointMathLib.abs(du) >= uint256(FeedMath.MAX_STEP_TICK_WAD));
    }

    // ------------------------------------------------------------------------------------------------------------
    // maturityTime
    // ------------------------------------------------------------------------------------------------------------

    function test_maturityTimeSubtractsFeedLag() public pure {
        uint256 last = 1_793_307_044; // LINK r4473
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Crypto, last + 120, last), last + 60);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Equity24x5, last + 120, last), last + 60);
        // a crypto round after any gap matures normally
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Crypto, last + 288_000, last), last + 288_000 - 60);
        assertEq(FeedMath.FEED_LAG, 60);
    }

    /// TSLA r122 (Friday 20:02:23 UTC) then r123 (Monday 00:01:12 UTC, 52 h later): the closure-ending round matures
    /// at r122's observation less FEED_LAG, which matures nothing new. 23 h exactly is not a closure; one second more
    /// is.
    function test_equityClosureRoundMaturesNothingNew() public pure {
        uint256 r122 = 1_782_504_143;
        uint256 r123 = 1_782_691_272;
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Equity24x5, r123, r122), r122 - 60);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Crypto, r123, r122), r123 - 60);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Equity24x5, r122 + 82_800, r122), r122 + 82_800 - 60);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Equity24x5, r122 + 82_801, r122), r122 - 60);
    }

    /// The Pool class (a memecoin's relayed pool reading; the memecoins plan, M1) takes POOL_LAG, 15 s, after any gap:
    /// it has no closure. FeedReading takes the same rule for a Pool-class market (FeedReading.t.sol, PoolFeeds.t.sol).
    function test_maturityTimeTakesPoolLagForThePoolClass() public pure {
        uint256 last = 1_796_049_661; // the M0 fixture block's time
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, last + 120, last), last + 105);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, last + 82_801, last), last + 82_801 - 15);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, last, last + 30), last - 15);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, 16, 0), 1);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, 15, 0), 0);
        assertEq(FeedMath.maturityTime(IMarket.FeedClass.Pool, 14, 0), 0);
        assertEq(FeedMath.POOL_LAG, 15);
    }

    /// Total: obs at or below lastObs is never a closure, and the result floors at 0. Every class, Pool included.
    function testFuzz_maturityTimeNeverReverts(uint8 cls, uint256 obs, uint256 lastObs) public view {
        uint8 c = uint8(bound(cls, 0, 2));
        uint256 t = h.maturityTime(c, obs, lastObs);
        assertLe(t, obs);
        uint256 lag = c == 2 ? 15 : 60;
        bool closure = c == 1 && obs > lastObs && obs - lastObs > 82_800;
        if (!closure) assertEq(t, obs >= lag ? obs - lag : 0);
        else assertEq(t, lastObs >= lag ? lastObs - lag : 0);
    }
}
