// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {V4PoolOracle} from "../../src/v4/V4PoolOracle.sol";
import {V4StateRoots} from "../../src/v4/V4StateRoots.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {L2Chain} from "../utils/L2Chain.sol";
import {V4Kit} from "../utils/V4Kit.sol";

/// W2 (C3; core.md §4.6, I40, I41): V4PoolOracle. The recorded TT/ETH slot0 proof posts against the recorded root;
/// statuses go Pending -> Ready, or Pending -> Lost only once the window closed and a later second was stored; posts
/// are idempotent and record the poster or its beneficiary; slot0 decodes with int24 sign extension and its fee bits
/// ignored; malformed and unproven values revert.
contract V4PoolOracleTest is Test {
    string internal constant FIX = "test/fixtures/proofs/108527579.json";
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;

    V4StateRoots internal roots;
    address internal oracle;
    PoolKey internal key;
    uint256 internal blockNo = 9_999_000;

    function setUp() public {
        roots = new V4StateRoots(POOL_MANAGER);
        key = PoolKey(
            address(0),
            address(0x7Ab225FCC0231deb5381a1bAb854A4F951E3F83A),
            0,
            200,
            0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044
        );
        oracle = roots.deployPoolOracle(key);
        L2Chain.install(10_000_000);
        vm.warp(1_800_000_000);
    }

    /// A proven second `t` holding `word` (synthetic; L2Chain serves its child's hash).
    function _second(uint32 t, uint256 word) internal returns (V4Kit.Second memory) {
        blockNo += 2;
        return V4Kit.second(POOL_MANAGER, V4Kit.idOf(key), word, t, blockNo);
    }

    function _post(uint32 t, int24 tick) internal {
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.Second memory s = _second(t, V4Kit.slot0Word(uint160(2 ** 96 + uint256(uint24(tick))), tick, 0, 0));
        IV4PoolOracle(oracle).postWithRoot(s.root, s.slot0Proof, address(0));
    }

    /// The real TT/ETH reading from the recorded block, posted by a keeper for its beneficiary.
    function test_fixtureReadingPosts() public {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(FIX);
        IV4StateRoots.RootProof memory rp = _fixtureRoot(json);
        bytes[] memory sp = vm.parseJsonBytesArray(json, ".poolManager.storageProofs[2].proof");
        int24 wantTick = int24(vm.parseJsonInt(json, ".pools[1].slot0.tick"));
        uint160 wantSqrtP = uint160(vm.parseJsonUint(json, ".pools[1].slot0.sqrtPriceX96"));
        address payee = makeAddr("payee");
        vm.expectEmit(oracle);
        emit IV4PoolOracle.ReadingPosted(rp.tau, wantTick, wantSqrtP, payee);
        vm.prank(makeAddr("keeper"));
        IV4PoolOracle(oracle).postWithRoot(rp, sp, payee);
        (IV4PoolOracle.Status st, int24 tick, uint160 sqrtP, address poster) = IV4PoolOracle(oracle).readingAt(rp.tau);
        assertEq(uint8(st), uint8(IV4PoolOracle.Status.Ready));
        assertEq(tick, wantTick);
        assertEq(sqrtP, wantSqrtP);
        assertEq(poster, payee);
        (bool set, uint32 nt, int24 ntick,) = IV4PoolOracle(oracle).newest();
        assertTrue(set);
        assertEq(nt, rp.tau);
        assertEq(ntick, tick);
        // another pool's proof for this pool's slot reverts (junk post)
        bytes[] memory fly = vm.parseJsonBytesArray(json, ".poolManager.storageProofs[0].proof");
        address flyOracle = roots.deployPoolOracle(
            PoolKey(address(0xBEEF), address(0xBEEF1), 0, 200, 0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044)
        );
        vm.expectRevert();
        IV4PoolOracle(flyOracle).post(rp.tau, fly, address(0));
    }

    /// The recorded root proof, with ArbSys serving the child's hash and the clock 20 s after τ.
    function _fixtureRoot(string memory json) internal returns (IV4StateRoots.RootProof memory rp) {
        rp.tau = uint32(vm.parseJsonUint(json, ".block.tau"));
        uint256 next = vm.parseJsonUint(json, ".block.next.number");
        L2Chain.setBlockNumber(next + 3);
        BlockHashHistoryHarness.install();
        L2Chain.setBlockHash(next, vm.parseJsonBytes32(json, ".block.next.hash"));
        vm.warp(uint256(rp.tau) + 20);
        rp.headerB = vm.parseJsonBytes(json, ".block.headerRlp");
        rp.headerNext = vm.parseJsonBytes(json, ".block.next.headerRlp");
        rp.accountProof = vm.parseJsonBytesArray(json, ".poolManager.accountProof");
    }

    function test_postRules() public {
        uint32 t = uint32(block.timestamp - 3);
        V4Kit.Second memory s = _second(t, V4Kit.slot0Word(2 ** 96, 5, 0, 0));
        // no root yet
        vm.expectRevert(abi.encodeWithSelector(IV4PoolOracle.NoRoot.selector, t));
        IV4PoolOracle(oracle).post(t, s.slot0Proof, address(0));
        roots.postRoot(s.root);
        address alice = makeAddr("alice");
        vm.prank(alice);
        IV4PoolOracle(oracle).post(t, s.slot0Proof, address(0));
        (,,, address poster) = IV4PoolOracle(oracle).readingAt(t);
        assertEq(poster, alice, "msg.sender when no beneficiary");
        // idempotent: a second post neither reverts nor changes the poster
        vm.prank(makeAddr("bob"));
        IV4PoolOracle(oracle).post(t, new bytes[](0), address(0));
        (,,, poster) = IV4PoolOracle(oracle).readingAt(t);
        assertEq(poster, alice);
        // the window: τ + 120 is too late
        uint32 t2 = uint32(block.timestamp - 1);
        V4Kit.Second memory s2 = _second(t2, V4Kit.slot0Word(2 ** 96, 6, 0, 0));
        roots.postRoot(s2.root);
        vm.warp(uint256(t2) + 120);
        vm.expectRevert(abi.encodeWithSelector(IV4PoolOracle.TooLate.selector, t2));
        IV4PoolOracle(oracle).post(t2, s2.slot0Proof, address(0));
        // the implementation refuses
        address impl = roots.oracleImpl();
        vm.expectRevert(IV4PoolOracle.NotClone.selector);
        V4PoolOracle(impl).post(t, s.slot0Proof, address(0));
    }

    /// slot0 decoding: int24 sign extension at the extremes and 0; protocolFee and lpFee bits ignored; sqrtPrice 0 is an
    /// uninitialized pool; a non-canonical value reverts BadSlot.
    function test_slot0Decoding() public {
        int24[5] memory ticks = [int24(-887_272), int24(887_272), int24(0), int24(-1), int24(1)];
        for (uint256 i; i < ticks.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32 t = uint32(block.timestamp - 10 + i);
            // forge-lint: disable-next-line(unsafe-typecast)
            uint160 sp = uint160(type(uint160).max - i);
            V4Kit.Second memory s = _second(t, V4Kit.slot0Word(sp, ticks[i], type(uint24).max, type(uint24).max));
            IV4PoolOracle(oracle).postWithRoot(s.root, s.slot0Proof, address(0));
            (, int24 tick, uint160 sqrtP,) = IV4PoolOracle(oracle).readingAt(t);
            assertEq(tick, ticks[i]);
            assertEq(sqrtP, sp);
        }
        uint32 t3 = uint32(block.timestamp - 1);
        V4Kit.Second memory z = _second(t3, uint256(uint24(int24(-5))) << 160);
        roots.postRoot(z.root);
        vm.expectRevert(IV4PoolOracle.NotInitialized.selector);
        IV4PoolOracle(oracle).post(t3, z.slot0Proof, address(0));
        // a value with a leading zero byte
        uint32 t4 = uint32(block.timestamp - 2);
        (bytes32 sr, bytes[] memory sp4) = V4Kit.storageTrieRaw(V4Kit.slot0Slot(V4Kit.idOf(key)), hex"820001");
        (bytes32 stateRoot, bytes[] memory ap) = V4Kit.accountTrie(POOL_MANAGER, sr);
        blockNo += 2;
        bytes memory hB = V4Kit.header(bytes32(uint256(5)), stateRoot, blockNo, t4);
        bytes memory hN = V4Kit.header(keccak256(hB), bytes32(0), blockNo + 1, uint256(t4) + 1);
        L2Chain.setBlockHash(blockNo + 1, keccak256(hN));
        roots.postRoot(IV4StateRoots.RootProof(t4, hB, hN, ap));
        vm.expectRevert(IV4PoolOracle.BadSlot.selector);
        IV4PoolOracle(oracle).post(t4, sp4, address(0));
    }

    /// I41: Pending -> Ready, or Pending -> Lost once τ + 120 has passed and a later second is stored; newestTau never
    /// decreases; Lost never turns Ready.
    function test_statuses() public {
        uint32 t = uint32(block.timestamp - 1);
        assertEq(uint8(V4Kit.statusOf(oracle, t)), uint8(IV4PoolOracle.Status.Pending));
        vm.warp(uint256(t) + 200);
        assertEq(uint8(V4Kit.statusOf(oracle, t)), uint8(IV4PoolOracle.Status.Pending), "no later reading: Pending");
        _post(uint32(block.timestamp - 1), 3);
        assertEq(uint8(V4Kit.statusOf(oracle, t)), uint8(IV4PoolOracle.Status.Lost));
        // an earlier second posted after a later one leaves newest alone
        uint32 later = uint32(block.timestamp - 1);
        _post(uint32(block.timestamp - 60), 9);
        (, uint32 nt,,) = IV4PoolOracle(oracle).newest();
        assertEq(nt, later);
        // inside its window a second is Pending even with a later reading
        uint32 t5 = uint32(block.timestamp - 50);
        assertEq(uint8(V4Kit.statusOf(oracle, t5)), uint8(IV4PoolOracle.Status.Pending));
        vm.warp(uint256(t5) + 120);
        assertEq(uint8(V4Kit.statusOf(oracle, t5)), uint8(IV4PoolOracle.Status.Lost));
    }

    /// I41 fuzzed: any order and timing of posts keeps every second's status monotone, and Lost exactly when unproven
    /// at τ + 120 with a later reading.
    function testFuzz_statusMonotone(uint256 seed) public {
        uint32 base = uint32(block.timestamp);
        uint8[16] memory last;
        for (uint256 step; step < 24; ++step) {
            seed = uint256(keccak256(abi.encode(seed, step)));
            vm.warp(block.timestamp + seed % 40);
            uint32 t = base + uint32((seed >> 8) % 16);
            if ((seed >> 16) % 2 == 0 && t < block.timestamp && block.timestamp < uint256(t) + 120) {
                // forge-lint: disable-next-line(unsafe-typecast)
                _post(t, int24(int256(seed % 100)));
            }
            for (uint32 j; j < 16; ++j) {
                uint8 st = uint8(V4Kit.statusOf(oracle, base + j));
                if (last[j] != 0) assertEq(st, last[j], "Ready and Lost are final");
                if (st != 0) last[j] = st;
                (, uint32 nt,,) = IV4PoolOracle(oracle).newest();
                bool lost = block.timestamp >= uint256(base + j) + 120 && nt > base + j;
                if (st != uint8(IV4PoolOracle.Status.Ready)) {
                    assertEq(st == uint8(IV4PoolOracle.Status.Lost), lost);
                }
            }
        }
    }
}
