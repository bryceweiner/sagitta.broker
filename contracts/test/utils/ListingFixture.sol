// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Registry} from "../../src/core/Registry.sol";
import {MarketFactory} from "../../src/core/MarketFactory.sol";
import {SideToken} from "../../src/core/SideToken.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {MarketDriver} from "./MarketDriver.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "./MarketImpl.sol";
import {
    ProbeTokenMock,
    V3FactoryMock,
    StockFactoryMock,
    AccessControllerMock,
    RequestableAggregatorMock,
    EACProxyMock
} from "../mocks/ListingMocks.sol";

/// @notice A version-shaped stand-in that registers whatever listing a test hands it, so the Registry's own checks can
///         be tested apart from the factory's. It answers every view Registry.addVersion reads.
contract RegistrarStub {
    address public registry;
    uint16 public version;
    address public weth;
    address public marketImpl;
    address public sideImpl;
    uint256 public seedWei;

    constructor(address registry_, uint16 version_, address weth_, address marketImpl_, uint256 seedWei_) {
        registry = registry_;
        version = version_;
        weth = weth_;
        marketImpl = marketImpl_;
        seedWei = seedWei_;
        sideImpl = address(new SideToken());
    }

    function setSideImpl(address s) external {
        sideImpl = s;
    }

    function setWeth(address w) external {
        weth = w;
    }

    function setSeedWei(uint256 s) external {
        seedWei = s;
    }

    function register(IRegistry.Listing calldata l) external {
        IRegistry(registry).registerMarket(l);
    }
}

/// @notice Deploys a Registry, the real Market implementation (core.md §12 parameters), mock V3 and Robinhood
///         contracts and a version-1 MarketFactory, adds the version through the timelock and seals the Registry
///         (this fixture is its bootstrapper), as a deployment set up through the timelock does (core.md §2).
abstract contract ListingFixture is Test, MarketDriver {
    address internal constant TIMELOCK = address(0x7111E10C);
    address internal constant GUARDIAN = address(0x6A2D1A4);
    address internal constant BURN_VAULT = address(0xB022);
    address internal constant FEED_OWNER = address(0xC11A1);
    address internal constant LISTER = address(0x115732);
    uint256 internal constant DUST = 1e9;
    uint256 internal constant MIN_LIVE = 1e12;
    uint256 internal constant MIN_MINT_FLOOR_WEI = 1e14;
    uint256 internal constant SEED = 2 * DUST;
    uint256 internal constant T0 = 1_800_000_000;

    Registry internal registry;
    IMarketApi internal impl;
    V3FactoryMock internal v3;
    StockFactoryMock internal stocks;
    ProbeTokenMock internal weth;
    MarketFactory internal factory;
    AccessControllerMock internal requesterGate;
    uint256 internal saltNonce;

    function setUp() public virtual {
        vm.warp(T0);
        weth = new ProbeTokenMock();
        weth.setSymbol("WETH");
        registry = new Registry(TIMELOCK, address(weth), BURN_VAULT, FEED_OWNER, address(0), address(this));
        impl =
            deployMarket(address(registry), BURN_VAULT, address(weth), DUST, DUST, DUST, MIN_LIVE, MIN_MINT_FLOOR_WEI);
        v3 = new V3FactoryMock();
        stocks = new StockFactoryMock();
        factory =
            new MarketFactory(1, address(registry), address(impl), address(v3), address(weth), address(stocks), SEED);
        vm.startPrank(TIMELOCK);
        registry.addVersion(address(factory));
        registry.setGuardian(GUARDIAN);
        vm.stopPrank();
        // set up through the timelock, so sealed without a bootstrap (this fixture is the deployer)
        registry.seal();
        requesterGate = new AccessControllerMock(true);
        vm.deal(LISTER, 100 ether);
    }

    /// @notice A further Registry on this fixture's externals, sealed without a setup (set up through the timelock).
    function _newRegistry(address predecessor_) internal returns (Registry r) {
        r = new Registry(TIMELOCK, address(weth), BURN_VAULT, FEED_OWNER, predecessor_, address(this));
        r.seal();
    }

    // ───────────────────────────── coins and pools ─────────────────────────────

    function _coin(string memory sym) internal returns (ProbeTokenMock c) {
        c = new ProbeTokenMock();
        c.setSymbol(sym);
    }

    /// @notice A pool on `fee` with one stored pair (cardinality 2), so seed() has a reading.
    function _pool(address coin, uint24 fee, int24 tick) internal returns (V3PoolMock p) {
        p = V3PoolMock(v3.createPool(coin, address(weth), fee, tick));
        p.increaseObservationCardinalityNext(2);
        vm.warp(block.timestamp + 1);
        p.touch();
        vm.warp(block.timestamp + 1);
    }

    /// @notice A fresh zero-prefix salt: anyone may use it.
    function _salt() internal returns (bytes32) {
        return bytes32(++saltNonce);
    }

    function _listPool(address coin, uint24 fee) internal returns (address market, address up, address down) {
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        return factory.createPoolMarket{value: SEED}(coin, fee, a, b);
    }

    function _listPoolOn(MarketFactory f, address coin, uint24 fee)
        internal
        returns (address market, address up, address down)
    {
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        return f.createPoolMarket{value: SEED}(coin, fee, a, b);
    }

    // ───────────────────────────── feeds ─────────────────────────────

    /// @notice A Chainlink proxy owned by FEED_OWNER on one DualAggregator with a round observed 100 s ago.
    function _proxy() internal returns (EACProxyMock proxy, RequestableAggregatorMock agg) {
        agg = new RequestableAggregatorMock(8, address(requesterGate));
        agg.setRound(1, 2000e8, block.timestamp - 100, block.timestamp - 90);
        proxy = new EACProxyMock(FEED_OWNER);
        proxy.addPhase(address(agg));
    }

    function _feedEntry(address proxy, IMarket.FeedClass cls, string memory sym)
        internal
        pure
        returns (IRegistry.Feed memory)
    {
        // casting to 'bytes12' is safe because test symbols are at most 12 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        return IRegistry.Feed({proxy: proxy, feedClass: cls, listable: true, symbol: bytes12(bytes(sym))});
    }

    /// @notice An allowlisted, listable feed.
    function _feed(string memory sym, IMarket.FeedClass cls) internal returns (EACProxyMock proxy, bytes32 id) {
        (proxy,) = _proxy();
        id = ListingLib.feedId(address(proxy));
        vm.prank(TIMELOCK);
        registry.setFeed(id, _feedEntry(address(proxy), cls, sym));
    }

    function _listFeed(bytes32 id) internal returns (address market, address up, address down) {
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        return factory.createFeedMarket{value: SEED}(id, a, b);
    }

    // ───────────────────────────── governance ─────────────────────────────

    /// @notice A further factory version on the same Registry, added through the timelock.
    function _addVersion() internal returns (MarketFactory f) {
        uint16 next = registry.versionCount() + 1;
        f = new MarketFactory(next, address(registry), address(impl), address(v3), address(weth), address(stocks), SEED);
        vm.prank(TIMELOCK);
        registry.addVersion(address(f));
    }

    /// @notice The real D-67 freeze: sunset, retire(), a reading after the latch, a poke.
    function _freeze(address market) internal {
        _driveFrozen(market, TIMELOCK);
    }

    /// @notice Rolls `side` of a Pool market listed here to epoch 1 (fix round 4, core.md §5.12): the side is crafted
    ///         live at 1,000 units below the 2^127 bound (its storage only), then one mint matures on a fresh pair and
    ///         rolls it. Returns the epoch-1 token.
    function _rollSide(address market, V3PoolMock pool, IMarket.Side side) internal returns (address token) {
        uint256 si = uint8(side);
        vm.store(market, bytes32(si * 2), bytes32(uint256(1 ether) | ((SettleMath.MAX_SUPPLY - 1_000) << 96)));
        vm.deal(market, market.balance + 1 ether - DUST);
        (, uint256 minMint) = registry.mintGate(market);
        if (minMint < MIN_MINT_FLOOR_WEI) minMint = MIN_MINT_FLOOR_WEI;
        address minter = makeAddr("roller");
        vm.deal(minter, minMint);
        vm.prank(minter);
        IMarketApi(market).commitMint{value: minMint}(side, minter, address(0), address(0));
        vm.warp(block.timestamp + 1);
        pool.touch();
        vm.warp(block.timestamp + 1);
        pool.touch();
        IMarketApi(market).poke();
        uint256 e;
        (e, token) = IMarketApi(market).epoch(side);
        require(e == 1, "no roll");
    }

    /// @notice A real Market implementation with these parameters (core.md §12 unless overridden).
    function _impl(address registry_, address burnVault_, uint256 minMintFloor) internal returns (IMarketApi) {
        return deployMarket(registry_, burnVault_, address(weth), DUST, DUST, DUST, MIN_LIVE, minMintFloor);
    }
}
