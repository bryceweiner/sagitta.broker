// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Fix round 4 (re-review oracle Low; its PoC review2/oracle5 PoC.GrowthI8): no Market-level suite raised
/// observationCardinalityNext mid-queue, yet anyone can call it on the canonical pool at any time, and
/// _firstNotLost's monotone search, V3Oracle.maturing's succ() under the current cardinality and the secured pairs all
/// rely on the ring growing only at its end. This fuzz commits, writes, raises the cardinality from a third party
/// (4 slots up to 40) and executes on a random schedule, with an optional retire, recording the pool's end-of-second
/// tick, then checks from the logs: every applied Pool reading is T_end of its time (I13), and every Normal fill
/// committed before any latch matures at the first write after its commit (I8). Post-latch fills settle at the frozen
/// NAV (re-latched or not) and are left to the Sunset suites.
contract MarketGrowthTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    mapping(uint256 => int24) internal tEnd; // second -> tick at its end
    mapping(uint256 => uint256) internal ctOf; // ticket id -> commitTime
    uint256 internal raises;
    uint256 internal fillsChecked;

    function _tick1() internal {
        tEnd[block.timestamp] = pool.liveTick();
        _warp(1);
    }

    function _firstWriteAfter(uint256 ct) internal view returns (uint256) {
        uint256 n = pool.writeCount();
        for (uint256 j; j < n; ++j) {
            uint256 ts = pool.writeTimes(j);
            if (ts > ct) return ts;
        }
        return 0;
    }

    function _run(uint256 seed, bool withRetire) internal {
        _deployCore();
        pool = _newPool(0, 4);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        vm.recordLogs();
        uint256 steps = 60 + (seed % 60);
        bool retired;
        for (uint256 i; i < steps; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint256 op = r % 10;
            if (op <= 2) {
                _tick1();
            } else if (op == 3) {
                // casting to 'int256' and 'int24' is safe because r >> 8 < 2^248 and the remainder is below 300
                // forge-lint: disable-next-line(unsafe-typecast)
                pool.swap(int24(int256(r >> 8) % 300));
            } else if (op == 4) {
                pool.touch();
            } else if (op == 5 || op == 6) {
                if (!retired) {
                    uint256 id =
                        _mint(m, [alice, bob, carol][(r >> 16) % 3], (r >> 20) % 2 == 0 ? UP : DOWN, 0.01 ether);
                    ctOf[id] = block.timestamp;
                } else {
                    address who = (r >> 16) % 2 == 0 ? alice : bob;
                    IMarket.Side s = who == alice ? UP : DOWN;
                    uint256 sh = _shares(m, s, who) / 50;
                    if (sh > 0) {
                        uint256 id = _redeem(m, who, s, sh);
                        ctOf[id] = block.timestamp;
                    }
                }
            } else if (op == 7) {
                // a third party raises the ring, mid-queue
                uint16 next = pool.cardinalityNext();
                if (next < 40) {
                    pool.increaseObservationCardinalityNext(next + uint16(1 + (r >> 24) % 3));
                    ++raises;
                }
            } else if (op == 8) {
                if ((r >> 28) % 3 == 0) _exec(m);
            } else if (op == 9 && withRetire && !retired && (r >> 32) % 4 == 0) {
                registry.setRetired(address(m), true);
                m.retire();
                retired = true;
            }
        }
        // drain: writes and executes until the queue is empty or the market froze
        for (uint256 k; k < 40; ++k) {
            (uint64 h, uint64 t) = m.queue();
            if (h == t && (!retired || m.status() == IMarket.Status.Frozen)) break;
            _tick1();
            pool.touch();
            _exec(m);
        }
        tEnd[block.timestamp] = pool.liveTick();
        uint256 retireTime = m.state().retireTime;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 j; j < logs.length; ++j) {
            Vm.Log memory l = logs[j];
            if (l.emitter != address(m) || l.topics.length == 0) continue;
            if (l.topics[0] == IMarket.Rebalanced.selector) {
                uint256 time = uint256(l.topics[1]);
                (,, int256 tickWad,,,,,) =
                    abi.decode(l.data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
                assertEq(tickWad, int256(tEnd[time]) * 1e18, "an applied reading is T_end of its time");
            } else if (l.topics[0] == IMarket.Executed.selector) {
                uint256 id = uint256(l.topics[1]);
                IMarket.Execution memory e = abi.decode(l.data, (IMarket.Execution));
                if (e.forced) continue;
                if (retired && ctOf[id] >= retireTime) continue;
                assertEq(
                    uint256(e.readingTime), _firstWriteAfter(ctOf[id]), "I8: a fill at the first write after its commit"
                );
                ++fillsChecked;
            }
        }
        assertTrue(_solvent(m));
    }

    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: ci.fuzz.runs = 300
    function testFuzz_growthMidQueueKeepsI8(uint256 seed) public {
        _run(seed, false);
    }

    /// forge-config: default.fuzz.runs = 1000
    /// forge-config: ci.fuzz.runs = 300
    function testFuzz_growthMidQueueKeepsI8AcrossRetire(uint256 seed) public {
        _run(seed, true);
    }

    /// A fixed schedule that exercises the raise for sure: four tickets wait, the ring grows from 4 to 9 slots while
    /// they do (with the bumping write landing between their pairs), and each fills on its own first write.
    function test_raiseWhileTicketsWaitKeepsEachOnItsOwnPair() public {
        _deployCore();
        pool = _newPool(0, 4);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        vm.recordLogs();
        uint256[4] memory ids;
        for (uint256 i; i < 4; ++i) {
            ids[i] = _mint(m, alice, i % 2 == 0 ? UP : DOWN, 0.01 ether);
            ctOf[ids[i]] = block.timestamp;
            if (i == 1) pool.increaseObservationCardinalityNext(9);
            _warp(1);
            pool.swap(int24(int256(40 * (i + 1))));
        }
        for (uint256 k; k < 6; ++k) {
            _tick1();
            pool.touch();
        }
        _exec(m);
        (uint64 h, uint64 t) = m.queue();
        assertEq(h, t, "all four filled");
        assertEq(pool.cardinality(), 9, "the ring grew mid-queue");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        for (uint256 j; j < logs.length; ++j) {
            Vm.Log memory l = logs[j];
            if (l.emitter != address(m) || l.topics[0] != IMarket.Executed.selector) continue;
            uint256 id = uint256(l.topics[1]);
            IMarket.Execution memory e = abi.decode(l.data, (IMarket.Execution));
            assertEq(uint256(e.readingTime), _firstWriteAfter(ctOf[id]), "its own first write");
            ++n;
        }
        assertEq(n, 4);
    }
}
