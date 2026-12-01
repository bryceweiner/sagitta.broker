// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {TwapMath} from "../../src/core/lib/TwapMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";

/// @notice External wrappers around the math libraries, so tests can call them across a frame and expect reverts.
contract MathHarness {
    /// @notice Solady's expWad.
    function expWad(int256 x) external pure returns (int256) {
        return FixedPointMathLib.expWad(x);
    }

    /// @notice Solady's lnWad.
    function lnWad(int256 x) external pure returns (int256) {
        return FixedPointMathLib.lnWad(x);
    }

    /// @notice FeedMath.tickWad.
    function feedTickWad(int256 answer, uint256 decimals) external pure returns (bool ok, int256 tick) {
        return FeedMath.tickWad(answer, decimals);
    }

    /// @notice FeedMath.maturityTime; feedClass is IMarket.FeedClass's number.
    function maturityTime(uint8 feedClass, uint256 obs, uint256 lastObs) external pure returns (uint256) {
        return FeedMath.maturityTime(IMarket.FeedClass(feedClass), obs, lastObs);
    }

    /// @notice FeedMath.isStep.
    function isStep(int256 du) external pure returns (bool) {
        return FeedMath.isStep(du);
    }

    /// @notice KeepMath.keepWad.
    function keepWad(uint256 leverage, uint256 dTickWad) external pure returns (uint256) {
        return KeepMath.keepWad(leverage, dTickWad);
    }

    /// @notice KeepMath.lossPayment.
    function lossPayment(uint256 loserPot, uint256 keep, uint256 dust) external pure returns (uint256) {
        return KeepMath.lossPayment(loserPot, keep, dust);
    }

    /// @notice NavMath.sharesForMint.
    function sharesForMint(uint256 net, uint256 pot, uint256 supply, uint256 v, uint256 a)
        external
        pure
        returns (uint256)
    {
        return NavMath.sharesForMint(net, pot, supply, v, a);
    }

    /// @notice NavMath.ethForRedeem.
    function ethForRedeem(uint256 shares, uint256 pot, uint256 supply, uint256 v, uint256 a)
        external
        pure
        returns (uint256)
    {
        return NavMath.ethForRedeem(shares, pot, supply, v, a);
    }

    /// @notice NavMath.navWad.
    function navWad(uint256 pot, uint256 supply, uint256 v, uint256 a) external pure returns (uint256) {
        return NavMath.navWad(pot, supply, v, a);
    }

    /// @notice FeeMath.feeOf.
    function feeOf(uint256 amount) external pure returns (uint256) {
        return FeeMath.feeOf(amount);
    }

    /// @notice FeeMath.mintSplit.
    function mintSplit(uint256 fill, uint256 ownPot, uint256 otherPot, bool hasReferrer, bool otherLive)
        external
        pure
        returns (FeeMath.Split memory)
    {
        return FeeMath.mintSplit(fill, ownPot, otherPot, hasReferrer, otherLive);
    }

    /// @notice FeeMath.redeemSplit.
    function redeemSplit(uint256 payout, uint256 ownPot, uint256 otherPot, bool otherLive)
        external
        pure
        returns (FeeMath.Split memory)
    {
        return FeeMath.redeemSplit(payout, ownPot, otherPot, otherLive);
    }

    /// @notice FeeMath.capFill.
    function capFill(uint256 gross, uint256 headroom) external pure returns (uint256 fill, uint256 refund) {
        return FeeMath.capFill(gross, headroom);
    }

    /// @notice FeeMath.executorBounty.
    function executorBounty(uint256 fixedBounty, uint256 bountyShare) external pure returns (uint256) {
        return FeeMath.executorBounty(fixedBounty, bountyShare);
    }

    /// @notice TwapMath.twapWad.
    function twapWad(int56 startTickCumulative, int56 endTickCumulative, uint32 startTs, uint32 endTs)
        external
        pure
        returns (int256)
    {
        return TwapMath.twapWad(startTickCumulative, endTickCumulative, startTs, endTs);
    }

    /// @notice TwapMath.harmonicLiquidity.
    function harmonicLiquidity(uint32 dt, uint160 dSecondsPerLiquidityX128) external pure returns (uint128) {
        return TwapMath.harmonicLiquidity(dt, dSecondsPerLiquidityX128);
    }

    /// @notice TwapMath.virtualQuoteReserve.
    function virtualQuoteReserve(uint128 liquidity, int256 twapTickWad, bool quoteIsToken1)
        external
        pure
        returns (uint256)
    {
        return TwapMath.virtualQuoteReserve(liquidity, twapTickWad, quoteIsToken1);
    }
}
