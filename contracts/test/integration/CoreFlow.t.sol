// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ProbeTokenMock, RequestableAggregatorMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice The real P1 stack end to end (P1.5): deployed by DeployCore as script/Deploy.s.sol deploys it, configured
///         through the 72 h timelock, listing through the factory, trading on the Market, fees into the BurnVault.
contract CoreFlowTest is CoreFixture {
    function setUp() public {
        _deployStack();
    }

    /// The deployment's assertions hold and the setup left version 1 live with §12's tunables, the SignerSet as the
    /// Registry's guardian and feed owner.
    function test_deployedStackIsWired() public view {
        assertEq(core.registry.versionCount(), 1);
        assertTrue(core.registry.isLiveFactory(address(core.factory)));
        assertEq(core.registry.guardian(), address(core.signerSet));
        assertEq(core.registry.feedOwner(), address(core.signerSet));
        assertEq(core.signerSet.guardian(), GUARDIAN);
        assertEq(core.signerSet.sentinel(), SENTINEL);
        assertEq(core.signerSet.registry(), address(core.registry));
        assertEq(core.registry.minMint(), LaunchConfig.MIN_MINT);
        assertEq(core.timelock.getMinDelay(), 72 hours);
        assertEq(core.burnVault.maxSpendCeiling(), LaunchConfig.MAX_SPEND_CEILING);
        assertEq(core.burnVault.floorDiscountBps(), 1500);
        assertEq(core.factory.seedWei(), 2e9);
        assertLe(address(core.marketImpl).code.length, MAX_RUNTIME);
        for (uint256 i; i < 5; ++i) {
            assertLe(_initSizes[i], MAX_INITCODE);
        }
    }

    /// A Pool market's whole life on the real stack: listing, both sides, a move, a redeem, fees to the BurnVault.
    function test_poolLifecycle() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        assertEq(m.leverage(), 100);
        _openPool(m, pool, 1 ether);
        assertTrue(m.isLive(UP) && m.isLive(DOWN));
        (uint256 up0, uint256 down0) = m.pots();
        // a 10-tick move pays UP or DOWN depending on the coin's side of the pair
        _mint(m, carol, UP, 0.05 ether);
        _pair(pool, 10);
        _exec(m);
        (uint256 up1, uint256 down1) = m.pots();
        assertTrue(up1 != up0 && down1 != down0, "the move paid");
        assertTrue(_solvent(m));
        // alice exits
        uint256 shares = _shares(m, UP, alice);
        _redeem(m, alice, UP, shares / 2);
        _pair(pool, 10);
        uint256 before = alice.balance;
        _exec(m);
        assertGt(alice.balance, before, "redeem pushed");
        // the burn share reaches only the immutable BurnVault
        uint256 accrued = m.state().accruedBurn;
        assertGt(accrued, 0);
        m.collectFees();
        (uint256 deposited,,) = core.burnVault.totals();
        assertEq(deposited, accrued);
        assertEq(address(core.burnVault).balance, accrued);
        assertTrue(_solvent(m));
    }

    /// A Feed market on the real stack: allowlisted through the timelock, listed, filled at a round observed more
    /// than FEED_LAG after the commit, and paid by the next round.
    function test_feedLifecycle() public {
        (, RequestableAggregatorMock agg, bytes32 id) = _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        IMarketApi m = _listFeed(id);
        assertEq(core.registry.listingNonce(id), 1);
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        // a round within FEED_LAG of the commits matures nothing
        _round(agg, 3001e8, 30);
        _exec(m);
        assertFalse(m.isLive(UP), "a round inside FEED_LAG matures nothing");
        _round(agg, 3002e8, 60);
        _exec(m);
        assertTrue(m.isLive(UP) && m.isLive(DOWN));
        (uint256 up0,) = m.pots();
        _round(agg, 3030e8, 120);
        m.poke();
        (uint256 up1,) = m.pots();
        assertGt(up1, up0, "a 1% rise pays UP");
        assertTrue(_solvent(m));
    }

    /// The guardian pauses new mints and tips only (through the SignerSet, the Registry's guardian); redeems,
    /// executions and claims go on, and unpausing takes the timelock (OD-22, V2-26).
    function test_guardianPauseClosesMintsOnly() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        _mint(m, carol, UP, 0.05 ether);
        vm.prank(GUARDIAN);
        core.signerSet.pause(IRegistry.Scope.Market, bytes32(uint256(uint160(address(m)))));
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.commitMint{value: 0.05 ether}(UP, alice, address(0), address(0));
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.donate{value: 0.05 ether}(UP);
        // the queued mint still fills, and a redeem still commits and settles
        _redeem(m, bob, DOWN, _shares(m, DOWN, bob) / 4);
        _pair(pool, 5);
        _exec(m);
        assertGt(_shares(m, UP, carol), 0, "the queued mint filled under the pause");
        assertEq(m.state().tail, m.state().head);
        vm.prank(GUARDIAN);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, GUARDIAN));
        core.registry.unpause(IRegistry.Scope.Market, bytes32(uint256(uint160(address(m)))));
        _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Market, bytes32(uint256(uint160(address(m)))))));
        _mint(m, alice, UP, 0.05 ether);
    }

    /// A version's whole retirement: sunsetVersion through the timelock, retire() on each market, the freeze reading,
    /// exits at the frozen NAV with the fee, a relisting on the next version, and the old pots redeemable after.
    function test_sunsetRetireFreezeAndRelist() public {
        (IMarketApi m, V3PoolMock pool, ProbeTokenMock coin) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        _govern1(abi.encodeCall(IRegistry.sunsetVersion, (uint16(1))));
        assertTrue(core.registry.isRetired(address(m)));
        m.retire();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
        _pair(pool, 7);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        (uint256 upF, uint256 downF) = m.pots();
        // a frozen exit is NAV less 4% whatever the order (V2F-03), and the other pot never moves
        uint256 sh = _shares(m, UP, alice);
        _redeem(m, alice, UP, sh);
        _exec(m);
        (uint256 upA, uint256 downA) = m.pots();
        assertEq(downA, downF, "a frozen exit moves no other pot");
        assertLt(upA, upF);
        _relistOnVersion2(address(coin));
        // the Frozen market's last holders still exit, at the frozen NAV less the fee
        uint256 bobShares = _shares(m, DOWN, bob);
        uint256 before = bob.balance;
        _redeem(m, bob, DOWN, bobShares);
        _exec(m);
        assertGt(bob.balance, before);
        assertTrue(_solvent(m));
        (uint256 upB, uint256 downB) = m.pots();
        assertEq(upB, upA, "the other pot never moves in a frozen drain");
        assertEq(downB, 1e9, "an emptied side holds exactly DUST");
    }

    /// A new version lists the coin again beside the Frozen market; the sunset version lists nothing.
    function _relistOnVersion2(address coin) internal {
        address f2 = _newVersion(2);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.VersionNotLive.selector);
        core.factory.createPoolMarket{value: 2e9}(coin, 10_000, a, b);
        vm.prank(LISTER);
        (address m2,,) = IMarketFactory(f2).createPoolMarket{value: 2e9}(coin, 10_000, a, b);
        assertEq(core.registry.listingNonce(ListingLib.coinKey(coin)), 2);
        assertEq(core.registry.record(m2).version, 2);
    }
}
