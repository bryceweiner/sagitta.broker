// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {MockAggregator, MockChainlinkProxy} from "../mocks/MockChainlinkProxy.sol";
import {HostileReceiver, MockRegistry} from "../mocks/MockRegistry.sol";
import {V3PoolMock} from "../mocks/V3PoolMock.sol";
import {MarketFixture} from "../utils/MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Drives a Pool market (an 8-slot ring, so readings get lost) and a Feed market with commits from EOAs and from a
/// hostile contract (refusing, gas-burning, view-reading and re-entering receivers), pokes and executes with random
/// budgets and beneficiaries, pool writes, feed rounds (moves, holds, steps, invalid answers), donations, claims,
/// fee collection, pauses and a sunset. Commits and donations may revert only with the Market's own guard errors;
/// poke and execute must never revert (I27). Ghosts track the reading clocks and the status. P1 follow-up: `brink`
/// takes a side to the edge of its supply bound so runs cross epoch rolls; redeems may name a closed epoch, and
/// convert() runs beside them.
contract MarketHandler is Test {
    IMarketApi[2] public markets;
    V3PoolMock public pool;
    MockAggregator public agg;
    MockRegistry public registry;
    HostileReceiver public hostile;
    address[4] internal actors;
    address public keeper;
    uint256 internal nextRound = 2;
    int256 internal price = 2_000e8;

    bool public clockWentBack;
    bool public statusWentBack;
    uint40[2] internal lastTimeSeen;
    uint40[2] internal lastObsSeen;
    uint8[2] internal statusSeen;
    uint48[2] internal cursorSeen;
    bool public cursorWentBack;
    bool public convertMoved;

    uint256 internal constant MIN_MINT = 1e15;
    uint256 internal constant MIN_LIVE = 1e12;
    uint256 internal constant MAX_SUPPLY = 1 << 127;
    /// @dev brink's room under MAX_SUPPLY: any mint of MIN_MINT or more into a pot below 1,000 ETH passes it.
    uint256 internal constant BRINK_GAP = 1 << 100;

    constructor(
        IMarketApi pm,
        IMarketApi fm,
        V3PoolMock pool_,
        MockAggregator agg_,
        MockRegistry registry_,
        HostileReceiver hostile_,
        address[3] memory eoas,
        address keeper_
    ) {
        markets = [pm, fm];
        pool = pool_;
        agg = agg_;
        registry = registry_;
        hostile = hostile_;
        actors = [eoas[0], eoas[1], eoas[2], address(hostile_)];
        keeper = keeper_;
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = markets[i].state();
            (lastTimeSeen[i], lastObsSeen[i], cursorSeen[i]) = (s.lastTime, s.lastObs, s.cursor);
        }
    }

    function actorList() external view returns (address[4] memory) {
        return actors;
    }

    // ───────────────────────────── commits ─────────────────────────────

    function commitMint(uint256 mSeed, uint256 aSeed, bool up, uint256 amount, uint256 flags) external {
        IMarketApi m = markets[mSeed % 2];
        address who = actors[aSeed % 4];
        amount = bound(amount, MIN_MINT, 3 ether);
        address refundTo = flags % 3 == 0 ? actors[(aSeed % 4 + 1) % 4] : address(0);
        address referrer = flags % 5 == 0 ? actors[(aSeed % 4 + 2) % 4] : address(0);
        bytes memory data =
            abi.encodeCall(IMarketApi.commitMint, (up ? IMarket.Side.Up : IMarket.Side.Down, who, referrer, refundTo));
        _commit(m, who, amount, data);
        _after();
    }

    /// A redeem of the current epoch's tokens, or (flags % 4 == 1, once the side has rolled) a closed epoch's.
    function commitRedeem(uint256 mSeed, uint256 aSeed, bool up, uint256 frac, uint256 flags) external {
        IMarketApi m = markets[mSeed % 2];
        address who = actors[aSeed % 4];
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        (uint256 cur,) = m.epoch(side);
        uint256 e = cur > 0 && flags % 4 == 1 ? (flags >> 8) % cur : cur;
        uint256 bal = ISideToken(m.epochInfo(side, e).token).balanceOf(who);
        uint256 shares = bal * bound(frac, 1, 100) / 100;
        if (shares == 0) return;
        address refundTo = flags % 3 == 0 ? actors[(aSeed % 4 + 1) % 4] : address(0);
        _commit(m, who, 0, abi.encodeCall(IMarketApi.commitRedeemEpoch, (side, e, shares, who, refundTo)));
        _after();
    }

    /// convert(): a closed epoch's tokens into the current epoch's; it moves no ETH and no supply.
    function convert(uint256 mSeed, uint256 aSeed, bool up, uint256 frac, uint256 eSeed) external {
        IMarketApi m = markets[mSeed % 2];
        address who = actors[aSeed % 3];
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        (uint256 cur,) = m.epoch(side);
        if (cur == 0) return;
        uint256 e = eSeed % cur;
        uint256 amount = ISideToken(m.epochInfo(side, e).token).balanceOf(who) * bound(frac, 1, 100) / 100;
        if (amount == 0) return;
        uint256 liab = m.liabilities();
        IMarket.State memory s0 = m.state();
        vm.prank(who);
        m.convert(side, e, amount);
        IMarket.State memory s1 = m.state();
        if (m.liabilities() != liab || s1.upSupply != s0.upSupply || s1.downSupply != s0.downSupply) {
            convertMoved = true;
        }
        _after();
    }

    /// The side's supply grows to MAX_SUPPLY - BRINK_GAP at a fixed pot (a crushed NAV, as days of two-sided play
    /// leave it; core.md §5.12), the new units minted to an EOA actor in the current epoch's token so I3 holds; with
    /// `andMint` a mint follows, whose fill rolls the side (P1 follow-up).
    function brink(uint256 mSeed, uint256 aSeed, bool up, bool andMint) external {
        IMarketApi m = markets[mSeed % 2];
        IMarket.Side side = up ? IMarket.Side.Up : IMarket.Side.Down;
        bytes32 slot = bytes32(uint256(uint8(side)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        uint256 supply = (w >> 96) & type(uint128).max;
        uint256 target = MAX_SUPPLY - BRINK_GAP;
        if (supply < MIN_LIVE || supply >= target) return;
        (, address token) = m.epoch(side);
        vm.prank(address(m));
        ISideToken(token).mint(actors[aSeed % 3], target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
        if (andMint) {
            address who = actors[(aSeed % 4 + 1) % 4];
            _commit(m, who, MIN_MINT, abi.encodeCall(IMarketApi.commitMint, (side, who, address(0), address(0))));
        }
        _after();
    }

    function donate(uint256 mSeed, uint256 aSeed, bool up, uint256 amount) external {
        IMarketApi m = markets[mSeed % 2];
        address who = actors[aSeed % 3];
        amount = bound(amount, 1, 0.5 ether);
        vm.prank(who);
        try m.donate{value: amount}(up ? IMarket.Side.Up : IMarket.Side.Down) {}
        catch (bytes memory err) {
            _expect(err);
        }
        _after();
    }

    // ───────────────────────────── advance ─────────────────────────────

    function poke(uint256 mSeed, uint256 aSeed) external {
        vm.prank(aSeed % 7 == 0 ? 0xcA11bde05977b3631167028862bE2a173976CA11 : actors[aSeed % 3]);
        markets[mSeed % 2].poke();
        _after();
    }

    function execute(uint256 mSeed, uint256 budget, bool toKeeper) external {
        vm.prank(keeper);
        markets[mSeed % 2].execute(bound(budget, 0, 80), toKeeper ? keeper : address(0));
        _after();
    }

    // ───────────────────────────── sources and time ─────────────────────────────

    function swap(int256 delta, uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 30));
        int256 t = int256(pool.liveTick()) + bound(delta, -400, 400);
        // casting to 'int24' is safe because 64 calls of at most 400 ticks keep the tick within 25,600 of 0
        // forge-lint: disable-next-line(unsafe-typecast)
        pool.swap(int24(t));
        _after();
    }

    function touch(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 30));
        pool.touch();
        _after();
    }

    function round(uint256 dt, uint256 kind, int256 moveBps) external {
        vm.warp(block.timestamp + bound(dt, 0, 300));
        uint256 k = kind % 20;
        int256 answer;
        if (k == 0) {
            answer = price; // held
        } else if (k == 1) {
            answer = price / 2; // a step
            price = answer;
        } else if (k == 2) {
            answer = 0; // invalid
        } else {
            price += price * bound(moveBps, -150, 150) / 10_000;
            answer = price;
        }
        agg.setRound(nextRound++, answer, block.timestamp, block.timestamp);
        _after();
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 3 days));
        _after();
    }

    // ───────────────────────────── payments and governance ─────────────────────────────

    function claim(uint256 mSeed, uint256 aSeed) external {
        IMarketApi m = markets[mSeed % 2];
        address who = aSeed % 5 == 4 ? keeper : actors[aSeed % 3];
        if (m.owed(who) == 0) return;
        vm.prank(who);
        m.claim(who);
        _after();
    }

    function claimFor(uint256 mSeed, uint256 aSeed) external {
        markets[mSeed % 2].claimFor(aSeed % 2 == 0 ? address(hostile) : actors[aSeed % 3]);
        _after();
    }

    function collectFees(uint256 mSeed) external {
        markets[mSeed % 2].collectFees();
        _after();
    }

    function setHostile(uint256 mode, uint256 mSeed) external {
        hostile.setMode(HostileReceiver.Mode(mode % 5), address(markets[mSeed % 2]));
        _after();
    }

    function pause(uint256 mSeed, bool closed) external {
        registry.setClosed(address(markets[mSeed % 2]), closed);
        _after();
    }

    function sunset(uint256 mSeed) external {
        IMarketApi m = markets[mSeed % 2];
        registry.setRetired(address(m), true);
        if (m.status() == IMarket.Status.Active) m.retire();
        _after();
    }

    // ───────────────────────────── internals ─────────────────────────────

    function _commit(IMarketApi m, address who, uint256 value, bytes memory data) internal {
        bool ok;
        bytes memory err;
        if (who == address(hostile)) {
            try hostile.forward(address(m), value, data) {
                ok = true;
            } catch (bytes memory e) {
                err = e;
            }
        } else {
            vm.prank(who);
            (ok, err) = address(m).call{value: value}(data);
        }
        if (!ok) _expect(err);
    }

    /// Commits and donations may revert only with the Market's own guard errors.
    function _expect(bytes memory err) internal pure {
        // casting to 'bytes4' is intended: the revert's selector
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes4 sel = err.length >= 4 ? bytes4(err) : bytes4(0);
        if (
            sel == IMarket.WrongStatus.selector || sel == IMarket.MintClosed.selector
                || sel == IMarket.BelowMinimum.selector || sel == IMarket.DeadSide.selector
        ) return;
        assembly {
            revert(add(err, 0x20), mload(err))
        }
    }

    function _after() internal {
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = markets[i].state();
            if (s.lastTime < lastTimeSeen[i] || s.lastObs < lastObsSeen[i]) clockWentBack = true;
            if (uint8(s.status) < statusSeen[i]) statusWentBack = true;
            if (i == 1 && s.cursor < cursorSeen[i]) cursorWentBack = true;
            (lastTimeSeen[i], lastObsSeen[i], statusSeen[i], cursorSeen[i]) =
            (s.lastTime, s.lastObs, uint8(s.status), s.cursor);
        }
    }
}

/// core.md v2 §9: I1-I7, I10, I16 and I27 on both market kinds.
/// forge-config: default.invariant.fail-on-revert = true
contract MarketInvariantsTest is StdInvariant, MarketFixture {
    MarketHandler internal handler;
    IMarketApi internal pm;
    IMarketApi internal fm;
    HostileReceiver internal hostile;

    function setUp() public {
        _deployCore();
        V3PoolMock pool = _newPool(0, 8);
        pm = _listPool(pool, true);
        (MockChainlinkProxy proxy, MockAggregator agg) = _newFeed(2_000e8);
        fm = _listFeed(proxy, IMarket.FeedClass.Equity24x5);
        hostile = new HostileReceiver();
        vm.deal(address(hostile), 1_000 ether);
        handler = new MarketHandler(pm, fm, pool, agg, registry, hostile, [alice, bob, carol], keeper);
        bytes4[] memory selectors = new bytes4[](20);
        selectors[0] = MarketHandler.commitMint.selector;
        selectors[1] = MarketHandler.commitRedeem.selector;
        selectors[2] = MarketHandler.donate.selector;
        selectors[3] = MarketHandler.poke.selector;
        selectors[4] = MarketHandler.execute.selector;
        selectors[5] = MarketHandler.swap.selector;
        selectors[6] = MarketHandler.touch.selector;
        selectors[7] = MarketHandler.round.selector;
        selectors[8] = MarketHandler.warp.selector;
        selectors[9] = MarketHandler.claim.selector;
        selectors[10] = MarketHandler.claimFor.selector;
        selectors[11] = MarketHandler.collectFees.selector;
        selectors[12] = MarketHandler.setHostile.selector;
        selectors[13] = MarketHandler.pause.selector;
        selectors[14] = MarketHandler.sunset.selector;
        selectors[15] = MarketHandler.commitMint.selector;
        selectors[16] = MarketHandler.brink.selector;
        selectors[17] = MarketHandler.convert.selector;
        // weighted, so a good share of runs cross a roll (each brink commits a mint about half the time)
        selectors[18] = MarketHandler.brink.selector;
        selectors[19] = MarketHandler.brink.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    /// P1 follow-up: the handler crosses rolls (it never used to, so the custody checks only saw epoch 0): a brink and
    /// its mint roll the Pool market's UP side, then a closed-epoch redeem and a convert, and every invariant holds.
    function test_handlerCrossesARoll() public {
        handler.commitMint(0, 0, true, 1 ether, 1);
        handler.commitMint(0, 1, false, 1 ether, 1);
        handler.touch(1);
        handler.touch(1);
        handler.execute(0, 64, true);
        handler.brink(0, 0, true, true);
        handler.touch(1);
        handler.touch(1);
        handler.execute(0, 64, true);
        (uint256 e,) = pm.epoch(UP);
        assertEq(e, 1, "rolled");
        handler.commitRedeem(0, 0, true, 40, 1);
        (, IMarket.Ticket[] memory ts) = pm.tickets(0, 256);
        assertEq(ts.length, 1);
        assertEq(ts[0].epoch, 0, "a closed epoch's redeem is queued");
        handler.convert(0, 0, true, 50, 0);
        invariant_solvency();
        invariant_supplyMirror();
        invariant_queueMirrors();
        handler.touch(1);
        handler.touch(1);
        handler.execute(0, 64, true);
        invariant_solvency();
        invariant_supplyMirror();
        invariant_queueMirrors();
        invariant_owedMirror();
    }

    function _each() internal view returns (IMarketApi[2] memory) {
        return [pm, fm];
    }

    /// I1: balance >= upPot + downPot + escrow + totalOwed + accruedBurn.
    function invariant_solvency() public view {
        IMarketApi[2] memory ms = _each();
        for (uint256 i; i < 2; ++i) {
            assertGe(address(ms[i]).balance, ms[i].liabilities());
        }
    }

    /// I2: pots never fall below DUST, and a side with no supply holds exactly DUST.
    function invariant_potsAtLeastDust() public view {
        IMarketApi[2] memory ms = _each();
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = ms[i].state();
            assertGe(s.upPot, DUST);
            assertGe(s.downPot, DUST);
            if (s.upSupply == 0) assertEq(s.upPot, DUST);
            if (s.downSupply == 0) assertEq(s.downPot, DUST);
        }
    }

    /// I3 with epochs: the Market's supply equals the current token's totalSupply plus the last closed epoch's claim,
    /// and every closed epoch's rest equals its token's totalSupply plus the claim of the epoch before (I38); a
    /// convert moves no ETH and no supply.
    function invariant_supplyMirror() public view {
        IMarketApi[2] memory ms = _each();
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = ms[i].state();
            uint256[2] memory supply = [uint256(s.upSupply), s.downSupply];
            for (uint256 side; side < 2; ++side) {
                (uint256 cur, address token) = ms[i].epoch(IMarket.Side(side));
                uint256 prevClaim;
                for (uint256 e; e < cur; ++e) {
                    IMarket.EpochInfo memory info = ms[i].epochInfo(IMarket.Side(side), e);
                    assertEq(info.rest, ISideToken(info.token).totalSupply() + prevClaim, "I38: a closed epoch's rest");
                    prevClaim = info.claim;
                }
                assertEq(supply[side], ISideToken(token).totalSupply() + prevClaim, "I3");
            }
        }
        assertFalse(handler.convertMoved(), "I38: a convert moved ETH or supply");
    }

    /// I4, I5, I7: escrow and escrowShares mirror the pending tickets; custody covers them; the queue is FIFO with
    /// non-decreasing commit times; the Pool cursor never passes the tail.
    function invariant_queueMirrors() public view {
        IMarketApi[2] memory ms = _each();
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory s = ms[i].state();
            assertLe(s.head, s.tail);
            (, IMarket.Ticket[] memory ts) = ms[i].tickets(s.head, 256);
            assertEq(ts.length, s.tail - s.head);
            uint256 mintGross;
            uint256[2] memory cur = [uint256(s.upEpoch), s.downEpoch];
            uint256[2] memory redeemShares;
            uint256 prev;
            for (uint256 j; j < ts.length; ++j) {
                assertGe(ts[j].commitTime, prev);
                prev = ts[j].commitTime;
                if (ts[j].kind == IMarket.Kind.Mint) mintGross += ts[j].amount;
                else if (ts[j].epoch == cur[uint8(ts[j].side)]) redeemShares[uint8(ts[j].side)] += ts[j].amount;
            }
            assertEq(s.escrow, mintGross);
            assertEq(s.upEscrowShares, redeemShares[0], "I4: escrowShares is the current epoch's custody");
            assertEq(s.downEscrowShares, redeemShares[1], "I4: escrowShares is the current epoch's custody");
            // custody per epoch: the pending redeems of each epoch never exceed the market's balance of its token
            for (uint256 side; side < 2; ++side) {
                for (uint256 e; e <= cur[side]; ++e) {
                    uint256 held;
                    for (uint256 j; j < ts.length; ++j) {
                        if (ts[j].kind == IMarket.Kind.Redeem && uint8(ts[j].side) == side && ts[j].epoch == e) {
                            held += ts[j].amount;
                        }
                    }
                    address token = ms[i].epochInfo(IMarket.Side(side), e).token;
                    assertLe(held, ISideToken(token).balanceOf(address(ms[i])), "I4 custody of an epoch");
                }
            }
            if (i == 0) assertLe(s.cursor, s.tail);
        }
    }

    /// I6: totalOwed equals the sum of owed over every account that can be credited.
    function invariant_owedMirror() public view {
        address[4] memory actors = handler.actorList();
        IMarketApi[2] memory ms = _each();
        for (uint256 i; i < 2; ++i) {
            uint256 sum = ms[i].owed(keeper);
            for (uint256 j; j < 4; ++j) {
                sum += ms[i].owed(actors[j]);
            }
            assertEq(ms[i].state().totalOwed, sum);
        }
    }

    /// I10, I16: lastTime and lastObs never decrease, the Feed cursor never goes back, and the status only moves
    /// forward.
    function invariant_clocksAndStatusForwardOnly() public view {
        assertTrue(!handler.clockWentBack());
        assertTrue(!handler.cursorWentBack());
        assertTrue(!handler.statusWentBack());
    }
}
