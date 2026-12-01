// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {V4MarketFixture} from "./V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice VF4-1's set-up and its two worlds (C3a verify-f4; liveness-design §5), shared by the V4-21 suites. eve holds
///         a small UP position and dave a big DOWN one on a V4 market (upOnRise false: UP wins when the tick falls);
///         two UP-winning moves against a refilled DOWN pot pump UP's NAV (UP about 3.6 ETH on 1e12-odd units, DOWN
///         about 147 ETH), and the base ends at tick 800. A world is one ticket committed at t0 (its target t0 + 1)
///         and a later ticket at t0 + 5 (carol's DOWN mint by default), whose target t0 + 6 carries the next move; the
///         ticket's target is posted or withheld (Lost once t0 + 6 exists), both settled in one advance.
abstract contract ParticipationFixture is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;
    address internal eve = makeAddr("eve");
    address internal dave = makeAddr("dave");
    address internal vic = makeAddr("vic");

    /// @notice What one world leaves: `val` is the value of `units` UP shares at the end NAV (an outsider's or a
    ///         dead side's holding); `gain` the absolute change of UP's per-unit NAV over the advance (1e36); `back` the
    ///         ticket owner's UP shares after it (its epoch's tokens); `fees` and `laterShares` the later ticket's
    ///         FeesAccrued and Executed.shares; `upSupply` UP's supply right after the advance; `burnDelta` the
    ///         advance's change of accruedBurn and `burnLogged` what its logs say went to burn (every FeesAccrued's
    ///         burn, unpaid bounty and mechToBurn, every Forfeited's ethToBurn, every DeadPotSwept).
    struct World {
        uint256 val;
        uint256 downPot;
        uint256 gain;
        uint256 back;
        bool live;
        IMarket.FeeSplit fees;
        uint256 laterShares;
        uint256 upSupply;
        uint256 burnDelta;
        uint256 burnLogged;
    }

    /// @notice A world's ticket: `who`'s UP redeem of `amt` shares (of epoch `epoch`; CUR for the current one), or
    ///         (isMint) UP mint of `amt` wei; its target at `p1` (800: no move of its own) and the later ticket's at
    ///         `p2`; `units` the holding valued at the end. The later ticket: LATER_DOWN_MINT (carol, `laterAmt` wei),
    ///         LATER_UP_MINT (carol) or LATER_DOWN_REDEEM (dave, `laterAmt` shares).
    struct Ticket {
        address who;
        bool isMint;
        uint256 amt;
        int24 p1;
        int24 p2;
        uint256 units;
        uint8 later;
        uint256 laterAmt;
        uint256 epoch;
    }

    uint8 internal constant LATER_DOWN_MINT = 0;
    uint8 internal constant LATER_UP_MINT = 1;
    uint8 internal constant LATER_DOWN_REDEEM = 2;
    uint256 internal constant CUR = type(uint256).max;

    /// @notice A current-epoch ticket followed by carol's 0.01 ETH DOWN mint.
    function _tk(address who, bool isMint, uint256 amt, int24 p1, int24 p2, uint256 units)
        internal
        pure
        returns (Ticket memory)
    {
        return Ticket(who, isMint, amt, p1, p2, units, LATER_DOWN_MINT, 0.01 ether, CUR);
    }

    function _setUpVF4() internal {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        vm.deal(eve, 1_000 ether);
        vm.deal(dave, 10_000 ether);
        _mintV4(m, eve, UP, 0.01 ether);
        _mintV4(m, dave, DOWN, 100 ether);
        _postTarget(oracle, block.timestamp, 1000);
        _exec(m);
        int24[2] memory px = [int24(900), int24(800)];
        for (uint256 i; i < 2; ++i) {
            vm.warp(block.timestamp + 10);
            _mintV4(m, dave, DOWN, 100 ether);
            _postTarget(oracle, block.timestamp, px[i]);
            _exec(m);
        }
    }

    /// @notice eve, UP's only holder, trims UP to `units` at a known price (tick 800, no move).
    function _trimUp(uint256 units) internal {
        uint256 sh = _shares(m, UP, eve);
        vm.warp(block.timestamp + 10);
        _redeemV4(m, eve, UP, sh - units);
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        require(m.state().upSupply == units, "trimmed");
    }

    /// @notice Posts the reading of second `tau` (a timestamp) at `tick`.
    function _at(uint256 tau, int24 tick) internal {
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(tau), tick);
    }

    /// @notice `units` UP shares at UP's NAV now.
    function _upVal(uint256 units) internal view returns (uint256) {
        IMarket.State memory s = m.state();
        return units * (uint256(s.upPot) + A) / (uint256(s.upSupply) + V);
    }

    function _upNavE36() internal view returns (uint256) {
        IMarket.State memory s = m.state();
        return (uint256(s.upPot) + A) * 1e36 / (uint256(s.upSupply) + V);
    }

    function _wealth(address who) internal view returns (uint256) {
        return who.balance + m.owed(who);
    }

    function _gap(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    /// @notice One world (see the contract's notice).
    function _world(Ticket memory k, bool post) internal returns (World memory w) {
        uint256 t0 = block.timestamp + 10;
        vm.warp(t0);
        if (k.isMint) {
            _mintV4(m, k.who, UP, k.amt);
        } else if (k.epoch == CUR) {
            _redeemV4(m, k.who, UP, k.amt);
        } else {
            vm.prank(k.who);
            m.commitRedeemEpoch{value: FEE}(UP, k.epoch, k.amt, k.who, address(0));
        }
        vm.warp(t0 + 5);
        uint256 later;
        if (k.later == LATER_DOWN_REDEEM) later = _redeemV4(m, dave, DOWN, k.laterAmt);
        else later = _mintV4(m, carol, k.later == LATER_UP_MINT ? UP : DOWN, k.laterAmt);
        if (post) {
            vm.warp(t0 + 20);
            _at(t0 + 1, k.p1);
        } else {
            vm.warp(t0 + 125);
        }
        _at(t0 + 6, k.p2);
        uint256 n0 = _upNavE36();
        uint256 burn0 = m.state().accruedBurn;
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (w.fees, w.laterShares) = _settledOf(logs, later);
        (w.burnDelta, w.burnLogged) = (m.state().accruedBurn - burn0, _burnOf(logs));
        // conservation: every wei the market holds is a liability (pots, escrow, owed, accrued burn)
        assertEq(address(m).balance, m.liabilities(), "balance == liabilities");
        w.gain = _gap(_upNavE36(), n0);
        w.val = _upVal(k.units);
        w.downPot = m.state().downPot;
        w.upSupply = m.state().upSupply;
        w.back = k.epoch == CUR ? _shares(m, UP, k.who) : ISideToken(m.epochInfo(UP, k.epoch).token).balanceOf(k.who);
        w.live = m.isLive(UP);
    }

    /// @notice Ticket `id`'s FeesAccrued and Executed.shares among the recorded logs.
    function _settledOf(Vm.Log[] memory logs, uint256 id)
        internal
        view
        returns (IMarket.FeeSplit memory f, uint256 shares)
    {
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(m) || l.topics.length < 2 || uint256(l.topics[1]) != id) continue;
            if (l.topics[0] == IMarket.FeesAccrued.selector) {
                (f, found) = (abi.decode(l.data, (IMarket.FeeSplit)), true);
            }
            if (l.topics[0] == IMarket.Executed.selector) shares = abi.decode(l.data, (IMarket.Execution)).shares;
        }
        require(found, "FeesAccrued");
    }

    /// @notice What `logs` say went to accrued burn: each FeesAccrued's burn, unpaid bounty share and mechToBurn (a V4
    ///         mint's included, V4-21), each Forfeited's ethToBurn and each DeadPotSwept. (No rejected poster and no
    ///         retire barrier in these worlds, so ProofFeesPaid moves nothing to or from burn.)
    function _burnOf(Vm.Log[] memory logs) internal view returns (uint256 sum) {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(m)) continue;
            bytes32 sig = l.topics[0];
            if (sig == IMarket.FeesAccrued.selector) {
                IMarket.FeeSplit memory f = abi.decode(l.data, (IMarket.FeeSplit));
                sum += f.burn + f.bountyShare - f.executorBounty + f.mechToBurn;
            } else if (sig == IMarket.Forfeited.selector) {
                (uint256 eth,,) = abi.decode(l.data, (uint256, uint256, uint256));
                sum += eth;
            } else if (sig == IMarket.DeadPotSwept.selector) {
                sum += abi.decode(l.data, (uint256));
            }
        }
    }

    /// @notice Raises side s's supply to MAX_SUPPLY - 2^100 at a fixed pot, the units minted to `holder` (Market.Epochs'
    ///         brink), so the next mint into it rolls the side.
    function _brink(IMarket.Side s, address holder) internal {
        bytes32 slot = bytes32(uint256(uint8(s)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        uint256 supply = (w >> 96) & type(uint128).max;
        uint256 target = (uint256(1) << 127) - (uint256(1) << 100);
        (, address token) = m.epoch(s);
        vm.prank(address(m));
        ISideToken(token).mint(holder, target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
    }

    /// @notice `who`'s wealth once it redeems every UP share she holds at a later target, at `tick` (no further move).
    function _cashOut(address who, int24 tick) internal returns (uint256) {
        uint256 sh = _shares(m, UP, who);
        if (sh > 0) {
            vm.warp(block.timestamp + 10);
            _redeemV4(m, who, UP, sh);
            _postTarget(oracle, block.timestamp, tick);
            _exec(m);
        }
        return _wealth(who);
    }

    /// @notice Each fee part of two settlements of one later ticket (the same gross, so the same pots' cut `mech`)
    ///         differs by at most mech × units / (M + V), plus 2 wei of rounding: decision 2's per-ticket bound, where
    ///         `units` are what a crossing ticket leaves in the side in one world and not the other.
    function _assertPartsWithin(IMarket.FeeSplit memory a, IMarket.FeeSplit memory b, uint256 units) internal pure {
        uint256 mech = a.toOwnPot + a.toOtherPot + a.mechToBurn;
        assertEq(b.toOwnPot + b.toOtherPot + b.mechToBurn, mech, "the same pots' cut");
        uint256 bnd = mech * units / (MIN_LIVE + V) + 2;
        assertLe(_gap(a.toOwnPot, b.toOwnPot), bnd, "toOwn within the ticket's own share");
        assertLe(_gap(a.toOtherPot, b.toOtherPot), bnd, "toOther within the ticket's own share");
        assertLe(_gap(a.mechToBurn, b.mechToBurn), bnd, "mechToBurn within the ticket's own share");
    }

    /// @notice Hands `units` of eve's UP to `to`.
    function _give(address to, uint256 units) internal {
        (, address ut) = m.epoch(UP);
        vm.prank(eve);
        require(ISideToken(ut).transfer(to, units), "transfer");
    }
}
