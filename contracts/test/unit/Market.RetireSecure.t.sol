// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Fix round 3, item 2 (re-review oracle Medium): nothing secured the retire barrier's freeze pair, and a lost freeze
/// pair froze the market unpaid, so whoever acted next chose every holder's frozen NAV: poke and the stored move paid,
/// wait one lap of the ring and it was forgiven. Now a Sunset Pool commit secures what is ahead of it as an Active one
/// does (the pre-latch barriers, then the freeze pair at FREEZE_KEY), and a lost freeze pair re-latches the retire
/// barrier, so the move merges into the next pair after the re-latch (core.md §5.10, I12). The review's PoC
/// (review2/oracle4/PoC.RetireOption.t.sol::test_soleActorPicksEveryHoldersFrozenNav) is inverted here.
contract MarketRetireSecureTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    uint256 internal constant FREEZE_KEY = type(uint256).max;
    uint256 internal constant RELATCH_KEY = type(uint256).max - 1;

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

    function _securedOf(uint256 key) internal view returns (uint256) {
        return uint256(vm.load(address(m), keccak256(abi.encode(key, uint256(12)))));
    }

    function _retire() internal {
        registry.setRetired(address(m), true);
        _warp(1);
        m.retire();
    }

    /// Drives the market to Frozen, executing everything, and returns bob's ETH gain.
    function _settleAll(uint256 b0) internal returns (uint256) {
        for (uint256 k; k < 6 && m.status() != IMarket.Status.Frozen; ++k) {
            _exec(m);
            if (m.status() != IMarket.Status.Frozen) _writes(2);
        }
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertTrue(_solvent(m));
        return bob.balance - b0;
    }

    // ───────────────────────────── the review's PoC, inverted ─────────────────────────────

    /// Bob's full DOWN redeem commits after the freeze pair (+50) is stored: his commit secures it, so a prompt poke
    /// and a lap of the ring with nobody acting give him the same exit.
    function _bobAfterStored(bool prompt) internal returns (uint256) {
        _setUp(8);
        uint256 sh = _shares(m, DOWN, bob);
        _retire();
        _warp(1);
        pool.swap(50);
        _warp(1);
        pool.touch();
        _warp(1);
        _redeem(m, bob, DOWN, sh);
        assertTrue(_securedOf(FREEZE_KEY) != 0, "the Sunset commit secured the freeze pair");
        uint256 b0 = bob.balance;
        if (prompt) {
            vm.prank(keeper);
            m.poke();
        }
        _writes(8);
        return _settleAll(b0);
    }

    function test_soleActorCannotPickTheFrozenNav() public {
        uint256 snap = vm.snapshotState();
        uint256 prompt = _bobAfterStored(true);
        vm.revertToState(snap);
        uint256 late = _bobAfterStored(false);
        assertEq(late, prompt, "waiting out the ring no longer moves any holder's frozen NAV");
        assertLt(prompt, 6 ether, "the stored +50 move was paid");
    }

    /// Bob commits while the freeze pair is still Pending, so his commit cannot secure it, and waits out the ring. The
    /// pair is lost, the next poke re-latches, and the next pair after the re-latch pays the whole move: while the
    /// price holds, his exit is the prompt one to the wei. The move is merged, never forgiven.
    function _bobWhilePending(bool prompt) internal returns (uint256) {
        _setUp(8);
        uint256 sh = _shares(m, DOWN, bob);
        _retire();
        _warp(1);
        _redeem(m, bob, DOWN, sh);
        assertEq(_securedOf(FREEZE_KEY), 0, "nothing stored yet to secure");
        pool.swap(50);
        _warp(1);
        pool.touch();
        uint256 b0 = bob.balance;
        if (prompt) {
            vm.prank(keeper);
            m.poke();
        } else {
            _writes(8);
            vm.expectEmit(address(m));
            emit IMarket.Relatched(uint40(block.timestamp), pool.index());
            vm.prank(keeper);
            m.poke();
            assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
            assertEq(bob.balance, b0, "nothing settles at the re-latch");
        }
        return _settleAll(b0);
    }

    function test_aLostFreezePairMergesTheMoveIntoTheRelatchedPair() public {
        uint256 snap = vm.snapshotState();
        uint256 prompt = _bobWhilePending(true);
        vm.revertToState(snap);
        uint256 late = _bobWhilePending(false);
        assertEq(late, prompt);
    }

    // ───────────────────────────── pre-latch barriers ─────────────────────────────

    /// A pre-latch mint still Pending at retire() is secured by the first Sunset commit after its pair is stored,
    /// together with the freeze pair, so the ring may then turn freely: the mint fills on its own pair, never
    /// ReadingLost, and the market freezes on the secured freeze pair.
    function test_sunsetCommitSecuresAPreLatchBarrierAndTheFreezePair() public {
        _setUp(8);
        uint256 t = _mint(m, carol, UP, 0.05 ether);
        _retire(); // T is pre-latch and Pending: retire()'s secure stores nothing
        _warp(1);
        pool.swap(50);
        _warp(1);
        pool.touch();
        assertEq(_securedOf(t), 0);
        _warp(1);
        uint256 r = _redeem(m, bob, DOWN, _shares(m, DOWN, bob) / 2);
        assertTrue(_securedOf(t) != 0, "the pre-latch barrier");
        assertTrue(_securedOf(FREEZE_KEY) != 0, "and the freeze pair");
        _writes(12); // both anchors are overwritten
        (uint256 up0,) = m.pots();
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        uint256 executed;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            assertTrue(logs[i].topics[0] != IMarket.Refunded.selector, "nothing refunded");
            assertTrue(logs[i].topics[0] != IMarket.Relatched.selector, "nothing re-latched");
            if (logs[i].topics[0] == IMarket.Executed.selector) {
                uint256 id = uint256(logs[i].topics[1]);
                assertTrue(id == t || id == r);
                ++executed;
            }
        }
        assertEq(executed, 2);
        (uint256 up1,) = m.pots();
        assertGt(up1, up0, "the +50 move paid UP");
    }

    /// A Sunset commit with a pre-latch barrier still Pending secures nothing past it: the freeze pair is Pending too.
    function test_pendingPreLatchBarrierStopsTheSunsetSecure() public {
        _setUp(8);
        _mint(m, carol, UP, 0.05 ether);
        _retire();
        _warp(1);
        pool.touch(); // only the older write of both pairs
        _redeem(m, bob, DOWN, _shares(m, DOWN, bob) / 2);
        assertEq(_securedOf(FREEZE_KEY), 0);
    }

    // ───────────────────────────── the re-latched barrier ─────────────────────────────

    /// The re-latch restarts the Silent clock: with no write after it, the market freezes Silent MAX_WAIT later, not
    /// before. The pre-latch/post-latch partition stays at the latch.
    function test_relatchedBarrierFreezesSilentAfterMaxWait() public {
        _setUp(4);
        _retire();
        uint40 latch = m.state().retireTime;
        _writes(5);
        vm.prank(keeper);
        m.poke();
        assertEq(_securedOf(RELATCH_KEY) >> 16, block.timestamp, "re-latched now");
        assertEq(m.state().retireTime, latch, "the partition stays at the latch");
        assertEq(m.needsWork().barrier, uint40(block.timestamp));
        _warp(MAX_WAIT - 1);
        vm.prank(keeper);
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
        _warp(1);
        (uint256 up, uint256 down) = m.pots();
        vm.expectEmit(address(m));
        emit IMarket.Frozen(IMarket.FreezeReason.Silent, up, down);
        vm.prank(keeper);
        m.poke();
    }

    /// A Feed market's Sunset commit still reads no source: Chainlink rounds are kept by id, never lost.
    function test_feedSunsetCommitReadsNoSource() public {
        _deployCore();
        (MockChainlinkProxy proxy, MockAggregator agg) = _newFeed(2_000e8);
        IMarketApi fm = _listFeed(proxy, IMarket.FeedClass.Crypto);
        _mint(fm, alice, UP, 1 ether);
        _mint(fm, bob, DOWN, 1 ether);
        _warp(61);
        agg.setRound(2, 2_001e8, block.timestamp, block.timestamp);
        _exec(fm);
        registry.setRetired(address(fm), true);
        fm.retire();
        vm.expectCall(address(proxy), bytes(""), 0);
        vm.expectCall(address(agg), bytes(""), 0);
        _redeem(fm, alice, UP, _shares(fm, UP, alice) / 2);
    }

    // ───────────────────────────── fix round 4: a Sunset commit re-latches a lost freeze barrier ─────────────────

    /// Bob's full DOWN exit, committed after the freeze pair was stored but after the retire anchor was overwritten
    /// (a write in the latch's own second takes a slot, so the anchor goes up to two writes before the pair). The
    /// same writes run in both schedules; only the moment of the first poke differs.
    function _earlyLossRun(bool pokeAtOnce) internal returns (uint256 got) {
        _setUp(4);
        uint256 sh = _shares(m, DOWN, bob);
        _retire();
        uint256 r = block.timestamp;
        uint16 k = pool.index(); // retireAnchor
        pool.swap(50); // a write in the latch's own second, after retire(): one ring slot
        _warp(1);
        pool.touch(); // a: T_end(R + 1) = 50
        _warp(1);
        pool.touch(); // b: the freeze pair (a, b) is stored, reading +50
        _warp(1);
        pool.swap(-80); // overwrites slot k (the anchor); a and b are still in the ring
        (uint32 tsK,,,) = pool.observations(k);
        (uint32 tsB,,,) = pool.observations(uint16((uint256(k) + 3) % 4));
        assertGt(tsK, r, "the retire anchor is overwritten");
        assertEq(tsB, r + 2, "the freeze pair's newer write is still stored");
        // bob's commit finds the freeze barrier Lost and re-latches at its own moment
        vm.recordLogs();
        _redeem(m, bob, DOWN, sh);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool relatched;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Relatched.selector) relatched = true;
        }
        assertTrue(relatched, "the Sunset commit re-latched");
        assertEq(_securedOf(RELATCH_KEY) >> 16, block.timestamp, "at the commit's moment");
        uint256 b0 = bob.balance;
        bool poked = pokeAtOnce;
        if (poked) {
            vm.prank(keeper);
            m.poke();
        }
        for (uint256 i = 4; i <= 9; ++i) {
            _warp(1);
            if (i == 5) pool.swap(50); // R + 5: the price comes back to +50
            else pool.touch();
            if (!poked && i == 6) {
                vm.prank(keeper);
                m.poke();
                poked = true;
            } else if (poked) {
                _exec(m);
            }
        }
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertTrue(_solvent(m));
        got = bob.balance - b0;
    }

    /// The re-review's PoC (review2/oracle5 PoC.FreezeEarlyLoss) inverted: with the pair stored but the anchor gone,
    /// a first poke at R + 3 paid bob 14.648 ETH and one at R + 6 paid 5.730 ETH. Now the commit itself re-latches
    /// (_secureSunset treats Lost as the advance does), so the first actor after the loss fixes the moment and no
    /// later schedule moves bob's frozen NAV.
    function test_sunsetCommitRelatchesALostFreezeBarrierSoNoPokeMomentPicksTheNav() public {
        uint256 snap = vm.snapshotState();
        uint256 prompt = _earlyLossRun(true);
        vm.revertToState(snap);
        uint256 late = _earlyLossRun(false);
        assertEq(prompt, late, "the poke moment no longer picks the frozen NAV");
        assertGt(prompt, 0);
    }
}
