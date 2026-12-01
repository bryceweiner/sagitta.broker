// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {MerkleTrie} from "./MerkleTrie.sol";
import {StrictRLP} from "./StrictRLP.sol";

/// @title StateProof
/// @notice Inclusion proofs of Ethereum state (core.md §4.6) through MerkleTrie, read from calldata: an account's
///         storage root against a block's stateRoot, and one storage word against an account's storage root.
///         Inclusion only: an exclusion proof, a proof against another root, a substituted node or a missing or extra
///         node returns ok = false. The leaf values are then read with StrictRLP: a malformed one returns ok = false
///         too, for the caller's own error (BadAccount, BadSlot).
/// @dev New code. Keys are keccak256 of the address or of the 32-byte slot, as the secure tries use. C3 round 2
///      replaced OZ 5.7's TrieProof here with MerkleTrie (about 30-35k gas a node down to a few thousand); TrieProof
///      stays in the tests as the reference the verifier is fuzzed against.
library StateProof {
    /// @notice The storage root of `account` in the state trie rooted at `stateRoot`.
    /// @return ok Whether the account is proven and is a strict 4-item RLP list [nonce, balance, storageRoot,
    ///         codeHash] with a 32-byte storageRoot.
    function storageRoot(bytes32 stateRoot, address account, bytes[] calldata proof)
        internal
        pure
        returns (bool ok, bytes32 root)
    {
        bytes memory v;
        (ok, v) = _value(stateRoot, keccak256(abi.encodePacked(account)), proof);
        if (!ok) return (false, 0);
        uint256 pos;
        uint256 end;
        (ok, pos, end) = StrictRLP.list(v);
        if (!ok) return (false, 0);
        (ok, pos) = StrictRLP.skip(v, pos, end); // nonce
        if (!ok) return (false, 0);
        (ok, pos) = StrictRLP.skip(v, pos, end); // balance
        if (!ok) return (false, 0);
        (ok, root, pos) = StrictRLP.bytes32At(v, pos, end);
        if (!ok) return (false, 0);
        (ok, pos) = StrictRLP.skip(v, pos, end); // codeHash
        if (!ok || pos != end) return (false, 0);
    }

    /// @notice The storage word at `slot` in the storage trie rooted at `root`.
    /// @return ok Whether the word is proven and is one canonical RLP integer of at most 32 bytes, with nothing after it.
    function storageWord(bytes32 root, bytes32 slot, bytes[] calldata proof)
        internal
        pure
        returns (bool ok, uint256 word)
    {
        bytes memory v;
        (ok, v) = _value(root, keccak256(abi.encode(slot)), proof);
        if (!ok) return (false, 0);
        uint256 next;
        (ok, word, next) = StrictRLP.uintAt(v, 0, v.length, 32);
        if (!ok || next != v.length) return (false, 0);
    }

    /// @dev The proven value's bytes, copied from calldata.
    function _value(bytes32 root, bytes32 key, bytes[] calldata proof) private pure returns (bool ok, bytes memory v) {
        uint256 off;
        uint256 len;
        (ok, off, len) = MerkleTrie.get(root, key, proof);
        if (!ok) return (false, v);
        v = new bytes(len);
        assembly ("memory-safe") {
            calldatacopy(add(v, 0x20), off, len)
        }
    }
}
