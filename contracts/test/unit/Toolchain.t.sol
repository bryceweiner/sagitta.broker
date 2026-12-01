// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";

contract Guarded is ReentrancyGuardTransient {
    function enter() external nonReentrant returns (bool) {
        return true;
    }
}

/// Smoke test for the toolchain: the pinned compiler, Cancun transient storage and the Solady build work together.
contract ToolchainTest is Test {
    function test_expWadOfZeroIsOne() public pure {
        assertEq(FixedPointMathLib.expWad(0), 1e18);
    }

    function test_transientReentrancyGuard() public {
        assertTrue(new Guarded().enter());
    }
}
