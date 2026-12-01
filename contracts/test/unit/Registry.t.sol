// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Registry} from "../../src/core/Registry.sol";
import {MarketFactory} from "../../src/core/MarketFactory.sol";
import {SideToken} from "../../src/core/SideToken.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {
    IChainlinkProxyAdmin,
    IRequestableAggregator,
    IChainlinkAccessController,
    IWrappedToken
} from "../../src/interfaces/IExternal.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {ProbeTokenMock, RequestableAggregatorMock, EACProxyMock} from "../mocks/ListingMocks.sol";
import {ListingFixture, RegistrarStub} from "../utils/ListingFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "../utils/MarketImpl.sol";

/// core.md v2 §3.3, §6.3, §7.3 and §7.4: versions, listing nonces with any number of markets per key (I23), the
/// guardian pause (mints only), sunsets, bounded tunables, the feed allowlist bound to Chainlink (V2F-09, V2F-14) with
/// any decimals up to 18, blocked coins, pins (V2F-05) and the successor rule (V2F-11). The Registry's own listing
/// checks run through RegistrarStub, a version that registers whatever it is handed. Every market is the real P1.2
/// Market (driven to Sunset and Frozen through the timelock, retire() and a reading); the stub's stand-in markets are
/// real implementations.
contract RegistryTest is ListingFixture {
    bytes32 internal constant TARGET = "target";
    bytes32 internal constant MIN_MINT = "minMint";
    bytes32 internal constant MIN_MINT_FLOOR = "minMintFloor";
    bytes12 internal constant NVDA = "NVDA";
    bytes12 internal constant TAG = "SAGITTA.FEED";

    RegistrarStub internal stub;

    function setUp() public override {
        super.setUp();
        stub = new RegistrarStub(address(registry), 2, address(weth), address(impl), SEED);
        vm.prank(TIMELOCK);
        registry.addVersion(address(stub));
    }

    // ───────────────────────────── construction ─────────────────────────────

    function test_constructorRejectsZeroAddresses() public {
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        new Registry(address(0), address(weth), BURN_VAULT, FEED_OWNER, address(0), address(this));
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        new Registry(TIMELOCK, address(0), BURN_VAULT, FEED_OWNER, address(0), address(this));
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        new Registry(TIMELOCK, address(weth), address(0), FEED_OWNER, address(0), address(this));
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        new Registry(TIMELOCK, address(weth), BURN_VAULT, address(0), address(0), address(this));
        // the bootstrapper too: with none, nothing could ever seal and no market could ever list
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        new Registry(TIMELOCK, address(weth), BURN_VAULT, FEED_OWNER, address(0), address(0));
    }

    /// The §12 defaults are in force from deployment, so no version can list with a tunable out of bounds.
    function test_constructorSetsDefaultsInBounds() public {
        Registry r = new Registry(TIMELOCK, address(weth), BURN_VAULT, FEED_OWNER, address(0), address(this));
        assertEq(r.minMint(), 5e16);
        IRegistry.RedeemParams memory rp = r.redeemParams();
        assertEq(rp.minRedeem, 1e14);
        assertEq(rp.execBountyCap, 1e15);
        assertEq(rp.pushStipend, 50_000);
        assertEq(r.timelock(), TIMELOCK);
        assertEq(r.weth(), address(weth));
        assertEq(r.burnVault(), BURN_VAULT);
        assertEq(r.feedOwner(), FEED_OWNER);
        assertEq(r.predecessor(), address(0));
        assertEq(r.guardian(), address(0));
        assertEq(r.versionCount(), 0);
        assertEq(r.bootstrapper(), address(this));
        assertFalse(r.isSealed());
    }

    /// The Registry takes no ETH: no receive and no payable function (I17).
    function test_holdsNoEth() public {
        (bool ok,) = address(registry).call{value: 1}("");
        assertFalse(ok);
    }

    // ───────────────────────────── access ─────────────────────────────

    function testFuzz_settersAreTimelockOnly(address caller) public {
        vm.assume(caller != TIMELOCK);
        bytes[] memory calls = new bytes[](12);
        calls[0] = abi.encodeCall(registry.addVersion, (address(factory)));
        calls[1] = abi.encodeCall(registry.sunsetVersion, (1));
        calls[2] = abi.encodeCall(registry.sunsetMarket, (address(1)));
        calls[3] = abi.encodeCall(registry.setMinMint, (1e15));
        calls[4] = abi.encodeCall(
            registry.setRedeemParams, (IRegistry.RedeemParams({minRedeem: 5e12, execBountyCap: 0, pushStipend: 50_000}))
        );
        calls[5] = abi.encodeCall(
            registry.setFeed, (bytes32(0), IRegistry.Feed(address(0), IMarket.FeedClass.Crypto, false, ""))
        );
        calls[6] = abi.encodeCall(registry.blockCoin, (address(1)));
        calls[7] = abi.encodeCall(registry.pinPool, (address(1), address(2)));
        calls[8] = abi.encodeCall(registry.setGuardian, (caller));
        calls[9] = abi.encodeCall(registry.unpause, (IRegistry.Scope.Global, bytes32(0)));
        calls[10] = abi.encodeCall(registry.unpause, (IRegistry.Scope.Version, bytes32(uint256(1))));
        calls[11] = abi.encodeCall(registry.setFeedOwner, (caller == address(0) ? address(1) : caller));
        for (uint256 i; i < calls.length; ++i) {
            vm.prank(caller);
            (bool ok, bytes memory ret) = address(registry).call(calls[i]);
            assertFalse(ok);
            assertEq(ret, abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, caller));
        }
    }

    /// The guardian pauses at every scope and does nothing else: no unpause, sunset or tunable.
    function test_guardianPausesOnly() public {
        vm.startPrank(GUARDIAN);
        registry.pause(IRegistry.Scope.Global, bytes32(0));
        registry.pause(IRegistry.Scope.Version, bytes32(uint256(1)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, GUARDIAN));
        registry.unpause(IRegistry.Scope.Global, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, GUARDIAN));
        registry.sunsetVersion(1);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, GUARDIAN));
        registry.setMinMint(1e16);
        vm.stopPrank();
        vm.prank(address(0xBAD));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyGuardian.selector, address(0xBAD)));
        registry.pause(IRegistry.Scope.Global, bytes32(0));
        // the timelock may pause too, and a removed guardian may not
        vm.prank(TIMELOCK);
        registry.setGuardian(address(0));
        vm.prank(GUARDIAN);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyGuardian.selector, GUARDIAN));
        registry.pause(IRegistry.Scope.Global, bytes32(0));
        vm.prank(TIMELOCK);
        registry.pause(IRegistry.Scope.Global, bytes32(0));
    }

    // ───────────────────────────── the gate ─────────────────────────────

    /// Each scope closes the gate of exactly its markets, unpause reopens it, and pauses are idempotent.
    function test_pauseScopesCloseTheGate() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        ProbeTokenMock d = _coin("DOGE");
        _pool(address(d), 10_000, 0);
        (address n,,) = _listPool(address(d), 10_000);
        _assertGate(m, true);
        bytes32 mt = bytes32(uint256(uint160(m)));

        vm.prank(GUARDIAN);
        vm.expectEmit(address(registry));
        emit IRegistry.Paused(IRegistry.Scope.Market, mt, GUARDIAN);
        registry.pause(IRegistry.Scope.Market, mt);
        _assertGate(m, false);
        _assertGate(n, true);
        assertTrue(registry.paused(IRegistry.Scope.Market, mt));
        vm.recordLogs();
        vm.prank(GUARDIAN);
        registry.pause(IRegistry.Scope.Market, mt);
        assertEq(vm.getRecordedLogs().length, 0, "a repeat pause emits nothing");
        vm.prank(TIMELOCK);
        registry.unpause(IRegistry.Scope.Market, mt);
        _assertGate(m, true);

        vm.prank(GUARDIAN);
        registry.pause(IRegistry.Scope.Version, bytes32(uint256(1)));
        _assertGate(m, false);
        _assertGate(n, false);
        vm.prank(TIMELOCK);
        registry.unpause(IRegistry.Scope.Version, bytes32(uint256(1)));

        vm.prank(GUARDIAN);
        registry.pause(IRegistry.Scope.Global, bytes32(0));
        _assertGate(m, false);
        assertTrue(registry.paused(IRegistry.Scope.Global, bytes32(0)));
        assertFalse(registry.paused(IRegistry.Scope.Global, bytes32(uint256(1))));
        vm.prank(TIMELOCK);
        registry.unpause(IRegistry.Scope.Global, bytes32(0));
        _assertGate(m, true);
        // a pause never touches the market: its status and balance are what they were
        assertEq(uint8(IMarketApi(m).status()), uint8(IMarket.Status.Active));
        assertEq(m.balance, SEED);
    }

    function test_pauseTargetsValidated() public {
        vm.startPrank(GUARDIAN);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, TARGET));
        registry.pause(IRegistry.Scope.Global, bytes32(uint256(1)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownVersion.selector, uint16(0)));
        registry.pause(IRegistry.Scope.Version, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownVersion.selector, uint16(3)));
        registry.pause(IRegistry.Scope.Version, bytes32(uint256(3)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownVersion.selector, type(uint16).max));
        registry.pause(IRegistry.Scope.Version, bytes32(uint256(1) << 16 | 1));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownMarket.selector, address(0xAB)));
        registry.pause(IRegistry.Scope.Market, bytes32(uint256(0xAB)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownMarket.selector, address(0xAB)));
        registry.pause(IRegistry.Scope.Market, bytes32(uint256(1) << 160 | 0xAB));
        vm.stopPrank();
        assertFalse(registry.paused(IRegistry.Scope.Version, bytes32(uint256(3))));
        assertFalse(registry.paused(IRegistry.Scope.Market, bytes32(uint256(1) << 160)));
    }

    function test_sunsetClosesGateAndRetires() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        assertFalse(registry.isRetired(m));
        vm.prank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.MarketSunset(m);
        registry.sunsetMarket(m);
        assertTrue(registry.isRetired(m));
        _assertGate(m, false);
        vm.recordLogs();
        vm.prank(TIMELOCK);
        registry.sunsetMarket(m);
        assertEq(vm.getRecordedLogs().length, 0, "sunsetMarket is idempotent");
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownMarket.selector, address(0xAB)));
        registry.sunsetMarket(address(0xAB));

        ProbeTokenMock d = _coin("DOGE");
        _pool(address(d), 10_000, 0);
        (address n,,) = _listPool(address(d), 10_000);
        vm.prank(TIMELOCK);
        registry.sunsetVersion(1);
        assertTrue(registry.isRetired(n));
        assertFalse(registry.isLiveFactory(address(factory)));
        assertTrue(registry.version(1).sunset);
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.VersionIsSunset.selector, uint16(1)));
        registry.sunsetVersion(1);
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownVersion.selector, uint16(9)));
        registry.sunsetVersion(9);
        assertFalse(registry.isRetired(address(0xAB)));
    }

    // ───────────────────────────── tunables ─────────────────────────────

    function testFuzz_minMintBounded(uint256 x) public {
        vm.prank(TIMELOCK);
        if (x < 1e16 || x > 1e18) {
            vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, MIN_MINT));
            registry.setMinMint(x);
        } else {
            registry.setMinMint(x);
            assertEq(registry.minMint(), x);
            (, uint256 mm) = registry.mintGate(address(0xAB));
            assertEq(mm, x);
        }
    }

    function testFuzz_redeemParamsBounded(uint96 minRedeem, uint96 cap, uint32 stipend) public {
        IRegistry.RedeemParams memory p =
            IRegistry.RedeemParams({minRedeem: minRedeem, execBountyCap: cap, pushStipend: stipend});
        bytes32 key;
        if (minRedeem < 1e13 || minRedeem > 1e15) key = "minRedeem";
        else if (cap > 3e16) key = "execBountyCap";
        else if (stipend < 10_000 || stipend > 200_000) key = "pushStipend";
        vm.prank(TIMELOCK);
        if (key != bytes32(0)) {
            vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, key));
            registry.setRedeemParams(p);
        } else {
            registry.setRedeemParams(p);
            IRegistry.RedeemParams memory got = registry.redeemParams();
            assertEq(got.minRedeem, minRedeem);
            assertEq(got.execBountyCap, cap);
            assertEq(got.pushStipend, stipend);
        }
    }

    // ───────────────────────────── versions ─────────────────────────────

    /// addVersion pins the BurnVault and the Registry in every version's implementation (I17), and refuses any
    /// factory that would not list correctly.
    function test_addVersionPinsBurnVault() public {
        IMarketApi badVault = _impl(address(registry), address(0xDEAD), 1e14);
        _expectFactoryMismatch(new RegistrarStub(address(registry), 3, address(weth), address(badVault), SEED));
        IMarketApi badRegistry = _impl(address(0xDEAD), BURN_VAULT, 1e14);
        _expectFactoryMismatch(new RegistrarStub(address(registry), 3, address(weth), address(badRegistry), SEED));
        // an implementation that would refuse another WETH than this Registry's as a payee (fix round)
        IMarketApi otherWeth =
            deployMarket(address(registry), BURN_VAULT, address(0x3E7), DUST, DUST, DUST, MIN_LIVE, 1e14);
        _expectFactoryMismatch(new RegistrarStub(address(registry), 3, address(weth), address(otherWeth), SEED));
        _expectFactoryMismatch(new RegistrarStub(address(0xDEAD), 3, address(weth), address(impl), SEED));
        _expectFactoryMismatch(new RegistrarStub(address(registry), 4, address(weth), address(impl), SEED));
        _expectFactoryMismatch(new RegistrarStub(address(registry), 3, address(0xDEAD), address(impl), SEED));
        _expectFactoryMismatch(new RegistrarStub(address(registry), 3, address(weth), address(impl), SEED + 1));
        RegistrarStub foreignSide = new RegistrarStub(address(registry), 3, address(weth), address(impl), SEED);
        foreignSide.setSideImpl(address(new SideToken()));
        _expectFactoryMismatch(foreignSide);
        _expectFactoryMismatch(RegistrarStub(address(stub)));
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.FactoryMismatch.selector, address(0xC0DE)));
        registry.addVersion(address(0xC0DE));
        IMarketApi highFloor = _impl(address(registry), BURN_VAULT, 1e16 + 1);
        RegistrarStub hf = new RegistrarStub(address(registry), 3, address(weth), address(highFloor), SEED);
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OutOfBounds.selector, MIN_MINT_FLOOR));
        registry.addVersion(address(hf));
        // a correct one lands as version 3
        RegistrarStub ok = new RegistrarStub(address(registry), 3, address(weth), address(impl), SEED);
        address okSide = ok.sideImpl();
        vm.prank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.VersionAdded(3, address(ok), address(impl), okSide);
        assertEq(registry.addVersion(address(ok)), 3);
        IRegistry.Version memory v = registry.version(3);
        assertEq(v.factory, address(ok));
        assertEq(v.marketImpl, address(impl));
        assertEq(v.sideImpl, ok.sideImpl());
        assertEq(v.addedAt, block.timestamp);
        assertEq(registry.versionOfFactory(address(ok)), 3);
        assertTrue(registry.isLiveFactory(address(ok)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownVersion.selector, uint16(4)));
        registry.version(4);
    }

    function test_registerMarketOnlyLiveFactories() public {
        IRegistry.Listing memory l = _poolListing(address(_impl(address(registry), BURN_VAULT, 1e14)));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.NotLiveFactory.selector, address(this)));
        registry.registerMarket(l);
        vm.prank(TIMELOCK);
        registry.sunsetVersion(2);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.NotLiveFactory.selector, address(stub)));
        stub.register(l);
    }

    // ───────────────────────────── registration checks ─────────────────────────────

    function test_registerMarketWritesRecordAndBlocksSideTokens() public {
        address m = address(_impl(address(registry), BURN_VAULT, 1e14));
        IRegistry.Listing memory l = _poolListing(m);
        vm.expectEmit(address(registry));
        emit IRegistry.CoinBlocked(l.upToken);
        vm.expectEmit(address(registry));
        emit IRegistry.CoinBlocked(l.downToken);
        stub.register(l);
        IRegistry.MarketRecord memory r = registry.record(m);
        assertEq(keccak256(abi.encode(r.listing)), keccak256(abi.encode(l)), "record rebuilds the listing");
        assertEq(r.version, 2);
        assertEq(r.createdAt, block.timestamp);
        assertTrue(registry.isMarket(m));
        assertEq(registry.listingNonce(l.listingKey), 1);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.MarketExists.selector, m));
        stub.register(l);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.UnknownMarket.selector, address(0xAB)));
        registry.record(address(0xAB));
    }

    /// Whatever a factory sends, a Pool key is its coin and a Feed key is its proxy's allowlisted feed id: the two key
    /// spaces never meet, so each key's nonce counts one coin's or one feed's markets.
    function test_feedIdNeedsHighBits() public {
        address m = address(_impl(address(registry), BURN_VAULT, 1e14));
        IRegistry.Listing memory l = _poolListing(m);
        l.listingKey = bytes32(uint256(uint160(l.coin)) + 1);
        _expectListingMismatch(l);
        l = _poolListing(m);
        l.feedId = bytes32(uint256(1));
        _expectListingMismatch(l);
        l = _poolListing(m);
        l.coin = address(0);
        _expectListingMismatch(l);
        l = _poolListing(m);
        l.upToken = l.downToken;
        _expectListingMismatch(l);
        // a feed listing keyed by a coin-shaped key
        (EACProxyMock proxy, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        l = _feedListing(m, address(proxy), id);
        l.listingKey = ListingLib.coinKey(address(proxy));
        l.feedId = l.listingKey;
        _expectListingMismatch(l);
        // a feed listing whose source is not the id's proxy
        l = _feedListing(m, address(0xBEEF), id);
        _expectListingMismatch(l);
        // an id that is not allowlisted, or not listable
        bytes32 other = ListingLib.feedId(address(0xBEEF));
        l = _feedListing(m, address(0xBEEF), other);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadFeed.selector, other));
        stub.register(l);
        IRegistry.Feed memory off = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        off.listable = false;
        vm.prank(TIMELOCK);
        registry.setFeed(id, off);
        l = _feedListing(m, address(proxy), id);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadFeed.selector, id));
        stub.register(l);
        // a blocked coin cannot be registered even by a factory that skips the check
        l = _poolListing(m);
        vm.prank(TIMELOCK);
        registry.blockCoin(l.coin);
        _expectListingMismatch(l);
    }

    /// No lock (owner update, 2026-11-04): a second and a third market register on a coin whose first market is
    /// Active, then Sunset, and each registration only bumps the key's nonce. Every gate stays open on its own:
    /// sunsetting one market closes only that market's gate.
    function test_manyMarketsRegisterOnOneKey() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address a,,) = _listPool(address(c), 10_000);
        bytes32 key = ListingLib.coinKey(address(c));
        address b = address(_impl(address(registry), BURN_VAULT, 1e14));
        IRegistry.Listing memory lb = _poolListing(b);
        lb.coin = address(c);
        lb.listingKey = key;
        lb.source = registry.record(a).listing.source;
        vm.recordLogs();
        stub.register(lb);
        assertEq(vm.getRecordedLogs().length, 3, "two CoinBlocked and MarketRegistered, nothing about a");
        assertEq(registry.listingNonce(key), 2);
        _assertGate(a, true);
        _assertGate(b, true);
        _driveSunset(a, TIMELOCK);
        _assertGate(a, false);
        _assertGate(b, true);
        address d = address(_impl(address(registry), BURN_VAULT, 1e14));
        IRegistry.Listing memory ld = _poolListing(d);
        ld.coin = address(c);
        ld.listingKey = key;
        ld.source = lb.source;
        stub.register(ld);
        assertEq(registry.listingNonce(key), 3);
        _assertGate(d, true);
        assertEq(registry.record(d).listing.coin, address(c));
        assertEq(uint8(IMarketApi(a).status()), uint8(IMarket.Status.Sunset), "registration never touches a market");
    }

    // ───────────────────────────── feeds (V2F-09, V2F-14) ─────────────────────────────

    function test_setFeedAllowlists() public {
        (EACProxyMock proxy,) = _proxy();
        bytes32 id = ListingLib.feedId(address(proxy));
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Equity24x5, "NVDA");
        vm.prank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.FeedSet(id, address(proxy), IMarket.FeedClass.Equity24x5, true, NVDA);
        registry.setFeed(id, f);
        IRegistry.Feed memory got = registry.feed(id);
        assertEq(got.proxy, address(proxy));
        assertEq(uint8(got.feedClass), 1);
        assertTrue(got.listable);
        assertEq(got.symbol, NVDA);
    }

    /// The id must be FEED_TAG ‖ proxy, so a proxy has one key and no feed id can be re-pointed (V2F-09 (ii)).
    function test_feedIdIsCanonical() public {
        (EACProxyMock proxy,) = _proxy();
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        _expectBadFeed(keccak256("ETH/USD"), f);
        _expectBadFeed(ListingLib.coinKey(address(proxy)), f);
        _expectBadFeed(ListingLib.feedId(address(0xBEEF)), f);
        f.proxy = address(0);
        _expectBadFeed(ListingLib.feedId(address(0)), f);
        // casting to 'bytes12' keeps the high 96 bits on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes12(ListingLib.feedId(address(proxy))), TAG);
    }

    function test_setFeedBindsToChainlink() public {
        (EACProxyMock proxy, RequestableAggregatorMock agg) = _proxy();
        bytes32 id = ListingLib.feedId(address(proxy));
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        proxy.setOwner(address(0xBAD));
        _expectBadFeed(id, f);
        proxy.setOwner(FEED_OWNER);
        proxy.setProposedAggregator(address(0xA66));
        _expectBadFeed(id, f);
        proxy.setProposedAggregator(address(0));
        proxy.setAccessController(address(0xACC));
        _expectBadFeed(id, f);
        proxy.setAccessController(address(0));
        proxy.overrideAggregator(address(0));
        _expectBadFeed(id, f);
        proxy.overrideAggregator(address(agg));
        // health: decimals, answer, phase
        agg.setDecimals(19);
        _expectBadFeed(id, f);
        agg.setDecimals(8);
        agg.setRound(2, 0, block.timestamp - 10, block.timestamp - 5);
        _expectBadFeed(id, f);
        agg.setRound(3, 1e8, block.timestamp - 4, block.timestamp - 3);
        proxy.setPhaseId(0);
        _expectBadFeed(id, f);
        proxy.setPhaseId(1);
        proxy.setFault(MockChainlinkProxy.Fault.Short);
        _expectBadFeed(id, f);
        proxy.setFault(MockChainlinkProxy.Fault.None);
        vm.prank(TIMELOCK);
        registry.setFeed(id, f);
        // a contract without the proxy's views
        ProbeTokenMock fake = new ProbeTokenMock();
        IRegistry.Feed memory g = _feedEntry(address(fake), IMarket.FeedClass.Crypto, "FAKE");
        _expectBadFeed(ListingLib.feedId(address(fake)), g);
        // an address without code
        g = _feedEntry(address(0xC0DE), IMarket.FeedClass.Crypto, "FAKE");
        _expectBadFeed(ListingLib.feedId(address(0xC0DE)), g);
    }

    /// Item 4 of the fix round: the feed owner is a timelock setting. After a Chainlink owner rotation, the timelock
    /// names the new owner and new feeds list again; only later setFeed calls read it, so a feed allowlisted under the
    /// old owner keeps listing markets, and a proxy still owned by the old owner is refused from then on.
    function test_setFeedOwnerRotatesForLaterFeedsOnly() public {
        (, bytes32 oldId) = _feed("OLD", IMarket.FeedClass.Crypto);
        (EACProxyMock moved,) = _proxy();
        moved.setOwner(address(0xFEED2));
        bytes32 movedId = ListingLib.feedId(address(moved));
        IRegistry.Feed memory f = _feedEntry(address(moved), IMarket.FeedClass.Crypto, "NEW");
        _expectBadFeed(movedId, f); // owned by the rotated owner: refused under the old setting
        vm.prank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.FeedOwnerSet(address(0xFEED2));
        registry.setFeedOwner(address(0xFEED2));
        assertEq(registry.feedOwner(), address(0xFEED2));
        vm.prank(TIMELOCK);
        registry.setFeed(movedId, f);
        assertTrue(registry.feed(movedId).listable, "a new feed lists after the rotation");
        // the feed allowlisted before still lists markets (createFeedMarket reads only `listable`)
        (address m1,,) = _listFeed(oldId);
        assertTrue(registry.isMarket(m1));
        // a proxy still on the old owner is refused for new allowlisting
        (EACProxyMock stale,) = _proxy();
        _expectBadFeed(ListingLib.feedId(address(stale)), _feedEntry(address(stale), IMarket.FeedClass.Crypto, "OLD2"));
        // timelock only, and never zero
        vm.prank(GUARDIAN);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, GUARDIAN));
        registry.setFeedOwner(address(0xFEED3));
        vm.prank(TIMELOCK);
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        registry.setFeedOwner(address(0));
    }

    /// V2F-14: round requests must be closed to the public.
    function test_setFeedRequiresClosedRoundRequests() public {
        (EACProxyMock proxy, RequestableAggregatorMock agg) = _proxy();
        bytes32 id = ListingLib.feedId(address(proxy));
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        requesterGate.setCheckEnabled(false);
        _expectBadFeed(id, f);
        requesterGate.setCheckEnabled(true);
        agg.setRequester(address(0), true);
        _expectBadFeed(id, f);
        // no controller: only the aggregator's owner can request a round
        agg.setRequester(address(0), false);
        vm.prank(TIMELOCK);
        registry.setFeed(id, f);
        // a controller that is not one
        (EACProxyMock p2, RequestableAggregatorMock a2) = _proxy();
        a2.setRequester(address(new ProbeTokenMock()), false);
        _expectBadFeed(ListingLib.feedId(address(p2)), _feedEntry(address(p2), IMarket.FeedClass.Crypto, "BTC"));
    }

    /// core.md v2 §7.4 drops the one-feed-per-underlying rule: setFeed binds nothing to an aggregator, so a feed may be
    /// set again and a second Chainlink-owned proxy on the same aggregator passes the same checks (the setup script
    /// still refuses a secondary proxy by its code bytes, §7.4). A feed backs any number of markets anyway.
    function test_setFeedBindsNoAggregator() public {
        (EACProxyMock proxy, RequestableAggregatorMock agg) = _proxy();
        bytes32 id = ListingLib.feedId(address(proxy));
        vm.prank(TIMELOCK);
        registry.setFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH"));
        EACProxyMock twin = new EACProxyMock(FEED_OWNER);
        twin.addPhase(address(agg));
        bytes32 twinId = ListingLib.feedId(address(twin));
        vm.prank(TIMELOCK);
        registry.setFeed(twinId, _feedEntry(address(twin), IMarket.FeedClass.Crypto, "ETH"));
        assertEq(registry.feed(twinId).proxy, address(twin));
        vm.prank(TIMELOCK);
        registry.setFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH"));
        assertEq(registry.feed(id).proxy, address(proxy));
    }

    /// The five exchange-rate feeds answer with 18 decimals: setFeed accepts any decimals up to 18 (§7.4) and refuses
    /// 19; the feed lists and seeds at its 18-decimal answer (wstETH/stETH 1.248342765338037509).
    function test_setFeedAccepts18Decimals() public {
        (EACProxyMock proxy, RequestableAggregatorMock agg) = _proxy();
        bytes32 id = ListingLib.feedId(address(proxy));
        agg.setDecimals(18);
        agg.setRound(2, 1_248_342_765_338_037_509, block.timestamp - 10, block.timestamp - 5);
        vm.prank(TIMELOCK);
        registry.setFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "WSTETHXR"));
        (address m,,) = _listFeed(id);
        // ln(1.248342765338037509) / ln(1.0001) = 2,218.2797 ticks, the answer taken at 18 decimals as it stands
        int256 tick = IMarketApi(m).state().lastTickWad;
        assertGt(tick, 2_218_279_700_000_000_000_000);
        assertLt(tick, 2_218_279_800_000_000_000_000);
        (EACProxyMock p19, RequestableAggregatorMock a19) = _proxy();
        a19.setDecimals(19);
        _expectBadFeed(ListingLib.feedId(address(p19)), _feedEntry(address(p19), IMarket.FeedClass.Crypto, "X"));
    }

    /// setFeed accepts a feed of any decimals from 0 to 18 and refuses anything above.
    function testFuzz_setFeedDecimalsUpTo18(uint8 decimals) public {
        (EACProxyMock proxy, RequestableAggregatorMock agg) = _proxy();
        agg.setDecimals(decimals);
        bytes32 id = ListingLib.feedId(address(proxy));
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "XR");
        if (decimals > 18) {
            _expectBadFeed(id, f);
        } else {
            vm.prank(TIMELOCK);
            registry.setFeed(id, f);
            assertTrue(registry.feed(id).listable);
        }
    }

    /// Disabling a feed (listable = false) checks nothing on Chainlink, so a broken feed can always be taken off the
    /// allowlist and a batch of such entries cannot revert on a feed's health (V2F-09 (i)).
    function test_disablingAFeedNeedsNoHealthyProxy() public {
        (EACProxyMock proxy, bytes32 id) = _feed("BABA", IMarket.FeedClass.Equity24x5);
        proxy.setFault(MockChainlinkProxy.Fault.Revert);
        proxy.setOwner(address(0xBAD));
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Equity24x5, "BABA");
        f.listable = false;
        vm.prank(TIMELOCK);
        registry.setFeed(id, f);
        assertFalse(registry.feed(id).listable);
        f.symbol = bytes12(0);
        vm.prank(TIMELOCK);
        registry.setFeed(id, f);
    }

    function test_feedSymbolValidated() public {
        (EACProxyMock proxy,) = _proxy();
        bytes32 id = ListingLib.feedId(address(proxy));
        _expectBadFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, ""));
        _expectBadFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "E TH"));
        _expectBadFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH/USD"));
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        f.symbol = bytes12(bytes.concat("ETH", bytes1(0), "X"));
        _expectBadFeed(id, f);
        vm.prank(TIMELOCK);
        registry.setFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ABCDEFGHIJ12"));
    }

    function test_externalSelectorsPinned() public pure {
        assertEq(IChainlinkProxyAdmin.owner.selector, bytes4(0x8da5cb5b));
        assertEq(IChainlinkProxyAdmin.aggregator.selector, bytes4(0x245a7bfc));
        assertEq(IChainlinkProxyAdmin.proposedAggregator.selector, bytes4(0xe8c4be30));
        assertEq(IChainlinkProxyAdmin.accessController.selector, bytes4(0xbc43cbaf));
        assertEq(IRequestableAggregator.getRequesterAccessController.selector, bytes4(0xdaffc4b5));
        assertEq(IChainlinkAccessController.checkEnabled.selector, bytes4(0xdc7f0124));
    }

    // ───────────────────────────── blocked coins and pins ─────────────────────────────

    function test_blockCoinOneWayIdempotent() public {
        address t = address(0x70CE);
        vm.prank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.CoinBlocked(t);
        registry.blockCoin(t);
        assertTrue(registry.coinBlocked(t));
        vm.recordLogs();
        vm.prank(TIMELOCK);
        registry.blockCoin(t);
        assertEq(vm.getRecordedLogs().length, 0);
        vm.prank(TIMELOCK);
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        registry.blockCoin(address(0));
    }

    /// Item 5 of the fix round (O-9, R5-02): a coin blocked after it lists closes the gate of every market already on it
    /// at once, with no list of markets; markets on other coins and Feed markets keep their gates, and the coin lists
    /// no further market.
    function test_blockCoinClosesEveryMarketOnTheCoin() public {
        ProbeTokenMock x = _coin("XCOIN");
        _pool(address(x), 10_000, 0);
        (address m1,,) = _listPool(address(x), 10_000);
        (address m2,,) = _listPool(address(x), 10_000);
        ProbeTokenMock y = _coin("YCOIN");
        _pool(address(y), 10_000, 0);
        (address other,,) = _listPool(address(y), 10_000);
        (, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        (address feedMarket,,) = _listFeed(id);
        _assertGate(m1, true);
        _assertGate(m2, true);
        vm.prank(TIMELOCK);
        registry.blockCoin(address(x));
        _assertGate(m1, false);
        _assertGate(m2, false);
        _assertGate(other, true);
        _assertGate(feedMarket, true);
        // fix round 2: the block closes the coin's pricing route, so every market on it is retirable
        assertTrue(registry.isRetired(m1) && registry.isRetired(m2), "every market on the coin is retirable");
        assertFalse(registry.isRetired(other) || registry.isRetired(feedMarket), "no other market is");
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(x)));
        factory.createPoolMarket{value: SEED}(address(x), 10_000, _salt(), _salt());
    }

    /// Fix round 2, item 2 (re-review, governance Low: test_disabledFeedLeavesEveryExistingMarketMintable). Turning a
    /// feed off is the feed's one-operation close: setFeed(listable = false) closes the gate of every market already on
    /// the feed and makes each retirable, with no list of markets; another feed's market is untouched. A broken feed
    /// can always be turned off (the Chainlink checks run on listable entries only), and turning it on again reopens
    /// the markets nobody retired.
    function test_disabledFeedClosesAndRetiresEveryMarketOnTheFeed() public {
        (EACProxyMock proxy, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        (address a,,) = _listFeed(id);
        (address b,,) = _listFeed(id);
        (, bytes32 otherId) = _feed("BTC", IMarket.FeedClass.Crypto);
        (address other,,) = _listFeed(otherId);
        ProbeTokenMock x = _coin("XCOIN");
        _pool(address(x), 10_000, 0);
        (address poolMarket,,) = _listPool(address(x), 10_000);
        IRegistry.Feed memory off = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        off.listable = false;
        // even a feed that now fails every Chainlink check can be turned off
        proxy.setOwner(address(0xBAD));
        vm.prank(TIMELOCK);
        registry.setFeed(id, off);
        _assertGate(a, false);
        _assertGate(b, false);
        assertTrue(registry.isRetired(a) && registry.isRetired(b), "every market on the feed is retirable");
        _assertGate(other, true);
        _assertGate(poolMarket, true);
        assertFalse(registry.isRetired(other) || registry.isRetired(poolMarket), "no other market is");
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.FeedNotListable.selector, id));
        factory.createFeedMarket{value: SEED}(id, _salt(), _salt());
        // on again (it passes the checks again): the markets nobody retired reopen
        proxy.setOwner(FEED_OWNER);
        vm.prank(TIMELOCK);
        registry.setFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH"));
        _assertGate(a, true);
        assertFalse(registry.isRetired(b));
    }

    /// V2F-05: pins take any address (the factory fails a bad one closed), so a pin batch never reverts on an entry.
    function test_pinPoolNeverChecksPool() public {
        vm.startPrank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.PoolPinned(address(0xC01), address(0xB00));
        registry.pinPool(address(0xC01), address(0xB00));
        registry.pinPool(address(0xC02), address(0xC0DE));
        assertEq(registry.pinnedPool(address(0xC01)), address(0xB00));
        registry.pinPool(address(0xC01), address(0));
        assertEq(registry.pinnedPool(address(0xC01)), address(0));
        vm.expectRevert(IRegistry.ZeroAddress.selector);
        registry.pinPool(address(0), address(0xB00));
        vm.stopPrank();
    }

    function test_setGuardian() public {
        vm.prank(TIMELOCK);
        vm.expectEmit(address(registry));
        emit IRegistry.GuardianSet(address(0x6006));
        registry.setGuardian(address(0x6006));
        assertEq(registry.guardian(), address(0x6006));
    }

    // ───────────────────────────── successors (V2F-11) ─────────────────────────────

    /// A successor registers nothing while a predecessor version can still list (the predecessor never reads the
    /// successor's blocked coins, so it could list a successor side token); once every predecessor version is sunset
    /// it lists the same coin beside the predecessor's market, which stays Active and redeemable. It inherits the
    /// predecessor's blocked coins, side tokens included.
    function test_successorChecksPredecessor() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m1, address up,) = _listPool(address(c), 10_000);
        Registry next = _newRegistry(address(registry));
        assertEq(next.predecessor(), address(registry));
        assertTrue(next.coinBlocked(up), "inherits the predecessor's side-token blocks");
        IMarketApi impl2 = _impl(address(next), BURN_VAULT, 1e14);
        MarketFactory f2 =
            new MarketFactory(1, address(next), address(impl2), address(v3), address(weth), address(stocks), SEED);
        vm.prank(TIMELOCK);
        next.addVersion(address(f2));
        // the predecessor still has live versions
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.PredecessorLive.selector, address(registry)));
        f2.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        // the switch-on batch sunsets every predecessor version: one left live still blocks
        vm.prank(TIMELOCK);
        registry.sunsetVersion(1);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.PredecessorLive.selector, address(registry)));
        f2.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        vm.prank(TIMELOCK);
        registry.sunsetVersion(2);
        // no lock: the predecessor's market on the coin need not be Frozen
        assertEq(uint8(IMarketApi(m1).status()), uint8(IMarket.Status.Active));
        (address m2,,) = _listPoolOn(f2, address(c), 10_000);
        assertTrue(m2 != m1);
        assertEq(next.listingNonce(ListingLib.coinKey(address(c))), 1, "each Registry counts its own listings");
        // the predecessor's side tokens never list in the successor
        v3.createPool(up, address(weth), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, up));
        f2.createPoolMarket{value: SEED}(up, 10_000, _salt(), _salt());
    }

    /// Feed ids are canonical, so the successor allowlists the predecessor's feed under the same id and lists it while
    /// the predecessor's market on it is still live: two markets on one feed, at distinct addresses.
    function test_successorListsAFeedThePredecessorStillPrices() public {
        (EACProxyMock proxy, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        (address m1,,) = _listFeed(id);
        Registry next = _newRegistry(address(registry));
        IMarketApi impl2 = _impl(address(next), BURN_VAULT, 1e14);
        MarketFactory f2 =
            new MarketFactory(1, address(next), address(impl2), address(v3), address(weth), address(stocks), SEED);
        vm.startPrank(TIMELOCK);
        next.addVersion(address(f2));
        registry.sunsetVersion(1);
        registry.sunsetVersion(2);
        next.setFeed(id, _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH"));
        vm.stopPrank();
        vm.prank(LISTER);
        (address m2,,) = f2.createFeedMarket{value: SEED}(id, _salt(), _salt());
        assertTrue(m2 != m1);
        assertEq(IMarketApi(m2).config().source, IMarketApi(m1).config().source);
        assertEq(uint8(IMarketApi(m1).status()), uint8(IMarket.Status.Active));
    }

    /// Fix round 3 (re-review quality Low; the q3 PoC): a coin the predecessor blocks after the successor listed it
    /// closes and retires the successor's market on it, because _routeClosed reads coinBlocked, the predecessor's
    /// included. It kills the `_coinBlocked[coin]` mutant of _routeClosed, which the rest of the suite let through.
    function test_predecessorBlockClosesSuccessorMarket() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (Registry next, MarketFactory f2) = _successor();
        (address m2,,) = _listPoolOn(f2, address(c), 10_000);
        (bool open,) = next.mintGate(m2);
        assertTrue(open);
        assertFalse(next.isRetired(m2));
        vm.prank(TIMELOCK);
        registry.blockCoin(address(c));
        assertTrue(next.coinBlocked(address(c)), "inherited");
        (open,) = next.mintGate(m2);
        assertFalse(open, "the predecessor's block closes the successor's market");
        assertTrue(next.isRetired(m2), "and makes it retirable");
    }

    /// Fix round 3: the pool the coin's latest listing used binds the next registration (FactoryMismatch on another
    /// pool, whatever a factory sends) until the timelock pins one; the pin's listing then moves the binding.
    function test_coinPoolBindsLaterRegistrations() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        assertEq(registry.coinPool(address(c)), address(0));
        _listPool(address(c), 10_000);
        assertEq(registry.coinPool(address(c)), address(p));
        IRegistry.Listing memory l = _poolListing(address(_impl(address(registry), BURN_VAULT, 1e14)));
        (l.coin, l.listingKey, l.source) = (address(c), ListingLib.coinKey(address(c)), address(0x7777));
        _expectListingMismatch(l);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(0x7777));
        stub.register(l);
        assertEq(registry.coinPool(address(c)), address(0x7777), "the pinned listing moves the binding");
    }

    /// The successor reads the predecessor's binding, so a successor's first listing on a coin keeps the coin's pool;
    /// and its wrapper check sees the predecessor's listings (round 2's residual: it read only its own nonces).
    function test_successorInheritsTheBindingAndTheListedCoins() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        _listPool(address(c), 10_000);
        (Registry next, MarketFactory f2) = _successor();
        assertEq(next.coinPool(address(c)), address(p), "inherited binding");
        _pool(address(c), 500, 0);
        (address pool_, bool designated) = f2.canonicalPool(address(c), 500);
        assertEq(pool_, address(p));
        assertTrue(designated);
        ProbeTokenMock vault = _coin("vPEPE");
        vault.setAddress(IWrappedToken.asset.selector, address(c));
        _pool(address(vault), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(vault), address(c)));
        f2.createPoolMarket{value: SEED}(address(vault), 10_000, _salt(), _salt());
    }

    /// Fix round 4 (epochs, core.md §5.12): a predecessor market's later-epoch side token is refused by the successor's
    /// factory too, which walks the predecessor chain for isMarket; the roll wrote nothing to either Registry.
    function test_successorRefusesAPredecessorMarketsEpochToken() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        address t1 = _rollSide(m, p, IMarket.Side.Down);
        (Registry next, MarketFactory f2) = _successor();
        assertFalse(next.coinBlocked(t1));
        v3.createPool(t1, address(weth), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, t1));
        f2.createPoolMarket{value: SEED}(t1, 10_000, _salt(), _salt());
    }

    /// P1 follow-up (round-4 governance Low): _checkListing repeats the factory's refusal of later-epoch side tokens,
    /// so (b) holds whatever a factory sends. A coin or an underlying whose market() names a market registered here,
    /// or in a predecessor, never registers; one naming an unregistered address does.
    function test_laterEpochSideTokenRefusedAtRegistration() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        address t1 = _rollSide(m, p, IMarket.Side.Up);
        assertFalse(registry.coinBlocked(t1));
        // as the coin
        IRegistry.Listing memory l = _poolListing(address(0xE1));
        (l.coin, l.listingKey) = (t1, ListingLib.coinKey(t1));
        _expectListingMismatch(l);
        // a token that only claims the market, as the coin
        ProbeTokenMock fake = _coin("FAKE");
        fake.setAddress(ISideToken.market.selector, m);
        l = _poolListing(address(0xE2));
        (l.coin, l.listingKey) = (address(fake), ListingLib.coinKey(address(fake)));
        _expectListingMismatch(l);
        // as a wrapper's underlying
        l = _poolListing(address(0xE3));
        l.underlying = t1;
        _expectListingMismatch(l);
        // market() naming an unregistered address is no side token
        ProbeTokenMock other = _coin("OTHER");
        other.setAddress(ISideToken.market.selector, makeAddr("notAMarket"));
        l = _poolListing(address(0xE4));
        (l.coin, l.listingKey) = (address(other), ListingLib.coinKey(address(other)));
        stub.register(l);
        assertTrue(registry.isMarket(address(0xE4)));
        // a successor refuses a predecessor market's epoch token at registration too
        (Registry next,) = _successor();
        RegistrarStub stub2 =
            new RegistrarStub(address(next), 2, address(weth), address(_impl(address(next), BURN_VAULT, 1e14)), SEED);
        vm.prank(TIMELOCK);
        next.addVersion(address(stub2));
        l = _poolListing(address(0xE5));
        (l.coin, l.listingKey) = (t1, ListingLib.coinKey(t1));
        vm.expectRevert(abi.encodeWithSelector(IRegistry.FactoryMismatch.selector, address(stub2)));
        stub2.register(l);
    }

    /// P1 follow-up (round-4 governance Low): a successor keeps its predecessor's pins, as it keeps its binding. A re-pin
    /// made before the successor took over, with no listing on the new pool yet, used to be undone: the successor had
    /// no pin, so its first listing went back to the predecessor's old binding. Its own pin still overrides.
    function test_successorKeepsAPredecessorsRePin() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        _listPool(address(c), 10_000);
        V3PoolMock p2 = _pool(address(c), 500, 0);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(p2));
        assertEq(registry.coinPool(address(c)), address(p), "the binding moves only at the next listing");
        (Registry next, MarketFactory f2) = _successor();
        assertEq(next.pinnedPool(address(c)), address(p2), "the predecessor's pin is inherited");
        (address pool_, bool designated) = f2.canonicalPool(address(c), 10_000);
        assertEq(pool_, address(p2));
        assertTrue(designated);
        vm.prank(LISTER);
        (address m2,,) = f2.createPoolMarket{value: SEED}(address(c), 500, _salt(), _salt());
        assertEq(IMarketApi(m2).config().source, address(p2), "the successor lists on the re-pinned pool");
        assertEq(next.coinPool(address(c)), address(p2));
        // the successor's own pin overrides the inherited one
        V3PoolMock p3 = _pool(address(c), 3000, 0);
        vm.prank(TIMELOCK);
        next.pinPool(address(c), address(p3));
        assertEq(next.pinnedPool(address(c)), address(p3));
        (pool_,) = f2.canonicalPool(address(c), 10_000);
        assertEq(pool_, address(p3));
    }

    /// The record's underlying is shape-checked: never the coin itself, never a blocked token, never a codeless address
    /// (fix round 4), and 0 on a Feed listing.
    function test_underlyingShapeChecked() public {
        IRegistry.Listing memory l = _poolListing(address(0xA1));
        l.underlying = l.coin;
        _expectListingMismatch(l);
        l = _poolListing(address(0xA2));
        l.underlying = address(0xB0B);
        vm.etch(address(0xB0B), hex"00");
        vm.prank(TIMELOCK);
        registry.blockCoin(address(0xB0B));
        _expectListingMismatch(l);
        // fix round 4 (re-review governance Low): an underlying with no code, as the factory refuses it
        l = _poolListing(address(0xA4));
        l.underlying = address(0xD0D);
        _expectListingMismatch(l);
        (EACProxyMock proxy, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        IRegistry.Listing memory lf = _feedListing(address(0xA3), address(proxy), id);
        lf.underlying = address(0xC0C);
        _expectListingMismatch(lf);
    }

    // ───────────────────────────── C3a C2: a re-pinned route ─────────────────────────────

    /// C3a C2 on the ETH route: pinning another pool closes every market on the replaced pool to mints and makes each
    /// retirable (exits never read the Registry), siblings on the pinned pool stay open, another coin's markets never
    /// move, a registration on the replaced pool is refused while the pin stands (it would be born closed), a pin of 0
    /// closes nothing (what nobody retired reopens), and pinning the old pool again closes the new pool's markets.
    function test_pinPoolClosesTheReplacedPoolsMarkets() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p1 = _pool(address(c), 10_000, 0);
        (address a1,,) = _listPool(address(c), 10_000);
        (address a2,,) = _listPool(address(c), 10_000);
        ProbeTokenMock y = _coin("YCOIN");
        _pool(address(y), 10_000, 0);
        (address other,,) = _listPool(address(y), 10_000);
        V3PoolMock p2 = _pool(address(c), 500, 0);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(p2));
        _assertGate(a1, false);
        _assertGate(a2, false);
        assertTrue(registry.isRetired(a1) && registry.isRetired(a2), "the replaced pool's markets are retirable");
        _assertGate(other, true);
        (address b1,,) = _listPool(address(c), 500);
        (address b2,,) = _listPool(address(c), 500);
        assertEq(IMarketApi(b1).config().source, address(p2));
        _assertGate(b1, true);
        _assertGate(b2, true);
        assertFalse(registry.isRetired(b1) || registry.isRetired(b2), "siblings on the pinned pool stay open");
        IRegistry.Listing memory l = _poolListing(address(0xE1));
        (l.coin, l.listingKey, l.source) = (address(c), ListingLib.coinKey(address(c)), address(p1));
        _expectListingMismatch(l);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(0));
        _assertGate(a1, true);
        _assertGate(a2, true);
        _assertGate(b1, true);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(p1));
        _assertGate(a1, true);
        _assertGate(b1, false);
        _assertGate(b2, false);
        _assertGate(other, true);
    }

    /// A pin set before any listing closes nothing: the first listing lands on the pin and is open.
    function test_pinBeforeAnyListingClosesNothing() public {
        ProbeTokenMock c = _coin("FRESH");
        _pool(address(c), 10_000, 0);
        V3PoolMock p2 = _pool(address(c), 500, 0);
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(p2));
        (address m,,) = _listPool(address(c), 500);
        assertEq(IMarketApi(m).config().source, address(p2));
        _assertGate(m, true);
        assertFalse(registry.isRetired(m));
    }

    /// The ETH route is one route across versions (WETH V3 and native-ETH v4): pinning it to a pool oracle closes the
    /// coin's V3 markets while a V4 market on the oracle is open, and pinning the V3 pool back closes the V4 one.
    function test_pinClosesAcrossTheSharedEthRoute() public {
        ProbeTokenMock c = _coin("BOTH");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        (address v3m,,) = _listPool(address(c), 10_000);
        address oracle = address(0x04AC1E); // a stand-in pool oracle: the stub registers what it is handed
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), oracle);
        _assertGate(v3m, false);
        IRegistry.Listing memory l = _poolListing(address(0xE7));
        (l.kind, l.coin, l.listingKey, l.source, l.quote) =
        (IMarket.MarketKind.V4, address(c), ListingLib.coinKey(address(c)), oracle, address(0));
        stub.register(l);
        _assertGate(address(0xE7), true);
        assertEq(registry.coinPool(address(c)), oracle, "one binding for both versions");
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(p));
        _assertGate(v3m, true);
        _assertGate(address(0xE7), false);
        assertTrue(registry.isRetired(address(0xE7)));
    }

    // ───────────────────────────── C3a C4: successors keep the quote routes ─────────────────────────────

    /// C3a C4: a successor inherits the quote routes as it inherits the ETH route: the binding (its first USDG
    /// listing keeps the route's pool though a second tier exists), the pin (a re-pin made before it took over
    /// stands) and the listed coins (a wrapper of a coin listed only in USDG stays refused).
    function test_successorInheritsTheQuoteRoutes() public {
        ProbeTokenMock usdg = _coin("USDG");
        vm.prank(TIMELOCK);
        registry.setQuote(address(usdg), true);
        ProbeTokenMock c = _coin("CASHCAT");
        V3PoolMock qp = _qpool(address(c), address(usdg), 10_000);
        vm.prank(LISTER);
        factory.createQuoteMarket{value: SEED}(address(c), address(usdg), 10_000, _salt(), _salt());
        ProbeTokenMock d = _coin("PINNED");
        _qpool(address(d), address(usdg), 10_000);
        V3PoolMock dp = _qpool(address(d), address(usdg), 3000);
        vm.prank(TIMELOCK);
        registry.pinQuotePool(address(d), address(usdg), address(dp));
        (Registry next, MarketFactory f2) = _successor();
        vm.prank(TIMELOCK);
        next.setQuote(address(usdg), true);
        assertEq(next.coinPoolFor(address(c), address(usdg)), address(qp), "the inherited binding");
        assertEq(next.pinnedPoolFor(address(d), address(usdg)), address(dp), "the inherited pin");
        assertTrue(next.listed(address(c)), "listed in a quote only, in the predecessor");
        _qpool(address(c), address(usdg), 3000);
        (address pool_, bool designated) = f2.canonicalQuotePool(address(c), address(usdg), 3000);
        assertEq(pool_, address(qp));
        assertTrue(designated);
        vm.prank(LISTER);
        (address m2,,) = f2.createQuoteMarket{value: SEED}(address(d), address(usdg), 3000, _salt(), _salt());
        assertEq(IMarketApi(m2).config().source, address(dp));
        _assertColdGateFits(next, m2);
        ProbeTokenMock w = _coin("wCASHCAT");
        w.setAddress(IWrappedToken.asset.selector, address(c));
        _pool(address(w), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(w), address(c)));
        f2.createPoolMarket{value: SEED}(address(w), 10_000, _salt(), _salt());
    }

    /// A successor's gate reads the predecessor's block flag and pin (two calls); cold, it stays well inside the
    /// Market's 60,000 GATE_GAS.
    function _assertColdGateFits(Registry next, address m) internal {
        vm.cool(address(next));
        vm.cool(address(registry));
        uint256 g = gasleft();
        (bool open,) = next.mintGate(m);
        uint256 used = g - gasleft();
        assertTrue(open);
        assertLt(used, 45_000, "inside GATE_GAS with room");
    }

    /// A (coin, quote) pool with one stored pair.
    function _qpool(address coin, address quote, uint24 fee) internal returns (V3PoolMock p) {
        p = V3PoolMock(v3.createPool(coin, quote, fee, 0));
        p.increaseObservationCardinalityNext(2);
        vm.warp(block.timestamp + 1);
        p.touch();
        vm.warp(block.timestamp + 1);
    }

    function _successor() internal returns (Registry next, MarketFactory f2) {
        next = _newRegistry(address(registry));
        IMarketApi impl2 = _impl(address(next), BURN_VAULT, 1e14);
        f2 = new MarketFactory(1, address(next), address(impl2), address(v3), address(weth), address(stocks), SEED);
        vm.startPrank(TIMELOCK);
        next.addVersion(address(f2));
        registry.sunsetVersion(1);
        registry.sunsetVersion(2);
        vm.stopPrank();
    }

    /// VF2-5: a market's Registry may have at most 3 predecessors (core.md §6.3, the mainnet runbook's section 11.1). Each level adds cold predecessor reads to the walks
    /// (about 6.3k gas, 9.5k for a wrapper coin, whose underlying is walked too). A cold gate read at depth 0 to 3, with
    /// or without a pin at the root and with or without a wrapper coin's underlying, stays under the Market's GATE_GAS
    /// (60,000): at most 54,351 when measured, at depth 3 for a wrapper coin. At depth 4 that read takes 63,811, so the
    /// gate runs out of gas and the market's mints close (fail closed).
    function test_successorDepthThreeStaysUnderTheGateGas() public {
        uint256 worst;
        for (uint256 d; d <= 3; ++d) {
            for (uint256 v; v < 4; ++v) {
                uint256 snap = vm.snapshotState();
                uint256 used = _gateGasAt(d, v & 1 == 1, v & 2 == 2);
                vm.revertToState(snap);
                if (used > worst) worst = used;
            }
        }
        assertLt(worst, GATE_GAS - 5_000, "depth 3: the gate stays under GATE_GAS");
        assertGt(_gateGasAt(4, true, true), GATE_GAS, "depth 4 can pass it: 3 is the most");
    }

    /// The Market's GATE_GAS: the gas its mint-gate try-staticcall gets.
    uint256 internal constant GATE_GAS = 60_000;

    /// The gas of one cold mintGate read through `depth` successor Registries (0: the root itself), the market listed on
    /// the last; `pin` pins the coin's pool at the root, `wrapped` gives the coin an underlying.
    function _gateGasAt(uint256 depth, bool pin, bool wrapped) internal returns (uint256 used) {
        ProbeTokenMock c = _coin("DEEP");
        ProbeTokenMock u = _coin("UNDER");
        if (pin) {
            vm.prank(TIMELOCK);
            registry.pinPool(address(c), address(0x9001));
        }
        Registry[] memory chain = new Registry[](depth + 1);
        chain[0] = registry;
        for (uint256 i = 1; i <= depth; ++i) {
            chain[i] = _newRegistry(address(chain[i - 1]));
        }
        Registry last = chain[depth];
        RegistrarStub st = stub;
        if (depth > 0) {
            vm.startPrank(TIMELOCK);
            registry.sunsetVersion(1);
            registry.sunsetVersion(2);
            vm.stopPrank();
            st = new RegistrarStub(
                address(last), 1, address(weth), address(_impl(address(last), BURN_VAULT, 1e14)), SEED
            );
            vm.prank(TIMELOCK);
            last.addVersion(address(st));
        }
        IRegistry.Listing memory l = _poolListing(address(0xE9));
        (l.coin, l.listingKey, l.source) = (address(c), ListingLib.coinKey(address(c)), address(0x9001));
        if (wrapped) l.underlying = address(u);
        st.register(l);
        for (uint256 i; i <= depth; ++i) {
            vm.cool(address(chain[i]));
        }
        vm.cool(address(c));
        vm.cool(address(u));
        uint256 g = gasleft();
        (bool open,) = last.mintGate(address(0xE9));
        used = g - gasleft();
        assertTrue(open);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _assertGate(address m, bool expected) internal view {
        (bool open, uint256 mm) = registry.mintGate(m);
        assertEq(open, expected);
        assertEq(mm, registry.minMint());
    }

    function _poolListing(address m) internal returns (IRegistry.Listing memory l) {
        ProbeTokenMock c = _coin("PEPE");
        l = IRegistry.Listing({
            market: m,
            kind: IMarket.MarketKind.Pool,
            listingKey: ListingLib.coinKey(address(c)),
            source: address(0x9001),
            coin: address(c),
            feedId: bytes32(0),
            upToken: address(new ProbeTokenMock()),
            downToken: address(new ProbeTokenMock()),
            lister: LISTER,
            underlying: address(0),
            quote: address(weth)
        });
    }

    function _feedListing(address m, address source, bytes32 id) internal returns (IRegistry.Listing memory l) {
        l = IRegistry.Listing({
            market: m,
            kind: IMarket.MarketKind.Feed,
            listingKey: id,
            source: source,
            coin: address(0),
            feedId: id,
            upToken: address(new ProbeTokenMock()),
            downToken: address(new ProbeTokenMock()),
            lister: LISTER,
            underlying: address(0),
            quote: address(0)
        });
    }

    function _expectListingMismatch(IRegistry.Listing memory l) internal {
        vm.expectRevert(abi.encodeWithSelector(IRegistry.FactoryMismatch.selector, address(stub)));
        stub.register(l);
    }

    function _expectFactoryMismatch(RegistrarStub s) internal {
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.FactoryMismatch.selector, address(s)));
        registry.addVersion(address(s));
    }

    function _expectBadFeed(bytes32 id, IRegistry.Feed memory f) internal {
        vm.prank(TIMELOCK);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.BadFeed.selector, id));
        registry.setFeed(id, f);
    }
}
