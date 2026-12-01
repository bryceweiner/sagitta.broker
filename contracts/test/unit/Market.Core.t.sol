// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {Vm} from "forge-std/Vm.sol";
import {Market} from "../../src/core/Market.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice Probes market views from inside a push: it accepts the ETH only if every view it calls reverts, so a
///         successful push proves each view is guarded while the market's call is under way (I28).
contract ViewProbe {
    IMarketApi internal m;

    function arm(IMarketApi m_) external {
        m = m_;
    }

    receive() external payable {
        bytes[6] memory calls = [
            abi.encodeCall(IMarketApi.pots, ()),
            abi.encodeCall(IMarketApi.state, ()),
            abi.encodeCall(IMarketApi.liabilities, ()),
            abi.encodeCall(IMarketApi.nav, (IMarket.Side.Up)),
            abi.encodeCall(IMarketApi.owed, (address(this))),
            abi.encodeCall(IMarketApi.previewRedeem, (IMarket.Side.Up, 1e12))
        ];
        for (uint256 i; i < calls.length; ++i) {
            (bool ok,) = address(m).staticcall{gas: 6_000}(calls[i]);
            require(!ok, "a view answered mid-call");
        }
    }
}

/// @notice The remaining §9 tests by name, on the real stack (DeployCore; the real Registry, BurnVault and factory):
///         I14, I16, I19, I28 and I32.
contract MarketCoreTest is CoreFixture {
    function setUp() public {
        _deployStack();
    }

    /// I32: no rejected account is ever a recipient, refundTo, claim destination or explicit beneficiary, and none
    ///      binds as referrer. WETH and the implementation are rejected too (fix round): a push into WETH deposits the
    ///      ETH as the market's WETH, lost for good, and the implementation can never claim. So is a Pool market's own
    ///      coin (fix round 3, re-review funds Low): an ERC-20 has no receive(), so an exit pushed to it stayed owed to
    ///      it for good, and shares minted to it could never be redeemed. So is each of the implementation's four
    ///      facets (E2 review, C1c): none has a receive(), so a payout to one would be owed to it for good.
    function testFuzz_badAccountsRejected(uint8 which) public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        IMarket.Config memory c = m.config();
        (address fe, address fc, address fs, address fm) = Market(payable(address(core.marketImpl))).facets();
        address[16] memory bad = [
            address(0),
            address(m),
            c.upToken,
            c.downToken,
            c.source,
            c.factory,
            address(core.registry),
            address(core.burnVault),
            MULTICALL3,
            address(weth),
            address(core.marketImpl),
            c.coin,
            fe,
            fc,
            fs,
            fm
        ];
        address b = bad[which % 16];
        uint256 sh = _shares(m, UP, alice) / 4;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, b));
        m.commitMint{value: 0.05 ether}(UP, b, address(0), address(0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, b));
        m.commitRedeem(UP, sh, b, address(0));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, b));
        m.claim(b);
        if (b != address(0)) {
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, b));
            m.commitMint{value: 0.05 ether}(UP, alice, address(0), b);
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, b));
            m.commitRedeem(UP, sh, alice, b);
            vm.prank(keeper);
            vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, b));
            m.execute(64, b);
        }
        // a rejected referrer never binds
        vm.prank(alice);
        m.commitMint{value: 0.05 ether}(UP, alice, b, address(0));
        assertEq(m.referrerOf(alice), address(0));
        _pair(pool, 0);
        _exec(m);
    }

    /// Review 2 (funds Low, WethRecipient.t.sol::test_redeemPayoutToWethIsLostForGood): naming WETH as a redeem's
    /// recipient, as refundTo or as claim's destination reverts at once, so no payout can become the market's WETH.
    /// An implicit WETH beneficiary forfeits the bounty instead of earning it.
    function test_wethIsNeverAPayee() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        uint256 sh = _shares(m, UP, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, address(weth)));
        m.commitRedeem(UP, sh, address(weth), address(0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, address(weth)));
        m.commitMint{value: 0.05 ether}(UP, alice, address(0), address(weth));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, address(weth)));
        m.claim(address(weth));
        // WETH as the caller: its bounty is forfeited, never credited to it
        _redeem(m, alice, UP, sh);
        _pair(pool, 0);
        vm.prank(address(weth));
        m.execute(64, address(0));
        assertEq(m.owed(address(weth)), 0, "no bounty for WETH");
        assertEq(_shares(m, UP, alice), 0);
        assertEq(m.params().weth, address(weth));
        assertTrue(_solvent(m));
    }

    /// Fix round 3 (re-review funds Low; review2 funds PoC.CoinPayee::test_coinAsRecipientStrandsOwedEth, inverted):
    /// a Pool market's own coin is never a recipient, refundTo, claim destination or beneficiary, so no exit is owed to
    /// a token with no receive() that can never claim, and no shares land on it.
    function test_coinIsNeverAPayee() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        address coin = m.config().coin;
        assertTrue(coin != address(0) && coin != m.config().source);
        uint256 sh = _shares(m, UP, alice);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, coin));
        m.commitRedeem(UP, sh, coin, address(0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, coin));
        m.commitMint{value: 0.05 ether}(UP, coin, address(0), address(0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, coin));
        m.commitMint{value: 0.05 ether}(UP, alice, address(0), coin);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, coin));
        m.claim(coin);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, coin));
        m.execute(64, coin);
    }

    /// I32 and I14: a lost reading refunds whole to refundTo, with no fee and no bounty, mints and redeems alike.
    function test_lostRefundPaysNoFeeNoBounty() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 4);
        _pinRing(pool);
        _openPool(m, pool, 1 ether);
        uint256 accrued = m.state().accruedBurn;
        uint256 keeperOwed = m.owed(keeper);
        vm.prank(alice);
        m.commitMint{value: 0.3 ether}(UP, alice, address(0), carol);
        uint256 sh = _shares(m, DOWN, bob) / 2;
        _redeem(m, bob, DOWN, sh);
        // a ring of four: five writes overwrite the anchor before anyone executes
        for (uint256 i; i < 5; ++i) {
            _warp(1);
            pool.touch();
        }
        uint256 carolBefore = carol.balance;
        uint256 bobShares = _shares(m, DOWN, bob);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 lost;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Refunded.selector) continue;
            (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
            assertEq(uint8(why), uint8(IMarket.RefundReason.ReadingLost));
            ++lost;
        }
        assertEq(lost, 2, "both tickets refunded ReadingLost");
        assertEq(carol.balance - carolBefore, 0.3 ether, "the whole gross, to refundTo");
        assertEq(_shares(m, DOWN, bob), bobShares + sh, "the shares back");
        assertEq(m.state().accruedBurn, accrued, "no fee");
        assertEq(m.owed(keeper), keeperOwed, "no bounty");
    }

    /// I32: every unconverted principal ends with refundTo (here at a Silent freeze, Unmatured).
    function test_everyRefundGoesToRefundTo() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        vm.prank(alice);
        m.commitMint{value: 0.2 ether}(UP, alice, address(0), carol);
        _warp(MAX_WAIT);
        uint256 before = carol.balance;
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(carol.balance - before, 0.2 ether);
        assertEq(_shares(m, UP, alice) > 0, true, "alice's earlier shares untouched");
    }

    /// I19: a mint that never matured refunds Unmatured at a Silent freeze.
    function test_unmaturedMintRefundsAtSilentFreeze() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        uint256 id = _mint(m, carol, UP, 0.2 ether);
        _warp(MAX_WAIT);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool refunded;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Refunded.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
            refunded = why == IMarket.RefundReason.Unmatured;
        }
        assertTrue(refunded);
    }

    /// I19 and D-67: a mint committed before the sunset whose maturing pair is also the freeze reading executes there
    /// (Normal): governance stops at the commit, so neither the sunset nor retire() refunds it.
    function test_mintMaturedAtFreezeReadingExecutes() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        uint256 id = _mint(m, carol, UP, 0.2 ether);
        // the pool stays quiet through the 72 h sunset, so the mint's maturing pair comes after the latch
        _govern1(abi.encodeCall(IRegistry.sunsetMarket, (address(m))));
        vm.prank(carol);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.commitMint{value: 0.2 ether}(UP, carol, address(0), address(0));
        m.retire();
        _pair(pool, 0);
        vm.recordLogs();
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen), "the pair froze the market");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool filled;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Executed.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            filled = !abi.decode(logs[i].data, (IMarket.Execution)).forced;
        }
        assertTrue(filled, "the mint filled, Normal, at the freeze reading");
        assertGt(_shares(m, UP, carol), 0);
    }

    /// I16: the freeze is the first reading whose time is after retireTime: the retire barrier's maturing pair.
    function test_freezeAtRetireMaturingPair() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        _govern1(abi.encodeCall(IRegistry.sunsetMarket, (address(m))));
        m.retire();
        uint256 rt = m.state().retireTime;
        // writes in the latch's own second never mature the barrier
        pool.touch();
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Sunset));
        _warp(1);
        pool.swap(9);
        _warp(1);
        pool.touch();
        m.poke();
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        assertEq(m.state().lastTime, rt + 1, "frozen at the pair whose older write is the second after the latch");
        assertEq(m.state().lastTickWad, 9e18, "T_end(rt + 1): the tick the swap left at the end of that second");
    }

    /// I19: no execution calls the Registry; with it etched after the commits, every queued ticket still settles.
    function testFuzz_executionNeverCallsRegistry(uint96 mintWei, uint8 frac) public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        uint256 value = bound(mintWei, LaunchConfig.MIN_MINT, 5 ether);
        _mint(m, carol, UP, value);
        uint256 sh = _shares(m, DOWN, bob) * (uint256(frac) % 90 + 1) / 100;
        _redeem(m, bob, DOWN, sh);
        vm.etch(address(core.registry), hex"fe");
        _pair(pool, 7);
        _exec(m);
        assertEq(m.state().head, m.state().tail, "every ticket settled with the Registry gone");
        assertGt(_shares(m, UP, carol), 0);
    }

    /// I28: every storage view reverts while a market call is under way (a push's receiver probes them).
    function test_viewsRevertInsideEveryMarketCall() public {
        (IMarketApi m, V3PoolMock pool,) = _poolMarket("PEPE", 0, 1024);
        _openPool(m, pool, 1 ether);
        ViewProbe probe = new ViewProbe();
        probe.arm(m);
        uint256 sh = _shares(m, UP, alice) / 4;
        vm.prank(alice);
        m.commitRedeem(UP, sh, address(probe), address(0));
        _pair(pool, 0);
        _exec(m);
        assertGt(address(probe).balance, 0, "the push landed: every probed view reverted inside the call");
        assertEq(m.owed(address(probe)), 0);
    }
}
