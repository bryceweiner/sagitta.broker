// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {stdError} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {MarketSettle} from "../../src/core/MarketSettle.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice The Market's own internals behind the V4 vectors, exposed: the forfeit's rounding (_forfeitOf), a current-epoch
///         redeem's slice and its ETH (_slice, _redeemSlice) on a side set to the vector's supply and pot, the loss-run
///         update (_lossRun) and freezeDue() on a set loss run. Built with MarketFixture's implementation parameters.
contract MarketV4Harness is MarketSettle {
    constructor(address registry, uint256 dust, uint256 v, uint256 a, uint256 minLive, uint256 minMintFloor)
        MarketSettle(registry, registry, registry, dust, v, a, minLive, minMintFloor)
    {}

    function forfeitOf(uint256 x) external pure returns (uint256) {
        return _forfeitOf(x);
    }

    function redeemForfeit(uint256 shares, uint256 supply, uint256 pot)
        external
        returns (uint256 fs, uint256 eth, uint256 supplyAfter, uint256 potAfter)
    {
        // forge-lint: disable-next-line(unsafe-typecast)
        (_sides[0].supply, _sides[0].pot, _sides[0].epoch) = (uint128(supply), uint96(pot), 0);
        TicketData memory t;
        // forge-lint: disable-next-line(unsafe-typecast)
        t.amount = uint160(shares);
        uint256 units;
        (fs, units) = _slice(t);
        eth = _redeemSlice(0, units);
        (supplyAfter, potAfter) = (_sides[0].supply, _sides[0].pot);
    }

    function setLossRun(uint8 status, uint256 lastLossAt, uint256 runStart) external {
        _status = Status(status);
        _secured[LOSS_KEY] = lastLossAt;
        // forge-lint: disable-next-line(unsafe-typecast)
        _cursor = uint48(runStart);
    }

    function lossRun() external returns (uint256 lastLossAt, uint256 runStart) {
        _lossRun();
        return (_secured[LOSS_KEY], _cursor);
    }
}

/// Replays the shared vectors in test/vectors/v4.json, which packages/sdk/scripts/gen-v4-vectors.ts writes from the
/// TypeScript mirror (packages/sdk/src/v4.ts) after checking it against an exact Python reference: the forfeit's rounding
/// and a redeem's slice through the Market's own internals (the harness), every Lost-mint row end to end on real V4
/// markets (Forfeited and Refunded as emitted), the commit values on real markets (Active, then Frozen), the loss-run
/// update and freezeDue() on the harness.
contract V4VectorsTest is V4MarketFixture {
    string internal constant VECTORS = "test/vectors/v4.json";

    struct SliceCase {
        uint256 x;
        uint256 slice;
        string reverts;
    }

    struct ForfeitOfCase {
        uint256 principal;
        uint256 fee;
        uint256 ethToBurn;
        string reverts;
    }

    struct LostMintCase {
        uint256 gross;
        uint256 fee;
        uint256 ethToBurn;
        uint256 refund;
        string reverts;
    }

    struct CommitValueCase {
        uint256 gross;
        uint256 fee;
        string frozen;
        uint256 value;
        string reverts;
    }

    struct RedeemValueCase {
        uint256 fee;
        string frozen;
        uint256 value;
        string reverts;
    }

    struct RedeemForfeitCase {
        uint256 shares;
        uint256 supply;
        uint256 pot;
        uint256 fee;
        uint256 sharesForfeited;
        uint256 eth;
        uint256 swept;
        uint256 ethToBurn;
        uint256 sharesBack;
        uint256 supplyAfter;
        uint256 potAfter;
        string reverts;
    }

    struct FreezeDueCase {
        uint256 status;
        uint256 lastLossAt;
        uint256 runStart;
        string due;
        string reverts;
    }

    struct AfterLossCase {
        uint256 lastLossAt;
        uint256 runStart;
        uint256 atTime;
        uint256 lastLossAtAfter;
        uint256 runStartAfter;
        string reverts;
    }

    MarketV4Harness internal h;
    /// @dev One listed V4 market per proof fee the vectors use.
    mapping(uint256 => IMarketApi) internal byFee;

    function setUp() public {
        _deployV4();
        h = new MarketV4Harness(address(registry), DUST, V, A, MIN_LIVE, MIN_MINT_FLOOR);
        vm.deal(carol, 10_000 ether);
    }

    function _json() internal view returns (string memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.readFile(VECTORS);
    }

    function _rows(string memory key, string memory typeDescription) internal view returns (bytes memory) {
        return vm.parseJsonTypeArray(_json(), key, typeDescription);
    }

    function _at(string memory fn, uint256 i) internal pure returns (string memory) {
        return string.concat(fn, " vector #", vm.toString(i));
    }

    function _market(uint256 fee) internal returns (IMarketApi m) {
        m = byFee[fee];
        if (address(m) != address(0)) return m;
        // forge-lint: disable-next-line(unsafe-typecast)
        m = _listV4(_newOracle(), uint64(fee), 1000);
        byFee[fee] = m;
    }

    function test_vectors_forfeitSlice() public {
        SliceCase[] memory cs =
            abi.decode(_rows(".forfeitSlice", "SliceCase(uint256 x,uint256 slice,string reverts)"), (SliceCase[]));
        assertGt(cs.length, 100, "forfeitSlice vectors");
        uint256 reverting;
        for (uint256 i; i < cs.length; ++i) {
            if (bytes(cs[i].reverts).length != 0) {
                assertEq(cs[i].reverts, "MulDivFailed()", _at("forfeitSlice", i));
                ++reverting;
                vm.expectRevert(FixedPointMathLib.MulDivFailed.selector);
                h.forfeitOf(cs[i].x);
            } else {
                assertEq(h.forfeitOf(cs[i].x), cs[i].slice, _at("forfeitSlice", i));
            }
        }
        assertGt(reverting, 3, "reverting forfeitSlice vectors");
    }

    /// forfeitOf(principal, fee) is the Market's slice plus the fee, a checked sum.
    function test_vectors_forfeitOf() public {
        ForfeitOfCase[] memory cs = abi.decode(
            _rows(".forfeitOf", "ForfeitOfCase(uint256 principal,uint256 fee,uint256 ethToBurn,string reverts)"),
            (ForfeitOfCase[])
        );
        assertGt(cs.length, 80, "forfeitOf vectors");
        for (uint256 i; i < cs.length; ++i) {
            ForfeitOfCase memory c = cs[i];
            if (keccak256(bytes(c.reverts)) == keccak256("MulDivFailed()")) {
                vm.expectRevert(FixedPointMathLib.MulDivFailed.selector);
                h.forfeitOf(c.principal);
            } else if (bytes(c.reverts).length != 0) {
                assertEq(c.reverts, "Panic(0x11)", _at("forfeitOf", i));
                uint256 s = h.forfeitOf(c.principal);
                vm.expectRevert(stdError.arithmeticError);
                this.add(s, c.fee);
            } else {
                assertEq(h.forfeitOf(c.principal) + c.fee, c.ethToBurn, _at("forfeitOf", i));
            }
        }
    }

    function add(uint256 a, uint256 b) external pure returns (uint256) {
        return a + b;
    }

    /// Every Lost-mint row end to end: a real V4 market at the row's fee, the mint's target withheld while a later
    /// reading is posted, and the advance emits exactly the row's Forfeited and Refunded.
    function test_vectors_lostMintOnTheMarket() public {
        LostMintCase[] memory cs = abi.decode(
            _rows(
                ".lostMint", "LostMintCase(uint256 gross,uint256 fee,uint256 ethToBurn,uint256 refund,string reverts)"
            ),
            (LostMintCase[])
        );
        assertGt(cs.length, 50, "lostMint vectors");
        for (uint256 i; i < cs.length; ++i) {
            LostMintCase memory c = cs[i];
            IMarketApi m = _market(c.fee);
            uint256 burn0 = m.state().accruedBurn;
            uint256 id = _mintV4(m, carol, UP, c.gross);
            vm.warp(block.timestamp + WINDOW + 5);
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(_oracleOf(m), uint32(block.timestamp - 1), 1000);
            vm.expectEmit(address(m));
            emit IMarket.Forfeited(id, c.ethToBurn, 0, c.fee);
            vm.expectEmit(address(m));
            emit IMarket.Refunded(id, carol, c.refund, IMarket.RefundReason.ReadingLost);
            _exec(m);
            assertEq(m.state().accruedBurn - burn0, c.ethToBurn, _at("lostMint", i));
            assertEq(m.state().escrow, 0, _at("lostMint escrow", i));
        }
    }

    /// The commit values on real markets: an Active V4 commit takes exactly commitValue (and the ticket holds the gross
    /// and the fee); a redeem takes exactly redeemValue; once Frozen a redeem takes 0 and the fee is refused.
    function test_vectors_commitAndRedeemValues() public {
        CommitValueCase[] memory cs = abi.decode(
            _rows(
                ".commitValue", "CommitValueCase(uint256 gross,uint256 fee,string frozen,uint256 value,string reverts)"
            ),
            (CommitValueCase[])
        );
        uint256 checked;
        for (uint256 i; i < cs.length; ++i) {
            CommitValueCase memory c = cs[i];
            if (keccak256(bytes(c.frozen)) != keccak256("0") || c.fee == 0) continue;
            IMarketApi m = _market(c.fee);
            uint256 e0 = m.state().escrow;
            vm.prank(carol);
            uint256 id = m.commitMint{value: c.value}(UP, carol, address(0), address(0));
            (IMarket.Ticket memory t,) = m.ticket(id);
            assertEq(t.amount, c.gross, _at("commitValue gross", i));
            assertTrue(t.feePaid, _at("commitValue feePaid", i));
            assertEq(m.state().escrow - e0, c.value, _at("commitValue escrow", i));
            ++checked;
        }
        assertGt(checked, 30, "Active commitValue rows replayed");

        RedeemValueCase[] memory rs = abi.decode(
            _rows(".redeemValue", "RedeemValueCase(uint256 fee,string frozen,uint256 value,string reverts)"),
            (RedeemValueCase[])
        );
        // the Registry's default fee, as the vectors' constants give it (every row at it is replayed)
        uint256 fee = vm.parseJsonUint(_json(), ".meta.constants.PROOF_FEE_DEFAULT");
        IMarketApi f = _market(fee);
        _openBothV4(f, 1 ether, 1000);
        uint256 shares = _token(f, UP).balanceOf(alice) / 100;
        uint256 redeemed;
        for (uint256 i; i < rs.length; ++i) {
            if (keccak256(bytes(rs[i].frozen)) == keccak256("0") && rs[i].fee == fee) {
                assertEq(rs[i].value, fee, _at("redeemValue", i));
                vm.prank(alice);
                f.commitRedeem{value: rs[i].value}(UP, shares, alice, address(0));
                ++redeemed;
            }
        }
        assertGt(redeemed, 0, "Active redeemValue rows at the default fee replayed");
        // freeze it: a mint whose target nobody ever proves waits MAX_WAIT, then the advance freezes Silent
        _exec(f);
        _mintV4(f, carol, UP, 0.01 ether);
        vm.warp(block.timestamp + MAX_WAIT + 1);
        _exec(f);
        assertEq(uint8(f.status()), uint8(IMarket.Status.Frozen));
        for (uint256 i; i < rs.length; ++i) {
            if (keccak256(bytes(rs[i].frozen)) != keccak256("1")) continue;
            assertEq(rs[i].value, 0, _at("redeemValue frozen", i));
        }
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IMarket.BadProofFee.selector, fee, 0));
        f.commitRedeem{value: fee}(UP, shares, alice, address(0));
        vm.prank(alice);
        f.commitRedeem{value: 0}(UP, shares, alice, address(0));
    }

    /// A current-epoch redeem's slice and its ETH through the Market's own _slice and _redeemSlice.
    function test_vectors_redeemForfeit() public {
        RedeemForfeitCase[] memory cs = abi.decode(
            _rows(
                ".redeemForfeit",
                "RedeemForfeitCase(uint256 shares,uint256 supply,uint256 pot,uint256 fee,uint256 sharesForfeited,uint256 eth,uint256 swept,uint256 ethToBurn,uint256 sharesBack,uint256 supplyAfter,uint256 potAfter,string reverts)"
            ),
            (RedeemForfeitCase[])
        );
        assertGt(cs.length, 100, "redeemForfeit vectors");
        for (uint256 i; i < cs.length; ++i) {
            RedeemForfeitCase memory c = cs[i];
            (uint256 fs, uint256 eth, uint256 supplyAfter, uint256 potAfter) =
                h.redeemForfeit(c.shares, c.supply, c.pot);
            assertEq(fs, c.sharesForfeited, _at("redeemForfeit shares", i));
            assertEq(eth, c.eth, _at("redeemForfeit eth", i));
            assertEq(c.pot - eth - potAfter, c.swept, _at("redeemForfeit swept", i));
            assertEq(eth + c.fee, c.ethToBurn, _at("redeemForfeit ethToBurn", i));
            assertEq(c.shares - fs, c.sharesBack, _at("redeemForfeit back", i));
            assertEq(supplyAfter, c.supplyAfter, _at("redeemForfeit supply", i));
            assertEq(potAfter, c.potAfter, _at("redeemForfeit pot", i));
        }
    }

    function test_vectors_freezeDue() public {
        FreezeDueCase[] memory cs = abi.decode(
            _rows(
                ".freezeDue",
                "FreezeDueCase(uint256 status,uint256 lastLossAt,uint256 runStart,string due,string reverts)"
            ),
            (FreezeDueCase[])
        );
        assertGt(cs.length, 10, "freezeDue vectors");
        for (uint256 i; i < cs.length; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            h.setLossRun(uint8(cs[i].status), cs[i].lastLossAt, cs[i].runStart);
            assertEq(h.freezeDue(), keccak256(bytes(cs[i].due)) == keccak256("1"), _at("freezeDue", i));
        }
    }

    function test_vectors_afterLoss() public {
        AfterLossCase[] memory cs = abi.decode(
            _rows(
                ".afterLoss",
                "AfterLossCase(uint256 lastLossAt,uint256 runStart,uint256 atTime,uint256 lastLossAtAfter,uint256 runStartAfter,string reverts)"
            ),
            (AfterLossCase[])
        );
        assertGt(cs.length, 40, "afterLoss vectors");
        for (uint256 i; i < cs.length; ++i) {
            AfterLossCase memory c = cs[i];
            h.setLossRun(0, c.lastLossAt, c.runStart);
            vm.warp(c.atTime);
            (uint256 last, uint256 start) = h.lossRun();
            assertEq(last, c.lastLossAtAfter, _at("afterLoss last", i));
            assertEq(start, c.runStartAfter, _at("afterLoss start", i));
        }
    }

    /// The constants the TypeScript mirror exports are the Market's and the oracle's.
    function test_vectorConstants() public view {
        string memory json = _json();
        assertEq(vm.parseJsonUint(json, ".meta.constants.PROOF_WINDOW"), WINDOW);
        assertEq(vm.parseJsonUint(json, ".meta.constants.GAP"), GAP);
        assertEq(vm.parseJsonUint(json, ".meta.constants.MAX_WAIT"), MAX_WAIT);
        assertEq(vm.parseJsonUint(json, ".meta.constants.V4_KIND"), uint256(IMarket.MarketKind.V4));
        assertEq(vm.parseJsonUint(json, ".meta.constants.DUST"), DUST);
        assertEq(vm.parseJsonUint(json, ".meta.constants.V"), V);
        assertEq(vm.parseJsonUint(json, ".meta.constants.A"), A);
        assertEq(vm.parseJsonUint(json, ".meta.constants.MIN_LIVE"), MIN_LIVE);
        // FORFEIT_BPS: 2% of 10,000 is 200, rounded up from there
        assertEq(h.forfeitOf(10_000), vm.parseJsonUint(json, ".meta.constants.FORFEIT_BPS"));
    }
}
