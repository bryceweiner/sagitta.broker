// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// No caller-chosen NAV (core.md v2 §0 (c), I12, I19; V2F-12, V2F-17). Two identical markets see the same stored
/// writes (or rounds) and the same commits, at the same times. After the last commit, market A is executed after
/// every write and market B on a fuzzed schedule: random gaps, random budgets, pokes, executes, pauses and a sunset.
/// Every ticket must settle in B exactly as in A (same shares, gross, fee, net, NAV and pots after it), or be refunded
/// whole in B because its own anchor was lost (per ticket, O-8). Pool rings have 4-8 slots, so B loses readings
/// often. Commits secure the pairs already stored, so the one exception is I12's stated window: a ticket ahead that
/// was still Pending at this ticket's commit (its anchor at most two writes earlier) can be lost while this one fills.
contract MarketScheduleTest is MarketFixture {
    struct Outcome {
        bool executed;
        bool refunded;
        IMarket.RefundReason reason;
        bytes32 execution;
    }

    uint256 internal rng;
    /// @dev Pool: each ticket's anchor, as a position in the pool's write history (writeCount - 1 at commit).
    mapping(uint256 => uint256) internal anchorPos;
    uint256 internal windowed;

    function setUp() public {
        _deployCore();
    }

    function _rand(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    // ───────────────────────────── Pool ─────────────────────────────

    function testFuzz_poolTicketNavIndependentOfSchedule(uint256 seed) public {
        rng = seed;
        uint16 card = uint16(4 + _rand(5));
        V3PoolMock pa = _newPool(0, card);
        V3PoolMock pb = _newPool(0, card);
        IMarketApi a = _listPool(pa, true);
        IMarketApi b = _listPool(pb, true);
        // shared history: both sides live in both markets
        _bothMint(a, b, alice, UP, 1 ether);
        _bothMint(a, b, bob, DOWN, 1 ether);
        _bothPair(pa, pb, 0);
        _exec(a);
        _exec(b);
        // shared commits, interleaved with shared writes
        uint256 n = 1 + _rand(6);
        int24 tick;
        for (uint256 i; i < n; ++i) {
            uint256 id = _commitBoth(a, b, i);
            anchorPos[id] = pb.writeCount() - 1;
            if (_rand(2) == 0) {
                tick = _nextTick(tick);
                _bothWrite(pa, pb, tick);
            }
        }
        // divergent schedules over the same writes
        vm.recordLogs();
        uint256 writes = 2 * n + 4 + _rand(24);
        bool paused;
        for (uint256 j; j < writes; ++j) {
            tick = _nextTick(tick);
            _bothWrite(pa, pb, tick);
            _exec(a);
            uint256 r = _rand(8);
            if (r == 0) {
                vm.prank(keeper);
                b.execute(1 + _rand(3), keeper);
            } else if (r == 1) {
                vm.prank(carol);
                b.poke();
            } else if (r == 2) {
                paused = !paused;
                registry.setClosed(address(b), paused);
            }
        }
        _exec(a);
        _exec(b);
        _exec(b);
        _compare(vm.getRecordedLogs(), address(a), address(b), true);
    }

    /// I19 with a sunset: retire() and pauses at random moments after the commits change no queued ticket, on a
    /// ring large enough that nothing is lost.
    function testFuzz_ticketOutcomeIndependentOfAdmin(uint256 seed) public {
        rng = seed;
        V3PoolMock pa = _newPool(0, 64);
        V3PoolMock pb = _newPool(0, 64);
        IMarketApi a = _listPool(pa, true);
        IMarketApi b = _listPool(pb, true);
        _bothMint(a, b, alice, UP, 1 ether);
        _bothMint(a, b, bob, DOWN, 1 ether);
        _bothPair(pa, pb, 0);
        _exec(a);
        _exec(b);
        uint256 n = 1 + _rand(6);
        int24 tick;
        for (uint256 i; i < n; ++i) {
            _commitBoth(a, b, i);
            if (_rand(2) == 0) {
                tick = _nextTick(tick);
                _bothWrite(pa, pb, tick);
            }
        }
        vm.recordLogs();
        uint256 writes = 2 * n + 4 + _rand(12);
        uint256 retireAt = _rand(writes);
        for (uint256 j; j < writes; ++j) {
            tick = _nextTick(tick);
            _bothWrite(pa, pb, tick);
            if (_rand(2) == 0) _exec(a);
            if (_rand(3) == 0) registry.setClosed(address(b), _rand(2) == 0);
            if (j == retireAt) {
                registry.setRetired(address(b), true);
                b.retire();
            }
            if (_rand(3) == 0) _exec(b);
        }
        _exec(a);
        _exec(b);
        _compare(vm.getRecordedLogs(), address(a), address(b), false);
    }

    // ───────────────────────────── Feed ─────────────────────────────

    /// Feed: rounds apply once and in order whoever calls, and nothing is ever lost, so every ticket settles alike.
    function testFuzz_feedTicketNavIndependentOfSchedule(uint256 seed) public {
        rng = seed;
        (MockChainlinkProxy xa, MockAggregator ga) = _newFeed(2_000e8);
        (MockChainlinkProxy xb, MockAggregator gb) = _newFeed(2_000e8);
        IMarketApi a = _listFeed(xa, IMarket.FeedClass.Crypto);
        IMarketApi b = _listFeed(xb, IMarket.FeedClass.Crypto);
        uint256 round = 1;
        int256 price = 2_000e8;
        _bothMint(a, b, alice, UP, 1 ether);
        _bothMint(a, b, bob, DOWN, 1 ether);
        _warp(61);
        price += 1e6;
        round = _bothRound(ga, gb, round, price);
        _exec(a);
        _exec(b);
        uint256 n = 1 + _rand(6);
        for (uint256 i; i < n; ++i) {
            _commitBoth(a, b, i);
            if (_rand(2) == 0) {
                _warp(1 + _rand(90));
                price = _nextPrice(price);
                round = _bothRound(ga, gb, round, price);
            }
        }
        vm.recordLogs();
        uint256 rounds = n + 3 + _rand(40);
        for (uint256 j; j < rounds; ++j) {
            _warp(1 + _rand(120));
            price = _nextPrice(price);
            round = _bothRound(ga, gb, round, price);
            _exec(a);
            if (_rand(5) == 0) {
                vm.prank(keeper);
                b.execute(1 + _rand(2), keeper);
            }
        }
        _warp(200);
        price = _nextPrice(price);
        round = _bothRound(ga, gb, round, price);
        for (uint256 k; k < 4; ++k) {
            _exec(a);
            _exec(b);
        }
        _compare(vm.getRecordedLogs(), address(a), address(b), false);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _commitBoth(IMarketApi a, IMarketApi b, uint256 i) internal returns (uint256 id) {
        address who = [alice, bob, carol][_rand(3)];
        IMarket.Side side = _rand(2) == 0 ? UP : DOWN;
        if (_rand(3) == 0 && _shares(a, side, who) > 1e15) {
            uint256 sh = _shares(a, side, who) / (2 + _rand(3));
            id = _redeem(a, who, side, sh);
            _redeem(b, who, side, sh);
        } else {
            uint256 value = MIN_MINT + _rand(2 ether) + i;
            id = _mint(a, who, side, value);
            _mint(b, who, side, value);
        }
        if (_rand(2) == 0) _warp(1 + _rand(30));
    }

    function _bothMint(IMarketApi a, IMarketApi b, address who, IMarket.Side side, uint256 value) internal {
        _mint(a, who, side, value);
        _mint(b, who, side, value);
    }

    function _bothWrite(V3PoolMock pa, V3PoolMock pb, int24 tick) internal {
        _warp(1 + _rand(20));
        pa.swap(tick);
        pa.touch();
        pb.swap(tick);
        pb.touch();
    }

    function _bothPair(V3PoolMock pa, V3PoolMock pb, int24 tick) internal {
        _warp(1);
        pa.swap(tick);
        pa.touch();
        pb.swap(tick);
        pb.touch();
        _warp(1);
        pa.touch();
        pb.touch();
    }

    function _bothRound(MockAggregator ga, MockAggregator gb, uint256 round, int256 price) internal returns (uint256) {
        ++round;
        ga.setRound(round, price, block.timestamp, block.timestamp);
        gb.setRound(round, price, block.timestamp, block.timestamp);
        return round;
    }

    function _nextTick(int24 t) internal returns (int24) {
        return t + int24(int256(_rand(121))) - 60;
    }

    function _nextPrice(int256 p) internal returns (int256) {
        // ±0.6%, sometimes held (a repeat) or a step (2:1)
        uint256 r = _rand(20);
        if (r == 0) return p;
        if (r == 1) return p / 2;
        return p + p * (int256(_rand(121)) - 60) / 10_000;
    }

    /// Every ticket settled in A (executed eagerly) settles identically in B, or B refunded it whole for its own lost
    /// anchor (Pool only, `lossAllowed`). A loss inside the shared history is lost in both. A Pool ticket may settle
    /// otherwise only inside I12's window: B lost a ticket ahead of it that A filled, whose anchor is at most two writes
    /// before this ticket's (still Pending at this commit, so no commit could secure it).
    function _compare(Vm.Log[] memory logs, address a, address b, bool lossAllowed) internal {
        Outcome[] memory oa = _outcomes(logs, a);
        Outcome[] memory ob = _outcomes(logs, b);
        uint256 compared;
        for (uint256 id; id < oa.length; ++id) {
            Outcome memory x = oa[id];
            Outcome memory y = ob[id];
            if (!x.executed && !x.refunded) continue;
            assertTrue(y.executed || y.refunded, "a ticket A settled is still pending in B");
            ++compared;
            bool xLost = x.refunded && x.reason == IMarket.RefundReason.ReadingLost;
            bool yLost = y.refunded && y.reason == IMarket.RefundReason.ReadingLost;
            if (xLost || yLost) {
                assertTrue(lossAllowed, "a ticket was lost where nothing can be");
                // the lazier schedule can only lose more, never execute what the eager one lost
                assertTrue(yLost, "B executed a ticket A lost");
                continue;
            }
            if (lossAllowed && _inWindow(oa, ob, id)) {
                ++windowed;
                continue;
            }
            assertEq(y.executed, x.executed, "settled differently");
            assertEq(y.execution, x.execution, "a different execution");
            assertEq(uint8(y.reason), uint8(x.reason), "a different refund");
        }
        assertGt(compared, 0);
    }

    /// Some ticket ahead of `id` that A did not lose was lost in B, with its anchor at most two writes before id's.
    function _inWindow(Outcome[] memory oa, Outcome[] memory ob, uint256 id) internal view returns (bool) {
        for (uint256 j; j < id; ++j) {
            bool lostOnlyInB = ob[j].refunded && ob[j].reason == IMarket.RefundReason.ReadingLost
                && !(oa[j].refunded && oa[j].reason == IMarket.RefundReason.ReadingLost);
            if (lostOnlyInB && anchorPos[id] <= anchorPos[j] + 2) return true;
        }
        return false;
    }

    function _outcomes(Vm.Log[] memory logs, address market) internal pure returns (Outcome[] memory out) {
        out = new Outcome[](64);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != market) continue;
            bytes32 topic = logs[i].topics[0];
            if (topic == IMarket.Executed.selector) {
                uint256 id = uint256(logs[i].topics[1]);
                IMarket.Execution memory e = abi.decode(logs[i].data, (IMarket.Execution));
                // the reading time differs only by when an idle market last read; the rest is the settlement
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
}
