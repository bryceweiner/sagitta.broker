// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibCall} from "solady/utils/LibCall.sol";
import {IV4BurnPrice, IV4Burner} from "../interfaces/IBurnVault.sol";
import {IPoolManagerMin, IUnlockCallback, IV4PoolOracle, PoolKey} from "../interfaces/IV4.sol";

/// @title V4Burner
/// @notice The BurnVault's burn module for the house token's native-HYPE v4 pool (C3; core.md §7.2, V4-11). It swaps
///         exactly the vault's spend of HYPE for the token through the PoolManager and takes the whole output to DEAD.
///         The swap's sqrtPriceLimitX96 is MOVE_BPS = 15 bps below the higher of two prices: the proven fresh price
///         (V4BurnPrice.freshSqrtP, the lower of the grid readings of this window and the one before) and the pool's
///         live sqrtP, read in the burn (C3a C1). So a burn moves sqrtP at most 0.15% (about 0.30% in price) from
///         where the pool stands, along every tick it crosses, and never below 15 bps under the proven price. If the
///         limit binds first the swap does not complete and the burn reverts: a plain v4 pool fills part and the burn
///         reverts Partial, while Montra's hook refuses the partial fill itself (its afterSwap reverts
///         PartialFillRejected, which the PoolManager wraps in WrappedError). Either way a price pushed up before the
///         burn costs liveness only, never HYPE.
/// @dev No owner. Only the vault may call burn, and only the PoolManager unlockCallback. A buy of s HYPE against HYPE
///      reserve x0 along its path lowers sqrtP by about s / x0, so the 15 bp cap bounds s / R directly, across every
///      range crossed; a sandwich gains about X·2s/R and pays 2f·X, so it loses at s/R <= f. On Elysium the pool is
///      the house token's Montra pool: its hook keeps its whole buy fee on the native leg of every buy (an exact-input
///      buy still debits exactly the input), and minOut allows for it: the price source's quote less SKIM_BPS (the
///      hook's currentBuyFeeRate in bps, read at deployment once the pool's early-buy surcharge is over) and
///      ALLOW_BPS (impact and drift). A pool with no hook skims nothing. The burner never holds HYPE: the swap consumes
///      all of it or reverts.
contract V4Burner is IV4Burner, IUnlockCallback {
    uint256 public constant ALLOW_BPS = 300;
    uint256 public constant MOVE_BPS = 15;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @notice v4-core TickMath.MIN_SQRT_PRICE.
    uint160 internal constant MIN_SQRT_PRICE = 4_295_128_739;
    uint256 internal constant BPS = 10_000;
    /// @notice v4-core's `_pools` mapping slot: a pool's state, slot0 first, is at keccak256(poolId, 6).
    uint256 internal constant POOLS_SLOT = 6;
    /// @notice Montra's hook: currentBuyFeeRate(bytes32), in pips (1e6 = 100%), and poolConfig(bytes32), a static
    ///         struct of 23 words (736 bytes): word 3 `exists`, word 4 `quoteIsCurrency0`, word 8 `earlyBuyFeeUntil`
    ///         (the anti-snipe surcharge's end; docs/elysium-feasibility.md, scripts/elysium/probe.ts).
    bytes4 internal constant BUY_FEE_RATE = bytes4(keccak256("currentBuyFeeRate(bytes32)"));
    bytes4 internal constant POOL_CONFIG = bytes4(keccak256("poolConfig(bytes32)"));
    uint16 internal constant POOL_CONFIG_BYTES = 736;
    uint256 internal constant PIPS = 1e6;
    /// @notice Gas for each hook read at deployment (poolConfig reads about eight cold slots).
    uint256 internal constant HOOK_READ_GAS = 100_000;

    // slither-disable-start naming-convention
    address internal immutable VAULT;
    IPoolManagerMin internal immutable POOL_MANAGER;
    IV4BurnPrice internal immutable PRICE;
    address internal immutable TOKEN;
    uint24 internal immutable FEE;
    int24 internal immutable TICK_SPACING;
    address internal immutable HOOKS;
    uint256 internal immutable SKIM_BPS;
    /// @dev The PoolManager storage word of this pool's slot0 (sqrtPriceX96 in its low 160 bits).
    bytes32 internal immutable SLOT0;

    // slither-disable-end naming-convention

    /// @param vault_ The BurnVault.
    /// @param poolManager_ The v4 PoolManager.
    /// @param price_ The V4BurnPrice for the same pool; its oracle's key names the pool.
    constructor(address vault_, address poolManager_, address price_) {
        PoolKey memory k = IV4PoolOracle(IV4BurnPrice(price_).oracle()).key();
        if (k.currency0 != address(0) || k.currency1 == address(0)) revert NotEthPool();
        VAULT = vault_;
        POOL_MANAGER = IPoolManagerMin(poolManager_);
        PRICE = IV4BurnPrice(price_);
        (TOKEN, FEE, TICK_SPACING, HOOKS) = (k.currency1, k.fee, k.tickSpacing, k.hooks);
        bytes32 id = keccak256(abi.encode(k));
        SLOT0 = keccak256(abi.encode(id, POOLS_SLOT));
        uint256 skim = k.hooks == address(0) ? 0 : _buyFeeBps(k.hooks, id);
        // a skim this large would leave no floor: Montra's tiers stop at 10%
        if (skim + ALLOW_BPS >= BPS) revert NotEthPool();
        SKIM_BPS = skim;
    }

    /// @dev The hook's buy fee on pool `id` in bps, rounded up: Montra's currentBuyFeeRate(id) is in pips and the hook
    ///      keeps all of it on the native leg (docs/elysium-feasibility.md). Read only once the pool's early-buy
    ///      surcharge is over (EarlyBuyWindow before), from a pool the hook knows with native HYPE as its quote; any
    ///      reply of another shape, or a rate of 100% or more, fails closed (BuyFeeUnreadable).
    function _buyFeeBps(address hook, bytes32 id) private view returns (uint256) {
        (bool ok, bool exceeded, bytes memory r) =
            LibCall.tryStaticCall(hook, HOOK_READ_GAS, POOL_CONFIG_BYTES, abi.encodeWithSelector(POOL_CONFIG, id));
        if (!ok || exceeded || r.length != POOL_CONFIG_BYTES || _word(r, 3) != 1 || _word(r, 4) != 1) {
            revert BuyFeeUnreadable(hook);
        }
        uint256 until = _word(r, 8);
        if (until >> 40 != 0) revert BuyFeeUnreadable(hook);
        if (until > block.timestamp) revert EarlyBuyWindow(until);
        (ok, exceeded, r) = LibCall.tryStaticCall(hook, HOOK_READ_GAS, 32, abi.encodeWithSelector(BUY_FEE_RATE, id));
        if (!ok || exceeded || r.length != 32) revert BuyFeeUnreadable(hook);
        uint256 pips = _word(r, 0);
        if (pips >= PIPS) revert BuyFeeUnreadable(hook);
        return (pips + PIPS / BPS - 1) / (PIPS / BPS);
    }

    /// @dev Word `i` of a reply.
    function _word(bytes memory r, uint256 i) private pure returns (uint256 w) {
        assembly ("memory-safe") {
            w := mload(add(add(r, 0x20), shl(5, i)))
        }
    }

    /// @notice The token bought and burned.
    function token() external view returns (address) {
        return TOKEN;
    }

    /// @notice The pool's key.
    function key() public view returns (PoolKey memory) {
        return PoolKey(address(0), TOKEN, FEE, TICK_SPACING, HOOKS);
    }

    /// @notice The hook's buy fee in bps (Montra's currentBuyFeeRate / 100, rounded up), as read at deployment; 0 for a
    ///         pool with no hook.
    function skimBps() external view returns (uint256) {
        return SKIM_BPS;
    }

    /// @notice The price source's quote less the hook's skim and ALLOW_BPS.
    function minOut(uint256 ethIn) external view returns (uint256) {
        return PRICE.tokensFor(ethIn) * (BPS - SKIM_BPS - ALLOW_BPS) / BPS;
    }

    /// @notice The swap's sqrtP limit: MOVE_BPS below the higher of the proven fresh price and the live sqrtP.
    function priceLimit() external view returns (uint160 limit) {
        (limit,) = _limit();
    }

    /// @notice Vault only: swaps msg.value of HYPE for the token into DEAD within the price limit.
    function burn(uint256 minOut_) external payable returns (uint256 burned) {
        if (msg.sender != VAULT) revert OnlyVault(msg.sender);
        (uint160 limit, uint256 live) = _limit();
        // the live price at or below the limit: pushed up (sqrtP down) more than MOVE_BPS past the proven price
        // before the burn, which skips the window (v4 itself would revert PriceLimitAlreadyExceeded)
        if (limit >= live) revert Partial(0, msg.value);
        burned = abi.decode(POOL_MANAGER.unlock(abi.encode(msg.value, limit)), (uint256));
        if (burned < minOut_) revert Short(burned, minOut_);
        emit Burned(msg.value, burned);
    }

    /// @dev The swap's limit, and the live sqrtP it was formed from. Native HYPE is currency0, so buying the token is
    ///      zeroForOne and sqrtP falls: of the two candidate limits, proven·(1 - MOVE_BPS) from V4BurnPrice.freshSqrtP
    ///      and live·(1 - MOVE_BPS) from this pool's slot0 now, the tighter in the swap's direction is the higher one.
    ///      Rule zero ("no market price may come from live slot0 ... a live balance may only lower a depth reading")
    ///      read as "a live value may only make a bound more conservative": the live sqrtP can only raise this limit
    ///      (allow a smaller move), never lower it, and it is never a price for the floor (minOut is the proven quote)
    ///      or for any market. With it the burn's own move is at most MOVE_BPS of sqrtP from where the pool stands
    ///      (I48); with the proven term a price pushed up beforehand still skips the window, a held buy push at a grid
    ///      second cannot loosen the limit, and a veto needs held sell pushes across both grid(k) and grid(k - 1).
    function _limit() internal view returns (uint160 limit, uint256 live) {
        uint256 proven = PRICE.freshSqrtP();
        // slot0's low 160 bits: sqrtPriceX96 (tick, protocol fee and LP fee above them)
        live = uint256(POOL_MANAGER.extsload(SLOT0)) & type(uint160).max;
        uint256 l = (live > proven ? live : proven) * (BPS - MOVE_BPS) / BPS;
        // casting to 'uint160' is safe because l is a uint160 times a fraction below 1
        // forge-lint: disable-next-line(unsafe-typecast)
        limit = l > MIN_SQRT_PRICE ? uint160(l) : MIN_SQRT_PRICE + 1;
    }

    /// @notice PoolManager only, inside burn's unlock: the exact-input swap, its settlement and the take to DEAD.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert OnlyPoolManager(msg.sender);
        (uint256 ethIn, uint160 limit) = abi.decode(data, (uint256, uint160));
        int256 d = POOL_MANAGER.swap(
            key(),
            // casting is safe because the swap amounts fit 128 bits (BalanceDelta) and ethIn is the vault's spend
            // forge-lint: disable-next-line(unsafe-typecast)
            IPoolManagerMin.SwapParams({zeroForOne: true, amountSpecified: -int256(ethIn), sqrtPriceLimitX96: limit}),
            ""
        );
        // BalanceDelta: amount0 in the upper 128 bits, amount1 in the lower, from this contract's view
        int256 amount0 = d >> 128;
        // casting to 'int128' takes the lower 128 bits on purpose: amount1
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 amount1 = int128(d);
        // casting is safe because the swap amounts fit 128 bits (BalanceDelta) and ethIn is the vault's spend
        // forge-lint: disable-next-line(unsafe-typecast)
        if (amount0 != -int256(ethIn)) revert Partial(uint256(-amount0), ethIn);
        // sync first, so a stale synced currency cannot misdirect the settle
        POOL_MANAGER.sync(address(0));
        POOL_MANAGER.settle{value: ethIn}();
        // casting to 'uint256' is safe because an exact-input buy returns a nonnegative amount1
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 out = amount1 > 0 ? uint256(amount1) : 0;
        if (out > 0) POOL_MANAGER.take(TOKEN, DEAD, out);
        return abi.encode(out);
    }
}
