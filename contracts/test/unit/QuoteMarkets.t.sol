// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {ProbeTokenMock} from "../mocks/ListingMocks.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ListingFixture} from "../utils/ListingFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// C3 quote markets (owner, 2026-11-08: "price in the quote"): a Pool market may list a memecoin on its canonical
/// coin/QUOTE V3 pool for a quote on the Registry's timelocked allowlist. It measures the coin against that quote from
/// that pool alone (upOnRise = coin < quote); pots, fees and payouts stay in ETH. One binding and one pin per (coin,
/// quote) route; a coin may carry WETH and quote markets side by side; a wrapper of any listed coin never lists
/// (review #5); a delisted quote closes every market priced in it (review #8).
contract QuoteMarketsTest is ListingFixture {
    ProbeTokenMock internal usdg;

    function setUp() public override {
        super.setUp();
        usdg = _coin("USDG");
        vm.prank(TIMELOCK);
        registry.setQuote(address(usdg), true);
    }

    /// A pool on (coin, quote) with one stored pair.
    function _qpool(address coin, address quote, uint24 fee, int24 tick) internal returns (V3PoolMock p) {
        p = V3PoolMock(v3.createPool(coin, quote, fee, tick));
        p.increaseObservationCardinalityNext(2);
        vm.warp(block.timestamp + 1);
        p.touch();
        vm.warp(block.timestamp + 1);
    }

    function _listQuote(address coin, address quote, uint24 fee) internal returns (address market) {
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        (market,,) = factory.createQuoteMarket{value: SEED}(coin, quote, fee, a, b);
    }

    function test_setQuoteRules() public {
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, address(this)));
        registry.setQuote(address(usdg), false);
        vm.startPrank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, address(weth)));
        registry.setQuote(address(weth), true);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, address(0)));
        registry.setQuote(address(0), true);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, address(0xC0DE1E55)));
        registry.setQuote(address(0xC0DE1E55), true);
        vm.stopPrank();
        // a market and its side tokens are never quotes
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m, address up,) = _listPool(address(c), 10_000);
        vm.startPrank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, m));
        registry.setQuote(m, true);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, up));
        registry.setQuote(up, true);
        vm.expectEmit(address(registry));
        emit IRegistry.QuoteSet(address(usdg), false);
        registry.setQuote(address(usdg), false);
        vm.stopPrank();
        assertFalse(registry.quoteListable(address(usdg)));
    }

    /// A USDG market: priced in USDG from the coin/USDG pool; the record, the clone args and the route carry it; the
    /// coin's ETH route is untouched. A WETH market on the same coin lists beside it.
    function test_quoteMarketAndItsWethSibling() public {
        ProbeTokenMock c = _coin("CASHCAT");
        V3PoolMock qp = _qpool(address(c), address(usdg), 10_000, -500);
        address qm = _listQuote(address(c), address(usdg), 10_000);
        IMarket.Config memory cfg = IMarketApi(qm).config();
        assertEq(cfg.source, address(qp));
        assertEq(cfg.quote, address(usdg));
        assertEq(cfg.upOnRise, address(c) < address(usdg));
        assertEq(IMarketApi(qm).state().lastTickWad, -500e18);
        assertEq(registry.record(qm).listing.quote, address(usdg));
        assertEq(registry.coinPoolFor(address(c), address(usdg)), address(qp));
        assertEq(registry.coinPool(address(c)), address(0), "the ETH route is separate");
        assertTrue(registry.listed(address(c)));
        V3PoolMock wp = _pool(address(c), 10_000, 0);
        (address wm,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(wm).config().source, address(wp));
        assertEq(IMarketApi(wm).config().quote, address(weth));
        assertEq(registry.record(wm).listing.quote, address(weth));
        assertTrue(qm != wm);
    }

    function test_refusals() public {
        ProbeTokenMock c = _coin("X");
        _qpool(address(c), address(usdg), 10_000, 0);
        ProbeTokenMock other = _coin("OTHER");
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.startPrank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(other)));
        factory.createQuoteMarket{value: SEED}(address(c), address(other), 10_000, a, b);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(weth)));
        factory.createQuoteMarket{value: SEED}(address(c), address(weth), 10_000, a, b);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(usdg)));
        factory.createQuoteMarket{value: SEED}(address(usdg), address(usdg), 10_000, a, b);
        vm.stopPrank();
        // a blocked coin, the usual way
        vm.prank(TIMELOCK);
        registry.blockCoin(address(c));
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(c)));
        factory.createQuoteMarket{value: SEED}(address(c), address(usdg), 10_000, a, b);
    }

    /// Several tiers on the route need a pin of that route (pinQuotePool); the ETH route's pin does not count.
    function test_routePins() public {
        ProbeTokenMock c = _coin("TIERS");
        V3PoolMock p1 = _qpool(address(c), address(usdg), 10_000, 0);
        _qpool(address(c), address(usdg), 3000, 0);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        factory.createQuoteMarket{value: SEED}(address(c), address(usdg), 10_000, a, b);
        vm.prank(TIMELOCK);
        registry.pinQuotePool(address(c), address(usdg), address(p1));
        assertEq(registry.pinnedPoolFor(address(c), address(usdg)), address(p1));
        address m = _listQuote(address(c), address(usdg), 10_000);
        assertEq(IMarketApi(m).config().source, address(p1));
        (, bool designated) = factory.canonicalQuotePool(address(c), address(usdg), 10_000);
        assertTrue(designated);
    }

    /// Review #5: a wrapper of a coin listed only on a quote route never lists.
    function test_wrapperOfAQuoteListedCoinRefused() public {
        ProbeTokenMock c = _coin("CASHCAT");
        _qpool(address(c), address(usdg), 10_000, 0);
        _listQuote(address(c), address(usdg), 10_000);
        ProbeTokenMock w = _coin("wCASHCAT");
        w.setAddress(bytes4(keccak256("asset()")), address(c));
        _pool(address(w), 10_000, 0);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(w), address(c)));
        factory.createPoolMarket{value: SEED}(address(w), 10_000, a, b);
    }

    /// Review #8: delisting the quote closes every market priced in it (and makes it retirable) in one operation; the
    /// coin's WETH market stays open.
    function test_delistingAQuoteClosesItsMarkets() public {
        ProbeTokenMock c = _coin("CASHCAT");
        _qpool(address(c), address(usdg), 10_000, 0);
        address qm = _listQuote(address(c), address(usdg), 10_000);
        _pool(address(c), 10_000, 0);
        (address wm,,) = _listPool(address(c), 10_000);
        vm.prank(TIMELOCK);
        registry.setQuote(address(usdg), false);
        (bool qOpen,) = registry.mintGate(qm);
        (bool wOpen,) = registry.mintGate(wm);
        assertFalse(qOpen);
        assertTrue(wOpen);
        assertTrue(registry.isRetired(qm));
        assertFalse(registry.isRetired(wm));
        // a new listing on the delisted quote is refused
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(usdg)));
        factory.createQuoteMarket{value: SEED}(address(c), address(usdg), 10_000, a, b);
    }

    /// C3a C2, the squat remedy: a lister binds CASHCAT/USDG to a dust pool; the timelock pins the deep pool. Every
    /// market on the dust pool closes to mints and is retirable, its holders still exit, markets on the pinned pool
    /// list and are open, and the coin's ETH route is another route, untouched.
    function test_pinQuotePoolClosesTheSquattedPoolsMarkets() public {
        ProbeTokenMock c = _coin("CASHCAT");
        V3PoolMock dust = _qpool(address(c), address(usdg), 10_000, 0);
        address squat = _listQuote(address(c), address(usdg), 10_000);
        _pool(address(c), 10_000, 0);
        (address wm,,) = _listPool(address(c), 10_000);
        address alice = makeAddr("alice");
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        IMarketApi(squat).commitMint{value: 0.1 ether}(IMarket.Side.Up, alice, address(0), address(0));
        _two(dust);
        IMarketApi(squat).poke();
        uint256 shares = IMarketApi(squat).accountSnapshot(alice).upShares;
        assertGt(shares, 0);
        V3PoolMock deep = _qpool(address(c), address(usdg), 3000, 0);
        vm.prank(TIMELOCK);
        registry.pinQuotePool(address(c), address(usdg), address(deep));
        (bool open,) = registry.mintGate(squat);
        assertFalse(open);
        assertTrue(registry.isRetired(squat));
        (open,) = registry.mintGate(wm);
        assertTrue(open, "the ETH route is not the USDG route");
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        IMarketApi(squat).commitMint{value: 0.1 ether}(IMarket.Side.Up, alice, address(0), address(0));
        // the exit stays
        uint256 before = alice.balance + IMarketApi(squat).owed(alice);
        vm.prank(alice);
        IMarketApi(squat).commitRedeem(IMarket.Side.Up, shares, alice, address(0));
        _two(dust);
        IMarketApi(squat).poke();
        assertGt(alice.balance + IMarketApi(squat).owed(alice), before, "redeemed and paid");
        assertEq(IMarketApi(squat).accountSnapshot(alice).upShares, 0);
        // the pinned pool lists, open
        address fresh = _listQuote(address(c), address(usdg), 3000);
        assertEq(IMarketApi(fresh).config().source, address(deep));
        (open,) = registry.mintGate(fresh);
        assertTrue(open);
        assertEq(registry.coinPoolFor(address(c), address(usdg)), address(deep));
    }

    /// C3a C5: a delisting runs none of the listing checks, so a quote that later answers market() with a registered
    /// market can still be delisted (listing it again is refused), and so can a code-less address; zero and WETH are
    /// never quotes either way.
    function test_delistingRunsNoListingChecks() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        usdg.setAddress(ISideToken.market.selector, m);
        vm.startPrank(TIMELOCK);
        registry.setQuote(address(usdg), false);
        assertFalse(registry.quoteListable(address(usdg)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, address(usdg)));
        registry.setQuote(address(usdg), true);
        registry.setQuote(address(0xC0DE1E55), false);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, address(0)));
        registry.setQuote(address(0), false);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadQuote.selector, address(weth)));
        registry.setQuote(address(weth), false);
        vm.stopPrank();
    }

    /// Two more stored pairs on `p`, a second apart.
    function _two(V3PoolMock p) internal {
        vm.warp(block.timestamp + 1);
        p.touch();
        vm.warp(block.timestamp + 1);
        p.touch();
    }

    /// Priced in the quote, both orientations: with the coin as token0 a rising pool tick (more quote per coin) pays
    /// UP; with the coin as token1 a rising tick (fewer quote per coin) pays DOWN.
    function test_bothOrientationsPayTheRightSide() public {
        for (uint256 i; i < 2; ++i) {
            ProbeTokenMock c = _coin("O");
            // pick a quote above or below the coin's address
            ProbeTokenMock q = _coin("Q");
            if ((i == 0) != (address(c) < address(q))) (c, q) = (q, c);
            c.setSymbol("COIN");
            vm.prank(TIMELOCK);
            registry.setQuote(address(q), true);
            V3PoolMock p = _qpool(address(c), address(q), 10_000, 0);
            address m = _listQuote(address(c), address(q), 10_000);
            assertEq(IMarketApi(m).config().upOnRise, i == 0);
            address alice = makeAddr("alice");
            address bob = makeAddr("bob");
            vm.deal(alice, 1 ether);
            vm.deal(bob, 1 ether);
            vm.prank(alice);
            IMarketApi(m).commitMint{value: 0.1 ether}(IMarket.Side.Up, alice, address(0), address(0));
            vm.prank(bob);
            IMarketApi(m).commitMint{value: 0.1 ether}(IMarket.Side.Down, bob, address(0), address(0));
            vm.warp(block.timestamp + 1);
            p.touch();
            vm.warp(block.timestamp + 1);
            p.touch();
            IMarketApi(m).poke();
            (uint256 up0, uint256 down0) = IMarketApi(m).pots();
            vm.warp(block.timestamp + 1);
            p.swap(50);
            p.touch();
            vm.warp(block.timestamp + 1);
            p.touch();
            IMarketApi(m).poke();
            (uint256 up1, uint256 down1) = IMarketApi(m).pots();
            if (i == 0) assertGt(up1, up0, "coin token0: tick up pays UP");
            else assertGt(down1, down0, "coin token1: tick up pays DOWN");
        }
    }
}
