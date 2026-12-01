// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice The only Uniswap V3 pool functions Sagitta calls. slot0 is read for observationIndex and
///         observationCardinality(Next) only: its tick, sqrtPrice and unlocked flag are never read (rule zero), and
///         observe() and liquidity() are not declared.
interface IUniswapV3PoolOracle {
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint8 feeProtocol,
            bool unlocked
        );

    function observations(uint256 index)
        external
        view
        returns (
            uint32 blockTimestamp,
            int56 tickCumulative,
            uint160 secondsPerLiquidityCumulativeX128,
            bool initialized
        );

    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

/// @notice The Uniswap V3 factory on Robinhood Chain.
interface IUniswapV3FactoryMin {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
}

/// @notice A Chainlink EACAggregatorProxy (v6). Sagitta reads Chainlink's proxyAddress only, by round id
///         ((phase << 64) | round); a phase aggregator answers decimals() with the same selector.
interface IChainlinkProxy {
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);

    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);

    function phaseId() external view returns (uint16);

    function phaseAggregators(uint16 phase) external view returns (address);

    function decimals() external view returns (uint8);
}

/// @notice A Robinhood stock token: uid() is the key the StockFactory maps back to the token.
interface IStock {
    function uid() external view returns (bytes32);
}

/// @notice Robinhood StockFactory 0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046.
interface IStockFactory {
    function tokenAddress(bytes32 uid) external view returns (address);
}

/// @notice A Pons V1 coin names its 1% WETH launch pool.
interface ILaunchedCoin {
    function liquidityPool() external view returns (address);
}

/// @notice EACAggregatorProxy's administrative views. Only Registry.setFeed reads them, to bind an allowlisted proxy to
///         Chainlink (V2F-09): owner() must be the Registry's immutable feed owner, aggregator() set, and
///         proposedAggregator() and accessController() zero.
interface IChainlinkProxyAdmin {
    function owner() external view returns (address);

    function aggregator() external view returns (address);

    function proposedAggregator() external view returns (address);

    function accessController() external view returns (address);
}

/// @notice An OCR2 aggregator's round-request gate (DualAggregator 1.0.0 on chain 4663). Registry.setFeed requires
///         the gate to be closed to the public (V2F-14): no controller, or one whose check is enabled.
interface IRequestableAggregator {
    function getRequesterAccessController() external view returns (address);
}

/// @notice Chainlink's SimpleWriteAccessController: with checkEnabled() false, everyone has access.
interface IChainlinkAccessController {
    function checkEnabled() external view returns (bool);
}

/// @notice The underlying-asset views of common wrappers: ERC-4626 asset(), Compound-style underlying(), and Aave's
///         UNDERLYING_ASSET_ADDRESS(). The factory probes them to refuse a wrapper of WETH, a blocked coin, a stock
///         token or a listed coin (V2F-04).
interface IWrappedToken {
    function asset() external view returns (address);

    function underlying() external view returns (address);

    // forge-lint: disable-next-line(mixed-case-function)
    function UNDERLYING_ASSET_ADDRESS() external view returns (address);
}
