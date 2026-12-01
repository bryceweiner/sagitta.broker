// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {KeepMath} from "../../src/core/lib/KeepMath.sol";
import {NavMath} from "../../src/core/lib/NavMath.sol";
import {SettleMath} from "../../src/core/lib/SettleMath.sol";
import {IMarket} from "../../src/interfaces/IMarket.sol";
import {ISideToken} from "../../src/interfaces/ISideToken.sol";
import {IV4PoolOracle} from "../../src/interfaces/IV4.sol";
import {MockRegistry} from "../mocks/MockRegistry.sol";
import {V4MarketFixture} from "../utils/V4MarketFixture.sol";
import {V4Kit} from "../utils/V4Kit.sol";
import {IMarketApi} from "../../src/interfaces/IMarketApi.sol";

/// Drives two V4 markets on one real V4PoolOracle clone (the C3a review's wider handler, lens B): commits (mints and
/// redeems paying the fee, each with a random refundTo, mints with a referrer), Frozen commits, posts of random seconds by
/// random posters (a rejected one included) in any order, honest posting of every due target and of the retire
/// barrier's, or of a chosen subset of them at prices of their own (the rest withheld: a sole poster choosing which
/// targets apply, VF1-4), withheld targets, warps across the proof window, GAP and days, retire (and so re-latches), pokes, claims
/// and collectFees, executes with random budgets (some with the side tokens refusing, so redeems, Lost ones included,
/// are quarantined, then reclaimed), and a loss run built over a real week of long warps (losses at most
/// 5 h apart, with tickets behind the withheld ones), so loss-run freezes, ForcedLost redeems and the freeze's drain
/// are reached. I50 actions trim a side to [MIN_LIVE_SUPPLY / 2, 2 · MIN_LIVE_SUPPLY] at a known price, commit kill
/// switches (a redeem whose fill would leave its side in (0, MIN_LIVE_SUPPLY)) and revival switches (a mint whose fill
/// takes a side from below MIN_LIVE_SUPPLY to it), which the chosen-subset posting then fills or lets go Lost. C9 adds
/// epoch rolls (`brink` raises a side's supply at a fixed pot so that mints above a fuzzed size roll it, and `bigMint`
/// commits one that does), `convert` of a closed epoch's tokens, old-epoch redeems (`redeemOld`) and donations. Every
/// commit and donation may revert only with the Market's guards; no advance reverts.
///
/// Ghosts check, at each advance, from its logs and the state before it:
/// - I39: a Normal fill of a ticket not waiting on the retire barrier is the reading of its commit second plus one;
/// - I41: a second's status never leaves Ready or Lost;
/// - I49, both ways and exact: a settled ticket forfeits iff its own target is Lost (Frozen commits, post-latch tickets
///   and tickets committed after a loss-run freeze fell due have no target of their own); a mint gives exactly
///   ceil(2% of its gross) plus its fee and gets the rest back; a redeem, Lost or ForcedLost (VF1-1), gives exactly
///   exactly ceil(2% of its shares) (V4-21: VF3-1's cap is retired), redeemed at the NAV the market had right then
///   (replayed through the advance's own events), and gets the rest back, and is never Executed; a ForcedLost
///   settlement (Refunded Unmatured) only once a freeze is due, of a ticket committed by then, and a Lost one
///   (ReadingLost) never once it was due; every refund goes to the ticket's refundTo;
/// - I50, participation: every Rebalanced pays exactly ρ(min supply) × lossPayment(loser's pot, keepWad(L, |du|), DUST)
///   on the replayed book, rounded down, and moves the pots by it; nothing while a side is empty; the virtual pair's
///   share of the winner's gain is at most V / (MIN_LIVE_SUPPLY + V) of the full lossPayment; and every crossing of
///   MIN_LIVE_SUPPLY in the replayed supplies, by a fill or a slice, emits exactly one SideLive (and nothing else does);
/// - I51, the funding ramp (V4-22): every FeesAccrued of a fill equals SettleMath's settlement of that ticket on the
///   replayed book right before it, every part exactly (the funding share is the ramp's at participation);
/// - VF1-4, the frozen NAV: a Forced redeem (unmatured at the freeze, a ticket committed after the due moment
///   included) pays exactly the frozen redeem of its shares on the book right then, never more;
/// - proof fees: each ProofFeesPaid pays tickets · proofFee, plus, for the retire barrier's reading only, one proof fee
///   from burn (exactly one when the burn share held one); the sums per poster equal its Prover credits, and the honest
///   poster's owed plus claims equal them;
/// - the reading clocks, and collectFees keeping one proof fee back until Frozen;
/// - C9, a freeze needs a real run of losses: each advance that records a loss is replayed into a ghost run (a loss
///   more than GAP after the last starts one at its block time), the market's runStart is that ghost's start, and a
///   loss-run freeze falls due only after at least 29 losses at most GAP apart across MAX_WAIT; every other Silent
///   freeze needs a barrier that had waited MAX_WAIT before the advance;
/// - convert moves no ETH, no supply and no liability and mints what previewConvert said; a donation adds exactly its
///   value to its pot and to the liabilities.
contract V4Handler is Test {
    /// A settlement's fee parts, as FeesAccrued reports them.
    struct FeeParts {
        uint256 fee;
        uint256 toOwn;
        uint256 toOther;
        uint256 burn;
        uint256 bounty;
        uint256 referrer;
        uint256 mechToBurn;
    }

    struct Tk {
        uint40 ct;
        uint8 kind;
        uint8 side;
        bool feePaid;
        uint256 amount;
        address refundTo;
        uint32 epoch;
    }

    uint256 internal constant MAX_WAIT = 7 days;
    uint256 internal constant GAP = 21_600;
    /// @dev A loss-run freeze needs losses at most GAP apart across MAX_WAIT: 1 + ceil(MAX_WAIT / GAP).
    uint256 internal constant RUN_LOSSES = 29;
    uint256 internal constant MAX_SUPPLY = 1 << 127;
    uint256 internal constant V = 1e9;
    uint256 internal constant A = 1e9;
    uint256 internal constant DUST = 1e9;
    uint256 internal constant MIN_LIVE = 1e12;

    IMarketApi[2] public markets;
    address public oracle;
    address[3] internal actors;
    address public keeper;
    /// @dev Posts only: never trades, executes or refers, so its owed balance is its proof fees alone.
    address public honest;
    address[4] internal posters;
    MockRegistry internal reg;

    mapping(address => mapping(uint256 => Tk)) internal tk;
    mapping(uint32 => uint8) internal statusSeen;
    uint32 internal firstSecond;

    /// @dev market => poster => sum of ProofFeesPaid.amount to it (accepted posters), and of its Prover credits.
    mapping(address => mapping(address => uint256)) public feesPaidTo;
    mapping(address => mapping(address => uint256)) public proverCredits;
    mapping(address => uint256) public honestClaimed;
    /// @dev Every wei collectFees sent to the BurnVault from these markets (BurnFlowInvariants follows it there).
    uint256 public collected;
    /// @dev market => quarantined redeems awaiting reclaim.
    mapping(address => uint256[]) internal stuck;

    uint256 public badFill;
    uint256 public badStatus;
    uint256 public badForfeit;
    uint256 public badAmount;
    uint256 public badFee;
    uint256 public badClock;
    uint256 public badReserve;
    uint256 public badFrozenNav;
    uint256 public badLive;
    uint256 public badPaid;
    uint256 public emptyPaid;
    uint256 public strand;
    uint256 public badSideLive;
    uint256 public badFunding;
    uint256 public badRun;
    uint256 public badConvert;
    uint256 public badDonate;

    /// @dev C9's ghost run per market: its start, its latest loss and how many distinct loss seconds it holds.
    mapping(address => uint256) internal runStartOf;
    mapping(address => uint256) internal runLastOf;
    mapping(address => uint256) internal runLossesOf;
    /// @dev The market froze Silent with no loss-run freeze due: every later settlement is Forced, forfeit-free, its
    ///      target Lost or not (C9: a barrier found Lost after MAX_WAIT freezes as a Pending one does).
    mapping(address => bool) internal silentFrozen;

    uint256 public fills;
    uint256 public forfeits;
    uint256 public lostMints;
    uint256 public lostRedeems;
    uint256 public forcedLostRedeems;
    uint256 public subThresholdSlices;
    uint256 public subThresholdMoves;
    uint256 public killSwitches;
    uint256 public revivals;
    uint256 public crossingsDown;
    uint256 public crossingsUp;
    uint256 public rolls;
    uint256 public oldEpochSlices;
    uint256 public forcedRedeems;
    uint256 public subsetPosts;
    uint256 public lossFreezes;
    uint256 public retiredFreezes;
    uint256 public relatches;
    uint256 public barrierFees;
    uint256 public frozenCommits;
    uint256 public quarantines;
    uint256 public lostQuarantines;
    uint256 public posts;
    uint256 public rampFills;
    uint256 public rampRedeems;
    uint256 public brinks;
    uint256 public bigMints;
    uint256 public converts;
    uint256 public oldRedeems;
    uint256 public donations;
    uint256 public lossesSeen;
    uint256 public realRuns;
    uint256 public silentFreezes;

    constructor(
        IMarketApi a,
        IMarketApi b,
        address oracle_,
        address[3] memory eoas,
        address keeper_,
        address honest_,
        MockRegistry r
    ) {
        markets = [a, b];
        oracle = oracle_;
        actors = eoas;
        keeper = keeper_;
        honest = honest_;
        // the first market is a rejected poster for itself (an accepted one for the other)
        posters = [eoas[0], keeper_, address(a), honest_];
        reg = r;
        firstSecond = uint32(block.timestamp);
    }

    function _m(uint256 seed) internal view returns (IMarketApi) {
        return markets[seed % 2];
    }

    function _fee(IMarketApi m) internal view returns (uint256) {
        return m.status() == IMarket.Status.Frozen ? 0 : m.config().proofFee;
    }

    function _rt(uint256 seed) internal view returns (address) {
        return (seed >> 20) & 1 == 0 ? address(0) : actors[(seed >> 24) % 3];
    }

    function _record(IMarketApi m, uint256 id) internal {
        (IMarket.Ticket memory t,) = m.ticket(id);
        tk[address(m)][id] = Tk(t.commitTime, uint8(t.kind), uint8(t.side), t.feePaid, t.amount, t.refundTo, t.epoch);
        if (!t.feePaid) ++frozenCommits;
    }

    // ───────────────────────────── commits ─────────────────────────────

    function mint(uint256 seed, uint256 gross) external {
        _mint(_m(seed), actors[(seed >> 8) % 3], bound(gross, 1e15, 0.5 ether), seed);
    }

    function _mint(IMarketApi m, address who, uint256 gross, uint256 seed) internal returns (bool) {
        if (m.status() != IMarket.Status.Active) return false;
        uint256 v = gross + _fee(m);
        vm.deal(who, who.balance + v);
        address ref = (seed >> 28) & 3 == 0 ? actors[(seed >> 30) % 3] : address(0);
        vm.prank(who);
        uint256 id =
            m.commitMint{value: v}(seed >> 16 & 1 == 0 ? IMarket.Side.Up : IMarket.Side.Down, who, ref, _rt(seed));
        _record(m, id);
        return true;
    }

    function redeem(uint256 seed, uint256 frac) external {
        _redeem(_m(seed), actors[(seed >> 8) % 3], bound(frac, 1, 100), seed);
    }

    function _redeem(IMarketApi m, address who, uint256 pct, uint256 seed) internal returns (bool) {
        IMarket.Side side = seed >> 16 & 1 == 0 ? IMarket.Side.Up : IMarket.Side.Down;
        (, address t) = m.epoch(side);
        (bool ok, bytes memory r) = t.staticcall(abi.encodeWithSignature("balanceOf(address)", who));
        uint256 bal = ok ? abi.decode(r, (uint256)) : 0;
        uint256 sh = bal * pct / 100;
        if (sh == 0) return false;
        if (m.status() != IMarket.Status.Frozen && m.previewRedeem(side, sh).gross < 5e12) return false;
        uint256 fee = _fee(m);
        vm.deal(who, who.balance + fee);
        vm.prank(who);
        // an Active commit's sync may apply an idle reading that crushes the side first: then BelowMinimum, its only
        // refusal
        try m.commitRedeem{value: fee}(side, sh, who, _rt(seed)) returns (uint256 id) {
            _record(m, id);
            return true;
        } catch (bytes memory err) {
            // forge-lint: disable-next-line(unsafe-typecast)
            require(bytes4(err) == IMarket.BelowMinimum.selector, "a redeem commit refused otherwise");
            return false;
        }
    }

    // ───────────────────────────── posts ─────────────────────────────

    function _inject(uint256 tau, int24 tick, address poster) internal {
        if (tau >= block.timestamp || block.timestamp >= tau + 120) return;
        // forge-lint: disable-next-line(unsafe-typecast)
        V4Kit.inject(oracle, uint32(tau), tick, uint160(2 ** 96 + uint256(uint24(tick))), poster);
        ++posts;
    }

    /// A post of some recent second (1-130 s back), maybe one a ticket waits on, by one of four posters.
    function post(uint256 seed, int24 tick) external {
        uint256 back = 1 + seed % 130;
        if (block.timestamp <= back) return;
        _inject(block.timestamp - back, int24(bound(tick, -5000, 5000)), posters[(seed >> 8) % 4]);
    }

    /// The honest prover posts the target of every queued ticket and of the barrier past the due prefix (the retire
    /// barrier's, latched or re-latched, in Sunset) while it is still provable. With a nonzero `mask` it posts only the
    /// chosen subset (bit k: the k-th queued ticket's target; bit 24: the barrier's), each at a price of its own, and
    /// withholds the rest: a sole poster choosing which targets apply and so which sets a due freeze's NAV (VF1-2).
    function postTargets(int24 tick, uint256 mask) external {
        tick = int24(bound(tick, -5000, 5000));
        if (mask != 0) ++subsetPosts;
        for (uint256 i; i < 2; ++i) {
            IMarketApi m = markets[i];
            if (m.status() == IMarket.Status.Frozen) continue;
            (uint64 h, uint64 tl) = m.queue();
            for (uint256 id = h; id < tl && id < h + 24; ++id) {
                if (mask != 0 && (mask >> (id - h)) & 1 == 0) continue;
                _inject(uint256(tk[address(m)][id].ct) + 1, _tickFor(tick, mask, id), honest);
            }
            uint256 b = m.needsWork().barrier;
            if (b != 0 && (mask == 0 || (mask >> 24) & 1 == 1)) _inject(b + 1, _tickFor(tick, mask, b), honest);
        }
    }

    /// `tick` for every target when posting all; a price of its own per target (within 300 ticks) for a subset.
    function _tickFor(int24 tick, uint256 mask, uint256 salt) internal pure returns (int24) {
        if (mask == 0) return tick;
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 d = int256(uint256(keccak256(abi.encode(mask, salt))) % 601) - 300;
        // forge-lint: disable-next-line(unsafe-typecast)
        return int24(int256(tick) + d);
    }

    // ───────────────────────────── lifecycle and time ─────────────────────────────

    function retire(uint256 seed) external {
        IMarketApi m = _m(seed);
        if (m.status() != IMarket.Status.Active) return;
        reg.setRetired(address(m), true);
        m.retire();
    }

    function warp(uint256 dt) external {
        uint256 r = dt % 10;
        dt = r < 6 ? bound(dt, 1, 30) : r < 9 ? bound(dt, 100, 400) : bound(dt, 1 hours, 8 hours);
        vm.warp(block.timestamp + dt);
    }

    /// A loss run over a real week: every 3-5 h one small ticket whose target nobody posts (a later reading is posted
    /// 125 s on), and a second ticket a few seconds behind it whose target the honest prover posts half the time. Losses
    /// stay within GAP, so the run reaches MAX_WAIT and its freeze falls due with tickets behind the Lost one.
    function lossRun(uint256 seed) external {
        IMarketApi m = _m(seed);
        for (uint256 k; k < 60 && m.status() != IMarket.Status.Frozen; ++k) {
            seed = uint256(keccak256(abi.encode(seed, k)));
            vm.warp(block.timestamp + 3 hours + seed % 2 hours);
            uint256 t = block.timestamp;
            _small(m, actors[seed % 3], seed);
            vm.warp(t + 2 + (seed >> 8) % 60);
            uint256 t2 = block.timestamp;
            bool second = _small(m, actors[(seed >> 16) % 3], seed >> 24);
            vm.warp(t + 125);
            // forge-lint: disable-next-line(unsafe-typecast)
            int24 tick = int24(int256((seed >> 40) % 2000)) - 1000;
            if (second && (seed >> 32) & 1 == 0) _inject(t2 + 1, tick, honest);
            _inject(block.timestamp - 1, tick + 7, posters[(seed >> 48) % 4]);
            _run(m, 16, false);
            if (m.status() != IMarket.Status.Frozen) {
                // the second ticket's window closes: its target is applied or Lost
                vm.warp(t2 + 122);
                _run(m, 16, false);
            }
        }
    }

    /// A small commit: half the time (always once mints are closed) 1-5% of a side the actor holds, else a 0.001 ETH
    /// mint while Active.
    function _small(IMarketApi m, address who, uint256 seed) internal returns (bool) {
        if (seed & 1 == 0 || m.status() != IMarket.Status.Active) {
            if (_redeem(m, who, 1 + seed % 5, seed) || _redeem(m, who, 1 + seed % 5, seed ^ (1 << 16))) return true;
        }
        return _mint(m, who, 0.001 ether, seed);
    }

    // ───────────────────────────── I50: around MIN_LIVE_SUPPLY ─────────────────────────────

    function _side(uint256 seed) internal pure returns (IMarket.Side) {
        return seed >> 16 & 1 == 0 ? IMarket.Side.Up : IMarket.Side.Down;
    }

    function _supplyOf(IMarketApi m, IMarket.Side side) internal view returns (uint256) {
        IMarket.State memory st = m.state();
        return side == IMarket.Side.Up ? st.upSupply : st.downSupply;
    }

    /// Trims a side to [MIN_LIVE_SUPPLY / 2, 2 · MIN_LIVE_SUPPLY] units at a known price: its holders redeem down to it,
    /// and the honest prover posts every queued target at the last applied tick (no move).
    function nearThreshold(uint256 seed, uint256 target) external {
        IMarketApi m = _m(seed);
        if (m.status() != IMarket.Status.Active) return;
        IMarket.Side side = _side(seed);
        uint256 sup = _supplyOf(m, side);
        target = bound(target, MIN_LIVE / 2, 2 * MIN_LIVE);
        if (sup <= target) return;
        uint256 need = sup - target;
        (, address tok) = m.epoch(side);
        bool any;
        for (uint256 i; i < 3 && need > 0; ++i) {
            uint256 sh = ISideToken(tok).balanceOf(actors[i]);
            if (sh > need) sh = need;
            if (sh == 0 || m.previewRedeem(side, sh).gross < 5e12) continue;
            if (_commitRedeem(m, actors[i], side, sh, seed >> i)) (need, any) = (need - sh, true);
        }
        if (!any) return;
        vm.warp(block.timestamp + 2);
        // forge-lint: disable-next-line(unsafe-typecast)
        int24 last = int24(m.state().lastTickWad / 1e18);
        (uint64 h, uint64 tl) = m.queue();
        for (uint256 id = h; id < tl && id < h + 24; ++id) {
            _inject(uint256(tk[address(m)][id].ct) + 1, last, honest);
        }
        _run(m, 16, false);
    }

    /// VF4-1's kill switch: the largest holder of a side at or above MIN_LIVE_SUPPLY commits a redeem whose fill would
    /// leave the side in (0, MIN_LIVE_SUPPLY). Posting (postTargets, chosen subsets) then fills it or lets it go Lost.
    function killSwitch(uint256 seed, uint256 r) external {
        IMarketApi m = _m(seed);
        if (m.status() == IMarket.Status.Frozen) return;
        IMarket.Side side = _side(seed);
        uint256 sup = _supplyOf(m, side);
        if (sup < MIN_LIVE) return;
        (address who, uint256 bal) = _largestHolder(m, side);
        uint256 lo = sup - MIN_LIVE + 1;
        uint256 hi = bal < sup - 1 ? bal : sup - 1;
        if (bal < lo || hi < lo) return;
        uint256 sh = bound(r, lo, hi);
        if (m.status() == IMarket.Status.Active && m.previewRedeem(side, sh).gross < 5e12) return;
        if (_commitRedeem(m, who, side, sh, seed)) ++killSwitches;
    }

    function _largestHolder(IMarketApi m, IMarket.Side side) internal view returns (address who, uint256 bal) {
        (, address tok) = m.epoch(side);
        for (uint256 i; i < 3; ++i) {
            uint256 b = ISideToken(tok).balanceOf(actors[i]);
            if (b > bal || i == 0) (who, bal) = (actors[i], b);
        }
    }

    /// A redeem commit paying the fee; BelowMinimum (an idle reading in the commit's sync crushed the side) is its only
    /// refusal.
    function _commitRedeem(IMarketApi m, address who, IMarket.Side side, uint256 sh, uint256 seed)
        internal
        returns (bool)
    {
        uint256 fee = _fee(m);
        vm.deal(who, who.balance + fee);
        vm.prank(who);
        try m.commitRedeem{value: fee}(side, sh, who, _rt(seed)) returns (uint256 id) {
            _record(m, id);
            return true;
        } catch (bytes memory err) {
            // forge-lint: disable-next-line(unsafe-typecast)
            require(bytes4(err) == IMarket.BelowMinimum.selector, "a redeem commit refused otherwise");
            return false;
        }
    }

    /// The mint mirror: a mint into a side in (0, MIN_LIVE_SUPPLY) sized so its fill reaches MIN_LIVE_SUPPLY at the
    /// current NAV (with a margin), at most 50 ETH.
    function reviveSwitch(uint256 seed, uint256 extra) external {
        IMarketApi m = _m(seed);
        if (m.status() != IMarket.Status.Active) return;
        IMarket.Side side = _side(seed);
        uint256 sup = _supplyOf(m, side);
        if (sup == 0 || sup >= MIN_LIVE) return;
        IMarket.State memory st = m.state();
        uint256 pot = side == IMarket.Side.Up ? st.upPot : st.downPot;
        uint256 net = (MIN_LIVE - sup) * (pot + A) / (sup + V) + 1;
        uint256 gross = net * 10_000 / 9_000 + 1e15 + bound(extra, 0, 1e15);
        if (gross > 50 ether) return;
        if (_mint(m, actors[(seed >> 8) % 3], gross, seed)) ++revivals;
    }

    // ───────────────────────────── C9: epochs and donations ─────────────────────────────

    /// The side's supply raised at a fixed pot (a crushed NAV, as long two-sided play leaves it; core.md §5.12) so that
    /// a mint of about `thr` gross or more rolls it, the new units minted to an actor in the current epoch's token so I3
    /// holds. Any later mint above the threshold, a handler mint or `bigMint` (committed here with `andMint`), rolls the
    /// side at its fill.
    function brink(uint256 seed, uint256 thr, bool andMint) external {
        IMarketApi m = _m(seed);
        if (m.status() == IMarket.Status.Frozen) return;
        IMarket.Side side = _side(seed);
        bytes32 slot = bytes32(uint256(uint8(side)) * 2);
        uint256 w = uint256(vm.load(address(m), slot));
        (uint256 supply, uint256 target) = _brinkTarget(w, thr);
        if (target == 0) return;
        (, address token) = m.epoch(side);
        vm.prank(address(m));
        ISideToken(token).mint(actors[(seed >> 8) % 3], target - supply);
        vm.store(address(m), slot, bytes32((w & ~(uint256(type(uint128).max) << 96)) | (target << 96)));
        ++brinks;
        if (andMint) bigMint(seed);
    }

    /// The side word's supply, and the supply at which a mint of about `thr` gross (bounded to [1e15, 0.5 ETH]) fills
    /// the room left under MAX_SUPPLY at the side's pot (0 when the side is below MIN_LIVE_SUPPLY or already past it).
    function _brinkTarget(uint256 w, uint256 thr) internal pure returns (uint256 supply, uint256 target) {
        supply = (w >> 96) & type(uint128).max;
        uint256 gap = bound(thr, 1e15, 0.5 ether) * MAX_SUPPLY / ((w & type(uint96).max) + A);
        if (supply >= MIN_LIVE && gap < MAX_SUPPLY && supply < MAX_SUPPLY - gap) target = MAX_SUPPLY - gap;
    }

    /// A mint whose fill takes its side past MAX_SUPPLY (with a 20% margin for the fee), at most 50 ETH: it rolls the
    /// side once its target applies.
    function bigMint(uint256 seed) public {
        IMarketApi m = _m(seed);
        if (m.status() != IMarket.Status.Active) return;
        IMarket.Side side = _side(seed);
        IMarket.State memory st = m.state();
        (uint256 sup, uint256 pot) = side == IMarket.Side.Up ? (st.upSupply, st.upPot) : (st.downSupply, st.downPot);
        if (sup < MIN_LIVE) return;
        uint256 gross = (MAX_SUPPLY - sup) * (pot + A) / (sup + V) * 12 / 10 + 1e15;
        if (gross > 50 ether) return;
        if (_mint(m, actors[(seed >> 8) % 3], gross, seed)) ++bigMints;
    }

    /// convert() of a closed epoch's tokens: no ETH, supply or liability moves, and it mints what previewConvert said.
    function convert(uint256 seed, uint256 frac, uint256 eSeed) external {
        IMarketApi m = _m(seed);
        (bool ok, uint256 e, address who, uint256 amount) = _oldTokens(m, seed, frac, eSeed);
        if (!ok) return;
        IMarket.Side side = _side(seed);
        bytes32 before = _ethAndSupply(m);
        uint256 preview = m.previewConvert(side, e, amount);
        vm.prank(who);
        if (m.convert(side, e, amount) != preview || _ethAndSupply(m) != before) ++badConvert;
        ++converts;
    }

    /// A closed epoch of the seeded side (none before its first roll), the seeded actor, and `frac`% of its tokens.
    function _oldTokens(IMarketApi m, uint256 seed, uint256 frac, uint256 eSeed)
        internal
        view
        returns (bool ok, uint256 e, address who, uint256 amount)
    {
        IMarket.Side side = _side(seed);
        (uint256 cur,) = m.epoch(side);
        if (cur == 0) return (false, 0, address(0), 0);
        e = eSeed % cur;
        who = actors[(seed >> 8) % 3];
        amount = ISideToken(m.epochInfo(side, e).token).balanceOf(who) * bound(frac, 1, 100) / 100;
        ok = amount != 0;
    }

    /// The market's liabilities, balance and both supplies, as one word.
    function _ethAndSupply(IMarketApi m) internal view returns (bytes32) {
        IMarket.State memory st = m.state();
        return keccak256(abi.encode(m.liabilities(), address(m).balance, st.upSupply, st.downSupply));
    }

    /// A redeem of a closed epoch's tokens (commitRedeemEpoch), paying the fee; BelowMinimum is its only refusal.
    function redeemOld(uint256 seed, uint256 frac, uint256 eSeed) external {
        IMarketApi m = _m(seed);
        (bool ok, uint256 e, address who, uint256 sh) = _oldTokens(m, seed, frac, eSeed);
        if (ok && _commitRedeemEpoch(m, seed, e, who, sh)) ++oldRedeems;
    }

    function _commitRedeemEpoch(IMarketApi m, uint256 seed, uint256 e, address who, uint256 sh)
        internal
        returns (bool)
    {
        uint256 fee = _fee(m);
        vm.deal(who, who.balance + fee);
        vm.prank(who);
        try m.commitRedeemEpoch{value: fee}(_side(seed), e, sh, who, _rt(seed)) returns (uint256 id) {
            _record(m, id);
            return true;
        } catch (bytes memory err) {
            // forge-lint: disable-next-line(unsafe-typecast)
            require(bytes4(err) == IMarket.BelowMinimum.selector, "an old-epoch redeem refused otherwise");
            return false;
        }
    }

    /// donate(): exactly its value onto its side's pot and the liabilities, or a guard's refusal (not Active, a dead
    /// side; the registry here never pauses).
    function donate(uint256 seed, uint256 amount) external {
        IMarketApi m = _m(seed);
        IMarket.Side side = _side(seed);
        amount = bound(amount, 1, 0.5 ether);
        address who = actors[(seed >> 8) % 3];
        vm.deal(who, who.balance + amount);
        bytes32 want = _pots(m, side, amount);
        vm.prank(who);
        try m.donate{value: amount}(side) {
            if (_pots(m, side, 0) != want) ++badDonate;
            ++donations;
        } catch (bytes memory err) {
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 sel = bytes4(err);
            require(
                sel == IMarket.WrongStatus.selector || sel == IMarket.DeadSide.selector, "a donation refused otherwise"
            );
        }
    }

    /// The side's pot and the liabilities, each plus `add`, and the other side's pot, as one word.
    function _pots(IMarketApi m, IMarket.Side side, uint256 add) internal view returns (bytes32) {
        IMarket.State memory st = m.state();
        (uint256 own, uint256 other) = side == IMarket.Side.Up ? (st.upPot, st.downPot) : (st.downPot, st.upPot);
        return keccak256(abi.encode(own + add, other, m.liabilities() + add));
    }

    // ───────────────────────────── advance ─────────────────────────────

    function poke(uint256 seed) external {
        _run(_m(seed), 16, true);
    }

    function execute(uint256 seed, uint256 budget) external {
        _run(_m(seed), bound(budget, 1, 16), false);
    }

    /// An execute while both side tokens refuse transfer and burn: every redeem settlement it reaches (Normal, Lost,
    /// Forced, ForcedLost) reverts and is quarantined (the Lost ones included), and its shares wait for reclaim.
    function executeQuarantining(uint256 seed, uint256 budget) external {
        IMarketApi m = _m(seed);
        address[2] memory t;
        for (uint256 s; s < 2; ++s) {
            (, t[s]) = m.epoch(IMarket.Side(s));
            vm.mockCallRevert(t[s], abi.encodeWithSelector(ISideToken.transfer.selector), "q");
            vm.mockCallRevert(t[s], abi.encodeWithSelector(ISideToken.burn.selector), "q");
        }
        _run(m, bound(budget, 1, 16), false);
        vm.clearMockedCalls();
    }

    /// Anyone's reclaim of every quarantined redeem's shares.
    function reclaimAll(uint256 seed) external {
        IMarketApi m = _m(seed);
        uint256[] storage ids = stuck[address(m)];
        for (uint256 i; i < ids.length; ++i) {
            (,, uint256 shares,) = m.stuckReturn(ids[i]);
            if (shares > 0) m.reclaim(ids[i]);
        }
        delete stuck[address(m)];
    }

    // ───────────────────────────── payments ─────────────────────────────

    function claimAll(uint256 seed) external {
        IMarketApi m = _m(seed);
        for (uint256 i; i < 3; ++i) {
            if (m.owed(actors[i]) > 0) {
                vm.prank(actors[i]);
                m.claim(actors[i]);
            }
        }
        uint256 o = m.owed(honest);
        if (o > 0) {
            vm.prank(honest);
            m.claim(honest);
            honestClaimed[address(m)] += o;
        }
        // B2: until Frozen, collectFees keeps one proof fee back
        uint256 a0 = m.state().accruedBurn;
        uint256 keep = m.status() == IMarket.Status.Frozen ? 0 : m.config().proofFee;
        if (keep > a0) keep = a0;
        uint256 sent = m.collectFees();
        collected += sent;
        if (sent != a0 - keep || m.state().accruedBurn != keep) ++badReserve;
    }

    // ───────────────────────────── the checked advance ─────────────────────────────

    struct Run {
        IMarketApi m;
        uint256 fee;
        IMarket.State s0;
        IMarket.State s1;
        uint256[2] pot;
        uint256[2] sup;
        uint256[2] epoch;
        bool[2] blind;
        uint256[] quarantined;
        uint256 nq;
        // SideLive events since the last settlement replayed, and the last one's side, direction and supply
        uint256 nLive;
        uint256 liveSide;
        bool liveDir;
        uint256 liveSupply;
        // the market was Frozen before this advance, or froze during it (a redeem then keeps no pots' cut)
        bool frozen;
        // a mint's roll replaced this side's replayed supply right before its FeesAccrued: the supply it settled on
        bool[2] rolled;
        uint256[2] preRoll;
        // C9: the barrier needsWork reported before the advance (0 when none, or Frozen)
        uint256 barrier0;
    }

    function _run(IMarketApi m, uint256 budget, bool asPoke) internal {
        Run memory x;
        x.m = m;
        x.fee = m.config().proofFee;
        x.s0 = m.state();
        x.frozen = m.status() == IMarket.Status.Frozen;
        if (!x.frozen) x.barrier0 = m.needsWork().barrier;
        vm.recordLogs();
        vm.prank(keeper);
        if (asPoke) m.poke();
        else m.execute(budget, keeper);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        x.s1 = m.state();
        if (x.s1.lastTime < x.s0.lastTime || x.s1.lastObs < x.s0.lastObs) ++badClock;
        (x.pot[0], x.pot[1], x.sup[0], x.sup[1]) = (x.s0.upPot, x.s0.downPot, x.s0.upSupply, x.s0.downSupply);
        (x.epoch[0], x.epoch[1]) = (x.s0.upEpoch, x.s0.downEpoch);
        x.quarantined = new uint256[](logs.length);
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(m) && logs[i].topics[0] == IMarket.Quarantined.selector) {
                uint256 id = uint256(logs[i].topics[1]);
                x.quarantined[x.nq++] = id;
                ++quarantines;
                Tk memory t = tk[address(m)][id];
                // forge-lint: disable-next-line(unsafe-typecast)
                if (V4Kit.statusOf(oracle, uint32(t.ct + 1)) == IV4PoolOracle.Status.Lost) ++lostQuarantines;
                if (t.kind == uint8(IMarket.Kind.Redeem)) stuck[address(m)].push(id);
            }
        }
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(m)) continue;
            _step(x, logs, i);
        }
        // I50: a SideLive belongs to a settlement replayed right after it
        if (x.nLive != 0) ++badSideLive;
        _lossGhost(x);
        _statuses();
    }

    /// C9: a freeze needs a real run of losses. Only an advance records a loss (lastLossAt := its block time), and every
    /// loss of one advance shares that time, so a moved lastLossAt is one loss second. The ghost run replays §4.6 on
    /// block time; the market's runStart must be its start, and a loss-run freeze may fall due only once the ghost run
    /// holds at least RUN_LOSSES loss seconds, each at most GAP after the last, across MAX_WAIT.
    function _lossGhost(Run memory x) internal {
        address a = address(x.m);
        if (x.s1.lastLossAt != x.s0.lastLossAt) {
            ++lossesSeen;
            if (x.s1.lastLossAt != block.timestamp || _dueAt(x.s0) != 0) ++badRun;
            if (runLastOf[a] == 0 || block.timestamp > runLastOf[a] + GAP) {
                (runStartOf[a], runLossesOf[a]) = (block.timestamp, 1);
            } else if (block.timestamp != runLastOf[a]) {
                ++runLossesOf[a];
            }
            runLastOf[a] = block.timestamp;
        }
        if (x.s1.lastLossAt != 0 && x.s1.cursor != runStartOf[a]) ++badRun;
        if (_dueAt(x.s1) != 0 && _dueAt(x.s0) == 0) {
            ++realRuns;
            if (runLossesOf[a] < RUN_LOSSES || runLastOf[a] < runStartOf[a] + MAX_WAIT) ++badRun;
        }
    }

    function _isQuarantined(Run memory x, uint256 id) internal pure returns (bool) {
        for (uint256 i; i < x.nq; ++i) {
            if (x.quarantined[i] == id) return true;
        }
        return false;
    }

    /// One log of the advance, in order: the pot and supply replay, and every per-event check.
    function _step(Run memory x, Vm.Log[] memory logs, uint256 i) internal {
        bytes32 sig = logs[i].topics[0];
        if (sig == IMarket.Rebalanced.selector) {
            _rebalanced(x, logs[i].data);
        } else if (sig == IMarket.SideLive.selector) {
            _sideLive(x, logs[i]);
        } else if (sig == IMarket.Executed.selector) {
            uint256 id = uint256(logs[i].topics[1]);
            // a quarantined settlement's logs are recorded although its frame reverted: its SideLive goes with it
            if (_isQuarantined(x, id)) {
                x.nLive = 0;
                return;
            }
            IMarket.Execution memory e = abi.decode(logs[i].data, (IMarket.Execution));
            if (e.kind == IMarket.Kind.Redeem && e.forced && !x.blind[0] && !x.blind[1]) _frozenNav(x, e);
            (x.pot[0], x.pot[1]) = (e.upPot, e.downPot);
            uint256 s = uint8(e.side);
            uint256 before = x.sup[s];
            if (e.kind == IMarket.Kind.Mint) x.sup[s] += e.shares;
            else x.sup[s] -= e.shares;
            _crossing(x, s, before);
            Tk memory t = tk[address(x.m)][id];
            if (!e.forced) {
                ++fills;
                // I39 (a post-latch ticket matures at the retire barrier's reading instead)
                if (!_postLatch(x, t) && e.readingTime != uint256(t.ct) + 1) ++badFill;
            }
            _twoWay(x, logs, id, t);
            x.rolled[s] = false;
        } else if (sig == IMarket.FeesAccrued.selector) {
            uint256 id = uint256(logs[i].topics[1]);
            if (!_isQuarantined(x, id)) _funding(x, logs, i, id);
        } else if (sig == IMarket.Refunded.selector) {
            uint256 id = uint256(logs[i].topics[1]);
            if (_isQuarantined(x, id)) return;
            Tk memory t = tk[address(x.m)][id];
            // I32: every refund goes to the ticket's refundTo
            if (address(uint160(uint256(logs[i].topics[2]))) != t.refundTo) ++badAmount;
            _twoWay(x, logs, id, t);
        } else if (sig == IMarket.Forfeited.selector) {
            uint256 id = uint256(logs[i].topics[1]);
            if (_isQuarantined(x, id)) {
                x.nLive = 0;
                return;
            }
            _forfeit(x, logs, i, id);
        } else if (sig == IMarket.ProofFeesPaid.selector) {
            _proofFees(x, logs, i);
        } else if (sig == IMarket.Credited.selector) {
            if (uint256(logs[i].topics[3]) == uint256(IMarket.CreditReason.Prover)) {
                address who = address(uint160(uint256(logs[i].topics[1])));
                proverCredits[address(x.m)][who] += abi.decode(logs[i].data, (uint256));
            }
        } else if (sig == IMarket.EpochRolled.selector) {
            // the side's supply is now the closing epoch's claim, in the new epoch's units
            uint256 s = uint256(logs[i].topics[1]);
            (uint32 n,,, uint256 claim) = abi.decode(logs[i].data, (uint32, address, uint256, uint256));
            (x.rolled[s], x.preRoll[s]) = (true, x.sup[s]);
            (x.sup[s], x.epoch[s]) = (claim, n);
            ++rolls;
        } else if (sig == IMarket.Relatched.selector) {
            ++relatches;
        } else if (sig == IMarket.Frozen.selector) {
            (IMarket.FreezeReason why,,) = abi.decode(logs[i].data, (IMarket.FreezeReason, uint256, uint256));
            x.frozen = true;
            if (why == IMarket.FreezeReason.Retired) {
                ++retiredFreezes;
            } else if (_dueAt(x.s1) != 0) {
                ++lossFreezes;
            } else {
                // C9: a Silent freeze with no loss-run freeze due needs a barrier that waited MAX_WAIT, Pending or Lost
                ++silentFreezes;
                silentFrozen[address(x.m)] = true;
                if (x.barrier0 == 0 || block.timestamp < x.barrier0 + MAX_WAIT) ++badRun;
            }
        }
    }

    /// I49's exact amounts, at the Forfeited event (the replayed pots and supplies are the market's right then).
    function _forfeit(Run memory x, Vm.Log[] memory logs, uint256 i, uint256 id) internal {
        ++forfeits;
        Tk memory t = tk[address(x.m)][id];
        (uint256 eth, uint256 fsh, uint256 pf) = abi.decode(logs[i].data, (uint256, uint256, uint256));
        if (pf != (t.feePaid ? x.fee : 0) || eth < pf) {
            ++badAmount;
            return;
        }
        uint256 f = eth - pf;
        (uint256 back, IMarket.RefundReason why) = _refundOf(logs, id);
        // ForcedLost (Unmatured) only once a freeze is due, of a ticket committed by then; Lost (ReadingLost) never once
        // it was due before this advance
        uint256 due = _dueAt(x.s1);
        bool forcedLost = why == IMarket.RefundReason.Unmatured;
        if (forcedLost ? due == 0 || t.ct > due : why != IMarket.RefundReason.ReadingLost || _dueAt(x.s0) != 0) {
            ++badForfeit;
        }
        if (t.kind == uint8(IMarket.Kind.Mint)) {
            ++lostMints;
            uint256 want = _up(t.amount);
            if (f != want || fsh != 0 || back != t.amount - want) ++badAmount;
            // its gross never entered a pot: no supply moved, so no SideLive
            if (x.nLive != 0) ++badSideLive;
            x.nLive = 0;
        } else {
            if (forcedLost) ++forcedLostRedeems;
            else ++lostRedeems;
            if (back != t.amount - fsh) ++badAmount;
            // V4-21: exactly ceil(2%), whatever the side's supply (VF3-1's cap retired)
            if (fsh != _up(t.amount)) ++badLive;
            (bool seen,) = _executionOf(logs, id);
            if (seen) ++badFrozenNav;
            uint256 s = t.side;
            if (x.blind[s]) {
                x.nLive = 0;
                return;
            }
            if (t.epoch != x.epoch[s]) {
                // a closed epoch's slice carries through pools this replay does not follow: the side's book is no
                // longer known exactly for the rest of this advance
                ++oldEpochSlices;
                x.blind[s] = true;
                x.nLive = 0;
                return;
            }
            _redeemSlice(x, s, fsh, f);
        }
    }

    /// A Lost or ForcedLost redeem's (VF1-1) slice of `fsh` current-epoch shares, redeemed at the NAV of this moment,
    /// floored and capped so the pot keeps DUST, is exactly `f`; the replayed pot and supply follow it, and a slice that
    /// crosses MIN_LIVE_SUPPLY emitted exactly its one SideLive(false) (I50).
    function _redeemSlice(Run memory x, uint256 s, uint256 fsh, uint256 f) internal {
        uint256 want = NavMath.ethForRedeem(fsh, x.pot[s], x.sup[s], V, A);
        if (want > x.pot[s] - DUST) want = x.pot[s] - DUST;
        if (f != want) ++badAmount;
        uint256 before = x.sup[s];
        x.sup[s] -= fsh;
        x.pot[s] -= want;
        if (x.sup[s] == 0 && x.pot[s] > DUST) x.pot[s] = DUST;
        if (x.sup[s] < MIN_LIVE) ++subThresholdSlices;
        _crossing(x, s, before);
    }

    /// I50: side s's replayed supply moved from `before` to x.sup[s] in one settlement; a crossing of MIN_LIVE_SUPPLY
    /// emitted exactly one SideLive (that side, that direction, the new supply) right before, and none otherwise.
    function _crossing(Run memory x, uint256 s, uint256 before) internal {
        uint256 afterS = x.sup[s];
        bool down = before >= MIN_LIVE && afterS < MIN_LIVE;
        bool up = before < MIN_LIVE && afterS >= MIN_LIVE;
        if (x.blind[s]) {
            x.nLive = 0;
            return;
        }
        if (!down && !up) {
            if (x.nLive != 0) ++badSideLive;
        } else {
            if (x.nLive != 1 || x.liveSide != s || x.liveDir != up || x.liveSupply != afterS) ++badSideLive;
            if (down) ++crossingsDown;
            else ++crossingsUp;
        }
        x.nLive = 0;
    }

    function _sideLive(Run memory x, Vm.Log memory l) internal pure {
        ++x.nLive;
        x.liveSide = uint256(l.topics[1]);
        (x.liveDir, x.liveSupply) = abi.decode(l.data, (bool, uint256));
    }

    /// I50 at a Rebalanced, on the book replayed right before it: paid is exactly ρ(min supply) × lossPayment, rounded
    /// down (0 while a side is empty), the pots move by it, and the winner's virtual pair gains at most V / (M + V) of
    /// the full lossPayment. Skipped once a closed-epoch slice has blinded a side's supply.
    function _rebalanced(Run memory x, bytes memory data) internal {
        (,,, int256 du, bool upWins, uint256 paid, uint256 up, uint256 down) =
            abi.decode(data, (uint40, uint80, int256, int256, bool, uint256, uint256, uint256));
        if (!x.blind[0] && !x.blind[1]) _checkPaid(x, du, upWins ? 0 : 1, paid, [up, down]);
        (x.pot[0], x.pot[1]) = (up, down);
    }

    function _checkPaid(Run memory x, int256 du, uint256 w, uint256 paid, uint256[2] memory pots) internal {
        uint256 sMin = x.sup[0] < x.sup[1] ? x.sup[0] : x.sup[1];
        uint256 l = 1 - w;
        uint256 full;
        if (du != 0) {
            // forge-lint: disable-next-line(unsafe-typecast)
            full = KeepMath.lossPayment(x.pot[l], KeepMath.keepWad(100, uint256(du > 0 ? du : -du)), DUST);
        }
        if (paid != SettleMath.participate(full, sMin, V, MIN_LIVE)) ++badPaid;
        if (sMin == 0 && paid > 0) ++emptyPaid;
        if (paid == 0) return;
        if (x.pot[l] < paid || pots[l] != x.pot[l] - paid || pots[w] != x.pot[w] + paid) ++badPaid;
        if (paid * V / (x.sup[w] + V) > full * V / (MIN_LIVE + V) + 1) ++strand;
        if (sMin < MIN_LIVE) ++subThresholdMoves;
    }

    /// I51 (V4-22): a fill's FeesAccrued is exactly SettleMath's settlement of the ticket on the replayed book right
    /// before it (FeesAccrued precedes the fill's Executed; a rolled mint settled on the side's supply before the roll):
    /// the ramp's funding share at participation and every other part. Skipped once a closed-epoch slice has blinded a
    /// side. The funding share is also checked against the ramp's clamp form at participation, computed here without
    /// FeeMath. Counts the fills whose own pot after the ticket lands strictly inside the ramp (other / 2, 2 · other).
    function _funding(Run memory x, Vm.Log[] memory logs, uint256 i, uint256 id) internal {
        if (x.blind[0] || x.blind[1]) return;
        IMarket.FeeSplit memory f = abi.decode(logs[i].data, (IMarket.FeeSplit));
        (bool seen, IMarket.Execution memory e) = _executionOf(logs, id);
        uint256 s = uint8(f.side);
        SettleMath.Book memory b =
            SettleMath.Book(x.pot[s], x.pot[1 - s], x.rolled[s] ? x.preRoll[s] : x.sup[s], x.sup[1 - s]);
        SettleMath.Consts memory k = SettleMath.Consts(V, A, DUST, MIN_LIVE);
        FeeParts memory w;
        uint256 own;
        if (f.kind == IMarket.Kind.Mint) {
            SettleMath.Mint memory r = SettleMath.mint(e.gross, b, logs[i].topics[2] != bytes32(0), k, true);
            (w.fee, w.toOwn, w.toOther, w.burn, w.bounty, w.referrer, w.mechToBurn) =
            (r.split.fee, r.split.toOwn, r.split.toOther, r.split.burn, r.split.bounty, r.split.referrer, r.mechToBurn);
            own = b.ownPot + r.split.net + r.split.toOwn + r.split.toOther + r.mechToBurn;
            uint256 ramp = _clampRamp(f.toOwnPot + f.toOtherPot + f.mechToBurn, own, b.otherPot);
            if (f.toOtherPot != SettleMath.participate(ramp, b.otherSupply, V, MIN_LIVE)) ++badFunding;
        } else {
            SettleMath.Redeem memory r = SettleMath.redeem(e.shares, b, x.frozen, k, true);
            (w.fee, w.toOwn, w.toOther, w.burn, w.bounty, w.mechToBurn) =
            (r.split.fee, r.split.toOwn, r.split.toOther, r.split.burn, r.split.bounty, r.mechToBurn);
            if (r.gross != e.gross) ++badFunding;
            own = b.ownPot + r.split.toOwn + r.split.toOther + r.mechToBurn - r.gross;
            uint256 ramp = _clampRamp(f.toOwnPot + f.toOtherPot + f.mechToBurn, own, b.otherPot);
            ramp = SettleMath.participate(
                SettleMath.participate(ramp, b.ownSupply - e.shares, V, MIN_LIVE), b.otherSupply, V, MIN_LIVE
            );
            if (f.toOtherPot != (x.frozen ? 0 : ramp)) ++badFunding;
        }
        if (
            !seen || f.fee != w.fee || f.toOwnPot != w.toOwn || f.toOtherPot != w.toOther || f.burn != w.burn
                || f.bountyShare != w.bounty || f.referrerAmount != w.referrer || f.mechToBurn != w.mechToBurn
        ) ++badFunding;
        if (b.otherSupply != 0 && 2 * own > b.otherPot && own < 2 * b.otherPot) {
            ++rampFills;
            if (f.kind == IMarket.Kind.Redeem) ++rampRedeems;
        }
    }

    /// V4-22's ramp in its clamp form: floor(mech · 9 · clamp(2·own − other, 0, own + other) / (10 · (own + other))).
    function _clampRamp(uint256 mech, uint256 own, uint256 other) internal pure returns (uint256) {
        uint256 d = own + other;
        uint256 n = 2 * own > other ? 2 * own - other : 0;
        if (n > d) n = d;
        return d == 0 ? 0 : mech * 9 * n / (10 * d);
    }

    /// VF1-4: a Forced redeem settles at the frozen NAV and never beats it: exactly SettleMath's frozen redeem of its
    /// shares on the replayed book right before it.
    function _frozenNav(Run memory x, IMarket.Execution memory e) internal {
        ++forcedRedeems;
        uint256 s = uint8(e.side);
        SettleMath.Book memory b = SettleMath.Book(x.pot[s], x.pot[1 - s], x.sup[s], x.sup[1 - s]);
        SettleMath.Redeem memory r = SettleMath.redeem(e.shares, b, true, SettleMath.Consts(V, A, DUST, MIN_LIVE), true);
        if (e.gross != r.gross || e.net != r.split.net) ++badFrozenNav;
    }

    /// I49 both ways: a ticket settled in this advance forfeits iff its own target is Lost; a Frozen commit, a
    /// post-latch ticket and a ticket committed after a loss-run freeze fell due have no target of their own, and a
    /// ticket settled after a Silent freeze (no loss-run freeze due) settles Forced whatever its target (C9).
    function _twoWay(Run memory x, Vm.Log[] memory logs, uint256 id, Tk memory t) internal {
        bool exempt = !t.feePaid || _postLatch(x, t) || silentFrozen[address(x.m)];
        uint256 d = _dueAt(x.s1);
        if (d != 0 && t.ct > d) exempt = true;
        // forge-lint: disable-next-line(unsafe-typecast)
        bool lost = V4Kit.statusOf(oracle, uint32(t.ct + 1)) == IV4PoolOracle.Status.Lost;
        bool has;
        for (uint256 j; j < logs.length; ++j) {
            if (
                logs[j].emitter == address(x.m) && logs[j].topics[0] == IMarket.Forfeited.selector
                    && uint256(logs[j].topics[1]) == id
            ) has = true;
        }
        if (has != (!exempt && lost)) ++badForfeit;
    }

    /// Each ProofFeesPaid: tickets · proofFee from escrow, plus one proof fee from burn for the retire barrier's reading
    /// (the reading right before a Retired freeze), none for a rejected poster.
    function _proofFees(Run memory x, Vm.Log[] memory logs, uint256 i) internal {
        address poster = address(uint160(uint256(logs[i].topics[2])));
        (uint256 n, uint256 amount) = abi.decode(logs[i].data, (uint256, uint256));
        uint256 held = n * x.fee;
        bool bad = poster == address(x.m) || poster == address(0);
        bool barrier;
        for (uint256 j = i + 1; j < logs.length; ++j) {
            if (logs[j].emitter != address(x.m)) continue;
            bytes32 sig = logs[j].topics[0];
            if (sig == IMarket.ProofFeesPaid.selector || sig == IMarket.Executed.selector) break;
            if (sig == IMarket.Frozen.selector) {
                (IMarket.FreezeReason why,,) = abi.decode(logs[j].data, (IMarket.FreezeReason, uint256, uint256));
                barrier = why == IMarket.FreezeReason.Retired;
                break;
            }
        }
        if (amount < held) {
            ++badFee;
            return;
        }
        uint256 fromBurn = amount - held;
        if (bad || !barrier) {
            if (fromBurn != 0) ++badFee;
        } else {
            if (fromBurn > x.fee || (x.s0.accruedBurn >= x.fee && fromBurn != x.fee)) ++badFee;
            if (fromBurn > 0) ++barrierFees;
        }
        if (!bad) feesPaidTo[address(x.m)][poster] += amount;
    }

    // ───────────────────────────── helpers ─────────────────────────────

    function _up(uint256 v) internal pure returns (uint256) {
        return (v * 200 + 9_999) / 10_000;
    }

    function _postLatch(Run memory x, Tk memory t) internal pure returns (bool) {
        return x.s1.retireTime != 0 && t.ct >= x.s1.retireTime;
    }

    /// The moment a loss-run freeze fell due (lastLossAt once it is at least runStart + MAX_WAIT), else 0.
    function _dueAt(IMarket.State memory s) internal pure returns (uint256) {
        return s.lastLossAt != 0 && uint256(s.lastLossAt) >= uint256(s.cursor) + MAX_WAIT ? s.lastLossAt : 0;
    }

    function _refundOf(Vm.Log[] memory logs, uint256 id)
        internal
        pure
        returns (uint256 amount, IMarket.RefundReason why)
    {
        for (uint256 j; j < logs.length; ++j) {
            if (logs[j].topics[0] == IMarket.Refunded.selector && uint256(logs[j].topics[1]) == id) {
                (amount, why) = abi.decode(logs[j].data, (uint256, IMarket.RefundReason));
            }
        }
    }

    function _executionOf(Vm.Log[] memory logs, uint256 id)
        internal
        pure
        returns (bool seen, IMarket.Execution memory e)
    {
        for (uint256 j; j < logs.length; ++j) {
            if (logs[j].topics[0] == IMarket.Executed.selector && uint256(logs[j].topics[1]) == id) {
                e = abi.decode(logs[j].data, (IMarket.Execution));
                seen = true;
            }
        }
    }

    /// I41: Ready and Lost are final.
    function _statuses() internal {
        uint32 hi = uint32(block.timestamp);
        uint32 lo = hi > firstSecond + 600 ? hi - 600 : firstSecond;
        for (uint32 t = lo; t < hi; t += 7) {
            uint8 st = uint8(V4Kit.statusOf(oracle, t));
            if (statusSeen[t] != 0 && st != statusSeen[t]) ++badStatus;
            if (st != 0) statusSeen[t] = st;
        }
    }
}

/// forge-config: default.invariant.fail-on-revert = true
/// forge-config: default.invariant.runs = 128
/// forge-config: default.invariant.depth = 48
contract V4InvariantsTest is V4MarketFixture {
    V4Handler internal handler;
    IMarketApi[2] internal ms;
    address internal oracle;
    address internal honest = makeAddr("honest");

    function setUp() public {
        _deployV4();
        oracle = _newOracle();
        ms[0] = _listV4(oracle, FEE, 0);
        ms[1] = _listV4(oracle, 2e13, 0);
        _openBothV4(ms[0], 1 ether, 0);
        _openBothV4(ms[1], 1 ether, 0);
        handler = new V4Handler(ms[0], ms[1], oracle, [alice, bob, carol], keeper, honest, registry);
        bytes4[] memory s = new bytes4[](29);
        s[0] = V4Handler.mint.selector;
        s[1] = V4Handler.mint.selector;
        s[2] = V4Handler.redeem.selector;
        s[3] = V4Handler.post.selector;
        s[4] = V4Handler.post.selector;
        s[5] = V4Handler.postTargets.selector;
        s[6] = V4Handler.postTargets.selector;
        s[7] = V4Handler.warp.selector;
        s[8] = V4Handler.warp.selector;
        s[9] = V4Handler.execute.selector;
        s[10] = V4Handler.execute.selector;
        s[11] = V4Handler.poke.selector;
        s[12] = V4Handler.retire.selector;
        s[13] = V4Handler.claimAll.selector;
        s[14] = V4Handler.lossRun.selector;
        s[15] = V4Handler.redeem.selector;
        s[16] = V4Handler.executeQuarantining.selector;
        s[17] = V4Handler.reclaimAll.selector;
        s[18] = V4Handler.nearThreshold.selector;
        s[19] = V4Handler.killSwitch.selector;
        s[20] = V4Handler.reviveSwitch.selector;
        s[21] = V4Handler.postTargets.selector;
        s[22] = V4Handler.brink.selector;
        s[23] = V4Handler.bigMint.selector;
        s[24] = V4Handler.convert.selector;
        s[25] = V4Handler.redeemOld.selector;
        s[26] = V4Handler.donate.selector;
        s[27] = V4Handler.convert.selector;
        s[28] = V4Handler.redeemOld.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: s}));
    }

    /// I1, and exact: each market holds exactly what it owes (pots, escrow, owed, accrued burn). Nothing sends a V4
    ///      market ETH it does not account for here, so a wei that left a pot without reaching a liability (a V4 mint's
    ///      mechToBurn not accrued, say) shows as balance above liabilities.
    function invariant_solvent() public view {
        for (uint256 i; i < 2; ++i) {
            assertEq(address(ms[i]).balance, ms[i].liabilities());
        }
    }

    /// I5, I47: escrow is pending mint gross plus the proof fee of each unmatured ticket that paid one.
    function invariant_escrowMirror() public view {
        for (uint256 i; i < 2; ++i) {
            assertEq(_escrowMirror(ms[i]), ms[i].state().escrow);
        }
    }

    /// I3 with epochs: each side's supply mirrors its tokens.
    function invariant_supplyMirrors() public view {
        for (uint256 i; i < 2; ++i) {
            assertTrue(_supplyMirrors(ms[i], UP) && _supplyMirrors(ms[i], DOWN));
        }
    }

    /// I4: escrowShares is the current epoch's shares of the pending redeems.
    function invariant_escrowShares() public view {
        for (uint256 i; i < 2; ++i) {
            IMarket.State memory st = ms[i].state();
            (uint64 h, uint64 t) = ms[i].queue();
            uint256 up;
            uint256 dn;
            for (uint256 id = h; id < t; ++id) {
                (IMarket.Ticket memory tk,) = ms[i].ticket(id);
                if (tk.kind != IMarket.Kind.Redeem) continue;
                if (tk.side == UP && tk.epoch == st.upEpoch) up += tk.amount;
                if (tk.side == DOWN && tk.epoch == st.downEpoch) dn += tk.amount;
            }
            assertEq(up, st.upEscrowShares);
            assertEq(dn, st.downEscrowShares);
        }
    }

    /// I6: totalOwed is the sum of every account that can be owed here (traders, refund addresses and referrers,
    /// the executor, the posters, and the set-up's prover).
    function invariant_owedMirror() public view {
        address[8] memory who = [alice, bob, carol, keeper, honest, prover, address(ms[0]), address(ms[1])];
        for (uint256 i; i < 2; ++i) {
            uint256 sum;
            for (uint256 j; j < who.length; ++j) {
                sum += ms[i].owed(who[j]);
            }
            assertEq(sum, ms[i].state().totalOwed);
        }
    }

    /// I47 per poster: what each accepted poster was paid in ProofFeesPaid equals its Prover credits; the honest
    /// poster's owed balance plus its claims equals it.
    function invariant_proverCredits() public view {
        address[4] memory who = [alice, keeper, address(ms[0]), honest];
        for (uint256 i; i < 2; ++i) {
            for (uint256 j; j < who.length; ++j) {
                assertEq(handler.feesPaidTo(address(ms[i]), who[j]), handler.proverCredits(address(ms[i]), who[j]));
            }
            assertEq(
                ms[i].owed(honest) + handler.honestClaimed(address(ms[i])), handler.feesPaidTo(address(ms[i]), honest)
            );
        }
    }

    /// I39, I41, I49 (both ways, exact), the proof fees, the clocks, the burn reserve, the frozen NAV (VF1-4), the exact
    /// slice (V4-21) and I50's participation, checked by the handler.
    function invariant_ghosts() public view {
        assertEq(handler.badFill(), 0, "I39");
        assertEq(handler.badStatus(), 0, "I41");
        assertEq(handler.badForfeit(), 0, "I49 both ways");
        assertEq(handler.badAmount(), 0, "I49 amounts, I32 refundTo");
        assertEq(handler.badFee(), 0, "proof fees");
        assertEq(handler.badClock(), 0, "clocks");
        assertEq(handler.badReserve(), 0, "collectFees reserve");
        assertEq(handler.badFrozenNav(), 0, "VF1-4: nothing beats the frozen NAV");
        assertEq(handler.badLive(), 0, "V4-21: every slice is exactly ceil(2%)");
        assertEq(handler.badPaid(), 0, "I50: paid = rho(min supply) x lossPayment");
        assertEq(handler.emptyPaid(), 0, "I50: an empty side neither pays nor receives");
        assertEq(handler.strand(), 0, "I50: the virtual pair takes at most V/(M+V) of a move");
        assertEq(handler.badSideLive(), 0, "I50: one SideLive per crossing of MIN_LIVE_SUPPLY");
        assertEq(handler.badFunding(), 0, "I51: every fill's fee split is SettleMath's on the replayed book");
        assertEq(handler.badRun(), 0, "C9: a freeze needs a real run of losses, or a barrier that waited MAX_WAIT");
        assertEq(handler.badConvert(), 0, "convert moves no ETH, supply or liability");
        assertEq(handler.badDonate(), 0, "a donation lands exactly on its pot");
    }

    /// A Frozen market's queue drains and reads nothing. Logs the run's C9 progress (`forge test -vvv` prints the last
    /// run's).
    function afterInvariant() public view {
        for (uint256 i; i < 2; ++i) {
            if (ms[i].status() == IMarket.Status.Frozen) {
                IMarket.Work memory w = ms[i].needsWork();
                assertTrue(!w.readingReady && !w.lost);
            }
        }
        console.log("rolls", handler.rolls());
        console.log("converts", handler.converts());
        console.log("old-epoch redeems", handler.oldRedeems());
        console.log("donations", handler.donations());
        console.log("loss seconds", handler.lossesSeen());
        console.log("loss-run freezes checked", handler.realRuns());
        console.log("other Silent freezes", handler.silentFreezes());
    }

    /// One fixed sequence reaches fills, a Lost ticket with its forfeit, and posts, so the ghosts are exercised.
    function test_handlerReachesFillsAndForfeits() public {
        handler.mint(0, 0.01 ether);
        handler.mint(2, 0.01 ether);
        handler.warp(3); // 3 s
        handler.post(1, 7); // the second just after the commits: their target
        handler.execute(0, 16);
        handler.mint(0, 0.01 ether);
        handler.redeem(0, 30);
        handler.warp(208); // 208 s: past the window
        handler.post(0, 9); // a later reading: the targets are Lost
        handler.execute(0, 16);
        assertGt(handler.fills(), 0);
        assertGt(handler.lostMints(), 0);
        assertGt(handler.lostRedeems(), 0);
        _checkAll();
    }

    /// The week-long loss run reaches a loss-run freeze, with Lost tickets forfeiting along the way and the tickets
    /// behind the last one settled on their own targets.
    function test_handlerReachesALossRunFreeze() public {
        // the first seed whose run ends on a withheld redeem (a ForcedLost redeem)
        for (uint256 seed;; ++seed) {
            uint256 snap = vm.snapshotState();
            handler.lossRun(seed * 2); // market 0
            if (handler.forcedLostRedeems() > 0) break;
            vm.revertToState(snap);
            assertLt(seed, 40, "some seed reaches it");
        }
        handler.claimAll(0);
        assertGt(handler.lossFreezes(), 0, "a loss-run freeze");
        assertGt(handler.forcedLostRedeems(), 0, "a ForcedLost redeem");
        assertGt(handler.lostMints() + handler.lostRedeems(), 20);
        assertGt(handler.realRuns(), 0, "C9: the freeze fell due after a replayed run of at least 29 losses");
        handler.redeem(0, 50); // a Frozen commit
        handler.execute(0, 16);
        assertGt(handler.frozenCommits(), 0);
        assertGt(handler.forcedRedeems(), 0, "a Forced redeem checked against the frozen NAV");
        _checkAll();
    }

    /// A chosen subset of the queued targets posted, each at its own price, the rest withheld (VF1-4): the posted one
    /// fills on its own target and the withheld one is Lost.
    function test_handlerPostsChosenSubsets() public {
        handler.mint(0, 0.01 ether);
        handler.warp(3); // 3 s
        handler.mint(2, 0.01 ether);
        handler.warp(3); // 3 s
        handler.postTargets(5, 2); // the second queued ticket's target only
        handler.warp(208); // 208 s: past the window
        handler.post(0, 9); // a later reading: the withheld target is Lost
        handler.execute(0, 16);
        assertGt(handler.subsetPosts(), 0);
        assertGt(handler.fills(), 0);
        assertGt(handler.lostMints(), 0);
        _checkAll();
    }

    /// Retire, a withheld freeze reading (re-latched), then honest posting: the re-latched reading freezes the market and
    /// pays its poster the barrier's fee.
    function test_handlerReachesRelatchAndBarrierFee() public {
        handler.mint(0, 0.05 ether);
        handler.retire(0);
        handler.redeem(0, 10);
        handler.warp(156); // 156 s: past the freeze reading's window
        handler.post(0, 11); // a later reading: the freeze reading is Lost
        handler.execute(0, 16);
        assertGt(handler.relatches(), 0);
        handler.warp(10); // 10 s: the re-latched target (R + 121) is still provable
        handler.postTargets(5, 0);
        handler.execute(0, 16);
        assertGt(handler.retiredFreezes(), 0);
        assertGt(handler.barrierFees(), 0);
        handler.claimAll(0);
        _checkAll();
    }

    /// A Lost redeem whose settlement reverts is quarantined: no forfeit, its fee owed back, its shares reclaimable.
    function test_handlerReachesAQuarantinedLostTicket() public {
        handler.redeem(0, 20);
        handler.warp(208); // 208 s: past the window
        handler.post(0, 9); // a later reading: the target is Lost
        handler.executeQuarantining(0, 16);
        assertGt(handler.lostQuarantines(), 0);
        assertEq(handler.forfeits(), 0, "a quarantine forfeits nothing");
        handler.reclaimAll(0);
        handler.claimAll(0);
        _checkAll();
    }

    /// alice trims UP on market 0 to 1.01e12 shares at a known price, then a UP-winning move (the tick falls) pumps its
    /// NAV: UP sits just above MIN_LIVE_SUPPLY with a real pot, VF4-1's set-up.
    function _upJustAboveTheThreshold() internal returns (IMarketApi m) {
        m = ms[0];
        uint256 sup = m.state().upSupply;
        uint256 bal = _shares(m, UP, alice);
        _redeemV4(m, alice, UP, bal - (1.01e12 - (sup - bal)));
        _postTarget(oracle, block.timestamp, 0);
        _exec(m);
        _warp(10);
        _mintV4(m, bob, DOWN, 1 ether);
        _postTarget(oracle, block.timestamp, -200);
        _exec(m);
        assertEq(m.state().upSupply, 1.01e12);
    }

    /// V4-21 (it replaces VF3-1's capped-slice reach): a Lost redeem of all of a side held just above MIN_LIVE_SUPPLY.
    /// Its slice is exactly ceil(2%), takes the side below the threshold with one SideLive(false), and the side keeps
    /// playing: the next moves pay at its participation, which the ghosts recompute exactly.
    function test_handlerReachesASubThresholdSlice() public {
        IMarketApi m = _upJustAboveTheThreshold();
        handler.redeem(0, 100); // market 0, alice, UP: all of hers
        handler.warp(208); // 208 s: past the window
        handler.post(0, 9); // a later reading: the target is Lost
        handler.execute(0, 16);
        assertGt(handler.subThresholdSlices(), 0, "a slice below the threshold");
        assertGt(handler.crossingsDown(), 0, "its SideLive(false), checked");
        assertEq(m.state().upSupply, 1.01e12 - (uint256(1.01e12) * 200 + 9_999) / 10_000, "exactly ceil(2%)");
        assertFalse(m.isLive(UP));
        // UP still plays: a later ticket's target moves the price, paid at UP's participation (no idle reading applies
        // while the loss run the Lost ticket opened lasts)
        handler.mint(1 << 16, 0.01 ether); // market 0, DOWN
        handler.warp(3);
        handler.postTargets(100, 0);
        handler.execute(0, 16);
        assertGt(handler.subThresholdMoves(), 0, "a move below the threshold");
        _checkAll();
    }

    /// nearThreshold, then moves: readings pay below MIN_LIVE_SUPPLY, each recomputed by the ghosts.
    function test_handlerReachesSubThresholdMoves() public {
        handler.nearThreshold(0, MIN_LIVE / 2); // market 0, UP
        assertLt(ms[0].state().upSupply, MIN_LIVE);
        int24[4] memory px = [int24(0), 37, 74, 111];
        for (uint256 k; k < 4; ++k) {
            handler.mint(k << 16, 0.01 ether); // market 0: UP for even k, DOWN for odd
            handler.warp(3);
            handler.postTargets(px[k], 0);
            handler.execute(0, 16);
        }
        assertGt(handler.subThresholdMoves(), 0);
        _checkAll();
    }

    /// A kill switch posted (the side crosses down at its fill) and a revival switch posted (it crosses back up), with
    /// a withheld one of each between them: every crossing has its one SideLive and every move its exact payment.
    function test_handlerReachesAKillSwitchAndARevival() public {
        _upJustAboveTheThreshold();
        handler.killSwitch(0, 0); // market 0, UP: leaves MIN_LIVE_SUPPLY - 1 when it fills
        handler.warp(3);
        handler.postTargets(-150, 0);
        handler.execute(0, 16);
        assertGt(handler.killSwitches(), 0, "a kill switch");
        assertGt(handler.crossingsDown(), 0, "it crossed down");
        handler.reviveSwitch(0, 0); // market 0, UP, now below the threshold
        handler.warp(3);
        handler.postTargets(-100, 1 << 0 | 1 << 24);
        handler.execute(0, 16);
        assertGt(handler.revivals(), 0, "a revival switch");
        assertGt(handler.crossingsUp(), 0, "it crossed up");
        // the same again, withheld: Lost, with its forfeit
        handler.killSwitch(0, 0);
        handler.warp(208);
        handler.post(0, 9);
        handler.execute(0, 16);
        _checkAll();
    }

    /// V4-22: mints and a redeem on near-even pots (both sides opened with 1 ETH) fill inside the funding ramp, and
    /// the ghosts recompute each fee split exactly on the replayed book.
    function test_handlerReachesTheRamp() public {
        handler.mint(0, 0.05 ether); // market 0, UP
        handler.mint(1 << 16, 0.04 ether); // market 0, DOWN
        handler.warp(3);
        handler.postTargets(0, 0);
        handler.execute(0, 16);
        handler.redeem(0, 30); // market 0, UP
        handler.warp(3);
        handler.postTargets(0, 0);
        handler.execute(0, 16);
        assertGt(handler.rampFills(), 1, "fills inside the ramp");
        assertGt(handler.rampRedeems(), 0, "a redeem inside the ramp");
        _checkAll();
    }

    /// C9: a brink, a mint big enough to roll, its fill (the side rolls), then a convert of the closed epoch's tokens,
    /// an old-epoch redeem that fills, and a donation, every ghost checked across the roll.
    function test_handlerReachesRollsConvertsOldRedeemsAndDonations() public {
        handler.brink(0, 0.01 ether, true); // market 0, UP: a mint of about 0.01 ETH or more rolls it, and one
        handler.warp(3);
        handler.postTargets(0, 0);
        handler.execute(0, 16);
        assertGt(handler.rolls(), 0, "the side rolled");
        (uint256 cur,) = ms[0].epoch(UP);
        assertEq(cur, 1);
        handler.convert(0, 30, 0); // alice's epoch-0 UP tokens, 30%
        handler.redeemOld(0, 50, 0); // half of what she has left
        handler.warp(3);
        handler.postTargets(0, 0);
        handler.execute(0, 16);
        handler.donate(1 << 16, 0.1 ether); // market 0, DOWN
        assertGt(handler.brinks(), 0);
        assertGt(handler.converts(), 0);
        assertGt(handler.oldRedeems(), 0);
        assertGt(handler.donations(), 0);
        _checkAll();
    }

    /// C9: a Lost target nobody advanced past for a week freezes the market Silent, with no forfeit and no loss
    /// recorded; the ghost checks the barrier had waited MAX_WAIT.
    function test_handlerReachesALateLossSilentFreeze() public {
        handler.mint(0, 0.01 ether);
        handler.warp(208); // past the window
        handler.post(0, 9); // a later reading: the target is Lost
        vm.warp(block.timestamp + 7 days);
        handler.execute(0, 16);
        assertEq(uint8(ms[0].status()), uint8(IMarket.Status.Frozen));
        assertGt(handler.silentFreezes(), 0);
        assertEq(handler.forfeits(), 0, "no forfeit");
        assertEq(handler.lossesSeen(), 0, "no loss recorded");
        _checkAll();
    }

    function _checkAll() internal view {
        invariant_ghosts();
        invariant_escrowMirror();
        invariant_escrowShares();
        invariant_owedMirror();
        invariant_proverCredits();
        invariant_solvent();
        invariant_supplyMirrors();
    }
}
