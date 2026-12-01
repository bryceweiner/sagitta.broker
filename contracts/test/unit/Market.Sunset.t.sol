// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 §5.10 and D-67: retire() latches, the first reading after the latch freezes the market, pre-latch
/// tickets execute across Sunset and the freeze, and a Frozen market reads nothing and settles every exit at one NAV
/// (V2F-03), with redeems of any size (I16, I19).
contract MarketSunsetTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;
    address internal dave = makeAddr("dave");

    function setUp() public {
        _deployCore();
        vm.deal(dave, 100 ether);
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
    }

    function _retire() internal {
        registry.setRetired(address(m), true);
        m.retire();
    }

    function test_retireNeedsTheRegistryAndActive() public {
        vm.expectRevert(IMarket.NotRetired.selector);
        m.retire();
        _retire();
        vm.expectRevert(abi.encodeWithSelector(IMarket.WrongStatus.selector, IMarket.Status.Sunset));
        m.retire();
        vm.expectRevert(abi.encodeWithSelector(IMarket.WrongStatus.selector, IMarket.Status.Sunset));
        _mint(m, carol, UP, 0.01 ether);
    }

    /// The freeze reading is the first one whose time is after retireTime; it pays its move, then nothing reads.
    function test_retireFreezesAtFirstReadingAfterRetire() public {
        _retire();
        uint40 rt = m.state().retireTime;
        (uint256 up0, uint256 down0) = m.pots();
        _pair(pool, 300);
        vm.prank(keeper);
        m.poke();
        IMarket.State memory s = m.state();
        assertEq(uint8(s.status), uint8(IMarket.Status.Frozen));
        assertGt(s.lastTime, rt);
        assertGt(s.upPot, up0);
        assertLt(s.downPot, down0);
        // later pairs never apply
        _pair(pool, -3000);
        vm.prank(keeper);
        m.poke();
        assertEq(m.state().lastTickWad, 300e18);
    }

    /// A mint committed before the latch fills at its own pair in Sunset; another one, whose pair is the freeze
    /// reading, fills at it in Frozen. No sunset or retire() timing refunds either (V2-26).
    function test_preLatchMintsExecuteAcrossSunsetAndFreeze() public {
        uint256 early = _mint(m, carol, UP, 0.05 ether);
        _pair(pool, 40); // carol's pair, before the latch
        uint256 late = _mint(m, dave, DOWN, 0.05 ether);
        _retire(); // dave's pair will be the freeze reading
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
        assertGt(_shares(m, UP, carol), 0);
        _pair(pool, 80);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertGt(_shares(m, DOWN, dave), 0);
        assertTrue(!m.matured(early) && !m.matured(late));
        (uint64 head, uint64 tail) = m.queue();
        assertEq(head, tail);
    }

    /// V2F-03: in a Frozen market every redeem gets its NAV less the 4% fee whatever the order of exits, the pots'
    /// cut goes to burn, the other side's pot never moves, the bounty is paid, and minRedeem is waived. The one
    /// order effect left is the DUST floor: a side's last holder is capped at pot - DUST, at most DUST + A (2 gwei,
    /// I31) below NAV.
    function test_frozenDrainRedeemsAtFrozenNavWithFeeAndBounty() public {
        _mint(m, carol, UP, 0.3 ether);
        _mint(m, dave, DOWN, 0.2 ether);
        _pair(pool, 0);
        _exec(m);
        // crush DOWN, then freeze
        _retire();
        _pair(pool, 900);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        address[4] memory who = [alice, carol, bob, dave];
        IMarket.Side[4] memory side = [UP, UP, DOWN, DOWN];
        uint256[4] memory forward = _drain(who, side, [uint256(0), 1, 2, 3]);
        uint256[4] memory backward = _drain(who, side, [uint256(3), 2, 1, 0]);
        uint256[4] memory mixed = _drain(who, side, [uint256(2), 0, 3, 1]);
        for (uint256 i; i < 4; ++i) {
            assertApproxEqAbs(forward[i], backward[i], DUST + A, "order-independent");
            assertApproxEqAbs(forward[i], mixed[i], DUST + A, "order-independent");
        }
    }

    /// Exits in `order`, each executed alone; returns each holder's payout. Asserts the other pot stays put.
    function _drain(address[4] memory who, IMarket.Side[4] memory side, uint256[4] memory order)
        internal
        returns (uint256[4] memory paid)
    {
        uint256 snap = vm.snapshotState();
        for (uint256 j; j < 4; ++j) {
            uint256 i = order[j];
            uint256 sh = _shares(m, side[i], who[i]);
            (uint256 up0, uint256 down0) = m.pots();
            uint256 navE36 = m.nav(side[i]);
            uint256 k0 = m.owed(keeper);
            uint256 b0 = who[i].balance;
            _redeem(m, who[i], side[i], sh);
            _exec(m);
            paid[i] = who[i].balance - b0;
            (uint256 up1, uint256 down1) = m.pots();
            if (side[i] == UP) assertEq(down1, down0, "DOWN unmoved by UP exits");
            else assertEq(up1, up0, "UP unmoved by DOWN exits");
            uint256 gross = sh * navE36 / 1e36;
            assertApproxEqAbs(paid[i], gross - (gross * 4 + 99) / 100, DUST + A + gross / 1e12 + 2, "NAV less 4%");
            assertGt(m.owed(keeper), k0, "bounty paid");
        }
        vm.revertToState(snap);
    }

    /// A Frozen market reads neither its source nor the Registry, takes redeems of any size, and settles them.
    function test_frozenNeverReadsSourceOrRegistry() public {
        _retire();
        _pair(pool, 10);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        vm.expectCall(address(pool), bytes(""), 0);
        vm.expectCall(address(registry), bytes(""), 0);
        _redeem(m, alice, UP, 1); // below minRedeem: waived once Frozen
        _redeem(m, bob, DOWN, _shares(m, DOWN, bob));
        vm.prank(keeper);
        m.poke();
        m.needsWork();
        (uint64 head, uint64 tail) = m.queue();
        assertEq(head, tail);
    }

    /// minRedeem binds in Active and Sunset, and is waived only once Frozen.
    function test_minRedeemWaivedOnlyInFrozen() public {
        vm.prank(alice);
        vm.expectRevert();
        m.commitRedeem(UP, 1, alice, address(0));
        _retire();
        vm.prank(alice);
        vm.expectRevert();
        m.commitRedeem(UP, 1, alice, address(0));
        _pair(pool, 0);
        _exec(m);
        _redeem(m, alice, UP, 1);
    }

    /// I19: a sunset changes no queued ticket. The same mints fill at the same NAVs with or without it.
    function test_sunsetLeavesQueuedMintsUnchanged() public {
        _mint(m, carol, UP, 0.07 ether);
        _mint(m, dave, DOWN, 0.03 ether);
        _pair(pool, -60);
        uint256 snap = vm.snapshotState();
        _exec(m);
        uint256 c = _shares(m, UP, carol);
        uint256 d = _shares(m, DOWN, dave);
        vm.revertToState(snap);
        _retire();
        registry.setClosed(address(m), true);
        _exec(m);
        assertEq(_shares(m, UP, carol), c);
        assertEq(_shares(m, DOWN, dave), d);
    }
}
