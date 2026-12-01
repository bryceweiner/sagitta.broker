// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @notice A Uniswap v4 pool key, laid out as v4-core's PoolKey: currency0 sorts below currency1 by address and
///         the native coin (HYPE on Elysium) is currency 0; poolId = keccak256(abi.encode(key)).
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// @title IV4StateRoots
/// @notice The PoolManager's storage root at the end of a second, proven from two L2 block headers and one account
///         proof (core.md §4.6). Root `roots[τ]` is the PoolManager's storage root after the last L2 block whose
///         timestamp is at most τ: block b and its child b + 1 with ts(b) <= τ < ts(b + 1), b + 1's hash checked
///         against ArbSys.arbBlockHash or the EIP-2935 history contract. Posts for τ close at τ + PROOF_WINDOW.
///         Also deploys and recognises the per-pool oracles (one CWIA clone per poolId). No owner and no admin.
interface IV4StateRoots {
    /// @notice A root proof: τ, the RLP header of block b, the RLP header of b + 1, and eth_getProof's accountProof
    ///         for the PoolManager at block b.
    struct RootProof {
        uint32 tau;
        bytes headerB;
        bytes headerNext;
        bytes[] accountProof;
    }

    event RootPosted(
        uint32 indexed tau, uint256 indexed blockNumber, bytes32 blockHash, bytes32 storageRoot, address indexed poster
    );
    event PoolOracleDeployed(bytes32 indexed poolId, address indexed oracle, PoolKey key);

    /// @notice now >= tau + PROOF_WINDOW: the second can no longer be proven.
    error TooLate(uint32 tau);
    /// @notice A header that is not a strict RLP list of at least 16 items with 32-byte items 0 and 3 and canonical
    ///         integers of at most 8 bytes at items 8 and 11.
    error BadHeader();
    /// @notice headerNext is not block b + 1 with parent keccak256(headerB).
    error NotChild();
    /// @notice Block b is not the last block of second tau: ts(b) <= tau < ts(b + 1) fails, or b + 1 is in the future.
    error NotLastOfSecond(uint32 tau, uint256 blockTime, uint256 nextTime);
    /// @notice keccak256(headerNext) is not the chain's hash of that block.
    error HashMismatch(uint256 blockNumber);
    /// @notice The block's hash is out of ArbSys's 256-block and EIP-2935's 393,168-block reach (or not yet sealed).
    error HashUnavailable(uint256 blockNumber);
    /// @notice The proven account is not a strict RLP list of 4 items with a 32-byte storage root.
    error BadAccount();
    /// @notice currency0 is not below currency1.
    error BadKey();
    /// @notice postRootFor's caller is not one of this contract's pool oracles.
    error NotPoolOracle(address caller);

    /// @notice Permissionless: stores the root of second p.tau (idempotent once stored); RootPosted names msg.sender.
    function postRoot(RootProof calldata p) external returns (bytes32 storageRoot);

    /// @notice postRoot for one of this contract's pool oracles (its postWithRoot), naming `poster` in RootPosted:
    ///         the reading's poster, not the oracle. Any other caller reverts NotPoolOracle.
    function postRootFor(RootProof calldata p, address poster) external returns (bytes32 storageRoot);

    function rootAt(uint32 tau) external view returns (bytes32 storageRoot);

    /// @notice The oracle's address for `key`, deployed or not (CREATE2 from this contract, salt poolId).
    function poolOracle(PoolKey calldata key) external view returns (address oracle);

    /// @notice Permissionless and idempotent: the pool's oracle clone.
    function deployPoolOracle(PoolKey calldata key) external returns (address oracle);

    function oracleOf(bytes32 poolId) external view returns (address oracle);

    function isPoolOracle(address oracle) external view returns (bool);

    function poolManager() external view returns (address);

    function oracleImpl() external view returns (address);
}

/// @title IV4PoolOracle
/// @notice One pool's proven readings: slot0 (sqrtPriceX96 and tick) at the end of second τ, from a storage proof
///         against V4StateRoots' root for τ. Each reading records its poster, whom a Market pays the proof fees of
///         the tickets the reading matures. Readings are written once and never change. No owner and no admin.
interface IV4PoolOracle {
    enum Status {
        // not stored, and either its window is still open or no later reading exists
        Pending,
        // stored
        Ready,
        // not stored by tau + PROOF_WINDOW while a later reading of the pool was: it can never be proven
        Lost
    }

    event ReadingPosted(uint32 indexed tau, int24 tick, uint160 sqrtPriceX96, address indexed poster);

    /// @notice now >= tau + PROOF_WINDOW.
    error TooLate(uint32 tau);
    /// @notice V4StateRoots holds no root for tau yet.
    error NoRoot(uint32 tau);
    /// @notice The proven slot0 has sqrtPriceX96 0: the pool is not initialized.
    error NotInitialized();
    /// @notice The proven storage value is not a canonical RLP integer of at most 32 bytes.
    error BadSlot();
    /// @notice A call to the implementation itself.
    error NotClone();

    /// @notice Permissionless. Stores slot0 at the end of second tau from a storage proof against roots[tau];
    ///         idempotent once stored. The poster is `beneficiary`, or msg.sender when it is 0.
    function post(uint32 tau, bytes[] calldata slot0Proof, address beneficiary) external;

    /// @notice postRoot, then post; the root's RootPosted names the same poster as the reading (V4StateRoots.postRootFor).
    function postWithRoot(IV4StateRoots.RootProof calldata rp, bytes[] calldata slot0Proof, address beneficiary)
        external;

    /// @notice The reading of second tau. Never reverts and calls nothing (128-byte reply).
    function readingAt(uint32 tau)
        external
        view
        returns (Status status, int24 tick, uint160 sqrtPriceX96, address poster);

    /// @notice The newest stored reading (set = false before the first). Never reverts and calls nothing (128 bytes).
    function newest() external view returns (bool set, uint32 tau, int24 tick, uint160 sqrtPriceX96);

    function key() external view returns (PoolKey memory poolKey);

    function poolId() external view returns (bytes32 id);

    function roots() external view returns (address);
}

/// @notice The v4 PoolManager surface V4Burner uses (v4-core IPoolManager). BalanceDelta packs amount0 in the upper
///         128 bits and amount1 in the lower 128 bits, each signed, from the caller's view (negative: owed to the
///         pool).
interface IPoolManagerMin {
    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);

    function swap(PoolKey calldata key, SwapParams calldata params, bytes calldata hookData)
        external
        returns (int256 swapDelta);

    function sync(address currency) external;

    function settle() external payable returns (uint256 paid);

    function take(address currency, address to, uint256 amount) external;

    /// @notice v4-core Extsload: one raw storage word of the PoolManager. V4Burner reads only its own pool's slot0
    ///         with it, and only to tighten its swap's price limit (rule zero: never a price for a floor or a market).
    function extsload(bytes32 slot) external view returns (bytes32 value);
}

/// @notice v4-core's unlock callback.
interface IUnlockCallback {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}
