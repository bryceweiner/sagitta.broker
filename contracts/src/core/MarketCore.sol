// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {IMarket} from "../interfaces/IMarket.sol";
import {IMarketApi} from "../interfaces/IMarketApi.sol";
import {Market} from "./Market.sol";
import {IRegistry} from "../interfaces/IRegistry.sol";
import {ISideToken} from "../interfaces/ISideToken.sol";
import {IV4PoolOracle} from "../interfaces/IV4.sol";
import {FeeMath} from "./lib/FeeMath.sol";
import {FeedMath} from "./lib/FeedMath.sol";
import {FeedReading} from "./lib/FeedReading.sol";
import {KeepMath} from "./lib/KeepMath.sol";
import {ListingLib} from "./lib/ListingLib.sol";
import {MarketArgs} from "./lib/MarketArgs.sol";
import {NavMath} from "./lib/NavMath.sol";
import {Find, Reading} from "./lib/Reading.sol";
import {SettleMath} from "./lib/SettleMath.sol";
import {SideTokenClones} from "./lib/SideTokenClones.sol";
import {V3Oracle} from "./lib/V3Oracle.sol";
import {V4Reading} from "./lib/V4Reading.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {LibCall} from "solady/utils/LibCall.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

/// @title MarketCore
/// @notice One Sagitta market (core.md v2): an UP pot and a DOWN pot in native HYPE, ticketed NAV mints and redeems,
///         and readings from one source, a canonical coin/WHYPE Uniswap V3 pool (Pool) or an allowlisted Chainlink
///         proxy (Feed). One implementation serves both kinds; each market is a CWIA clone of it.
/// @dev `_apply` takes a reading (the last-applied guard, Δtick, orientation, keep factor and the loss transfer), the
///      advance loop runs it, and SettleMath settles each redeem. Side tokens have no transfer hooks, so commits and
///      pokes advance the market.
///
///      Safety properties (core.md §0, §9):
///      - No owner and no role check. The Registry is read only by commitMint and donate (the mint gate) and by
///        retire() (isRetired). No execution, claim or reclaim calls the Registry or the BurnVault (I17-I19); a rolling
///        execution reads the factory once, through its new token's initialize (isMarket, an immutable view).
///      - Every user HYPE flow is accounted: balance >= pots + escrow + totalOwed + accruedBurn (I1). Accrued burn
///        leaves only through collectFees(), to the immutable BurnVault.
///      - Rule zero: Pool readings are stored V3 observations (V3Oracle reads slot0 only for its index and
///        cardinality); Feed readings are stored Chainlink rounds by id. Time is block.timestamp; block.number and
///        blockhash are never read.
///      - A ticket executes at the NAV right after the first reading defined by data written after its commit, and
///        before any later reading applies (due tickets first, I9; rule A for Pool, §5.3). A Pool ticket whose own
///        maturing anchor is overwritten before its pair is applied or secured is refunded, on its own; the next
///        ticket is checked on its own anchor (O-8). A commit into a waiting Pool queue applies nothing but secures
///        every maturing pair already stored in the pool's ring for the barriers ahead of it (at most MAX_SECURE can
///        be newly Ready; lost tickets ahead are passed in one jump and use none of that budget), so no later
///        overwrite of the ring can drop a reading from the path of a ticket committed after that reading was stored
///        (V2F-17; docs/design/impl-notes.md, fix rounds 1 and 2). A Sunset Pool commit secures the same way, the
///        retire barrier's freeze pair included, and a lost freeze pair re-latches the retire barrier, so the move is
///        merged into the next pair, never forgiven, and the frozen NAV comes from data written after the (re-)latch
///        whoever acts when (fix round 3).
///      - Each ticket settles in an isolated self-call (settleTicket) with its own side-token call; a revert there
///        quarantines that ticket alone (D-40, D-58). Every starved read or settlement reverts the whole call.
///      - One transient lock covers every mutating function; every storage-reading view is nonReadReentrant.
///      - V4 (C3; core.md §4.6): the source is the coin's V4PoolOracle clone. A ticket committed at second c matures at
///        the proven slot0 tick of second c + 1, fixed by the commit time, so no post of any second, in any order or
///        timing, changes a fill, and readings are never overwritten (nothing to secure). Each commit outside Frozen
///        pays the clone's proofFee, held in escrow until the maturing reading applies and then credited to its
///        poster. A target unproven within 120 s while a later reading exists is Lost: the ticket is refunded less
///        its proof fee and FORFEIT_BPS of its principal (a redeem's slice redeemed at the current NAV), both to
///        burn, rounded up. Losses recurring at most GAP apart make a Silent freeze due once the run, timed from the
///        block time of its first loss, reaches MAX_WAIT; a barrier that has waited MAX_WAIT freezes Silent with no
///        forfeit whether its target is Pending or Lost (C9). A due freeze waits only for the tickets committed by
///        that moment, each settled by its own target (proven: it fills; Lost: ForcedLost, with the forfeit; still
///        provable: it waits), so no ticket escapes its own forfeit behind another's loss and no later commit extends
///        the wait (B1). Idle readings (of now - 1 or now - 2) never apply while a run is open. The retire barrier's
///        reading earns its poster one proof fee from the market's burn share (collectFees keeps that much back until
///        Frozen), and a lost one re-latches PROOF_WINDOW later, at a second fixed by the lost barrier, never by the
///        caller's timing (B2).
///      - V4 participation (V4-21; C3a verify-f4 VF4-1): no V4 rule switches at MIN_LIVE_SUPPLY. A reading pays
///        lossPayment at ρ(min supply), ρ(s) = 0 for an empty side, else min(1, (s + V) / (MIN_LIVE_SUPPLY + V)),
///        rounded down, and every fee part a ticket leaves in a side is at that side's ρ (SettleMath). A ticket's
///        fill or Lost so moves any other holder's result by at most its own share, whoever picks it; the Lost slice
///        is the full ceil(FORFEIT_BPS). Pool and Feed keep D-36's binary rule: both sides at MIN_LIVE_SUPPLY.
///      - Epochs (fix round 4, owner 2026-11-05; core.md §5.12): a mint that would take its side past
///        SettleMath.MAX_SUPPLY = 2^127 rolls the side inside its own settlement: the closing epoch keeps a conversion
///        pool (its units outstanding against their claim in the new units, NAV_old / NAV0), and a fresh SideToken
///        clone, deployed by this market at a deterministic salt, takes the side's mints. Old tokens stay
///        plain ERC-20s and convert hop by hop, pro rata of each pool's remainder, so the pools end exact; supply is
///        always the current token's total plus the last closed epoch's remaining claim (I3).
abstract contract MarketCore is IMarket, ReentrancyGuardTransient {
    using SafeCastLib for uint256;

    // ───────────────────────────── constants ─────────────────────────────

    /// @dev The highest leverage a clone may carry; every v2 listing passes exactly this.
    uint16 internal constant MAX_LEVERAGE = 100;
    /// @dev A barrier with no maturing reading for this long freezes the market (Silent).
    uint256 internal constant MAX_WAIT = 7 days;
    /// @dev poke()'s ticket budget.
    uint256 internal constant POKE_TICKETS = 16;
    /// @dev execute()'s ticket budget cap.
    uint256 internal constant MAX_TICKETS = 64;
    /// @dev Reads of the source per call.
    uint256 internal constant MAX_READINGS = 32;
    /// @dev Barriers one Pool commit secures (lost tickets are passed in one jump and do not count). Exactly enough:
    ///      a barrier group is the tickets sharing one maturing pair (every member's own pair is its head's), and at
    ///      any moment only the last two groups can be Pending (the one whose pair has its older write but not its
    ///      newer, then the one with neither). So right after a commit secures, at most those two are unsecured;
    ///      before the next commit, a write later in that commit's second can split one more group off the last, and
    ///      nothing else creates one. A commit therefore finds at most three newly Ready groups, and three is
    ///      reachable with no loss (Market.SecureBudget test_threeNewlyReadyBarriersAtOneCommitWithoutLoss). By
    ///      induction from a commit into an empty queue (nothing unsecured), every commit secures every Ready group
    ///      ahead of it. core.md §5.2.
    uint256 internal constant MAX_SECURE = 3;
    /// @dev _secured keys past every ticket id (ids stay far below 2^48): the retire barrier's secured freeze pair,
    ///      and its re-latch (time << 16 | anchor) once a lost freeze pair moved it (fix round 3; core.md §5.10).
    uint256 internal constant FREEZE_KEY = type(uint256).max;
    uint256 internal constant RELATCH_KEY = type(uint256).max - 1;
    /// @dev V4: _secured[LOSS_KEY] is lastLossAt, block.timestamp of the latest Lost (C3; core.md §4.6). Once a Lost
    ///      takes the run to MAX_WAIT it stays put: that moment is when the run's freeze fell due (B1, _dueAt).
    uint256 internal constant LOSS_KEY = type(uint256).max - 2;
    /// @dev V4: a Lost more than GAP after the previous one starts a new loss run; a run is open while
    ///      now <= lastLossAt + GAP.
    uint256 internal constant GAP = 21_600;
    /// @dev V4: a Lost (or ForcedLost) ticket gives FORFEIT_BPS of its principal to burn, besides its proof fee,
    ///      rounded up (B3).
    uint256 internal constant FORFEIT_BPS = 200;
    uint256 internal constant BPS = 10_000;
    /// @dev MIN_LIVE_SUPPLY is at least this many times V (V4-21; core.md §12 sets exactly 1,000): every participation
    ///      bound, the virtual pair's share of a move or fee part and the empty step, is V / (MIN_LIVE_SUPPLY + V), at
    ///      most 0.1%.
    uint256 internal constant LIVE_PER_VIRTUAL = 1000;
    /// @dev Never a recipient, refundTo, beneficiary or referrer (OD-16): a public call forwarder.
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;
    /// @dev Gas for the mint-gate and isRetired try-staticcalls.
    uint256 internal constant GATE_GAS = 60_000;
    /// @dev Gas for _code's staticcall of the router's facets() (four immutables; it uses a few hundred).
    uint256 internal constant FACETS_GAS = 10_000;
    /// @dev Gas kept back past each gas-capped read; the FeedReading library uses the same reserve.
    uint256 internal constant CALL_RESERVE = FeedReading.CALL_RESERVE;
    /// @dev Gas each settlement self-call gets, and what the outer frame keeps past it.
    uint256 internal constant TICKET_GAS = 300_000;
    uint256 internal constant SETTLE_RESERVE = 80_000;
    /// @dev Gas the outer frame keeps past each push.
    uint256 internal constant PUSH_RESERVE = 70_000;
    /// @dev claimFor: the least gas its send gets, and what it keeps back.
    uint256 internal constant CLAIM_FOR_GAS = 100_000;
    uint256 internal constant CLAIM_RESERVE = 40_000;
    /// @dev Solady ReentrancyGuardTransient's private lock slot (0.1.26), read by _lockHeld (V2F-21 (6)).
    uint256 private constant _LOCK_SLOT = 0x8000000000ab143c06;
    /// @dev Solady's CWIA clone: the args start after the 45-byte runtime.
    uint256 private constant _ARGS_OFFSET = 0x2d;
    /// @dev The EIP-1167 runtime of an epoch-0 side token names its implementation at this offset (SideTokenClones).
    uint256 private constant _IMPL_OFFSET = 0x0a;

    // ───────────────────────────── immutables ─────────────────────────────

    // slither-disable-start naming-convention
    address internal immutable SELF;
    address internal immutable REGISTRY;
    address internal immutable BURN_VAULT;
    /// @dev Never a payee: a push into WHYPE deposits the HYPE, which becomes the market's WHYPE and is lost for good.
    address internal immutable WETH;
    uint256 internal immutable DUST;
    uint256 internal immutable V;
    uint256 internal immutable A;
    uint256 internal immutable MIN_LIVE_SUPPLY;
    uint256 internal immutable MIN_MINT_FLOOR;

    // slither-disable-end naming-convention

    // ───────────────────────────── storage (core.md §3.1) ─────────────────────────────

    /// @dev Slots 0-1 (UP) and 2-3 (DOWN). supply is in the current epoch's units: the current token's total supply
    ///      plus the last closed epoch's remaining claim (fix round 4). escrowShares counts the current epoch's
    ///      pending redeems only; a roll zeroes it, and older tickets carry their epoch.
    struct SideData {
        uint96 pot;
        uint128 supply;
        uint32 epoch;
        uint256 escrowShares;
    }

    /// @dev Two slots: recipient · commitTime · side · kind · referred · hasRefundTo · anchor · feePaid; amount ·
    ///      epoch. feePaid (C3) fills word A's last byte.
    struct TicketData {
        address recipient;
        uint40 commitTime;
        uint8 side;
        uint8 kind;
        bool referred;
        bool hasRefundTo;
        uint16 anchor;
        bool feePaid;
        uint160 amount;
        uint32 epoch;
    }

    /// @dev A quarantined redeem's shares (tokens of `epoch`), held for anyone's reclaim (D-58).
    struct Stuck {
        address to;
        uint8 side;
        uint32 epoch;
        uint160 shares;
    }

    SideData[2] internal _sides; // slots 0-3
    uint128 internal _escrow; // slot 4
    uint128 internal _totalOwed;
    uint128 internal _accruedBurn; // slot 5
    uint48 internal _head;
    uint48 internal _tail;
    Status internal _status;
    // Slither analyses each facet as its own contract, so a variable that only another facet writes looks never
    // initialized there (a High finding that fails CI's gate). The facets share the clone's storage: MarketMisc's
    // retire() latches _retireAnchor and _retireTime, and MarketCommit's commitMint binds _referrer.
    // slither-disable-next-line uninitialized-state
    uint16 internal _retireAnchor;
    int88 internal _lastTickWad; // slot 6
    uint40 internal _lastTime;
    uint40 internal _lastObs;
    /// @dev Feed: phase << 32 | round of the last consumed round. Pool: the first queued ticket whose maturing pair
    ///      no commit has secured yet (commits secure from here on). V4: the current loss run's start, the block time
    ///      of its first loss (C9).
    uint48 internal _cursor;
    // slither-disable-next-line uninitialized-state (written by MarketMisc's retire(); see _retireAnchor)
    uint40 internal _retireTime;
    mapping(uint256 => TicketData) internal _tickets; // slot 7
    mapping(address => uint256) internal _owed; // slot 8
    // slither-disable-next-line uninitialized-state (bound by MarketCommit's commitMint; see _retireAnchor)
    mapping(address => address) internal _referrer; // slot 9
    mapping(uint256 => address) internal _refundOf; // slot 10
    mapping(uint256 => Stuck) internal _stuck; // slot 11
    /// @dev Pool: a barrier's maturing reading, secured by a commit while its pair was still in the pool's ring, by
    ///      the barrier's ticket id: int88 tickWad << 64 | uint32 olderTs << 32 | uint32 newerTs (nonzero once set).
    ///      The retire barrier's freeze pair sits at FREEZE_KEY and its re-latch at RELATCH_KEY (fix round 3). V4:
    ///      the re-latch at RELATCH_KEY (anchor 0) and lastLossAt at LOSS_KEY (C3).
    mapping(uint256 => uint256) internal _secured; // slot 12
    /// @dev Epoch e >= 1's side token, by _ekey(side, e); epoch 0's are the clone args (fix round 4).
    mapping(uint256 => address) internal _epochToken; // slot 13
    /// @dev A closed epoch's conversion pool, by _ekey(side, e): uint128 rest << 128 | uint128 claim (fix round 4).
    mapping(uint256 => uint256) internal _epochPool; // slot 14
    /// @dev Never a payee (fix round 4): every side token this market deployed itself (epochs 1 and up), and each
    ///      side's next epoch's token before it exists (P1 follow-up: seed() marks both epoch-1 addresses and each
    ///      deploy marks the following one, so a payee checked at commit cannot turn into that token by execution).
    mapping(address => bool) internal _ownToken; // slot 15

    // ───────────────────────────── per-call memory ─────────────────────────────

    /// @dev The clone args one advance needs.
    struct Cfg {
        MarketKind kind;
        bool upOnRise;
        FeedClass feedClass;
        uint16 leverage;
        address source;
    }

    /// @dev What the next reading must mature: a ticket (its id, commitTime and anchor) or the retire barrier.
    struct Barrier {
        bool set;
        bool retire;
        uint40 t;
        uint16 k;
        uint256 id;
    }

    struct Push {
        address to;
        uint256 amount;
        uint256 id;
    }

    struct Ctx {
        address beneficiary;
        bool bountyOk;
        bool more;
        uint256 budget;
        uint256 steps;
        uint256 reads;
        uint256 readings;
        uint256 bounty;
        uint256 lastId;
        uint256 head;
        uint256 tail;
        uint256 nPushes;
        Push[] pushes;
        Cfg cfg;
        FeedReading.Cache dec;
        /// @dev The Market's own code (_code), read once per call: the beneficiary's check and every poster's.
        address[5] code;
    }

    // ───────────────────────────── construction ─────────────────────────────

    /// @notice Deploys the implementation. Its parameters are the D-39 bounds' inputs; every clone shares them.
    /// @dev Reverts BadParams unless the Registry, BurnVault and WETH (WHYPE here) are set, DUST >= 1, V >= 1, A >= 2,
    ///      MIN_LIVE_SUPPLY >= 1000 · V (V4-21: V / (MIN_LIVE_SUPPLY + V), the virtual pair's share, at most 0.1%), each
    ///      below 2^96, a full fill of MIN_MINT_FLOOR revives an empty side, and DUST + A is
    ///      at most 1% of the smallest fee (I31). Fix round 4 (epochs, core.md §5.12): V <= 2^28 · A and
    ///      MIN_LIVE_SUPPLY <= 2^28 · (DUST + A), so a fill right after a roll stays below 2^126, and
    ///      (DUST + A) · 1e36 >= 2^127 + V, so navE36 never reads 0.
    ///      Registry.addVersion checks that `weth` is the Registry's.
    constructor(
        address registry,
        address burnVault,
        address weth,
        uint256 dust,
        uint256 virtualShares,
        uint256 virtualAssets,
        uint256 minLiveSupply,
        uint256 minMintFloor
    ) {
        if (registry == address(0) || burnVault == address(0) || weth == address(0)) {
            revert BadParams();
        }
        if (dust == 0 || virtualShares == 0 || virtualAssets < 2) revert BadParams();
        if ((dust | virtualShares | virtualAssets | minLiveSupply | minMintFloor) >> 96 != 0) revert BadParams();
        if (minLiveSupply < LIVE_PER_VIRTUAL * virtualShares) revert BadParams();
        uint256 fee = FeeMath.feeOf(minMintFloor);
        if ((minMintFloor - fee) * virtualShares < 2 * minLiveSupply * (dust + virtualAssets)) revert BadParams();
        if (100 * (dust + virtualAssets) > fee) revert BadParams();
        if (virtualShares > virtualAssets << 28 || minLiveSupply > (dust + virtualAssets) << 28) revert BadParams();
        if ((dust + virtualAssets) * NavMath.E36 < SettleMath.MAX_SUPPLY + virtualShares) revert BadParams();
        SELF = address(this);
        REGISTRY = registry;
        BURN_VAULT = burnVault;
        WETH = weth;
        DUST = dust;
        V = virtualShares;
        A = virtualAssets;
        MIN_LIVE_SUPPLY = minLiveSupply;
        MIN_MINT_FLOOR = minMintFloor;
    }

    modifier onlyClone() {
        if (address(this) == SELF) revert NotClone();
        _;
    }

    /// @dev Solady's guard keeps its lock in transient storage everywhere (not only on Ethereum mainnet).
    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false;
    }

    // ───────────────────────────── lifecycle ─────────────────────────────

    // ───────────────────────────── commits ─────────────────────────────

    /// @dev `e` is the tokens' epoch, type(uint256).max for the current one. The custody keeps the tokens as they are
    ///      and the ticket carries their epoch; the execution converts them (fix round 4).
    function _commitRedeem(Side side, uint256 e, uint256 shares, address recipient, address refundTo)
        internal
        returns (uint256 id)
    {
        address rt;
        // scoped, so the rest of the commit fits on the stack: the code set serves these two checks only
        {
            address[5] memory code = _code();
            _checkAccount(recipient, code);
            rt = refundTo == address(0) ? msg.sender : refundTo;
            _checkAccount(rt, code);
        }
        if (shares == 0) revert ZeroAmount();
        Status st = _status;
        // C3: exactly the proof fee (V4, not Frozen), else nothing; Pool and Feed take no HYPE here
        uint256 fee = _fee(st);
        if (msg.value != fee) revert BadProofFee(msg.value, fee);
        // first, so the value is the NAV the queue starts from. A Sunset Pool commit secures what is ahead of it, the
        // retire barrier included, as an Active one does (fix round 3); a Frozen commit reads nothing (V2-20)
        uint16 k;
        if (st == Status.Active) k = _sync();
        else if (st == Status.Sunset) _secureSunset();
        uint256 value;
        (e, value) = _redeemValue(uint8(side), e, shares);
        uint256 minRedeem = _uintArg(MarketArgs.MIN_REDEEM, 12);
        if (st != Status.Frozen && value < minRedeem) revert BelowMinimum(value, minRedeem);
        // casting to 'uint32' is safe because e is at most the side's epoch, a uint32
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 e32 = uint32(e);
        CommitInfo memory info =
            CommitInfo(Kind.Redeem, side, shares, value, uint40(block.timestamp), k, address(0), rt, e32, fee);
        id = _enqueue(info, recipient);
        if (fee > 0) _escrow = (uint256(_escrow) + fee).toUint128();
        SideData storage sd = _sides[uint8(side)];
        if (e == sd.epoch) sd.escrowShares += shares;
        // trusted: the market's own side token; it reverts only on an insufficient balance
        ISideToken(_tokenAt(uint8(side), e)).marketPull(msg.sender, shares);
    }

    /// @dev A redeem commit's epoch (the current one for type(uint256).max; BadEpoch above it) and its indicative
    ///      value: the shares, converted to the current epoch, at the current NAV.
    function _redeemValue(uint8 si, uint256 e, uint256 shares) internal view returns (uint256, uint256) {
        SideData storage sd = _sides[si];
        uint256 cur = sd.epoch;
        if (e == type(uint256).max) e = cur;
        else if (e > cur) revert BadEpoch(e);
        uint256 units = e == cur ? shares : _carryView(si, e, cur, shares);
        return (e, NavMath.ethForRedeem(units, sd.pot, sd.supply, V, A));
    }

    /// @dev Converts `x` units of epoch e of side si into epoch `cur`'s, hop by hop, writing each pool (SettleMath.carry,
    ///      pro rata of the remainder). Stops once the amount is 0: a pool it never reaches is untouched. On real pots a
    ///      hop shrinks an amount by more than 2^30 (core.md §5.12), so at most five hops carry anything.
    function _carry(uint8 si, uint256 e, uint256 cur, uint256 x) internal returns (uint256) {
        for (; e < cur && x != 0; ++e) {
            uint256 key = _ekey(si, e);
            uint256 p = _epochPool[key];
            // casting to 'uint128' takes the pool word's low half on purpose (rest << 128 | claim)
            // forge-lint: disable-next-line(unsafe-typecast)
            (uint256 rest, uint256 left) = (p >> 128, uint128(p));
            uint256 y = SettleMath.carry(x, rest, left);
            _epochPool[key] = ((rest - x) << 128) | (left - y);
            x = y;
        }
        return x;
    }

    /// @dev _carry without the writes (the pools' state now).
    function _carryView(uint8 si, uint256 e, uint256 cur, uint256 x) internal view returns (uint256) {
        for (; e < cur && x != 0; ++e) {
            uint256 p = _epochPool[_ekey(si, e)];
            // casting to 'uint128' takes the pool word's low half on purpose (rest << 128 | claim)
            // forge-lint: disable-next-line(unsafe-typecast)
            x = SettleMath.carry(x, p >> 128, uint128(p));
        }
        return x;
    }

    /// @dev Active only. Feed: nothing (rounds apply in order whoever calls). Pool: a waiting queue applies nothing
    ///      (rule A), secures the maturing pairs already stored for it, and takes the anchor; an empty queue first
    ///      pays one merged move to the newest pair (decision 2). V4: an
    ///      empty queue first pays one merged move to the newest proven reading when it is at most IDLE_AGE old and
    ///      no loss run is open (scenario B); a waiting queue applies nothing and needs no securing (proven readings
    ///      are kept for good); the anchor is 0.
    function _sync() internal returns (uint16 anchor) {
        Cfg memory c = _cfg();
        if (c.kind == MarketKind.Feed) return 0;
        uint256 head = _head;
        uint256 tail = _tail;
        if (c.kind == MarketKind.V4) {
            if (head == tail && !_runOpen()) {
                (bool okV4, uint32 tau, int256 xV4) = V4Reading.newest(c.source, V4Reading.IDLE_AGE);
                if (okV4 && tau > _lastObs) _apply(_v4Reading(xV4, tau), c);
            }
            return 0;
        }
        if (head < tail) {
            _secure(c.source, head, tail);
            return V3Oracle.anchor(c.source);
        }
        (bool ok, uint32 ta, uint32 tb, int256 x, uint16 i) = V3Oracle.newest(c.source);
        if (ok && tb > _lastObs) _apply(_poolReading(x, ta, tb), c);
        return i;
    }

    /// @dev Pool, a waiting Active queue (V2F-17, O-8). From the first barrier no commit has secured yet, stores the
    ///      maturing reading of each barrier whose pair is already in the pool's ring, until one is still Pending. Lost
    ///      tickets are a prefix of the queue (_firstNotLost), so the first probe is the only one that can find a lost
    ///      ticket: one binary search then passes the whole lost run, which refunds ticket by ticket in the advance,
    ///      and lands on the first intact ticket, a member of its group whose own pair is the group's. Only secured
    ///      barriers count against MAX_SECURE (fix round 2: lost tickets used to, so three of them ahead of a Ready
    ///      barrier left it unsecured). So every reading stored before this commit stays on the path of the ticket
    ///      being committed even if the ring is overwritten before anyone executes; only a group still Pending now
    ///      can be lost while this ticket is not, within the one or two writes by which a loss is declared early
    ///      (I12). Applies nothing (rule A). Gas: at most MAX_SECURE + 1 maturing reads (one Lost probe, then
    ///      MAX_SECURE secures, or fewer and a Pending one), MAX_SECURE stores, one search over the lost run
    ///      (⌈log2(tail - s)⌉ probes, each a ticket slot and one observation) and MAX_SECURE searches over commit
    ///      times. `done`: every barrier in [head, tail) is secured, lost or already matured.
    function _secure(address pool, uint256 head, uint256 tail) internal returns (bool done) {
        uint256 s = _cursor;
        if (s < head) s = head;
        // the barrier: the first ticket the last applied reading did not mature
        s = _firstAtOrAfter(s, tail, _lastTime);
        uint256 n;
        bool jumped;
        while (n < MAX_SECURE && s < tail) {
            TicketData storage t = _tickets[s];
            (V3Oracle.Status st, uint32 ta, uint32 tb, int256 x) = V3Oracle.maturing(pool, t.commitTime, t.anchor);
            if (st == V3Oracle.Status.Pending) break;
            if (st == V3Oracle.Status.Lost) {
                // past an intact ticket nothing is lost, so a second Lost cannot occur; the guard bounds the loop
                if (jumped) break;
                jumped = true;
                s = _firstNotLost(pool, s + 1, tail);
                continue;
            }
            _secured[s] = _packReading(x, ta, tb);
            ++n;
            // the next barrier: the first ticket this pair does not mature
            s = _firstAtOrAfter(s + 1, tail, ta);
        }
        // casting to 'uint48' is safe because s <= tail, a uint48
        // forge-lint: disable-next-line(unsafe-typecast)
        if (s > _cursor) _cursor = uint48(s);
        return s >= tail;
    }

    /// @dev Sunset, Pool (fix round 3; core.md §5.10). Ahead of a Sunset commit wait the pre-latch tickets, then the
    ///      retire barrier, so it secures both as an Active commit secures what is ahead of it: _secure over the
    ///      pre-latch prefix, then, once nothing there is Pending, the retire barrier's maturing pair at FREEZE_KEY. A
    ///      pre-latch pair still Pending means the freeze pair is too, since its older write comes no earlier. So no
    ///      later overwrite of the ring can take a stored freeze pair from a holder who committed after it was stored,
    ///      and no actor's waiting can change the frozen NAV. A freeze barrier this commit finds Lost (its anchor
    ///      overwritten, which can happen up to two writes before the freeze pair itself goes) re-latches here, at the
    ///      commit (fix round 4; re-review oracle Low): the first commit or advance after the loss fixes the moment, so
    ///      no later poke's timing can pick every holder's frozen NAV. Applies nothing. Feed: nothing (rounds are kept
    ///      by id).
    function _secureSunset() internal {
        Cfg memory c = _cfg();
        // Feed rounds are kept by id and V4 readings for good: nothing to secure
        if (c.kind != MarketKind.Pool) return;
        uint256 head = _head;
        uint256 end = _firstAtOrAfter(head, _tail, _retireTime);
        if (head < end && !_secure(c.source, head, end)) return;
        if (_secured[FREEZE_KEY] != 0) return;
        Barrier memory bar = _retireBarrier();
        (V3Oracle.Status st, uint32 ta, uint32 tb, int256 x) = V3Oracle.maturing(c.source, bar.t, bar.k);
        if (st == V3Oracle.Status.Ready) _secured[FREEZE_KEY] = _packReading(x, ta, tb);
        else if (st == V3Oracle.Status.Lost) _relatch(c, 0);
    }

    /// @dev A lost freeze pair (fix round 3; core.md §5.10, I12), found by an advance or (fix round 4) by a Sunset
    ///      commit's secure: the retire barrier moves to now and the newest write, as a fresh latch. The next pair
    ///      after it freezes the market and pays the whole move since the last applied reading, as an Active loss
    ///      merges a move into the next pair: a stored move is never forgiven, and whoever re-latches picks only a
    ///      moment, as retire()'s caller does. Tickets keep their places: the pre-latch and post-latch partition stays
    ///      at retireTime. V4 (B2): the lost barrier's time `t` plus PROOF_WINDOW, anchor 0, so the new target is the
    ///      lost one plus PROOF_WINDOW: a second fixed by the lost barrier, never by who executes when. A late
    ///      advance steps through every such second already lost, one read each, to the first one that is not.
    function _relatch(Cfg memory c, uint256 t) internal {
        (uint256 time, uint16 k) = c.kind == MarketKind.Pool
            ? (block.timestamp, V3Oracle.anchor(c.source))
            : (t + V4Reading.PROOF_WINDOW, uint16(0));
        _secured[RELATCH_KEY] = (time << 16) | k;
        // casting to 'uint40' is safe because time is a timestamp: now, or a barrier time plus PROOF_WINDOW
        // forge-lint: disable-next-line(unsafe-typecast)
        emit Relatched(uint40(time), k);
    }

    /// @dev The first id in [lo, hi) whose commitTime is at least `time`, else hi: commitTime is non-decreasing in id.
    function _firstAtOrAfter(uint256 lo, uint256 hi, uint256 time) internal view returns (uint256) {
        while (lo < hi) {
            uint256 mid = (lo + hi) >> 1;
            if (_tickets[mid].commitTime < time) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    /// @dev The first id in [lo, hi) whose anchor is intact, else hi. Loss is monotone in id: a ticket's anchor is the
    ///      newest write at its commit, so anchors follow queue order, and the ring overwrites its oldest write first
    ///      (cardinality grows only at the ring's end), so once a ticket's anchor is gone every earlier ticket's is
    ///      too. The probe is V3Oracle.maturing's own Lost rule.
    function _firstNotLost(address pool, uint256 lo, uint256 hi) internal view returns (uint256) {
        while (lo < hi) {
            uint256 mid = (lo + hi) >> 1;
            TicketData storage t = _tickets[mid];
            if (V3Oracle.lost(pool, t.commitTime, t.anchor)) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    function _packReading(int256 x, uint32 ta, uint32 tb) internal pure returns (uint256) {
        return (uint256(uint88(SafeCastLib.toInt88(x))) << 64) | (uint256(ta) << 32) | tb;
    }

    /// @dev Queues a ticket stamped with this second (D-5, D-6): a mint is referred when its recipient has a bound
    ///      referrer; refundTo is stored only when it differs from the recipient.
    function _enqueue(CommitInfo memory info, address recipient) internal returns (uint256 id) {
        id = _tail;
        // casting to 'uint48' is safe because ids count tickets, one per commit, far below 2^48
        // forge-lint: disable-next-line(unsafe-typecast)
        _tail = uint48(id + 1);
        bool hasRt = info.refundTo != recipient;
        _tickets[id] = TicketData({
            recipient: recipient,
            commitTime: info.commitTime,
            side: uint8(info.side),
            kind: uint8(info.kind),
            referred: info.referrer != address(0),
            hasRefundTo: hasRt,
            anchor: info.anchor,
            feePaid: info.fee > 0,
            amount: info.amount.toUint160(),
            epoch: info.epoch
        });
        if (hasRt) _refundOf[id] = info.refundTo;
        emit Committed(id, msg.sender, recipient, info);
    }

    // ───────────────────────────── advance ─────────────────────────────

    /// @dev An explicit rejected beneficiary reverts; an implicit one (msg.sender) forfeits the bounty (D-43).
    function _run(uint256 budget, address b) internal returns (Progress memory) {
        Ctx memory ctx;
        ctx.code = _code();
        if (b != address(0)) {
            _checkAccount(b, ctx.code);
            (ctx.beneficiary, ctx.bountyOk) = (b, true);
        } else {
            (ctx.beneficiary, ctx.bountyOk) = (msg.sender, !_badAccount(msg.sender, ctx.code));
        }
        ctx.budget = budget;
        ctx.pushes = new Push[](budget);
        ctx.head = _head;
        ctx.tail = _tail;
        ctx.cfg = _cfg();
        _advance(ctx);
        return _finish(ctx);
    }

    /// @dev core.md §5.3. Settles what is due first (I9), then applies the next reading, and repeats within the budget.
    function _advance(Ctx memory ctx) internal {
        while (true) {
            // (1) FIFO: matured tickets in any status, everything once Frozen
            while (ctx.head < ctx.tail) {
                uint256 h = ctx.head;
                SettleMode mode;
                if (_tickets[h].commitTime < _lastTime) {
                    mode = SettleMode.Normal;
                } else if (_status == Status.Frozen) {
                    mode = SettleMode.Forced;
                } else {
                    break;
                }
                if (ctx.steps == ctx.budget) {
                    ctx.more = true;
                    return;
                }
                ctx.head = h + 1;
                _execute(ctx, h, mode);
            }
            // a Frozen market reads neither its source nor the Registry (D-67)
            if (_status == Status.Frozen) return;
            // V4 (B1): once a loss-run freeze is due, it waits only for the tickets committed by then, each settled by
            // its own target below; with none left it freezes now, so a later commit never extends the wait
            uint256 due = ctx.cfg.kind == MarketKind.V4 ? _dueAt() : 0;
            if (due != 0 && (ctx.head == ctx.tail || _tickets[ctx.head].commitTime > due)) {
                _freeze(FreezeReason.Silent);
                continue;
            }
            if (ctx.reads == MAX_READINGS) {
                ctx.more = true;
                return;
            }
            // (2) the next reading
            Barrier memory bar = _barrier(ctx.head, ctx.tail);
            (Find f, Reading memory r, bool secured, address poster) = _next(ctx.cfg, bar, ctx.dec);
            ++ctx.reads;
            if (f == Find.None) {
                // nothing matured the barrier for MAX_WAIT
                if (bar.set && block.timestamp >= uint256(bar.t) + MAX_WAIT) {
                    _freeze(FreezeReason.Silent);
                    continue;
                }
                return;
            }
            if (f == Find.Lost) {
                // V4 (C9): a barrier that has waited MAX_WAIT with no reading applied freezes Silent whether its target
                // is still Pending or already Lost, so whether the first advance after the week comes before or after
                // the next post never decides a forfeit or a loss run; no loss is recorded
                if (ctx.cfg.kind == MarketKind.V4 && bar.set && block.timestamp >= uint256(bar.t) + MAX_WAIT) {
                    _freeze(FreezeReason.Silent);
                    continue;
                }
                // a ticket barrier settles in this step: keep the loss-run update and its settlement together
                if (!bar.retire && ctx.steps == ctx.budget) {
                    ctx.more = true;
                    return;
                }
                // V4: a Lost once the freeze is due, or the Lost that takes its run to MAX_WAIT (the freeze falls due
                // here, C3), settles its own ticket ForcedLost, with the forfeit, and the advance goes on to the next
                // ticket's own target (B1); a Lost retire barrier then freezes the market (its tickets settle Forced)
                if (ctx.cfg.kind == MarketKind.V4 && (due != 0 || _lossRun())) {
                    if (bar.retire) {
                        _freeze(FreezeReason.Silent);
                        continue;
                    }
                    ctx.head = bar.id + 1;
                    _execute(ctx, bar.id, SettleMode.ForcedLost);
                    continue;
                }
                // the freeze reading itself is lost: re-latch, so the next reading freezes the market (fix round 3)
                if (bar.retire) {
                    _relatch(ctx.cfg, bar.t);
                    continue;
                }
                // this ticket's own reading is gone: refund it alone (V4: less the forfeit); the next head is checked
                // on its own (O-8)
                ctx.head = bar.id + 1;
                _execute(ctx, bar.id, SettleMode.Lost);
                continue;
            }
            if (secured) delete _secured[bar.id];
            // V4: the reading's poster earns the proof fees of every ticket it matures (C3), and the retire barrier's
            // one more (B2)
            if (ctx.cfg.kind == MarketKind.V4 && bar.set) _payProofFees(ctx, r.time, poster, bar.retire);
            _apply(r, ctx.cfg);
            ++ctx.readings;
            if (_status == Status.Sunset && _lastTime > _retireTime) _freeze(FreezeReason.Retired);
            // idle Pool or V4: one merged move per call
            if (ctx.cfg.kind != MarketKind.Feed && !bar.set) return;
        }
    }

    /// @dev V4 (C3; core.md §4.6): a Lost barrier, a ticket's or the retire barrier's, found less than MAX_WAIT after
    ///      its time, updates the loss run: a Lost more than GAP after the previous one starts a new run now, and
    ///      nothing else starts or resets one. Returns whether the run has reached MAX_WAIT, which makes the Silent
    ///      freeze due (B1). So losses that recur at most GAP apart (a targeted denial while other targets apply)
    ///      freeze, and isolated ones never accumulate. C9: the run starts at the block time of its first loss, the
    ///      clock lastLossAt and GAP use, not at that barrier's time, so a loss found late never counts the wait
    ///      before it into the run (MAX_WAIT from the barrier's time is the Silent rule's): a freeze needs losses at
    ///      most GAP apart across MAX_WAIT of block time, at least 29 of them. Never called once the freeze is due,
    ///      so lastLossAt then stays at the moment it fell due.
    function _lossRun() internal returns (bool) {
        uint256 last = _secured[LOSS_KEY];
        // casting to 'uint48' is safe because a block timestamp fits 48 bits for millions of years
        // forge-lint: disable-next-line(unsafe-typecast)
        if (last == 0 || block.timestamp > last + GAP) _cursor = uint48(block.timestamp);
        _secured[LOSS_KEY] = block.timestamp;
        return block.timestamp >= uint256(_cursor) + MAX_WAIT;
    }

    /// @dev V4 (B1): the moment the loss run's Silent freeze fell due (lastLossAt, once it is at least runStart +
    ///      MAX_WAIT), else 0. The advance then settles each ticket committed by that moment on its own target and
    ///      freezes once none is left; tickets committed later settle Forced at the frozen NAV. Their commit seconds
    ///      are past every target the freeze waits for (at most due + 1), so none of them matures by a reading.
    function _dueAt() internal view returns (uint256 d) {
        d = _secured[LOSS_KEY];
        if (d < uint256(_cursor) + MAX_WAIT) d = 0;
    }

    /// @dev V4: a loss run is open while now <= lastLossAt + GAP, and for good once its freeze is due (B1); no idle
    ///      reading applies during it (scenario B).
    function _runOpen() internal view returns (bool) {
        uint256 last = _secured[LOSS_KEY];
        return last != 0 && (block.timestamp <= last + GAP || last >= uint256(_cursor) + MAX_WAIT);
    }

    /// @dev V4 (C3): the reading of second tau matures every queued ticket committed before tau, from the barrier on;
    ///      their proof fees leave escrow for its poster (owed, CreditReason.Prover), or for burn when the poster is a
    ///      rejected account. Every one of them paid the fee: tickets committed while Frozen never mature by a
    ///      reading, and every other V4 commit pays proofFee, so the count needs no scan. B2: the retire barrier's
    ///      reading (the freeze reading, latched or re-latched) also earns its poster one proof fee from this market's
    ///      own burn share, capped at what that holds (collectFees keeps it back); a rejected poster's stays there.
    ///      `amount` in ProofFeesPaid is everything the poster earned: tickets · proofFee from escrow, the rest from
    ///      burn.
    function _payProofFees(Ctx memory ctx, uint256 tau, address poster, bool barrier) internal {
        uint256 fee = _proofFee();
        uint256 n = _firstAtOrAfter(ctx.head, ctx.tail, tau) - ctx.head;
        uint256 held = n * fee;
        bool bad = _badAccount(poster, ctx.code);
        uint256 fromBurn = barrier && !bad ? FixedPointMathLib.min(fee, _accruedBurn) : 0;
        uint256 amount = held + fromBurn;
        if (held > 0) {
            // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
            // forge-lint: disable-next-line(unsafe-typecast)
            _escrow -= uint128(held);
            if (bad) _accruedBurn = (uint256(_accruedBurn) + held).toUint128();
        }
        if (!bad) {
            // casting to 'uint128' is safe because fromBurn is at most accruedBurn, itself a uint128
            // forge-lint: disable-next-line(unsafe-typecast)
            if (fromBurn > 0) _accruedBurn -= uint128(fromBurn);
            _credit(poster, amount, CreditReason.Prover, ctx.head);
        }
        // casting to 'uint40' is safe because tau is a uint32 second
        // forge-lint: disable-next-line(unsafe-typecast)
        emit ProofFeesPaid(uint40(tau), poster, n, amount);
    }

    /// @dev Sunset puts the retire barrier ahead of every ticket committed at or after the latch.
    function _barrier(uint256 h, uint256 tail) internal view returns (Barrier memory b) {
        bool sunset = _status == Status.Sunset;
        if (h < tail) {
            TicketData storage t = _tickets[h];
            uint40 ct = t.commitTime;
            if (!sunset || ct < _retireTime) return Barrier(true, false, ct, t.anchor, h);
        }
        if (sunset) return _retireBarrier();
    }

    /// @dev The retire barrier: the latch (retireTime, retireAnchor), or its re-latch once a freeze pair was lost. Its
    ///      secured pair, if any, is at FREEZE_KEY.
    function _retireBarrier() internal view returns (Barrier memory) {
        uint256 rl = _secured[RELATCH_KEY];
        if (rl == 0) return Barrier(true, true, _retireTime, _retireAnchor, FREEZE_KEY);
        // casting to 'uint40' and 'uint16' is safe because _relatch packed a timestamp and an anchor
        // forge-lint: disable-next-line(unsafe-typecast)
        return Barrier(true, true, uint40(rl >> 16), uint16(rl), FREEZE_KEY);
    }

    /// @dev Pool without a barrier: the newest pair, if newer than the last. Pool with a barrier (a ticket or the retire
    ///      barrier): the reading a commit secured for it, else its maturing pair (Lost when its own anchor is gone).
    ///      Feed: the next round, whatever the barrier; the cache carries the feed's class, so on a Pool-class feed a
    ///      valid round matures at its observation time less POOL_LAG instead of FEED_LAG, its flags unread (no
    ///      CLOSURE, no STEP). `secured` marks a secured reading. V4 without a barrier: the newest proven reading when at most IDLE_AGE old, newer
    ///      than the last, and no loss run is open; with one: the reading of the barrier's second plus one (Lost when it
    ///      can never be proven), with its poster.
    function _next(Cfg memory c, Barrier memory bar, FeedReading.Cache memory dec)
        internal
        view
        returns (Find, Reading memory r, bool secured, address poster)
    {
        if (c.kind == MarketKind.Feed) {
            dec.pool = c.feedClass == FeedClass.Pool;
            (Find ff, Reading memory fr) = FeedReading.next(c.source, _cursor, _lastObs, _lastTime, dec);
            return (ff, fr, false, address(0));
        }
        if (c.kind == MarketKind.V4) return _nextV4(c.source, bar);
        uint32 ta;
        uint32 tb;
        int256 x;
        if (!bar.set) {
            bool ok;
            (ok, ta, tb, x,) = V3Oracle.newest(c.source);
            if (!ok) return (Find.None, r, false, address(0));
        } else {
            uint256 w = _secured[bar.id];
            if (w != 0) {
                secured = true;
                // casting to 'uint32', 'uint88' and 'int88' is safe because _packReading wrote these fields from two
                // uint32 timestamps and an int88 tick
                // forge-lint: disable-next-line(unsafe-typecast)
                (ta, tb, x) = (uint32(w >> 32), uint32(w), int256(int88(uint88(w >> 64))));
            } else {
                V3Oracle.Status st;
                (st, ta, tb, x) = V3Oracle.maturing(c.source, bar.t, bar.k);
                if (st == V3Oracle.Status.Lost) return (Find.Lost, r, false, address(0));
                if (st != V3Oracle.Status.Ready) return (Find.None, r, false, address(0));
            }
        }
        // a pair at or before the last applied one is no reading
        if (tb <= _lastObs) return (Find.None, r, false, address(0));
        return (Find.Found, _poolReading(x, ta, tb), secured, address(0));
    }

    /// @dev _next on a V4 market (C3). A barrier's target second is a function of its time alone, so nothing a poster
    ///      or a poker does picks it; the lastObs guard never refuses one, since every reading
    ///      applied before a barrier's target is of an earlier second.
    function _nextV4(address src, Barrier memory bar)
        internal
        view
        returns (Find, Reading memory r, bool, address poster)
    {
        uint32 tau;
        int256 x;
        if (!bar.set) {
            if (_runOpen()) return (Find.None, r, false, address(0));
            bool ok;
            (ok, tau, x) = V4Reading.newest(src, V4Reading.IDLE_AGE);
            if (!ok || tau <= _lastObs) return (Find.None, r, false, address(0));
            return (Find.Found, _v4Reading(x, tau), false, address(0));
        }
        IV4PoolOracle.Status st;
        (st, tau, x, poster) = V4Reading.maturing(src, bar.t);
        if (st == IV4PoolOracle.Status.Lost) return (Find.Lost, r, false, address(0));
        if (st != IV4PoolOracle.Status.Ready || tau <= _lastObs) return (Find.None, r, false, address(0));
        return (Find.Found, _v4Reading(x, tau), false, poster);
    }

    /// @dev A V4 reading: its time and obs are its second.
    function _v4Reading(int256 x, uint32 tau) internal pure returns (Reading memory r) {
        r.tickWad = x;
        r.time = tau;
        r.obs = tau;
        r.valid = true;
    }

    function _poolReading(int256 x, uint32 ta, uint32 tb) internal pure returns (Reading memory r) {
        r.tickWad = x;
        r.time = ta;
        r.obs = tb;
        r.valid = true;
    }

    /// @dev core.md §5.4. The base advances on every reading and only the
    ///      transfer is gated: on Pool and Feed nothing pays while a side is dead (D-36), and a Feed step moves the
    ///      base unpaid: a round the signers flag STEP whose move is at least MAX_STEP_TICK_WAD (the Solana line's
    ///      stock rule; an unflagged move of any size pays). V4 (V4-21): a reading pays lossPayment at participation
    ///      ρ(min supply) (SettleMath.participate), so nothing pays while a side is empty and a side below
    ///      MIN_LIVE_SUPPLY plays at reduced size; no single ticket can switch a side on or off.
    function _apply(Reading memory r, Cfg memory c) internal {
        if (!r.valid) {
            _cursor = r.cursor;
            emit ReadingSkipped(r.roundId, r.skip);
            return;
        }
        int256 d = r.tickWad - _lastTickWad;
        // the tick is the log price of token0 in token1 (Pool) or of the asset in USD (Feed)
        int256 du = c.upOnRise ? d : -d;
        uint256 paid;
        bool v4 = c.kind == MarketKind.V4;
        uint256 sMin = FixedPointMathLib.min(_sides[0].supply, _sides[1].supply);
        bool plays = v4 ? sMin != 0 : sMin >= MIN_LIVE_SUPPLY;
        bool step = c.kind == MarketKind.Feed && r.flags & FeedReading.STEP != 0 && FeedMath.isStep(d);
        if (du != 0 && plays && !step) {
            (uint256 w, uint256 l) = du > 0 ? (0, 1) : (1, 0);
            uint256 loser = _sides[l].pot;
            // casting to 'uint256' is safe because du != 0 and |du| <= 2 · 887272e18
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 move = uint256(du > 0 ? du : -du);
            paid = KeepMath.lossPayment(loser, KeepMath.keepWad(c.leverage, move), DUST);
            if (v4) paid = SettleMath.participate(paid, sMin, V, MIN_LIVE_SUPPLY);
            // casting to 'uint96' is safe because paid <= loser, itself a uint96
            // forge-lint: disable-next-line(unsafe-typecast)
            _sides[l].pot = uint96(loser - paid);
            _sides[w].pot = (uint256(_sides[w].pot) + paid).toUint96();
        }
        _lastTickWad = SafeCastLib.toInt88(r.tickWad);
        if (r.time > _lastTime) _lastTime = r.time;
        _lastObs = r.obs;
        if (c.kind == MarketKind.Feed) _cursor = r.cursor;
        emit Rebalanced(r.time, r.obs, r.roundId, r.tickWad, du, du > 0, paid, _sides[0].pot, _sides[1].pot);
    }

    function _freeze(FreezeReason reason) internal {
        _status = Status.Frozen;
        emit Frozen(reason, _sides[0].pot, _sides[1].pot);
    }

    // ───────────────────────────── execution ─────────────────────────────

    /// @dev The outer frame of one ticket (core.md §5.6): a gas-checked self-call, then the ticket's deletion. Only a
    ///      revert inside quarantines; a success of any other shape is a bug and reverts the call (I27).
    function _execute(Ctx memory ctx, uint256 id, SettleMode mode) internal {
        TicketData memory t = _tickets[id];
        if (mode == SettleMode.Normal && t.kind == uint8(Kind.Mint)) _prepareRoll(t);
        (bool ok, bytes memory ret) = _settle(id, SettleTerms(mode, ctx.beneficiary, ctx.bountyOk));
        if (!ok) {
            // casting to 'bytes4' is intended: the revert's error selector
            // forge-lint: disable-next-line(unsafe-typecast)
            _quarantine(id, t, ret.length >= 4 ? bytes4(ret) : bytes4(0), mode);
        } else {
            SettleOut memory o = abi.decode(ret, (SettleOut));
            ctx.bounty += o.bounty;
            if (o.pushAmount > 0) ctx.pushes[ctx.nPushes++] = Push(o.pushTo, o.pushAmount, id);
        }
        delete _tickets[id];
        if (t.hasRefundTo) delete _refundOf[id];
        ++ctx.steps;
        ctx.lastId = id;
    }

    /// @dev The settlement self-call with exactly TICKET_GAS (EIP-150 checked) and a 96-byte reply bound. A success
    ///      must return exactly 3 words; anything else is a bug and reverts the whole call, never a quarantine.
    function _settle(uint256 id, SettleTerms memory terms) internal returns (bool ok, bytes memory ret) {
        uint256 need = TICKET_GAS * 64 / 63 + SETTLE_RESERVE;
        if (gasleft() < need) revert InsufficientGas(need, gasleft());
        bool exceeded;
        (ok, exceeded, ret) =
            LibCall.tryCall(address(this), 0, TICKET_GAS, 96, abi.encodeCall(IMarketApi.settleTicket, (id, terms)));
        if (ok) assert(!exceeded && ret.length == 96);
    }

    /// @dev Storage only: no fee, no bounty, no token call (OD-12, D-58). A mint's gross is owed to refundTo; a
    ///      redeem's shares stay in custody for anyone's reclaim. V4 (C3): an unmatured ticket's proof fee (every mode
    ///      but Normal; a matured one's was paid at its reading) is owed to refundTo too, and nothing is forfeited.
    function _quarantine(uint256 id, TicketData memory t, bytes4 sel, SettleMode mode) internal {
        address to = _refundTo(id, t);
        uint256 fee = mode == SettleMode.Normal ? 0 : _feeOf(t);
        if (t.kind == uint8(Kind.Mint)) {
            // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
            // forge-lint: disable-next-line(unsafe-typecast)
            _escrow -= uint128(t.amount + fee);
            _credit(to, t.amount + fee, CreditReason.Quarantined, id);
        } else {
            _releaseEscrow(t);
            _stuck[id] = Stuck(to, t.side, t.epoch, t.amount);
            if (fee > 0) {
                // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
                // forge-lint: disable-next-line(unsafe-typecast)
                _escrow -= uint128(fee);
                _credit(to, fee, CreditReason.ProofFeeRefund, id);
            }
        }
        emit Quarantined(id, to, Kind(t.kind), Side(t.side), t.amount, sel);
    }

    /// @dev core.md §5.7. No gate or status test: a matured mint fills in any status (V2-26).
    function _execMint(uint256 id, TicketData memory t, address to, SettleTerms calldata terms)
        internal
        returns (SettleOut memory)
    {
        // the market froze before it matured: the gross and any proof fee back (C3)
        if (terms.mode == SettleMode.Forced) {
            uint256 back = t.amount + _feeOf(t);
            // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
            // forge-lint: disable-next-line(unsafe-typecast)
            _escrow -= uint128(back);
            return _refund(id, to, back, RefundReason.Unmatured);
        }
        _escrow -= uint128(t.amount);
        SettleMath.Mint memory m = SettleMath.mint(t.amount, _book(t.side), t.referred, _consts(), _isV4());
        // P1 follow-up: a side whose epoch counter is spent cannot roll, so the shares would pass MAX_SUPPLY: SupplyCap
        if (m.outcome == SettleMath.MintOutcome.Fill && m.rolls && _sides[t.side].epoch == type(uint32).max) {
            m.outcome = SettleMath.MintOutcome.SupplyCap;
        }
        if (m.outcome != SettleMath.MintOutcome.Fill) {
            return _refund(id, to, t.amount, RefundReason(uint8(m.outcome)));
        }
        if (m.rolls) _roll(t.side, m.rolledSupply);
        return _fillMint(id, t, terms, m);
    }

    /// @dev Fix round 4 (core.md §5.12): closes side si's epoch e and opens e + 1. The closing epoch's pool is its
    ///      whole supply (its tokens, the claim of epoch e - 1 and the custody of its pending redeems) against
    ///      `rolled` new units, the side's supply from now on. The new epoch's token is normally already deployed by
    ///      the outer frame (_prepareRoll), so this settlement's TICKET_GAS pays only the roll's storage; it deploys
    ///      it here only if not.
    function _roll(uint8 si, uint256 rolled) internal {
        SideData storage sd = _sides[si];
        uint256 e = sd.epoch;
        // P1 follow-up: checked, so the counter never wraps to 0 (and _ekey never aliases side 1's epochs);
        // _execMint refunds a mint at the last epoch with SupplyCap first, so this never reverts
        uint32 n = SafeCastLib.toUint32(e + 1);
        uint256 rest = sd.supply;
        _epochPool[_ekey(si, e)] = (rest << 128) | rolled;
        address token = _epochTokenFor(si, n);
        // casting to 'uint128' is safe because rolled <= MAX_SUPPLY = 2^127 (SettleMath.mint refunds SupplyCap above)
        // forge-lint: disable-next-line(unsafe-typecast)
        (sd.supply, sd.epoch, sd.escrowShares) = (uint128(rolled), n, 0);
        emit EpochRolled(Side(si), n, token, rest, rolled);
    }

    /// @dev The outer frame of a Normal mint (fix round 4): when the settlement will roll the side (the same
    ///      SettleMath.mint on the same storage), deploys and binds the next epoch's token first, outside the
    ///      settlement's gas. Idempotent; a quarantined settlement leaves the token for the next roll. A mint that
    ///      cannot reach the bound skips the dry run: its shares are at most gross · (supply + V) / (pot + A), since
    ///      net <= gross and the price base is at least the pot (the product stays below 2^256: gross < 2^128, the
    ///      escrow's width, and supply + V < 2^128).
    function _prepareRoll(TicketData memory t) internal {
        SideData storage sd = _sides[t.side];
        uint256 supply = sd.supply;
        if (uint256(t.amount) * (supply + V) <= (SettleMath.MAX_SUPPLY - supply) * (uint256(sd.pot) + A)) return;
        SettleMath.Mint memory m = SettleMath.mint(t.amount, _book(t.side), t.referred, _consts(), _isV4());
        uint256 e = _sides[t.side].epoch;
        // at the last epoch the settlement refunds SupplyCap instead (P1 follow-up)
        if (m.outcome == SettleMath.MintOutcome.Fill && m.rolls && e < type(uint32).max) _epochTokenFor(t.side, e + 1);
    }

    /// @dev Epoch n's token of side si, deploying and binding it on first use: a SideToken clone this market deploys
    ///      at the deterministic salt ListingLib.epochSalt(si, n) = si << 32 | n (the first 20 bytes are
    ///      zero) and binds to itself. n is at most type(uint32).max, so the keys and salts of the two sides never
    ///      meet. The token is already in _ownToken (marked when epoch n - 1's was deployed, or by seed() for n = 1);
    ///      epoch n + 1's address is marked here (P1 follow-up).
    function _epochTokenFor(uint8 si, uint256 n) internal returns (address token) {
        uint256 key = _ekey(si, n);
        token = _epochToken[key];
        if (token != address(0)) return token;
        address impl = _sideImpl();
        token = SideTokenClones.deploy(impl, ListingLib.epochSalt(si, n), address(this));
        _epochToken[key] = token;
        _ownToken[token] = true;
        if (n < type(uint32).max) _markNext(impl, si, n + 1);
        (string memory nm, string memory sy) = _epochNames(si, n);
        // our own clone, just deployed: it binds to this market (SideToken lets a market its factory created bind
        // itself; it reads the factory's isMarket). The call runs SideToken's code and that one view of our factory,
        // and calls nothing back, under this market's lock (Slither's reentrancy findings on the frames above it are
        // this trusted call)
        // slither-disable-next-line reentrancy-no-eth,reentrancy-benign,reentrancy-events
        ISideToken(token).initialize(address(this), si, nm, sy);
    }

    /// @dev Marks epoch n's token address of side si before it exists, so no commit can name it as a payee (P1
    ///      follow-up): its CREATE2 address from this market, the salt epochSalt(si, n) and the implementation.
    function _markNext(address impl, uint8 si, uint256 n) internal {
        _ownToken[SideTokenClones.predict(impl, ListingLib.epochSalt(si, n), address(this))] = true;
    }

    /// @dev Epoch n's names from epoch 0's (ListingLib.epochNames: " #n" and "n", cut to fit 31 bytes).
    function _epochNames(uint8 si, uint256 n) internal view returns (string memory nm, string memory sy) {
        ISideToken t0 = ISideToken(_tokenAt(si, 0));
        return ListingLib.epochNames(t0.name(), t0.symbol(), n);
    }

    /// @dev The implementation this market clone points to, the router (core/Market.sol): Solady's CWIA clone is the
    ///      EIP-1167 runtime with the args after it, so it names its implementation at _IMPL_OFFSET of its own code.
    function _implementation() internal view returns (address impl) {
        assembly ("memory-safe") {
            mstore(0x00, 0)
            extcodecopy(address(), 0x0c, _IMPL_OFFSET, 0x14)
            impl := mload(0x00)
        }
    }

    /// @dev The SideToken implementation: epoch 0's UP token is its EIP-1167 clone (SideTokenClones' runtime).
    function _sideImpl() internal view returns (address impl) {
        address t = _addrArg(MarketArgs.UP_TOKEN);
        assembly ("memory-safe") {
            mstore(0x00, 0)
            extcodecopy(t, 0x0c, _IMPL_OFFSET, 0x14)
            impl := mload(0x00)
        }
    }

    /// @dev A redeem ticket leaving custody: only the current epoch's are counted in escrowShares.
    function _releaseEscrow(TicketData memory t) internal {
        SideData storage sd = _sides[t.side];
        if (t.epoch == sd.epoch) sd.escrowShares -= t.amount;
    }

    function _fillMint(uint256 id, TicketData memory t, SettleTerms calldata terms, SettleMath.Mint memory m)
        internal
        returns (SettleOut memory o)
    {
        FeeMath.Split memory f = m.split;
        SideData storage own = _sides[t.side];
        own.pot = (uint256(own.pot) + f.toOwn + f.net).toUint96();
        // casting to 'uint128' is safe because SettleMath keeps a filled supply at most MAX_SUPPLY = 2^127
        // forge-lint: disable-next-line(unsafe-typecast)
        own.supply = uint128(uint256(own.supply) + m.shares);
        SideData storage other = _sides[1 - t.side];
        other.pot = (uint256(other.pot) + f.toOther).toUint96();
        o.bounty = _executorBounty(terms, f.bounty);
        // V4-21: the own cut the side does not keep at its participation after the fill is ownerless (0 elsewhere)
        _accruedBurn = (uint256(_accruedBurn) + f.burn + (f.bounty - o.bounty) + m.mechToBurn).toUint128();
        address ref = t.referred ? _referrer[t.recipient] : address(0);
        _credit(ref, f.referrer, CreditReason.Referrer, id);
        if (m.revives) emit SideLive(Side(t.side), true, own.supply);
        _emitSettled(id, t, terms, f, o.bounty, m.mechToBurn, m.shares, m.navE36, 0);
        // after every write: a revert quarantines (D-58)
        ISideToken(_token(Side(t.side))).mint(t.recipient, m.shares);
    }

    /// @dev core.md §5.8 with V2F-03 and V2F-20 (SettleMath.redeem). Never reads the Registry or the BurnVault.
    function _execRedeem(uint256 id, TicketData memory t, SettleTerms calldata terms)
        internal
        returns (SettleOut memory o)
    {
        SideData storage own = _sides[t.side];
        uint256 cur = own.epoch;
        uint256 sh = t.amount;
        // fix round 4: shares of a closed epoch convert first (their pools move), into the current epoch's units
        if (t.epoch == cur) own.escrowShares -= sh;
        else sh = _carry(t.side, t.epoch, cur, sh);
        SettleMath.Redeem memory r = SettleMath.redeem(sh, _book(t.side), _status == Status.Frozen, _consts(), _isV4());
        FeeMath.Split memory f = r.split;
        own.pot = uint96(uint256(own.pot) - r.gross + f.toOwn - r.swept);
        // casting to 'uint128' is safe because sh <= supply, a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        own.supply = uint128(uint256(own.supply) - sh);
        SideData storage other = _sides[1 - t.side];
        other.pot = (uint256(other.pot) + f.toOther).toUint96();
        o.bounty = _executorBounty(terms, f.bounty);
        _accruedBurn = (uint256(_accruedBurn) + f.burn + (f.bounty - o.bounty) + r.mechToBurn + r.swept).toUint128();
        if (r.swept > 0) emit DeadPotSwept(Side(t.side), r.swept);
        if (r.liveBefore && !r.liveAfter) emit SideLive(Side(t.side), false, own.supply);
        _forcedRedeemFee(id, t, terms.mode);
        _emitSettled(id, t, terms, f, o.bounty, r.mechToBurn, r.gross, r.navE36, sh);
        (o.pushTo, o.pushAmount) = (t.recipient, f.net);
        // from custody, in the ticket's own epoch's token; a revert quarantines
        ISideToken(_tokenAt(t.side, t.epoch)).burn(t.amount);
    }

    /// @dev V4 (C3): a Forced redeem's proof fee (a Silent or Retired freeze before it matured, or a Frozen commit,
    ///      which paid none) leaves escrow, back to refundTo. Normal: the fee was paid at the maturing reading. A
    ///      ForcedLost redeem never comes here: it settles as a Lost one (_lostRedeem, VF1-1).
    function _forcedRedeemFee(uint256 id, TicketData memory t, SettleMode mode) internal {
        if (mode == SettleMode.Normal) return;
        uint256 fee = _feeOf(t);
        // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        if (fee > 0) _escrow -= uint128(fee);
        _credit(_refundTo(id, t), fee, CreditReason.ProofFeeRefund, id);
    }

    /// @dev B3: FORFEIT_BPS of `x`, rounded up, so it never rounds toward the dropper; at most x for every x.
    function _forfeitOf(uint256 x) internal pure returns (uint256) {
        return FixedPointMathLib.mulDivUp(x, FORFEIT_BPS, BPS);
    }

    /// @dev V4 (C3): a Lost mint, or a ForcedLost one (its own target Lost once a loss-run freeze is due, B1), returns
    ///      its gross less FORFEIT_BPS of it, rounded up (B3); that slice and the proof fee go to burn. The gross never
    ///      entered a pot, so no holder's NAV moves.
    function _lostMint(uint256 id, TicketData memory t, address to, SettleMode mode)
        internal
        returns (SettleOut memory)
    {
        uint256 fee = _feeOf(t);
        uint256 forfeit = _forfeitOf(t.amount);
        // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        _escrow -= uint128(t.amount + fee);
        _accruedBurn = (uint256(_accruedBurn) + forfeit + fee).toUint128();
        emit Forfeited(id, forfeit + fee, 0, fee);
        RefundReason why = mode == SettleMode.Lost ? RefundReason.ReadingLost : RefundReason.Unmatured;
        return _refund(id, to, t.amount - forfeit, why);
    }

    /// @dev V4 (C3): a Lost redeem, or a ForcedLost one (its own target Lost once a loss-run freeze is due, B1;
    ///      VF1-1), gives FORFEIT_BPS of its shares, rounded up (B3: at least one share, never more than the ticket's;
    ///      _slice), redeemed at the current NAV (converted first for an old epoch, pro rata of each pool), with the
    ///      HYPE moved from the pot to burn and those tokens burned from custody; the rest of its shares go back to
    ///      refundTo (Refunded: ReadingLost, or Unmatured for ForcedLost, as a mint's), and its proof fee to burn. A
    ///      ForcedLost redeem so never exits at the last applied NAV: the shares it keeps exit at the frozen NAV, as
    ///      every holder's do. The slice's HYPE is floor(units · (pot + A) / (supply + V)), capped so the pot keeps
    ///      DUST: rounded toward the pot, so no other holder's NAV falls. The shares it returns bear every later move
    ///      at the side's participation (V4-21), which the slice lowers by its own units only; an emptied side's
    ///      residue above DUST is swept to burn, as a redeem does.
    function _lostRedeem(uint256 id, TicketData memory t, address to, SettleMode mode)
        internal
        returns (SettleOut memory out)
    {
        _releaseEscrow(t);
        uint256 fee = _feeOf(t);
        // casting to 'uint128' is safe because the amount is held in escrow, itself a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        if (fee > 0) _escrow -= uint128(fee);
        (uint256 fs, uint256 units) = _slice(t);
        uint256 eth = _redeemSlice(t.side, units);
        _accruedBurn = (uint256(_accruedBurn) + eth + fee).toUint128();
        emit Forfeited(id, eth + fee, fs, fee);
        emit Refunded(
            id, to, t.amount - fs, mode == SettleMode.Lost ? RefundReason.ReadingLost : RefundReason.Unmatured
        );
        ISideToken token = ISideToken(_tokenAt(t.side, t.epoch));
        if (fs > 0) token.burn(fs);
        // the rest back from custody, in its own epoch's token; it returns true or reverts
        // slither-disable-next-line unchecked-transfer (our own SideToken: Solady ERC20, true or a revert)
        token.transfer(to, t.amount - fs); // forge-lint: disable-line(erc20-unchecked-transfer)
        return out;
    }

    /// @dev A Lost or ForcedLost redeem's slice, as `fs` tokens of the ticket's own epoch and the `units` of the current
    ///      epoch they carry into: exactly ceil(FORFEIT_BPS) of the ticket's shares (B3). V4-21 retires VF3-1's cap
    ///      (V4-20): under continuous participation a slice lowers the side's participation by its own units only, so
    ///      it can switch no move off and the full forfeit applies in every case.
    function _slice(TicketData memory t) internal returns (uint256 fs, uint256 units) {
        fs = _forfeitOf(t.amount);
        uint256 cur = _sides[t.side].epoch;
        units = t.epoch == cur ? fs : _carry(t.side, t.epoch, cur, fs);
    }

    /// @dev Takes `units` (current epoch) out of side si at its NAV, rounded toward the pot and capped so the pot keeps
    ///      DUST, and returns that HYPE for the caller's burn; an emptied side's residue above DUST accrues to burn here
    ///      (DeadPotSwept), as a redeem's does. A slice that takes the side below MIN_LIVE_SUPPLY emits SideLive(false),
    ///      as a redeem fill does (V4-21: full participation off; the side still plays at reduced size).
    function _redeemSlice(uint8 si, uint256 units) internal returns (uint256 eth) {
        SideData storage own = _sides[si];
        uint256 supply = own.supply;
        uint256 pot = own.pot;
        eth = NavMath.ethForRedeem(units, pot, supply, V, A);
        if (eth > pot - DUST) eth = pot - DUST;
        uint256 after_ = supply - units;
        uint256 swept = after_ == 0 && pot - eth > DUST ? pot - eth - DUST : 0;
        // casting to 'uint96' and 'uint128' is safe because both only fell
        // forge-lint: disable-next-line(unsafe-typecast)
        (own.pot, own.supply) = (uint96(pot - eth - swept), uint128(after_));
        if (swept > 0) {
            _accruedBurn = (uint256(_accruedBurn) + swept).toUint128();
            emit DeadPotSwept(Side(si), swept);
        }
        if (supply >= MIN_LIVE_SUPPLY && after_ < MIN_LIVE_SUPPLY) emit SideLive(Side(si), false, after_);
    }

    /// @dev min(execBountyCap, the ticket's bounty share) for an accepted beneficiary, else 0 (D-43).
    function _executorBounty(SettleTerms calldata terms, uint256 share) internal view returns (uint256) {
        return terms.bountyOk ? FeeMath.executorBounty(_uintArg(MarketArgs.EXEC_BOUNTY_CAP, 12), share) : 0;
    }

    /// @dev FeesAccrued and Executed for one settled ticket. `amount` is a mint's shares or a redeem's gross, and
    ///      `units` a redeem's shares in the current epoch (the ticket's amount once converted).
    function _emitSettled(
        uint256 id,
        TicketData memory t,
        SettleTerms calldata terms,
        FeeMath.Split memory f,
        uint256 xb,
        uint256 mechToBurn,
        uint256 amount,
        uint256 navE36,
        uint256 units
    ) internal {
        bool isMint = t.kind == uint8(Kind.Mint);
        FeeSplit memory fs;
        (fs.kind, fs.side, fs.fee, fs.toOwnPot, fs.toOtherPot) = (Kind(t.kind), Side(t.side), f.fee, f.toOwn, f.toOther);
        (fs.burn, fs.bountyShare, fs.executorBounty, fs.referrerAmount) = (f.burn, f.bounty, xb, f.referrer);
        fs.mechToBurn = mechToBurn;
        address ref = isMint && t.referred ? _referrer[t.recipient] : address(0);
        emit FeesAccrued(id, ref, fs);
        Execution memory e;
        (e.kind, e.side, e.forced) = (fs.kind, fs.side, terms.mode != SettleMode.Normal);
        (e.shares, e.gross) = isMint ? (amount, uint256(t.amount)) : (units, amount);
        (e.fee, e.net, e.navE36, e.readingTime) = (f.fee, f.net, navE36, _lastTime);
        (e.upPot, e.downPot, e.epoch) = (_sides[0].pot, _sides[1].pot, _sides[t.side].epoch);
        emit Executed(id, t.recipient, terms.beneficiary, e);
    }

    /// @dev A whole refund: no fee, no bounty; pushed after every write.
    function _refund(uint256 id, address to, uint256 amount, RefundReason why) internal returns (SettleOut memory) {
        emit Refunded(id, to, amount, why);
        return SettleOut(to, amount, 0);
    }

    /// @dev Writes the head once, credits the bounty, then pushes, each with its stipend; a failed push is owed (D-7).
    function _finish(Ctx memory ctx) internal returns (Progress memory) {
        _head = uint48(ctx.head);
        if (ctx.bounty > 0) _credit(ctx.beneficiary, ctx.bounty, CreditReason.Executor, ctx.lastId);
        uint256 stipend = _uintArg(MarketArgs.PUSH_STIPEND, 4);
        uint256 need = stipend * 64 / 63 + PUSH_RESERVE;
        for (uint256 i; i < ctx.nPushes; ++i) {
            Push memory p = ctx.pushes[i];
            if (gasleft() < need) revert InsufficientGas(need, gasleft());
            if (!SafeTransferLib.trySafeTransferETH(p.to, p.amount, stipend)) {
                _credit(p.to, p.amount, CreditReason.FailedPush, p.id);
            }
        }
        return Progress(ctx.readings, ctx.steps, ctx.bounty, ctx.more);
    }

    function _credit(address a, uint256 amount, CreditReason reason, uint256 id) internal {
        if (amount == 0) return;
        _owed[a] += amount;
        _totalOwed = (uint256(_totalOwed) + amount).toUint128();
        emit Credited(a, id, reason, amount);
    }

    // ───────────────────────────── payments ─────────────────────────────

    /// @dev What collectFees() sends now: accrued burn, less one proof fee (capped at it) on a V4 market that is not
    ///      Frozen (B2).
    function _collectible() internal view returns (uint256 amount) {
        amount = _accruedBurn;
        if (_status != Status.Frozen && _isV4()) amount -= FixedPointMathLib.min(amount, _proofFee());
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @notice IMarketApi's.
    function params() external view returns (Params memory p) {
        return Params(REGISTRY, BURN_VAULT, WETH, DUST, V, A, MIN_LIVE_SUPPLY, MIN_MINT_FLOOR);
    }

    // ───────────────────────────── internals ─────────────────────────────

    function _live(Side s) internal view returns (bool) {
        return _sides[uint8(s)].supply >= MIN_LIVE_SUPPLY;
    }

    function _payout(uint8 si, uint256 shares, bool frozen) internal view returns (uint256) {
        SettleMath.Book memory b = _book(si);
        if (shares == 0 || shares > b.ownSupply) return 0;
        return SettleMath.redeem(shares, b, frozen, _consts(), _isV4()).split.net;
    }

    /// @dev Side si's pots and supplies, own side first.
    function _book(uint8 si) internal view returns (SettleMath.Book memory b) {
        SideData storage own = _sides[si];
        SideData storage other = _sides[1 - si];
        (b.ownPot, b.ownSupply, b.otherPot, b.otherSupply) = (own.pot, own.supply, other.pot, other.supply);
    }

    function _consts() internal view returns (SettleMath.Consts memory) {
        return SettleMath.Consts(V, A, DUST, MIN_LIVE_SUPPLY);
    }

    /// @dev The clone's proof fee (V4; 0 on Pool and Feed, which seed() enforces).
    function _proofFee() internal view returns (uint256) {
        return _uintArg(MarketArgs.PROOF_FEE, 8);
    }

    /// @dev What a commit pays on top (C3): the proof fee on a V4 market that is not Frozen, else 0.
    function _fee(Status st) internal view returns (uint256) {
        return st != Status.Frozen && _isV4() ? _proofFee() : 0;
    }

    /// @dev The proof fee a ticket paid and still holds in escrow until it matures or settles.
    function _feeOf(TicketData memory t) internal view returns (uint256) {
        return t.feePaid ? _proofFee() : 0;
    }

    function _isV4() internal view returns (bool) {
        return _argWord(MarketArgs.KIND) >> 248 == uint256(MarketKind.V4);
    }

    function _refundTo(uint256 id, TicketData memory t) internal view returns (address) {
        return t.hasRefundTo ? _refundOf[id] : t.recipient;
    }

    function _ticketView(uint256 id) internal view returns (Ticket memory) {
        TicketData memory t = _tickets[id];
        return Ticket(
            t.recipient,
            t.commitTime,
            Side(t.side),
            Kind(t.kind),
            t.referred,
            t.anchor,
            t.amount,
            _refundTo(id, t),
            t.epoch,
            t.feePaid
        );
    }

    /// @dev The Market's own code, which can never claim: [the router this clone points to, its four facets in the
    ///      router's order], SELF (the facet running) among them. The router is read from the clone's own code
    ///      (_implementation) and the facets from it, by one bounded staticcall of its facets(), so a call that
    ///      checks several accounts reads them once (E2 review, C1c). Only a reply of four clean address words counts:
    ///      anything else (a clone of some other contract, which is never a listed market) reads as all zeros, and
    ///      _badAccount then refuses every account. A call too starved for the read reverts (_gasCheck).
    function _code() internal view returns (address[5] memory code) {
        address impl = _implementation();
        _gasCheck(FACETS_GAS);
        bytes4 sel = Market.facets.selector;
        assembly ("memory-safe") {
            let p := add(code, 0x20)
            mstore(0x00, sel)
            let ok := staticcall(FACETS_GAS, impl, 0x00, 0x04, p, 0x80)
            let dirty := shr(160, or(or(mload(p), mload(add(p, 0x20))), or(mload(add(p, 0x40)), mload(add(p, 0x60)))))
            switch and(and(ok, eq(returndatasize(), 0x80)), iszero(dirty))
            case 0 {
                mstore(p, 0)
                mstore(add(p, 0x20), 0)
                mstore(add(p, 0x40), 0)
                mstore(add(p, 0x60), 0)
            }
            default { mstore(code, impl) }
        }
    }

    /// @dev D-12: never a recipient, refundTo, beneficiary or referrer. WHYPE credits msg.sender on receive(), so a
    ///      push into it would become WHYPE owned by this market and be lost for good; the Market's own code (`code`,
    ///      read once per call by _code: the router this clone points to and its four facets, SELF among them) can
    ///      never claim, and an unreadable code set refuses every account. A Pool market's own coin is refused too
    ///      (fix round 3): an ERC-20 has no receive(), so a push to it would stay owed to it for good, and shares
    ///      minted to it could never be redeemed (a Feed market's COIN arg is 0, already refused). Another market or
    ///      its side tokens as a payee is an open residual: no cheap check here (it would need a Registry read on the
    ///      claim path), so P2.1's SDK transaction builders must refuse them (impl-notes, fix round 2; port-map).
    ///      Epochs (fix round 4): epoch 0's tokens, and every later epoch's token of this market, current or closed,
    ///      plus (P1 follow-up) each side's next epoch's token before it is deployed (_ownToken, one read): a payee
    ///      checked at commit could otherwise be deployed as that token by a roll ahead of its settlement and be owed
    ///      for good. Tokens two or more epochs ahead are not refused (impl-notes, P1 follow-up): reaching one takes
    ///      two rolls while one ticket waits, and only the account that named that exact address loses.
    function _badAccount(address a, address[5] memory code) internal view returns (bool) {
        if (
            a == address(0) || a == address(this) || a == _tokenAt(0, 0) || a == _tokenAt(1, 0)
                || a == _addrArg(MarketArgs.SOURCE) || a == _addrArg(MarketArgs.COIN)
                || a == _addrArg(MarketArgs.FACTORY) || a == REGISTRY || a == BURN_VAULT || a == MULTICALL3 || a == WETH
                || a == SELF || code[0] == address(0) || a == code[0] || a == code[1] || a == code[2] || a == code[3]
                || a == code[4]
        ) return true;
        return _ownToken[a];
    }

    function _checkAccount(address a, address[5] memory code) internal view {
        if (_badAccount(a, code)) revert BadRecipient(a);
    }

    /// @dev EIP-150: a capped call gets its full cap only while gasleft() >= cap · 64/63 plus what follows it.
    function _gasCheck(uint256 cap) internal view {
        uint256 need = cap * 64 / 63 + CALL_RESERVE;
        if (gasleft() < need) revert InsufficientGas(need, gasleft());
    }

    /// @dev Registry.mintGate(this) as a checked try-staticcall: a revert, a reply other than 64 bytes or a flag word
    ///      above 1 reads as closed.
    function _tryMintGate() internal view returns (bool open, uint256 minMint) {
        _gasCheck(GATE_GAS);
        (bool ok, bool exceeded, bytes memory r) =
            LibCall.tryStaticCall(REGISTRY, GATE_GAS, 64, abi.encodeCall(IRegistry.mintGate, (address(this))));
        if (!ok || exceeded || r.length != 64) return (false, 0);
        (uint256 flag, uint256 min) = abi.decode(r, (uint256, uint256));
        if (flag > 1) return (false, 0);
        return (flag == 1, min);
    }

    /// @dev needsWork's isRetired(this): false on any failure.
    function _tryIsRetired() internal view returns (bool) {
        _gasCheck(GATE_GAS);
        (bool ok, bool exceeded, bytes memory r) =
            LibCall.tryStaticCall(REGISTRY, GATE_GAS, 32, abi.encodeCall(IRegistry.isRetired, (address(this))));
        return ok && !exceeded && r.length == 32 && abi.decode(r, (uint256)) == 1;
    }

    function _lockHeld() internal view returns (bool held) {
        assembly ("memory-safe") {
            held := iszero(iszero(tload(_LOCK_SLOT)))
        }
    }

    // ───────────────────────────── clone args ─────────────────────────────

    /// @dev The 32 bytes of args at `offset`, read from this clone's code (zeros past its end).
    function _argWord(uint256 offset) internal view returns (uint256 w) {
        assembly ("memory-safe") {
            extcodecopy(address(), 0x00, add(_ARGS_OFFSET, offset), 0x20)
            w := mload(0x00)
        }
    }

    function _uintArg(uint256 offset, uint256 size) internal view returns (uint256) {
        return _argWord(offset) >> (256 - 8 * size);
    }

    function _addrArg(uint256 offset) internal view returns (address) {
        return address(uint160(_argWord(offset) >> 96));
    }

    /// @dev The side's current epoch's token.
    function _token(Side s) internal view returns (address) {
        return _tokenAt(uint8(s), _sides[uint8(s)].epoch);
    }

    /// @dev Epoch e's token of side si: the clone arg for epoch 0, else the one its roll deployed.
    function _tokenAt(uint8 si, uint256 e) internal view returns (address) {
        if (e == 0) return _addrArg(si == 0 ? MarketArgs.UP_TOKEN : MarketArgs.DOWN_TOKEN);
        return _epochToken[_ekey(si, e)];
    }

    /// @dev The epoch maps' key: side << 32 | epoch. Epochs stay below 2^32 (_roll's checked cast), so the two sides'
    ///      keys never meet.
    function _ekey(uint8 si, uint256 e) internal pure returns (uint256) {
        return (uint256(si) << 32) | e;
    }

    function _leverageArg() internal view returns (uint16) {
        return uint16(_uintArg(MarketArgs.LEVERAGE, 2));
    }

    function _asPure(function() internal view returns (uint16) f)
        internal
        pure
        returns (function() internal pure returns (uint16) g)
    {
        assembly ("memory-safe") {
            g := f
        }
    }

    function _cfg() internal view returns (Cfg memory c) {
        uint256 w = _argWord(MarketArgs.KIND);
        c.kind = MarketKind(w >> 248);
        c.upOnRise = (w >> 240) & 0xff != 0;
        c.feedClass = FeedClass((w >> 232) & 0xff);
        c.leverage = _leverageArg();
        c.source = _addrArg(MarketArgs.SOURCE);
    }

    /// @dev seed()'s check of the factory's args: each enum in range (a Feed's class Crypto, Equity24x5 or Pool), Pool
    ///      and V4 with feedClass 0 and Feed rising UP, a leverage in [1, MAX_LEVERAGE], and a proof fee only on V4 (C3).
    function _cfgChecked() internal view returns (Cfg memory c) {
        uint256 w = _argWord(MarketArgs.KIND);
        uint256 kind = w >> 248;
        uint256 upOnRise = (w >> 240) & 0xff;
        uint256 cls = (w >> 232) & 0xff;
        uint256 lev = _leverageArg();
        if (kind > 2 || upOnRise > 1 || cls > 2 || lev == 0 || lev > MAX_LEVERAGE) revert BadParams();
        if (kind == uint256(MarketKind.Feed) ? upOnRise != 1 : cls != 0) revert BadParams();
        if (kind != uint256(MarketKind.V4) && _proofFee() != 0) revert BadParams();
        if (kind == uint256(MarketKind.Feed) && _addrArg(MarketArgs.QUOTE) != address(0)) revert BadParams();
        c = _cfg();
    }
}
