// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {RLP} from "@openzeppelin-contracts/utils/RLP.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {L2Chain} from "./L2Chain.sol";

/// @notice Test kit for the v4 proof path (C3).
///         - Synthetic single-leaf Merkle-Patricia tries (an account trie holding the PoolManager, a storage trie
///           holding one pool's slot0) and synthetic 16-field London headers, so unit tests can drive the real
///           V4StateRoots and V4PoolOracle through real proof verification with any slot0 word they like.
///         - `inject`: writes a reading straight into a real V4PoolOracle clone's storage, as post() would (the window
///           check included), for the Market tests that need many readings cheaply.
/// @dev The trie encoding follows the yellow paper: a lone leaf is [hexPrefix(path, leaf), value], the root is the
///      keccak of its RLP, and a storage leaf's value is the RLP string of RLP(uint). L2Chain's ArbSys mock serves the
///      child header's hash.
library V4Kit {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    using RLP for RLP.Encoder;

    uint256 internal constant POOLS_SLOT = 6;

    // ───────────────────────────── tries ─────────────────────────────

    /// @notice A one-leaf trie holding `value` (already RLP-encoded as the trie stores it) at keccak256(keyPreimage).
    function leafTrie(bytes32 hashedKey, bytes memory value)
        internal
        pure
        returns (bytes32 root, bytes[] memory proof)
    {
        // hex-prefix: a leaf with an even path of 64 nibbles is 0x20 followed by the 32 key bytes
        bytes memory path = abi.encodePacked(bytes1(0x20), hashedKey);
        bytes[] memory items = new bytes[](2);
        items[0] = RLP.encode(path);
        items[1] = RLP.encode(value);
        bytes memory node = RLP.encode(items);
        proof = new bytes[](1);
        proof[0] = node;
        root = keccak256(node);
    }

    /// @notice The storage trie of one slot holding `word` (canonical RLP integer, leading zeros stripped).
    function storageTrie(bytes32 slot, uint256 word) internal pure returns (bytes32 root, bytes[] memory proof) {
        return leafTrie(keccak256(abi.encode(slot)), RLP.encode(word));
    }

    /// @notice The storage trie of one slot holding raw (possibly malformed) value bytes.
    function storageTrieRaw(bytes32 slot, bytes memory rawValue)
        internal
        pure
        returns (bytes32 root, bytes[] memory proof)
    {
        return leafTrie(keccak256(abi.encode(slot)), rawValue);
    }

    /// @notice The state trie of one account with `storageRoot`.
    function accountTrie(address account, bytes32 storageRoot)
        internal
        pure
        returns (bytes32 stateRoot, bytes[] memory proof)
    {
        bytes[] memory f = new bytes[](4);
        f[0] = RLP.encode(uint256(1));
        f[1] = RLP.encode(uint256(0));
        f[2] = RLP.encode(abi.encodePacked(storageRoot));
        f[3] = RLP.encode(abi.encodePacked(keccak256("code")));
        return leafTrie(keccak256(abi.encodePacked(account)), RLP.encode(f));
    }

    /// @notice slot0's storage slot for `poolId` (offset 0 of the pool's state).
    function slot0Slot(bytes32 poolId) internal pure returns (bytes32) {
        return keccak256(abi.encode(poolId, POOLS_SLOT));
    }

    /// @notice A slot0 word: sqrtPriceX96 | tick << 160 | protocolFee << 184 | lpFee << 208.
    function slot0Word(uint160 sqrtP, int24 tick, uint24 protocolFee, uint24 lpFee) internal pure returns (uint256) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint256(sqrtP) | (uint256(uint24(tick)) << 160) | (uint256(protocolFee) << 184) | (uint256(lpFee) << 208);
    }

    // ───────────────────────────── headers ─────────────────────────────

    /// @notice A 16-field London header with these four fields and fixed others.
    function header(bytes32 parent, bytes32 stateRoot, uint256 number, uint256 time)
        internal
        pure
        returns (bytes memory)
    {
        return RLP.encode(_fields(parent, stateRoot, number, time, 16));
    }

    /// @notice The same with `n` (>= 16) items: later ones are empty strings.
    function headerN(bytes32 parent, bytes32 stateRoot, uint256 number, uint256 time, uint256 n)
        internal
        pure
        returns (bytes memory)
    {
        return RLP.encode(_fields(parent, stateRoot, number, time, n));
    }

    function _fields(bytes32 parent, bytes32 stateRoot, uint256 number, uint256 time, uint256 n)
        private
        pure
        returns (bytes[] memory f)
    {
        f = new bytes[](n);
        f[0] = RLP.encode(abi.encodePacked(parent));
        f[1] = RLP.encode(abi.encodePacked(keccak256("uncles")));
        f[2] = RLP.encode(abi.encodePacked(address(0xA4b000000000000000000073657175656e636572)));
        f[3] = RLP.encode(abi.encodePacked(stateRoot));
        f[4] = RLP.encode(abi.encodePacked(keccak256("tx")));
        f[5] = RLP.encode(abi.encodePacked(keccak256("receipts")));
        f[6] = RLP.encode(new bytes(256));
        f[7] = RLP.encode(uint256(1));
        f[8] = RLP.encode(number);
        f[9] = RLP.encode(uint256(1 << 50));
        f[10] = RLP.encode(uint256(21_000));
        f[11] = RLP.encode(time);
        f[12] = RLP.encode(abi.encodePacked(keccak256("send root")));
        f[13] = RLP.encode(abi.encodePacked(keccak256("mix")));
        f[14] = RLP.encode(abi.encodePacked(bytes8(0x000000000006714d)));
        f[15] = RLP.encode(uint256(20_000_000));
        for (uint256 i = 16; i < n; ++i) {
            f[i] = RLP.encode(new bytes(0));
        }
    }

    // ───────────────────────────── a whole proven second ─────────────────────────────

    struct Second {
        IV4StateRoots.RootProof root;
        bytes[] slot0Proof;
    }

    /// @notice A complete proof of second `tau` for `poolId` holding `word` in its slot0: blocks n (ts = tau) and n + 1
    ///         (ts = tau + 1), the PoolManager's account in a one-leaf state trie, and ArbSys serving n + 1's hash.
    ///         The caller has installed L2Chain at a current L2 block above n + 1.
    function second(address poolManager, bytes32 poolId, uint256 word, uint32 tau, uint256 n)
        internal
        returns (Second memory s)
    {
        (bytes32 storageRoot, bytes[] memory sp) = storageTrie(slot0Slot(poolId), word);
        (bytes32 stateRoot, bytes[] memory ap) = accountTrie(poolManager, storageRoot);
        bytes memory hB = header(keccak256(abi.encode("parent", n)), stateRoot, n, tau);
        bytes memory hN = header(keccak256(hB), keccak256("next state"), n + 1, uint256(tau) + 1);
        L2Chain.setBlockHash(n + 1, keccak256(hN));
        s.root = IV4StateRoots.RootProof({tau: tau, headerB: hB, headerNext: hN, accountProof: ap});
        s.slot0Proof = sp;
    }

    // ───────────────────────────── injection ─────────────────────────────

    /// @notice Stores a reading in a real V4PoolOracle clone as post() would: reverts past the window, keeps the first
    ///         reading of a second, and raises newestTau. Storage: s0 newestTau; s1 readings; s2 posterOf.
    function inject(address oracle, uint32 tau, int24 tick, uint160 sqrtP, address poster) internal {
        require(block.timestamp < uint256(tau) + 120, "V4Kit: past the proof window");
        require(tau < block.timestamp, "V4Kit: a second is proven only once it is over");
        require(sqrtP != 0, "V4Kit: sqrtP 0");
        bytes32 rSlot = keccak256(abi.encode(uint256(tau), uint256(1)));
        if (uint256(VM.load(oracle, rSlot)) != 0) return;
        // forge-lint: disable-next-line(unsafe-typecast)
        VM.store(oracle, rSlot, bytes32(uint256(sqrtP) | (uint256(uint24(tick)) << 160)));
        VM.store(oracle, keccak256(abi.encode(uint256(tau), uint256(2))), bytes32(uint256(uint160(poster))));
        uint256 newest = uint256(VM.load(oracle, bytes32(0)));
        // forge-lint: disable-next-line(unsafe-typecast)
        if (tau > uint32(newest)) VM.store(oracle, bytes32(0), bytes32(uint256(tau)));
    }

    /// @notice sqrtPriceX96 for a tick, from the tick's price 1.0001^tick, through floating-free integer steps: only
    ///         tests use it, for a plausible price next to a tick (V4BurnPrice and the Market never derive one).
    function sqrtAtTick(int24 tick) internal pure returns (uint160) {
        // 1.0001^(tick/2) · 2^96 via repeated squaring on 1e18-scaled fixed point
        uint256 base = 1_000_049_998_750_062_496; // sqrt(1.0001) · 1e18
        uint256 r = 1e18;
        // forge-lint: disable-next-line(unsafe-typecast)
        uint256 e = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
        uint256 b = base;
        while (e > 0) {
            if (e & 1 == 1) r = r * b / 1e18;
            b = b * b / 1e18;
            e >>= 1;
        }
        uint256 x = tick < 0 ? (uint256(1e36) / r) : r;
        return uint160((x << 96) / 1e18);
    }

    /// @notice The key's poolId.
    function idOf(PoolKey memory k) internal pure returns (bytes32) {
        return keccak256(abi.encode(k));
    }

    /// @notice The oracle's reading of `tau` (a test convenience).
    function statusOf(address oracle, uint32 tau) internal view returns (IV4PoolOracle.Status st) {
        (st,,,) = IV4PoolOracle(oracle).readingAt(tau);
    }
}
