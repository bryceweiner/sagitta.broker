// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {BlockHeaderReader, RLPListReader} from "../utils/RLPListReader.sol";

/// @dev External entry points so tests can expect the libraries' reverts.
contract RLPReaderHarness {
    using RLPListReader for bytes;

    function count(bytes memory rlp) external pure returns (uint256) {
        return rlp.readList().length;
    }

    function bytesAt(bytes memory rlp, uint256 i) external pure returns (bytes memory) {
        return rlp.toBytes(rlp.readList()[i]);
    }

    function uintAt(bytes memory rlp, uint256 i) external pure returns (uint256) {
        return rlp.toUint(rlp.readList()[i]);
    }

    function bytes32At(bytes memory rlp, uint256 i) external pure returns (bytes32) {
        return rlp.toBytes32(rlp.readList()[i]);
    }

    function isListAt(bytes memory rlp, uint256 i) external pure returns (bool) {
        return rlp.readList()[i].isList;
    }

    function header(bytes memory rlp) external pure returns (BlockHeaderReader.Header memory) {
        return BlockHeaderReader.decode(rlp);
    }
}

contract RLPListReaderTest is Test {
    RLPReaderHarness internal reader = new RLPReaderHarness();

    // Vectors from the Ethereum RLP specification.

    function test_stringsInAList() public view {
        bytes memory catDog = hex"c88363617483646f67";
        assertEq(reader.count(catDog), 2);
        assertEq(reader.bytesAt(catDog, 0), bytes("cat"));
        assertEq(reader.bytesAt(catDog, 1), bytes("dog"));
    }

    function test_emptyList() public view {
        assertEq(reader.count(hex"c0"), 0);
    }

    function test_nestedLists() public view {
        // [ [], [[]], [ [], [[]] ] ]
        bytes memory nested = hex"c7c0c1c0c3c0c1c0";
        assertEq(reader.count(nested), 3);
        assertTrue(reader.isListAt(nested, 0));
        assertTrue(reader.isListAt(nested, 2));
    }

    function test_integers() public view {
        // [0, 15, 1024, 2**256 - 1]: a 38-byte payload
        bytes memory ints = hex"e6800f820400a0ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
        assertEq(reader.count(ints), 4);
        assertEq(reader.uintAt(ints, 0), 0);
        assertEq(reader.uintAt(ints, 1), 15);
        assertEq(reader.uintAt(ints, 2), 1024);
        assertEq(reader.uintAt(ints, 3), type(uint256).max);
    }

    function test_longString() public view {
        bytes memory lorem = "Lorem ipsum dolor sit amet, consectetur adipisicing elit";
        assertEq(lorem.length, 56);
        bytes memory list = abi.encodePacked(hex"f83a", hex"b838", lorem);
        assertEq(reader.count(list), 1);
        assertEq(reader.bytesAt(list, 0), lorem);
    }

    function test_bytes32() public view {
        bytes32 word = keccak256("word");
        assertEq(reader.bytes32At(abi.encodePacked(hex"e1a0", word), 0), word);
    }

    function test_revert_notAList() public {
        vm.expectRevert(RLPListReader.RLPNotAList.selector);
        reader.count(hex"83646f67");
    }

    function test_revert_trailingBytes() public {
        vm.expectRevert(RLPListReader.RLPTrailingBytes.selector);
        reader.count(hex"c000");
    }

    function test_revert_truncated() public {
        vm.expectRevert(RLPListReader.RLPTruncated.selector);
        reader.count(hex"c88363617483646f");
        vm.expectRevert(RLPListReader.RLPTruncated.selector);
        reader.count(hex"");
        vm.expectRevert(RLPListReader.RLPTruncated.selector);
        reader.count(hex"f9"); // long list whose length bytes are missing
    }

    function test_revert_itemOverrunsList() public {
        // The list holds 3 bytes, but its item claims a 3-byte payload after its prefix: 4 bytes in all.
        vm.expectRevert(RLPListReader.RLPTruncated.selector);
        reader.count(hex"c3836463");
    }

    function test_revert_nonCanonical() public {
        vm.expectRevert(RLPListReader.RLPNonCanonical.selector);
        reader.count(hex"c28100"); // a byte below 0x80 with a prefix
        vm.expectRevert(RLPListReader.RLPNonCanonical.selector);
        reader.count(hex"c3b80161"); // long form for a 1-byte string
        vm.expectRevert(RLPListReader.RLPNonCanonical.selector);
        reader.count(hex"f900c0"); // leading zero in a long length
        vm.expectRevert(RLPListReader.RLPNonCanonical.selector);
        reader.uintAt(hex"c100", 0); // integer zero must be 0x80
        vm.expectRevert(RLPListReader.RLPNonCanonical.selector);
        reader.uintAt(hex"c3820001", 0); // integer with a leading zero byte
    }

    function test_revert_wrongTypes() public {
        vm.expectRevert(abi.encodeWithSelector(RLPListReader.RLPWrongLength.selector, 32, 3));
        reader.bytes32At(hex"c483646f67", 0);
        vm.expectRevert(RLPListReader.RLPNotAString.selector);
        reader.uintAt(hex"c1c0", 0);
        vm.expectRevert(RLPListReader.RLPIntegerTooLong.selector);
        reader.uintAt(abi.encodePacked(hex"e2a1", hex"01", bytes32(0)), 0);
    }

    function test_header_requiresSixteenFields() public {
        bytes memory fifteen = hex"cf808080808080808080808080808080";
        vm.expectRevert(abi.encodeWithSelector(BlockHeaderReader.HeaderTooShort.selector, 15));
        reader.header(fifteen);
    }
}
