// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {LibClone} from "solady/utils/LibClone.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IV4PoolOracle} from "../../src/interfaces/IV4.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {V4Kit} from "../utils/V4Kit.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice An oracle stand-in whose two views fail in one chosen way.
contract BrokenOracle {
    uint256 public mode; // 0 revert, 1 a 96-byte reply, 2 burn all gas, 3 a dirty tick word, 4 status 3

    function setMode(uint256 m) external {
        mode = m;
    }

    fallback() external {
        uint256 m = mode;
        if (m == 0) revert("broken");
        if (m == 2) {
            while (true) {}
        }
        assembly {
            mstore(0, 1)
            mstore(32, 7)
            mstore(64, 5)
            mstore(96, 0)
            if eq(m, 1) { return(0, 96) }
            if eq(m, 3) {
                mstore(64, shl(30, 1))
                mstore(32, shl(30, 1))
            }
            if eq(m, 4) { mstore(0, 3) }
            return(0, 128)
        }
    }
}

/// W3 (C3; core.md §4.6, I39, I42, I44): the Market's V4 kind on real V4PoolOracle clones. A ticket committed at c
/// fills at the reading of c + 1, whatever is posted when and in what order; idle moves take only a reading of now - 1
/// or now - 2; the seed accepts one up to 120 s old and never pays; retire, the freeze reading and its re-latch; rule A;
/// failed oracle reads revert the call; nothing ever reads the PoolManager.
contract MarketV4Test is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
    }

    // ───────────────────────────── seed ─────────────────────────────

    function test_seedTakesTheNewestRecentReading() public view {
        IMarket.State memory st = m.state();
        assertEq(st.lastTime, block.timestamp - 1);
        assertEq(st.lastObs, block.timestamp - 1);
        assertEq(st.lastTickWad, 1000e18);
        assertEq(uint8(m.config().kind), uint8(IMarket.MarketKind.V4));
        assertEq(m.config().proofFee, FEE);
        assertFalse(m.config().upOnRise);
    }

    /// SEED_AGE = 120 s: a reading 120 s old seeds, 121 s does not, and none does not.
    function test_seedAgeBoundary() public {
        address o = _newOracle();
        IMarketApi u = _unseeded(o);
        vm.expectRevert(IMarket.NoReading.selector);
        u.seed{value: 2 * DUST}();
        _post(o, uint32(block.timestamp - 1), 5);
        _warp(119);
        u.seed{value: 2 * DUST}(); // 120 s old
        address o2 = _newOracle();
        _post(o2, uint32(block.timestamp - 1), 5);
        _warp(120); // 121 s old
        u = _unseeded(o2);
        vm.expectRevert(IMarket.NoReading.selector);
        u.seed{value: 2 * DUST}();
    }

    function _unseeded(address o) internal returns (IMarketApi) {
        IMarket.Config memory c = _config(IMarket.MarketKind.V4, o, false, IMarket.FeedClass.Crypto);
        c.proofFee = FEE;
        return IMarketApi(LibClone.clone(address(impl), MarketArgs.encode(c, 100)));
    }

    /// I42: the seed never pays, whatever its tick: both sides are dead until their first fills, which execute after
    /// their own target reading moved the base.
    function testFuzz_seedTickNeverPays(int24 seedTick, int24 fillTick) public {
        seedTick = int24(bound(seedTick, -200_000, 200_000));
        fillTick = int24(bound(fillTick, -200_000, 200_000));
        address o = _newOracle();
        IMarketApi a = _listV4(o, FEE, seedTick);
        _mintV4(a, alice, UP, 1 ether);
        _mintV4(a, bob, DOWN, 1 ether);
        uint256 c = block.timestamp;
        _postTarget(o, c, fillTick);
        _exec(a);
        IMarket.State memory st = a.state();
        assertEq(st.lastTickWad, int256(fillTick) * 1e18);
        // the same fills from a seed at the fill tick: identical pots
        address o2 = _newOracle();
        vm.warp(c + 200);
        IMarketApi b = _listV4(o2, FEE, fillTick);
        _mintV4(b, alice, UP, 1 ether);
        _mintV4(b, bob, DOWN, 1 ether);
        _postTarget(o2, block.timestamp, fillTick);
        _exec(b);
        IMarket.State memory sb = b.state();
        assertEq(st.upPot, sb.upPot, "the seed tick paid nothing");
        assertEq(st.downPot, sb.downPot);
        assertEq(st.upSupply, sb.upSupply);
    }

    // ───────────────────────────── maturity ─────────────────────────────

    /// I39: a ticket committed at c executes right after the reading of c + 1, with readings of every other second
    /// posted around it in any order, before or after it, and the execute at any later time.
    function testFuzz_fillIsTheReadingOfTheNextSecond(uint256 seed) public {
        _openBothV4(m, 1 ether, 1000);
        _warp(10);
        uint256 c = block.timestamp;
        uint256 id = _mintV4(m, carol, seed % 2 == 0 ? UP : DOWN, 0.1 ether);
        _warp(1 + seed % 3);
        // seconds c - 1, c, c + 1, c + 2, c + 3 in a seed-chosen order; c + 1 is the one that matures it
        uint256 order = seed >> 8;
        for (uint256 i; i < 5; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint32 t = uint32(c - 1 + (order + i) % 5);
            if (t < block.timestamp) {
                _post(oracle, t, int24(int256(1000 + (uint256(t) + 1 - c) * 10)));
            } else {
                vm.warp(t + 1);
                _post(oracle, t, int24(int256(1000 + (uint256(t) + 1 - c) * 10)));
            }
        }
        vm.warp(block.timestamp + seed % 100);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool executed;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IMarket.Executed.selector && uint256(logs[i].topics[1]) == id) {
                (IMarket.Execution memory e) = abi.decode(logs[i].data, (IMarket.Execution));
                assertEq(e.readingTime, c + 1, "the reading of c + 1");
                executed = true;
            }
        }
        assertTrue(executed);
    }

    /// Rule A: tickets of one second share one reading; a pending head blocks every later reading.
    function test_ruleAGroupsAndBarrier() public {
        _openBothV4(m, 1 ether, 1000);
        _warp(5);
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.01 ether);
        _mintV4(m, alice, DOWN, 0.01 ether);
        _warp(1);
        _mintV4(m, bob, UP, 0.01 ether); // committed at c + 1: its target is c + 2
        _warp(2);
        // c + 2 is posted first; with the head pending nothing applies
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 2), 1200);
        IMarket.Progress memory p = _exec(m);
        assertEq(p.tickets, 0);
        assertEq(m.state().lastTickWad, 1000e18);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 1), 1100);
        p = _exec(m);
        assertEq(p.tickets, 3);
        assertEq(p.readings, 2);
        assertEq(m.state().lastTickWad, 1200e18);
        assertEq(m.state().lastTime, c + 2);
    }

    /// Per-ticket Lost refunds across split budgets: each Lost ticket settles in its own step.
    function test_lostTicketsAcrossSplitBudgets() public {
        _openBothV4(m, 1 ether, 1000);
        _warp(5);
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.01 ether);
        _warp(1);
        _mintV4(m, carol, UP, 0.01 ether);
        _warp(1);
        _mintV4(m, carol, UP, 0.01 ether);
        // a later reading, and every target's window closed
        vm.warp(c + 200);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        for (uint256 i; i < 3; ++i) {
            vm.prank(keeper);
            IMarket.Progress memory p = m.execute(1, keeper);
            assertEq(p.tickets, 1);
        }
        (uint64 head, uint64 tail) = m.queue();
        assertEq(head, tail);
        assertTrue(_solvent(m));
    }

    // ───────────────────────────── idle ─────────────────────────────

    /// IDLE_AGE = 2: an idle market applies the newest reading of now - 1 or now - 2, never now - 3.
    function test_idleAgeTwoSecondBoundary() public {
        _openBothV4(m, 1 ether, 1000);
        _warp(10);
        _post(oracle, uint32(block.timestamp - 3), 1300);
        vm.prank(keeper);
        m.poke();
        assertEq(m.state().lastTickWad, 1000e18, "now - 3 is too old");
        _post(oracle, uint32(block.timestamp - 2), 1400);
        vm.prank(keeper);
        m.poke();
        assertEq(m.state().lastTickWad, 1400e18, "now - 2 applies");
        _warp(1);
        _post(oracle, uint32(block.timestamp - 1), 900);
        // a commit into an empty queue applies it first
        _mintV4(m, carol, UP, 0.01 ether);
        assertEq(m.state().lastTickWad, 900e18);
        assertEq(m.state().lastTime, block.timestamp - 1);
    }

    // ───────────────────────────── retire ─────────────────────────────

    /// Retire latches at R; pre-latch tickets fill at their targets; the reading of R + 1 freezes the market and
    /// matures the tickets committed at R; later ones settle at the frozen NAV.
    function test_retireFreezesAtTheReadingAfterTheLatch() public {
        _openBothV4(m, 1 ether, 1000);
        _warp(5);
        uint256 c = block.timestamp;
        uint256 pre = _mintV4(m, carol, UP, 0.01 ether);
        registry.setRetired(address(m), true);
        _warp(1);
        uint256 r = block.timestamp;
        m.retire();
        uint256 atLatch = _redeemV4(m, alice, UP, 1e15);
        _warp(1);
        uint256 post = _redeemV4(m, bob, DOWN, 1e15);
        vm.warp(r + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 1), 1050);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(r + 1), 1100);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.state().lastTime, r + 1);
        assertEq(m.state().lastTickWad, 1100e18);
        (, bool p1) = m.ticket(pre);
        (, bool p2) = m.ticket(atLatch);
        (, bool p3) = m.ticket(post);
        assertFalse(p1 || p2 || p3, "all settled");
    }

    /// B2: a lost freeze reading re-latches the retire barrier PROOF_WINDOW later (anchor 0): a second fixed by the lost
    /// barrier, not by when anyone executes. The reading of that second plus one freezes the market.
    function test_lostFreezeReadingRelatches() public {
        _openBothV4(m, 1 ether, 1000);
        registry.setRetired(address(m), true);
        _warp(5);
        uint256 r = block.timestamp;
        m.retire();
        vm.warp(r + 200);
        _post(oracle, uint32(block.timestamp - 1), 1000); // a later reading: R + 1 is Lost
        vm.expectEmit(address(m));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IMarket.Relatched(uint40(r + 120), 0);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(r + 121), 1500);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.state().lastTickWad, 1500e18);
        assertEq(m.state().lastTime, r + 121);
    }

    // ───────────────────────────── failure rule ─────────────────────────────

    /// I20: an oracle read that fails in any way reverts the call; it never becomes "no reading", a loss or a freeze.
    function test_oracleFailuresRevert() public {
        _mintV4(m, carol, UP, 0.01 ether);
        BrokenOracle b = new BrokenOracle();
        vm.etch(oracle, address(b).code);
        for (uint256 mode; mode < 5; ++mode) {
            BrokenOracle(oracle).setMode(mode);
            vm.prank(keeper);
            vm.expectRevert(IMarket.OracleCallFailed.selector);
            m.execute(16, keeper);
        }
        // a starved read reverts InsufficientGas, never a decision
        BrokenOracle(oracle).setMode(1);
        vm.prank(keeper);
        (bool ok, bytes memory ret) = address(m).call{gas: 90_000}(abi.encodeCall(IMarketApi.execute, (16, keeper)));
        assertFalse(ok);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(bytes4(ret), IMarket.InsufficientGas.selector);
    }

    /// I44: the V4 path never calls the PoolManager (no extsload, no live slot0): readings come only from the oracle.
    function test_v4PathNeverCallsExtsload() public {
        vm.expectCall(PM, bytes(""), 0);
        _openBothV4(m, 1 ether, 1000);
        _warp(3);
        _post(oracle, uint32(block.timestamp - 1), 1100);
        vm.prank(keeper);
        m.poke();
        _redeemV4(m, alice, UP, 1e15);
        _postTarget(oracle, block.timestamp, 1200);
        _exec(m);
        m.needsWork();
    }

    /// needsWork on V4: the barrier, readingReady at the target, lost once the window closed with a later reading.
    function test_needsWorkOnV4() public {
        _openBothV4(m, 1 ether, 1000);
        _warp(4);
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.01 ether);
        IMarket.Work memory w = m.needsWork();
        assertEq(w.barrier, c);
        assertFalse(w.readingReady);
        _postTarget(oracle, c, 1001);
        w = m.needsWork();
        assertTrue(w.readingReady);
        _exec(m);
        _mintV4(m, carol, UP, 0.01 ether);
        vm.warp(block.timestamp + 130);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        w = m.needsWork();
        assertTrue(w.lost);
    }

    /// The proven readings are the market's only price: a post of any second the market has not reached yet changes
    /// nothing until its target, and readings never expire (no securing on V4).
    function test_readingsAreKeptForGood() public {
        _openBothV4(m, 1 ether, 1000);
        _warp(5);
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.01 ether);
        _postTarget(oracle, c, 1234);
        // days later, the target still applies (only a Lost or MAX_WAIT ends a wait; a Ready target never expires)
        vm.warp(c + 6 days);
        _exec(m);
        assertEq(m.state().lastTickWad, 1234e18);
        assertEq(m.state().lastTime, c + 1);
        // forge-lint: disable-next-line(unsafe-typecast)
        assertEq(uint8(V4Kit.statusOf(oracle, uint32(c + 1))), uint8(IV4PoolOracle.Status.Ready));
    }
}
