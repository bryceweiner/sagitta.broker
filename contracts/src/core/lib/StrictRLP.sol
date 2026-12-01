// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title StrictRLP
/// @notice A strict RLP item reader (core.md §4.6): every length is canonical (a single byte below 0x80 is never
///         wrapped, the long forms are used only above 55 bytes and have no leading zero byte) and every item lies
///         inside its parent. It never reverts: each malformed input reads as ok = false, so a caller fails cleanly
///         with its own error (BadHeader, BadAccount, BadSlot) and nothing is ever truncated.
/// @dev OZ 5.7's RLP accepts non-canonical integers and can panic on a short buffer,
///      so the header, account and slot decoders use this reader instead. MerkleTrie (inclusion only, the same rules
///      on calldata) walks the trie, and only the values it returns are decoded here.
library StrictRLP {
    /// @notice One item of `b` at `pos`, which must end at or before `end` (end <= b.length).
    /// @return ok Whether the item is canonical and in bounds.
    /// @return isList Whether it is a list.
    /// @return start Where its payload starts (for a single byte below 0x80, the byte itself).
    /// @return len Its payload's length.
    function item(bytes memory b, uint256 pos, uint256 end)
        internal
        pure
        returns (bool ok, bool isList, uint256 start, uint256 len)
    {
        if (end > b.length || pos >= end) return (false, false, 0, 0);
        uint256 p = _byte(b, pos);
        if (p < 0x80) return (true, false, pos, 1);
        if (p <= 0xb7) {
            (start, len) = (pos + 1, p - 0x80);
            if (start + len > end) return (false, false, 0, 0);
            // a single byte below 0x80 is its own encoding
            if (len == 1 && _byte(b, start) < 0x80) return (false, false, 0, 0);
            return (true, false, start, len);
        }
        if (p <= 0xbf) {
            (ok, start, len) = _long(b, pos, end, p - 0xb7);
            return (ok, false, start, len);
        }
        if (p <= 0xf7) {
            (start, len) = (pos + 1, p - 0xc0);
            if (start + len > end) return (false, false, 0, 0);
            return (true, true, start, len);
        }
        (ok, start, len) = _long(b, pos, end, p - 0xf7);
        return (ok, true, start, len);
    }

    /// @notice The whole of `b` as one list: ok when it is exactly one canonical list item.
    function list(bytes memory b) internal pure returns (bool ok, uint256 start, uint256 end) {
        (bool okItem, bool isList, uint256 s, uint256 n) = item(b, 0, b.length);
        if (!okItem || !isList || s + n != b.length) return (false, 0, 0);
        return (true, s, s + n);
    }

    /// @notice A canonical unsigned integer string of at most `maxBytes` bytes: no leading zero byte (zero is the
    ///         empty string, 0x80).
    function uintAt(bytes memory b, uint256 pos, uint256 end, uint256 maxBytes)
        internal
        pure
        returns (bool ok, uint256 value, uint256 next)
    {
        (bool okItem, bool isList, uint256 s, uint256 n) = item(b, pos, end);
        if (!okItem || isList || n > maxBytes || n > 32 || (n > 0 && _byte(b, s) == 0)) return (false, 0, 0);
        return (true, _word(b, s, n), s + n);
    }

    /// @notice A string of exactly 32 bytes.
    function bytes32At(bytes memory b, uint256 pos, uint256 end)
        internal
        pure
        returns (bool ok, bytes32 value, uint256 next)
    {
        (bool okItem, bool isList, uint256 s, uint256 n) = item(b, pos, end);
        if (!okItem || isList || n != 32) return (false, 0, 0);
        return (true, bytes32(_word(b, s, 32)), s + 32);
    }

    /// @notice Any canonical item: where the next one starts.
    function skip(bytes memory b, uint256 pos, uint256 end) internal pure returns (bool ok, uint256 next) {
        (bool okItem,, uint256 s, uint256 n) = item(b, pos, end);
        return okItem ? (true, s + n) : (false, 0);
    }

    /// @dev A long form: `ll` (1..8) length bytes, no leading zero, a length above 55, in bounds.
    function _long(bytes memory b, uint256 pos, uint256 end, uint256 ll)
        private
        pure
        returns (bool ok, uint256 start, uint256 len)
    {
        if (pos + 1 + ll > end || _byte(b, pos + 1) == 0) return (false, 0, 0);
        len = _word(b, pos + 1, ll);
        start = pos + 1 + ll;
        // ll <= 8, so len < 2^64 and start + len cannot overflow
        if (len <= 55 || start + len > end) return (false, 0, 0);
        return (true, start, len);
    }

    function _byte(bytes memory b, uint256 i) private pure returns (uint256 v) {
        assembly ("memory-safe") {
            v := byte(0, mload(add(add(b, 0x20), i)))
        }
    }

    /// @dev The `n` (<= 32) bytes at `i` as a big-endian integer; the caller keeps them inside `b`.
    function _word(bytes memory b, uint256 i, uint256 n) private pure returns (uint256 v) {
        if (n == 0) return 0;
        assembly ("memory-safe") {
            v := shr(sub(256, shl(3, n)), mload(add(add(b, 0x20), i)))
        }
    }
}
