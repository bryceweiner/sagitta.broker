// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {RequestableAggregatorMock} from "../mocks/ListingMocks.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// A payee whose receive() uses nearly the whole push stipend and refuses cheaply when it gets less than it needs (a
/// gas-metered wallet or forwarder), so a refused push hands most of its gas back to the market's frame.
contract HungryPayee {
    uint256 public got;

    receive() external payable {
        require(gasleft() >= 40_000, "needs the stipend");
        got += msg.value;
        while (gasleft() > 6_000) {}
    }
}

/// @notice I20 on the real stack: fail closed on genuine failure only. A caller who starves a settlement, a Chainlink
///         read or the mint-gate read gets a reverted call: never a quarantine, a refund, a None that freezes, an
///         `owed` credit, or a closed gate.
contract GasStarvationTest is CoreFixture {
    /// A matured ticket and an execute call with any gas: it reverts whole, or it settles every ticket normally.
    function testFuzz_starvedSettleNeverQuarantines(uint256 g) public {
        _deployStack();
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        uint256 id = _mint(m, carol, UP, 0.1 ether);
        _redeem(m, alice, UP, _shares(m, UP, alice) / 3);
        _pair(pool, 5);
        IMarket.State memory s0 = m.state();
        g = bound(g, 30_000, 3_000_000);
        vm.prank(keeper);
        (bool ok,) = address(m).call{gas: g}(abi.encodeCall(IMarketApi.execute, (64, keeper)));
        (,, uint256 stuck,) = m.stuckReturn(id + 1);
        assertEq(stuck, 0, "never a quarantine");
        if (!ok) {
            IMarket.State memory s1 = m.state();
            assertEq(s1.head, s0.head);
            assertEq(s1.escrow, s0.escrow);
            assertEq(s1.totalOwed, s0.totalOwed);
            assertEq(s1.lastTime, s0.lastTime);
        } else {
            assertGt(_shares(m, UP, carol), 0, "a successful call settled the mint normally");
        }
    }

    /// A Feed ticket past its MAX_WAIT deadline with a valid round waiting: a starved read reverts instead of reading
    /// None, so no caller can starve the market into a Silent freeze.
    function testFuzz_starvedFeedReadNeverFreezes(uint256 g) public {
        _deployStack();
        (, RequestableAggregatorMock agg, bytes32 fid) = _allowFeed("ETH", IMarket.FeedClass.Crypto, 3000e8);
        IMarketApi m = _listFeed(fid);
        _mint(m, alice, UP, 1 ether);
        _warp(MAX_WAIT + 1);
        agg.setRound(agg.latestRound() + 1, 3001e8, block.timestamp, block.timestamp);
        g = bound(g, 30_000, 2_000_000);
        vm.prank(keeper);
        (bool ok,) = address(m).call{gas: g}(abi.encodeCall(IMarketApi.poke, ()));
        if (ok) {
            assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "the round matured the ticket: no freeze");
            assertGt(_shares(m, UP, alice), 0);
        } else {
            assertEq(uint8(m.status()), uint8(IMarket.Status.Active));
            assertEq(m.state().head, 0, "nothing settled");
        }
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Active), "with gas, the ticket fills; never a freeze");
    }

    /// The mint gate read starved: the commit reverts (InsufficientGas or out of gas), never MintClosed.
    function testFuzz_starvedGateNeverReadsClosed(uint256 g) public {
        _deployStack();
        (IMarketApi m,,) = _poolMarket("PEPE", 0, 1024);
        g = bound(g, 30_000, 400_000);
        vm.prank(alice);
        (bool ok, bytes memory ret) = address(m).call{gas: g, value: 0.01 ether}(
            abi.encodeCall(IMarketApi.commitMint, (UP, alice, address(0), address(0)))
        );
        if (!ok && ret.length >= 4) {
            // casting to 'bytes4' reads the revert selector on purpose
            // forge-lint: disable-next-line(unsafe-typecast)
            assertTrue(bytes4(ret) != IMarket.MintClosed.selector, "a starved gate read as closed");
        }
    }

    /// P1 follow-up (round-4 quality Low; I20): the execute whose mint rolls its side deploys and binds the next
    /// epoch's token in its outer frame (_prepareRoll: the clone, its initialize and the factory's isMarket read),
    /// outside the settlement's TICKET_GAS. A starved deploy or initialize reverts the whole call, and the settlement
    /// keeps its own gas check, so no gas makes the rolling mint quarantine, refund or park anything in owed: the
    /// call reverts whole or the side rolls and the mint fills.
    function testFuzz_starvedRollingExecuteNeverQuarantines(uint256 g) public {
        (IMarketApi m, uint256 id) = _rollingMintReady();
        _checkRollingExecute(m, id, bound(g, 30_000, 3_000_000));
    }

    /// The same, swept below the least gas that rolls (where the deploy, the initialize and the settlement's check
    /// each starve in turn), since a fuzzed gas rarely lands in that window.
    function test_starvedRollingExecuteSweep() public {
        (IMarketApi m, uint256 id) = _rollingMintReady();
        uint256 lo = 30_000;
        uint256 hi = 3_000_000;
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            if (_checkRollingExecute(m, id, mid)) hi = mid;
            else lo = mid;
        }
        // the deploy and initialize run in the outer frame: the least gas (606,544 at P1 follow-up) clears the
        // settlement's own floor, TICKET_GAS · 64/63 + SETTLE_RESERVE (about 385k), by more than a clone's deploy and
        // initialize (about 150k); with the deploy inside the settlement it was 428,263
        assertGt(hi, 535_000, "the roll's deploy runs outside TICKET_GAS");
        for (uint256 g = hi - 120_000; g <= hi; g += 211) {
            _checkRollingExecute(m, id, g);
        }
    }

    /// A Pool market with DOWN at the edge of its supply bound and carol's matured DOWN mint, which rolls it.
    function _rollingMintReady() internal returns (IMarketApi m, uint256 id) {
        _deployStack();
        V3PoolMock pool;
        (m, pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        _brink(m, DOWN, bob);
        id = _mint(m, carol, DOWN, 0.1 ether);
        assertTrue(m.previewMint(DOWN, 0.1 ether, carol).rolls);
        _pair(pool, 5);
    }

    /// One execute with `g` gas, undone afterwards: it reverts whole, or it rolls DOWN and fills the mint; never a
    /// quarantine, a refund or an owed credit for it.
    function _checkRollingExecute(IMarketApi m, uint256 id, uint256 g) internal returns (bool ok) {
        uint256 snap = vm.snapshotState();
        IMarket.State memory s0 = m.state();
        vm.recordLogs();
        vm.prank(keeper);
        (ok,) = address(m).call{gas: g}(abi.encodeCall(IMarketApi.execute, (64, keeper)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            bytes32 t0 = logs[i].topics[0];
            assertTrue(t0 != IMarket.Quarantined.selector, "a starved roll quarantined the mint");
            assertTrue(t0 != IMarket.Refunded.selector || uint256(logs[i].topics[1]) != id, "a starved roll refunded");
        }
        assertEq(m.owed(carol), 0, "nothing owed to the minter");
        (,, uint256 stuck,) = m.stuckReturn(id);
        assertEq(stuck, 0);
        IMarket.State memory s1 = m.state();
        if (!ok) {
            assertEq(s1.head, s0.head, "reverted whole");
            assertEq(s1.downEpoch, s0.downEpoch);
            assertEq(s1.escrow, s0.escrow);
            assertEq(s1.totalOwed, s0.totalOwed);
        } else {
            assertEq(s1.downEpoch, 1, "the side rolled");
            (, address t1) = m.epoch(DOWN);
            assertGt(ISideToken(t1).balanceOf(carol), 0, "the mint filled in the new epoch");
        }
        vm.revertToState(snap);
    }

    function _tryExecute(IMarketApi m, HungryPayee[12] memory payees, uint256 g)
        internal
        returns (bool ok, uint256 paid, uint256 credited)
    {
        uint256 snap = vm.snapshotState();
        vm.prank(keeper);
        (ok,) = address(m).call{gas: g}(abi.encodeCall(IMarketApi.execute, (64, keeper)));
        for (uint256 i; i < payees.length; ++i) {
            if (payees[i].got() != 0) ++paid;
            if (m.owed(address(payees[i])) != 0) ++credited;
        }
        vm.revertToState(snap);
    }

    /// The push half of I20 (fix round 4; the re-review's quality Low and its PoC review2/q4 PoC.StarvedPush): each
    /// settlement's own gas check leaves room for about six full pushes, and the settle fuzz above pays EOAs, which
    /// accept any push on the value stipend alone, so deleting _finish's per-push gas check passed every test. Here one
    /// execute settles twelve redeems to stipend-hungry payees, so the last pushes run on what the settlements left.
    /// Just below the least gas that pays all twelve, every execute reverts whole: none succeeds with a starved push
    /// parked in owed as FailedPush (on the mutant, 1,038,300 gas paid eleven and credited one).
    function test_starvedPushNeverParksThePayoutInOwed() public {
        _deployStack();
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        uint256 sh = _shares(m, UP, alice) / 24;
        HungryPayee[12] memory payees;
        for (uint256 i; i < payees.length; ++i) {
            payees[i] = new HungryPayee();
            vm.prank(alice);
            m.commitRedeem(UP, sh, address(payees[i]), alice);
        }
        _pair(pool, 5);
        uint256 lo = 300_000;
        uint256 hi = 3_000_000;
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            (bool ok, uint256 paid,) = _tryExecute(m, payees, mid);
            if (ok && paid == payees.length) hi = mid;
            else lo = mid;
        }
        (bool okAll, uint256 paidAll, uint256 creditedAll) = _tryExecute(m, payees, hi);
        assertTrue(okAll && paidAll == 12 && creditedAll == 0, "the least gas pays all twelve");
        for (uint256 g = hi - 25_000; g < hi; g += 50) {
            (bool ok,, uint256 credited) = _tryExecute(m, payees, g);
            if (ok) assertEq(credited, 0, "a starved push parked a payout in owed");
        }
    }
}
