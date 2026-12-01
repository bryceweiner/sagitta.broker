// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, stdError} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {MarketArgs} from "../../src/core/lib/MarketArgs.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";

/// @notice External wrappers, so each vector runs in its own frame.
contract SettleHarness {
    function mint(uint256 gross, SettleMath.Book calldata b, bool referred, SettleMath.Consts calldata k)
        external
        pure
        returns (SettleMath.Mint memory)
    {
        return SettleMath.mint(gross, b, referred, k);
    }

    function redeem(uint256 shares, SettleMath.Book calldata b, bool frozen, SettleMath.Consts calldata k)
        external
        pure
        returns (SettleMath.Redeem memory)
    {
        return SettleMath.redeem(shares, b, frozen, k);
    }

    function encode(IMarket.Config calldata c, uint16 leverage) external pure returns (bytes memory) {
        return MarketArgs.encode(c, leverage);
    }

    function rollSupply(uint256 pot, uint256 supply, uint256 v, uint256 a) external pure returns (uint256) {
        return SettleMath.rollSupply(pot, supply, v, a);
    }

    function carry(uint256 amount, uint256 rest, uint256 claim) external pure returns (uint256) {
        return SettleMath.carry(amount, rest, claim);
    }

    function navE36(uint256 pot, uint256 supply, uint256 v, uint256 a) external pure returns (uint256) {
        return NavMath.navE36(pot, supply, v, a);
    }
}

/// Replays the settleMint, settleRedeem and marketArgs vectors in test/vectors/math.json, which
/// packages/sdk/scripts/gen-vectors.ts writes from packages/sdk/src/market.ts after checking it against the Python
/// reference. SettleMath and MarketArgs must equal every vector exactly. Fix round 4 (epochs): settleMint's roll
/// fields and roll cases, and the rollSupply, carry and navE36 vectors.
contract SettleVectorsTest is Test {
    string internal constant VECTORS = "test/vectors/math.json";

    SettleHarness internal h;

    struct MintCase {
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
    }

    struct RollCase {
        uint256 pot;
        uint256 supply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 rolled;
        string reverts;
    }

    struct NavCase {
        uint256 pot;
        uint256 supply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 nav;
        string reverts;
    }

    struct CarryCase {
        uint256 amount;
        uint256 rest;
        uint256 claim;
        uint256 out;
        string reverts;
    }

    struct RedeemCase {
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

    struct ArgsCase {
        address factory;
        address source;
        address upToken;
        address downToken;
        address coin;
        uint8 kind;
        bool upOnRise;
        uint8 feedClass;
        uint96 minRedeem;
        uint96 execBountyCap;
        uint32 pushStipend;
        uint16 version;
        uint16 leverage;
        uint64 proofFee;
        address quote;
        bytes args;
    }

    function setUp() public {
        h = new SettleHarness();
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

    function test_vectors_settleMint() public {
        MintCase[] memory cs = abi.decode(
            _rows(
                ".settleMint",
                "MintCase(uint256 gross,uint256 ownPot,uint256 otherPot,uint256 ownSupply,uint256 otherSupply,uint256 virtualShares,uint256 virtualAssets,uint256 dust,uint256 minLiveSupply,bool referred,uint8 outcome,uint256 fee,uint256 net,uint256 toOwn,uint256 toOther,uint256 burn,uint256 bounty,uint256 referrer,uint256 shares,uint256 navE36,bool revives,bool rolls,uint256 rolledSupply)"
            ),
            (MintCase[])
        );
        assertGt(cs.length, 200, "settleMint vectors");
        for (uint256 i; i < cs.length; ++i) {
            MintCase memory c = cs[i];
            string memory where = _at("settleMint", i);
            SettleMath.Mint memory m = h.mint(
                c.gross,
                SettleMath.Book(c.ownPot, c.otherPot, c.ownSupply, c.otherSupply),
                c.referred,
                SettleMath.Consts(c.virtualShares, c.virtualAssets, c.dust, c.minLiveSupply)
            );
            assertEq(uint8(m.outcome), c.outcome, string.concat(where, " outcome"));
            _assertSplit(m.split, [c.fee, c.net, c.toOwn, c.toOther, c.burn, c.bounty, c.referrer], where);
            assertEq(m.shares, c.shares, string.concat(where, " shares"));
            assertEq(m.navE36, c.navE36, string.concat(where, " navE36"));
            assertEq(m.revives, c.revives, string.concat(where, " revives"));
            assertEq(m.rolls, c.rolls, string.concat(where, " rolls"));
            assertEq(m.rolledSupply, c.rolledSupply, string.concat(where, " rolledSupply"));
            ++nRolls[m.rolls ? 1 : 0];
        }
        assertGt(nRolls[1], 50, "roll cases");
    }

    uint256[2] internal nRolls;

    function _expectRevert(string memory reason) internal {
        bytes32 r = keccak256(bytes(reason));
        if (r == keccak256("FullMulDivFailed")) vm.expectRevert(FixedPointMathLib.FullMulDivFailed.selector);
        else if (r == keccak256("Panic(0x11)")) vm.expectRevert(stdError.arithmeticError);
        else revert(string.concat("unknown revert reason in vectors: ", reason));
    }

    function test_vectors_rollSupply() public {
        RollCase[] memory cs = abi.decode(
            _rows(
                ".rollSupply",
                "RollCase(uint256 pot,uint256 supply,uint256 virtualShares,uint256 virtualAssets,uint256 rolled,string reverts)"
            ),
            (RollCase[])
        );
        assertGt(cs.length, 100, "rollSupply vectors");
        for (uint256 i; i < cs.length; ++i) {
            RollCase memory c = cs[i];
            if (bytes(c.reverts).length != 0) {
                _expectRevert(c.reverts);
                h.rollSupply(c.pot, c.supply, c.virtualShares, c.virtualAssets);
            } else {
                assertEq(
                    h.rollSupply(c.pot, c.supply, c.virtualShares, c.virtualAssets), c.rolled, _at("rollSupply", i)
                );
            }
        }
    }

    function test_vectors_carry() public {
        CarryCase[] memory cs = abi.decode(
            _rows(".carry", "CarryCase(uint256 amount,uint256 rest,uint256 claim,uint256 out,string reverts)"),
            (CarryCase[])
        );
        assertGt(cs.length, 100, "carry vectors");
        for (uint256 i; i < cs.length; ++i) {
            CarryCase memory c = cs[i];
            if (bytes(c.reverts).length != 0) {
                _expectRevert(c.reverts);
                h.carry(c.amount, c.rest, c.claim);
            } else {
                assertEq(h.carry(c.amount, c.rest, c.claim), c.out, _at("carry", i));
            }
        }
    }

    function test_vectors_navE36() public {
        NavCase[] memory cs = abi.decode(
            _rows(
                ".navE36",
                "NavCase(uint256 pot,uint256 supply,uint256 virtualShares,uint256 virtualAssets,uint256 nav,string reverts)"
            ),
            (NavCase[])
        );
        assertGt(cs.length, 100, "navE36 vectors");
        for (uint256 i; i < cs.length; ++i) {
            NavCase memory c = cs[i];
            if (bytes(c.reverts).length != 0) {
                _expectRevert(c.reverts);
                h.navE36(c.pot, c.supply, c.virtualShares, c.virtualAssets);
            } else {
                assertEq(h.navE36(c.pot, c.supply, c.virtualShares, c.virtualAssets), c.nav, _at("navE36", i));
            }
        }
    }

    function test_vectors_settleRedeem() public view {
        RedeemCase[] memory cs = abi.decode(
            _rows(
                ".settleRedeem",
                "RedeemCase(uint256 shares,uint256 ownPot,uint256 otherPot,uint256 ownSupply,uint256 otherSupply,uint256 virtualShares,uint256 virtualAssets,uint256 dust,uint256 minLiveSupply,bool frozen,uint256 gross,uint256 fee,uint256 net,uint256 toOwn,uint256 toOther,uint256 burn,uint256 bounty,uint256 referrer,uint256 mechToBurn,uint256 swept,uint256 navE36,bool liveBefore,bool liveAfter)"
            ),
            (RedeemCase[])
        );
        assertGt(cs.length, 200, "settleRedeem vectors");
        for (uint256 i; i < cs.length; ++i) {
            RedeemCase memory c = cs[i];
            string memory where = _at("settleRedeem", i);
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
        }
    }

    function test_vectors_marketArgs() public view {
        ArgsCase[] memory cs = abi.decode(
            _rows(
                ".marketArgs",
                "ArgsCase(address factory,address source,address upToken,address downToken,address coin,uint8 kind,bool upOnRise,uint8 feedClass,uint96 minRedeem,uint96 execBountyCap,uint32 pushStipend,uint16 version,uint16 leverage,uint64 proofFee,address quote,bytes args)"
            ),
            (ArgsCase[])
        );
        assertGt(cs.length, 20, "marketArgs vectors");
        for (uint256 i; i < cs.length; ++i) {
            ArgsCase memory c = cs[i];
            IMarket.Config memory cfg = IMarket.Config({
                factory: c.factory,
                kind: IMarket.MarketKind(c.kind),
                source: c.source,
                coin: c.coin,
                upToken: c.upToken,
                downToken: c.downToken,
                upOnRise: c.upOnRise,
                feedClass: IMarket.FeedClass(c.feedClass),
                minRedeem: c.minRedeem,
                execBountyCap: c.execBountyCap,
                pushStipend: c.pushStipend,
                version: c.version,
                proofFee: c.proofFee,
                quote: c.quote
            });
            assertEq(h.encode(cfg, c.leverage), c.args, _at("marketArgs", i));
        }
    }

    /// Fix round 3 (re-review quality Low; the q3 PoC): a revival whose shares land exactly on MIN_LIVE_SUPPLY fills,
    /// since a side is live at supply >= MIN_LIVE_SUPPLY (I31), and one share short refunds BelowLive. It kills the
    /// `<` -> `<=` mutant of SettleMath.mint's BelowLive check, which survived the suite; math.json pins the same
    /// boundary for the TypeScript mirror (packages/sdk/src/market.ts settleMint).
    function test_revivalLandingExactlyAtMinLiveSupplyFills() public pure {
        SettleMath.Book memory b = SettleMath.Book({ownPot: 0, otherPot: 0, ownSupply: 0, otherSupply: 0});
        SettleMath.Consts memory k = SettleMath.Consts({virtualShares: 1, virtualAssets: 1, dust: 1, minLiveSupply: 96});
        SettleMath.Mint memory m = SettleMath.mint(100, b, false, k);
        assertEq(m.shares, 96);
        assertTrue(m.revives);
        assertEq(uint8(m.outcome), uint8(SettleMath.MintOutcome.Fill), "exactly MIN_LIVE_SUPPLY is live: fills");
        k.minLiveSupply = 97;
        assertEq(uint8(SettleMath.mint(100, b, false, k).outcome), uint8(SettleMath.MintOutcome.BelowLive));
    }
}
