// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FeedReading} from "./lib/FeedReading.sol";
import {MarketArgs} from "./lib/MarketArgs.sol";
import {Find, Reading} from "./lib/Reading.sol";
import {V3Oracle} from "./lib/V3Oracle.sol";
import {V4Reading} from "./lib/V4Reading.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";
import {MarketCore} from "./MarketCore.sol";

/// @title MarketCommit
/// @notice One of the Market's four facets (the commits: seed, mints, redeems and donate). The router (core/Market.sol), which every market clone
///         points to, delegatecalls each selector to its facet, so a facet runs on the clone's storage and reads
///         its args. The state and the internals are MarketCore's, unchanged.
contract MarketCommit is MarketCore {
    using SafeCastLib for uint256;

    constructor(
        address registry,
        address burnVault,
        address weth,
        uint256 dust,
        uint256 virtualShares,
        uint256 virtualAssets,
        uint256 minLiveSupply,
        uint256 minMintFloor
    ) MarketCore(registry, burnVault, weth, dust, virtualShares, virtualAssets, minLiveSupply, minMintFloor) {}

    /// @notice IMarketApi's.
    function seed() external payable onlyClone nonReentrant {
        if (msg.sender != _addrArg(MarketArgs.FACTORY)) revert NotFactory(msg.sender);
        if (_lastObs != 0) revert AlreadySeeded();
        if (msg.value != 2 * DUST) revert BadSeed(msg.value, 2 * DUST);
        Cfg memory c = _cfgChecked();
        if (c.kind == MarketKind.Pool) {
            (bool ok, uint32 ta, uint32 tb, int256 x,) = V3Oracle.newest(c.source);
            if (!ok) revert NoReading();
            _lastTickWad = SafeCastLib.toInt88(x);
            (_lastTime, _lastObs) = (ta, tb);
        } else if (c.kind == MarketKind.V4) {
            // the newest proven reading, at most SEED_AGE old: it can never pay, since both sides are dead until
            // their first fills, and every first fill executes after its own target reading moved the base
            (bool ok, uint32 tau, int256 x) = V4Reading.newest(c.source, V4Reading.SEED_AGE);
            if (!ok) revert NoReading();
            _lastTickWad = SafeCastLib.toInt88(x);
            (_lastTime, _lastObs) = (tau, tau);
        } else {
            FeedReading.Cache memory cache;
            (Find f, Reading memory r) = FeedReading.latest(c.source, cache);
            if (f != Find.Found || !r.valid || uint256(r.obs) + MAX_WAIT <= block.timestamp) revert NoReading();
            _lastTickWad = SafeCastLib.toInt88(r.tickWad);
            (_lastTime, _lastObs, _cursor) = (r.time, r.obs, r.cursor);
        }
        // casting to 'uint96' is safe because the constructor bounds DUST below 2^96
        // forge-lint: disable-next-line(unsafe-typecast)
        _sides[0].pot = uint96(DUST);
        // forge-lint: disable-next-line(unsafe-typecast)
        _sides[1].pot = uint96(DUST);
        // each side's epoch-1 token is never a payee, from the first commit on (P1 follow-up)
        address impl = _sideImpl();
        _markNext(impl, 0, 1);
        _markNext(impl, 1, 1);
        emit Seeded(DUST, _lastTickWad, _lastTime, _lastObs);
    }

    /// @notice IMarketApi's.
    function commitMint(Side side, address recipient, address referrer, address refundTo)
        external
        payable
        onlyClone
        nonReentrant
        returns (uint256 id)
    {
        Status st = _status;
        if (st != Status.Active) revert WrongStatus(st);
        address[5] memory code = _code();
        _checkAccount(recipient, code);
        address rt = refundTo == address(0) ? msg.sender : refundTo;
        _checkAccount(rt, code);
        uint256 minMint;
        // scoped, so `code` fits on the stack: only the gate's minimum outlives the check
        {
            bool open;
            (open, minMint) = _tryMintGate();
            if (!open) revert MintClosed();
        }
        // the implementation's floor binds too, so I31's revival bound holds whatever the gate reports
        if (minMint < MIN_MINT_FLOOR) minMint = MIN_MINT_FLOOR;
        // V4: the proof fee rides on top of the gross (C3); Active here, so never Frozen
        uint256 fee = _fee(st);
        if (msg.value < fee + minMint) revert BelowMinimum(msg.value, fee + minMint);
        uint256 gross = msg.value - fee;
        address ref = _referrer[recipient];
        if (ref == address(0) && msg.sender == recipient && referrer != recipient && !_badAccount(referrer, code)) {
            ref = referrer;
            _referrer[recipient] = referrer;
            emit ReferrerBound(recipient, referrer);
        }
        // the sync runs before the ticket joins the queue: into an empty queue it pays the newest pair first
        uint16 k = _sync();
        // a mint carries no epoch (0): its fill pays the epoch current at its execution (Executed.epoch)
        id = _enqueue(CommitInfo(Kind.Mint, side, gross, gross, uint40(block.timestamp), k, ref, rt, 0, fee), recipient);
        // the gross and the fee, both held until the ticket settles (the fee leaves at its maturing reading)
        _escrow = (uint256(_escrow) + msg.value).toUint128();
    }

    /// @notice IMarketApi's.
    function commitRedeem(Side side, uint256 shares, address recipient, address refundTo)
        external
        payable
        onlyClone
        nonReentrant
        returns (uint256 id)
    {
        return _commitRedeem(side, type(uint256).max, shares, recipient, refundTo);
    }

    /// @notice IMarketApi's.
    function commitRedeemEpoch(Side side, uint256 epoch_, uint256 shares, address recipient, address refundTo)
        external
        payable
        onlyClone
        nonReentrant
        returns (uint256 id)
    {
        return _commitRedeem(side, epoch_, shares, recipient, refundTo);
    }

    /// @notice IMarketApi's.
    function donate(Side side) external payable onlyClone nonReentrant {
        Status st = _status;
        if (st != Status.Active) revert WrongStatus(st);
        if (msg.value == 0) revert ZeroAmount();
        if (!_live(side)) revert DeadSide(side);
        (bool open,) = _tryMintGate();
        // a paused market takes no tips (OD-22)
        if (!open) revert MintClosed();
        SideData storage sd = _sides[uint8(side)];
        sd.pot = (uint256(sd.pot) + msg.value).toUint96();
        emit Donated(msg.sender, side, msg.value, _sides[0].pot, _sides[1].pot);
    }
}
