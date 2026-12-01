// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarketFactory} from "../interfaces/IMarketFactory.sol";
import {IMarket} from "../interfaces/IMarket.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {IUniswapV3PoolOracle, IUniswapV3FactoryMin, ILaunchedCoin} from "../interfaces/IExternal.sol";
import {FactoryBase} from "./FactoryBase.sol";
import {ListingLib} from "./lib/ListingLib.sol";
import {PonsV2} from "./lib/PonsV2.sol";

/// @title MarketFactory
/// @notice Version 1. Permissionless listing of a memecoin on its canonical coin/WHYPE Uniswap V3 pool and of an
///         allowlisted Chainlink feed (core.md v2 §3.4, §6.1, §6.2), a memecoin's relayed pool feed among them
///         (createPoolFeedMarket lists the feed first when it has no entry). Each listing deploys two side-token clones
///         at the lister's CREATE2 salts and the market clone, seeds the market with 2·DUST (it takes its first reading
///         or reverts NoReading), names the side tokens and registers the market. A coin, pool or feed may carry any
///         number of markets (owner update, 2026-11-04): each is its own clone, seeded and funded on its own. A coin a
///         Pons V2 stack launched lists only on its graduated v4 pool (V4MarketFactory), unless pinned (C3, O-1).
/// @dev A coin lists on its canonical pool only, and `upOnRise = coin < WETH`. A later listing on a coin pays its own
/// seed and nothing for a cardinality raise an earlier
///      listing already made. The shared listing code is FactoryBase's (C3). The only non-static external call
///      outside our own contracts is the canonical pool's increaseObservationCardinalityNext, and that pool is always
///      a V3 factory getPool result. Rule zero: slot0 is read for observationCardinalityNext only.
contract MarketFactory is FactoryBase, IMarketFactory {
    // ───────────────────────────── constants ─────────────────────────────

    /// @notice The cardinality a listing raises its pool to (§12): the executor slack before a ticket's anchor is lost.
    uint16 internal constant MIN_CARDINALITY = 1024;
    /// @notice The standard Uniswap V3 fee tiers.
    uint24 internal constant TIER_100 = 100;
    uint24 internal constant TIER_500 = 500;
    uint24 internal constant TIER_3000 = 3000;
    uint24 internal constant TIER_10000 = 10_000;

    // slither-disable-next-line naming-convention
    address internal immutable V3_FACTORY;

    /// @param version_ This factory's version number (the Registry's next one when it is added).
    /// @param registry_ The Registry.
    /// @param marketImpl_ The Market implementation every listing clones.
    /// @param v3Factory_ The Uniswap V3 factory on this chain; zero on Elysium, where no Pool market lists.
    /// @param weth_ The wrapped coin on this chain (WHYPE on Elysium).
    /// @param stockFactory_ Robinhood's StockFactory (0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046 on chain 4663);
    ///        zero exactly when v3Factory_ is.
    /// @param seedWei_ The seed each listing sends: the implementation's 2·DUST (Registry.addVersion checks it).
    constructor(
        uint16 version_,
        address registry_,
        address marketImpl_,
        address v3Factory_,
        address weth_,
        address stockFactory_,
        uint256 seedWei_
    ) FactoryBase(version_, registry_, marketImpl_, weth_, stockFactory_, seedWei_) {
        if ((v3Factory_ == address(0)) != (stockFactory_ == address(0))) revert BadParams();
        V3_FACTORY = v3Factory_;
    }

    // ───────────────────────────── listings ─────────────────────────────

    /// @inheritdoc IMarketFactory
    function createPoolMarket(address coin, uint24 fee, bytes32 upSalt, bytes32 downSalt)
        external
        payable
        nonReentrant
        returns (address market, address upToken, address downToken)
    {
        return _listPool(coin, WETH, fee, upSalt, downSalt);
    }

    /// @inheritdoc IMarketFactory
    function createQuoteMarket(address coin, address quote, uint24 fee, bytes32 upSalt, bytes32 downSalt)
        external
        payable
        nonReentrant
        returns (address market, address upToken, address downToken)
    {
        // C3: an allowlisted quote other than WHYPE (the HYPE route lists through createPoolMarket), never the coin
        if (quote == WETH || quote == coin || !IRegistry(REGISTRY).quoteListable(quote)) {
            revert QuoteNotListable(quote);
        }
        return _listPool(coin, quote, fee, upSalt, downSalt);
    }

    /// @dev One coin/quote V3 listing: the coin checks, the Pons V2 refusal (unless the route is pinned), the canonical
    ///      pool of the route, the cardinality raise and the clones. The market measures the coin against its quote
    ///      from that pool alone (upOnRise = coin < quote); pots, fees and payouts stay in HYPE.
    function _listPool(address coin, address quote, uint24 fee, bytes32 upSalt, bytes32 downSalt)
        internal
        returns (address market, address upToken, address downToken)
    {
        // Elysium (docs/decisions.md, "Markets"): no V3 factory, so no pool and no Pool market; the selectors stay
        if (V3_FACTORY == address(0)) revert NoPool();
        _checkLiveAndSeed();
        address underlying = _checkCoin(coin);
        (address pool, bool designated) = _routePool(coin, quote, fee);
        return _create(
            Spec({
                kind: IMarket.MarketKind.Pool,
                source: pool,
                coin: coin,
                listingKey: ListingLib.coinKey(coin),
                upOnRise: coin < quote,
                feedClass: IMarket.FeedClass.Crypto,
                fee: fee,
                designated: designated,
                feedSymbol: bytes12(0),
                upSalt: upSalt,
                downSalt: downSalt,
                underlying: underlying,
                proofFee: 0,
                quote: quote
            })
        );
    }

    /// @inheritdoc IMarketFactory
    /// @dev seed() checks the feed's freshness (its latest valid round is under MAX_WAIT old).
    function createFeedMarket(bytes32 feedId, bytes32 upSalt, bytes32 downSalt)
        external
        payable
        nonReentrant
        returns (address market, address upToken, address downToken)
    {
        return _listFeed(feedId, upSalt, downSalt);
    }

    /// @inheritdoc IMarketFactory
    /// @dev The memecoins plan: Registry.listPoolFeed when the feed has no entry yet (it is permissionless), then exactly
    ///      createFeedMarket's listing. A feed with an entry is not listed again: it lists only while that entry is
    ///      listable, whatever the arguments after `feed` say.
    function createPoolFeedMarket(
        address feed,
        bytes32 origin,
        bytes32 pool,
        string calldata description,
        bytes32 upSalt,
        bytes32 downSalt
    ) external payable nonReentrant returns (address market, address upToken, address downToken) {
        bytes32 feedId = ListingLib.feedId(feed);
        IRegistry registry_ = IRegistry(REGISTRY);
        if (registry_.feed(feedId).proxy == address(0)) registry_.listPoolFeed(feed, origin, pool, description);
        return _listFeed(feedId, upSalt, downSalt);
    }

    /// @dev createFeedMarket's listing: a live version, the seed, and an allowlisted, listable feed.
    function _listFeed(bytes32 feedId, bytes32 upSalt, bytes32 downSalt)
        internal
        returns (address market, address upToken, address downToken)
    {
        _checkLiveAndSeed();
        IRegistry.Feed memory f = IRegistry(REGISTRY).feed(feedId);
        if (!f.listable || f.proxy == address(0)) revert FeedNotListable(feedId);
        return _create(
            Spec({
                kind: IMarket.MarketKind.Feed,
                source: f.proxy,
                coin: address(0),
                listingKey: feedId,
                upOnRise: true,
                feedClass: f.feedClass,
                fee: 0,
                designated: false,
                feedSymbol: f.symbol,
                upSalt: upSalt,
                downSalt: downSalt,
                underlying: address(0),
                proofFee: 0,
                quote: address(0)
            })
        );
    }

    /// @dev The route's canonical pool, checked, with its cardinality raised when below MIN_CARDINALITY.
    function _routePool(address coin, address quote, uint24 fee) internal returns (address pool, bool designated) {
        // C3 (O-1): a Pons V2 coin's canonical venue is its v4 pool; a pin of the route skips the probes
        if (IRegistry(REGISTRY).pinnedPoolFor(coin, quote) == address(0) && PonsV2.launched(coin)) {
            revert PonsV2Coin(coin);
        }
        (pool, designated) = _canonicalPool(coin, quote, fee);
        if (pool == address(0)) revert NoPool();
        if (designated && pool != _getPool(coin, quote, fee)) revert NotCanonical(pool);
        // Rule zero: only observationCardinalityNext is read. The lister pays for the raise (§4.2).
        (,,,, uint16 next,,) = IUniswapV3PoolOracle(pool).slot0();
        if (next < MIN_CARDINALITY) IUniswapV3PoolOracle(pool).increaseObservationCardinalityNext(MIN_CARDINALITY);
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @inheritdoc IMarketFactory
    function canonicalPool(address coin, uint24 fee) external view returns (address pool, bool designated) {
        return _canonicalPool(coin, WETH, fee);
    }

    /// @inheritdoc IMarketFactory
    function canonicalQuotePool(address coin, address quote, uint24 fee)
        external
        view
        returns (address pool, bool designated)
    {
        return _canonicalPool(coin, quote, fee);
    }

    /// @inheritdoc IMarketFactory
    function minCardinality() external pure returns (uint16) {
        return MIN_CARDINALITY;
    }

    /// @inheritdoc IMarketFactory
    function v3Factory() external view returns (address) {
        return V3_FACTORY;
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev The pin, then the pool the coin's earlier listings use, then the coin's liquidityPool(), then the lister's
    ///      tier when it is the coin's only standard-tier WHYPE pool (§6.1). A pin that is not a standard-tier coin/WHYPE
    ///      pool fails closed. A pool the coin names is never called, only compared with getPool results. Several tier
    ///      pools need a pin (V2F-05: no on-chain discriminator short of depth is hard to fake, so the rule stands and
    ///      pins are batched off-chain). Fix round 3: once a coin has a market, Registry.coinPool binds every later
    ///      listing to its pool (the Registry checks it too), so the coin's own liquidityPool() answer counts only
    ///      for its first listing and a later answer cannot send a second market to a thin tier; only a pin moves it.
    ///      C3 quote markets: the same rules on the (coin, quote) route, with its own pin and binding and without the
    ///      coin's liquidityPool() (a Pons V1 coin names its WETH pool only).
    function _canonicalPool(address coin, address quote, uint24 fee)
        internal
        view
        returns (address pool, bool designated)
    {
        IRegistry registry_ = IRegistry(REGISTRY);
        address pinned = registry_.pinnedPoolFor(coin, quote);
        if (pinned != address(0)) return (_isTierPool(coin, quote, pinned) ? pinned : address(0), true);
        // a getPool result when an earlier listing registered it, and V3's getPool never changes
        address bound = registry_.coinPoolFor(coin, quote);
        if (bound != address(0)) return (bound, true);
        if (quote == WETH) {
            (bool okNamed, address named) = _probeAddress(coin, ILaunchedCoin.liquidityPool.selector);
            if (okNamed && _isTierPool(coin, quote, named)) return (named, true);
        }
        if (!_isTier(fee)) return (address(0), false);
        pool = _getPool(coin, quote, fee);
        if (pool == address(0)) return (address(0), false);
        if (
            (fee != TIER_100 && _getPool(coin, quote, TIER_100) != address(0))
                || (fee != TIER_500 && _getPool(coin, quote, TIER_500) != address(0))
                || (fee != TIER_3000 && _getPool(coin, quote, TIER_3000) != address(0))
                || (fee != TIER_10000 && _getPool(coin, quote, TIER_10000) != address(0))
        ) return (address(0), false);
        return (pool, false);
    }

    function _isTierPool(address coin, address quote, address p) internal view returns (bool) {
        return p != address(0)
            && (p == _getPool(coin, quote, TIER_100)
                || p == _getPool(coin, quote, TIER_500)
                || p == _getPool(coin, quote, TIER_3000)
                || p == _getPool(coin, quote, TIER_10000));
    }

    function _isTier(uint24 fee) internal pure returns (bool) {
        return fee == TIER_100 || fee == TIER_500 || fee == TIER_3000 || fee == TIER_10000;
    }

    function _getPool(address coin, address quote, uint24 fee) internal view returns (address) {
        return IUniswapV3FactoryMin(V3_FACTORY).getPool(coin, quote, fee);
    }
}
