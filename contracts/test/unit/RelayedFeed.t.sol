// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {Find, Reading} from "../../src/core/lib/Reading.sol";
import {IRelayedFeed, ISignerSet} from "../../src/interfaces/IRelay.sol";
import {RelayedFeed} from "../../src/relay/RelayedFeed.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {FeedReader} from "./FeedReading.t.sol";

/// @notice A contract with code, standing in for the timelock.
contract CodeStub {}

/// @notice Helpers shared by the relay suites: signers by private key, and signatures packed as RelayedFeed takes them.
abstract contract RelayKit is Test {
    uint256 internal constant KEY_A = 0xA11CE;
    uint256 internal constant KEY_B = 0xB0B;
    uint256 internal constant KEY_C = 0xCA401;

    /// @dev One signature: r ‖ s ‖ v.
    function _sig(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Signatures by `keys`, packed in ascending signer order.
    function _sigs(uint256[] memory keys, bytes32 digest) internal pure returns (bytes memory out) {
        for (uint256 i; i < keys.length; ++i) {
            for (uint256 j = i + 1; j < keys.length; ++j) {
                if (vm.addr(keys[j]) < vm.addr(keys[i])) (keys[i], keys[j]) = (keys[j], keys[i]);
            }
        }
        for (uint256 i; i < keys.length; ++i) {
            out = bytes.concat(out, _sig(keys[i], digest));
        }
    }

    function _one(uint256 key) internal pure returns (uint256[] memory k) {
        k = new uint256[](1);
        k[0] = key;
    }

    function _two(uint256 a, uint256 b) internal pure returns (uint256[] memory k) {
        k = new uint256[](2);
        (k[0], k[1]) = (a, b);
    }
}

/// @notice RelayedFeed (docs/decisions.md, "Prices"): signed rounds, the post window, and the Chainlink surface the
///         Registry, FeedReading and the indexer read.
contract RelayedFeedTest is RelayKit {
    bytes32 internal constant NVDAX = keccak256("NVDAx mint");
    address internal poster = makeAddr("poster");

    SignerSet internal set;
    RelayedFeed internal feed;
    FeedReader internal reader;

    function setUp() public {
        vm.warp(1_800_000_000);
        address[] memory signers = new address[](1);
        signers[0] = vm.addr(KEY_A);
        set = new SignerSet(address(new CodeStub()), address(this), address(0), address(0), signers, 1);
        feed = RelayedFeed(set.deployFeed(NVDAX, 18, "NVDAx / USD"));
        reader = new FeedReader();
    }

    function _post(int256 answer, uint32 obs, uint56 ref, uint8 flags) internal returns (uint80 id) {
        bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(answer, obs, ref, flags, poster));
        vm.prank(poster);
        id = feed.post(answer, obs, ref, flags, sigs);
    }

    // ───────────────────────────── the Chainlink surface ─────────────────────────────

    function test_answersAsOneProxyAndItsAggregator() public view {
        assertEq(feed.owner(), address(set), "the deploying SignerSet");
        assertEq(feed.source(), NVDAX);
        assertEq(feed.decimals(), 18);
        assertEq(feed.description(), "NVDAx / USD");
        assertEq(feed.phaseId(), 1);
        assertEq(feed.phaseAggregators(1), address(feed));
        assertEq(feed.phaseAggregators(2), address(0));
        assertEq(feed.aggregator(), address(feed));
        assertEq(feed.proposedAggregator(), address(0));
        assertEq(feed.accessController(), address(0));
        assertEq(feed.getRequesterAccessController(), address(0));
        assertEq(feed.typeAndVersion(), "RelayedFeed 1.0.0");
        assertEq(feed.latestRound(), uint256(1) << 64);
        (uint80 id, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        assertEq(abi.encode(id, answer, updatedAt), abi.encode(0, 0, 0), "zeros before the first round");
    }

    function test_roundsReadAsPhaseOneIds() public {
        uint80 id = _post(123.45e18, 1_799_999_990, 7, FeedReading.STEP);
        assertEq(id, (uint80(1) << 64) | 1);
        (uint80 rid, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 flags) = feed.getRoundData(id);
        assertEq(rid, id);
        assertEq(answer, 123.45e18);
        assertEq(startedAt, 1_799_999_990, "startedAt is the observation");
        assertEq(updatedAt, block.timestamp, "updatedAt is the landing");
        assertEq(flags, FeedReading.STEP, "the fifth word is the flags");
        (uint80 lid, int256 lanswer,,, uint80 lflags) = feed.latestRoundData();
        assertEq(abi.encode(lid, lanswer, lflags), abi.encode(id, int256(123.45e18), uint80(FeedReading.STEP)));
        assertEq(feed.latestRound(), id);
        // round 0 and one past the latest answer zeros; another phase reverts
        (rid,,, updatedAt,) = feed.getRoundData(uint80(1) << 64);
        assertEq(rid | updatedAt, 0);
        (rid,,, updatedAt,) = feed.getRoundData(id + 1);
        assertEq(rid | updatedAt, 0);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.NoPhase.selector, (uint80(2) << 64) | 1));
        feed.getRoundData((uint80(2) << 64) | 1);
    }

    function test_postEmitsTheChainlinkEventsAndTheLedgerEvent() public {
        bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(5e18, 1_799_999_999, 42, 0, poster));
        vm.expectEmit(address(feed));
        emit IRelayedFeed.NewRound(1, poster, 1_799_999_999);
        vm.expectEmit(address(feed));
        emit IRelayedFeed.AnswerUpdated(5e18, 1, block.timestamp);
        vm.expectEmit(address(feed));
        emit IRelayedFeed.Posted(1, 5e18, 1_799_999_999, 42, 0, poster);
        vm.prank(poster);
        feed.post(5e18, 1_799_999_999, 42, 0, sigs);
    }

    // ───────────────────────────── the post's checks ─────────────────────────────

    function test_answersMustBePositiveAndFitInt128() public {
        bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(0, 1_799_999_999, 1, 0, poster));
        vm.prank(poster);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.BadAnswer.selector, int256(0)));
        feed.post(0, 1_799_999_999, 1, 0, sigs);
        int256 big = int256(type(int128).max) + 1;
        vm.prank(poster);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.BadAnswer.selector, big));
        feed.post(big, 1_799_999_999, 1, 0, sigs);
        _post(type(int128).max, 1_799_999_999, 1, 0);
    }

    /// The post window: observed after the last round, not in the future, landing within 60 s.
    function test_theObservationMustBeNewAndRecent() public {
        uint32 now_ = uint32(block.timestamp);
        _post(1e18, now_ - 60, 1, 0); // exactly at the window's end
        bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(2e18, now_ - 60, 2, 0, poster));
        vm.prank(poster);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.NotNewer.selector, now_ - 60, now_ - 60));
        feed.post(2e18, now_ - 60, 2, 0, sigs);
        sigs = _sigs(_one(KEY_A), feed.postDigest(2e18, now_ + 1, 2, 0, poster));
        vm.prank(poster);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.FutureObservation.selector, now_ + 1));
        feed.post(2e18, now_ + 1, 2, 0, sigs);
        vm.warp(block.timestamp + 100);
        sigs = _sigs(_one(KEY_A), feed.postDigest(2e18, now_ + 39, 2, 0, poster));
        vm.prank(poster);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.PostWindowClosed.selector, now_ + 39));
        feed.post(2e18, now_ + 39, 2, 0, sigs);
        _post(2e18, now_ + 40, 2, 0);
        assertEq(feed.latestRound(), (uint256(1) << 64) | 2);
    }

    /// A signature lands once, on its feed, from the poster it names, by an active signer.
    function test_aSignatureBindsItsFeedPosterAndSigner() public {
        uint32 obs = uint32(block.timestamp) - 5;
        bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(1e18, obs, 1, 0, poster));
        // another caller
        vm.prank(makeAddr("thief"));
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        feed.post(1e18, obs, 1, 0, sigs);
        // other values
        vm.prank(poster);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        feed.post(1e18, obs, 1, FeedReading.CLOSURE, sigs);
        // another feed of the same set
        RelayedFeed other = RelayedFeed(set.deployFeed(keccak256("other"), 18, "OTHER / USD"));
        vm.prank(poster);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        other.post(1e18, obs, 1, 0, sigs);
        // a key that is not a signer
        bytes memory theirs = _sigs(_one(KEY_B), feed.postDigest(1e18, obs, 1, 0, poster));
        vm.prank(poster);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        feed.post(1e18, obs, 1, 0, theirs);
        // the real one lands once
        vm.prank(poster);
        feed.post(1e18, obs, 1, 0, sigs);
        vm.prank(poster);
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.NotNewer.selector, obs, obs));
        feed.post(1e18, obs, 1, 0, sigs);
    }

    /// The digest's domain is this feed on this chain: a round signed on Elysium mainnet cannot land on the testnet,
    /// where the same deployer gives the feed the same address, nor the other way.
    function test_aSignatureBindsItsChain() public {
        uint32 obs = uint32(block.timestamp) - 5;
        vm.chainId(99_901);
        bytes memory onMainnet = _sigs(_one(KEY_A), feed.postDigest(1e18, obs, 1, 0, poster));
        vm.chainId(99_801);
        bytes memory onTestnet = _sigs(_one(KEY_A), feed.postDigest(1e18, obs, 1, 0, poster));
        bytes memory laterOnTestnet = _sigs(_one(KEY_A), feed.postDigest(1e18, obs + 1, 1, 0, poster));
        // on the testnet the mainnet signature fails and the testnet one lands
        vm.prank(poster);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        feed.post(1e18, obs, 1, 0, onMainnet);
        vm.prank(poster);
        feed.post(1e18, obs, 1, 0, onTestnet);
        // on mainnet a testnet signature fails
        vm.chainId(99_901);
        vm.prank(poster);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        feed.post(1e18, obs + 1, 1, 0, laterOnTestnet);
    }

    function test_decimalsAbove18AreRefused() public {
        vm.expectRevert(abi.encodeWithSelector(IRelayedFeed.BadDecimals.selector, uint8(19)));
        set.deployFeed(NVDAX, 19, "NVDAx / USD");
    }

    // ───────────────────────────── FeedReading on a relayed feed ─────────────────────────────

    /// The Market's reader on real relayed rounds: latest() seeds, next() reads each round with its flags, a CLOSURE
    /// round keeps the last time, and the tick at 18 decimals is FeedMath's.
    function test_feedReadingReadsRelayedRounds() public {
        uint32 t = uint32(block.timestamp);
        _post(100e18, t - 30, 1, 0);
        (Find f, Reading memory r) = reader.latest(address(feed));
        assertTrue(f == Find.Found && r.valid);
        (, int256 t100) = FeedMath.tickWad(100e18, 18);
        assertEq(r.tickWad, t100);
        vm.warp(block.timestamp + 3_600);
        _post(101e18, t + 3_590, 2, FeedReading.CLOSURE);
        vm.warp(block.timestamp + 600);
        _post(101e18, t + 4_190, 3, 0);
        uint48 c1 = (uint48(1) << 32) | 1;
        (f, r) = reader.next(address(feed), c1, t - 30, t - 90);
        assertTrue(f == Find.Found && r.valid);
        assertEq(r.flags, FeedReading.CLOSURE);
        assertEq(r.time, t - 90, "a closure keeps the last time");
        (f, r) = reader.next(address(feed), c1 + 1, t + 3_590, t - 90);
        assertTrue(f == Find.Found && r.valid, "a repeated price is a reading");
        assertEq(r.time, t + 4_190 - 60);
        (f,) = reader.next(address(feed), c1 + 2, t + 4_190, t + 4_130);
        assertTrue(f == Find.None, "nothing past the latest");
    }

    // ───────────────────────────── gas ─────────────────────────────

    /// A relayed post with one signature, as a transaction's execution (the keeper's cost, docs/params-elysium.md).
    /// forge-config: default.isolate = true
    function test_gasPost() public {
        uint32 t = uint32(block.timestamp);
        _post(100e18, t - 30, 1, 0);
        vm.warp(block.timestamp + 60);
        bytes memory sigs = _sigs(_one(KEY_A), feed.postDigest(101e18, t + 25, 2, 0, poster));
        vm.prank(poster);
        feed.post(101e18, t + 25, 2, 0, sigs);
        vm.snapshotGasLastCall("Relay", "post_oneSignature");
    }
}
