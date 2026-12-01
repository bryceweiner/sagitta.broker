// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// W4 (C3; core.md §4.6, I47): the V4 proof fee. Every V4 commit outside Frozen pays the clone's proofFee on top
/// (both redeem functions are payable for it); the fee waits in escrow and goes to the poster of the reading that
/// matures the ticket (to burn when that poster is a rejected account), back to refundTo on every other non-filling
/// path but Lost, and is 0 while Frozen. Pool and Feed markets take no ETH with a redeem.
contract MarketProofFeeTest is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
    }

    function test_mintPaysTheFeeOnTop() public {
        uint256 esc = m.state().escrow;
        vm.recordLogs();
        uint256 id = _mintV4(m, carol, UP, 0.01 ether);
        (IMarket.Ticket memory t,) = m.ticket(id);
        assertEq(t.amount, 0.01 ether, "the gross excludes the fee");
        assertTrue(t.feePaid);
        assertEq(m.state().escrow, esc + 0.01 ether + FEE);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (IMarket.CommitInfo memory info) = abi.decode(logs[logs.length - 1].data, (IMarket.CommitInfo));
        assertEq(info.fee, FEE);
        assertEq(info.amount, 0.01 ether);
        // minMint applies to the gross
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BelowMinimum.selector, MIN_MINT + FEE - 1, MIN_MINT + FEE));
        m.commitMint{value: MIN_MINT + FEE - 1}(UP, carol, address(0), address(0));
        assertEq(_escrowMirror(m), m.state().escrow);
    }

    function test_bothRedeemsArePayable() public {
        vm.prank(alice);
        m.commitRedeem{value: FEE}(UP, 1e15, alice, address(0));
        vm.prank(alice);
        m.commitRedeemEpoch{value: FEE}(UP, 0, 1e15, alice, address(0));
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadProofFee.selector, 0, FEE));
        m.commitRedeem(UP, 1e15, alice, address(0));
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadProofFee.selector, FEE + 1, FEE));
        m.commitRedeemEpoch{value: FEE + 1}(UP, 0, 1e15, alice, address(0));
        vm.stopPrank();
        assertEq(_escrowMirror(m), m.state().escrow);
    }

    /// Pool and Feed markets take no ETH with a redeem (BadProofFee(sent, 0)), and their commits carry no fee.
    function test_poolAndFeedRejectEth() public {
        V3PoolMock pool = _newPool(0, 64);
        IMarketApi p = _listPool(pool, true);
        _openBoth(p, pool, 1 ether);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadProofFee.selector, 1, 0));
        p.commitRedeem{value: 1}(UP, 1e15, alice, address(0));
        (MockChainlinkProxy proxy,) = _newFeed(2_000e8);
        IMarketApi f = _listFeed(proxy, IMarket.FeedClass.Crypto);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadProofFee.selector, 1, 0));
        f.commitRedeem{value: 1}(UP, 1e15, alice, address(0));
        uint256 id = _mint(p, carol, UP, 0.01 ether);
        (IMarket.Ticket memory t,) = p.ticket(id);
        assertEq(t.amount, 0.01 ether);
        assertFalse(t.feePaid);
        assertEq(p.config().proofFee, 0);
    }

    /// 0 while Frozen: a Frozen commit pays nothing, refuses a fee, and settles Forced with nothing to refund.
    function test_zeroWhenFrozen() public {
        _mintV4(m, carol, UP, 0.01 ether);
        vm.warp(block.timestamp + 7 days + 1);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadProofFee.selector, FEE, 0));
        m.commitRedeem{value: FEE}(UP, 1e15, alice, address(0));
        vm.prank(alice);
        uint256 id = m.commitRedeem(UP, 1e15, alice, address(0));
        (IMarket.Ticket memory t,) = m.ticket(id);
        assertFalse(t.feePaid);
        uint256 owedBefore = m.owed(alice);
        _exec(m);
        assertEq(m.owed(alice), owedBefore, "no fee to refund");
        assertEq(m.state().escrow, 0);
    }

    /// The reading that matures tickets pays their fees to its poster, once per reading: three tickets of one second
    /// and a fourth of the next second, two readings, two posters.
    function test_feesGoToTheMaturingReadingsPoster() public {
        _warp(5);
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.01 ether);
        _mintV4(m, alice, DOWN, 0.01 ether);
        _redeemV4(m, bob, DOWN, 1e15);
        _warp(1);
        _mintV4(m, carol, UP, 0.01 ether);
        address p1 = makeAddr("p1");
        address p2 = makeAddr("p2");
        vm.warp(c + 5);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(c + 1), 1100, p1);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(c + 2), 1200, p2);
        vm.expectEmit(address(m));
        // forge-lint: disable-next-line(unsafe-typecast)
        emit IMarket.ProofFeesPaid(uint40(c + 1), p1, 3, 3 * uint256(FEE));
        _exec(m);
        assertEq(m.owed(p1), 3 * uint256(FEE));
        assertEq(m.owed(p2), FEE);
        assertEq(m.owed(prover), 2 * uint256(FEE), "the setup's two fills paid their poster");
        assertEq(m.state().escrow, 0);
        vm.prank(p1);
        m.claim(p1);
        assertEq(p1.balance, 3 * uint256(FEE));
    }

    /// A rejected poster (this market, its tokens, the BurnVault...) earns nothing: the fees go to burn.
    function test_rejectedPosterBurns() public {
        _warp(5);
        uint256 burn0 = m.state().accruedBurn;
        _mintV4(m, carol, UP, 0.01 ether);
        uint256 c = block.timestamp;
        vm.warp(c + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _postBy(oracle, uint32(c + 1), 1100, address(m));
        _exec(m);
        IMarket.State memory st = m.state();
        assertGe(st.accruedBurn, burn0 + FEE);
        assertEq(m.owed(address(m)), 0);
    }

    /// Forced (a Silent freeze before the reading): a mint gets gross + fee back, a redeem its fee credited
    /// (ProofFeeRefund) besides its frozen-NAV settlement.
    function test_forcedRefundsTheFee() public {
        uint256 bal = carol.balance;
        _mintV4(m, carol, UP, 0.01 ether);
        uint256 rid = _redeemV4(m, alice, UP, 1e15);
        vm.warp(block.timestamp + 7 days + 1);
        vm.expectEmit(address(m));
        emit IMarket.Credited(alice, rid, IMarket.CreditReason.ProofFeeRefund, FEE);
        _exec(m);
        assertEq(carol.balance, bal);
        assertEq(m.state().escrow, 0);
        assertTrue(_solvent(m));
    }

    /// Quarantine of an unmatured ticket returns its principal and its fee, and forfeits nothing.
    function test_quarantineReturnsTheFee() public {
        _mintV4(m, carol, UP, 0.01 ether);
        uint256 id = _redeemV4(m, alice, UP, 1e15);
        // Silent freeze: both settle Forced; the redeem's burn reverts, so it quarantines
        vm.warp(block.timestamp + 7 days + 1);
        (, address up) = m.epoch(UP);
        vm.mockCallRevert(up, abi.encodeWithSelector(ISideToken.burn.selector), "nope");
        _exec(m);
        assertEq(m.owed(alice), FEE, "the fee is owed back");
        (address to,, uint256 shares,) = m.stuckReturn(id);
        assertEq(to, alice);
        assertEq(shares, 1e15);
        assertEq(m.state().escrow, 0);
        assertTrue(_solvent(m));
    }

    /// I47 fuzzed over commit mixes and post timings: escrow always mirrors pending gross plus unmatured fees, every
    /// fee ends with exactly one of the poster, burn or refundTo, and the market stays solvent.
    function testFuzz_escrowMirror(uint256 seed) public {
        for (uint256 i; i < 12; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            uint256 op = seed % 5;
            if (op == 0) {
                _mintV4(m, [alice, bob, carol][seed % 3], (seed >> 8) % 2 == 0 ? UP : DOWN, 0.001 ether + seed % 1e16);
            } else if (op == 1) {
                _redeemV4(m, (seed >> 8) % 2 == 0 ? alice : bob, (seed >> 8) % 2 == 0 ? UP : DOWN, 1e14);
            } else if (op == 2) {
                uint32 t = uint32(block.timestamp - 1 - (seed >> 16) % 3);
                if (V4StatusPending(t)) _post(oracle, t, int24(int256(1000 + (seed >> 24) % 50)));
            } else if (op == 3) {
                _exec(m);
            } else {
                vm.warp(block.timestamp + 1 + (seed >> 32) % 150);
            }
            assertEq(_escrowMirror(m), m.state().escrow, "I47 escrow mirror");
            assertTrue(_solvent(m), "I1");
        }
    }

    function V4StatusPending(uint32 t) internal view returns (bool) {
        (bool ok,) = address(this).staticcall(abi.encodeCall(this.readingStatus, (t)));
        return ok;
    }

    /// Reverts unless second t is still postable here (Pending and inside its window).
    function readingStatus(uint32 t) external view returns (uint256) {
        require(block.timestamp < uint256(t) + 120, "window");
        (bool ready,,,) = _ready(t);
        require(!ready, "stored");
        return 0;
    }

    function _ready(uint32 t) internal view returns (bool, int24, uint160, address) {
        (bool ok, bytes memory r) = oracle.staticcall(abi.encodeWithSignature("readingAt(uint32)", t));
        require(ok, "oracle");
        (uint8 st, int24 tick, uint160 sp, address poster) = abi.decode(r, (uint8, int24, uint160, address));
        return (st == 1, tick, sp, poster);
    }
}
