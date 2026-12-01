// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title MerkleTrie
/// @notice A lean Merkle-Patricia inclusion verifier for the secure tries eth_getProof returns (C3; core.md §4.6):
///         keys are 32-byte keccak hashes (64 nibbles), every proof element is a node referenced by its keccak hash
///         from its parent (the first by the root), and a child of fewer than 32 bytes is embedded in its parent and
///         walked in place. It reads the proof straight from calldata: one keccak per element over a copy of it,
///         the RLP item headers it needs, and no decoding into memory arrays.
/// @dev New code, replacing OZ 5.7's TrieProof in src (the OZ exception is gone; tests keep TrieProof as the reference
///      it is fuzzed against). Inclusion only, strict: a node must be exactly one RLP list of 2 items (a leaf or an
///      extension with a well-formed hex-prefix path) or of 17 items (a branch); a path must match the key; a leaf
///      must end the key and the proof (no extra element) and hold a nonempty value; every element after the first
///      is at least 32 bytes, as a hash-referenced node is (C3a A1); an empty branch slot (the key is
///      absent), a branch value slot, a malformed or out-of-bounds item, a hash mismatch, a missing or an extra element
///      all read ok = false, never a revert or a panic. Every item it reads lies inside a node whose hash (or whose
///      embedding parent's hash) it has already checked, so chain-committed bytes are all it ever interprets.
library MerkleTrie {
    /// @dev What one node does with the key: fail, point to the next element by hash, embed a child, or yield the value.
    uint256 private constant FAIL = 0;
    uint256 private constant REF = 1;
    uint256 private constant EMBED = 2;
    uint256 private constant VALUE = 3;

    /// @dev The walk: the hash the next element must have, the key nibbles consumed, the node being walked.
    struct Walk {
        bytes32 want;
        uint256 nib;
        uint256 p;
        uint256 end;
    }

    struct Step {
        uint256 kind;
        uint256 nib;
        bytes32 want;
        uint256 a;
        uint256 b;
    }

    /// @notice The value proven at `key` under `root`: its payload's calldata offset and length (the leaf's second item,
    ///         as the trie stores it: the RLP of the account, or of the storage word).
    function get(bytes32 root, bytes32 key, bytes[] calldata proof)
        internal
        pure
        returns (bool ok, uint256 valueOffset, uint256 valueLength)
    {
        Walk memory w;
        w.want = root;
        for (uint256 i; i < proof.length; ++i) {
            bytes calldata node = proof[i];
            // A1: a node its parent references by hash is at least 32 bytes (a shorter one is embedded in the parent
            // instead); only the root may be shorter
            if (i != 0 && node.length < 32) return (false, 0, 0);
            if (!_element(node, w)) return (false, 0, 0);
            // walk this element, and any child embedded in it, until a hash reference sends us to the next element
            while (true) {
                Step memory st = _step(w.p, w.end, key, w.nib, i + 1 == proof.length);
                if (st.kind == FAIL) return (false, 0, 0);
                if (st.kind == VALUE) return (true, st.a, st.b);
                w.nib = st.nib;
                if (st.kind == REF) {
                    w.want = st.want;
                    break;
                }
                (w.p, w.end) = (st.a, st.b);
            }
        }
        return (false, 0, 0); // the proof ended before a leaf
    }

    /// @dev One node at calldata [p, end): exactly one list of 2 items (leaf or extension) or 17 (branch).
    function _step(uint256 p, uint256 end, bytes32 key, uint256 nib, bool last) private pure returns (Step memory st) {
        (bool ok, bool isList, uint256 s, uint256 l) = _item(p, end);
        if (!ok || !isList || s + l != end) return st;
        return _payload(s, end, key, nib, last);
    }

    /// @dev A node's payload [s, end): two items (leaf or extension) or a branch.
    function _payload(uint256 s, uint256 end, bytes32 key, uint256 nib, bool last)
        private
        pure
        returns (Step memory st)
    {
        (bool ok0, bool list0, uint256 s0, uint256 l0) = _item(s, end);
        if (!ok0) return st;
        (bool ok1,, uint256 s1, uint256 l1) = _item(s0 + l0, end);
        if (!ok1) return st;
        if (s1 + l1 != end) return _branch(s, end, key, nib);
        if (list0) return st;
        return _short(s0, l0, end, key, nib, last);
    }

    /// @dev A leaf or an extension whose path item is the string [s0, s0 + l0): the value, or the child after the path.
    function _short(uint256 s0, uint256 l0, uint256 end, bytes32 key, uint256 nib, bool last)
        private
        pure
        returns (Step memory st)
    {
        (bool okP, bool leaf, uint256 consumed) = _path(s0, l0, key, nib);
        if (!okP) return st;
        nib += consumed;
        if (!leaf) return consumed == 0 ? st : _child(s0 + l0, end, nib);
        (, bool list1, uint256 s1, uint256 l1) = _item(s0 + l0, end);
        if (nib != 64 || !last || list1 || l1 == 0) return st;
        return Step(VALUE, nib, 0, s1, l1);
    }

    /// @dev A branch: 17 items; the key's nibble picks the child (the value slot is never used by 64-nibble keys).
    function _branch(uint256 s, uint256 end, bytes32 key, uint256 nib) private pure returns (Step memory st) {
        if (nib >= 64) return st;
        (bool ok, uint256 child) = _branchChild(s, end, _nibble(key, nib));
        if (!ok) return st;
        return _child(child, end, nib + 1);
    }

    /// @dev The start of item `x` of a 17-item branch payload [s, end), checking the count and every item's bounds and
    ///      canonical form (the per-item reads of _item, unrolled in assembly: branch nodes dominate a proof's cost).
    function _branchChild(uint256 s, uint256 end, uint256 x) private pure returns (bool ok, uint256 pick) {
        assembly ("memory-safe") {
            let q := s
            ok := 1
            for { let j := 0 } lt(j, 17) { j := add(j, 1) } {
                if iszero(lt(q, end)) {
                    ok := 0
                    break
                }
                if eq(j, x) { pick := q }
                let b := byte(0, calldataload(q))
                let next := 0
                switch lt(b, 0x80)
                case 1 { next := add(q, 1) }
                default {
                    switch lt(b, 0xb8)
                    case 1 {
                        let len := sub(b, 0x80)
                        // a single byte below 0x80 is its own encoding
                        if and(eq(len, 1), lt(byte(0, calldataload(add(q, 1))), 0x80)) { ok := 0 }
                        next := add(add(q, 1), len)
                    }
                    default {
                        switch and(gt(b, 0xbf), lt(b, 0xf8))
                        case 1 { next := add(add(q, 1), sub(b, 0xc0)) }
                        default {
                            // long forms: ll length bytes, no leading zero, a length above 55
                            let ll := sub(b, 0xb7)
                            if gt(b, 0xbf) { ll := sub(b, 0xf7) }
                            let lb := calldataload(add(q, 1))
                            let len := shr(sub(256, mul(8, ll)), lb)
                            if or(iszero(byte(0, lb)), lt(len, 56)) { ok := 0 }
                            next := add(add(add(q, 1), ll), len)
                        }
                    }
                }
                if or(iszero(ok), gt(next, end)) {
                    ok := 0
                    break
                }
                q := next
            }
            if iszero(eq(q, end)) { ok := 0 }
        }
    }

    /// @dev A child reference at `ref`: a 32-byte hash (the next element) or an embedded node of fewer than 32 bytes;
    ///      an empty slot (the key is absent) or anything else fails.
    function _child(uint256 ref, uint256 end, uint256 nib) private pure returns (Step memory st) {
        (bool okC, bool listC, uint256 sc, uint256 lc) = _item(ref, end);
        if (!okC) return st;
        if (!listC && lc == 32) return Step(REF, nib, _word(sc), 0, 0);
        if (!listC || sc + lc - ref >= 32) return st;
        return Step(EMBED, nib, 0, ref, sc + lc);
    }

    /// @dev The hex-prefix path at [s, s + l) against the key from nibble `nib`: flag nibble 0 or 1 (extension, even or
    ///      odd), 2 or 3 (leaf), an even path's pad nibble 0, at most the key's remaining nibbles, all matching.
    function _path(uint256 s, uint256 l, bytes32 key, uint256 nib)
        private
        pure
        returns (bool ok, bool leaf, uint256 consumed)
    {
        if (l == 0) return (false, false, 0);
        uint256 b0 = _byte(s);
        uint256 flag = b0 >> 4;
        if (flag > 3) return (false, false, 0);
        leaf = flag >= 2;
        bool odd = flag & 1 == 1;
        if (!odd && b0 & 0x0f != 0) return (false, false, 0);
        consumed = (l - 1) * 2 + (odd ? 1 : 0);
        if (nib + consumed > 64) return (false, false, 0);
        // the path's nibbles against the key's, from nibble nib (assembly: a leaf's path is up to 64 nibbles)
        bool same = true;
        assembly ("memory-safe") {
            let k := nib
            let from := 1
            if odd {
                if iszero(eq(and(b0, 0x0f), and(shr(sub(252, mul(4, k)), key), 0x0f))) { same := 0 }
                k := add(k, 1)
            }
            for { let i := from } and(same, lt(i, l)) { i := add(i, 1) } {
                let b := byte(0, calldataload(add(s, i)))
                if iszero(eq(b, and(shr(sub(248, mul(4, k)), key), 0xff))) { same := 0 }
                k := add(k, 2)
            }
        }
        if (!same) return (false, false, 0);
        return (true, leaf, consumed);
    }

    /// @dev One RLP item at calldata offset `pos`, inside [pos, end): canonical lengths, in bounds; ok = false
    ///      otherwise (StrictRLP's rules on calldata).
    function _item(uint256 pos, uint256 end) private pure returns (bool ok, bool isList, uint256 start, uint256 len) {
        assembly ("memory-safe") {
            if lt(pos, end) {
                let w := calldataload(pos)
                let b := byte(0, w)
                ok := 1
                switch lt(b, 0x80)
                case 1 {
                    start := pos
                    len := 1
                }
                default {
                    isList := gt(b, 0xbf)
                    switch or(lt(b, 0xb8), and(isList, lt(b, 0xf8)))
                    case 1 {
                        start := add(pos, 1)
                        len := sub(b, 0x80)
                        if isList { len := sub(b, 0xc0) }
                        // a single byte below 0x80 is its own encoding
                        if and(iszero(isList), and(eq(len, 1), lt(byte(1, w), 0x80))) { ok := 0 }
                    }
                    default {
                        // long forms: ll (1..8) length bytes, no leading zero, a length above 55
                        let ll := sub(b, 0xb7)
                        if isList { ll := sub(b, 0xf7) }
                        let lb := calldataload(add(pos, 1))
                        len := shr(sub(256, mul(8, ll)), lb)
                        start := add(add(pos, 1), ll)
                        if or(iszero(byte(0, lb)), lt(len, 56)) { ok := 0 }
                        if gt(start, end) { ok := 0 }
                    }
                }
                if gt(add(start, len), end) { ok := 0 }
                if iszero(ok) {
                    isList := 0
                    start := 0
                    len := 0
                }
            }
        }
    }

    /// @dev A proof element whose keccak256 (over a copy in scratch memory past the free pointer, not allocated) is
    ///      the walk's `want`; sets the walk's node to its calldata bounds.
    function _element(bytes calldata node, Walk memory w) private pure returns (bool) {
        bytes32 h;
        uint256 p;
        assembly ("memory-safe") {
            let m := mload(0x40)
            calldatacopy(m, node.offset, node.length)
            h := keccak256(m, node.length)
            p := node.offset
        }
        (w.p, w.end) = (p, p + node.length);
        return h == w.want;
    }

    function _byte(uint256 pos) private pure returns (uint256 v) {
        assembly ("memory-safe") {
            v := byte(0, calldataload(pos))
        }
    }

    function _word(uint256 pos) private pure returns (bytes32 w) {
        assembly ("memory-safe") {
            w := calldataload(pos)
        }
    }

    /// @dev The key's nibble i (0 = the high nibble of byte 0).
    function _nibble(bytes32 key, uint256 i) private pure returns (uint256) {
        return (uint256(key) >> (252 - 4 * i)) & 0x0f;
    }
}
