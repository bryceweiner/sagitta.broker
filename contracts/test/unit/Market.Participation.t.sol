// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ParticipationFixture} from "../utils/ParticipationFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "../utils/MarketImpl.sol";
import {MarketExec} from "../../src/core/MarketExec.sol";

/// V4-21 (core.md §4.6, I50; C3a verify-f4 VF4-1, liveness-design §5): continuous participation on V4 markets. A reading
/// pays lossPayment × ρ, ρ = 0 when either side is empty, else min(1, (min supply + V) / (MIN_LIVE_SUPPLY + V)), rounded
/// down; every fee part a ticket leaves in a side is at that side's ρ. Settling one ticket either way (fill, Lost,
/// ForcedLost) moves any other holder's result, and any part of a later ticket's fee, by at most that ticket's own
/// share. VF4-1's kill switch and its mint mirror, inverted: each world pair is logged next to the numbers the binary
/// rule gave (liveness-design §1.2, §1.3). Pool and Feed markets keep D-36's binary rule.
contract MarketParticipationTest is ParticipationFixture {
    function setUp() public {
        _setUpVF4();
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// A UP redeem of `a` shares' own share of a 100-tick move, at most: its value times the loss fraction, plus 5% of
    /// its value (its 4% fee and its 2% forfeit), its proof fee and rounding.
    function _ownBound(uint256 a) internal view returns (uint256) {
        uint256 v = _upVal(a);
        return v * (1e18 - KeepMath.keepWad(100, 100e18)) / 1e18 + v / 20 + FEE + 1e9;
    }

    /// The four worlds (adverse 900 / favourable 700 × posted / withheld) of ticket `k`, each cashed out by `k.who` at
    /// its own move's price; also each world's World.
    function _fourWorlds(ParticipationFixture.Ticket memory k)
        internal
        returns (uint256[4] memory value, World[4] memory w)
    {
        for (uint256 i; i < 4; ++i) {
            uint256 snap = vm.snapshotState();
            k.p2 = i < 2 ? int24(900) : int24(700);
            w[i] = _world(k, i % 2 == 0);
            value[i] = _cashOut(k.who, k.p2);
            vm.revertToState(snap);
        }
    }

    /// eve, UP's only holder at 1.01e12, takes UP just below MIN_LIVE_SUPPLY honestly (posted): she keeps
    /// MIN_LIVE_SUPPLY - 1 units of a real pot, the state VF4-1's mint mirror starts from.
    function _justBelow() internal {
        _trimUp(1.01e12);
        uint256 sh = _shares(m, UP, eve);
        vm.warp(block.timestamp + 10);
        _redeemV4(m, eve, UP, sh - MIN_LIVE + 1);
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        require(m.state().upSupply == MIN_LIVE - 1 && _shares(m, UP, eve) == MIN_LIVE - 1, "just below");
    }

    /// The sum of every Rebalanced.paid among the recorded logs.
    function _paid() internal view returns (uint256 paid) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,,,, uint256 p,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            paid += p;
        }
    }

    /// An idle reading of the previous second at `tick`, applied by a poke; returns what it paid.
    function _idleMove(int24 tick) internal returns (uint256) {
        vm.warp(block.timestamp + 10);
        _at(block.timestamp - 1, tick);
        vm.recordLogs();
        vm.prank(keeper);
        m.poke();
        return _paid();
    }

    /// What a move from 800 to `tick` pays on the current book: lossPayment of the loser's pot, in full and at ρ(min).
    function _expected(int24 tick) internal view returns (uint256 full, uint256 scaled) {
        IMarket.State memory s = m.state();
        int256 d = int256(tick) - m.state().lastTickWad / 1e18;
        bool upLoses = d > 0; // upOnRise false: UP loses when the tick rises
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 move = uint256(d > 0 ? d : -d) * 1e18;
        full = KeepMath.lossPayment(upLoses ? s.upPot : s.downPot, KeepMath.keepWad(100, move), DUST);
        uint256 sMin = s.upSupply < s.downSupply ? s.upSupply : s.downSupply;
        scaled = SettleMath.participate(full, sMin, V, MIN_LIVE);
    }

    // ───────────────────────────── §5.1: the PoCs, inverted ─────────────────────────────

    /// VF4-1 inverted (verify-f3 VerifyF4 test_killSwitchRedeemIsAnOption). eve, UP's only holder at 1.01e12 units,
    /// commits a redeem A whose fill leaves MIN_LIVE_SUPPLY - 1; carol's ticket carries the next move. Posted, A's fill
    /// takes UP to MIN_LIVE_SUPPLY - 1, where it keeps playing at ρ ≈ 1; withheld, A's 98% bear the move. Either way
    /// eve's result moves by at most A's own share (binary rule: +2.18 ETH adverse by posting, +89.0 ETH favourable by
    /// withholding).
    function test_killSwitchRedeemIsNoLongerAnOption() public {
        _trimUp(1.01e12);
        uint256 a = 1.01e12 - MIN_LIVE + 1;
        uint256 bnd = _ownBound(a);
        (uint256[4] memory v, World[4] memory w) = _fourWorlds(_tk(eve, false, a, 800, 0, 0));
        console2.log("VF4-1 eve, adverse:    A posted  ", v[0]);
        console2.log("VF4-1 eve, adverse:    A withheld", v[1]);
        console2.log("VF4-1 eve, favourable: A posted  ", v[2]);
        console2.log("VF4-1 eve, favourable: A withheld", v[3]);
        console2.log("VF4-1 gaps (adverse, favourable), A's own bound", _gap(v[0], v[1]), _gap(v[2], v[3]), bnd);
        assertTrue(!w[0].live && w[1].live && !w[2].live && w[3].live, "full participation off only where A filled");
        assertGt(w[0].upSupply, 0, "never off: UP plays below the threshold");
        assertLe(_gap(v[0], v[1]), bnd, "adverse: within A's own share");
        assertLe(_gap(v[2], v[3]), bnd, "favourable: within A's own share");
        assertTrue(_solvent(m));
    }

    /// The mint mirror, M1 (liveness-design LivenessMirror test_mirror_ownerOfDeadSide), inverted. UP sits at
    /// MIN_LIVE_SUPPLY - 1 units of a real pot, all eve's; her 0.002 ETH UP mint R would take it back over the
    /// threshold. Posted or withheld, the value of her MIN_LIVE_SUPPLY - 1 shares moves by at most R's own share of the
    /// move plus its fee credit (binary rule: R posted turned 3.55 ETH of dead shares into 96.3 ETH).
    function test_revivalMintIsNoLongerAnOption() public {
        _justBelow();
        uint256 g = 0.002 ether;
        (, World[4] memory w) = _fourWorlds(_tk(eve, true, g, 800, 0, MIN_LIVE - 1));
        for (uint256 i; i < 4; i += 2) {
            uint256 r = w[i].back - (MIN_LIVE - 1); // R's shares, where it filled
            uint256 own = r * w[i].gain / 1e36 + g / 20 + 1e9;
            uint256 gap = _gap(w[i].val, w[i + 1].val);
            console2.log(i == 0 ? "M1 dead shares, UP loses: post, hold" : "M1 dead shares, UP wins:  post, hold");
            console2.log("  ", w[i].val, w[i + 1].val);
            // the mirror's own metric: all of eve's UP, R's shares included where R filled
            console2.log("  eve's whole UP gap, R's own bound", _gap(w[i].val + _upValAt(w[i], r), w[i + 1].val), own);
            assertLe(gap, own, "the dead shares move by at most R's own share");
            assertTrue(w[i].live && !w[i + 1].live, "R's fill crosses back over; withheld, UP stays just below");
        }
    }

    /// R's `r` shares at a world's end NAV, from its dead-share valuation (val is MIN_LIVE_SUPPLY - 1 units' worth).
    function _upValAt(World memory w, uint256 r) internal pure returns (uint256) {
        return w.val * r / (MIN_LIVE - 1);
    }

    /// The other side's whale cannot switch a side: M2 (dave, DOWN's whale, holds R; vic owns UP's MIN_LIVE_SUPPLY - 1
    /// shares) and VF4-1's whale variant (dave holds a 0.51e12 UP sliver and commits the kill switch). In both, DOWN's
    /// pot and the bystander's UP move by at most the ticket's own share (binary rule: M2 saved DOWN 92.8 ETH and took
    /// 2.25 ETH of vic's pot; the whale variant denied UP's holders a whole move).
    function test_otherSideWhaleCannotSwitchASide() public {
        uint256 snap0 = vm.snapshotState();
        // M2
        _justBelow();
        _give(vic, MIN_LIVE - 1);
        uint256 g = 0.002 ether;
        (, World[4] memory w) = _fourWorlds(_tk(dave, true, g, 800, 0, MIN_LIVE - 1));
        for (uint256 i; i < 4; i += 2) {
            uint256 own = w[i].back * w[i].gain / 1e36 + g / 20 + 1e9;
            console2.log(i == 0 ? "M2 DOWN wins: DOWN pot post, hold" : "M2 UP wins:   DOWN pot post, hold");
            console2.log("  ", w[i].downPot, w[i + 1].downPot);
            console2.log("  vic post, hold", w[i].val, w[i + 1].val);
            assertLe(_gap(w[i].val, w[i + 1].val), own, "vic within R's own share");
            assertLe(_gap(w[i].downPot, w[i + 1].downPot), own + g, "DOWN within R's own share, its gross included");
        }
        vm.revertToState(snap0);
        // VF4-1's whale: dave's UP sliver commits the kill switch; eve keeps 0.5e12 UP
        _trimUp(1.01e12);
        _give(dave, 0.51e12);
        uint256 a = 1.01e12 - MIN_LIVE + 1;
        uint256 aVal = _upVal(a);
        (, w) = _fourWorlds(_tk(dave, false, a, 800, 0, 0.5e12));
        for (uint256 i; i < 4; i += 2) {
            // A's own share where its units stayed (withheld: its 98% bore the move)
            uint256 own = a * w[i + 1].gain / 1e36 + aVal / 20 + FEE + 1e9;
            console2.log(i == 0 ? "whale, DOWN wins: DOWN pot post, hold" : "whale, UP wins:   DOWN pot post, hold");
            console2.log("  ", w[i].downPot, w[i + 1].downPot);
            console2.log("  eve post, hold", w[i].val, w[i + 1].val);
            assertLe(_gap(w[i].val, w[i + 1].val), own, "eve within A's own share");
            assertLe(_gap(w[i].downPot, w[i + 1].downPot), own, "DOWN within A's own share");
        }
    }

    /// VF4-1 with A's tokens from a closed epoch: UP crushed to the brink and rolled; eve's epoch-0 tokens are UP's whole
    /// supply, trimmed to 1.01e12 units of claim; her kill switch is an epoch-0 redeem carrying 1e10 + 1 units. Posted or
    /// withheld, her result moves by at most A's own share.
    function test_killSwitchOfAnOldEpochRedeem() public {
        // brink and roll UP (eve holds every epoch-0 token); dave's rolling mint opens epoch 1, then he leaves
        _brink(UP, eve);
        _mintV4(m, dave, UP, 0.01 ether);
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        (uint256 e,) = m.epoch(UP);
        assertEq(e, 1, "rolled");
        vm.warp(block.timestamp + 10);
        _redeemV4(m, dave, UP, _shares(m, UP, dave));
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        // eve trims her epoch-0 claim to 1.01e12 units
        ISideToken old = ISideToken(m.epochInfo(UP, 0).token);
        IMarket.EpochInfo memory p = m.epochInfo(UP, 0);
        uint256 x = (p.claim - 1.01e12) * p.rest / p.claim;
        vm.warp(block.timestamp + 10);
        vm.prank(eve);
        m.commitRedeemEpoch{value: FEE}(UP, 0, x, eve, address(0));
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        uint256 sup = m.state().upSupply;
        assertApproxEqAbs(sup, 1.01e12, 2);
        // the kill switch: epoch-0 tokens carrying sup - MIN_LIVE + 1 units
        p = m.epochInfo(UP, 0);
        uint256 want = sup - MIN_LIVE + 1;
        uint256 a = ((want + 1) * p.rest + p.claim - 1) / p.claim - 1; // the most tokens carrying at most `want`
        if (SettleMath.carry(a, p.rest, p.claim) < want) ++a;
        uint256 units = SettleMath.carry(a, p.rest, p.claim);
        assertLt(sup - units, MIN_LIVE, "its fill leaves UP below the threshold");
        uint256 bnd = _ownBound(units);
        ParticipationFixture.Ticket memory k = _tk(eve, false, a, 800, 0, 0);
        k.epoch = 0;
        uint256[4] memory v;
        for (uint256 i; i < 4; ++i) {
            uint256 snap = vm.snapshotState();
            k.p2 = i < 2 ? int24(900) : int24(700);
            _world(k, i % 2 == 0);
            v[i] = _cashOutEpoch0(old, k.p2);
            vm.revertToState(snap);
        }
        console2.log("old-epoch kill switch gaps (adverse, favourable), bound", _gap(v[0], v[1]), _gap(v[2], v[3]), bnd);
        assertLe(_gap(v[0], v[1]), bnd, "adverse");
        assertLe(_gap(v[2], v[3]), bnd, "favourable");
    }

    /// eve's wealth once she redeems every epoch-0 token she holds at a later target at `tick`.
    function _cashOutEpoch0(ISideToken old, int24 tick) internal returns (uint256) {
        uint256 held = old.balanceOf(eve);
        if (held > 0) {
            vm.warp(block.timestamp + 10);
            vm.prank(eve);
            m.commitRedeemEpoch{value: FEE}(UP, 0, held, eve, address(0));
            _postTarget(oracle, block.timestamp, tick);
            _exec(m);
        }
        return _wealth(eve);
    }

    /// VF4-1 at a due freeze: eve's kill switch settles ForcedLost (withheld) or fills (posted) before the freeze, and
    /// dave's later target carries the move. Both worlds freeze; eve exits at the frozen NAV, and her result moves by
    /// at most A's own share. A ForcedLost redeem never beats posting by more than that (VF1-4).
    function test_killSwitchAtTheDueFreeze() public {
        _trimUp(1.01e12);
        uint256 a = 1.01e12 - MIN_LIVE + 1;
        uint256 bnd = _ownBound(a);
        uint256 runStart = _matureLossRun(m, carol);
        uint256 t1 = runStart + MAX_WAIT - 60;
        int24[2] memory px = [int24(900), int24(700)];
        for (uint256 j; j < 2; ++j) {
            uint256[2] memory v;
            for (uint256 i; i < 2; ++i) {
                uint256 snap = vm.snapshotState();
                vm.warp(t1);
                _mintV4(m, carol, UP, 0.001 ether); // the loss that makes the freeze due
                vm.warp(t1 + 5);
                _redeemV4(m, eve, UP, a);
                vm.warp(t1 + 10);
                _mintV4(m, dave, DOWN, 0.01 ether);
                vm.warp(t1 + 20);
                if (i == 0) _at(t1 + 6, 800);
                _at(t1 + 11, px[j]);
                vm.warp(t1 + 130);
                _exec(m);
                assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen), "frozen");
                uint256 back = _shares(m, UP, eve);
                if (back > 0) {
                    _redeemV4(m, eve, UP, back); // a Frozen commit: the frozen NAV
                    _exec(m);
                }
                v[i] = _wealth(eve);
                vm.revertToState(snap);
            }
            console2.log(j == 0 ? "due freeze, adverse: post, hold" : "due freeze, favourable: post, hold", v[0], v[1]);
            assertLe(_gap(v[0], v[1]), bnd, "within A's own share");
        }
    }

    /// A full exit is per ticket: A is the whole UP side. Posted, UP empties and the move pays nothing; withheld, A's
    /// 98% bear it at their participation. DOWN's pot moves by A's own share plus the virtual pair's V / (M + V) of the
    /// move, at most (the empty step), and nobody else is on UP.
    function test_emptyingRedeemIsPerTicket() public {
        _trimUp(1.01e12);
        uint256 a = 1.01e12;
        uint256 aVal = _upVal(a);
        IMarket.State memory s = m.state();
        // the larger of the two moves' full payments, from the pots before (the slice only lowers UP's)
        uint256 keep = KeepMath.keepWad(100, 100e18);
        uint256 full = KeepMath.lossPayment(s.downPot > s.upPot ? s.downPot : s.upPot, keep, DUST);
        (, World[4] memory w) = _fourWorlds(_tk(eve, false, a, 800, 0, 0));
        for (uint256 i; i < 4; i += 2) {
            assertEq(w[i].upSupply, 0, "posted: UP empties");
            uint256 own = w[i + 1].back * w[i + 1].gain / 1e36 + full * V / (MIN_LIVE + V) + aVal / 20 + FEE + 1e9;
            console2.log("emptying redeem: DOWN pot post, hold, bound", w[i].downPot, w[i + 1].downPot, own);
            assertLe(_gap(w[i].downPot, w[i + 1].downPot), own, "DOWN within A's own share and the empty step");
        }
    }

    // ───────────────────────────── §5.3: I50 vectors ─────────────────────────────

    /// The constructor holds MIN_LIVE_SUPPLY at 1,000 · V or more, so every participation bound, V / (M + V), stays at
    /// most 0.1% (core.md §12 sets exactly 1,000 · V).
    function test_constructorKeepsTheVirtualShareAtATenthOfAPercent() public {
        address r = address(registry);
        address b = address(burnVault);
        address w = address(weth);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, A, 1000 * V - 1, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, A, V, MIN_MINT_FLOOR);
        assertEq(deployMarket(r, b, w, DUST, V, A, 1000 * V, MIN_MINT_FLOOR).params().minLiveSupply, MIN_LIVE);
    }

    /// ρ at the edges, rounded down: 0 empty; (s + V) / (M + V) below the threshold; 1 at and above it.
    function test_participationVectors() public pure {
        uint256 x = 7e18 + 3;
        uint256 d = MIN_LIVE + V;
        assertEq(SettleMath.participate(x, 0, V, MIN_LIVE), 0, "empty");
        assertEq(SettleMath.participate(x, 1, V, MIN_LIVE), x * (1 + V) / d, "one unit");
        assertEq(SettleMath.participate(x, V, V, MIN_LIVE), x * (2 * V) / d, "V units");
        assertEq(SettleMath.participate(x, MIN_LIVE - 1, V, MIN_LIVE), x * (MIN_LIVE - 1 + V) / d, "M - 1");
        assertEq(SettleMath.participate(x, MIN_LIVE, V, MIN_LIVE), x, "M");
        assertEq(SettleMath.participate(x, MIN_LIVE + 1, V, MIN_LIVE), x, "M + 1");
        assertEq(SettleMath.participate(x, type(uint128).max, V, MIN_LIVE), x, "far above");
        // rounded down (toward the pots): below the exact product whenever it is not whole
        uint256 s = 123_456_789;
        assertTrue(x * (s + V) % d != 0);
        assertLt(SettleMath.participate(x, s, V, MIN_LIVE) * d, x * (s + V));
        assertGt((SettleMath.participate(x, s, V, MIN_LIVE) + 1) * d, x * (s + V));
        // monotone in the supply
        assertLe(SettleMath.participate(x, s, V, MIN_LIVE), SettleMath.participate(x, s + 1, V, MIN_LIVE));
    }

    /// Both sides below the threshold: the smaller side's ρ applies, to the exact wei, both ways.
    function test_bothSidesBelowPayAtTheSmallerSidesParticipation() public {
        _trimUp(0.6e12);
        vm.warp(block.timestamp + 10);
        _redeemV4(m, dave, DOWN, _shares(m, DOWN, dave) - 0.3e12);
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        assertEq(m.state().downSupply, 0.3e12);
        (uint256 full, uint256 want) = _expected(790);
        assertEq(want, full * (0.3e12 + V) / (MIN_LIVE + V), "DOWN's rho, the smaller");
        assertEq(_idleMove(790), want, "UP wins at rho(min)");
        (full, want) = _expected(800);
        assertEq(_idleMove(800), want, "UP loses at rho(min)");
        assertTrue(_solvent(m));
    }

    /// I2 on V4: an empty side neither pays nor receives, either way, whichever side is empty.
    function test_emptySideNeitherPaysNorReceives() public {
        for (uint256 j; j < 2; ++j) {
            IMarketApi x = _listV4(_newOracle(), FEE, 1000);
            m = x;
            oracle = x.config().source;
            IMarket.Side live = j == 0 ? DOWN : UP;
            _mintV4(x, dave, live, 1 ether);
            _postTarget(oracle, block.timestamp, 1000);
            _exec(x);
            IMarket.State memory s0 = x.state();
            assertEq(j == 0 ? s0.upSupply : s0.downSupply, 0, "one side empty");
            assertEq(_idleMove(900), 0, "the empty side would receive (or pay): nothing");
            assertEq(_idleMove(1100), 0, "and the other way");
            IMarket.State memory s1 = x.state();
            assertEq(s1.upPot, s0.upPot);
            assertEq(s1.downPot, s0.downPot);
        }
    }

    /// A side below the threshold plays: Rebalanced.paid equals ρ(min supply) × lossPayment exactly, both ways.
    function test_subThresholdSidePlaysAtParticipation() public {
        _trimUp(0.4e12);
        assertFalse(m.isLive(UP));
        (uint256 full, uint256 want) = _expected(780);
        assertEq(want, full * (0.4e12 + V) / (MIN_LIVE + V));
        IMarket.State memory s0 = m.state();
        assertEq(_idleMove(780), want, "UP wins at its participation");
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot + want, "UP gains exactly paid");
        assertEq(s1.downPot, s0.downPot - want, "DOWN pays exactly paid");
        (, want) = _expected(800);
        assertEq(_idleMove(800), want, "UP loses at its participation");
        assertTrue(_solvent(m));
    }

    /// T11, stranding: a 1-unit UP side wins a 1% move. UP's pot gains exactly paid, about 0.1% of the move, and the
    /// virtual pair's part of it is at most V / (M + V) of the full move (hysteresis would have sent it all 92.8 ETH).
    function test_strandingBound() public {
        _trimUp(1);
        (uint256 full, uint256 want) = _expected(700);
        uint256 up0 = m.state().upPot;
        uint256 paid = _idleMove(700);
        assertEq(paid, want);
        assertEq(m.state().upPot, up0 + paid, "the pot gains exactly paid");
        uint256 virt = paid * V / (1 + V);
        console2.log("stranding: full move, paid, the virtual pair's part", full, paid, virt);
        assertLe(virt, full * V / (MIN_LIVE + V) + 1, "the virtual pair: at most V / (M + V) of the move");
        assertGt(full, 90 ether, "a whole move of the DOWN pot");
        assertLt(paid, full / 900, "about 0.1% of it");
    }

    // ───────────────────────────── decision 2: the fee share is proportional ─────────────────────────────

    /// One ticket crossing MIN_LIVE_SUPPLY steers a later ticket's fee parts by at most its own share: carol's later
    /// DOWN mint sends its funding share to UP (the smaller pot) at UP's participation, and her later UP mint keeps its
    /// own cut at UP's participation (the rest burns) and prices after the part UP's holders own. eve's crossing redeem
    /// (just across, and halfway down) is posted or withheld; each part of the later ticket moves by at most
    /// mech × Δunits / (M + V), where Δunits are the units the ticket leaves in UP in one world and not the other. The
    /// binary rule moved the whole funding share (2.16% of the gross) for a one-unit crossing.
    function test_feeRoutingIsPerTicket() public {
        _trimUp(1.01e12);
        uint256[2] memory sizes = [uint256(1.01e12 - MIN_LIVE + 1), 0.5e12];
        uint8[2] memory kinds = [LATER_DOWN_MINT, LATER_UP_MINT];
        for (uint256 i; i < 2; ++i) {
            for (uint256 j; j < 2; ++j) {
                ParticipationFixture.Ticket memory k = _tk(eve, false, sizes[i], 800, 800, 0);
                (k.later, k.laterAmt) = (kinds[j], 0.05 ether);
                uint256 snap = vm.snapshotState();
                World memory post = _world(k, true);
                vm.revertToState(snap);
                World memory hold = _world(k, false);
                vm.revertToState(snap);
                // a later DOWN mint's funding share goes to UP, the smaller pot, at UP's participation
                if (j == 0) assertGt(post.fees.toOtherPot, 0, "a funding share into UP");
                // halfway down, the later UP mint's own cut UP does not keep burns: it reaches accrued burn
                if (i == 1 && j == 1) assertGt(post.fees.mechToBurn, 0, "a V4 mint's mechToBurn");
                assertEq(post.burnDelta, post.burnLogged, "posted: accruedBurn moves by what the logs send to burn");
                assertEq(hold.burnDelta, hold.burnLogged, "withheld: accruedBurn moves by what the logs send to burn");
                // UP's units before the later ticket, in each world: the crossing ticket's difference
                bool upMint = kinds[j] == LATER_UP_MINT;
                uint256 uh = hold.upSupply - (upMint ? hold.laterShares : 0);
                uint256 up = post.upSupply - (upMint ? post.laterShares : 0);
                uint256 drift = upMint ? _gap(post.laterShares, hold.laterShares) : 0;
                _assertPartsWithin(post.fees, hold.fees, uh - up + drift);
            }
        }
    }

    /// The parts SettleMath.mint and redeem route, fuzzed on pure books: a ticket of t units in side x (its value at NAV
    /// in or out with them) moves the share of a later mint's or redeem's pots' cut that each part takes by at most
    /// (t + the later mint's own share drift) / (M + V), plus V / (M + V) when it empties the side (the empty step), on
    /// either side, plus (V4-22, I51) 0.675 times the ticket's share of the pots the funding ramp reads: the share of the
    /// cut sent to the other pot follows the pot split, which the ticket's ETH moves. No book is skipped: before V4-22,
    /// books where the ticket's ETH flipped the smaller-pot comparison were, since the switch moved the whole
    /// funding share there.
    function testFuzz_feePartsMoveByTheTicketsOwnShare(
        uint256 pot,
        uint256 otherPot,
        uint256 s,
        uint256 so,
        uint256 t,
        uint256 amt,
        uint8 mode
    ) public pure {
        SettleMath.Book memory b1;
        b1.ownPot = bound(pot, DUST, 1_000 ether);
        b1.otherPot = bound(otherPot, DUST, 1_000 ether);
        b1.ownSupply = bound(s, 1, 3 * MIN_LIVE);
        b1.otherSupply = bound(so, 1, 3 * MIN_LIVE);
        bool onOther = mode & 1 == 1;
        uint256 sx = onOther ? b1.otherSupply : b1.ownSupply;
        t = bound(t, 1, sx);
        SettleMath.Book memory b2 = SettleMath.Book(b1.ownPot, b1.otherPot, b1.ownSupply, b1.otherSupply);
        if (onOther) {
            b2.otherPot -= _out(t, b1.otherPot, b1.otherSupply);
            b2.otherSupply -= t;
        } else {
            b2.ownPot -= _out(t, b1.ownPot, b1.ownSupply);
            b2.ownSupply -= t;
        }
        bool isMint = mode & 2 == 0;
        if (isMint) amt = bound(amt, 1e15, 10 ether);
        else if (b2.ownSupply == 0) return;
        else amt = bound(amt, 1, b2.ownSupply);
        // the empty step: the ticket empties its side, or its absence makes the later redeem the one that does
        bool empties = t == sx || (!isMint && !onOther && amt == b2.ownSupply);
        _assertShares(isMint, !onOther, amt, b1, b2, empties ? t + V : t);
    }

    /// Each part's share of the pots' cut on b1 and b2 differs by at most `units` (plus the later mint's own share
    /// drift on the ticket's side) over M + V, plus I51's ramp term on the pots, cross-multiplied, plus rounding.
    function _assertShares(
        bool isMint,
        bool sameSide,
        uint256 amt,
        SettleMath.Book memory b1,
        SettleMath.Book memory b2,
        uint256 units
    ) internal pure {
        (uint256[4] memory p1, uint256 sh1, uint256 o1) = _parts(isMint, amt, b1);
        (uint256[4] memory p2, uint256 sh2, uint256 o2) = _parts(isMint, amt, b2);
        if (isMint && sameSide) units += sh1 > sh2 ? sh1 - sh2 : sh2 - sh1;
        // I51: the ramp's term, 0.675 × (|ΔO| / O + |ΔX| / X) on the pots it reads, in 1e18
        uint256 pots = _potShare(o1, o2) + _potShare(b1.otherPot, b2.otherPot);
        // p[3] is the pots' cut: compare each part's share of it
        uint256 bnd =
            p1[3] * p2[3] * units / (MIN_LIVE + V) + p1[3] * p2[3] * 675_000 / 1e6 * pots / 1e18 + 2 * (p1[3] + p2[3]);
        for (uint256 i; i < 3; ++i) {
            uint256 x1 = p1[i] * p2[3];
            uint256 x2 = p2[i] * p1[3];
            assertLe(x1 > x2 ? x1 - x2 : x2 - x1, bnd, "a part's share moves by the ticket's own share");
        }
    }

    /// (toOwn, toOther, mechToBurn, the pots' cut) of a later mint of `amt` wei or redeem of `amt` shares on book b, at
    /// continuous participation, a mint's shares, and the own pot the funding ramp reads.
    function _parts(bool isMint, uint256 amt, SettleMath.Book memory b)
        internal
        pure
        returns (uint256[4] memory p, uint256 shares, uint256 own)
    {
        SettleMath.Consts memory k = SettleMath.Consts(V, A, DUST, MIN_LIVE);
        if (isMint) {
            SettleMath.Mint memory x = SettleMath.mint(amt, b, false, k, true);
            p = [x.split.toOwn, x.split.toOther, x.mechToBurn, x.split.toOwn + x.split.toOther + x.mechToBurn];
            shares = x.shares;
            // after the mint, with all of its cut in it
            own = b.ownPot + x.split.net + p[3];
        } else {
            SettleMath.Redeem memory r = SettleMath.redeem(amt, b, false, k, true);
            p = [r.split.toOwn, r.split.toOther, r.mechToBurn, r.split.toOwn + r.split.toOther + r.mechToBurn];
            own = b.ownPot + p[3] - r.gross;
        }
    }

    /// |a − b| / min(a, b) in 1e18, rounded up (a pot at 0 counts as fully moved).
    function _potShare(uint256 a, uint256 b) internal pure returns (uint256) {
        uint256 lo = a < b ? a : b;
        if (lo == 0) return a == b ? 0 : 1e36;
        uint256 d = a > b ? a - b : b - a;
        return (d * 1e18 + lo - 1) / lo;
    }

    function _out(uint256 t, uint256 pot, uint256 supply) internal pure returns (uint256 e) {
        e = t * (pot + A) / (supply + V);
        if (e > pot - DUST) e = pot - DUST;
    }

    // ───────────────────────────── §5.4: Pool and Feed keep the binary rule ─────────────────────────────

    /// D-36 pinned on a Pool market: with UP at 1e11 units (dead) and a pumped NAV, a move pays nothing either way, a
    /// DOWN mint sends no funding share to the smaller UP pot, and a mint that leaves UP short of MIN_LIVE_SUPPLY refunds
    /// BelowLive. On a V4 market the same book plays (test_subThresholdSidePlaysAtParticipation).
    function test_poolKeepsTheBinaryRule() public {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi p = _listPool(pool, true);
        _mint(p, alice, UP, 0.01 ether);
        _mint(p, bob, DOWN, 10 ether);
        _pair(pool, 0);
        _exec(p);
        _pair(pool, 500); // UP wins about 99% of DOWN's pot: UP's NAV near 2,000 wei a unit
        vm.prank(keeper);
        p.poke();
        _redeem(p, alice, UP, _shares(p, UP, alice) - 1e11);
        _pair(pool, 500);
        vm.recordLogs();
        _exec(p);
        assertTrue(_sawSideLive(address(p), false), "SideLive(false): dead");
        assertFalse(p.isLive(UP));
        assertEq(p.state().upSupply, 1e11);
        (uint256 up0, uint256 down0) = p.pots();
        _pair(pool, 1000); // UP would win: a dead side receives nothing
        vm.prank(keeper);
        p.poke();
        _pair(pool, 0); // UP would lose: and pays nothing
        vm.prank(keeper);
        p.poke();
        (uint256 up1, uint256 down1) = p.pots();
        assertEq(up1, up0, "a dead side neither pays nor receives");
        assertEq(down1, down0);
        assertEq(p.state().lastTickWad, 0, "the base still moved");
        // a DOWN mint: no funding share to the dead (and smaller) UP pot
        uint256 id = _mint(p, carol, DOWN, 1 ether);
        _pair(pool, 0);
        vm.recordLogs();
        _exec(p);
        assertEq(_feesIn(address(p), id).toOtherPot, 0, "no funding share to a dead side");
        // a mint that leaves UP short of the threshold refunds BelowLive
        uint256 r = _mint(p, carol, UP, MIN_MINT);
        _pair(pool, 0);
        vm.expectEmit(address(p));
        emit IMarket.Refunded(r, carol, MIN_MINT, IMarket.RefundReason.BelowLive);
        _exec(p);
        assertEq(p.state().upSupply, 1e11);
    }

    /// D-36 on a Feed market, the same book: a dead side neither pays nor receives.
    function test_feedKeepsTheBinaryRule() public {
        (MockChainlinkProxy proxy, MockAggregator agg) = _newFeed(2_000e8);
        IMarketApi f = _listFeed(proxy, IMarket.FeedClass.Crypto);
        _mint(f, alice, UP, 1 ether);
        _mint(f, bob, DOWN, 1 ether);
        _feedRound(agg, 2, 2_001e8); // a new price: a held round matures nothing
        _exec(f);
        _redeem(f, alice, UP, _shares(f, UP, alice) - (MIN_LIVE - 1));
        _feedRound(agg, 3, 2_002e8);
        _exec(f);
        assertFalse(f.isLive(UP));
        (uint256 up0, uint256 down0) = f.pots();
        int256 base0 = f.state().lastTickWad;
        _feedRound(agg, 4, 2_100e8); // UP wins 5%
        vm.prank(keeper);
        f.poke();
        _feedRound(agg, 5, 1_900e8); // UP loses
        vm.prank(keeper);
        f.poke();
        (uint256 up1, uint256 down1) = f.pots();
        assertEq(up1, up0, "a dead side neither pays nor receives");
        assertEq(down1, down0);
        assertLt(f.state().lastTickWad, base0, "the base moved to the last round (1,900 below 2,002)");
    }

    function _feedRound(MockAggregator agg, uint256 id, int256 answer) internal {
        _warp(FEED_LAG + 10);
        agg.setRound(id, answer, block.timestamp, block.timestamp);
    }

    function _sawSideLive(address mk, bool live) internal view returns (bool) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == mk && logs[i].topics[0] == IMarket.SideLive.selector) {
                (bool l,) = abi.decode(logs[i].data, (bool, uint256));
                if (l == live) return true;
            }
        }
        return false;
    }

    function _feesIn(address mk, uint256 id) internal view returns (IMarket.FeeSplit memory f) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory l = logs[i];
            if (l.emitter == mk && l.topics[0] == IMarket.FeesAccrued.selector && uint256(l.topics[1]) == id) {
                f = abi.decode(l.data, (IMarket.FeeSplit));
            }
        }
    }
}
