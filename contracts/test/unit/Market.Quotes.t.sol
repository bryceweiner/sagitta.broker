// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// core.md v2 §5.11: previewMint, previewRedeem and accountSnapshot are the execution arithmetic on current storage
/// (review 2, quality Low: QuoteViews.t.sol). Fuzzed books (sizes, a move of either sign, a referred recipient), then
/// the real execution on a pair at the same tick, so it sees the storage the quote saw: every quoted field equals the
/// fill or the payout, Active and Frozen, UP and DOWN, and a dead side's mint is flagged belowLive and refunded.
contract MarketQuotesTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;
    address internal ref = makeAddr("ref");

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
    }

    /// A book: alice holds UP, bob DOWN, a move of `tick`, and carol's referrer bound when `referred`.
    function _book(uint256 upWei, uint256 downWei, int24 tick, bool referred) internal {
        _mint(m, alice, UP, upWei);
        _mint(m, bob, DOWN, downWei);
        if (referred) {
            vm.prank(carol);
            m.commitMint{value: MIN_MINT}(UP, carol, ref, address(0));
        }
        _pair(pool, 0);
        _exec(m);
        _pair(pool, tick);
        vm.prank(keeper);
        m.poke();
    }

    function testFuzz_previewMintEqualsTheFill(
        uint96 upWei,
        uint96 downWei,
        int16 move,
        uint96 gross,
        bool side,
        bool referred
    ) public {
        upWei = uint96(bound(upWei, MIN_MINT, 50 ether));
        downWei = uint96(bound(downWei, MIN_MINT, 50 ether));
        gross = uint96(bound(gross, MIN_MINT, 20 ether));
        int24 tick = int24(bound(move, -400, 400));
        _book(upWei, downWei, tick, referred);
        IMarket.Side s = side ? UP : DOWN;
        IMarket.MintPreview memory p = m.previewMint(s, gross, carol);
        assertTrue(p.open);
        assertEq(p.referrer, referred ? ref : address(0));
        uint256 c0 = _shares(m, s, carol);
        _mint(m, carol, s, gross);
        _pair(pool, tick); // the same level: the execution sees the quote's storage
        vm.recordLogs();
        _exec(m);
        (bool filled, IMarket.Execution memory e) = _executed(vm.getRecordedLogs());
        assertEq(filled, p.shares > 0, "fills exactly when the preview quotes shares");
        assertEq(_shares(m, s, carol) - c0, p.shares, "shares");
        if (filled) {
            assertEq(e.fee, p.fee, "fee");
            assertEq(e.net, p.net, "net");
            assertEq(e.navE36, p.navE36, "nav");
        }
    }

    function testFuzz_previewRedeemAndSnapshotEqualThePayout(
        uint96 upWei,
        uint96 downWei,
        int16 move,
        uint8 frac,
        bool side,
        bool frozen
    ) public {
        upWei = uint96(bound(upWei, MIN_MINT, 50 ether));
        downWei = uint96(bound(downWei, MIN_MINT, 50 ether));
        int24 tick = int24(bound(move, -400, 400));
        _book(upWei, downWei, tick, false);
        if (frozen) {
            registry.setRetired(address(m), true);
            m.retire();
            _pair(pool, tick);
            _exec(m);
            assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
        }
        IMarket.Side s = side ? UP : DOWN;
        address who = side ? alice : bob;
        uint256 all = _shares(m, s, who);
        uint256 sh = frac == 0 ? all : all * (uint256(frac) % 100 + 1) / 100;
        IMarket.RedeemPreview memory p = m.previewRedeem(s, sh);
        IMarket.RedeemPreview memory pAll = m.previewRedeem(s, all);
        IMarket.AccountSnapshot memory snap = m.accountSnapshot(who);
        // the snapshot prices each side's holding on that side's own book
        assertEq(side ? snap.upShares : snap.downShares, all);
        assertEq(side ? snap.upPayout : snap.downPayout, pAll.payout, "snapshot == previewRedeem(all)");
        if (!p.meetsMinimum) return;
        uint256 w0 = who.balance;
        _redeem(m, who, s, sh);
        if (!frozen) _pair(pool, tick);
        vm.recordLogs();
        _exec(m);
        (bool done, IMarket.Execution memory e) = _executed(vm.getRecordedLogs());
        assertTrue(done);
        assertEq(who.balance - w0, p.payout, "payout");
        assertEq(e.gross, p.gross, "gross");
        assertEq(e.fee, p.fee, "fee");
        assertEq(e.navE36, p.navE36, "nav");
    }

    /// A dead side holding a pot above a minimum mint: previewMint flags belowLive, and the mint is refunded.
    function test_previewMintFlagsBelowLiveAndTheMintRefunds() public {
        _book(MIN_MINT, 10 ether, 0, false);
        _pair(pool, 3_000);
        vm.prank(keeper);
        m.poke();
        _redeem(m, alice, UP, _shares(m, UP, alice) - MIN_LIVE / 2);
        _pair(pool, 3_000);
        _exec(m);
        IMarket.MintPreview memory p = m.previewMint(UP, MIN_MINT, carol);
        assertTrue(p.belowLive);
        assertEq(p.shares, 0);
        uint256 c0 = carol.balance;
        _mint(m, carol, UP, MIN_MINT);
        _pair(pool, 3_000);
        _exec(m);
        assertEq(carol.balance, c0, "refunded whole");
        assertEq(_shares(m, UP, carol), 0);
    }

    function _executed(Vm.Log[] memory logs) internal view returns (bool, IMarket.Execution memory e) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Executed.selector) {
                return (true, abi.decode(logs[i].data, (IMarket.Execution)));
            }
        }
        return (false, e);
    }
}
