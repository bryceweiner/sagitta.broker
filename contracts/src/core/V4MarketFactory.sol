// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../interfaces/IMarket.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {IV4MarketFactory} from "../interfaces/IV4MarketFactory.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../interfaces/IV4.sol";
import {FactoryBase} from "./FactoryBase.sol";
import {ListingLib} from "./lib/ListingLib.sol";
import {Montra} from "./lib/Montra.sol";

/// @title V4MarketFactory
/// @notice Version 2 (C3; core.md §6.1a, V4-7, V4-8; on Elysium, the memecoins plan's Montra markets): permissionless
///         listing of a Montra coin on its Uniswap v4 pool, priced by proven readings through the pool's V4PoolOracle,
///         in native HYPE only. The canonical pool is the coin's pin in the Registry (one of this factory's pool
///         oracles), else the pool oracle an earlier listing of the coin bound, else the coin's Montra launch itself
///         (Montra.launch: the hook knows the pool and prices it in native HYPE, the coin has graduated, stage 2 or
///         above, and the early-buy window is over). A pin skips the launch's checks (the hook's poolKey, quoteOf and
///         poolConfig.exists, and the stage gate): a Montra-hooked pin is held only to the early-buy window, so
///         $SAGITTA's own market lists on launch day, once its window is over: the launch setup pins its pool (owner,
///         2026-11-30). Any other v4 pool lists only by a 72 h pin, and only with no hook or as the coin's
///         own Montra pool (an unknown hook can rewrite deltas or block swaps).
/// @dev The coin checks (blocked, side token, stock token, wrapper) are FactoryBase's, unchanged (I24); with no
///      StockFactory, as on Elysium, no coin is a stock token. The market's source is the oracle, its kind V4 = 2,
///      upOnRise = (coin == currency0), false for every pool here since native HYPE is currency0 (the tick is the log
///      price of HYPE in the coin), its quote native HYPE (0) and its proof fee Registry.proofFee() now (D-14). The
///      listing posts its seed reading in the same transaction when given a proof: seed() needs one at most
///      V4Reading.SEED_AGE (120 s) old. The constructor holds Montra's registry to the PoolManager the roots prove and
///      to the hook (Montra.registryNames). No admin; holds no HYPE between calls.
contract V4MarketFactory is FactoryBase, IV4MarketFactory {
    // slither-disable-next-line naming-convention
    IV4StateRoots internal immutable ROOTS;

    /// @param version_ This factory's version number (2 in the launch deployment).
    /// @param registry_ The Registry.
    /// @param marketImpl_ The Market implementation (the one version 1 clones).
    /// @param roots_ The V4StateRoots whose pool oracles this factory lists: on Elysium the one the burn's price source
    ///        reads, on Montra's PoolManager.
    /// @param weth_ WHYPE on this chain (Registry.addVersion checks it; never a v4 pair here).
    /// @param stockFactory_ Robinhood's StockFactory, or 0 on a chain with no stock tokens on pools (Elysium).
    /// @param seedWei_ The implementation's 2·DUST.
    constructor(
        uint16 version_,
        address registry_,
        address marketImpl_,
        address roots_,
        address weth_,
        address stockFactory_,
        uint256 seedWei_
    ) FactoryBase(version_, registry_, marketImpl_, weth_, stockFactory_, seedWei_) {
        if (roots_ == address(0)) revert BadParams();
        ROOTS = IV4StateRoots(roots_);
        // Montra's registry names the PoolManager these roots prove, and lists the hook
        if (!Montra.registryNames(IV4StateRoots(roots_).poolManager())) revert BadParams();
    }

    /// @inheritdoc IV4MarketFactory
    function createV4Market(
        address coin,
        bytes32 upSalt,
        bytes32 downSalt,
        IV4StateRoots.RootProof calldata rootProof,
        bytes[] calldata slot0Proof
    ) external payable nonReentrant returns (address market, address upToken, address downToken) {
        _checkLiveAndSeed();
        Spec memory sp = _spec(coin, upSalt, downSalt);
        // the seed reading, posted first in this transaction; its poster is the lister
        if (slot0Proof.length > 0) IV4PoolOracle(sp.source).postWithRoot(rootProof, slot0Proof, msg.sender);
        return _create(sp);
    }

    /// @dev The coin checks, the canonical pool, its oracle (deployed if needed) and the listing's spec.
    function _spec(address coin, bytes32 upSalt, bytes32 downSalt) internal returns (Spec memory sp) {
        if (coin == address(0)) revert BadCoin(coin);
        sp.underlying = _checkCoin(coin);
        PoolKey memory key;
        (key, sp.designated) = _canonical(coin);
        sp.kind = IMarket.MarketKind.V4;
        sp.source = ROOTS.deployPoolOracle(key);
        sp.coin = coin;
        sp.listingKey = ListingLib.coinKey(coin);
        sp.upOnRise = coin == key.currency0;
        sp.feedClass = IMarket.FeedClass.Crypto;
        sp.fee = key.fee;
        (sp.upSalt, sp.downSalt) = (upSalt, downSalt);
        // casting to 'uint64' is safe because the Registry bounds the fee at 1e16
        // forge-lint: disable-next-line(unsafe-typecast)
        sp.proofFee = uint64(IRegistry(REGISTRY).proofFee());
    }

    /// @inheritdoc IV4MarketFactory
    function canonicalV4(address coin) external view returns (PoolKey memory key, bool designated) {
        return _canonical(coin);
    }

    /// @inheritdoc IV4MarketFactory
    function roots() external view returns (address) {
        return address(ROOTS);
    }

    /// @dev The coin's pin, else its binding, else its Montra launch (V4MarketFactory._canonical's order, with Montra in
    ///      place of the Pons V2 record). A pin must be one of this factory's pool oracles on (native HYPE, the coin)
    ///      with no hook, or the coin's own Montra pool, whose early-buy window must be over (BadPin, EarlyBuyWindow); it
    ///      skips the rest of the launch's checks (the hook's poolKey, quoteOf and poolConfig.exists, and the stage
    ///      gate), which the timelock (or the launch bootstrap) answers for in pinning it. A binding is the pool oracle
    ///      an earlier listing used (fix round 3: every market on a coin reads one pool), which passed the gates then; a
    ///      binding that is not one of this factory's oracles needs a pin (NotCanonical). Returns the key and whether a
    ///      pin or a binding designated it.
    function _canonical(address coin) internal view returns (PoolKey memory k, bool designated) {
        IRegistry registry_ = IRegistry(REGISTRY);
        address p = registry_.pinnedPool(coin);
        if (p != address(0)) {
            if (!ROOTS.isPoolOracle(p)) revert BadPin(p);
            k = IV4PoolOracle(p).key();
            if (k.currency0 != address(0) || k.currency1 != coin) revert BadPin(p);
            if (k.hooks != address(0)) {
                bytes32 id = keccak256(abi.encode(k));
                if (id != keccak256(abi.encode(Montra.launchKey(coin)))) revert BadPin(p);
                Montra.checkWindow(id);
            }
            return (k, true);
        }
        p = registry_.coinPool(coin);
        if (p != address(0)) {
            if (!ROOTS.isPoolOracle(p)) revert NotCanonical(p);
            return (IV4PoolOracle(p).key(), true);
        }
        return (Montra.launch(coin), false);
    }
}
