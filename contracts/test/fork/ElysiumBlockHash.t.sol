// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {LibString} from "solady/utils/LibString.sol";
import {HeaderRLP} from "../../src/core/lib/HeaderRLP.sol";
import {IArbSysMin, L2BlockHash} from "../../src/core/lib/L2BlockHash.sol";
import {IV4StateRoots} from "../../src/interfaces/IV4.sol";
import {ArbSysHarness, ArbSysMock} from "../utils/ArbSysMock.sol";
import {BlockHashHistoryHarness} from "../utils/BlockHashHistoryMock.sol";
import {ElysiumAddresses} from "../utils/ElysiumAddresses.sol";
import {RLPListReader} from "../utils/RLPListReader.sol";

/// Live, on a fork of Elysium mainnet: the block hashes V4StateRoots checks a proven header against. A Nitro header's
/// RLP (London's 16 fields, rebuilt from the node's JSON header the way the box's prover builds headerB and headerNext)
/// hashes to what ArbSys.arbBlockHash returns for the last 256 blocks and what the EIP-2935 history contract returns for
/// the last 393,168, and each header names its parent's hash.
/// ArbSys is a Nitro precompile, which forge cannot run, so its answers come from the node itself (eth_call at the fork
/// block). The history contract is ordinary code: it runs on the fork, over the chain's own storage, read through
/// L2BlockHash, with only arbBlockNumber() answered by the ArbSys mock (the fork block, as eth_call reports it there).
/// The checks of Robinhood Chain's LiveHarness.t.sol are here for Elysium too: the precompile placeholder, the history
/// contract's pinned runtime, its window's edges, and the mock the offline suites use answering the same on the ring.
/// Needs the network: FORK=1 forge test --match-path test/fork/ElysiumBlockHash.t.sol, with ELYSIUM_RPC_URL or else
/// Kinetiq's public endpoint (shared and rate-limited: if it refuses calls, set ELYSIUM_RPC_URL to a provider's).
contract ElysiumBlockHashForkTest is Test {
    /// Blocks behind the endpoint's head where the fork starts, so that every node behind the endpoint has the block.
    uint256 internal constant HEAD_LAG = 40;
    uint256 internal constant ARB_SYS_WINDOW = 256;
    /// The recorded second ElysiumFixtures.t.sol replays offline, and its child block.
    string internal constant FIXTURE = "test/fixtures/proofs/elysium/11708151.json";

    string internal url;
    uint256 internal head;
    /// The code at ArbSys's address on the fork, before the mock replaces it.
    bytes internal arbSysCode;

    function setUp() public {
        if (!vm.envOr("FORK", false)) {
            vm.skip(true, "needs the network: set FORK=1 (ELYSIUM_RPC_URL, else Kinetiq's public endpoint)");
        }
        url = ElysiumAddresses.rpcUrl();
        head = _uint(vm.rpc(url, "eth_blockNumber", "[]")) - HEAD_LAG;
        vm.createSelectFork(url, head);
        assertEq(block.chainid, ElysiumAddresses.CHAIN_ID);
        // forge's block.number on this fork is the L2 block, the header's own number
        assertEq(block.number, head);
        arbSysCode = ElysiumAddresses.ARB_SYS.code;
        // the history contract asks ArbSys for the current L2 block, which eth_call at `head` reports as `head`
        ArbSysHarness.install(head);
    }

    /// Forge runs no Nitro precompile: on the fork, ArbSys's address holds Nitro's one-byte placeholder, so the tests ask
    /// the node for ArbSys's answers and the mock serves only arbBlockNumber() to the history contract.
    function test_arbSysIsAPrecompileTheForkCannotRun() public view {
        assertEq(arbSysCode, hex"fe");
        assertEq(ArbSysMock(ElysiumAddresses.ARB_SYS).arbBlockNumber(), head);
    }

    /// A recent block's header hashes to ArbSys's answer and the history contract's, read on the node and on the fork.
    function test_aRecentHeaderHashesToArbSysAndTheHistory() public {
        uint256[3] memory ages = [uint256(1), 100, ARB_SYS_WINDOW];
        for (uint256 i; i < ages.length; ++i) {
            uint256 n = head - ages[i];
            bytes32 h = _headerHash(n);
            assertEq(_liveArbBlockHash(n), h, "ArbSys.arbBlockHash, on the node");
            assertEq(_liveHistory(n), h, "the history contract, on the node");
            (bool ok, bytes32 ring) = BlockHashHistoryHarness.get(n);
            assertTrue(ok, "the history contract serves it on the fork");
            assertEq(ring, h, "the history contract, on the fork");
        }
    }

    /// ArbSys serves exactly the last 256 blocks: the current block and one block older both revert (InvalidBlockNumber).
    function test_arbSysServesTheLast256Blocks() public {
        assertEq(_liveArbBlockHash(head - ARB_SYS_WINDOW), _headerHash(head - ARB_SYS_WINDOW));
        (bool ok,) =
            _tryLiveCall(ElysiumAddresses.ARB_SYS, abi.encodeCall(IArbSysMin.arbBlockHash, (head - ARB_SYS_WINDOW - 1)));
        assertFalse(ok, "ArbSys refuses block head - 257");
        (ok,) = _tryLiveCall(ElysiumAddresses.ARB_SYS, abi.encodeCall(IArbSysMin.arbBlockHash, (head)));
        assertFalse(ok, "ArbSys refuses the current block");
    }

    /// Past ArbSys's 256 blocks L2BlockHash reads the history contract, and that serves exactly the last 393,168 blocks:
    /// Robinhood Chain's runtime, byte for byte (EIP-2935 with ArbSys's block number and a 48-fold window), on the
    /// chain's own ring. The current block, and one block older than the window, the contract, the node and L2BlockHash
    /// all refuse; and the mock the offline suites etch over the contract reads the same ring the same way.
    function test_theHistoryServesTheLast393168Blocks() public {
        assertEq(L2BlockHash.ARB_SYS, ElysiumAddresses.ARB_SYS);
        assertEq(L2BlockHash.HISTORY, ElysiumAddresses.BLOCK_HASH_HISTORY);
        assertEq(L2BlockHash.HISTORY_WINDOW, ElysiumAddresses.BLOCK_HASH_HISTORY_LENGTH);
        assertEq(ElysiumAddresses.BLOCK_HASH_HISTORY.codehash, BlockHashHistoryHarness.DEPLOYED_CODEHASH);
        assertEq(ElysiumAddresses.BLOCK_HASH_HISTORY.code, BlockHashHistoryHarness.DEPLOYED_RUNTIME);
        uint256[4] memory ages = [ARB_SYS_WINDOW + 1, 10_000, 200_000, L2BlockHash.HISTORY_WINDOW];
        for (uint256 i; i < ages.length; ++i) {
            uint256 n = head - ages[i];
            bytes32 h = _headerHash(n);
            assertEq(L2BlockHash.hashOf(n), h, "L2BlockHash, through the history contract on the fork");
            assertEq(_liveHistory(n), h, "the history contract, on the node");
        }
        uint256 oldest = head - L2BlockHash.HISTORY_WINDOW;
        emit log_named_uint("fork block", head);
        emit log_named_uint("oldest block the history serves", oldest);
        (bool ok,) = BlockHashHistoryHarness.get(head);
        assertFalse(ok, "the history contract does not serve the current block");
        (ok,) = BlockHashHistoryHarness.get(oldest - 1);
        assertFalse(ok, "the history contract refuses block head - 393,169 on the fork");
        (ok,) = _tryLiveCall(ElysiumAddresses.BLOCK_HASH_HISTORY, abi.encode(oldest - 1));
        assertFalse(ok, "and on the node");
        bytes32 real = L2BlockHash.hashOf(oldest);
        BlockHashHistoryHarness.install();
        assertEq(L2BlockHash.hashOf(oldest), real, "the mock reads the chain's ring as the contract does");
        (ok,) = BlockHashHistoryHarness.get(oldest - 1);
        assertFalse(ok, "and refuses past it");
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, oldest - 1));
        this.hashOf(oldest - 1);
    }

    /// Each header names its parent's hash (V4StateRoots checks keccak256(headerB) against headerNext's parent), and the
    /// fork's own block is the header the node serves.
    function test_eachHeaderNamesItsParent() public view {
        HeaderRLP.Header memory top = HeaderRLP.read(vm.getRawBlockHeader(head));
        assertEq(top.number, block.number);
        assertEq(top.time, block.timestamp);
        uint256[3] memory ages = [uint256(0), 1, 300];
        for (uint256 i; i < ages.length; ++i) {
            uint256 n = head - ages[i];
            assertEq(HeaderRLP.read(vm.getRawBlockHeader(n)).parent, keccak256(vm.getRawBlockHeader(n - 1)));
        }
    }

    /// The headers ElysiumFixtures.t.sol replays offline (with their hashes mocked into L2Chain) are the chain's own.
    function test_theRecordedFixtureHeadersAreTheChains() public view {
        // forge-lint: disable-next-line(unsafe-cheatcode)
        string memory json = vm.readFile(FIXTURE);
        uint256 b = vm.parseJsonUint(json, ".block.number");
        assertEq(vm.getRawBlockHeader(b), vm.parseJsonBytes(json, ".block.headerRlp"));
        assertEq(keccak256(vm.getRawBlockHeader(b)), vm.parseJsonBytes32(json, ".block.hash"));
        assertEq(vm.parseJsonUint(json, ".block.next.number"), b + 1);
        assertEq(vm.getRawBlockHeader(b + 1), vm.parseJsonBytes(json, ".block.next.headerRlp"));
        assertEq(keccak256(vm.getRawBlockHeader(b + 1)), vm.parseJsonBytes32(json, ".block.next.hash"));
    }

    /// L2BlockHash.hashOf as an external call, for expectRevert.
    function hashOf(uint256 n) external view returns (bytes32) {
        return L2BlockHash.hashOf(n);
    }

    // ───────────────────────────── helpers ─────────────────────────────

    /// Block n's header hash, after V4StateRoots' own reader accepts the header: one strict list of exactly London's 16
    /// items, numbered n.
    function _headerHash(uint256 n) internal view returns (bytes32) {
        bytes memory raw = vm.getRawBlockHeader(n);
        assertEq(RLPListReader.readList(raw).length, HeaderRLP.MIN_FIELDS, "London's 16 header fields");
        assertEq(HeaderRLP.read(raw).number, n);
        return keccak256(raw);
    }

    function _liveArbBlockHash(uint256 n) internal returns (bytes32) {
        (bool ok, bytes memory r) = _tryLiveCall(ElysiumAddresses.ARB_SYS, abi.encodeCall(IArbSysMin.arbBlockHash, (n)));
        assertTrue(ok && r.length == 32, "ArbSys answers with one word");
        return abi.decode(r, (bytes32));
    }

    function _liveHistory(uint256 n) internal returns (bytes32) {
        (bool ok, bytes memory r) = _tryLiveCall(ElysiumAddresses.BLOCK_HASH_HISTORY, abi.encode(n));
        assertTrue(ok && r.length == 32, "the history contract answers with one word");
        return abi.decode(r, (bytes32));
    }

    /// An eth_call on the node at the fork block. `ok` is false when the node reports a revert.
    function _tryLiveCall(address to, bytes memory data) internal returns (bool ok, bytes memory r) {
        string memory params = string.concat(
            "[{\"to\":\"",
            vm.toString(to),
            "\",\"data\":\"",
            vm.toString(data),
            "\"},\"",
            LibString.toMinimalHexString(head),
            "\"]"
        );
        try vm.rpc(url, "eth_call", params) returns (bytes memory out) {
            return (true, out);
        } catch {
            return (false, "");
        }
    }

    function _uint(bytes memory data) internal pure returns (uint256 out) {
        for (uint256 i; i < data.length; ++i) {
            out = (out << 8) | uint8(data[i]);
        }
    }
}
