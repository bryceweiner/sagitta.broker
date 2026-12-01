// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";

/// @title NavMath
/// @notice Pot NAV with virtual shares and assets: NAV = (pot + A) / (supply + V), where V virtual shares are backed
///         by A = NAV0 · V virtual wei. The virtual pair makes a first deposit unable to inflate the share price.
/// @dev Mints round shares down and redemptions round HYPE down, so both favour the pot. Products are full precision
///      (512-bit), so nothing reverts while the answer fits in a uint256, however far the share supply grows after
///      a pot is wiped out and refilled. packages/sdk/src/math.ts mirrors this library bit for bit.
library NavMath {
    /// @dev Fixed-point one.
    uint256 internal constant WAD = 1e18;
    /// @dev navE36's one: wei per share base unit at 36 decimals (fix round 4, epochs).
    uint256 internal constant E36 = 1e36;

    /// @notice Shares that a net deposit buys at the side's NAV, rounded down.
    /// @dev shares = floor(net · (supply + V) / (pot + A)). The Market passes the pot after the mint's own mech credit
    ///      and before the net, so a minter never buys a slice of their own fee. Reverts with `FullMulDivFailed` when
    ///      pot + A is 0 or the result exceeds uint256, and with Panic(0x11) when a sum overflows.
    /// @param net The deposit after fees, in wei.
    /// @param pot The side's pot, in wei.
    /// @param supply The side's share supply, including shares queued for redemption.
    /// @param virtualShares V.
    /// @param virtualAssets A = NAV0 · V.
    /// @return shares Shares to mint.
    function sharesForMint(uint256 net, uint256 pot, uint256 supply, uint256 virtualShares, uint256 virtualAssets)
        internal
        pure
        returns (uint256 shares)
    {
        shares = FixedPointMathLib.fullMulDiv(net, supply + virtualShares, pot + virtualAssets);
    }

    /// @notice Gross HYPE that `shares` redeem for at the side's NAV, before the redeem fee, rounded down.
    /// @dev eth = floor(shares · (pot + A) / (supply + V)). Once the pot has fallen below its virtual backing
    ///      (pot · V < supply · A), redeeming the whole supply returns more than `pot`, by less than A; the Market
    ///      caps the payout. Reverts with `FullMulDivFailed` when supply + V is 0 or the result exceeds uint256, and
    ///      with Panic(0x11) when a sum overflows.
    /// @param shares Shares being redeemed.
    /// @param pot The side's pot, in wei.
    /// @param supply The side's share supply, including `shares`.
    /// @param virtualShares V.
    /// @param virtualAssets A = NAV0 · V.
    /// @return eth Gross payout in wei.
    function ethForRedeem(uint256 shares, uint256 pot, uint256 supply, uint256 virtualShares, uint256 virtualAssets)
        internal
        pure
        returns (uint256 eth)
    {
        eth = FixedPointMathLib.fullMulDiv(shares, pot + virtualAssets, supply + virtualShares);
    }

    /// @notice NAV per share as a wad, rounded down; for views and quotes, never for settlement.
    /// @dev nav = floor((pot + A) · 1e18 / (supply + V)). Reverts with `FullMulDivFailed` when supply + V is 0 or the
    ///      result exceeds uint256, and with Panic(0x11) when a sum overflows.
    /// @param pot The side's pot, in wei.
    /// @param supply The side's share supply.
    /// @param virtualShares V.
    /// @param virtualAssets A = NAV0 · V.
    /// @return nav Wei per 1e18 share base units; with 18-decimal shares, HYPE per share as a wad.
    function navWad(uint256 pot, uint256 supply, uint256 virtualShares, uint256 virtualAssets)
        internal
        pure
        returns (uint256 nav)
    {
        nav = FixedPointMathLib.fullMulDiv(pot + virtualAssets, WAD, supply + virtualShares);
    }

    /// @notice NAV per share at 36 decimals, rounded down; for views, quotes and events, never for settlement.
    /// @dev nav = floor((pot + A) · 1e36 / (supply + V)). Added in fix round 4 (epochs): a side's supply reaches 2^127
    ///      before it rolls (SettleMath.MAX_SUPPLY), and a wad NAV of a crushed pot over such a supply reads 0. With
    ///      the Market's constructor bound (DUST + A) · 1e36 ≥ 2^127 + V, a pot of at least DUST never reads 0. Reverts
    ///      like navWad.
    /// @param pot The side's pot, in wei.
    /// @param supply The side's share supply.
    /// @param virtualShares V.
    /// @param virtualAssets A = NAV0 · V.
    /// @return nav Wei per share base unit times 1e36; with 18-decimal shares, HYPE per share at 36 decimals.
    function navE36(uint256 pot, uint256 supply, uint256 virtualShares, uint256 virtualAssets)
        internal
        pure
        returns (uint256 nav)
    {
        nav = FixedPointMathLib.fullMulDiv(pot + virtualAssets, E36, supply + virtualShares);
    }
}
