// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";
import {IMarket} from "../../interfaces/IMarket.sol";
import {IV4PoolOracle} from "../../interfaces/IV4.sol";

/// @title V4Reading
/// @notice A V4 market's readings from its V4PoolOracle (core.md §4.6). A ticket committed at second c matures at the
///         proven slot0 tick of second target(c) = c + 1, the state after the last L2 block of that second; no other
///         reading can mature it. An idle market applies only the oracle's newest reading, and only when it is at
///         most IDLE_AGE seconds old (a reading of now - 1 or now - 2); the seed accepts one up to SEED_AGE old.
///         tickWad is the integer tick times 1e18, as a V3 reading's.
/// @dev New code. Each read is an ORACLE_GAS-capped try-staticcall of the market's own oracle clone after an EIP-150
///      check, with an exact 128-byte reply. The oracle is our call-free code whose views never revert, so a read
///      succeeds exactly or reverts the whole call (OracleCallFailed, or InsufficientGas when the caller starved it):
///      no caller can turn a failed read into "no reading", a refund, a loss or a freeze (I20).
library V4Reading {
    /// @notice Readings are per second.
    uint256 internal constant GRID = 1;
    /// @notice An idle market applies a reading at most this old: now - 1 or now - 2.
    uint256 internal constant IDLE_AGE = 2;
    /// @notice seed() accepts a reading at most this old.
    uint256 internal constant SEED_AGE = 120;
    /// @notice A second's reading can be posted until it is this old (V4PoolOracle.PROOF_WINDOW). A lost retire
    ///         barrier re-latches this much later (B2).
    uint256 internal constant PROOF_WINDOW = 120;
    /// @notice Gas for each oracle read (readingAt is about 7k cold).
    uint256 internal constant ORACLE_GAS = 40_000;
    /// @notice Gas the caller keeps past each read (the Market's CALL_RESERVE).
    uint256 internal constant CALL_RESERVE = 40_000;

    /// @notice The second whose reading matures a ticket committed at `c`.
    function target(uint256 c) internal pure returns (uint32) {
        return SafeCastLib.toUint32((c / GRID + 1) * GRID);
    }

    /// @notice The oracle's newest reading, ok when it exists and is at most `maxAge` seconds old.
    function newest(address src, uint256 maxAge) internal view returns (bool ok, uint32 tau, int256 tickWad) {
        (uint256 set, uint256 t, uint256 tick, uint256 sqrtP) =
            _words(_read(src, abi.encodeCall(IV4PoolOracle.newest, ())));
        // (bool set, uint32 tau, int24 tick, uint160 sqrtPriceX96), each word clean
        if (set > 1 || t > type(uint32).max || !_cleanInt24(tick) || sqrtP > type(uint160).max) {
            revert IMarket.OracleCallFailed();
        }
        if (set == 0) return (false, 0, 0);
        // casting to 'uint32' is safe because t was checked to fit
        // forge-lint: disable-next-line(unsafe-typecast)
        tau = uint32(t);
        ok = t + maxAge >= block.timestamp;
        tickWad = _asInt(tick) * 1e18;
    }

    /// @notice A barrier's maturing reading: the status of second target(t), its tickWad and its poster when Ready.
    function maturing(address src, uint256 t)
        internal
        view
        returns (IV4PoolOracle.Status st, uint32 tau, int256 tickWad, address poster)
    {
        tau = target(t);
        (uint256 s, uint256 tick, uint256 sqrtP, uint256 p) =
            _words(_read(src, abi.encodeCall(IV4PoolOracle.readingAt, (tau))));
        // (uint8 status, int24 tick, uint160 sqrtPriceX96, address poster), each word clean
        if (
            s > uint8(type(IV4PoolOracle.Status).max) || !_cleanInt24(tick) || sqrtP > type(uint160).max
                || p > type(uint160).max
        ) revert IMarket.OracleCallFailed();
        st = IV4PoolOracle.Status(s);
        // casting to 'address' is safe because p was checked to fit 160 bits
        // forge-lint: disable-next-line(unsafe-typecast)
        poster = address(uint160(p));
        tickWad = _asInt(tick) * 1e18;
    }

    /// @dev One capped read with an exact 128-byte reply, after the EIP-150 check.
    function _read(address src, bytes memory data) private view returns (bytes memory r) {
        uint256 need = ORACLE_GAS * 64 / 63 + CALL_RESERVE;
        if (gasleft() < need) revert IMarket.InsufficientGas(need, gasleft());
        bool ok;
        bool exceeded;
        (ok, exceeded, r) = LibCall.tryStaticCall(src, ORACLE_GAS, 128, data);
        if (!ok || exceeded || r.length != 128) revert IMarket.OracleCallFailed();
    }

    /// @dev The reply's four words.
    function _words(bytes memory r) private pure returns (uint256 a, uint256 b, uint256 c, uint256 d) {
        assembly ("memory-safe") {
            a := mload(add(r, 0x20))
            b := mload(add(r, 0x40))
            c := mload(add(r, 0x60))
            d := mload(add(r, 0x80))
        }
    }

    /// @dev A clean int24 word as a signed integer.
    function _asInt(uint256 w) private pure returns (int256) {
        // casting to 'int256' reinterprets the word as two's complement on purpose (checked by _cleanInt24)
        // forge-lint: disable-next-line(unsafe-typecast)
        return int256(w);
    }

    /// @dev A sign-extended int24 word.
    function _cleanInt24(uint256 w) private pure returns (bool) {
        // casting to 'int256' reinterprets the word as two's complement on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 v = int256(w);
        return v >= type(int24).min && v <= type(int24).max;
    }
}
