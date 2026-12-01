// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";

/// @title KeepMath
/// @notice The keep factor and the loss payment. On each applied oracle point the losing pot keeps
///         1.0001^(-L·|Δtick|) of its balance and pays the rest to the winning pot.
/// @dev The keep factor and the loss payment in wad, with Solady's `expWad`. packages/sdk/src/math.ts mirrors it bit
/// for bit; contracts/test/vectors/math.json pins both.
library KeepMath {
    /// @dev Fixed-point one.
    uint256 internal constant WAD = 1e18;

    /// @dev ln(1.0001) × 1e18, rounded down (the spec's constant). It sits 3.36e-15 (relative) below the true value.
    uint256 internal constant LN_1_0001_WAD = 99_995_000_333_308;

    /// @dev `expWad(x)` is 0 for every x <= -EXP_ZERO_WAD, so a keep exponent at or past it keeps nothing.
    uint256 internal constant EXP_ZERO_WAD = 41_446_531_673_892_822_313;

    /// @notice Share of the losing pot it keeps after a TWAP move, as a wad: 1.0001^(-leverage · |Δtick|).
    /// @dev keep = expWad(-(leverage · dTickWad · LN_1_0001_WAD / 1e18)), the spec's expression. The exponent rounds
    ///      down and its products saturate, so the function never reverts: an exponent at or past EXP_ZERO_WAD
    ///      keeps 0. Non-increasing in both arguments, because `expWad` is monotonic.
    ///      Error against the exact 1e18 · 1.0001^(-L·|Δtick|): at most 1 wei plus (1e-18 + 3.4e-15 · y) relative,
    ///      where y = L·|Δtick|·ln(1.0001) <= 41.45. The LN_1_0001_WAD truncation leaves the keep slightly high.
    ///      Example: a 1% rise is 99.508 ticks; at L = 100 the loser keeps 0.369711.
    /// @param leverage The market's leverage L.
    /// @param dTickWad |Δtick| between the newly applied TWAP and the previous one, 1e18-scaled.
    /// @return keep The losing pot's keep factor, a wad in [0, 1e18].
    function keepWad(uint256 leverage, uint256 dTickWad) internal pure returns (uint256 keep) {
        uint256 y =
            FixedPointMathLib.saturatingMul(FixedPointMathLib.saturatingMul(leverage, dTickWad), LN_1_0001_WAD) / WAD;
        if (y >= EXP_ZERO_WAD) return 0;
        // casting to 'int256' is safe because y < EXP_ZERO_WAD < 2^255
        // forge-lint: disable-next-line(unsafe-typecast)
        keep = uint256(FixedPointMathLib.expWad(-int256(y)));
    }

    /// @notice What the losing pot pays the winning pot for a keep factor: rounded down, and never so much that the
    ///         loser drops below `dust`.
    /// @dev payment = min(floor(loserPot · (1e18 - keep) / 1e18), loserPot - dust). A pot at or below `dust`, or a
    ///      keep at or above 1e18, pays nothing. Full-precision product; never reverts.
    /// @param loserPot The losing pot's balance, in wei.
    /// @param keep The keep factor from `keepWad`, a wad.
    /// @param dust The balance a pot always keeps (DUST), so its NAV stays defined.
    /// @return payment Wei that moves from the losing pot to the winning pot.
    function lossPayment(uint256 loserPot, uint256 keep, uint256 dust) internal pure returns (uint256 payment) {
        if (loserPot <= dust || keep >= WAD) return 0;
        payment = FixedPointMathLib.fullMulDiv(loserPot, WAD - keep, WAD);
        uint256 maxPayment = loserPot - dust;
        if (payment > maxPayment) payment = maxPayment;
    }
}
