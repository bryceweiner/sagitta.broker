// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// C3a verify-f3 VF3-1 under V4-21 (core.md §4.6, I49, I50): a Lost or ForcedLost redeem's slice is exactly ceil(2%) of
/// its shares, and the shares it returns bear every later move at the side's participation, which the slice lowers by
/// its own units only. A holder who withholds its own target near MIN_LIVE_SUPPLY, or a whale holding a sliver of the
/// other side, so cannot stop the move from paying (VF3-1's cap, V4-20, is retired). The verify-f3 PoCs, inverted:
/// withholding does no better than posting, and the move still applies, at ρ(min supply) × lossPayment.
contract MarketForfeitLiveTest is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;
    address internal eve = makeAddr("eve");
    address internal dave = makeAddr("dave");

    /// eve holds a small UP position and dave a big DOWN one; two UP-winning moves against a refilled DOWN pot pump
    /// UP's NAV; eve then trims UP's supply to just above MIN_LIVE_SUPPLY (1.01e12) at a known price.
    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        vm.deal(eve, 1000 ether);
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
        uint256 sh = _shares(m, UP, eve);
        uint256 upSupply = m.state().upSupply;
        vm.warp(block.timestamp + 10);
        _redeemV4(m, eve, UP, sh - (1.01e12 - (upSupply - sh)));
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        assertEq(m.state().upSupply, 1.01e12);
    }

    /// Posts the reading of second `tau` (a timestamp) at `tick`.
    function _postAt(uint256 tau, int24 tick) internal {
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(tau), tick);
    }

    function _wealth(address who) internal view returns (uint256) {
        return who.balance + m.owed(who);
    }

    /// Ticket `id`'s Forfeited among `logs`, whether any SideLive(false) was emitted, and the sum the readings paid
    /// (Rebalanced) and whether the winner was UP.
    function _scan(Vm.Log[] memory logs, uint256 id)
        internal
        view
        returns (uint256 shares, bool died, uint256 paid, bool upWins)
    {
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            bytes32 sig = logs[i].topics[0];
            if (sig == IMarket.SideLive.selector && !abi.decode(logs[i].data, (bool))) died = true;
            if (sig == IMarket.Forfeited.selector && uint256(logs[i].topics[1]) == id) {
                (, shares,) = abi.decode(logs[i].data, (uint256, uint256, uint256));
                seen = true;
            }
            if (sig == IMarket.Rebalanced.selector) {
                (,,,, bool w, uint256 p,,) =
                    abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
                if (p > 0) (paid, upWins) = (paid + p, w);
            }
        }
        assertTrue(seen, "Forfeited");
    }

    /// What a reading moving the tick from 800 to `tick` pays on a book: lossPayment of the loser's pot at participation
    /// ρ(min supply) (V4-21). UP wins when the tick falls.
    function _rhoPaid(IMarket.State memory s, int24 tick) internal pure returns (uint256) {
        uint256 sMin = s.upSupply < s.downSupply ? s.upSupply : s.downSupply;
        return SettleMath.participate(_fullPaid(s, tick), sMin, V, MIN_LIVE);
    }

    /// The same move's lossPayment at full participation.
    function _fullPaid(IMarket.State memory s, int24 tick) internal pure returns (uint256) {
        bool upLoses = tick > 800;
        uint256 move = uint256(int256(upLoses ? tick - 800 : 800 - tick)) * 1e18;
        return KeepMath.lossPayment(upLoses ? s.upPot : s.downPot, KeepMath.keepWad(100, move), DUST);
    }

    /// `who`'s DOWN shares at DOWN's NAV.
    function _downValue(address who) internal view returns (uint256) {
        IMarket.State memory s = m.state();
        return _shares(m, DOWN, who) * (uint256(s.downPot) + A) / (uint256(s.downSupply) + V);
    }

    /// PoC 1 inverted: eve redeems everything at 1.01e12 of UP's supply and withholds her own target, whose price is
    /// adverse (tick 900: UP loses); dave's later target at the same price applies after the window. Her slice is
    /// exactly ceil(2%) (2.02e10 shares), which takes UP below MIN_LIVE_SUPPLY (SideLive(false)) but not out of play: the
    /// move pays DOWN at UP's participation, and the shares she gets back exit at the moved NAV. Withholding pays her
    /// less than posting.
    function test_lostSliceIsExactAndTheReturnedSharesBearTheMove() public {
        uint256 sh = _shares(m, UP, eve);
        uint256 t0 = block.timestamp + 10;
        vm.warp(t0);
        uint256 id = _redeemV4(m, eve, UP, sh); // target t0 + 1
        vm.warp(t0 + 5);
        _mintV4(m, dave, DOWN, 0.01 ether); // a later ticket, target t0 + 6
        uint256 snap = vm.snapshotState();

        // honest: eve's own target posted at the adverse price
        vm.warp(t0 + 20);
        _postAt(t0 + 1, 900);
        _postAt(t0 + 6, 900);
        uint256 b0 = _wealth(eve);
        _exec(m);
        uint256 honest = _wealth(eve) - b0;

        // withheld: dave's target alone, after the window
        vm.revertToState(snap);
        vm.warp(t0 + 125);
        _postAt(t0 + 6, 900);
        b0 = _wealth(eve);
        IMarket.State memory s0 = m.state();
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (uint256 fs, bool died, uint256 paid, bool upWins) = _scan(logs, id);
        assertEq(fs, (sh * 200 + 9_999) / 10_000, "exactly ceil(2%)");
        assertTrue(died, "SideLive(false): full participation off, still playing");
        assertEq(m.state().upSupply, 1.01e12 - fs, "the slice's own units, no more");
        assertTrue(paid > 0 && !upWins, "the move is paid from UP to DOWN");
        // the move's book: after the slice and before the reading
        s0.upPot -= _sliceEth(logs, id);
        s0.upSupply -= fs;
        assertEq(paid, _rhoPaid(s0, 900), "paid is lossPayment at participation");
        uint256 back = _shares(m, UP, eve);
        assertEq(back, sh - fs, "the rest of her shares back");
        // she redeems what came back at a later target, same price: no move
        vm.warp(t0 + 140);
        _redeemV4(m, eve, UP, back);
        _postTarget(oracle, block.timestamp, 900);
        _exec(m);
        uint256 attack = _wealth(eve) - b0;
        assertLt(attack, honest, "withholding pays less than posting");
        assertTrue(_solvent(m));
        assertTrue(_supplyMirrors(m, UP));
    }

    /// PoC 2 inverted: dave, a DOWN whale, holds a 0.51e12 UP sliver; he redeems it and withholds its target before a
    /// UP-winning move (tick 700). His slice is exactly ceil(2%); UP drops just below MIN_LIVE_SUPPLY and keeps playing,
    /// so carol's later target still pays the move from DOWN to UP at UP's participation. DOWN keeps at most what the
    /// forfeited shares would have won (the per-ticket bound, I50), and withholding costs dave more than that. V4-22:
    /// posted, dave's own redeem also sends part of its pots' cut to DOWN on the funding ramp, and carol's funding share
    /// follows each world's pots, so DOWN's gap between the worlds is two-sided, within the slice's share plus those.
    function test_whaleCannotStopTheWinningSidesMove() public {
        (, address ut) = m.epoch(UP);
        vm.prank(eve);
        assertTrue(ISideToken(ut).transfer(dave, 0.51e12));
        uint256 t0 = block.timestamp + 10;
        vm.warp(t0);
        uint256 id = _redeemV4(m, dave, UP, 0.51e12); // target t0 + 1
        vm.warp(t0 + 5);
        _mintV4(m, carol, DOWN, 0.01 ether); // a later ticket, target t0 + 6
        uint256 down0 = m.state().downPot;
        uint256 snap = vm.snapshotState();

        // honest: tick 700, UP wins
        vm.warp(t0 + 20);
        _postAt(t0 + 1, 700);
        _postAt(t0 + 6, 700);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory hl = vm.getRecordedLogs();
        (uint256 full,) = _scanPaid(hl);
        IMarket.State memory h = m.state();
        uint256 honest = _wealth(dave) + _downValue(dave);
        // V4-22: dave's redeem, posted, funds DOWN on the ramp (its pots land near even); a fee part of his own ticket
        uint256 ownFunding = _toOtherOf(hl, id);

        vm.revertToState(snap);
        uint256 fs = _whaleWithholds(t0, id, full, h.downPot, down0, ownFunding);
        // dave cashes out what came back at a later target, same price (no move)
        uint256 back = _shares(m, UP, dave);
        assertEq(back, 0.51e12 - fs);
        vm.warp(t0 + 140);
        _redeemV4(m, dave, UP, back);
        _postTarget(oracle, block.timestamp, 700);
        _exec(m);
        assertLt(_wealth(dave) + _downValue(dave), honest, "withholding costs the whale");
        assertTrue(_solvent(m));
    }

    /// The whale's withheld world: carol's target alone after the window. Checks the slice, the move at participation
    /// and DOWN's bound against the honest world's full payment, DOWN pot and dave's own funding share (`own`); returns
    /// the forfeited shares.
    function _whaleWithholds(uint256 t0, uint256 id, uint256 full, uint256 downHonest, uint256 down0, uint256 own)
        internal
        returns (uint256 fs)
    {
        vm.warp(t0 + 125);
        _postAt(t0 + 6, 700);
        IMarket.State memory s0 = m.state();
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool died;
        uint256 paid;
        bool upWins;
        (fs, died, paid, upWins) = _scan(logs, id);
        assertEq(fs, (uint256(0.51e12) * 200 + 9_999) / 10_000, "exactly ceil(2%)");
        assertTrue(died, "SideLive(false) at the slice");
        assertTrue(paid > 0 && upWins, "the move pays UP");
        s0.upPot -= _sliceEth(logs, id);
        s0.upSupply -= fs;
        assertEq(paid, _rhoPaid(s0, 700), "paid is lossPayment at participation");
        assertEq(full, _fullPaid(s0, 700), "the honest move paid in full");
        uint256 down = m.state().downPot;
        assertLt(down, down0, "DOWN paid");
        // two-sided under V4-22: posted, DOWN also took dave's own funding share (`own`), and carol's funding share
        // differs with the pots (by at most her whole pots' cut, 2.4% of 0.01 ETH)
        assertLe(_absGap(down, downHonest), _sliceShare(full, fs) + own, "DOWN within the slice's share");
    }

    /// PoC 3 inverted, at a due freeze: eve's ForcedLost slice is exactly ceil(2%), UP keeps playing below
    /// MIN_LIVE_SUPPLY, dave's later target applies the move at participation, and the frozen NAV her returned shares
    /// exit at is the moved one: withholding pays her less than posting.
    function test_forcedLostSliceIsExactAndFreezesAtTheMovedNav() public {
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        vm.warp(t1);
        _mintV4(m, carol, UP, 0.001 ether); // the loss that makes the freeze due
        vm.warp(t1 + 5);
        uint256 sh = _shares(m, UP, eve);
        uint256 id = _redeemV4(m, eve, UP, sh);
        vm.warp(t1 + 10);
        _mintV4(m, dave, DOWN, 0.01 ether);
        uint256 snap = vm.snapshotState();

        vm.warp(t1 + 20);
        _postAt(t1 + 6, 900);
        _postAt(t1 + 11, 900);
        vm.warp(t1 + 130);
        uint256 b0 = _wealth(eve);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        uint256 honest = _wealth(eve) - b0;

        vm.revertToState(snap);
        vm.warp(t1 + 130);
        _postAt(t1 + 11, 900);
        b0 = _wealth(eve);
        vm.recordLogs();
        _exec(m);
        (uint256 fs, bool died, uint256 paid, bool upWins) = _scan(vm.getRecordedLogs(), id);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(fs, (sh * 200 + 9_999) / 10_000, "exactly ceil(2%)");
        assertTrue(died, "SideLive(false) at the slice");
        assertTrue(paid > 0 && !upWins, "the move pays DOWN before the freeze");
        uint256 back = _shares(m, UP, eve);
        _redeemV4(m, eve, UP, back); // a Frozen commit: the frozen NAV
        _exec(m);
        uint256 attack = _wealth(eve) - b0;
        assertLt(attack, honest, "the ForcedLost slice pays less than posting");
        assertTrue(_solvent(m));
    }

    /// V4-21 fuzzed (it replaces VF3-1's cap fuzz): whatever the side's supply (above, at or below MIN_LIVE_SUPPLY after a
    /// trim) and the redeem's size, a Lost slice is exactly ceil(2%) of its shares, the supply falls by those units and
    /// no more, SideLive(false) fires exactly when the slice crosses MIN_LIVE_SUPPLY, and the next move pays
    /// lossPayment at the new participation, which differs from the old by at most the slice's own fs / (M + V).
    function testFuzz_sliceIsExactAndMovesParticipationByItsOwnUnits(uint256 trim, uint256 sh, int24 tick) public {
        trim = bound(trim, 0, 2e10);
        tick = int24(bound(int256(tick), 650, 950));
        if (trim >= 1e7) {
            vm.warp(block.timestamp + 10);
            _redeemV4(m, eve, UP, trim);
            _postTarget(oracle, block.timestamp, 800);
            _exec(m);
        }
        sh = bound(sh, 1e7, _shares(m, UP, eve));
        vm.warp(block.timestamp + 10);
        uint256 id = _redeemV4(m, eve, UP, sh);
        uint256 supply = m.state().upSupply;
        vm.warp(block.timestamp + 125);
        _postAt(block.timestamp - 1, 800);
        vm.recordLogs();
        _exec(m);
        (uint256 fs, bool died,,) = _scan(vm.getRecordedLogs(), id);
        assertEq(fs, (sh * 200 + 9_999) / 10_000, "exactly ceil(2%)");
        assertEq(m.state().upSupply, supply - fs, "the slice's own units");
        assertEq(died, supply >= MIN_LIVE && supply - fs < MIN_LIVE, "SideLive(false) iff the slice crosses");
        assertEq(m.isLive(UP), supply - fs >= MIN_LIVE);
        assertTrue(_supplyMirrors(m, UP));
        assertTrue(_solvent(m));
        // the next move pays at the new participation, within the slice's own share of the old one
        vm.warp(block.timestamp + 10);
        _mintV4(m, dave, DOWN, 0.01 ether);
        IMarket.State memory s0 = m.state();
        _postTarget(oracle, block.timestamp, tick);
        vm.recordLogs();
        _exec(m);
        (uint256 paid,) = _scanPaid(vm.getRecordedLogs());
        assertEq(paid, _rhoPaid(s0, tick), "paid at participation");
        if (tick != 800) {
            IMarket.State memory before = s0;
            before.upSupply += fs;
            uint256 was = _rhoPaid(before, tick);
            assertLe(was - paid, _fullPaid(s0, tick) * fs / (MIN_LIVE + V) + 1, "participation moved by its own units");
        }
        assertTrue(_solvent(m));
    }

    /// The Rebalanced sums among `logs`, without a Forfeited to find.
    function _scanPaid(Vm.Log[] memory logs) internal view returns (uint256 paid, bool upWins) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,,, bool w, uint256 p,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            if (p > 0) (paid, upWins) = (paid + p, w);
        }
    }

    function _absGap(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    /// The slice's own share of the honest move, plus rounding and carol's whole pots' cut (2.4% of her 0.01 ETH mint).
    function _sliceShare(uint256 full, uint256 fs) internal pure returns (uint256) {
        return full * fs / (MIN_LIVE + V) + 1 + 0.01 ether * 24 / 1000;
    }

    /// Ticket `id`'s FeesAccrued.toOtherPot among `logs` (0 when it has none).
    function _toOtherOf(Vm.Log[] memory logs, uint256 id) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter != address(m) || l.topics[0] != IMarket.FeesAccrued.selector) continue;
            if (uint256(l.topics[1]) == id) return abi.decode(l.data, (IMarket.FeeSplit)).toOtherPot;
        }
        return 0;
    }

    /// The ETH ticket `id`'s slice took from its pot: Forfeited's ethToBurn less its proof fee.
    function _sliceEth(Vm.Log[] memory logs, uint256 id) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Forfeited.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            (uint256 eth,, uint256 fee) = abi.decode(logs[i].data, (uint256, uint256, uint256));
            return eth - fee;
        }
        revert("no Forfeited");
    }
}
