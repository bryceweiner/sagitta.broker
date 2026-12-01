// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ECDSA} from "solady/utils/ECDSA.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {ISignerSet} from "../../src/interfaces/IRelay.sol";
import {RelayedFeed} from "../../src/relay/RelayedFeed.sol";
import {SignerSet} from "../../src/relay/SignerSet.sol";
import {CodeStub, RelayKit} from "./RelayedFeed.t.sol";

/// @notice The Registry's two surfaces a SignerSet touches: its feed owner, and pause, which it records.
contract PauseRegistryStub {
    address public feedOwner;
    IRegistry.Scope public lastScope;
    bytes32 public lastTarget;
    uint256 public pauses;

    function setFeedOwner(address a) external {
        feedOwner = a;
    }

    function pause(IRegistry.Scope scope, bytes32 target) external {
        (lastScope, lastTarget) = (scope, target);
        ++pauses;
    }
}

/// @notice SignerSet (docs/decisions.md, "Signers"): who adds, removes and pauses; the threshold's bounds; signature
///         checks; the one-time Registry binding; and the feeds it deploys.
contract SignerSetTest is RelayKit {
    address internal timelock;
    address internal guardian = makeAddr("guardian");
    address internal sentinel = makeAddr("sentinel");
    address internal deployer = makeAddr("deployer");
    address internal a;
    address internal b;
    address internal c;
    SignerSet internal set;
    bytes32 internal constant DIGEST = keccak256("a round");

    function setUp() public {
        timelock = address(new CodeStub());
        (a, b, c) = (vm.addr(KEY_A), vm.addr(KEY_B), vm.addr(KEY_C));
        address[] memory s = new address[](2);
        (s[0], s[1]) = (a, b);
        set = new SignerSet(timelock, deployer, guardian, sentinel, s, 1);
    }

    function _signers(uint256 n) internal returns (address[] memory s) {
        s = new address[](n);
        for (uint256 i; i < n; ++i) {
            s[i] = makeAddr(string.concat("signer", vm.toString(i)));
        }
    }

    // ───────────────────────────── construction ─────────────────────────────

    function test_constructorAddsSignersAndSetsTheThreshold() public view {
        assertEq(set.timelock(), timelock);
        assertEq(set.guardian(), guardian);
        assertEq(set.sentinel(), sentinel);
        assertEq(set.registry(), address(0));
        assertTrue(set.isSigner(a) && set.isSigner(b) && !set.isSigner(c));
        assertEq(set.activeCount(), 2);
        assertEq(set.threshold(), 1);
    }

    function test_constructorRefusesBadArguments() public {
        address[] memory s = _signers(2);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.NoCode.selector, address(0xBEEF)));
        new SignerSet(address(0xBEEF), deployer, guardian, sentinel, s, 1);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.BadThreshold.selector, 0));
        new SignerSet(timelock, deployer, guardian, sentinel, s, 0);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.BadThreshold.selector, 3));
        new SignerSet(timelock, deployer, guardian, sentinel, s, 3);
        s[1] = address(0);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.BadSigner.selector, address(0)));
        new SignerSet(timelock, deployer, guardian, sentinel, s, 1);
        // a repeated key counts once
        s[1] = s[0];
        SignerSet once = new SignerSet(timelock, deployer, guardian, sentinel, s, 1);
        assertEq(once.activeCount(), 1);
        vm.expectRevert(ISignerSet.SetFull.selector);
        new SignerSet(timelock, deployer, guardian, sentinel, _signers(17), 1);
        assertEq(new SignerSet(timelock, deployer, guardian, sentinel, _signers(16), 16).activeCount(), 16);
    }

    // ───────────────────────────── add, remove, threshold ─────────────────────────────

    function test_onlyTheTimelockAddsAndSetsTheThreshold() public {
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, guardian));
        set.addSigner(c);
        vm.prank(sentinel);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, sentinel));
        set.setThreshold(2);
        vm.expectEmit(address(set));
        emit ISignerSet.SignerAdded(c);
        vm.prank(timelock);
        set.addSigner(c);
        vm.recordLogs();
        vm.prank(timelock);
        set.addSigner(c);
        assertEq(vm.getRecordedLogs().length, 0, "an active signer: no change, no event");
        assertEq(set.activeCount(), 3);
        vm.prank(timelock);
        set.setThreshold(3);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.BadThreshold.selector, 4));
        set.setThreshold(4);
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.BadSigner.selector, address(0)));
        set.addSigner(address(0));
    }

    function test_theSetHoldsAtMost16() public {
        address[] memory s = _signers(14);
        for (uint256 i; i < 14; ++i) {
            vm.prank(timelock);
            set.addSigner(s[i]);
        }
        assertEq(set.activeCount(), 16, "a, b and 14 more");
        vm.prank(timelock);
        vm.expectRevert(ISignerSet.SetFull.selector);
        set.addSigner(c);
        // a removal frees a place
        vm.prank(sentinel);
        set.removeSigner(s[0]);
        vm.prank(timelock);
        set.addSigner(c);
        assertTrue(set.isSigner(c));
    }

    /// The guardian, the sentinel or the timelock removes at once, below the threshold too; anyone else cannot.
    function test_removalIsInstantAndNeverBoundedByTheThreshold() public {
        vm.prank(makeAddr("anyone"));
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyRemover.selector, makeAddr("anyone")));
        set.removeSigner(a);
        vm.prank(timelock);
        set.setThreshold(2);
        vm.expectEmit(address(set));
        emit ISignerSet.SignerRemoved(a, sentinel);
        vm.prank(sentinel);
        set.removeSigner(a);
        assertEq(set.activeCount(), 1);
        assertEq(set.threshold(), 2, "the threshold stays: posting stops");
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.TooFewSignatures.selector, 1, 2));
        set.verify(DIGEST, _sigs(_one(KEY_B), DIGEST));
        vm.recordLogs();
        vm.prank(guardian);
        set.removeSigner(a);
        assertEq(vm.getRecordedLogs().length, 0, "not active: no change, no event");
        vm.prank(guardian);
        set.removeSigner(b);
        vm.prank(timelock);
        set.removeSigner(c);
        assertEq(set.activeCount(), 0);
    }

    function test_onlyTheTimelockSetsTheKeys() public {
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, guardian));
        set.setGuardian(address(0));
        vm.expectEmit(address(set));
        emit ISignerSet.SentinelSet(address(0));
        vm.prank(timelock);
        set.setSentinel(address(0));
        vm.prank(timelock);
        set.setGuardian(makeAddr("ledger2"));
        assertEq(abi.encode(set.guardian(), set.sentinel()), abi.encode(makeAddr("ledger2"), address(0)));
        // an unset sentinel removes nothing
        vm.prank(sentinel);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyRemover.selector, sentinel));
        set.removeSigner(a);
    }

    // ───────────────────────────── verify ─────────────────────────────

    function test_verifyNeedsDistinctActiveSignersInOrder() public {
        set.verify(DIGEST, _sigs(_one(KEY_A), DIGEST));
        set.verify(DIGEST, _sigs(_two(KEY_A, KEY_B), DIGEST));
        vm.prank(timelock);
        set.setThreshold(2);
        bytes memory both = _sigs(_two(KEY_A, KEY_B), DIGEST);
        set.verify(DIGEST, both);
        // one is too few
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.TooFewSignatures.selector, 1, 2));
        set.verify(DIGEST, _sigs(_one(KEY_B), DIGEST));
        // the same signer twice, or out of order
        bytes memory first = _sig(a < b ? KEY_A : KEY_B, DIGEST);
        bytes memory second = _sig(a < b ? KEY_B : KEY_A, DIGEST);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, bytes.concat(first, first));
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, bytes.concat(second, first));
        // a key that is not active, an empty or ragged blob, a signature of nothing
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, _sigs(_two(KEY_A, KEY_C), DIGEST));
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, "");
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, bytes.concat(both, hex"00"));
        vm.expectRevert(ECDSA.InvalidSignature.selector);
        set.verify(DIGEST, new bytes(65));
    }

    /// A malleated copy of a signature (s' = n - s, the other v) recovers the same signer, so beside the original it
    /// is that signer twice and adds nothing to a threshold. Replay needs no unique signature: a feed takes each
    /// observation time once.
    function test_aMalleatedCopyCountsAsTheSameSigner() public {
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(KEY_A, DIGEST);
        bytes memory low = abi.encodePacked(r, s, v);
        bytes memory high = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        set.verify(DIGEST, high);
        vm.prank(timelock);
        set.setThreshold(2);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, bytes.concat(low, high));
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        set.verify(DIGEST, bytes.concat(high, low));
    }

    // ───────────────────────────── pause and the Registry ─────────────────────────────

    function test_theRegistryIsBoundOnceByTheDeployer() public {
        PauseRegistryStub r = new PauseRegistryStub();
        vm.prank(guardian);
        vm.expectRevert(ISignerSet.NotBound.selector);
        set.pause(IRegistry.Scope.Global, bytes32(0));
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyBootstrapper.selector, address(this)));
        set.bindRegistry(address(r));
        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.NoCode.selector, address(0xBEEF)));
        set.bindRegistry(address(0xBEEF));
        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.NotItsFeedOwner.selector, address(r)));
        set.bindRegistry(address(r));
        r.setFeedOwner(address(set));
        vm.expectEmit(address(set));
        emit ISignerSet.RegistryBound(address(r));
        vm.prank(deployer);
        set.bindRegistry(address(r));
        assertEq(set.registry(), address(r));
        vm.prank(deployer);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.AlreadyBound.selector, address(r)));
        set.bindRegistry(address(r));
    }

    function test_theGuardianOrTheSentinelPausesThroughTheRegistry() public {
        PauseRegistryStub r = new PauseRegistryStub();
        r.setFeedOwner(address(set));
        vm.prank(deployer);
        set.bindRegistry(address(r));
        vm.prank(timelock);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyGuardianOrSentinel.selector, timelock));
        set.pause(IRegistry.Scope.Global, bytes32(0));
        vm.prank(sentinel);
        set.pause(IRegistry.Scope.Market, bytes32(uint256(7)));
        assertEq(uint8(r.lastScope()), uint8(IRegistry.Scope.Market));
        assertEq(r.lastTarget(), bytes32(uint256(7)));
        vm.prank(guardian);
        set.pause(IRegistry.Scope.Global, bytes32(0));
        assertEq(r.pauses(), 2);
    }

    // ───────────────────────────── feeds ─────────────────────────────

    function test_deployFeedIsDeterministicAndIdempotent() public {
        bytes32 src = keccak256("mint");
        address predicted = set.predictFeed(src, 18, "X / USD");
        vm.expectEmit(address(set));
        emit ISignerSet.FeedDeployed(predicted, src, 18, "X / USD");
        address feed = set.deployFeed(src, 18, "X / USD");
        assertEq(feed, predicted);
        assertEq(RelayedFeed(feed).owner(), address(set));
        vm.recordLogs();
        assertEq(set.deployFeed(src, 18, "X / USD"), feed, "again: the same feed");
        assertEq(vm.getRecordedLogs().length, 0);
        // the address commits to every value
        assertTrue(set.predictFeed(src, 8, "X / USD") != feed);
        assertTrue(set.predictFeed(src, 18, "Y / USD") != feed);
        assertTrue(set.predictFeed(keccak256("other"), 18, "X / USD") != feed);
    }
}
