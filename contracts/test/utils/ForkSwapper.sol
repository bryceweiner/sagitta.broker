// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @dev The Uniswap V3 pool calls the fork tests make (swaps change local fork state only).
interface IV3SwapPool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata)
        external
        returns (int256 amount0, int256 amount1);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
}

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Swaps against the forked pool, paying its callback from dealt balances (local fork state only).
contract ForkSwapper {
    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    function swap(address pool, bool zeroForOne, int256 exactIn) external returns (int256 amount0, int256 amount1) {
        return IV3SwapPool(pool)
            .swap(address(this), zeroForOne, exactIn, zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "");
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (amount0Delta > 0) _pay(IV3SwapPool(msg.sender).token0(), amount0Delta);
        if (amount1Delta > 0) _pay(IV3SwapPool(msg.sender).token1(), amount1Delta);
    }

    function _pay(address token, int256 amount) internal {
        // casting to 'uint256' is safe because the caller checks amount > 0
        // forge-lint: disable-next-line(unsafe-typecast)
        require(IERC20Min(token).transfer(msg.sender, uint256(amount)), "pay");
    }
}
