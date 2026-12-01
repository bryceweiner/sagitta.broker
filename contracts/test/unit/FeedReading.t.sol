// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {Find, Reading} from "../../src/core/lib/Reading.sol";
import {IChainlinkProxy} from "../../src/interfaces/IExternal.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";

/// @notice External wrappers: one Market call's worth of reads, sharing a decimals cache.
contract FeedReader {
    function next(address proxy, uint48 cursor, uint40 lastObs, uint40 lastTime)
        external
        view
        returns (Find, Reading memory)
    {
        FeedReading.Cache memory cache;
        return FeedReading.next(proxy, cursor, lastObs, lastTime, cache);
    }

    /// @notice Two consecutive rounds in one call, as the Market's loop reads them.
    function nextTwo(address proxy, uint48 cursor, uint40 lastObs, uint40 lastTime)
        external
        view
        returns (Reading memory a, Reading memory b)
    {
        FeedReading.Cache memory cache;
        (, a) = FeedReading.next(proxy, cursor, lastObs, lastTime, cache);
        if (a.valid) (lastObs, lastTime) = (a.obs, a.time > lastTime ? a.time : lastTime);
        (, b) = FeedReading.next(proxy, a.cursor, lastObs, lastTime, cache);
    }

    function latest(address proxy) external view returns (Find, Reading memory) {
        FeedReading.Cache memory cache;
        return FeedReading.latest(proxy, cache);
    }

    /// @notice next() for a Pool-class market: its cache says Pool, as MarketCore._next sets it from the clone's class.
    function nextPool(address proxy, uint48 cursor, uint40 lastObs, uint40 lastTime)
        external
        view
        returns (Find, Reading memory)
    {
        FeedReading.Cache memory cache;
        cache.pool = true;
        return FeedReading.next(proxy, cursor, lastObs, lastTime, cache);
    }
}

/// core.md v2 §4.3-§4.5 and §10's FeedReading suite (I36, I20), on MockChainlinkProxy. Rounds are replayed from
/// chain 4663 where §10 names them (read-only eth_call, 2026-11-04). A fold applies each reading as the Market's
/// _apply does (cursor; on a valid round lastTickWad, lastObs and lastTime = max), so maturity can be checked: a ticket
/// committed at c matures at the first applied reading whose time exceeds c. Every round is a relayed one: its fifth
/// word is its flags (CLOSURE and STEP, docs/decisions.md "Flags"), and no round is held.
contract FeedReadingTest is Test {
    uint48 internal constant P1 = uint48(1) << 32;
    uint48 internal constant P2 = uint48(2) << 32;

    FeedReader internal reader;
    MockChainlinkProxy internal proxy;
    MockAggregator internal agg1;

    /// @dev The Market's slot 6, for a Feed market.
    struct Fold {
        uint48 cursor;
        uint40 lastObs;
        uint40 lastTime;
        int256 lastTick;
    }

    Fold internal f;

    function setUp() public {
        reader = new FeedReader();
        proxy = new MockChainlinkProxy();
        agg1 = new MockAggregator(8);
        proxy.addPhase(address(agg1));
        vm.warp(1_800_000_000);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _round(MockAggregator a, uint256 id, int256 answer, uint256 startedAt, uint256 updatedAt) internal {
        a.setRound(id, answer, startedAt, updatedAt);
    }

    /// @dev Starts the fold at round `n` of `phase` as if it were the last valid round applied (seed or earlier).
    function _start(uint48 phase, uint256 n, int256 answer, uint256 obs) internal {
        (bool ok, int256 t) = FeedMath.tickWad(answer, 8);
        assertTrue(ok);
        // casting to 'uint48' and 'uint40' is safe for test round numbers and times
        // forge-lint: disable-next-line(unsafe-typecast)
        f = Fold({cursor: phase | uint48(n), lastObs: uint40(obs), lastTime: uint40(obs), lastTick: t});
    }

    function _next() internal view returns (Find find, Reading memory r) {
        return reader.next(address(proxy), f.cursor, f.lastObs, f.lastTime);
    }

    /// @dev One Market step: read, then apply as _apply does. Returns the reading.
    function _step() internal returns (Find find, Reading memory r) {
        (find, r) = _next();
        if (find != Find.Found) return (find, r);
        assertGt(r.cursor, f.cursor, "the cursor strictly increases (I10)");
        f.cursor = r.cursor;
        if (r.valid) {
            f.lastTick = r.tickWad;
            f.lastObs = r.obs;
            if (r.time > f.lastTime) f.lastTime = r.time;
            assertLe(f.lastTime, f.lastObs, "lastTime <= lastObs (I36)");
        }
    }

    function _expectValid(uint256 round) internal returns (Reading memory r) {
        Find find;
        (find, r) = _step();
        assertEq(uint8(find), uint8(Find.Found), "found");
        assertTrue(r.valid, "valid");
        assertEq(uint32(r.cursor), round, "round");
    }

    function _expectSkip(uint256 round, IMarket.SkipReason why) internal {
        (Find find, Reading memory r) = _step();
        assertEq(uint8(find), uint8(Find.Found), "found");
        assertFalse(r.valid, "consumed without effect");
        assertEq(uint8(r.skip), uint8(why), "skip reason");
        assertEq(uint32(r.cursor), round, "round");
        assertEq(r.tickWad, 0);
        assertEq(r.time, 0);
        assertEq(r.obs, 0);
    }

    function _expectNone() internal view {
        (Find find, Reading memory r) = _next();
        assertEq(uint8(find), uint8(Find.None), "none");
        assertEq(r.cursor, 0);
        assertFalse(r.valid);
    }

    /// @dev Applies rounds until one matures a ticket committed at c; returns its round number (0 if none did).
    function _matureAt(uint256 c) internal returns (uint256 round) {
        for (uint256 i; i < 40; ++i) {
            (Find find, Reading memory r) = _step();
            if (find != Find.Found) return 0;
            if (r.valid && r.time > c) return uint32(r.cursor);
        }
    }

    /// FeedReading's round read hard-codes getRoundData(uint80)'s selector.
    function test_getRoundDataSelector() public pure {
        assertEq(IChainlinkProxy.getRoundData.selector, bytes4(0x9a6fc8f5));
    }

    // ───────────────────────────── order and maturity ─────────────────────────────

    /// ETH/USD r1-r8: every round applies once, in id order, with its own tick and observation time; then None.
    function test_everyRoundAppliesInIdOrder() public {
        _ethRounds();
        _start(P1, 1, 160_081_000_000, 1_780_671_400);
        int256[8] memory answers = [
            int256(160_081_000_000),
            159_194_489_000,
            158_184_450_000,
            160_185_270_000,
            158_246_650_000,
            157_348_318_000,
            156_180_000_000,
            155_048_367_152
        ];
        uint256[8] memory obs = [
            uint256(1_780_671_400),
            1_780_671_975,
            1_780_672_366,
            1_780_673_206,
            1_780_673_821,
            1_780_674_091,
            1_780_675_758,
            1_780_675_908
        ];
        for (uint256 n = 2; n <= 8; ++n) {
            Reading memory r = _expectValid(n);
            (, int256 t) = FeedMath.tickWad(answers[n - 1], 8);
            assertEq(r.tickWad, t, "the round's own tick");
            assertEq(r.obs, obs[n - 1], "obs = min(startedAt, updatedAt)");
            assertEq(r.time, obs[n - 1] - 60, "time = obs - FEED_LAG");
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(r.roundId, (uint80(1) << 64) | uint80(n));
        }
        _expectNone();
    }

    /// LINK r4473-r4478 (2026-10-29): r4475 was observed at 20:58:44 but landed at 21:30:16, with r4476 (+1.18%)
    /// already observed. A commit at 21:20:00 matures at r4478, the first round observed more than FEED_LAG after
    /// it; maturity by updatedAt would have matured it at r4475's stale price.
    function test_maturityUsesObservationTime() public {
        _linkRounds();
        _start(P1, 4474, 1_106_838_600, 1_793_307_164);
        uint256 c = 1_793_308_800; // 21:20:00
        assertEq(_matureAt(c), 4478);
        assertEq(f.lastObs, 1_793_308_934, "r4478 observed at 21:22:14");
    }

    /// ETH r3-r6 (2026-06-05): r3 landed 1,800 s after its observation, when r4 and r5 had been observed too. A commit
    /// after r5's observation and before r3 landed matures at r6, observed 91 s after the commit, so the committer's
    /// knowledge of r4 and r5 buys nothing.
    function test_twoReportsInFlightNoFreeOption() public {
        _ethRounds();
        _start(P1, 2, 159_194_489_000, 1_780_671_975);
        uint256 c = 1_780_674_000;
        assertEq(_matureAt(c), 6);
        assertEq(f.lastObs, 1_780_674_091);
    }

    /// obs = min(startedAt, updatedAt): a round whose startedAt runs ahead of its landing is observed when it landed,
    /// so no round visible at a commit can mature it.
    function test_obsCappedAtUpdatedAt() public {
        _round(agg1, 1, 100e8, 1_000_000, 1_000_010);
        _round(agg1, 2, 101e8, 1_000_500, 1_000_400);
        _start(P1, 1, 100e8, 1_000_000);
        Reading memory r = _expectValid(2);
        assertEq(r.obs, 1_000_400);
        assertEq(r.time, 1_000_340);
    }

    /// A round observed within FEED_LAG of a commit matures nothing; one observed 61 s after it does.
    function test_roundWithinFeedLagMaturesNothing() public {
        uint256 c = 1_000_000;
        _round(agg1, 1, 100e8, c - 100, c - 90);
        _round(agg1, 2, 101e8, c + 30, c + 42);
        _round(agg1, 3, 102e8, c + 61, c + 73);
        _start(P1, 1, 100e8, c - 100);
        Reading memory r = _expectValid(2);
        assertLe(r.time, c, "observed 30 s after the commit: matures nothing");
        r = _expectValid(3);
        assertGt(r.time, c, "observed 61 s after: matures");
    }

    // ───────────────────────────── closures: the CLOSURE flag ─────────────────────────────

    /// TSLA r120-r126 as relayed rounds: r122 is Friday's last print, and r123, the first reading after a 52 h closure,
    /// carries CLOSURE. r123 is a valid reading that pays its move, but its time is the market's last time (r122's
    /// observation less FEED_LAG), so it matures nothing committed in the closure; r124, 22 minutes into the session,
    /// does.
    function test_closureFlagPaysButMaturesNothingNew() public {
        _tslaWeekendRounds();
        agg1.setFlags(123, FeedReading.CLOSURE);
        _start(P1, 121, 38_026_500_000, 1_782_503_903);
        Reading memory r122 = _expectValid(122);
        uint256 c = 1_782_590_400; // Saturday 2026-06-27 20:00 UTC
        Reading memory r123 = _expectValid(123);
        assertEq(r123.flags, FeedReading.CLOSURE);
        assertTrue(r123.tickWad != r122.tickWad, "r123 pays the gap move");
        assertEq(r123.time, r122.obs - 60, "its time stays the last one, Friday's print");
        assertLe(r123.time, c, "nothing committed in the closure");
        Reading memory r124 = _expectValid(124);
        assertEq(r124.time, 1_782_692_623 - 60);
        assertGt(r124.time, c, "the next round, inside the session, matures it");
    }

    /// Silence closes nothing: the same opening round without the flag matures what was committed in the closure, as
    /// a round after any gap does.
    function test_silenceAloneClosesNothing() public {
        _tslaWeekendRounds();
        _start(P1, 121, 38_026_500_000, 1_782_503_903);
        _expectValid(122);
        uint256 c = 1_782_590_400;
        Reading memory r123 = _expectValid(123);
        assertEq(r123.flags, 0);
        assertGt(r123.time, c, "an unflagged round after 52 h matures at once");
    }

    /// Two closures in a row: the second's time is still the last applied one, so a ticket committed in the first
    /// closure waits for an unflagged round (the Solana line's rule: no ticket fills at an opening print).
    function test_consecutiveClosuresMatureNothingNew() public {
        uint256 t = 1_790_000_000;
        _round(agg1, 1, 250e8, t, t + 12);
        _round(agg1, 2, 251e8, t + 200_000, t + 200_012);
        _round(agg1, 3, 252e8, t + 800_000, t + 800_012);
        _round(agg1, 4, 253e8, t + 800_600, t + 800_612);
        agg1.setFlags(2, FeedReading.CLOSURE);
        agg1.setFlags(3, FeedReading.CLOSURE);
        _start(P1, 1, 250e8, t);
        uint256 c = t + 100_000; // committed in the first closure
        assertEq(_expectValid(2).time, t, "the last time");
        Reading memory r3 = _expectValid(3);
        assertEq(r3.time, t, "still nothing new");
        assertLe(r3.time, c);
        Reading memory r4 = _expectValid(4);
        assertEq(r4.time, t + 800_600 - 60);
        assertGt(r4.time, c, "the first unflagged round matures it");
    }

    // ───────────────────────────── phases ─────────────────────────────

    /// USDC/USD on chain 4663: phase 1 ended at r42 (observed 2026-07-30 15:26:18); phase 2 ran in parallel from
    /// 07-24, and the proxy switched at block 23,584,826. From r42 the cursor rolls into phase 2, consumes r1-r8 as
    /// Older (r8 was observed at 15:15:07, before r42) and continues at r9. core.md §10 says r8; the chain data says
    /// r9 (docs/design/impl-notes.md).
    function test_phaseRolloverSkipsParallelRun() public {
        _usdcPhases();
        _start(P1, 42, 99_972_236, 1_785_425_178);
        for (uint256 n = 1; n <= 8; ++n) {
            _expectSkip(n, IMarket.SkipReason.Older);
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(f.cursor, P2 | uint48(n));
        }
        Reading memory r = _expectValid(9);
        assertEq(r.cursor, P2 | 9);
        assertEq(r.roundId, (uint80(2) << 64) | 9);
        assertEq(r.obs, 1_785_510_933);
        Reading memory r10 = _expectValid(10);
        assertEq(r10.obs, 1_785_597_360);
        _expectNone();
    }

    /// While the old phase still has rounds, they apply first, even though the proxy reports a later phase.
    function test_oldPhaseDrainsBeforeSwitch() public {
        _usdcPhases();
        _start(P1, 40, 99_979_868, 1_785_252_345);
        _expectValid(41);
        _expectValid(42);
        assertEq(f.cursor >> 32, 1, "still phase 1");
        _expectSkip(1, IMarket.SkipReason.Older);
        assertEq(f.cursor >> 32, 2, "then phase 2");
    }

    /// A superseded phase whose first round is empty is passed over while a later phase exists.
    function test_deadPhaseSkippedWhenLaterPhaseExists() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        MockAggregator dead = new MockAggregator(8);
        MockAggregator agg3 = new MockAggregator(8);
        proxy.addPhase(address(dead));
        proxy.addPhase(address(agg3));
        _round(agg3, 1, 101e8, 2_000, 2_010);
        _start(P1, 1, 100e8, 1_000);
        Reading memory r = _expectValid(1);
        assertEq(r.cursor, (uint48(3) << 32) | 1, "phase 3, round 1");
    }

    /// At most MAX_PHASE_STEPS round reads per call. Fix round 3 (re-review oracle Low): when the reads run out on
    /// superseded phases with nothing next in them, the call keeps that progress as a round consumed without effect
    /// (EmptyPhases, cursor at round 0 of the last phase read), so four dead phases in a row are crossed in two calls,
    /// where the cursor used to stay put for good. With two dead phases the fourth read reaches the live phase at once.
    function test_phaseStepsAreBoundedAndProgressPersists() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        for (uint256 i; i < 4; ++i) {
            proxy.addPhase(address(new MockAggregator(8)));
        }
        MockAggregator live = new MockAggregator(8);
        proxy.addPhase(address(live));
        _round(live, 1, 101e8, 2_000, 2_010);
        _start(P1, 1, 100e8, 1_000);
        uint256 snap = vm.snapshotState();
        _expectSkip(0, IMarket.SkipReason.EmptyPhases);
        assertEq(f.cursor >> 32, 4, "phases 1-3 passed: the next call starts at round 1 of phase 4");
        Reading memory r = _expectValid(1);
        assertEq(r.cursor >> 32, 6);
        vm.revertToState(snap);
        proxy.setAggregator(5, address(0));
        proxy.setPhaseId(4);
        proxy.setAggregator(4, address(live));
        r = _expectValid(1);
        assertEq(r.cursor >> 32, 4);
    }

    /// Any run of empty superseded phases is crossed, three per call, and the live phase's round is then applied; a
    /// live phase that has not reported yet leaves the cursor at round 0 of the phase before it, with None.
    function testFuzz_anyRunOfEmptyPhasesIsCrossed(uint8 dead) public {
        uint256 n = 1 + uint256(dead) % 40;
        _round(agg1, 1, 100e8, 1_000, 1_010);
        for (uint256 i; i < n; ++i) {
            proxy.addPhase(address(new MockAggregator(8)));
        }
        MockAggregator live = new MockAggregator(8);
        uint16 livePhase = proxy.addPhase(address(live));
        _start(P1, 1, 100e8, 1_000);
        // the live phase is still empty: each call passes at most three phases, then None
        uint256 calls;
        while (true) {
            (Find find,) = _next();
            if (find == Find.None) break;
            _expectSkip(0, IMarket.SkipReason.EmptyPhases);
            ++calls;
        }
        assertLe(calls, (n + 2) / 3, "three phases per call");
        assertLe(f.cursor >> 32, livePhase);
        _round(live, 1, 101e8, 2_000, 2_010);
        Reading memory r = _expectValid(1);
        assertEq(r.cursor >> 32, livePhase, "the live phase's first round applies");
    }

    /// No later phase: an empty next round is None, and so is a cursor whose phase has no aggregator (a revert).
    function test_missingPhaseRevertIsNone() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _start(P1, 1, 100e8, 1_000);
        _expectNone();
        _start(P2, 0, 100e8, 1_000);
        _expectNone();
    }

    /// An old aggregator that reverts past its latest round is still followed into the next phase.
    function test_revertingPastLatestPhaseRollsOver() public {
        agg1.setMode(MockAggregator.Mode.RevertPastLatest);
        _round(agg1, 1, 100e8, 1_000, 1_010);
        MockAggregator agg2 = new MockAggregator(8);
        proxy.addPhase(address(agg2));
        _round(agg2, 1, 101e8, 2_000, 2_010);
        _start(P1, 1, 100e8, 1_000);
        Reading memory r = _expectValid(1);
        assertEq(r.cursor >> 32, 2);
    }

    /// Each round's price uses its own phase aggregator's decimals: a 1% move across a switch from 8 to 18 decimals
    /// is 99.5 ticks.
    function test_decimalsChangeAcrossPhaseNormalized() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        MockAggregator agg2 = new MockAggregator(18);
        proxy.addPhase(address(agg2));
        _round(agg2, 1, 101e18, 2_000, 2_010);
        _start(P1, 1, 100e8, 1_000);
        int256 before = f.lastTick;
        Reading memory r = _expectValid(1);
        assertApproxEqAbs(r.tickWad - before, 99_508_283_614_192_134_455, 1e6);
    }

    /// An exchange-rate feed answers with 18 decimals (wstETH/stETH): latest() seeds at the 18-decimal tick, the next
    /// round reads valid at its own tick, and a repeat of it is a reading too.
    function test_exchangeRateFeedAt18Decimals() public {
        MockAggregator xr = new MockAggregator(18);
        MockChainlinkProxy p = new MockChainlinkProxy();
        p.addPhase(address(xr));
        xr.setRound(1, 1_248_342_765_338_037_509, 1_000, 1_012);
        (Find find, Reading memory r) = reader.latest(address(p));
        assertEq(uint8(find), uint8(Find.Found));
        assertTrue(r.valid);
        (, int256 seedTick) = FeedMath.tickWad(1_248_342_765_338_037_509, 18);
        assertEq(r.tickWad, seedTick);
        assertGt(r.tickWad, 2_218e18);
        xr.setRound(2, 1_248_967_000_000_000_000, 87_400, 87_412);
        xr.setRound(3, 1_248_967_000_000_000_000, 173_800, 173_812);
        (find, r) = reader.next(address(p), P1 | 1, 1_000, 1_000);
        assertTrue(find == Find.Found && r.valid);
        (, int256 t2) = FeedMath.tickWad(1_248_967_000_000_000_000, 18);
        assertEq(r.tickWad, t2);
        assertEq(r.time, 87_400 - 60);
        (find, r) = reader.next(address(p), P1 | 2, 87_400, 87_400 - 60);
        assertTrue(find == Find.Found && r.valid, "a repeat is a reading at 18 decimals too");
        assertEq(r.tickWad, t2);
        assertEq(r.time, 173_800 - 60);
    }

    /// The same prices at 8 and at 18 decimals read identically: tick, maturity time, observation time and cursor.
    function testFuzz_eighteenDecimalFeedReadsLikeEightDecimal(uint256 a, uint256 b, uint32 dt) public {
        a = bound(a, 1, 1e20);
        b = bound(b, 1, 1e20);
        uint256 gap = bound(dt, 1, 30 days);
        MockAggregator a18 = new MockAggregator(18);
        MockChainlinkProxy p18 = new MockChainlinkProxy();
        p18.addPhase(address(a18));
        // casting to 'int256' is safe because both answers are at most 1e30
        // forge-lint: disable-next-line(unsafe-typecast)
        (int256 x, int256 y) = (int256(a), int256(b));
        _round(agg1, 1, x, 1_000, 1_010);
        _round(agg1, 2, y, 1_000 + gap, 1_010 + gap);
        _round(a18, 1, x * 1e10, 1_000, 1_010);
        _round(a18, 2, y * 1e10, 1_000 + gap, 1_010 + gap);
        (Find f8, Reading memory r8) = reader.next(address(proxy), P1 | 1, 1_000, 940);
        (Find f18, Reading memory r18) = reader.next(address(p18), P1 | 1, 1_000, 940);
        assertEq(uint8(f8), uint8(f18));
        assertEq(keccak256(abi.encode(r8)), keccak256(abi.encode(r18)), "one reading at either decimals");
    }

    /// A round observed exactly at lastObs is Older.
    function test_roundAtLastObsIsOlder() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_000, 1_020);
        _start(P1, 1, 100e8, 1_000);
        _expectSkip(2, IMarket.SkipReason.Older);
    }

    /// The decimals are read once per phase per call.
    function test_decimalsReadOncePerPhasePerCall() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        _round(agg1, 3, 102e8, 1_200, 1_210);
        vm.expectCall(address(agg1), abi.encodeWithSelector(MockAggregator.decimals.selector), 1);
        (Reading memory a, Reading memory b) = reader.nextTwo(address(proxy), P1 | 1, 1_000, 0);
        assertTrue(a.valid && b.valid);
        assertEq(uint32(b.cursor), 3);
    }

    // ───────────────────────────── invalid and failed reads, repeats, flags ─────────────────────────────

    /// An answer of 0 is consumed without effect; the next valid round pays the merged move from the last valid one.
    function test_nonPositiveAnswerDefersMergedMove() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 0, 1_100, 1_110);
        _round(agg1, 3, -5, 1_150, 1_160);
        _round(agg1, 4, 103e8, 1_200, 1_210);
        _start(P1, 1, 100e8, 1_000);
        int256 base = f.lastTick;
        _expectSkip(2, IMarket.SkipReason.Invalid);
        _expectSkip(3, IMarket.SkipReason.Invalid);
        assertEq(f.lastTick, base, "an invalid round leaves the base");
        assertEq(f.lastObs, 1_000, "and lastObs");
        Reading memory r = _expectValid(4);
        (, int256 t) = FeedMath.tickWad(103e8, 8);
        assertEq(r.tickWad - base, t - base, "the merged 3% move");
    }

    /// Decimals above 18 make every round of that phase Invalid (consumed), not None.
    function test_decimalsAbove18AreInvalid() public {
        agg1.setDecimals(19);
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        _start(P1, 1, 100e8, 1_000);
        _expectSkip(2, IMarket.SkipReason.Invalid);
    }

    /// A tick past Uniswap's bound is Invalid.
    function test_tickOutOfRangeIsInvalid() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 1e47, 1_100, 1_110); // P = 1e39
        _start(P1, 1, 100e8, 1_000);
        _expectSkip(2, IMarket.SkipReason.Invalid);
    }

    /// A repeated price is a reading (Jupiter repeats prices at new block ids): identical answers at later
    /// observations apply, move nothing and mature what they pass, and lastObs follows them.
    function test_repeatedPricesAreReadings() public {
        uint256 t = 1_790_000_000;
        _round(agg1, 1, 250e8, t, t + 12);
        _round(agg1, 2, 250e8, t + 600, t + 612);
        _round(agg1, 3, 250e8, t + 1_200, t + 1_212);
        _start(P1, 1, 250e8, t);
        int256 base = f.lastTick;
        for (uint256 n = 2; n <= 3; ++n) {
            assertEq(_expectValid(n).tickWad, base, "no move");
        }
        assertEq(f.lastObs, t + 1_200);
        assertEq(f.lastTime, t + 1_200 - 60);
    }

    /// The fifth reply word is the round's flags, passed through as the signers set them: the Market reads STEP, and
    /// only CLOSURE changes the time.
    function test_flagsComeFromTheFifthWord() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        _round(agg1, 3, 102e8, 1_200, 1_210);
        agg1.setFlags(2, FeedReading.STEP | 0x80);
        _start(P1, 1, 100e8, 1_000);
        Reading memory r2 = _expectValid(2);
        assertEq(r2.flags, FeedReading.STEP | 0x80, "every bit, as signed");
        assertEq(r2.time, 1_100 - 60, "STEP leaves the time alone");
        assertEq(_expectValid(3).flags, 0);
    }

    /// A Pool-class market's read (the memecoins plan, M1): a valid round matures at obs - POOL_LAG (FeedMath's
    /// maturityTime for the Pool class) and its flags are dropped, so neither CLOSURE nor STEP applies, whatever the
    /// fifth word says. The same round read for another class keeps FEED_LAG and its flags, CLOSURE keeping the last
    /// time.
    function test_aPoolClassReadTakesPoolLagAndDropsTheFlags() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        agg1.setFlags(2, FeedReading.CLOSURE | FeedReading.STEP | 0x80);
        (Find find, Reading memory r) = reader.nextPool(address(proxy), P1 | 1, 1_000, 985);
        assertEq(uint8(find), uint8(Find.Found));
        assertTrue(r.valid);
        assertEq(r.flags, 0, "a pool round's flags are not read");
        assertEq(r.time, 1_100 - FeedMath.POOL_LAG, "obs - POOL_LAG: CLOSURE is not read");
        assertEq(r.obs, 1_100);
        (find, r) = reader.next(address(proxy), P1 | 1, 1_000, 940);
        assertTrue(r.valid);
        assertEq(r.flags, FeedReading.CLOSURE | FeedReading.STEP | 0x80);
        assertEq(r.time, 940, "another class: CLOSURE keeps the last time");
        agg1.setFlags(2, 0);
        (, r) = reader.next(address(proxy), P1 | 1, 1_000, 940);
        assertEq(r.time, 1_100 - FeedMath.FEED_LAG);
    }

    /// A fifth word above 255 is no relayed round's flags: the read fails, so the round is None until it reads well.
    function test_fifthWordAbove255IsNone() public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        agg1.setFifth(2, 256);
        _start(P1, 1, 100e8, 1_000);
        _expectNone();
        agg1.setFifth(2, 255);
        assertEq(_expectValid(2).flags, 255);
    }

    /// SGOV r70-r75: the ex-dividend drop (r72, -0.253%) and the catch-up (r73, +0.222%) are ordinary rounds: valid,
    /// unflagged, paid, and far below the step bound (V2-27).
    function test_dividendLegsPayAsOrdinaryRounds() public {
        _round(agg1, 70, 10_117_856_948, 1_790_640_059, 1_790_640_071);
        _round(agg1, 71, 10_118_862_069, 1_790_726_463, 1_790_726_475);
        _round(agg1, 72, 10_093_231_974, 1_790_812_887, 1_790_812_900);
        _round(agg1, 73, 10_115_681_945, 1_790_899_313, 1_790_899_325);
        _start(P1, 71, 10_118_862_069, 1_790_726_463);
        int256 base = f.lastTick;
        Reading memory r72 = _expectValid(72);
        int256 drop = r72.tickWad - base;
        assertLt(drop, -25e18, "about -25 ticks");
        assertFalse(FeedMath.isStep(drop));
        Reading memory r73 = _expectValid(73);
        int256 rise = r73.tickWad - r72.tickWad;
        assertGt(rise, 22e18, "about +22 ticks");
        assertFalse(FeedMath.isStep(rise));
    }

    /// The equity launch bug (TSLA r37 -> r38, 1e8× too high, then fixed): the fix is a valid round the signers flag
    /// STEP, and its move is a step the Market applies unpaid (Market.Feed); the rounds after it are ordinary.
    function test_scaleBugRoundIsAStep() public {
        _round(agg1, 36, 3_906_000_000_000_000_000, 1_782_221_441, 1_782_221_454);
        _round(agg1, 37, 3_884_600_000_000_000_000, 1_782_222_483, 1_782_222_496);
        _round(agg1, 38, 38_892_615_000, 1_782_222_723, 1_782_222_736);
        _round(agg1, 39, 38_693_620_000, 1_782_224_751, 1_782_224_763);
        agg1.setFlags(38, FeedReading.STEP);
        _start(P1, 36, 3_906_000_000_000_000_000, 1_782_221_441);
        Reading memory r37 = _expectValid(37);
        assertFalse(FeedMath.isStep(r37.tickWad - _tickOf(3_906_000_000_000_000_000)));
        Reading memory r38 = _expectValid(38);
        assertTrue(FeedMath.isStep(r38.tickWad - r37.tickWad), "a -100% step: applies unpaid");
        assertEq(r38.flags, FeedReading.STEP);
        Reading memory r39 = _expectValid(39);
        assertFalse(FeedMath.isStep(r39.tickWad - r38.tickWad));
    }

    function test_returnedIdMismatchIsNone() public {
        _twoRounds();
        proxy.setFault(MockChainlinkProxy.Fault.WrongId);
        _expectNone();
    }

    function test_malformedReplyIsNone() public {
        _twoRounds();
        proxy.setFault(MockChainlinkProxy.Fault.Short);
        _expectNone();
        proxy.setFault(MockChainlinkProxy.Fault.Long);
        _expectNone();
        proxy.setFault(MockChainlinkProxy.Fault.None);
        agg1.setMode(MockAggregator.Mode.BadDecimals);
        _expectNone();
        agg1.setMode(MockAggregator.Mode.Dual);
        proxy.setPhaseFault(MockChainlinkProxy.PhaseFault.Huge);
        f.cursor = P1 | 2; // the next round is empty, so phaseId() is read
        _expectNone();
    }

    function test_futureUpdatedAtIsNone() public {
        _twoRounds();
        proxy.setFault(MockChainlinkProxy.Fault.Future);
        _expectNone();
    }

    /// A proxy behind an access controller reverts every read: None, round after round (the Market then freezes
    /// Silent after MAX_WAIT; core.md §4.4).
    function test_accessControllerRevertIsNoneThenFreeze() public {
        _twoRounds();
        proxy.setFault(MockChainlinkProxy.Fault.Revert);
        _expectNone();
        vm.warp(block.timestamp + 7 days);
        _expectNone();
        agg1.setMode(MockAggregator.Mode.RevertAll);
        proxy.setFault(MockChainlinkProxy.Fault.None);
        _expectNone();
    }

    /// A read that exhausts its READ_GAS is a failed read (None), not a revert of the caller.
    function test_gasBurningProxyIsNone() public {
        _twoRounds();
        proxy.setFault(MockChainlinkProxy.Fault.BurnGas);
        _expectNone();
    }

    // ───────────────────────────── I20: starvation ─────────────────────────────

    /// A caller holding less than READ_GAS · 64/63 + CALL_RESERVE before a read reverts InsufficientGas.
    function test_gasStarvedReadRevertsInsufficientGas() public {
        _twoRounds();
        uint256 need = FeedReading.READ_GAS * 64 / 63 + FeedReading.CALL_RESERVE;
        vm.expectPartialRevert(IMarket.InsufficientGas.selector);
        reader.next{gas: need - 1_000}(address(proxy), f.cursor, f.lastObs, f.lastTime);
    }

    /// Whatever gas a caller gives, the result is the full-gas result or an InsufficientGas revert, never another
    /// outcome: starving a read cannot fake an empty round, a phase rollover or a failure.
    function testFuzz_starvedReadsRevert(uint256 gasLimit, bool rollover) public {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        if (rollover) {
            MockAggregator agg2 = new MockAggregator(8);
            proxy.addPhase(address(agg2));
            _round(agg2, 1, 102e8, 2_000, 2_010);
            _start(P1, 2, 101e8, 1_100);
        } else {
            _start(P1, 1, 100e8, 1_000);
        }
        (Find wantFind, Reading memory want) = _next();
        gasLimit = bound(gasLimit, 20_000, 400_000);
        try reader.next{gas: gasLimit}(address(proxy), f.cursor, f.lastObs, f.lastTime) returns (
            Find find, Reading memory r
        ) {
            assertEq(uint8(find), uint8(wantFind));
            assertEq(r.cursor, want.cursor);
            assertEq(r.tickWad, want.tickWad);
            assertEq(r.valid, want.valid);
        } catch (bytes memory err) {
            // casting to 'bytes4' reads the selector of a non-empty revert
            // forge-lint: disable-next-line(unsafe-typecast)
            assertTrue(err.length == 0 || bytes4(err) == IMarket.InsufficientGas.selector, "starved: reverts whole");
        }
    }

    // ───────────────────────────── latest ─────────────────────────────

    function test_latestReadsTheCurrentRound() public {
        _ethRounds();
        (Find find, Reading memory r) = reader.latest(address(proxy));
        assertEq(uint8(find), uint8(Find.Found));
        assertTrue(r.valid);
        assertEq(r.cursor, P1 | 8);
        assertEq(r.roundId, (uint80(1) << 64) | 8);
        assertEq(r.obs, 1_780_675_908);
        assertEq(r.time, r.obs, "seed: time = obs");
        assertEq(r.tickWad, _tickOf(155_048_367_152));
    }

    function test_latestRefusesBadRounds() public {
        (Find find,) = reader.latest(address(proxy));
        assertEq(uint8(find), uint8(Find.None), "no round yet");
        _round(agg1, 1, -1, 1_000, 1_010);
        Reading memory r;
        (find, r) = reader.latest(address(proxy));
        assertEq(uint8(find), uint8(Find.Found));
        assertFalse(r.valid, "an invalid answer is found, not valid");
        assertEq(uint8(r.skip), uint8(IMarket.SkipReason.Invalid));
        _round(agg1, 1, 100e8, 1_000, 1_010);
        agg1.setFifth(1, 256);
        (find,) = reader.latest(address(proxy));
        assertEq(uint8(find), uint8(Find.None), "a fifth word above 255 is no relayed round");
        _round(agg1, uint256(type(uint32).max) + 1, 100e8, 2_000, 2_010);
        (find,) = reader.latest(address(proxy));
        assertEq(uint8(find), uint8(Find.None), "a round past uint32 cannot be a cursor");
        proxy.setFault(MockChainlinkProxy.Fault.Future);
        (find,) = reader.latest(address(proxy));
        assertEq(uint8(find), uint8(Find.None));
    }

    // ───────────────────────────── replay data (chain 4663) ─────────────────────────────

    function _tickOf(int256 answer) internal pure returns (int256 t) {
        (, t) = FeedMath.tickWad(answer, 8);
    }

    function _twoRounds() internal {
        _round(agg1, 1, 100e8, 1_000, 1_010);
        _round(agg1, 2, 101e8, 1_100, 1_110);
        _start(P1, 1, 100e8, 1_000);
    }

    function _ethRounds() internal {
        _round(agg1, 1, 160_081_000_000, 1_780_671_400, 1_780_671_772);
        _round(agg1, 2, 159_194_489_000, 1_780_671_975, 1_780_672_175);
        _round(agg1, 3, 158_184_450_000, 1_780_672_366, 1_780_674_166);
        _round(agg1, 4, 160_185_270_000, 1_780_673_206, 1_780_674_167);
        _round(agg1, 5, 158_246_650_000, 1_780_673_821, 1_780_674_168);
        _round(agg1, 6, 157_348_318_000, 1_780_674_091, 1_780_684_382);
        _round(agg1, 7, 156_180_000_000, 1_780_675_758, 1_780_684_385);
        _round(agg1, 8, 155_048_367_152, 1_780_675_908, 1_780_684_387);
    }

    function _linkRounds() internal {
        _round(agg1, 4473, 1_112_902_583, 1_793_307_044, 1_793_307_056);
        _round(agg1, 4474, 1_106_838_600, 1_793_307_164, 1_793_307_176);
        _round(agg1, 4475, 1_100_618_000, 1_793_307_524, 1_793_309_416);
        _round(agg1, 4476, 1_113_641_130, 1_793_308_334, 1_793_309_426);
        _round(agg1, 4477, 1_122_618_000, 1_793_308_634, 1_793_309_427);
        _round(agg1, 4478, 1_116_684_649, 1_793_308_934, 1_793_309_430);
    }

    function _tslaWeekendRounds() internal {
        _round(agg1, 120, 38_254_105_000, 1_782_503_422, 1_782_503_495);
        _round(agg1, 121, 38_026_500_000, 1_782_503_903, 1_782_503_915);
        _round(agg1, 122, 37_815_730_000, 1_782_504_143, 1_782_504_155);
        _round(agg1, 123, 38_142_000_000, 1_782_691_272, 1_782_691_285);
        _round(agg1, 124, 37_933_500_000, 1_782_692_623, 1_782_692_635);
        _round(agg1, 125, 38_128_000_000, 1_782_697_364, 1_782_697_377);
        _round(agg1, 126, 38_320_500_000, 1_782_717_468, 1_782_717_481);
    }

    /// USDC/USD 0x9e6f…2546: phase 1 r40-r42 and phase 2 r1-r10, as read through the proxy.
    function _usdcPhases() internal returns (MockAggregator agg2) {
        _round(agg1, 40, 99_979_868, 1_785_252_345, 1_785_252_357);
        _round(agg1, 41, 99_972_000, 1_785_338_773, 1_785_338_785);
        _round(agg1, 42, 99_972_236, 1_785_425_178, 1_785_425_191);
        agg2 = new MockAggregator(8);
        proxy.addPhase(address(agg2));
        int256[10] memory answers = [
            int256(99_989_212),
            99_997_520,
            99_995_055,
            99_996_676,
            99_993_213,
            99_984_559,
            99_971_000,
            99_972_000,
            99_978_197,
            99_983_355
        ];
        uint256[10] memory started = [
            uint256(1_784_905_232),
            1_784_991_647,
            1_785_078_058,
            1_785_164_479,
            1_785_165_259,
            1_785_251_668,
            1_785_338_081,
            1_785_424_507,
            1_785_510_933,
            1_785_597_360
        ];
        for (uint256 i; i < 10; ++i) {
            _round(agg2, i + 1, answers[i], started[i], started[i] + 13);
        }
    }
}
