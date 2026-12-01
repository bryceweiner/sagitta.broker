// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IV4StateRoots} from "../../interfaces/IV4.sol";
import {StrictRLP} from "./StrictRLP.sol";

/// @title HeaderRLP
/// @notice The four fields V4StateRoots reads from an RLP block header (core.md §4.6): parentHash (item 0),
///         stateRoot (3), number (8) and timestamp (11). A header must be one strict RLP list of at least MIN_FIELDS
///         items (London's 16; later ArbOS fields appended at the end are accepted), items 0 and 3 exactly 32-byte
///         strings, items 8 and 11 canonical integers of at most 8 bytes, every other item canonical. Anything else
///         reverts BadHeader; nothing is truncated or widened.
/// @dev New code. Every accepted encoding is hash-bound to the chain by V4StateRoots: keccak256(headerNext) must be the
///      chain's hash of that block and keccak256(headerB) its parent hash, so strictness here is defence in depth.
library HeaderRLP {
    /// @notice London's header has 16 items (Nitro's headers on Robinhood Chain and Elysium, checked on the recorded
    ///         fixtures and, for Elysium, by test/fork/ElysiumBlockHash.t.sol).
    uint256 internal constant MIN_FIELDS = 16;
    uint256 internal constant F_PARENT = 0;
    uint256 internal constant F_STATE = 3;
    uint256 internal constant F_NUMBER = 8;
    uint256 internal constant F_TIME = 11;

    struct Header {
        bytes32 parent;
        bytes32 stateRoot;
        uint256 number;
        uint256 time;
    }

    /// @notice Reads `h`, reverting IV4StateRoots.BadHeader on any departure from the rules above.
    function read(bytes memory h) internal pure returns (Header memory r) {
        (bool ok, uint256 pos, uint256 end) = StrictRLP.list(h);
        if (!ok) revert IV4StateRoots.BadHeader();
        uint256 i;
        while (pos < end) {
            if (i == F_PARENT) (ok, r.parent, pos) = StrictRLP.bytes32At(h, pos, end);
            else if (i == F_STATE) (ok, r.stateRoot, pos) = StrictRLP.bytes32At(h, pos, end);
            else if (i == F_NUMBER) (ok, r.number, pos) = StrictRLP.uintAt(h, pos, end, 8);
            else if (i == F_TIME) (ok, r.time, pos) = StrictRLP.uintAt(h, pos, end, 8);
            else (ok, pos) = StrictRLP.skip(h, pos, end);
            if (!ok) revert IV4StateRoots.BadHeader();
            unchecked {
                ++i;
            }
        }
        if (i < MIN_FIELDS) revert IV4StateRoots.BadHeader();
    }
}
