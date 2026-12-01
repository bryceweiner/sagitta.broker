// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";

/// @title BurnMath
/// @notice The BurnVault's spend and floor (core.md §7.2). Each buyAndBurn spends min(5% of the vault's balance,
///         maxSpend), and DEAD must gain at least max(the price source's quote less FLOOR_DISCOUNT_BPS, the burner's
///         own minOut).
/// @dev The spend is bounded by `pot * MAX_SPEND_BPS / BPS` (5%), and fixed by this formula, never chosen by the
///      caller. The floor keeps the spend off the venue's live quote, which rule zero forbids. Every function
///      rounds down at full precision, so none overflows. packages/sdk/src/burn.ts mirrors this library bit for bit,
///      and contracts/test/vectors/burn.json pins both.
library BurnMath {
    /// @dev Basis-point denominator.
    uint256 internal constant BPS = 10_000;
    /// @dev The largest share of the vault's balance one buyAndBurn spends: 5%.
    uint256 internal constant MAX_SPEND_BPS = 500;

    /// @notice The HYPE one buyAndBurn spends: min(floor(balance · 5%), maxSpend).
    /// @param balance The vault's HYPE balance, in wei.
    /// @param maxSpend The timelock's per-call cap, in wei.
    function spendOf(uint256 balance, uint256 maxSpend) internal pure returns (uint256) {
        return FixedPointMathLib.min(FixedPointMathLib.fullMulDiv(balance, MAX_SPEND_BPS, BPS), maxSpend);
    }

    /// @notice The vault's own floor: floor(tokensAtPrice · (BPS − discountBps) / BPS).
    /// @dev Reverts with Panic(0x11) when discountBps > BPS; the vault's discount is bounded to [100, 3,000].
    /// @param tokensAtPrice The token amount the spend buys at the price source's stored-data reading.
    /// @param discountBps FLOOR_DISCOUNT_BPS.
    function floorOutOf(uint256 tokensAtPrice, uint256 discountBps) internal pure returns (uint256) {
        return FixedPointMathLib.fullMulDiv(tokensAtPrice, BPS - discountBps, BPS);
    }

    /// @notice The least DEAD must gain: max(the vault's floor, the burner's minOut).
    function minOutOf(uint256 floorOut, uint256 burnerMinOut) internal pure returns (uint256) {
        return FixedPointMathLib.max(floorOut, burnerMinOut);
    }
}
