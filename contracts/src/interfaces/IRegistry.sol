// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "./IMarket.sol";

/// @title IRegistry
/// @notice Versions; a listing nonce per coin (Pool) or feed (Feed), so any number of markets may list on one coin,
///         pool or feed, each at its own addresses; mint pauses; the Chainlink feed allowlist, to which anyone adds a
///         memecoin's signer-attested pool feed (listPoolFeed); blocked coins; pinned canonical pools; the bounded
///         tunables copied into new markets. Administered by SagittaTimelock (72 h); the
///         guardian may pause; the deployer applies the launch setup once, before any market can exist, and seals
///         (bootstrap). Nothing here moves HYPE or reaches a market's pots, escrow, owed or accrued burn, and no
///         setter changes a live market's source, kind, direction or redeem parameters (they are clone args).
interface IRegistry {
    /// @notice A pause's scope: everything, a version, a market, or every market on one feed (its feed id), a market
    ///         listed while the pause holds included.
    enum Scope {
        Global,
        Version,
        Market,
        Feed
    }

    struct Version {
        address factory;
        address marketImpl;
        address sideImpl;
        uint40 addedAt;
        bool paused;
        bool sunset;
    }

    /// @notice What a factory registers; written once.
    struct Listing {
        address market;
        IMarket.MarketKind kind;
        /// @dev The listing key, which keys the listing nonce and so the market's CREATE2 salt; it is not a lock.
        ///      Pool and V4: bytes32(uint256(uint160(coin))). Feed: the feedId, "SAGITTA.FEED" ‖ proxy (ListingLib.feedId), so
        ///      its high 96 bits are nonzero and the two key spaces never meet.
        bytes32 listingKey;
        address source;
        address coin;
        bytes32 feedId;
        address upToken;
        address downToken;
        address lister;
        /// @dev C3: the quote the market is priced in: WHYPE (Pool) or native HYPE = 0 (V4) for the HYPE route, else an
        ///      allowlisted quote (setQuote); 0 for a Feed. Pots stay in HYPE whatever the quote.
        address quote;
        /// @dev Pool: the one asset the coin names through asset(), underlying() or UNDERLYING_ASSET_ADDRESS() (a
        ///      wrapper), else 0; Feed: 0. A block of it closes the market's route as a block of the coin does (fix
        ///      round 3).
        address underlying;
    }

    struct MarketRecord {
        Listing listing;
        uint16 version;
        uint40 createdAt;
        bool paused;
        bool sunset;
    }

    struct RedeemParams {
        uint96 minRedeem;
        uint96 execBountyCap;
        uint32 pushStipend;
    }

    /// @notice An allowlisted Chainlink feed. Later changes affect only new listings, except listable = false, which
    ///         also closes and makes retirable every market already on the feed: a one-way freeze for any market
    ///         someone retires before listable is turned on again (fix rounds 2 and 3).
    struct Feed {
        /// @dev Chainlink's proxyAddress for the feed (never its secondaryProxyAddress).
        address proxy;
        IMarket.FeedClass feedClass;
        bool listable;
        /// @dev Side-token symbol stem, e.g. "BTC", "NVDA".
        bytes12 symbol;
    }

    /// @notice One feed of the launch setup: setFeed(id, feed).
    struct FeedEntry {
        bytes32 id;
        Feed feed;
    }

    /// @notice One pin of the launch setup: pinPool(coin, pool), the coin's HYPE route.
    struct Pin {
        address coin;
        address pool;
    }

    /// @notice The launch setup `bootstrap` applies once, before any market can exist (owner, 2026-11-10): the shape
    ///         of the timelock setup it replaces. Each field goes through the same internal path, checks and events
    ///         as its timelock setter: addVersion per factory in order, setMinMint, setRedeemParams, setGuardian,
    ///         setProofFee, setQuote(token, true) per quote, blockCoin per coin, setFeed per entry, pinPool per pin. On
    ///         Elysium the one pin is $SAGITTA's Montra pool, so its own market lists on launch day, before the coin
    ///         graduates (owner, 2026-11-30).
    struct Setup {
        address[] factories;
        uint256 minMint;
        RedeemParams redeemParams;
        address guardian;
        uint256 proofFee;
        address[] quotes;
        address[] blockedCoins;
        FeedEntry[] feeds;
        Pin[] pins;
    }

    event VersionAdded(uint16 indexed version, address indexed factory, address marketImpl, address sideImpl);
    event VersionSunset(uint16 indexed version);
    event MarketRegistered(
        address indexed market, uint16 indexed version, bytes32 indexed listingKey, MarketRecord record
    );
    event MarketSunset(address indexed market);
    event Paused(Scope indexed scope, bytes32 indexed target, address indexed by);
    event Unpaused(Scope indexed scope, bytes32 indexed target);
    event MinMintSet(uint256 minMint);
    event RedeemParamsSet(RedeemParams params);
    event FeedSet(
        bytes32 indexed feedId, address indexed proxy, IMarket.FeedClass feedClass, bool listable, bytes12 symbol
    );
    event CoinBlocked(address indexed token);
    event PoolPinned(address indexed coin, address indexed pool);
    event GuardianSet(address indexed guardian);
    event FeedOwnerSet(address indexed feedOwner);
    /// @notice The proof fee new V4 listings copy (C3); listed markets keep theirs.
    event ProofFeeSet(uint256 proofFee);
    /// @notice C3: a quote other than HYPE allowed (listable) or delisted for Pool and V4 markets.
    event QuoteSet(address indexed token, bool listable);
    event QuotePoolPinned(address indexed coin, address indexed quote, address indexed pool);
    /// @notice The bootstrapper's power ended for good: after a launch setup (bootstrapped) or without one (a
    ///         deployment set up through the timelock). From here on every change goes through the timelock.
    event Sealed(bool bootstrapped);
    /// @notice A memecoin's pool feed was listed by listPoolFeed (FeedSet, in the Pool class, comes first): the
    ///         SignerSet's RelayedFeed for `pool` on the `origin` chain.
    event PoolFeedListed(bytes32 indexed feedId, address indexed feed, bytes32 indexed origin, bytes32 pool);

    error OnlyTimelock(address caller);
    /// @notice bootstrap from anyone but the bootstrapper, or seal from anyone but the bootstrapper and the timelock.
    error NotBootstrapper(address caller);
    /// @notice bootstrap or seal after the seal: the bootstrapper's power is gone.
    error AlreadySealed();
    /// @notice registerMarket before the seal: no market can exist while the bootstrapper still has power.
    error NotSealed();
    error OnlyGuardian(address caller);
    error NotLiveFactory(address caller);
    /// @notice A successor Registry registers nothing while a predecessor version can still list (V2F-11): the
    ///         predecessor never reads this Registry's blocked coins, so it could list one of its side tokens.
    error PredecessorLive(address predecessor);
    error UnknownVersion(uint16 version);
    error UnknownMarket(address market);
    error VersionIsSunset(uint16 version);
    error FactoryMismatch(address factory);
    error OutOfBounds(bytes32 key);
    /// @notice setQuote: zero or WHYPE (the HYPE route), or, when listing, a code-less address, a registered market or
    ///         a side token; registerMarket: a quote that is not HYPE nor listable, or the coin itself.
    error BadQuote(address token);
    error ZeroAddress();
    error MarketExists(address market);
    /// @notice registerMarket: too little gas left for a full side-token probe of the listing's coin or underlying
    ///         (P1 follow-up), so a starved probe can never read as "not a side token".
    error InsufficientGas(uint256 needed, uint256 available);
    /// @notice setFeed: the id is not "SAGITTA.FEED" ‖ proxy; or, for a listable entry, the symbol is not 1–12 ASCII
    ///         letters and digits, or the proxy does not report itself as an EACAggregatorProxy owned by the feed
    ///         owner with an aggregator, no proposed aggregator and no access controller (V2F-09), or it has no phase,
    ///         more than 18 decimals or a non-positive latest answer, or its aggregator's round requests are open to
    ///         anyone (V2F-14). These are the candidate's own views: they catch mistakes and bind nothing to Chainlink
    ///         (V2F-09 (ii)). registerMarket: a Feed listing that is not listable. listPoolFeed: the description is not
    ///         "STEM / SOL" (a Solana pool) or "STEM / ETH" (a Robinhood Chain pool), the feed is not the SignerSet's
    ///         predicted feed for the pool, or a check above fails (no signed listing round yet among them). pause:
    ///         a Feed scope's target that is not a feed id.
    error BadFeed(bytes32 feedId);
    /// @notice listPoolFeed: the origin is not one of the pool feeds' origin chains (keccak256 of the CAIP-2 id of
    ///         Solana mainnet or of Robinhood Chain).
    error BadOrigin(bytes32 origin);
    /// @notice listPoolFeed: the pool has its feed already, `feedId` (listed, or delisted by the timelock: one feed per
    ///         pool, ever), or the feed id has an entry already (listed, delisted, or set by the timelock in advance).
    error FeedAlreadySet(bytes32 feedId);

    // ── read by markets only in commitMint and donate (mintGate) and retire() (isRetired); never by an execution ──

    /// @notice open = registered, no pause or sunset at any scope, and the market's pricing route open: (Pool) its
    ///         coin not blocked, nor the underlying a wrapper coin named at its listing, (Feed) its feed listable. So
    ///         one blockCoin or setFeed(listable = false) closes every market already on the coin, its wrappers, or the
    ///         feed. Other markets on the same coin, pool or feed never affect it.
    function mintGate(address market) external view returns (bool open, uint256 minMint);

    /// @notice The market's version or record is sunset, or its pricing route is closed (its coin blocked, or its
    ///         feed not listable), so retire() may run: the market freezes at the first reading after its latch.
    function isRetired(address market) external view returns (bool retired);

    // ── factories ──

    /// @notice Live factories only, and only once the Registry is sealed (NotSealed). Any number of markets may
    ///         register on one listing key; each registration bumps the key's listing nonce, so the next listing gets
    ///         new clone and side-token addresses. Blocks the market's two side tokens as coins (CoinBlocked for each),
    ///         so no Sagitta share is ever pool-priced. A successor Registry also requires every predecessor version to
    ///         be sunset (PredecessorLive, V2F-11), and reports the predecessor's blocked coins as its own.
    function registerMarket(Listing calldata listing) external;

    // ── the launch bootstrap (owner, 2026-11-10) ──

    /// @notice The bootstrapper only, once, while unsealed: applies the whole launch setup through the timelock
    ///         setters' own internal paths, checks and events, then seals in the same transaction (Sealed(true)). A
    ///         setup any of whose entries a setter would refuse reverts whole. Every call it makes is a staticcall
    ///         (the factories', the feeds' and the quotes' views), and registerMarket refuses until the seal, so no
    ///         market can list between a factory's registration and the seal.
    function bootstrap(Setup calldata setup) external;

    /// @notice The bootstrapper or the timelock, while unsealed: seals with no setup (Sealed(false)), for a deployment
    ///         set up through the timelock, or as the timelock's recovery should a deployment never seal. No market can
    ///         list before it.
    function seal() external;

    /// @notice Whether the bootstrapper's power has ended (bootstrap or seal ran). One-way.
    function isSealed() external view returns (bool);

    /// @notice The deployer named at construction: bootstrap or seal, once; nothing after the seal.
    function bootstrapper() external view returns (address);

    // ── guardian and timelock ──

    /// @notice Guardian or timelock. Closes commitMint and donate at that scope; queued tickets execute unchanged. A Feed
    ///         scope's target is a feed id, listed or not yet: every market on it, those listed later included, stays
    ///         closed until the timelock unpauses it; nothing is retired.
    function pause(Scope scope, bytes32 target) external;

    /// @notice Timelock only.
    function unpause(Scope scope, bytes32 target) external;

    function addVersion(address factory) external returns (uint16 version);

    function sunsetVersion(uint16 version) external;

    function sunsetMarket(address market) external;

    function setMinMint(uint256 minMint) external;

    function setRedeemParams(RedeemParams calldata params) external;

    /// @notice Timelock only, within [2.4e14, 1e16] wei of HYPE (OutOfBounds("proofFee")): the proof fee each commit on
    ///         a V4 market listed from now on pays (default 2.4e14). Markets already listed keep the fee they were
    ///         listed with.
    function setProofFee(uint256 proofFee) external;

    /// @notice Allowlists (listable = true) or disables (false) a feed. feedId must be ListingLib.feedId(feed.proxy).
    ///         Disabling stops new listings, closes the mint gate of every market already on the feed and makes each
    ///         retirable. Only a listable entry is checked against Chainlink, so a broken feed can always be disabled.
    function setFeed(bytes32 feedId, Feed calldata feed) external;

    /// @notice Anyone, once sealed: allowlists a memecoin's pool feed in the Pool class, listable, with the stem of its
    ///         description (NotSealed, BadOrigin, FeedAlreadySet, BadFeed). `origin` is keccak256 of the CAIP-2 id of
    ///         the pool's chain, Solana mainnet or Robinhood Chain, and `pool` the pool there (a PumpSwap pool account,
    ///         or a Uniswap v4 PoolId); the description is "STEM / SOL" for Solana and "STEM / ETH" for Robinhood Chain,
    ///         the stem 1 to 12 ASCII letters and digits. `feed` must be the SignerSet's RelayedFeed for the source
    ///         keccak256(abi.encode("sagitta.pool.v1", origin, pool)), 18 decimals and `description`
    ///         (SignerSet.predictFeed), and pass setFeed's checks, which a feed passes only once the signers' listing
    ///         round has landed on it. A pool takes one feed, ever (poolFeedOf). The timelock can delist it (setFeed,
    ///         listable = false) and relist that same feed; the guardian and the sentinel pause its markets, or every
    ///         market on it (Scope.Feed). Returns the feed id; emits FeedSet, then PoolFeedListed.
    function listPoolFeed(address feed, bytes32 origin, bytes32 pool, string calldata description)
        external
        returns (bytes32 feedId);

    /// @notice One-way: refuses the token for Pool listings for good (every token a chain-4663 feed prices, and coins
    ///         a protocol contract buys on schedule), closes the mint gate of every Pool market already on it, or on a
    ///         wrapper of it (the record keeps the underlying), and makes each retirable. registerMarket blocks every
    ///         market's side tokens the same way.
    function blockCoin(address token) external;

    /// @notice Pins the canonical pool of the coin's HYPE route, shared by WHYPE V3 and native-HYPE v4 listings (0
    ///         clears this Registry's own pin): a coin/WHYPE tier pool for version 1 or a V4StateRoots pool oracle for
    ///         version 2; each factory fails closed on a pin it cannot use. Listings on the route then use the pin
    ///         only, and the next one moves the binding (coinPool) to it. C3a C2: every market already on the route
    ///         whose source is not the pin closes to mints and becomes retirable (holders keep every exit); markets
    ///         on the pinned pool stay open, a pin of 0 closes nothing, and pinning the old pool again reopens a market
    ///         nobody retired. A successor with no pin of its own for the coin keeps its predecessor's (pinnedPool).
    function pinPool(address coin, address pool) external;

    function setGuardian(address guardian) external;

    /// @notice Timelock only (C3): allows (listable) or delists a quote other than HYPE for Pool and V4 listings. A
    ///         delisted quote closes every market priced in it (mints and tips; exits stay) and makes each retirable.
    ///         Only a listing runs the token checks (BadQuote), so any quote can always be delisted.
    function setQuote(address token, bool listable) external;

    /// @notice Timelock only (C3): pins the canonical pool (V3, version 1) or pool oracle (v4, version 2) of the
    ///         (coin, quote) route, as pinPool does for the HYPE route, with the same effect on markets already on the
    ///         route (C3a C2): those not on the pin close to mints and become retirable. Listing on a route is
    ///         permissionless and its first listing binds the pool until the timelock pins another.
    function pinQuotePool(address coin, address quote, address pool) external;

    /// @notice Timelock only: the owner() a listable setFeed requires of the proxy. Read by later setFeed calls only,
    ///         so a Chainlink owner rotation cannot end feed additions; allowlisted feeds and listed markets are
    ///         untouched.
    function setFeedOwner(address feedOwner) external;

    // ── views ──

    function timelock() external view returns (address);

    function guardian() external view returns (address);

    function weth() external view returns (address);

    function burnVault() external view returns (address);

    function feedOwner() external view returns (address);

    function versionCount() external view returns (uint16 count);

    function version(uint16 id) external view returns (Version memory info);

    function versionOfFactory(address factory) external view returns (uint16 id);

    function isLiveFactory(address factory) external view returns (bool live);

    function isMarket(address market) external view returns (bool known);

    function record(address market) external view returns (MarketRecord memory info);

    /// @notice How many markets have registered on `listingKey`: the next listing's salt nonce (ListingLib.marketSalt).
    function listingNonce(bytes32 listingKey) external view returns (uint32 nonce);

    function feed(bytes32 feedId) external view returns (Feed memory info);

    /// @notice The feed listPoolFeed listed for the pool source keccak256(abi.encode("sagitta.pool.v1", origin, pool)),
    ///         or 0: kept when the timelock delists it, so the pool takes no other feed.
    function poolFeedOf(bytes32 source) external view returns (bytes32 feedId);

    function coinBlocked(address token) external view returns (bool blocked);

    /// @notice The coin's pin: this Registry's own, else (a successor) its predecessor's, so a re-pin made before a
    ///         successor took over is never undone (P1 follow-up). 0 when neither pins the coin.
    function pinnedPool(address coin) external view returns (address pool);

    /// @notice The pool the coin's latest Pool listing used, here or in a predecessor (0 before any): every later
    ///         listing on the coin must use it unless a pin names another (fix round 3).
    function coinPool(address coin) external view returns (address pool);

    function minMint() external view returns (uint256);

    function redeemParams() external view returns (RedeemParams memory params);

    /// @notice The proof fee the next V4 listing copies into its clone args.
    function proofFee() external view returns (uint256);

    function quoteListable(address token) external view returns (bool);

    /// @notice Whether any Pool or V4 market lists the coin, in any quote (or its HYPE route is bound), here or in a
    ///         predecessor.
    function listed(address coin) external view returns (bool);

    /// @notice The pin of the (coin, quote) route: pinnedPool(coin) for the HYPE route (WHYPE or 0); else this
    ///         Registry's own, or (a successor) its predecessor's.
    function pinnedPoolFor(address coin, address quote) external view returns (address pool);

    /// @notice The binding of the (coin, quote) route: coinPool(coin) for the HYPE route (WHYPE or 0); else this
    ///         Registry's own, or (a successor) its predecessor's.
    function coinPoolFor(address coin, address quote) external view returns (address pool);

    function paused(Scope scope, bytes32 target) external view returns (bool isPaused);
}
