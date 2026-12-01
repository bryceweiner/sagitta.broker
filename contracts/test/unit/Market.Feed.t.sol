// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 §4.3, §4.4 and §5.3 on Feed markets (I8, I9, I10, I15, I36): every round once and in order, maturity by
/// observation time more than FEED_LAG after the commit, the CLOSURE flag, repeated prices as readings, invalid rounds
/// consumed without effect, flagged steps applied unpaid, MAX_READINGS per call, and the MAX_WAIT freeze.
contract MarketFeedTest is MarketFixture {
    MockChainlinkProxy internal proxy;
    MockAggregator internal agg;
    IMarketApi internal m;
    uint256 internal nextRound = 2;

    int256 internal constant P0 = 2_000e8;

    function _setUpFeed(IMarket.FeedClass cls) internal {
        _deployCore();
        (proxy, agg) = _newFeed(P0);
        m = _listFeed(proxy, cls);
    }

    /// A round observed `dt` seconds from now (startedAt = updatedAt = obs); the clock moves to it.
    function _round(uint256 dt, int256 answer) internal returns (uint256 id) {
        _warp(dt);
        id = nextRound++;
        agg.setRound(id, answer, block.timestamp, block.timestamp);
    }

    /// The same, with the relayed flags the signers would set.
    function _round(uint256 dt, int256 answer, uint8 flags) internal returns (uint256 id) {
        id = _round(dt, answer);
        agg.setFlags(id, flags);
    }

    /// What the readings in `logs` paid in all (Rebalanced's paid).
    function _paid(Vm.Log[] memory logs) internal view returns (uint256 paid) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Rebalanced.selector) continue;
            (,,,,, uint256 p,,) =
                abi.decode(logs[i].data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
            paid += p;
        }
    }

    function _openFeed() internal {
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _round(61, P0 + 1);
        _exec(m);
        assertTrue(m.isLive(UP) && m.isLive(DOWN));
    }

    function _tick(int256 answer) internal pure returns (int256 t) {
        (, t) = FeedMath.tickWad(answer, 8);
    }

    function test_feedCommitReadsNoOracle() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        _round(10, P0 * 2);
        vm.expectCall(address(proxy), bytes(""), 0);
        _mint(m, carol, UP, 0.01 ether);
        _redeem(m, alice, UP, _shares(m, UP, alice) / 2);
        assertEq(m.state().lastTickWad, _tick(P0 + 1));
    }

    /// Rounds are never merged: +1% then -1% pays both legs in order, unlike their net (zero).
    function test_everyRoundAppliesInIdOrder() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        (uint256 up0, uint256 down0) = m.pots();
        _round(30, (P0 + 1) * 101 / 100);
        _round(30, P0 + 1);
        vm.prank(keeper);
        IMarket.Progress memory p = m.poke();
        assertEq(p.readings, 2);
        (uint256 up1, uint256 down1) = m.pots();
        // the first leg pays UP, the second pays most of it back to DOWN, and the net is not zero
        uint256 d1 = uint256(_tick((P0 + 1) * 101 / 100) - _tick(P0 + 1));
        uint256 paid1 = KeepMath.lossPayment(down0, KeepMath.keepWad(100, d1), DUST);
        uint256 d2 = uint256(_tick((P0 + 1) * 101 / 100) - _tick(P0 + 1));
        uint256 paid2 = KeepMath.lossPayment(up0 + paid1, KeepMath.keepWad(100, d2), DUST);
        assertEq(up1, up0 + paid1 - paid2);
        assertEq(down1, down0 - paid1 + paid2);
        assertTrue(up1 != up0);
        assertEq(m.state().cursor, (uint48(1) << 32) | 4);
    }

    /// A ticket matures at the first valid round observed more than FEED_LAG after its commit, and executes before
    /// the next round applies.
    function test_roundWithinFeedLagMaturesNothing() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        uint256 id = _mint(m, carol, UP, 0.1 ether);
        _round(60, P0 + 5); // obs - FEED_LAG == commitTime: not after it
        vm.prank(keeper);
        m.poke();
        assertTrue(!m.matured(id));
        (, bool pending) = m.ticket(id);
        assertTrue(pending);
        _round(1, P0 + 9); // matures
        _round(5, P0 * 3); // a later round, not yet applied when the ticket fills
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 executedAt;
        uint256 rebalances;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IMarket.Rebalanced.selector) ++rebalances;
            if (logs[i].topics[0] == IMarket.Executed.selector) executedAt = rebalances;
        }
        // one round, then the execution, then the later round
        assertEq(executedAt, 1);
        assertEq(rebalances, 2);
        assertGt(_shares(m, UP, carol), 0);
    }

    /// A step of 1.2214x or more that the signers flag STEP applies unpaid: the base moves and tickets mature, but no
    /// pot pays (V2-25).
    function test_stepRoundMaturesTicketsUnpaid() public {
        _setUpFeed(IMarket.FeedClass.Equity24x5);
        _openFeed();
        (uint256 up0, uint256 down0) = m.pots();
        uint256 id = _mint(m, carol, DOWN, 0.1 ether);
        _round(61, (P0 + 1) / 2, FeedReading.STEP); // a 2:1 split shown unadjusted
        vm.recordLogs();
        _exec(m);
        assertEq(_paid(vm.getRecordedLogs()), 0, "the step pays nothing");
        (, bool pending) = m.ticket(id);
        assertTrue(!pending);
        IMarket.State memory s = m.state();
        assertEq(s.lastTickWad, _tick((P0 + 1) / 2));
        // pots moved only by carol's mint, never by the step
        uint256 fee = FeeMath.feeOf(0.1 ether);
        assertEq(s.upPot + s.downPot - up0 - down0, 0.1 ether - fee * 3 / 10 - fee / 10);
        // the next real move pays from the new base
        _round(30, (P0 + 1) / 2 * 101 / 100);
        vm.prank(keeper);
        m.poke();
        assertGt(m.state().upPot, s.upPot);
    }

    /// A repeated price is a reading (Jupiter repeats prices at new block ids): it applies, moves nothing, and
    /// matures the waiting ticket, which the poke then fills.
    function test_repeatedPriceMaturesTickets() public {
        _setUpFeed(IMarket.FeedClass.Equity24x5);
        _openFeed();
        uint256 id = _mint(m, carol, UP, 0.1 ether);
        _round(1 days, P0 + 1);
        _round(1 days, P0 + 1);
        vm.recordLogs();
        vm.prank(keeper);
        m.poke();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            assertTrue(logs[i].topics[0] != IMarket.ReadingSkipped.selector, "nothing is held");
        }
        assertEq(_paid(logs), 0, "a repeat moves nothing");
        (, bool pending) = m.ticket(id);
        assertFalse(pending, "the first repeat matured the ticket");
        assertGt(_shares(m, UP, carol), 0);
    }

    /// The round that ends a closure, flagged CLOSURE, pays the gap but matures nothing new; the next round in session
    /// matures. An 80 h closure never freezes the market.
    function test_closureRoundPaysButMaturesNothingNew() public {
        _setUpFeed(IMarket.FeedClass.Equity24x5);
        _openFeed();
        uint256 id = _mint(m, carol, UP, 0.1 ether);
        _warp(80 hours);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        (uint256 up0,) = m.pots();
        _round(0, P0 * 102 / 100, FeedReading.CLOSURE); // the open: pays the gap
        vm.prank(keeper);
        m.poke();
        (, bool waiting) = m.ticket(id);
        assertTrue(waiting && !m.matured(id), "the opening print fills nothing");
        (uint256 up1,) = m.pots();
        assertGt(up1, up0);
        _round(61, P0 * 103 / 100); // in session
        _exec(m);
        (, bool pending) = m.ticket(id);
        assertTrue(!pending);
        assertGt(_shares(m, UP, carol), 0);
    }

    /// A feed that stops (deprecation, an access controller) freezes after MAX_WAIT; redeems reach the frozen NAV and
    /// commitRedeem never needs the feed.
    function test_revertingFeedReachesFrozenNav() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        uint256 id = _mint(m, carol, UP, 0.1 ether);
        proxy.setFault(MockChainlinkProxy.Fault.Revert);
        _redeem(m, alice, UP, _shares(m, UP, alice));
        _warp(MAX_WAIT - 1);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
        _warp(1);
        uint256 c0 = carol.balance;
        uint256 a0 = alice.balance;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(carol.balance - c0, 0.1 ether);
        assertGt(alice.balance, a0);
        (, bool pending) = m.ticket(id);
        assertTrue(!pending);
    }

    /// A persistent invalid answer is consumed without effect and leads to the MAX_WAIT freeze.
    function test_persistentInvalidAnswerFreezesAtMaxWait() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        _mint(m, carol, UP, 0.1 ether);
        for (uint256 i; i < 3; ++i) {
            _round(2 days, 0);
        }
        _warp(1 days + 1);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
    }

    /// At most MAX_READINGS (32) round reads per call; the rest wait for the next call.
    function test_readsCappedPerCall() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        for (uint256 i; i < 40; ++i) {
            // casting to 'int256' is safe because i < 40
            // forge-lint: disable-next-line(unsafe-typecast)
            _round(1, P0 + int256(i) * 1e6 + 7);
        }
        vm.prank(keeper);
        IMarket.Progress memory p = m.poke();
        assertTrue(p.more);
        assertEq(p.readings, 32);
        vm.prank(keeper);
        p = m.poke();
        assertTrue(!p.more);
        assertEq(p.readings, 8);
        // casting to 'uint48' is safe because a few dozen rounds were written
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(m.state().cursor, (uint48(1) << 32) | uint48(nextRound - 1));
    }

    /// An exchange-rate market (18 decimals, wstETH/stETH): seeded at the 18-decimal tick, filled more than FEED_LAG
    /// after the commit, and a 0.05% rate step pays exactly lossPayment(loser, keepWad(100, du)).
    function test_exchangeRateMarketAt18Decimals() public {
        _deployCore();
        MockAggregator xr = new MockAggregator(18);
        MockChainlinkProxy p = new MockChainlinkProxy();
        p.addPhase(address(xr));
        xr.setRound(1, 1_248_342_765_338_037_509, block.timestamp, block.timestamp);
        IMarketApi x = _listFeed(p, IMarket.FeedClass.Crypto);
        (, int256 t0) = FeedMath.tickWad(1_248_342_765_338_037_509, 18);
        assertEq(x.state().lastTickWad, t0);
        _mint(x, alice, UP, 1 ether);
        _mint(x, bob, DOWN, 1 ether);
        _warp(61);
        xr.setRound(2, 1_248_400_000_000_000_000, block.timestamp, block.timestamp);
        _exec(x);
        assertTrue(x.isLive(UP) && x.isLive(DOWN));
        (uint256 up0, uint256 down0) = x.pots();
        _warp(3_600);
        xr.setRound(3, 1_249_024_000_000_000_000, block.timestamp, block.timestamp);
        vm.prank(keeper);
        x.poke();
        (, int256 t2) = FeedMath.tickWad(1_248_400_000_000_000_000, 18);
        (, int256 t3) = FeedMath.tickWad(1_249_024_000_000_000_000, 18);
        // casting to 'uint256' is safe because the rate rose
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 paid = KeepMath.lossPayment(down0, KeepMath.keepWad(100, uint256(t3 - t2)), DUST);
        (uint256 up1, uint256 down1) = x.pots();
        assertEq(up1, up0 + paid);
        assertEq(down1, down0 - paid);
        assertGt(paid, down0 / 25, "about 4.9% of the losing pot for a 0.05% step");
        assertTrue(_solvent(x));
    }

    /// The same prices on an 8-decimal and an 18-decimal feed give two markets the same books: the same mints, rounds
    /// and executions leave identical pots, supplies and clocks.
    function testFuzz_marketSameAt8And18Decimals(uint256 p0, int256 bps1, int256 bps2, uint256 mintUp) public {
        _deployCore();
        int256 a = int256(bound(p0, 1e6, 1e14));
        int256[3] memory px = [a, a * (10_000 + bound(bps1, -2_000, 2_000)) / 10_000, int256(0)];
        px[2] = px[1] * (10_000 + bound(bps2, -2_000, 2_000)) / 10_000;
        if (px[1] <= 0 || px[2] <= 0) return;
        uint256 up = bound(mintUp, 1e15, 10 ether);
        (MockChainlinkProxy p8, MockAggregator a8) = _newFeed(a);
        MockAggregator a18 = new MockAggregator(18);
        MockChainlinkProxy p18 = new MockChainlinkProxy();
        p18.addPhase(address(a18));
        a18.setRound(1, a * 1e10, block.timestamp, block.timestamp);
        IMarketApi m8 = _listFeed(p8, IMarket.FeedClass.Crypto);
        IMarketApi m18 = _listFeed(p18, IMarket.FeedClass.Crypto);
        IMarketApi[2] memory ms = [m8, m18];
        for (uint256 i; i < 2; ++i) {
            _mint(ms[i], alice, UP, up);
            _mint(ms[i], bob, DOWN, 1 ether);
        }
        for (uint256 r = 1; r < 3; ++r) {
            _warp(61);
            a8.setRound(r + 1, px[r], block.timestamp, block.timestamp);
            a18.setRound(r + 1, px[r] * 1e10, block.timestamp, block.timestamp);
            _exec(m8);
            _exec(m18);
        }
        IMarket.State memory s8 = m8.state();
        IMarket.State memory s18 = m18.state();
        assertEq(keccak256(abi.encode(s8)), keccak256(abi.encode(s18)), "the same books at either decimals");
        assertTrue(_solvent(m8) && _solvent(m18));
    }

    /// I20: a gas-starved read reverts the whole call; it never yields None, a refund or a freeze.
    function test_gasStarvedReadRevertsInsufficientGas() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        _mint(m, carol, UP, 0.1 ether);
        _warp(MAX_WAIT);
        vm.prank(keeper);
        (bool ok, bytes memory ret) = address(m).call{gas: 90_000}(abi.encodeCall(IMarketApi.poke, ()));
        assertTrue(!ok);
        // casting to 'bytes4' is intended: the revert's selector
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IMarket.InsufficientGas.selector);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
    }

    /// Fix round 3 (re-review oracle Low): Chainlink confirms ten aggregators on the proxy that never report before a
    /// live one. Before, every call read the cursor's phase and three empty ones and returned None, so a waiting
    /// ticket froze the market Silent after MAX_WAIT although the live phase had rounds. Now each EmptyPhases skip
    /// keeps its progress and one poke crosses the whole run (three phases per reading, MAX_READINGS per call).
    function test_aRunOfEmptyPhasesNeverStrandsTheMarket() public {
        _setUpFeed(IMarket.FeedClass.Crypto);
        _openFeed();
        uint256 id = _mint(m, carol, UP, 0.01 ether);
        for (uint256 i; i < 10; ++i) {
            proxy.addPhase(address(new MockAggregator(8)));
        }
        MockAggregator live = new MockAggregator(8);
        uint16 ph = proxy.addPhase(address(live));
        _warp(61);
        live.setRound(1, P0 + 3, block.timestamp, block.timestamp);
        uint256 s0 = _shares(m, UP, carol);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 skips;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.ReadingSkipped.selector) ++skips;
        }
        assertEq(skips, 3, "phases 1-9 passed in three skips");
        assertEq(m.state().cursor, (uint48(ph) << 32) | 1, "the live phase's round 1 applied");
        assertEq(m.state().lastTickWad, _tick(P0 + 3));
        assertGt(_shares(m, UP, carol), s0, "the waiting mint filled");
        (IMarket.Ticket memory t,) = m.ticket(id);
        assertEq(t.amount, 0, "settled");
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
    }
}
