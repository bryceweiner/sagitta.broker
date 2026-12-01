// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {LibClone} from "solady/utils/LibClone.sol";
import {IV4StateRoots, PoolKey} from "../interfaces/IV4.sol";
import {HeaderRLP} from "../core/lib/HeaderRLP.sol";
import {L2BlockHash} from "../core/lib/L2BlockHash.sol";
import {StateProof} from "../core/lib/StateProof.sol";
import {V4PoolOracle} from "./V4PoolOracle.sol";

/// @title V4StateRoots
/// @notice The Uniswap v4 PoolManager's storage root at the end of each proven second (core.md §4.6), and the
///         deployer of the per-pool oracles. Root τ is the PoolManager's storage root after block b, the last L2
///         block whose timestamp is at most τ: anyone posts block b's header, its child's header and the PoolManager's
///         account proof at b, and the child's hash is checked against ArbSys.arbBlockHash (last 256 blocks) or the
///         EIP-2935 history contract (393,168 blocks). Posts close at τ + PROOF_WINDOW. The first valid post for a
///         second stands.
/// @dev New code; replaces P4's ProofSampler. A singleton with no owner, no admin and no ETH. Rule zero: the root is
///      proven past state, so a push and its revert inside one transaction or one second never reach a root (a proof
///      of second s needs block b + 1, which exists only after second s's last block). block.number and blockhash()
///      (L1 values here) are never read. Storage: roots[τ]; oracleOf[poolId]; isPoolOracle[oracle].
contract V4StateRoots is IV4StateRoots {
    /// @notice The PoolManager's `_pools` mapping slot.
    uint256 public constant POOLS_SLOT = 6;
    /// @notice A second can be proven until τ + PROOF_WINDOW.
    uint256 public constant PROOF_WINDOW = 120;

    // slither-disable-start naming-convention
    address internal immutable POOL_MANAGER;
    address internal immutable ORACLE_IMPL;
    // slither-disable-end naming-convention

    mapping(uint32 tau => bytes32) internal _roots;
    mapping(bytes32 poolId => address) internal _oracleOf;
    mapping(address oracle => bool) internal _isPoolOracle;

    /// @param poolManager_ The v4 PoolManager (0x8366…0951 on chain 4663; immutable, not a proxy).
    constructor(address poolManager_) {
        if (poolManager_ == address(0)) revert BadKey();
        POOL_MANAGER = poolManager_;
        ORACLE_IMPL = address(new V4PoolOracle(address(this)));
    }

    /// @inheritdoc IV4StateRoots
    function postRoot(RootProof calldata p) external returns (bytes32 root) {
        return _postRoot(p, msg.sender);
    }

    /// @inheritdoc IV4StateRoots
    /// @dev C3a A2: postWithRoot's root used to name the oracle clone as its poster.
    function postRootFor(RootProof calldata p, address poster) external returns (bytes32 root) {
        if (!_isPoolOracle[msg.sender]) revert NotPoolOracle(msg.sender);
        return _postRoot(p, poster);
    }

    /// @dev The first valid post for second tau stands; RootPosted names `poster`.
    function _postRoot(RootProof calldata p, address poster) internal returns (bytes32 root) {
        if (block.timestamp >= uint256(p.tau) + PROOF_WINDOW) revert TooLate(p.tau);
        root = _roots[p.tau];
        if (root != 0) return root;
        HeaderRLP.Header memory hB = HeaderRLP.read(p.headerB);
        HeaderRLP.Header memory hN = HeaderRLP.read(p.headerNext);
        bytes32 hashB = keccak256(p.headerB);
        if (hN.number != hB.number + 1 || hN.parent != hashB) revert NotChild();
        // b is the last block of second τ: ts(b) <= τ < ts(b + 1), and b + 1 is not in the future
        if (hB.time > p.tau || p.tau >= hN.time || hN.time > block.timestamp) {
            revert NotLastOfSecond(p.tau, hB.time, hN.time);
        }
        if (L2BlockHash.hashOf(hN.number) != keccak256(p.headerNext)) revert HashMismatch(hN.number);
        bool ok;
        (ok, root) = StateProof.storageRoot(hB.stateRoot, POOL_MANAGER, p.accountProof);
        if (!ok || root == 0) revert BadAccount();
        _roots[p.tau] = root;
        emit RootPosted(p.tau, hB.number, hashB, root, poster);
    }

    /// @inheritdoc IV4StateRoots
    function rootAt(uint32 tau) external view returns (bytes32) {
        return _roots[tau];
    }

    /// @inheritdoc IV4StateRoots
    function poolOracle(PoolKey calldata key) external view returns (address) {
        return LibClone.predictDeterministicAddress(ORACLE_IMPL, _args(key), _poolId(key), address(this));
    }

    /// @inheritdoc IV4StateRoots
    function deployPoolOracle(PoolKey calldata key) external returns (address oracle) {
        if (key.currency0 >= key.currency1) revert BadKey();
        bytes32 id = _poolId(key);
        oracle = _oracleOf[id];
        if (oracle != address(0)) return oracle;
        oracle = LibClone.cloneDeterministic(ORACLE_IMPL, _args(key), id);
        _oracleOf[id] = oracle;
        _isPoolOracle[oracle] = true;
        emit PoolOracleDeployed(id, oracle, key);
    }

    /// @inheritdoc IV4StateRoots
    function oracleOf(bytes32 poolId) external view returns (address) {
        return _oracleOf[poolId];
    }

    /// @inheritdoc IV4StateRoots
    function isPoolOracle(address oracle) external view returns (bool) {
        return _isPoolOracle[oracle];
    }

    /// @inheritdoc IV4StateRoots
    function poolManager() external view returns (address) {
        return POOL_MANAGER;
    }

    /// @inheritdoc IV4StateRoots
    function oracleImpl() external view returns (address) {
        return ORACLE_IMPL;
    }

    /// @dev v4-core's PoolId.toId: keccak256 over the key's five words.
    function _poolId(PoolKey calldata key) internal pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    /// @dev The oracle's 98 bytes of clone args.
    function _args(PoolKey calldata key) internal pure returns (bytes memory) {
        return abi.encodePacked(_poolId(key), key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks);
    }
}
