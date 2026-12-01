// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 §4.2, §5.2, §5.3 on Pool markets: commits (I11), maturity at the first pair whose older write is after
/// the commit's second (I8), due tickets before any later reading (I9), rule A, and the two-observation window's edge
/// cases.
contract MarketMaturityTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
        _openBoth(m, pool, 1 ether);
    }

    // ───────────────────────────── commits (I11) ─────────────────────────────

    /// An idle Active commit pays the newest pair first, so its ticket's base is everything stored before it.
    function test_poolCommitPaysNewestWhenIdle() public {
        _warp(5);
        pool.swap(100);
        _warp(1);
        pool.touch();
        (uint256 up0, uint256 down0) = m.pots();
        _mint(m, carol, UP, 0.01 ether);
        (uint256 up1, uint256 down1) = m.pots();
        assertEq(m.state().lastTickWad, 100e18);
        uint256 paid = KeepMath.lossPayment(down0, KeepMath.keepWad(100, 100e18), DUST);
        assertEq(up1, up0 + paid);
        assertEq(down1, down0 - paid);
    }

    /// A commit into a waiting queue applies nothing (rule A), even with a newer pair stored.
    function test_commitIntoPendingQueueMovesNothing() public {
        _mint(m, carol, UP, 0.01 ether);
        _warp(5);
        pool.swap(100);
        _warp(1);
        pool.touch();
        IMarket.State memory s0 = m.state();
        _mint(m, alice, DOWN, 0.01 ether);
        uint256 quarter = _shares(m, UP, alice) / 4;
        vm.prank(alice);
        m.commitRedeem(UP, quarter, alice, address(0));
        IMarket.State memory s1 = m.state();
        assertEq(s1.lastTickWad, s0.lastTickWad);
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.downPot, s0.downPot);
        assertEq(s1.lastObs, s0.lastObs);
    }

    /// commitRedeem syncs first, so the minimum is tested at the NAV the queue starts from.
    function test_commitRedeemValueAfterSync() public {
        uint256 sh = _shares(m, UP, alice);
        _warp(5);
        pool.swap(-500);
        _warp(1);
        pool.touch();
        vm.recordLogs();
        _redeem(m, alice, UP, sh / 2);
        (uint256 up,) = m.pots();
        IMarket.State memory s = m.state();
        assertEq(s.lastTickWad, -500e18);
        uint256 value = NavMath.ethForRedeem(sh / 2, up, s.upSupply, V, A);
        (IMarket.Ticket memory t,) = m.ticket(2);
        assertEq(t.amount, sh / 2);
        // the Committed event's value is the post-sync indicative value
        assertEq(_lastCommittedValue(), value);
    }

    // ───────────────────────────── maturity (I8) ─────────────────────────────

    /// The pair that straddles the commit (its older write in the commit's own second) never matures it: the
    /// ticket fills at T_end of the next second.
    function test_sameSecondReadingNeverMatures() public {
        uint256 id = _mint(m, carol, UP, 0.01 ether);
        // a write in the commit's own second, after the commit: the straddling pair reads 100
        pool.swap(100);
        _warp(1);
        pool.swap(200);
        _exec(m);
        assertTrue(!m.matured(id));
        (, bool pending) = m.ticket(id);
        assertTrue(pending);
        _warp(1);
        pool.touch();
        _exec(m);
        (, pending) = m.ticket(id);
        assertTrue(!pending);
        // T_end(c + 1) = 200, never the straddling 100
        assertEq(m.state().lastTickWad, 200e18);
    }

    /// The anchor's successor written in the commit's second is skipped; the pair after it matures the ticket.
    function test_maturingSameSecondWriteAfterCommit() public {
        _mint(m, carol, UP, 0.01 ether);
        pool.touch(); // the commit second's write
        _warp(1);
        pool.swap(300); // a: T_end(c + 1) = 300
        _warp(1);
        pool.swap(-300); // b
        _exec(m);
        assertEq(m.state().lastTickWad, 300e18);
        assertEq(m.state().lastTime, uint40(block.timestamp - 1));
    }

    /// While the head is Pending, pokes and executes move nothing (rule A).
    function test_pokeWithPendingHeadMovesNothing() public {
        _mint(m, carol, UP, 0.01 ether);
        _warp(1);
        pool.swap(400); // a exists, b does not
        IMarket.State memory s0 = m.state();
        vm.prank(keeper);
        IMarket.Progress memory p = m.poke();
        assertEq(p.readings, 0);
        assertEq(p.tickets, 0);
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.lastTickWad, s0.lastTickWad);
        assertEq(s1.lastObs, s0.lastObs);
    }

    /// A ticket executes at the NAV right after its own pair, whatever was stored after it.
    function test_ticketExecutesAtItsPairNav() public {
        (uint256 up0, uint256 down0) = m.pots();
        IMarket.State memory s0 = m.state();
        _mint(m, carol, UP, 0.1 ether);
        _pair(pool, 250); // the maturing pair reads 250
        _warp(10);
        pool.swap(-900); // later writes, a crash
        _warp(1);
        pool.touch();
        _exec(m);
        uint256 paid = KeepMath.lossPayment(down0, KeepMath.keepWad(100, 250e18), DUST);
        uint256 upAt = up0 + paid;
        FeeMath.Split memory f = FeeMath.mintSplit(0.1 ether, upAt, down0 - paid, false, true);
        uint256 shares = NavMath.sharesForMint(f.net, upAt + f.toOwn, s0.upSupply, V, A);
        assertEq(_shares(m, UP, carol), shares);
        // the crash pair applied only after the ticket: once the queue is empty the same call is an idle poke,
        // which pays one merged move to the newest pair
        assertEq(m.state().lastTickWad, -900e18);
    }

    /// I9: a split budget resumes on the stored NAV and never applies a second move between due tickets.
    function test_batchResumesWithoutSecondMove() public {
        for (uint256 i; i < 5; ++i) {
            _mint(m, carol, i % 2 == 0 ? UP : DOWN, 0.01 ether);
        }
        _pair(pool, 120);
        _warp(3);
        pool.swap(-700);
        _warp(1);
        pool.touch();
        vm.prank(keeper);
        IMarket.Progress memory p = m.execute(2, keeper);
        assertTrue(p.more);
        assertEq(p.tickets, 2);
        assertEq(m.state().lastTickWad, 120e18);
        vm.prank(keeper);
        p = m.execute(2, keeper);
        assertEq(m.state().lastTickWad, 120e18);
        // every due ticket settled at the 120 reading; only then does the idle market take the later pair
        vm.expectEmit(true, true, true, false, address(m));
        emit IMarket.Rebalanced(uint40(block.timestamp - 1), 0, 0, 0, 0, false, 0, 0, 0);
        vm.prank(keeper);
        p = m.execute(64, keeper);
        assertEq(p.tickets, 1);
        assertEq(p.readings, 1);
        assertEq(m.state().lastTickWad, -700e18);
        (uint64 head, uint64 tail) = m.queue();
        assertEq(head, tail);
    }

    // ────────────────────── the two-observation window's edge cases ──────────────────────

    /// A quiet ring is no move, whatever the live tick
    /// does, until the pool stores the next write.
    function test_staleRingNoMove() public {
        _warp(3600);
        IMarket.State memory s0 = m.state();
        // the live tick moves 1% without writing a pair the market can read: slot0's tick is poisoned anyway
        vm.prank(keeper);
        m.poke();
        IMarket.State memory s1 = m.state();
        assertEq(s1.lastTickWad, s0.lastTickWad);
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.lastObs, s0.lastObs);
    }

    /// The resume write pays the whole move once (readings are levels, nothing is forgiven).
    function test_resumePaysWholeMove() public {
        (uint256 up0, uint256 down0) = m.pots();
        _warp(3600);
        pool.swap(100); // the resume write records the old tick over the gap
        _warp(1);
        pool.swap(250); // T_end of the previous second: 100
        _warp(1);
        pool.touch(); // T_end: 250
        vm.prank(keeper);
        m.poke(); // idle: one merged move to the newest pair
        assertEq(m.state().lastTickWad, 250e18);
        (uint256 up1, uint256 down1) = m.pots();
        uint256 paid = KeepMath.lossPayment(down0, KeepMath.keepWad(100, 250e18), DUST);
        assertEq(up1, up0 + paid);
        assertEq(down1, down0 - paid);
    }

    function _lastCommittedValue() internal view returns (uint256 value) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            if (logs[i - 1].topics[0] == IMarket.Committed.selector) {
                IMarket.CommitInfo memory info = abi.decode(logs[i - 1].data, (IMarket.CommitInfo));
                return info.value;
            }
        }
        revert("no Committed log");
    }
}
