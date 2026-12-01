// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IRegistry} from "../interfaces/IRegistry.sol";
import {ISideToken} from "../interfaces/ISideToken.sol";
import {FeedReading} from "./lib/FeedReading.sol";
import {Find} from "./lib/Reading.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";
import {MarketCore} from "./MarketCore.sol";

/// @title MarketMisc
/// @notice One of the Market's four facets (the rest: convert, reclaim, retire, the claims, collectFees and needsWork). The router (core/Market.sol), which every market clone
///         points to, delegatecalls each selector to its facet, so a facet runs on the clone's storage and reads
///         its args. The state and the internals are MarketCore's, unchanged.
contract MarketMisc is MarketCore {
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
    function retire() external onlyClone nonReentrant {
        Status st = _status;
        if (st != Status.Active) revert WrongStatus(st);
        if (!IRegistry(REGISTRY).isRetired(address(this))) revert NotRetired();
        _retireAnchor = _sync();
        _retireTime = uint40(block.timestamp);
        _status = Status.Sunset;
        emit Retired(uint40(block.timestamp));
    }

    /// @notice IMarketApi's.
    /// @dev Every hop's pool moves before the token calls (CEI); supply is unchanged, since the units leave the last
    ///      closed epoch's claim and join the current token's supply.
    function convert(Side side, uint256 epoch_, uint256 amount)
        external
        onlyClone
        nonReentrant
        returns (uint256 shares)
    {
        if (amount == 0) revert ZeroAmount();
        uint8 si = uint8(side);
        uint256 cur = _sides[si].epoch;
        if (epoch_ >= cur) revert BadEpoch(epoch_);
        shares = _carry(si, epoch_, cur, amount);
        // casting to 'uint32' is safe because epoch_ < cur, a uint32
        // forge-lint: disable-next-line(unsafe-typecast)
        emit Converted(msg.sender, side, uint32(epoch_), uint32(cur), amount, shares);
        // trusted: this market's own tokens; marketPull reverts only on an insufficient balance
        ISideToken old = ISideToken(_tokenAt(si, epoch_));
        old.marketPull(msg.sender, amount);
        old.burn(amount);
        if (shares > 0) ISideToken(_tokenAt(si, cur)).mint(msg.sender, shares);
    }

    /// @notice IMarketApi's.
    function reclaim(uint256 id) external onlyClone nonReentrant returns (uint256 shares) {
        Stuck memory r = _stuck[id];
        shares = r.shares;
        if (shares == 0) revert NothingStuck(id);
        delete _stuck[id];
        emit Reclaimed(id, r.to, Side(r.side), shares);
        // plain: a revert only means the reclaim is retried; the side token (of the ticket's epoch) returns true or
        // reverts
        ISideToken token = ISideToken(_tokenAt(r.side, r.epoch));
        // slither-disable-next-line unchecked-transfer (our own SideToken: Solady ERC20, true or a revert)
        token.transfer(r.to, shares); // forge-lint: disable-line(erc20-unchecked-transfer)
    }

    /// @notice IMarketApi's.
    function claim(address to) external onlyClone nonReentrant returns (uint256 amount) {
        amount = _owed[msg.sender];
        if (amount == 0) revert NothingOwed(msg.sender);
        _checkAccount(to, _code());
        _owed[msg.sender] = 0;
        // casting to 'uint128' is safe because every owed entry is part of totalOwed, a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        _totalOwed -= uint128(amount);
        emit Claimed(msg.sender, to, amount);
        SafeTransferLib.safeTransferETH(to, amount);
    }

    /// @notice IMarketApi's.
    /// @dev Permissionless and never redirects (D-13). The send gets at least CLAIM_FOR_GAS, so a starved call
    ///      reverts instead of failing the send: the gas check runs after the two writes, right before the send, which
    ///      forwards gasleft() - CLAIM_RESERVE >= CLAIM_FOR_GAS · 64/63 (fix round 4: the check used to run before the
    ///      writes, and a minimal-gas call gave the payee about 93k).
    function claimFor(address account) external onlyClone nonReentrant returns (uint256 amount) {
        amount = _owed[account];
        if (amount == 0) return 0;
        _owed[account] = 0;
        // casting to 'uint128' is safe because every owed entry is part of totalOwed, a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        _totalOwed -= uint128(amount);
        uint256 need = CLAIM_FOR_GAS * 64 / 63 + CLAIM_RESERVE;
        if (gasleft() < need) revert InsufficientGas(need, gasleft());
        if (!SafeTransferLib.trySafeTransferETH(account, amount, gasleft() - CLAIM_RESERVE)) {
            _owed[account] = amount;
            // forge-lint: disable-next-line(unsafe-typecast)
            _totalOwed += uint128(amount);
            return 0;
        }
        emit Claimed(account, account, amount);
    }

    /// @notice IMarketApi's.
    /// @dev V4 (B2): until the market is Frozen, one proof fee of the burn share stays behind (_collectible) for the
    ///      poster of the retire barrier's reading, so no collectFees() call just before it applies can leave that
    ///      reading unpaid.
    function collectFees() external onlyClone nonReentrant returns (uint256 amount) {
        amount = _collectible();
        if (amount == 0) return 0;
        // casting to 'uint128' is safe because amount is at most accruedBurn, itself a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        _accruedBurn -= uint128(amount);
        emit FeesCollected(amount);
        SafeTransferLib.safeTransferETH(BURN_VAULT, amount);
    }

    /// @notice IMarketApi's.
    /// @dev One advance iteration as a dry run (same barrier, reader and gas checks): the due prefix is found by a
    ///      binary search on commitTime, then the barrier past it is read as the advance would read it.
    function needsWork() external view nonReadReentrant returns (Work memory w) {
        w.accruedBurn = _collectible();
        Status st = _status;
        uint256 head = _head;
        uint256 tail = _tail;
        if (st == Status.Frozen) {
            w.executable = head < tail;
            return w;
        }
        // VF1-4: before the due-freeze return below, so a due freeze still reports retirable
        if (st == Status.Active) w.retirable = _tryIsRetired();
        Cfg memory c = _cfg();
        uint256 h = _firstAtOrAfter(head, tail, _lastTime);
        w.executable = h > head;
        // B1: a due loss-run freeze with no ticket left to wait for freezes at the next advance
        uint256 due = c.kind == MarketKind.V4 ? _dueAt() : 0;
        if (due != 0 && (h == tail || _tickets[h].commitTime > due)) {
            w.silent = true;
            return w;
        }
        Barrier memory bar = _barrier(h, tail);
        if (bar.set) w.barrier = bar.t;
        FeedReading.Cache memory dec;
        (Find f,,,) = _next(c, bar, dec);
        w.readingReady = f == Find.Found;
        bool waited = bar.set && block.timestamp >= uint256(bar.t) + MAX_WAIT;
        // C9: a V4 barrier Lost once it has waited MAX_WAIT freezes Silent, as the advance does
        bool lateLoss = f == Find.Lost && waited && c.kind == MarketKind.V4;
        w.lost = f == Find.Lost && !lateLoss;
        w.silent = (f == Find.None && waited) || lateLoss;
    }
}
