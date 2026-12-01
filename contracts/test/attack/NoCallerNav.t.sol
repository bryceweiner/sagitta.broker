// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {ProbeTokenMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice (c) No caller picks a ticket's NAV, on the real stack (I12, I19): two identical Pool markets listed through
///         the real factory see the same writes and the same commits; afterwards market A is executed after every write
///         and market B on a fuzzed schedule of executes, pokes, small budgets, the guardian's pause, the timelock's
///         unpause, and a sunset with retire(). Every ticket committed before B's latch settles in B exactly as in A.
///         (P1.2's Market.Schedule.t.sol runs the same differential on 4–8-slot rings, where losses happen.)
contract NoCallerNavTest is CoreFixture {
    struct Outcome {
        bool executed;
        bool refunded;
        IMarket.RefundReason reason;
        bytes32 execution;
    }

    uint256 internal rng;
    IMarketApi internal a;
    IMarketApi internal b;
    V3PoolMock internal pa;
    V3PoolMock internal pb;

    function setUp() public {
        _deployStack();
    }

    function testFuzz_realAdminAndExecutorPickNoNav(uint256 seed) public {
        rng = seed;
        _twin();
        _mintBoth(alice, UP, 1 ether);
        _mintBoth(bob, DOWN, 1 ether);
        _writeBoth(0);
        _exec(a);
        _exec(b);
        uint256 n = 1 + _rand(6);
        int24 tick;
        for (uint256 i; i < n; ++i) {
            _commitBoth(i);
            if (_rand(2) == 0) {
                tick = _nextTick(tick);
                _writeBoth(tick);
            }
        }
        uint256 lastCommitted = a.state().tail;
        vm.recordLogs();
        uint256 writes = 2 * n + 4 + _rand(12);
        bool paused;
        bool unpausedOnce;
        bool retired;
        for (uint256 j; j < writes; ++j) {
            tick = _nextTick(tick);
            _writeBoth(tick);
            _exec(a);
            uint256 r = _rand(9);
            if (r == 0) {
                vm.prank(keeper);
                b.execute(1 + _rand(3), keeper);
            } else if (r == 1) {
                vm.prank(carol);
                b.poke();
            } else if (r == 2 && !paused) {
                // the guardian key pauses through the SignerSet, the Registry's guardian
                vm.prank(GUARDIAN);
                core.signerSet.pause(IRegistry.Scope.Market, bytes32(uint256(uint160(address(b)))));
                paused = true;
            } else if (r == 3 && paused && !unpausedOnce) {
                // through the 72 h timelock: both markets wait out the delay with the same history
                _govern1(
                    abi.encodeCall(IRegistry.unpause, (IRegistry.Scope.Market, bytes32(uint256(uint160(address(b))))))
                );
                (paused, unpausedOnce) = (false, true);
            } else if (r == 4 && !retired) {
                _govern1(abi.encodeCall(IRegistry.sunsetMarket, (address(b))));
                b.retire();
                retired = true;
            }
        }
        for (uint256 k; k < 3; ++k) {
            _writeBoth(tick);
            _exec(a);
            _exec(b);
        }
        _compare(vm.getRecordedLogs(), lastCommitted);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _rand(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    /// @dev Two coins on the same side of WETH, two pools with the same writes in the same seconds, both listed.
    function _twin() internal {
        ProbeTokenMock ca = _coin("AAA");
        ProbeTokenMock cb = _coin("BBB");
        for (uint256 i; i < 32 && (address(ca) < address(weth)) != (address(cb) < address(weth)); ++i) {
            cb = _coin("BBB");
        }
        require((address(ca) < address(weth)) == (address(cb) < address(weth)), "orientation");
        pa = V3PoolMock(v3.createPool(address(ca), address(weth), 10_000, 0));
        pb = V3PoolMock(v3.createPool(address(cb), address(weth), 10_000, 0));
        pa.increaseObservationCardinalityNext(64);
        pb.increaseObservationCardinalityNext(64);
        _warp(1);
        pa.touch();
        pb.touch();
        _warp(1);
        pa.touch();
        pb.touch();
        pa.setSlot0(pa.index(), pa.cardinality(), 1024);
        pb.setSlot0(pb.index(), pb.cardinality(), 1024);
        a = _listPool(address(ca));
        b = _listPool(address(cb));
    }

    function _mintBoth(address who, IMarket.Side side, uint256 value) internal {
        _mint(a, who, side, value);
        _mint(b, who, side, value);
    }

    function _commitBoth(uint256 i) internal {
        address who = [alice, bob, carol][_rand(3)];
        IMarket.Side side = _rand(2) == 0 ? UP : DOWN;
        if (_rand(3) == 0 && _shares(a, side, who) > 1e15) {
            uint256 sh = _shares(a, side, who) / (2 + _rand(3));
            _redeem(a, who, side, sh);
            _redeem(b, who, side, sh);
        } else {
            _mintBoth(who, side, 5e16 + _rand(2 ether) + i);
        }
        if (_rand(2) == 0) _warp(1 + _rand(30));
    }

    function _writeBoth(int24 tick) internal {
        _warp(1 + _rand(20));
        pa.swap(tick);
        pa.touch();
        pb.swap(tick);
        pb.touch();
    }

    function _nextTick(int24 t) internal returns (int24) {
        // casting to 'int24' is safe because the value is below 121
        // forge-lint: disable-next-line(unsafe-typecast)
        return t + int24(int256(_rand(121))) - 60;
    }

    function _outcomes(Vm.Log[] memory logs, address market) internal pure returns (Outcome[] memory out) {
        out = new Outcome[](64);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != market) continue;
            bytes32 topic = logs[i].topics[0];
            if (topic == IMarket.Executed.selector) {
                uint256 id = uint256(logs[i].topics[1]);
                IMarket.Execution memory e = abi.decode(logs[i].data, (IMarket.Execution));
                e.readingTime = 0;
                out[id].executed = true;
                out[id].execution = keccak256(abi.encode(e));
            } else if (topic == IMarket.Refunded.selector) {
                uint256 id = uint256(logs[i].topics[1]);
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                out[id].refunded = true;
                out[id].reason = why;
            }
        }
    }

    /// @dev Every ticket committed before the divergence settles in B as in A (a 64-slot ring loses nothing here).
    function _compare(Vm.Log[] memory logs, uint256 lastCommitted) internal view {
        Outcome[] memory oa = _outcomes(logs, address(a));
        Outcome[] memory ob = _outcomes(logs, address(b));
        uint256 compared;
        for (uint256 id; id < lastCommitted; ++id) {
            Outcome memory x = oa[id];
            Outcome memory y = ob[id];
            if (!x.executed && !x.refunded) continue;
            assertTrue(y.executed || y.refunded, "a ticket A settled is still pending in B");
            assertEq(y.executed, x.executed, "settled differently");
            assertEq(y.execution, x.execution, "a different execution NAV");
            assertEq(uint8(y.reason), uint8(x.reason), "a different refund");
            ++compared;
        }
        assertGt(compared, 0, "nothing compared");
    }
}
