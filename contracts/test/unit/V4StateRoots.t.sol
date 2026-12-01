// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {RLP} from "@openzeppelin-contracts/utils/RLP.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {ArbSysHarness} from "../utils/ArbSysMock.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// W2 (C3; core.md §4.6, I40): V4StateRoots on the recorded mainnet fixtures (real headers, the child header, the real
/// account proof, ArbSys serving the child's hash) and on synthetic seconds: the proof window, the child and
/// last-of-second rules, the hash sources, idempotence, and the pool-oracle deployer.
contract V4StateRootsTest is Test {
    string internal constant FIX = "test/fixtures/proofs/108527579.json";
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    V4StateRoots internal roots;
    string internal json;
    uint32 internal tau;
    uint256 internal nextNumber;

    function setUp() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        json = vm.readFile(FIX);
        tau = uint32(vm.parseJsonUint(json, ".block.tau"));
        nextNumber = vm.parseJsonUint(json, ".block.next.number");
        roots = new V4StateRoots(POOL_MANAGER);
        L2Chain.install(nextNumber + 40);
        BlockHashHistoryHarness.installDeployed();
        L2Chain.setBlockHash(nextNumber, vm.parseJsonBytes32(json, ".block.next.hash"));
        vm.warp(uint256(tau) + 30);
    }

    function _rp() internal view returns (IV4StateRoots.RootProof memory) {
        return IV4StateRoots.RootProof({
            tau: tau,
            headerB: vm.parseJsonBytes(json, ".block.headerRlp"),
            headerNext: vm.parseJsonBytes(json, ".block.next.headerRlp"),
            accountProof: vm.parseJsonBytesArray(json, ".poolManager.accountProof")
        });
    }

    function test_fixtureRootPosts() public {
        vm.expectEmit(address(roots));
        emit IV4StateRoots.RootPosted(
            tau,
            vm.parseJsonUint(json, ".block.number"),
            vm.parseJsonBytes32(json, ".block.hash"),
            vm.parseJsonBytes32(json, ".poolManager.storageHash"),
            address(this)
        );
        bytes32 root = roots.postRoot(_rp());
        assertEq(root, vm.parseJsonBytes32(json, ".poolManager.storageHash"));
        assertEq(roots.rootAt(tau), root);
    }

    /// The child's hash also comes from the EIP-2935 history contract once ArbSys's 256 blocks have passed.
    function test_fixtureRootThroughHistory() public {
        L2Chain.setBlockNumber(nextNumber + 5_000);
        assertEq(roots.postRoot(_rp()), vm.parseJsonBytes32(json, ".poolManager.storageHash"));
    }

    /// Posts close at τ + 120; the first valid post stands and later calls return it.
    function test_windowAndIdempotence() public {
        vm.warp(uint256(tau) + 120);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.TooLate.selector, tau));
        roots.postRoot(_rp());
        vm.warp(uint256(tau) + 119);
        bytes32 root = roots.postRoot(_rp());
        IV4StateRoots.RootProof memory junk = _rp();
        junk.accountProof = new bytes[](0);
        junk.headerB = hex"c0";
        assertEq(roots.postRoot(junk), root, "a repeat returns the stored root");
    }

    /// The child must be b + 1 with parent keccak(b); b must be the last block of τ; b + 1 must be in the past.
    function test_childAndSecondRules() public {
        IV4StateRoots.RootProof memory p = _rp();
        (p.headerB, p.headerNext) = (p.headerNext, p.headerB);
        vm.expectRevert(IV4StateRoots.NotChild.selector);
        roots.postRoot(p);

        uint256 tB = vm.parseJsonUint(json, ".block.timestamp");
        uint256 tN = vm.parseJsonUint(json, ".block.next.timestamp");
        p = _rp();
        // forge-lint: disable-next-line(unsafe-typecast)
        p.tau = uint32(tB - 1);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.NotLastOfSecond.selector, p.tau, tB, tN));
        roots.postRoot(p);
        // forge-lint: disable-next-line(unsafe-typecast)
        p.tau = uint32(tN);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.NotLastOfSecond.selector, p.tau, tB, tN));
        roots.postRoot(p);
        // b + 1 not yet in the past (a clock behind the header): refused
        vm.warp(tN - 1);
        p = _rp();
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.NotLastOfSecond.selector, p.tau, tB, tN));
        roots.postRoot(p);
    }

    function test_hashChecks() public {
        L2Chain.setBlockHash(nextNumber, keccak256("another chain"));
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashMismatch.selector, nextNumber));
        roots.postRoot(_rp());
        // the child is the block being executed: its hash does not exist yet
        L2Chain.setBlockNumber(nextNumber);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, nextNumber));
        roots.postRoot(_rp());
        L2Chain.setBlockNumber(nextNumber + 393_169);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, nextNumber));
        roots.postRoot(_rp());
    }

    /// C3a A4: a zero hash from ArbSys is no hash (HashUnavailable), as a zero word from the history contract is.
    function test_zeroArbSysHashIsUnavailable() public {
        ArbSysHarness.setBlockHash(nextNumber, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, nextNumber));
        roots.postRoot(_rp());
    }

    /// C3a A2: postWithRoot's RootPosted names the reading's poster (the beneficiary, else the caller), not the oracle
    /// clone; postRootFor is the oracles' only, so nobody else can name a poster.
    function test_combinedPostNamesTheRealPoster() public {
        PoolKey memory k = PoolKey(address(0), address(0xC0FFEE), 0, 200, address(0));
        address oracle = roots.deployPoolOracle(k);
        uint256 slot0 = V4Kit.slot0Word(2 ** 96, 7, 0, 0);
        for (uint256 i; i < 2; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32 t = uint32(block.timestamp - 5 + i * 2);
            V4Kit.Second memory s = V4Kit.second(POOL_MANAGER, V4Kit.idOf(k), slot0, t, nextNumber + 20 + i * 4);
            address beneficiary = i == 0 ? address(0xB0B) : address(0);
            address want = i == 0 ? address(0xB0B) : address(this);
            vm.recordLogs();
            IV4PoolOracle(oracle).postWithRoot(s.root, s.slot0Proof, beneficiary);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            bool seen;
            for (uint256 j; j < logs.length; ++j) {
                if (logs[j].emitter == address(roots) && logs[j].topics[0] == IV4StateRoots.RootPosted.selector) {
                    assertEq(address(uint160(uint256(logs[j].topics[3]))), want, "RootPosted.poster");
                    seen = true;
                }
            }
            assertTrue(seen);
            (,,, address poster) = IV4PoolOracle(oracle).readingAt(t);
            assertEq(poster, want, "the reading's poster is the same");
            vm.warp(block.timestamp + 3);
        }
        V4Kit.Second memory s2 =
            V4Kit.second(POOL_MANAGER, V4Kit.idOf(k), slot0, uint32(block.timestamp - 3), nextNumber + 32);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.NotPoolOracle.selector, address(this)));
        roots.postRootFor(s2.root, address(0xB0B));
    }

    /// The account proof must be the PoolManager's in b's state; another block's proof, or a malformed account,
    /// reverts.
    function test_accountChecks() public {
        IV4StateRoots.RootProof memory p = _rp();
        p.accountProof = vm.parseJsonBytesArray(json, ".v3Pools[0].accountProof");
        vm.expectRevert();
        roots.postRoot(p);
        // a synthetic second whose account is a 3-item list
        uint32 t = uint32(block.timestamp - 10);
        bytes[] memory f = new bytes[](3);
        f[0] = RLP.encode(uint256(1));
        f[1] = RLP.encode(uint256(0));
        f[2] = RLP.encode(abi.encodePacked(bytes32(uint256(7))));
        (bytes32 sr, bytes[] memory ap) = V4Kit.leafTrie(keccak256(abi.encodePacked(POOL_MANAGER)), RLP.encode(f));
        bytes memory hB = V4Kit.header(bytes32(uint256(1)), sr, nextNumber + 30, t);
        bytes memory hN = V4Kit.header(keccak256(hB), bytes32(0), nextNumber + 31, uint256(t) + 1);
        L2Chain.setBlockHash(nextNumber + 31, keccak256(hN));
        vm.expectRevert(IV4StateRoots.BadAccount.selector);
        roots.postRoot(IV4StateRoots.RootProof(t, hB, hN, ap));
    }

    /// A synthetic second through the whole path: any slot0 word becomes the reading, exactly.
    function test_syntheticSecond() public {
        PoolKey memory k = PoolKey(address(0), address(0xC0FFEE), 0, 200, address(0));
        address oracle = roots.deployPoolOracle(k);
        uint32 t = uint32(block.timestamp - 5);
        V4Kit.Second memory s = V4Kit.second(
            POOL_MANAGER,
            V4Kit.idOf(k),
            V4Kit.slot0Word(2 ** 96, -887_272, type(uint24).max, type(uint24).max),
            t,
            nextNumber + 20
        );
        IV4PoolOracle(oracle).postWithRoot(s.root, s.slot0Proof, address(0xB0B));
        (IV4PoolOracle.Status st, int24 tick, uint160 sp, address poster) = IV4PoolOracle(oracle).readingAt(t);
        assertEq(uint8(st), uint8(IV4PoolOracle.Status.Ready));
        assertEq(tick, -887_272, "int24 sign extension");
        assertEq(sp, 2 ** 96);
        assertEq(poster, address(0xB0B));
    }

    // ───────────────────────────── pool oracles ─────────────────────────────

    function test_deployPoolOracle() public {
        PoolKey memory k =
            PoolKey(address(0), address(0xC0FFEE), 0, 200, address(0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044));
        address predicted = roots.poolOracle(k);
        bytes32 id = V4Kit.idOf(k);
        vm.expectEmit(address(roots));
        emit IV4StateRoots.PoolOracleDeployed(id, predicted, k);
        address o = roots.deployPoolOracle(k);
        assertEq(o, predicted);
        assertEq(roots.deployPoolOracle(k), o, "idempotent");
        assertEq(roots.oracleOf(id), o);
        assertTrue(roots.isPoolOracle(o));
        assertFalse(roots.isPoolOracle(address(roots)));
        assertEq(IV4PoolOracle(o).poolId(), id);
        PoolKey memory r = IV4PoolOracle(o).key();
        assertEq(abi.encode(r), abi.encode(k));
        assertEq(IV4PoolOracle(o).roots(), address(roots));
        PoolKey memory neg = PoolKey(address(0), address(0xC0FFEE), 3000, -60, address(0));
        assertEq(
            abi.encode(IV4PoolOracle(roots.deployPoolOracle(neg)).key()), abi.encode(neg), "a negative spacing too"
        );
        PoolKey memory bad = PoolKey(address(0xC0FFEE), address(0), 0, 200, address(0));
        vm.expectRevert(IV4StateRoots.BadKey.selector);
        roots.deployPoolOracle(bad);
        bad.currency1 = address(0xC0FFEE);
        vm.expectRevert(IV4StateRoots.BadKey.selector);
        roots.deployPoolOracle(bad);
    }

    /// The fixture's poolIds are keccak256(abi.encode(key)) (v4-core's PoolId.toId).
    function test_fixturePoolIds() public view {
        for (uint256 i; i < 3; ++i) {
            string memory p = string.concat(".pools[", vm.toString(i), "]");
            PoolKey memory k = PoolKey(
                vm.parseJsonAddress(json, string.concat(p, ".key.currency0")),
                vm.parseJsonAddress(json, string.concat(p, ".key.currency1")),
                uint24(vm.parseJsonUint(json, string.concat(p, ".key.fee"))),
                int24(vm.parseJsonInt(json, string.concat(p, ".key.tickSpacing"))),
                vm.parseJsonAddress(json, string.concat(p, ".key.hooks"))
            );
            assertEq(V4Kit.idOf(k), vm.parseJsonBytes32(json, string.concat(p, ".poolId")));
        }
    }
}
