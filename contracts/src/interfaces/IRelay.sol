// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IRegistry} from "./IRegistry.sol";

/// @title ISignerSet
/// @notice The price signers whose signatures a relayed round needs, and the two keys that act at once (the Solana
///         line's signer set; docs/decisions.md, "Signers"). The timelock adds signers and sets the threshold. The
///         guardian (the Ledger) or the sentinel (the keeper box's hot key, which the watchdog fires) removes a
///         signer at once and pauses mints, through the Registry whose guardian this contract is. It deploys and owns
///         every RelayedFeed. Nothing here holds or moves HYPE.
interface ISignerSet {
    event SignerAdded(address indexed signer);
    event SignerRemoved(address indexed signer, address indexed by);
    event ThresholdSet(uint256 threshold);
    event GuardianSet(address indexed guardian);
    event SentinelSet(address indexed sentinel);
    event RegistryBound(address indexed registry);
    event FeedDeployed(address indexed feed, bytes32 indexed source, uint8 decimals, string description);

    error OnlyTimelock(address caller);
    error OnlyGuardianOrSentinel(address caller);
    error OnlyRemover(address caller);
    error OnlyBootstrapper(address caller);
    error NoCode(address target);
    error AlreadyBound(address registry);
    error NotBound();
    error NotItsFeedOwner(address registry);
    error BadSigner(address signer);
    error SetFull();
    error BadThreshold(uint256 threshold);
    error BadSignatures();
    error TooFewSignatures(uint256 signatures, uint256 threshold);

    /// @notice At most this many active signers.
    function MAX_SIGNERS() external view returns (uint256);

    function timelock() external view returns (address);

    /// @notice The Registry this contract guards, bound once by the deployer (zero until then).
    function registry() external view returns (address);

    function guardian() external view returns (address);

    function sentinel() external view returns (address);

    /// @notice Distinct active signers a round needs: 1 ≤ threshold ≤ active signers when set. A removal may leave
    ///         fewer active signers than the threshold; posts then fail until the timelock adds one or lowers it.
    function threshold() external view returns (uint256);

    function activeCount() external view returns (uint256);

    function isSigner(address account) external view returns (bool);

    /// @notice Reverts unless `sigs` holds at least threshold() signatures of `digest` by distinct active signers:
    ///         65 bytes each (r, s, v), in strictly ascending signer order, every one valid.
    function verify(bytes32 digest, bytes calldata sigs) external view;

    /// @notice Timelock only. Idempotent: an active signer changes nothing and emits nothing.
    function addSigner(address signer) external;

    /// @notice The timelock, the guardian or the sentinel. Never bounded by the threshold, so it always works.
    ///         Idempotent: a key that is not active changes nothing and emits nothing.
    function removeSigner(address signer) external;

    /// @notice Timelock only: 1 ≤ m ≤ activeCount().
    function setThreshold(uint256 m) external;

    /// @notice Timelock only; zero unsets the key.
    function setGuardian(address guardian) external;

    /// @notice Timelock only; zero unsets the key.
    function setSentinel(address sentinel) external;

    /// @notice The guardian or the sentinel: IRegistry.pause at that scope (idempotent there). Only the timelock
    ///         unpauses, on the Registry itself.
    function pause(IRegistry.Scope scope, bytes32 target) external;

    /// @notice The deployer, once: the Registry whose feed owner is this contract.
    function bindRegistry(address registry) external;

    /// @notice Anyone: deploys the RelayedFeed for `source` with these decimals and description by CREATE2, or returns
    ///         it when it already exists. Its address commits to all three, so no one can squat a feed's address with
    ///         other values; a feed only prices markets once it is listed: by the timelock (setFeed), or, a memecoin's
    ///         pool feed, by anyone once the signers' listing round has landed on it (Registry.listPoolFeed).
    function deployFeed(bytes32 source, uint8 decimals, string calldata description) external returns (address feed);

    function predictFeed(bytes32 source, uint8 decimals, string calldata description)
        external
        view
        returns (address feed);
}

/// @title IRelayedFeed
/// @notice One relayed price source on Elysium (a Solana stock token's mint, or one of the Solana line's Chainlink
///         feed accounts): rounds the signer set signs, read through the surface of a Chainlink EACAggregatorProxy
///         and its one aggregator, so the Registry's setFeed checks, FeedReading and the indexer read it unchanged.
///         The fifth word of every round reply is the round's flags (FeedReading.CLOSURE and STEP), where Chainlink
///         answers answeredInRound.
interface IRelayedFeed {
    /// @notice A round, for the readings ledger. `roundId` is the round's number n (1, 2, …), as AnswerUpdated and
    ///         NewRound carry it; the proxy's id of the round, which post() returns, is (1 << 64) | n. `ref` is the
    ///         source's own reference: the Jupiter blockId of a stock reading, or the Chainlink round id of a copied
    ///         round.
    event Posted(
        uint256 indexed roundId, int256 answer, uint256 observedAt, uint256 ref, uint8 flags, address indexed poster
    );
    /// @dev Chainlink's AggregatorInterface events, as a DualAggregator emits them per round.
    event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt);
    event NewRound(uint256 indexed roundId, address indexed startedBy, uint256 startedAt);

    error BadDecimals(uint8 decimals);
    error BadAnswer(int256 answer);
    error NotNewer(uint256 observedAt, uint256 last);
    error FutureObservation(uint256 observedAt);
    error PostWindowClosed(uint256 observedAt);
    error NoPhase(uint256 roundId);

    /// @notice One new round: `answer` (positive, at most int128's max, at decimals()) observed at `observedAt`,
    ///         signed by the signer set for this poster (the caller) on this feed and chain. The observation must be
    ///         later than the last round's, not in the future, and at most POST_WINDOW old when the round lands.
    /// @return roundId The proxy's id of the round: (1 << 64) | its number.
    function post(int256 answer, uint32 observedAt, uint56 ref, uint8 flags, bytes calldata sigs)
        external
        returns (uint80 roundId);

    /// @notice The EIP-712 digest the signers sign for one round and its poster.
    function postDigest(int256 answer, uint32 observedAt, uint56 ref, uint8 flags, address poster)
        external
        view
        returns (bytes32);

    function POST_WINDOW() external view returns (uint256);

    /// @notice The SignerSet that deployed it: its signers sign its rounds, and the Registry checks it as owner().
    function owner() external view returns (address);

    function source() external view returns (bytes32);

    function decimals() external view returns (uint8);

    function description() external view returns (string memory);

    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 flags);

    function latestRoundData()
        external
        view
        returns (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 flags);
}
