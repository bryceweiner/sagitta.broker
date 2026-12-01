// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {ListingLib} from "../../src/core/lib/ListingLib.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {SideTokenClones} from "../../src/core/lib/SideTokenClones.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";
import {MarketExec} from "../../src/core/MarketExec.sol";

/// Fix round 4: epoch rollover (owner, 2026-11-05; core.md §5.12, I38). At 100× two-sided play shrinks both NAVs on
/// every round trip, so a side's supply grows geometrically; the re-review's PoC (review2/funds5
/// SupplyExhaustion.t.sol) drove a side to the old uint160 cap at reading 69, after which nearly every mint refunded
/// SupplyCap and navWad read 0 from reading 43. Here a mint that would pass 2^127 rolls its side to a fresh token, old
/// tokens convert pro rata of each closed epoch's pool, and the PoC's flow runs for hundreds of readings with no
/// refund and no zero NAV.
contract MarketEpochsTest is MarketFixture {
    V3PoolMock internal pool;
    IMarketApi internal m;
    address internal upT = makeAddr("upTrader");
    address internal dnT = makeAddr("downTrader");
    uint256 internal constant P0 = 10 ether;

    int24 internal lastTick;
    uint256 internal refunds;
    uint256 internal fills;
    uint256[2] internal rolls;

    function setUp() public {
        _deployCore();
        pool = _newPool(0, 1024);
        m = _listPool(pool, true);
        vm.deal(upT, 1e9 ether);
        vm.deal(dnT, 1e9 ether);
        _mint(m, upT, UP, P0);
        _mint(m, dnT, DOWN, P0);
        _pair(pool, 0);
        _exec(m);
    }

    // ───────────────────────────── the PoC, inverted ─────────────────────────────

    /// The PoC's flow: 3% moves alternating on every reading, then both pots put back to 10 ETH (the beaten side's
    /// trader mints, the winner's redeems the excess, from whatever epoch it holds), filled at an unmoved pair. Over
    /// 300 readings no ticket refunds (SupplyCap or otherwise), both NAVs stay above 0 after every step, both sides
    /// roll several times, every supply mirrors its tokens and the market stays solvent.
    function test_twoSidedPlayNeverRefundsAndNavNeverReadsZero() public {
        int24 tick;
        for (uint256 i = 1; i <= 300; ++i) {
            tick = tick == 0 ? int24(300) : int24(0);
            _pair(pool, tick);
            m.poke();
            _assertNavsAboveZero();
            _rebalance(UP, upT, i);
            _rebalance(DOWN, dnT, i);
            _pair(pool, tick);
            _execCounting();
            _assertNavsAboveZero();
            assertTrue(_supplyMirrors(m, UP) && _supplyMirrors(m, DOWN), "I3");
            assertTrue(_solvent(m), "I1");
            IMarket.State memory st = m.state();
            assertLe(st.upSupply, SettleMath.MAX_SUPPLY);
            assertLe(st.downSupply, SettleMath.MAX_SUPPLY);
        }
        assertEq(refunds, 0, "no mint or redeem refunds");
        assertGt(fills, 400, "the rebalancing tickets fill");
        assertGe(rolls[0], 3, "UP rolled");
        assertGe(rolls[1], 3, "DOWN rolled");
    }

    /// After the old cap would have bitten (the PoC's reading 69 plus 100), every rebalancing mint still fills: the
    /// PoC counted 99 of 100 refunded.
    function test_afterTheOldCapEveryRebalancingMintFills() public {
        int24 tick;
        for (uint256 i = 1; i <= 170; ++i) {
            tick = tick == 0 ? int24(300) : int24(0);
            _pair(pool, tick);
            m.poke();
            _rebalance(UP, upT, i);
            _rebalance(DOWN, dnT, i);
            _pair(pool, tick);
            _execCounting();
        }
        assertEq(refunds, 0);
        (uint256 eu,) = m.epoch(UP);
        (uint256 ed,) = m.epoch(DOWN);
        assertGt(eu + ed, 2, "both sides went through epochs");
    }

    // ───────────────────────────── the roll ─────────────────────────────

    /// A roll: EpochRolled names the side, the new epoch, its token and the ratio (claim / rest); the closed epoch's
    /// pool holds the whole old supply against the claim, which is the new supply; the new token is a SideToken bound
    /// to this market with the epoch in its names; epoch 0's holders keep plain ERC-20s they can still move.
    function test_rollRecordsThePoolAndBindsTheNewToken() public {
        IMarket.State memory st0 = m.state();
        vm.recordLogs();
        _driveRoll(DOWN);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (bool seen, uint32 e, address token, uint256 rest, uint256 claim) = _rolled(logs, DOWN);
        assertTrue(seen, "EpochRolled");
        assertEq(e, 1);
        (uint256 cur, address curToken) = m.epoch(DOWN);
        assertEq(cur, 1);
        assertEq(curToken, token);
        assertEq(ISideToken(token).market(), address(m));
        assertEq(ISideToken(token).side(), 1);
        assertEq(ISideToken(token).name(), "Sagitta X DOWN #1");
        assertEq(ISideToken(token).symbol(), "XDN1");
        IMarket.EpochInfo memory info = m.epochInfo(DOWN, 0);
        assertEq(info.token, address(_epoch0(DOWN)));
        assertEq(info.rest, rest, "the pool's rest is the old supply");
        assertEq(info.claim, claim, "its claim, in the new units");
        assertGt(rest, 1e30, "the old supply was large");
        assertLt(claim, rest, "NAV_old < NAV0");
        assertTrue(_supplyMirrors(m, DOWN));
        // the new epoch starts near NAV0 = A / V (36 decimals), or above it by the mint's own-pot credit
        assertGt(m.nav(DOWN), NavMath.E36 / 2);
        assertEq(m.state().downEpoch, 1);
        assertEq(m.state().upEpoch, 0);
        // old tokens stay transferable
        ISideToken old = _epoch0(DOWN);
        uint256 bal = old.balanceOf(dnT);
        assertGt(bal, 0);
        vm.prank(dnT);
        assertTrue(old.transfer(carol, bal / 2));
        assertEq(old.balanceOf(carol), bal / 2);
        st0; // the roll happened inside one mint's settlement
    }

    /// The roll keeps every holder's claim: converting the whole old supply pays the claim exactly, and the ETH it is
    /// worth equals the old units' value at the old NAV, less at most A + 1 wei for the whole side (the virtual pair's
    /// share at the new NAV), which stays in the pot.
    function test_rollKeepsEveryClaimWithinTheVirtualPair() public {
        // freeze the moment just before the roll: the next DOWN mint rolls
        _crushUntilNextMintRolls(DOWN);
        IMarket.State memory st = m.state();
        // valued on the price base, the pot after the mint's own-pot credit (P1 follow-up: valued on the pot alone,
        // the test could not see the credit the virtual pair took)
        uint256 base = st.downPot + _toOwn(DOWN, P0);
        uint256 oldValue = NavMath.ethForRedeem(st.downSupply, base, st.downSupply, V, A);
        uint256 id = _mint(m, dnT, DOWN, P0);
        _pair(pool, lastTick);
        _exec(m);
        (, bool pending) = m.ticket(id);
        assertFalse(pending);
        (uint256 cur,) = m.epoch(DOWN);
        assertEq(cur, 1);
        IMarket.EpochInfo memory info = m.epochInfo(DOWN, 0);
        IMarket.State memory st1 = m.state();
        // the legacy's claim is info.claim new units, valued on the same base
        uint256 legacyValue = NavMath.ethForRedeem(info.claim, base, info.claim, V, A);
        assertLe(legacyValue, oldValue, "a roll never creates value");
        assertLe(oldValue - legacyValue, A + 1, "a roll costs the side at most A + 1 wei");
        assertTrue(_supplyMirrors(m, DOWN));
        st1;
    }

    /// P1 follow-up (round-4 quality Medium and funds Low; I38's claim): the roll is sized on the price base, the pot
    /// after the rolling mint's own-pot credit. A refill into a crushed side (pot near DUST, supply at the bound) used
    /// to size it on the pot alone, so the MIN_LIVE_SUPPLY floor bound and the virtual pair took V / (R + V) of the
    /// credit: 1/1001 of it, about 2.4e13 wei of a 1 ETH refill. Now the holders keep their claim on the base, credit
    /// included, within A + 1 wei, and the minter's fraction is unchanged.
    function test_rollOnACrushedPotKeepsTheOwnPotCreditWithTheHolders() public {
        lastTick = 20_000;
        _pair(pool, lastTick); // DOWN loses about everything
        m.poke();
        assertLt(m.state().downPot, 1e10, "crushed to about DUST");
        _brink(DOWN, dnT);
        IMarket.State memory st = m.state();
        uint256 gross = 1 ether;
        uint256 toOwn = _toOwn(DOWN, gross);
        uint256 base = st.downPot + toOwn;
        assertGt(toOwn, 1_000 * st.downPot, "the credit dwarfs the pot");
        assertTrue(m.previewMint(DOWN, gross, alice).rolls);
        uint256 id = _mint(m, alice, DOWN, gross);
        _pair(pool, lastTick);
        _exec(m);
        (, bool pending) = m.ticket(id);
        assertFalse(pending);
        IMarket.EpochInfo memory info = m.epochInfo(DOWN, 0);
        assertEq(info.rest, st.downSupply);
        assertGt(info.claim, MIN_LIVE, "sized on the base, the floor no longer binds");
        uint256 before = NavMath.ethForRedeem(st.downSupply, base, st.downSupply, V, A);
        uint256 kept = NavMath.ethForRedeem(info.claim, base, info.claim, V, A);
        assertLe(kept, before, "a roll never creates value");
        assertLe(before - kept, A + 1, "the holders keep the credit within A + 1 wei");
        // after the fill too: the holders' units and the minter's split the pot as before the roll
        IMarket.State memory st1 = m.state();
        uint256 heldAfter = NavMath.ethForRedeem(info.claim, st1.downPot, st1.downSupply, V, A);
        assertGe(heldAfter + A + 1, before, "the fill leaves the holders their claim");
        assertTrue(_supplyMirrors(m, DOWN));
    }

    /// P1 follow-up (round-4 funds Low): the epoch counter is a uint32, and a 2^32nd roll used to wrap it to 0 while
    /// _ekey(0, 2^32) is side 1's epoch-0 key. At the last epoch a rolling mint refunds SupplyCap whole, previewMint
    /// flags it, and nothing rolls, wraps, deploys or touches the other side's pool.
    function test_aSpentEpochCounterRefundsSupplyCapAndNeverWraps() public {
        _brink(UP, upT);
        uint256 w = uint256(vm.load(address(m), bytes32(0)));
        vm.store(address(m), bytes32(0), bytes32((w & ((1 << 224) - 1)) | (uint256(type(uint32).max) << 224)));
        (uint256 cur,) = m.epoch(UP);
        assertEq(cur, type(uint32).max);
        IMarket.MintPreview memory p = m.previewMint(UP, 1 ether, alice);
        assertTrue(p.supplyCap, "previewMint flags it");
        assertFalse(p.rolls);
        assertEq(p.shares, 0);
        assertEq(p.epoch, type(uint32).max);
        IMarket.EpochInfo memory down0 = m.epochInfo(DOWN, 0);
        uint256 upSupply = m.state().upSupply;
        uint256 bal = alice.balance;
        uint256 id = _mint(m, alice, UP, 1 ether);
        _pair(pool, lastTick);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool refunded;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            assertTrue(logs[i].topics[0] != IMarket.EpochRolled.selector, "no roll");
            assertTrue(logs[i].topics[0] != IMarket.Quarantined.selector, "no quarantine");
            if (logs[i].topics[0] == IMarket.Refunded.selector && uint256(logs[i].topics[1]) == id) {
                (uint256 amount, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
                assertEq(amount, 1 ether);
                assertEq(uint8(why), uint8(IMarket.RefundReason.SupplyCap));
                refunded = true;
            }
        }
        assertTrue(refunded, "refunded SupplyCap");
        assertEq(alice.balance, bal, "the whole gross came back");
        (cur,) = m.epoch(UP);
        assertEq(cur, type(uint32).max, "never wraps");
        assertEq(m.state().upSupply, upSupply);
        IMarket.EpochInfo memory down1 = m.epochInfo(DOWN, 0);
        assertEq(down1.rest, down0.rest, "side 1's epoch-0 pool untouched");
        assertEq(down1.claim, down0.claim);
        assertEq(_predictEpochToken(0, 1 << 32).code.length, 0, "nothing deployed at the aliased salt");
    }

    /// P1 follow-up (round-4 oracle Low): each side's next epoch's token is a rejected payee before it exists. A payee
    /// checked at commit could otherwise be deployed as that token by a roll ahead of its settlement, and a push to
    /// it would be owed to it for good. seed() marks both epoch-1 addresses; each roll marks the following one.
    function test_nextEpochTokenIsARejectedPayeeBeforeItExists() public {
        for (uint8 si; si < 2; ++si) {
            address next = _predictEpochToken(si, 1);
            assertEq(next.code.length, 0, "not deployed yet");
            _assertRefusedPayee(next);
        }
        _driveRoll(DOWN);
        (, address t1) = m.epoch(DOWN);
        assertEq(t1, _predictEpochToken(1, 1), "the roll deployed epoch 1's token exactly there");
        address next2 = _predictEpochToken(1, 2);
        assertEq(next2.code.length, 0);
        _assertRefusedPayee(next2);
        _assertRefusedPayee(_predictEpochToken(0, 1));
    }

    function _assertRefusedPayee(address a) internal {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, a));
        m.commitMint{value: MIN_MINT}(UP, a, address(0), address(0));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, a));
        m.commitMint{value: MIN_MINT}(UP, alice, address(0), a);
        vm.prank(upT);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, a));
        m.commitRedeem(UP, 1, a, address(0));
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, a));
        m.execute(1, a);
    }

    function _predictEpochToken(uint8 si, uint256 n) internal view returns (address) {
        return SideTokenClones.predict(tokens.SIDE_IMPL(), ListingLib.epochSalt(si, n), address(m));
    }

    /// The own-pot credit a mint of `gross` into side s would get now (SettleMath.mint's split on the market's book).
    function _toOwn(IMarket.Side s, uint256 gross) internal view returns (uint256) {
        IMarket.State memory st = m.state();
        bool up = s == UP;
        SettleMath.Book memory b = SettleMath.Book({
            ownPot: up ? st.upPot : st.downPot,
            otherPot: up ? st.downPot : st.upPot,
            ownSupply: up ? st.upSupply : st.downSupply,
            otherSupply: up ? st.downSupply : st.upSupply
        });
        return SettleMath.mint(gross, b, false, SettleMath.Consts(V, A, DUST, MIN_LIVE)).split.toOwn;
    }

    /// The side's supply at MAX_SUPPLY - 2^100 at a fixed pot (a crushed NAV), the new units minted to `holder` in the
    /// current epoch's token so I3 holds: the next mint of MIN_MINT or more rolls it.
    function _brink(IMarket.Side s, address holder) internal {
        bytes32 slot = bytes32(uint256(uint8(s)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        uint256 supply = (w >> 96) & type(uint128).max;
        uint256 target = SettleMath.MAX_SUPPLY - (1 << 100);
        (, address token) = m.epoch(s);
        vm.prank(address(m));
        ISideToken(token).mint(holder, target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
    }

    // ───────────────────────────── convert ─────────────────────────────

    /// Holders of epoch 0 convert in pieces: each gets previewConvert's amount; every hop rounds down; the last
    /// converter takes the whole remaining claim, so the pool ends at rest = claim = 0; supply never moves.
    function test_convertIsExactAcrossHoldersAndRoundsTowardThePots() public {
        _driveRoll(DOWN);
        ISideToken old = _epoch0(DOWN);
        uint256 bal = old.balanceOf(dnT);
        vm.startPrank(dnT);
        assertTrue(old.transfer(alice, bal / 3));
        assertTrue(old.transfer(bob, bal / 7));
        vm.stopPrank();
        // the market's own custody of epoch-0 tokens is none here (no pending redeems)
        IMarket.EpochInfo memory info = m.epochInfo(DOWN, 0);
        IMarket.EpochInfo memory info0 = info;
        assertEq(info.rest, old.totalSupply(), "rest = the epoch-0 supply (no older claim)");
        uint256 supply0 = m.state().downSupply;
        address[3] memory who = [alice, bob, dnT];
        uint256 sum;
        for (uint256 i; i < 3; ++i) {
            uint256 b = old.balanceOf(who[i]);
            IMarket.EpochInfo memory before = m.epochInfo(DOWN, 0);
            uint256 want = m.previewConvert(DOWN, 0, b);
            assertEq(want, SettleMath.carry(b, before.rest, before.claim));
            assertLe(want * before.rest, b * before.claim, "rounded down");
            uint256 cur0 = _shares(m, DOWN, who[i]);
            vm.prank(who[i]);
            uint256 got = m.convert(DOWN, 0, b);
            assertEq(got, want);
            assertEq(_shares(m, DOWN, who[i]) - cur0, got);
            assertEq(old.balanceOf(who[i]), 0);
            sum += got;
            assertEq(m.state().downSupply, supply0, "convert moves no supply");
            assertTrue(_supplyMirrors(m, DOWN));
        }
        info = m.epochInfo(DOWN, 0);
        assertEq(info.rest, 0);
        assertEq(info.claim, 0, "the pool ends exact");
        assertEq(old.totalSupply(), 0);
        assertEq(sum, info0.claim, "the conversions sum to the claim exactly");
        assertTrue(_solvent(m));
    }

    /// convert takes only closed epochs, needs an amount, and never moves another holder's tokens.
    function test_convertGuards() public {
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadEpoch.selector, 0));
        m.convert(DOWN, 0, 1);
        _driveRoll(DOWN);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadEpoch.selector, 1));
        m.convert(DOWN, 1, 1);
        vm.expectRevert(IMarket.ZeroAmount.selector);
        m.convert(DOWN, 0, 0);
        // carol holds nothing: the pull reverts and nothing moves
        IMarket.EpochInfo memory info = m.epochInfo(DOWN, 0);
        vm.prank(carol);
        vm.expectRevert();
        m.convert(DOWN, 0, 1e18);
        assertEq(m.epochInfo(DOWN, 0).rest, info.rest);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadEpoch.selector, 2));
        m.epochInfo(DOWN, 2);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadEpoch.selector, 2));
        m.previewConvert(DOWN, 2, 1);
    }

    /// Two rolls: an epoch-0 token converts through both pools, hop by hop, to epoch 2.
    function test_convertCrossesSeveralEpochs() public {
        _driveRoll(DOWN);
        ISideToken old = _epoch0(DOWN);
        uint256 keep = old.balanceOf(dnT) / 2;
        vm.prank(dnT);
        assertTrue(old.transfer(carol, keep));
        _driveRoll(DOWN);
        (uint256 cur,) = m.epoch(DOWN);
        assertEq(cur, 2);
        IMarket.EpochInfo memory p0 = m.epochInfo(DOWN, 0);
        IMarket.EpochInfo memory p1 = m.epochInfo(DOWN, 1);
        uint256 hop1 = SettleMath.carry(keep, p0.rest, p0.claim);
        uint256 want = SettleMath.carry(hop1, p1.rest, p1.claim);
        assertEq(m.previewConvert(DOWN, 0, keep), want);
        vm.prank(carol);
        assertEq(m.convert(DOWN, 0, keep), want);
        assertEq(m.epochInfo(DOWN, 0).rest, p0.rest - keep);
        assertEq(m.epochInfo(DOWN, 1).rest, p1.rest - hop1);
        assertEq(m.epochInfo(DOWN, 1).claim, p1.claim - want);
        assertTrue(_supplyMirrors(m, DOWN));
    }

    // ───────────────────────────── redeems of old epochs ─────────────────────────────

    /// commitRedeemEpoch takes epoch-0 tokens directly; the execution converts them and pays what convert-then-redeem
    /// would pay (the same arithmetic, so equal to the wei).
    function test_oldEpochRedeemsDirectlyAndPaysLikeConvertThenRedeem() public {
        _driveRoll(DOWN);
        uint256 bal = _epoch0(DOWN).balanceOf(dnT);
        uint256 snap = vm.snapshotState();
        // path A: redeem the old tokens directly
        uint256 b0 = dnT.balance;
        vm.prank(dnT);
        uint256 id = m.commitRedeemEpoch(DOWN, 0, bal, dnT, address(0));
        (IMarket.Ticket memory t,) = m.ticket(id);
        assertEq(t.epoch, 0);
        _pair(pool, lastTick);
        _exec(m);
        uint256 paidA = dnT.balance - b0;
        assertEq(_epoch0(DOWN).balanceOf(address(m)), 0, "custody burned");
        assertTrue(_supplyMirrors(m, DOWN));
        vm.revertToState(snap);
        // path B: convert, then redeem the current tokens
        uint256 b1 = dnT.balance;
        vm.startPrank(dnT);
        uint256 sh = m.convert(DOWN, 0, bal);
        m.commitRedeem(DOWN, sh, dnT, address(0));
        vm.stopPrank();
        _pair(pool, lastTick);
        _exec(m);
        assertEq(dnT.balance - b1, paidA, "same payout");
        assertGt(paidA, 0);
    }

    /// A redeem committed in epoch 0 behind a mint that rolls its side settles at its own reading, its shares
    /// converted through the new pool: it pays what the same redeem pays on an identical market whose roll never
    /// happened, within the roll's rounding (the virtual pair's share, at most A + 1 wei over the side, pro rata).
    function test_pendingRedeemAcrossARollSettlesAtItsReadingConverted() public {
        _crushUntilNextMintRolls(DOWN);
        uint256 bal = _epoch0(DOWN).balanceOf(dnT);
        // the rolling mint first, then a redeem of half the old holder's tokens, both waiting on one pair
        _mint(m, carol, DOWN, P0);
        vm.prank(dnT);
        uint256 rid = m.commitRedeem(DOWN, bal / 2, dnT, address(0));
        (IMarket.Ticket memory t,) = m.ticket(rid);
        assertEq(t.epoch, 0, "committed in epoch 0");
        assertEq(m.state().downEscrowShares, bal / 2);
        uint256 b0 = dnT.balance;
        _pair(pool, lastTick);
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (bool rolledSeen,,,,) = _rolled(logs, DOWN);
        assertTrue(rolledSeen, "the mint rolled the side");
        IMarket.Execution memory e = _executed(logs, rid);
        assertEq(e.epoch, 1, "settled in epoch 1's units");
        assertEq(m.state().downEscrowShares, 0, "a roll zeroes the current-epoch escrow count");
        assertEq(_epoch0(DOWN).balanceOf(address(m)), 0, "the custody's epoch-0 tokens are burned");
        uint256 paid = dnT.balance - b0;
        assertEq(paid, e.net);
        assertGt(paid, 0);
        assertTrue(_supplyMirrors(m, DOWN));
        assertTrue(_solvent(m));
    }

    /// A Pool redeem of epoch-0 tokens whose anchor is lost after a roll gets its epoch-0 tokens back, whole; the
    /// pool is untouched, so they still convert.
    function test_lostOldEpochRedeemReturnsItsOwnTokens() public {
        V3PoolMock small = _newPool(0, 4);
        IMarketApi mk = _listPool(small, true);
        _mint(mk, upT, UP, P0);
        _mint(mk, dnT, DOWN, P0);
        _pair(small, 0);
        _exec(mk);
        _driveRollOn(mk, small, DOWN);
        uint256 bal = ISideToken(mk.epochInfo(DOWN, 0).token).balanceOf(dnT);
        IMarket.EpochInfo memory info = mk.epochInfo(DOWN, 0);
        vm.prank(dnT);
        mk.commitRedeemEpoch(DOWN, 0, bal, dnT, address(0));
        // lap the 4-slot ring with nobody executing
        for (uint256 i; i < 6; ++i) {
            _warp(1);
            small.touch();
        }
        vm.recordLogs();
        _exec(mk);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool lost;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(mk) || logs[i].topics[0] != IMarket.Refunded.selector) continue;
            (, IMarket.RefundReason why) = abi.decode(logs[i].data, (uint256, IMarket.RefundReason));
            lost = why == IMarket.RefundReason.ReadingLost;
        }
        assertTrue(lost, "ReadingLost");
        assertEq(ISideToken(info.token).balanceOf(dnT), bal, "its epoch-0 tokens back");
        assertEq(mk.epochInfo(DOWN, 0).rest, info.rest, "the pool untouched");
        assertTrue(_supplyMirrors(mk, DOWN));
    }

    /// A quarantined old-epoch redeem (its token's burn reverts) keeps its epoch in stuck, and stuckReturn says which
    /// (P1 follow-up: it had no epoch, so a reclaim's tokens could not be told apart); reclaim returns those tokens.
    function test_quarantinedOldEpochRedeemReclaimsItsOwnTokens() public {
        _driveRoll(DOWN);
        ISideToken old = _epoch0(DOWN);
        uint256 bal = old.balanceOf(dnT);
        vm.prank(dnT);
        uint256 id = m.commitRedeemEpoch(DOWN, 0, bal / 4, dnT, address(0));
        vm.mockCallRevert(address(old), abi.encodeWithSelector(ISideToken.burn.selector), "nope");
        _pair(pool, lastTick);
        _exec(m);
        vm.clearMockedCalls();
        (address to, IMarket.Side side, uint256 shares, uint256 epochId) = m.stuckReturn(id);
        assertEq(to, dnT);
        assertEq(uint8(side), 1);
        assertEq(shares, bal / 4);
        assertEq(epochId, 0, "the ticket's own epoch, not the current one");
        (uint256 cur, address t1) = m.epoch(DOWN);
        assertEq(cur, 1);
        m.reclaim(id);
        assertEq(old.balanceOf(dnT), bal, "the epoch-0 tokens come back");
        assertTrue(_supplyMirrors(m, DOWN));
        // a stuck redeem of epoch 1's tokens says epoch 1
        uint256 b1 = ISideToken(t1).balanceOf(dnT);
        vm.prank(dnT);
        uint256 id1 = m.commitRedeem(DOWN, b1 / 4, dnT, address(0));
        vm.mockCallRevert(t1, abi.encodeWithSelector(ISideToken.burn.selector), "nope");
        _pair(pool, lastTick);
        _exec(m);
        vm.clearMockedCalls();
        (,, uint256 sh1, uint256 e1) = m.stuckReturn(id1);
        assertEq(sh1, b1 / 4);
        assertEq(e1, 1, "epoch 1's tokens");
        m.reclaim(id1);
        assertEq(ISideToken(t1).balanceOf(dnT), b1);
    }

    // ───────────────────────────── previews and views ─────────────────────────────

    /// previewMint flags the roll, its epoch and its shares; NAV views stay above 0 on a crushed pot over a supply at
    /// the bound; the old token is refused as a payee only while it is current.
    function test_previewFlagsTheRollAndNavNeverReadsZero() public {
        _crushUntilNextMintRolls(DOWN);
        assertGt(m.nav(DOWN), 0, "navE36 of a crushed pot over a huge supply");
        IMarket.MintPreview memory p = m.previewMint(DOWN, P0, dnT);
        assertTrue(p.rolls);
        assertEq(p.epoch, 1);
        uint256 id = _mint(m, dnT, DOWN, P0);
        _pair(pool, lastTick);
        vm.recordLogs();
        _exec(m);
        IMarket.Execution memory e = _executed(vm.getRecordedLogs(), id);
        assertEq(e.shares, p.shares, "the preview's shares");
        assertEq(e.navE36, p.navE36, "the preview's price");
        assertEq(e.epoch, 1);
        assertGt(e.navE36, 0);
        // the current token is a rejected payee once it is current
        (, address tok) = m.epoch(DOWN);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, tok));
        m.commitMint{value: MIN_MINT}(UP, tok, address(0), address(0));
    }

    /// Every token the market deployed for a later epoch is a rejected payee, closed or current (_ownToken): after two
    /// rolls, epoch 1's token (closed) and epoch 2's (current) are both refused as a recipient, a refundTo and a
    /// redeem's recipient, and an executor's beneficiary.
    function test_everyEpochTokenIsARejectedPayee() public {
        _driveRoll(DOWN);
        _driveRoll(DOWN);
        (uint256 cur, address t2) = m.epoch(DOWN);
        assertEq(cur, 2);
        address t1 = m.epochInfo(DOWN, 1).token;
        address[3] memory bad = [t1, t2, address(_epoch0(DOWN))];
        for (uint256 i; i < 3; ++i) {
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, bad[i]));
            m.commitMint{value: MIN_MINT}(UP, bad[i], address(0), address(0));
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, bad[i]));
            m.commitMint{value: MIN_MINT}(UP, alice, address(0), bad[i]);
            vm.prank(keeper);
            vm.expectRevert(abi.encodeWithSelector(IMarket.BadRecipient.selector, bad[i]));
            m.execute(1, bad[i]);
        }
        // another address still passes
        vm.prank(alice);
        m.commitMint{value: MIN_MINT}(UP, alice, address(0), address(0));
    }

    /// _prepareRoll skips its dry run of SettleMath.mint when gross · (supply + V) <= (MAX_SUPPLY - supply) · (pot + A).
    /// The bound never skips a mint that rolls, whatever the book (supplies spread over every scale up to the bound).
    function testFuzz_prepareRollSkipNeverMissesARoll(
        uint256 gross,
        uint256 pot,
        uint256 shift,
        uint256 below,
        uint256 otherPot,
        uint256 otherSupply,
        bool referred
    ) public pure {
        gross = bound(gross, 1, 1 << 90);
        pot = bound(pot, DUST, 1 << 90);
        uint256 supply = SettleMath.MAX_SUPPLY >> bound(shift, 0, 127);
        supply -= bound(below, 0, supply);
        otherPot = bound(otherPot, DUST, 1 << 90);
        otherSupply = bound(otherSupply, 0, SettleMath.MAX_SUPPLY);
        SettleMath.Mint memory mm = SettleMath.mint(
            gross,
            SettleMath.Book(pot, otherPot, supply, otherSupply),
            referred,
            SettleMath.Consts(V, A, DUST, MIN_LIVE)
        );
        bool skip = gross * (supply + V) <= (SettleMath.MAX_SUPPLY - supply) * (pot + A);
        if (mm.rolls) assertFalse(skip, "a skipped dry run missed a roll");
        // and a fill never passes the bound: the roll keeps it below 2^126
        if (mm.outcome == SettleMath.MintOutcome.Fill) {
            uint256 base = mm.rolls ? mm.rolledSupply : supply;
            assertLe(base + mm.shares, SettleMath.MAX_SUPPLY);
            if (mm.rolls) assertLt(base + mm.shares, 1 << 126, "a rolled fill stays below 2^126");
        }
        assertTrue(mm.outcome != SettleMath.MintOutcome.SupplyCap, "SupplyCap is unreachable");
    }

    /// The constructor's epoch bounds: V <= 2^28 · A, MIN_LIVE_SUPPLY <= 2^28 · (DUST + A), and a navE36 floor.
    function test_constructorEpochBounds() public {
        address r = address(registry);
        address b = address(burnVault);
        address w = address(weth);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, (A << 28) + 1, A, (A << 28) + 1, 1e30);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, DUST, V, A, ((DUST + A) << 28) + 1, 1e30);
        vm.expectRevert(IMarket.BadParams.selector);
        new MarketExec(r, b, w, 1, 1, 2, 1, 1e18);
    }

    // ───────────────────────────── the fuzz ─────────────────────────────

    address[3] internal holders = [alice, bob, carol];
    uint256 internal acrossRoll;

    /// Random play across many epochs: big moves, refills of the beaten side by its trader, transfers of old tokens
    /// to other holders, converts, direct old-epoch redeems, current redeems, and tickets left pending across a roll
    /// (committed, then a refilling mint ahead of them rolls the side before they execute). After every step: the
    /// balance equals the liabilities exactly (I1, conservation), every supply mirrors its token plus the last
    /// claim, every closed pool's rest equals its token's supply plus the claim before it (I38), escrowShares is the
    /// current epoch's pending redeems, and the custody holds every pending old redeem. At the end every holder
    /// converts everything: each closed pool ends at rest = claim = 0. A crushed side's refill grows its supply by
    /// about ln(net / own-pot credit) = 3.5 nats, so 160 steps take each side through about six epochs.
    /// forge-config: default.fuzz.runs = 64
    /// forge-config: ci.fuzz.runs = 32
    function testFuzz_epochsConserveAcrossRollsConvertsAndPendingTickets(uint256 seed) public {
        int24 tick = 0;
        for (uint256 step; step < 160; ++step) {
            uint256 r = uint256(keccak256(abi.encode(seed, step)));
            // a big move, mostly against the sides in turn, sometimes against the same side twice
            IMarket.Side loser = (step + (r & 3 == 0 ? 1 : 0)) % 2 == 0 ? UP : DOWN;
            int24 mv = int24(int256(500 + (r >> 8) % 1600));
            tick = loser == DOWN ? tick + mv : tick - mv;
            _pair(pool, tick);
            m.poke();
            // pending redeems first (they wait behind the refill when it comes next in the same pair)
            if ((r >> 20) % 3 == 0) _randomRedeem(r >> 24);
            // refill both sides to P0 (the beaten one, and one a full exit emptied); a refill may roll
            IMarket.State memory st = m.state();
            _refill(UP, upT, st.upPot, r >> 100);
            _refill(DOWN, dnT, st.downPot, r >> 110);
            if ((r >> 40) % 2 == 0) _randomRedeem(r >> 44);
            _pair(pool, tick);
            (uint256 h0, uint256 t0) = m.queue();
            (, IMarket.Ticket[] memory waiting) = m.tickets(h0, t0 - h0);
            _exec(m);
            for (uint256 i; i < waiting.length; ++i) {
                (uint256 cur,) = m.epoch(waiting[i].side);
                if (waiting[i].kind == IMarket.Kind.Redeem && waiting[i].epoch < cur) ++acrossRoll;
            }
            // scatter and convert old tokens
            _scatterAndConvert(r >> 64);
            _assertEpochInvariants();
        }
        // the run crossed epochs on both sides
        (uint256 eu,) = m.epoch(UP);
        (uint256 ed,) = m.epoch(DOWN);
        assertGe(eu, 3, "UP went through several epochs");
        assertGe(ed, 3, "DOWN went through several epochs");
        // a redeem waits across a roll in 28 of 29 runs (a crushed pot can leave the closing epoch's tokens below
        // minRedeem); test_pendingRedeemAcrossARollSettlesAtItsReadingConverted pins the case on its own
        // everyone converts everything; every closed pool ends exact
        _exec(m);
        for (uint256 si; si < 2; ++si) {
            IMarket.Side side = IMarket.Side(si);
            (uint256 cur,) = m.epoch(side);
            for (uint256 e; e < cur; ++e) {
                ISideToken old = ISideToken(m.epochInfo(side, e).token);
                address[5] memory all = [alice, bob, carol, upT, dnT];
                for (uint256 i; i < 5; ++i) {
                    uint256 b = old.balanceOf(all[i]);
                    if (b == 0) continue;
                    vm.prank(all[i]);
                    m.convert(side, e, b);
                }
            }
            for (uint256 e; e < cur; ++e) {
                IMarket.EpochInfo memory info = m.epochInfo(side, e);
                assertEq(info.rest, 0, "pool rest ends 0");
                assertEq(info.claim, 0, "pool claim ends 0");
            }
        }
        _assertEpochInvariants();
    }

    /// A refill to P0; when it will roll the side, a holder of the closing epoch's tokens commits a redeem right
    /// behind it, so the redeem waits across the roll (I38's pending case).
    function _refill(IMarket.Side side, address trader, uint256 pot, uint256 r) internal {
        if (pot + MIN_MINT > P0) return;
        bool willRoll = m.previewMint(side, P0 - pot, trader).rolls;
        _mint(m, trader, side, P0 - pot);
        if (!willRoll) return;
        uint256 b = _shares(m, side, trader);
        uint256 amt = b / (2 + r % 7);
        if (amt == 0 || _value(side, amt) < MIN_REDEEM) return;
        _redeem(m, trader, side, amt);
    }

    function _randomRedeem(uint256 r) internal {
        address[5] memory all = [alice, bob, carol, upT, dnT];
        address who = all[r % 5];
        IMarket.Side side = (r >> 4) & 1 == 0 ? UP : DOWN;
        (uint256 cur,) = m.epoch(side);
        uint256 e = cur == 0 ? 0 : (r >> 8) % (cur + 1);
        ISideToken t = ISideToken(e == cur ? address(_token(m, side)) : m.epochInfo(side, e).token);
        uint256 b = t.balanceOf(who);
        if (b == 0) return;
        // a trader keeps at least half its position, so neither side is emptied for good
        bool trader = who == upT || who == dnT;
        uint256 amt = !trader && (r >> 16) % 4 == 0 ? b : b / (2 + (r >> 20) % 5);
        if (amt == 0) return;
        uint256 units = e == cur ? amt : m.previewConvert(side, e, amt);
        if (_value(side, units) < MIN_REDEEM) return;
        vm.prank(who);
        m.commitRedeemEpoch(side, e, amt, who, address(0));
    }

    function _scatterAndConvert(uint256 r) internal {
        for (uint256 si; si < 2; ++si) {
            IMarket.Side side = IMarket.Side(si);
            address trader = si == 0 ? upT : dnT;
            (uint256 cur,) = m.epoch(side);
            for (uint256 e; e < cur; ++e) {
                ISideToken old = ISideToken(m.epochInfo(side, e).token);
                uint256 b = old.balanceOf(trader);
                if (b > 1 && (r >> (e % 32)) & 1 == 1) {
                    vm.prank(trader);
                    assertTrue(old.transfer(holders[(r >> 3) % 3], b / 2));
                }
                address h = holders[(r >> 5 + e % 8) % 3];
                uint256 hb = old.balanceOf(h);
                if (hb > 0 && (r >> 9) % 2 == 0) {
                    uint256 want = m.previewConvert(side, e, hb);
                    vm.prank(h);
                    assertEq(m.convert(side, e, hb), want, "convert = previewConvert");
                }
            }
        }
    }

    function _assertEpochInvariants() internal view {
        assertEq(address(m).balance, m.liabilities(), "I1: balance equals liabilities");
        (uint256 head, uint256 tail) = m.queue();
        (, IMarket.Ticket[] memory ts) = m.tickets(head, tail - head);
        for (uint256 si; si < 2; ++si) {
            IMarket.Side side = IMarket.Side(si);
            assertTrue(_supplyMirrors(m, side), "I3");
            (uint256 cur,) = m.epoch(side);
            uint256 claimBefore;
            for (uint256 e; e <= cur; ++e) {
                IMarket.EpochInfo memory info = m.epochInfo(side, e);
                uint256 pending;
                for (uint256 i; i < ts.length; ++i) {
                    if (ts[i].kind == IMarket.Kind.Redeem && ts[i].side == side && ts[i].epoch == e) {
                        pending += ts[i].amount;
                    }
                }
                assertGe(ISideToken(info.token).balanceOf(address(m)), pending, "I4: custody per epoch");
                if (e < cur) {
                    assertEq(info.rest, ISideToken(info.token).totalSupply() + claimBefore, "I38: rest");
                    claimBefore = info.claim;
                } else {
                    IMarket.State memory st = m.state();
                    assertEq(si == 0 ? st.upEscrowShares : st.downEscrowShares, pending, "I4: current escrow");
                }
            }
        }
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _epoch0(IMarket.Side side) internal view returns (ISideToken) {
        IMarket.Config memory c = m.config();
        return ISideToken(side == UP ? c.upToken : c.downToken);
    }

    function _assertNavsAboveZero() internal view {
        assertGt(m.nav(UP), 0, "nav UP");
        assertGt(m.nav(DOWN), 0, "nav DOWN");
    }

    /// The PoC's rebalance: a short pot is minted back to P0; a long one is redeemed down to P0 from the trader's
    /// current tokens, then its old ones (directly on odd rounds, converted first on even ones).
    function _rebalance(IMarket.Side s, address t, uint256 round) internal {
        IMarket.State memory st = m.state();
        (uint256 pot, uint256 sup) = s == UP ? (st.upPot, st.upSupply) : (st.downPot, st.downSupply);
        if (pot < P0) {
            if (pot + MIN_MINT <= P0) _mint(m, t, s, P0 - pot);
            return;
        }
        if (pot <= P0 + 1e13) return;
        uint256 sh = (pot - P0) * (sup + V) / (pot + A);
        (uint256 cur,) = m.epoch(s);
        for (uint256 e; e < cur; ++e) {
            sh = _spendOld(s, t, e, round, sh);
        }
        uint256 bal = _shares(m, s, t);
        if (sh > bal) sh = bal;
        if (sh > 0 && _value(s, sh) >= MIN_REDEEM) _redeem(m, t, s, sh);
    }

    /// The trader's epoch-e tokens: converted (even rounds) or redeemed directly toward `sh` current units (odd).
    function _spendOld(IMarket.Side s, address t, uint256 e, uint256 round, uint256 sh) internal returns (uint256) {
        uint256 ob = ISideToken(m.epochInfo(s, e).token).balanceOf(t);
        if (ob == 0) return sh;
        if (round % 2 == 0) {
            vm.prank(t);
            m.convert(s, e, ob);
            return sh;
        }
        uint256 worth = m.previewConvert(s, e, ob);
        if (worth == 0 || sh == 0) return sh;
        uint256 take = worth <= sh ? ob : ob * sh / worth;
        if (take == 0) return sh;
        uint256 v = m.previewConvert(s, e, take);
        if (_value(s, v) < MIN_REDEEM) return sh;
        vm.prank(t);
        m.commitRedeemEpoch(s, e, take, t, address(0));
        return sh > v ? sh - v : 0;
    }

    function _value(IMarket.Side s, uint256 units) internal view returns (uint256) {
        IMarket.State memory st = m.state();
        (uint256 pot, uint256 sup) = s == UP ? (st.upPot, st.upSupply) : (st.downPot, st.downSupply);
        return NavMath.ethForRedeem(units, pot, sup, V, A);
    }

    function _execCounting() internal {
        vm.recordLogs();
        _exec(m);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 j; j < logs.length; ++j) {
            if (logs[j].emitter != address(m)) continue;
            bytes32 t0 = logs[j].topics[0];
            if (t0 == IMarket.Refunded.selector) ++refunds;
            else if (t0 == IMarket.Executed.selector) ++fills;
            else if (t0 == IMarket.EpochRolled.selector) ++rolls[uint256(logs[j].topics[1])];
        }
    }

    /// Big alternating moves with both pots refilled: a side rolls within a few rounds.
    function _driveRoll(IMarket.Side s) internal {
        _driveRollOn(m, pool, s);
    }

    function _driveRollOn(IMarketApi mk, V3PoolMock p, IMarket.Side s) internal {
        (uint256 e0,) = mk.epoch(s);
        int24 tick = address(mk) == address(m) ? lastTick : int24(0);
        for (uint256 i; i < 40; ++i) {
            // the side `s` loses each move: UP wins on a rise
            tick = s == DOWN ? tick + 1000 : tick - 1000;
            _pair(p, tick);
            mk.poke();
            IMarket.State memory st = mk.state();
            uint256 pot = s == UP ? st.upPot : st.downPot;
            if (pot + MIN_MINT <= P0) _mint(mk, s == UP ? upT : dnT, s, P0 - pot);
            _pair(p, tick);
            _exec(mk);
            if (address(mk) == address(m)) lastTick = tick;
            (uint256 e,) = mk.epoch(s);
            if (e > e0) return;
        }
        revert("no roll");
    }

    /// Drives side s until its next refill mint would roll it, without committing that mint.
    function _crushUntilNextMintRolls(IMarket.Side s) internal {
        int24 tick = lastTick;
        for (uint256 i; i < 40; ++i) {
            tick = s == DOWN ? tick + 1000 : tick - 1000;
            _pair(pool, tick);
            m.poke();
            lastTick = tick;
            IMarket.MintPreview memory p = m.previewMint(s, P0, s == UP ? upT : dnT);
            if (p.rolls) return;
            IMarket.State memory st = m.state();
            uint256 pot = s == UP ? st.upPot : st.downPot;
            if (pot + MIN_MINT <= P0) _mint(m, s == UP ? upT : dnT, s, P0 - pot);
            _pair(pool, tick);
            _exec(m);
        }
        revert("never near the bound");
    }

    function _rolled(Vm.Log[] memory logs, IMarket.Side side)
        internal
        view
        returns (bool seen, uint32 e, address token, uint256 rest, uint256 claim)
    {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.EpochRolled.selector) continue;
            if (uint256(logs[i].topics[1]) != uint8(side)) continue;
            (e, token, rest, claim) = abi.decode(logs[i].data, (uint32, address, uint256, uint256));
            seen = true;
        }
    }

    function _executed(Vm.Log[] memory logs, uint256 id) internal view returns (IMarket.Execution memory e) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Executed.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            return abi.decode(logs[i].data, (IMarket.Execution));
        }
        revert("no Executed");
    }
}
