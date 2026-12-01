// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IBurnVault} from "../../src/interfaces/IBurnVault.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IFactoryBase, IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {MockBurnToken, MockPriceSource} from "../mocks/BurnVaultMocks.sol";
import {ProbeTokenMock, RequestableAggregatorMock, EACProxyMock} from "../mocks/ListingMocks.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// A burn module whose buy moves the burn token's V3 pool (the arbitrage from the token's v4 pool, in one step).
contract PushingBurner {
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address public token;
    V3PoolMock internal pool;
    int24 internal push;

    constructor(address token_, V3PoolMock pool_, int24 push_) {
        (token, pool, push) = (token_, pool_, push_);
    }

    function minOut(uint256) external pure returns (uint256) {
        return 0;
    }

    function burn(uint256 minOut_) external payable returns (uint256) {
        pool.swap(pool.liveTick() + push);
        MockBurnToken(token).mint(DEAD, minOut_);
        return minOut_;
    }
}

/// Fix rounds 1 and 2 (item 5; then the re-review's governance Medium, test_blockedCoinMarketStillPaysHouseFundedPush,
/// and Low, test_disabledFeedLeavesEveryExistingMarketMintable). Closing a pricing route closes it for the markets
/// already on it, not only their mints: blockCoin (O-9: the coin gains a feed; or any coin governance closes) or
/// setFeed(listable = false) closes every market's gate and makes each retirable, in one 72 h operation and without
/// enumerating markets. Anyone then calls retire() on each; the market freezes at the first reading after its latch,
/// readings stop, and redeems, every queued ticket and claims settle at the frozen NAV (V2-26). On the real stack:
/// DeployCore, the timelock, the real Registry, factory and BurnVault.
contract BlockedCoinTest is CoreFixture {
    function setUp() public {
        _deployStack();
    }

    IMarketApi internal m1;
    IMarketApi internal m2;
    IMarketApi internal otherMarket;
    V3PoolMock internal pool;
    ProbeTokenMock internal coin;

    function test_blockCoinRetiresEveryMarketOnTheCoinAndExitsStayOpen() public {
        (m1, pool, coin) = _poolMarket("SOON", 0, 1024);
        m2 = _listPool(address(coin));
        _openPool(m1, pool, 1 ether);
        _openPool(m2, pool, 1 ether);
        V3PoolMock otherPool;
        (otherMarket, otherPool,) = _poolMarket("OTHER", 0, 1024);
        _openPool(otherMarket, otherPool, 1 ether);
        // a mint queued before the block
        uint256 queued = _mint(m1, carol, UP, 0.05 ether);

        _govern1(abi.encodeCall(IRegistry.blockCoin, (address(coin))));

        _assertClosedAndRetirable(m1);
        _assertClosedAndRetirable(m2);
        // the coin lists nothing more, and another coin's market is untouched
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        vm.expectRevert(abi.encodeWithSelector(IFactoryBase.CoinBlocked.selector, address(coin)));
        core.factory.createPoolMarket{value: seed}(address(coin), 10_000, _salt(), _salt());
        (bool otherOpen,) = core.registry.mintGate(address(otherMarket));
        assertTrue(otherOpen);
        assertFalse(core.registry.isRetired(address(otherMarket)));

        // anyone retires each market; the freeze reading is the first pair after the latch, and it matures the queued
        // mint, which fills
        _retireBoth();
        uint256 carolShares = _shares(m1, UP, carol);
        _pair(pool, 0);
        _exec(m1);
        _exec(m2);
        _assertFrozen(m1);
        _assertFrozen(m2);
        assertGt(_shares(m1, UP, carol), carolShares, "the mint queued before the block filled");
        (, bool pending) = m1.ticket(queued);
        assertFalse(pending);

        // readings stop: a held push either way moves neither market
        _assertReadingsStopped(pool);
        _assertExitsAtTheFrozenNav();
        _assertClaims(m1);
        _assertClaims(m2);
    }

    /// The block mechanism R5-02 relied on: once a coin the BurnVault buys is blocked, its markets retire and freeze,
    /// and the house's scheduled buys, which anyone can time, pay nothing in them. R5-02 is retired for $Sagitta (owner,
    /// V4-12; docs/owner-checklist.md): $Sagitta is never blocked and lists while its burns run, each public in advance
    /// (a fixed 10 s window per 10 minutes, a move of at most 15 bp), and the switch-on is one batch (setToken,
    /// setPriceSource, setBurner, setMaxSpend) executed 72 h later. This test keeps the block's guarantee for any coin
    /// governance does block while the vault buys it.
    function test_burnVaultBuyAfterTheBlockPaysNothing() public {
        MockBurnToken sag = new MockBurnToken();
        pool = _pool(address(sag), 0, 1024);
        m1 = _listPool(address(sag));
        m2 = _listPool(address(sag));
        _openPool(m1, pool, 1 ether);
        _openPool(m2, pool, 1 ether);
        // carol's UP position fills before the block (listed and played in the window after the coin's launch)
        _mint(m1, carol, UP, 1 ether);
        _pair(pool, pool.liveTick());
        _exec(m1);
        assertGt(_shares(m1, UP, carol), 0);

        address bv = address(core.burnVault);
        Op[] memory ops = new Op[](2);
        ops[0] = _op(bv, abi.encodeCall(IBurnVault.setToken, (address(sag))));
        ops[1] = _op(address(core.registry), abi.encodeCall(IRegistry.blockCoin, (address(sag))));
        _govern(ops);
        _assertClosedAndRetirable(m1);
        _assertClosedAndRetirable(m2);
        _retireBoth();
        _pair(pool, pool.liveTick());
        _exec(m1);
        _exec(m2);
        _assertFrozen(m1);
        _assertFrozen(m2);

        // the burn modules, then carol times the house's buy: buyAndBurn, the pushed tick held, a poke
        bool upOnRise = m1.config().upOnRise;
        PushingBurner burner = new PushingBurner(address(sag), pool, upOnRise ? int24(300) : int24(-300));
        MockPriceSource src = new MockPriceSource(address(sag), 1e18);
        ops = new Op[](3);
        ops[0] = _op(bv, abi.encodeCall(IBurnVault.setPriceSource, (address(src))));
        ops[1] = _op(bv, abi.encodeCall(IBurnVault.setBurner, (address(burner))));
        ops[2] = _op(bv, abi.encodeCall(IBurnVault.setMaxSpend, (0.1 ether)));
        _govern(ops);
        core.burnVault.deposit{value: 10 ether}();
        bytes32 f1 = _funds(m1);
        bytes32 f2 = _funds(m2);
        int24 tick0 = pool.liveTick();
        vm.warp(core.burnVault.nextBurnWindow()); // C3: burns run in the first 10 s of each 600 s window
        vm.prank(carol);
        (uint256 spent,) = core.burnVault.buyAndBurn();
        assertGt(spent, 0, "the house bought");
        assertTrue(pool.liveTick() != tick0, "and pushed the pool");
        _warp(1);
        pool.touch();
        _warp(1);
        pool.touch();
        vm.startPrank(carol);
        m1.poke();
        m2.poke();
        vm.stopPrank();
        assertEq(_funds(m1), f1, "the house-funded push paid nothing in m1");
        assertEq(_funds(m2), f2, "nor in m2");
        _assertExitsAtTheFrozenNav();
    }

    /// The feed's one-operation close: two ETH/USD markets, the feed turned off, both retired and frozen at the first
    /// round after their latches; later rounds move neither, and redeems and claims settle.
    function test_disabledFeedRetiresEveryMarketOnTheFeed() public {
        (EACProxyMock proxy, RequestableAggregatorMock agg, bytes32 id) =
            _allowFeed("ETH", IMarket.FeedClass.Crypto, 2_000e8);
        m1 = _listFeed(id);
        m2 = _listFeed(id);
        (,, bytes32 otherId) = _allowFeed("BTC", IMarket.FeedClass.Crypto, 60_000e8);
        otherMarket = _listFeed(otherId);
        IMarketApi[2] memory ms = [m1, m2];
        for (uint256 i; i < 2; ++i) {
            _mint(ms[i], alice, UP, 1 ether);
            _mint(ms[i], bob, DOWN, 1 ether);
        }
        _round(agg, 2_001e8, 61);
        _exec(m1);
        _exec(m2);
        uint256 queued = _mint(m1, carol, DOWN, 0.05 ether);

        IRegistry.Feed memory off = IRegistry.Feed({
            proxy: address(proxy), feedClass: IMarket.FeedClass.Crypto, listable: false, symbol: "ETH"
        });
        _govern1(abi.encodeCall(IRegistry.setFeed, (id, off)));
        _assertClosedAndRetirable(m1);
        _assertClosedAndRetirable(m2);
        (bool otherOpen,) = core.registry.mintGate(address(otherMarket));
        assertTrue(otherOpen && !core.registry.isRetired(address(otherMarket)), "another feed's market is untouched");

        _retireBoth();
        _round(agg, 1_990e8, 61);
        _exec(m1);
        _exec(m2);
        _assertFrozen(m1);
        _assertFrozen(m2);
        (, bool pending) = m1.ticket(queued);
        assertFalse(pending, "the mint queued before the switch-off settled");
        bytes32 f1 = _funds(m1);
        bytes32 f2 = _funds(m2);
        _round(agg, 2_100e8, 61);
        _round(agg, 1_900e8, 61);
        vm.startPrank(carol);
        m1.poke();
        m2.poke();
        vm.stopPrank();
        assertEq(_funds(m1), f1, "later rounds move no frozen market");
        assertEq(_funds(m2), f2);
        _assertExitsAtTheFrozenNav();
        _assertClaims(m1);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _assertClosedAndRetirable(IMarketApi m) internal {
        (bool open,) = core.registry.mintGate(address(m));
        assertFalse(open, "the gate is closed on every market on the route");
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.commitMint{value: 0.01 ether}(UP, alice, address(0), address(0));
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.donate{value: 0.01 ether}(UP);
        assertTrue(core.registry.isRetired(address(m)), "and every market on it is retirable");
    }

    /// Two different callers, neither privileged.
    function _retireBoth() internal {
        vm.prank(keeper);
        m1.retire();
        vm.prank(carol);
        m2.retire();
        assertEq(uint256(m1.status()), uint256(IMarket.Status.Sunset));
        assertEq(uint256(m2.status()), uint256(IMarket.Status.Sunset));
    }

    function _assertFrozen(IMarketApi m) internal view {
        assertEq(uint256(m.status()), uint256(IMarket.Status.Frozen), "frozen at the reading after the latch");
    }

    function _assertReadingsStopped(V3PoolMock p) internal {
        bytes32 f1 = _funds(m1);
        bytes32 f2 = _funds(m2);
        _pair(p, 400);
        vm.prank(carol);
        m1.poke();
        _pair(p, -400);
        vm.prank(carol);
        m2.poke();
        _exec(m1);
        _exec(m2);
        assertEq(_funds(m1), f1, "a frozen market applies no reading");
        assertEq(_funds(m2), f2);
    }

    /// Full redeems on both markets settle at the frozen NAV: the payout is the preview made before the commit.
    function _assertExitsAtTheFrozenNav() internal {
        IMarketApi[2] memory ms = [m1, m2];
        for (uint256 i; i < 2; ++i) {
            uint256 sh = _shares(ms[i], UP, alice);
            IMarket.RedeemPreview memory pv = ms[i].previewRedeem(UP, sh);
            uint256 a0 = alice.balance;
            _redeem(ms[i], alice, UP, sh);
            _exec(ms[i]);
            assertEq(alice.balance - a0, pv.payout, "alice exits at the frozen NAV");
            sh = _shares(ms[i], DOWN, bob);
            uint256 b0 = bob.balance;
            _redeem(ms[i], bob, DOWN, sh);
            _exec(ms[i]);
            assertGt(bob.balance, b0, "bob exits");
            (uint64 head, uint64 tail) = ms[i].queue();
            assertEq(head, tail, "nothing left queued");
            assertTrue(_solvent(ms[i]));
        }
    }

    function _assertClaims(IMarketApi m) internal {
        uint256 owed = m.owed(keeper);
        assertGt(owed, 0, "the keeper's bounties are owed");
        uint256 k0 = keeper.balance;
        vm.prank(keeper);
        m.claim(keeper);
        assertEq(keeper.balance - k0, owed, "claims pay");
        assertTrue(_solvent(m));
    }
}
