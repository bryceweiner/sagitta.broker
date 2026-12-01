// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, stdError} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {BurnVault} from "../../src/core/BurnVault.sol";
import {PoolKey} from "../../src/interfaces/IV4.sol";
import {V4BurnPrice} from "../../src/v4/V4BurnPrice.sol";
import {V4Burner} from "../../src/v4/V4Burner.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {MockBurnToken} from "../mocks/BurnVaultMocks.sol";
import {PoolManagerMock} from "../mocks/PoolManagerMock.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// Replays the v4 burn sections of test/vectors/burn.json (packages/sdk/scripts/gen-burn-vectors.ts writes them from
/// packages/sdk/src/burn.ts after checking it against an exact Python reference) against the real contracts:
/// V4BurnPrice.tokensAt, V4BurnPrice.tokensFor and freshSqrtP on four grid readings injected into a real
/// V4PoolOracle (each row in windows of its own), V4Burner.priceLimit over a PoolManager whose slot0 holds the row's
/// live sqrtP, and BurnVault.nextBurnWindow before any burn and after a real burn at BURN_AT.
contract V4BurnVectorsTest is Test {
    string internal constant VECTORS = "test/vectors/burn.json";
    address internal constant PM_ADDR = address(0x8366a39CC670B4001A1121B8F6A443A643e40951);
    /// A window start (T0 % 600 == 0); the replay's burn runs at T0 + 2 = BURN_AT.
    uint256 internal constant T0 = 1_800_000_000;
    uint160 internal constant SP = uint160(1000 * (1 << 96));
    /// The BurnVault's GRID_FEE: the launch proof fee (LaunchConfig.GRID_FEE).
    uint256 internal constant GRID_FEE = 1.6e14;

    struct TokensAtCase {
        uint256 ethIn;
        uint256 sqrtP;
        uint256 tokens;
        string reverts;
    }

    struct FloorCase {
        uint256 ethIn;
        uint256 sp0;
        uint256 sp1;
        uint256 sp2;
        uint256 sp3;
        uint256 tokens;
        uint256 fresh;
        uint256 anchor;
        uint256 freshSqrtP;
        string reverts;
    }

    struct LimitCase {
        uint256 proven;
        uint256 live;
        uint256 limit;
    }

    struct WindowCase {
        uint256 atTime;
        uint256 lastBurnAt;
        uint256 opensAt;
    }

    MockBurnToken internal sag;
    V4StateRoots internal roots;
    address internal oracle;
    PoolKey internal key;
    V4BurnPrice internal price;

    function setUp() public {
        vm.warp(T0 - 3 * 600 - 300);
        sag = new MockBurnToken();
        roots = new V4StateRoots(PM_ADDR);
        key = PoolKey(address(0), address(sag), 0, 200, address(0));
        oracle = roots.deployPoolOracle(key);
        price = new V4BurnPrice(oracle);
    }

    function _json() internal view returns (string memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile(VECTORS);
    }

    function _rows(string memory k, string memory typeDescription) internal view returns (bytes memory) {
        return vm.parseJsonTypeArray(_json(), k, typeDescription);
    }

    function _at(string memory fn, uint256 i) internal pure returns (string memory) {
        return string.concat(fn, " vector #", vm.toString(i));
    }

    /// Posts grid(j) = j·600 - 1 at sqrtP `sp`, in its own proof window.
    function _grid(uint256 j, uint256 sp) internal {
        uint256 t = j * 600 - 1;
        if (block.timestamp < t + 2) vm.warp(t + 2);
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, uint32(t), 0, uint160(sp), address(this));
    }

    function test_vectors_tokensAt() public {
        TokensAtCase[] memory cs = abi.decode(
            _rows(".tokensAt", "TokensAtCase(uint256 ethIn,uint256 sqrtP,uint256 tokens,string reverts)"),
            (TokensAtCase[])
        );
        assertGt(cs.length, 100, "tokensAt vectors");
        uint256 reverting;
        for (uint256 i; i < cs.length; ++i) {
            if (bytes(cs[i].reverts).length != 0) {
                assertEq(cs[i].reverts, "FullMulDivFailed()", _at("tokensAt", i));
                ++reverting;
                vm.expectRevert(FixedPointMathLib.FullMulDivFailed.selector);
                price.tokensAt(cs[i].ethIn, cs[i].sqrtP);
            } else {
                assertEq(price.tokensAt(cs[i].ethIn, cs[i].sqrtP), cs[i].tokens, _at("tokensAt", i));
            }
        }
        assertGt(reverting, 5, "reverting tokensAt vectors");
    }

    /// Each row's four readings at grid(k - 3) … grid(k) of windows no other row uses, then tokensFor and freshSqrtP in
    /// window k.
    function test_vectors_burnTokensFor() public {
        FloorCase[] memory cs = abi.decode(
            _rows(
                ".burnTokensFor",
                "FloorCase(uint256 ethIn,uint256 sp0,uint256 sp1,uint256 sp2,uint256 sp3,uint256 tokens,uint256 fresh,uint256 anchor,uint256 freshSqrtP,string reverts)"
            ),
            (FloorCase[])
        );
        assertGt(cs.length, 80, "burnTokensFor vectors");
        uint256 k = T0 / 600;
        for (uint256 i; i < cs.length; ++i) {
            FloorCase memory c = cs[i];
            _grid(k - 3, c.sp3);
            _grid(k - 2, c.sp2);
            _grid(k - 1, c.sp1);
            _grid(k, c.sp0);
            vm.warp(k * 600 + 2);
            assertEq(price.freshSqrtP(), c.sp0 < c.sp1 ? c.sp0 : c.sp1, _at("freshSqrtP", i));
            if (bytes(c.reverts).length != 0) {
                if (keccak256(bytes(c.reverts)) == keccak256("Panic(0x11)")) vm.expectRevert(stdError.arithmeticError);
                else vm.expectRevert(FixedPointMathLib.FullMulDivFailed.selector);
                price.tokensFor(c.ethIn);
            } else {
                assertEq(price.tokensFor(c.ethIn), c.tokens, _at("burnTokensFor", i));
                assertEq(c.freshSqrtP, c.sp0 < c.sp1 ? c.sp0 : c.sp1, _at("burnTokensFor fresh sqrtP", i));
            }
            k += 4;
        }
    }

    /// V4Burner.priceLimit with the row's proven price at grid k and k - 1 and its live sqrtP in the pool's slot0.
    function test_vectors_burnLimit() public {
        LimitCase[] memory cs =
            abi.decode(_rows(".burnLimit", "LimitCase(uint256 proven,uint256 live,uint256 limit)"), (LimitCase[]));
        assertGt(cs.length, 50, "burnLimit vectors");
        PoolManagerMock pm = new PoolManagerMock(sag, SP, 1e22);
        pm.setSlot0Slot(keccak256(abi.encode(V4Kit.idOf(key), uint256(6))));
        V4Burner burner = new V4Burner(address(this), address(pm), address(price));
        uint256 k = T0 / 600;
        for (uint256 i; i < cs.length; ++i) {
            _grid(k - 1, cs[i].proven);
            _grid(k, cs[i].proven);
            vm.warp(k * 600 + 2);
            // forge-lint: disable-next-line(unsafe-typecast)
            pm.setSqrtP(uint160(cs[i].live));
            assertEq(burner.priceLimit(), cs[i].limit, _at("burnLimit", i));
            k += 2;
        }
    }

    /// nextBurnWindow on a vault that never burned, then on one that burned at BURN_AT (a real buyAndBurn).
    function test_vectors_nextBurnWindow() public {
        WindowCase[] memory cs = abi.decode(
            _rows(".nextBurnWindow", "WindowCase(uint256 atTime,uint256 lastBurnAt,uint256 opensAt)"), (WindowCase[])
        );
        assertGt(cs.length, 50, "nextBurnWindow vectors");
        uint256 burnAt = vm.parseJsonUint(_json(), ".meta.constants.BURN_AT");
        assertEq(burnAt, T0 + 2);
        BurnVault fresh = new BurnVault(address(this), 1_500, 0.1 ether, GRID_FEE, address(this));
        // a burn at BURN_AT: four flat grid readings, a deep pool, 0.01 ETH spent
        uint256 k = T0 / 600;
        for (uint256 j = k - 3; j <= k; ++j) {
            _grid(j, SP);
        }
        PoolManagerMock pm = new PoolManagerMock(sag, SP, 1e22);
        pm.setSlot0Slot(keccak256(abi.encode(V4Kit.idOf(key), uint256(6))));
        BurnVault vault = new BurnVault(address(this), 1_500, 0.1 ether, GRID_FEE, address(this));
        V4Burner burner = new V4Burner(address(vault), address(pm), address(price));
        vault.setToken(address(sag));
        vault.setPriceSource(address(price));
        vault.setBurner(address(burner));
        vault.setMaxSpend(0.01 ether);
        vm.deal(address(this), 1 ether);
        vault.deposit{value: 1 ether}();
        vm.warp(burnAt);
        vault.buyAndBurn();
        assertEq(vault.lastBurnAt(), burnAt);
        uint256 burned;
        for (uint256 i; i < cs.length; ++i) {
            vm.warp(cs[i].atTime);
            if (cs[i].lastBurnAt == 0) {
                assertEq(fresh.nextBurnWindow(), cs[i].opensAt, _at("nextBurnWindow fresh", i));
            } else {
                assertEq(cs[i].lastBurnAt, burnAt, _at("nextBurnWindow lastBurnAt", i));
                assertEq(vault.nextBurnWindow(), cs[i].opensAt, _at("nextBurnWindow burned", i));
                ++burned;
            }
        }
        assertGt(burned, 20, "rows after the burn");
    }
}
