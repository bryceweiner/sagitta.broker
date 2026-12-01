// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {Registry} from "../../src/core/Registry.sol";
import {MarketFactory} from "../../src/core/MarketFactory.sol";
import {V4MarketFactory} from "../../src/core/V4MarketFactory.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {Montra} from "../../src/core/lib/Montra.sol";
import {PonsV2} from "../../src/core/lib/PonsV2.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed, ISignerSet} from "../../src/interfaces/IRelay.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {ProbeTokenMock, V3FactoryMock} from "../mocks/ListingMocks.sol";
import {MontraMocks} from "../mocks/MontraMocks.sol";
import {PonsMocks} from "../mocks/PonsMocks.sol";
import {ListingFixture} from "../utils/ListingFixture.sol";
import {MarketDriver} from "../utils/MarketDriver.sol";
import {V4Kit} from "../utils/V4Kit.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice Drives listings (the same coin, pool or feed again and again, across versions), extra fee tiers (the V2F-05
///         grief), pins, blocks, versions, sunsets, retirements and freezes, and trading in every market: mints,
///         redeems, held pushes and touches on the shared pools, feed rounds, executions and claims. Around every
///         action it fingerprints every market it did not act on, so any action that reaches a second market trips
///         the isolation ghost (I23). C9 adds the V4 factory (version 2: launchpad coins on their Montra pools' oracles,
///         seeded from an injected reading; each also has a Pons V2 record, which version 1 refuses unless pinned), quote
///         markets on coin/USDG pools, setQuote on and off, quote-route pins, and pins of the ETH route a launchpad
///         coin's V3 WETH pool and its v4 pool share, with V4 trading on the shared oracles.
///         Each successful listing must sit on its route's pin when one is set, else on its binding, and binds the route
///         to its source (the route ghost).
///         The memecoins plan, M1 (its review): pool feeds, the SignerSet's for four pools under three descriptions
///         each, listed by anyone (listPoolFeed, or createPoolFeedMarket with a market), signed rounds and trading on
///         them, the timelock's delisting and relisting of a pool feed, and a feed's pause (Scope.Feed) on any feed. A
///         pool must never list a second feed (the pool ghost).
contract ListingHandler is CommonBase, StdUtils, MarketDriver {
    /// @dev The V4 and quote side of the run (C9), and the pool feeds' SignerSet and its signer's key (M1).
    struct Extra {
        V4MarketFactory v4f;
        V4StateRoots roots;
        address[] ponsCoins;
        address usdg;
        ISignerSet signerSet;
        uint256 signerKey;
    }

    address internal constant TIMELOCK = address(0x7111E10C);
    address internal constant GUARDIAN = address(0x6A2D1A4);
    address internal constant LISTER = address(0x115732);
    address internal constant KEEPER = address(0x6EE9E2);
    bytes32 internal constant SOLANA = keccak256("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    bytes32 internal constant ROBINHOOD = keccak256("eip155:4663");
    uint256 internal constant SEED = 2e9;
    /// @dev Enough markets for three or more on one key, few enough to fingerprint them all around every action.
    uint256 internal constant MAX_MARKETS = 12;
    uint24[4] internal tiers = [uint24(100), 500, 3000, 10_000];
    address[3] internal actors = [address(0xA11CE), address(0xB0B), address(0xCA201)];

    Registry internal registry;
    V3FactoryMock internal v3;
    address internal weth;

    MarketFactory[] public factories;
    /// @dev Later versions, deployed by the test.
    MarketFactory[] internal _pending;
    address[] public coins;
    bytes32[] public feedIds;
    bytes32[] public keys;
    mapping(bytes32 => bool) internal _knownKey;
    mapping(bytes32 => address[]) internal _marketsOf;
    mapping(address => bool) internal _seen;
    address[] public markets;
    address[] internal _ups;
    address[] internal _downs;
    /// @dev Per market: whether its coin was blocked when it registered (must never happen).
    mapping(address => bool) public listedBlocked;
    uint256 internal saltNonce;

    // ghosts
    bool public duplicateAddress;
    bool public isolationBroken;
    string public isolationWhy;
    uint256 public listings;
    uint256 public repeatListings;
    uint256 public refusedListings;
    uint256 public commits;
    uint256 public fills;
    uint256 public readings;
    // C9
    V4MarketFactory internal v4f;
    V4StateRoots internal roots;
    address[] internal ponsCoins;
    address public usdg;
    /// @dev A successful listing off its route's pin or binding, or a route not bound to it after.
    bool public badRoute;
    string public badRouteWhy;
    uint256 public v4Listings;
    uint256 public quoteListings;
    uint256 public routeClosures;
    address internal _pinBefore;
    address internal _boundBefore;
    // M1: pool feeds
    ISignerSet internal signerSet;
    uint256 internal signerKey;
    uint56 internal postRef;
    /// @dev Each pool's first listed feed, in listing order, and the ghost that trips if a pool lists another.
    IRelayedFeed[] internal poolFeeds;
    bytes32[] internal poolSources;
    mapping(bytes32 source => bytes32 feedId) internal _feedOfPool;
    bool public twoFeedsOnAPool;
    uint256 public poolFeedListings;
    uint256 public poolFeedRefusals;

    constructor(
        Registry registry_,
        V3FactoryMock v3_,
        address weth_,
        MarketFactory first,
        MarketFactory[] memory later,
        address[] memory coins_,
        bytes32[] memory feedIds_,
        Extra memory extra
    ) {
        registry = registry_;
        v3 = v3_;
        weth = weth_;
        factories.push(first);
        _pending = later;
        coins = coins_;
        feedIds = feedIds_;
        (v4f, roots, ponsCoins, usdg) = (extra.v4f, extra.roots, extra.ponsCoins, extra.usdg);
        (signerSet, signerKey) = (extra.signerSet, extra.signerKey);
        for (uint256 i; i < 3; ++i) {
            vm.deal(actors[i], 1_000 ether);
        }
    }

    // ───────────────────────────── listings and governance ─────────────────────────────

    /// Mostly the coin's existing tier (else its 1% pool) on a live version, so coins collect several markets; some
    /// listings are still refused (a coin with two tiers and no pin, the blocked coin).
    function listPool(uint256 coinSeed, uint256 tierSeed, uint256 versionSeed) external {
        if (markets.length >= MAX_MARKETS) return;
        // one call in four tries a Pons coin, which version 1 lists only once its ETH route is pinned to a V3 pool
        address coin =
            (coinSeed >> 8) % 4 == 3 ? ponsCoins[coinSeed % ponsCoins.length] : coins[coinSeed % coins.length];
        uint24 fee = tiers[tierSeed % 4];
        if (v3.getPool(coin, weth, fee) == address(0)) fee = 10_000;
        MarketFactory f = _liveFactory(versionSeed);
        bool blocked = registry.coinBlocked(coin);
        _routeBefore(coin, weth);
        bytes32[] memory h = _fingerprints();
        vm.deal(LISTER, SEED);
        vm.prank(LISTER);
        try f.createPoolMarket{value: SEED}(coin, fee, bytes32(++saltNonce), bytes32(++saltNonce)) returns (
            address m, address up, address down
        ) {
            _record(ListingLib.coinKey(coin), m, up, down);
            listedBlocked[m] = blocked;
            _checkRoute(m, coin, weth, "listPool");
        } catch {
            ++refusedListings;
        }
        _checkIsolation(h, address(0), "listPool");
    }

    /// C9: a quote market on a coin/USDG pool through a live version-1-type factory (refused while USDG is delisted,
    /// on a coin with several USDG tiers and no quote pin, or on a Pons coin without one).
    function listQuote(uint256 coinSeed, uint256 tierSeed, uint256 versionSeed) external {
        if (markets.length >= MAX_MARKETS) return;
        address coin = coins[coinSeed % coins.length];
        uint24 fee = tiers[tierSeed % 4];
        if (v3.getPool(coin, usdg, fee) == address(0)) fee = 10_000;
        MarketFactory f = _liveFactory(versionSeed);
        bool blocked = registry.coinBlocked(coin);
        _routeBefore(coin, usdg);
        bytes32[] memory h = _fingerprints();
        vm.deal(LISTER, SEED);
        vm.prank(LISTER);
        try f.createQuoteMarket{value: SEED}(coin, usdg, fee, bytes32(++saltNonce), bytes32(++saltNonce)) returns (
            address m, address up, address down
        ) {
            _record(ListingLib.coinKey(coin), m, up, down);
            listedBlocked[m] = blocked;
            ++quoteListings;
            if (!registry.quoteListable(usdg)) _routeFail("a quote market listed while its quote was delisted");
            _checkRoute(m, coin, usdg, "listQuote");
        } catch {
            ++refusedListings;
        }
        _checkIsolation(h, address(0), "listQuote");
    }

    /// C9: a launchpad coin on the V4 factory (version 2: its graduated Montra pool), seeded from a reading of the
    /// previous second injected into its canonical pool oracle (as createV4Market's own proof would post it). Refused
    /// while the coin's ETH route is pinned or bound to a V3 pool, its coin blocked, or version 2 sunset.
    function listV4(uint256 coinSeed, int24 tick) external {
        if (markets.length >= MAX_MARKETS) return;
        address coin = ponsCoins[coinSeed % ponsCoins.length];
        _routeBefore(coin, address(0));
        try v4f.canonicalV4(coin) returns (PoolKey memory k, bool) {
            address o = roots.deployPoolOracle(k);
            // forge-lint: disable-next-line(unsafe-typecast)
            _injectV4(o, uint32(block.timestamp - 1), int24(bound(tick, -3000, 3000)));
        } catch {}
        bool blocked = registry.coinBlocked(coin);
        bytes32[] memory h = _fingerprints();
        vm.deal(LISTER, SEED);
        IV4StateRoots.RootProof memory none;
        vm.prank(LISTER);
        try v4f.createV4Market{value: SEED}(
            coin, bytes32(++saltNonce), bytes32(++saltNonce), none, new bytes[](0)
        ) returns (
            address m, address up, address down
        ) {
            _record(ListingLib.coinKey(coin), m, up, down);
            listedBlocked[m] = blocked;
            ++v4Listings;
            _checkRoute(m, coin, address(0), "listV4");
        } catch {
            ++refusedListings;
        }
        _checkIsolation(h, address(0), "listV4");
    }

    /// C9: USDG on or off the quote allowlist; off closes every market priced in it (review #8), on reopens those
    /// nobody retired.
    function setQuote(bool listable) external {
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.setQuote(usdg, listable);
        if (!listable) ++routeClosures;
        _checkIsolation(h, address(0), "setQuote");
    }

    /// C9: a pin of a coin's USDG route: one of its USDG tier pools (0 when that tier has none: an unpin), or a bad one.
    function pinQuote(uint256 coinSeed, uint256 tierSeed, bool bad) external {
        address coin = coins[coinSeed % coins.length];
        address pool = bad ? address(0xBAD) : v3.getPool(coin, usdg, tiers[tierSeed % 4]);
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.pinQuotePool(coin, usdg, pool);
        _checkIsolation(h, address(0), "pinQuote");
    }

    /// C9: a pin of a launchpad coin's ETH route, which its V3 WETH pool and its v4 pool share (C3a C2): to its Montra
    /// pool's oracle (version 2 lists there; V3 markets on the coin close), to the V3 WETH pool (version 1 lists there;
    /// V4 markets close), or unpinned.
    function pinShared(uint256 coinSeed, uint256 which) external {
        address coin = ponsCoins[coinSeed % ponsCoins.length];
        address pool;
        uint256 w = which % 3;
        if (w == 0) {
            pool = roots.poolOracle(Montra.launchKey(coin));
        } else if (w == 1) {
            pool = v3.getPool(coin, weth, 10_000);
        }
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.pinPool(coin, pool);
        if (pool != address(0)) ++routeClosures;
        _checkIsolation(h, address(0), "pinShared");
    }

    /// The route's pin and binding right before a listing, for _checkRoute.
    function _routeBefore(address coin, address quote) internal {
        (_pinBefore, _boundBefore) = (registry.pinnedPoolFor(coin, quote), registry.coinPoolFor(coin, quote));
    }

    /// The route ghost: a successful listing on (coin, quote) sits on the route's pin when one was set, else on its
    /// binding when one was set, and the route is bound to its source afterwards.
    function _checkRoute(address m, address coin, address quote, string memory action) internal {
        address src = IMarketApi(m).config().source;
        (address pinned, address bound_) = (_pinBefore, _boundBefore);
        if (pinned != address(0) ? src != pinned : bound_ != address(0) && src != bound_) {
            _routeFail(string.concat(action, ": off its route's pin or binding"));
        }
        if (registry.coinPoolFor(coin, quote) != src) _routeFail(string.concat(action, ": the route not bound to it"));
    }

    function _routeFail(string memory why) internal {
        badRoute = true;
        badRouteWhy = why;
    }

    /// A reading of `tau` on a pool oracle, as post() stores it, unless that second is stored or out of its window.
    function _injectV4(address oracle, uint32 tau, int24 tick) internal {
        if (tau >= block.timestamp || block.timestamp >= uint256(tau) + 120) return;
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, tau, tick, uint160(2 ** 96 + uint256(uint24(tick))), LISTER);
    }

    function listFeed(uint256 feedSeed, uint256 versionSeed) external {
        if (markets.length >= MAX_MARKETS) return;
        bytes32 id = feedIds[feedSeed % feedIds.length];
        MarketFactory f = _liveFactory(versionSeed);
        bytes32[] memory h = _fingerprints();
        vm.deal(LISTER, SEED);
        vm.prank(LISTER);
        try f.createFeedMarket{value: SEED}(id, bytes32(++saltNonce), bytes32(++saltNonce)) returns (
            address m, address up, address down
        ) {
            _record(id, m, up, down);
        } catch {
            ++refusedListings;
        }
        _checkIsolation(h, address(0), "listFeed");
    }

    /// A pool on another tier (anyone can create one), with a stored pair.
    function addTier(uint256 coinSeed, uint256 tierSeed) external {
        address coin = coins[coinSeed % coins.length];
        uint24 fee = tiers[tierSeed % 4];
        if (v3.getPool(coin, weth, fee) != address(0)) return;
        bytes32[] memory h = _fingerprints();
        // casting to 'int24' is safe because the value is below 200
        // forge-lint: disable-next-line(unsafe-typecast)
        V3PoolMock p = V3PoolMock(v3.createPool(coin, weth, fee, int24(int256(tierSeed % 200))));
        p.increaseObservationCardinalityNext(2);
        vm.warp(block.timestamp + 1);
        p.touch();
        vm.warp(block.timestamp + 1);
        _checkIsolation(h, address(0), "addTier");
    }

    function pin(uint256 coinSeed, uint256 tierSeed, bool bad) external {
        address coin = coins[coinSeed % coins.length];
        address pool = bad ? address(0xBAD) : v3.getPool(coin, weth, tiers[tierSeed % 4]);
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.pinPool(coin, pool);
        _checkIsolation(h, address(0), "pin");
    }

    /// Only the last coin is ever blocked, so the other three keep listing.
    function blockCoin() external {
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.blockCoin(coins[coins.length - 1]);
        _checkIsolation(h, address(0), "blockCoin");
    }

    /// Only the last feed is ever turned off (setFeed listable = false), so the others keep listing; every market on
    /// it closes and becomes retirable (fix round 2).
    function disableFeed() external {
        bytes32 id = feedIds[feedIds.length - 1];
        IRegistry.Feed memory f = registry.feed(id);
        if (!f.listable) return;
        f.listable = false;
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.setFeed(id, f);
        _checkIsolation(h, address(0), "disableFeed");
    }

    // ───────────────────────────── pool feeds (the memecoins plan, M1) ─────────────────────────────

    /// A memecoin's pool feed: the SignerSet's feed for one of four pools (three on Solana, one on Robinhood Chain)
    /// under one of three descriptions (two with the origin's quote, one with the other origin's), its listing round
    /// signed, listed by anyone through listPoolFeed or, with a market, through createPoolFeedMarket on a live version.
    /// A pool that has its feed refuses every other description, its feed delisted or not, and a wrong quote is refused.
    function listPoolFeed(uint256 poolSeed, uint256 descSeed, bool withMarket, uint256 versionSeed) external {
        if (withMarket && markets.length >= MAX_MARKETS) return;
        (bytes32 origin, bytes32 pool, string memory d) = _poolCandidate(poolSeed, descSeed);
        bytes32 source = keccak256(abi.encode("sagitta.pool.v1", origin, pool));
        IRelayedFeed f = IRelayedFeed(signerSet.deployFeed(source, 18, d));
        _signedRound(f, 1.5e11);
        bytes32 id = ListingLib.feedId(address(f));
        bool had = registry.feed(id).proxy != address(0);
        bytes32[] memory h = _fingerprints();
        if (withMarket) {
            MarketFactory fac = _liveFactory(versionSeed);
            vm.deal(LISTER, SEED);
            vm.prank(LISTER);
            try fac.createPoolFeedMarket{value: SEED}(
                address(f), origin, pool, d, bytes32(++saltNonce), bytes32(++saltNonce)
            ) returns (
                address m, address up, address down
            ) {
                _record(id, m, up, down);
                if (!had) _notePoolFeed(source, id, f);
            } catch {
                ++refusedListings;
            }
        } else {
            vm.prank(LISTER);
            try registry.listPoolFeed(address(f), origin, pool, d) {
                _notePoolFeed(source, id, f);
            } catch {
                ++poolFeedRefusals;
            }
        }
        _checkIsolation(h, address(0), "listPoolFeed");
    }

    /// A listed pool feed's signed round of up to ±3%, observed more than POOL_LAG after now.
    function poolRound(uint256 seed, int256 bps) external {
        if (poolFeeds.length == 0) return;
        IRelayedFeed f = poolFeeds[seed % poolFeeds.length];
        bytes32[] memory h = _fingerprints();
        vm.warp(block.timestamp + 16);
        (, int256 answer,,,) = f.latestRoundData();
        int256 next = answer * (10_000 + bound(bps, -300, 300)) / 10_000;
        _signedRound(f, next > 0 ? next : int256(1));
        _checkIsolation(h, address(0), "poolRound");
    }

    /// The timelock delists a listed pool feed (setFeed, listable = false), or relists that same feed in its own
    /// class: every market on it closes and becomes retirable, or reopens unless retired. Its pool keeps its feed.
    function delistPoolFeed(uint256 seed, bool relist) external {
        if (poolFeeds.length == 0) return;
        bytes32 id = ListingLib.feedId(address(poolFeeds[seed % poolFeeds.length]));
        IRegistry.Feed memory e = registry.feed(id);
        if (e.listable == relist) return;
        e.listable = relist;
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.setFeed(id, e);
        _checkIsolation(h, address(0), "delistPoolFeed");
    }

    /// A feed's pause (Scope.Feed; the M1 review): the guardian closes every market on one feed, a Chainlink feed or a
    /// pool feed, those listed while it holds included; the timelock reopens it.
    function pauseFeed(uint256 seed, bool on) external {
        uint256 i = seed % (feedIds.length + poolFeeds.length);
        bytes32 id = i < feedIds.length ? feedIds[i] : ListingLib.feedId(address(poolFeeds[i - feedIds.length]));
        bytes32[] memory h = _fingerprints();
        vm.prank(on ? GUARDIAN : TIMELOCK);
        if (on) registry.pause(IRegistry.Scope.Feed, id);
        else registry.unpause(IRegistry.Scope.Feed, id);
        _checkIsolation(h, address(0), "pauseFeed");
    }

    /// The pool and description a seed names: pools 1 to 3 on Solana and 4 on Robinhood Chain; two descriptions with
    /// the origin's quote, then one with the other origin's.
    function _poolCandidate(uint256 poolSeed, uint256 descSeed)
        internal
        pure
        returns (bytes32 origin, bytes32 pool, string memory d)
    {
        uint256 p = poolSeed % 4;
        origin = p == 3 ? ROBINHOOD : SOLANA;
        pool = bytes32(p + 1);
        uint256 k = descSeed % 3;
        if (p != 3) d = k == 0 ? "BONK / SOL" : k == 1 ? "WIF / SOL" : "BONK / ETH";
        else d = k == 0 ? "HEY / ETH" : k == 1 ? "MOO / ETH" : "HEY / SOL";
    }

    /// The pool ghost: a pool's first listed feed is recorded; a second one trips it.
    function _notePoolFeed(bytes32 source, bytes32 id, IRelayedFeed f) internal {
        bytes32 first = _feedOfPool[source];
        if (first == 0) {
            _feedOfPool[source] = id;
            poolSources.push(source);
            poolFeeds.push(f);
            ++poolFeedListings;
        } else if (first != id) {
            twoFeedsOnAPool = true;
        }
    }

    /// A round of `answer` on a pool feed observed now (a second later when its last round is from now), signed by
    /// the test signer for the keeper, who posts it.
    function _signedRound(IRelayedFeed f, int256 answer) internal {
        (,, uint256 lastObserved,,) = f.latestRoundData();
        if (lastObserved >= block.timestamp) vm.warp(lastObserved + 1);
        uint56 ref = ++postRef;
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 t = uint32(block.timestamp);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, f.postDigest(answer, t, ref, 0, KEEPER));
        vm.prank(KEEPER);
        f.post(answer, t, ref, 0, abi.encodePacked(r, s, v));
    }

    /// A reading whose time is after now: a pool feed's signed round observed more than POOL_LAG from now, else
    /// MarketDriver's.
    function _readingAfter(IMarketApi m) internal {
        IMarket.Config memory c = m.config();
        if (c.kind != IMarket.MarketKind.Feed || c.feedClass != IMarket.FeedClass.Pool) {
            _readingAfterNow(m);
            return;
        }
        vm.warp(block.timestamp + 17);
        (, int256 answer,,,) = IRelayedFeed(c.source).latestRoundData();
        _signedRound(IRelayedFeed(c.source), answer + 1);
    }

    function poolCount() external view returns (uint256) {
        return poolSources.length;
    }

    /// A pool's source and its first listed feed's id.
    function poolAt(uint256 i) external view returns (bytes32 source, bytes32 feedId) {
        source = poolSources[i];
        feedId = _feedOfPool[source];
    }

    /// The next pre-deployed version, in order.
    function addVersion() external {
        uint256 added = factories.length - 1;
        if (added == _pending.length) return;
        MarketFactory f = _pending[added];
        vm.prank(TIMELOCK);
        registry.addVersion(address(f));
        factories.push(f);
    }

    /// Never the newest version, so some factory can always list; one call in four acts.
    function sunsetVersion(uint256 versionSeed) external {
        uint16 count = registry.versionCount();
        if (count < 2 || versionSeed % 4 != 0) return;
        // casting to 'uint16' is safe because the value is below count
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 v = uint16(versionSeed % (count - 1)) + 1;
        if (registry.version(v).sunset) return;
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.sunsetVersion(v);
        _checkIsolation(h, address(0), "sunsetVersion");
    }

    /// One call in four acts, so markets trade between sunsets.
    function sunsetMarket(uint256 marketSeed) external {
        if (markets.length == 0 || marketSeed % 4 != 0) return;
        bytes32[] memory h = _fingerprints();
        vm.prank(TIMELOCK);
        registry.sunsetMarket(markets[marketSeed % markets.length]);
        _checkIsolation(h, address(0), "sunsetMarket");
    }

    /// retire() where the Registry allows it; with `freeze`, the real D-67 path for a market that is not Frozen yet
    /// (the timelock's sunset, retire(), a reading after the latch on the shared source, pokes until the freeze, since
    /// a Feed market applies at most 32 rounds per call). Only that market may change.
    function retireAndFreeze(uint256 marketSeed, bool freeze) external {
        if (markets.length == 0 || marketSeed % 3 != 0) return;
        address m = markets[marketSeed % markets.length];
        bytes32[] memory h = _fingerprints();
        if (IMarketApi(m).config().kind == IMarket.MarketKind.V4) {
            _retireAndFreezeV4(IMarketApi(m), freeze);
            _checkIsolation(h, m, "retireAndFreeze");
            return;
        }
        if (IMarketApi(m).status() == IMarket.Status.Active && registry.isRetired(m)) IMarketApi(m).retire();
        if (freeze && IMarketApi(m).status() != IMarket.Status.Frozen) {
            if (IMarketApi(m).status() == IMarket.Status.Active) _driveSunset(m, TIMELOCK);
            _readingAfter(IMarketApi(m));
            for (uint256 k; k < 4 && IMarketApi(m).status() != IMarket.Status.Frozen; ++k) {
                IMarketApi(m).poke();
            }
            require(IMarketApi(m).status() == IMarket.Status.Frozen, "ListingHandler: not frozen");
        }
        _checkIsolation(h, m, "retireAndFreeze");
    }

    /// A V4 market: retire() where the Registry allows it; with `freeze`, an Active one is sunset and retired now, every
    /// queued target still provable and the retire barrier's (retireTime + 1) are posted, and pokes follow. Best effort:
    /// a ticket whose target is out of its window may hold the freeze for a later call.
    function _retireAndFreezeV4(IMarketApi m, bool freeze) internal {
        if (m.status() == IMarket.Status.Active && registry.isRetired(address(m))) m.retire();
        if (!freeze || m.status() != IMarket.Status.Active) return;
        _driveSunset(address(m), TIMELOCK);
        vm.warp(block.timestamp + 2);
        address o = m.config().source;
        (uint64 head, uint64 tail) = m.queue();
        for (uint256 id = head; id < tail && id < head + 16; ++id) {
            (IMarket.Ticket memory t,) = m.ticket(id);
            // forge-lint: disable-next-line(unsafe-typecast)
            _injectV4(o, uint32(t.commitTime + 1), 0);
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        _injectV4(o, uint32(m.state().retireTime + 1), 0);
        for (uint256 k; k < 4 && m.status() != IMarket.Status.Frozen; ++k) {
            m.poke();
        }
    }

    // ───────────────────────────── trading ─────────────────────────────

    function mint(uint256 marketSeed, uint256 actorSeed, bool up, uint256 amount) external {
        if (markets.length == 0) return;
        address m = markets[marketSeed % markets.length];
        address who = actors[actorSeed % 3];
        amount = bound(amount, 1e15, 3 ether);
        bytes32[] memory h = _fingerprints();
        vm.prank(who);
        try IMarketApi(m).commitMint{value: amount}(_side(up), who, address(0), address(0)) {
            ++commits;
        } catch {}
        _checkIsolation(h, m, "mint");
    }

    function redeem(uint256 marketSeed, uint256 actorSeed, bool up, uint256 frac) external {
        if (markets.length == 0) return;
        address m = markets[marketSeed % markets.length];
        address who = actors[actorSeed % 3];
        uint256 held =
            ISideToken(up ? _ups[marketSeed % markets.length] : _downs[marketSeed % markets.length]).balanceOf(who);
        uint256 shares = held * bound(frac, 1, 100) / 100;
        if (shares == 0) return;
        bytes32[] memory h = _fingerprints();
        uint256 fee = _proofFeeOf(IMarketApi(m));
        vm.prank(who);
        try IMarketApi(m).commitRedeem{value: fee}(_side(up), shares, who, address(0)) {
            ++commits;
        } catch {}
        _checkIsolation(h, m, "redeem");
    }

    /// Executes the first market from the seed on that has a ticket waiting (else the seeded one).
    function execute(uint256 marketSeed) external {
        if (markets.length == 0) return;
        address m = markets[_waiting(marketSeed)];
        bytes32[] memory h = _fingerprints();
        vm.prank(KEEPER);
        try IMarketApi(m).execute(64, KEEPER) returns (IMarket.Progress memory p) {
            fills += p.tickets;
            readings += p.readings;
        } catch {}
        _checkIsolation(h, m, "execute");
    }

    function claim(uint256 marketSeed, uint256 actorSeed) external {
        if (markets.length == 0) return;
        address m = markets[marketSeed % markets.length];
        address who = actorSeed % 4 == 3 ? KEEPER : actors[actorSeed % 4];
        if (IMarketApi(m).owed(who) == 0) return;
        bytes32[] memory h = _fingerprints();
        vm.prank(who);
        IMarketApi(m).claim(who);
        _checkIsolation(h, m, "claim");
    }

    /// One trading round in one market: a mint on each side, its source moves (a push and a second write on its
    /// pool, or a feed round more than FEED_LAG later), and an execute. Only that market may change: the other markets
    /// on the same pool or feed apply the move when they are next poked, from their own pots.
    function cycle(uint256 marketSeed, uint256 amount, int256 tickSeed) external {
        if (markets.length == 0) return;
        address m = markets[marketSeed % markets.length];
        amount = bound(amount, 1e15, 2 ether);
        bytes32[] memory h = _fingerprints();
        for (uint256 k; k < 2; ++k) {
            address who = actors[(marketSeed % 3 + k) % 3];
            vm.prank(who);
            try IMarketApi(m).commitMint{value: amount / (k + 1) + 1e15}(_side(k == 0), who, address(0), address(0)) {
                ++commits;
            } catch {}
        }
        IMarket.Config memory c = IMarketApi(m).config();
        if (c.kind == IMarket.MarketKind.V4) {
            // both mints' target (now + 1), proven on the market's pool oracle, shared with the coin's other V4 markets
            vm.warp(block.timestamp + 2);
            // forge-lint: disable-next-line(unsafe-typecast)
            _injectV4(c.source, uint32(block.timestamp - 1), int24(bound(tickSeed, -600, 600)));
        } else if (c.kind == IMarket.MarketKind.Pool) {
            vm.warp(block.timestamp + 1);
            // casting to 'int24' is safe because the value is bounded to ±600
            // forge-lint: disable-next-line(unsafe-typecast)
            V3PoolMock(c.source).swap(int24(bound(tickSeed, -600, 600)));
            vm.warp(block.timestamp + 1);
            V3PoolMock(c.source).touch();
        } else if (c.feedClass == IMarket.FeedClass.Pool) {
            // a pool feed's signed round of up to ±3%, observed more than POOL_LAG after the mints
            vm.warp(block.timestamp + 16);
            (, int256 answer,,,) = IRelayedFeed(c.source).latestRoundData();
            int256 next = answer * (10_000 + bound(tickSeed, -300, 300)) / 10_000;
            _signedRound(IRelayedFeed(c.source), next > 0 ? next : int256(1));
        } else {
            MockChainlinkProxy proxy = MockChainlinkProxy(c.source);
            MockAggregator agg = MockAggregator(proxy.phaseAggregators(proxy.phaseId()));
            vm.warp(block.timestamp + 61);
            (, int256 answer,,,) = agg.latestRoundData();
            int256 next = answer * (10_000 + bound(tickSeed, -300, 300)) / 10_000;
            agg.setRound(agg.latestRound() + 1, next > 0 ? next : int256(1), block.timestamp, block.timestamp);
        }
        vm.prank(KEEPER);
        try IMarketApi(m).execute(64, KEEPER) returns (IMarket.Progress memory p) {
            fills += p.tickets;
            readings += p.readings;
        } catch {}
        _checkIsolation(h, m, "cycle");
    }

    /// A push held across the end of a second (or a plain move) and a second write: on the pool of the first Pool
    /// market from the seed on with a ticket waiting, else on a seeded tier of a seeded coin. Either way the two
    /// writes mature every ticket waiting on that pool.
    function push(uint256 coinSeed, uint256 tierSeed, int256 tickSeed) external {
        V3PoolMock p = V3PoolMock(v3.getPool(coins[coinSeed % coins.length], weth, tiers[tierSeed % 4]));
        if (markets.length != 0) {
            IMarket.Config memory c = IMarketApi(markets[_waiting(coinSeed)]).config();
            if (c.kind == IMarket.MarketKind.Pool) p = V3PoolMock(c.source);
        }
        if (address(p) == address(0)) return;
        bytes32[] memory h = _fingerprints();
        vm.warp(block.timestamp + 1);
        // casting to 'int24' is safe because the value is bounded to ±600
        // forge-lint: disable-next-line(unsafe-typecast)
        p.swap(int24(bound(tickSeed, -600, 600)));
        vm.warp(block.timestamp + 1);
        p.touch();
        _checkIsolation(h, address(0), "push");
    }

    /// A feed round of up to ±3%, observed more than FEED_LAG after now.
    function round(uint256 feedSeed, int256 bps) external {
        MockChainlinkProxy proxy = MockChainlinkProxy(ListingLib.proxyOf(feedIds[feedSeed % feedIds.length]));
        MockAggregator agg = MockAggregator(proxy.phaseAggregators(proxy.phaseId()));
        bytes32[] memory h = _fingerprints();
        vm.warp(block.timestamp + 61);
        (, int256 answer,,,) = agg.latestRoundData();
        int256 next = answer * (10_000 + bound(bps, -300, 300)) / 10_000;
        agg.setRound(agg.latestRound() + 1, next > 0 ? next : int256(1), block.timestamp, block.timestamp);
        _checkIsolation(h, address(0), "round");
    }

    // ───────────────────────────── ghost ─────────────────────────────

    /// The index of the first market from the seed on with a ticket waiting, else the seeded index.
    function _waiting(uint256 seed) internal view returns (uint256) {
        uint256 n = markets.length;
        for (uint256 k; k < n; ++k) {
            uint256 i = (seed % n + k) % n;
            (uint64 head, uint64 tail) = IMarketApi(markets[i]).queue();
            if (head < tail) return i;
        }
        return seed % n;
    }

    /// A seeded version if it is live, else the newest (never sunset by this handler).
    function _liveFactory(uint256 versionSeed) internal view returns (MarketFactory f) {
        f = factories[versionSeed % factories.length];
        if (!registry.isLiveFactory(address(f))) f = factories[factories.length - 1];
    }

    function _side(bool up) internal pure returns (IMarket.Side) {
        return up ? IMarket.Side.Up : IMarket.Side.Down;
    }

    /// The proof fee a redeem commit pays: a V4 market's unless Frozen, else 0.
    function _proofFeeOf(IMarketApi m) internal view returns (uint256) {
        IMarket.Config memory c = m.config();
        return c.kind == IMarket.MarketKind.V4 && m.status() != IMarket.Status.Frozen ? c.proofFee : 0;
    }

    function _record(bytes32 key, address m, address up, address down) internal {
        if (!_knownKey[key]) {
            _knownKey[key] = true;
            keys.push(key);
        } else {
            ++repeatListings;
        }
        if (_seen[m] || _seen[up] || _seen[down]) duplicateAddress = true;
        _seen[m] = true;
        _seen[up] = true;
        _seen[down] = true;
        _marketsOf[key].push(m);
        markets.push(m);
        _ups.push(up);
        _downs.push(down);
        ++listings;
    }

    function _fingerprint(uint256 i) internal view returns (bytes32) {
        address m = markets[i];
        return keccak256(
            abi.encode(
                IMarketApi(m).state(),
                m.balance,
                ISideToken(_ups[i]).totalSupply(),
                ISideToken(_downs[i]).totalSupply(),
                IMarketApi(m).owed(KEEPER)
            )
        );
    }

    function _fingerprints() internal view returns (bytes32[] memory h) {
        h = new bytes32[](markets.length);
        for (uint256 i; i < h.length; ++i) {
            h[i] = _fingerprint(i);
        }
    }

    /// Every market that existed before the action, except the one it acted on, must be exactly as it was.
    function _checkIsolation(bytes32[] memory h, address touched, string memory action) internal {
        for (uint256 i; i < h.length; ++i) {
            if (markets[i] != touched && _fingerprint(i) != h[i]) {
                isolationBroken = true;
                isolationWhy = action;
            }
        }
    }

    function keyCount() external view returns (uint256) {
        return keys.length;
    }

    function marketCount() external view returns (uint256) {
        return markets.length;
    }

    function marketsOf(bytes32 key) external view returns (address[] memory) {
        return _marketsOf[key];
    }

    function maxPerKey() external view returns (uint256 n) {
        for (uint256 i; i < keys.length; ++i) {
            uint256 k = _marketsOf[keys[i]].length;
            if (k > n) n = k;
        }
    }
}

/// I23 and (b) under any schedule: any number of markets per coin, pool or feed across fee tiers and versions, each at
/// its own addresses with one nonce per registration; every side token blocked and no blocked coin ever listed; every
/// gate open exactly while its own market is unretired and its own route open (its coin and underlying unblocked, its
/// quote listable, its route unpinned or pinned to its own source; a Feed market's feed listable); every Pool market
/// priced by a standard-tier pool of its own coin and quote, every V4 market by its coin's pool oracle; every listing on
/// its route's pin, else its binding (C9: V4, quote markets, setQuote, quote pins and the shared ETH route's pins); each
/// market solvent on its own; and no action on one market, its source or the Registry ever changes another market.
/// M1: pool feeds listed by anyone, one feed per pool ever, and a feed's pause, which closes every gate on the feed and
/// retires nothing. The handler catches the reverts it expects, so any other revert fails the run.
/// forge-config: default.invariant.fail-on-revert = true
contract ListingInvariantsTest is ListingFixture {
    address internal constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    uint256 internal constant SIGNER_KEY = 0x5161E5;

    ListingHandler internal handler;
    uint24[4] internal tiers = [uint24(100), 500, 3000, 10_000];
    V4StateRoots internal roots;
    V4MarketFactory internal v4f;
    ProbeTokenMock internal usdg;

    function setUp() public override {
        super.setUp();
        // C9: version 2 is the V4 factory, as at launch; the later version-1-type factories follow it
        roots = new V4StateRoots(PM);
        v4f = new V4MarketFactory(
            2, address(registry), address(impl), address(roots), address(weth), address(stocks), SEED
        );
        vm.prank(TIMELOCK);
        registry.addVersion(address(v4f));
        PonsMocks.install();
        MontraMocks.installHook();
        ListingHandler.Extra memory extra;
        (extra.v4f, extra.roots) = (v4f, roots);
        extra.ponsCoins = new address[](2);
        for (uint256 i; i < 2; ++i) {
            // a launchpad coin: a graduated Montra launch quoted in HYPE (version 2 lists it there) with a Pons V2
            // record (version 1 refuses it unless pinned); the first also has a V3 WETH pool
            ProbeTokenMock c = _coin(string.concat("P", vm.toString(i)));
            MontraMocks.launch(address(c), 2, 0);
            (,, int24 ts) = PonsV2.stack(0);
            PonsMocks.factory(0).setLaunch(address(c), true, address(0), 0, ts, 2, 50);
            if (i == 0) _pool(address(c), 10_000, 0);
            extra.ponsCoins[i] = address(c);
        }
        usdg = _coin("USDG");
        vm.prank(TIMELOCK);
        registry.setQuote(address(usdg), true);
        extra.usdg = address(usdg);
        address[] memory coins = new address[](4);
        for (uint256 i; i < 4; ++i) {
            ProbeTokenMock c = _coin(string.concat("C", vm.toString(i)));
            // casting to 'int24' is safe because i < 4
            // forge-lint: disable-next-line(unsafe-typecast)
            _pool(address(c), 10_000, int24(int256(i)));
            coins[i] = address(c);
        }
        // quote pools: the first two coins on USDG's 1% tier, the first also on its 0.3% tier (a quote pin decides)
        for (uint256 i; i < 2; ++i) {
            _quotePool(coins[i], 10_000);
        }
        _quotePool(coins[0], 3000);
        bytes32[] memory ids = new bytes32[](2);
        (, ids[0]) = _feed("ETH", IMarket.FeedClass.Crypto);
        (, ids[1]) = _feed("NVDA", IMarket.FeedClass.Equity24x5);
        // M1: a SignerSet is the feed owner from here on (the two feeds above were set under FEED_OWNER), so pool feeds
        // list through listPoolFeed; its own admin (this test) is never used
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(SIGNER_KEY);
        SignerSet set = new SignerSet(address(this), address(this), GUARDIAN, address(0), signers, 1);
        vm.prank(TIMELOCK);
        registry.setFeedOwner(address(set));
        (extra.signerSet, extra.signerKey) = (ISignerSet(address(set)), SIGNER_KEY);
        MarketFactory[] memory later = new MarketFactory[](3);
        for (uint256 i; i < 3; ++i) {
            // casting to 'uint16' is safe because i < 3
            // forge-lint: disable-next-line(unsafe-typecast)
            uint16 v = uint16(i + 3);
            later[i] = new MarketFactory(
                v, address(registry), address(impl), address(v3), address(weth), address(stocks), SEED
            );
        }
        handler = new ListingHandler(registry, v3, address(weth), factory, later, coins, ids, extra);
        targetContract(address(handler));
    }

    /// A coin/USDG pool on `fee` with one stored pair.
    function _quotePool(address coin, uint24 fee) internal {
        V3PoolMock p = V3PoolMock(v3.createPool(coin, address(usdg), fee, 0));
        p.increaseObservationCardinalityNext(2);
        vm.warp(block.timestamp + 1);
        p.touch();
        vm.warp(block.timestamp + 1);
    }

    /// Owner, 2026-11-10: the Registry stays sealed (ListingFixture seals it once the timelock has set it up), every
    /// listing came after the seal, and its bootstrapper (this fixture) can neither seal nor bootstrap again.
    function invariant_registrySealed() public {
        assertTrue(registry.isSealed(), "the Registry is not sealed");
        try registry.seal() {
            fail();
        } catch (bytes memory err) {
            assertEq(err, abi.encodeWithSelector(IRegistry.AlreadySealed.selector), "seal() after the seal");
        }
        IRegistry.Setup memory none;
        try registry.bootstrap(none) {
            fail();
        } catch (bytes memory err) {
            assertEq(err, abi.encodeWithSelector(IRegistry.AlreadySealed.selector), "bootstrap() after the seal");
        }
    }

    function invariant_listingsDistinctAndCounted() public view {
        assertFalse(handler.duplicateAddress(), "a market or side-token address repeated");
        uint256 n = handler.keyCount();
        for (uint256 i; i < n; ++i) {
            bytes32 key = handler.keys(i);
            assertEq(registry.listingNonce(key), handler.marketsOf(key).length, "one nonce per registration");
        }
    }

    function invariant_sideTokensBlockedAndNoBlockedCoinListed() public view {
        uint256 n = handler.marketCount();
        for (uint256 i; i < n; ++i) {
            address m = handler.markets(i);
            IRegistry.MarketRecord memory r = registry.record(m);
            assertTrue(registry.coinBlocked(r.listing.upToken));
            assertTrue(registry.coinBlocked(r.listing.downToken));
            assertFalse(handler.listedBlocked(m), "a blocked coin listed");
            (bool open,) = registry.mintGate(m);
            // a gate closes, and the market becomes retirable, for its own sunset or once its own pricing route is
            // closed: (Pool and V4) its coin or underlying blocked, its quote delisted (C3, review #8) or its route
            // pinned to another pool (C3a C2; the ETH route is one route for WETH V3 and native-ETH V4 markets),
            // (Feed) its feed not listable (fix rounds 1 and 2, O-9)
            bool routeShut = r.listing.kind == IMarket.MarketKind.Feed
                ? !registry.feed(r.listing.feedId).listable
                : _routeShut(r.listing);
            bool sunset = r.sunset || registry.version(r.version).sunset;
            assertEq(registry.isRetired(m), sunset || routeShut, "retirable for its own sunset or its own route");
            // a feed's pause (M1) closes the gate of every market on the feed and retires none
            bool feedPaused =
                r.listing.kind == IMarket.MarketKind.Feed && registry.paused(IRegistry.Scope.Feed, r.listing.feedId);
            assertEq(
                open, !registry.isRetired(m) && !feedPaused, "a gate follows its own sunset, route and feed's pause"
            );
        }
    }

    /// The memecoins plan, M1 (its review): one feed per pool, ever. No pool listed a second feed (the pool ghost), and
    /// each pool's first feed is its poolFeedOf and stays in the Pool class, listed or delisted.
    function invariant_onePoolOneFeed() public view {
        assertFalse(handler.twoFeedsOnAPool(), "a pool listed a second feed");
        uint256 n = handler.poolCount();
        for (uint256 i; i < n; ++i) {
            (bytes32 source, bytes32 id) = handler.poolAt(i);
            assertEq(registry.poolFeedOf(source), id, "poolFeedOf names the pool's first feed");
            assertEq(uint8(registry.feed(id).feedClass), uint8(IMarket.FeedClass.Pool));
        }
    }

    /// The record's route, closed: the coin or its underlying blocked, a quote (other than the ETH route's WETH)
    /// delisted, or the route pinned to a pool other than the market's source.
    function _routeShut(IRegistry.Listing memory l) internal view returns (bool) {
        if (registry.coinBlocked(l.coin)) return true;
        if (l.underlying != address(0) && registry.coinBlocked(l.underlying)) return true;
        if (l.quote != address(0) && l.quote != address(weth) && !registry.quoteListable(l.quote)) return true;
        address pin = registry.pinnedPoolFor(l.coin, l.quote);
        return pin != address(0) && pin != l.source;
    }

    function invariant_poolMarketsPriceATierPoolOfTheirCoin() public view {
        uint256 n = handler.marketCount();
        for (uint256 i; i < n; ++i) {
            IMarket.Config memory c = IMarketApi(handler.markets(i)).config();
            if (c.kind == IMarket.MarketKind.V4) {
                // C9: a pool oracle of the V4 factory's roots, on the coin's own (native ETH, coin) pool
                assertTrue(roots.isPoolOracle(c.source), "a V4 market reads a pool oracle of its roots");
                PoolKey memory k = IV4PoolOracle(c.source).key();
                assertTrue(k.currency0 == address(0) && k.currency1 == c.coin, "on its own coin's ETH pool");
                continue;
            }
            if (c.kind != IMarket.MarketKind.Pool) continue;
            bool tier;
            for (uint256 f; f < 4; ++f) {
                if (c.source == v3.getPool(c.coin, c.quote, tiers[f])) tier = true;
            }
            assertTrue(tier, "priced by a standard-tier pool of its own coin and quote");
        }
    }

    /// C9: every listing sat on its route's pin when one was set, else on its binding, and bound the route to itself.
    function invariant_listingsFollowPinsAndBindings() public view {
        assertFalse(handler.badRoute(), handler.badRouteWhy());
    }

    function invariant_eachMarketSolventOnItsOwn() public view {
        uint256 n = handler.marketCount();
        for (uint256 i; i < n; ++i) {
            IMarketApi m = IMarketApi(handler.markets(i));
            assertGe(address(m).balance, m.liabilities(), "balance >= pots + escrow + owed + accrued");
        }
    }

    function invariant_noActionReachesAnotherMarket() public view {
        assertFalse(handler.isolationBroken(), handler.isolationWhy());
    }

    /// A fixed schedule through the same handler, so the invariants are not vacuous: two markets on one pool and two
    /// on one feed, trading and a held push in all of them, a second version listing the coin a third time, a second
    /// tier and a pin, and one market's freeze while the others trade on.
    /// C9: the V4 factory, quote markets, setQuote and quote pins, and the shared ETH route's pins, through the same
    /// handler: a launchpad coin on its v4 pool twice, trading on the shared oracle; its ETH route pinned to its V3 WETH
    /// pool (the V4 markets close, version 1 lists it there), then back to the pool oracle (the V3 market closes); USDG
    /// markets on a coin with one quote tier and, after a quote pin, on one with two; USDG delisted and listed again.
    function test_handlerScheduleCoversV4QuotesAndSharedPins() public {
        handler.listV4(0, 100); // launchpad coin 0 on its Montra pool
        handler.listV4(0, 100); // again: the binding
        assertEq(handler.v4Listings(), 2);
        handler.cycle(0, 0.5 ether, 40);
        handler.cycle(1, 0.5 ether, -40);
        handler.pinShared(0, 1); // the ETH route to coin 0's V3 WETH pool
        handler.listPool(3 << 8, 3, 0); // launchpad coin 0: version 1 lists it on the pinned V3 pool
        handler.listV4(0, 100); // refused: the route is pinned to a V3 pool
        handler.pinShared(0, 0); // back to the pool oracle: the V3 market closes, the V4 ones reopen
        handler.listQuote(1, 3, 0); // coin 1: one USDG tier
        handler.listQuote(0, 3, 0); // coin 0: two USDG tiers, no pin: refused
        handler.pinQuote(0, 3, false); // coin 0's USDG 1% pool
        handler.listQuote(0, 3, 0);
        assertEq(handler.quoteListings(), 2);
        handler.setQuote(false); // both USDG markets close
        handler.setQuote(true);
        handler.retireAndFreeze(0, true); // a V4 market: sunset, retire, its barrier posted, frozen
        assertEq(handler.listings(), 5);
        assertEq(uint8(IMarketApi(handler.markets(0)).status()), uint8(IMarket.Status.Frozen));
        invariant_listingsDistinctAndCounted();
        invariant_sideTokensBlockedAndNoBlockedCoinListed();
        invariant_poolMarketsPriceATierPoolOfTheirCoin();
        invariant_listingsFollowPinsAndBindings();
        invariant_eachMarketSolventOnItsOwn();
        invariant_noActionReachesAnotherMarket();
    }

    function test_handlerScheduleListsManyPerKey() public {
        handler.listPool(0, 3, 0);
        handler.listPool(0, 3, 0);
        handler.listFeed(0, 0);
        handler.listFeed(0, 0);
        for (uint256 i; i < 4; ++i) {
            handler.mint(i, i, true, 1 ether);
            handler.mint(i, i + 1, false, 0.5 ether + i * 0.1 ether);
        }
        handler.push(0, 3, 0);
        handler.round(0, 30);
        for (uint256 i; i < 4; ++i) {
            handler.execute(i);
        }
        handler.push(0, 3, 250);
        handler.round(0, 120);
        for (uint256 i; i < 4; ++i) {
            handler.execute(i);
        }
        handler.addVersion();
        handler.listPool(0, 3, 1);
        handler.addTier(0, 1);
        handler.pin(0, 3, false);
        handler.listPool(0, 3, 1);
        handler.retireAndFreeze(0, true);
        handler.redeem(1, 1, true, 50);
        handler.push(0, 3, -120);
        handler.execute(1);
        handler.claim(1, 3);
        assertEq(handler.listings(), 6);
        assertEq(handler.maxPerKey(), 4, "four markets on one coin");
        assertGt(handler.fills(), 7);
        assertEq(uint8(IMarketApi(handler.markets(0)).status()), uint8(IMarket.Status.Frozen));
        assertEq(uint8(IMarketApi(handler.markets(1)).status()), uint8(IMarket.Status.Active));
        invariant_listingsDistinctAndCounted();
        invariant_sideTokensBlockedAndNoBlockedCoinListed();
        invariant_poolMarketsPriceATierPoolOfTheirCoin();
        invariant_listingsFollowPinsAndBindings();
        invariant_eachMarketSolventOnItsOwn();
        invariant_noActionReachesAnotherMarket();
    }

    /// M1 through the same handler: a Solana pool's feed listed alone, then a market on it, and a Robinhood Chain pool's
    /// feed with its market in one call; another description of a listed pool and a wrong quote refused; trading,
    /// rounds and executions on the pool feeds; a feed's pause closing every market on it, one listed during the pause
    /// included, until the timelock reopens it; the timelock's delisting of a pool feed, after which its pool still
    /// refuses another description, and its relisting of the same feed; and a pool-feed market's freeze.
    function test_handlerScheduleListsPoolFeeds() public {
        handler.listPoolFeed(0, 0, false, 0); // pool 1 (Solana), "BONK / SOL", with no market
        handler.listPoolFeed(0, 0, true, 0); // a market on it: the feed is not listed again
        handler.listPoolFeed(3, 0, true, 0); // pool 4 (Robinhood Chain), "HEY / ETH", and its market
        assertEq(handler.poolFeedListings(), 2);
        handler.listPoolFeed(0, 1, false, 0); // pool 1, "WIF / SOL": the pool has its feed
        handler.listPoolFeed(1, 2, false, 0); // pool 2, "BONK / ETH": not Solana's quote
        handler.listPoolFeed(3, 1, true, 0); // pool 4, "MOO / ETH", with a market: the pool has its feed
        assertEq(handler.poolFeedRefusals(), 2);
        assertEq(handler.refusedListings(), 1);
        handler.cycle(0, 1 ether, 50);
        handler.cycle(1, 1 ether, -50);
        handler.poolRound(0, 120);
        handler.poolRound(1, -120);
        handler.execute(0);
        handler.execute(1);
        assertGt(handler.fills(), 3);
        handler.pauseFeed(2, true); // feed 2 is the first pool feed (pool 1's), after the two Chainlink feeds
        handler.listPoolFeed(0, 0, true, 0); // a market on pool 1 during the pause: it lists closed
        uint256 commits = handler.commits();
        handler.mint(2, 0, true, 1 ether); // refused by its gate
        assertEq(handler.commits(), commits, "a market listed during the feed's pause is closed");
        invariant_sideTokensBlockedAndNoBlockedCoinListed();
        handler.pauseFeed(2, false);
        handler.delistPoolFeed(0, false); // the timelock delists pool 1's feed: its two markets close
        handler.listPoolFeed(0, 1, false, 0); // "WIF / SOL" on the delisted pool: refused still
        assertEq(handler.poolFeedRefusals(), 3);
        invariant_sideTokensBlockedAndNoBlockedCoinListed();
        handler.delistPoolFeed(0, true); // and relists that same feed
        handler.retireAndFreeze(3, true); // market 0, pool 1's first: sunset, retire, a round after the latch, frozen
        assertEq(uint8(IMarketApi(handler.markets(0)).status()), uint8(IMarket.Status.Frozen));
        assertEq(uint8(IMarketApi(handler.markets(2)).status()), uint8(IMarket.Status.Active));
        assertEq(handler.poolFeedListings(), 2);
        assertEq(handler.listings(), 3);
        invariant_listingsDistinctAndCounted();
        invariant_sideTokensBlockedAndNoBlockedCoinListed();
        invariant_listingsFollowPinsAndBindings();
        invariant_eachMarketSolventOnItsOwn();
        invariant_noActionReachesAnotherMarket();
        invariant_onePoolOneFeed();
    }
}
