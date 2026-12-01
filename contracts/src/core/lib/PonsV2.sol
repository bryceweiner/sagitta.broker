// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {IFactoryBase} from "../../interfaces/IMarketFactory.sol";

/// @title PonsV2
/// @notice The two live Pons V2 stacks on Robinhood Chain and the probes a listing makes of them (core.md §6.1a): the
///         meme hook's factory(), one word that must name the stack's own factory (C3a C3, the v4 path only); the
///         launch factory's getLaunchedToken(coin), a 15-word static struct (480 bytes); and the hook's
///         launches(poolId), a 13-word static tuple (416 bytes). Each probe is a capped try-staticcall after an EIP-150
///         check with an exact reply length and clean words, else PonsProbeFailed: listings fail closed. The soft
///         reads (tryLaunch, tryStackLaunch) name the faulty target instead of reverting, so the v4 factory can still
///         list a timelock pin (VF2-1); a starved probe (InsufficientGas) reverts in both.
/// @dev New code. Addresses from packages/config rh.ts PONS.v2.stacks, read on chain 2026-11-07: stack B's factory
///      and hook match stack A's opcode for opcode (only PUSH32 immediates differ). Off chain 4663 (unit tests,
///      testnet) a stack factory with no code is skipped, since no Pons stack exists there; on chain 4663 every probe
///      is made and must succeed.
library PonsV2 {
    uint256 internal constant MAINNET_CHAIN_ID = 4663;
    address internal constant FACTORY_A = 0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e;
    address internal constant HOOK_A = 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044;
    int24 internal constant TICK_SPACING_A = 200;
    address internal constant FACTORY_B = 0x19aC53a00B01fdF004556A82b656560AEd1ff601;
    address internal constant HOOK_B = 0x709faf13839FFBba7d4583Ad612A54f8DDB56044;
    int24 internal constant TICK_SPACING_B = 60;

    /// @notice getLaunchedToken's, launches' and factory()'s reply sizes.
    uint256 internal constant LAUNCH_BYTES = 480;
    uint256 internal constant HOOK_BYTES = 416;
    uint256 internal constant FACTORY_BYTES = 32;
    /// @notice GraduationPhase.PoolCreated: the coin's v4 pool exists and only it prices the coin.
    uint256 internal constant PHASE_POOL_CREATED = 2;
    /// @notice Gas for each probe: getLaunchedToken reads about 11 cold slots, launches about 6.
    uint256 internal constant PROBE_GAS = 60_000;
    uint256 internal constant CALL_RESERVE = 40_000;

    struct Launch {
        bool exists;
        address pairToken;
        uint24 poolFee;
        int24 tickSpacing;
        uint256 phase;
        uint16 creatorTaxBps;
    }

    struct HookLaunch {
        bool registered;
        address memecoin;
        address quoteToken;
        uint16 creatorTaxBps;
        uint16 hookFeeBps;
    }

    /// @notice Stack i's (0 for A, 1 for B) factory, hook and tick spacing.
    function stack(uint256 i) internal pure returns (address factory, address hook, int24 tickSpacing) {
        return i == 0 ? (FACTORY_A, HOOK_A, TICK_SPACING_A) : (FACTORY_B, HOOK_B, TICK_SPACING_B);
    }

    /// @notice factory.getLaunchedToken(coin): exists, pairToken, poolFee, tickSpacing, phase and creatorTaxBps, else
    ///         PonsProbeFailed(factory). A code-less factory off chain 4663 reads as no launch. Version 1's refusal of
    ///         Pons V2 coins reads this, the factory's own record, with no hook check (a Pons setFactory never halts V3
    ///         listings).
    function launch(address factory, address coin) internal view returns (Launch memory l) {
        address failed;
        (failed, l) = tryLaunch(factory, coin);
        if (failed != address(0)) revert IFactoryBase.PonsProbeFailed(failed);
    }

    /// @notice launch(factory, coin), soft: `failed` is the factory when its reply could not be read (a revert, a
    ///         capped call out of gas, another length, a dirty word), else 0. A starved probe still reverts.
    function tryLaunch(address factory, address coin) internal view returns (address failed, Launch memory l) {
        if (factory.code.length == 0 && block.chainid != MAINNET_CHAIN_ID) return (address(0), l);
        (bool ok, bytes memory r) =
            _tryProbe(factory, abi.encodeWithSignature("getLaunchedToken(address)", coin), LAUNCH_BYTES);
        if (!ok) return (factory, l);
        uint256 pair = _word(r, 4);
        uint256 fee = _word(r, 6);
        uint256 ts = _word(r, 7);
        uint256 tax = _word(r, 8);
        uint256 phase = _word(r, 10);
        uint256 exists = _word(r, 14);
        if (pair >> 160 != 0 || fee >> 24 != 0 || !_int24(ts) || tax >> 16 != 0 || phase > 3 || exists > 1) {
            return (factory, l);
        }
        l.exists = exists == 1;
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        l.pairToken = address(uint160(pair));
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        l.poolFee = uint24(fee);
        // casting to 'int24' is safe because _int24 checked the word is a sign-extended int24
        // forge-lint: disable-next-line(unsafe-typecast)
        l.tickSpacing = int24(int256(ts));
        l.phase = phase;
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        l.creatorTaxBps = uint16(tax);
    }

    /// @notice hook.launches(poolId): registered, memecoin, quoteToken, creatorTaxBps and hookFeeBps.
    function hookLaunch(address hook, bytes32 poolId) internal view returns (HookLaunch memory h) {
        bytes memory r = _probe(hook, abi.encodeWithSignature("launches(bytes32)", poolId), HOOK_BYTES);
        uint256 reg = _word(r, 0);
        uint256 coin = _word(r, 2);
        uint256 quote = _word(r, 3);
        uint256 tax = _word(r, 7);
        uint256 fee = _word(r, 10);
        if (reg > 1 || coin >> 160 != 0 || quote >> 160 != 0 || tax >> 16 != 0 || fee >> 16 != 0) {
            revert IFactoryBase.PonsProbeFailed(hook);
        }
        h.registered = reg == 1;
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        h.memecoin = address(uint160(coin));
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        h.quoteToken = address(uint160(quote));
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        h.creatorTaxBps = uint16(tax);
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        h.hookFeeBps = uint16(fee);
    }

    /// @notice Stack i's launch record of `coin` for the v4 path, soft: once the stack's hook still names the stack's
    ///         factory (C3a C3), the factory's record. The detection is keyed to the two factories: a hook moved to
    ///         another factory (its owner's setFactory) would take launches this probe cannot see, so the read then
    ///         fails (`failed` = the hook) until a new factory version knows the new one; a fault of the factory's
    ///         record names the factory. The keeper alerts on setFactory. A code-less factory off chain 4663 reads as
    ///         no launch. A starved probe reverts InsufficientGas.
    function tryStackLaunch(uint256 i, address coin) internal view returns (address failed, Launch memory l) {
        (address factory, address hook,) = stack(i);
        if (factory.code.length == 0 && block.chainid != MAINNET_CHAIN_ID) return (address(0), l);
        (bool ok, bytes memory r) = _tryProbe(hook, abi.encodeWithSignature("factory()"), FACTORY_BYTES);
        if (!ok || _word(r, 0) != uint256(uint160(factory))) return (hook, l);
        return tryLaunch(factory, coin);
    }

    /// @notice Whether either stack's factory launched `coin` (v1's refusal of Pons V2 coins): each factory's own
    ///         record (launch), failing closed on a fault of that factory, with no hook check (C3a C3 applies to the v4
    ///         path only, so a Pons setFactory never halts V3 listings).
    function launched(address coin) internal view returns (bool) {
        return launch(FACTORY_A, coin).exists || launch(FACTORY_B, coin).exists;
    }

    function _probe(address target, bytes memory data, uint256 size) private view returns (bytes memory r) {
        bool ok;
        (ok, r) = _tryProbe(target, data, size);
        if (!ok) revert IFactoryBase.PonsProbeFailed(target);
    }

    /// @dev A capped try-staticcall after the EIP-150 check (InsufficientGas): ok iff it returned exactly `size` bytes.
    function _tryProbe(address target, bytes memory data, uint256 size) private view returns (bool ok, bytes memory r) {
        uint256 need = PROBE_GAS * 64 / 63 + CALL_RESERVE;
        if (gasleft() < need) revert IFactoryBase.InsufficientGas(need, gasleft());
        bool exceeded;
        // casting is safe because each word was checked to fit its type above
        // forge-lint: disable-next-line(unsafe-typecast)
        (ok, exceeded, r) = LibCall.tryStaticCall(target, PROBE_GAS, uint16(size), data);
        ok = ok && !exceeded && r.length == size;
    }

    function _word(bytes memory r, uint256 i) private pure returns (uint256 w) {
        assembly ("memory-safe") {
            w := mload(add(add(r, 0x20), shl(5, i)))
        }
    }

    function _int24(uint256 w) private pure returns (bool) {
        // casting to 'int256' reinterprets the word as two's complement on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 v = int256(w);
        return v >= type(int24).min && v <= type(int24).max;
    }
}
