// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {L2Chain} from "../utils/L2Chain.sol";

/// Offline, on a second recorded from Elysium mainnet (scripts/elysium/probe.ts --record): the header pair and the
/// PoolManager's account proof post a root through V4StateRoots, and a Montra pool's slot0 proof posts a reading through
/// its V4PoolOracle equal to the slot0 the recorder proved. This is the burn's price path on Elysium's Nitro headers and
/// on the PoolManager Montra's pools live in (its pools mapping at slot 6, as on Robinhood Chain).
contract ElysiumFixturesTest is Test {
    string internal constant FIXTURE = "test/fixtures/proofs/elysium/11708151.json";

    function _key(string memory json) internal pure returns (PoolKey memory k) {
        k.currency0 = vm.parseJsonAddress(json, ".pool.key.currency0");
        k.currency1 = vm.parseJsonAddress(json, ".pool.key.currency1");
        k.fee = uint24(vm.parseJsonUint(json, ".pool.key.fee"));
        k.tickSpacing = int24(vm.parseJsonInt(json, ".pool.key.tickSpacing"));
        k.hooks = vm.parseJsonAddress(json, ".pool.key.hooks");
    }

    function test_montraPoolPostsOnRecordedElysiumSecond() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(FIXTURE);
        assertEq(vm.parseJsonUint(json, ".chainId"), 99_901);
        V4StateRoots roots = new V4StateRoots(vm.parseJsonAddress(json, ".poolManager.address"));
        uint32 tau = uint32(vm.parseJsonUint(json, ".block.tau"));
        uint256 next = vm.parseJsonUint(json, ".block.next.number");
        L2Chain.install(next + 3);
        L2Chain.setBlockHash(next, vm.parseJsonBytes32(json, ".block.next.hash"));
        vm.warp(uint256(tau) + 2);
        IV4StateRoots.RootProof memory rp = IV4StateRoots.RootProof({
            tau: tau,
            headerB: vm.parseJsonBytes(json, ".block.headerRlp"),
            headerNext: vm.parseJsonBytes(json, ".block.next.headerRlp"),
            accountProof: vm.parseJsonBytesArray(json, ".poolManager.accountProof")
        });
        PoolKey memory k = _key(json);
        assertEq(keccak256(abi.encode(k)), vm.parseJsonBytes32(json, ".pool.poolId"), "the key is the pool's");
        assertEq(k.currency0, address(0), "quoted in native HYPE");
        assertEq(k.fee, 0x800000, "Montra pools carry the dynamic-fee flag");
        address oracle = roots.deployPoolOracle(k);
        IV4PoolOracle(oracle).postWithRoot(rp, vm.parseJsonBytesArray(json, ".pool.slot0Proof"), address(this));
        assertEq(roots.rootAt(tau), vm.parseJsonBytes32(json, ".poolManager.storageRoot"));
        (IV4PoolOracle.Status st, int24 tick, uint160 sqrtP,) = IV4PoolOracle(oracle).readingAt(tau);
        assertEq(uint8(st), uint8(IV4PoolOracle.Status.Ready));
        assertEq(tick, int24(vm.parseJsonInt(json, ".pool.tick")));
        assertEq(sqrtP, uint160(vm.parseJsonUint(json, ".pool.sqrtPriceX96")));
    }
}
