// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {V3Oracle} from "../../src/core/lib/V3Oracle.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";

/// @notice External wrappers, so tests can read across a frame and count the pool calls.
contract V3OracleReader {
    function newest(address pool) external view returns (bool, uint32, uint32, int256, uint16) {
        return V3Oracle.newest(pool);
    }

    function anchor(address pool) external view returns (uint16) {
        return V3Oracle.anchor(pool);
    }

    function maturing(address pool, uint256 commitTime, uint16 k)
        external
        view
        returns (V3Oracle.Status, uint32, uint32, int256)
    {
        return V3Oracle.maturing(pool, commitTime, k);
    }
}

/// core.md v2 §4.1-§4.2 and §10's V3Oracle suite (I8, I13, I14, I29), with a constant tick and a ring that goes quiet.
/// The pool is V3PoolMock: V3's write
/// and grow semantics with a poisoned slot0 tick. A ghost records the tick at the end of every second, so each
/// reading can be checked against T_end(older write's second), the value the lemma of §4.1 proves it is.
contract V3OracleTest is Test {
    uint32 internal constant T0 = 1_800_000_000;
    int256 internal constant WAD = 1e18;

    V3OracleReader internal r;
    V3PoolMock internal pool;

    /// @dev The tick at the end of each second in which the pool's tick was set.
    mapping(uint256 => int24) internal tend;
    mapping(uint256 => bool) internal tendSet;

    struct Commit {
        uint256 time;
        uint16 anchor;
        uint32 anchorTs;
        uint256 writesBefore;
    }

    Commit[] internal commits;

    /// @dev How often each status was checked (the walks must reach all three).
    uint256[3] internal seen;

    function setUp() public {
        vm.warp(T0);
        r = new V3OracleReader();
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _pool(int24 tick, uint256 cardinalityNext) internal {
        pool = new V3PoolMock(tick);
        // casting to 'uint16' is safe because tests pass small cardinalities
        // forge-lint: disable-next-line(unsafe-typecast)
        if (cardinalityNext > 1) pool.increaseObservationCardinalityNext(uint16(cardinalityNext));
        _mark();
    }

    function _mark() internal {
        tend[block.timestamp] = pool.liveTick();
        tendSet[block.timestamp] = true;
    }

    function _after(uint256 secs) internal {
        vm.warp(block.timestamp + secs);
    }

    function _swap(int24 tick) internal {
        pool.swap(tick);
        _mark();
    }

    function _touch() internal {
        pool.touch();
        _mark();
    }

    /// @dev T_end(s): the tick in force at the end of second s.
    function _tendAt(uint256 s) internal view returns (int24) {
        while (!tendSet[s]) --s;
        return tend[s];
    }

    function _commit() internal returns (uint256 time, uint16 k) {
        time = block.timestamp;
        k = r.anchor(address(pool));
        (uint32 ts,,,) = pool.observations(k);
        commits.push(Commit({time: time, anchor: k, anchorTs: ts, writesBefore: pool.writeCount()}));
    }

    /// @dev The first two writes, in order, with ts > c among the writes after the commit.
    function _firstPairAfter(Commit memory c) internal view returns (bool found, uint32 a, uint32 b) {
        uint256 n = pool.writeCount();
        bool haveA;
        for (uint256 j = c.writesBefore; j < n; ++j) {
            uint32 ts = pool.writeTimes(j);
            if (ts <= c.time) continue;
            if (haveA) return (true, a, ts);
            (a, haveA) = (ts, true);
        }
    }

    function _assertNewestIsEndOfSecond() internal view {
        (bool ok, uint32 ta, uint32 tb, int256 tw, uint16 i) = r.newest(address(pool));
        assertEq(i, pool.index(), "index");
        uint256 n = pool.writeCount();
        if (pool.cardinality() < 2 || n < 2) {
            assertFalse(ok, "no pair yet");
            return;
        }
        assertTrue(ok, "a pair");
        assertEq(tb, pool.writeTimes(n - 1), "newer write");
        assertEq(ta, pool.writeTimes(n - 2), "older write");
        assertLt(ta, block.timestamp, "closed before this second");
        assertEq(tw, int256(_tendAt(ta)) * WAD, "the tick at the end of the older write's second");
    }

    function _assertMaturing(Commit memory c) internal {
        (V3Oracle.Status st, uint32 ta, uint32 tb, int256 tw) = r.maturing(address(pool), c.time, c.anchor);
        ++seen[uint8(st)];
        (uint32 nowTs,,,) = pool.observations(c.anchor);
        (bool found, uint32 a, uint32 b) = _firstPairAfter(c);
        if (nowTs != c.anchorTs) {
            assertEq(uint8(st), uint8(V3Oracle.Status.Lost), "Lost iff the anchor was overwritten");
            assertGt(nowTs, c.time, "an overwrite has ts > commitTime");
        } else if (found) {
            assertEq(uint8(st), uint8(V3Oracle.Status.Ready), "Ready");
            assertEq(ta, a, "a: the first write with ts > commitTime");
            assertEq(tb, b, "b: the write after it");
            assertGt(ta, c.time, "a.ts > commitTime");
            assertEq(tw, int256(_tendAt(a)) * WAD, "T_end(a.ts)");
        } else {
            assertEq(uint8(st), uint8(V3Oracle.Status.Pending), "Pending");
            assertEq(ta, 0);
            assertEq(tb, 0);
            assertEq(tw, 0);
        }
    }

    /// @dev A random walk of pool activity: time passes, swaps, a push and its revert in one second, touches, growth
    ///      and (optionally) commits, checking every reading and every recorded ticket after each step.
    function _walk(uint256 seed, uint256 steps, uint256 commitWeight) internal {
        uint256 x = seed;
        for (uint256 step; step < steps; ++step) {
            x = uint256(keccak256(abi.encode(x, step)));
            uint256 op = x % 100;
            if (op < 30) {
                _after(1 + (x >> 8) % 3);
            } else if (op < 52) {
                // forge-lint: disable-next-line(unsafe-typecast)
                _swap(int24(int256((x >> 16) % 401) - 200));
            } else if (op < 60) {
                int24 t = pool.liveTick();
                _swap(t + 777);
                _swap(t);
            } else if (op < 70) {
                _touch();
            } else if (op < 73) {
                pool.increaseObservationCardinalityNext(pool.cardinalityNext() + uint16(1 + (x >> 24) % 5));
            } else if (op < 73 + commitWeight && commits.length < 24 && pool.cardinality() >= 2) {
                // a listed pool always has cardinality >= 2 (seed needs a pair)
                _commit();
            }
            _assertNewestIsEndOfSecond();
            for (uint256 j; j < commits.length; ++j) {
                _assertMaturing(commits[j]);
            }
        }
    }

    // ───────────────────────────── a constant tick and a quiet ring ─────────────────────────────

    /// Tick 30000 held, one write every 30 s; the 2-obs reading is 30000 over the
    /// newest 30 s.
    function test_twapConstantTick() public {
        _pool(30_000, 100);
        for (uint256 i; i < 99; ++i) {
            _after(30);
            _touch();
        }
        (bool ok, uint32 ta, uint32 tb, int256 tw, uint16 i_) = r.newest(address(pool));
        assertTrue(ok);
        assertEq(tb - ta, 30);
        assertEq(tb, T0 + 30 * 99);
        assertEq(tw, 30_000e18);
        assertEq(i_, 99);
    }

    /// A 2-obs market on a ring that goes quiet for an hour never
    /// samples the live tick; it sees nothing new until the pool writes again, and a push in the write's own second
    /// never reaches the reading. A level held across a boundary is then paid whole by the next pair.
    function test_staleRingWaitsForTheRing() public {
        _pool(1_000, 1_024);
        for (uint256 i; i < 10; ++i) {
            _after(15);
            _touch();
        }
        (bool ok, uint32 ta, uint32 lastObs, int256 lastTick,) = r.newest(address(pool));
        assertTrue(ok);
        assertEq(lastTick, 1_000e18);
        assertEq(lastObs - ta, 15);

        // an hour of silence: the newest pair is the one already consumed (tb <= lastObs), so nothing moves
        _after(3_601);
        (,, uint32 tb,,) = r.newest(address(pool));
        assertEq(tb, lastObs, "stale ring: no new pair");

        // resume: a 1% push writes the pre-swap tick over the whole gap; the pair reads 1000, not the push
        _swap(1_100);
        int256 tw;
        (ok, ta, tb, tw,) = r.newest(address(pool));
        assertGt(tb, lastObs);
        assertEq(ta, lastObs);
        assertEq(tw, lastTick, "the push never reached the reading");

        // the push held through the end of its second is the next pair's reading: the whole move, at once
        _after(5);
        _touch();
        (ok, ta, tb, tw,) = r.newest(address(pool));
        assertEq(tw, 1_100e18, "a held level pays its whole move");
    }

    // ───────────────────────────── I29: rule zero ─────────────────────────────

    /// The reader takes no price from slot0 (its tick is poisoned), and never calls observe() or liquidity().
    function test_readerNeverCallsObserveOrLiquidity() public {
        _pool(-42, 64);
        _after(1);
        _touch();
        (uint256 c, uint16 k) = _commit();
        _after(1);
        _swap(-40);
        _after(1);
        _touch();
        vm.expectCall(address(pool), abi.encodeWithSelector(V3PoolMock.observe.selector), 0);
        vm.expectCall(address(pool), abi.encodeWithSelector(V3PoolMock.liquidity.selector), 0);
        (bool ok,,, int256 tw,) = r.newest(address(pool));
        (V3Oracle.Status st,,, int256 mw) = r.maturing(address(pool), c, k);
        r.anchor(address(pool));
        assertTrue(ok);
        assertEq(tw, -40e18);
        assertEq(uint8(st), uint8(V3Oracle.Status.Ready));
        assertEq(mw, -40e18, "T_end(c + 1), not the poisoned slot0 tick");
    }

    /// A reading needs cardinality >= 2, two initialized writes and o'.ts < o.ts.
    function test_newestNeedsTwoInitialized() public {
        _pool(7, 1);
        (bool ok,,,,) = r.newest(address(pool));
        assertFalse(ok, "one observation");
        // a raised cardinalityNext takes effect at the next write only
        pool.increaseObservationCardinalityNext(1_024);
        (ok,,,,) = r.newest(address(pool));
        assertFalse(ok, "still cardinality 1");
        _after(1);
        _touch();
        (ok,,,,) = r.newest(address(pool));
        assertTrue(ok, "cardinality 1,024 and two writes");

        // crafted: the previous slot uninitialized, or not older
        pool.setObservation(0, T0, 0, false);
        (ok,,,,) = r.newest(address(pool));
        assertFalse(ok, "older write uninitialized");
        pool.setObservation(0, T0 + 1, 0, true);
        (ok,,,,) = r.newest(address(pool));
        assertFalse(ok, "o'.ts == o.ts");
        pool.setObservation(0, T0, 0, true);
        pool.setObservation(1, T0 + 1, 7, false);
        (ok,,,,) = r.newest(address(pool));
        assertFalse(ok, "newer write uninitialized");
        // index 0 pairs with the ring's last slot
        pool.setSlot0(0, 2, 2);
        pool.setObservation(1, T0 - 5, -35, true);
        pool.setObservation(0, T0, 0, true);
        (bool ok2, uint32 ta, uint32 tb, int256 tw,) = r.newest(address(pool));
        assertTrue(ok2);
        assertEq(ta, T0 - 5);
        assertEq(tb, T0);
        assertEq(tw, 7e18);
    }

    function test_anchorIsObservationIndex() public {
        _pool(0, 8);
        assertEq(r.anchor(address(pool)), 0);
        for (uint256 i = 1; i < 12; ++i) {
            _after(1);
            _touch();
            assertEq(r.anchor(address(pool)), i % 8);
        }
    }

    // ───────────────────────────── I13: no atomic push ─────────────────────────────

    /// Every reading visible in second s is T_end(u) for some u <= s - 1. 3,000 random walks of swaps, pushes and
    /// reverts in one second, touches and growth, with slot0's tick poisoned.
    /// forge-config: default.fuzz.runs = 3000
    function testFuzz_readingIsEndOfSecondTick(uint256 seed) public {
        _pool(0, 2 + seed % 7);
        _walk(seed, 80, 0);
    }

    /// A push and its revert inside one second never become a reading: the next write records the reverted tick.
    function test_sameSecondPushRevertNeverRead() public {
        _pool(500, 1_024);
        _after(1);
        _touch();
        _after(1);
        _swap(1_500); // the push writes the pre-push tick (500) over the last second
        _swap(500); // and reverts in the same second: no second write
        (,,, int256 tw,) = r.newest(address(pool));
        assertEq(tw, 500e18);
        _after(1);
        _touch(); // the next second's first write records T_end of the push's second
        (, uint32 ta,, int256 tw2,) = r.newest(address(pool));
        assertEq(ta, block.timestamp - 1, "the pair closes the push's second");
        assertEq(tw2, 500e18, "the reverted push is not a reading");
    }

    /// core.md §4.1's example at timestamp s: push in tx1, poke in tx2, revert in tx3. The poke sees readings up to
    /// T_end(s - 1), so it pays nothing; T_end(s) is the reverted tick, so no later reading pays either.
    function test_pushPokeRevertSameSecondPaysNothing() public {
        _pool(200, 1_024);
        _after(1);
        _touch();
        (,, uint32 lastObs, int256 lastTick,) = r.newest(address(pool));
        _after(1);
        _swap(1_200); // tx1: push 1,000 ticks
        (,, uint32 tb, int256 tw,) = r.newest(address(pool)); // tx2: the poke's reading
        assertGt(tb, lastObs, "a new pair: the push's own write");
        assertEq(_paid(lastTick, tw), 0, "the poke pays nothing");
        _swap(200); // tx3: revert
        _after(1);
        _touch();
        (,,, int256 tw2,) = r.newest(address(pool));
        assertEq(_paid(lastTick, tw2), 0, "nor does any later reading");
    }

    /// Allowed play: a push held across a second boundary is read, and pays at 100×.
    function test_pushAcrossBoundaryIsRead() public {
        _pool(200, 1_024);
        _after(1);
        _touch();
        (,,, int256 lastTick,) = r.newest(address(pool));
        _after(1);
        _swap(300); // held through the end of this second
        _after(1);
        _swap(200); // the revert, a second later, writes the held tick
        (,,, int256 tw,) = r.newest(address(pool));
        assertEq(tw, 300e18, "the held push is the reading");
        assertGt(_paid(lastTick, tw), 0, "and it pays");
    }

    /// What a 10 ETH losing pot pays at 100× for the move from `fromTick` to `toTick`.
    function _paid(int256 fromTick, int256 toTick) internal pure returns (uint256) {
        int256 d = toTick - fromTick;
        // casting to 'uint256' is safe because the magnitude is taken first
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 m = uint256(d < 0 ? -d : d);
        return KeepMath.lossPayment(10 ether, KeepMath.keepWad(100, m), 1e9);
    }

    // ───────────────────────────── I8: maturity ─────────────────────────────

    /// The first write after a commit, in a later second, is a's write; the pair needs b too.
    function test_maturingPendingUntilSecondWrite() public {
        _pool(10, 1_024);
        _after(5);
        _touch();
        (uint256 c, uint16 k) = _commit();
        (V3Oracle.Status st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending), "no write since the commit");
        _after(1);
        _swap(20); // a: records 10 over [c, c+1]; the tick is 20 from here
        (st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending), "a only");
        _after(3);
        _touch(); // b
        int256 tw;
        uint32 ta;
        uint32 tb;
        (st, ta, tb, tw) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Ready));
        assertEq(ta, c + 1);
        assertEq(tb, c + 4);
        assertEq(tw, 20e18, "T_end(c + 1): the tick after a's swap");
    }

    /// The reading of the commit's own second never matures it, even when it is stored first.
    function test_sameSecondReadingNeverMatures() public {
        _pool(10, 1_024);
        _after(1);
        _touch();
        _after(5);
        (uint256 c, uint16 k) = _commit(); // the newest write is 5 s old
        _swap(50); // the commit's second: writes 10 over the gap, at ts = c
        _swap(60); // still second c: no write; T_end(c) = 60
        _after(1);
        _swap(70); // c + 1: writes T_end(c) = 60 — the pair (c, c + 1) straddles the commit and is skipped
        (V3Oracle.Status st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending), "the pair after the commit's second is not stored yet");
        _after(1);
        _touch();
        (V3Oracle.Status st2, uint32 ta, uint32 tb, int256 tw) = r.maturing(address(pool), c, k);
        assertEq(uint8(st2), uint8(V3Oracle.Status.Ready));
        assertEq(ta, c + 1);
        assertEq(tb, c + 2);
        assertEq(tw, 70e18, "T_end(c + 1), never T_end(c)");
    }

    /// A write in the commit's own second, after the commit, is skipped: a is the write after it.
    function test_maturingSameSecondWriteAfterCommit() public {
        _pool(-5, 1_024);
        _after(1);
        _touch();
        _after(9);
        (uint256 c, uint16 k) = _commit();
        _touch(); // ts == c
        _after(2);
        _swap(5); // a, ts = c + 2: records -5
        _after(1);
        _touch(); // b
        (V3Oracle.Status st, uint32 ta, uint32 tb, int256 tw) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Ready));
        assertEq(ta, c + 2);
        assertEq(tb, c + 3);
        assertEq(tw, 5e18);
    }

    /// A commit at the ring's last index with a raised cardinalityNext: the next write bumps the cardinality and
    /// lands on the old cardinality, not on 0, and maturing follows it.
    function test_maturingAcrossGrowthAtLastIndex() public {
        _pool(1, 4);
        for (uint256 i; i < 3; ++i) {
            _after(1);
            _touch();
        }
        assertEq(pool.index(), 3);
        assertEq(pool.cardinality(), 4);
        pool.increaseObservationCardinalityNext(8);
        _after(1);
        (uint256 c, uint16 k) = _commit();
        assertEq(k, 3);
        (V3Oracle.Status st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending));
        _after(1);
        _swap(9); // a: lands on index 4 and bumps the cardinality to 8
        assertEq(pool.index(), 4);
        assertEq(pool.cardinality(), 8);
        (st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Pending));
        _after(1);
        _touch(); // b, index 5
        (V3Oracle.Status st2, uint32 ta, uint32 tb, int256 tw) = r.maturing(address(pool), c, k);
        assertEq(uint8(st2), uint8(V3Oracle.Status.Ready));
        assertEq(ta, c + 1);
        assertEq(tb, c + 2);
        assertEq(tw, 9e18);
    }

    /// The maturing pair is the first stored pair whose older write follows the commit's second, on rings of 2 to 8
    /// slots with growth, so wraps and losses occur.
    function testFuzz_maturingFirstPairAfterCommit(uint256 seed) public {
        _pool(0, 2 + seed % 7);
        _walk(seed, 90, 15);
    }

    /// The walks are not vacuous: over a few fixed seeds every status occurs many times, on small rings and large.
    function test_walksReachEveryStatus() public {
        uint256[4] memory seeds = [uint256(1), 2, 3, 4];
        for (uint256 i; i < seeds.length; ++i) {
            delete commits;
            _pool(0, 2 + i);
            _walk(seeds[i], 90, 15);
        }
        assertGt(seen[uint8(V3Oracle.Status.Pending)], 20, "Pending");
        assertGt(seen[uint8(V3Oracle.Status.Ready)], 20, "Ready");
        assertGt(seen[uint8(V3Oracle.Status.Lost)], 20, "Lost");
    }

    // ───────────────────────────── I14: loss ─────────────────────────────

    /// A 4-slot ring: the anchor's overwrite is detected, and a loss can be declared while the pair still exists.
    function test_lostWhenAnchorOverwritten() public {
        _pool(3, 4);
        _after(1);
        _touch();
        (uint256 c, uint16 k) = _commit();
        _after(1);
        _swap(4); // a
        _after(1);
        _touch(); // b
        (V3Oracle.Status st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Ready));
        _after(1);
        _touch();
        _after(1);
        _touch(); // the ring's fourth write since the commit overwrites k; a and b are still stored
        (st,,,) = r.maturing(address(pool), c, k);
        assertEq(uint8(st), uint8(V3Oracle.Status.Lost), "declared early, never wrongly");
    }

    /// Lost iff the anchor was overwritten, on 2- to 5-slot rings with dense writes.
    function testFuzz_lostIffAnchorOverwritten(uint256 seed) public {
        _pool(0, 2 + seed % 4);
        _walk(seed ^ 0x5a9177a, 70, 25);
    }

    /// V2F-12 / V2F-17 at the reader: T1 (the head) is lost while T2, committed after T1's pair, keeps its own
    /// anchor and pair. Under rule A the Market refunds T1 and settles T2 straight from the old base, so T2's path
    /// differs from the one through T1's reading: caller independence (I12) holds only while no ticket ahead is lost.
    function test_headLostWhileLaterTicketKeepsItsPair() public {
        _pool(0, 6);
        _after(1);
        _touch();
        (uint256 c1, uint16 k1) = _commit(); // T1 at t
        _after(1);
        _swap(50); // T1's a: records 0; T_end(t + 1) = 50
        _after(1);
        _touch(); // T1's b
        (V3Oracle.Status st1,,, int256 x1) = r.maturing(address(pool), c1, k1);
        assertEq(uint8(st1), uint8(V3Oracle.Status.Ready));
        assertEq(x1, 50e18, "T1 would execute at +50 ticks");
        _after(1);
        (uint256 c2, uint16 k2) = _commit(); // T2, after T1's pair: no sync while T1 waits
        _after(1);
        _swap(0); // T2's a: T_end(t + 4) = 0
        _after(1);
        _touch(); // T2's b
        _after(1);
        _touch();
        _after(1);
        _touch(); // the sixth write since T1's commit overwrites k1; T2's anchor and pair are intact
        (st1,,,) = r.maturing(address(pool), c1, k1);
        (V3Oracle.Status st2, uint32 ta2,, int256 x2) = r.maturing(address(pool), c2, k2);
        assertEq(uint8(st1), uint8(V3Oracle.Status.Lost), "T1 refunds");
        assertEq(uint8(st2), uint8(V3Oracle.Status.Ready), "T2 keeps its own pair");
        assertEq(ta2, c2 + 1);
        assertEq(x2, 0, "T2 reads base: the +50 leg of its path is gone");
    }

    /// core.md §4.2, fix round 3 (re-review oracle Low; review2 oracle4 PoC.GrowthLoss): once the listing's raise has
    /// set observationCardinalityNext, an anchor a commit takes survives exactly cardinalityNext writes, wherever the
    /// write index sits in the old ring: the writes up to the old end overwrite older laps, and the ring grows before
    /// it wraps back. So growth never brings a loss sooner; it only changes which slot the next write uses.
    function test_lossAlwaysTakesCardinalityNextWrites() public {
        for (uint16 j; j < 10; ++j) {
            assertEq(_writesToLose(10, j, 64), 64, "never sooner than cardinalityNext");
        }
    }

    function _writesToLose(uint16 oldCard, uint16 startIndexWrites, uint16 next) internal returns (uint256 n) {
        V3PoolMock p = new V3PoolMock(0);
        p.increaseObservationCardinalityNext(oldCard);
        // fill the old ring once, then move the index to the chosen place
        for (uint256 i; i < uint256(oldCard) + startIndexWrites; ++i) {
            vm.warp(block.timestamp + 1);
            p.touch();
        }
        assertEq(p.cardinality(), oldCard);
        p.increaseObservationCardinalityNext(next); // the factory's raise
        uint16 k = p.index(); // a commit's anchor
        (uint32 ts0,,,) = p.observations(k);
        while (true) {
            vm.warp(block.timestamp + 1);
            p.touch();
            ++n;
            (uint32 ts,,,) = p.observations(k);
            if (ts != ts0) return n;
        }
    }
}
