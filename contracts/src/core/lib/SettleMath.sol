// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {FeeMath} from "./FeeMath.sol";
import {NavMath} from "./NavMath.sol";

/// @title SettleMath
/// @notice One mint's and one redeem's settlement arithmetic on a market's pots and supplies (core.md v2 §5.7,
///         §5.8): the 4% fee and its split, the funding share (90% to the smaller pot; V4's ramp, V4-22),
///         the revival price, the live-supply rules and the ownerless-HYPE rules. The Market's executions and its
///         previews both call it, so a preview is the execution that would happen on the same storage.
/// @dev Pure; composes the kernel (FeeMath, NavMath) and never reverts on values the Market can hold (pots below
///      2^96, supplies at most MAX_SUPPLY = 2^127, V >= 1, A >= 2). packages/sdk/src/market.ts (settleMint,
///      settleRedeem, rollSupply, carry) mirrors it bit for bit, and contracts/test/vectors/math.json pins both
///      (`settleMint`, `settleRedeem`, `rollSupply`, `carry`).
///
///      Epochs (fix round 4, owner 2026-11-05; core.md §5.12): at 100× two-sided play shrinks both NAVs on every round
///      trip, so a side's supply grows geometrically. A mint that would take its side past MAX_SUPPLY rolls the side
///      first: every unit outstanding converts to a fresh epoch at the ratio rollSupply fixes (NAV_old / NAV0,
///      rounded down), and the mint is priced in the new units. Liveness is read before the roll, so a roll changes no
///      price, split or revival.
///      `redeem`: the pro-rata gross, the fee out of the payout, the split and the funding share when the other pot is
///      the smaller one. `mint` follows the build plan's mint steps
///      (the funding split from the post-mint pots, the price after the own-pot credit). FeeMath.reroute is not
///      used (V2F-20): a side left dead keeps no mech, inline below.
///
///      The funding ramp (V4-22; core.md §4.6): on a V4 market the funding share is FeeMath.fundingRamp's, a linear ramp
///      in the pot split ending at 2:1, in place of the smaller-pot switch, so a ticket moves a later ticket's
///      funding share by at most 0.675 times its own share of the pots (I51). Pool and Feed keep the switch.
///
///      Participation (V4-21; core.md §4.6): on a V4 market (`continuous`) nothing switches at MIN_LIVE_SUPPLY.
///      Every fee part a ticket leaves in a side is scaled by that side's participation, ρ(s) = 0 for an empty side,
///      else min(1, (s + V) / (MIN_LIVE_SUPPLY + V)), rounded down (`participate`), the move payment's own factor:
///      - the funding share at the receiving side's ρ (a redeem's also at its own side's ρ after the fill), the rest
///        kept by the own side;
///      - the own side keeps its cut at its ρ after the fill, and the rest is ownerless and burns (mechToBurn), as a
///        dead side's whole cut does on Pool and Feed;
///      - a mint prices its shares after the part of its own cut the side's ρ before the fill gives the holders
///        already there, so the revival price fades into the live one;
///      - a mint never refunds BelowLive: a side short of MIN_LIVE_SUPPLY plays at reduced size.
///      A ticket of t units moves ρ by at most t / (MIN_LIVE_SUPPLY + V), so it steers any part of a later ticket's
///      fee by at most that fraction of it, which is its own share of that part on a side below the threshold (plus
///      V / (MIN_LIVE_SUPPLY + V) of it at the empty step, to the virtual pair). Pool and Feed (`continuous` false)
///      keep D-36's binary rule exactly: the four-argument `mint` and `redeem` are the binary ones.
library SettleMath {
    /// @notice A mint's outcome. ZeroShares, SupplyCap and BelowLive equal IMarket.RefundReason's numbers.
    enum MintOutcome {
        // the mint fills
        Fill,
        // the net buys 0 shares
        ZeroShares,
        // the shares would pass MAX_SUPPLY even after a roll (unreachable: core.md §5.12 bounds a rolled fill below 2^126)
        SupplyCap,
        // a mint into a dead side would leave it below MIN_LIVE_SUPPLY (Pool and Feed; never on V4, V4-21)
        BelowLive
    }

    /// @notice What a mint does. When outcome != Fill the whole gross is refunded and nothing else applies.
    struct Mint {
        MintOutcome outcome;
        /// @dev The fee split of the gross (FeeMath.mintSplit): fee, net, toOwn, toOther, burn, bounty, referrer.
        ///      fee == toOwn + toOther + burn + bounty + referrer + mechToBurn.
        FeeMath.Split split;
        /// @dev Shares bought at the side's NAV after its own-pot credit (before it, on a revival; V4: after the part
        ///      of it the side's participation gives its holders), in the units of the epoch the fill lands in (the
        ///      next one when `rolls`).
        uint256 shares;
        /// @dev That NAV, wei per share base unit at 36 decimals (NavMath.navE36).
        uint256 navE36;
        /// @dev Pool and Feed: the side was dead before the mint (a revival when it fills). V4: the fill takes the
        ///      side from below MIN_LIVE_SUPPLY to it or above (full participation).
        bool revives;
        /// @dev The mint would take the side past MAX_SUPPLY, so it rolls the side to a new epoch first.
        bool rolls;
        /// @dev When `rolls`: the side's supply in the new epoch's units, before the mint's shares: rollSupply of the
        ///      price base, or minLiveSupply when that is more (a base too small to keep MIN_LIVE_SUPPLY units at NAV0
        ///      starts the epoch below NAV0, so a live side stays live).
        uint256 rolledSupply;
        /// @dev V4 (V4-21): the part of the own cut the side does not keep at its participation after the fill,
        ///      ownerless, accrued to burn; 0 on Pool and Feed and on a side at or above MIN_LIVE_SUPPLY.
        uint256 mechToBurn;
    }

    /// @notice What a redeem does.
    struct Redeem {
        /// @dev Pro-rata HYPE for the shares, capped so the pot keeps DUST.
        uint256 gross;
        /// @dev The fee split of the gross (FeeMath.redeemSplit), with toOwn moved to mechToBurn when the side keeps
        ///      no mech: fee == toOwn + toOther + burn + mechToBurn + bounty, and net == gross - fee.
        FeeMath.Split split;
        /// @dev The pots' cut that no live holder of the side would own: the side ends dead, or the market is Frozen.
        ///      V4 (V4-21): the part of the cut the side does not keep at its participation after the fill (all of
        ///      it when Frozen or emptied).
        uint256 mechToBurn;
        /// @dev An emptied side's residue above DUST, ownerless, accrued to burn.
        uint256 swept;
        /// @dev The side's NAV before the redeem, at 36 decimals (NavMath.navE36).
        uint256 navE36;
        bool liveBefore;
        bool liveAfter;
    }

    /// @notice A market's pots and supplies, the settled side first.
    struct Book {
        uint256 ownPot;
        uint256 otherPot;
        uint256 ownSupply;
        uint256 otherSupply;
    }

    /// @notice The implementation's constants (core.md §3.1).
    struct Consts {
        // V
        uint256 virtualShares;
        // A
        uint256 virtualAssets;
        // DUST
        uint256 dust;
        // MIN_LIVE_SUPPLY
        uint256 minLiveSupply;
    }

    /// @dev The roll threshold: a side's supply never exceeds it (fix round 4; core.md §5.12). The Market stores
    ///      supplies as uint128, so 2^127 leaves a factor of two of headroom, and a fill right after a roll stays below
    ///      2^126 under the constructor bound V <= 2^28 · A.
    uint256 internal constant MAX_SUPPLY = 1 << 127;

    /// @notice Settles a mint of `gross` into a side.
    /// @dev core.md §5.7. The funding rule reads the post-mint pots (FeeMath.mintSplit). A live side prices the
    ///      shares after its own-pot credit, so a minter never buys a slice of their own fee; a dead side (a
    ///      revival, every first mint included) prices before it, so the reviver and any dust holders own that
    ///      credit pro rata (D-37). Fix round 4: when the shares would take the side past MAX_SUPPLY, the side rolls
    ///      (rollSupply, floored at minLiveSupply so that a crushed live side stays live) and the same net is priced on
    ///      the rolled supply; liveness, the split and the base stay those of the book. The roll is sized on that
    ///      price base, the pot after the own-pot credit (P1 follow-up: it was sized on the pot before the credit, so a
    ///      rolling refill into a crushed side handed up to V / (R + V) of its credit to the virtual pair; only a live
    ///      side rolls, so the base always includes the credit). The outcome checks run before any effect: 0 shares, a
    ///      revival that would stay below MIN_LIVE_SUPPLY, and MAX_SUPPLY (unreachable after a roll in the Market's
    ///      domain, core.md §5.12). V4 (`continuous`, V4-21): the funding share, V4-22's ramp on the own pot after the
    ///      mint, at the other side's participation (the rest stays in the own cut), the price base the pot plus the
    ///      own cut at the side's participation before the fill, the cut kept at its participation after the fill (the
    ///      rest to mechToBurn), and no BelowLive. A roll happens only on a side far above MIN_LIVE_SUPPLY, where the
    ///      own side's factors are 1 (the funding share still follows the other side's ρ).
    /// @param gross The ticket's escrowed gross, in wei.
    /// @param b The pots and supplies, the minted side first.
    /// @param referred Whether the recipient had a bound referrer at commit.
    /// @param k The implementation's constants.
    /// @param c Continuous participation (V4 markets, V4-21); false is D-36's binary liveness (Pool, Feed).
    /// @return m The settlement.
    function mint(uint256 gross, Book memory b, bool referred, Consts memory k, bool c)
        internal
        pure
        returns (Mint memory m)
    {
        bool liveS = b.ownSupply >= k.minLiveSupply;
        m.revives = !liveS;
        // V4: no switch share here (V4-22's ramp sets the funding share below)
        m.split = FeeMath.mintSplit(gross, b.ownPot, b.otherPot, referred, c ? false : b.otherSupply >= k.minLiveSupply);
        uint256 base;
        if (c) {
            // V4-22: the ramp's funding share on the own pot after the mint (toOwn still holds all of mech, and
            // mintSplit summed this pot checked), at the other side's participation (an empty side's is 0); the rest
            // stays in the own cut
            uint256 own;
            unchecked {
                own = b.ownPot + (m.split.net + m.split.toOwn);
            }
            uint256 toOther = participate(
                FeeMath.fundingRamp(m.split.toOwn, own, b.otherPot), b.otherSupply, k.virtualShares, k.minLiveSupply
            );
            m.split.toOwn -= toOther;
            m.split.toOther = toOther;
            base = b.ownPot + participate(m.split.toOwn, b.ownSupply, k.virtualShares, k.minLiveSupply);
        } else {
            base = liveS ? b.ownPot + m.split.toOwn : b.ownPot;
        }
        uint256 supply = b.ownSupply;
        m.shares = NavMath.sharesForMint(m.split.net, base, supply, k.virtualShares, k.virtualAssets);
        if (m.shares > MAX_SUPPLY - supply) {
            m.rolls = true;
            supply = rollSupply(base, supply, k.virtualShares, k.virtualAssets);
            if (supply < k.minLiveSupply) supply = k.minLiveSupply;
            m.rolledSupply = supply;
            m.shares = NavMath.sharesForMint(m.split.net, base, supply, k.virtualShares, k.virtualAssets);
        }
        m.navE36 = NavMath.navE36(base, supply, k.virtualShares, k.virtualAssets);
        if (m.shares == 0) m.outcome = MintOutcome.ZeroShares;
        else if (!c && !liveS && supply + m.shares < k.minLiveSupply) m.outcome = MintOutcome.BelowLive;
        else if (supply > MAX_SUPPLY || m.shares > MAX_SUPPLY - supply) m.outcome = MintOutcome.SupplyCap;
        if (c) {
            // at least the part priced in above: participation only grows with the fill's shares
            uint256 kept = participate(m.split.toOwn, supply + m.shares, k.virtualShares, k.minLiveSupply);
            m.mechToBurn = m.split.toOwn - kept;
            m.split.toOwn = kept;
            m.revives = !liveS && supply + m.shares >= k.minLiveSupply;
        }
    }

    /// @notice SettleMath.mint with D-36's binary liveness (Pool and Feed markets).
    function mint(uint256 gross, Book memory b, bool referred, Consts memory k) internal pure returns (Mint memory) {
        return mint(gross, b, referred, k, false);
    }

    /// @notice V4-21: `x` at a side's participation, ρ(s) = 0 when s is 0, else min(1, (s + V) / (minLive + V)),
    ///         rounded down. Every move payment on a V4 market is lossPayment at ρ(min supply), and every fee part a
    ///         ticket leaves in a side is at that side's ρ. Rounding: a move's floor leaves the remainder with the loser's
    ///         pot; a scaled funding share's floor leaves it in the own cut; the floor of the part a side keeps sends it
    ///         to burn with mechToBurn (at most a couple of wei a ticket).
    /// @dev One fullMulDiv below the threshold; x below 2^256 / 2^97 never overflows its 512-bit product, and the
    ///      Market's values (pots below 2^96, supplies below 2^128, V and minLive below 2^96) never revert.
    /// @param x The full amount (a loss payment or a fee part), in wei.
    /// @param s The side's supply (current-epoch units); for a move, the smaller of the two.
    /// @param v V.
    /// @param minLive MIN_LIVE_SUPPLY (at least V).
    /// @return The scaled amount, at most x.
    function participate(uint256 x, uint256 s, uint256 v, uint256 minLive) internal pure returns (uint256) {
        if (s >= minLive) return x;
        if (s == 0) return 0;
        return FixedPointMathLib.fullMulDiv(x, s + v, minLive + v);
    }

    /// @notice A side's supply in a new epoch's units: every unit outstanding converts at NAV_old / NAV0, rounded
    ///         down (toward the pot), so the new epoch starts at about NAV0 = A / V.
    /// @dev floor(supply · (pot + A) · V / ((supply + V) · A)), full precision. Valued on the same pot, the real
    ///      holders' claim falls by less than A + 1 wei in all (the virtual pair's share at the new NAV), which stays in
    ///      the pot, and by less than that when the MIN_LIVE_SUPPLY floor binds (more units, the same pot). With
    ///      pot < 2^96 and V <= 2^28 · A the result is below 2^125 + 1. Reverts like NavMath when supply + V or A is 0.
    /// @param pot The side's price base, in wei: its pot after the rolling mint's own-pot credit (SettleMath.mint).
    /// @param supply The side's supply in the closing epoch's units.
    /// @param virtualShares V.
    /// @param virtualAssets A.
    /// @return rolled The same claim in the new epoch's units.
    function rollSupply(uint256 pot, uint256 supply, uint256 virtualShares, uint256 virtualAssets)
        internal
        pure
        returns (uint256 rolled)
    {
        rolled = FixedPointMathLib.fullMulDiv(
            supply, (pot + virtualAssets) * virtualShares, (supply + virtualShares) * virtualAssets
        );
    }

    /// @notice One epoch hop of a conversion: `amount` units of a closed epoch, out of `rest` still outstanding
    ///         against `claim` units of the next epoch, are worth floor(amount · claim / rest) of them.
    /// @dev Pro rata of what remains: the caller subtracts amount from rest and the result from claim, so the last
    ///      unit converted takes the whole remaining claim and the hops of one epoch sum to its claim exactly.
    ///      Reverts with `FullMulDivFailed` when rest is 0 (the Market never calls it with amount > rest).
    /// @param amount Units converted.
    /// @param rest Units of the closed epoch still outstanding (amount <= rest).
    /// @param claim Their remaining claim in the next epoch's units.
    /// @return out The next epoch's units.
    function carry(uint256 amount, uint256 rest, uint256 claim) internal pure returns (uint256 out) {
        out = FixedPointMathLib.fullMulDiv(amount, claim, rest);
    }

    /// @notice Settles a redeem of `shares` from a side.
    /// @dev core.md §5.8 with two v2 findings applied:
    ///      - V2F-20: no FeeMath.reroute. The funding share moves only between live sides, so it is 0 whenever the
    ///        side keeps no mech, and the side's own cut then goes to burn (mechToBurn).
    ///      - V2F-03: a Frozen market keeps no mech either. Each frozen redeem then gets its NAV less the 4% fee,
    ///        whatever the order of exits, and no exit moves HYPE to the other side.
    ///      The gross is capped at pot - dust, so the pot never falls below DUST, and an emptied side's residue
    ///      above DUST (ownerless, D-38) is swept to burn. Panics when shares > ownSupply or ownPot < dust, which
    ///      the Market never holds. V4 (`continuous`, V4-21): the side keeps its cut at its participation after
    ///      the fill (none when Frozen or emptied), the funding share of that (V4-22's ramp on the own pot after the
    ///      redeem) is also at the other side's participation, and the rest of the cut is mechToBurn.
    /// @param shares Shares redeemed (in custody, still in ownSupply).
    /// @param b The pots and supplies, the redeemed side first.
    /// @param frozen Whether the market is Frozen.
    /// @param k The implementation's constants.
    /// @param c Continuous participation (V4 markets, V4-21); false is D-36's binary liveness (Pool, Feed).
    /// @return r The settlement.
    function redeem(uint256 shares, Book memory b, bool frozen, Consts memory k, bool c)
        internal
        pure
        returns (Redeem memory r)
    {
        uint256 left = b.ownSupply - shares;
        r.liveBefore = b.ownSupply >= k.minLiveSupply;
        r.liveAfter = left >= k.minLiveSupply;
        r.navE36 = NavMath.navE36(b.ownPot, b.ownSupply, k.virtualShares, k.virtualAssets);
        r.gross = NavMath.ethForRedeem(shares, b.ownPot, b.ownSupply, k.virtualShares, k.virtualAssets);
        if (r.gross > b.ownPot - k.dust) r.gross = b.ownPot - k.dust;
        if (c) {
            // V4-21's call, unchanged, and its switch share is replaced below. (Passing false here moved the Pool and
            // Feed redeem's compiled path by 1 gas.)
            r.split = FeeMath.redeemSplit(r.gross, b.ownPot, b.otherPot, !frozen && left != 0 && b.otherSupply != 0);
            uint256 mech = r.split.toOwn + r.split.toOther;
            uint256 kept = frozen ? 0 : participate(mech, left, k.virtualShares, k.minLiveSupply);
            uint256 toOther;
            if (!frozen) {
                // V4-22: the ramp's funding share on the own pot after the redeem (redeemSplit computed it checked),
                // at the side's participation after the fill and then the other side's (an emptied or empty side's
                // is 0)
                uint256 own;
                unchecked {
                    own = b.ownPot + mech - r.gross;
                }
                toOther = participate(
                    participate(FeeMath.fundingRamp(mech, own, b.otherPot), left, k.virtualShares, k.minLiveSupply),
                    b.otherSupply,
                    k.virtualShares,
                    k.minLiveSupply
                );
            }
            (r.split.toOwn, r.split.toOther, r.mechToBurn) = (kept - toOther, toOther, mech - kept);
        } else {
            bool keeps = r.liveAfter && !frozen;
            r.split = FeeMath.redeemSplit(r.gross, b.ownPot, b.otherPot, keeps && b.otherSupply >= k.minLiveSupply);
            if (!keeps) {
                r.mechToBurn = r.split.toOwn;
                r.split.toOwn = 0;
            }
        }
        if (shares == b.ownSupply) {
            uint256 potAfter = b.ownPot - r.gross + r.split.toOwn;
            if (potAfter > k.dust) r.swept = potAfter - k.dust;
        }
    }

    /// @notice SettleMath.redeem with D-36's binary liveness (Pool and Feed markets).
    function redeem(uint256 shares, Book memory b, bool frozen, Consts memory k) internal pure returns (Redeem memory) {
        return redeem(shares, b, frozen, k, false);
    }
}
