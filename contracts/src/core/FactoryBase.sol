// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {MetadataReaderLib} from "solady/utils/MetadataReaderLib.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {IFactoryBase} from "../interfaces/IMarketFactory.sol";
import {IMarket} from "../interfaces/IMarket.sol";
import {IMarketApi} from "../interfaces/IMarketApi.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {ISideToken} from "../interfaces/ISideToken.sol";
import {IStock, IStockFactory, IWrappedToken} from "../interfaces/IExternal.sol";
import {SideToken} from "./SideToken.sol";
import {SideTokenClones} from "./lib/SideTokenClones.sol";
import {ListingLib} from "./lib/ListingLib.sol";
import {MarketArgs} from "./lib/MarketArgs.sol";

/// @dev Registry.predecessor(), which IRegistry leaves out (V2F-11).
interface IRegistryChain {
    function predecessor() external view returns (address);
}

/// @title FactoryBase
/// @notice What every listing factory shares (C3): the side-token clones at the lister's salts, the market clone at
///         its listing key's nonce, the seed, the names, the registration and the coin checks (blocked coins, stock
///         tokens, wrappers, side tokens). MarketFactory (version 1, V3 pools and Chainlink feeds) and
///         V4MarketFactory (version 2, v4 pools) extend it; each deploys its own SideToken implementation, as
///         SideToken's epoch binding requires, and both may clone the one Market implementation.
/// @dev Moved from MarketFactory without logic changes (core.md §6, V4-7); the existing MarketFactory suites pin that.
///      A market's address is its CREATE2 salt (the listing key and its listing nonce, D-20), and a pool with no
///      reading yet fails `seed()` (NoReading).
///      The factory holds no HYPE between calls (no receive; the seed is forwarded in the same call) and has no admin.
///      Its one storage map records the markets it created (isMarket), so that only they can bind their epoch tokens
///      (SideToken.initialize; P1 follow-up). Every probe of a coin or the StockFactory is a try-staticcall of
///      PROBE_GAS with an exact reply bound after an EIP-150 check, so no caller can starve one into a wrong answer
///      (InsufficientGas).
abstract contract FactoryBase is IFactoryBase, ReentrancyGuardTransient {
    /// @notice A constructor argument is zero.
    /// @dev Not in the interface: only a deployment mistake trips it.
    error BadParams();

    /// @notice The leverage every listing writes into its clone args. The Market's seed()
    ///         accepts [1, 100]; a later version may list some feeds lower without new Market bytecode (P1.2 delta 4).
    uint16 internal constant LEVERAGE = 100;
    /// @notice Gas for each probe of a coin or the StockFactory.
    uint256 internal constant PROBE_GAS = 30_000;
    /// @notice What the caller still needs after a probe returns (the Market's CALL_RESERVE).
    uint256 internal constant CALL_RESERVE = 40_000;
    /// @notice Gas for the coin's symbol() read, which names the side tokens for good (D-30).
    uint256 internal constant SYMBOL_GAS = 50_000;
    /// @notice The symbol read keeps at most 32 bytes.
    uint256 internal constant SYMBOL_LIMIT = 32;

    // slither-disable-next-line naming-convention
    address internal immutable REGISTRY;
    // slither-disable-next-line naming-convention
    address internal immutable MARKET_IMPL;
    // slither-disable-next-line naming-convention
    address internal immutable SIDE_IMPL;
    // slither-disable-next-line naming-convention
    address internal immutable WETH;
    // slither-disable-next-line naming-convention
    address internal immutable STOCK_FACTORY;
    // slither-disable-next-line naming-convention
    uint16 internal immutable VERSION;
    // slither-disable-next-line naming-convention
    uint256 internal immutable SEED_WEI;

    /// @dev Every market this factory created: SideToken.initialize lets only these bind their own epoch tokens.
    mapping(address market => bool created) internal _markets;

    /// @dev One listing's inputs, kept in memory to stay clear of stack limits.
    struct Spec {
        IMarket.MarketKind kind;
        address source;
        address coin;
        bytes32 listingKey;
        bool upOnRise;
        IMarket.FeedClass feedClass;
        uint24 fee;
        bool designated;
        bytes12 feedSymbol;
        bytes32 upSalt;
        bytes32 downSalt;
        address underlying;
        uint64 proofFee;
        // the asset the source prices the coin in (WHYPE, native HYPE = 0, or 0 for a feed): a listing term (C3)
        address quote;
    }

    /// @param version_ This factory's version number (the Registry's next one when it is added).
    /// @param registry_ The Registry.
    /// @param marketImpl_ The Market implementation every listing clones.
    /// @param weth_ The wrapped coin on this chain (WHYPE on Elysium).
    /// @param stockFactory_ Robinhood's StockFactory (0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046 on chain 4663), or 0
    ///        on a chain with none (Elysium): then no coin is a stock token, and no coin is probed for one.
    /// @param seedWei_ The seed each listing sends: the implementation's 2·DUST (Registry.addVersion checks it).
    constructor(
        uint16 version_,
        address registry_,
        address marketImpl_,
        address weth_,
        address stockFactory_,
        uint256 seedWei_
    ) {
        // stockFactory_ is each version's to check: MarketFactory takes it with its V3 factory or not at all (Elysium)
        if (
            version_ == 0 || registry_ == address(0) || marketImpl_ == address(0) || weth_ == address(0)
                || seedWei_ == 0
        ) revert BadParams();
        VERSION = version_;
        REGISTRY = registry_;
        MARKET_IMPL = marketImpl_;
        WETH = weth_;
        STOCK_FACTORY = stockFactory_;
        SEED_WEI = seedWei_;
        // The implementation's FACTORY is this contract, so only this factory can initialize its clones.
        SIDE_IMPL = address(new SideToken());
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @inheritdoc IFactoryBase
    function isStockToken(address coin) external view returns (bool stock) {
        return _isStockToken(coin);
    }

    /// @inheritdoc IFactoryBase
    function isMarket(address market) external view returns (bool created) {
        return _markets[market];
    }

    /// @inheritdoc IFactoryBase
    function predictSideToken(bytes32 salt) external view returns (address token) {
        return SideTokenClones.predict(SIDE_IMPL, salt, address(this));
    }

    /// @inheritdoc IFactoryBase
    function sideTokenInitCodeHash() external view returns (bytes32 hash) {
        return SideTokenClones.initCodeHash(SIDE_IMPL);
    }

    /// @inheritdoc IFactoryBase
    function seedWei() external view returns (uint256) {
        return SEED_WEI;
    }

    /// @inheritdoc IFactoryBase
    function version() external view returns (uint16) {
        return VERSION;
    }

    /// @inheritdoc IFactoryBase
    function registry() external view returns (address) {
        return REGISTRY;
    }

    /// @inheritdoc IFactoryBase
    function marketImpl() external view returns (address) {
        return MARKET_IMPL;
    }

    /// @inheritdoc IFactoryBase
    function sideImpl() external view returns (address) {
        return SIDE_IMPL;
    }

    /// @inheritdoc IFactoryBase
    function weth() external view returns (address) {
        return WETH;
    }

    /// @inheritdoc IFactoryBase
    function stockFactory() external view returns (address) {
        return STOCK_FACTORY;
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev Transient storage on every chain: Elysium and Robinhood Chain run Cancun.
    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false;
    }

    function _checkLiveAndSeed() internal view {
        if (!IRegistry(REGISTRY).isLiveFactory(address(this))) revert VersionNotLive();
        if (msg.value != SEED_WEI) revert BadSeed(msg.value, SEED_WEI);
    }

    /// @dev The coin checks every coin-keyed listing makes (V3 and V4): not WHYPE, has code, not blocked, not a side
    ///      token, not a stock token, and a wrapper only of an acceptable underlying, which is returned.
    function _checkCoin(address coin) internal view returns (address underlying) {
        if (coin == WETH || coin.code.length == 0) revert BadCoin(coin);
        IRegistry registry_ = IRegistry(REGISTRY);
        // epoch-0 side tokens are blocked at registration; a later epoch's token answers market() with its market
        if (registry_.coinBlocked(coin) || _isSideToken(coin)) revert CoinBlocked(coin);
        if (_isStockToken(coin)) revert StockToken(coin);
        return _checkWrapper(coin);
    }

    /// @dev The clones, the seed, the names and the registration (core.md §6.2).
    function _create(Spec memory s) internal returns (address market, address up, address down) {
        IRegistry registry_ = IRegistry(REGISTRY);
        IRegistry.RedeemParams memory rp = registry_.redeemParams();
        // SaltDoesNotStartWith unless a salt starts with 20 zero bytes or with the lister (D-23);
        // SaltTaken if its address already has code.
        up = SideTokenClones.deploy(SIDE_IMPL, s.upSalt, msg.sender);
        down = SideTokenClones.deploy(SIDE_IMPL, s.downSalt, msg.sender);
        // MarketArgs is the Market's own layout: core.md §3.1's 133 bytes, the leverage, then the proof fee (143 bytes)
        bytes memory args = MarketArgs.encode(
            IMarket.Config({
                factory: address(this),
                kind: s.kind,
                source: s.source,
                coin: s.coin,
                upToken: up,
                downToken: down,
                upOnRise: s.upOnRise,
                feedClass: s.feedClass,
                minRedeem: rp.minRedeem,
                execBountyCap: rp.execBountyCap,
                pushStipend: rp.pushStipend,
                version: VERSION,
                proofFee: s.proofFee,
                quote: s.quote
            }),
            LEVERAGE
        );
        market = LibClone.cloneDeterministic(
            MARKET_IMPL, args, ListingLib.marketSalt(s.listingKey, registry_.listingNonce(s.listingKey))
        );
        _markets[market] = true;
        // The first reading, or NoReading (a cardinality-1 pool, a stale or invalid feed).
        // slither-disable-next-line arbitrary-send-eth (the seed pays the clone this very call just created)
        IMarketApi(market).seed{value: SEED_WEI}();
        // a coin-keyed listing (Pool or V4) names its side tokens from the coin's symbol, a Feed from its entry
        string memory sym = ListingLib.sanitizeSymbol(
            s.kind != IMarket.MarketKind.Feed ? _readSymbol(s.coin) : abi.encodePacked(s.feedSymbol)
        );
        ListingLib.Names memory n = ListingLib.sideNames(sym);
        ISideToken(up).initialize(market, 0, n.upName, n.upSymbol);
        ISideToken(down).initialize(market, 1, n.downName, n.downSymbol);
        registry_.registerMarket(
            IRegistry.Listing({
                market: market,
                kind: s.kind,
                listingKey: s.listingKey,
                source: s.source,
                coin: s.coin,
                feedId: s.kind == IMarket.MarketKind.Feed ? s.listingKey : bytes32(0),
                upToken: up,
                downToken: down,
                lister: msg.sender,
                underlying: s.underlying,
                quote: s.quote
            })
        );
        _emitCreated(market, up, down, s, sym, n);
    }

    function _emitCreated(
        address market,
        address up,
        address down,
        Spec memory s,
        string memory sym,
        ListingLib.Names memory n
    ) internal {
        Created memory c;
        c.kind = s.kind;
        c.source = s.source;
        c.coin = s.coin;
        c.feedId = s.kind == IMarket.MarketKind.Feed ? s.listingKey : bytes32(0);
        c.listingKey = s.listingKey;
        c.upToken = up;
        c.downToken = down;
        c.upOnRise = s.upOnRise;
        c.feedClass = s.feedClass;
        c.quote = s.quote;
        c.fee = s.fee;
        c.designated = s.designated;
        c.symbol = sym;
        c.upName = n.upName;
        c.upSymbol = n.upSymbol;
        c.downName = n.downName;
        c.downSymbol = n.downSymbol;
        c.upSalt = s.upSalt;
        c.downSalt = s.downSalt;
        c.version = VERSION;
        c.lister = msg.sender;
        emit MarketCreated(market, s.listingKey, s.source, c);
    }

    /// @dev Fails closed once the coin answers uid(): a failed or malformed StockFactory reply counts as a stock
    ///      token. A coin that does not answer uid() with exactly one word is not one. With no StockFactory (Elysium,
    ///      where stock tokens are relayed feeds, never coins on a pool) nothing is one and nothing is probed.
    function _isStockToken(address coin) internal view returns (bool) {
        if (STOCK_FACTORY == address(0)) return false;
        (bool okUid, bool longUid, bytes memory uid) = _probe(coin, abi.encodeWithSelector(IStock.uid.selector));
        if (!okUid || longUid || uid.length != 32) return false;
        (bool ok, bool long_, bytes memory r) = _probe(
            STOCK_FACTORY, abi.encodeWithSelector(IStockFactory.tokenAddress.selector, abi.decode(uid, (bytes32)))
        );
        if (!ok || long_ || r.length != 32) return true;
        uint256 w = abi.decode(r, (uint256));
        // casting to 'uint160' is safe because a word with high bits set already returned true
        // forge-lint: disable-next-line(unsafe-typecast)
        return w >> 160 != 0 || address(uint160(w)) == coin;
    }

    /// @dev V2F-04: a coin that names an underlying asset through asset(), underlying() or UNDERLYING_ASSET_ADDRESS()
    ///      may not list when that asset is WHYPE, blocked (feed-backed, protocol-bought or a Sagitta side token), a
    ///      stock token or a coin already listed (Registry.coinPool, which includes every predecessor), because the
    ///      wrapper's pool would carry its price into a market through a second pricing route. Fix round 3: the walk
    ///      stops at one hop and refuses past it, so a wrapper whose underlying itself names an underlying never lists
    ///      (a vault of a refused vault got past the one-level check), nor does a coin whose probes name two different
    ///      underlyings. The one underlying is returned and kept in the market's record, so a later blockCoin of it
    ///      closes and retires the wrapper's markets too (Registry._routeClosed). A probe that fails or answers
    ///      anything but one clean nonzero address other than the probed token is ignored: the check catches honest
    ///      wrappers, and the keeper alerts on the rest (§6.4 residual). At most six address probes and one stock
    ///      check, each PROBE_GAS.
    ///      Fix round 4: an underlying with no code is refused (re-review governance Low): it would pass every check
    ///      before anything exists there, and whatever is deployed at it later (a side token at a predicted salt, a
    ///      vault of a listed coin, a stock token) would never be checked; honest wrappers name a deployed asset. A
    ///      later epoch's side token (_isSideToken) is refused as an underlying too.
    function _checkWrapper(address coin) internal view returns (address u) {
        bool mixed;
        (u, mixed) = _wrapped(coin);
        if (u == address(0)) return u;
        IRegistry registry_ = IRegistry(REGISTRY);
        if (
            mixed || u.code.length == 0 || u == WETH || registry_.coinBlocked(u) || _isSideToken(u)
                || registry_.listed(u) || _isStockToken(u)
        ) {
            revert WrappedCoin(coin, u);
        }
        (address inner,) = _wrapped(u);
        if (inner != address(0)) revert WrappedCoin(coin, u);
    }

    /// @dev Fix round 4 (epochs, core.md §5.12): a token whose market() is a market registered in this Registry or any
    ///      predecessor. Every epoch's side token answers market() with its own market, so no epoch's token lists as a
    ///      coin or as a wrapper's underlying, and the Market never writes to the Registry when it rolls. A token that
    ///      merely claims a registered market is refused too, which costs nothing. One PROBE_GAS probe, then one
    ///      isMarket read per Registry in the predecessor chain.
    function _isSideToken(address token) internal view returns (bool) {
        (bool ok, address m) = _probeAddress(token, ISideToken.market.selector);
        if (!ok || m == address(0)) return false;
        for (address r = REGISTRY; r != address(0); r = IRegistryChain(r).predecessor()) {
            if (IRegistry(r).isMarket(m)) return true;
        }
        return false;
    }

    /// @dev The underlying `token` names through the three wrapper getters: the first clean nonzero address other than
    ///      the token, or 0; `mixed` when two of them name different ones.
    function _wrapped(address token) internal view returns (address u, bool mixed) {
        bytes4[3] memory sel = [
            IWrappedToken.asset.selector,
            IWrappedToken.underlying.selector,
            IWrappedToken.UNDERLYING_ASSET_ADDRESS.selector
        ];
        for (uint256 i; i < 3; ++i) {
            (bool ok, address a) = _probeAddress(token, sel[i]);
            if (!ok || a == address(0) || a == token) continue;
            if (u == address(0)) u = a;
            else if (a != u) mixed = true;
        }
    }

    /// @dev One word that is a clean address, else ok = false.
    function _probeAddress(address target, bytes4 selector) internal view returns (bool ok, address a) {
        (bool s, bool long_, bytes memory r) = _probe(target, abi.encodeWithSelector(selector));
        if (!s || long_ || r.length != 32) return (false, address(0));
        uint256 w = abi.decode(r, (uint256));
        if (w >> 160 != 0) return (false, address(0));
        // casting to 'uint160' is safe because the high 96 bits are zero
        // forge-lint: disable-next-line(unsafe-typecast)
        return (true, address(uint160(w)));
    }

    /// @dev EIP-150: a probe gets its full PROBE_GAS only while gasleft() >= PROBE_GAS · 64/63 + CALL_RESERVE.
    function _probe(address target, bytes memory data) internal view returns (bool, bool, bytes memory) {
        _gasCheck(PROBE_GAS);
        return LibCall.tryStaticCall(target, PROBE_GAS, 32, data);
    }

    /// @dev The coin's symbol() bytes, read with its full SYMBOL_GAS so that no caller can starve the read into the
    ///      fallback stem: the names are permanent (D-30).
    function _readSymbol(address coin) internal view returns (bytes memory) {
        _gasCheck(SYMBOL_GAS);
        return bytes(MetadataReaderLib.readSymbol(coin, SYMBOL_LIMIT, SYMBOL_GAS));
    }

    function _gasCheck(uint256 cap) internal view {
        uint256 need = cap * 64 / 63 + CALL_RESERVE;
        if (gasleft() < need) revert InsufficientGas(need, gasleft());
    }
}
