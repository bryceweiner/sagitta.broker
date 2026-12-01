// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Per-ticket Pool losses over random mixes of Lost, Ready and Pending tickets (fix round; O-8, I8, I14, V2F-17). On a
/// 4-8-slot ring, commits, writes (tick moves and touches), split-budget executes and pokes interleave at random, so the
/// queue holds lost, ready and pending tickets at once. After every call, against a model built from the pool's own
/// write history:
/// - each ReadingLost refund is of a ticket whose own anchor slot was overwritten by then (an intact anchor is never
///   refunded), with exactly one Refunded event per ticket;
/// - each Normal execution lands on the ticket's own maturing pair: readingTime is the first write after its anchor in
///   a later second, and the pair's newer write already existed (no Pending ticket fills);
/// - the market stays solvent. A final drain settles every ticket exactly once.
contract MarketLossMixTest is MarketFixture {
    struct Model {
        uint40 commitTime;
        uint16 anchor;
        uint256 anchorPos;
        uint8 settled;
    }

    V3PoolMock internal pool;
    IMarketApi internal m;
    uint256 internal rng;
    mapping(uint256 => Model) internal model;
    uint256 internal firstId;
    uint256 internal nextId;
    uint256 internal lostSeen;
    uint256 internal filledSeen;
    uint256 internal pendingSeen;

    function _rand(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    function testFuzz_perTicketLossOverLostReadyAndPendingMixes(uint256 seed) public {
        _mix(seed);
    }

    /// The walks are not vacuous: over 24 seeds they refund lost tickets, fill ready ones and leave pending ones.
    function test_lossMixReachesLostReadyAndPending() public {
        uint256 lost;
        uint256 filled;
        uint256 pending;
        for (uint256 seed; seed < 24; ++seed) {
            uint256 snap = vm.snapshotState();
            _mix(seed);
            (lost, filled, pending) = (lost + lostSeen, filled + filledSeen, pending + pendingSeen);
            vm.revertToState(snap);
        }
        assertGt(lost, 0, "lost tickets refunded");
        assertGt(filled, 0, "ready tickets filled");
        assertGt(pending, 0, "pending tickets waited");
    }

    function _mix(uint256 seed) internal {
        rng = seed;
        for (uint256 id = firstId; id < nextId; ++id) {
            delete model[id];
        }
        _deployCore();
        pool = _newPool(0, uint16(4 + _rand(5)));
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
        (, uint64 tail) = m.queue();
        firstId = tail;
        nextId = tail;
        int24 tick;
        uint256 steps = 30 + _rand(50);
        // outages: stretches with no execute or poke, so rings turn under waiting tickets
        bool outage;
        for (uint256 s; s < steps; ++s) {
            if (_rand(8) == 0) outage = !outage;
            uint256 r = _rand(10);
            if (outage && r >= 7) r = 6;
            if (r < 3) {
                _commit();
            } else if (r < 7) {
                _warp(1 + _rand(4));
                if (_rand(2) == 0) {
                    tick = tick + int24(int256(_rand(81))) - 40;
                    pool.swap(tick);
                }
                pool.touch();
            } else if (r < 9) {
                vm.recordLogs();
                vm.prank(keeper);
                m.execute(1 + _rand(3), keeper);
                _check(vm.getRecordedLogs());
                _notePending();
            } else {
                vm.recordLogs();
                vm.prank(carol);
                m.poke();
                _check(vm.getRecordedLogs());
                _notePending();
            }
            if (_rand(4) == 0) _warp(_rand(3));
        }
        // drain: fresh pairs and full executes settle everything still queued
        for (uint256 k; k < 40; ++k) {
            (uint64 head, uint64 t) = m.queue();
            if (head == t) break;
            _warp(1);
            pool.touch();
            _warp(1);
            pool.touch();
            vm.recordLogs();
            _exec(m);
            _check(vm.getRecordedLogs());
        }
        (uint64 h, uint64 tl) = m.queue();
        assertEq(h, tl, "drained");
        for (uint256 id = firstId; id < nextId; ++id) {
            assertEq(model[id].settled, 1, "every ticket settles exactly once");
        }
        IMarket.State memory st = m.state();
        assertEq(st.escrow, 0);
        assertEq(st.upEscrowShares + st.downEscrowShares, 0);
        assertTrue(_solvent(m));
    }

    /// A barrier left waiting on a pair the pool has not stored yet.
    function _notePending() internal {
        (uint64 head, uint64 tail) = m.queue();
        if (head == tail) return;
        IMarket.Work memory w = m.needsWork();
        if (!w.executable && !w.lost && !w.readingReady) ++pendingSeen;
    }

    function _commit() internal {
        address who = [alice, bob, carol][_rand(3)];
        IMarket.Side side = _rand(2) == 0 ? UP : DOWN;
        uint256 id;
        if (_rand(3) == 0 && _shares(m, side, who) > 1e15) {
            id = _redeem(m, who, side, _shares(m, side, who) / (2 + _rand(3)));
        } else {
            id = _mint(m, who, side, MIN_MINT + _rand(0.5 ether));
        }
        assertEq(id, nextId);
        (IMarket.Ticket memory t,) = m.ticket(id);
        model[id] = Model(t.commitTime, t.anchor, pool.writeCount() - 1, 0);
        ++nextId;
    }

    function _check(Vm.Log[] memory logs) internal {
        uint256 writes = pool.writeCount();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            bytes32 t0 = logs[i].topics[0];
            if (t0 != IMarket.Executed.selector && t0 != IMarket.Refunded.selector) continue;
            uint256 id = uint256(logs[i].topics[1]);
            Model storage md = model[id];
            assertEq(md.settled, 0, "one settlement per ticket");
            md.settled = 1;
            if (t0 == IMarket.Refunded.selector) {
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                if (why != IMarket.RefundReason.ReadingLost) continue;
                ++lostSeen;
                assertTrue(_anchorOverwritten(md, writes), "refunded ReadingLost with its own anchor intact");
            } else {
                IMarket.Execution memory e = abi.decode(logs[i].data, (IMarket.Execution));
                if (e.forced) continue;
                ++filledSeen;
                (bool found, uint256 aPos) = _ownPair(md, writes);
                assertTrue(found, "filled before its own pair was stored");
                assertEq(e.readingTime, pool.writeTimes(aPos), "filled on a reading other than its own pair's");
            }
        }
        assertTrue(_solvent(m));
    }

    /// The ticket's anchor slot was written again after the anchor write, by write number `writes`.
    function _anchorOverwritten(Model storage md, uint256 writes) internal view returns (bool) {
        for (uint256 q = md.anchorPos + 1; q < writes; ++q) {
            if (pool.writeIndices(q) == md.anchor) return true;
        }
        return false;
    }

    /// The ticket's own maturing pair in the write history: the first write after its anchor in a later second, and
    /// the write after it (both stored by write number `writes`).
    function _ownPair(Model storage md, uint256 writes) internal view returns (bool, uint256) {
        for (uint256 p = md.anchorPos + 1; p < writes; ++p) {
            if (pool.writeTimes(p) > md.commitTime) return (p + 1 < writes, p);
        }
        return (false, 0);
    }
}
