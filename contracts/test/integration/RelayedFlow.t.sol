// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {FeedMath} from "../../src/core/lib/FeedMath.sol";
import {FeedReading} from "../../src/core/lib/FeedReading.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IRegistry} from "../../src/interfaces/IRegistry.sol";
import {IRelayedFeed, ISignerSet} from "../../src/interfaces/IRelay.sol";
import {LaunchConfig} from "../../script/LaunchConfig.sol";
import {CoreFixture} from "../utils/CoreFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// @notice Elysium's price path end to end on the real stack: a RelayedFeed the SignerSet deployed, listed through the
///         timelock and read by a Feed market, its rounds signed by the test signer (docs/decisions.md, "Prices",
///         "Flags" and "Signers"). FEED_LAG on relayed rounds, the CLOSURE and STEP flags, the sentinel's two powers
///         through the SignerSet, and posting stopped below the threshold, with exits going on throughout.
contract RelayedFlowTest is CoreFixture {
    int256 internal constant P = 180e18;
    uint256 internal constant KEY_B = 0xB0B5;

    IMarketApi internal m;
    IRelayedFeed internal feed;

    function setUp() public {
        _deployStack();
        (m, feed) = _relayedMarket("NVDAX", IMarket.FeedClass.Equity24x5, P);
    }

    /// Both sides live, filled at a round observed 61 s after the commits.
    function _open() internal {
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        _relayedRound(feed, P + 1e18, 61, 0);
        _exec(m);
        require(m.isLive(UP) && m.isLive(DOWN), "both sides live");
    }

    /// The reading time of `id`'s execution in `logs` (0 if it did not execute).
    function _readingTime(Vm.Log[] memory logs, uint256 id) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m) || logs[i].topics[0] != IMarket.Executed.selector) continue;
            if (uint256(logs[i].topics[1]) != id) continue;
            return abi.decode(logs[i].data, (IMarket.Execution)).readingTime;
        }
        return 0;
    }

    /// A round of `answer` a second from now, signed by the test signer and key B, in ascending signer order.
    function _postBoth(int256 answer) internal {
        _warp(1);
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 obs = uint32(block.timestamp);
        uint56 ref = ++postRef;
        bytes memory a = _signPost(SIGNER_KEY, feed, answer, obs, ref, 0);
        bytes memory b = _signPost(KEY_B, feed, answer, obs, ref, 0);
        bytes memory sigs = signer < vm.addr(KEY_B) ? bytes.concat(a, b) : bytes.concat(b, a);
        vm.prank(keeper);
        feed.post(answer, obs, ref, 0, sigs);
    }

    /// A round signed by the test signer alone, a second from now, expected to fail with `err`.
    function _postAloneFails(int256 answer, bytes memory err) internal {
        _warp(1);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 obs = uint32(block.timestamp);
        uint56 ref = ++postRef;
        bytes memory sig = _signPost(SIGNER_KEY, feed, answer, obs, ref, 0);
        vm.prank(keeper);
        vm.expectRevert(err);
        feed.post(answer, obs, ref, 0, sig);
    }

    function _poke() internal {
        vm.prank(carol);
        m.poke();
    }

    function _signerSetOp(bytes memory data) internal {
        Op[] memory ops = new Op[](1);
        ops[0] = _op(address(core.signerSet), data);
        _govern(ops);
    }

    /// The market reads the SignerSet's own feed as a Feed market, listed through the timelock.
    function test_theMarketReadsTheSignerSetsFeed() public view {
        IMarket.Config memory cfg = m.config();
        assertEq(uint8(cfg.kind), uint8(IMarket.MarketKind.Feed));
        assertEq(cfg.source, address(feed));
        assertEq(feed.owner(), address(core.signerSet));
        assertEq(core.registry.feedOwner(), address(core.signerSet));
        assertEq(uint8(cfg.feedClass), uint8(IMarket.FeedClass.Equity24x5));
    }

    /// FEED_LAG on relayed rounds: a ticket fills at the first round observed more than 60 s after its commit; a round
    /// observed exactly 60 s after it matures nothing.
    function test_aTicketFillsOnTheFirstRoundObservedMoreThan60sAfterItsCommit() public {
        _mint(m, alice, UP, 1 ether);
        _mint(m, bob, DOWN, 1 ether);
        uint256 c = block.timestamp;
        _relayedRound(feed, P + 1e18, 60, 0);
        _exec(m);
        assertFalse(m.isLive(UP) || m.isLive(DOWN), "a round observed 60 s after the commits matures nothing");
        _relayedRound(feed, P + 2e18, 1, 0);
        _exec(m);
        assertTrue(m.isLive(UP) && m.isLive(DOWN), "the round observed 61 s after them fills both");
        assertEq(m.state().lastTime, c + 1, "the market's time is that round's observation less FEED_LAG");
    }

    /// CLOSURE: the first round after the issuer's closure pays its move but matures nothing new (the market keeps its
    /// time); the next round fills the waiting ticket.
    function test_aClosureRoundMaturesNothingNewAndTheNextRoundFills() public {
        _open();
        uint256 id = _mint(m, carol, UP, 0.5 ether);
        uint256 lastTime = m.state().lastTime;
        (uint256 up0, uint256 down0) = m.pots();
        // the weekend: the first round after the closure, two days on, 1% up, flagged CLOSURE
        int256 opening = (P + 1e18) * 101 / 100;
        _relayedRound(feed, opening, 2 days, FeedReading.CLOSURE);
        vm.recordLogs();
        _exec(m);
        assertEq(_readingTime(vm.getRecordedLogs(), id), 0, "a closure round matures nothing new");
        assertEq(m.state().lastTime, lastTime, "and keeps the market's time");
        (uint256 up1, uint256 down1) = m.pots();
        assertGt(up1, up0, "its move pays");
        assertLt(down1, down0);
        // the next round, inside the session, fills the ticket
        _relayedRound(feed, opening, 61, 0);
        vm.recordLogs();
        _exec(m);
        assertGt(_readingTime(vm.getRecordedLogs(), id), 0, "the next round fills it");
    }

    /// STEP: a round flagged STEP whose move is 2,000 ticks or more applies unpaid (the base still moves); an unflagged
    /// move of that size pays, and so does a flagged move below 2,000 ticks.
    function test_aFlaggedStepOf2000TicksOrMorePaysNothingWhileAnUnflaggedOnePays() public {
        _open();
        int256 last = P + 1e18;
        (uint256 up0, uint256 down0) = m.pots();
        // +25%: 2,231 ticks, flagged across a corporate action
        int256 stepped = last * 125 / 100;
        _relayedRound(feed, stepped, 61, FeedReading.STEP);
        _poke();
        (uint256 up1, uint256 down1) = m.pots();
        assertEq(up1, up0, "a flagged step of 2,000 ticks or more pays nothing");
        assertEq(down1, down0);
        (, int256 steppedTick) = FeedMath.tickWad(stepped, 18);
        assertEq(m.state().lastTickWad, steppedTick, "the base moved to the stepped price");
        // -20%: 2,231 ticks the other way, unflagged: it pays
        int256 back = stepped * 80 / 100;
        _relayedRound(feed, back, 61, 0);
        _poke();
        (uint256 up2, uint256 down2) = m.pots();
        assertLt(up2, up1, "an unflagged move of any size pays");
        assertGt(down2, down1);
        // +20%: 1,823 ticks, flagged STEP: below the bound, so it pays
        _relayedRound(feed, back * 120 / 100, 61, FeedReading.STEP);
        _poke();
        (uint256 up3, uint256 down3) = m.pots();
        assertGt(up3, up2, "a flagged move below 2,000 ticks pays");
        assertLt(down3, down2);
    }

    /// The sentinel's two powers, through the SignerSet: a pause closes new mints while a redeem still commits, and a
    /// removal stops that signer's rounds at once. Neither unpauses nor adds a signer: the timelock does, and the
    /// redeem then fills.
    function test_theSentinelRemovesASignerAndPausesMintsThroughTheSignerSet() public {
        _open();
        bytes32 target = bytes32(uint256(uint160(address(m))));
        vm.prank(SENTINEL);
        core.signerSet.pause(IRegistry.Scope.Market, target);
        assertTrue(core.registry.paused(IRegistry.Scope.Market, target));
        vm.prank(alice);
        vm.expectRevert(IMarket.MintClosed.selector);
        m.commitMint{value: 0.05 ether}(UP, alice, address(0), address(0));
        _redeem(m, alice, UP, _shares(m, UP, alice) / 2);

        vm.prank(SENTINEL);
        core.signerSet.removeSigner(signer);
        assertFalse(core.signerSet.isSigner(signer));
        _postAloneFails(P, abi.encodeWithSelector(ISignerSet.BadSignatures.selector));
        vm.prank(SENTINEL);
        vm.expectRevert(abi.encodeWithSelector(ISignerSet.OnlyTimelock.selector, SENTINEL));
        core.signerSet.addSigner(signer);
        vm.prank(SENTINEL);
        vm.expectRevert(abi.encodeWithSelector(IRegistry.OnlyTimelock.selector, SENTINEL));
        core.registry.unpause(IRegistry.Scope.Market, target);

        _signerSetOp(abi.encodeCall(ISignerSet.addSigner, (signer)));
        uint256 before = alice.balance;
        _relayedRound(feed, P + 1e18, 1, 0);
        _exec(m);
        assertGt(alice.balance, before, "the redeem filled and paid");
    }

    /// With fewer active signers than the threshold, no round posts, whoever signs, until the timelock adds a signer or
    /// lowers it; a redeem still commits, and fills once rounds resume.
    function test_postingStopsWhenFewerActiveSignersThanTheThresholdRemain() public {
        _open();
        address b = vm.addr(KEY_B);
        Op[] memory ops = new Op[](2);
        ops[0] = _op(address(core.signerSet), abi.encodeCall(ISignerSet.addSigner, (b)));
        ops[1] = _op(address(core.signerSet), abi.encodeCall(ISignerSet.setThreshold, (2)));
        _govern(ops);
        assertEq(core.signerSet.threshold(), 2);
        _postBoth(P + 2e18);
        bytes memory tooFew = abi.encodeWithSelector(ISignerSet.TooFewSignatures.selector, uint256(1), uint256(2));
        _postAloneFails(P + 3e18, tooFew);

        vm.prank(SENTINEL);
        core.signerSet.removeSigner(b);
        assertEq(core.signerSet.activeCount(), 1, "one active signer under a threshold of 2");
        _postAloneFails(P + 3e18, tooFew);
        vm.expectRevert(ISignerSet.BadSignatures.selector);
        this.postBoth(P + 3e18);
        _redeem(m, bob, DOWN, _shares(m, DOWN, bob) / 2);

        _signerSetOp(abi.encodeCall(ISignerSet.setThreshold, (1)));
        uint256 before = bob.balance;
        _relayedRound(feed, P + 3e18, 1, 0);
        _exec(m);
        assertGt(bob.balance, before, "rounds resume and the redeem fills");
    }

    /// `_postBoth` as an external call, so a test can expect its revert.
    function postBoth(int256 answer) external {
        _postBoth(answer);
    }

    // ───────────────────────────── gas ─────────────────────────────

    /// A lone ticket on a quiet relayed market, each step as its own transaction on the deployed stack (the keeper's
    /// cost that sizes minMint, docs/params-elysium.md): the trader's commit of minMint, the round the keeper posts 61 s
    /// later, and the keeper's execute that fills it.
    /// forge-config: default.isolate = true
    function test_gasLoneTicket() public {
        vm.prank(alice);
        m.commitMint{value: LaunchConfig.MIN_MINT}(UP, alice, address(0), address(0));
        vm.snapshotGasLastCall("Relay", "loneTicket_commitMint_tx");
        _warp(61);
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 obs = uint32(block.timestamp);
        uint56 ref = ++postRef;
        bytes memory sig = _signPost(SIGNER_KEY, feed, P + 1e18, obs, ref, 0);
        vm.prank(keeper);
        feed.post(P + 1e18, obs, ref, 0, sig);
        vm.snapshotGasLastCall("Relay", "loneTicket_post_tx");
        vm.prank(keeper);
        IMarket.Progress memory pr = m.execute(64, keeper);
        vm.snapshotGasLastCall("Relay", "loneTicket_execute_tx");
        assertEq(pr.tickets, 1, "the ticket filled");
    }

    /// The same with a second mint, by another trader on the same side: what each further mint adds to the execute
    /// (docs/params-elysium.md).
    /// forge-config: default.isolate = true
    function test_gasTwoTickets() public {
        vm.prank(alice);
        m.commitMint{value: LaunchConfig.MIN_MINT}(UP, alice, address(0), address(0));
        vm.prank(bob);
        m.commitMint{value: LaunchConfig.MIN_MINT}(UP, bob, address(0), address(0));
        _warp(61);
        // casting to 'uint32' is safe for test timestamps
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 obs = uint32(block.timestamp);
        uint56 ref = ++postRef;
        bytes memory sig = _signPost(SIGNER_KEY, feed, P + 1e18, obs, ref, 0);
        vm.prank(keeper);
        feed.post(P + 1e18, obs, ref, 0, sig);
        vm.prank(keeper);
        IMarket.Progress memory pr = m.execute(64, keeper);
        vm.snapshotGasLastCall("Relay", "twoTickets_execute_tx");
        assertEq(pr.tickets, 2, "both tickets filled");
    }
}
