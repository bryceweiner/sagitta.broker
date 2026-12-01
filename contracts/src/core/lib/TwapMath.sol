// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {KeepMath} from "./KeepMath.sol";

/// @title TwapMath
/// @notice TWAP and depth math over Uniswap V3 observations: the mean tick of a window, the window's harmonic-mean
///         in-range liquidity, and that liquidity as a quote-side virtual reserve.
/// @dev `twapWad` is the mean tick in wad, floored; V3Oracle
///      reads every Pool market's reading with it. The depth functions are new and unused by the v2 core, which
///      shows depth off-chain and never enforces it (core.md v2 §2, §11.3); they keep their vectors.
///      packages/sdk/src/math.ts mirrors this library bit for bit.
library TwapMath {
    /// @notice The window has no length (its start and end timestamps are equal modulo 2^32).
    error EmptyWindow();

    /// @notice A tick outside Uniswap's [-887272, 887272].
    error TickOutOfRange();

    /// @dev Fixed-point one.
    uint256 internal constant WAD = 1e18;

    /// @dev Uniswap's tick bound, 1e18-scaled: every tick, and so every TWAP, lies in [-MAX_TICK_WAD, MAX_TICK_WAD].
    int256 internal constant MAX_TICK_WAD = 887_272e18;

    /// @notice Mean tick over a window as a 1e18-scaled tick, rounded toward negative infinity.
    /// @dev twap = floor(Δcumulative · 1e18 / Δt). Flooring matches Uniswap's OracleLibrary, which rounds its mean
    ///      tick toward negative infinity too. Exact: the error is below 1e-18 tick. Cumulatives subtract modulo 2^56
    ///      and timestamps modulo 2^32, as Uniswap V3 does, so a window that crosses either wrap still works.
    ///      Reverts with `EmptyWindow` when Δt is 0.
    /// @param startTickCumulative tickCumulative of the window's start (V3Oracle: the pair's older write).
    /// @param endTickCumulative tickCumulative of the window's end (V3Oracle: the pair's newer write).
    /// @param startTs blockTimestamp of the start.
    /// @param endTs blockTimestamp of the end.
    /// @return twap The mean tick, 1e18-scaled.
    function twapWad(int56 startTickCumulative, int56 endTickCumulative, uint32 startTs, uint32 endTs)
        internal
        pure
        returns (int256 twap)
    {
        int56 dTick;
        uint32 dt;
        unchecked {
            dTick = endTickCumulative - startTickCumulative;
            dt = endTs - startTs;
        }
        if (dt == 0) revert EmptyWindow();
        int256 n = int256(dTick) * 1e18;
        int256 d = int256(uint256(dt));
        twap = n / d;
        if (n < 0 && n % d != 0) --twap;
    }

    /// @notice Harmonic-mean in-range liquidity over a window, from Uniswap V3's secondsPerLiquidityCumulativeX128.
    /// @dev liquidity = floor(dt · 2^128 / Δ), capped at uint128 max. The caller takes Δ modulo 2^160 (unchecked
    ///      uint160 subtraction), as V3 does. Each V3 write adds floor((elapsed << 128) / max(L, 1)), at least
    ///      `elapsed`, so a real window never has Δ = 0; a zero Δ returns 0, the conservative depth. Seconds without
    ///      in-range liquidity count as L = 1 and pull the mean down, which is also conservative. V3's flooring of
    ///      each write can leave the result above the true harmonic mean by a relative (writes / Δ), which is
    ///      negligible unless L nears 2^128. Constant liquidity L <= 2^64 comes back exactly from one write and
    ///      within 1 across many. Never reverts.
    /// @param dt The window's length in seconds.
    /// @param dSecondsPerLiquidityX128 The accumulator's change over the window.
    /// @return liquidity The window's harmonic-mean liquidity.
    function harmonicLiquidity(uint32 dt, uint160 dSecondsPerLiquidityX128) internal pure returns (uint128 liquidity) {
        if (dSecondsPerLiquidityX128 == 0) return 0;
        uint256 l = (uint256(dt) << 128) / dSecondsPerLiquidityX128;
        // casting to 'uint128' is safe because the branch only casts l <= type(uint128).max
        // forge-lint: disable-next-line(unsafe-typecast)
        liquidity = l > type(uint128).max ? type(uint128).max : uint128(l);
    }

    /// @notice Quote-side virtual reserve of `liquidity` at a 1e18-scaled tick: L·√P when the quote is token1, and
    ///         L/√P when it is token0, with √P = 1.0001^(tick/2) = exp(tick · ln(1.0001) / 2).
    /// @dev With m = |tick| · LN_1_0001_WAD / 2e18 rounded down, the reserve is L · expWad(m) / 1e18 when the exponent
    ///      is non-negative and L · 1e18 / expWad(m) when it is negative. `expWad` therefore only ever sees m >= 0 and
    ///      keeps full relative precision across the whole tick range. A direct expWad(-m) would lose digits toward
    ///      the tick bounds, and all of them past |tick| ≈ 829,000, where the factor falls below 1e-18.
    ///      Rounded down. Error against the exact L · 1.0001^(±tick/2): at most 1 wei plus (3e-18 + 3.4e-15 · m)
    ///      relative, with m <= 44.4; that is under 2e-13 relative everywhere. The LN_1_0001_WAD truncation dominates.
    ///      Reverts with `TickOutOfRange` when |twapTickWad| exceeds MAX_TICK_WAD.
    /// @param liquidity In-range liquidity, e.g. from `harmonicLiquidity`.
    /// @param twapTickWad The tick, 1e18-scaled (a `twapWad` result).
    /// @param quoteIsToken1 Whether the quote token (WETH or USDG) is the pool's token1.
    /// @return reserve The quote-side virtual reserve, in the quote token's base units.
    function virtualQuoteReserve(uint128 liquidity, int256 twapTickWad, bool quoteIsToken1)
        internal
        pure
        returns (uint256 reserve)
    {
        if (twapTickWad > MAX_TICK_WAD || twapTickWad < -MAX_TICK_WAD) revert TickOutOfRange();
        int256 s = quoteIsToken1 ? twapTickWad : -twapTickWad;
        uint256 m = FixedPointMathLib.abs(s) * KeepMath.LN_1_0001_WAD / (2 * WAD);
        // casting to 'int256' is safe because |s| <= MAX_TICK_WAD bounds m below 4.5e19
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 e = uint256(FixedPointMathLib.expWad(int256(m)));
        reserve =
            s >= 0 ? FixedPointMathLib.fullMulDiv(liquidity, e, WAD) : FixedPointMathLib.fullMulDiv(liquidity, WAD, e);
    }
}
