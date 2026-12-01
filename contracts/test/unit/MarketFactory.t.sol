// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {MarketFactory} from "../../src/core/MarketFactory.sol";
import {FactoryBase} from "../../src/core/FactoryBase.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {SideTokenClones} from "../../src/core/lib/SideTokenClones.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IUniswapV3PoolOracle, IStock, ILaunchedCoin, IWrappedToken} from "../../src/interfaces/IExternal.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ProbeTokenMock, StockFactoryMock, EACProxyMock} from "../mocks/ListingMocks.sol";
import {ListingFixture} from "../utils/ListingFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice A canonical-looking pool (a getPool result) that tries to list again from inside the cardinality raise.
contract ReentrantPool {
    MarketFactory internal f;
    address internal coin;

    function arm(MarketFactory f_, address coin_) external {
        f = f_;
        coin = coin_;
    }

    function slot0() external pure returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, 0, 0, 1, 1, 0, false);
    }

    function increaseObservationCardinalityNext(uint16) external {
        f.createPoolMarket{value: 0}(coin, 10_000, bytes32(uint256(9001)), bytes32(uint256(9002)));
    }
}

/// core.md v2 §6.1, §6.2 and §6.4 with the real P1.2 Market: the listing refusals (I24, unit level), the
/// canonical pool, the cardinality raise, the seed, the clones and their names, the clone args, the event, and any
/// number of markets per coin and feed across versions, each at its own addresses (I23). V2F-04 (wrappers) and V2F-05
/// (several tiers need a pin) are covered here.
contract MarketFactoryTest is ListingFixture {
    bytes4 internal constant SYMBOL = bytes4(keccak256("symbol()"));
    bytes32 internal constant MKR = "MKR";

    // ───────────────────────────── construction and views ─────────────────────────────

    function test_constructorRejectsZeroArgs() public {
        vm.expectRevert(FactoryBase.BadParams.selector);
        new MarketFactory(0, address(registry), address(impl), address(v3), address(weth), address(stocks), SEED);
        vm.expectRevert(FactoryBase.BadParams.selector);
        new MarketFactory(1, address(0), address(impl), address(v3), address(weth), address(stocks), SEED);
        vm.expectRevert(FactoryBase.BadParams.selector);
        new MarketFactory(1, address(registry), address(impl), address(v3), address(weth), address(0), SEED);
        vm.expectRevert(FactoryBase.BadParams.selector);
        new MarketFactory(1, address(registry), address(impl), address(v3), address(weth), address(stocks), 0);
        // the V3 factory and the stock factory come both or neither (Elysium: neither)
        vm.expectRevert(FactoryBase.BadParams.selector);
        new MarketFactory(1, address(registry), address(impl), address(0), address(weth), address(stocks), SEED);
        MarketFactory none =
            new MarketFactory(1, address(registry), address(impl), address(0), address(weth), address(0), SEED);
        assertEq(none.v3Factory(), address(0));
        assertEq(none.stockFactory(), address(0));
    }

    /// With no V3 factory (Elysium, docs/decisions.md "Markets") both pool listers refuse, the selectors kept:
    /// createPoolMarket with NoPool, and createQuoteMarket with NoPool too once its quote is listable (before that,
    /// QuoteNotListable), whatever pools the coin has.
    function test_noV3FactoryRefusesEveryPoolListing() public {
        MarketFactory none =
            new MarketFactory(1, address(registry), address(impl), address(0), address(weth), address(0), SEED);
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        ProbeTokenMock usdx = _coin("USDX");
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        none.createPoolMarket{value: SEED}(address(c), 10_000, a, b);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.QuoteNotListable.selector, address(usdx)));
        none.createQuoteMarket{value: SEED}(address(c), address(usdx), 10_000, a, b);
        vm.prank(TIMELOCK);
        registry.setQuote(address(usdx), true);
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        none.createQuoteMarket{value: SEED}(address(c), address(usdx), 10_000, a, b);
    }

    function test_views() public view {
        assertEq(factory.version(), 1);
        assertEq(factory.registry(), address(registry));
        assertEq(factory.marketImpl(), address(impl));
        assertEq(factory.v3Factory(), address(v3));
        assertEq(factory.weth(), address(weth));
        assertEq(factory.stockFactory(), address(stocks));
        assertEq(factory.seedWei(), SEED);
        assertEq(factory.minCardinality(), 1024);
        // the side-token implementation is the factory's own, locked at construction
        assertEq(ISideToken(factory.sideImpl()).factory(), address(factory));
        assertEq(ISideToken(factory.sideImpl()).market(), address(1));
        assertEq(factory.sideTokenInitCodeHash(), SideTokenClones.initCodeHash(factory.sideImpl()));
    }

    function test_externalSelectorsPinned() public pure {
        assertEq(IWrappedToken.asset.selector, bytes4(0x38d52e0f));
        assertEq(IWrappedToken.underlying.selector, bytes4(0x6f307dc3));
        assertEq(IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, bytes4(0xb16a19de));
        assertEq(IFactoryBase.WrappedCoin.selector, bytes4(keccak256("WrappedCoin(address,address)")));
    }

    // ───────────────────────────── refusals (I24) ─────────────────────────────

    function test_versionNotLive() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 100);
        MarketFactory unadded =
            new MarketFactory(2, address(registry), address(impl), address(v3), address(weth), address(stocks), SEED);
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.VersionNotLive.selector);
        unadded.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        vm.prank(TIMELOCK);
        registry.sunsetVersion(1);
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.VersionNotLive.selector);
        factory.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
    }

    function test_seedMustBeExact() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 100);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.BadSeed.selector, SEED + 1, SEED));
        factory.createPoolMarket{value: SEED + 1}(address(c), 10_000, _salt(), _salt());
    }

    function test_wethRefused() public {
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.BadCoin.selector, address(weth)));
        factory.createPoolMarket{value: SEED}(address(weth), 500, _salt(), _salt());
    }

    function test_codelessCoinRefused() public {
        address eoa = address(0xE0A);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.BadCoin.selector, eoa));
        factory.createPoolMarket{value: SEED}(eoa, 500, _salt(), _salt());
    }

    function test_blockedCoinRefused() public {
        ProbeTokenMock usdg = _coin("USDG");
        _pool(address(usdg), 500, 0);
        vm.prank(TIMELOCK);
        registry.blockCoin(address(usdg));
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(usdg)));
        factory.createPoolMarket{value: SEED}(address(usdg), 500, _salt(), _salt());
    }

    function test_stockTokenRefused() public {
        ProbeTokenMock nvda = _coin("NVDA");
        bytes32 uid = keccak256("NVDA");
        nvda.setWord(IStock.uid.selector, uint256(uid));
        stocks.setToken(uid, address(nvda));
        _pool(address(nvda), 3000, 0);
        assertTrue(factory.isStockToken(address(nvda)));
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.StockToken.selector, address(nvda)));
        factory.createPoolMarket{value: SEED}(address(nvda), 3000, _salt(), _salt());
    }

    /// Once a coin answers uid(), a StockFactory reply that is missing, short or not an address counts as a stock
    /// token; a coin that does not answer uid() with one word is not one; a copycat whose uid maps elsewhere lists.
    function test_stockCheckFailsClosed() public {
        ProbeTokenMock c = _coin("NVDA");
        bytes32 uid = keccak256("NVDA");
        assertFalse(factory.isStockToken(address(c)), "no uid()");
        c.setRaw(IStock.uid.selector, abi.encode(uid, uid));
        assertFalse(factory.isStockToken(address(c)), "a two-word uid()");
        c.setWord(IStock.uid.selector, uint256(uid));
        stocks.setToken(uid, address(0xd060));
        assertFalse(factory.isStockToken(address(c)), "a copycat: the uid names another token");
        stocks.setFault(StockFactoryMock.Fault.Revert);
        assertTrue(factory.isStockToken(address(c)), "StockFactory reverts");
        stocks.setFault(StockFactoryMock.Fault.Short);
        assertTrue(factory.isStockToken(address(c)), "short reply");
        stocks.setFault(StockFactoryMock.Fault.Dirty);
        assertTrue(factory.isStockToken(address(c)), "dirty word");
        stocks.setFault(StockFactoryMock.Fault.BurnGas);
        assertTrue(factory.isStockToken(address(c)), "out of gas inside");
        stocks.setFault(StockFactoryMock.Fault.None);
        c.setMode(IStock.uid.selector, ProbeTokenMock.Mode.BurnGas);
        assertFalse(factory.isStockToken(address(c)), "a uid() that burns its gas answers nothing");
    }

    function test_copycatStockTokenLists() public {
        ProbeTokenMock c = _coin("NVDA");
        bytes32 uid = keccak256("NVDA");
        c.setWord(IStock.uid.selector, uint256(uid));
        stocks.setToken(uid, address(0xd060));
        _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        assertTrue(registry.isMarket(m));
    }

    function test_sideTokenRefusedAsCoin() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (, address up, address down) = _listPool(address(c), 10_000);
        assertTrue(registry.coinBlocked(up));
        assertTrue(registry.coinBlocked(down));
        // someone opens an UP_PEPE/WETH pool: it can never list
        v3.createPool(up, address(weth), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, up));
        factory.createPoolMarket{value: SEED}(up, 10_000, _salt(), _salt());
    }

    /// Fix round 4 (epochs, core.md §5.12): a market's later epochs' side tokens are deployed by the market itself, so
    /// no Registry block covers them, and the Market writes nothing to the Registry when it rolls. The factory refuses
    /// any token whose market() is a market registered here (or in a predecessor): a real epoch-1 token is refused as
    /// a coin and as a wrapper's underlying; a token that merely claims a registered market is refused the same way;
    /// one naming an unregistered address still lists.
    function test_laterEpochSideTokenRefusedAsCoinAndAsUnderlying() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        address t1 = _rollSide(m, p, IMarket.Side.Up);
        assertEq(ISideToken(t1).market(), m);
        assertFalse(registry.coinBlocked(t1), "the roll wrote nothing to the Registry");
        v3.createPool(t1, address(weth), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, t1));
        factory.createPoolMarket{value: SEED}(t1, 10_000, _salt(), _salt());
        // a vault of it
        ProbeTokenMock w = _coin("vUP1");
        w.setAddress(IWrappedToken.asset.selector, t1);
        _pool(address(w), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(w), t1));
        factory.createPoolMarket{value: SEED}(address(w), 10_000, _salt(), _salt());
        // a token that only claims the market
        ProbeTokenMock fake = _coin("FAKE");
        fake.setAddress(ISideToken.market.selector, m);
        _pool(address(fake), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(fake)));
        factory.createPoolMarket{value: SEED}(address(fake), 10_000, _salt(), _salt());
        // market() naming an unregistered address is no side token
        ProbeTokenMock other = _coin("OTHER");
        other.setAddress(ISideToken.market.selector, makeAddr("notAMarket"));
        _pool(address(other), 10_000, 0);
        (address m2,,) = _listPool(address(other), 10_000);
        assertTrue(registry.isMarket(m2));
    }

    /// P1 follow-up (round-4 governance Low): the factory records the markets it creates, and only those may bind a
    /// clone of its SideToken implementation to themselves (an epoch roll). Anyone else's clone of the verified
    /// implementation stays unbound, so no lookalike can mint; a listed market's real roll still binds.
    function test_onlyTheFactorysMarketsBindTheirEpochTokens() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        (address m,,) = _listPool(address(c), 10_000);
        assertTrue(factory.isMarket(m), "the factory created it");
        address stranger = makeAddr("lookalike");
        assertFalse(factory.isMarket(stranger));
        address clone = LibClone.clone(factory.sideImpl());
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ISideToken.OnlyFactory.selector, stranger));
        ISideToken(clone).initialize(stranger, 0, "Sagitta PEPE UP", "PEPEUP");
        address t1 = _rollSide(m, p, IMarket.Side.Up);
        assertEq(ISideToken(t1).market(), m, "the market's own roll binds its token");
    }

    // ───────────────────────────── wrappers (V2F-04) ─────────────────────────────

    /// Fix round 4 (re-review governance Low): the review's two PoCs (lg4 LG4CodelessUnderlying) inverted. An
    /// underlying with no code is refused: it would pass every check before anything exists there (here the predicted
    /// address of a future side token, which the wrapper's deployer could later block at will by listing with that
    /// salt, closing and retiring the wrapper's markets with no governance action), and whatever is deployed there
    /// later would never be checked. A native-ETH wrapper naming the 0xEeee sentinel is refused the same way.
    function test_codelessUnderlyingRefused() public {
        bytes32 s = bytes32(uint256(0xBEEF));
        address future = factory.predictSideToken(s);
        assertEq(future.code.length, 0);
        ProbeTokenMock w = _coin("RUGME");
        w.setAddress(IWrappedToken.asset.selector, future);
        _pool(address(w), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(w), future));
        factory.createPoolMarket{value: SEED}(address(w), 10_000, _salt(), _salt());
        address eth = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
        ProbeTokenMock n = _coin("wETHx");
        n.setAddress(IWrappedToken.asset.selector, eth);
        _pool(address(n), 500, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(n), eth));
        factory.createPoolMarket{value: SEED}(address(n), 500, _salt(), _salt());
        // the same names through the other two getters
        ProbeTokenMock u = _coin("cRUG");
        u.setAddress(IWrappedToken.underlying.selector, future);
        _pool(address(u), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(u), future));
        factory.createPoolMarket{value: SEED}(address(u), 10_000, _salt(), _salt());
    }

    function test_wrapperOfWethRefused() public {
        ProbeTokenMock w = _coin("wWETH");
        w.setAddress(IWrappedToken.asset.selector, address(weth));
        _pool(address(w), 500, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(w), address(weth)));
        factory.createPoolMarket{value: SEED}(address(w), 500, _salt(), _salt());
    }

    function test_wrapperOfBlockedCoinRefused() public {
        ProbeTokenMock usdc = _coin("USDC");
        vm.prank(TIMELOCK);
        registry.blockCoin(address(usdc));
        ProbeTokenMock aUsdc = _coin("aUSDC");
        aUsdc.setAddress(IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, address(usdc));
        _pool(address(aUsdc), 500, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(aUsdc), address(usdc)));
        factory.createPoolMarket{value: SEED}(address(aUsdc), 500, _salt(), _salt());
    }

    function test_wrapperOfStockTokenRefused() public {
        ProbeTokenMock nvda = _coin("NVDA");
        bytes32 uid = keccak256("NVDA");
        nvda.setWord(IStock.uid.selector, uint256(uid));
        stocks.setToken(uid, address(nvda));
        ProbeTokenMock wNvda = _coin("wNVDA");
        wNvda.setAddress(IWrappedToken.underlying.selector, address(nvda));
        _pool(address(wNvda), 3000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(wNvda), address(nvda)));
        factory.createPoolMarket{value: SEED}(address(wNvda), 3000, _salt(), _salt());
    }

    function test_wrapperOfListedCoinRefused() public {
        ProbeTokenMock pepe = _coin("PEPE");
        _pool(address(pepe), 10_000, 0);
        _listPool(address(pepe), 10_000);
        ProbeTokenMock vault = _coin("vPEPE");
        vault.setAddress(IWrappedToken.asset.selector, address(pepe));
        _pool(address(vault), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(vault), address(pepe)));
        factory.createPoolMarket{value: SEED}(address(vault), 10_000, _salt(), _salt());
    }

    /// A wrapper of a coin nobody listed lists (the residual the keeper alerts on), and malformed probe replies,
    /// self-references and reverts are ignored.
    function test_wrapperProbeIgnoresUnlistedAndMalformed() public {
        ProbeTokenMock pepe = _coin("PEPE");
        ProbeTokenMock vault = _coin("vPEPE");
        vault.setAddress(IWrappedToken.asset.selector, address(pepe));
        vault.setRaw(IWrappedToken.underlying.selector, abi.encode(address(weth), uint256(1)));
        vault.setWord(IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, (uint256(1) << 160) | uint160(address(weth)));
        _pool(address(vault), 10_000, 0);
        (address m,,) = _listPool(address(vault), 10_000);
        assertTrue(registry.isMarket(m));
        ProbeTokenMock selfie = _coin("SELF");
        selfie.setAddress(IWrappedToken.asset.selector, address(selfie));
        selfie.setMode(IWrappedToken.underlying.selector, ProbeTokenMock.Mode.Revert);
        selfie.setMode(IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, ProbeTokenMock.Mode.BurnGas);
        _pool(address(selfie), 10_000, 0);
        (m,,) = _listPool(address(selfie), 10_000);
        assertTrue(registry.isMarket(m));
    }

    /// Fix round 3 (governance Medium): the review's PoC (ListGovPoC.t.sol::test_poc_nestedVaultOfSideTokenLists)
    /// inverted. A vault of a vault of a Sagitta side token lists no longer: the walk stops at one hop and refuses
    /// past it.
    function test_nestedVaultOfSideTokenRefused() public {
        ProbeTokenMock pepe = _coin("PEPE");
        _pool(address(pepe), 10_000, 0);
        (, address upPepe,) = _listPool(address(pepe), 10_000);
        ProbeTokenMock v1 = _coin("vUP");
        v1.setAddress(IWrappedToken.asset.selector, upPepe);
        _pool(address(v1), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(v1), upPepe));
        factory.createPoolMarket{value: SEED}(address(v1), 10_000, _salt(), _salt());
        ProbeTokenMock v2 = _coin("vvUP");
        v2.setAddress(IWrappedToken.asset.selector, address(v1));
        _pool(address(v2), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(v2), address(v1)));
        factory.createPoolMarket{value: SEED}(address(v2), 10_000, _salt(), _salt());
    }

    /// The review's second PoC (test_poc_nestedWrapperOfWethStockAndListedCoinList) inverted: a wrapper of a WETH
    /// wrapper, of a stock-token wrapper (any getter), of a blocked coin's wrapper, and of a listed coin's wrapper.
    function test_nestedWrappersOfWethStockBlockedAndListedRefused() public {
        ProbeTokenMock w1 = _coin("wWETH");
        w1.setAddress(IWrappedToken.asset.selector, address(weth));
        _expectNested("wwWETH", IWrappedToken.asset.selector, address(w1), 500);

        ProbeTokenMock nvda = _coin("NVDA");
        bytes32 uid = keccak256("NVDA");
        nvda.setWord(IStock.uid.selector, uint256(uid));
        stocks.setToken(uid, address(nvda));
        ProbeTokenMock s1 = _coin("wNVDA");
        s1.setAddress(IWrappedToken.underlying.selector, address(nvda));
        _expectNested("wwNVDA", IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, address(s1), 3000);

        ProbeTokenMock usdg = _coin("USDG");
        vm.prank(TIMELOCK);
        registry.blockCoin(address(usdg));
        ProbeTokenMock b1 = _coin("sUSDG");
        b1.setAddress(IWrappedToken.asset.selector, address(usdg));
        _expectNested("ssUSDG", IWrappedToken.underlying.selector, address(b1), 3000);

        ProbeTokenMock pepe = _coin("PEPE");
        _pool(address(pepe), 10_000, 0);
        _listPool(address(pepe), 10_000);
        ProbeTokenMock l1 = _coin("vPEPE");
        l1.setAddress(IWrappedToken.asset.selector, address(pepe));
        _expectNested("vvPEPE", IWrappedToken.asset.selector, address(l1), 10_000);
    }

    /// Two and three hops over a coin nothing refuses: the one-hop wrapper lists (the §6.4 residual), the two- and
    /// three-hop ones never do, before or after the inner wrapper lists.
    function test_twoAndThreeHopChainsRefusedEvenOverAnUnrefusedCoin() public {
        ProbeTokenMock pepe = _coin("PEPE");
        ProbeTokenMock v1 = _coin("v1");
        v1.setAddress(IWrappedToken.asset.selector, address(pepe));
        ProbeTokenMock v2 = _coin("v2");
        v2.setAddress(IWrappedToken.asset.selector, address(v1));
        ProbeTokenMock v3 = _coin("v3");
        v3.setAddress(IWrappedToken.underlying.selector, address(v2));
        _pool(address(v2), 10_000, 0);
        _pool(address(v3), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(v2), address(v1)));
        factory.createPoolMarket{value: SEED}(address(v2), 10_000, _salt(), _salt());
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(v3), address(v2)));
        factory.createPoolMarket{value: SEED}(address(v3), 10_000, _salt(), _salt());
        _pool(address(v1), 10_000, 0);
        (address m1,,) = _listPool(address(v1), 10_000);
        assertEq(registry.record(m1).listing.underlying, address(pepe), "the one hop is kept in the record");
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(v2), address(v1)));
        factory.createPoolMarket{value: SEED}(address(v2), 10_000, _salt(), _salt());
    }

    /// A coin whose getters name two different underlyings is refused; the same one twice is one underlying.
    function test_wrapperNamingTwoUnderlyingsRefused() public {
        ProbeTokenMock a = _coin("A");
        ProbeTokenMock b = _coin("B");
        ProbeTokenMock w = _coin("wAB");
        w.setAddress(IWrappedToken.asset.selector, address(a));
        w.setAddress(IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, address(b));
        _pool(address(w), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(w), address(a)));
        factory.createPoolMarket{value: SEED}(address(w), 10_000, _salt(), _salt());
        w.setAddress(IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector, address(a));
        (address m,,) = _listPool(address(w), 10_000);
        assertEq(registry.record(m).listing.underlying, address(a));
    }

    /// The underlying a wrapper named at its listing is kept in its record, so a later block of the underlying (O-9: it
    /// gains a feed; R5-02: a protocol contract buys it) closes and retires the wrapper's markets with no keeper batch
    /// entry for the wrapper; a plain coin's record keeps none.
    function test_laterBlockOfTheUnderlyingClosesTheWrapperMarket() public {
        ProbeTokenMock pepe = _coin("PEPE");
        ProbeTokenMock vault = _coin("vPEPE");
        vault.setAddress(IWrappedToken.asset.selector, address(pepe));
        _pool(address(vault), 10_000, 0);
        (address m,,) = _listPool(address(vault), 10_000);
        assertEq(registry.record(m).listing.underlying, address(pepe));
        (bool open,) = registry.mintGate(m);
        assertTrue(open);
        assertFalse(registry.isRetired(m));
        vm.prank(TIMELOCK);
        registry.blockCoin(address(pepe));
        (open,) = registry.mintGate(m);
        assertFalse(open, "the underlying's block closes the wrapper's market");
        assertTrue(registry.isRetired(m));
        IMarketApi(m).retire();
        assertEq(uint8(IMarketApi(m).status()), uint8(IMarket.Status.Sunset));
        _pool(address(pepe), 10_000, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(pepe)));
        factory.createPoolMarket{value: SEED}(address(pepe), 10_000, _salt(), _salt());
        ProbeTokenMock plain = _coin("PLAIN");
        _pool(address(plain), 10_000, 0);
        (address p,,) = _listPool(address(plain), 10_000);
        assertEq(registry.record(p).listing.underlying, address(0));
    }

    function _expectNested(string memory sym, bytes4 getter, address inner, uint24 fee) internal {
        ProbeTokenMock outer = _coin(sym);
        outer.setAddress(getter, inner);
        _pool(address(outer), fee, 0);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(outer), inner));
        factory.createPoolMarket{value: SEED}(address(outer), fee, _salt(), _salt());
    }

    // ───────────────────────────── the canonical pool ─────────────────────────────

    /// The coin's only standard-tier WETH pool lists undesignated; a fee outside the four tiers never does.
    function test_onlyTierPoolListsUndesignated() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 3000, 0);
        (address pool, bool designated) = factory.canonicalPool(address(c), 3000);
        assertEq(pool, address(p));
        assertFalse(designated);
        (pool,) = factory.canonicalPool(address(c), 500);
        assertEq(pool, address(0), "no pool on the named tier");
        v3.setPool(address(c), address(weth), 2500, address(p));
        (pool,) = factory.canonicalPool(address(c), 2500);
        assertEq(pool, address(0), "not a standard tier");
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        factory.createPoolMarket{value: SEED}(address(c), 2500, _salt(), _salt());
    }

    function test_ponsCoinMustUseLiquidityPool() public {
        ProbeTokenMock pons = _coin("PONS");
        V3PoolMock launch = _pool(address(pons), 10_000, 0);
        V3PoolMock other = _pool(address(pons), 3000, 0);
        pons.setAddress(ILaunchedCoin.liquidityPool.selector, address(launch));
        (address pool, bool designated) = factory.canonicalPool(address(pons), 3000);
        assertEq(pool, address(launch));
        assertTrue(designated);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.NotCanonical.selector, address(launch)));
        factory.createPoolMarket{value: SEED}(address(pons), 3000, _salt(), _salt());
        (address m,,) = _listPool(address(pons), 10_000);
        assertEq(IMarketApi(m).config().source, address(launch));
        assertTrue(address(other) != address(launch));
    }

    /// A liquidityPool() answer that is not one of the coin's tier pools designates nothing.
    function test_liquidityPoolNotATierPoolIsIgnored() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        c.setAddress(ILaunchedCoin.liquidityPool.selector, address(0xBAD));
        (address pool, bool designated) = factory.canonicalPool(address(c), 10_000);
        assertEq(pool, address(p));
        assertFalse(designated);
    }

    function test_pinBindsAndBadPinFailsClosed() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock a = _pool(address(c), 10_000, 0);
        V3PoolMock b = _pool(address(c), 500, 0);
        c.setAddress(ILaunchedCoin.liquidityPool.selector, address(a));
        // a pin outranks liquidityPool()
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(b));
        (address pool, bool designated) = factory.canonicalPool(address(c), 10_000);
        assertEq(pool, address(b));
        assertTrue(designated);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.NotCanonical.selector, address(b)));
        factory.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        // a pin that is not a tier pool of this coin closes the coin entirely
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(0xBAD));
        (pool, designated) = factory.canonicalPool(address(c), 10_000);
        assertEq(pool, address(0));
        assertTrue(designated);
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        factory.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        // clearing the pin restores liquidityPool()
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(0));
        (address m,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(m).config().source, address(a));
    }

    /// V2F-05: an undesignated coin with pools on two tiers lists only after a pin, and a griefer's createPool on a
    /// second tier blocks a coin that has not listed yet until then.
    function test_secondTierPoolNeedsPin() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock real = _pool(address(c), 10_000, 0);
        (address pool,) = factory.canonicalPool(address(c), 10_000);
        assertEq(pool, address(real));
        // the griefer's cheap second tier (uninitialized pools count too)
        v3.createPool(address(c), address(weth), 100, 0);
        (pool,) = factory.canonicalPool(address(c), 10_000);
        assertEq(pool, address(0));
        vm.prank(LISTER);
        vm.expectRevert(IFactoryBase.NoPool.selector);
        factory.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(real));
        (address m,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(m).config().source, address(real));
    }

    // ───────────────────────────── cardinality and seed ─────────────────────────────

    function test_listingRaisesCardinality() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        assertEq(p.cardinalityNext(), 2);
        _listPool(address(c), 10_000);
        assertEq(p.cardinalityNext(), 1024);
    }

    function test_listingSkipsRaiseAtMinCardinality() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        p.increaseObservationCardinalityNext(1024);
        vm.expectCall(
            address(p), abi.encodeWithSelector(IUniswapV3PoolOracle.increaseObservationCardinalityNext.selector), 0
        );
        _listPool(address(c), 10_000);
    }

    /// A pool with one observation has no reading: the listing reverts after the raise (which reverts with it), and
    /// lists once the lister has raised it directly and the pool has written again.
    function test_listingRefusesNoReading() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = V3PoolMock(v3.createPool(address(c), address(weth), 10_000, 0));
        vm.prank(LISTER);
        vm.expectRevert(IMarket.NoReading.selector);
        factory.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
        assertEq(p.cardinalityNext(), 1, "the raise reverted with the listing");
        p.increaseObservationCardinalityNext(1024);
        vm.warp(block.timestamp + 1);
        p.swap(50);
        vm.warp(block.timestamp + 1);
        (address m,,) = _listPool(address(c), 10_000);
        // the first reading is T_end of the older write's second: the tick before the swap
        assertEq(IMarketApi(m).state().lastTickWad, 0);
        assertGt(IMarketApi(m).state().lastObs, 0, "seeded");
        assertEq(m.balance, SEED);
        assertEq(address(factory).balance, 0, "the factory keeps nothing");
    }

    function test_reentrantPoolCannotRelist() public {
        ProbeTokenMock c = _coin("PEPE");
        ReentrantPool p = new ReentrantPool();
        v3.setPool(address(c), address(weth), 10_000, address(p));
        p.arm(factory, address(c));
        vm.prank(LISTER);
        vm.expectRevert(ReentrancyGuardTransient.Reentrancy.selector);
        factory.createPoolMarket{value: SEED}(address(c), 10_000, _salt(), _salt());
    }

    // ───────────────────────────── clones, args and names ─────────────────────────────

    function test_cloneArgsMatchCoreLayout() public {
        vm.prank(TIMELOCK);
        registry.setRedeemParams(IRegistry.RedeemParams({minRedeem: 7e13, execBountyCap: 1e14, pushStipend: 60_000}));
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        (address m, address up, address down) = _listPool(address(c), 10_000);
        bytes memory a = LibClone.argsOnClone(m);
        assertEq(a.length, MarketArgs.LENGTH);
        IMarket.Config memory cfg = IMarketApi(m).config();
        assertEq(cfg.factory, address(factory));
        assertEq(cfg.source, address(p));
        assertEq(cfg.upToken, up);
        assertEq(cfg.downToken, down);
        assertEq(cfg.coin, address(c));
        assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.Pool));
        assertEq(cfg.upOnRise, address(c) < address(weth));
        assertEq(uint8(cfg.feedClass), 0);
        assertEq(cfg.minRedeem, 7e13);
        assertEq(cfg.execBountyCap, 1e14);
        assertEq(cfg.pushStipend, 60_000);
        assertEq(cfg.version, 1);
        assertEq(keccak256(a), keccak256(MarketArgs.encode(cfg, 100)));
        assertEq(IMarketApi(m).leverage(), 100);
    }

    /// UP wins on a rising tick exactly when the coin is token0 (coin < WETH): both orders.
    function testFuzz_upOnRiseIsCoinIsToken0(bytes32 salt) public {
        ProbeTokenMock c = new ProbeTokenMock{salt: salt}();
        c.setSymbol("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        // crafted: cardinalityNext already at MIN_CARDINALITY, so no run pays the 22 M-gas raise
        p.setSlot0(p.index(), p.cardinality(), 1024);
        (address m,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(m).config().upOnRise, address(c) < address(weth));
    }

    /// The market's address is the clone of the implementation with these args at keccak256(listingKey, nonce), so
    /// the second market on a live coin (no freeze needed) lands at nonce 1's address.
    function test_marketAddressUsesKeyAndNonce() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        bytes32 key = ListingLib.coinKey(address(c));
        assertEq(registry.listingNonce(key), 0);
        (address m,,) = _listPool(address(c), 10_000);
        bytes32 salt = ListingLib.marketSalt(key, 0);
        assertEq(m, _predictMarket(LibClone.argsOnClone(m), salt));
        assertEq(registry.listingNonce(key), 1);
        (address m2,,) = _listPool(address(c), 10_000);
        assertEq(m2, _predictMarket(LibClone.argsOnClone(m2), ListingLib.marketSalt(key, 1)));
        assertEq(registry.listingNonce(key), 2);
        assertEq(uint8(IMarketApi(m).status()), uint8(IMarket.Status.Active));
    }

    function test_sideTokensNamedFromSanitizedSymbol() public {
        _assertNames("$PONS", "PONS");
        _assertNames("PEPE.e", "PEPEe");
        _assertNames(unicode"🐸", "COIN");
        _assertNames("", "COIN");
        _assertNames("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "ABCDEFGHIJKL");
    }

    /// A bytes32 symbol() (MKR style) reads as its null-terminated prefix; a coin with no symbol() is "COIN".
    function test_rawSymbolShapes() public {
        ProbeTokenMock c = new ProbeTokenMock();
        c.setRaw(SYMBOL, abi.encodePacked(MKR));
        _pool(address(c), 10_000, 0);
        (, address up,) = _listPool(address(c), 10_000);
        assertEq(ISideToken(up).symbol(), "MKRUP");
        ProbeTokenMock d = new ProbeTokenMock();
        _pool(address(d), 10_000, 0);
        (, up,) = _listPool(address(d), 10_000);
        assertEq(ISideToken(up).name(), "Sagitta COIN UP");
    }

    function test_listingSaltsAndPrediction() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        // a lister's own salt (its address in the first 20 bytes) and a salt anyone may use (20 zero bytes)
        bytes32 own = bytes32(uint256(uint160(LISTER)) << 96 | 7);
        bytes32 stock = bytes32(uint256(8));
        address predictedUp = factory.predictSideToken(own);
        address predictedDown = factory.predictSideToken(stock);
        vm.prank(LISTER);
        (, address up, address down) = factory.createPoolMarket{value: SEED}(address(c), 10_000, own, stock);
        assertEq(up, predictedUp);
        assertEq(down, predictedDown);
        // another lister cannot use LISTER's salt prefix
        ProbeTokenMock d = _coin("DOGE");
        _pool(address(d), 10_000, 0);
        address other = address(0x07E2);
        vm.deal(other, 1 ether);
        vm.prank(other);
        vm.expectRevert(LibClone.SaltDoesNotStartWith.selector);
        factory.createPoolMarket{value: SEED}(address(d), 10_000, bytes32(uint256(uint160(LISTER)) << 96 | 9), stock);
        // a used salt is taken
        vm.prank(other);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.SaltTaken.selector, stock, predictedDown));
        factory.createPoolMarket{value: SEED}(address(d), 10_000, bytes32(uint256(10)), stock);
        // the same salt twice in one listing
        vm.prank(other);
        bytes32 twice = bytes32(uint256(11));
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.SaltTaken.selector, twice, factory.predictSideToken(twice)));
        factory.createPoolMarket{value: SEED}(address(d), 10_000, twice, twice);
    }

    function test_sideTokensBoundToMarket() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m, address up, address down) = _listPool(address(c), 10_000);
        assertEq(ISideToken(up).market(), m);
        assertEq(ISideToken(down).market(), m);
        assertEq(ISideToken(up).side(), 0);
        assertEq(ISideToken(down).side(), 1);
        assertEq(ISideToken(up).factory(), address(factory));
        vm.expectRevert(ISideToken.AlreadyInitialized.selector);
        vm.prank(address(factory));
        ISideToken(up).initialize(address(this), 0, "x", "y");
    }

    function test_marketCreatedEvent() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        bytes32 a = bytes32(uint256(501));
        bytes32 b = bytes32(uint256(502));
        address up = factory.predictSideToken(a);
        address down = factory.predictSideToken(b);
        IFactoryBase.Created memory want;
        want.kind = IMarket.MarketKind.Pool;
        want.source = address(p);
        want.coin = address(c);
        want.listingKey = ListingLib.coinKey(address(c));
        want.upToken = up;
        want.downToken = down;
        want.upOnRise = address(c) < address(weth);
        want.quote = address(weth); // C3: the listing's quote term
        want.fee = 10_000;
        want.symbol = "PEPE";
        want.upName = "Sagitta PEPE UP";
        want.upSymbol = "PEPEUP";
        want.downName = "Sagitta PEPE DOWN";
        want.downSymbol = "PEPEDN";
        want.upSalt = a;
        want.downSalt = b;
        want.version = 1;
        want.lister = LISTER;
        vm.recordLogs();
        vm.prank(LISTER);
        (address m,,) = factory.createPoolMarket{value: SEED}(address(c), 10_000, a, b);
        bool seen;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(factory)) continue;
            assertEq(logs[i].topics[0], IFactoryBase.MarketCreated.selector);
            assertEq(logs[i].topics[1], bytes32(uint256(uint160(m))));
            assertEq(logs[i].topics[2], want.listingKey);
            assertEq(logs[i].topics[3], bytes32(uint256(uint160(address(p)))));
            assertEq(keccak256(logs[i].data), keccak256(abi.encode(want)));
            seen = true;
        }
        assertTrue(seen);
    }

    // ───────────────────────────── feeds ─────────────────────────────

    function test_feedListing() public {
        (EACProxyMock proxy, bytes32 id) = _feed("NVDA", IMarket.FeedClass.Equity24x5);
        (address m, address up, address down) = _listFeed(id);
        IMarket.Config memory cfg = IMarketApi(m).config();
        assertEq(cfg.source, address(proxy));
        assertEq(cfg.coin, address(0));
        assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.Feed));
        assertTrue(cfg.upOnRise);
        assertEq(uint8(cfg.feedClass), uint8(IMarket.FeedClass.Equity24x5));
        assertEq(ISideToken(up).name(), "Sagitta NVDA UP");
        assertEq(ISideToken(down).symbol(), "NVDADN");
        assertEq(registry.listingNonce(id), 1);
        IRegistry.MarketRecord memory r = registry.record(m);
        assertEq(r.listing.feedId, id);
        assertEq(r.listing.coin, address(0));
        assertEq(IMarketApi(m).state().cursor, uint48((uint256(1) << 32) | 1), "seeded at the latest round");
    }

    function test_feedNotListable() public {
        (EACProxyMock proxy, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        IRegistry.Feed memory f = _feedEntry(address(proxy), IMarket.FeedClass.Crypto, "ETH");
        f.listable = false;
        vm.prank(TIMELOCK);
        registry.setFeed(id, f);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.FeedNotListable.selector, id));
        factory.createFeedMarket{value: SEED}(id, _salt(), _salt());
        bytes32 unknown = ListingLib.feedId(address(0xFEED));
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IMarketFactory.FeedNotListable.selector, unknown));
        factory.createFeedMarket{value: SEED}(unknown, _salt(), _salt());
    }

    /// seed() refuses a feed whose latest valid round is MAX_WAIT old.
    function test_staleFeedRefusesNoReading() public {
        (, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        vm.warp(block.timestamp + 7 days);
        vm.prank(LISTER);
        vm.expectRevert(IMarket.NoReading.selector);
        factory.createFeedMarket{value: SEED}(id, _salt(), _salt());
    }

    // ───────────────────────────── many markets per coin and feed (I23) ─────────────────────────────

    /// Two and three markets on one coin's canonical pool, all live: each listing is its own clone with its own seed,
    /// side tokens and gate, priced from the same canonical pool. Fix round 3: the first listing's pool binds the
    /// coin, so a second fee tier created later neither blocks nor diverts the next listing (it stays on the bound
    /// pool; naming the new tier is NotCanonical), and only a re-pin, a 72 h governance choice, moves later listings
    /// (core.md §6.4, I24); the binding then follows the pin, even once the pin is cleared.
    function test_moreMarketsOnACoinUseItsCanonicalPool() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock a = _pool(address(c), 10_000, 0);
        (address m1, address up1, address down1) = _listPool(address(c), 10_000);
        (address m2, address up2, address down2) = _listPool(address(c), 10_000);
        (address m3,,) = _listPool(address(c), 10_000);
        assertTrue(m1 != m2 && m2 != m3 && m1 != m3, "distinct markets");
        assertTrue(up1 != up2 && down1 != down2, "distinct side tokens");
        assertEq(IMarketApi(m1).config().source, address(a));
        assertEq(IMarketApi(m2).config().source, address(a));
        assertEq(IMarketApi(m3).config().source, address(a));
        assertEq(m1.balance, SEED);
        assertEq(m2.balance, SEED, "each listing seeds its own pots");
        assertEq(registry.listingNonce(ListingLib.coinKey(address(c))), 3);
        for (uint256 i; i < 3; ++i) {
            (bool open,) = registry.mintGate([m1, m2, m3][i]);
            assertTrue(open);
        }
        _secondTierStaysBound(c, a, m1);
    }

    function _secondTierStaysBound(ProbeTokenMock c, V3PoolMock a, address m1) internal {
        // a second tier: the coin's markets stay on the bound pool, and the live markets are untouched
        V3PoolMock b = _pool(address(c), 500, 0);
        assertEq(registry.coinPool(address(c)), address(a));
        (address pool_, bool designated) = factory.canonicalPool(address(c), 500);
        assertEq(pool_, address(a));
        assertTrue(designated);
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.NotCanonical.selector, address(a)));
        factory.createPoolMarket{value: SEED}(address(c), 500, _salt(), _salt());
        (address m4,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(m4).config().source, address(a), "the binding keeps new markets on the same pool");
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(b));
        (address m5,,) = _listPool(address(c), 500);
        assertEq(IMarketApi(m5).config().source, address(b), "a re-pin moves only later listings");
        assertEq(IMarketApi(m1).config().source, address(a));
        assertEq(registry.coinPool(address(c)), address(b), "the binding follows the pin");
        vm.prank(TIMELOCK);
        registry.pinPool(address(c), address(0));
        (address m6,,) = _listPool(address(c), 500);
        assertEq(IMarketApi(m6).config().source, address(b), "and outlives it");
    }

    /// Fix round 3 (governance Low): the coin's liquidityPool() answer counts only for its first listing. The review's
    /// PoC (ListGovPoC.t.sol::test_poc_liquidityPoolDesignationDoesNotBindAcrossListings) inverted: the coin names the
    /// deep 1% pool, m1 lists there, the coin then names a thin 0.05% pool, and m2 still lists on the 1% pool.
    function test_liquidityPoolDesignationBindsAcrossListings() public {
        ProbeTokenMock c = _coin("MEME");
        V3PoolMock deep = _pool(address(c), 10_000, 0);
        V3PoolMock thin = _pool(address(c), 500, 0);
        c.setAddress(ILaunchedCoin.liquidityPool.selector, address(deep));
        (address m1,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(m1).config().source, address(deep));
        c.setAddress(ILaunchedCoin.liquidityPool.selector, address(thin));
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.NotCanonical.selector, address(deep)));
        factory.createPoolMarket{value: SEED}(address(c), 500, _salt(), _salt());
        (address m2,,) = _listPool(address(c), 10_000);
        assertEq(IMarketApi(m2).config().source, address(deep), "every market on the coin shares one pool");
    }

    /// Markets on one coin across versions: version 2 lists the coin while version 1's market is Active, and sunsetting
    /// version 1 closes only that market's gate.
    function test_marketsOnOneCoinAcrossVersions() public {
        ProbeTokenMock c = _coin("PEPE");
        _pool(address(c), 10_000, 0);
        (address m1,,) = _listPool(address(c), 10_000);
        MarketFactory v2 = _addVersion();
        (address m2,,) = _listPoolOn(v2, address(c), 10_000);
        assertTrue(m2 != m1);
        assertEq(registry.record(m2).version, 2);
        assertEq(registry.listingNonce(ListingLib.coinKey(address(c))), 2, "one nonce across versions");
        vm.prank(TIMELOCK);
        registry.sunsetVersion(1);
        IMarketApi(m1).retire();
        (bool open,) = registry.mintGate(m1);
        assertFalse(open);
        (open,) = registry.mintGate(m2);
        assertTrue(open, "version 2's market keeps its gate");
        assertEq(uint8(IMarketApi(m2).status()), uint8(IMarket.Status.Active));
    }

    /// A feed lists again and again: each listing is a new market with new side tokens on the same proxy.
    function test_feedListsAgainAtNewAddresses() public {
        (EACProxyMock proxy, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        (address m1, address up1,) = _listFeed(id);
        (address m2, address up2,) = _listFeed(id);
        assertTrue(m1 != m2 && up1 != up2);
        assertEq(IMarketApi(m1).config().source, address(proxy));
        assertEq(IMarketApi(m2).config().source, address(proxy));
        assertEq(registry.listingNonce(id), 2);
        _freeze(m1);
        (address m3,,) = _listFeed(id);
        assertTrue(m3 != m1 && m3 != m2);
        assertEq(uint8(IMarketApi(m2).status()), uint8(IMarket.Status.Active), "m1's freeze never reaches m2");
    }

    /// A second listing on a coin pays its own seed and nothing for the cardinality raise the first one made.
    function test_laterListingPaysNoRaise() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        _listPool(address(c), 10_000);
        assertEq(p.cardinalityNext(), 1024);
        vm.expectCall(
            address(p), abi.encodeWithSelector(IUniswapV3PoolOracle.increaseObservationCardinalityNext.selector), 0
        );
        (address m2,,) = _listPool(address(c), 10_000);
        assertEq(m2.balance, SEED);
        assertEq(address(factory).balance, 0);
    }

    // ───────────────────────────── gas (EIP-150) and cost ─────────────────────────────

    /// A probe starved below PROBE_GAS · 64/63 + CALL_RESERVE reverts InsufficientGas instead of answering wrongly.
    function test_starvedProbesRevert() public {
        ProbeTokenMock c = _coin("NVDA");
        c.setWord(IStock.uid.selector, uint256(keccak256("NVDA")));
        uint256 need = uint256(30_000) * 64 / 63 + 40_000;
        (bool ok, bytes memory ret) =
            address(factory).staticcall{gas: need - 1_000}(abi.encodeCall(factory.isStockToken, (address(c))));
        assertFalse(ok);
        // casting to 'bytes4' reads the revert selector on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IFactoryBase.InsufficientGas.selector);
        (ok, ret) =
            address(factory).staticcall{gas: need - 1_000}(abi.encodeCall(factory.canonicalPool, (address(c), 500)));
        assertFalse(ok);
        // casting to 'bytes4' reads the revert selector on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IFactoryBase.InsufficientGas.selector);
    }

    /// Gas for a Pool listing with the real Market, no cardinality raise, and a Feed listing: logged for the §13
    /// table (contracts/snapshots/Core.json has the snapshot).
    function test_gasPoolAndFeedListing() public {
        ProbeTokenMock c = _coin("PEPE");
        V3PoolMock p = _pool(address(c), 10_000, 0);
        p.increaseObservationCardinalityNext(1024);
        bytes32 a = _salt();
        bytes32 b = _salt();
        vm.prank(LISTER);
        uint256 g = gasleft();
        factory.createPoolMarket{value: SEED}(address(c), 10_000, a, b);
        emit log_named_uint("createPoolMarket gas (no cardinality raise)", g - gasleft());
        (, bytes32 id) = _feed("ETH", IMarket.FeedClass.Crypto);
        a = _salt();
        b = _salt();
        vm.prank(LISTER);
        g = gasleft();
        factory.createFeedMarket{value: SEED}(id, a, b);
        emit log_named_uint("createFeedMarket gas", g - gasleft());
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _predictMarket(bytes memory args, bytes32 salt) internal view returns (address) {
        bytes32 hash = keccak256(LibClone.initCode(address(impl), args));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(factory), salt, hash)))));
    }

    function _assertNames(string memory raw, string memory stem) internal {
        ProbeTokenMock c = _coin(raw);
        _pool(address(c), 10_000, 0);
        (, address up, address down) = _listPool(address(c), 10_000);
        assertEq(ISideToken(up).name(), string.concat("Sagitta ", stem, " UP"));
        assertEq(ISideToken(up).symbol(), string.concat(stem, "UP"));
        assertEq(ISideToken(down).name(), string.concat("Sagitta ", stem, " DOWN"));
        assertEq(ISideToken(down).symbol(), string.concat(stem, "DN"));
    }
}
