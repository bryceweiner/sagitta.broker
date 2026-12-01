// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {MockBurnVault, MockRegistry, WethMock} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {SideTokenFactoryHarness} from "./SideTokenFactoryHarness.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {deployMarket} from "./MarketImpl.sol";

/// @notice Lists Pool and Feed markets the way the P1.3 factory will (core.md v2 §6.2 `_create`): two side-token
///         clones, one Market CWIA clone with MarketArgs, seed() with 2·DUST from the factory (this contract), then
///         the tokens' initialize. The Registry is MockRegistry (only mintGate and isRetired), the BurnVault a
///         receiving stub, the pool V3PoolMock and the feed MockChainlinkProxy. Parameters are core.md §12's.
abstract contract MarketFixture is Test {
    uint256 internal constant DUST = 1e9;
    uint256 internal constant V = 1e9;
    uint256 internal constant A = 1e9;
    uint256 internal constant MIN_LIVE = 1e12;
    uint256 internal constant MIN_MINT_FLOOR = 1e14;
    uint256 internal constant MIN_MINT = 1e15;
    uint96 internal constant MIN_REDEEM = 5e12;
    uint96 internal constant BOUNTY_CAP = 3e14;
    uint32 internal constant STIPEND = 50_000;
    uint256 internal constant MAX_WAIT = 7 days;
    uint256 internal constant FEED_LAG = 60;
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;
    address internal constant COIN = address(0xC0FFEE);

    IMarket.Side internal constant UP = IMarket.Side.Up;
    IMarket.Side internal constant DOWN = IMarket.Side.Down;

    MockRegistry internal registry;
    MockBurnVault internal burnVault;
    WethMock internal weth;
    IMarketApi internal impl;
    SideTokenFactoryHarness internal tokens;
    uint256 internal saltNonce;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal keeper = makeAddr("keeper");

    function _deployCore() internal {
        vm.warp(1_800_000_000);
        registry = new MockRegistry();
        burnVault = new MockBurnVault();
        weth = new WethMock();
        impl = deployMarket(address(registry), address(burnVault), address(weth), DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        tokens = new SideTokenFactoryHarness(address(0));
        for (uint256 i; i < 4; ++i) {
            vm.deal([alice, bob, carol, keeper][i], 1_000 ether);
        }
    }

    // ───────────────────────────── listings ─────────────────────────────

    /// @notice A V3 pool at `tick` holding a pair: a write at t - 1 and one at t, with `cardinality` slots.
    function _newPool(int24 tick, uint16 cardinality) internal returns (V3PoolMock pool) {
        pool = new V3PoolMock(tick);
        pool.increaseObservationCardinalityNext(cardinality);
        _warp(1);
        pool.touch();
    }

    function _config(IMarket.MarketKind kind, address source, bool upOnRise, IMarket.FeedClass cls)
        internal
        returns (IMarket.Config memory c)
    {
        c.factory = address(this);
        c.kind = kind;
        c.source = source;
        c.coin = kind != IMarket.MarketKind.Feed ? COIN : address(0);
        c.quote = kind == IMarket.MarketKind.Pool ? address(weth) : address(0);
        c.upToken = tokens.deploy(bytes32(++saltNonce));
        c.downToken = tokens.deploy(bytes32(++saltNonce));
        c.upOnRise = upOnRise;
        c.feedClass = cls;
        c.minRedeem = MIN_REDEEM;
        c.execBountyCap = BOUNTY_CAP;
        c.pushStipend = STIPEND;
        c.version = 1;
    }

    function _list(IMarket.Config memory c, uint16 lev) internal returns (IMarketApi m) {
        m = IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, lev)));
        m.seed{value: 2 * DUST}();
        tokens.initialize(c.upToken, address(m), 0, "Sagitta X UP", "XUP");
        tokens.initialize(c.downToken, address(m), 1, "Sagitta X DOWN", "XDN");
    }

    function _listPool(V3PoolMock pool, bool upOnRise) internal returns (IMarketApi) {
        return _list(_config(IMarket.MarketKind.Pool, address(pool), upOnRise, IMarket.FeedClass.Crypto), 100);
    }

    /// @notice A feed with one round of `answer` (8 decimals) observed now.
    function _newFeed(int256 answer) internal returns (MockChainlinkProxy proxy, MockAggregator agg) {
        agg = new MockAggregator(8);
        proxy = new MockChainlinkProxy();
        proxy.addPhase(address(agg));
        agg.setRound(1, answer, block.timestamp, block.timestamp);
    }

    function _listFeed(MockChainlinkProxy proxy, IMarket.FeedClass cls) internal returns (IMarketApi) {
        return _list(_config(IMarket.MarketKind.Feed, address(proxy), true, cls), 100);
    }

    // ───────────────────────────── actions ─────────────────────────────

    function _warp(uint256 dt) internal {
        vm.warp(block.timestamp + dt);
    }

    function _mint(IMarketApi m, address who, IMarket.Side side, uint256 value) internal returns (uint256 id) {
        vm.prank(who);
        id = m.commitMint{value: value}(side, who, address(0), address(0));
    }

    function _redeem(IMarketApi m, address who, IMarket.Side side, uint256 shares) internal returns (uint256 id) {
        vm.prank(who);
        id = m.commitRedeem(side, shares, who, address(0));
    }

    function _exec(IMarketApi m) internal returns (IMarket.Progress memory p) {
        vm.prank(keeper);
        p = m.execute(64, keeper);
    }

    /// @notice A write at the next second that moves the pool to `tick` (the swap writes the pre-swap tick, so the
    ///         pair it starts reads `tick`), then a plain write a second later: one maturing pair reading `tick`.
    function _pair(V3PoolMock pool, int24 tick) internal {
        _warp(1);
        pool.swap(tick);
        pool.touch();
        _warp(1);
        pool.touch();
    }

    /// @notice `who`'s balance of the side's current-epoch token (fix round 4: epoch 0's until the side rolls).
    function _shares(IMarketApi m, IMarket.Side side, address who) internal view returns (uint256) {
        return _token(m, side).balanceOf(who);
    }

    /// @notice The side's current-epoch token.
    function _token(IMarketApi m, IMarket.Side side) internal view returns (ISideToken) {
        (, address t) = m.epoch(side);
        return ISideToken(t);
    }

    /// @notice I3 with epochs: supply is the current token's total supply plus the last closed epoch's claim.
    function _supplyMirrors(IMarketApi m, IMarket.Side side) internal view returns (bool) {
        IMarket.State memory st = m.state();
        (uint256 e, address t) = m.epoch(side);
        uint256 claim = e == 0 ? 0 : m.epochInfo(side, e - 1).claim;
        uint256 supply = side == UP ? st.upSupply : st.downSupply;
        return supply == ISideToken(t).totalSupply() + claim;
    }

    /// @notice Both sides live: alice mints UP, bob mints DOWN, both executed at the next pair.
    function _openBoth(IMarketApi m, V3PoolMock pool, uint256 each) internal {
        _mint(m, alice, UP, each);
        _mint(m, bob, DOWN, each);
        (, int24 t,,,,,) = _slot0Tick(pool);
        _pair(pool, t);
        _exec(m);
    }

    /// @dev The pool's live tick for tests (never what the Market reads).
    function _slot0Tick(V3PoolMock pool) internal view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, pool.liveTick(), 0, 0, 0, 0, false);
    }

    function _solvent(IMarketApi m) internal view returns (bool) {
        return address(m).balance >= m.liabilities();
    }
}
