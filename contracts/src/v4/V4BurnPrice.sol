// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {IBurnPrice, IV4BurnPrice} from "../interfaces/IBurnVault.sol";
import {IV4PoolOracle, PoolKey} from "../interfaces/IV4.sol";

/// @title V4BurnPrice
/// @notice The BurnVault's price source for the house token (C3; core.md §7.2, V4-11): a floor from four proven grid
///         readings of the token's native-ETH v4 pool. grid(j) = j·600 - 1 is the second before window j opens; in
///         window k = now / 600 it reads grid(k), grid(k - 1), grid(k - 2) and grid(k - 3), each of which must be
///         Ready (else Stale). With t(sp) = what ethIn buys at sqrtPriceX96 sp:
///           tokensFor(ethIn) = max(min(t(grid k), t(grid k - 1)), t(median(grid k - 1, k - 2, k - 3)) · 90%)
///         So the floor is at least the fresh price, unless the fresh price is above the one ten minutes before it
///         (one held sell push across grid(k) cannot veto a window's burn), and never more than 10% below the median
///         of the three before it (loosening it past the slack needs held buy pushes across two of those seconds).
///         gridReadings() names those four seconds and their posters, for the BurnVault to pay each one its grid fee.
/// @dev New code; stateless, no owner, rule zero: proven readings only, never live pool state. TOKEN is currency1,
///      so a price is token per ETH = sqrtP^2 / 2^192. The vault applies its FLOOR_DISCOUNT_BPS on top.
contract V4BurnPrice is IV4BurnPrice {
    /// @notice Equal to BurnVault.BURN_PERIOD.
    uint256 public constant PERIOD = 600;
    /// @notice Anchor readings: the three grid seconds before the fresh one.
    uint256 public constant N = 3;
    uint256 public constant ANCHOR_SLACK_BPS = 1_000;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant Q96 = 1 << 96;

    // slither-disable-start naming-convention
    IV4PoolOracle internal immutable ORACLE;
    address internal immutable TOKEN;

    // slither-disable-end naming-convention

    /// @param oracle_ The token's V4PoolOracle; its pool must be (native ETH, token).
    constructor(address oracle_) {
        PoolKey memory k = IV4PoolOracle(oracle_).key();
        if (k.currency0 != address(0) || k.currency1 == address(0)) revert NotEthPool();
        ORACLE = IV4PoolOracle(oracle_);
        TOKEN = k.currency1;
    }

    /// @inheritdoc IV4BurnPrice
    function grid(uint256 j) public pure returns (uint256) {
        return j * PERIOD - 1;
    }

    /// @notice The token bought and burned (currency1 of the pool).
    function token() external view returns (address) {
        return TOKEN;
    }

    /// @inheritdoc IV4BurnPrice
    function oracle() external view returns (address) {
        return address(ORACLE);
    }

    /// @notice The floor quote for ethIn, before the vault's discount.
    function tokensFor(uint256 ethIn) external view returns (uint256 tokens) {
        uint256 t0 = tokensAt(ethIn, _sp(0));
        uint256 s1 = _sp(1);
        uint256 t1 = tokensAt(ethIn, s1);
        uint256 tFresh = t0 < t1 ? t0 : t1;
        uint256 tAnc = tokensAt(ethIn, _median(s1, _sp(2), _sp(N))) * (BPS - ANCHOR_SLACK_BPS) / BPS;
        return tFresh > tAnc ? tFresh : tAnc;
    }

    /// @inheritdoc IV4BurnPrice
    /// @dev min(sqrtP(grid k), sqrtP(grid k - 1)): the same pair, and the same choice, as tFresh in tokensFor (a lower
    ///      sqrtP buys fewer tokens). A sell push raises sqrtP, so one held across grid(k) alone no longer lifts the
    ///      burner's limit above the honest price (C3a C1, the review's veto); it takes held pushes across both.
    function freshSqrtP() external view returns (uint160) {
        uint256 s0 = _sp(0);
        uint256 s1 = _sp(1);
        // casting to 'uint160' is safe because _sp returns an oracle's uint160 sqrtPriceX96
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint160(s0 < s1 ? s0 : s1);
    }

    /// @inheritdoc IBurnPrice
    /// @dev grid(k - i) at index i, for i = 0 … N: exactly the seconds tokensFor reads in window k = now / PERIOD,
    ///      with the poster each one's oracle records (address(0) while it is Pending or Lost). Reads no price.
    function gridReadings() external view returns (uint256[4] memory taus, address[4] memory posters) {
        uint256 k = block.timestamp / PERIOD;
        for (uint256 i; i <= N; ++i) {
            uint256 tau = grid(k - i);
            taus[i] = tau;
            // casting to 'uint32' is safe because tau is a grid second at or before now (a uint32 timestamp until 2106)
            // forge-lint: disable-next-line(unsafe-typecast)
            (,,, posters[i]) = ORACLE.readingAt(uint32(tau));
        }
    }

    /// @notice ethIn · sqrtP^2 / 2^192, rounded down, in full precision.
    function tokensAt(uint256 ethIn, uint256 sqrtP) public pure returns (uint256) {
        return FixedPointMathLib.fullMulDiv(FixedPointMathLib.fullMulDiv(ethIn, sqrtP, Q96), sqrtP, Q96);
    }

    /// @dev The sqrtPriceX96 of grid(k - i) in the current window k, or Stale.
    function _sp(uint256 i) internal view returns (uint256) {
        uint256 tau = grid(block.timestamp / PERIOD - i);
        // casting to 'uint32' is safe because tau is a grid second at or before now (a uint32 timestamp until 2106)
        // forge-lint: disable-next-line(unsafe-typecast)
        (IV4PoolOracle.Status st,, uint160 sqrtP,) = ORACLE.readingAt(uint32(tau));
        if (st != IV4PoolOracle.Status.Ready) revert Stale(tau);
        return sqrtP;
    }

    function _median(uint256 a, uint256 b, uint256 c) internal pure returns (uint256) {
        if (a > b) (a, b) = (b, a);
        if (b > c) b = c;
        return a > b ? a : b;
    }
}
