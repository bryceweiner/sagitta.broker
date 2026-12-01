// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IBurnVault} from "../../src/interfaces/IBurnVault.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IMarketFactory} from "../../src/interfaces/IMarketFactory.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed} from "../../src/interfaces/IRelay.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {HostileReceiver} from "../mocks/MockRegistry.sol";
import {EACProxyMock, RequestableAggregatorMock} from "../mocks/ListingMocks.sol";
import {MockBurnToken, MockBurner, MockPriceSource} from "../mocks/BurnVaultMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice (d) No admin path to user ETH (I17) on the real stack: whatever the guardian and the timelock do, through
///         every Registry and BurnVault setter, no market's pots, supplies, escrow, owed, accrued burn or balance moves,
///         no market emits anything, and accrued burn still reaches only the immutable BurnVault. Fix round 2 (re-review
///         governance Low): the actions include the powers the fix rounds added or changed, on the real listed markets
///         and coins: blockCoin of a listed market's own coin (which now closes and retires every market on it) and of
///         side tokens, setFeed(listable = false) on the listed feed (the same for a feed) and back on, setFeedOwner,
///         addVersion and BurnVault.setToken. Two Pool markets share one coin, so a block reaches both. Fix round 3
///         (re-review quality Low): also BurnVault.setPriceSource and setBurner (modules that answer token() with the
///         listed coin: the R5-02 surface), unpause of the Version and Global scopes, and a pause sent by the timelock,
///         so every Registry and BurnVault setter and every pause scope is in the table. The memecoins plan, M1 (its
///         review): the Feed scope's pause and unpause on the listed feed, and the permissionless pool-feed listings,
///         listPoolFeed and createPoolFeedMarket, on fresh pools.
contract AdminPathsTest is CoreFixture {
    IMarketApi internal pm;
    IMarketApi internal pm2;
    IMarketApi internal fm;
    V3PoolMock internal pool;
    EACProxyMock internal proxy;
    RequestableAggregatorMock internal agg;
    bytes32 internal feedId;
    uint256 internal rng;
    MockBurnToken internal coin;
    MockPriceSource internal priceSource;
    MockBurner internal burner;
    /// @dev The pool feeds' Solana origin (keccak256 of its CAIP-2 id), the pools listed so far, and the listings made.
    bytes32 internal constant SOLANA = keccak256("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    uint256 internal poolNonce;
    uint256 internal poolFeedsListed;

    function setUp() public {
        _deployStack();
        // the Pool markets' coin is a token the BurnVault can be set to buy (R5-02), so setToken names a listed coin
        coin = new MockBurnToken();
        priceSource = new MockPriceSource(address(coin), 1e21);
        burner = new MockBurner(core.burnVault, coin, 1e21);
        pool = _pool(address(coin), 0, 1024);
        pm = _listPool(address(coin));
        pm2 = _listPool(address(coin));
        _openPool(pm, pool, 1 ether);
        _openPool(pm2, pool, 0.5 ether);
        (proxy, agg, feedId) = _allowFeed("NVDA", IMarket.FeedClass.Equity24x5, 200e8);
        fm = _listFeed(feedId);
        _mint(fm, alice, UP, 1 ether);
        _mint(fm, bob, DOWN, 1 ether);
        _round(agg, 201e8, 61);
        _exec(fm);
        // every fund-bearing field populated: a queued mint (escrow), a queued redeem (custody), owed, accrued burn
        _mint(pm, carol, UP, 0.5 ether);
        _redeem(pm, bob, DOWN, _shares(pm, DOWN, bob) / 3);
        HostileReceiver h = new HostileReceiver();
        h.setMode(HostileReceiver.Mode.Revert, address(pm));
        vm.deal(address(h), 1 ether);
        h.forward(
            address(pm), 0.1 ether, abi.encodeCall(IMarketApi.commitMint, (UP, address(h), address(0), address(0)))
        );
        _pair(pool, 3);
        _exec(pm);
        _mint(pm, carol, DOWN, 0.2 ether);
        assertGt(pm.state().escrow, 0);
        assertGt(pm.state().accruedBurn, 0);
    }

    function testFuzz_noAdminCallMovesFunds(uint256 seed) public {
        rng = seed;
        bytes32 p0 = _funds(pm);
        bytes32 p2 = _funds(pm2);
        bytes32 f0 = _funds(fm);
        uint256 n = 1 + _rand(6);
        vm.recordLogs();
        for (uint256 i; i < n; ++i) {
            _adminAction(_rand(ACTIONS));
        }
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            address e = logs[i].emitter;
            assertTrue(e != address(pm) && e != address(pm2) && e != address(fm), "an admin call reached a market");
        }
        assertEq(_funds(pm), p0, "admin moved Pool market funds");
        assertEq(_funds(pm2), p2, "admin moved the second Pool market's funds");
        assertEq(_funds(fm), f0, "admin moved Feed market funds");
        // accrued burn still leaves only to the immutable BurnVault
        uint256 accrued = pm.state().accruedBurn;
        (uint256 deposited,,) = core.burnVault.totals();
        pm.collectFees();
        (uint256 after_,,) = core.burnVault.totals();
        assertEq(after_ - deposited, accrued);
    }

    /// No contract in the stack has an owner, a sweep, or a payable entry for anyone but users and the BurnVault.
    function test_noOwnerNoSweepNoAdminEth() public {
        address[6] memory all = [
            address(core.timelock),
            address(core.burnVault),
            address(core.registry),
            address(core.marketImpl),
            address(core.factory),
            core.factory.sideImpl()
        ];
        for (uint256 i; i < all.length; ++i) {
            assertFalse(_answersOwner(all[i]), "owner()");
        }
        assertFalse(_answersOwner(address(pm)), "a market answers owner()");
        (bool ok,) = address(core.registry).call{value: 1}("");
        assertFalse(ok, "the Registry takes no ETH");
        (ok,) = address(core.factory).call{value: 1}("");
        assertFalse(ok, "the factory holds nothing");
        // the BurnVault's ETH exits are a spend to the burner, none before P4.4, and a poster's claim of its grid
        // fees: the timelock is never credited as a poster, so it has nothing to claim
        vm.expectRevert(IBurnVault.NoBurner.selector);
        core.burnVault.buyAndBurn();
        vm.prank(address(core.timelock));
        vm.expectRevert(abi.encodeWithSelector(IBurnVault.NothingOwed.selector, address(core.timelock)));
        core.burnVault.claim(address(core.timelock));
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _rand(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    function _target(IMarketApi m) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(address(m))));
    }

    /// The new and changed powers are reachable from the fuzz, each in some seed.
    function test_everyAdminActionRuns() public {
        for (uint256 r; r < ACTIONS; ++r) {
            bytes32 p0 = _funds(pm);
            bytes32 f0 = _funds(fm);
            rng = r;
            _adminAction(r);
            assertEq(_funds(pm), p0);
            assertEq(_funds(fm), f0);
        }
        assertTrue(core.registry.coinBlocked(pm.config().coin), "the listed coin was blocked");
        assertTrue(core.registry.isRetired(address(pm)) && core.registry.isRetired(address(pm2)));
        assertEq(core.registry.versionCount(), 2, "a version was added");
        assertEq(core.burnVault.token(), pm.config().coin);
        assertEq(core.burnVault.priceSource(), address(priceSource), "the price source was set");
        assertEq(core.burnVault.burner(), address(burner), "the burner was set");
        assertFalse(core.registry.paused(IRegistry.Scope.Feed, feedId), "the feed was paused, then unpaused");
        assertEq(poolFeedsListed, 2, "a pool feed listed, and one with its market");
    }

    uint256 internal constant ACTIONS = 26;

    /// @dev One guardian or timelock action, picked by `r`, on any of the three markets.
    function _adminAction(uint256 r) internal {
        uint256 pick = _rand(3);
        IMarketApi m = pick == 0 ? pm : pick == 1 ? pm2 : fm;
        address g = core.registry.guardian();
        if (r <= 2 && g == address(0)) return;
        if (r == 0) {
            vm.prank(g);
            core.registry.pause(IRegistry.Scope.Market, _target(m));
        } else if (r == 1) {
            vm.prank(g);
            core.registry.pause(IRegistry.Scope.Version, bytes32(uint256(1)));
        } else if (r == 2) {
            vm.prank(g);
            core.registry.pause(IRegistry.Scope.Global, bytes32(0));
        } else if (r == 3) {
            _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Market, _target(m))));
        } else if (r == 4) {
            _govern1(abi.encodeCall(IRegistry.sunsetMarket, (address(m))));
        } else if (r == 5) {
            _govern1(abi.encodeCall(IRegistry.setMinMint, (1e16 + _rand(1e18 - 1e16))));
        } else if (r == 6) {
            IRegistry.RedeemParams memory rp = IRegistry.RedeemParams({
                minRedeem: uint96(1e13 + _rand(1e15 - 1e13)),
                execBountyCap: uint96(_rand(3e16)),
                pushStipend: uint32(10_000 + _rand(190_000))
            });
            _govern1(abi.encodeCall(IRegistry.setRedeemParams, (rp)));
        } else if (r == 7) {
            // a real listed coin (the two Pool markets' own) or a listed market's side token (already blocked)
            uint256 w = _rand(3);
            address token = w == 0 ? pm.config().coin : w == 1 ? fm.config().upToken : pm2.config().downToken;
            _govern1(abi.encodeCall(IRegistry.blockCoin, (token)));
        } else if (r == 8) {
            _govern1(
                abi.encodeCall(
                    IRegistry.pinPool, (m.config().coin == address(0) ? address(1) : m.config().coin, address(0xB00))
                )
            );
        } else if (r == 9) {
            _govern1(abi.encodeCall(IRegistry.setGuardian, (address(uint160(_rand(type(uint160).max))))));
        } else if (r == 10) {
            if (!core.registry.version(1).sunset) _govern1(abi.encodeCall(IRegistry.sunsetVersion, (uint16(1))));
        } else if (r == 11) {
            Op[] memory ops = new Op[](1);
            ops[0] = _op(address(core.burnVault), abi.encodeCall(IBurnVault.setMaxSpend, (_rand(0.1 ether))));
            _govern(ops);
        } else if (r == 12) {
            _govern1(abi.encodeCall(IRegistry.setFeedOwner, (address(uint160(_rand(type(uint160).max) + 1)))));
        } else if (r == 13) {
            // the listed feed turned off: every market on it closes and becomes retirable
            _govern1(abi.encodeCall(IRegistry.setFeed, (feedId, _feedEntry(false))));
        } else if (r == 14) {
            // and on again, with the feed owner its checks need (the SignerSet, which owns the feed)
            Op[] memory ops = new Op[](2);
            ops[0] = _op(address(core.registry), abi.encodeCall(IRegistry.setFeedOwner, (address(core.signerSet))));
            ops[1] = _op(address(core.registry), abi.encodeCall(IRegistry.setFeed, (feedId, _feedEntry(true))));
            _govern(ops);
        } else if (r == 15) {
            _newVersion(core.registry.versionCount() + 1);
        } else if (r == 16) {
            if (core.burnVault.token() != address(0)) return;
            Op[] memory ops = new Op[](1);
            ops[0] = _op(address(core.burnVault), abi.encodeCall(IBurnVault.setToken, (pm.config().coin)));
            _govern(ops);
        } else if (r <= 18) {
            // the burn modules (R5-02's surface): the token first when it is not set yet
            bool first = core.burnVault.token() == address(0);
            Op[] memory ops = new Op[](first ? 2 : 1);
            if (first) ops[0] = _op(address(core.burnVault), abi.encodeCall(IBurnVault.setToken, (address(coin))));
            ops[first ? 1 : 0] = _op(
                address(core.burnVault),
                r == 17
                    ? abi.encodeCall(IBurnVault.setPriceSource, (address(priceSource)))
                    : abi.encodeCall(IBurnVault.setBurner, (address(burner)))
            );
            _govern(ops);
        } else if (r == 19) {
            _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Version, bytes32(uint256(1)))));
        } else if (r == 20) {
            _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Global, bytes32(0))));
        } else if (r == 21) {
            // the timelock may pause too, at any scope (a feed's: the listed feed's id)
            uint256 sc = _rand(4);
            bytes32 t = sc == 0 ? bytes32(0) : sc == 1 ? bytes32(uint256(1)) : sc == 2 ? _target(m) : feedId;
            _govern1(abi.encodeCall(IRegistry.pause, (IRegistry.Scope(sc), t)));
        } else if (r == 22) {
            // the M1 review: a feed's pause (Scope.Feed) by the guardian, every market on the listed feed at once
            if (g == address(0)) return;
            vm.prank(g);
            core.registry.pause(IRegistry.Scope.Feed, feedId);
        } else if (r == 23) {
            _govern1(abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Feed, feedId)));
        } else {
            // the memecoins plan, M1: the permissionless pool-feed listings, listPoolFeed and createPoolFeedMarket
            _poolFeedListing(r == 25);
        }
    }

    /// @dev Anyone lists a fresh pool's feed (the SignerSet's, its listing round signed), and with `withMarket` a
    ///      market on it in the same call, on the newest live version. Skipped while the feed owner is not the
    ///      SignerSet (action 12 names another) or no version is live.
    function _poolFeedListing(bool withMarket) internal {
        if (core.registry.feedOwner() != address(core.signerSet)) return;
        bytes32 poolId = keccak256(abi.encode("an admin-table pool", ++poolNonce));
        bytes32 source = keccak256(abi.encode("sagitta.pool.v1", SOLANA, poolId));
        IRelayedFeed f = IRelayedFeed(core.signerSet.deployFeed(source, 18, "BONK / SOL"));
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(f, 1.5e11, uint32(block.timestamp), 0);
        if (!withMarket) {
            vm.prank(makeAddr("anyone"));
            core.registry.listPoolFeed(address(f), SOLANA, poolId, "BONK / SOL");
            ++poolFeedsListed;
            return;
        }
        IRegistry.Version memory v = core.registry.version(core.registry.versionCount());
        if (v.sunset) return;
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = IMarketFactory(v.factory).seedWei();
        vm.prank(LISTER);
        IMarketFactory(v.factory).createPoolFeedMarket{value: seed}(address(f), SOLANA, poolId, "BONK / SOL", a, b);
        ++poolFeedsListed;
    }

    function _feedEntry(bool listable) internal view returns (IRegistry.Feed memory) {
        return IRegistry.Feed({
            proxy: address(proxy), feedClass: IMarket.FeedClass.Equity24x5, listable: listable, symbol: "NVDA"
        });
    }
}
