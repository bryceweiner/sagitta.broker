// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {IPoolManagerMin, IUnlockCallback, PoolKey} from "../../src/interfaces/IV4.sol";
import {MockBurnToken} from "./BurnVaultMocks.sol";

/// @notice A one-pool v4 PoolManager stand-in for the burner's tests: native ETH (currency0) against `token`, with
///         piecewise-constant liquidity (L above `edge`, Lthin below it) so a swap that crosses out of a deep band is
///         modelled, a hook-style skim of `skimBps` taken from every swap's output (afterSwapReturnDelta), the
///         sqrtPriceLimitX96 honoured exactly as v4 does (the swap stops at the limit and the delta is partial), and
///         flash accounting: unlock, then the callback must settle what it owes and may take what it is owed.
/// @dev Exact-input swaps only. zeroForOne (ETH in) lowers sqrtP; oneForZero (token in) raises it. Amounts use the
///      constant-liquidity formulas: dx = L·Q96·(1/sNext - 1/s), dy = L·(s - sNext)/Q96.
contract PoolManagerMock is IPoolManagerMin {
    uint256 internal constant Q96 = 1 << 96;

    MockBurnToken public token;
    uint160 public sqrtP;
    uint128 public liquidity;
    uint128 public liquidityThin;
    uint160 public edge;
    uint256 public skimBps;
    uint256 public skimmed;
    bool internal unlocked;
    int256 internal owed0;
    int256 internal owed1;
    /// @notice When set, extsload answers this slot only (0 for any other), so a reader's slot math is checked.
    bytes32 public slot0Slot;

    error Locked();
    error NotSettled();

    constructor(MockBurnToken token_, uint160 sqrtP_, uint128 liquidity_) {
        token = token_;
        sqrtP = sqrtP_;
        liquidity = liquidity_;
        liquidityThin = liquidity_;
    }

    function setSkimBps(uint256 b) external {
        skimBps = b;
    }

    /// @notice Below sqrtP `edge_` the liquidity is `thin` (a deep band at the price, shallow past it).
    function setBand(uint160 edge_, uint128 thin) external {
        edge = edge_;
        liquidityThin = thin;
    }

    function setSqrtP(uint160 s) external {
        sqrtP = s;
    }

    function setSlot0Slot(bytes32 s) external {
        slot0Slot = s;
    }

    /// @notice Extsload of the pool's slot0, packed as v4 packs it: sqrtPriceX96 in the low 160 bits, then the tick
    ///         and the fees (nonzero here, so a reader that does not mask them reads a wrong price).
    function extsload(bytes32 slot) external view returns (bytes32) {
        if (slot0Slot != 0 && slot != slot0Slot) return 0;
        return bytes32(uint256(sqrtP) | (uint256(0xbb8_000bb8_7fffff) << 160));
    }

    function unlock(bytes calldata data) external returns (bytes memory r) {
        if (unlocked) revert Locked();
        unlocked = true;
        r = IUnlockCallback(msg.sender).unlockCallback(data);
        if (owed0 != 0 || owed1 != 0) revert NotSettled();
        unlocked = false;
    }

    function swap(PoolKey calldata, SwapParams calldata p, bytes calldata) external returns (int256 delta) {
        if (!unlocked) revert Locked();
        uint256 amountIn = uint256(-p.amountSpecified);
        if (p.zeroForOne) {
            (uint256 used, uint256 out) = _sellEth(amountIn, p.sqrtPriceLimitX96);
            uint256 skim = out * skimBps / 10_000;
            skimmed += skim;
            out -= skim;
            // forge-lint: disable-next-line(unsafe-typecast)
            owed0 += int256(used);
            // forge-lint: disable-next-line(unsafe-typecast)
            owed1 -= int256(out);
            // forge-lint: disable-next-line(unsafe-typecast)
            return (-int256(used) << 128) | int256(uint256(uint128(out)));
        }
        (uint256 usedT, uint256 outE) = _sellToken(amountIn, p.sqrtPriceLimitX96);
        uint256 skimE = outE * skimBps / 10_000;
        outE -= skimE;
        // forge-lint: disable-next-line(unsafe-typecast)
        owed1 += int256(usedT);
        // forge-lint: disable-next-line(unsafe-typecast)
        owed0 -= int256(outE);
        // forge-lint: disable-next-line(unsafe-typecast)
        return (int256(outE) << 128) | int256(uint256(uint128(-int128(int256(usedT)))));
    }

    function sync(address) external {}

    function settle() external payable returns (uint256) {
        owed0 -= int256(msg.value);
        return msg.value;
    }

    /// @notice Settles a token debt (the sandwich's sell leg): the caller has transferred `amount` here.
    function settleToken(uint256 amount) external {
        // forge-lint: disable-next-line(unsafe-typecast)
        owed1 -= int256(amount);
    }

    function take(address currency, address to, uint256 amount) external {
        if (currency == address(0)) {
            // forge-lint: disable-next-line(unsafe-typecast)
            owed0 += int256(amount);
            (bool ok,) = to.call{value: amount}("");
            require(ok, "eth");
        } else {
            // forge-lint: disable-next-line(unsafe-typecast)
            owed1 += int256(amount);
            token.mint(to, amount);
        }
    }

    /// @dev ETH in: sqrtP falls, through the deep band then the thin one, stopping at `limit`.
    function _sellEth(uint256 amountIn, uint160 limit) internal returns (uint256 used, uint256 out) {
        uint256 s = sqrtP;
        uint256 left = amountIn;
        for (uint256 leg; leg < 2 && left > 0 && s > limit; ++leg) {
            uint256 L = (edge != 0 && s <= edge) ? liquidityThin : liquidity;
            uint256 floor_ = limit;
            if (edge != 0 && s > edge && edge > limit) floor_ = edge;
            // the price after all of `left`, at this leg's liquidity
            uint256 sNext = FixedPointMathLib.fullMulDivUp(L * Q96, s, L * Q96 + left * s);
            if (sNext < floor_) sNext = floor_;
            uint256 dx = FixedPointMathLib.fullMulDivUp(L * Q96, s - sNext, s * sNext);
            if (dx > left) dx = left;
            out += FixedPointMathLib.fullMulDiv(L, s - sNext, Q96);
            used += dx;
            left -= dx;
            s = sNext;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        sqrtP = uint160(s);
    }

    /// @dev Token in: sqrtP rises (single liquidity; the sandwich's sell leg).
    function _sellToken(uint256 amountIn, uint160 limit) internal returns (uint256 used, uint256 out) {
        uint256 s = sqrtP;
        uint256 L = liquidity;
        uint256 sNext = s + FixedPointMathLib.fullMulDiv(amountIn, Q96, L);
        if (limit != 0 && sNext > limit) sNext = limit;
        used = FixedPointMathLib.fullMulDivUp(L, sNext - s, Q96);
        out = FixedPointMathLib.fullMulDiv(L * Q96, sNext - s, s * sNext);
        // forge-lint: disable-next-line(unsafe-typecast)
        sqrtP = uint160(sNext);
    }

    receive() external payable {}
}
