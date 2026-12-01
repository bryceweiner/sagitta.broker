// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibClone} from "solady/utils/LibClone.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {MockRegistry} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "../utils/MarketImpl.sol";
import {MarketExec} from "../../src/core/MarketExec.sol";

/// The implementation's bounds (D-39), the clone guard, seed() (V2-12), the clone args and their views, leverage as a
/// clone arg (O-5), and I17: no admin path reaches pot, escrow, owed or accrued ETH.
contract MarketParamsTest is MarketFixture {
    function setUp() public {
        _deployCore();
    }

    function test_constructorBounds() public {
        address r = address(registry);
        address b = address(burnVault);
        address w = address(weth);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, address(0), DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(address(0), b, w, DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, address(0), w, DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, 0, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, 0, A, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, 1, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, A, V - 1, MIN_MINT_FLOOR);
        // a full fill of the floor must revive an empty side, and DUST + A stay within 1% of its fee
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, A, 1e14, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, 1e11, V, 1e11, MIN_LIVE, MIN_MINT_FLOOR);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, A, MIN_LIVE, 1 << 96);
        IMarketApi ok = deployMarket(r, b, w, DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        IMarket.Params memory p = ok.params();
        assertEq(p.registry, r);
        assertEq(p.burnVault, b);
        assertEq(p.weth, w);
        assertEq(p.dust, DUST);
        assertEq(p.minMintFloor, MIN_MINT_FLOOR);
    }

    /// The implementation refuses every mutating call.
    function test_implementationRefusesMutatingCalls() public {
        vm.expectRevert(IMarket.NotClone.selector);
        impl.seed{value: 2 * DUST}();
        vm.expectRevert(IMarket.NotClone.selector);
        impl.commitMint{value: 1 ether}(UP, alice, address(0), address(0));
        vm.expectRevert(IMarket.NotClone.selector);
        impl.poke();
        vm.expectRevert(IMarket.NotClone.selector);
        impl.claim(alice);
        vm.expectRevert(IMarket.NotClone.selector);
        impl.collectFees();
    }

    function test_seedGuards() public {
        V3PoolMock pool = _newPool(0, 64);
        IMarket.Config memory c = _config(IMarket.MarketKind.Pool, address(pool), true, IMarket.FeedClass.Crypto);
        IMarketApi m = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.NotFactory.selector, alice));
        m.seed{value: 2 * DUST}();
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadSeed.selector, DUST, 2 * DUST));
        m.seed{value: DUST}();
        m.seed{value: 2 * DUST}();
        vm.expectRevert(IMarket.AlreadySeeded.selector);
        m.seed{value: 2 * DUST}();
        // no pair yet: a cardinality-1 pool
        V3PoolMock fresh = new V3PoolMock(0);
        c = _config(IMarket.MarketKind.Pool, address(fresh), true, IMarket.FeedClass.Crypto);
        m = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.expectRevert(IMarket.NoReading.selector);
        m.seed{value: 2 * DUST}();
        // a feed whose latest round is older than MAX_WAIT
        (MockChainlinkProxy proxy,) = _newFeed(2_000e8);
        _warp(MAX_WAIT);
        c = _config(IMarket.MarketKind.Feed, address(proxy), true, IMarket.FeedClass.Crypto);
        m = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.expectRevert(IMarket.NoReading.selector);
        m.seed{value: 2 * DUST}();
    }

    /// seed() refuses malformed args: leverage outside [1, 100], an enum out of range, a Pool with a feed class, a
    /// Feed falling UP.
    function test_seedRefusesMalformedArgs() public {
        V3PoolMock pool = _newPool(0, 64);
        IMarket.Config memory c = _config(IMarket.MarketKind.Pool, address(pool), true, IMarket.FeedClass.Crypto);
        uint16[2] memory badLev = [uint16(0), uint16(101)];
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, badLev[i])));
            vm.expectRevert(IMarket.BadParams.selector);
            m.seed{value: 2 * DUST}();
        }
        bytes memory args = MarketArgs.encode(c, 100);
        args[MarketArgs.KIND] = bytes1(uint8(3)); // V4 = 2 is a kind since C3
        IMarketApi bad = IMarketApi(LibClone.clone(address(impl), args));
        vm.expectRevert(IMarket.BadParams.selector);
        bad.seed{value: 2 * DUST}();
        // C3: a proof fee on a Pool (or Feed) market
        c.proofFee = 1e14;
        bad = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.expectRevert(IMarket.BadParams.selector);
        bad.seed{value: 2 * DUST}();
        c.proofFee = 0;
        c.feedClass = IMarket.FeedClass.Equity24x5;
        bad = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.expectRevert(IMarket.BadParams.selector);
        bad.seed{value: 2 * DUST}();
        // the memecoins plan: Pool and V4 markets carry class 0 only, so the Pool class on a Pool market is refused
        c.feedClass = IMarket.FeedClass.Pool;
        bad = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.expectRevert(IMarket.BadParams.selector);
        bad.seed{value: 2 * DUST}();
        (MockChainlinkProxy proxy,) = _newFeed(2_000e8);
        c = _config(IMarket.MarketKind.Feed, address(proxy), false, IMarket.FeedClass.Crypto);
        bad = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
        vm.expectRevert(IMarket.BadParams.selector);
        bad.seed{value: 2 * DUST}();
        // a Feed's class is Crypto, Equity24x5 or Pool: the Pool class seeds, byte 3 is out of range
        (MockChainlinkProxy pf,) = _newFeed(2_000e8);
        c = _config(IMarket.MarketKind.Feed, address(pf), true, IMarket.FeedClass.Pool);
        assertEq(uint8(_list(c, 100).config().feedClass), uint8(IMarket.FeedClass.Pool));
        args = MarketArgs.encode(c, 100);
        args[MarketArgs.FEED_CLASS] = bytes1(uint8(3));
        bad = IMarketApi(LibClone.clone(address(impl), args));
        vm.expectRevert(IMarket.BadParams.selector);
        bad.seed{value: 2 * DUST}();
    }

    /// config() reads back exactly what the factory encoded; leverage is the 135th-byte arg.
    function test_configRoundTrips() public {
        (MockChainlinkProxy proxy,) = _newFeed(2_000e8);
        IMarket.Config memory c = _config(IMarket.MarketKind.Feed, address(proxy), true, IMarket.FeedClass.Equity24x5);
        IMarketApi m = _list(c, 37);
        IMarket.Config memory r = m.config();
        assertEq(keccak256(abi.encode(r)), keccak256(abi.encode(c)));
        assertEq(m.leverage(), 37);
        assertEq(MarketArgs.encode(c, 37).length, MarketArgs.LENGTH);
    }

    /// Leverage is a clone arg: the same move pays 1 - 1.0001^(-L·|Δ|) of the losing pot at each market's L.
    function test_leverageIsACloneArg() public {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi full = _listPool(pool, true);
        IMarketApi half = _list(_config(IMarket.MarketKind.Pool, address(pool), true, IMarket.FeedClass.Crypto), 50);
        _mint(full, alice, UP, 1 ether);
        _mint(full, bob, DOWN, 1 ether);
        _mint(half, alice, UP, 1 ether);
        _mint(half, bob, DOWN, 1 ether);
        _pair(pool, 0);
        _exec(full);
        _exec(half);
        (, uint256 fullDown0) = full.pots();
        (, uint256 halfDown0) = half.pots();
        _pair(pool, 100);
        vm.startPrank(keeper);
        full.poke();
        half.poke();
        vm.stopPrank();
        (, uint256 fullDown1) = full.pots();
        (, uint256 halfDown1) = half.pots();
        assertEq(fullDown0 - fullDown1, KeepMath.lossPayment(fullDown0, KeepMath.keepWad(100, 100e18), DUST));
        assertEq(halfDown0 - halfDown1, KeepMath.lossPayment(halfDown0, KeepMath.keepWad(50, 100e18), DUST));
        assertGt(fullDown0 - fullDown1, halfDown0 - halfDown1);
        assertEq(full.leverage(), 100);
        assertEq(half.leverage(), 50);
    }

    /// I17: nothing the Registry, the timelock or the guardian can do moves pot, escrow, owed or accrued ETH. Every
    /// governance lever (a pause, a sunset, retire(), the Registry failing) is applied while tickets and credits
    /// exist; the money totals move only through executions, and accrued burn only to the BurnVault.
    function test_adminCannotMoveFunds() public {
        V3PoolMock pool = _newPool(0, 1024);
        IMarketApi m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        _mint(m, carol, UP, 0.2 ether);
        _redeem(m, alice, UP, _shares(m, UP, alice) / 2);
        IMarket.State memory s0 = m.state();
        uint256 bal0 = address(m).balance;
        registry.setClosed(address(m), true);
        registry.setMinMint(type(uint96).max);
        registry.setRetired(address(m), true);
        m.retire(); // anyone, once the Registry reports a sunset: only latches
        registry.setGateFault(MockRegistry.GateFault.Revert);
        registry.setRetiredReverts(true);
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.downPot, s0.downPot);
        assertEq(s1.escrow, s0.escrow);
        assertEq(s1.totalOwed, s0.totalOwed);
        assertEq(s1.accruedBurn, s0.accruedBurn);
        assertEq(address(m).balance, bal0);
        // queued tickets still execute, and the only ETH that leaves goes to their recipients, claimers and the vault
        _pair(pool, 0);
        _exec(m);
        assertGt(_shares(m, UP, carol), 0);
        uint256 burned = m.collectFees();
        assertEq(burnVault.received(), burned);
        assertTrue(_solvent(m));
    }
}
