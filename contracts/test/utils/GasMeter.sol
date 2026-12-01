// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice Measures what a call costs the frame that makes it: the CALL itself (2,600 more when the target is cold)
/// plus everything the callee does. In a test whose inline config sets isolate to true, every top-level call is its
/// own transaction, so each measured call starts cold, as a contract's first touch of the target in a transaction.
/// Stand in for the caller whose budget matters: the Market for mint, burn and pull, a holder or spender otherwise.
contract GasMeter {
    /// @notice Calls `target` with `data` from this contract and returns the gas the call consumed in this frame.
    function measure(address target, bytes calldata data) external returns (uint256 used) {
        uint256 before = gasleft();
        (bool ok, bytes memory ret) = target.call(data);
        used = before - gasleft();
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }
}
