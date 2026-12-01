// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Exact 512-bit products, so rounding checks in tests never overflow.
library Mul512 {
    /// @notice The full product a · b as (hi, lo), a · b = hi · 2^256 + lo.
    function mul(uint256 a, uint256 b) internal pure returns (uint256 hi, uint256 lo) {
        assembly ("memory-safe") {
            let mm := mulmod(a, b, not(0))
            lo := mul(a, b)
            hi := sub(sub(mm, lo), lt(mm, lo))
        }
    }

    /// @notice Whether a · b <= c · d, exactly.
    function le(uint256 a, uint256 b, uint256 c, uint256 d) internal pure returns (bool) {
        (uint256 h1, uint256 l1) = mul(a, b);
        (uint256 h2, uint256 l2) = mul(c, d);
        return h1 < h2 || (h1 == h2 && l1 <= l2);
    }

    /// @notice Whether a · b < c · d, exactly.
    function lt(uint256 a, uint256 b, uint256 c, uint256 d) internal pure returns (bool) {
        (uint256 h1, uint256 l1) = mul(a, b);
        (uint256 h2, uint256 l2) = mul(c, d);
        return h1 < h2 || (h1 == h2 && l1 < l2);
    }
}
