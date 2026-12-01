// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ISideToken} from "../interfaces/ISideToken.sol";
import {MarketArgs} from "./lib/MarketArgs.sol";
import {NavMath} from "./lib/NavMath.sol";
import {SettleMath} from "./lib/SettleMath.sol";
import {MarketCore} from "./MarketCore.sol";

/// @title MarketSettle
/// @notice One of the Market's four facets (settlement and the views). The router (core/Market.sol), which every market clone
///         points to, delegatecalls each selector to its facet, so a facet runs on the clone's storage and reads
///         its args. The state and the internals are MarketCore's, unchanged.
contract MarketSettle is MarketCore {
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
    /// @dev Runs under the outer call's lock: only this market, mid-advance, may call it.
    function settleTicket(uint256 id, SettleTerms calldata terms) external returns (SettleOut memory out) {
        if (msg.sender != address(this) || !_lockHeld()) revert NotSelf(msg.sender);
        TicketData memory t = _tickets[id];
        address to = _refundTo(id, t);
        // V4 (C3): a Lost or ForcedLost ticket gives its proof fee and FORFEIT_BPS of its principal to burn. A
        // ForcedLost redeem settles as a Lost one (C3a verify-f1 VF1-1): its slice at the current NAV, the rest of its
        // shares back, so it exits at the frozen NAV like every other holder, never at the last applied one
        if (terms.mode == SettleMode.ForcedLost || (terms.mode == SettleMode.Lost && _isV4())) {
            return t.kind == uint8(Kind.Mint) ? _lostMint(id, t, to, terms.mode) : _lostRedeem(id, t, to, terms.mode);
        }
        if (terms.mode == SettleMode.Lost) {
            if (t.kind == uint8(Kind.Mint)) {
                _escrow -= uint128(t.amount);
                return _refund(id, to, t.amount, RefundReason.ReadingLost);
            }
            _releaseEscrow(t);
            emit Refunded(id, to, t.amount, RefundReason.ReadingLost);
            // shares back from custody, fee-free, in their own epoch's token; it returns true or reverts
            ISideToken token = ISideToken(_tokenAt(t.side, t.epoch));
            // slither-disable-next-line unchecked-transfer (our own SideToken: Solady ERC20, true or a revert)
            token.transfer(to, t.amount); // forge-lint: disable-line(erc20-unchecked-transfer)
            return out;
        }
        return t.kind == uint8(Kind.Mint) ? _execMint(id, t, to, terms) : _execRedeem(id, t, terms);
    }

    /// @notice IMarketApi's.
    function pots() external view nonReadReentrant returns (uint256 up, uint256 down) {
        return (_sides[0].pot, _sides[1].pot);
    }

    /// @notice IMarketApi's.
    function nav(Side side) external view nonReadReentrant returns (uint256 navE36) {
        SideData storage sd = _sides[uint8(side)];
        return NavMath.navE36(sd.pot, sd.supply, V, A);
    }

    /// @notice IMarketApi's.
    function isLive(Side side) external view nonReadReentrant returns (bool live) {
        return _live(side);
    }

    /// @notice IMarketApi's.
    /// @dev The clone arg. `pure` as IMarket pins it: the value is this clone's immutable code, which no call can
    ///      change, read through a view that is cast to pure.
    function leverage() external pure returns (uint16) {
        return _asPure(_leverageArg)();
    }

    /// @notice IMarketApi's.
    function previewMint(Side side, uint256 gross, address recipient)
        external
        view
        nonReadReentrant
        returns (MintPreview memory p)
    {
        (bool open,) = _tryMintGate();
        p.open = open && _status == Status.Active;
        p.referrer = _referrer[recipient];
        SettleMath.Mint memory m =
            SettleMath.mint(gross, _book(uint8(side)), p.referrer != address(0), _consts(), _isV4());
        p.navE36 = m.navE36;
        p.belowLive = m.outcome == SettleMath.MintOutcome.BelowLive;
        p.zeroShares = m.outcome == SettleMath.MintOutcome.ZeroShares;
        p.supplyCap = m.outcome == SettleMath.MintOutcome.SupplyCap;
        uint32 e = _sides[uint8(side)].epoch;
        p.epoch = e;
        // a side whose epoch counter is spent refunds a rolling mint with SupplyCap (_execMint)
        if (m.outcome == SettleMath.MintOutcome.Fill && m.rolls && e == type(uint32).max) {
            p.supplyCap = true;
        } else if (m.outcome == SettleMath.MintOutcome.Fill) {
            (p.fee, p.net, p.shares, p.revives, p.rolls) = (m.split.fee, m.split.net, m.shares, m.revives, m.rolls);
            if (m.rolls) p.epoch = e + 1;
        }
    }

    /// @notice IMarketApi's.
    function previewRedeem(Side side, uint256 shares) external view nonReadReentrant returns (RedeemPreview memory p) {
        SettleMath.Book memory b = _book(uint8(side));
        if (shares == 0 || shares > b.ownSupply) return p;
        bool frozen = _status == Status.Frozen;
        SettleMath.Redeem memory r = SettleMath.redeem(shares, b, frozen, _consts(), _isV4());
        (p.gross, p.fee, p.payout, p.navE36) = (r.gross, r.split.fee, r.split.net, r.navE36);
        p.meetsMinimum =
            frozen || NavMath.ethForRedeem(shares, b.ownPot, b.ownSupply, V, A) >= _uintArg(MarketArgs.MIN_REDEEM, 12);
    }

    /// @notice IMarketApi's.
    function ticket(uint256 id) external view nonReadReentrant returns (Ticket memory entry, bool pending) {
        entry = _ticketView(id);
        pending = _head <= id && id < _tail;
    }

    /// @notice IMarketApi's.
    /// @dev At most 256 entries per call, from max(fromId, head).
    function tickets(uint256 fromId, uint256 max)
        external
        view
        nonReadReentrant
        returns (uint256 firstId, Ticket[] memory entries)
    {
        uint256 head = _head;
        uint256 tail = _tail;
        firstId = fromId < head ? head : fromId;
        uint256 n = firstId < tail ? tail - firstId : 0;
        if (n > max) n = max;
        if (n > 256) n = 256;
        entries = new Ticket[](n);
        for (uint256 i; i < n; ++i) {
            entries[i] = _ticketView(firstId + i);
        }
    }

    /// @notice IMarketApi's.
    function matured(uint256 id) external view nonReadReentrant returns (bool isMatured) {
        return _head <= id && id < _tail && _tickets[id].commitTime < _lastTime;
    }

    /// @notice IMarketApi's.
    function stuckReturn(uint256 id)
        external
        view
        nonReadReentrant
        returns (address to, Side side, uint256 shares, uint256 epochId)
    {
        Stuck memory r = _stuck[id];
        return (r.to, Side(r.side), r.shares, r.epoch);
    }

    /// @notice IMarketApi's.
    function status() external view nonReadReentrant returns (Status current) {
        return _status;
    }

    /// @notice IMarketApi's.
    /// @dev Only a V4 Lost writes LOSS_KEY, so _dueAt() is 0 on every other kind.
    function freezeDue() external view nonReadReentrant returns (bool due) {
        return _status != Status.Frozen && _dueAt() != 0;
    }

    /// @notice IMarketApi's.
    function queue() external view nonReadReentrant returns (uint64 head, uint64 tail) {
        return (_head, _tail);
    }

    /// @notice IMarketApi's.
    function config() external view returns (Config memory cfg) {
        cfg.factory = _addrArg(MarketArgs.FACTORY);
        cfg.source = _addrArg(MarketArgs.SOURCE);
        cfg.upToken = _addrArg(MarketArgs.UP_TOKEN);
        cfg.downToken = _addrArg(MarketArgs.DOWN_TOKEN);
        cfg.coin = _addrArg(MarketArgs.COIN);
        cfg.kind = MarketKind(_uintArg(MarketArgs.KIND, 1));
        cfg.upOnRise = _uintArg(MarketArgs.UP_ON_RISE, 1) != 0;
        cfg.feedClass = FeedClass(_uintArg(MarketArgs.FEED_CLASS, 1));
        cfg.minRedeem = uint96(_uintArg(MarketArgs.MIN_REDEEM, 12));
        cfg.execBountyCap = uint96(_uintArg(MarketArgs.EXEC_BOUNTY_CAP, 12));
        cfg.pushStipend = uint32(_uintArg(MarketArgs.PUSH_STIPEND, 4));
        cfg.version = uint16(_uintArg(MarketArgs.VERSION, 2));
        cfg.proofFee = uint64(_proofFee());
        cfg.quote = _addrArg(MarketArgs.QUOTE);
    }

    /// @notice IMarketApi's.
    function state() external view nonReadReentrant returns (State memory s) {
        s.status = _status;
        (s.upPot, s.upSupply, s.upEscrowShares) = (_sides[0].pot, _sides[0].supply, _sides[0].escrowShares);
        (s.downPot, s.downSupply, s.downEscrowShares) = (_sides[1].pot, _sides[1].supply, _sides[1].escrowShares);
        (s.escrow, s.totalOwed, s.accruedBurn) = (_escrow, _totalOwed, _accruedBurn);
        (s.head, s.tail) = (_head, _tail);
        (s.lastTickWad, s.lastTime, s.lastObs, s.cursor) = (_lastTickWad, _lastTime, _lastObs, _cursor);
        (s.retireTime, s.retireAnchor) = (_retireTime, _retireAnchor);
        (s.upEpoch, s.downEpoch) = (_sides[0].epoch, _sides[1].epoch);
        // casting to 'uint40' is safe because LOSS_KEY only ever holds a block.timestamp
        // forge-lint: disable-next-line(unsafe-typecast)
        s.lastLossAt = uint40(_secured[LOSS_KEY]);
    }

    /// @notice IMarketApi's.
    function owed(address account) external view nonReadReentrant returns (uint256 amount) {
        return _owed[account];
    }

    /// @notice IMarketApi's.
    function referrerOf(address recipient) external view nonReadReentrant returns (address referrer) {
        return _referrer[recipient];
    }

    /// @notice IMarketApi's.
    function accountSnapshot(address account) external view nonReadReentrant returns (AccountSnapshot memory snap) {
        snap.owed = _owed[account];
        snap.referrer = _referrer[account];
        snap.upShares = ISideToken(_token(Side.Up)).balanceOf(account);
        snap.downShares = ISideToken(_token(Side.Down)).balanceOf(account);
        bool frozen = _status == Status.Frozen;
        snap.upPayout = _payout(0, snap.upShares, frozen);
        snap.downPayout = _payout(1, snap.downShares, frozen);
    }

    /// @notice IMarketApi's.
    function liabilities() external view nonReadReentrant returns (uint256 total) {
        return uint256(_sides[0].pot) + _sides[1].pot + _escrow + _totalOwed + _accruedBurn;
    }

    /// @notice IMarketApi's.
    function epoch(Side side) external view nonReadReentrant returns (uint256 current, address token) {
        uint8 si = uint8(side);
        current = _sides[si].epoch;
        token = _tokenAt(si, current);
    }

    /// @notice IMarketApi's.
    function epochInfo(Side side, uint256 epoch_) external view nonReadReentrant returns (EpochInfo memory info) {
        uint8 si = uint8(side);
        if (epoch_ > _sides[si].epoch) revert BadEpoch(epoch_);
        uint256 p = _epochPool[_ekey(si, epoch_)];
        // casting to 'uint128' takes the pool word's low half on purpose (rest << 128 | claim)
        // forge-lint: disable-next-line(unsafe-typecast)
        return EpochInfo(_tokenAt(si, epoch_), p >> 128, uint128(p));
    }

    /// @notice IMarketApi's.
    function previewConvert(Side side, uint256 epoch_, uint256 amount)
        external
        view
        nonReadReentrant
        returns (uint256 shares)
    {
        uint8 si = uint8(side);
        uint256 cur = _sides[si].epoch;
        if (epoch_ > cur) revert BadEpoch(epoch_);
        return _carryView(si, epoch_, cur, amount);
    }
}
