// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FeeMath} from "../../src/core/lib/FeeMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {IV4PoolOracle, IV4StateRoots, PoolKey} from "../../src/interfaces/IV4.sol";
import {L2Chain} from "../utils/L2Chain.sol";
import {V4Kit} from "../utils/V4Kit.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// C3 attack suite (core.md §4.6, §5, threats T1, T2, T6; the review scenarios): an atomic push never reaches a reading
/// (the second being executed cannot be proven); a push held across the end of c + 1 is paid (play); missing proofs
/// change nothing for 30 s, then refund per ticket with the forfeit, and silence freezes; junk posts change no fill;
/// nobody profits from another ticket's loss; a burn cannot be timed to one's own fill; the cherry-pick branch loses on
/// average where §5.2's table says, against the Market's real fee and forfeit.
contract V4AttacksTest is V4MarketFixture {
    address internal oracle;
    IMarketApi internal m;
    PoolKey internal key;

    function setUp() public {
        _deployV4();
        L2Chain.install(20_000_000);
        key = PoolKey(address(0), address(0xC0FFEE01), 0, 200, address(0));
        oracle = roots.deployPoolOracle(key);
        m = _listV4(oracle, FEE, 1000);
        _openBothV4(m, 1 ether, 1000);
    }

    /// T1: a push and its revert inside one second never reach a reading. Proving second s needs the header of the
    /// first block after it and that block's hash: in second s the block being executed has no hash yet
    /// (HashUnavailable), and a child stamped after now is refused (NotLastOfSecond).
    function test_T1_theCurrentSecondCannotBeProven() public {
        uint32 s = uint32(block.timestamp);
        uint256 cur = L2Chain.blockNumber();
        (bytes32 sr, bytes[] memory sp) =
            V4Kit.storageTrie(V4Kit.slot0Slot(V4Kit.idOf(key)), V4Kit.slot0Word(2 ** 96, 5000, 0, 0));
        (bytes32 stateRoot, bytes[] memory ap) = V4Kit.accountTrie(PM, sr);
        sp;
        // second s itself: its child would be stamped after now
        bytes memory hB = V4Kit.header(bytes32(uint256(1)), stateRoot, cur - 1, s);
        bytes memory hN = V4Kit.header(keccak256(hB), bytes32(0), cur, uint256(s) + 1);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.NotLastOfSecond.selector, s, uint256(s), uint256(s) + 1));
        roots.postRoot(IV4StateRoots.RootProof(s, hB, hN, ap));
        // second s - 1, closed by the block being executed (stamped s): that block has no hash yet
        hB = V4Kit.header(bytes32(uint256(1)), stateRoot, cur - 1, uint256(s) - 1);
        hN = V4Kit.header(keccak256(hB), bytes32(0), cur, s);
        vm.expectRevert(abi.encodeWithSelector(IV4StateRoots.HashUnavailable.selector, cur));
        roots.postRoot(IV4StateRoots.RootProof(s - 1, hB, hN, ap));
    }

    /// T2 (play): a push held across the end of c + 1 is the fill's reading.
    function test_T2_aHeldPushAcrossTheTargetIsPaid() public {
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(c + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 target = uint32(c + 1);
        V4Kit.Second memory s =
            V4Kit.second(PM, V4Kit.idOf(key), V4Kit.slot0Word(2 ** 96, -3000, 0, 0), target, L2Chain.blockNumber() - 5);
        IV4PoolOracle(oracle).postWithRoot(s.root, s.slot0Proof, address(0));
        _exec(m);
        assertEq(m.state().lastTickWad, -3000e18);
    }

    /// T6: 30 s without proofs leaves every pot and ticket as it was; a later reading after the window refunds each
    /// waiting ticket on its own (with the forfeit); with no reading at all, MAX_WAIT freezes Silent.
    function test_T6_missingProofs() public {
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.1 ether);
        _redeemV4(m, alice, UP, 1e15);
        IMarket.State memory s0 = m.state();
        vm.warp(c + 30);
        _exec(m);
        IMarket.State memory s1 = m.state();
        assertEq(s1.upPot, s0.upPot);
        assertEq(s1.downPot, s0.downPot);
        assertEq(s1.head, s0.head);
        vm.warp(c + 15 minutes);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        IMarket.Progress memory p = _exec(m);
        assertEq(p.tickets, 2, "both refunded, each on its own");
        _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(block.timestamp + 7 days);
        _exec(m);
        assertEq(uint8(m.status()), uint8(IMarket.Status.Frozen));
    }

    /// Junk posts: posts for every second around a ticket, for seconds nobody needs and for other pools change no
    /// fill: the ticket fills at its own second's reading.
    function test_junkPostsChangeNoFill() public {
        address other = roots.deployPoolOracle(PoolKey(address(0), address(0xBADC0), 0, 200, address(0)));
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(c + 60);
        // forge-lint: disable-next-line(unsafe-typecast)
        for (uint32 t = uint32(c - 50); t < c + 59; ++t) {
            if (t == c + 1) continue;
            // forge-lint: disable-next-line(unsafe-typecast)
            _post(oracle, t, int24(int256(uint256(t) % 3000)));
            _post(other, t, -5000);
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 1), 1234);
        vm.warp(c + 63); // the junk's newest second is now too old to apply idle after the fill
        _exec(m);
        IMarket.State memory st = m.state();
        assertEq(st.lastTime, c + 1);
        assertEq(st.lastTickWad, 1234e18);
    }

    /// Nobody profits from another ticket's loss: a griefer who posts later readings to make carol's target Lost gets
    /// nothing (no owed, no bounty for the refund), and the counterparties' pots and NAVs do not rise.
    function test_nobodyProfitsFromAnotherTicketsLoss() public {
        address griefer = makeAddr("griefer");
        uint256 c = block.timestamp;
        _mintV4(m, carol, UP, 0.1 ether);
        vm.warp(c + 130);
        _postBy(oracle, uint32(block.timestamp - 1), 1000, griefer);
        uint256 navDown = m.nav(DOWN);
        IMarket.State memory s0 = m.state();
        vm.prank(griefer);
        m.execute(1, griefer);
        assertEq(m.owed(griefer), 0, "no fee, no bounty");
        IMarket.State memory s1 = m.state();
        assertEq(s1.downPot, s0.downPot);
        assertEq(m.nav(DOWN), navDown);
        assertGt(s1.accruedBurn, s0.accruedBurn, "only burn gains");
    }

    /// A burn cannot be timed to one's own fill: a ticket fills at the reading of its commit second plus one, which
    /// the commit fixes; whether a burn lands before or after that second is public (burn windows), so the fill is
    /// the same whoever executes when. Two schedules of the same posts and one fill time give the same shares.
    function test_aBurnCannotBeTimedToOnesOwnFill() public {
        uint256 c = block.timestamp;
        uint256 id = _mintV4(m, carol, UP, 0.1 ether);
        uint256 snap = vm.snapshotState();
        vm.warp(c + 3);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 1), 900); // the burn landed before the end of c + 1: its move is in the reading
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 2), 800);
        _exec(m);
        uint256 a = _shares(m, UP, carol);
        vm.revertToState(snap);
        vm.warp(c + 100);
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 2), 800); // a later burn reading posted first, and a late execute
        // forge-lint: disable-next-line(unsafe-typecast)
        _post(oracle, uint32(c + 1), 900);
        vm.warp(c + 119);
        _exec(m);
        assertEq(_shares(m, UP, carol), a);
        (, bool pending) = m.ticket(id);
        assertFalse(pending);
    }

    /// The cherry-pick branch (§5.2) against the Market's real fee and forfeit: with fill P&L G ~ N(-4%, σ) per stake
    /// and the drop costing c = (proofFee + 2% of the stake) / stake, the branch's value E[max(G, -c)] turns positive
    /// only above σ*. A Monte Carlo (1,000 Irwin-Hall normal paths per σ) finds σ* within 2 points of the table for the
    /// 0.001, 0.01 and 0.1 ETH tickets: about 21%, 9% and 7%.
    function test_cherryPickBreakEvenMatchesTheTable() public {
        uint256[3] memory stakes = [uint256(0.001 ether), 0.01 ether, 0.1 ether];
        uint256[3] memory tableSigma = [uint256(21), 9, 7];
        for (uint256 i; i < 3; ++i) {
            uint256 x = stakes[i];
            // c from a real Lost settlement: the refund pushed back, measured
            uint256 cWad = _dropCostWad(x);
            // G's mean: the Market's round-trip fee, -4% (FeeMath.feeOf on the gross)
            int256 muWad = -int256(FeeMath.feeOf(1e18));
            uint256 sigmaStar;
            for (uint256 sig = 1; sig < 30; ++sig) {
                if (_branchValueWad(muWad, sig * 1e16, cWad) > 0) {
                    sigmaStar = sig;
                    break;
                }
            }
            assertApproxEqAbs(sigmaStar, tableSigma[i], 2, "sigma* (%)");
        }
    }

    /// The drop's cost per stake, in wad, from a real Lost mint on this market.
    function _dropCostWad(uint256 x) internal returns (uint256) {
        uint256 c = block.timestamp;
        uint256 bal = carol.balance;
        _mintV4(m, carol, UP, x);
        vm.warp(c + 130);
        _post(oracle, uint32(block.timestamp - 1), 1000);
        _exec(m);
        vm.warp(block.timestamp + 7 hours); // the next loss starts a new run
        return (bal - carol.balance) * 1e18 / x;
    }

    /// E[max(G, -c)] over 1,000 paths, G = mu + sigma · Z, Z from 12 uniforms less 6 (a 64-bit LCG; the same paths
    /// for every sigma, so the scan is monotone).
    function _branchValueWad(int256 mu, uint256 sigma, uint256 c) internal pure returns (int256 sum) {
        uint64 seed = 42;
        for (uint256 n; n < 1_000; ++n) {
            int256 z;
            for (uint256 k; k < 12; ++k) {
                unchecked {
                    seed = seed * 6_364_136_223_846_793_005 + 1_442_695_040_888_963_407;
                }
                z += int256(uint256(seed >> 11) * 1e18 >> 53);
            }
            z -= 6e18;
            // forge-lint: disable-next-line(unsafe-typecast)
            int256 g = mu + int256(sigma) * z / 1e18;
            // forge-lint: disable-next-line(unsafe-typecast)
            sum += g > -int256(c) ? g : -int256(c);
        }
        sum /= 1_000;
    }
}
