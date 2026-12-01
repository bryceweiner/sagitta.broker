// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IFactoryBase} from "./IMarketFactory.sol";
import {IV4StateRoots, PoolKey} from "./IV4.sol";

/// @title IV4MarketFactory
/// @notice Version 2 (C3; core.md §6.1a; on Elysium, Montra's coins): permissionless listing of a coin on its Uniswap v4
///         pool, priced by proven readings through the pool's V4PoolOracle, in native HYPE only. The canonical pool is,
///         in order: the coin's pin in the Registry (one of this factory's pool oracles, for a pool of native HYPE and
///         the coin with no hook, or the coin's own Montra pool, held only to its early-buy window, not to the launch's
///         other checks); the pool oracle an
///         earlier listing of the coin bound; else the coin's Montra launch, (native HYPE, the coin, the dynamic-fee
///         flag, tick spacing 200, Montra's hook), which lists only when the hook knows exactly that pool, prices it in
///         native HYPE, has it at stage 2 (Graduated) or above, and its early-buy window is over. Any other v4 pool
///         lists only by a pin. Every read of the hook that fails or answers out of shape refuses the listing
///         (MontraProbeFailed).
interface IV4MarketFactory is IFactoryBase {
    /// @notice The coin's Montra pool is below stage 2 (Graduated): 0 Below, 1 Crossed (Montra's LaunchHook.Stage).
    error NotGraduated(address coin, uint256 stage);
    /// @notice Montra's hook does not know the coin's launch pool (native HYPE, the coin, the dynamic-fee flag, tick
    ///         spacing 200, the hook), or its poolConfig does not have it with native HYPE as currency0: the coin is not
    ///         a Montra launch against native HYPE.
    error HookNotRegistered(bytes32 poolId);
    /// @notice The route's pin is not one of this factory's pool oracles, or its key is not native HYPE and the coin
    ///         with no hook, or exactly the coin's Montra pool.
    error BadPin(address pin);
    /// @notice The coin's Montra pool is inside its early-buy window (a buy pays the anti-snipe surcharge) until `until`
    ///         (unix seconds); its listing waits until then, pinned or not.
    error EarlyBuyWindow(uint256 until);
    /// @notice Montra's hook replied with anything but exactly its static reply (poolKey 160 bytes, quoteOf 32,
    ///         poolConfig 736) holding clean words, or the read failed: listings fail closed.
    error MontraProbeFailed(address target);

    /// @notice Lists `coin` on its canonical v4 pool. Deploys the pool's oracle if needed and, when `slot0Proof` is
    ///         not empty, posts `rootProof` and the slot0 proof first in the same transaction (the poster is the
    ///         lister); seed() then needs a reading at most V4Reading.SEED_AGE (120 s) old, else NoReading. The
    ///         market's proof fee is Registry.proofFee() now.
    function createV4Market(
        address coin,
        bytes32 upSalt,
        bytes32 downSalt,
        IV4StateRoots.RootProof calldata rootProof,
        bytes[] calldata slot0Proof
    ) external payable returns (address market, address upToken, address downToken);

    /// @notice The pool key a listing of `coin` must use, and whether its pin or an earlier binding designated it.
    ///         Reverts with the refusal's reason.
    function canonicalV4(address coin) external view returns (PoolKey memory key, bool designated);

    function roots() external view returns (address);
}
