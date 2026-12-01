// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {EIP712} from "solady/utils/EIP712.sol";
import {IRelayedFeed, ISignerSet} from "../interfaces/IRelay.sol";

/// @title RelayedFeed
/// @notice One relayed price source (IRelayedFeed): a Solana stock token's price from Jupiter, or one of the Solana
///         line's Chainlink feeds, posted round by round under the signer set's signatures. Elysium has no oracle of
///         its own, so every market prices from one of these (docs/decisions.md, "Prices").
///
///         It answers what Sagitta reads from a Chainlink EACAggregatorProxy and its aggregator, as one contract: one
///         phase (1) whose aggregator is itself, round ids (1 << 64) | n from n = 1, startedAt the observation time
///         and updatedAt the landing time, a round past the latest answering zeros, owner() the SignerSet, and no
///         proposed aggregator, access controller or requester gate. So the Registry's setFeed checks pass with the
///         SignerSet as feed owner, FeedReading reads it as it read chain 4663's feeds, and the indexer's Chainlink
///         plugin reads its AnswerUpdated events. The fifth reply word is the round's flags, which FeedReading reads.
///
///         Stock answers are floor(price · 1e18) at 18 decimals, so FeedMath.tickWad equals the Solana line's tick bit
///         for bit; a copied Chainlink round keeps its answer and decimals.
/// @dev The signers sign an EIP-712 Post (answer, observedAt, ref, flags, poster) on this feed's domain (its address
///      and the chain), so a signature lands once, on one feed, on one chain, from the poster it names. A round must
///      be observed after the last one, not in the future, and land within POST_WINDOW of its observation: the Solana
///      line's 300-slot post window, so a signer cannot hold readings back and pick one later. Rounds apply in order,
///      so no later round can stand in for an earlier one. No admin, no upgrade, and it holds no HYPE.
contract RelayedFeed is IRelayedFeed, EIP712 {
    /// @inheritdoc IRelayedFeed
    uint256 public constant POST_WINDOW = 60;
    /// @dev The one phase, and EACAggregatorProxy's phase offset in round ids.
    uint256 internal constant PHASE = 1;
    uint256 internal constant PHASE_OFFSET = 64;
    /// @dev FeedMath's limit: more decimals give no valid tick.
    uint8 internal constant MAX_DECIMALS = 18;
    bytes32 public constant POST_TYPEHASH =
        keccak256("Post(int256 answer,uint32 observedAt,uint56 ref,uint8 flags,address poster)");

    /// @dev One slot per round.
    struct Round {
        int128 answer;
        uint32 observedAt;
        uint32 postedAt;
        uint56 ref;
        uint8 flags;
    }

    /// @inheritdoc IRelayedFeed
    address public immutable owner;
    /// @inheritdoc IRelayedFeed
    bytes32 public immutable source;
    /// @inheritdoc IRelayedFeed
    uint8 public immutable decimals;
    /// @inheritdoc IRelayedFeed
    string public description;

    /// @dev The newest round's number (0 before the first round).
    uint32 internal _latest;
    mapping(uint256 => Round) internal _rounds;

    /// @dev The deployer is the owner: a SignerSet's deployFeed.
    constructor(bytes32 source_, uint8 decimals_, string memory description_) {
        if (decimals_ > MAX_DECIMALS) revert BadDecimals(decimals_);
        owner = msg.sender;
        source = source_;
        decimals = decimals_;
        description = description_;
    }

    // ───────────────────────────── posting ─────────────────────────────

    /// @inheritdoc IRelayedFeed
    function post(int256 answer, uint32 observedAt, uint56 ref, uint8 flags, bytes calldata sigs)
        external
        returns (uint80 roundId)
    {
        if (answer <= 0 || answer > type(int128).max) revert BadAnswer(answer);
        uint32 n = _latest;
        uint32 last = _rounds[n].observedAt;
        if (observedAt <= last) revert NotNewer(observedAt, last);
        if (observedAt > block.timestamp) revert FutureObservation(observedAt);
        if (block.timestamp > uint256(observedAt) + POST_WINDOW) revert PostWindowClosed(observedAt);
        ISignerSet(owner).verify(postDigest(answer, observedAt, ref, flags, msg.sender), sigs);
        ++n;
        _latest = n;
        // casting to 'int128' is safe because the answer was checked to fit; to 'uint32' because block.timestamp is
        // below 2^32 until the year 2106
        // forge-lint: disable-next-line(unsafe-typecast)
        _rounds[n] = Round(int128(answer), observedAt, uint32(block.timestamp), ref, flags);
        emit NewRound(n, msg.sender, observedAt);
        emit AnswerUpdated(answer, n, block.timestamp);
        emit Posted(n, answer, observedAt, ref, flags, msg.sender);
        // casting to 'uint80' is safe because PHASE << 64 | n < 2^66
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint80((PHASE << PHASE_OFFSET) | n);
    }

    /// @inheritdoc IRelayedFeed
    function postDigest(int256 answer, uint32 observedAt, uint56 ref, uint8 flags, address poster)
        public
        view
        returns (bytes32)
    {
        return _hashTypedData(keccak256(abi.encode(POST_TYPEHASH, answer, observedAt, ref, flags, poster)));
    }

    // ───────────────────────────── Chainlink reads ─────────────────────────────

    /// @inheritdoc IRelayedFeed
    /// @dev A phase other than 1 reverts, as EACAggregatorProxy's call into a phase with no aggregator does; round 0
    ///      or one past the latest answers zeros, as DualAggregator does.
    function getRoundData(uint80 roundId) public view returns (uint80, int256, uint256, uint256, uint80) {
        if (roundId >> PHASE_OFFSET != PHASE) revert NoPhase(roundId);
        // casting to 'uint64' takes the round number, as EACAggregatorProxy.parseIds does
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 n = uint64(roundId);
        if (n == 0 || n > _latest) return (0, 0, 0, 0, 0);
        Round memory r = _rounds[n];
        return (roundId, r.answer, r.observedAt, r.postedAt, r.flags);
    }

    /// @inheritdoc IRelayedFeed
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        // casting to 'uint80' is safe because PHASE << 64 | n < 2^66
        // forge-lint: disable-next-line(unsafe-typecast)
        return getRoundData(uint80((PHASE << PHASE_OFFSET) | _latest));
    }

    /// @notice EACAggregatorProxy's latestRound(): the newest round's id (phase 1, round 0 before any).
    function latestRound() external view returns (uint256) {
        return (PHASE << PHASE_OFFSET) | _latest;
    }

    function phaseId() external pure returns (uint16) {
        // casting to 'uint16' is safe because PHASE is 1
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(PHASE);
    }

    /// @notice The aggregator of `phase`: this feed for phase 1, none for any other.
    function phaseAggregators(uint16 phase) external view returns (address) {
        return phase == PHASE ? address(this) : address(0);
    }

    function aggregator() external view returns (address) {
        return address(this);
    }

    function proposedAggregator() external pure returns (address) {
        return address(0);
    }

    function accessController() external pure returns (address) {
        return address(0);
    }

    /// @notice No one can request a round: only signed posts write one.
    function getRequesterAccessController() external pure returns (address) {
        return address(0);
    }

    function version() external pure returns (uint256) {
        return 1;
    }

    function typeAndVersion() external pure returns (string memory) {
        return "RelayedFeed 1.0.0";
    }

    // ───────────────────────────── EIP-712 ─────────────────────────────

    function _domainNameAndVersion() internal pure override returns (string memory, string memory) {
        return ("Sagitta RelayedFeed", "1");
    }
}
