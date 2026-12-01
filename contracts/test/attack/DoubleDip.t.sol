// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IStock, IWrappedToken} from "../../src/interfaces/IExternal.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ProbeTokenMock, RequestableAggregatorMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice (b) as the owner narrowed it (2026-11-04), on the real stack. One move may pay in several markets on one
///         coin, pool or feed, each from its own pots: every market is its own clone with its own seed, pots, escrow,
///         owed and accrued ETH, and nothing one market does reaches another (I23). What stays refused is double
///         dipping across pricing sources (I24): side tokens, stock tokens, feed-priced tokens, wrappers of listed
///         coins and WETH never become pool-priced coins.
contract DoubleDipTest is CoreFixture {
    uint256 internal constant DUST = 1e9;
    uint256 internal constant LEVERAGE = 100;

    function setUp() public {
        _deployStack();
    }

    // ───────────────────────────── several markets on one pool or feed ─────────────────────────────

    /// Listing a coin again and again gives new, distinct addresses: three markets on one pool, each its own clone,
    /// side tokens and seed, at its own listing nonce.
    function test_listingAgainGivesNewAddresses() public {
        (IMarketApi a,, ProbeTokenMock coin) = _poolMarket("XCOIN", 0, 1024);
        IMarketApi b = _listPool(address(coin));
        IMarketApi c = _listPool(address(coin));
        IMarketApi[3] memory ms = [a, b, c];
        for (uint256 i; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                assertTrue(address(ms[i]) != address(ms[j]), "distinct markets");
                assertTrue(ms[i].config().upToken != ms[j].config().upToken, "distinct UP tokens");
                assertTrue(ms[i].config().downToken != ms[j].config().downToken, "distinct DOWN tokens");
            }
            assertEq(ms[i].config().source, a.config().source, "one canonical pool");
            assertEq(address(ms[i]).balance, 2 * DUST, "each seeded on its own");
        }
        assertEq(core.registry.listingNonce(ListingLib.coinKey(address(coin))), 3);
    }

    /// One held push pays in each of three markets on one pool, each from its own pots: every market's loser pays
    /// exactly lossPayment(its own loser pot, keep), no ETH crosses between markets, and a market on another coin and a
    /// feed market see nothing.
    function test_heldPushPaysEachMarketFromItsOwnPots() public {
        (IMarketApi[3] memory ms, V3PoolMock px) = _threeOpenOnOnePool();
        (IMarketApi y, IMarketApi f) = _bystanders();
        bytes32 fy = _funds(y);
        bytes32 ff = _funds(f);
        IMarket.State[3] memory s0;
        for (uint256 i; i < 3; ++i) {
            s0[i] = ms[i].state();
        }
        // the push, held across the end of a second, then reverted
        _warp(2);
        px.swap(300);
        _warp(1);
        px.swap(0);
        uint256[3] memory paid;
        for (uint256 i; i < 3; ++i) {
            ms[i].poke();
            paid[i] = _assertPaidFromOwnPots(ms[i], s0[i]);
        }
        assertTrue(paid[0] != paid[1] && paid[1] != paid[2], "each pays from its own pots");
        y.poke();
        f.poke();
        assertEq(_funds(y), fy, "another coin's market moved nothing");
        assertEq(_funds(f), ff, "the feed market moved nothing");
    }

    /// Three markets listed on one coin's pool, each opened with its own sizes and filled at the same pair.
    function _threeOpenOnOnePool() internal returns (IMarketApi[3] memory ms, V3PoolMock px) {
        ProbeTokenMock coin;
        (ms[0], px, coin) = _poolMarket("XCOIN", 0, 1024);
        ms[1] = _listPool(address(coin));
        ms[2] = _listPool(address(coin));
        uint256[3] memory ups = [uint256(1 ether), 3 ether, 0.2 ether];
        uint256[3] memory downs = [uint256(1 ether), 0.4 ether, 2 ether];
        for (uint256 i; i < 3; ++i) {
            _mint(ms[i], alice, UP, ups[i]);
            _mint(ms[i], bob, DOWN, downs[i]);
        }
        _pair(px, 0);
        for (uint256 i; i < 3; ++i) {
            _exec(ms[i]);
            assertTrue(ms[i].isLive(UP) && ms[i].isLive(DOWN));
        }
    }

    /// An open market on another coin and an open ETH/USD market.
    function _bystanders() internal returns (IMarketApi y, IMarketApi f) {
        V3PoolMock py;
        (y, py,) = _poolMarket("YCOIN", 0, 1024);
        _openPool(y, py, 1 ether);
        (, RequestableAggregatorMock agg, bytes32 id) = _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        f = _listFeed(id);
        _mint(f, alice, UP, 1 ether);
        _mint(f, bob, DOWN, 1 ether);
        _round(agg, 3001e8, 61);
        _exec(f);
    }

    /// Two markets on one feed: one round pays in both, each from its own pots, and nothing in another feed's market.
    /// Listing the feed again gives new, distinct addresses.
    function test_feedRoundPaysEachMarketOnTheFeedFromItsOwnPots() public {
        (, RequestableAggregatorMock aggE, bytes32 idE) = _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        (, RequestableAggregatorMock aggN, bytes32 idN) = _allowFeed("NVDA", IMarket.FeedClass.Equity24x5, 200e8);
        aggE.setRound(aggE.latestRound() + 1, 3000e8, block.timestamp, block.timestamp);
        IMarketApi e1 = _listFeed(idE);
        IMarketApi e2 = _listFeed(idE);
        IMarketApi fn = _listFeed(idN);
        assertTrue(address(e1) != address(e2) && e1.config().upToken != e2.config().upToken);
        assertEq(core.registry.listingNonce(idE), 2);
        _mint(e1, alice, UP, 1 ether);
        _mint(e1, bob, DOWN, 1 ether);
        _mint(e2, alice, UP, 0.25 ether);
        _mint(e2, bob, DOWN, 4 ether);
        _mint(fn, alice, UP, 1 ether);
        _mint(fn, bob, DOWN, 1 ether);
        _warp(61);
        aggE.setRound(aggE.latestRound() + 1, 3001e8, block.timestamp, block.timestamp);
        aggN.setRound(aggN.latestRound() + 1, 201e8, block.timestamp, block.timestamp);
        _exec(e1);
        _exec(e2);
        _exec(fn);
        bytes32 before = _funds(fn);
        IMarket.State memory s1 = e1.state();
        IMarket.State memory s2 = e2.state();
        _round(aggE, 3100e8, 60);
        e1.poke();
        e2.poke();
        fn.poke();
        (, int256 tick) = FeedMath.tickWad(3100e8, 8);
        assertEq(e1.state().lastTickWad, tick);
        uint256 p1 = _assertPaidFromOwnPots(e1, s1);
        uint256 p2 = _assertPaidFromOwnPots(e2, s2);
        assertTrue(p1 != p2 && p1 > 0 && p2 > 0, "each pays from its own pots");
        assertEq(_funds(fn), before, "an ETH/USD round pays nothing in the NVDA market");
        assertTrue(_solvent(e1) && _solvent(e2) && _solvent(fn));
    }

    // ───────────────────────────── isolation (I23) ─────────────────────────────

    /// Draining, retiring and freezing one of three markets on a pool leaves the other two exactly as they would be
    /// had it never been touched: the same pool writes and clock either way, then the others' pending tickets execute,
    /// every holder exits and claims, and their NAVs, payouts, credits and books are compared.
    function test_drainRetireFreezeOfOneMarketReachesNoOther() public {
        (IMarketApi a, V3PoolMock pool, ProbeTokenMock coin) = _poolMarket("XCOIN", 0, 1024);
        IMarketApi b = _listPool(address(coin));
        IMarketApi c = _listPool(address(coin));
        _mint(a, alice, UP, 1 ether);
        _mint(a, bob, DOWN, 1 ether);
        _mint(b, alice, UP, 2 ether);
        _mint(b, bob, DOWN, 0.5 ether);
        _mint(c, carol, UP, 0.3 ether);
        _mint(c, alice, DOWN, 0.7 ether);
        _pair(pool, 0);
        _exec(a);
        _exec(b);
        _exec(c);
        _pair(pool, 40);
        a.poke();
        b.poke();
        c.poke();
        // tickets waiting in b and c while a is drained and frozen
        _mint(b, carol, DOWN, 0.2 ether);
        _redeem(c, carol, UP, _shares(c, UP, carol) / 2);
        uint256 snap = vm.snapshotState();
        bytes32 touched = _poolOthersAfter(a, pool, b, c, true);
        vm.revertToState(snap);
        bytes32 untouched = _poolOthersAfter(a, pool, b, c, false);
        assertEq(touched, untouched, "a's drain, retirement and freeze reach no other market");
    }

    /// The same on one feed: retiring and freezing one of two markets on ETH/USD leaves the other unchanged.
    function test_retireFreezeOfOneFeedMarketReachesNoOther() public {
        (, RequestableAggregatorMock agg, bytes32 id) = _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        IMarketApi f1 = _listFeed(id);
        IMarketApi f2 = _listFeed(id);
        _mint(f1, alice, UP, 1 ether);
        _mint(f1, bob, DOWN, 1 ether);
        _mint(f2, alice, UP, 0.6 ether);
        _mint(f2, bob, DOWN, 1.5 ether);
        _round(agg, 3001e8, 61);
        _exec(f1);
        _exec(f2);
        _round(agg, 3030e8, 60);
        f1.poke();
        f2.poke();
        _mint(f2, carol, DOWN, 0.2 ether);
        uint256 snap = vm.snapshotState();
        bytes32 touched = _feedOtherAfter(f1, agg, f2, true);
        vm.revertToState(snap);
        bytes32 untouched = _feedOtherAfter(f1, agg, f2, false);
        assertEq(touched, untouched, "f1's retirement and freeze reach no other market on the feed");
    }

    /// A quarantined mint (owed to its refundTo) and stuck redeem shares in one market on a pool leave the other market
    /// on that pool exactly as it would be without them.
    function test_quarantineAndStuckSharesReachNoOtherMarket() public {
        (IMarketApi a, V3PoolMock pool, ProbeTokenMock coin) = _poolMarket("XCOIN", 0, 1024);
        IMarketApi b = _listPool(address(coin));
        _mint(a, alice, UP, 1 ether);
        _mint(a, bob, DOWN, 1 ether);
        _mint(b, alice, UP, 1 ether);
        _mint(b, bob, DOWN, 1 ether);
        _pair(pool, 0);
        _exec(a);
        _exec(b);
        uint256 snap = vm.snapshotState();
        bytes32 faulty = _afterFaultIn(a, pool, b, true);
        vm.revertToState(snap);
        bytes32 clean = _afterFaultIn(a, pool, b, false);
        assertEq(faulty, clean, "a's quarantine and stuck shares reach no other market");
    }

    // ───────────────────────────── refusals across pricing sources (I24) ─────────────────────────────

    /// Tokens whose price already pays elsewhere never list as coins: a side token, a feed-priced token, a stock
    /// token, a wrapper of a listed coin, and WETH.
    function test_feedBackedAndSideTokensNeverPoolPriced() public {
        (IMarketApi x,, ProbeTokenMock coin) = _poolMarket("XCOIN", 0, 1024);
        address up = x.config().upToken;
        _pool(up, 0, 2);
        ProbeTokenMock usdc = _coin("USDC");
        _pool(address(usdc), 0, 2);
        _govern1(abi.encodeCall(IRegistry.blockCoin, (address(usdc))));
        ProbeTokenMock stock = _coin("NVDA");
        _pool(address(stock), 0, 2);
        stock.setWord(IStock.uid.selector, uint256(keccak256("NVDA")));
        stocks.setToken(keccak256("NVDA"), address(stock));
        ProbeTokenMock wrapper = _coin("wXCOIN");
        _pool(address(wrapper), 0, 2);
        wrapper.setAddress(IWrappedToken.asset.selector, address(coin));
        uint256 seed = core.factory.seedWei();
        vm.startPrank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, up));
        core.factory.createPoolMarket{value: seed}(up, 10_000, _salt(), _salt());
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(usdc)));
        core.factory.createPoolMarket{value: seed}(address(usdc), 10_000, _salt(), _salt());
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.StockToken.selector, address(stock)));
        core.factory.createPoolMarket{value: seed}(address(stock), 10_000, _salt(), _salt());
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.WrappedCoin.selector, address(wrapper), address(coin)));
        core.factory.createPoolMarket{value: seed}(address(wrapper), 10_000, _salt(), _salt());
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.BadCoin.selector, address(weth)));
        core.factory.createPoolMarket{value: seed}(address(weth), 10_000, _salt(), _salt());
        vm.stopPrank();
        // a second market on the coin changes none of these refusals, and its side tokens are blocked too
        IMarketApi x2 = _listPool(address(coin));
        assertTrue(core.registry.coinBlocked(x2.config().upToken) && core.registry.coinBlocked(x2.config().downToken));
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// The last poke applied one reading: the loser paid exactly lossPayment(its own pot before, keep), the winner got
    /// exactly that, supplies and the market's balance did not move. Returns the payment.
    function _assertPaidFromOwnPots(IMarketApi m, IMarket.State memory s0) internal view returns (uint256 paid) {
        IMarket.State memory s1 = m.state();
        int256 du = s1.lastTickWad - s0.lastTickWad;
        uint256 move = uint256(du < 0 ? -du : du);
        bool upWins = (du > 0) == m.config().upOnRise;
        paid = KeepMath.lossPayment(upWins ? s0.downPot : s0.upPot, KeepMath.keepWad(LEVERAGE, move), DUST);
        assertGt(paid, 0, "the move paid");
        if (upWins) {
            assertEq(s1.upPot, s0.upPot + paid, "winner gains the loser's payment");
            assertEq(s1.downPot, s0.downPot - paid, "loser pays from its own pot");
        } else {
            assertEq(s1.downPot, s0.downPot + paid, "winner gains the loser's payment");
            assertEq(s1.upPot, s0.upPot - paid, "loser pays from its own pot");
        }
        assertEq(s1.upSupply, s0.upSupply);
        assertEq(s1.downSupply, s0.downSupply);
        assertEq(s1.escrow, s0.escrow);
        assertTrue(_solvent(m));
    }

    /// The same pool writes and clock either way; with `act`, a's holders redeem everything, the timelock sunsets a,
    /// retire() and the freeze reading freeze it, and its fees go to the BurnVault. Then b's and c's pending tickets
    /// execute, every holder of b and c exits and claims, and the keeper claims its bounties there.
    function _poolOthersAfter(IMarketApi a, V3PoolMock pool, IMarketApi b, IMarketApi c, bool act)
        internal
        returns (bytes32)
    {
        if (act) {
            _redeem(a, alice, UP, _shares(a, UP, alice));
            _redeem(a, bob, DOWN, _shares(a, DOWN, bob));
        }
        _pair(pool, -25);
        if (act) {
            _exec(a);
            _govern1(abi.encodeCall(IRegistry.sunsetMarket, (address(a))));
            a.retire();
        } else {
            _warp(core.timelock.getMinDelay());
        }
        _pair(pool, 10);
        if (act) {
            a.poke();
            assertEq(uint8(a.status()), uint8(IMarket.Status.Frozen));
            a.collectFees();
            assertTrue(_solvent(a));
        }
        return _exitAll(_pair2(b, c), pool);
    }

    function _pair2(IMarketApi b, IMarketApi c) internal pure returns (IMarketApi[] memory ms) {
        ms = new IMarketApi[](2);
        ms[0] = b;
        ms[1] = c;
    }

    /// The same rounds and clock either way; with `act`, f1's holders redeem, the timelock sunsets f1, retire() and the
    /// round after the latch freeze it. Then f2's pending ticket executes and every holder of f2 exits and claims.
    function _feedOtherAfter(IMarketApi f1, RequestableAggregatorMock agg, IMarketApi f2, bool act)
        internal
        returns (bytes32)
    {
        if (act) {
            _redeem(f1, alice, UP, _shares(f1, UP, alice));
            _redeem(f1, bob, DOWN, _shares(f1, DOWN, bob) / 2);
        }
        _round(agg, 2990e8, 61);
        if (act) {
            _exec(f1);
            _govern1(abi.encodeCall(IRegistry.sunsetMarket, (address(f1))));
            f1.retire();
        } else {
            _warp(core.timelock.getMinDelay());
        }
        _round(agg, 3005e8, 61);
        if (act) {
            f1.poke();
            assertEq(uint8(f1.status()), uint8(IMarket.Status.Frozen));
            // the frozen market's last holder still exits at the frozen NAV
            _redeem(f1, bob, DOWN, _shares(f1, DOWN, bob));
            _exec(f1);
            assertTrue(_solvent(f1));
        }
        IMarketApi[] memory ms = new IMarketApi[](1);
        ms[0] = f2;
        return _exitAllFeed(ms, agg);
    }

    /// With `fault`, a's UP mint and DOWN burn revert: carol's mint in a is quarantined (owed to her) and bob's
    /// redeem in a leaves its shares stuck for reclaim. b gets the same tickets either way.
    function _afterFaultIn(IMarketApi a, V3PoolMock pool, IMarketApi b, bool fault) internal returns (bytes32) {
        if (fault) {
            vm.mockCallRevert(a.config().upToken, abi.encodeWithSelector(ISideToken.mint.selector), "stuck");
            vm.mockCallRevert(a.config().downToken, abi.encodeWithSelector(ISideToken.burn.selector), "stuck");
        }
        _mint(a, carol, UP, 0.5 ether);
        uint256 rid = _redeem(a, bob, DOWN, _shares(a, DOWN, bob) / 2);
        _mint(b, carol, UP, 0.5 ether);
        _redeem(b, bob, DOWN, _shares(b, DOWN, bob) / 2);
        _pair(pool, 20);
        _exec(a);
        if (fault) {
            assertEq(a.owed(carol), 0.5 ether, "the quarantined mint is owed to its refundTo");
            (address to,, uint256 stuckShares,) = a.stuckReturn(rid);
            assertEq(to, bob);
            assertGt(stuckShares, 0, "the redeem's shares are stuck for reclaim");
            vm.clearMockedCalls();
            a.reclaim(rid);
        }
        assertTrue(_solvent(a));
        IMarketApi[] memory ms = new IMarketApi[](1);
        ms[0] = b;
        return _exitAll(ms, pool);
    }

    /// Executes whatever waits in `ms`, then every holder (alice, bob, carol) redeems all its shares, the next pair
    /// matures them, and every holder and the keeper claims. Returns a digest of each market's books and each party's
    /// ETH received in these steps.
    function _exitAll(IMarketApi[] memory ms, V3PoolMock pool) internal returns (bytes32) {
        uint256[4] memory before = [alice.balance, bob.balance, carol.balance, keeper.balance];
        for (uint256 i; i < ms.length; ++i) {
            _exec(ms[i]);
            _redeemEveryone(ms[i]);
        }
        _pair(pool, 7);
        return _settle(ms, before);
    }

    function _exitAllFeed(IMarketApi[] memory ms, RequestableAggregatorMock agg) internal returns (bytes32) {
        uint256[4] memory before = [alice.balance, bob.balance, carol.balance, keeper.balance];
        for (uint256 i; i < ms.length; ++i) {
            _exec(ms[i]);
            _redeemEveryone(ms[i]);
        }
        _round(agg, 3011e8, 61);
        return _settle(ms, before);
    }

    function _redeemEveryone(IMarketApi m) internal {
        address[3] memory who = [alice, bob, carol];
        for (uint256 j; j < 3; ++j) {
            for (uint256 s; s < 2; ++s) {
                IMarket.Side side = s == 0 ? UP : DOWN;
                uint256 sh = _shares(m, side, who[j]);
                if (sh > 0) _redeem(m, who[j], side, sh);
            }
        }
    }

    function _settle(IMarketApi[] memory ms, uint256[4] memory before) internal returns (bytes32 digest) {
        address[4] memory who = [alice, bob, carol, keeper];
        for (uint256 i; i < ms.length; ++i) {
            _exec(ms[i]);
            for (uint256 j; j < 4; ++j) {
                if (ms[i].owed(who[j]) > 0) {
                    vm.prank(who[j]);
                    ms[i].claim(who[j]);
                }
            }
            ms[i].collectFees();
            assertTrue(_solvent(ms[i]), "solvent on its own");
            digest =
                keccak256(abi.encode(digest, _funds(ms[i]), ms[i].nav(UP), ms[i].nav(DOWN), ms[i].state().lastTickWad));
        }
        for (uint256 j; j < 4; ++j) {
            digest = keccak256(abi.encode(digest, who[j].balance - before[j]));
        }
    }
}
