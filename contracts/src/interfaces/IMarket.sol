// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title IMarket
/// @notice One Sagitta market: an UP pot and a DOWN pot in native HYPE. On each newly applied reading the losing pot
///         pays 1 - 1.0001^(-100·|Δtick|) of itself to the winner, rounded down and never below DUST, while both sides
///         are live (V4: while both are non-empty, scaled by participation, V4-21). A Pool market reads its coin's canonical coin/WHYPE Uniswap V3 pool: a reading is the 2-obs mean
///         tick of two consecutive stored observations, which is the pool's tick at the end of the older one's second.
///         A Feed market reads one allowlisted Chainlink proxy: every round, once, in id order. UP/DOWN are plain
///         ERC-20 shares minted and redeemed at pot NAV by tickets. A ticket matures at the first reading defined by
///         data after its commit and executes before any later reading applies; when a Pool ticket's own maturing
///         anchor is overwritten before its pair is applied or secured, that ticket alone is refunded fee-free. No
///         cancel, and no pause or sunset changes a queued ticket. Leverage is a clone arg: 100 for every v2 listing.
/// @dev Clone with immutable args (docs/design/core.md v2).
///      - No owner. The Registry, the timelock and the guardian can only close the mint gate or sunset the market;
///        nothing they can call moves pot, escrow, owed or accrued HYPE or changes a queued ticket.
///      - Governance stops at the commit: only commitMint and donate (mintGate) and retire() (isRetired) call the
///        Registry. commitRedeem, poke, execute (every settlement, mints included), claim, claimFor and reclaim call
///        neither the Registry nor the BurnVault.
///      - V3 reads are plain staticcalls of the canonical pool, so a failure reverts the call. Chainlink and mint-gate
///        reads are try-staticcalls with exact reply bounds after an EIP-150 gas check, so no caller can starve one
///        into "no reading", a refund or a freeze.
///      - While a ticket (or the retire barrier) waits, a Pool market applies only that ticket's maturing pair, so no
///        poke, commit or execute schedule changes any ticket's execution NAV ("rule A"). A commit into a waiting Pool
///        queue applies nothing, but secures the maturing pairs already stored for it, so a reading stored before a
///        ticket's commit stays on that ticket's path however long the queue waits. A Sunset Pool commit secures the
///        same way, the retire barrier's freeze pair included, and a lost freeze pair re-latches the barrier (it is
///        never forgiven), so no actor's timing picks the frozen NAV (fix round 3).
///      - Each ticket settles in an isolated self-call with its own side-token call; a revert there quarantines that
///        ticket alone. One transient lock covers every mutating function, and every storage-reading view is
///        nonReadReentrant: it reverts while any mutating call of this market is in progress.
///      - Epochs (fix round 4; core.md §5.12): a mint that would take its side's supply past 2^127 first rolls the side
///        to a fresh SideToken (EpochRolled), where every unit outstanding is worth NAV_old / NAV0 new units. Earlier
///        epochs' tokens stay plain ERC-20s: anyone converts their own through convert(), rounding toward the pots,
///        and commitRedeemEpoch takes them directly. Positions and P&L carry through every roll; no admin path exists.
///      - V4 (core.md §4.6): readings are proven slot0 values of past seconds from the market's V4PoolOracle; a ticket
///        committed at second c fills at the reading of c + 1, so no post of any second, in any order, changes a fill.
///        Each V4 commit outside Frozen pays the clone's proofFee, which goes to the poster of the reading that
///        matures it. A target unproven within 120 s while a later reading exists is Lost: the ticket is refunded less
///        its proof fee and 2% of its principal (rounded up), both to burn (a redeem's slice is redeemed at the current
///        NAV). Losses recurring at most GAP = 6 h apart for MAX_WAIT make a Silent freeze due: every ticket committed
///        by then still settles on its own target (a proven one fills, a Lost one forfeits, a provable one is waited
///        for) and the market then freezes. Idle readings never apply while such a run is open. The retire barrier's
///        reading pays its poster one proof fee from the market's burn share, and a lost one re-latches 120 s later.
interface IMarket {
    // ───────────────────────────── types ─────────────────────────────

    enum Side {
        Up,
        Down
    }

    enum Kind {
        Mint,
        Redeem
    }

    /// @notice Where readings come from (a clone arg).
    enum MarketKind {
        // the coin's canonical coin/WHYPE Uniswap V3 pool: stored pairs, merged on demand
        Pool,
        // one allowlisted Chainlink proxy: every round, in order
        Feed,
        // the coin's graduated Uniswap v4 pool, through its V4PoolOracle: proven slot0 readings of past seconds; a
        // ticket committed at second c fills at the reading of c + 1 (core.md §4.6)
        V4
    }

    /// @notice A Feed market's class (a clone arg; Pool markets carry Crypto = 0). On Elysium Crypto and Equity24x5 are
    ///         labels: whatever the class, a closure ends at a round the signers flag CLOSURE (FeedReading;
    ///         docs/decisions.md, "Flags"). Pool sets the fill lag: its rounds mature tickets committed more than
    ///         FeedMath.POOL_LAG (15 s) before their observation time, where every other class takes FEED_LAG (60 s),
    ///         and their flags are not read (no CLOSURE, no STEP: every move pays).
    enum FeedClass {
        // 24/7
        Crypto,
        // 24/5 (on Robinhood Chain a round observed more than MAX_SILENCE after the previous one matured nothing new)
        Equity24x5,
        // 24/7: a memecoin's relayed pool reading, listed by Registry.listPoolFeed; matures at POOL_LAG
        Pool
    }

    /// @notice Forward only: Active -> Sunset -> Frozen, or Active -> Frozen (silence).
    enum Status {
        Active,
        // retire() ran after the Registry reported a sunset: no new mints (tickets committed before it execute); the
        // market freezes at the first reading whose time is after retireTime (or after its re-latch, once a lost
        // freeze pair moved the retire barrier: Relatched)
        Sunset,
        // terminal: no source or Registry call; tickets the freeze reading matured execute at it, the rest settle at
        // the frozen NAV (mints refund Unmatured)
        Frozen
    }

    enum FreezeReason {
        // the reading after retireTime (or after the re-latch) was applied
        Retired,
        // the head ticket or the retire barrier waited MAX_WAIT with no maturing reading
        Silent
    }

    /// @notice Why a whole ticket was returned, fee-free and bounty-free.
    enum RefundReason {
        // the market froze Silent before the mint matured; no pause or sunset refunds a queued mint (a mint committed
        // in the latch's own second, before retire(), matures at the freeze reading: a lost freeze pair re-latches
        // instead of freezing, fix round 3)
        Unmatured,
        // the net bought 0 shares
        ZeroShares,
        // the shares would pass the 2^127 supply bound even after an epoch roll (unreachable, core.md §5.12), or the
        // side's epoch counter is spent (2^32 - 1 rolls), so it cannot roll (P1 follow-up)
        SupplyCap,
        // a mint into a dead side would leave it below MIN_LIVE_SUPPLY (Pool and Feed; a V4 side short of it plays at
        // reduced size instead, V4-21)
        BelowLive,
        // Pool: this ticket's own anchor was overwritten before its pair was applied or secured by a later commit
        // (possibly a write or two before the pair itself is gone); each such ticket is refunded on its own, gross or
        // shares returned, with its own Refunded event (O-8, V2F-21)
        ReadingLost
    }

    enum CreditReason {
        Executor,
        Referrer,
        FailedPush,
        Quarantined,
        // V4: the proof fees of the tickets a reading matured, to the reading's poster
        Prover,
        // V4: an unmatured redeem's proof fee, back to its refundTo (a Silent freeze, a Frozen commit)
        ProofFeeRefund
    }

    /// @notice How the outer frame asks settleTicket to settle one ticket.
    enum SettleMode {
        // matured: execute at the current NAV
        Normal,
        // the market froze before the ticket matured: mints refund Unmatured, redeems settle at the frozen NAV with
        // the fee and the bounty
        Forced,
        // the maturing reading was lost: return the principal (V4: less the forfeit, which goes to burn)
        Lost,
        // V4: a ticket whose own target was Lost once a loss-run freeze was due (B1): settled as a Lost one, with
        // the forfeit, but Refunded with Unmatured: a mint gets its gross less the forfeit back; a redeem gives its
        // slice of shares at the current NAV and gets the rest back, to exit at the frozen NAV (VF1-1)
        ForcedLost
    }

    /// @notice Why a Feed round was consumed without effect (it pays nothing and matures nothing). A step the signers
    ///         flag STEP, of 1.2214x or more (FeedMath.MAX_STEP_TICK_WAD = 2,000e18), is not skipped: it applies unpaid
    ///         (Rebalanced with paid = 0).
    enum SkipReason {
        // observed at or before the last applied round (a phase overlap)
        Older,
        // answer <= 0 or >= 2^191, decimals > 18, or a tick out of range
        Invalid,
        // the last applied tick repeated (Robinhood Chain's held print); never on Elysium, where a repeated price is a
        // reading
        Held,
        // no round: the cursor passed MAX_PHASE_STEPS - 1 superseded phases whose next round is empty or failing, and
        // the cursor moves to round 0 of the last phase read, so that a run of empty phases is crossed over calls
        // (fix round 3; the roundId is that phase's round 0)
        EmptyPhases
    }

    struct Ticket {
        address recipient;
        /// @dev block.timestamp at commit.
        uint40 commitTime;
        Side side;
        Kind kind;
        bool referred;
        /// @dev Pool: slot0.observationIndex at commit (locates the maturing pair). Feed, Sunset or Frozen: 0.
        uint16 anchor;
        /// @dev Mint: gross wei in escrow. Redeem: shares in custody (still in supply), in `epoch`'s units.
        uint256 amount;
        /// @dev Receives whole refunds and quarantined principal (msg.sender at commit unless named).
        address refundTo;
        /// @dev Redeem: the epoch of the side tokens in custody (they convert at execution). Mint: 0 (a fill pays the
        ///      epoch current at its execution, Execution.epoch).
        uint32 epoch;
        /// @dev V4: the commit paid the market's proofFee (every V4 commit outside Frozen). It is paid to the poster of
        ///      the reading that matures the ticket, forfeited to burn if the ticket is Lost, and refunded otherwise.
        bool feePaid;
    }

    /// @notice Clone args.
    struct Config {
        address factory;
        MarketKind kind;
        /// @dev The V3 pool (Pool) or the Chainlink proxy (Feed).
        address source;
        /// @dev The coin (Pool) or 0 (Feed).
        address coin;
        address upToken;
        address downToken;
        /// @dev UP wins when the reading's tick rises: Pool, the coin is token0; Feed, always.
        bool upOnRise;
        FeedClass feedClass;
        uint96 minRedeem;
        uint96 execBountyCap;
        uint32 pushStipend;
        uint16 version;
        /// @dev V4: the proof fee each commit pays, Registry.proofFee() at creation (D-14). Pool and Feed: 0.
        uint64 proofFee;
        /// @dev The asset the source prices the coin in, as listed: WHYPE (Pool), native HYPE = 0 (V4), 0 (Feed). A
        ///      listing term only: every listing is HYPE-quoted today (C3).
        address quote;
    }

    /// @notice Implementation immutables.
    struct Params {
        address registry;
        address burnVault;
        /// @dev The wrapped coin, WHYPE. Never a payee (a push into it would become the market's WHYPE); Registry.addVersion
        ///      checks it.
        address weth;
        uint256 dust;
        uint256 virtualShares;
        uint256 virtualAssets;
        uint256 minLiveSupply;
        uint256 minMintFloor;
    }

    /// @notice Every mutable field, decoded (the indexer checks its fold against it).
    struct State {
        Status status;
        uint256 upPot;
        uint256 downPot;
        uint256 upSupply;
        uint256 downSupply;
        uint256 upEscrowShares;
        uint256 downEscrowShares;
        uint256 escrow;
        uint256 totalOwed;
        uint256 accruedBurn;
        uint64 head;
        uint64 tail;
        int256 lastTickWad;
        /// @dev The last applied reading's maturity time: a ticket is due once commitTime < lastTime.
        uint40 lastTime;
        /// @dev The last applied reading's data time (Pool: its newer write; Feed: its observation time).
        uint40 lastObs;
        /// @dev Feed: phase << 32 | round of the last consumed round. Pool: the first queued ticket whose maturing
        ///      pair no commit has secured yet; commits secure from here on (0 until the first secure). V4: the
        ///      current loss run's start (the block time of the Lost that opened it, C9; 0 before the first).
        uint48 cursor;
        uint40 retireTime;
        /// @dev Pool: slot0.observationIndex at retire().
        uint16 retireAnchor;
        /// @dev Each side's current epoch (0 until its first roll). upSupply and downSupply are in its units, and
        ///      upEscrowShares and downEscrowShares count only redeems committed in it.
        uint32 upEpoch;
        uint32 downEpoch;
        /// @dev V4: block.timestamp of the latest Lost (0 before the first). A loss run is open while
        ///      now <= lastLossAt + GAP, and idle readings do not apply during it. Once lastLossAt >= cursor + MAX_WAIT
        ///      the run's Silent freeze is due (B1): lastLossAt no longer moves, the run stays open, the advance
        ///      settles each ticket committed by lastLossAt on its own target, then freezes; later tickets settle
        ///      Forced at the frozen NAV.
        uint40 lastLossAt;
    }

    struct CommitInfo {
        Kind kind;
        Side side;
        /// @dev Mint: gross wei. Redeem: shares.
        uint256 amount;
        /// @dev Mint: gross wei. Redeem: shares at the current NAV (indicative).
        uint256 value;
        uint40 commitTime;
        uint16 anchor;
        address referrer;
        address refundTo;
        /// @dev Redeem: the epoch of `amount`'s tokens. Mint: 0.
        uint32 epoch;
        /// @dev V4: the proof fee this commit paid on top (a mint's msg.value is amount + fee; a redeem's is fee).
        ///      0 on Pool and Feed markets and while Frozen.
        uint256 fee;
    }

    struct Execution {
        Kind kind;
        Side side;
        bool forced;
        uint256 shares;
        uint256 gross;
        uint256 fee;
        /// @dev What the ticket pays out: a redeem's gross less its fee; a mint's net into the pots.
        uint256 net;
        /// @dev Wei per share base unit at 36 decimals: a mint's price, a redeem's NAV before it (fix round 4).
        uint256 navE36;
        /// @dev lastTime at execution: the maturity time of the reading that matured the ticket (Frozen: the last one).
        uint40 readingTime;
        uint256 upPot;
        uint256 downPot;
        /// @dev The epoch of `shares`: a mint's fill (after any roll it made) or a redeem's units after conversion.
        uint32 epoch;
    }

    /// @notice fee = toOwnPot + toOtherPot + burn + mechToBurn + bountyShare + referrerAmount. The bounty share minus
    ///         the executor bounty accrues to burn. mechToBurn is the pots' cut no holder would own: a redeem's when its
    ///         side ends dead or the market is Frozen; on V4 (V4-21) the part of a mint's or a redeem's cut its side does
    ///         not keep at its participation after the fill.
    struct FeeSplit {
        Kind kind;
        Side side;
        uint256 fee;
        uint256 toOwnPot;
        uint256 toOtherPot;
        uint256 burn;
        uint256 bountyShare;
        uint256 executorBounty;
        uint256 referrerAmount;
        uint256 mechToBurn;
    }

    /// @dev Carries no gate flag: an execution never reads the Registry.
    struct SettleTerms {
        SettleMode mode;
        address beneficiary;
        bool bountyOk;
    }

    /// @dev ABI-encodes to 3 words; the outer frame reads it with a 96-byte copy bound.
    struct SettleOut {
        address pushTo;
        uint256 pushAmount;
        uint256 bounty;
    }

    struct Progress {
        uint256 readings;
        uint256 tickets;
        uint256 bounty;
        bool more;
    }

    /// @notice The execution of a mint on current storage. A refund it predicts is flagged (belowLive, zeroShares,
    ///         supplyCap) with shares = 0. `revives`: the fill takes the side from below MIN_LIVE_SUPPLY to it or above
    ///         (V4: full participation). `belowLive` is never set on V4 (V4-21).
    struct MintPreview {
        bool open;
        uint256 fee;
        uint256 net;
        uint256 shares;
        uint256 navE36;
        address referrer;
        bool revives;
        bool belowLive;
        bool zeroShares;
        /// @dev Unreachable since epochs (core.md §5.12) until a side's epoch counter is spent; kept so a client can
        ///      tell every refund apart.
        bool supplyCap;
        /// @dev The fill rolls the side to a new epoch first; shares and navE36 are in its units.
        bool rolls;
        /// @dev The epoch whose tokens the fill pays.
        uint32 epoch;
    }

    struct RedeemPreview {
        uint256 gross;
        uint256 fee;
        uint256 payout;
        uint256 navE36;
        bool meetsMinimum;
    }

    /// @notice One epoch of one side. A closed epoch (below the current one) keeps its conversion pool: `rest` of its
    ///         units still outstanding (its tokens, plus the claim of the epoch before it) against `claim` units of the
    ///         next epoch; each hop pays floor(amount · claim / rest) and takes both down, so the pool ends exact. The
    ///         current epoch has rest = claim = 0.
    struct EpochInfo {
        address token;
        uint256 rest;
        uint256 claim;
    }

    /// @notice Keeper work list (a view; it reads the source, never in a Frozen market).
    struct Work {
        /// @dev A ticket can settle now: it is due, or the market is Frozen.
        bool executable;
        /// @dev A poke would apply a reading: the barrier's maturing reading, the next round, or a newer idle pair.
        ///      Keepers act on it only while barrier != 0; an idle market's pots move when its users trade or poke.
        bool readingReady;
        /// @dev Pool: the barrier's own anchor was overwritten and no commit secured its pair. For a ticket, a poke
        ///      refunds that ticket alone (the next one is checked on its own anchor); for the retire barrier, a poke
        ///      re-latches it at that moment (Relatched), and the next pair after it freezes the market.
        ///      V4: the barrier's target was not proven within PROOF_WINDOW and a later reading exists: a ticket
        ///      settles Lost (ForcedLost once a loss-run freeze is due), and the retire barrier re-latches PROOF_WINDOW
        ///      later (B2), or freezes the market once a loss-run freeze is due. False once the barrier has waited
        ///      MAX_WAIT: that Lost barrier freezes the market Silent instead (C9), and `silent` is set.
        bool lost;
        /// @dev A poke would freeze the market: the barrier has waited MAX_WAIT with no maturing reading (V4: its target
        ///      Pending or Lost, C9), or (V4, B1) a loss-run freeze is due and no ticket committed by then is left to
        ///      settle.
        bool silent;
        /// @dev Active and the Registry reports it retired.
        bool retirable;
        /// @dev The commitTime of the first ticket not yet due, or retireTime (its re-latch time once Relatched) when
        ///      the retire barrier comes first in Sunset; 0 when none, and in a Frozen market. A Silent freeze becomes
        ///      possible at barrier + MAX_WAIT (7 days). Pool: two pool writes before then avert it (V2F-06, V2F-15).
        ///      Feed: a round that matures the barrier (FeedMath.maturityTime past it), reported before then, averts
        ///      it. V4: a proof of the barrier's target posted within PROOF_WINDOW averts it. Once that window has
        ///      passed unproven no post can: an advance before barrier + MAX_WAIT that finds the target Lost acts as
        ///      `lost` describes, and an advance from barrier + MAX_WAIT freezes the market Silent whether the target
        ///      is Pending or Lost (C9).
        uint40 barrier;
        /// @dev What collectFees() would send now: accrued burn, less one proof fee on a V4 market that is not Frozen
        ///      (kept for the retire barrier's poster, B2).
        uint256 accruedBurn;
    }

    struct AccountSnapshot {
        uint256 owed;
        address referrer;
        uint256 upShares;
        uint256 downShares;
        uint256 upPayout;
        uint256 downPayout;
    }

    // ───────────────────────────── events ─────────────────────────────

    /// @notice Both pots start at DUST; the first reading anchors lastTickWad (it pays nothing).
    event Seeded(uint256 dust, int256 tickWad, uint40 time, uint40 obs);
    event Committed(uint256 indexed id, address indexed owner, address indexed recipient, CommitInfo info);
    event ReferrerBound(address indexed recipient, address indexed referrer);
    event Executed(uint256 indexed id, address indexed recipient, address indexed beneficiary, Execution execution);
    event Refunded(uint256 indexed id, address indexed to, uint256 amount, RefundReason reason);
    event Quarantined(
        uint256 indexed id, address indexed to, Kind kind, Side side, uint256 amount, bytes4 errorSelector
    );
    event Reclaimed(uint256 indexed id, address indexed to, Side side, uint256 shares);
    event FeesAccrued(uint256 indexed id, address indexed referrer, FeeSplit split);
    event Credited(address indexed account, uint256 indexed id, CreditReason indexed reason, uint256 amount);
    event Claimed(address indexed account, address indexed to, uint256 amount);
    /// @notice A reading applied. time: its maturity time (Pool: the older write's second; Feed: the round's
    ///         observation time minus FEED_LAG, POOL_LAG on a Pool-class feed, or the market's last time for a round
    ///         flagged CLOSURE). obs: its data
    ///         time. roundId: the feed's round (Pool: 0). paid = 0 while a side is dead (V4: empty), and on a Feed round
    ///         flagged STEP whose move is 1.2214x or more (|duWad| >= 2,000e18), which moves the base without paying.
    ///         V4 (V4-21): paid is lossPayment at participation, scaled by (min supply + V) / (MIN_LIVE_SUPPLY + V)
    ///         below the threshold, rounded down.
    event Rebalanced(
        uint40 indexed time,
        uint40 obs,
        uint80 roundId,
        int256 tickWad,
        int256 duWad,
        bool upWins,
        uint256 paid,
        uint256 upPot,
        uint256 downPot
    );
    /// @notice Feed: a round consumed without effect (Older, Invalid or EmptyPhases); the next valid round pays the
    ///         merged move.
    event ReadingSkipped(uint80 indexed roundId, SkipReason reason);
    /// @notice A side crossed MIN_LIVE_SUPPLY: a revival fill (live), or a redeem fill or V4 Lost slice that leaves it
    ///         below (not live). Pool and Feed: a dead side neither pays nor receives. V4 (V4-21): full participation on
    ///         or off; a side below the threshold still plays at reduced size, and only an empty one stops.
    event SideLive(Side indexed side, bool live, uint256 supply);
    event DeadPotSwept(Side indexed side, uint256 amount);
    event Donated(address indexed from, Side indexed side, uint256 amount, uint256 upPot, uint256 downPot);
    event FeesCollected(uint256 amount);
    event Retired(uint40 retireTime);
    /// @notice Sunset: the retire barrier's freeze reading was lost, so the barrier moved to `time` and `anchor`.
    ///         Pool: before anyone applied or secured the pair; `time` is now and `anchor` the newest write, and the
    ///         next pair after it freezes the market. V4 (B2): `time` is the lost barrier's time plus PROOF_WINDOW
    ///         (fixed by the lost barrier, not by the caller) and `anchor` 0; the reading of `time + 1` freezes the
    ///         market.
    event Relatched(uint40 time, uint16 anchor);
    event Frozen(FreezeReason reason, uint256 upPot, uint256 downPot);
    /// @notice A mint would have taken `side` past 2^127 shares, so the side rolled to `epoch` with the fresh `token`:
    ///         the `rest` units of the closing epoch outstanding are worth `claim` new units (the ratio claim / rest,
    ///         NAV_old / NAV0 rounded down), and the side's supply is now `claim`.
    event EpochRolled(Side indexed side, uint32 epoch, address token, uint256 rest, uint256 claim);
    /// @notice `account` converted `amount` tokens of `fromEpoch` into `shares` tokens of `toEpoch` (the current one).
    event Converted(
        address indexed account, Side indexed side, uint32 fromEpoch, uint32 toEpoch, uint256 amount, uint256 shares
    );
    /// @notice V4: the reading of second `tau` matured `tickets` tickets; their proof fees went to its poster
    ///         (Credited Prover), or to burn when the poster is a rejected account. `amount` is what the poster
    ///         earned: `tickets` times proofFee from escrow and, for the retire barrier's reading (the freeze reading,
    ///         latched or re-latched; B2), one more proof fee from the market's accrued burn, capped at it (none for a
    ///         rejected poster, whose `amount` went to burn).
    event ProofFeesPaid(uint40 indexed tau, address indexed poster, uint256 tickets, uint256 amount);
    /// @notice V4: ticket `id` settled because its own target reading was Lost (Lost, or ForcedLost once a loss-run
    ///         freeze was due), so it gave `ethToBurn` wei to accrued burn: its `proofFee` (the part that was its proof
    ///         fee) plus FORFEIT_BPS of its principal, rounded up. A mint's comes out of its gross (Refunded carries the
    ///         rest); a redeem's (Lost or ForcedLost, VF1-1) is `sharesForfeited` of its own epoch's shares, redeemed
    ///         at the current NAV and burned, and Refunded carries the shares returned. `sharesForfeited` is always
    ///         ceil(FORFEIT_BPS) of the ticket's shares (V4-21 retired VF3-1's cap); a slice that takes its side below
    ///         MIN_LIVE_SUPPLY emits SideLive(false) first.
    event Forfeited(uint256 indexed id, uint256 ethToBurn, uint256 sharesForfeited, uint256 proofFee);

    // ───────────────────────────── errors ─────────────────────────────

    error NotClone();
    error NotFactory(address caller);
    error AlreadySeeded();
    error BadSeed(uint256 sent, uint256 expected);
    error BadParams();
    /// @notice seed(): no two initialized consecutive writes (Pool), or no valid round newer than MAX_WAIT (Feed).
    error NoReading();
    error WrongStatus(Status status);
    error MintClosed();
    error BelowMinimum(uint256 value, uint256 minimum);
    error BadRecipient(address recipient);
    error ZeroAmount();
    error DeadSide(Side side);
    error InsufficientGas(uint256 needed, uint256 available);
    error NothingOwed(address account);
    error NothingStuck(uint256 id);
    error NotSelf(address caller);
    error NotRetired();
    /// @notice An epoch the call cannot take: above the side's current one, or (convert) not below it.
    error BadEpoch(uint256 epoch);
    /// @notice V4: a redeem commit must send exactly the proof fee (0 when Frozen, and on Pool and Feed markets).
    error BadProofFee(uint256 sent, uint256 fee);
    /// @notice V4: the market's oracle read failed or replied with anything but exactly 128 bytes.
    error OracleCallFailed();

    // ───────────────────────────── lifecycle ─────────────────────────────

    // ───────────────────────────── commits ─────────────────────────────

    // ───────────────────────────── advance ─────────────────────────────

    // ───────────────────────────── payments ─────────────────────────────
}
