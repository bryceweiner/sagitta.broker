// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, stdError} from "forge-std/Test.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";

/// @notice External wrappers for V4-21's continuous settlement and V4-22's funding ramp, so each vector runs in its own
///         frame.
contract SettleV4Harness {
    function mint(uint256 gross, SettleMath.Book calldata b, bool referred, SettleMath.Consts calldata k)
        external
        pure
        returns (SettleMath.Mint memory)
    {
        return SettleMath.mint(gross, b, referred, k, true);
    }

    function redeem(uint256 shares, SettleMath.Book calldata b, bool frozen, SettleMath.Consts calldata k)
        external
        pure
        returns (SettleMath.Redeem memory)
    {
        return SettleMath.redeem(shares, b, frozen, k, true);
    }

    function participate(uint256 x, uint256 s, uint256 v, uint256 minLive) external pure returns (uint256) {
        return SettleMath.participate(x, s, v, minLive);
    }

    function fundingRamp(uint256 mech, uint256 ownAfter, uint256 otherPot) external pure returns (uint256) {
        return FeeMath.fundingRamp(mech, ownAfter, otherPot);
    }
}

/// Replays the V4 vectors in test/vectors/math.json (V4-21, V4-22; core.md §4.6, I50, I51): `participate`,
/// `settleMintV4`, `settleRedeemV4` and `fundingRamp`, which packages/sdk/scripts/gen-vectors.ts writes from
/// packages/sdk/src/market.ts (`continuous` true) and math.ts after checking them against the Python reference (the
/// ramp in its clamp form). SettleMath with `continuous`, and FeeMath.fundingRamp, must equal every vector exactly.
/// The binary rule's vectors (Pool and Feed) stay in SettleVectors.t.sol, unchanged.
contract SettleVectorsV4Test is Test {
    string internal constant VECTORS = "test/vectors/math.json";

    SettleV4Harness internal h;

    struct ParticipateCase {
        uint256 x;
        uint256 supply;
        uint256 virtualShares;
        uint256 minLiveSupply;
        uint256 out;
    }

    struct FundingRampCase {
        uint256 mech;
        uint256 ownAfter;
        uint256 otherPot;
        uint256 toOther;
        string reverts;
    }

    struct MintV4Case {
        uint256 gross;
        uint256 ownPot;
        uint256 otherPot;
        uint256 ownSupply;
        uint256 otherSupply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 dust;
        uint256 minLiveSupply;
        bool referred;
        uint8 outcome;
        uint256 fee;
        uint256 net;
        uint256 toOwn;
        uint256 toOther;
        uint256 burn;
        uint256 bounty;
        uint256 referrer;
        uint256 shares;
        uint256 navE36;
        bool revives;
        bool rolls;
        uint256 rolledSupply;
        uint256 mechToBurn;
    }

    struct RedeemV4Case {
        uint256 shares;
        uint256 ownPot;
        uint256 otherPot;
        uint256 ownSupply;
        uint256 otherSupply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 dust;
        uint256 minLiveSupply;
        bool frozen;
        uint256 gross;
        uint256 fee;
        uint256 net;
        uint256 toOwn;
        uint256 toOther;
        uint256 burn;
        uint256 bounty;
        uint256 referrer;
        uint256 mechToBurn;
        uint256 swept;
        uint256 navE36;
        bool liveBefore;
        bool liveAfter;
    }

    function setUp() public {
        h = new SettleV4Harness();
    }

    function _rows(string memory key, string memory typeDescription) internal view returns (bytes memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.parseJsonTypeArray(vm.readFile(VECTORS), key, typeDescription);
    }

    function _at(string memory fn, uint256 i) internal pure returns (string memory) {
        return string.concat(fn, " vector #", vm.toString(i));
    }

    function _assertSplit(FeeMath.Split memory f, uint256[7] memory want, string memory where) internal pure {
        assertEq(f.fee, want[0], string.concat(where, " fee"));
        assertEq(f.net, want[1], string.concat(where, " net"));
        assertEq(f.toOwn, want[2], string.concat(where, " toOwn"));
        assertEq(f.toOther, want[3], string.concat(where, " toOther"));
        assertEq(f.burn, want[4], string.concat(where, " burn"));
        assertEq(f.bounty, want[5], string.concat(where, " bounty"));
        assertEq(f.referrer, want[6], string.concat(where, " referrer"));
    }

    function test_vectors_participate() public view {
        ParticipateCase[] memory cs = abi.decode(
            _rows(
                ".participate",
                "ParticipateCase(uint256 x,uint256 supply,uint256 virtualShares,uint256 minLiveSupply,uint256 out)"
            ),
            (ParticipateCase[])
        );
        assertGt(cs.length, 100, "participate vectors");
        for (uint256 i; i < cs.length; ++i) {
            ParticipateCase memory c = cs[i];
            assertEq(h.participate(c.x, c.supply, c.virtualShares, c.minLiveSupply), c.out, _at("participate", i));
        }
    }

    /// V4-22's ramp to the wei: its boundaries (2:1 and 1:2 on both sides, even, 0.6 to 1.5), random books within 0.4
    /// to 2.5, and the checked products, which revert strictly inside the ramp only.
    function test_vectors_fundingRamp() public {
        FundingRampCase[] memory cs = abi.decode(
            _rows(
                ".fundingRamp",
                "FundingRampCase(uint256 mech,uint256 ownAfter,uint256 otherPot,uint256 toOther,string reverts)"
            ),
            (FundingRampCase[])
        );
        assertGt(cs.length, 300, "fundingRamp vectors");
        uint256 reverts;
        for (uint256 i; i < cs.length; ++i) {
            FundingRampCase memory c = cs[i];
            if (bytes(c.reverts).length != 0) {
                assertEq(c.reverts, "Panic(0x11)", _at("fundingRamp", i));
                vm.expectRevert(stdError.arithmeticError);
                h.fundingRamp(c.mech, c.ownAfter, c.otherPot);
                ++reverts;
            } else {
                assertEq(h.fundingRamp(c.mech, c.ownAfter, c.otherPot), c.toOther, _at("fundingRamp", i));
            }
        }
        assertGt(reverts, 0, "the checked products");
    }

    function test_vectors_settleMintV4() public view {
        MintV4Case[] memory cs = abi.decode(
            _rows(
                ".settleMintV4",
                "MintV4Case(uint256 gross,uint256 ownPot,uint256 otherPot,uint256 ownSupply,uint256 otherSupply,uint256 virtualShares,uint256 virtualAssets,uint256 dust,uint256 minLiveSupply,bool referred,uint8 outcome,uint256 fee,uint256 net,uint256 toOwn,uint256 toOther,uint256 burn,uint256 bounty,uint256 referrer,uint256 shares,uint256 navE36,bool revives,bool rolls,uint256 rolledSupply,uint256 mechToBurn)"
            ),
            (MintV4Case[])
        );
        assertGt(cs.length, 200, "settleMintV4 vectors");
        uint256 burns;
        for (uint256 i; i < cs.length; ++i) {
            MintV4Case memory c = cs[i];
            string memory where = _at("settleMintV4", i);
            SettleMath.Mint memory m = h.mint(
                c.gross,
                SettleMath.Book(c.ownPot, c.otherPot, c.ownSupply, c.otherSupply),
                c.referred,
                SettleMath.Consts(c.virtualShares, c.virtualAssets, c.dust, c.minLiveSupply)
            );
            assertEq(uint8(m.outcome), c.outcome, string.concat(where, " outcome"));
            assertTrue(m.outcome != SettleMath.MintOutcome.BelowLive, string.concat(where, " never BelowLive"));
            _assertSplit(m.split, [c.fee, c.net, c.toOwn, c.toOther, c.burn, c.bounty, c.referrer], where);
            assertEq(m.shares, c.shares, string.concat(where, " shares"));
            assertEq(m.navE36, c.navE36, string.concat(where, " navE36"));
            assertEq(m.revives, c.revives, string.concat(where, " revives"));
            assertEq(m.rolls, c.rolls, string.concat(where, " rolls"));
            assertEq(m.rolledSupply, c.rolledSupply, string.concat(where, " rolledSupply"));
            assertEq(m.mechToBurn, c.mechToBurn, string.concat(where, " mechToBurn"));
            // the fee's parts still sum to it
            FeeMath.Split memory f = m.split;
            assertEq(f.toOwn + f.toOther + f.burn + f.bounty + f.referrer + m.mechToBurn, f.fee, where);
            if (m.mechToBurn > 0) ++burns;
        }
        assertGt(burns, 20, "fills below the threshold burn part of their cut");
    }

    function test_vectors_settleRedeemV4() public view {
        RedeemV4Case[] memory cs = abi.decode(
            _rows(
                ".settleRedeemV4",
                "RedeemV4Case(uint256 shares,uint256 ownPot,uint256 otherPot,uint256 ownSupply,uint256 otherSupply,uint256 virtualShares,uint256 virtualAssets,uint256 dust,uint256 minLiveSupply,bool frozen,uint256 gross,uint256 fee,uint256 net,uint256 toOwn,uint256 toOther,uint256 burn,uint256 bounty,uint256 referrer,uint256 mechToBurn,uint256 swept,uint256 navE36,bool liveBefore,bool liveAfter)"
            ),
            (RedeemV4Case[])
        );
        assertGt(cs.length, 200, "settleRedeemV4 vectors");
        for (uint256 i; i < cs.length; ++i) {
            RedeemV4Case memory c = cs[i];
            string memory where = _at("settleRedeemV4", i);
            SettleMath.Redeem memory r = h.redeem(
                c.shares,
                SettleMath.Book(c.ownPot, c.otherPot, c.ownSupply, c.otherSupply),
                c.frozen,
                SettleMath.Consts(c.virtualShares, c.virtualAssets, c.dust, c.minLiveSupply)
            );
            assertEq(r.gross, c.gross, string.concat(where, " gross"));
            _assertSplit(r.split, [c.fee, c.net, c.toOwn, c.toOther, c.burn, c.bounty, c.referrer], where);
            assertEq(r.mechToBurn, c.mechToBurn, string.concat(where, " mechToBurn"));
            assertEq(r.swept, c.swept, string.concat(where, " swept"));
            assertEq(r.navE36, c.navE36, string.concat(where, " navE36"));
            assertEq(r.liveBefore, c.liveBefore, string.concat(where, " liveBefore"));
            assertEq(r.liveAfter, c.liveAfter, string.concat(where, " liveAfter"));
            FeeMath.Split memory f = r.split;
            assertEq(f.toOwn + f.toOther + f.burn + f.bounty + r.mechToBurn, f.fee, where);
        }
    }
}
