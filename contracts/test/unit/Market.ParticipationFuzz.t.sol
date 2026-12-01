// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ParticipationFixture} from "../utils/ParticipationFixture.sol";

/// V4-21's differential fuzz (I50; liveness-design §5.2, its LivenessBound PoC ported and widened). Each case runs one
/// ticket posted and withheld from the same state and checks that an outsider's result, the other side's pot and every
/// part of a later ticket's fee move by at most that ticket's own share. On the binary rule (a0cbbc9) the redeem and
/// mint cases fail within a few runs: a ticket crossing MIN_LIVE_SUPPLY switched a whole side's move on or off, and the
/// fee case: it moved a later ticket's whole funding share. Only the fixture and IMarket are used, so this file also
/// compiles against that tree.
contract MarketParticipationFuzzTest is ParticipationFixture {
    /// @dev The fewest UP units a redeem commit takes here: about 7e12 wei at UP's NAV, above minRedeem (5e12).
    uint256 internal constant MIN_TICKET = 2e6;

    function setUp() public {
        _setUpVF4();
    }

    /// The redeem: UP's supply in [M/4, 4M], split between vic (the outsider) and eve, whose ticket redeems all of hers;
    /// the next move to [650, 950]; with `moved`, eve's own target carries that move (candidate 1's segment: its hole
    /// must stay shut). vic's result moves by at most eve's own share of the move, plus her fee and forfeit.
    function testFuzz_outsiderDifferenceIsBoundedByTheTicket(uint256 total, uint256 split, int24 p2, bool moved)
        public
    {
        total = bound(total, MIN_LIVE / 4, 4 * MIN_LIVE);
        split = bound(split, 1, 999);
        p2 = int24(bound(int256(p2), 650, 950));
        _trimUp(total);
        uint256 o = total * split / 1000;
        if (o == 0) o = 1;
        _give(vic, o);
        uint256 a = _shares(m, UP, eve);
        uint256 aValue = _upVal(a);
        ParticipationFixture.Ticket memory k = _tk(eve, false, a, moved ? p2 : int24(800), p2, o);
        (World memory post, World memory hold) = _twoWorlds(k);
        uint256 gain = post.gain > hold.gain ? post.gain : hold.gain;
        uint256 bnd = a * gain / 1e36 + aValue / 20 + FEE + 1e9;
        assertLe(_gap(post.val, hold.val), bnd, "the outsider within the ticket's own share");
        assertTrue(_solvent(m));
    }

    /// The mirror: vic holds a UP side of [1, 2M] units (below the threshold, at it or above); eve's ticket is a UP mint
    /// of [minMint, 0.05 ETH]. vic's result and DOWN's pot move by at most the mint's own share of the move where it
    /// filled, plus its fee (DOWN: its gross too).
    function testFuzz_mirrorDifferenceIsBoundedByTheTicket(uint256 o, uint256 g, int24 p2) public {
        o = bound(o, 1, 2 * MIN_LIVE);
        g = bound(g, MIN_MINT, 0.05 ether);
        p2 = int24(bound(int256(p2), 650, 950));
        _trimUp(o);
        _give(vic, o);
        (World memory post, World memory hold) = _twoWorlds(_tk(eve, true, g, 800, p2, o));
        uint256 own = post.back * post.gain / 1e36 + g / 20 + 1e9;
        assertLe(_gap(post.val, hold.val), own, "vic within the mint's own share");
        assertLe(_gap(post.downPot, hold.downPot), own + g, "DOWN within the mint's own share, its gross included");
        assertTrue(_solvent(m));
    }

    /// Cross-side: eve's UP redeem crossing the threshold (UP in [M, 2M], all hers, the fill leaving it in (0, M)), and
    /// DOWN's holders as the outsiders. DOWN pays or receives for both the ticket's own units and UP's other holders'
    /// participation, and the change in the latter is itself at most the ticket's own share (Δρ ≤ t / (M + V) on at most
    /// M units), so DOWN's pot moves by at most twice eve's own share of the move, plus her fees and the later DOWN
    /// mint's fee parts that follow UP's participation.
    function testFuzz_crossSideDifferenceIsBoundedByTheTicket(uint256 total, uint256 left, int24 p2) public {
        total = bound(total, MIN_LIVE, 2 * MIN_LIVE);
        left = bound(left, 1, MIN_LIVE - 1 < total - MIN_TICKET ? MIN_LIVE - 1 : total - MIN_TICKET);
        p2 = int24(bound(int256(p2), 650, 950));
        _trimUp(total);
        uint256 a = total - left;
        uint256 aValue = _upVal(a);
        (World memory post, World memory hold) = _twoWorlds(_tk(eve, false, a, 800, p2, 0));
        uint256 gain = post.gain > hold.gain ? post.gain : hold.gain;
        uint256 bnd = 2 * (a * gain / 1e36) + aValue / 20 + FEE + 0.01 ether / 20 + 1e9;
        assertLe(_gap(post.downPot, hold.downPot), bnd, "DOWN within twice the ticket's own share");
    }

    /// Both sides below the threshold: DOWN trimmed to [M/4, M) and UP in [M/4, 2M], split between vic and eve's
    /// redeem. vic moves by at most eve's own share and DOWN's pot by at most twice it (as cross-side); the smaller
    /// side's participation scales every move.
    function testFuzz_bothSidesBelowDifferenceIsBoundedByTheTicket(uint256 total, uint256 split, uint256 d, int24 p2)
        public
    {
        total = bound(total, MIN_LIVE / 4, 2 * MIN_LIVE);
        split = bound(split, 1, 999);
        d = bound(d, MIN_LIVE / 4, MIN_LIVE - 1);
        p2 = int24(bound(int256(p2), 650, 950));
        _trimUp(total);
        vm.warp(block.timestamp + 10);
        _redeemV4(m, dave, DOWN, _shares(m, DOWN, dave) - d);
        _postTarget(oracle, block.timestamp, 800);
        _exec(m);
        require(m.state().downSupply == d, "DOWN trimmed");
        uint256 o = total * split / 1000;
        if (o == 0) o = 1;
        _give(vic, o);
        uint256 a = _shares(m, UP, eve);
        uint256 aValue = _upVal(a);
        (World memory post, World memory hold) = _twoWorlds(_tk(eve, false, a, 800, p2, o));
        uint256 gain = post.gain > hold.gain ? post.gain : hold.gain;
        uint256 own = a * gain / 1e36;
        uint256 fees = aValue / 20 + FEE + 0.01 ether / 20 + 1e9;
        assertLe(_gap(post.val, hold.val), own + fees, "vic within the ticket's own share");
        assertLe(_gap(post.downPot, hold.downPot), 2 * own + fees, "DOWN within twice the ticket's own share");
        assertTrue(_solvent(m));
    }

    /// Decision 2: eve's redeem crosses MIN_LIVE_SUPPLY (UP in [M, 2M], its fill leaving (0, M)) with no move, and a
    /// later ticket settles right after: carol's DOWN mint (its funding share to UP, the smaller pot), carol's UP mint
    /// (its own cut kept at UP's participation, its price after the holders' part) or dave's DOWN redeem (its funding
    /// share to UP). Each part of the later ticket's fee moves by at most mech × Δunits / (M + V): the units the
    /// crossing ticket leaves in UP in one world and not the other (plus the later UP mint's own share drift).
    function testFuzz_feeRoutingIsBoundedByTheTicket(uint256 total, uint256 left, uint8 kind, uint256 amt) public {
        total = bound(total, MIN_LIVE, 2 * MIN_LIVE);
        left = bound(left, 1, MIN_LIVE - 1 < total - MIN_TICKET ? MIN_LIVE - 1 : total - MIN_TICKET);
        _trimUp(total);
        ParticipationFixture.Ticket memory k = _tk(eve, false, total - left, 800, 800, 0);
        k.later = uint8(bound(kind, 0, 2));
        if (k.later == LATER_DOWN_REDEEM) k.laterAmt = _shares(m, DOWN, dave) * bound(amt, 1, 100) / 1000;
        else k.laterAmt = bound(amt, MIN_MINT, 1 ether);
        (World memory post, World memory hold) = _twoWorlds(k);
        bool upMint = k.later == LATER_UP_MINT;
        uint256 uh = hold.upSupply - (upMint ? hold.laterShares : 0);
        uint256 up = post.upSupply - (upMint ? post.laterShares : 0);
        uint256 drift = upMint ? _gap(post.laterShares, hold.laterShares) : 0;
        _assertPartsWithin(post.fees, hold.fees, uh - up + drift);
    }

    /// Ticket `k` posted and withheld from the same state.
    function _twoWorlds(ParticipationFixture.Ticket memory k) internal returns (World memory post, World memory hold) {
        uint256 snap = vm.snapshotState();
        post = _world(k, true);
        vm.revertToState(snap);
        hold = _world(k, false);
    }
}
