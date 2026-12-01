// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice A Uniswap V3 pool's oracle surface with the observable semantics of UniswapV3Pool.sol and Oracle.sol,
///         restated clean-room for tests:
///         - write: returns early when the newest observation already has this block.timestamp (one write per second);
///           bumps the cardinality to cardinalityNext only when the index sits at cardinality - 1; integrates the
///           tick in force since the last write;
///         - a swap writes only when it changes the tick, and records the pre-swap tick; an in-range mint or burn with
///           liquidityDelta != 0 (touch) always writes;
///         - grow stores blockTimestamp = 1 in each new slot and leaves it uninitialized.
/// @dev slot0 reports a poisoned tick, sqrtPriceX96 and unlocked flag, which a reader must never use (rule zero).
///      observe() and liquidity() revert, so a reader that calls them fails loudly; tests also count calls with
///      vm.expectCall. The `set*` hooks craft states real pools cannot reach, for the readers' guards.
contract V3PoolMock {
    struct Observation {
        uint32 blockTimestamp;
        int56 tickCumulative;
        uint160 secondsPerLiquidityCumulativeX128;
        bool initialized;
    }

    /// @dev Outside Uniswap's tick range: a reading built from it would be unmistakable.
    int24 public constant POISON_TICK = type(int24).min;
    uint160 public constant POISON_SQRT_PRICE = 1;

    error ObserveForbidden();
    error LiquidityForbidden();

    Observation[65535] public observations;
    uint16 public index;
    uint16 public cardinality;
    uint16 public cardinalityNext;
    /// @dev The live tick. Only the test reads it; slot0 never reports it.
    int24 public liveTick;
    uint128 public liveLiquidity = 1e18;
    /// @dev Every write's timestamp and ring index, in order (the tests' ghost history).
    uint32[] public writeTimes;
    uint16[] public writeIndices;

    constructor(int24 tick) {
        observations[0] = Observation({
            blockTimestamp: uint32(block.timestamp),
            tickCumulative: 0,
            secondsPerLiquidityCumulativeX128: 0,
            initialized: true
        });
        cardinality = 1;
        cardinalityNext = 1;
        liveTick = tick;
        writeTimes.push(uint32(block.timestamp));
        writeIndices.push(0);
    }

    // ───────────────────────────── the reader's surface ─────────────────────────────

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
        )
    {
        return (POISON_SQRT_PRICE, POISON_TICK, index, cardinality, cardinalityNext, 0, false);
    }

    function observe(uint32[] calldata) external pure returns (int56[] memory, uint160[] memory) {
        revert ObserveForbidden();
    }

    function liquidity() external pure returns (uint128) {
        revert LiquidityForbidden();
    }

    function increaseObservationCardinalityNext(uint16 next) external {
        uint16 current = cardinalityNext;
        require(current > 0, "I");
        if (next <= current) return;
        for (uint16 i = current; i < next; i++) {
            observations[i].blockTimestamp = 1;
        }
        cardinalityNext = next;
    }

    // ───────────────────────────── pool actions ─────────────────────────────

    /// @notice A swap ending at `tick`: writes (with the pre-swap tick) only if the tick changes.
    function swap(int24 tick) external {
        if (tick != liveTick) _write();
        liveTick = tick;
    }

    /// @notice An in-range mint or burn with liquidityDelta != 0 (e.g. a 1-unit decreaseLiquidity): always writes,
    ///         and leaves the tick alone.
    function touch() external {
        _write();
    }

    function writeCount() external view returns (uint256) {
        return writeTimes.length;
    }

    // ───────────────────────────── crafted states ─────────────────────────────

    function setObservation(uint16 i, uint32 ts, int56 tickCumulative, bool initialized) external {
        observations[i] = Observation({
            blockTimestamp: ts,
            tickCumulative: tickCumulative,
            secondsPerLiquidityCumulativeX128: 0,
            initialized: initialized
        });
    }

    function setSlot0(uint16 index_, uint16 cardinality_, uint16 cardinalityNext_) external {
        index = index_;
        cardinality = cardinality_;
        cardinalityNext = cardinalityNext_;
    }

    function _write() internal {
        Observation memory last = observations[index];
        uint32 nowTs = uint32(block.timestamp);
        if (last.blockTimestamp == nowTs) return;
        uint16 c = cardinalityNext > cardinality && index == cardinality - 1 ? cardinalityNext : cardinality;
        uint16 j = uint16((uint256(index) + 1) % c);
        unchecked {
            uint32 delta = nowTs - last.blockTimestamp;
            observations[j] = Observation({
                blockTimestamp: nowTs,
                tickCumulative: last.tickCumulative + int56(liveTick) * int56(uint56(delta)),
                secondsPerLiquidityCumulativeX128: last.secondsPerLiquidityCumulativeX128
                    + uint160((uint256(delta) << 128) / liveLiquidity),
                initialized: true
            });
        }
        index = j;
        cardinality = c;
        writeTimes.push(nowTs);
        writeIndices.push(j);
    }
}
