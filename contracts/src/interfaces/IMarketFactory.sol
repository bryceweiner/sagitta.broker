// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "./IMarket.sol";

/// @title IFactoryBase
/// @notice What every listing factory shares (C3: FactoryBase): the side-token clones, the seed, the registration,
///         the coin checks (blocked coins, stock tokens, wrappers, side tokens) and the views the Registry and
///         SideToken read. MarketFactory (version 1) lists V3 pools and Chainlink feeds; V4MarketFactory (version 2)
///         lists graduated Uniswap v4 pools.
interface IFactoryBase {
    struct Created {
        IMarket.MarketKind kind;
        address source;
        address coin;
        bytes32 feedId;
        /// @dev The listing key (Registry.Listing.listingKey); the market's salt is keccak256(listingKey, nonce).
        bytes32 listingKey;
        address upToken;
        address downToken;
        bool upOnRise;
        IMarket.FeedClass feedClass;
        /// @dev The asset the source prices the coin in: WHYPE (Pool), native HYPE = 0 (V4), 0 (Feed). C3.
        address quote;
        /// @dev Pool: the pool's fee tier. V4: the pool key's fee. Feed: 0.
        uint24 fee;
        /// @dev Pool: a pin or the coin's liquidityPool() designated the pool. V4: a pin or an earlier listing's
        ///      binding did (not the coin's Pons record).
        bool designated;
        string symbol;
        string upName;
        string upSymbol;
        string downName;
        string downSymbol;
        bytes32 upSalt;
        bytes32 downSalt;
        uint16 version;
        address lister;
    }

    event MarketCreated(address indexed market, bytes32 indexed listingKey, address indexed source, Created created);

    error VersionNotLive();
    error BadSeed(uint256 sent, uint256 expected);
    /// @notice WHYPE (the wrapped coin), or an address without code.
    error BadCoin(address coin);
    /// @notice The Registry blocks the coin (feed-backed, or bought by a protocol contract).
    error CoinBlocked(address coin);
    /// @notice A Robinhood stock token: StockFactory.tokenAddress(coin.uid()) == coin, or that read failed after the
    ///         coin answered uid().
    error StockToken(address coin);
    /// @notice The coin answers asset(), underlying() or UNDERLYING_ASSET_ADDRESS() with WHYPE, a blocked coin, a
    ///         Robinhood stock token or a coin already listed in this Registry or a predecessor: the wrapper's pool
    ///         would carry that asset's price into a market through a second pricing route (V2F-04). Also when the
    ///         probes name two different underlyings, or the underlying itself names one: a wrapper of a wrapper never
    ///         lists, so no chain of vaults hides a refused asset (fix round 3).
    error WrappedCoin(address coin, address underlying);
    /// @notice No pool for the coin: (V3) none at the tier, or several tiers and no pin; (V4) no Pons V2 record on
    ///         either stack and no pin.
    error NoPool();
    /// @notice A pin, the pool an earlier listing of the coin bound, or the coin's liquidityPool() designates a pool of
    ///         another fee tier than the one named. V4: the coin's binding is not one of this factory's pool oracles
    ///         (a V3-bound coin lists on v4 only through a pin).
    error NotCanonical(address pool);
    error SaltTaken(bytes32 salt, address predicted);
    /// @notice A probe, the wrapper checks or the symbol read: too little gas forwarded for a probe to get its full
    ///         allowance (EIP-150 check).
    error InsufficientGas(uint256 needed, uint256 available);
    /// @notice A Pons V2 launch factory or hook replied with anything but exactly its static tuple (480 bytes for
    ///         getLaunchedToken, 416 for launches) holding clean words: listings fail closed.
    error PonsProbeFailed(address target);
    /// @notice C3: the quote is not on the Registry's allowlist (or is WHYPE, which lists through the HYPE route, or the
    ///         coin itself).
    error QuoteNotListable(address quote);

    /// @notice Whether `coin` is a Robinhood stock token by the StockFactory check (fails closed).
    function isStockToken(address coin) external view returns (bool stock);

    /// @notice Whether this factory created `market` (P1 follow-up). SideToken.initialize reads it when a market binds
    ///         one of its epoch tokens to itself, so only this factory's markets can bind a clone of its
    ///         implementation. One storage read, no Registry call: a rolling mint is an execution (V2-26, I18).
    function isMarket(address market) external view returns (bool created);

    function predictSideToken(bytes32 salt) external view returns (address token);

    function sideTokenInitCodeHash() external view returns (bytes32 hash);

    function seedWei() external view returns (uint256);

    function version() external view returns (uint16);

    function registry() external view returns (address);

    function marketImpl() external view returns (address);

    function sideImpl() external view returns (address);

    function weth() external view returns (address);

    function stockFactory() external view returns (address);
}

/// @title IMarketFactory
/// @notice One factory per version. Permissionless listing of (1) a coin's canonical coin/WHYPE Uniswap V3 pool and
///         (2) an allowlisted Chainlink feed, a memecoin's relayed pool feed among them (listed on the way when it has
///         no entry yet). Deploys two side-token clones and the market clone, seeds the market
///         with 2·DUST (the market takes its first reading or reverts) and registers it. A coin, pool or feed may
///         carry any number of markets: each listing is its own clone with its own seed and pots, at addresses taken
///         from the listing key's nonce.
interface IMarketFactory is IFactoryBase {
    error FeedNotListable(bytes32 feedId);
    /// @notice A coin launched on a Pons V2 stack lists only on its graduated v4 pool (V4MarketFactory), unless the
    ///         timelock pinned a V3 pool for it (C3, O-1).
    error PonsV2Coin(address coin);

    /// @notice Lists `coin` on its canonical coin/WHYPE V3 pool; raises the pool's observation cardinality to
    ///         MIN_CARDINALITY when it is lower (the lister pays the gas). A coin a Pons V2 stack launched is refused
    ///         (PonsV2Coin) unless pinned.
    function createPoolMarket(address coin, uint24 fee, bytes32 upSalt, bytes32 downSalt)
        external
        payable
        returns (address market, address upToken, address downToken);

    /// @notice C3: lists `coin` priced in `quote`, an allowlisted quote other than WHYPE (USDG, cbBTC, ...), on the
    ///         canonical coin/quote V3 pool (the route's pin, its binding, else the only standard-tier pool). The
    ///         market measures the coin against the quote from that pool alone; pots, fees and payouts stay in HYPE. A
    ///         coin may carry WHYPE and quote markets side by side.
    function createQuoteMarket(address coin, address quote, uint24 fee, bytes32 upSalt, bytes32 downSalt)
        external
        payable
        returns (address market, address upToken, address downToken);

    /// @notice The pool a quote listing of `coin` must use (canonicalPool's rules on the route, without liquidityPool()).
    function canonicalQuotePool(address coin, address quote, uint24 fee)
        external
        view
        returns (address pool, bool designated);

    /// @notice Lists an allowlisted, listable feed. A feed may carry any number of markets, each its own clone.
    function createFeedMarket(bytes32 feedId, bytes32 upSalt, bytes32 downSalt)
        external
        payable
        returns (address market, address upToken, address downToken);

    /// @notice A memecoin's market on its relayed pool feed: Registry.listPoolFeed(feed, origin, pool, description)
    ///         first when the feed has no Registry entry yet (anyone may list it once its signed listing round has
    ///         landed), then exactly createFeedMarket's listing of the feed. A feed may carry any number of markets.
    function createPoolFeedMarket(
        address feed,
        bytes32 origin,
        bytes32 pool,
        string calldata description,
        bytes32 upSalt,
        bytes32 downSalt
    ) external payable returns (address market, address upToken, address downToken);

    /// @notice The pool a listing of `coin` must use: the Registry's pin, else the pool the coin's earlier listings
    ///         use (Registry.coinPool: the designation binds every later market on the coin until the timelock pins
    ///         another, fix round 3), else coin.liquidityPool() when it is a coin/WHYPE V3 pool of a standard tier,
    ///         else getPool(coin, WETH, fee) when `fee` is a standard tier and that pool is the coin's only
    ///         standard-tier WHYPE pool (0 when several exist: they need a pin). A pin that is not one of the coin's
    ///         standard-tier WHYPE pools fails closed (0, designated).
    function canonicalPool(address coin, uint24 fee) external view returns (address pool, bool designated);

    function minCardinality() external view returns (uint16);

    function v3Factory() external view returns (address);
}
