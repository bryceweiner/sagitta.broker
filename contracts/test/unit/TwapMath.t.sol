// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TwapMath} from "../../src/core/lib/TwapMath.sol";
import {MathHarness} from "../utils/MathHarness.sol";
import {Mul512} from "../utils/Mul512.sol";

/// The TWAP arithmetic (the pair selection is V3Oracle's: unit/V3Oracle.t.sol), flooring and
/// wrapping, the harmonic-mean liquidity, and the quote-side virtual reserve. Expected reserves come from 60-digit
/// Python.
contract TwapMathTest is Test {
    int256 internal constant MAX_TICK_WAD = 887_272e18;

    MathHarness internal h;

    function setUp() public {
        h = new MathHarness();
    }

    // ------------------------------------------------------------------------------------------------------------
    // twapWad
    // ------------------------------------------------------------------------------------------------------------

    /// Tick 30000 held, observations 30 s apart; a 600 s window averages 30000.
    function test_twapConstantTick() public pure {
        int56 start = 30_000 * 30 * 79;
        int56 end = 30_000 * 30 * 99;
        assertEq(TwapMath.twapWad(start, end, 1_000 + 30 * 79, 1_000 + 30 * 99), 30_000e18);
    }

    /// 300 s at tick 700 then 300 s at tick 300 average 500.
    function test_twapTwoRegimes() public pure {
        int56 end = 700 * 300 + 300 * 300;
        assertEq(TwapMath.twapWad(0, end, 5_000, 5_600), 500e18);
    }

    /// 400 s at -22241 then 200 s at -21941 average -22141.
    function test_twapNegativeTicks() public pure {
        int56 end = -22_241 * 400 + -21_941 * 200;
        assertEq(TwapMath.twapWad(0, end, 1_700_000_000, 1_700_000_600), -22_141e18);
    }

    /// A mean below zero that is not a whole multiple of 1e-18 tick floors toward negative infinity, as Uniswap does.
    function test_twapFloorsTowardNegativeInfinity() public pure {
        assertEq(TwapMath.twapWad(0, -1, 0, 3), -333_333_333_333_333_334);
        assertEq(TwapMath.twapWad(0, 1, 0, 3), 333_333_333_333_333_333);
        assertEq(TwapMath.twapWad(0, -3, 0, 3), -1e18);
    }

    /// Cumulatives that cross int56's end and timestamps that cross 2^32 still give the window's mean.
    function test_twapWraps() public pure {
        int56 start = type(int56).max - 100;
        int56 end;
        unchecked {
            end = start + 6_000;
        }
        assertEq(TwapMath.twapWad(start, end, type(uint32).max - 29, 30), 100e18);
    }

    function test_twapEmptyWindowReverts() public {
        vm.expectRevert(TwapMath.EmptyWindow.selector);
        h.twapWad(0, 100, 7, 7);
    }

    /// twapWad is exactly floor(Δcumulative · 1e18 / Δt).
    function testFuzz_twapIsFloor(int56 start, int56 delta, uint32 startTs, uint32 dt) public pure {
        if (dt == 0) dt = 1;
        int56 end;
        uint32 endTs;
        unchecked {
            end = start + delta;
            endTs = startTs + dt;
        }
        int256 twap = TwapMath.twapWad(start, end, startTs, endTs);
        int256 n = int256(delta) * 1e18;
        int256 d = int256(uint256(dt));
        assertLe(twap * d, n);
        assertGt((twap + 1) * d, n);
    }

    /// Shifting both cumulatives (mod 2^56) and both timestamps (mod 2^32) leaves the mean unchanged.
    function testFuzz_twapShiftInvariant(int56 start, int56 delta, uint32 startTs, uint32 dt, int56 by, uint32 byTs)
        public
        pure
    {
        if (dt == 0) dt = 1;
        int56 end;
        uint32 endTs;
        unchecked {
            end = start + delta;
            endTs = startTs + dt;
        }
        int256 want = TwapMath.twapWad(start, end, startTs, endTs);
        unchecked {
            start += by;
            end += by;
            startTs += byTs;
            endTs += byTs;
        }
        assertEq(TwapMath.twapWad(start, end, startTs, endTs), want);
    }

    // ------------------------------------------------------------------------------------------------------------
    // harmonicLiquidity
    // ------------------------------------------------------------------------------------------------------------

    function test_harmonicEdges() public pure {
        assertEq(TwapMath.harmonicLiquidity(60, 0), 0, "zero delta: conservative 0");
        assertEq(TwapMath.harmonicLiquidity(0, 1), 0, "empty window");
        assertEq(TwapMath.harmonicLiquidity(60, 60), type(uint128).max, "capped at uint128 max");
        // a minute with no in-range liquidity: V3 counts it as L = 1
        assertEq(TwapMath.harmonicLiquidity(60, uint160(60) << 128), 1);
    }

    /// Constant liquidity L in one V3 write of (dt << 128) / L: the mean is never below L, and exactly L whenever
    /// L <= 2^64.
    function testFuzz_harmonicConstantLiquidity(uint128 liquidity, uint32 dt) public pure {
        if (liquidity == 0) liquidity = 1;
        if (dt == 0) dt = 1;
        uint160 d = (uint160(dt) << 128) / liquidity;
        uint128 mean = TwapMath.harmonicLiquidity(dt, d);
        assertGe(mean, liquidity);
        if (liquidity <= 2 ** 64) assertEq(mean, liquidity);
    }

    /// Constant liquidity L <= 2^64 across two V3 writes of any lengths: within 1 of L, never below it.
    function testFuzz_harmonicConstantLiquidityTwoWrites(uint64 liquidity, uint32 e1, uint32 e2) public pure {
        if (liquidity == 0) liquidity = 1;
        e1 = e1 % 1e6 + 1;
        e2 = e2 % 1e6 + 1;
        uint160 d = (uint160(e1) << 128) / liquidity + (uint160(e2) << 128) / liquidity;
        uint128 mean = TwapMath.harmonicLiquidity(e1 + e2, d);
        assertGe(mean, liquidity);
        assertLe(mean, uint256(liquidity) + 1);
    }

    /// Two regimes in one window: the harmonic mean lies between them and at or below the time-weighted arithmetic
    /// mean (to within a unit of rounding).
    function testFuzz_harmonicTwoRegimes(uint64 l1, uint64 l2, uint32 t1, uint32 t2) public pure {
        if (l1 == 0) l1 = 1;
        if (l2 == 0) l2 = 1;
        t1 = t1 % 1e6 + 1;
        t2 = t2 % 1e6 + 1;
        uint160 d = (uint160(t1) << 128) / l1 + (uint160(t2) << 128) / l2;
        uint256 mean = TwapMath.harmonicLiquidity(t1 + t2, d);
        assertGe(mean, l1 < l2 ? l1 : l2);
        assertLe(mean, uint256(l1 > l2 ? l1 : l2) + 1);
        assertLe(mean, (uint256(l1) * t1 + uint256(l2) * t2) / (uint256(t1) + t2) + 1);
    }

    // ------------------------------------------------------------------------------------------------------------
    // virtualQuoteReserve
    // ------------------------------------------------------------------------------------------------------------

    function test_reserveAtTickZeroIsLiquidity() public pure {
        assertEq(TwapMath.virtualQuoteReserve(1e24, 0, true), 1e24);
        assertEq(TwapMath.virtualQuoteReserve(1e24, 0, false), 1e24);
    }

    /// Against 60-digit Python: L · 1.0001^(±tick/2).
    function test_reserveExamples() public pure {
        // tick 23027 (price ~10): token1 reserve L·3.16, token0 reserve L/3.16
        assertApproxEqRel(TwapMath.virtualQuoteReserve(1e18, 23_027e18, true), 3_162_277_311_813_544_324, 1e4);
        assertApproxEqRel(TwapMath.virtualQuoteReserve(1e18, 23_027e18, false), 316_227_800_852_325_271, 1e4);
        // a memecoin at 1e-12 of its quote (tick -276324)
        assertApproxEqRel(
            TwapMath.virtualQuoteReserve(1e24, -276_324e18, false), 999_998_678_087_145_849_760_004_615_001, 1e5
        );
        // both ends of the tick range keep full relative precision
        assertApproxEqRel(
            TwapMath.virtualQuoteReserve(1e24, MAX_TICK_WAD, true),
            18_446_050_711_097_703_529_776_342_895_396_472_065_568_967,
            2e5
        );
        assertApproxEqAbs(TwapMath.virtualQuoteReserve(1e24, MAX_TICK_WAD, false), 54_212, 1);
        assertApproxEqAbs(TwapMath.virtualQuoteReserve(1e24, -MAX_TICK_WAD, true), 54_212, 1);
    }

    function test_reserveOutOfRangeReverts() public {
        vm.expectRevert(TwapMath.TickOutOfRange.selector);
        h.virtualQuoteReserve(1e18, MAX_TICK_WAD + 1, true);
        vm.expectRevert(TwapMath.TickOutOfRange.selector);
        h.virtualQuoteReserve(1e18, -MAX_TICK_WAD - 1, false);
        vm.expectRevert(TwapMath.TickOutOfRange.selector);
        h.virtualQuoteReserve(1e18, type(int256).min, true);
    }

    /// The token1-side reserve rises with the tick and the token0-side reserve falls.
    function testFuzz_reserveMonotoneInTick(uint128 liquidity, int256 t1, int256 t2) public pure {
        t1 = bound(t1, -MAX_TICK_WAD, MAX_TICK_WAD);
        t2 = bound(t2, -MAX_TICK_WAD, MAX_TICK_WAD);
        if (t1 > t2) (t1, t2) = (t2, t1);
        assertLe(TwapMath.virtualQuoteReserve(liquidity, t1, true), TwapMath.virtualQuoteReserve(liquidity, t2, true));
        assertGe(TwapMath.virtualQuoteReserve(liquidity, t1, false), TwapMath.virtualQuoteReserve(liquidity, t2, false));
    }

    /// Flipping the orientation is the same as negating the tick.
    function testFuzz_reserveSymmetric(uint128 liquidity, int256 t) public pure {
        t = bound(t, -MAX_TICK_WAD, MAX_TICK_WAD);
        assertEq(TwapMath.virtualQuoteReserve(liquidity, t, true), TwapMath.virtualQuoteReserve(liquidity, -t, false));
    }

    /// x · y = L²: the two floored reserves bracket it exactly.
    function testFuzz_reserveProduct(uint128 liquidity, int256 t) public pure {
        t = bound(t, -MAX_TICK_WAD, MAX_TICK_WAD);
        uint256 r1 = TwapMath.virtualQuoteReserve(liquidity, t, true);
        uint256 r0 = TwapMath.virtualQuoteReserve(liquidity, t, false);
        assertTrue(Mul512.le(r1, r0, liquidity, liquidity));
        assertTrue(Mul512.lt(liquidity, liquidity, r1 + 1, r0 + 1));
    }
}
