// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4BurnPrice} from "../../src/v4/V4BurnPrice.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";

/// C3, offline on recorded mainnet data: every recorded second (its header, its child's header, the PoolManager's
/// account proof) posts a root through V4StateRoots, every pool's slot0 proof posts a reading through its
/// V4PoolOracle equal to the slot0 the recorder read from StateView, and the four recorded burn-grid seconds of TT/ETH
/// (test/fixtures/proofs/grid, 600 s apart) give V4BurnPrice exactly the floor its formula makes of them.
contract V4FixturesTest is Test {
    address internal constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    string internal constant GRID = "test/fixtures/proofs/grid/";
    string[2] internal tops = ["test/fixtures/proofs/108527579.json", "test/fixtures/proofs/108527667.json"];

    V4StateRoots internal roots;

    function setUp() public {
        roots = new V4StateRoots(PM);
        L2Chain.install(1);
        BlockHashHistoryHarness.install();
    }

    function _key(string memory json, uint256 i) internal pure returns (PoolKey memory k) {
        string memory p = string.concat(".pools[", vm.toString(i), "].key");
        k.currency0 = vm.parseJsonAddress(json, string.concat(p, ".currency0"));
        k.currency1 = vm.parseJsonAddress(json, string.concat(p, ".currency1"));
        k.fee = uint24(vm.parseJsonUint(json, string.concat(p, ".fee")));
        k.tickSpacing = int24(vm.parseJsonInt(json, string.concat(p, ".tickSpacing")));
        k.hooks = vm.parseJsonAddress(json, string.concat(p, ".hooks"));
    }

    /// Posts `json`'s second for pool i (slot0 proof index 2i) and returns its oracle.
    function _post(string memory json, uint256 i) internal returns (address oracle) {
        uint32 tau = uint32(vm.parseJsonUint(json, ".block.tau"));
        uint256 next = vm.parseJsonUint(json, ".block.next.number");
        if (L2Chain.blockNumber() <= next) L2Chain.install(next + 3);
        L2Chain.setBlockHash(next, vm.parseJsonBytes32(json, ".block.next.hash"));
        vm.warp(uint256(tau) + 2);
        IV4StateRoots.RootProof memory rp = IV4StateRoots.RootProof({
            tau: tau,
            headerB: vm.parseJsonBytes(json, ".block.headerRlp"),
            headerNext: vm.parseJsonBytes(json, ".block.next.headerRlp"),
            accountProof: vm.parseJsonBytesArray(json, ".poolManager.accountProof")
        });
        oracle = roots.deployPoolOracle(_key(json, i));
        bytes[] memory sp =
            vm.parseJsonBytesArray(json, string.concat(".poolManager.storageProofs[", vm.toString(2 * i), "].proof"));
        IV4PoolOracle(oracle).postWithRoot(rp, sp, address(this));
        (IV4PoolOracle.Status st, int24 tick, uint160 sqrtP,) = IV4PoolOracle(oracle).readingAt(tau);
        assertEq(uint8(st), uint8(IV4PoolOracle.Status.Ready));
        string memory s0 = string.concat(".pools[", vm.toString(i), "].slot0");
        assertEq(tick, int24(vm.parseJsonInt(json, string.concat(s0, ".tick"))));
        assertEq(sqrtP, uint160(vm.parseJsonUint(json, string.concat(s0, ".sqrtPriceX96"))));
    }

    function test_recordedSecondsPostForEveryPool() public {
        for (uint256 f; f < 2; ++f) {
            // forge-lint: disable-next-line(unsafe-cheatcode)
            string memory json = vm.readFile(tops[f]);
            for (uint256 i; i < 3; ++i) {
                _post(json, i);
            }
        }
    }

    /// The four recorded grid seconds of TT/ETH: V4BurnPrice's floor on them, exactly.
    function test_gridFloorOnRecordedReadings() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory index = vm.readFile(string.concat(GRID, "index.json"));
        uint256[4] memory sp;
        address oracle;
        uint256 lastTau;
        for (uint256 j; j < 4; ++j) {
            string memory e = string.concat(".grid[", vm.toString(j), "]");
            lastTau = vm.parseJsonUint(index, string.concat(e, ".tau"));
            // forge-lint: disable-next-line(unsafe-cheatcode)
            string memory json = vm.readFile(string.concat(GRID, vm.parseJsonString(index, string.concat(e, ".file"))));
            assertEq(vm.parseJsonUint(json, ".block.tau"), lastTau);
            assertEq((lastTau + 1) % 600, 0, "a grid second");
            oracle = _post(json, 1);
            sp[3 - j] = vm.parseJsonUint(json, ".pools[1].slot0.sqrtPriceX96");
        }
        vm.warp(lastTau + 3); // window k opens at lastTau + 1
        V4BurnPrice price = new V4BurnPrice(oracle);
        uint256 t0 = price.tokensAt(1 ether, sp[0]);
        uint256 t1 = price.tokensAt(1 ether, sp[1]);
        uint256 med = _median(sp[1], sp[2], sp[3]);
        uint256 fresh = t0 < t1 ? t0 : t1;
        uint256 anc = price.tokensAt(1 ether, med) * 9 / 10;
        assertEq(price.tokensFor(1 ether), fresh > anc ? fresh : anc);
        assertEq(price.freshSqrtP(), sp[0] < sp[1] ? sp[0] : sp[1], "the fresh term's pair (C3a C1)");
    }

    function _median(uint256 a, uint256 b, uint256 c) internal pure returns (uint256) {
        if (a > b) (a, b) = (b, a);
        if (b > c) b = c;
        return a > b ? a : b;
    }
}
