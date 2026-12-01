// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../interfaces/IV4.sol";
import {StateProof} from "../core/lib/StateProof.sol";

/// @title V4PoolOracle
/// @notice One Uniswap v4 pool's proven readings (core.md §4.6). A reading is the pool's slot0 (sqrtPriceX96 and tick)
///         at the end of second τ, proven against V4StateRoots' PoolManager storage root for τ, posted by anyone
///         within PROOF_WINDOW = 120 s of τ, written once and never changed. It records its poster (or the poster's
///         named beneficiary), whom a V4 Market pays the proof fees of the tickets the reading matures.
///         `readingAt(τ)` is Ready once stored; Lost once τ's window closed while a later second of the pool was
///         stored (it can never be proven); Pending otherwise.
/// @dev New code. A CWIA clone that V4StateRoots deploys, one per poolId, with args poolId · currency0 · currency1 ·
///      fee · tickSpacing · hooks (98 bytes). No owner, no admin, no external call but V4StateRoots' rootAt and
///      postRootFor. Rule zero: no live PoolManager state is read (no extsload); slot0 comes only from a storage proof
///      of a past block, which needs that block's child to exist, so nothing done in a second can reach that second's
///      reading. The views make no external call and never revert, so the Market's capped reads succeed exactly.
///      Storage: s0 newestTau; s1 readings[τ] = sqrtPriceX96 | tick << 160 (nonzero once set, since an initialized
///      pool has sqrtPriceX96 >= MIN_SQRT_PRICE); s2 posterOf[τ].
contract V4PoolOracle is IV4PoolOracle {
    /// @notice The PoolManager's `_pools` mapping slot: a pool's state (slot0 first) is at keccak256(poolId, 6).
    uint256 public constant POOLS_SLOT = 6;
    /// @notice Posts for second τ close at τ + PROOF_WINDOW (V4StateRoots' value).
    uint256 public constant PROOF_WINDOW = 120;
    /// @dev Solady's CWIA clone: the args start after the 45-byte runtime.
    uint256 private constant _ARGS_OFFSET = 0x2d;

    // slither-disable-start naming-convention
    IV4StateRoots internal immutable ROOTS;
    address internal immutable SELF;
    // slither-disable-end naming-convention

    uint32 internal _newestTau;
    mapping(uint32 tau => uint256) internal _readings;
    mapping(uint32 tau => address) internal _posterOf;

    /// @param roots_ The V4StateRoots that deploys this implementation's clones.
    constructor(address roots_) {
        ROOTS = IV4StateRoots(roots_);
        SELF = address(this);
    }

    /// @inheritdoc IV4PoolOracle
    function post(uint32 tau, bytes[] calldata slot0Proof, address beneficiary) public {
        if (address(this) == SELF) revert NotClone();
        if (block.timestamp >= uint256(tau) + PROOF_WINDOW) revert TooLate(tau);
        if (_readings[tau] != 0) return;
        bytes32 root = ROOTS.rootAt(tau);
        if (root == 0) revert NoRoot(tau);
        bytes32 slot = keccak256(abi.encode(poolId(), POOLS_SLOT));
        (bool ok, uint256 w) = StateProof.storageWord(root, slot, slot0Proof);
        if (!ok) revert BadSlot();
        // casting to 'uint160' takes slot0's low 160 bits on purpose: sqrtPriceX96
        // forge-lint: disable-next-line(unsafe-typecast)
        uint160 sqrtP = uint160(w);
        if (sqrtP == 0) revert NotInitialized();
        _readings[tau] = w & ((1 << 184) - 1);
        address poster = beneficiary == address(0) ? msg.sender : beneficiary;
        _posterOf[tau] = poster;
        if (tau > _newestTau) _newestTau = tau;
        emit ReadingPosted(tau, _tick(w), sqrtP, poster);
    }

    /// @inheritdoc IV4PoolOracle
    function postWithRoot(IV4StateRoots.RootProof calldata rp, bytes[] calldata slot0Proof, address beneficiary)
        external
    {
        if (address(this) == SELF) revert NotClone();
        // C3a A2: the root's RootPosted names the reading's poster, not this clone
        ROOTS.postRootFor(rp, beneficiary == address(0) ? msg.sender : beneficiary);
        post(rp.tau, slot0Proof, beneficiary);
    }

    /// @inheritdoc IV4PoolOracle
    function readingAt(uint32 tau)
        external
        view
        returns (Status status, int24 tick, uint160 sqrtPriceX96, address poster)
    {
        uint256 w = _readings[tau];
        // casting to 'uint160' takes the stored word's low 160 bits on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        if (w != 0) return (Status.Ready, _tick(w), uint160(w), _posterOf[tau]);
        if (block.timestamp >= uint256(tau) + PROOF_WINDOW && _newestTau > tau) return (Status.Lost, 0, 0, address(0));
        return (Status.Pending, 0, 0, address(0));
    }

    /// @inheritdoc IV4PoolOracle
    function newest() external view returns (bool set, uint32 tau, int24 tick, uint160 sqrtPriceX96) {
        tau = _newestTau;
        if (tau == 0) return (false, 0, 0, 0);
        uint256 w = _readings[tau];
        // casting to 'uint160' takes the stored word's low 160 bits on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        return (true, tau, _tick(w), uint160(w));
    }

    /// @inheritdoc IV4PoolOracle
    function key() external view returns (PoolKey memory k) {
        k.currency0 = _addrArg(32);
        k.currency1 = _addrArg(52);
        // casting to 'uint24' and 'int24' reads the packed 3-byte fields on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        k.fee = uint24(_argWord(72) >> 232);
        // forge-lint: disable-next-line(unsafe-typecast)
        k.tickSpacing = int24(uint24(_argWord(75) >> 232));
        k.hooks = _addrArg(78);
    }

    /// @inheritdoc IV4PoolOracle
    function poolId() public view returns (bytes32 id) {
        return bytes32(_argWord(0));
    }

    /// @inheritdoc IV4PoolOracle
    function roots() external view returns (address) {
        return address(ROOTS);
    }

    /// @dev slot0's tick, bits 160-183, sign-extended.
    function _tick(uint256 w) internal pure returns (int24) {
        // casting to 'uint24' then 'int24' reinterprets the 24 bits as two's complement on purpose
        // forge-lint: disable-next-line(unsafe-typecast)
        return int24(uint24(w >> 160));
    }

    function _argWord(uint256 offset) internal view returns (uint256 w) {
        assembly ("memory-safe") {
            extcodecopy(address(), 0x00, add(_ARGS_OFFSET, offset), 0x20)
            w := mload(0x00)
        }
    }

    function _addrArg(uint256 offset) internal view returns (address) {
        return address(uint160(_argWord(offset) >> 96));
    }
}
