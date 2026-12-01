// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "./IMarket.sol";

/// @title IMarketApi
/// @notice Every function of a Sagitta market. A market clone answers all of them: its implementation, the router in
///         core/Market.sol, sends each selector to the facet that holds it. IMarket keeps the types, events and errors.
interface IMarketApi is IMarket {
    /// @notice Factory only, once, with exactly 2·DUST: both pots start at DUST and the source's current reading
    ///         becomes the anchor (reverts NoReading without one).
    function seed() external payable;

    /// @notice Permissionless once the Registry reports the market retired: it or its version is sunset, or its
    ///         pricing route is closed (its coin blocked, its feed not listable). A Pool market syncs as a commit does:
    ///         with an empty queue it first pays the newest pair, with a waiting one it secures the stored maturing
    ///         pairs. Records retireTime and turns Sunset.
    function retire() external;

    /// @notice Queues a mint: Active only, gate open, msg.value >= minMint (V4: msg.value >= proofFee + minMint, and
    ///         the ticket's gross is msg.value - proofFee). A Pool market with an empty queue first
    ///         pays one merged move to the newest pair; into a waiting queue it applies nothing but secures the
    ///         maturing pairs already stored for it (up to three). A commit never executes, refunds or freezes
    ///         anything. referrer binds only when msg.sender == recipient and none is bound. recipient and refundTo
    ///         are never a rejected account (zero, this market, its tokens, source, factory, Registry, BurnVault,
    ///         Multicall3, WHYPE, or the Market's code: the implementation, which is a router, and its four facets).
    function commitMint(Side side, address recipient, address referrer, address refundTo)
        external
        payable
        returns (uint256 id);

    /// @notice Queues a redeem of the side's current-epoch tokens in any status and pulls the shares into custody. An
    ///         Active Pool market syncs as commitMint does; a Sunset Pool market applies nothing but secures the
    ///         maturing pairs already stored for the pre-latch tickets and the retire barrier; then value >= minRedeem
    ///         is needed, except in a Frozen market. msg.value must be exactly the proof fee: proofFee on a V4 market
    ///         that is not Frozen, else 0 (BadProofFee). Never calls the Registry.
    function commitRedeem(Side side, uint256 shares, address recipient, address refundTo)
        external
        payable
        returns (uint256 id);

    /// @notice commitRedeem for tokens of any epoch up to the current one: the custody holds them as they are, and the
    ///         execution converts them (convert's arithmetic) before it settles. value is the converted amount's.
    function commitRedeemEpoch(Side side, uint256 epochId, uint256 shares, address recipient, address refundTo)
        external
        payable
        returns (uint256 id);

    /// @notice Permissionless, any status: burns `amount` of the caller's tokens of the closed epoch `epochId` and
    ///         mints the caller the current epoch's tokens they are worth, hop by hop through each later epoch's pool,
    ///         every hop rounded down (the remainder stays with the pool's other holders, so each pool ends exact).
    ///         Moves no HYPE and changes no supply. Returns 0 (and burns) for dust that converts to nothing.
    function convert(Side side, uint256 epochId, uint256 amount) external returns (uint256 shares);

    /// @notice execute(16, address(0)).
    function poke() external returns (Progress memory progress);

    /// @notice Settles due tickets FIFO, then applies the next reading, and repeats within the budget: an idle Pool
    ///         market pays one merged move to the newest pair; with a barrier, only its maturing pair; a Feed market
    ///         every round in order. A Pool barrier uses the reading a commit secured for it, else its own maturing
    ///         pair; a barrier whose own anchor was lost is refunded on its own (each refund its own Refunded event)
    ///         and the next head is checked on its own anchor. Freezes after MAX_WAIT with no maturing reading. V4: a
    ///         loss-run freeze, once due, settles each ticket committed by then on its own target (fill, ForcedLost
    ///         or wait) before it freezes.
    ///         beneficiary 0 means msg.sender, whose bounty is forfeited (no revert) when it is a rejected account; an
    ///         explicit rejected beneficiary reverts. Never calls the Registry, so a pause or sunset leaves queued
    ///         tickets unchanged.
    function execute(uint256 maxTickets, address beneficiary) external returns (Progress memory progress);

    /// @notice This market only, under its own lock: one ticket's storage writes, events and side-token call.
    function settleTicket(uint256 id, SettleTerms calldata terms) external returns (SettleOut memory out);

    /// @notice A tip into a live side (supply at least MIN_LIVE_SUPPLY, every kind) of an Active market with an open
    ///         gate; uncapped.
    function donate(Side side) external payable;

    function reclaim(uint256 id) external returns (uint256 shares);

    function claim(address to) external returns (uint256 amount);

    function claimFor(address account) external returns (uint256 amount);

    /// @notice Permissionless: sends accruedBurn to the immutable BurnVault. A V4 market that is not Frozen keeps one
    ///         proof fee of it (or all, when less) for the poster of its retire barrier's reading (B2).
    function collectFees() external returns (uint256 amount);

    function pots() external view returns (uint256 up, uint256 down);

    /// @notice NAV per share at 36 decimals: wei per share base unit times 1e36 (fix round 4: a wad read 0 on a
    ///         crushed pot over a large supply). Never 0.
    function nav(Side side) external view returns (uint256 navE36);

    /// @notice supply >= MIN_LIVE_SUPPLY. Pool and Feed: the side pays and receives moves. V4 (V4-21): the side plays
    ///         at full participation; below it, a non-empty side plays at (supply + V) / (MIN_LIVE_SUPPLY + V).
    function isLive(Side side) external view returns (bool live);

    /// @notice The market's leverage L, a clone arg in [1, 100] (every v2 listing carries 100). Pure: it is the
    ///         clone's immutable code.
    function leverage() external pure returns (uint16);

    function previewMint(Side side, uint256 gross, address recipient) external view returns (MintPreview memory preview);

    function previewRedeem(Side side, uint256 shares) external view returns (RedeemPreview memory preview);

    function ticket(uint256 id) external view returns (Ticket memory entry, bool pending);

    function tickets(uint256 fromId, uint256 max) external view returns (uint256 firstId, Ticket[] memory entries);

    /// @notice head <= id < tail and commitTime < lastTime: the ticket executes Normal. Once Frozen, an unmatured
    ///         ticket settles Forced.
    function matured(uint256 id) external view returns (bool isMatured);

    /// @notice A quarantined redeem's shares, held for anyone's reclaim: who gets them, the side, the amount, and the
    ///         epoch whose tokens they are (P1 follow-up: a reclaim returns the ticket's own epoch's tokens).
    function stuckReturn(uint256 id) external view returns (address to, Side side, uint256 shares, uint256 epochId);

    function status() external view returns (Status current);

    /// @notice V4 (C3a, B1): a loss run has reached MAX_WAIT (state().lastLossAt >= runStart + MAX_WAIT, runStart the
    ///         block time of the run's first Lost, C9) and the market is not Frozen yet, so its Silent freeze is due.
    ///         status() stays Active (or Sunset) meanwhile: the advance settles each ticket committed by that moment on
    ///         its own target and freezes once none is left; a later commit settles Forced at the frozen NAV. For the
    ///         app and the keeper. Always false on Pool and Feed markets.
    function freezeDue() external view returns (bool due);

    function queue() external view returns (uint64 head, uint64 tail);

    function config() external view returns (Config memory cfg);

    function params() external view returns (Params memory p);

    function state() external view returns (State memory snapshot);

    function owed(address account) external view returns (uint256 amount);

    function referrerOf(address recipient) external view returns (address referrer);

    function accountSnapshot(address account) external view returns (AccountSnapshot memory snapshot);

    function liabilities() external view returns (uint256 total);

    function needsWork() external view returns (Work memory work);

    /// @notice The side's current epoch and its token.
    function epoch(Side side) external view returns (uint256 current, address token);

    /// @notice One epoch of one side (EpochInfo); BadEpoch above the current one.
    function epochInfo(Side side, uint256 epochId) external view returns (EpochInfo memory info);

    /// @notice What convert(side, epochId, amount) would mint now (the epoch's token amount, through every later pool).
    ///         The current epoch converts to itself.
    function previewConvert(Side side, uint256 epochId, uint256 amount) external view returns (uint256 shares);
}
