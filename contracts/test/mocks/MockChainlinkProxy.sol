// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice A phase aggregator as Robinhood Chain runs them (DualAggregator 1.0.0, OCR2): rounds by uint32 id, with
///         startedAt the DON's observation time and updatedAt the landing block's time. A round past the latest
///         answers all zeros and does not revert (observed on chain 4663: id 0, updatedAt 0). The fifth reply word is
///         the round's flags, as a RelayedFeed answers it (0 unless a test sets them, any word with setFifth).
contract MockAggregator {
    enum Mode {
        // DualAggregator: an unwritten round answers zeros
        Dual,
        // an old aggregator that reverts past its latest round
        RevertPastLatest,
        // every read reverts (an access controller)
        RevertAll,
        // decimals() answers a word that is not a uint8
        BadDecimals
    }

    struct Round {
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
        // the fifth reply word: the relayed round's flags
        uint80 fifth;
    }

    mapping(uint256 => Round) internal _rounds;
    uint256 public latestRound;
    uint8 internal _decimals;
    Mode public mode;

    constructor(uint8 decimals_) {
        _decimals = decimals_;
    }

    function setMode(Mode m) external {
        mode = m;
    }

    function setDecimals(uint8 d) external {
        _decimals = d;
    }

    /// @notice Writes round `id` (ids are contiguous on chain; tests may leave gaps on purpose), with no flags.
    function setRound(uint256 id, int256 answer, uint256 startedAt, uint256 updatedAt) external {
        _rounds[id] = Round({answer: answer, startedAt: startedAt, updatedAt: updatedAt, fifth: 0});
        if (id > latestRound) latestRound = id;
    }

    /// @notice Sets round `id`'s flags (FeedReading.CLOSURE, FeedReading.STEP).
    function setFlags(uint256 id, uint8 flags) external {
        _rounds[id].fifth = flags;
    }

    /// @notice Sets round `id`'s fifth reply word to any value, a relayed feed's flags or not.
    function setFifth(uint256 id, uint80 word) external {
        _rounds[id].fifth = word;
    }

    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        if (mode == Mode.RevertAll) revert("No access");
        if (roundId > type(uint32).max) return (0, 0, 0, 0, 0);
        Round memory r = _rounds[roundId];
        if (r.updatedAt == 0) {
            if (mode == Mode.RevertPastLatest) revert("No data present");
            return (0, 0, 0, 0, 0);
        }
        return (roundId, r.answer, r.startedAt, r.updatedAt, r.fifth);
    }

    /// @dev Answers the newest written round directly, so a test can make it report an id past uint32.
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        if (mode == Mode.RevertAll) revert("No access");
        Round memory r = _rounds[latestRound];
        // casting to 'uint80' is safe because tests write ids below 2^64
        // forge-lint: disable-next-line(unsafe-typecast)
        uint80 id = r.updatedAt == 0 ? 0 : uint80(latestRound);
        return (id, r.answer, r.startedAt, r.updatedAt, r.fifth);
    }

    function decimals() external view returns (uint8) {
        if (mode == Mode.RevertAll) revert("No access");
        if (mode == Mode.BadDecimals) {
            assembly {
                mstore(0, 256)
                return(0, 32)
            }
        }
        return _decimals;
    }
}

/// @notice EACAggregatorProxy v6 as FeedReading uses it: round ids are (phase << 64) | aggregator round, a phase
///         with no aggregator reverts, and latestRoundData and decimals() follow the current phase. The fifth word
///         passes through untagged: a relayed round's flags. `fault` makes the proxy misbehave on getRoundData and
///         latestRoundData; `phaseFault` on phaseId().
contract MockChainlinkProxy {
    enum Fault {
        None,
        // every read reverts (an access controller)
        Revert,
        // a 128-byte reply
        Short,
        // a 192-byte reply
        Long,
        // the requested id plus one
        WrongId,
        // updatedAt one second in the future
        Future,
        // burns all the gas it is given
        BurnGas
    }

    enum PhaseFault {
        None,
        Revert,
        // a word above uint16
        Huge
    }

    uint16 internal _phaseId;
    mapping(uint16 => address) internal _aggregators;
    Fault public fault;
    PhaseFault public phaseFault;

    function addPhase(address aggregator) external returns (uint16 phase) {
        phase = ++_phaseId;
        _aggregators[phase] = aggregator;
    }

    /// @notice Points the proxy at a phase number directly (a phase with no aggregator, or a skipped number).
    function setPhaseId(uint16 phase) external {
        _phaseId = phase;
    }

    function setAggregator(uint16 phase, address aggregator) external {
        _aggregators[phase] = aggregator;
    }

    function setFault(Fault f) external {
        fault = f;
    }

    function setPhaseFault(PhaseFault f) external {
        phaseFault = f;
    }

    function phaseId() external view returns (uint16) {
        if (phaseFault == PhaseFault.Revert) revert("phase");
        if (phaseFault == PhaseFault.Huge) {
            assembly {
                mstore(0, 0x10000)
                return(0, 32)
            }
        }
        return _phaseId;
    }

    function phaseAggregators(uint16 phase) external view returns (address) {
        return _aggregators[phase];
    }

    function decimals() external view returns (uint8) {
        return MockAggregator(_aggregators[_phaseId]).decimals();
    }

    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80) {
        // casting to 'uint16' and 'uint64' splits the id as EACAggregatorProxy.parseIds does
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 phase = uint16(roundId >> 64);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 aggregatorRound = uint64(roundId);
        address aggregator = _aggregators[phase];
        require(aggregator != address(0), "no aggregator");
        // forge-lint: disable-next-line(unsafe-typecast)
        (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 flags) =
            MockAggregator(aggregator).getRoundData(uint80(aggregatorRound));
        return _reply(phase, id, answer, startedAt, updatedAt, flags);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 flags) =
            MockAggregator(_aggregators[_phaseId]).latestRoundData();
        return _reply(_phaseId, id, answer, startedAt, updatedAt, flags);
    }

    function _reply(uint16 phase, uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 flags)
        internal
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        Fault f = fault;
        if (f == Fault.Revert) revert("No access");
        if (f == Fault.BurnGas) {
            while (true) {}
        }
        // casting to 'uint80' adds the phase as EACAggregatorProxy.addPhase does
        // forge-lint: disable-next-line(unsafe-typecast)
        uint80 full = uint80((uint256(phase) << 64) | uint64(id));
        if (f == Fault.WrongId) full += 1;
        if (f == Fault.Future) updatedAt = block.timestamp + 1;
        if (f == Fault.Short || f == Fault.Long) {
            uint256 len = f == Fault.Short ? 128 : 192;
            assembly {
                let p := mload(0x40)
                mstore(p, full)
                mstore(add(p, 0x20), answer)
                mstore(add(p, 0x40), startedAt)
                mstore(add(p, 0x60), updatedAt)
                mstore(add(p, 0x80), flags)
                mstore(add(p, 0xa0), 0)
                return(p, len)
            }
        }
        return (full, answer, startedAt, updatedAt, flags);
    }
}
