// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {IMarket} from "../../interfaces/IMarket.sol";
import {KeepMath} from "./KeepMath.sol";

/// @title FeedMath
/// @notice A Chainlink round as a reading (core.md v2 §4.3, §4.5): the answer as a 1e18-scaled tick, ln(P)/ln(1.0001);
///         the time at which the round matures tickets; and the step rule, under which a move of 1.2214× or more
///         applies without paying.
/// @dev A kernel addition (pure). packages/sdk/src/math.ts mirrors every function bit for bit,
///      Solady's lnWad included, and contracts/test/vectors/math.json pins both sides. Every function is total:
///      none of them reverts on any input.
library FeedMath {
    /// @dev Equity24x5: a round observed more than this long after the previous valid one ends a closure, so it pays
    ///      its move but matures nothing new. 23 h: below the shortest closure, about 24 h.
    uint256 internal constant MAX_SILENCE = 82_800;

    /// @dev A round matures only tickets committed more than this long before its observation time, so a committer
    ///      who saw a move on a faster venue cannot ride the round after the one that prints it.
    uint256 internal constant FEED_LAG = 60;

    /// @dev A Pool-class feed's lag (a memecoin's relayed pool reading; docs/params-elysium.md, "Memecoins"): its round
    ///      for time T is the mean of the marks T - 10, T - 5 and T, and a ticket committed at c rides T = ceil5(c + 16),
    ///      so every mark it rides lies at least 6 s after its commit. maturityTime takes it for the Pool class.
    uint256 internal constant POOL_LAG = 15;

    /// @dev A move of at least this many ticks applies without paying: 1.0001^2000 = 1.22139 (core.md v2 §0 (f),
    ///      §4.3 rule 7). A 5:4 split (2,231.55 ticks, the same as 3:2 against a 20% share move) clears it by 231 ticks,
    ///      a 6:5 split (1,823.31) stays 177 ticks below it, and the largest real round (12.1%, 1,142.27 ticks) keeps
    ///      1.75× of log headroom. An earlier draft's 2,231e18 sat 0.55 tick below 5:4, so a 5:4 leg paid or not on
    ///      noise (V2F-16, V2F-18; docs/design/impl-notes.md). On Elysium a move applies unpaid only when its relayed
    ///      round is flagged STEP and isStep holds (MarketCore._apply; docs/decisions.md, "Flags").
    int256 internal constant MAX_STEP_TICK_WAD = 2_000e18;

    /// @dev Uniswap's tick bound, 1e18-scaled: a feed tick must lie in [-MAX_TICK_WAD, MAX_TICK_WAD].
    int256 internal constant MAX_TICK_WAD = 887_272e18;

    /// @dev Answers must lie in (0, 2^191): then answer · 10^(18 - decimals) < 2^251 and lnWad cannot overflow.
    uint256 internal constant ANSWER_BOUND = 1 << 191;

    /// @dev Feeds with more decimals are invalid.
    uint256 internal constant MAX_DECIMALS = 18;

    /// @notice A Chainlink answer as a 1e18-scaled tick: lnWad(answer · 10^(18 - decimals)) · 1e18 / LN_1_0001_WAD.
    /// @dev The division is signed and truncates toward zero. Valid only when 0 < answer < 2^191, decimals <= 18 and
    ///      |tick| <= MAX_TICK_WAD. Below that range the inputs return (false, 0); a tick out of range returns
    ///      (false, tick). Never reverts: the scaled answer is below 2^251, so lnWad stays under 136e18 and the
    ///      product under 1.4e38.
    ///      LN_1_0001_WAD is KeepMath's truncated ln(1.0001), so keepWad(100, |Δtick|) multiplies the same constant
    ///      back and equals exp(-100·|Δln P|) to about 1e-15 relative. Against the exact ln(P)/ln(1.0001) the tick is
    ///      3.36e-15 high in relative terms, plus under 1e-13 tick from lnWad (see the vectors' bounds).
    ///      Example: ETH at 2,285.6167 USD (228,561,670,000 at 8 decimals) is 77,347.7787 ticks.
    /// @param answer The round's answer.
    /// @param decimals The answering aggregator's decimals().
    /// @return ok Whether the round carries a valid price.
    /// @return tick The tick, 1e18-scaled.
    function tickWad(int256 answer, uint256 decimals) internal pure returns (bool ok, int256 tick) {
        // casting to 'uint256' is safe because answer > 0 is tested first
        // forge-lint: disable-next-line(unsafe-typecast)
        if (answer <= 0 || uint256(answer) >= ANSWER_BOUND || decimals > MAX_DECIMALS) return (false, 0);
        // casting to 'int256' is safe because answer < 2^191 and 10^(18 - decimals) <= 10^18 < 2^60
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 scaled = int256(uint256(answer) * 10 ** (MAX_DECIMALS - decimals));
        // casting to 'int256' is safe because LN_1_0001_WAD < 2^47
        // forge-lint: disable-next-line(unsafe-typecast)
        tick = FixedPointMathLib.lnWad(scaled) * 1e18 / int256(KeepMath.LN_1_0001_WAD);
        ok = tick <= MAX_TICK_WAD && tick >= -MAX_TICK_WAD;
    }

    /// @notice The time a round matures tickets at: a ticket matures once its commitTime is below it.
    /// @dev obs - FEED_LAG, except on an Equity24x5 feed when obs - lastObs > MAX_SILENCE: then lastObs - FEED_LAG, so
    ///      the round that ends a closure pays its move but matures nothing new; and obs - POOL_LAG on a Pool-class
    ///      feed. obs <= lastObs is never a closure (FeedReading consumes such rounds as Older first), and the result
    ///      floors at 0, so it never reverts.
    /// @param cls The feed's class (a clone arg).
    /// @param obs The round's observation time, min(startedAt, updatedAt).
    /// @param lastObs The observation time of the last valid round applied.
    /// @return time The maturity time.
    function maturityTime(IMarket.FeedClass cls, uint256 obs, uint256 lastObs) internal pure returns (uint256 time) {
        uint256 base =
            cls == IMarket.FeedClass.Equity24x5 && obs > lastObs && obs - lastObs > MAX_SILENCE ? lastObs : obs;
        time = FixedPointMathLib.zeroFloorSub(base, cls == IMarket.FeedClass.Pool ? POOL_LAG : FEED_LAG);
    }

    /// @notice Whether a move is a step: |du| >= MAX_STEP_TICK_WAD. A Feed step applies, moves the base and matures
    ///         tickets like any round, but pays nothing (core.md v2 §5.4).
    /// @param du The move, the new tick minus the last, 1e18-scaled.
    /// @return step True for a step.
    function isStep(int256 du) internal pure returns (bool step) {
        step = du >= MAX_STEP_TICK_WAD || du <= -MAX_STEP_TICK_WAD;
    }
}
