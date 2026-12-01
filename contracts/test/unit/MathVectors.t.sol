// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, stdError} from "forge-std/Test.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {TwapMath} from "../../src/core/lib/TwapMath.sol";
import {MathHarness} from "../utils/MathHarness.sol";

/// Replays the shared vectors in test/vectors/math.json. packages/sdk/scripts/gen-vectors.ts writes them from the
/// TypeScript kernel (packages/sdk/src/math.ts) after checking it against a 60-digit Python reference. Every
/// Solidity result must equal its vector exactly, and every recorded revert must revert with the same error.
contract MathVectorsTest is Test {
    string internal constant VECTORS = "test/vectors/math.json";

    MathHarness internal h;

    function setUp() public {
        h = new MathHarness();
    }

    // ------------------------------------------------------------------------------------------------------------
    // Vector rows. Field names match the JSON keys; parseJsonTypeArray decodes decimal strings into these types.
    // ------------------------------------------------------------------------------------------------------------

    struct ExpWadCase {
        int256 x;
        int256 r;
        string reverts;
    }

    struct KeepWadCase {
        uint256 leverage;
        uint256 dTickWad;
        uint256 keep;
    }

    struct LossPaymentCase {
        uint256 loserPot;
        uint256 keep;
        uint256 dust;
        uint256 payment;
    }

    struct SharesForMintCase {
        uint256 net;
        uint256 pot;
        uint256 supply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 shares;
        string reverts;
    }

    struct EthForRedeemCase {
        uint256 shares;
        uint256 pot;
        uint256 supply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 eth;
        string reverts;
    }

    struct NavWadCase {
        uint256 pot;
        uint256 supply;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 nav;
        string reverts;
    }

    struct FeeOfCase {
        uint256 amount;
        uint256 fee;
    }

    struct MintSplitCase {
        uint256 fill;
        uint256 ownPot;
        uint256 otherPot;
        bool hasReferrer;
        bool otherLive;
        uint256 fee;
        uint256 net;
        uint256 toOwn;
        uint256 toOther;
        uint256 burn;
        uint256 bounty;
        uint256 referrer;
        string reverts;
    }

    struct RedeemSplitCase {
        uint256 payout;
        uint256 ownPot;
        uint256 otherPot;
        bool otherLive;
        uint256 fee;
        uint256 net;
        uint256 toOwn;
        uint256 toOther;
        uint256 burn;
        uint256 bounty;
        uint256 referrer;
        string reverts;
    }

    struct CapFillCase {
        uint256 gross;
        uint256 headroom;
        uint256 fill;
        uint256 refund;
    }

    struct ExecutorBountyCase {
        uint256 fixedBounty;
        uint256 bountyShare;
        uint256 bounty;
    }

    struct TwapWadCase {
        int56 startTickCumulative;
        int56 endTickCumulative;
        uint32 startTs;
        uint32 endTs;
        int256 twap;
        string reverts;
    }

    struct HarmonicLiquidityCase {
        uint32 dt;
        uint160 dSecondsPerLiquidityX128;
        uint128 liquidity;
    }

    struct VirtualQuoteReserveCase {
        uint128 liquidity;
        int256 twapTickWad;
        bool quoteIsToken1;
        uint256 reserve;
        string reverts;
    }

    struct LnWadCase {
        int256 x;
        int256 r;
        string reverts;
    }

    struct FeedTickWadCase {
        int256 answer;
        uint256 decimals;
        bool ok;
        int256 tick;
    }

    struct IsStepCase {
        int256 du;
        bool step;
    }

    struct MaturityTimeCase {
        uint8 feedClass;
        uint256 obs;
        uint256 lastObs;
        uint256 time;
    }

    // ------------------------------------------------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------------------------------------------------

    function _rows(string memory key, string memory typeDescription) internal view returns (bytes memory) {
        // reading the committed vectors is the point; fs_permissions limits reads to test/vectors and test/fixtures
        // forge-lint: disable-next-line(unsafe-cheatcode)
        return vm.parseJsonTypeArray(vm.readFile(VECTORS), key, typeDescription);
    }

    function _at(string memory fn, uint256 i) internal pure returns (string memory) {
        return string.concat(fn, " vector #", vm.toString(i));
    }

    function _reverts(string memory reason) internal pure returns (bool) {
        return bytes(reason).length != 0;
    }

    /// Arms vm.expectRevert with the error a vector records (TypeScript's MathRevert reason).
    function _expectRevert(string memory reason) internal {
        bytes32 r = keccak256(bytes(reason));
        if (r == keccak256("ExpOverflow")) vm.expectRevert(FixedPointMathLib.ExpOverflow.selector);
        else if (r == keccak256("FullMulDivFailed")) vm.expectRevert(FixedPointMathLib.FullMulDivFailed.selector);
        else if (r == keccak256("Panic(0x11)")) vm.expectRevert(stdError.arithmeticError);
        else if (r == keccak256("EmptyWindow")) vm.expectRevert(TwapMath.EmptyWindow.selector);
        else if (r == keccak256("TickOutOfRange")) vm.expectRevert(TwapMath.TickOutOfRange.selector);
        else if (r == keccak256("LnWadUndefined")) vm.expectRevert(FixedPointMathLib.LnWadUndefined.selector);
        else revert(string.concat("unknown revert reason in vectors: ", reason));
    }

    function _assertSplit(FeeMath.Split memory got, FeeMath.Split memory want, string memory label) internal pure {
        assertEq(got.fee, want.fee, string.concat(label, " fee"));
        assertEq(got.net, want.net, string.concat(label, " net"));
        assertEq(got.toOwn, want.toOwn, string.concat(label, " toOwn"));
        assertEq(got.toOther, want.toOther, string.concat(label, " toOther"));
        assertEq(got.burn, want.burn, string.concat(label, " burn"));
        assertEq(got.bounty, want.bounty, string.concat(label, " bounty"));
        assertEq(got.referrer, want.referrer, string.concat(label, " referrer"));
    }

    // ------------------------------------------------------------------------------------------------------------
    // One test per function
    // ------------------------------------------------------------------------------------------------------------

    function test_vectors_expWad() public {
        ExpWadCase[] memory cs =
            abi.decode(_rows(".expWad", "ExpWadCase(int256 x,int256 r,string reverts)"), (ExpWadCase[]));
        assertGt(cs.length, 200, "expWad vectors");
        for (uint256 i; i < cs.length; ++i) {
            ExpWadCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.expWad(c.x);
            } else {
                assertEq(h.expWad(c.x), c.r, _at("expWad", i));
            }
        }
    }

    function test_vectors_keepWad() public view {
        KeepWadCase[] memory cs = abi.decode(
            _rows(".keepWad", "KeepWadCase(uint256 leverage,uint256 dTickWad,uint256 keep)"), (KeepWadCase[])
        );
        assertGt(cs.length, 200, "keepWad vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(h.keepWad(cs[i].leverage, cs[i].dTickWad), cs[i].keep, _at("keepWad", i));
        }
    }

    function test_vectors_lossPayment() public view {
        LossPaymentCase[] memory cs = abi.decode(
            _rows(".lossPayment", "LossPaymentCase(uint256 loserPot,uint256 keep,uint256 dust,uint256 payment)"),
            (LossPaymentCase[])
        );
        assertGt(cs.length, 200, "lossPayment vectors");
        for (uint256 i; i < cs.length; ++i) {
            LossPaymentCase memory c = cs[i];
            assertEq(h.lossPayment(c.loserPot, c.keep, c.dust), c.payment, _at("lossPayment", i));
        }
    }

    function test_vectors_sharesForMint() public {
        SharesForMintCase[] memory cs = abi.decode(
            _rows(
                ".sharesForMint",
                "SharesForMintCase(uint256 net,uint256 pot,uint256 supply,uint256 virtualShares,uint256 virtualAssets,uint256 shares,string reverts)"
            ),
            (SharesForMintCase[])
        );
        assertGt(cs.length, 200, "sharesForMint vectors");
        for (uint256 i; i < cs.length; ++i) {
            SharesForMintCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.sharesForMint(c.net, c.pot, c.supply, c.virtualShares, c.virtualAssets);
            } else {
                assertEq(
                    h.sharesForMint(c.net, c.pot, c.supply, c.virtualShares, c.virtualAssets),
                    c.shares,
                    _at("sharesForMint", i)
                );
            }
        }
    }

    function test_vectors_ethForRedeem() public {
        EthForRedeemCase[] memory cs = abi.decode(
            _rows(
                ".ethForRedeem",
                "EthForRedeemCase(uint256 shares,uint256 pot,uint256 supply,uint256 virtualShares,uint256 virtualAssets,uint256 eth,string reverts)"
            ),
            (EthForRedeemCase[])
        );
        assertGt(cs.length, 200, "ethForRedeem vectors");
        for (uint256 i; i < cs.length; ++i) {
            EthForRedeemCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.ethForRedeem(c.shares, c.pot, c.supply, c.virtualShares, c.virtualAssets);
            } else {
                assertEq(
                    h.ethForRedeem(c.shares, c.pot, c.supply, c.virtualShares, c.virtualAssets),
                    c.eth,
                    _at("ethForRedeem", i)
                );
            }
        }
    }

    function test_vectors_navWad() public {
        NavWadCase[] memory cs = abi.decode(
            _rows(
                ".navWad",
                "NavWadCase(uint256 pot,uint256 supply,uint256 virtualShares,uint256 virtualAssets,uint256 nav,string reverts)"
            ),
            (NavWadCase[])
        );
        assertGt(cs.length, 100, "navWad vectors");
        for (uint256 i; i < cs.length; ++i) {
            NavWadCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.navWad(c.pot, c.supply, c.virtualShares, c.virtualAssets);
            } else {
                assertEq(h.navWad(c.pot, c.supply, c.virtualShares, c.virtualAssets), c.nav, _at("navWad", i));
            }
        }
    }

    function test_vectors_feeOf() public view {
        FeeOfCase[] memory cs = abi.decode(_rows(".feeOf", "FeeOfCase(uint256 amount,uint256 fee)"), (FeeOfCase[]));
        assertGt(cs.length, 100, "feeOf vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(h.feeOf(cs[i].amount), cs[i].fee, _at("feeOf", i));
        }
    }

    function test_vectors_mintSplit() public {
        MintSplitCase[] memory cs = abi.decode(
            _rows(
                ".mintSplit",
                "MintSplitCase(uint256 fill,uint256 ownPot,uint256 otherPot,bool hasReferrer,bool otherLive,uint256 fee,uint256 net,uint256 toOwn,uint256 toOther,uint256 burn,uint256 bounty,uint256 referrer,string reverts)"
            ),
            (MintSplitCase[])
        );
        assertGt(cs.length, 200, "mintSplit vectors");
        for (uint256 i; i < cs.length; ++i) {
            MintSplitCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.mintSplit(c.fill, c.ownPot, c.otherPot, c.hasReferrer, c.otherLive);
                continue;
            }
            FeeMath.Split memory want = FeeMath.Split({
                fee: c.fee,
                net: c.net,
                toOwn: c.toOwn,
                toOther: c.toOther,
                burn: c.burn,
                bounty: c.bounty,
                referrer: c.referrer
            });
            _assertSplit(
                h.mintSplit(c.fill, c.ownPot, c.otherPot, c.hasReferrer, c.otherLive), want, _at("mintSplit", i)
            );
        }
    }

    function test_vectors_redeemSplit() public {
        RedeemSplitCase[] memory cs = abi.decode(
            _rows(
                ".redeemSplit",
                "RedeemSplitCase(uint256 payout,uint256 ownPot,uint256 otherPot,bool otherLive,uint256 fee,uint256 net,uint256 toOwn,uint256 toOther,uint256 burn,uint256 bounty,uint256 referrer,string reverts)"
            ),
            (RedeemSplitCase[])
        );
        assertGt(cs.length, 200, "redeemSplit vectors");
        for (uint256 i; i < cs.length; ++i) {
            RedeemSplitCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.redeemSplit(c.payout, c.ownPot, c.otherPot, c.otherLive);
                continue;
            }
            FeeMath.Split memory want = FeeMath.Split({
                fee: c.fee,
                net: c.net,
                toOwn: c.toOwn,
                toOther: c.toOther,
                burn: c.burn,
                bounty: c.bounty,
                referrer: c.referrer
            });
            _assertSplit(h.redeemSplit(c.payout, c.ownPot, c.otherPot, c.otherLive), want, _at("redeemSplit", i));
        }
    }

    function test_vectors_capFill() public view {
        CapFillCase[] memory cs = abi.decode(
            _rows(".capFill", "CapFillCase(uint256 gross,uint256 headroom,uint256 fill,uint256 refund)"),
            (CapFillCase[])
        );
        assertGt(cs.length, 200, "capFill vectors");
        for (uint256 i; i < cs.length; ++i) {
            (uint256 fill, uint256 refund) = h.capFill(cs[i].gross, cs[i].headroom);
            assertEq(fill, cs[i].fill, _at("capFill fill", i));
            assertEq(refund, cs[i].refund, _at("capFill refund", i));
        }
    }

    function test_vectors_executorBounty() public view {
        ExecutorBountyCase[] memory cs = abi.decode(
            _rows(".executorBounty", "ExecutorBountyCase(uint256 fixedBounty,uint256 bountyShare,uint256 bounty)"),
            (ExecutorBountyCase[])
        );
        assertGt(cs.length, 50, "executorBounty vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(h.executorBounty(cs[i].fixedBounty, cs[i].bountyShare), cs[i].bounty, _at("executorBounty", i));
        }
    }

    function test_vectors_twapWad() public {
        TwapWadCase[] memory cs = abi.decode(
            _rows(
                ".twapWad",
                "TwapWadCase(int56 startTickCumulative,int56 endTickCumulative,uint32 startTs,uint32 endTs,int256 twap,string reverts)"
            ),
            (TwapWadCase[])
        );
        assertGt(cs.length, 200, "twapWad vectors");
        for (uint256 i; i < cs.length; ++i) {
            TwapWadCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.twapWad(c.startTickCumulative, c.endTickCumulative, c.startTs, c.endTs);
            } else {
                assertEq(
                    h.twapWad(c.startTickCumulative, c.endTickCumulative, c.startTs, c.endTs), c.twap, _at("twapWad", i)
                );
            }
        }
    }

    function test_vectors_harmonicLiquidity() public view {
        HarmonicLiquidityCase[] memory cs = abi.decode(
            _rows(
                ".harmonicLiquidity",
                "HarmonicLiquidityCase(uint32 dt,uint160 dSecondsPerLiquidityX128,uint128 liquidity)"
            ),
            (HarmonicLiquidityCase[])
        );
        assertGt(cs.length, 200, "harmonicLiquidity vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(
                h.harmonicLiquidity(cs[i].dt, cs[i].dSecondsPerLiquidityX128),
                cs[i].liquidity,
                _at("harmonicLiquidity", i)
            );
        }
    }

    function test_vectors_virtualQuoteReserve() public {
        VirtualQuoteReserveCase[] memory cs = abi.decode(
            _rows(
                ".virtualQuoteReserve",
                "VirtualQuoteReserveCase(uint128 liquidity,int256 twapTickWad,bool quoteIsToken1,uint256 reserve,string reverts)"
            ),
            (VirtualQuoteReserveCase[])
        );
        assertGt(cs.length, 200, "virtualQuoteReserve vectors");
        for (uint256 i; i < cs.length; ++i) {
            VirtualQuoteReserveCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.virtualQuoteReserve(c.liquidity, c.twapTickWad, c.quoteIsToken1);
            } else {
                assertEq(
                    h.virtualQuoteReserve(c.liquidity, c.twapTickWad, c.quoteIsToken1),
                    c.reserve,
                    _at("virtualQuoteReserve", i)
                );
            }
        }
    }

    function test_vectors_lnWad() public {
        LnWadCase[] memory cs =
            abi.decode(_rows(".lnWad", "LnWadCase(int256 x,int256 r,string reverts)"), (LnWadCase[]));
        assertGt(cs.length, 400, "lnWad vectors");
        for (uint256 i; i < cs.length; ++i) {
            LnWadCase memory c = cs[i];
            if (_reverts(c.reverts)) {
                _expectRevert(c.reverts);
                h.lnWad(c.x);
            } else {
                assertEq(h.lnWad(c.x), c.r, _at("lnWad", i));
            }
        }
    }

    function test_vectors_feedTickWad() public view {
        FeedTickWadCase[] memory cs = abi.decode(
            _rows(".feedTickWad", "FeedTickWadCase(int256 answer,uint256 decimals,bool ok,int256 tick)"),
            (FeedTickWadCase[])
        );
        assertGt(cs.length, 200, "feedTickWad vectors");
        for (uint256 i; i < cs.length; ++i) {
            (bool ok, int256 tick) = h.feedTickWad(cs[i].answer, cs[i].decimals);
            assertEq(ok, cs[i].ok, _at("feedTickWad ok", i));
            assertEq(tick, cs[i].tick, _at("feedTickWad tick", i));
        }
    }

    function test_vectors_isStep() public view {
        IsStepCase[] memory cs = abi.decode(_rows(".isStep", "IsStepCase(int256 du,bool step)"), (IsStepCase[]));
        assertGt(cs.length, 100, "isStep vectors");
        for (uint256 i; i < cs.length; ++i) {
            assertEq(h.isStep(cs[i].du), cs[i].step, _at("isStep", i));
        }
    }

    function test_vectors_maturityTime() public view {
        MaturityTimeCase[] memory cs = abi.decode(
            _rows(".maturityTime", "MaturityTimeCase(uint8 feedClass,uint256 obs,uint256 lastObs,uint256 time)"),
            (MaturityTimeCase[])
        );
        assertGt(cs.length, 100, "maturityTime vectors");
        for (uint256 i; i < cs.length; ++i) {
            MaturityTimeCase memory c = cs[i];
            assertEq(h.maturityTime(c.feedClass, c.obs, c.lastObs), c.time, _at("maturityTime", i));
        }
    }
}
