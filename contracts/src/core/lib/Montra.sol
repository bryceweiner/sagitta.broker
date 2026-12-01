// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {IFactoryBase} from "../../interfaces/IMarketFactory.sol";
import {IV4MarketFactory} from "../../interfaces/IV4MarketFactory.sol";
import {PoolKey} from "../../interfaces/IV4.sol";

/// @dev Montra's registry, as the constructor check reads it.
interface IMontraRegistry {
    function get(bytes32 key) external view returns (address);
    function hooks() external view returns (address[] memory);
}

/// @title Montra
/// @notice Montra, the launchpad on Elysium (chain 99901), and the reads V4MarketFactory makes of it to find a coin's
///         canonical v4 pool (docs/params-elysium.md, "Montra's gates"). A Montra launch's pool key is (native HYPE,
///         the coin, the dynamic-fee flag, tick spacing 200, Montra's launch hook). The hook knows the pool when its
///         poolKey(poolId) is that key; its quoteOf(poolId) is 0 for native HYPE; and its poolConfig(poolId), a static
///         struct of 23 words (736 bytes), says whether the pool exists with the quote as currency0 (words 3 and 4),
///         when the early-buy surcharge ends (word 8, unix seconds) and the pool's stage (word 11, LaunchHook.Stage: 0
///         Below, 1 Crossed, 2 Graduated, 3 LpCrossed, 4 LpActive). A coin is graduated from stage 2 on, for good
///         (docs/decisions.md, "Montra's stage and fees"). Montra's registry lists the hook among its hooks() and names
///         the PoolManager every Montra pool lives on (get("poolManager")).
/// @dev The rules of scripts/lib/token-launch.ts montraPoolCheck (the house token's pool at launch) and of V4Burner's
///      poolConfig read, for any coin, with the stage gate added. Every hook read is a capped try-staticcall after an
///      EIP-150 check (InsufficientGas), with an exact reply size and clean words, else MontraProbeFailed: a listing
///      fails closed. Off chain 99901 (unit tests, the testnet) a hook or registry with no code is no Montra: no launch,
///      nothing to check, and a pin still lists; on chain 99901 every read is made and must succeed. Addresses from
///      packages/config elysium.ts MONTRA (packages/config/src/montra-sol.test.ts checks every tagged constant).
library Montra {
    uint256 internal constant MAINNET_CHAIN_ID = 99_901; // elysium: ELYSIUM.id
    address internal constant REGISTRY = 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7; // elysium: MONTRA.registry
    address internal constant HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC; // elysium: MONTRA.hook
    /// @notice A launch's fee and tick spacing (elysium.ts MONTRA_LAUNCH): the dynamic-fee flag, since the hook sets
    ///         each swap's fee, and 200.
    uint24 internal constant FEE = 0x800000;
    int24 internal constant TICK_SPACING = 200;
    /// @notice LaunchHook.Stage.Graduated: a pool at this stage or above has graduated (nothing undoes it).
    uint256 internal constant GRADUATED = 2;
    /// @notice poolKey's and poolConfig's reply sizes: five words, and the 23-word struct.
    uint16 internal constant KEY_BYTES = 160;
    uint16 internal constant CONFIG_BYTES = 736;
    /// @notice Gas for each hook read (poolConfig reads about eight cold slots, as V4Burner measured), and what the
    ///         caller still needs after it.
    uint256 internal constant PROBE_GAS = 100_000;
    uint256 internal constant CALL_RESERVE = 40_000;

    /// @notice The pool key of `coin`'s Montra launch.
    function launchKey(address coin) internal pure returns (PoolKey memory) {
        return PoolKey({currency0: address(0), currency1: coin, fee: FEE, tickSpacing: TICK_SPACING, hooks: HOOK});
    }

    /// @notice Whether Montra's registry names `poolManager` as get("poolManager") and lists the hook among its hooks()
    ///         (V4MarketFactory's constructor). Off chain 99901 a registry with no code is no Montra, so there is nothing
    ///         to hold; on chain 99901 a read that fails reverts.
    function registryNames(address poolManager) internal view returns (bool) {
        if (REGISTRY.code.length == 0 && block.chainid != MAINNET_CHAIN_ID) return true;
        if (IMontraRegistry(REGISTRY).get("poolManager") != poolManager) return false;
        address[] memory h = IMontraRegistry(REGISTRY).hooks();
        for (uint256 i; i < h.length; ++i) {
            if (h[i] == HOOK) return true;
        }
        return false;
    }

    /// @notice `coin`'s Montra launch as its canonical pool, once graduated: the launch key, after the hook's
    ///         poolKey(id) is exactly that key (else HookNotRegistered: a coin Montra did not launch against native
    ///         HYPE), its quoteOf(id) is native HYPE (else QuoteNotListable), its poolConfig(id) has the pool with the
    ///         quote as currency0 (else HookNotRegistered), its stage is GRADUATED or above (else NotGraduated) and its
    ///         early-buy window is over (else EarlyBuyWindow). Off chain 99901 a hook with no code is no launch
    ///         (NoPool).
    function launch(address coin) internal view returns (PoolKey memory k) {
        if (HOOK.code.length == 0 && block.chainid != MAINNET_CHAIN_ID) revert IFactoryBase.NoPool();
        k = launchKey(coin);
        bytes32 id = keccak256(abi.encode(k));
        // the hook knows the pool: its key's five words, exactly (an unknown id answers zeros)
        if (keccak256(_probe(abi.encodeWithSignature("poolKey(bytes32)", id), KEY_BYTES)) != id) {
            revert IV4MarketFactory.HookNotRegistered(id);
        }
        uint256 q = _word(_probe(abi.encodeWithSignature("quoteOf(bytes32)", id), 32), 0);
        if (q >> 160 != 0) revert IV4MarketFactory.MontraProbeFailed(HOOK);
        // casting to 'uint160' is safe because the high 96 bits are zero
        // forge-lint: disable-next-line(unsafe-typecast)
        if (q != 0) revert IFactoryBase.QuoteNotListable(address(uint160(q)));
        (bool exists, uint256 stage, uint256 until) = _config(id);
        if (!exists) revert IV4MarketFactory.HookNotRegistered(id);
        if (stage < GRADUATED) revert IV4MarketFactory.NotGraduated(coin, stage);
        if (until > block.timestamp) revert IV4MarketFactory.EarlyBuyWindow(until);
    }

    /// @notice A pin of a pool on Montra's hook skips launch()'s checks (poolKey, quoteOf, poolConfig.exists and the
    ///         stage gate) but not the pool's early-buy window (EarlyBuyWindow): only poolConfig's window end (word 8)
    ///         decides, the reply's shape checked as launch() checks it (736 bytes, clean words), so a pin of a pool
    ///         the hook does not know (all zeros) has no window. Off chain 99901 a hook with no code has no window.
    function checkWindow(bytes32 id) internal view {
        if (HOOK.code.length == 0 && block.chainid != MAINNET_CHAIN_ID) return;
        (,, uint256 until) = _config(id);
        if (until > block.timestamp) revert IV4MarketFactory.EarlyBuyWindow(until);
    }

    /// @dev poolConfig(id): whether it has the pool with the quote as currency0, its stage, and the early-buy window's
    ///      end, each word clean (bools, a uint8 stage, a uint40 time), else MontraProbeFailed.
    function _config(bytes32 id) private view returns (bool exists, uint256 stage, uint256 until) {
        bytes memory r = _probe(abi.encodeWithSignature("poolConfig(bytes32)", id), CONFIG_BYTES);
        uint256 e = _word(r, 3);
        uint256 q0 = _word(r, 4);
        until = _word(r, 8);
        stage = _word(r, 11);
        if (e > 1 || q0 > 1 || until >> 40 != 0 || stage >> 8 != 0) revert IV4MarketFactory.MontraProbeFailed(HOOK);
        exists = e == 1 && q0 == 1;
    }

    /// @dev One hook read: a capped try-staticcall after the EIP-150 check, which must return exactly `size` bytes.
    function _probe(bytes memory data, uint16 size) private view returns (bytes memory r) {
        uint256 need = PROBE_GAS * 64 / 63 + CALL_RESERVE;
        if (gasleft() < need) revert IFactoryBase.InsufficientGas(need, gasleft());
        bool ok;
        bool exceeded;
        (ok, exceeded, r) = LibCall.tryStaticCall(HOOK, PROBE_GAS, size, data);
        if (!ok || exceeded || r.length != size) revert IV4MarketFactory.MontraProbeFailed(HOOK);
    }

    /// @dev Word `i` of a reply.
    function _word(bytes memory r, uint256 i) private pure returns (uint256 w) {
        assembly ("memory-safe") {
            w := mload(add(add(r, 0x20), shl(5, i)))
        }
    }
}
