// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ECDSA} from "solady/utils/ECDSA.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {ISignerSet} from "../interfaces/IRelay.sol";
import {RelayedFeed} from "./RelayedFeed.sol";

/// @title SignerSet
/// @notice The price signers and their threshold, the guardian's and sentinel's instant powers, and the RelayedFeed
///         deployer (ISignerSet; the Solana line's signer set and guardian rules, docs/decisions.md "Signers"):
///         - **Add** activates a key; an active key changes nothing. At most MAX_SIGNERS are active. Timelock only.
///         - **Remove** deactivates a key; one that is not active changes nothing. The timelock, the guardian or the
///           sentinel. Removal is never bounded by the threshold: an instant removal must always work, and with fewer
///           active signers than the threshold, posting stops until the timelock adds a signer or lowers it. Markets
///           then freeze by silence, and every exit keeps working.
///         - **Threshold** m is set within 1 ≤ m ≤ active signers. Timelock only.
///         - **Pause**: the guardian or the sentinel closes new mints at a scope, as the Registry's guardian.
///         It is the feed owner the Registry checks (setFeed) and the owner and deployer of every RelayedFeed. The
///         Registry is bound once by the deployer, which then has no power left here. It holds no HYPE and has no
///         upgrade.
contract SignerSet is ISignerSet {
    /// @inheritdoc ISignerSet
    uint256 public constant MAX_SIGNERS = 16;
    /// @dev One signature: r, s, v.
    uint256 internal constant SIG_LEN = 65;

    /// @inheritdoc ISignerSet
    address public immutable timelock;
    /// @dev The deployer: bindRegistry, once.
    address internal immutable _bootstrapper;

    /// @inheritdoc ISignerSet
    address public registry;
    /// @inheritdoc ISignerSet
    address public guardian;
    /// @inheritdoc ISignerSet
    address public sentinel;
    /// @inheritdoc ISignerSet
    uint256 public threshold;
    /// @inheritdoc ISignerSet
    uint256 public activeCount;
    /// @inheritdoc ISignerSet
    mapping(address => bool) public isSigner;

    /// @param timelock_ SagittaTimelock: adds signers and sets the threshold and the keys.
    /// @param bootstrapper The deployer, which binds the Registry once.
    /// @param guardian_ The Ledger's key (zero: unset).
    /// @param sentinel_ The keeper box's hot key (zero: unset).
    /// @param signers The first signers, each added as addSigner would.
    /// @param threshold_ The first threshold, set as setThreshold would.
    constructor(
        address timelock_,
        address bootstrapper,
        address guardian_,
        address sentinel_,
        address[] memory signers,
        uint256 threshold_
    ) {
        if (timelock_.code.length == 0) revert NoCode(timelock_);
        timelock = timelock_;
        _bootstrapper = bootstrapper;
        guardian = guardian_;
        sentinel = sentinel_;
        emit GuardianSet(guardian_);
        emit SentinelSet(sentinel_);
        for (uint256 i; i < signers.length; ++i) {
            _add(signers[i]);
        }
        _setThreshold(threshold_);
    }

    // ───────────────────────────── verification ─────────────────────────────

    /// @inheritdoc ISignerSet
    /// @dev Strictly ascending signers make every counted signature a distinct key, so a malleated copy of one adds
    ///      nothing. A signature that recovers no address reverts (ECDSA.InvalidSignature).
    function verify(bytes32 digest, bytes calldata sigs) external view {
        uint256 n = sigs.length / SIG_LEN;
        if (n == 0 || sigs.length != n * SIG_LEN) revert BadSignatures();
        address last;
        for (uint256 i; i < n; ++i) {
            address s = ECDSA.recoverCalldata(digest, sigs[i * SIG_LEN:(i + 1) * SIG_LEN]);
            if (s <= last || !isSigner[s]) revert BadSignatures();
            last = s;
        }
        if (n < threshold) revert TooFewSignatures(n, threshold);
    }

    // ───────────────────────────── signers ─────────────────────────────

    /// @inheritdoc ISignerSet
    function addSigner(address signer) external {
        if (msg.sender != timelock) revert OnlyTimelock(msg.sender);
        _add(signer);
    }

    /// @inheritdoc ISignerSet
    function removeSigner(address signer) external {
        if (msg.sender != timelock && msg.sender != guardian && msg.sender != sentinel) {
            revert OnlyRemover(msg.sender);
        }
        if (!isSigner[signer]) return;
        isSigner[signer] = false;
        --activeCount;
        emit SignerRemoved(signer, msg.sender);
    }

    /// @inheritdoc ISignerSet
    function setThreshold(uint256 m) external {
        if (msg.sender != timelock) revert OnlyTimelock(msg.sender);
        _setThreshold(m);
    }

    // ───────────────────────────── keys and the Registry ─────────────────────────────

    /// @inheritdoc ISignerSet
    function setGuardian(address guardian_) external {
        if (msg.sender != timelock) revert OnlyTimelock(msg.sender);
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @inheritdoc ISignerSet
    function setSentinel(address sentinel_) external {
        if (msg.sender != timelock) revert OnlyTimelock(msg.sender);
        sentinel = sentinel_;
        emit SentinelSet(sentinel_);
    }

    /// @inheritdoc ISignerSet
    function pause(IRegistry.Scope scope, bytes32 target) external {
        if (msg.sender != guardian && msg.sender != sentinel) revert OnlyGuardianOrSentinel(msg.sender);
        address r = registry;
        if (r == address(0)) revert NotBound();
        IRegistry(r).pause(scope, target);
    }

    /// @inheritdoc ISignerSet
    function bindRegistry(address registry_) external {
        if (msg.sender != _bootstrapper) revert OnlyBootstrapper(msg.sender);
        if (registry != address(0)) revert AlreadyBound(registry);
        if (registry_.code.length == 0) revert NoCode(registry_);
        if (IRegistry(registry_).feedOwner() != address(this)) revert NotItsFeedOwner(registry_);
        registry = registry_;
        emit RegistryBound(registry_);
    }

    // ───────────────────────────── feeds ─────────────────────────────

    /// @inheritdoc ISignerSet
    function deployFeed(bytes32 source, uint8 decimals, string calldata description) external returns (address feed) {
        feed = predictFeed(source, decimals, description);
        if (feed.code.length != 0) return feed;
        feed = address(new RelayedFeed{salt: source}(source, decimals, description));
        emit FeedDeployed(feed, source, decimals, description);
    }

    /// @inheritdoc ISignerSet
    function predictFeed(bytes32 source, uint8 decimals, string calldata description) public view returns (address) {
        bytes32 initHash =
            keccak256(bytes.concat(type(RelayedFeed).creationCode, abi.encode(source, decimals, description)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), source, initHash)))));
    }

    // ───────────────────────────── internals ─────────────────────────────

    function _add(address signer) internal {
        if (signer == address(0)) revert BadSigner(signer);
        if (isSigner[signer]) return;
        if (activeCount == MAX_SIGNERS) revert SetFull();
        isSigner[signer] = true;
        ++activeCount;
        emit SignerAdded(signer);
    }

    function _setThreshold(uint256 m) internal {
        if (m == 0 || m > activeCount) revert BadThreshold(m);
        threshold = m;
        emit ThresholdSet(m);
    }
}
