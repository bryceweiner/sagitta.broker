// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {IMarket} from "../interfaces/IMarket.sol";
import {IMarketApi} from "../interfaces/IMarketApi.sol";
import {IFactoryBase} from "../interfaces/IMarketFactory.sol";
import {ISignerSet} from "../interfaces/IRelay.sol";
import {ISideToken} from "../interfaces/ISideToken.sol";
import {
    IChainlinkProxy,
    IChainlinkProxyAdmin,
    IRequestableAggregator,
    IChainlinkAccessController
} from "../interfaces/IExternal.sol";
import {ListingLib} from "./lib/ListingLib.sol";

/// @title Registry
/// @notice Versions; a listing nonce per coin or feed; the guardian's mint pauses; the Chainlink feed allowlist, with
///         memecoins' pool feeds listed by anyone once their signed listing round has landed (listPoolFeed); blocked
///         coins; pinned canonical pools; the bounded tunables copied into new markets (core.md v2 §3.3, §6.3, §7.3,
///         §7.4).
/// @dev Administered by the 72 h
///      SagittaTimelock; the guardian may only pause. The Registry holds no HYPE (no receive, no payable function) and
///      calls no market function, so no setter reaches a pot, escrow, owed or accrued HYPE or a queued ticket (I17):
///      every setter shapes only the mint gate and isRetired (read by commitMint, donate and retire()) or future
///      listings, and a market's source, kind, direction, feed class and redeem parameters are its clone args.
///
///      The launch bootstrap (owner, 2026-11-10: "there's no users"). The deployer, named at construction, applies
///      the launch setup once with bootstrap(): every entry through the timelock setter's own internal path, checks
///      and events, then the seal in the same transaction. seal() ends the power without a setup, for a deployment
///      set up through the timelock; the timelock may seal too, should a deployment never seal. registerMarket refuses until the seal, so the bootstrapper's power and a market
///      never coexist, and no market can list between a factory's registration and the seal (bootstrap's calls are
///      all staticcalls besides). After the seal both revert for good and every change takes the 72 h timelock. The
///      bootstrap reaches nothing a timelock setter cannot: it holds no HYPE and calls no market.
///
///      Many markets per key (owner update, 2026-11-04; I23). A listing key is a coin (`ListingLib.coinKey`) or a
///      feed id (`ListingLib.feedId`, the proxy behind a fixed tag). It is not a lock: any number of markets may
///      register on one key, in any status, across versions. Each registration bumps the key's listing nonce, which
///      the factory folds into the market's CREATE2 salt, so every market on a coin, pool or feed has its own clone
///      and side-token addresses. Nothing here grows with the markets on a key: one nonce slot per key, no list, no
///      loop.
///
///      Successors (V2F-11). A successor Registry names its predecessor at construction. It registers a market only
///      while every predecessor version is sunset, so the predecessor, which never reads this Registry's blocked
///      coins, cannot list one of this Registry's side tokens; and it inherits the predecessor's blocked coins, side
///      tokens included. The residual is governance's: the timelock could add a new version to the predecessor, which
///      would then list without consulting the successor (a 72 h operation the keeper alerts on).
///
///      A closed pricing route reaches existing markets (fix rounds 1 and 2). With several markets per coin or feed,
///      one operation must close every market already on it (O-9: the coin gains a feed; R5-02: a protocol contract
///      buys it; a feed Chainlink deprecates or repoints), so mintGate and isRetired read the route itself: a Pool
///      market's coin block flag, a Feed market's feed `listable` flag. blockCoin or setFeed(listable = false) then
///      closes the gate of every market on the coin or feed and lets anyone retire() each one, which freezes it at
///      the first reading after its latch, so the closed route stops paying; nothing enumerates markets. Only
///      commitMint, donate and retire() read the Registry: redeems, executions and claims never do (V2-26). C3: a
///      delisted quote, and (C3a C2) a pin of the route to another pool, close the same way: a market whose source
///      is not its route's pin is on a pool the timelock has replaced.
///
///      Storage (core.md §3.3). Records keep six slots: `coin` and `feedId` are derived from the listing key, and the
///      `record()` view rebuilds the Listing exactly as the factory registered it (V2R-22's trim behind one shape).
///      registerMarket reads the predecessor before it writes, under a transient lock, so no registration can run
///      inside another and leave its checks stale.
contract Registry is IRegistry, ReentrancyGuardTransient {
    // ───────────────────────────── constants ─────────────────────────────

    /// @notice minMint bounds (§12), in wei of HYPE on Elysium (docs/params-elysium.md).
    uint256 internal constant MIN_MINT_LO = 1e16;
    uint256 internal constant MIN_MINT_HI = 1e18;
    /// @notice minRedeem bounds (§12), in wei of HYPE.
    uint256 internal constant MIN_REDEEM_LO = 1e13;
    uint256 internal constant MIN_REDEEM_HI = 1e15;
    /// @notice execBountyCap upper bound (§12), in wei of HYPE.
    uint256 internal constant EXEC_BOUNTY_CAP_MAX = 3e16;
    /// @notice pushStipend bounds (§12).
    uint256 internal constant PUSH_STIPEND_MIN = 10_000;
    uint256 internal constant PUSH_STIPEND_MAX = 200_000;

    /// @notice The §12 values the constructor sets, so that no version can ever list with a tunable out of bounds,
    ///         whichever order a setup sets them in (Elysium's, in wei of HYPE: docs/params-elysium.md).
    uint96 internal constant DEFAULT_MIN_MINT = 5e16;
    uint96 internal constant DEFAULT_MIN_REDEEM = 1e14;
    uint96 internal constant DEFAULT_EXEC_BOUNTY_CAP = 1e15;
    uint32 internal constant DEFAULT_PUSH_STIPEND = 50_000;
    /// @notice proofFee bounds and default (C3, V4-9), in wei of HYPE (docs/params-elysium.md, "Memecoins"): each V4
    ///         commit pays it to the prover of its maturing reading. 2.4e14 is the rule 1.05 x Elysium's 0.5 gwei base-fee
    ///         floor x the measured solitary post (445,452 gas as a transaction, snapshots/V4.json), rounded up to a whole
    ///         1e13. The floor is the default, since Elysium's base fee never falls below 0.5 gwei and a lower fee would
    ///         always subsidize the prover; 1e16 covers a solitary post up to about 21 gwei (core.md §4.6).
    uint256 internal constant PROOF_FEE_LO = 2.4e14;
    uint256 internal constant PROOF_FEE_HI = 1e16;
    uint64 internal constant DEFAULT_PROOF_FEE = 2.4e14;

    /// @notice The origin chains a pool feed may relay (listPoolFeed), as keccak256 of their CAIP-2 ids: Solana mainnet
    ///         (Pump.fun coins on their PumpSwap pools) and Robinhood Chain (Pons coins on their Uniswap v4 pools).
    bytes32 internal constant ORIGIN_SOLANA = keccak256("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    bytes32 internal constant ORIGIN_ROBINHOOD = keccak256("eip155:4663");
    /// @notice A pool feed's description ends in its origin's quote: SOL for a Solana pool (Pump.fun's WSOL pools),
    ///         ETH for a Robinhood Chain pool (Pons's native-ETH pools).
    bytes6 internal constant QUOTE_SOLANA = " / SOL";
    bytes6 internal constant QUOTE_ROBINHOOD = " / ETH";
    /// @notice A pool feed's source word is keccak256(abi.encode(POOL_SOURCE_TAG, origin, pool)), and its RelayedFeed
    ///         answers at POOL_FEED_DECIMALS.
    string internal constant POOL_SOURCE_TAG = "sagitta.pool.v1";
    uint8 internal constant POOL_FEED_DECIMALS = 18;

    /// @notice Gas for each Chainlink view setFeed reads (the timelock's, the bootstrap's or listPoolFeed's, whose caller
    ///         is anyone; a starved read fails the check, never passes it).
    uint256 internal constant FEED_READ_GAS = 100_000;
    /// @notice Gas for registerMarket's market() probe of a listing's coin and underlying (the factory's PROBE_GAS),
    ///         and what the caller must still hold after it (P1 follow-up).
    uint256 internal constant PROBE_GAS = 30_000;
    uint256 internal constant PROBE_RESERVE = 40_000;

    // ───────────────────────────── immutables ─────────────────────────────

    // slither-disable-next-line naming-convention
    address internal immutable TIMELOCK;
    // slither-disable-next-line naming-convention
    address internal immutable WETH;
    // slither-disable-next-line naming-convention
    address internal immutable BURN_VAULT;
    /// @dev The Registry this one succeeds, or 0 (V2F-11).
    // slither-disable-next-line naming-convention
    address internal immutable PREDECESSOR;
    /// @dev The deployer: bootstrap() or seal(), once, while unsealed (owner, 2026-11-10); nothing after the seal.
    // slither-disable-next-line naming-convention
    address internal immutable BOOTSTRAPPER;

    // ───────────────────────────── storage ─────────────────────────────

    /// @dev One version (§3.3 `versions[v]`): slot a packs factory, addedAt, paused and sunset.
    struct VersionSlot {
        address factory;
        uint40 addedAt;
        bool paused;
        bool sunset;
        address marketImpl;
        address sideImpl;
    }

    /// @dev One feed entry (IRegistry.Feed) and its pause (Scope.Feed): proxy, class, listable and paused share the first
    ///      slot, so the mint gate reads the pause with the listable flag at no further cold read; the stem fills the
    ///      second. setFeed writes the entry and keeps the pause; only _setPaused writes the pause.
    struct FeedSlot {
        address proxy;
        IMarket.FeedClass feedClass;
        bool listable;
        bool paused;
        bytes12 symbol;
    }

    /// @dev One market (§3.3 `markets[m]`): slot a packs version, createdAt, paused, sunset, kind and lister; then
    ///      listingKey, source, upToken, downToken, and a wrapper coin's underlying (fix round 3; written only when
    ///      nonzero). Pool: coin = the key's low 160 bits, feedId 0. Feed: coin 0, feedId = the key.
    struct RecordSlot {
        uint16 version;
        uint40 createdAt;
        bool paused;
        bool sunset;
        IMarket.MarketKind kind;
        address lister;
        bytes32 listingKey;
        address source;
        address upToken;
        address downToken;
        address underlying;
        // C3: the quote the market is priced in when it is not HYPE (WHYPE for Pool, native HYPE for V4); written only
        // when set
        address quote;
    }

    // s0
    address internal _guardian;
    bool internal _globalPaused;
    uint16 internal _versionCount;
    /// @dev One-way: set by bootstrap() or seal(); registerMarket refuses until it is.
    bool internal _sealed;
    // s1
    uint96 internal _minMint;
    /// @dev owner() of every feed a listable setFeed accepts (V2F-09): on Elysium the SignerSet, which deploys and owns
    ///      every RelayedFeed (on chain 4663, Chainlink's 0xeE27…9C52). A timelock setting, so a change of that owner
    ///      cannot end feed additions; only later setFeed calls read it.
    address internal _feedOwner;
    // s2
    RedeemParams internal _redeemParams;

    mapping(uint16 version => VersionSlot) internal _versions;
    mapping(address factory => uint16 version) internal _versionOfFactory;
    mapping(address market => RecordSlot) internal _records;
    mapping(bytes32 listingKey => uint32 nonce) internal _listingNonce;
    mapping(bytes32 feedId => FeedSlot) internal _feeds;
    mapping(address token => bool blocked) internal _coinBlocked;
    mapping(address coin => address pool) internal _pinnedPool;
    /// @dev The pool the coin's latest Pool listing used (fix round 3): one slot per coin, however many markets. A V4
    ///      listing binds it to its pool oracle (C3), so every market on a coin reads one pool across V3 and V4.
    mapping(address coin => address pool) internal _coinPool;
    /// @dev The proof fee new V4 listings copy into their clone args (C3); a timelock setter, bounded.
    uint64 internal _proofFee;
    /// @dev C3 quote markets: the timelocked allowlist of quotes other than HYPE a Pool or V4 market may be priced in.
    mapping(address token => bool listable) internal _quoteListable;
    /// @dev C3: a coin that any Pool or V4 market lists, in any quote (review #5: a wrapper of it never lists).
    mapping(address coin => bool) internal _listed;
    /// @dev C3: the binding and the pin of a (coin, quote) route for quotes other than HYPE, by _routeKey; the HYPE route
    ///      keeps _coinPool and _pinnedPool.
    mapping(bytes32 route => address pool) internal _quotePool;
    mapping(bytes32 route => address pool) internal _quotePin;
    /// @dev Memecoins: the one feed listPoolFeed listed for a pool source, never cleared, so a pool whose feed the
    ///      timelock delisted takes no second feed (only the timelock relists the first).
    mapping(bytes32 source => bytes32 feedId) internal _poolFeedOf;

    // ───────────────────────────── construction ─────────────────────────────

    /// @param timelock_ SagittaTimelock: the only account that changes anything but a pause.
    /// @param weth_ The wrapped coin on this chain (WHYPE on Elysium); the factories must agree.
    /// @param burnVault_ The BurnVault every version's market implementation must name.
    /// @param feedOwner_ The owner every allowlistable feed must name: on Elysium the SignerSet, which deploys and owns
    ///        every RelayedFeed (on Robinhood Chain it was Chainlink's owner of its proxies).
    /// @param predecessor_ The Registry this one succeeds, or address(0) for the first.
    /// @param bootstrapper_ The deployer, who applies the launch setup once (bootstrap) or seals without one (seal). A
    ///        constructor argument, not msg.sender: the deploy goes through CreateX, the constructor's caller.
    constructor(
        address timelock_,
        address weth_,
        address burnVault_,
        address feedOwner_,
        address predecessor_,
        address bootstrapper_
    ) {
        if (
            timelock_ == address(0) || weth_ == address(0) || burnVault_ == address(0) || feedOwner_ == address(0)
                || bootstrapper_ == address(0)
        ) {
            revert ZeroAddress();
        }
        TIMELOCK = timelock_;
        WETH = weth_;
        BURN_VAULT = burnVault_;
        PREDECESSOR = predecessor_;
        BOOTSTRAPPER = bootstrapper_;
        _feedOwner = feedOwner_;
        emit FeedOwnerSet(feedOwner_);
        _minMint = DEFAULT_MIN_MINT;
        RedeemParams memory rp = RedeemParams({
            minRedeem: DEFAULT_MIN_REDEEM, execBountyCap: DEFAULT_EXEC_BOUNTY_CAP, pushStipend: DEFAULT_PUSH_STIPEND
        });
        _redeemParams = rp;
        _proofFee = DEFAULT_PROOF_FEE;
        emit MinMintSet(DEFAULT_MIN_MINT);
        emit RedeemParamsSet(rp);
        emit ProofFeeSet(DEFAULT_PROOF_FEE);
    }

    modifier onlyTimelock() {
        _onlyTimelock();
        _;
    }

    // ───────────────────────────── the mint gate (markets) ─────────────────────────────

    /// @inheritdoc IRegistry
    /// @dev s0, s1, the record's slot a and the version's slot a, then the record's listing key and its route: a Pool
    ///      or V4 market's coin block flag (the predecessor's too, for a successor), its quote, its route's pin (and
    ///      its source when the route is pinned) and its underlying, or a Feed market's feed entry, whose first slot
    ///      also holds the feed's pause. Six SLOADs for a Feed market, nine to eleven for a Pool or V4 market (no
    ///      predecessor). Nothing about another market on the same key is read.
    function mintGate(address market) external view returns (bool open, uint256 minMint_) {
        minMint_ = _minMint;
        RecordSlot storage r = _records[market];
        uint16 v = r.version;
        if (v == 0 || _globalPaused || r.paused || r.sunset) return (false, minMint_);
        VersionSlot storage vs = _versions[v];
        if (vs.paused || vs.sunset) return (false, minMint_);
        // a coin blocked, or a feed turned off, after listing closes every market on it at once (O-9, R5-02); so does a
        // feed's pause (Scope.Feed), one listed later included, which retires none
        if (_routeClosed(r, true)) return (false, minMint_);
        open = true;
    }

    /// @inheritdoc IRegistry
    /// @dev The version or record is sunset, or the market's pricing route is closed (fix rounds 2 and 3): its coin or
    ///      the underlying its wrapper coin named is blocked (Pool), or its feed is not listable (Feed); a feed's pause
    ///      never retires. Reads no other market.
    function isRetired(address market) external view returns (bool retired) {
        RecordSlot storage r = _records[market];
        uint16 v = r.version;
        if (v == 0) return false;
        return r.sunset || _versions[v].sunset || _routeClosed(r, false);
    }

    // ───────────────────────────── factories ─────────────────────────────

    /// @inheritdoc IRegistry
    /// @dev No other market on the key is read or written: a second or third market on a coin, pool or feed registers
    ///      exactly as the first did, whatever the others' status. Nothing registers before the seal (owner,
    ///      2026-11-10), so no market exists while the bootstrapper has power.
    function registerMarket(Listing calldata l) external nonReentrant {
        if (!_sealed) revert NotSealed();
        uint16 v = _versionOfFactory[msg.sender];
        if (v == 0 || _versions[v].sunset) revert NotLiveFactory(msg.sender);
        if (_records[l.market].version != 0) revert MarketExists(l.market);
        _checkListing(l);
        if (PREDECESSOR != address(0)) _checkPredecessorRetired();

        bytes32 key = l.listingKey;
        ++_listingNonce[key];
        RecordSlot storage r = _records[l.market];
        (r.version, r.createdAt, r.kind, r.lister) = (v, uint40(block.timestamp), l.kind, l.lister);
        (r.listingKey, r.source, r.upToken, r.downToken) = (key, l.source, l.upToken, l.downToken);
        if (l.underlying != address(0)) r.underlying = l.underlying;
        if (l.kind != IMarket.MarketKind.Feed) {
            _listed[l.coin] = true;
            // the pool (V3) or pool oracle (V4) binds the route's later listings (fix round 3; C3: per quote, the HYPE
            // route shared by WHYPE V3 and native-HYPE V4); a pin is the only way to move it (C3a C2: listing on a route
            // is permissionless, so its first listing fixes the pool until the timelock pins another)
            if (_isEth(l.quote)) {
                if (_coinPool[l.coin] != l.source) _coinPool[l.coin] = l.source;
            } else {
                r.quote = l.quote;
                bytes32 rk = _routeKey(l.coin, l.quote);
                if (_quotePool[rk] != l.source) _quotePool[rk] = l.source;
            }
        }
        _block(l.upToken);
        _block(l.downToken);
        emit MarketRegistered(l.market, v, key, _record(l.market));
    }

    // ───────────────────────────── the launch bootstrap ─────────────────────────────

    /// @inheritdoc IRegistry
    /// @dev Owner, 2026-11-10: "We don't need it for launch: there's no users." Each entry takes its timelock setter's
    ///      internal path (the same checks, the same events), in the timelock batch's order with the versions first,
    ///      the pins last (on Elysium, $SAGITTA's Montra pool: owner, 2026-11-30), then the seal. Every external call on
    ///      the way is a view through STATICCALL (a factory's, a side-token implementation's, a feed's or a quote's),
    ///      and registerMarket refuses until _sealed, so nothing can list inside this call. One refused entry reverts it
    ///      all, seal included.
    function bootstrap(Setup calldata s) external {
        _onlyBootstrapper();
        for (uint256 i; i < s.factories.length; ++i) {
            _addVersion(s.factories[i]);
        }
        _setMinMint(s.minMint);
        _setRedeemParams(s.redeemParams);
        _setGuardian(s.guardian);
        _setProofFee(s.proofFee);
        for (uint256 i; i < s.quotes.length; ++i) {
            _setQuote(s.quotes[i], true);
        }
        for (uint256 i; i < s.blockedCoins.length; ++i) {
            _blockCoin(s.blockedCoins[i]);
        }
        for (uint256 i; i < s.feeds.length; ++i) {
            _setFeed(s.feeds[i].id, s.feeds[i].feed);
        }
        for (uint256 i; i < s.pins.length; ++i) {
            _pinPool(s.pins[i].coin, s.pins[i].pool);
        }
        _seal(true);
    }

    // ───────────────────────────── pool feeds (memecoins) ─────────────────────────────

    /// @inheritdoc IRegistry
    /// @dev Permissionless once sealed (owner, 2026-11-30: relayed coins list permissionlessly, signer-attested). The
    ///      feed must be the feed owner's (the SignerSet's) own deployment for the pool: SignerSet.predictFeed(source,
    ///      18, description), with source = keccak256(abi.encode("sagitta.pool.v1", origin, pool)), so its address
    ///      commits to the origin chain, the pool and the description, whose quote is the origin's (SOL on Solana, ETH
    ///      on Robinhood Chain). It is then listed through setFeed's own path, in the Pool class, listable, with the
    ///      description's stem, so every check of a listable setFeed applies: among them owner() is the SignerSet and
    ///      the latest answer is positive, which only a round the signers signed can write (RelayedFeed). The signers
    ///      sign a pool feed's first round only after checking the source rules, the canonical pool and that the stem
    ///      names the coin: that round is the listing's attestation. One feed per pool, ever (_poolFeedOf), and none on
    ///      a feed id with an entry: so a pool whose feed the timelock delisted (setFeed, listable = false) stays
    ///      delisted, under any description, until the timelock relists that same feed; the guardian and the sentinel
    ///      pause its markets (Scope.Market) or all of them, later ones included (Scope.Feed). Its calls are views:
    ///      predictFeed on the feed owner, and setFeed's bounded reads of the feed.
    function listPoolFeed(address proxy, bytes32 origin, bytes32 pool, string calldata description)
        external
        returns (bytes32 feedId)
    {
        if (!_sealed) revert NotSealed();
        if (origin != ORIGIN_SOLANA && origin != ORIGIN_ROBINHOOD) revert BadOrigin(origin);
        // the coin's quote on its origin's canonical pools: WSOL for Pump.fun, native ETH for Pons (owner, 2026-11-30)
        bytes6 quote = origin == ORIGIN_SOLANA ? QUOTE_SOLANA : QUOTE_ROBINHOOD;
        feedId = ListingLib.feedId(proxy);
        bytes32 source = keccak256(abi.encode(POOL_SOURCE_TAG, origin, pool));
        // one feed per pool, ever: a second description of a pool (listed or delisted) never lists
        bytes32 held = _poolFeedOf[source];
        if (held != 0) revert FeedAlreadySet(held);
        if (_feeds[feedId].proxy != address(0)) revert FeedAlreadySet(feedId);
        bytes12 stem = _poolStem(bytes(description), quote);
        if (stem == 0 || ISignerSet(_feedOwner).predictFeed(source, POOL_FEED_DECIMALS, description) != proxy) {
            revert BadFeed(feedId);
        }
        _poolFeedOf[source] = feedId;
        _setFeed(feedId, Feed({proxy: proxy, feedClass: IMarket.FeedClass.Pool, listable: true, symbol: stem}));
        emit PoolFeedListed(feedId, proxy, origin, pool);
    }

    /// @inheritdoc IRegistry
    /// @dev The bootstrapper, or the timelock (a recovery should a deployment never seal: the timelock can already apply
    ///      everything the bootstrap applies, and the seal only ends the bootstrapper's power). bootstrap() stays the
    ///      bootstrapper's alone.
    function seal() external {
        if (msg.sender != BOOTSTRAPPER && msg.sender != TIMELOCK) revert NotBootstrapper(msg.sender);
        if (_sealed) revert AlreadySealed();
        _seal(false);
    }

    // ───────────────────────────── guardian and timelock ─────────────────────────────

    /// @inheritdoc IRegistry
    /// @dev Idempotent: pausing a paused scope changes nothing and emits nothing.
    function pause(Scope scope, bytes32 target) external {
        if (msg.sender != _guardian && msg.sender != TIMELOCK) revert OnlyGuardian(msg.sender);
        _setPaused(scope, target, true);
    }

    /// @inheritdoc IRegistry
    function unpause(Scope scope, bytes32 target) external onlyTimelock {
        _setPaused(scope, target, false);
    }

    /// @inheritdoc IRegistry
    /// @dev _addVersion's checks (bootstrap takes the same path).
    function addVersion(address factory) external onlyTimelock returns (uint16 v) {
        return _addVersion(factory);
    }

    /// @inheritdoc IRegistry
    /// @dev One-way. Every market of the version becomes retirable and its gate closes; queued tickets are untouched.
    function sunsetVersion(uint16 v) external onlyTimelock {
        VersionSlot storage vs = _knownVersion(v);
        if (vs.sunset) revert VersionIsSunset(v);
        vs.sunset = true;
        emit VersionSunset(v);
    }

    /// @inheritdoc IRegistry
    /// @dev One-way and idempotent: a repeat changes nothing and emits nothing.
    function sunsetMarket(address market) external onlyTimelock {
        RecordSlot storage r = _records[market];
        if (r.version == 0) revert UnknownMarket(market);
        if (r.sunset) return;
        r.sunset = true;
        emit MarketSunset(market);
    }

    /// @inheritdoc IRegistry
    function setMinMint(uint256 minMint_) external onlyTimelock {
        _setMinMint(minMint_);
    }

    /// @inheritdoc IRegistry
    /// @dev Copied into the clone args of later V4 listings only (D-14).
    function setProofFee(uint256 proofFee_) external onlyTimelock {
        _setProofFee(proofFee_);
    }

    /// @inheritdoc IRegistry
    /// @dev Copied into the clone args of later listings only (D-14).
    function setRedeemParams(RedeemParams calldata p) external onlyTimelock {
        _setRedeemParams(p);
    }

    /// @inheritdoc IRegistry
    /// @dev Any feed the timelock names may list (core.md §7.4): no attribute type, no one-feed-per-underlying rule
    ///      (on Elysium, stock tokens of different issuers share a stem), and any decimals up to 18. A feed may back any number of markets, so nothing binds an aggregator to one id.
    ///      listable = false also closes the gate of every market already on the feed and makes each retirable
    ///      (mintGate, isRetired); listable = true again reopens markets not yet retired. Any class, Pool included: the
    ///      timelock relists a pool feed it delisted in its own class (a new pool feed lists through listPoolFeed). The
    ///      feed's pause (Scope.Feed) is kept as it is.
    function setFeed(bytes32 feedId, Feed calldata f) external onlyTimelock {
        _setFeed(feedId, f);
    }

    /// @inheritdoc IRegistry
    /// @dev Idempotent, so a batch may block a token twice; emits CoinBlocked only when the token is newly blocked.
    ///      Closes the gate of every Pool market already listed on the token, or on a wrapper whose listing named it
    ///      as the underlying (the record keeps it, fix round 3), and makes each retirable (mintGate, isRetired), with
    ///      no list of them. A wrapper that named no underlying (V2F-04's residual) still needs its own entry in the
    ///      batch (core.md §6.4).
    function blockCoin(address token) external onlyTimelock {
        _blockCoin(token);
    }

    /// @inheritdoc IRegistry
    /// @dev Never checks the pool: version 1 accepts a pin only when it is one of the coin's standard-tier WHYPE pools
    ///      and version 2 only when it is one of its V4StateRoots' pool oracles for (HYPE, coin), else the route cannot
    ///      list on that version (a bad pin fails closed). So a batch of pins never reverts on a bad entry (V2F-05:
    ///      the standing pin batch). Markets on the route but not on the pin close at once (_routeClosed, C3a C2).
    function pinPool(address coin, address pool) external onlyTimelock {
        _pinPool(coin, pool);
    }

    /// @inheritdoc IRegistry
    /// @dev Only later setFeed calls read it: allowlisted feeds and listed markets are untouched. The owner check is an
    ///      honest-mistake guard, not a binding (V2F-09 (ii)): any contract can answer owner(); the keeper checks
    ///      every scheduled setFeed against feed identity (on Elysium, the SignerSet's predicted RelayedFeed for a
    ///      listed source: packages/config feed-identity).
    function setFeedOwner(address feedOwner_) external onlyTimelock {
        if (feedOwner_ == address(0)) revert ZeroAddress();
        _feedOwner = feedOwner_;
        emit FeedOwnerSet(feedOwner_);
    }

    /// @inheritdoc IRegistry
    /// @dev C3a C5: the code, market and side-token refusals guard a listing only, so a delisting never runs them (a
    ///      quote that later answered market() could otherwise never be delisted).
    function setQuote(address token, bool listable) external onlyTimelock {
        _setQuote(token, listable);
    }

    /// @inheritdoc IRegistry
    /// @dev Never checks the pool, as pinPool (a bad pin fails closed in the factory); closes the route's markets not
    ///      on the pin (_routeClosed, C3a C2).
    function pinQuotePool(address coin, address quote, address pool) external onlyTimelock {
        if (coin == address(0) || _isEth(quote)) revert ZeroAddress();
        _quotePin[_routeKey(coin, quote)] = pool;
        emit QuotePoolPinned(coin, quote, pool);
    }

    /// @inheritdoc IRegistry
    /// @dev 0 removes the guardian; the timelock can still pause.
    function setGuardian(address guardian_) external onlyTimelock {
        _setGuardian(guardian_);
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @inheritdoc IRegistry
    function timelock() external view returns (address) {
        return TIMELOCK;
    }

    /// @inheritdoc IRegistry
    function guardian() external view returns (address) {
        return _guardian;
    }

    /// @inheritdoc IRegistry
    function weth() external view returns (address) {
        return WETH;
    }

    /// @inheritdoc IRegistry
    function burnVault() external view returns (address) {
        return BURN_VAULT;
    }

    /// @inheritdoc IRegistry
    function feedOwner() external view returns (address) {
        return _feedOwner;
    }

    /// @notice The Registry this one succeeds, or 0 (V2F-11). Not in IRegistry.
    function predecessor() external view returns (address) {
        return PREDECESSOR;
    }

    /// @inheritdoc IRegistry
    function isSealed() external view returns (bool) {
        return _sealed;
    }

    /// @inheritdoc IRegistry
    function bootstrapper() external view returns (address) {
        return BOOTSTRAPPER;
    }

    /// @inheritdoc IRegistry
    function versionCount() external view returns (uint16 count) {
        return _versionCount;
    }

    /// @inheritdoc IRegistry
    function version(uint16 id) external view returns (Version memory info) {
        VersionSlot storage vs = _knownVersion(id);
        return Version({
            factory: vs.factory,
            marketImpl: vs.marketImpl,
            sideImpl: vs.sideImpl,
            addedAt: vs.addedAt,
            paused: vs.paused,
            sunset: vs.sunset
        });
    }

    /// @inheritdoc IRegistry
    function versionOfFactory(address factory) external view returns (uint16 id) {
        return _versionOfFactory[factory];
    }

    /// @inheritdoc IRegistry
    function isLiveFactory(address factory) external view returns (bool live) {
        uint16 v = _versionOfFactory[factory];
        return v != 0 && !_versions[v].sunset;
    }

    /// @inheritdoc IRegistry
    function isMarket(address market) external view returns (bool known) {
        return _records[market].version != 0;
    }

    /// @inheritdoc IRegistry
    /// @dev Reverts UnknownMarket for an address that never registered.
    function record(address market) external view returns (MarketRecord memory info) {
        if (_records[market].version == 0) revert UnknownMarket(market);
        return _record(market);
    }

    /// @inheritdoc IRegistry
    function listingNonce(bytes32 listingKey) external view returns (uint32 nonce) {
        return _listingNonce[listingKey];
    }

    /// @inheritdoc IRegistry
    function feed(bytes32 feedId) external view returns (Feed memory info) {
        FeedSlot storage f = _feeds[feedId];
        return Feed({proxy: f.proxy, feedClass: f.feedClass, listable: f.listable, symbol: f.symbol});
    }

    /// @inheritdoc IRegistry
    function poolFeedOf(bytes32 source) external view returns (bytes32 feedId) {
        return _poolFeedOf[source];
    }

    /// @inheritdoc IRegistry
    /// @dev Includes the predecessor's blocks (V2F-11), so a predecessor market's side tokens never list here.
    function coinBlocked(address token) public view returns (bool blocked) {
        if (_coinBlocked[token]) return true;
        return PREDECESSOR != address(0) && IRegistry(PREDECESSOR).coinBlocked(token);
    }

    /// @inheritdoc IRegistry
    /// @dev P1 follow-up: falls back to the predecessor's pin, as coinPool falls back to its binding. A successor used
    ///      to inherit the binding but not the pins, so a re-pin made before it took over (no listing on the new pool
    ///      yet) was undone: its first listing went back to the old binding. To drop an inherited pin, pin the pool
    ///      the coin should use.
    function pinnedPool(address coin) public view returns (address pool) {
        pool = _pinnedPool[coin];
        if (pool == address(0) && PREDECESSOR != address(0)) pool = IRegistry(PREDECESSOR).pinnedPool(coin);
    }

    /// @inheritdoc IRegistry
    /// @dev Falls back to the predecessor's, so a successor's first listing on a coin keeps the pool the coin's
    ///      markets already use.
    function coinPool(address coin) public view returns (address pool) {
        pool = _coinPool[coin];
        if (pool == address(0) && PREDECESSOR != address(0)) pool = IRegistry(PREDECESSOR).coinPool(coin);
    }

    /// @inheritdoc IRegistry
    function minMint() external view returns (uint256) {
        return _minMint;
    }

    /// @inheritdoc IRegistry
    function proofFee() external view returns (uint256) {
        return _proofFee;
    }

    /// @inheritdoc IRegistry
    function quoteListable(address token) external view returns (bool) {
        return _quoteListable[token];
    }

    /// @inheritdoc IRegistry
    /// @dev C3a C4: a predecessor's quote-route listings count too, as its HYPE-route binding does.
    function listed(address coin) public view returns (bool) {
        if (_listed[coin] || coinPool(coin) != address(0)) return true;
        return PREDECESSOR != address(0) && IRegistry(PREDECESSOR).listed(coin);
    }

    /// @inheritdoc IRegistry
    /// @dev C3a C4: a quote route falls back to the predecessor's pin, as the HYPE route does (pinnedPool).
    function pinnedPoolFor(address coin, address quote) public view returns (address pool) {
        if (_isEth(quote)) return pinnedPool(coin);
        pool = _quotePin[_routeKey(coin, quote)];
        if (pool == address(0) && PREDECESSOR != address(0)) pool = IRegistry(PREDECESSOR).pinnedPoolFor(coin, quote);
    }

    /// @inheritdoc IRegistry
    /// @dev C3a C4: a quote route falls back to the predecessor's binding, as the HYPE route does (coinPool).
    function coinPoolFor(address coin, address quote) public view returns (address pool) {
        if (_isEth(quote)) return coinPool(coin);
        pool = _quotePool[_routeKey(coin, quote)];
        if (pool == address(0) && PREDECESSOR != address(0)) pool = IRegistry(PREDECESSOR).coinPoolFor(coin, quote);
    }

    /// @inheritdoc IRegistry
    function redeemParams() external view returns (RedeemParams memory params) {
        return _redeemParams;
    }

    /// @inheritdoc IRegistry
    /// @dev False for a target that names no version, market or paused feed id, and for Global with a nonzero target.
    function paused(Scope scope, bytes32 target) external view returns (bool isPaused) {
        uint256 t = uint256(target);
        if (scope == Scope.Global) return t == 0 && _globalPaused;
        // casting to 'uint16' is safe because t <= _versionCount
        // forge-lint: disable-next-line(unsafe-typecast)
        if (scope == Scope.Version) return t != 0 && t <= _versionCount && _versions[uint16(t)].paused;
        if (scope == Scope.Feed) return _feeds[target].paused;
        if (t >> 160 != 0) return false;
        // casting to 'uint160' is safe because the high 96 bits are zero
        // forge-lint: disable-next-line(unsafe-typecast)
        return _records[address(uint160(t))].paused;
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev Transient storage on every chain: Elysium and Robinhood Chain run Cancun.
    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false;
    }

    function _onlyTimelock() internal view {
        if (msg.sender != TIMELOCK) revert OnlyTimelock(msg.sender);
    }

    /// @dev bootstrap: the bootstrapper, before the seal. Afterwards nobody, for good.
    function _onlyBootstrapper() internal view {
        if (msg.sender != BOOTSTRAPPER) revert NotBootstrapper(msg.sender);
        if (_sealed) revert AlreadySealed();
    }

    /// @dev One-way: nothing clears _sealed.
    function _seal(bool bootstrapped) internal {
        _sealed = true;
        emit Sealed(bootstrapped);
    }

    // ───────────────────────────── the setters' paths (timelock and bootstrap) ─────────────────────────────

    /// @dev The factory must name this Registry, the next version number and this chain's WHYPE; its market
    ///      implementation this Registry and BurnVault (I17: no version can route burn HYPE elsewhere) with
    ///      minMintFloor <= MIN_MINT_LO; its side-token implementation must answer factory() with it; and its seed
    ///      must be the implementation's 2·DUST, else every listing would revert. Every call here is a view
    ///      (STATICCALL).
    function _addVersion(address factory) internal returns (uint16 v) {
        if (factory.code.length == 0 || _versionOfFactory[factory] != 0) revert FactoryMismatch(factory);
        v = _versionCount + 1;
        IFactoryBase f = IFactoryBase(factory);
        if (f.registry() != address(this) || f.version() != v || f.weth() != WETH) revert FactoryMismatch(factory);
        address impl = f.marketImpl();
        address side = f.sideImpl();
        if (impl.code.length == 0 || side.code.length == 0 || ISideToken(side).factory() != factory) {
            revert FactoryMismatch(factory);
        }
        IMarket.Params memory p = IMarketApi(impl).params();
        if (p.registry != address(this) || p.burnVault != BURN_VAULT || p.weth != WETH || f.seedWei() != 2 * p.dust) {
            revert FactoryMismatch(factory);
        }
        if (p.minMintFloor > MIN_MINT_LO) revert OutOfBounds("minMintFloor");
        _versions[v] = VersionSlot({
            factory: factory,
            addedAt: uint40(block.timestamp),
            paused: false,
            sunset: false,
            marketImpl: impl,
            sideImpl: side
        });
        _versionOfFactory[factory] = v;
        _versionCount = v;
        emit VersionAdded(v, factory, impl, side);
    }

    function _setMinMint(uint256 minMint_) internal {
        if (minMint_ < MIN_MINT_LO || minMint_ > MIN_MINT_HI) revert OutOfBounds("minMint");
        // casting to 'uint96' is safe because minMint_ <= MIN_MINT_HI
        // forge-lint: disable-next-line(unsafe-typecast)
        _minMint = uint96(minMint_);
        emit MinMintSet(minMint_);
    }

    function _setProofFee(uint256 proofFee_) internal {
        if (proofFee_ < PROOF_FEE_LO || proofFee_ > PROOF_FEE_HI) revert OutOfBounds("proofFee");
        // casting to 'uint64' is safe because proofFee_ <= PROOF_FEE_HI
        // forge-lint: disable-next-line(unsafe-typecast)
        _proofFee = uint64(proofFee_);
        emit ProofFeeSet(proofFee_);
    }

    function _setRedeemParams(RedeemParams calldata p) internal {
        if (p.minRedeem < MIN_REDEEM_LO || p.minRedeem > MIN_REDEEM_HI) revert OutOfBounds("minRedeem");
        if (p.execBountyCap > EXEC_BOUNTY_CAP_MAX) revert OutOfBounds("execBountyCap");
        if (p.pushStipend < PUSH_STIPEND_MIN || p.pushStipend > PUSH_STIPEND_MAX) revert OutOfBounds("pushStipend");
        _redeemParams = p;
        emit RedeemParamsSet(p);
    }

    /// @dev Only a listable entry is checked against Chainlink (every read a bounded try-staticcall), so a broken feed
    ///      can always be disabled.
    function _setFeed(bytes32 feedId, Feed memory f) internal {
        if (f.proxy == address(0) || feedId != ListingLib.feedId(f.proxy)) revert BadFeed(feedId);
        if (f.listable && (!_symbolOk(f.symbol) || !_chainlinkChecks(f.proxy))) revert BadFeed(feedId);
        FeedSlot storage s = _feeds[feedId];
        // the entry, its pause kept as it is
        (s.proxy, s.feedClass, s.listable, s.symbol) = (f.proxy, f.feedClass, f.listable, f.symbol);
        emit FeedSet(feedId, f.proxy, f.feedClass, f.listable, f.symbol);
    }

    function _pinPool(address coin, address pool) internal {
        if (coin == address(0)) revert ZeroAddress();
        _pinnedPool[coin] = pool;
        emit PoolPinned(coin, pool);
    }

    function _blockCoin(address token) internal {
        if (token == address(0)) revert ZeroAddress();
        _block(token);
    }

    /// @dev The listing refusals (code, a registered market, a side token: one bounded try-staticcall) run only for
    ///      listable = true.
    function _setQuote(address token, bool listable) internal {
        if (token == address(0) || token == WETH) revert BadQuote(token);
        if (listable && (token.code.length == 0 || _records[token].version != 0 || _isSideToken(token))) {
            revert BadQuote(token);
        }
        _quoteListable[token] = listable;
        emit QuoteSet(token, listable);
    }

    function _setGuardian(address guardian_) internal {
        _guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function _knownVersion(uint16 v) internal view returns (VersionSlot storage vs) {
        if (v == 0 || v > _versionCount) revert UnknownVersion(v);
        return _versions[v];
    }

    /// @dev The market's pricing route is closed: its coin, or the underlying its wrapper coin named, is blocked
    ///      (Pool or V4), here or in a predecessor; its quote is delisted; or its route is pinned to another pool
    ///      (C3a C2); or its feed is not listable (Feed), or, with `feedPause` (the mint gate), paused (Scope.Feed):
    ///      the flag shares the feed entry's slot with `listable`, so it costs no further cold read, and a pause never
    ///      retires (isRetired passes false). One more SLOAD on the mint path for the pin (and the source only when a
    ///      pin is set).
    function _routeClosed(RecordSlot storage r, bool feedPause) internal view returns (bool) {
        if (r.kind != IMarket.MarketKind.Feed) {
            address coin = address(uint160(uint256(r.listingKey)));
            if (coinBlocked(coin)) return true;
            // C3 (review #8): a delisted quote closes every market priced in it, with no blockCoin per coin
            address q = r.quote;
            if (q != address(0) && !_quoteListable[q]) return true;
            // C3a C2: a pin of the route (q = 0 is the HYPE route, shared by WHYPE V3 and native-HYPE V4) to a pool other
            // than this market's source closes it, so pinning past a squatted or thin pool also stops its markets
            address pin = pinnedPoolFor(coin, q);
            if (pin != address(0) && pin != r.source) return true;
            address u = r.underlying;
            return u != address(0) && coinBlocked(u);
        }
        FeedSlot storage f = _feeds[r.listingKey];
        return !f.listable || (feedPause && f.paused);
    }

    /// @dev The HYPE route: WHYPE (Pool) or native HYPE (V4) as the quote.
    function _isEth(address quote) internal view returns (bool) {
        return quote == address(0) || quote == WETH;
    }

    function _routeKey(address coin, address quote) internal pure returns (bytes32) {
        return keccak256(abi.encode(coin, quote));
    }

    /// @dev The record's quote as listed: the stored one, else the HYPE route's (WHYPE for Pool, 0 for V4 and Feed).
    function _recordQuote(RecordSlot storage r) internal view returns (address) {
        address q = r.quote;
        if (q != address(0)) return q;
        return r.kind == IMarket.MarketKind.Pool ? WETH : address(0);
    }

    function _block(address token) internal {
        if (_coinBlocked[token]) return;
        _coinBlocked[token] = true;
        emit CoinBlocked(token);
    }

    function _record(address market) internal view returns (MarketRecord memory info) {
        RecordSlot storage r = _records[market];
        bool isFeed = r.kind == IMarket.MarketKind.Feed;
        info.listing = Listing({
            market: market,
            kind: r.kind,
            listingKey: r.listingKey,
            source: r.source,
            coin: isFeed ? address(0) : address(uint160(uint256(r.listingKey))),
            feedId: isFeed ? r.listingKey : bytes32(0),
            upToken: r.upToken,
            downToken: r.downToken,
            lister: r.lister,
            underlying: r.underlying,
            quote: _recordQuote(r)
        });
        info.version = r.version;
        info.createdAt = r.createdAt;
        info.paused = r.paused;
        info.sunset = r.sunset;
    }

    /// @dev The listing's shape, enforced here so that (b) holds whatever a factory sends: a Pool or V4 key is its coin,
    ///      which is not blocked; a recorded underlying is not blocked and has code (fix round 4); neither is any
    ///      epoch's side token of a registered market (P1 follow-up, the factory's _isSideToken mirrored); a Feed key
    ///      is its proxy's feed id, allowlisted and listable. Only a factory bug trips these.
    function _checkListing(Listing calldata l) internal view {
        address m = l.market;
        if (
            m == address(0) || l.upToken == address(0) || l.downToken == address(0) || l.upToken == l.downToken
                || l.upToken == m || l.downToken == m || l.source == address(0)
        ) revert FactoryMismatch(msg.sender);
        // C3: a V4 listing is coin-keyed as a Pool listing is, and shares its coin's one binding across V3 and V4
        if (l.kind != IMarket.MarketKind.Feed) {
            if (
                l.coin == address(0) || l.listingKey != ListingLib.coinKey(l.coin) || l.feedId != bytes32(0)
                    || coinBlocked(l.coin) || l.underlying == l.coin
                    || (l.underlying != address(0) && (coinBlocked(l.underlying) || l.underlying.code.length == 0))
            ) revert FactoryMismatch(msg.sender);
            // epoch 0's side tokens are blocked; a later epoch's answers market() with its registered market
            if (_isSideToken(l.coin) || (l.underlying != address(0) && _isSideToken(l.underlying))) {
                revert FactoryMismatch(msg.sender);
            }
            // C3: the quote is HYPE (WHYPE for Pool, native HYPE for V4) or an allowlisted quote, never the coin
            bool eth = l.kind == IMarket.MarketKind.Pool ? l.quote == WETH : l.quote == address(0);
            if (!eth && (!_quoteListable[l.quote] || l.quote == l.coin)) revert BadQuote(l.quote);
            // fix round 3: every market on a route shares one pool until the timelock pins another (the pin may be a
            // predecessor's); C3: one route per (coin, quote), WHYPE V3 and native-HYPE V4 sharing the HYPE route. C3a
            // C2: with a pin, only the pin (a market on the bound pool would be born closed)
            address pin = pinnedPoolFor(l.coin, l.quote);
            if (pin != address(0)) {
                if (l.source != pin) revert FactoryMismatch(msg.sender);
            } else {
                address bound = coinPoolFor(l.coin, l.quote);
                if (bound != address(0) && l.source != bound) revert FactoryMismatch(msg.sender);
            }
        } else {
            if (
                l.coin != address(0) || l.feedId != l.listingKey || !ListingLib.isFeedId(l.listingKey)
                    || l.source != ListingLib.proxyOf(l.listingKey) || l.underlying != address(0)
                    || l.quote != address(0)
            ) revert FactoryMismatch(msg.sender);
            FeedSlot storage fd = _feeds[l.listingKey];
            if (!fd.listable || fd.proxy != l.source) revert BadFeed(l.listingKey);
        }
    }

    /// @dev P1 follow-up: MarketFactory._isSideToken (fix round 4) repeated, so the refusal of later-epoch side tokens
    ///      holds whatever a factory sends. `token` answers market() with a market registered here or in any
    ///      predecessor. One bounded try-staticcall with an exact one-word, clean-address reply, after an EIP-150 check
    ///      (a starved probe reverts instead of reading "not a side token"), then one isMarket read per predecessor.
    function _isSideToken(address token) internal view returns (bool) {
        uint256 need = PROBE_GAS * 64 / 63 + PROBE_RESERVE;
        if (gasleft() < need) revert InsufficientGas(need, gasleft());
        (bool ok, bool exceeded, bytes memory r) =
            LibCall.tryStaticCall(token, PROBE_GAS, 32, abi.encodeWithSelector(ISideToken.market.selector));
        if (!ok || exceeded || r.length != 32) return false;
        uint256 w = abi.decode(r, (uint256));
        if (w == 0 || w >> 160 != 0) return false;
        // casting to 'uint160' is safe because the high 96 bits are zero
        // forge-lint: disable-next-line(unsafe-typecast)
        address m = address(uint160(w));
        if (_records[m].version != 0) return true;
        for (address p = PREDECESSOR; p != address(0); p = Registry(p).predecessor()) {
            if (IRegistry(p).isMarket(m)) return true;
        }
        return false;
    }

    /// @dev V2F-11: the predecessor may not list, so every one of its versions must be sunset. It never reads this
    ///      Registry's blocked coins, so a live predecessor version could list one of this Registry's side tokens.
    ///      The loop runs over the predecessor's versions, never over markets.
    function _checkPredecessorRetired() internal view {
        IRegistry p = IRegistry(PREDECESSOR);
        uint16 n = p.versionCount();
        for (uint16 i = 1; i <= n; ++i) {
            if (!p.version(i).sunset) revert PredecessorLive(PREDECESSOR);
        }
    }

    function _setPaused(Scope scope, bytes32 target, bool on) internal {
        uint256 t = uint256(target);
        if (scope == Scope.Global) {
            if (t != 0) revert OutOfBounds("target");
            if (_globalPaused == on) return;
            _globalPaused = on;
        } else if (scope == Scope.Version) {
            // casting to 'uint16' is safe because larger targets revert first
            // forge-lint: disable-next-line(unsafe-typecast)
            if (t > type(uint16).max) revert UnknownVersion(type(uint16).max);
            // forge-lint: disable-next-line(unsafe-typecast)
            VersionSlot storage vs = _knownVersion(uint16(t));
            if (vs.paused == on) return;
            vs.paused = on;
        } else if (scope == Scope.Feed) {
            // any feed id, listed or not yet: a feed paused before its listing lists paused
            if (!ListingLib.isFeedId(target)) revert BadFeed(target);
            FeedSlot storage f = _feeds[target];
            if (f.paused == on) return;
            f.paused = on;
        } else {
            // casting to 'uint160' is checked on the next line: a target with high bits set names no market
            // forge-lint: disable-next-line(unsafe-typecast)
            address m = address(uint160(t));
            if (t >> 160 != 0 || _records[m].version == 0) revert UnknownMarket(m);
            RecordSlot storage r = _records[m];
            if (r.paused == on) return;
            r.paused = on;
        }
        if (on) emit Paused(scope, target, msg.sender);
        else emit Unpaused(scope, target);
    }

    /// @dev A feed symbol stem: 1–12 ASCII letters or digits, then only zero bytes.
    function _symbolOk(bytes12 s) internal pure returns (bool) {
        uint256 n;
        for (uint256 i; i < 12; ++i) {
            bytes1 c = s[i];
            if (c == 0) continue;
            if (n != i) return false; // a character after padding
            if (!_alnum(c)) return false;
            ++n;
        }
        return n != 0;
    }

    /// @dev A pool feed's description, "STEM / QUOTE" (docs/decisions.md, "Elysium memecoins"): a stem of 1 to 12 ASCII
    ///      letters and digits, then `quote`, the origin's " / SOL" or " / ETH" ("BONK / SOL"). Returns the stem,
    ///      zero-padded, or 0 for a description of any other shape.
    function _poolStem(bytes calldata d, bytes6 quote) internal pure returns (bytes12) {
        uint256 n = d.length;
        if (n < 7 || n > 18 || bytes6(d[n - 6:]) != quote) return 0;
        for (uint256 i; i < n - 6; ++i) {
            if (!_alnum(d[i])) return 0;
        }
        return bytes12(d[:n - 6]);
    }

    /// @dev An ASCII letter or digit.
    function _alnum(bytes1 c) internal pure returns (bool) {
        return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    }

    /// @dev V2F-09 and V2F-14 on an EACAggregatorProxy, every read a bounded try-staticcall with an exact reply size:
    ///      owner() is the feed owner; aggregator() is set; proposedAggregator() and accessController() are zero;
    ///      phaseId() >= 1; decimals() <= 18; latestRoundData() answers > 0; and the aggregator's requester access
    ///      controller is zero or has its check enabled. A RelayedFeed (Elysium) is its own aggregator and answers
    ///      zero there, since only a signed post writes its rounds; on Robinhood Chain, Chainlink's proxies were
    ///      checked so, and AddedAccess entries on a controller, which cannot be listed on-chain, by the deploy
    ///      script's log checks. These are views the candidate (or a contract it names) reports about itself, so
    ///      they catch honest mistakes and bind nothing (V2F-09 (ii), an open governance residual): a contract
    ///      written to answer them passes. New listings are trusted to the timelock, as addVersion is, and the
    ///      keeper checks every scheduled setFeed against feed identity: on Elysium, the SignerSet's predicted
    ///      RelayedFeed for a listed source (core.md §11.1; packages/config feed-identity). A pool feed lists without
    ///      the timelock (listPoolFeed), trusted to the predicted address and to the signers' listing round.
    function _chainlinkChecks(address proxy) internal view returns (bool) {
        if (proxy.code.length == 0 || !_isAddress(proxy, IChainlinkProxyAdmin.owner.selector, _feedOwner)) {
            return false;
        }
        (bool ok, address aggregator) = _addressWord(proxy, IChainlinkProxyAdmin.aggregator.selector);
        return ok && aggregator != address(0)
            && _isAddress(proxy, IChainlinkProxyAdmin.proposedAggregator.selector, address(0))
            && _isAddress(proxy, IChainlinkProxyAdmin.accessController.selector, address(0)) && _healthy(proxy)
            && _requestsGated(aggregator);
    }

    /// @dev phaseId() in [1, 2^16), decimals() <= 18 (the five exchange-rate feeds have 18; FeedMath scales every
    ///      answer to 18 decimals) and a positive latest answer.
    function _healthy(address proxy) internal view returns (bool) {
        (bool ok, uint256 w) = _word(proxy, IChainlinkProxy.phaseId.selector);
        if (!ok || w == 0 || w > type(uint16).max) return false;
        (ok, w) = _word(proxy, IChainlinkProxy.decimals.selector);
        if (!ok || w > 18) return false;
        return _latestPositive(proxy);
    }

    /// @dev V2F-14: no requester controller (only the aggregator's owner can request a round), or one whose check is
    ///      enabled. An aggregator that cannot answer fails closed.
    function _requestsGated(address aggregator) internal view returns (bool) {
        (bool ok, address rac) = _addressWord(aggregator, IRequestableAggregator.getRequesterAccessController.selector);
        if (!ok) return false;
        if (rac == address(0)) return true;
        (bool okEn, uint256 enabled) = _word(rac, IChainlinkAccessController.checkEnabled.selector);
        return okEn && enabled == 1;
    }

    /// @dev The view answers exactly `expected`.
    function _isAddress(address target, bytes4 selector, address expected) internal view returns (bool) {
        (bool ok, address a) = _addressWord(target, selector);
        return ok && a == expected;
    }

    function _latestPositive(address proxy) internal view returns (bool) {
        (bool s, bool x, bytes memory r) = LibCall.tryStaticCall(
            proxy, FEED_READ_GAS, 160, abi.encodeWithSelector(IChainlinkProxy.latestRoundData.selector)
        );
        if (!s || x || r.length != 160) return false;
        (, int256 answer,,,) = abi.decode(r, (uint256, int256, uint256, uint256, uint256));
        return answer > 0;
    }

    function _word(address target, bytes4 selector) internal view returns (bool ok, uint256 w) {
        (bool s, bool x, bytes memory r) =
            LibCall.tryStaticCall(target, FEED_READ_GAS, 32, abi.encodeWithSelector(selector));
        if (!s || x || r.length != 32) return (false, 0);
        return (true, abi.decode(r, (uint256)));
    }

    function _addressWord(address target, bytes4 selector) internal view returns (bool ok, address a) {
        (bool okW, uint256 w) = _word(target, selector);
        if (!okW || w >> 160 != 0) return (false, address(0));
        // casting to 'uint160' is safe because the high 96 bits are zero
        // forge-lint: disable-next-line(unsafe-typecast)
        return (true, address(uint160(w)));
    }
}
