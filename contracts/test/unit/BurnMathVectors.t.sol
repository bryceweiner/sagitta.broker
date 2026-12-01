// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, stdError} from "forge-std/Test.sol";
import {BurnMath} from "../../src/core/lib/BurnMath.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";

/// @notice External wrappers around BurnMath, so tests can call it across a frame and expect reverts.
contract BurnMathHarness {
    function spendOf(uint256 balance, uint256 maxSpend) external pure returns (uint256) {
        return BurnMath.spendOf(balance, maxSpend);
    }

    function floorOutOf(uint256 tokensAtPrice, uint256 discountBps) external pure returns (uint256) {
        return BurnMath.floorOutOf(tokensAtPrice, discountBps);
    }

    function minOutOf(uint256 floorOut, uint256 burnerMinOut) external pure returns (uint256) {
        return BurnMath.minOutOf(floorOut, burnerMinOut);
    }
}

/// Replays the shared vectors in test/vectors/burn.json, which packages/sdk/scripts/gen-burn-vectors.ts writes from
/// the TypeScript mirror (packages/sdk/src/burn.ts) after checking it against an exact Python reference. Every
/// Solidity result must equal its vector, and every recorded revert must revert with the same error. The fuzz tests
/// check BurnMath against an independent formulation over the whole uint256 domain.
contract BurnMathVectorsTest is Test {
    string internal constant VECTORS = "test/vectors/burn.json";

    struct SpendOfCase {
        uint256 balance;
        uint256 maxSpend;
        uint256 spend;
    }

    struct FloorOutOfCase {
        uint256 tokensAtPrice;
        uint256 discountBps;
        uint256 floorOut;
        string reverts;
    }

    struct MinOutOfCase {
        uint256 floorOut;
        uint256 burnerMinOut;
        uint256 minOut;
    }

    BurnMathHarness internal h;

    function setUp() public {
        h = new BurnMathHarness();
    }

    function _json() internal view returns (string memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile(VECTORS);
    }

    function _rows(string memory key, string memory typeDescription) internal view returns (bytes memory) {
        return vm.parseJsonTypeArray(_json(), key, typeDescription);
    }

    function _at(string memory fn, uint256 i) internal pure returns (string memory) {
        return string.concat(fn, " vector #", vm.toString(i));
    }

    function test_vectors_spendOf() public view {
        SpendOfCase[] memory cs = abi.decode(
            _rows(".spendOf", "SpendOfCase(uint256 balance,uint256 maxSpend,uint256 spend)"), (SpendOfCase[])
        );
        assertGt(cs.length, 50, "spendOf vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(h.spendOf(cs[i].balance, cs[i].maxSpend), cs[i].spend, _at("spendOf", i));
        }
    }

    function test_vectors_floorOutOf() public {
        FloorOutOfCase[] memory cs = abi.decode(
            _rows(
                ".floorOutOf",
                "FloorOutOfCase(uint256 tokensAtPrice,uint256 discountBps,uint256 floorOut,string reverts)"
            ),
            (FloorOutOfCase[])
        );
        assertGt(cs.length, 50, "floorOutOf vectors");
        uint256 reverting;
        for (uint256 i; i < cs.length; ++i) {
            FloorOutOfCase memory c = cs[i];
            if (bytes(c.reverts).length != 0) {
                assertEq(c.reverts, "Panic(0x11)", _at("floorOutOf", i));
                ++reverting;
                vm.expectRevert(stdError.arithmeticError);
                h.floorOutOf(c.tokensAtPrice, c.discountBps);
            } else {
                assertEq(h.floorOutOf(c.tokensAtPrice, c.discountBps), c.floorOut, _at("floorOutOf", i));
            }
        }
        assertGt(reverting, 10, "reverting floorOutOf vectors");
    }

    function test_vectors_minOutOf() public view {
        MinOutOfCase[] memory cs = abi.decode(
            _rows(".minOutOf", "MinOutOfCase(uint256 floorOut,uint256 burnerMinOut,uint256 minOut)"), (MinOutOfCase[])
        );
        assertGt(cs.length, 50, "minOutOf vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(h.minOutOf(cs[i].floorOut, cs[i].burnerMinOut), cs[i].minOut, _at("minOutOf", i));
        }
    }

    /// The constants the TypeScript mirror exports are the ones the vault and the library use.
    function test_vectorConstantsMatchTheVault() public {
        string memory json = _json();
        assertEq(vm.parseJsonUint(json, ".meta.constants.BPS"), BurnMath.BPS);
        assertEq(vm.parseJsonUint(json, ".meta.constants.MAX_SPEND_BPS"), BurnMath.MAX_SPEND_BPS);
        BurnVault v = new BurnVault(address(h), 1_500, 1, 1.6e14, address(this));
        assertEq(vm.parseJsonUint(json, ".meta.constants.MAX_SPEND_BPS"), v.MAX_SPEND_BPS());
        assertEq(vm.parseJsonUint(json, ".meta.constants.MIN_FLOOR_DISCOUNT_BPS"), v.MIN_FLOOR_DISCOUNT_BPS());
        assertEq(vm.parseJsonUint(json, ".meta.constants.MAX_FLOOR_DISCOUNT_BPS"), v.MAX_FLOOR_DISCOUNT_BPS());
        assertEq(vm.parseJsonUint(json, ".meta.constants.COOLDOWN"), v.COOLDOWN());
        assertEq(vm.parseJsonAddress(json, ".meta.constants.DEAD"), v.DEAD());
    }

    /// floor(balance · 500 / 10,000) is floor(balance / 20) exactly, for every uint256.
    function testFuzz_spendOfMatchesAnIndependentFormula(uint256 balance, uint256 maxSpend) public view {
        uint256 share = balance / 20;
        assertEq(h.spendOf(balance, maxSpend), share < maxSpend ? share : maxSpend);
    }

    /// floor(t · f / 10,000) with t split as q · 10,000 + r: q · f + floor(r · f / 10,000), which cannot overflow.
    function testFuzz_floorOutOfMatchesAnIndependentFormula(uint256 tokens, uint256 discountBps) public view {
        discountBps = bound(discountBps, 0, 10_000);
        uint256 f = 10_000 - discountBps;
        // dividing first is the point: it is exact for the quotient part and cannot overflow
        // forge-lint: disable-next-line(divide-before-multiply)
        uint256 expected = (tokens / 10_000) * f + (tokens % 10_000) * f / 10_000;
        assertEq(h.floorOutOf(tokens, discountBps), expected);
        assertLe(expected, tokens);
    }

    function testFuzz_floorOutOfRevertsAboveOneHundredPercent(uint256 tokens, uint256 discountBps) public {
        discountBps = bound(discountBps, 10_001, type(uint256).max);
        vm.expectRevert(stdError.arithmeticError);
        h.floorOutOf(tokens, discountBps);
    }

    function testFuzz_minOutOfIsTheMax(uint256 a, uint256 b) public view {
        uint256 m = h.minOutOf(a, b);
        assertTrue(m == a || m == b);
        assertGe(m, a);
        assertGe(m, b);
    }
}
