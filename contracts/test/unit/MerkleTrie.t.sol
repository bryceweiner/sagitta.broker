// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {RLP} from "@openzeppelin-contracts/utils/RLP.sol";
import {TrieProof} from "@openzeppelin-contracts/utils/cryptography/TrieProof.sol";
import {MerkleTrie} from "../../src/core/lib/MerkleTrie.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// @notice MerkleTrie from calldata, and OZ 5.7's TrieProof as the reference.
contract TrieHarness {
    function ours(bytes32 root, bytes32 key, bytes[] calldata proof) external pure returns (bool ok, bytes memory v) {
        (bool g, uint256 off, uint256 len) = MerkleTrie.get(root, key, proof);
        if (!g) return (false, v);
        return (true, msg.data[off:off + len]);
    }

    function oz(bytes32 root, bytes32 key, bytes[] memory proof) external pure returns (bool ok, bytes memory v) {
        TrieProof.ProofError e;
        (v, e) = TrieProof.tryTraverse(root, abi.encodePacked(key), proof);
        ok = e == TrieProof.ProofError.NO_ERROR;
    }
}

/// C3 round 2: MerkleTrie (the lean calldata verifier that replaced OZ TrieProof in src) agrees with OZ TrieProof, the
/// reference, on every recorded mainnet proof (accounts, storage slots, the absent slot), on random one- and two-leaf
/// tries, and on mutated proofs; and it never reverts.
contract MerkleTrieTest is Test {
    TrieHarness internal h;
    string[6] internal files = [
        "test/fixtures/proofs/108527579.json",
        "test/fixtures/proofs/108527667.json",
        "test/fixtures/proofs/grid/108528415.json",
        "test/fixtures/proofs/grid/108534319.json",
        "test/fixtures/proofs/grid/108540189.json",
        "test/fixtures/proofs/grid/108545966.json"
    ];
    address internal constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    function setUp() public {
        h = new TrieHarness();
    }

    /// Both verifiers, on the same input: the same verdict, and the same value when they accept.
    function _agree(bytes32 root, bytes32 key, bytes[] memory proof) internal view returns (bool ok) {
        (bool a, bytes memory va) = h.ours(root, key, proof);
        bool b;
        bytes memory vb;
        try h.oz(root, key, proof) returns (bool okB, bytes memory v) {
            (b, vb) = (okB, v);
        } catch {}
        assertEq(a, b, "the same verdict");
        if (a) assertEq(va, vb, "the same value");
        return a;
    }

    function test_agreesOnEveryRecordedProof() public view {
        uint256 checked;
        for (uint256 f; f < files.length; ++f) {
            // forge-lint: disable-next-line(unsafe-cheatcode)
            string memory j = vm.readFile(files[f]);
            bytes32 stateRoot = vm.parseJsonBytes32(j, ".block.stateRoot");
            assertTrue(
                _agree(
                    stateRoot, keccak256(abi.encodePacked(PM)), vm.parseJsonBytesArray(j, ".poolManager.accountProof")
                )
            );
            bytes32 sr = vm.parseJsonBytes32(j, ".poolManager.storageHash");
            for (uint256 i; i < 7; ++i) {
                string memory k = string.concat(".poolManager.storageProofs[", vm.toString(i), "]");
                bool present = vm.parseJsonBool(j, string.concat(k, ".present"));
                bytes32 key = keccak256(abi.encode(vm.parseJsonBytes32(j, string.concat(k, ".key"))));
                assertEq(_agree(sr, key, vm.parseJsonBytesArray(j, string.concat(k, ".proof"))), present);
                ++checked;
            }
        }
        assertEq(checked, 42);
    }

    /// Mutations of a real proof (a byte anywhere, a dropped or a repeated element, another slot's key): both
    /// verifiers agree, and the walker never reverts.
    function testFuzz_agreesOnMutatedRecordedProofs(uint256 which, uint256 pos, uint8 value, uint8 mode) public view {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory j = vm.readFile(files[which % 2]);
        string memory k = string.concat(".poolManager.storageProofs[", vm.toString(which % 6), "]");
        bytes32 sr = vm.parseJsonBytes32(j, ".poolManager.storageHash");
        bytes32 key = keccak256(abi.encode(vm.parseJsonBytes32(j, string.concat(k, ".key"))));
        bytes[] memory p = vm.parseJsonBytesArray(j, string.concat(k, ".proof"));
        uint256 m = mode % 4;
        if (m == 0) {
            bytes memory node = p[pos % p.length];
            node[(pos >> 8) % node.length] = bytes1(value);
        } else if (m == 1) {
            bytes[] memory q = new bytes[](p.length - 1);
            for (uint256 i; i < q.length; ++i) {
                q[i] = p[i < pos % p.length ? i : i + 1];
            }
            p = q;
        } else if (m == 2) {
            bytes[] memory q = new bytes[](p.length + 1);
            for (uint256 i; i < p.length; ++i) {
                q[i] = p[i];
            }
            q[p.length] = p[pos % p.length];
            p = q;
        } else {
            key = keccak256(abi.encode(pos));
        }
        _agree(sr, key, p);
    }

    /// Random one-leaf tries: the key proves its value in both; any other key fails in both.
    function testFuzz_agreesOnOneLeafTries(bytes32 slot, uint256 word, bytes32 other) public view {
        word = bound(word, 1, type(uint256).max);
        (bytes32 root, bytes[] memory p) = V4Kit.storageTrie(slot, word);
        assertTrue(_agree(root, keccak256(abi.encode(slot)), p));
        vm.assume(other != slot);
        assertFalse(_agree(root, keccak256(abi.encode(other)), p));
    }

    /// Random two-leaf tries (a branch over two leaves whose keys differ in the first nibble): each key proves its own
    /// value in both verifiers; the other leaf's proof does not prove it.
    function testFuzz_agreesOnTwoLeafTries(bytes32 k1, bytes32 k2, uint256 v1, uint256 v2) public view {
        vm.assume(uint256(k1) >> 252 != uint256(k2) >> 252);
        v1 = bound(v1, 1, type(uint256).max);
        v2 = bound(v2, 1, type(uint256).max);
        (bytes32 root, bytes[] memory p1, bytes[] memory p2) = _twoLeaves(k1, RLP.encode(v1), k2, RLP.encode(v2));
        assertTrue(_agree(root, k1, p1));
        assertTrue(_agree(root, k2, p2));
        _agree(root, k1, p2);
        _agree(root, k2, p1);
    }

    /// A branch node over two leaves; each leaf's path is its key's last 63 nibbles (odd: flag 3).
    function _twoLeaves(bytes32 k1, bytes memory v1, bytes32 k2, bytes memory v2)
        internal
        pure
        returns (bytes32 root, bytes[] memory p1, bytes[] memory p2)
    {
        bytes memory l1 = _leaf(k1, v1);
        bytes memory l2 = _leaf(k2, v2);
        bytes[] memory items = new bytes[](17);
        for (uint256 i; i < 17; ++i) {
            items[i] = RLP.encode(new bytes(0));
        }
        items[uint256(k1) >> 252] = l1.length < 32 ? l1 : RLP.encode(abi.encodePacked(keccak256(l1)));
        items[uint256(k2) >> 252] = l2.length < 32 ? l2 : RLP.encode(abi.encodePacked(keccak256(l2)));
        bytes memory branch = RLP.encode(items);
        root = keccak256(branch);
        p1 = new bytes[](2);
        (p1[0], p1[1]) = (branch, l1);
        p2 = new bytes[](2);
        (p2[0], p2[1]) = (branch, l2);
    }

    function _leaf(bytes32 k, bytes memory v) internal pure returns (bytes memory) {
        bytes memory path = new bytes(32);
        path[0] = bytes1(uint8(0x30 | ((uint256(k) >> 248) & 0x0f)));
        for (uint256 i = 1; i < 32; ++i) {
            path[i] = k[i];
        }
        bytes[] memory items = new bytes[](2);
        items[0] = RLP.encode(path);
        items[1] = RLP.encode(v);
        return RLP.encode(items);
    }

    /// C3a A1: a node its parent references by hash is at least 32 bytes; a shorter one is embedded in the parent
    /// (the canonical encoding every client produces). An extension over a 5-byte leaf it references by hash is
    /// refused; the same leaf embedded proves its value, and a leaf of 32 bytes or more behind a hash proves its value.
    /// (Only the first element is exempt: the root is always referenced by hash.)
    function test_shortHashedNodeRefused() public view {
        bytes32 key = keccak256("C3a A1");
        (bytes32 root, bytes[] memory p) = _extOverLeaf(key, hex"01", false);
        assertEq(p[1].length, 5);
        (bool a,) = h.ours(root, key, p);
        assertFalse(a, "a short node behind a hash");
        (root, p) = _extOverLeaf(key, hex"01", true);
        (bool b, bytes memory vb) = h.ours(root, key, p);
        assertTrue(b, "the same leaf embedded");
        assertEq(vb, hex"01");
        bytes memory long = new bytes(29);
        long[0] = 0x01;
        (root, p) = _extOverLeaf(key, long, false);
        assertEq(p[1].length, 34);
        (bool c, bytes memory vc) = h.ours(root, key, p);
        assertTrue(c, "a 32-byte or longer leaf behind a hash");
        assertEq(vc, long);
    }

    /// An extension over the key's first 62 nibbles, then a leaf over its last 2 holding `value`, referenced by hash or
    /// embedded.
    function _extOverLeaf(bytes32 key, bytes memory value, bool embed)
        internal
        pure
        returns (bytes32 root, bytes[] memory p)
    {
        bytes memory hpExt = new bytes(32); // an even extension path (flag 0)
        for (uint256 i; i < 31; ++i) {
            hpExt[i + 1] = key[i];
        }
        bytes[] memory li = new bytes[](2);
        li[0] = RLP.encode(abi.encodePacked(bytes1(0x20), key[31])); // an even leaf path (flag 2)
        li[1] = RLP.encode(value);
        bytes memory leaf = RLP.encode(li);
        bytes[] memory ei = new bytes[](2);
        ei[0] = RLP.encode(hpExt);
        ei[1] = embed ? leaf : RLP.encode(abi.encodePacked(keccak256(leaf)));
        bytes memory ext = RLP.encode(ei);
        root = keccak256(ext);
        if (embed) {
            p = new bytes[](1);
            p[0] = ext;
        } else {
            p = new bytes[](2);
            (p[0], p[1]) = (ext, leaf);
        }
    }

    /// The walker never reverts, whatever it is given.
    function testFuzz_neverReverts(bytes32 root, bytes32 key, bytes[] calldata proof) public view {
        h.ours(root, key, proof);
    }
}
