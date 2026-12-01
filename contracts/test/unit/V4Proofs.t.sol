// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {RLP} from "@openzeppelin-contracts/utils/RLP.sol";
import {IV4StateRoots} from "../../src/interfaces/IV4.sol";
import {HeaderRLP} from "../../src/core/lib/HeaderRLP.sol";
import {L2BlockHash} from "../../src/core/lib/L2BlockHash.sol";
import {StateProof} from "../../src/core/lib/StateProof.sol";
import {StrictRLP} from "../../src/core/lib/StrictRLP.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// @notice External entry points to the proof libraries, so reverts can be expected.
contract ProofHarness {
    function read(bytes memory h) external pure returns (HeaderRLP.Header memory) {
        return HeaderRLP.read(h);
    }

    function item(bytes memory b, uint256 pos, uint256 end) external pure returns (bool, bool, uint256, uint256) {
        return StrictRLP.item(b, pos, end);
    }

    function hashOf(uint256 n) external view returns (bytes32) {
        return L2BlockHash.hashOf(n);
    }

    function storageRoot(bytes32 stateRoot, address account, bytes[] calldata proof)
        external
        pure
        returns (bool, bytes32)
    {
        return StateProof.storageRoot(stateRoot, account, proof);
    }

    function storageWord(bytes32 root, bytes32 slot, bytes[] calldata proof) external pure returns (bool, uint256) {
        return StateProof.storageWord(root, slot, proof);
    }
}

/// W1 (C3; core.md §4.6, I40): the header reader, the strict RLP reader, the L2 block hash sources and the OZ TrieProof
/// wrapper, on the recorded mainnet fixtures (headers with their child, every pool's slot0 proof, an absent slot) and
/// on synthetic tries and headers: widths, non-canonical encodings, forged and substituted proofs.
contract V4ProofsTest is Test {
    string internal constant FIX = "test/fixtures/proofs/108527579.json";
    string internal constant FIX2 = "test/fixtures/proofs/108527667.json";
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    ProofHarness internal h;
    string internal json;

    function setUp() public {
        h = new ProofHarness();
        // read-only, and fs_permissions limit it to test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile(FIX);
    }

    // ───────────────────────────── headers ─────────────────────────────

    /// Both recorded headers (block b and its child) read to the fields the node reported.
    function test_fixtureHeadersRead() public view {
        bytes memory hb = vm.parseJsonBytes(json, ".block.headerRlp");
        HeaderRLP.Header memory r = h.read(hb);
        assertEq(r.parent, vm.parseJsonBytes32(json, ".block.parentHash"));
        assertEq(r.stateRoot, vm.parseJsonBytes32(json, ".block.stateRoot"));
        assertEq(r.number, vm.parseJsonUint(json, ".block.number"));
        assertEq(r.time, vm.parseJsonUint(json, ".block.timestamp"));
        bytes memory hn = vm.parseJsonBytes(json, ".block.next.headerRlp");
        HeaderRLP.Header memory n = h.read(hn);
        assertEq(n.parent, keccak256(hb), "the child names b");
        assertEq(n.number, r.number + 1);
        assertEq(n.time, vm.parseJsonUint(json, ".block.next.timestamp"));
        assertEq(keccak256(hn), vm.parseJsonBytes32(json, ".block.next.hash"));
        assertLe(r.time, vm.parseJsonUint(json, ".block.tau"));
        assertGt(n.time, vm.parseJsonUint(json, ".block.tau"), "b is the last block of its second");
    }

    function test_sixteenOrMoreFieldsRead() public view {
        for (uint256 n = 16; n < 22; ++n) {
            HeaderRLP.Header memory r = h.read(V4Kit.headerN(bytes32(uint256(1)), bytes32(uint256(2)), 77, 1e9, n));
            assertEq(r.parent, bytes32(uint256(1)));
            assertEq(r.stateRoot, bytes32(uint256(2)));
            assertEq(r.number, 77);
            assertEq(r.time, 1e9);
        }
    }

    function test_fewerThanSixteenFieldsRevert() public {
        bytes[] memory f = _fields(15);
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read(RLP.encode(f));
    }

    /// Items 0 and 3 are exactly 32 bytes; items 8 and 11 canonical integers of at most 8 bytes.
    function test_widthsChecked() public {
        bytes[] memory f = _fields(16);
        f[0] = RLP.encode(new bytes(31));
        _bad(f);
        f = _fields(16);
        f[0] = RLP.encode(new bytes(33));
        _bad(f);
        f = _fields(16);
        f[3] = RLP.encode(new bytes(31));
        _bad(f);
        f = _fields(16);
        bytes[] memory inner = new bytes[](1);
        inner[0] = RLP.encode(uint256(1));
        f[3] = RLP.encode(inner); // a list
        _bad(f);
        f = _fields(16);
        f[8] = RLP.encode(uint256(1) << 64); // 9 bytes
        _bad(f);
        f = _fields(16);
        f[11] = RLP.encode(uint256(1) << 64);
        _bad(f);
        f = _fields(16);
        f[8] = hex"8200ff"; // a leading zero byte
        _bad(f);
        f = _fields(16);
        f[11] = hex"00"; // the zero byte is not the integer 0
        _bad(f);
        // 8 bytes is fine
        f = _fields(16);
        f[11] = RLP.encode(type(uint64).max);
        assertEq(h.read(RLP.encode(f)).time, type(uint64).max);
    }

    /// Non-canonical encodings and anything outside the one list revert, never truncate.
    function test_nonCanonicalHeadersRevert() public {
        bytes memory ok = V4Kit.header(bytes32(uint256(1)), bytes32(uint256(2)), 5, 6);
        h.read(ok);
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read(bytes.concat(ok, hex"00")); // trailing byte
        bytes memory cut = new bytes(ok.length - 1);
        for (uint256 i; i < cut.length; ++i) {
            cut[i] = ok[i];
        }
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read(cut);
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read("");
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read(hex"80"); // a string, not a list
        // the list's long form with a leading zero length byte
        bytes memory payload = _payload(ok);
        bytes memory padded = bytes.concat(bytes1(0xfa), bytes1(0), bytes2(uint16(payload.length)), payload);
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read(padded);
        // a single byte wrapped as a string: 0x8105 for 0x05
        bytes[] memory f = _fields(16);
        f[7] = hex"8105";
        _bad(f);
        // a short string in the long form
        f = _fields(16);
        f[12] = hex"b801ff";
        _bad(f);
    }

    /// Any header, however mangled, reads or reverts BadHeader: never a panic or another error.
    function testFuzz_headerNeverPanics(bytes32 seed, uint8 pos, uint8 value) public view {
        bytes memory b = V4Kit.header(seed, keccak256(abi.encode(seed)), uint64(uint256(seed)), uint32(uint256(seed)));
        b[uint256(pos) % b.length] = bytes1(value);
        try h.read(b) returns (HeaderRLP.Header memory) {}
        catch (bytes memory err) {
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(err), IV4StateRoots.BadHeader.selector);
        }
    }

    function testFuzz_headerOfRandomBytesNeverPanics(bytes memory b) public view {
        try h.read(b) returns (HeaderRLP.Header memory) {}
        catch (bytes memory err) {
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(err), IV4StateRoots.BadHeader.selector);
        }
    }

    // ───────────────────────────── strict RLP ─────────────────────────────

    /// OZ's canonical encoder round-trips; StrictRLP never reverts on any input.
    function testFuzz_strictReadsCanonicalStrings(bytes memory payload) public view {
        bytes memory enc = RLP.encode(payload);
        (bool ok, bool isList, uint256 start, uint256 len) = h.item(enc, 0, enc.length);
        assertTrue(ok);
        assertFalse(isList);
        assertEq(len, payload.length);
        assertEq(start + len, enc.length);
    }

    function testFuzz_strictNeverReverts(bytes memory b, uint256 pos, uint256 end) public view {
        h.item(b, pos, end);
    }

    // ───────────────────────────── L2 block hashes ─────────────────────────────

    /// ArbSys serves [cur - 256, cur - 1]; the history contract (its real deployed bytes, raw 32-byte input) serves
    /// [cur - 393,168, cur - 257]; nothing else.
    function test_hashSources() public {
        uint256 cur = 108_000_000;
        L2Chain.install(cur);
        BlockHashHistoryHarness.installDeployed();
        uint256[6] memory ns = [cur - 1, cur - 256, cur - 257, cur - 1_000, cur - 393_168, cur - 300_000];
        for (uint256 i; i < ns.length; ++i) {
            bytes32 want = keccak256(abi.encode("block", ns[i]));
            L2Chain.setBlockHash(ns[i], want);
            assertEq(h.hashOf(ns[i]), want);
        }
        uint256[4] memory bad = [cur, cur + 1, cur - 393_169, uint256(1) << 64];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, bad[i]));
            h.hashOf(bad[i]);
        }
        // an in-window history slot that holds nothing reads as unavailable, never as a zero hash
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, cur - 5_000));
        h.hashOf(cur - 5_000);
        // block.number (an L1 value here) plays no part
        vm.roll(cur - 2);
        assertEq(h.hashOf(cur - 1), keccak256(abi.encode("block", cur - 1)));
    }

    // ───────────────────────────── state proofs ─────────────────────────────

    /// The recorded account proof gives the PoolManager's storage root, and every recorded slot0 proof its word.
    function test_fixtureProofsVerify() public view {
        bytes32 stateRoot = vm.parseJsonBytes32(json, ".block.stateRoot");
        (bool ok, bytes32 root) =
            h.storageRoot(stateRoot, POOL_MANAGER, vm.parseJsonBytesArray(json, ".poolManager.accountProof"));
        assertTrue(ok);
        assertEq(root, vm.parseJsonBytes32(json, ".poolManager.storageHash"));
        for (uint256 i; i < 6; ++i) {
            string memory k = string.concat(".poolManager.storageProofs[", vm.toString(i), "]");
            (bool okW, uint256 w) = h.storageWord(
                root,
                vm.parseJsonBytes32(json, string.concat(k, ".key")),
                vm.parseJsonBytesArray(json, string.concat(k, ".proof"))
            );
            assertTrue(okW);
            assertEq(w, vm.parseJsonUint(json, string.concat(k, ".value")));
        }
    }

    /// Inclusion only: the absent pool's exclusion proof fails.
    function test_exclusionProofReverts() public view {
        bytes32 root = vm.parseJsonBytes32(json, ".poolManager.storageHash");
        bytes[] memory p = vm.parseJsonBytesArray(json, ".poolManager.storageProofs[6].proof");
        bytes32 slot = vm.parseJsonBytes32(json, ".poolManager.storageProofs[6].key");
        (bool ok,) = h.storageWord(root, slot, p);
        assertFalse(ok);
    }

    /// A proof against another block's root, a substituted node, a missing node and an extra node all fail; so does
    /// another slot's proof for this slot, and an account proof for another account.
    function test_forgedProofsRevert() public view {
        bytes32 root = vm.parseJsonBytes32(json, ".poolManager.storageHash");
        bytes32 slot = vm.parseJsonBytes32(json, ".poolManager.storageProofs[2].key");
        bytes[] memory p = vm.parseJsonBytesArray(json, ".poolManager.storageProofs[2].proof");
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory other = vm.readFile(FIX2);
        bytes32 otherRoot = vm.parseJsonBytes32(other, ".poolManager.storageHash");
        bool ok;
        if (otherRoot != root) {
            (ok,) = h.storageWord(otherRoot, slot, p);
            assertFalse(ok, "another root");
        }
        bytes[] memory q = vm.parseJsonBytesArray(json, ".poolManager.storageProofs[0].proof");
        bytes[] memory sub = _copy(p);
        sub[1] = q[1];
        (ok,) = h.storageWord(root, slot, sub);
        assertFalse(ok, "a substituted node");
        bytes[] memory shortP = new bytes[](p.length - 1);
        for (uint256 i; i < shortP.length; ++i) {
            shortP[i] = p[i];
        }
        (ok,) = h.storageWord(root, slot, shortP);
        assertFalse(ok, "a missing node");
        bytes[] memory longP = new bytes[](p.length + 1);
        for (uint256 i; i < p.length; ++i) {
            longP[i] = p[i];
        }
        longP[p.length] = p[p.length - 1];
        (ok,) = h.storageWord(root, slot, longP);
        assertFalse(ok, "an extra node");
        (ok,) = h.storageWord(root, vm.parseJsonBytes32(json, ".poolManager.storageProofs[0].key"), p);
        assertFalse(ok, "another slot");
        (ok,) = h.storageWord(root, slot, new bytes[](0));
        assertFalse(ok, "no proof");
        bytes32 stateRoot = vm.parseJsonBytes32(json, ".block.stateRoot");
        bytes[] memory ap = vm.parseJsonBytesArray(json, ".poolManager.accountProof");
        (ok,) = h.storageRoot(stateRoot, address(0xBEEF), ap);
        assertFalse(ok, "another account");
    }

    /// A storage value that is not a canonical integer of at most 32 bytes reads ok = false; an account that is not a
    /// 4-item list with a 32-byte root reads ok = false.
    function test_malformedLeafValuesFailCleanly() public view {
        bytes32 slot = keccak256("slot");
        bytes[3] memory raws = [
            bytes(hex"8200ff"),
            bytes(hex"a1000000000000000000000000000000000000000000000000000000000000000001"),
            bytes(hex"c0")
        ];
        for (uint256 i; i < raws.length; ++i) {
            (bytes32 root, bytes[] memory p) = V4Kit.storageTrieRaw(slot, raws[i]);
            (bool ok,) = h.storageWord(root, slot, p);
            assertFalse(ok);
        }
        (bytes32 r2, bytes[] memory p2) = V4Kit.storageTrie(slot, type(uint256).max);
        (bool ok2, uint256 w2) = h.storageWord(r2, slot, p2);
        assertTrue(ok2);
        assertEq(w2, type(uint256).max);
        bytes[] memory f = new bytes[](3);
        f[0] = RLP.encode(uint256(1));
        f[1] = RLP.encode(uint256(0));
        f[2] = RLP.encode(abi.encodePacked(bytes32(uint256(7))));
        (bytes32 sr, bytes[] memory ap) = V4Kit.leafTrie(keccak256(abi.encodePacked(POOL_MANAGER)), RLP.encode(f));
        (bool okA,) = h.storageRoot(sr, POOL_MANAGER, ap);
        assertFalse(okA, "three items");
        (bytes32 sr2, bytes[] memory ap2) = V4Kit.accountTrie(POOL_MANAGER, bytes32(uint256(9)));
        (bool okB, bytes32 root2) = h.storageRoot(sr2, POOL_MANAGER, ap2);
        assertTrue(okB);
        assertEq(root2, bytes32(uint256(9)));
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _fields(uint256 n) internal pure returns (bytes[] memory f) {
        f = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            f[i] = RLP.encode(uint256(i + 1));
        }
        f[0] = RLP.encode(abi.encodePacked(bytes32(uint256(1))));
        f[3] = RLP.encode(abi.encodePacked(bytes32(uint256(2))));
    }

    function _bad(bytes[] memory f) internal {
        vm.expectRevert(IV4StateRoots.BadHeader.selector);
        h.read(RLP.encode(f));
    }

    /// The list payload of a long-form list encoding.
    function _payload(bytes memory list) internal pure returns (bytes memory p) {
        uint256 ll = uint8(list[0]) - 0xf7;
        p = new bytes(list.length - 1 - ll);
        for (uint256 i; i < p.length; ++i) {
            p[i] = list[1 + ll + i];
        }
    }

    function _copy(bytes[] memory a) internal pure returns (bytes[] memory b) {
        b = new bytes[](a.length);
        for (uint256 i; i < a.length; ++i) {
            b[i] = a[i];
        }
    }
}
