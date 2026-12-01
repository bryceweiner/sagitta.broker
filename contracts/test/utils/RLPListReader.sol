// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title RLPListReader
/// @notice Test-only RLP reader. It splits one list into its top-level items and decodes byte strings and unsigned
/// integers, checking bounds and canonical length prefixes. That is enough to check recorded block headers. It is not the
/// sampler's parser: P4 ships its own audited RLPHeader.
library RLPListReader {
    /// @dev Where an item's payload sits in the source bytes.
    struct Item {
        uint256 offset;
        uint256 length;
        bool isList;
    }

    error RLPTruncated();
    error RLPNotAList();
    error RLPNotAString();
    error RLPNonCanonical();
    error RLPTrailingBytes();
    error RLPIntegerTooLong();
    error RLPWrongLength(uint256 expected, uint256 actual);

    /// @notice Decodes the prefix of the item at `pos`. Returns the item and the offset just past it.
    function itemAt(bytes memory rlp, uint256 pos) internal pure returns (Item memory item, uint256 end) {
        if (pos >= rlp.length) revert RLPTruncated();
        uint256 b0 = uint8(rlp[pos]);
        if (b0 < 0x80) {
            item = Item({offset: pos, length: 1, isList: false});
        } else if (b0 <= 0xb7) {
            item = Item({offset: pos + 1, length: b0 - 0x80, isList: false});
            // A single byte below 0x80 must be encoded as itself.
            if (item.length == 1 && pos + 1 < rlp.length && uint8(rlp[pos + 1]) < 0x80) revert RLPNonCanonical();
        } else if (b0 <= 0xbf) {
            (uint256 length, uint256 start) = _longLength(rlp, pos, b0 - 0xb7);
            item = Item({offset: start, length: length, isList: false});
        } else if (b0 <= 0xf7) {
            item = Item({offset: pos + 1, length: b0 - 0xc0, isList: true});
        } else {
            (uint256 length, uint256 start) = _longLength(rlp, pos, b0 - 0xf7);
            item = Item({offset: start, length: length, isList: true});
        }
        end = item.offset + item.length;
        if (end > rlp.length) revert RLPTruncated();
    }

    /// @notice Splits `rlp`, which must be exactly one list, into its top-level items.
    function readList(bytes memory rlp) internal pure returns (Item[] memory items) {
        (Item memory list, uint256 end) = itemAt(rlp, 0);
        if (!list.isList) revert RLPNotAList();
        if (end != rlp.length) revert RLPTrailingBytes();
        uint256 count;
        for (uint256 pos = list.offset; pos < end; ++count) {
            (, pos) = itemAt(rlp, pos);
        }
        items = new Item[](count);
        uint256 cursor = list.offset;
        for (uint256 i; i < count; ++i) {
            (items[i], cursor) = itemAt(rlp, cursor);
        }
    }

    function toBytes(bytes memory rlp, Item memory item) internal pure returns (bytes memory out) {
        if (item.isList) revert RLPNotAString();
        out = new bytes(item.length);
        for (uint256 i; i < item.length; ++i) {
            out[i] = rlp[item.offset + i];
        }
    }

    function toBytes32(bytes memory rlp, Item memory item) internal pure returns (bytes32 out) {
        if (item.isList) revert RLPNotAString();
        if (item.length != 32) revert RLPWrongLength(32, item.length);
        for (uint256 i; i < 32; ++i) {
            out |= bytes32(rlp[item.offset + i]) >> (8 * i);
        }
    }

    /// @notice A big-endian unsigned integer of at most 32 bytes. Zero is the empty string; leading zeros are rejected.
    function toUint(bytes memory rlp, Item memory item) internal pure returns (uint256 out) {
        if (item.isList) revert RLPNotAString();
        if (item.length > 32) revert RLPIntegerTooLong();
        if (item.length > 0 && rlp[item.offset] == 0) revert RLPNonCanonical();
        for (uint256 i; i < item.length; ++i) {
            out = (out << 8) | uint8(rlp[item.offset + i]);
        }
    }

    /// @dev Long-form length: `lengthOfLength` big-endian bytes after the prefix, without leading zeros, at least 56.
    function _longLength(bytes memory rlp, uint256 pos, uint256 lengthOfLength)
        private
        pure
        returns (uint256 length, uint256 start)
    {
        start = pos + 1 + lengthOfLength;
        if (start > rlp.length) revert RLPTruncated();
        if (rlp[pos + 1] == 0) revert RLPNonCanonical();
        for (uint256 i = pos + 1; i < start; ++i) {
            length = (length << 8) | uint8(rlp[i]);
        }
        if (length < 56) revert RLPNonCanonical();
    }
}

/// @title BlockHeaderReader
/// @notice Reads the fields the tests check from a block header's RLP. It accepts the 16 London fields and any
/// fields a later fork appends.
library BlockHeaderReader {
    using RLPListReader for bytes;

    uint256 internal constant LONDON_FIELDS = 16;
    uint256 internal constant PARENT_HASH = 0;
    uint256 internal constant STATE_ROOT = 3;
    uint256 internal constant NUMBER = 8;
    uint256 internal constant TIMESTAMP = 11;

    error HeaderTooShort(uint256 fields);

    struct Header {
        uint256 fieldCount;
        bytes32 parentHash;
        bytes32 stateRoot;
        uint256 number;
        uint256 timestamp;
    }

    function decode(bytes memory rlp) internal pure returns (Header memory header) {
        RLPListReader.Item[] memory items = rlp.readList();
        if (items.length < LONDON_FIELDS) revert HeaderTooShort(items.length);
        header.fieldCount = items.length;
        header.parentHash = rlp.toBytes32(items[PARENT_HASH]);
        header.stateRoot = rlp.toBytes32(items[STATE_ROOT]);
        header.number = rlp.toUint(items[NUMBER]);
        header.timestamp = rlp.toUint(items[TIMESTAMP]);
    }
}
