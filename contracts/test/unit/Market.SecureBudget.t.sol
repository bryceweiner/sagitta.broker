// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Fix round 2, item 1 (re-review: funds, oracle and quality lenses, Medium): `_secure` charged its MAX_SECURE budget
/// for every lost ticket, so three or more lost tickets ahead of a Ready barrier left that barrier unsecured, and a
/// reading stored before a commit could drop out of the committed ticket's path when a sole executor held back. Lost
/// tickets are a prefix of the queue, so one binary search now passes the whole lost run and only secured barriers
/// count. The reviewers' PoCs are inverted here (review2/funds3/SecureBudget.t.sol, review2/oracle3/
/// PoC.SecureExhaust.t.sol), the budget's size is pinned by the three-newly-Ready case, and a fuzz builds lost runs of
/// any length ahead of Ready and Pending barriers, snapshots right after a commit and checks that no executor or
/// poker schedule over the same writes changes any queued ticket's fill (I12, §0 (c)).
contract MarketSecureBudgetTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    function _setUp(uint16 card) internal {
        _deployCore();
        pool = _newPool(0, card);
        m = _listPool(pool, true);
        _openBoth(m, pool, 10 ether);
    }

    function _writes(uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            _warp(1);
            pool.touch();
        }
    }

    function _securedOf(uint256 id) internal view returns (uint256) {
        return uint256(vm.load(address(m), keccak256(abi.encode(id, uint256(12)))));
    }

    /// Refunded reason of ticket `id` in `logs`; -1 when it executed, -2 when it did neither.
    function _reason(Vm.Log[] memory logs, uint256 id) internal view returns (int256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            if (logs[i].topics[0] == IMarket.Executed.selector && uint256(logs[i].topics[1]) == id) return -1;
            if (logs[i].topics[0] == IMarket.Refunded.selector && uint256(logs[i].topics[1]) == id) {
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                return int256(uint256(uint8(why)));
            }
        }
        return -2;
    }

    // ───────────────────────────── funds lens: lost tickets ahead of R, then bob's U ─────────────────────────────

    /// `nLost` dust mints in one second (one anchor), then R, whose pair reads +50, then the ring overwrites the group's
    /// anchor (R's intact), then U (bob's full DOWN redeem) commits, and `prompt` decides whether a keeper executes
    /// before R's anchor goes.
    function _funds(uint256 nLost, bool prompt) internal returns (uint256 bobPayout, int256 rReason) {
        _setUp(8);
        uint256 bobShares = _shares(m, DOWN, bob);
        _warp(1);
        for (uint256 i; i < nLost; ++i) {
            _mint(m, carol, UP, 0.001 ether); // same second, same anchor k0
        }
        _warp(1);
        pool.swap(50); // w1 (index k0 + 1), tick -> +50
        uint256 r = _mint(m, carol, UP, 0.001 ether); // R: anchor w1; the group is Pending, nothing secured
        _writes(2); // w2, w3: R's pair (w2, w3) reads +50 and is Ready
        _warp(1);
        pool.swap(0); // w4, tick -> 0
        _writes(4); // w5..w8: w8 overwrites k0, so the group is Lost; R's anchor (k0 + 1) intact
        (IMarket.Ticket memory tr,) = m.ticket(r);
        (uint32 tsR,,,) = pool.observations(tr.anchor);
        assertLe(tsR, tr.commitTime, "R's anchor still intact at U's commit");

        uint256 u = _redeem(m, bob, DOWN, bobShares); // U secures R's Ready pair
        assertTrue(_securedOf(r) != 0, "U's commit secured R whatever the lost run's length");
        if (prompt) _exec(m);
        _writes(2); // w9 overwrites R's anchor; (w9, w10) is U's pair (= 0)
        uint256 b0 = bob.balance;
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bobPayout = bob.balance - b0;
        rReason = prompt ? int256(-1) : _reason(logs, r);
        assertEq(_reason(logs, u), -1, "U fills");
        assertTrue(_solvent(m));
    }

    function _fundsBoth(uint256 nLost) internal {
        uint256 snap = vm.snapshotState();
        (uint256 prompt,) = _funds(nLost, true);
        vm.revertToState(snap);
        (uint256 late, int256 rr) = _funds(nLost, false);
        assertEq(rr, -1, "R fills on its secured reading");
        assertEq(late, prompt, "U's exit does not depend on when anyone executes");
        assertGt(prompt, 9 ether);
    }

    /// The reviewer's control: two lost tickets ahead (already secured before the fix).
    function test_twoLostAheadSecuresR() public {
        _fundsBoth(2);
    }

    /// The reviewer's PoC inverted: with three lost tickets ahead, bob was paid 9.4464 ETH instead of 10.9091 ETH when
    /// the sole executor held back. Now both schedules pay the prompt amount.
    function test_threeLostAheadNoLongerExhaustTheBudget() public {
        _fundsBoth(3);
    }

    /// Any length of lost run is one jump.
    function test_longLostRunsAheadStillSecureR() public {
        _fundsBoth(4);
        _fundsBoth(7);
        _fundsBoth(24);
    }

    /// The reviewer's wide variant: six lost tickets, then R commits after the loss (its commit used to spend the
    /// budget on T1..T3), R's pair is stored, then bob's U commits (it used to spend the budget on T4..T6). U's commit
    /// now secures R, five writes before R's anchor goes.
    function _wide(bool prompt) internal returns (uint256 bobPayout, int256 rReason, int256 uReason) {
        _setUp(8);
        uint256 bobShares = _shares(m, DOWN, bob);
        _warp(1);
        for (uint256 i; i < 6; ++i) {
            _mint(m, carol, UP, 0.001 ether);
        }
        _writes(8); // the group's anchor is overwritten: all six Lost
        uint256 r = _mint(m, carol, UP, 0.001 ether); // R, anchor = index k0
        _warp(1);
        pool.swap(50); // R's a
        _warp(1);
        pool.touch(); // R's b: R Ready, reading +50
        _warp(1);
        pool.swap(0);
        _warp(1);
        uint256 u = _redeem(m, bob, DOWN, bobShares); // U: R Ready, and secured
        assertTrue(_securedOf(r) != 0, "U secured R past six lost tickets");
        if (prompt) _exec(m);
        _writes(5); // R's anchor is overwritten; U's pair is stored and U's anchor intact
        uint256 b0 = bob.balance;
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bobPayout = bob.balance - b0;
        rReason = prompt ? int256(-1) : _reason(logs, r);
        uReason = _reason(logs, u);
        assertTrue(_solvent(m));
    }

    function test_sixLostAheadReadyBarrierSecuredAcrossCommits() public {
        uint256 snap = vm.snapshotState();
        (uint256 prompt,, int256 u1) = _wide(true);
        vm.revertToState(snap);
        (uint256 late, int256 rr, int256 u2) = _wide(false);
        assertEq(u1, -1);
        assertEq(u2, -1, "U fills on its own pair");
        assertEq(rr, -1, "R fills on its secured reading");
        assertEq(late, prompt, "U's exit does not depend on when anyone executes");
    }

    // ───────────────────────────── oracle lens: G4 behind lost G1..Gn, then Y ─────────────────────────────

    /// `lostAhead` dust tickets at anchor k (second c), then G4 (anchor k + 1, second c + 1), whose pair reads +50,
    /// then the ring turns until k is overwritten. Returns G4's id.
    function _stage(uint256 lostAhead) internal returns (uint256 g4) {
        _warp(1);
        for (uint256 i; i < lostAhead; ++i) {
            _mint(m, carol, UP, 0.001 ether);
        }
        _writes(1); // k + 1 at c + 1, tick 0: the lost group's a
        g4 = _mint(m, carol, UP, 0.001 ether); // anchor k + 1, ct c + 1: the next barrier
        _warp(1);
        pool.swap(50); // k + 2: the group's b and G4's a; T_end = +50
        _writes(1); // k + 3: G4's b. G4's reading +50 is stored.
        _warp(1);
        pool.swap(0); // k + 4, back to 0
        _writes(4); // k + 8 == k: the lost group's anchor is overwritten; G4's anchor and pair intact
    }

    function _bothSchedules(uint256 lostAhead) internal returns (uint256 prompt, uint256 lazy) {
        _setUp(8);
        uint256 g4 = _stage(lostAhead);
        (IMarket.Ticket memory tg4,) = m.ticket(g4);
        (uint32 tsAnchor,,,) = pool.observations(tg4.anchor);
        assertLe(tsAnchor, tg4.commitTime, "G4's anchor intact");
        _warp(1);
        _redeem(m, alice, UP, _shares(m, UP, alice)); // Y: committed while G4's pair is stored (Ready)
        assertTrue(_securedOf(g4) != 0, "Y's commit secured G4");
        uint256 snap = vm.snapshotState();
        uint256 a0 = alice.balance;
        _exec(m); // the lost group refunds; G4 fills at +50; Y pending
        _writes(2); // Y's pair
        _exec(m);
        prompt = alice.balance - a0;
        vm.revertToState(snap);
        a0 = alice.balance;
        _writes(2); // overwrites G4's anchor first
        _exec(m);
        lazy = alice.balance - a0;
    }

    /// The reviewer's PoC inverted: the lazy schedule used to skip G4's +50 reading and pay Y 18.3% more.
    function test_threeLostAheadOfG4LeaveYsExitIndependentOfTiming() public {
        (uint256 prompt, uint256 lazy) = _bothSchedules(3);
        assertGt(prompt, 0);
        assertEq(lazy, prompt, "secured: the same path whoever executes when");
    }

    function test_twoAndManyLostAheadOfG4() public {
        uint256 snap = vm.snapshotState();
        (uint256 p2, uint256 l2) = _bothSchedules(2);
        assertEq(l2, p2);
        vm.revertToState(snap);
        (uint256 p9, uint256 l9) = _bothSchedules(9);
        assertEq(l9, p9);
    }

    /// The budget's size (MAX_SECURE NatSpec, core.md §5.2): three barriers can become newly Ready at one commit with
    /// no loss at all. s0 commits at c0; write a lands at c0 + 1 and s1 commits after it (the next barrier); s2 commits
    /// at c0 + 2 before that second's write b (the barrier after s1). One later commit then secures all three, so a
    /// budget of two would leave s2's reading to an executor's timing.
    function test_threeNewlyReadyBarriersAtOneCommitWithoutLoss() public {
        _setUp(64);
        _warp(1);
        uint256 s0 = _mint(m, carol, UP, 0.001 ether); // anchor k
        _writes(1); // a at c0 + 1
        uint256 s1 = _mint(m, carol, UP, 0.001 ether); // ct c0 + 1 >= a.ts: the next barrier
        _warp(1);
        uint256 s2 = _mint(m, carol, UP, 0.001 ether); // ct c0 + 2, committed before b's write
        pool.touch(); // b at c0 + 2
        _writes(3);
        assertEq(_securedOf(s0) | _securedOf(s1) | _securedOf(s2), 0, "nothing secured yet: each commit found Pending");
        _warp(1);
        _mint(m, bob, DOWN, 0.001 ether); // secures s0, s1 and s2
        assertTrue(_securedOf(s0) != 0 && _securedOf(s1) != 0 && _securedOf(s2) != 0, "three newly Ready");
    }

    /// One jump over a long lost run: the commit's gas is the jump's log2 search, not a walk, and it secures what is
    /// behind the run.
    function test_longLostRunCostsOneSearch() public {
        _setUp(8);
        _warp(1);
        for (uint256 i; i < 200; ++i) {
            _mint(m, carol, UP, 0.001 ether);
        }
        _writes(1);
        uint256 r = _mint(m, carol, UP, 0.001 ether);
        _writes(2); // R Ready
        _writes(5); // the eighth write after the run's anchor overwrites it; R's anchor intact
        vm.prank(bob);
        uint256 g = gasleft();
        m.commitMint{value: 0.001 ether}(DOWN, bob, address(0), address(0));
        g -= gasleft();
        assertTrue(_securedOf(r) != 0, "R secured behind 200 lost tickets");
        emit log_named_uint("commit gas behind 200 lost tickets", g);
        assertLt(g, 200_000, "a log2 search over the run, not a walk");
        // the run still refunds ticket by ticket in the advance, each on its own anchor
        vm.recordLogs();
        vm.prank(keeper);
        m.execute(64, keeper);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(_reason(logs, 4), int256(uint256(uint8(IMarket.RefundReason.ReadingLost))));
    }

    // ───────────────────────────── the fuzz: lost runs of any length, then any schedule ─────────────────────────────

    struct Tk {
        uint40 commitTime;
        uint256 anchorPos;
    }

    struct Outcome {
        bool executed;
        bool refunded;
        IMarket.RefundReason reason;
        bytes32 execution;
    }

    uint256 internal rng;
    uint256 internal writeRng;
    mapping(uint256 => Tk) internal tk;
    uint256 internal nextId;
    uint256 internal lostRunsSeen;
    uint256 internal windowedSeen;
    uint256 internal comparedSeen;
    // the Sunset variant (fix round 3): retire() at a random step of the history
    bool internal sunsetMode;
    bool internal retired;
    uint256 internal retireTime;
    uint256 internal latchTime;
    uint256 internal latchPos;
    uint256 internal postLatchCompared;
    uint256 internal relatchesSeen;
    bool internal freezeFixed;

    function _rand(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    function _wrand(uint256 n) internal returns (uint256) {
        writeRng = uint256(keccak256(abi.encode(writeRng)));
        return writeRng % n;
    }

    function _commit(uint256 value) internal returns (uint256 id) {
        if (retired) return _sunsetCommit();
        address who = [alice, bob, carol][_rand(3)];
        IMarket.Side side = _rand(2) == 0 ? UP : DOWN;
        bool redeemed;
        if (_rand(3) == 0 && _shares(m, side, who) > 1e15) {
            uint256 sh = _shares(m, side, who) / (1 + _rand(3));
            vm.prank(who);
            try m.commitRedeem(side, sh, who, address(0)) returns (uint256 i) {
                (id, redeemed) = (i, true);
            } catch {} // BelowMinimum on a drained side
        }
        if (!redeemed) id = _mint(m, who, side, value);
        assertEq(id, nextId++);
        (IMarket.Ticket memory t,) = m.ticket(id);
        tk[id] = Tk(t.commitTime, pool.writeCount() - 1);
    }

    /// Sunset: only redeems commit (a quarter or less of some holder's side, so holders last), recorded like any;
    /// type(uint256).max when no holder has shares left outside custody (the last commit then stands in for X).
    function _sunsetCommit() internal returns (uint256 id) {
        uint256 start = _rand(6);
        for (uint256 j; j < 6; ++j) {
            uint256 k = (start + j) % 6;
            address who = [alice, bob, carol][k % 3];
            IMarket.Side side = k < 3 ? UP : DOWN;
            if (_shares(m, side, who) <= 1e15) continue;
            uint256 sh = _shares(m, side, who) / (4 + _rand(4));
            vm.prank(who);
            id = m.commitRedeem(side, sh, who, address(0));
            assertEq(id, nextId++);
            (IMarket.Ticket memory t,) = m.ticket(id);
            tk[id] = Tk(t.commitTime, pool.writeCount() - 1);
            return id;
        }
        return type(uint256).max;
    }

    /// A random shared history on a 4-8-slot ring: same-second bursts of 1-12 tickets (lost runs of any length once
    /// the ring turns), writes, outages with nobody executing, split executes and pokes; it ends on a commit. In the
    /// Sunset variant the Registry retires the market at a random step (sometimes in a burst's own second) and every
    /// later commit is a redeem.
    function _history() internal {
        _setUp(uint16(4 + _rand(5)));
        (, uint64 tail) = m.queue();
        nextId = tail;
        int24 tick;
        bool outage;
        uint256 steps = 12 + _rand(30);
        uint256 retireAt = sunsetMode ? steps / 4 + _rand(steps / 2) : type(uint256).max;
        if (sunsetMode) vm.recordLogs();
        for (uint256 s; s < steps; ++s) {
            if (s == retireAt) {
                if (_rand(2) == 0) _warp(1);
                registry.setRetired(address(m), true);
                m.retire();
                (retired, retireTime, latchTime, latchPos) =
                (true, block.timestamp, block.timestamp, pool.writeCount() - 1);
            }
            if (_rand(5) == 0) outage = !outage;
            uint256 r = _rand(10);
            if (outage && r >= 7) r = 6;
            if (r < 3) {
                uint256 burst = 1 + _rand(_rand(3) == 0 ? 12 : 3);
                for (uint256 i; i < burst; ++i) {
                    _commit(MIN_MINT + _rand(0.05 ether));
                    // a write inside the burst's second splits its anchors
                    if (_rand(6) == 0) pool.touch();
                }
            } else if (r < 7) {
                _warp(1 + _rand(3));
                if (_rand(2) == 0) {
                    tick = tick + int24(int256(_rand(121))) - 60;
                    pool.swap(tick);
                }
                pool.touch();
            } else if (r < 9) {
                vm.prank(keeper);
                m.execute(1 + _rand(4), keeper);
            } else {
                vm.prank(carol);
                m.poke();
            }
            if (_rand(4) == 0) _warp(1);
        }
        _warp(1);
        _commit(MIN_MINT + _rand(1 ether)); // X: the snapshot is right after it
        if (sunsetMode) _lastLatch(vm.getRecordedLogs());
    }

    /// The retire barrier as of the snapshot: the latch, or the last re-latch an advance made in the history (its time
    /// and anchor from Relatched; its write position is found in the pool's own history by that anchor).
    function _lastLatch(Vm.Log[] memory logs) internal {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Relatched.selector) continue;
            (uint40 t, uint16 k) = abi.decode(logs[i].data, (uint40, uint16));
            uint256 p = pool.writeCount();
            while (p > 0 && (pool.writeTimes(p - 1) > t || pool.writeIndices(p - 1) != k)) --p;
            assertGt(p, 0, "the re-latch anchor is a write in the history");
            assertEq(pool.writeTimes(p - 1) <= t, true);
            (latchTime, latchPos) = (t, p - 1);
        }
    }

    /// Whether every post-latch ticket's frozen NAV was fixed at the snapshot (called there), from the pool's write
    /// history alone: the freeze pair of the current latch was stored by the last commit and its anchor not yet
    /// overwritten, so that commit secured it (or the market had already frozen).
    function _freezeFixed(uint256 x) internal view returns (bool) {
        if (m.status() == IMarket.Status.Frozen) return true;
        if (!retired) return true;
        uint256 n = tk[x].anchorPos;
        uint256 a = latchPos + 1;
        while (a <= n && pool.writeTimes(a) <= latchTime) ++a;
        if (a + 1 > n) return false; // the pair's newer write was not stored at X
        uint16 slot = pool.writeIndices(latchPos);
        for (uint256 q = latchPos + 1; q <= n; ++q) {
            if (pool.writeIndices(q) == slot) return false; // the anchor was overwritten before X
        }
        return true;
    }

    /// Executes until the queue is empty or nothing more can settle now.
    function _drain() internal {
        for (uint256 k; k < 16; ++k) {
            (uint64 h0, uint64 t0) = m.queue();
            if (h0 == t0) return;
            _exec(m);
            (uint64 h1,) = m.queue();
            if (h1 == h0) return;
        }
    }

    /// The writes after the snapshot: the same in every schedule (their own rng), interleaved with schedule `kind`'s
    /// executes and pokes. 0: a full drain after every write (eager). 1: random small budgets and pokes. 2: a sole
    /// executor who stays away until a write of its choosing (`hold`), then drains after every write.
    function _after(uint256 kind, uint256 nWrites, uint256 wseed, uint256 hold) internal {
        writeRng = wseed;
        int24 tick = int24(int256(_wrand(201))) - 100;
        for (uint256 j; j < nWrites; ++j) {
            _warp(1 + _wrand(3));
            if (_wrand(2) == 0) {
                tick = tick + int24(int256(_wrand(161))) - 80;
                pool.swap(tick);
            }
            pool.touch();
            if (kind == 0 || (kind == 2 && j >= hold)) {
                _drain();
            } else if (kind == 1) {
                uint256 r = _rand(4);
                if (r == 0) {
                    vm.prank(keeper);
                    m.execute(1 + _rand(3), keeper);
                } else if (r == 1) {
                    vm.prank(carol);
                    m.poke();
                }
            }
        }
        _drain();
        // Sunset: a re-latch made late needs two more writes before its pair can freeze the market (an execute does
        // it with the queue empty too); only tickets in the window, whose frozen NAV was not fixed at the snapshot,
        // can still be waiting here
        for (uint256 k; sunsetMode && k < 4; ++k) {
            (uint64 h, uint64 t) = m.queue();
            if (h == t && m.status() == IMarket.Status.Frozen) break;
            _exec(m);
            _warp(1);
            pool.touch();
            _drain();
        }
        if (sunsetMode) _exec(m);
    }

    function _outcomes(Vm.Log[] memory logs) internal view returns (Outcome[] memory out) {
        out = new Outcome[](nextId);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            bytes32 topic = logs[i].topics[0];
            uint256 id = topic == IMarket.Executed.selector || topic == IMarket.Refunded.selector
                ? uint256(logs[i].topics[1])
                : type(uint256).max;
            if (id >= nextId) continue;
            if (topic == IMarket.Executed.selector) {
                out[id].executed = true;
                out[id].execution = keccak256(logs[i].data);
            } else {
                (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                out[id].refunded = true;
                out[id].reason = why;
            }
        }
    }

    function _lost(Outcome memory o) internal pure returns (bool) {
        return o.refunded && o.reason == IMarket.RefundReason.ReadingLost;
    }

    /// The write-history position of ticket i's maturing pair's newer write: one past the first write after its
    /// anchor in a later second (type(uint256).max while that write is not in the history).
    function _pairEnd(uint256 i) internal view returns (uint256) {
        uint256 n = pool.writeCount();
        for (uint256 p = tk[i].anchorPos + 1; p < n; ++p) {
            if (pool.writeTimes(p) > tk[i].commitTime) return p + 1;
        }
        return type(uint256).max;
    }

    /// I12's one exception for ticket j: a ticket ahead of it, lost in `o` but not in the eager schedule `e`, whose pair
    /// was not stored yet at j's commit (from the pool's own write history, not from the Market's state).
    function _inWindow(Outcome[] memory e, Outcome[] memory o, uint256 j) internal view returns (bool) {
        for (uint256 i; i < j; ++i) {
            if (_lost(o[i]) && !_lost(e[i]) && _pairEnd(i) > tk[j].anchorPos) return true;
        }
        return false;
    }

    function _compare(Outcome[] memory e, Outcome[] memory o, uint256 fromId) internal {
        bool fixed_ = freezeFixed;
        for (uint256 id = fromId; id < nextId; ++id) {
            Outcome memory x = e[id];
            Outcome memory y = o[id];
            bool post = retired && tk[id].commitTime >= retireTime;
            if (post && !fixed_) {
                ++windowedSeen;
                continue;
            }
            assertTrue(x.executed || x.refunded, "eager: every queued ticket settles");
            assertTrue(y.executed || y.refunded, "every queued ticket settles");
            if (_lost(x)) {
                assertTrue(_lost(y), "a lazier schedule never fills what the eager one lost");
                continue;
            }
            if (_lost(y)) continue; // its own anchor went first: a whole refund
            if (_inWindow(e, o, id)) {
                ++windowedSeen;
                continue;
            }
            ++comparedSeen;
            if (post) ++postLatchCompared;
            assertEq(y.executed, x.executed, "settled differently");
            assertEq(y.execution, x.execution, "a schedule changed a ticket's fill");
            assertEq(uint8(y.reason), uint8(x.reason), "a different refund");
        }
    }

    function _run(uint256 seed) internal {
        rng = seed;
        _history();
        (uint64 head,) = m.queue();
        // a lost run ahead of something intact at the snapshot is what the fuzz is for: count it
        if (head < nextId && V3OracleLostProbe.lost(pool, tk[head].commitTime, m, head)) ++lostRunsSeen;
        uint256 nWrites = 2 * pool.cardinality() + 2 + _rand(12);
        uint256 wseed = _rand(type(uint256).max);
        uint256 hold = _rand(pool.cardinality() + 3);
        freezeFixed = _freezeFixed(nextId - 1);
        uint256 snap = vm.snapshotState();
        vm.recordLogs();
        _after(0, nWrites, wseed, 0);
        Vm.Log[] memory eagerLogs = vm.getRecordedLogs();
        _assertFreezeAfterLatch(eagerLogs);
        Outcome[] memory e = _outcomes(eagerLogs);
        for (uint256 kind = 1; kind <= 2; ++kind) {
            vm.revertToState(snap);
            vm.recordLogs();
            _after(kind, nWrites, wseed, hold);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            for (uint256 i; i < logs.length; ++i) {
                if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Relatched.selector) ++relatchesSeen;
            }
            _assertFreezeAfterLatch(logs);
            _compare(e, _outcomes(logs), head);
            assertTrue(_solvent(m));
            if (sunsetMode) assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen), "every schedule freezes");
        }
    }

    /// In every schedule a Retired freeze is the application of a reading whose older write comes after the barrier in
    /// effect (the latch, or the last re-latch): never a freeze with no reading, which forgave the move since the last
    /// applied one (the round-2 rule for a lost freeze pair; this check fails on it).
    function _assertFreezeAfterLatch(Vm.Log[] memory logs) internal view {
        if (!retired) return;
        uint256 latch = latchTime;
        bytes32 prev;
        uint256 prevTime;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            bytes32 topic = logs[i].topics[0];
            if (topic == IMarket.Relatched.selector) {
                (uint40 t,) = abi.decode(logs[i].data, (uint40, uint16));
                latch = t;
            } else if (topic == IMarket.Frozen.selector) {
                (IMarket.FreezeReason why,,) = abi.decode(logs[i].data, (IMarket.FreezeReason, uint256, uint256));
                if (why == IMarket.FreezeReason.Retired) {
                    assertEq(prev, IMarket.Rebalanced.selector, "a Retired freeze applies a reading");
                    assertGt(prevTime, latch, "from writes after the latch or its re-latch");
                }
            }
            prev = topic;
            if (topic == IMarket.Rebalanced.selector) prevTime = uint256(logs[i].topics[1]);
        }
    }

    /// Any number of lost tickets ahead of Ready and Pending ones, then no executor or poker ordering changes any
    /// queued ticket's fill: the same execution, a whole refund for its own lost anchor, or I12's window.
    function testFuzz_noScheduleChangesAFillBehindLostRuns(uint256 seed) public {
        _run(seed);
    }

    /// Fix round 3 (re-review oracle Medium): the same over a retire at a random moment against the same actors. Every
    /// post-latch ticket fills at the frozen NAV; once the freeze pair of the current latch is stored before the last
    /// commit, no executor or poker ordering, outage or lap of the ring changes any of those fills (the commit secured
    /// it), and pre-latch tickets keep the Active rule. A lost freeze pair re-latches instead of forgiving the move.
    function testFuzz_noScheduleChangesAFillAcrossRetire(uint256 seed) public {
        sunsetMode = true;
        _run(seed);
    }

    /// The Sunset fuzz is not vacuous: over 32 seeds it compares post-latch fills and sees re-latches.
    function test_sunsetFuzzComparesPostLatchFillsAndRelatches() public {
        uint256 post;
        uint256 relatches;
        for (uint256 seed; seed < 32; ++seed) {
            uint256 snap = vm.snapshotState();
            sunsetMode = true;
            _run(seed);
            (post, relatches) = (post + postLatchCompared, relatches + relatchesSeen);
            vm.revertToState(snap);
        }
        assertGt(post, 30, "post-latch fills compared across schedules");
        assertGt(relatches, 0, "a lazier schedule lost a freeze pair and re-latched");
    }

    /// The fuzz is not vacuous: over 32 seeds it snapshots behind lost tickets and compares many fills.
    function test_secureFuzzReachesLostRunsAndComparesFills() public {
        uint256 lost;
        uint256 compared;
        for (uint256 seed; seed < 32; ++seed) {
            uint256 snap = vm.snapshotState();
            _run(seed);
            (lost, compared) = (lost + lostRunsSeen, compared + comparedSeen);
            vm.revertToState(snap);
        }
        assertGt(lost, 3, "snapshots with a lost ticket at the head");
        assertGt(compared, 50, "fills compared across schedules");
    }
}

/// The head-is-lost probe for the fuzz's coverage count (V3Oracle.lost's rule on the ticket's stored anchor).
library V3OracleLostProbe {
    function lost(V3PoolMock pool, uint40 commitTime, IMarketApi m, uint256 id) internal view returns (bool) {
        (IMarket.Ticket memory t,) = m.ticket(id);
        (uint32 ts,,,) = pool.observations(t.anchor);
        return ts > commitTime;
    }
}
