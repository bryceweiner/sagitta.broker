// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IV4StateRoots} from "../../interfaces/IV4.sol";

/// @notice The two ArbSys precompile reads an L2 block hash needs.
interface IArbSysMin {
    function arbBlockNumber() external view returns (uint256);

    function arbBlockHash(uint256 arbBlockNum) external view returns (bytes32);
}

/// @title L2BlockHash
/// @notice An L2 block's hash on a Nitro chain, Elysium as Robinhood Chain (core.md §4.6;
///         test/fork/ElysiumBlockHash.t.sol): ArbSys.arbBlockHash for the last 256 blocks, then the EIP-2935 history
///         contract for 393,168 blocks (about 11 h), read with its raw 32-byte input (it has no selector).
///         block.number and blockhash() are L1 values on these chains and are never read.
/// @dev New code. The history contract indexes by L2 block number and serves [cur - 393,168, cur - 1]; any other input
///      reverts with empty data, and so does a call with other than 32 bytes. Its reply must be exactly one nonzero
///      word, and ArbSys's must be nonzero too. A block at or past the current one, or past both windows, reverts
///      HashUnavailable.
library L2BlockHash {
    address internal constant ARB_SYS = 0x0000000000000000000000000000000000000064;
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;
    uint256 internal constant ARB_SYS_WINDOW = 256;
    uint256 internal constant HISTORY_WINDOW = 393_168;

    /// @notice Block n's hash, or a HashUnavailable revert.
    function hashOf(uint256 n) internal view returns (bytes32 h) {
        uint256 cur = IArbSysMin(ARB_SYS).arbBlockNumber();
        if (n >= cur) revert IV4StateRoots.HashUnavailable(n);
        uint256 age = cur - n;
        if (age <= ARB_SYS_WINDOW) {
            h = IArbSysMin(ARB_SYS).arbBlockHash(n);
            // C3a A4: a zero reply is no hash, as on the history branch
            if (h == 0) revert IV4StateRoots.HashUnavailable(n);
            return h;
        }
        if (age > HISTORY_WINDOW) revert IV4StateRoots.HashUnavailable(n);
        (bool ok, bytes memory r) = HISTORY.staticcall(abi.encode(n));
        if (!ok || r.length != 32) revert IV4StateRoots.HashUnavailable(n);
        // converting the 32-byte reply to bytes32 is exact (its length was checked)
        // forge-lint: disable-next-line(unsafe-typecast)
        h = bytes32(r);
        if (h == 0) revert IV4StateRoots.HashUnavailable(n);
    }
}
