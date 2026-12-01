// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 D-36-D-38 (I2, I22, I31, I32) and the referral rules (D-11, I25). The fix round adds the Market's mint
/// refund path (review 2, quality Low: BelowLiveRefund.t.sol): a mint whose settlement is not a fill (BelowLive,
/// ZeroShares, SupplyCap) refunds its whole gross to refundTo, never to the recipient, with no fee, burn or bounty and
/// no change to the pots or the supply.
contract MarketLivenessTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
    }

    /// Every first mint is a revival priced at NAV_first = (DUST + A) / V, before its own-pot credit.
    function test_firstMintRevivesAtFirstNav() public {
        _mint(m, alice, UP, MIN_MINT);
        _pair(pool, 0);
        vm.expectEmit(true, false, false, false, address(m));
        emit IMarket.SideLive(UP, true, 0);
        _exec(m);
        assertTrue(m.isLive(UP) && !m.isLive(DOWN));
        FeeMath.Split memory f = FeeMath.mintSplit(MIN_MINT, DUST, DUST, false, false);
        assertEq(_shares(m, UP, alice), f.net * V / (DUST + A));
        // the reviver owns its own-pot credit pro rata (with the virtual shares)
        (uint256 up,) = m.pots();
        assertEq(up, DUST + f.net + f.toOwn);
        assertEq(f.toOther, 0);
    }

    /// I22: while a side is dead no reading pays and no funding share flows to it.
    function test_deadSideNeitherPaysNorReceives() public {
        _mint(m, alice, UP, 1 ether);
        _pair(pool, 0);
        _exec(m);
        (uint256 up0, uint256 down0) = m.pots();
        _pair(pool, -800); // a crash: UP would pay, but DOWN is dead
        vm.prank(keeper);
        m.poke();
        (uint256 up1, uint256 down1) = m.pots();
        assertEq(up1, up0);
        assertEq(down1, down0);
        assertEq(m.state().lastTickWad, -800e18);
        // a mint into UP keeps its whole pots' cut; DOWN gets nothing
        _mint(m, carol, UP, 0.5 ether);
        _pair(pool, -800);
        _exec(m);
        (, uint256 down2) = m.pots();
        assertEq(down2, DUST);
    }

    /// An emptying redeem leaves exactly DUST; the residue and the pots' cut are ownerless and accrue to burn (D-38).
    function test_emptyingRedeemSweepsResidue() public {
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _pair(pool, 0);
        _exec(m);
        _pair(pool, 300); // UP gains
        _redeem(m, alice, UP, _shares(m, UP, alice));
        _pair(pool, 300);
        uint256 burn0 = m.state().accruedBurn;
        vm.expectEmit(true, false, false, false, address(m));
        emit IMarket.SideLive(UP, false, 0);
        _exec(m);
        IMarket.State memory s = m.state();
        assertEq(s.upSupply, 0);
        assertEq(s.upPot, DUST);
        assertGt(s.accruedBurn, burn0);
        assertTrue(_solvent(m));
    }

    /// A redeem that leaves its side dead (below MIN_LIVE_SUPPLY) sends the pots' cut to burn and none to the other.
    function test_redeemLeavingSideDeadSendsMechToBurn() public {
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _pair(pool, 0);
        _exec(m);
        uint256 sh = _shares(m, UP, alice);
        (, uint256 down0) = m.pots();
        _redeem(m, alice, UP, sh - MIN_LIVE / 2);
        _pair(pool, 0);
        _exec(m);
        assertTrue(!m.isLive(UP));
        (, uint256 down1) = m.pots();
        assertEq(down1, down0);
    }

    // ───────────────────────────── referrals (I25) ─────────────────────────────

    /// A referrer binds once, only through the recipient's own commit, never to itself or a rejected account, and
    /// then earns 10% of every referred mint fee (60/20/10/10).
    function test_referralBindsOnceAndPays() public {
        address ref = makeAddr("ref");
        // another account committing for alice cannot bind
        vm.prank(bob);
        m.commitMint{value: 0.1 ether}(UP, alice, ref, bob);
        assertEq(m.referrerOf(alice), address(0));
        // self and rejected accounts never bind
        vm.prank(alice);
        m.commitMint{value: 0.1 ether}(UP, alice, alice, address(0));
        vm.prank(alice);
        m.commitMint{value: 0.1 ether}(UP, alice, MULTICALL3, address(0));
        vm.prank(alice);
        m.commitMint{value: 0.1 ether}(UP, alice, address(m), address(0));
        assertEq(m.referrerOf(alice), address(0));
        vm.expectEmit(address(m));
        emit IMarket.ReferrerBound(alice, ref);
        vm.prank(alice);
        m.commitMint{value: 1 ether}(UP, alice, ref, address(0));
        vm.prank(alice);
        m.commitMint{value: 0.1 ether}(UP, alice, carol, address(0));
        assertEq(m.referrerOf(alice), ref);
        // a binding pays whoever commits for alice
        vm.prank(bob);
        m.commitMint{value: 0.5 ether}(DOWN, alice, address(0), bob);
        _pair(pool, 0);
        _exec(m);
        uint256 paid = FeeMath.feeOf(1 ether) / 10 + FeeMath.feeOf(0.1 ether) / 10 + FeeMath.feeOf(0.5 ether) / 10;
        assertEq(m.owed(ref), paid);
    }

    // ───────────────────────────── the mint refund path (I31, I32) ─────────────────────────────

    /// A side left dead with a large pot (it won big, then its holder redeemed below MIN_LIVE_SUPPLY) refunds any
    /// mint smaller than that pot BelowLive: previewMint says so first, and the refund goes to refundTo, whole.
    function test_belowLiveMintRefundsWholeToRefundTo() public {
        _mint(m, alice, UP, MIN_MINT);
        _mint(m, bob, DOWN, 10 ether);
        _pair(pool, 0);
        _exec(m);
        _pair(pool, 3_000); // UP takes nearly all of DOWN's pot
        vm.prank(keeper);
        m.poke();
        _redeem(m, alice, UP, _shares(m, UP, alice) - MIN_LIVE / 2);
        _pair(pool, 3_000);
        _exec(m);
        assertFalse(m.isLive(UP), "UP is dead");
        assertGt(m.state().upPot, 5 * MIN_MINT, "with a pot well above a minimum mint");
        IMarket.MintPreview memory p = m.previewMint(UP, MIN_MINT, carol);
        assertTrue(p.belowLive, "preview: belowLive");
        assertEq(p.shares, 0);
        _assertRefundsToRefundTo(MIN_MINT, IMarket.RefundReason.BelowLive, 3_000);
    }

    /// A mint whose net buys 0 shares (a crafted dead side holding 1e24 wei) refunds ZeroShares to refundTo.
    function test_zeroSharesMintRefundsWholeToRefundTo() public {
        _craftSide(0, 1e24, 0);
        IMarket.MintPreview memory p = m.previewMint(UP, MIN_MINT, carol);
        assertEq(p.shares, 0);
        assertFalse(p.belowLive);
        _assertRefundsToRefundTo(MIN_MINT, IMarket.RefundReason.ZeroShares, 0);
    }

    /// Fix round 4 (epochs): a mint that would take its side past the 2^127 supply bound (a crafted live side 1,000
    /// units below it) no longer refunds SupplyCap. The preview flags the roll and its epoch, and the mint fills at the
    /// preview's shares in the new epoch's token, whose names carry the epoch.
    function test_mintPastTheSupplyBoundRollsInsteadOfRefunding() public {
        uint256 cap = SettleMath.MAX_SUPPLY;
        _craftSide(0, 1 ether, cap - 1_000);
        IMarket.MintPreview memory p = m.previewMint(UP, MIN_MINT, carol);
        assertTrue(p.rolls, "preview: rolls");
        assertFalse(p.supplyCap || p.zeroShares || p.belowLive, "preview: no refund");
        assertEq(p.epoch, 1, "preview: the next epoch");
        assertGt(p.shares, 0);
        vm.prank(carol);
        m.commitMint{value: MIN_MINT}(UP, carol, address(0), address(0));
        _pair(pool, 0);
        _exec(m);
        (uint256 e, address token) = m.epoch(UP);
        assertEq(e, 1, "rolled");
        assertEq(ISideToken(token).balanceOf(carol), p.shares, "the preview's shares, in epoch 1's token");
        assertEq(ISideToken(token).name(), "Sagitta X UP #1");
        assertEq(ISideToken(token).symbol(), "XUP1");
        assertTrue(_solvent(m));
    }

    /// carol commits for dave with refundTo erin: the refund names erin, pays erin the whole gross, and leaves dave,
    /// the pots, the supplies, the burn and the keeper's bounty exactly as they were.
    function _assertRefundsToRefundTo(uint256 gross, IMarket.RefundReason why, int24 tick) internal {
        address dave = makeAddr("dave");
        address erin = makeAddr("erin");
        vm.prank(carol);
        uint256 id = m.commitMint{value: gross}(UP, dave, address(0), erin);
        IMarket.State memory s0 = m.state();
        uint256 erin0 = erin.balance;
        uint256 owed0 = m.owed(keeper);
        _pair(pool, tick);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool refunded;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            assertTrue(logs[i].topics[0] != IMarket.Executed.selector, "no fill");
            assertTrue(logs[i].topics[0] != IMarket.FeesAccrued.selector, "no fee");
            if (logs[i].topics[0] != IMarket.Refunded.selector) continue;
            assertEq(uint256(logs[i].topics[1]), id);
            assertEq(address(uint160(uint256(logs[i].topics[2]))), erin, "to refundTo");
            (uint256 amount, IMarket.RefundReason reason) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
            assertEq(amount, gross, "the whole gross");
            assertEq(uint8(reason), uint8(why));
            refunded = true;
        }
        assertTrue(refunded, "Refunded");
        assertEq(erin.balance - erin0, gross, "refundTo is paid");
        assertEq(_shares(m, UP, dave), 0, "the recipient gets nothing");
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot, "no fee into the pot");
        assertEq(s1.downPot, s0.downPot);
        assertEq(s1.upSupply, s0.upSupply, "no shares");
        assertEq(s1.accruedBurn, s0.accruedBurn, "no burn");
        assertEq(s1.escrow, s0.escrow - gross);
        assertEq(m.owed(keeper), owed0, "no bounty");
        assertTrue(_solvent(m));
    }

    /// Writes side `si`'s pot and supply (slots 0 and 2: uint96 pot | uint160 supply) and funds the pot's excess, so
    /// the market stays solvent (I1).
    function _craftSide(uint256 si, uint256 pot, uint256 supply) internal {
        IMarket.State memory st = m.state();
        uint256 oldPot = si == 0 ? st.upPot : st.downPot;
        vm.store(address(m), bytes32(si * 2), bytes32(pot | (supply << 96)));
        vm.deal(address(m), address(m).balance + pot - oldPot);
    }
}
