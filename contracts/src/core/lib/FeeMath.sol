// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";

/// @title FeeMath
/// @notice The 4% mint and redeem fees and their split. 60% goes to the pots: 90% of that share moves to the other
///         pot when that pot is the smaller one (Pool and Feed; on V4 markets a ramp ending at 2:1, V4-22). 30% goes
///         to burn and 10% to bounties. A mint with a referrer splits 60 / 20 burn / 10 bounty / 10 referrer.
/// @dev The funding share, the fee split and the redeem split. Every rounding favours the pots. The fee rounds up;
///      burn, bounty and referrer round down; and the pots' cut (mech) takes the dust, so the parts always sum to
///      the fee exactly. V4-22: on V4 markets SettleMath takes the funding share from fundingRamp
///      instead of `funding_share`'s comparison; mintSplit, redeemSplit and _fundingShare, Pool's and Feed's, are
///      unchanged.
///      packages/sdk/src/math.ts mirrors this library bit for bit.
library FeeMath {
    /// @dev Basis-point denominator.
    uint256 internal constant BPS = 10_000;
    /// @dev Mint fee on the filled gross and redeem fee on the gross payout: 4%.
    uint256 internal constant FEE_BPS = 400;
    /// @dev Burn share of a fee without a referrer.
    uint256 internal constant BURN_BPS = 3_000;
    /// @dev Burn share of a mint fee with a referrer.
    uint256 internal constant BURN_WITH_REFERRER_BPS = 2_000;
    /// @dev Bounty share of a fee: the executor bounty, with the rest accrued to burn (core.md v2 §7.1).
    uint256 internal constant BOUNTY_BPS = 1_000;
    /// @dev Referrer share of a mint fee with a referrer.
    uint256 internal constant REFERRER_BPS = 1_000;
    /// @dev Share of the pots' cut that moves to the other pot when that pot is the smaller one.
    uint256 internal constant FUNDING_BPS = 9_000;

    /// @notice Where one mint's or one redemption's fee goes.
    /// @dev fee == toOwn + toOther + burn + bounty + referrer, and net == amount - fee.
    struct Split {
        /// @dev 4% of the amount, rounded up.
        uint256 fee;
        /// @dev amount - fee. Mint: the deposit that buys shares. Redeem: what the recipient is paid.
        uint256 net;
        /// @dev The pots' cut (mech) that stays in the side's own pot: mech - toOther.
        uint256 toOwn;
        /// @dev Funding share moved to the other pot: 90% of mech, rounded down, when that pot is the smaller one.
        uint256 toOther;
        /// @dev Accrued for the BurnVault: 30% of the fee, or 20% with a referrer, rounded down.
        uint256 burn;
        /// @dev The ticket's bounty share: 10% of the fee, rounded down. The executor takes min(fixed, bounty).
        uint256 bounty;
        /// @dev Owed to the referrer: 10% of a mint fee with a referrer, rounded down; otherwise 0.
        uint256 referrer;
    }

    /// @notice The 4% fee on an amount, rounded up (toward the pots).
    /// @param amount A mint's filled gross or a redemption's gross payout, in wei.
    /// @return fee ceil(amount · 4 / 100). Never reverts.
    function feeOf(uint256 amount) internal pure returns (uint256 fee) {
        fee = FixedPointMathLib.fullMulDivUp(amount, FEE_BPS, BPS);
    }

    /// @notice Splits the fee on a mint's filled gross into side `own`.
    /// @dev The funding decision reads the post-mint pots before any funding moves:
    ///      90% of mech goes to the other pot when `otherLive` and otherPot < ownPot + net + mech, and otherwise all
    ///      of mech stays. The Market then credits both pots, prices the shares at the side's NAV after its `toOwn`
    ///      credit (NavMath.sharesForMint), and adds the net. Reverts with Panic(0x11) if the post-mint pot overflows.
    /// @param fill The filled gross from `capFill`, in wei.
    /// @param ownPot The minted side's pot before the mint.
    /// @param otherPot The other side's pot.
    /// @param hasReferrer Whether the recipient has a bound referrer.
    /// @param otherLive Whether the other side's real supply is at least MIN_LIVE_SUPPLY; an empty side never
    ///        receives a funding share.
    /// @return s The split.
    function mintSplit(uint256 fill, uint256 ownPot, uint256 otherPot, bool hasReferrer, bool otherLive)
        internal
        pure
        returns (Split memory s)
    {
        s.fee = feeOf(fill);
        s.net = fill - s.fee;
        s.burn = FixedPointMathLib.fullMulDiv(s.fee, hasReferrer ? BURN_WITH_REFERRER_BPS : BURN_BPS, BPS);
        s.bounty = FixedPointMathLib.fullMulDiv(s.fee, BOUNTY_BPS, BPS);
        if (hasReferrer) s.referrer = FixedPointMathLib.fullMulDiv(s.fee, REFERRER_BPS, BPS);
        uint256 mech = s.fee - s.burn - s.bounty - s.referrer;
        s.toOther = _fundingShare(mech, ownPot + (s.net + mech), otherPot, otherLive);
        s.toOwn = mech - s.toOther;
    }

    /// @notice Splits the fee on a redemption's gross payout from side `own`. Redemptions carry no referrer share.
    /// @dev The own pot pays payout - mech: the recipient's net, the burn and the bounty. The funding rule compares
    ///      otherPot with the own pot after that, ownPot + mech - payout. Reverts with
    ///      Panic(0x11) when the pot cannot cover payout - mech.
    /// @param payout The gross payout from NavMath.ethForRedeem, capped by the Market.
    /// @param ownPot The redeemed side's pot before the redemption.
    /// @param otherPot The other side's pot.
    /// @param otherLive Whether the other side's real supply is at least MIN_LIVE_SUPPLY.
    /// @return s The split; s.net is what the recipient receives.
    function redeemSplit(uint256 payout, uint256 ownPot, uint256 otherPot, bool otherLive)
        internal
        pure
        returns (Split memory s)
    {
        s.fee = feeOf(payout);
        s.net = payout - s.fee;
        s.burn = FixedPointMathLib.fullMulDiv(s.fee, BURN_BPS, BPS);
        s.bounty = FixedPointMathLib.fullMulDiv(s.fee, BOUNTY_BPS, BPS);
        uint256 mech = s.fee - s.burn - s.bounty;
        s.toOther = _fundingShare(mech, ownPot + mech - payout, otherPot, otherLive);
        s.toOwn = mech - s.toOther;
    }

    /// @notice V4-22's funding share: 90% of mech times clamp((2·own − other) / (own + other), 0, 1), rounded down. The
    ///         whole 90% moves at own ≥ 2·other, none at own ≤ other / 2, and 45% at even pots.
    /// @dev The ramp is linear in the pot share q = own / (own + other), with slope 3 between q = 1/3 and 2/3. A ticket
    ///      that changes a pot by δ moves q by at most δ / (4 · that pot), so it moves any later ticket's share by at
    ///      most 0.9 · 3 / 4 = 0.675 times its own share of the pots it changed, plus a wei (I51). The ends are decided
    ///      first, so 0 < n < d below and n cannot wrap where d does not; `mech · 9` and `d · 10` are checked, far from
    ///      overflow for the Market's pots and fees (below 2^96). FUNDING_BPS / BPS = 9 / 10, so the result is
    ///      floor(mech · 9000 · n / (10000 · d)), the own pot keeping the dust as with the switch.
    /// @param mech The pots' cut of the fee.
    /// @param ownAfter The own pot after the mint or redemption, with all of mech still in it.
    /// @param otherPot The other pot.
    /// @return toOther Wei moved to the other pot, before the receiving side's participation.
    function fundingRamp(uint256 mech, uint256 ownAfter, uint256 otherPot) internal pure returns (uint256 toOther) {
        uint256 n;
        unchecked {
            if (ownAfter > otherPot) {
                uint256 lead = ownAfter - otherPot;
                // own ≥ 2·other: the whole 90%, the switch's own fullMulDiv
                if (lead >= otherPot) return FixedPointMathLib.fullMulDiv(mech, FUNDING_BPS, BPS);
                n = ownAfter + lead;
            } else {
                uint256 lag = otherPot - ownAfter;
                // own ≤ other / 2 (both pots empty included): none
                if (lag >= ownAfter) return 0;
                n = ownAfter - lag;
            }
        }
        toOther = FixedPointMathLib.fullMulDiv(mech * 9, n, (ownAfter + otherPot) * 10);
    }

    /// @notice Gross-based cap fill: how much of a mint's gross fills under the side's cap, and the fee-free refund.
    /// @dev When the whole gross fits (gross - feeOf(gross) <= headroom) it all fills. Otherwise the fill is the
    ///      smallest gross whose net is exactly `headroom`, ceil(headroom · 10000 / 9600), so no fee is charged on gross
    ///      that buys nothing. The fee then applies to the fill only. fill + refund == gross. Never reverts.
    /// @param gross The ticket's escrowed gross, in wei.
    /// @param headroom How much more net the side's pot may take under its cap (0 when the cap is full).
    /// @return fill Gross that executes; the fee applies to it alone.
    /// @return refund Gross returned to the ticket's owner, fee-free.
    function capFill(uint256 gross, uint256 headroom) internal pure returns (uint256 fill, uint256 refund) {
        if (gross - feeOf(gross) <= headroom) return (gross, 0);
        fill = FixedPointMathLib.fullMulDivUp(headroom, BPS, BPS - FEE_BPS);
        refund = gross - fill;
    }

    /// @notice The executor's bounty for one executed ticket, credited to owed[executor].
    /// @dev min(fixedBounty, bountyShare); the Market accrues the rest of the bounty share to burn. A refund has no fee
    ///      and so no bounty share, and pays 0.
    /// @param fixedBounty The executor bounty cap (a timelocked parameter).
    /// @param bountyShare The ticket's own bounty share (Split.bounty).
    /// @return bounty Wei owed to the executor.
    function executorBounty(uint256 fixedBounty, uint256 bountyShare) internal pure returns (uint256 bounty) {
        bounty = fixedBounty < bountyShare ? fixedBounty : bountyShare;
    }

    /// @notice The funding share: 90% of mech, rounded down, moves to the other pot when it is live and smaller.
    /// @param mech The pots' cut of the fee.
    /// @param ownAfter The own pot after the mint or redemption, with all of mech still in it.
    /// @param otherPot The other pot.
    /// @param otherLive Whether the other side is live (real supply >= MIN_LIVE_SUPPLY).
    /// @return toOther Wei moved to the other pot.
    function _fundingShare(uint256 mech, uint256 ownAfter, uint256 otherPot, bool otherLive)
        private
        pure
        returns (uint256 toOther)
    {
        if (otherLive && otherPot < ownAfter) toOther = FixedPointMathLib.fullMulDiv(mech, FUNDING_BPS, BPS);
    }
}
