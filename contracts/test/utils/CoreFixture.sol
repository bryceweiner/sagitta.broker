// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed} from "../../src/interfaces/IRelay.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {DeployCore} from "../../script/DeployCore.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {
    ProbeTokenMock,
    V3FactoryMock,
    StockFactoryMock,
    AccessControllerMock,
    RequestableAggregatorMock,
    EACProxyMock
} from "../mocks/ListingMocks.sol";
import {MarketDriver} from "./MarketDriver.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice The whole stack as script/Deploy.s.sol builds it (DeployCore: SagittaTimelock, BurnVault, the SignerSet with
///         one test signer (threshold 1), the guardian and a sentinel, the Registry with the SignerSet as its feed owner
///         and bound to it, the Market's facets and router and the version-1 MarketFactory, with Elysium's §12
///         parameters), on mock externals: WETH, the V3 factory (V3PoolMock pools), Robinhood's StockFactory (the
///         dormant Pool path's suites list on them) and Chainlink-shaped feeds whose owner() is the SignerSet. The
///         launch setup is the deploy's: the BurnVault sealed with no setup (no house token here), then one
///         Registry.bootstrap from this fixture (the deployer), which seals and makes the SignerSet the Registry's
///         guardian. Governance after it runs through the real timelock: the Safe
///         schedules, 72 h pass, the Safe executes. `_relayedMarket` lists a real RelayedFeed, signed by the test signer.
abstract contract CoreFixture is Test, DeployCore, MarketDriver {
    address internal constant SAFE = address(0x5AFE5AFE);
    /// @dev The Ledger's key: the SignerSet's guardian. It pauses through the SignerSet, the Registry's guardian.
    address internal constant GUARDIAN = address(0x6A2D1A4);
    /// @dev The keeper box's hot key: the SignerSet's sentinel.
    address internal constant SENTINEL = address(0x5E471E1);
    /// @dev The one price signer's private key (threshold 1).
    uint256 internal constant SIGNER_KEY = 0x5161E5;
    address internal constant LISTER = address(0x115732);
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;
    uint256 internal constant T0 = 1_800_000_000;
    uint256 internal constant MAX_WAIT = 7 days;
    uint256 internal constant FEED_LAG = 60;

    IMarket.Side internal constant UP = IMarket.Side.Up;
    IMarket.Side internal constant DOWN = IMarket.Side.Down;

    Core internal core;
    Params internal prm;
    ProbeTokenMock internal weth;
    V3FactoryMock internal v3;
    StockFactoryMock internal stocks;
    AccessControllerMock internal requesterGate;
    uint256 internal saltNonce;
    uint256 internal govNonce;
    /// @dev The `ref` of each relayed round this fixture posts (a Jupiter blockId stands here).
    uint56 internal postRef;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal keeper = makeAddr("keeper");
    address internal signer = vm.addr(SIGNER_KEY);

    /// @dev CREATE2 from this fixture: the same initcode the script sends through CreateX.
    function _deploy(string memory name, bytes memory initCode) internal override returns (address a) {
        bytes32 salt = keccak256(bytes(name));
        assembly ("memory-safe") {
            a := create2(0, add(initCode, 0x20), mload(initCode), salt)
        }
        require(a != address(0), string.concat("CoreFixture: deploy ", name));
    }

    function _deployStack() internal {
        _deployStackWith(LaunchConfig.MIN_DELAY);
    }

    /// @notice The stack with another timelock delay: below 72 h only off Elysium mainnet (the floor is 0 elsewhere),
    ///         for invariant handlers that govern inside a run.
    function _deployStackWith(uint256 minDelay) internal {
        vm.warp(T0);
        Params memory p = _fixtureParams();
        p.minDelay = minDelay;
        prm = p;
        core = _deployCore(p, address(this));
        _checkCore(core, p, address(this));
        LaunchConfig.FeedSpec[] memory none = new LaunchConfig.FeedSpec[](0);
        // the launch setup: no house token here, so the vault is sealed with no setup, then the Registry's bootstrap
        _setupVault(core, p, _deployBurn(core, p));
        core.registry.bootstrap(_launchSetup(core, p, none, new address[](0)));
        _checkBootstrap(core, p, none, new address[](0), address(this));
        address[5] memory users = [alice, bob, carol, keeper, LISTER];
        for (uint256 i; i < users.length; ++i) {
            vm.deal(users[i], 1_000 ether);
        }
    }

    /// @notice Elysium's parameters with the fixture's keys (the test signer alone, threshold 1) on fresh mock
    ///         externals: WETH, a V3 factory and a StockFactory (so the dormant Pool path still lists here), and no
    ///         PoolManager (the V4 suites build their own stack, V4MarketFixture).
    function _fixtureParams() internal returns (Params memory p) {
        weth = new ProbeTokenMock();
        weth.setSymbol("WETH");
        v3 = new V3FactoryMock();
        stocks = new StockFactoryMock();
        requesterGate = new AccessControllerMock(true);
        address[] memory signers = new address[](1);
        signers[0] = signer;
        p = _mainnetParams(SAFE, GUARDIAN, SENTINEL, signers, 1);
        p.weth = address(weth);
        p.v3Factory = address(v3);
        p.stockFactory = address(stocks);
        p.poolManager = address(0);
    }

    // ───────────────────────────── governance (the real timelock) ─────────────────────────────

    /// @notice The Safe schedules `ops` as one batch, the delay passes, the Safe executes it.
    function _govern(Op[] memory ops) internal {
        (address[] memory t, uint256[] memory v, bytes[] memory d) = _split(ops);
        bytes32 salt = bytes32(++govNonce);
        uint256 delay = core.timelock.getMinDelay();
        vm.prank(SAFE);
        core.timelock.scheduleBatch(t, v, d, bytes32(0), salt, delay);
        vm.warp(block.timestamp + delay);
        vm.prank(SAFE);
        core.timelock.executeBatch(t, v, d, bytes32(0), salt);
    }

    function _govern1(bytes memory registryCall) internal {
        Op[] memory ops = new Op[](1);
        ops[0] = _op(address(core.registry), registryCall);
        _govern(ops);
    }

    /// @notice A further MarketFactory version on the same Registry and implementation, added through the timelock.
    function _newVersion(uint16 version) internal returns (address f) {
        bytes memory code = bytes.concat(
            vm.getCode("MarketFactory.sol:MarketFactory"),
            abi.encode(
                version,
                address(core.registry),
                address(core.marketImpl),
                address(v3),
                address(weth),
                address(stocks),
                core.factory.seedWei()
            )
        );
        f = _deploy(string.concat("MarketFactory", vm.toString(version)), code);
        _govern1(abi.encodeCall(IRegistry.addVersion, (f)));
    }

    // ───────────────────────────── sources ─────────────────────────────

    function _coin(string memory sym) internal returns (ProbeTokenMock c) {
        c = new ProbeTokenMock();
        c.setSymbol(sym);
    }

    /// @notice A coin/WETH 1% pool at `tick` holding one stored pair on a `cardinality`-slot ring, with
    ///         cardinalityNext preset to MIN_CARDINALITY so the listing skips the 22 M-gas mock raise (the ring grows to
    ///         1,024 when it next wraps; `_pinRing` keeps a small ring small for loss tests).
    function _pool(address coin, int24 tick, uint16 cardinality) internal returns (V3PoolMock pool) {
        pool = V3PoolMock(v3.createPool(coin, address(weth), 10_000, tick));
        pool.increaseObservationCardinalityNext(cardinality);
        vm.warp(block.timestamp + 1);
        pool.touch();
        vm.warp(block.timestamp + 1);
        pool.touch();
        pool.setSlot0(pool.index(), pool.cardinality(), cardinality > 1024 ? cardinality : 1024);
    }

    /// @notice Crafted: stops the ring from growing past its current cardinality, so anchors are overwritten after
    ///         `cardinality` writes (real pools reach this only below MIN_CARDINALITY).
    function _pinRing(V3PoolMock pool) internal {
        pool.setSlot0(pool.index(), pool.cardinality(), pool.cardinality());
    }

    /// @notice A Chainlink-shaped feed (the mocks' proxy and aggregator, rounds written directly) whose owner() is the
    ///         SignerSet, the Registry's feed owner, on one aggregator with a round of `answer` observed now.
    function _proxy(int256 answer) internal returns (EACProxyMock proxy, RequestableAggregatorMock agg) {
        agg = new RequestableAggregatorMock(8, address(requesterGate));
        agg.setRound(1, answer, block.timestamp, block.timestamp);
        proxy = new EACProxyMock(address(core.signerSet));
        proxy.addPhase(address(agg));
    }

    /// @notice A feed allowlisted through the timelock (72 h), then its round refreshed so the listing seeds now.
    function _allowFeed(string memory sym, IMarket.FeedClass cls, int256 answer)
        internal
        returns (EACProxyMock proxy, RequestableAggregatorMock agg, bytes32 id)
    {
        (proxy, agg) = _proxy(answer);
        id = ListingLib.feedId(address(proxy));
        // casting to 'bytes12' is safe because test symbols are at most 12 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes12 s12 = bytes12(bytes(sym));
        IRegistry.Feed memory f = IRegistry.Feed({proxy: address(proxy), feedClass: cls, listable: true, symbol: s12});
        _govern1(abi.encodeCall(IRegistry.setFeed, (id, f)));
        agg.setRound(2, answer, block.timestamp, block.timestamp);
    }

    // ───────────────────────────── relayed feeds (the signer set's) ─────────────────────────────

    /// @notice A real RelayedFeed listed as the launch lists one, and one market on it: the SignerSet deploys the feed
    ///         (18 decimals, the source keccak256(sym)), the test signer's first round of `answer` lands, the timelock
    ///         lists it (setFeed, 72 h), and after a fresh round the lister opens a market (createFeedMarket).
    function _relayedMarket(string memory sym, IMarket.FeedClass cls, int256 answer)
        internal
        returns (IMarketApi m, IRelayedFeed feed)
    {
        feed = IRelayedFeed(core.signerSet.deployFeed(keccak256(bytes(sym)), 18, string.concat(sym, " / USD")));
        _post(feed, answer, uint32(block.timestamp), 0);
        bytes32 id = ListingLib.feedId(address(feed));
        // casting to 'bytes12' is safe because test symbols are at most 12 bytes
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes12 s12 = bytes12(bytes(sym));
        IRegistry.Feed memory f = IRegistry.Feed({proxy: address(feed), feedClass: cls, listable: true, symbol: s12});
        _govern1(abi.encodeCall(IRegistry.setFeed, (id, f)));
        _relayedRound(feed, answer, 1, 0);
        m = _listFeed(id);
    }

    /// @notice The test signer's signature over a round of `feed`, packed as RelayedFeed.post takes it.
    function _signPost(uint256 key, IRelayedFeed feed, int256 answer, uint32 observedAt, uint56 ref, uint8 flags)
        internal
        view
        returns (bytes memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, feed.postDigest(answer, observedAt, ref, flags, keeper));
        return abi.encodePacked(r, s, v);
    }

    /// @notice A round of `answer` observed at `observedAt` with `flags`, signed by the test signer and posted by the
    ///         keeper.
    function _post(IRelayedFeed feed, int256 answer, uint32 observedAt, uint8 flags) internal {
        uint56 ref = ++postRef;
        bytes memory sig = _signPost(SIGNER_KEY, feed, answer, observedAt, ref, flags);
        vm.prank(keeper);
        feed.post(answer, observedAt, ref, flags, sig);
    }

    /// @notice A relayed round of `answer` observed `dt` seconds from now (time moves to it), landing at once.
    function _relayedRound(IRelayedFeed feed, int256 answer, uint256 dt, uint8 flags) internal {
        _warp(dt);
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(feed, answer, uint32(block.timestamp), flags);
    }

    // ───────────────────────────── listings ─────────────────────────────

    function _salt() internal returns (bytes32) {
        return bytes32(++saltNonce);
    }

    function _listPool(address coin) internal returns (IMarketApi m) {
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        (address market,,) = core.factory.createPoolMarket{value: seed}(coin, 10_000, a, b);
        m = IMarketApi(market);
    }

    function _listFeed(bytes32 id) internal returns (IMarketApi m) {
        bytes32 a = _salt();
        bytes32 b = _salt();
        uint256 seed = core.factory.seedWei();
        vm.prank(LISTER);
        (address market,,) = core.factory.createFeedMarket{value: seed}(id, a, b);
        m = IMarketApi(market);
    }

    /// @notice A Pool market on a fresh coin and pool.
    function _poolMarket(string memory sym, int24 tick, uint16 cardinality)
        internal
        returns (IMarketApi m, V3PoolMock pool, ProbeTokenMock coin)
    {
        coin = _coin(sym);
        pool = _pool(address(coin), tick, cardinality);
        m = _listPool(address(coin));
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

    /// @notice One maturing pair reading `tick`: a swap at the next second (it writes the pre-swap tick, so the pair it
    ///         starts reads `tick`) and a plain write a second later.
    function _pair(V3PoolMock pool, int24 tick) internal {
        _warp(1);
        pool.swap(tick);
        pool.touch();
        _warp(1);
        pool.touch();
    }

    /// @notice A new round of `answer` observed `dt` seconds from now (time moves to it).
    function _round(RequestableAggregatorMock agg, int256 answer, uint256 dt) internal {
        _warp(dt);
        agg.setRound(agg.latestRound() + 1, answer, block.timestamp, block.timestamp);
    }

    /// @notice A round with the relayed flags the signers would set (FeedReading.CLOSURE, FeedReading.STEP).
    function _round(RequestableAggregatorMock agg, int256 answer, uint256 dt, uint8 flags) internal {
        _round(agg, answer, dt);
        agg.setFlags(agg.latestRound(), flags);
    }

    /// @notice The side's current-epoch token (fix round 4: epoch 0's until the side rolls).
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

    /// @notice Takes a live side to the edge of its supply bound at a fixed pot (a crushed NAV, as days of two-sided
    ///         play leave it; core.md §5.12): supply MAX_SUPPLY - 2^100, the new units minted to `holder` in the current
    ///         epoch's token so I3 holds. The side's next fill of 1e15 wei or more rolls it.
    function _brink(IMarketApi m, IMarket.Side side, address holder) internal {
        bytes32 slot = bytes32(uint256(uint8(side)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        uint256 supply = (w >> 96) & type(uint128).max;
        uint256 target = (uint256(1) << 127) - (uint256(1) << 100);
        (, address token) = m.epoch(side);
        vm.prank(address(m));
        ISideToken(token).mint(holder, target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
    }

    function _shares(IMarketApi m, IMarket.Side side, address who) internal view returns (uint256) {
        return _token(m, side).balanceOf(who);
    }

    /// @notice Both sides live on a Pool market: alice mints UP, bob mints DOWN, both filled at the next pair.
    function _openPool(IMarketApi m, V3PoolMock pool, uint256 each) internal {
        _mint(m, alice, UP, each);
        _mint(m, bob, DOWN, each);
        _pair(pool, pool.liveTick());
        _exec(m);
    }

    /// @notice I1: balance >= pots + escrow + owed + accrued burn.
    function _solvent(IMarketApi m) internal view returns (bool) {
        return address(m).balance >= m.liabilities();
    }

    /// @notice Every fund-bearing field of a market, for the no-admin-path comparisons (I17).
    function _funds(IMarketApi m) internal view returns (bytes32) {
        IMarket.State memory s = m.state();
        return keccak256(
            abi.encode(
                s.upPot,
                s.downPot,
                s.upSupply,
                s.downSupply,
                s.upEscrowShares,
                s.downEscrowShares,
                s.escrow,
                s.totalOwed,
                s.accruedBurn,
                address(m).balance
            )
        );
    }
}
