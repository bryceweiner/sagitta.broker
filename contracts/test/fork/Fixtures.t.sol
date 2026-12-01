// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {BlockHeaderReader, RLPListReader} from "../utils/RLPListReader.sol";

/// @notice Checks the recorded mainnet proof fixtures in test/fixtures/proofs/*.json, offline.
/// @dev scripts/record-proofs.ts writes each fixture: a block header's RLP plus eth_getProof output for the v4
/// PoolManager (slot0 and liquidity of each sample pool, and one absent slot) and for the PONS/WETH V3 pool. The recorder
/// already verified every proof against the header. These tests re-derive what they can from first principles: the hash,
/// the header fields by RLP index, the proof roots, the storage keys and the packed words. The P4 sampler's tests can
/// then replay the fixtures with confidence.
contract FixturesTest is Test {
    string internal constant DIR = "test/fixtures/proofs";
    uint256 internal constant CHAIN_ID = 4663;
    /// @dev PoolManager `_pools` mapping slot and Pool.State offsets (StateLibrary).
    uint256 internal constant POOLS_SLOT = 6;
    uint256 internal constant LIQUIDITY_OFFSET = 3;
    bytes32 internal constant ABSENT_POOL_ID = keccak256("sagitta.fixtures.absent-pool");

    struct Fixture {
        string path;
        string json;
    }

    // Loading

    function _fixtures() internal view returns (Fixture[] memory fixtures) {
        Vm.DirEntry[] memory entries = vm.readDir(DIR);
        uint256 count;
        for (uint256 i; i < entries.length; ++i) {
            if (_isFixture(entries[i])) ++count;
        }
        fixtures = new Fixture[](count);
        uint256 j;
        for (uint256 i; i < entries.length; ++i) {
            if (!_isFixture(entries[i])) continue;
            // Read-only, and fs_permissions limit it to test/fixtures.
            // forge-lint: disable-next-line(unsafe-cheatcode)
            fixtures[j++] = Fixture({path: entries[i].path, json: vm.readFile(entries[i].path)});
        }
    }

    function _isFixture(Vm.DirEntry memory entry) internal pure returns (bool) {
        return !entry.isDir && bytes(entry.errorMessage).length == 0 && _endsWith(entry.path, ".json");
    }

    function _endsWith(string memory s, string memory suffix) internal pure returns (bool) {
        bytes memory a = bytes(s);
        bytes memory b = bytes(suffix);
        if (b.length > a.length) return false;
        for (uint256 i; i < b.length; ++i) {
            if (a[a.length - b.length + i] != b[i]) return false;
        }
        return true;
    }

    function _key(string memory prefix, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(prefix, "[", vm.toString(i), "]", field);
    }

    function _count(string memory json, string memory array) internal view returns (uint256 n) {
        while (vm.keyExistsJson(json, string.concat(array, "[", vm.toString(n), "]"))) ++n;
    }

    // Header

    function test_atLeastTwoFixtures() public view {
        assertGe(_fixtures().length, 2, "record fixtures with scripts/record-proofs.ts");
    }

    function test_headerHashesToBlockHash() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            bytes memory headerRlp = vm.parseJsonBytes(json, ".block.headerRlp");
            assertEq(keccak256(headerRlp), vm.parseJsonBytes32(json, ".block.hash"), fixtures[f].path);
            uint256 number = vm.parseJsonUint(json, ".block.number");
            assertTrue(_endsWith(fixtures[f].path, string.concat("/", vm.toString(number), ".json")), fixtures[f].path);
            assertEq(vm.parseJsonUint(json, ".chainId"), CHAIN_ID);
        }
    }

    function test_headerFieldsMatchJson() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            BlockHeaderReader.Header memory header =
                BlockHeaderReader.decode(vm.parseJsonBytes(json, ".block.headerRlp"));
            assertGe(header.fieldCount, 16);
            assertEq(header.fieldCount, vm.parseJsonUint(json, ".block.headerFieldCount"));
            assertEq(header.parentHash, vm.parseJsonBytes32(json, ".block.parentHash"));
            assertEq(header.stateRoot, vm.parseJsonBytes32(json, ".block.stateRoot"));
            assertEq(header.number, vm.parseJsonUint(json, ".block.number"));
            assertEq(header.timestamp, vm.parseJsonUint(json, ".block.timestamp"));
            // The raw RPC fields agree with the decoded ones.
            assertEq(header.stateRoot, vm.parseJsonBytes32(json, ".block.header.stateRoot"));
            assertEq(header.number, vm.parseJsonUint(json, ".block.header.number"));
            assertEq(header.timestamp, vm.parseJsonUint(json, ".block.header.timestamp"));
        }
    }

    /// A later fork may append header fields. The reader takes fields by index and accepts them.
    function test_headerWithExtraFieldsStillDecodes() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            bytes memory headerRlp = vm.parseJsonBytes(json, ".block.headerRlp");
            // withdrawalsRoot-like 32-byte root, then a zero integer
            bytes memory extended = _appendItems(headerRlp, abi.encodePacked(hex"a0", keccak256("extra root"), hex"80"));
            assertTrue(keccak256(extended) != keccak256(headerRlp));
            BlockHeaderReader.Header memory original = BlockHeaderReader.decode(headerRlp);
            BlockHeaderReader.Header memory header = BlockHeaderReader.decode(extended);
            assertEq(header.fieldCount, original.fieldCount + 2);
            assertEq(header.stateRoot, original.stateRoot);
            assertEq(header.number, original.number);
            assertEq(header.timestamp, original.timestamp);
        }
    }

    // Proofs

    /// Each proof's first node is the trie root: the header's stateRoot for accounts, the account's storageHash for slots.
    function test_proofsHangOffTheHeader() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            bytes32 stateRoot = vm.parseJsonBytes32(json, ".block.stateRoot");
            _checkAccount(json, ".poolManager", stateRoot);
            assertEq(vm.parseJsonAddress(json, ".poolManager.address"), 0x8366a39CC670B4001A1121B8F6A443A643e40951);
            uint256 v3Count = _count(json, ".v3Pools");
            assertGe(v3Count, 1);
            for (uint256 i; i < v3Count; ++i) {
                _checkAccount(json, _key(".v3Pools", i, ""), stateRoot);
            }
        }
    }

    function _checkAccount(string memory json, string memory account, bytes32 stateRoot) internal view {
        bytes[] memory accountProof = vm.parseJsonBytesArray(json, string.concat(account, ".accountProof"));
        assertGt(accountProof.length, 0);
        assertEq(keccak256(accountProof[0]), stateRoot, string.concat(account, " account proof root"));
        bytes32 storageHash = vm.parseJsonBytes32(json, string.concat(account, ".storageHash"));
        string memory proofs = string.concat(account, ".storageProofs");
        uint256 n = _count(json, proofs);
        assertGt(n, 0);
        for (uint256 i; i < n; ++i) {
            bytes[] memory proof = vm.parseJsonBytesArray(json, _key(proofs, i, ".proof"));
            assertGt(proof.length, 0);
            assertEq(keccak256(proof[0]), storageHash, string.concat(account, " storage proof root"));
        }
    }

    /// The storage keys follow from the pool keys alone, and each pool's words carry a proof.
    function test_poolKeysDeriveTheProvenSlots() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            uint256 pools = _count(json, ".pools");
            assertGe(pools, 2);
            for (uint256 p; p < pools; ++p) {
                string memory pool = _key(".pools", p, "");
                uint256 fee = vm.parseJsonUint(json, string.concat(pool, ".key.fee"));
                int256 tickSpacing = vm.parseJsonInt(json, string.concat(pool, ".key.tickSpacing"));
                assertLe(fee, type(uint24).max);
                assertTrue(tickSpacing >= type(int24).min && tickSpacing <= type(int24).max);
                // In range, abi.encode pads a uint24/int24 to the same word as a uint256/int256: this is
                // keccak256(abi.encode(PoolKey)).
                bytes32 poolId = keccak256(
                    abi.encode(
                        vm.parseJsonAddress(json, string.concat(pool, ".key.currency0")),
                        vm.parseJsonAddress(json, string.concat(pool, ".key.currency1")),
                        fee,
                        tickSpacing,
                        vm.parseJsonAddress(json, string.concat(pool, ".key.hooks"))
                    )
                );
                assertEq(poolId, vm.parseJsonBytes32(json, string.concat(pool, ".poolId")));
                bytes32 slot0Key = keccak256(abi.encode(poolId, POOLS_SLOT));
                bytes32 liquidityKey = bytes32(uint256(slot0Key) + LIQUIDITY_OFFSET);
                assertEq(slot0Key, vm.parseJsonBytes32(json, string.concat(pool, ".slot0Key")));
                assertEq(liquidityKey, vm.parseJsonBytes32(json, string.concat(pool, ".liquidityKey")));
                _assertProven(json, slot0Key, vm.parseJsonBytes32(json, string.concat(pool, ".slot0.raw")), true);
                _assertProven(
                    json, liquidityKey, vm.parseJsonBytes32(json, string.concat(pool, ".liquidity.raw")), true
                );
            }
        }
    }

    /// v4 Slot0 packs sqrtPriceX96 (bits 0-159), tick (160-183), protocolFee (184-207) and lpFee (208-231).
    function test_slot0WordsDecodeToJson() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            uint256 pools = _count(json, ".pools");
            for (uint256 p; p < pools; ++p) {
                string memory pool = _key(".pools", p, "");
                uint256 word = uint256(vm.parseJsonBytes32(json, string.concat(pool, ".slot0.raw")));
                uint256 sqrtPriceX96 = word & type(uint160).max;
                assertGt(sqrtPriceX96, 0, "pool is initialized");
                assertEq(sqrtPriceX96, vm.parseJsonUint(json, string.concat(pool, ".slot0.sqrtPriceX96")));
                assertEq(_int24At(word, 160), vm.parseJsonInt(json, string.concat(pool, ".slot0.tick")));
                assertEq(
                    (word >> 184) & type(uint24).max, vm.parseJsonUint(json, string.concat(pool, ".slot0.protocolFee"))
                );
                assertEq((word >> 208) & type(uint24).max, vm.parseJsonUint(json, string.concat(pool, ".slot0.lpFee")));
                assertEq(word >> 232, 0, "bits above lpFee are clear");
                uint256 liquidity = uint256(vm.parseJsonBytes32(json, string.concat(pool, ".liquidity.raw")));
                assertEq(liquidity >> 128, 0, "liquidity is a uint128");
                assertEq(liquidity, vm.parseJsonUint(json, string.concat(pool, ".liquidity.value")));
            }
        }
    }

    /// The absent slot belongs to a poolId that no PoolKey hashes to. Its proof shows the key missing (value 0), the
    /// case the sampler reads as zero liquidity.
    function test_absentSlotIsProvenEmpty() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            assertEq(vm.parseJsonBytes32(json, ".absent[0].poolId"), ABSENT_POOL_ID);
            bytes32 slot0Key = keccak256(abi.encode(ABSENT_POOL_ID, POOLS_SLOT));
            assertEq(slot0Key, vm.parseJsonBytes32(json, ".absent[0].slot0Key"));
            _assertProven(json, slot0Key, bytes32(0), false);
        }
    }

    /// V3 Slot0 packs sqrtPriceX96, tick, observationIndex, observationCardinality, observationCardinalityNext,
    /// feeProtocol and unlocked; liquidity sits in slot 4.
    function test_v3WordsDecodeToJson() public view {
        Fixture[] memory fixtures = _fixtures();
        for (uint256 f; f < fixtures.length; ++f) {
            string memory json = fixtures[f].json;
            string memory pool = ".v3Pools[0]";
            assertEq(vm.parseJsonBytes32(json, string.concat(pool, ".storageProofs[0].key")), bytes32(0));
            assertEq(vm.parseJsonBytes32(json, string.concat(pool, ".storageProofs[1].key")), bytes32(uint256(4)));
            uint256 word = uint256(vm.parseJsonBytes32(json, string.concat(pool, ".slot0.raw")));
            assertEq(bytes32(word), vm.parseJsonBytes32(json, string.concat(pool, ".storageProofs[0].value")));
            assertEq(word & type(uint160).max, vm.parseJsonUint(json, string.concat(pool, ".slot0.sqrtPriceX96")));
            assertEq(_int24At(word, 160), vm.parseJsonInt(json, string.concat(pool, ".slot0.tick")));
            assertEq((word >> 184) & 0xffff, vm.parseJsonUint(json, string.concat(pool, ".slot0.observationIndex")));
            assertEq(
                (word >> 200) & 0xffff, vm.parseJsonUint(json, string.concat(pool, ".slot0.observationCardinality"))
            );
            assertEq(
                (word >> 216) & 0xffff, vm.parseJsonUint(json, string.concat(pool, ".slot0.observationCardinalityNext"))
            );
            assertEq((word >> 232) & 0xff, vm.parseJsonUint(json, string.concat(pool, ".slot0.feeProtocol")));
            assertEq((word >> 240) & 0xff != 0, vm.parseJsonBool(json, string.concat(pool, ".slot0.unlocked")));
            assertEq(
                vm.parseJsonBytes32(json, string.concat(pool, ".liquidity.raw")),
                vm.parseJsonBytes32(json, string.concat(pool, ".storageProofs[1].value"))
            );
        }
    }

    // Helpers

    /// The signed 24-bit field at bit `shift` of `word`, sign-extended.
    function _int24At(uint256 word, uint256 shift) internal pure returns (int256) {
        uint256 raw = (word >> shift) & 0xffffff;
        // forge-lint: disable-next-line(unsafe-typecast)
        return raw >= 0x800000 ? int256(raw) - 0x1000000 : int256(raw); // raw < 2^24
    }

    /// Finds the PoolManager storage proof for `key` and checks its value and whether the slot exists.
    function _assertProven(string memory json, bytes32 key, bytes32 value, bool present) internal view {
        string memory proofs = ".poolManager.storageProofs";
        uint256 n = _count(json, proofs);
        for (uint256 i; i < n; ++i) {
            if (vm.parseJsonBytes32(json, _key(proofs, i, ".key")) != key) continue;
            assertEq(vm.parseJsonBytes32(json, _key(proofs, i, ".value")), value);
            assertEq(vm.parseJsonBool(json, _key(proofs, i, ".present")), present);
            return;
        }
        revert(string.concat("no storage proof for ", vm.toString(key)));
    }

    /// Re-wraps `rlp`'s list payload followed by `extraItems` under a new list prefix.
    function _appendItems(bytes memory rlp, bytes memory extraItems) internal pure returns (bytes memory) {
        (RLPListReader.Item memory list,) = RLPListReader.itemAt(rlp, 0);
        bytes memory payload = new bytes(list.length);
        for (uint256 i; i < list.length; ++i) {
            payload[i] = rlp[list.offset + i];
        }
        payload = bytes.concat(payload, extraItems);
        return bytes.concat(_listPrefix(payload.length), payload);
    }

    function _listPrefix(uint256 length) internal pure returns (bytes memory) {
        // forge-lint: disable-next-line(unsafe-typecast)
        if (length <= 55) return abi.encodePacked(uint8(0xc0 + length)); // at most 0xf7
        uint256 lengthOfLength;
        for (uint256 l = length; l != 0; l >>= 8) {
            ++lengthOfLength;
        }
        bytes memory out = new bytes(1 + lengthOfLength);
        // forge-lint: disable-next-line(unsafe-typecast)
        out[0] = bytes1(uint8(0xf7 + lengthOfLength)); // lengthOfLength <= 32
        for (uint256 i; i < lengthOfLength; ++i) {
            // forge-lint: disable-next-line(unsafe-typecast)
            out[1 + i] = bytes1(uint8(length >> (8 * (lengthOfLength - 1 - i))));
        }
        return out;
    }
}
