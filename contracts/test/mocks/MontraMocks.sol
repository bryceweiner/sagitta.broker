// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {Montra} from "../../src/core/lib/Montra.sol";
import {PoolKey} from "../../src/interfaces/IV4.sol";

/// @notice Montra's launch hook as the burn and V4MarketFactory read it (docs/elysium-feasibility.md,
///         scripts/elysium/probe.ts): currentBuyFeeRate(poolId) in pips (1e6 = 100%); poolConfig(poolId), the 23-word
///         static struct (736 bytes) the live hook returns, of which word 3 is `exists`, word 4 `quoteIsCurrency0`, word
///         8 `earlyBuyFeeUntil`, word 11 `stage` and word 0 `totalFeePips`; poolKey(poolId) and quoteOf(poolId), as the
///         deploy, the scripts and Montra.sol read them. With scripted faults. Deployed, or etched at Montra's hook
///         address (no constructor; storage starts empty).
contract MontraHookMock {
    struct Pool {
        bool exists;
        bool quoteIsCurrency0;
        uint256 ratePips;
        uint256 earlyBuyFeeUntil;
        PoolKey key;
        uint256 stage;
        address quote;
    }

    /// 0 none; 1 every read reverts; 2 a 704-byte config; 3 a dirty earlyBuyFeeUntil word; 4 a 64-byte rate; 5 the
    /// config burns all the gas it is given; 6 a dirty stage word; 7 a dirty quoteOf word; 8 a 128-byte poolKey; 9 a
    /// dirty `exists` word; 10 a dirty `quoteIsCurrency0` word
    uint256 public fault;
    mapping(bytes32 id => Pool) internal _pools;

    function setFault(uint256 f) external {
        fault = f;
    }

    /// A pool the hook knows: its key (stored under keccak256(abi.encode(key))), its buy fee in pips and the end of its
    /// early-buy surcharge (0: none), quoted in native HYPE, at stage 0 (Below).
    function setPool(PoolKey calldata key, uint256 ratePips, uint256 earlyBuyFeeUntil) external returns (bytes32 id) {
        id = keccak256(abi.encode(key));
        _pools[id] = Pool(true, true, ratePips, earlyBuyFeeUntil, key, 0, address(0));
    }

    function setRate(bytes32 id, uint256 ratePips) external {
        _pools[id].ratePips = ratePips;
    }

    function setEarlyBuyFeeUntil(bytes32 id, uint256 until) external {
        _pools[id].earlyBuyFeeUntil = until;
    }

    function setQuoteIsCurrency0(bytes32 id, bool v) external {
        _pools[id].quoteIsCurrency0 = v;
    }

    function setExists(bytes32 id, bool v) external {
        _pools[id].exists = v;
    }

    /// LaunchHook.Stage: 0 Below, 1 Crossed, 2 Graduated, 3 LpCrossed, 4 LpActive.
    function setStage(bytes32 id, uint256 stage) external {
        _pools[id].stage = stage;
    }

    /// quoteOf's answer for the pool, when not 0 (else as quoteIsCurrency0 says).
    function setQuote(bytes32 id, address quote) external {
        _pools[id].quote = quote;
    }

    function currentBuyFeeRate(bytes32 id) external view returns (uint256) {
        uint256 f = fault;
        if (f == 1) revert("hook");
        uint256 rate = _pools[id].ratePips;
        if (f == 4) {
            assembly {
                mstore(0x00, rate)
                mstore(0x20, 0)
                return(0x00, 0x40)
            }
        }
        return rate;
    }

    function poolConfig(bytes32 id) external view {
        uint256 f = fault;
        if (f == 1) revert("hook");
        if (f == 5) {
            while (true) {}
        }
        Pool storage p = _pools[id];
        uint256[23] memory w;
        w[0] = p.ratePips;
        w[1] = p.ratePips / 6;
        w[3] = p.exists ? 1 : 0;
        w[4] = p.quoteIsCurrency0 ? 1 : 0;
        w[6] = 1; // seeded
        w[7] = 1; // feeLocked
        w[8] = p.earlyBuyFeeUntil;
        w[11] = p.stage;
        if (f == 3) w[8] = 1 << 40;
        if (f == 6) w[11] = 1 << 8;
        if (f == 9) w[3] = 2;
        if (f == 10) w[4] = 2;
        uint256 size = f == 2 ? 704 : 736;
        assembly {
            return(w, size)
        }
    }

    function poolKey(bytes32 id) external view returns (PoolKey memory k) {
        uint256 f = fault;
        if (f == 1) revert("hook");
        k = _pools[id].key;
        if (f == 8) {
            assembly {
                return(k, 128)
            }
        }
    }

    function quoteOf(bytes32 id) external view returns (address) {
        uint256 f = fault;
        if (f == 1) revert("hook");
        if (f == 7) {
            assembly {
                mstore(0x00, not(0))
                return(0x00, 0x20)
            }
        }
        Pool storage p = _pools[id];
        if (p.quote != address(0)) return p.quote;
        return p.quoteIsCurrency0 ? address(0) : p.key.currency1;
    }
}

/// @notice Montra's registry as V4MarketFactory's constructor and the deploy read it: get("poolManager") and hooks().
///         Etched at Montra.REGISTRY (no constructor; storage starts empty).
contract MontraRegistryMock {
    address public poolManager;
    address[] internal _hooks;

    function set(address pm, address[] calldata hs) external {
        poolManager = pm;
        _hooks = hs;
    }

    function get(bytes32 key) external view returns (address) {
        return key == "poolManager" ? poolManager : address(0);
    }

    function hooks() external view returns (address[] memory) {
        return _hooks;
    }
}

/// @notice A Montra hook that answers each read with exactly the bytes it is given, or reverts: the shared vectors' raw
///         replies (test/vectors/v4.json, "montra"), so the SDK's mirror of Montra's rule and Montra.sol read the same
///         bytes.
contract MontraRawHookMock {
    mapping(bytes4 selector => bytes reply) internal _reply;
    mapping(bytes4 selector => bool reverts) internal _reverts;

    function setReply(bytes4 selector, bytes calldata reply, bool reverts) external {
        _reply[selector] = reply;
        _reverts[selector] = reverts;
    }

    fallback() external {
        if (_reverts[msg.sig]) revert("hook");
        bytes memory r = _reply[msg.sig];
        assembly ("memory-safe") {
            return(add(r, 0x20), mload(r))
        }
    }
}

/// @notice Etches the mocks at Montra's addresses, as the live chain has them.
library MontraMocks {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// Montra's hook at Montra.HOOK.
    function installHook() internal returns (MontraHookMock h) {
        VM.etch(Montra.HOOK, type(MontraHookMock).runtimeCode);
        h = MontraHookMock(Montra.HOOK);
    }

    /// A hook at Montra.HOOK that answers raw replies (MontraRawHookMock).
    function installRawHook() internal returns (MontraRawHookMock h) {
        VM.etch(Montra.HOOK, type(MontraRawHookMock).runtimeCode);
        h = MontraRawHookMock(Montra.HOOK);
    }

    /// Montra's registry at Montra.REGISTRY, naming `poolManager` and the hook alone.
    function installRegistry(address poolManager) internal returns (MontraRegistryMock r) {
        VM.etch(Montra.REGISTRY, type(MontraRegistryMock).runtimeCode);
        r = MontraRegistryMock(Montra.REGISTRY);
        address[] memory hs = new address[](1);
        hs[0] = Montra.HOOK;
        r.set(poolManager, hs);
    }

    /// `coin`'s Montra launch on the installed hook at `stage`, its early-buy window ending at `until` (0: none), a 3%
    /// buy fee: its key and pool id.
    function launch(address coin, uint256 stage, uint256 until) internal returns (PoolKey memory k, bytes32 id) {
        k = Montra.launchKey(coin);
        id = MontraHookMock(Montra.HOOK).setPool(k, 30_000, until);
        MontraHookMock(Montra.HOOK).setStage(id, stage);
    }
}
