// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {LibCall} from "solady/utils/LibCall.sol";
import {ReentrancyGuardTransient} from "solady/utils/ReentrancyGuardTransient.sol";
import {SafeCastLib} from "solady/utils/SafeCastLib.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";
import {IBurnVault, IBurnPrice, IBurner} from "../interfaces/IBurnVault.sol";
import {BurnMath} from "./lib/BurnMath.sol";

/// @dev The one token function the vault calls.
interface IBurnTokenBalance {
    function balanceOf(address account) external view returns (uint256);
}

/// @title BurnVault
/// @notice Holds the burn share in HYPE: every market's accrued burn (through `collectFees`) and any other house
///         deposit. HYPE leaves only as a `buyAndBurn` spend, sent to the burner (named by the timelock, or once by the
///         deployer's launch setup), which must raise DEAD's
///         balance of the token by at least max(this vault's floor, the burner's own minOut), or as a grid fee a
///         poster claims (a credit unclaimed for CREDIT_EXPIRY returns to the burn). Each spend is min(5% of the free balance, maxSpend), at most once per 60 s, only in the first
///         BURN_OPEN = 10 s of each BURN_PERIOD = 600 s window (C3), and nobody chooses its size. Each burn first pays
///         for its own price: every grid reading the price source used earns its poster GRID_FEE, once per grid second
///         (owner, 2026-11-08: "the burn vault pays for its own grid readings").
/// @dev A 5% bound (`MAX_BURN_SHARE_BPS`) and a 60 s cooldown (`BURN_COOLDOWN_SECS`), and `total_burned`
///      saturates. Not here: the caller-chosen amount (the spend is fixed by `BurnMath.spendOf`), the live-reserve
///      venue quote (rule
///      zero: the floor comes from a stored-data price source) and the `BURN_BONUS_BPS` payout. core.md §3.4 and §7.2
///      are the spec; deltas are in
///      docs/design/impl-notes.md ("P1.4a BurnVault").
///
///      Governance (the 72 h `SagittaTimelock`) sets the token once, then names the price source and the burner
///      (each must answer `token()` with that token) and maxSpend (at most MAX_SPEND_CEILING). It cannot withdraw,
///      pause or redirect HYPE, and it cannot change GRID_FEE (an immutable) or claim one (the timelock is never paid
///      as a poster). Residual: a self-dealing price source and burner, both 72 h settings, could take at most one
///      spend, min(5%, maxSpend), per 60 s of the burn share, and a self-dealing price source could name the poster
///      of each grid second the vault pays (at most GRID_FEE per 600 s window in steady state, four for a burn after
///      a pause), never pot, escrow, owed or accrued HYPE of any market.
///
///      The launch setup (owner, 2026-11-28: burns start at launch, as on the Solana line). The deployer, named at
///      construction (CreateX is the constructor's caller), applies the token, the price source, the burner and
///      maxSpend once with bootstrap(): each through its timelock setter's own internal path, checks and events, then
///      the seal in the same call, the Registry's pattern. seal() ends the power without a setup (a deployment whose
///      burn the timelock sets up later); the timelock may seal too, should a deployment never seal. After the seal
///      both revert for good and only the timelock changes anything. The bootstrap reaches nothing a timelock setter
///      cannot, and the deploy sends it before the Registry's seal, while no market (so no burn share) exists.
///
///      Grid fees (owner, 2026-11-08): the four proven readings behind the v4 floor (V4BurnPrice) are posted at fixed
///      grid seconds and mature no tickets, so no Market pays for them. Each buyAndBurn asks the price source which
///      grid readings it used (`gridReadings`) and credits each one's poster GRID_FEE to `owed`, pulled with `claim`,
///      before it sizes the spend: the spend comes from balance - totalOwed, so it never spends a credited fee
///      (balance >= totalOwed always), and a burn whose spend is less than its credits reverts whole (NothingToSpend),
///      so no burn pays more for its readings than it spends. Only grid seconds of this window and the GRID_READINGS - 1 before it are paid,
///      each once (a bitmap by window), so an anchor reused by later burns is not paid again and a skipped window's
///      reading is paid by the next burn that uses it. A poster the vault never pays (no poster, the vault, the
///      timelock, the token, the modules, DEAD, Multicall3) forfeits its fee to the burn: the second is settled and
///      the HYPE stays. Rule zero: the payment depends on the reading's second and poster only, never on a price.
///      A credit left unclaimed for CREDIT_EXPIRY after the account's latest credit returns to the burn: anyone may
///      call `expire(account)` then, which zeroes the account's owed and lowers totalOwed by it, so that HYPE joins the
///      free balance a later spend is sized from. Each new credit restarts the account's clock; a claim is never
///      refused for age.
///
///      Burn windows (C3; core.md §7.2): a burn runs only while now % 600 < 10, so at most one per window, at a time
///      everyone knows in advance (the burn price source proves the reading of the second before each window). The
///      cooldown still applies.
///
///      Liveness: deposits never call out, so `collectFees` and extension deposits cannot be blocked by a module.
///      A failed read, a starved call or a short burn reverts the whole `buyAndBurn`, which leaves the cooldown and
///      every total untouched, so no caller can waste a spend or a cooldown. Nothing on the redeem path calls the
///      vault (core.md I18).
///
///      Storage (core.md §3.4): s0 `address burner · uint40 lastBurnAt`; s1 `address token · bool sealed`; s2 `address
///      priceSource`; s3 `uint256 maxSpend`; s4 `uint128 deposited · uint128 spent`; s5 `uint256 burned`; s6 `uint256
///      totalOwed`; s7 `owed[account]`; s8 `gridPaid[window >> 8]` (bit window & 255); s9 `creditedAt[account]`; the
///      lock is transient. Time is
///      `block.timestamp`; `block.number` is never read.
contract BurnVault is IBurnVault, ReentrancyGuardTransient {
    // ───────────────────────────── constants ─────────────────────────────

    /// @notice The largest share of the balance one buyAndBurn spends: 5%.
    uint256 public constant MAX_SPEND_BPS = BurnMath.MAX_SPEND_BPS;
    /// @notice The least time between two buyAndBurn calls.
    uint256 public constant COOLDOWN = 60;
    /// @notice Burns run only in the first BURN_OPEN seconds of each BURN_PERIOD (C3).
    uint256 public constant BURN_PERIOD = 600;
    uint256 public constant BURN_OPEN = 10;
    /// @notice Where the burner must send the bought tokens; the vault checks this account's balance gain.
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @notice Gas for each module view: the price source's `tokensFor`, the burner's `minOut` and `token()` probes.
    uint256 public constant VIEW_GAS = 100_000;
    /// @notice FLOOR_DISCOUNT_BPS bounds, checked in the constructor (core.md §3.4).
    uint256 public constant MIN_FLOOR_DISCOUNT_BPS = 100;
    uint256 public constant MAX_FLOOR_DISCOUNT_BPS = 3_000;
    /// @notice The most grid readings one burn pays: those of this window's grid second and the three before it,
    ///         the seconds V4BurnPrice reads (grid(j) = j·BURN_PERIOD - 1).
    uint256 public constant GRID_READINGS = 4;
    /// @notice GRID_FEE bounds, checked in the constructor: the Registry's proofFee bounds.
    uint256 public constant MIN_GRID_FEE = 2e13;
    uint256 public constant MAX_GRID_FEE = 1e15;
    /// @notice How long an account's credited grid fees stay claimable after its latest credit before anyone may
    ///         return them to the burn with `expire`: 90 days. A poster that runs a keeper claims within days (the
    ///         house's keepers claim on their own schedule), so a quarter only catches credits named to an account
    ///         that never claims, at most GRID_FEE per window, which would otherwise sit outside the burn for good.
    uint256 public constant CREDIT_EXPIRY = 90 days;
    /// @dev Anyone can make Multicall3 the caller of claim, so it is never paid as a poster (the Market's rule).
    address internal constant MULTICALL3 = 0xcA11bde05977b3631167028862bE2a173976CA11;

    // ───────────────────────────── immutables ─────────────────────────────

    // Named in SCREAMING_SNAKE_CASE as forge lint and core.md name immutables; Slither's mixedCase rule disagrees.
    /// @dev The only caller of the setters.
    // slither-disable-next-line naming-convention
    address internal immutable TIMELOCK;
    /// @dev How far below the price source's quote the vault's floor sits, in [100, 3,000] bps.
    // slither-disable-next-line naming-convention
    uint16 internal immutable FLOOR_DISCOUNT_BPS;
    /// @dev The most setMaxSpend accepts (10 HYPE on Elysium, LaunchConfig.MAX_SPEND_CEILING; core.md §12).
    // slither-disable-next-line naming-convention
    uint256 internal immutable MAX_SPEND_CEILING;
    /// @dev What each grid reading a burn uses pays its poster, once: 2.4e14 wei on Elysium (LaunchConfig.GRID_FEE, its
    ///      own value beside the Registry's proofFee), in [MIN_GRID_FEE, MAX_GRID_FEE]. No setter: nothing governance
    ///      does changes what a reading earns.
    // slither-disable-next-line naming-convention
    uint256 internal immutable GRID_FEE;
    /// @dev The deployer: bootstrap() or seal(), once, while unsealed (owner, 2026-11-28); nothing after the seal.
    // slither-disable-next-line naming-convention
    address internal immutable BOOTSTRAPPER;

    // ───────────────────────────── storage ─────────────────────────────

    /// @dev s0, low 160 bits. The timelocked burn module; address(0) disables burns.
    address internal _burner;
    /// @dev s0, bits 160–199. `block.timestamp` of the last buyAndBurn; 0 before the first.
    uint40 internal _lastBurnAt;
    /// @dev s1, low 160 bits. The token bought and burned; set once.
    address internal _token;
    /// @dev s1, bit 160. One-way: set by bootstrap() or seal(); the bootstrapper has no power once it is.
    bool internal _sealed;
    /// @dev s2. The timelocked stored-data price source behind the floor.
    address internal _priceSource;
    /// @dev s3. The timelock's per-call spend cap, at most MAX_SPEND_CEILING; 0 until set.
    uint256 internal _maxSpend;
    /// @dev s4, low 128 bits. Every wei received through `deposit` and `receive`, burner refunds included.
    uint128 internal _deposited;
    /// @dev s4, high 128 bits. Every wei sent to a burner.
    uint128 internal _spent;
    /// @dev s5. DEAD's total measured gain of the token across burns (saturating).
    uint256 internal _burned;
    /// @dev s6. The sum of `_owed`: credited grid fees not yet claimed. Always at most the balance.
    uint256 internal _totalOwed;
    /// @dev s7. Each poster's credited, unclaimed grid fees.
    mapping(address account => uint256) internal _owed;
    /// @dev s8. Settled grid seconds by window j = (tau + 1) / BURN_PERIOD: bit j & 255 of word j >> 8.
    mapping(uint256 word => uint256 bits) internal _gridPaid;
    /// @dev s9. `block.timestamp` of each account's latest grid-fee credit; CREDIT_EXPIRY runs from it.
    mapping(address account => uint40) internal _creditedAt;

    /// @dev Reverts `OnlyTimelock(caller)` unless the caller is the timelock.
    modifier onlyTimelock() {
        _checkTimelock();
        _;
    }

    /// @param timelock_ The SagittaTimelock (it must already be deployed).
    /// @param floorDiscountBps_ FLOOR_DISCOUNT_BPS, in [100, 3,000] (1,500 recommended).
    /// @param maxSpendCeiling_ MAX_SPEND_CEILING, nonzero (10 HYPE on Elysium).
    /// @param gridFee_ GRID_FEE, in [2e13, 1e15] (2.4e14 on Elysium).
    /// @param bootstrapper_ The deployer, who applies the launch setup once (bootstrap) or seals without one (seal). A
    ///        constructor argument, not msg.sender: the deploy goes through CreateX, the constructor's caller.
    constructor(
        address timelock_,
        uint256 floorDiscountBps_,
        uint256 maxSpendCeiling_,
        uint256 gridFee_,
        address bootstrapper_
    ) {
        if (floorDiscountBps_ < MIN_FLOOR_DISCOUNT_BPS || floorDiscountBps_ > MAX_FLOOR_DISCOUNT_BPS) {
            revert BadFloorDiscount(floorDiscountBps_);
        }
        // A code-less timelock could never call a setter, and a zero ceiling could never allow a spend: either would
        // strand the burn share for the Registry's life.
        if (timelock_.code.length == 0) revert OutOfBounds("timelock");
        if (maxSpendCeiling_ == 0) revert OutOfBounds("maxSpendCeiling");
        if (gridFee_ < MIN_GRID_FEE || gridFee_ > MAX_GRID_FEE) revert OutOfBounds("gridFee");
        if (bootstrapper_ == address(0)) revert OutOfBounds("bootstrapper");
        TIMELOCK = timelock_;
        // casting to 'uint16' is safe because floorDiscountBps_ <= 3,000 was checked above
        // forge-lint: disable-next-line(unsafe-typecast)
        FLOOR_DISCOUNT_BPS = uint16(floorDiscountBps_);
        MAX_SPEND_CEILING = maxSpendCeiling_;
        GRID_FEE = gridFee_;
        BOOTSTRAPPER = bootstrapper_;
    }

    // ───────────────────────────── deposits ─────────────────────────────

    /// @notice Adds HYPE to the burn share. Unguarded and permissionless; a zero deposit does nothing.
    function deposit() external payable {
        _deposit();
    }

    /// @notice Every market's `collectFees` lands here, with all gas; it never calls out.
    receive() external payable {
        _deposit();
    }

    function _deposit() internal {
        if (msg.value == 0) return;
        _deposited = SafeCastLib.toUint128(uint256(_deposited) + msg.value);
        emit Deposited(msg.sender, msg.value);
    }

    // ───────────────────────────── buy and burn ─────────────────────────────

    /// @notice Credits the grid fees of the readings the price source uses, then spends min(5% of the free balance,
    ///         maxSpend) through the burner, which must raise DEAD's balance of the token by at least max(floor, the
    ///         burner's minOut), where floor is the price source's quote for the spend less FLOOR_DISCOUNT_BPS.
    ///         Permissionless; at most once per COOLDOWN, and only while now % BURN_PERIOD < BURN_OPEN (NotInWindow,
    ///         with the next window's start).
    /// @return spent The HYPE sent to the burner.
    /// @return burned DEAD's measured gain of the token.
    function buyAndBurn() external nonReentrant returns (uint256 spent, uint256 burned) {
        address burner_ = _burner;
        if (burner_ == address(0)) revert NoBurner();
        address token_ = _token;
        if (token_ == address(0)) revert NoToken(); // unreachable: a burner is only set after the token
        uint256 readyAt = uint256(_lastBurnAt) + COOLDOWN;
        if (block.timestamp < readyAt) revert Cooldown(readyAt);
        if (block.timestamp % BURN_PERIOD >= BURN_OPEN) {
            revert NotInWindow(block.timestamp - block.timestamp % BURN_PERIOD + BURN_PERIOD);
        }

        // the burn pays for its own price first, so the spend below never counts a fee it owes
        uint256 credited = _creditGridFees();
        uint256 balance = address(this).balance;
        uint256 owedAll = _totalOwed;
        if (owedAll >= balance) revert NothingToSpend(); // too little to pay the readings and burn: nothing changes
        spent = BurnMath.spendOf(balance - owedAll, _maxSpend);
        // a burn runs only when it spends at least what it pays for its readings (and something): otherwise the whole
        // call reverts, its credits and the cooldown with it, and the readings wait for a burn worth their fees
        if (spent == 0 || spent < credited) revert NothingToSpend();
        uint256 floorOut = BurnMath.floorOutOf(_tokensFor(spent), FLOOR_DISCOUNT_BPS);
        if (floorOut == 0) revert NothingToSpend();
        // A plain staticcall capped at VIEW_GAS: a revert or a malformed reply reverts buyAndBurn.
        uint256 minOut = BurnMath.minOutOf(floorOut, IBurner(burner_).minOut{gas: VIEW_GAS}(spent));

        // Effects before the module call: even past the lock, a re-entered buyAndBurn would meet the cooldown.
        _lastBurnAt = SafeCastLib.toUint40(block.timestamp);
        _spent = SafeCastLib.toUint128(uint256(_spent) + spent);

        uint256 before = IBurnTokenBalance(token_).balanceOf(DEAD);
        // All gas, and the reply is ignored: the vault trusts only DEAD's balance. A revert bubbles up, and a
        // code-less burner reverts `TargetIsNotContract`.
        LibCall.callContract(burner_, spent, abi.encodeCall(IBurner.burn, (minOut)));
        uint256 afterBurn = IBurnTokenBalance(token_).balanceOf(DEAD);
        burned = FixedPointMathLib.zeroFloorSub(afterBurn, before); // a balance that fell counts as 0
        if (burned < minOut) revert BurnShort(burned, minOut);
        _burned = FixedPointMathLib.saturatingAdd(_burned, burned);
        emit BoughtAndBurned(msg.sender, burner_, spent, burned, minOut, floorOut);
    }

    /// @notice The earliest second at or after now when buyAndBurn's window and cooldown both allow a burn: now while
    ///         a window is open and the cooldown over, else the start of the next window the cooldown allows.
    function nextBurnWindow() external view returns (uint256 opensAt) {
        opensAt = uint256(_lastBurnAt) + COOLDOWN;
        if (opensAt < block.timestamp) opensAt = block.timestamp;
        if (opensAt % BURN_PERIOD >= BURN_OPEN) opensAt = opensAt - opensAt % BURN_PERIOD + BURN_PERIOD;
    }

    /// @notice min(5% of the free balance, maxSpend): what buyAndBurn would spend now, ignoring the cooldown, the
    ///         burner, the price source and the grid fees it would credit first (at most GRID_READINGS · GRID_FEE).
    function previewSpend() external view returns (uint256 spend) {
        return BurnMath.spendOf(FixedPointMathLib.zeroFloorSub(address(this).balance, _totalOwed), _maxSpend);
    }

    // ───────────────────────────── grid fees ─────────────────────────────

    /// @notice Sends the caller's credited grid fees to `to`, with all gas; a refused send reverts (the credit stays).
    function claim(address to) external nonReentrant returns (uint256 amount) {
        amount = _owed[msg.sender];
        if (amount == 0) revert NothingOwed(msg.sender);
        if (to == address(0) || to == address(this)) revert BadRecipient(to);
        _owed[msg.sender] = 0;
        _totalOwed -= amount;
        emit Claimed(msg.sender, to, amount);
        SafeTransferLib.safeTransferETH(to, amount);
    }

    /// @notice Returns `account`'s credited grid fees to the burn once CREDIT_EXPIRY has passed since its latest
    ///         credit: its owed goes to 0 and totalOwed falls by the same amount, so the HYPE, which never left the
    ///         vault, joins the free balance. Permissionless; it sends nothing and calls nothing.
    /// @return amount The credit returned to the burn.
    function expire(address account) external nonReentrant returns (uint256 amount) {
        amount = _owed[account];
        if (amount == 0) revert NothingOwed(account);
        uint256 expiresAt = uint256(_creditedAt[account]) + CREDIT_EXPIRY;
        if (block.timestamp < expiresAt) revert CreditNotExpired(account, expiresAt);
        _owed[account] = 0;
        _totalOwed -= amount;
        emit CreditExpired(account, amount);
    }

    // ───────────────────────────── timelock setters ─────────────────────────────

    /// @notice Sets the token bought and burned, once. It must be a contract that answers `balanceOf(DEAD)` with
    ///         one word, as buyAndBurn reads it: a wrong token could never be replaced.
    function setToken(address token_) external onlyTimelock nonReentrant {
        _setToken(token_);
    }

    /// @notice Names the stored-data price source behind the floor; it must answer `token()` with the token.
    function setPriceSource(address source) external onlyTimelock nonReentrant {
        _setPriceSource(source);
    }

    /// @notice Names the burn module; it must answer `token()` with the token. address(0) disables burns.
    function setBurner(address burner_) external onlyTimelock nonReentrant {
        _setBurner(burner_);
    }

    /// @notice Sets the per-call spend cap, at most MAX_SPEND_CEILING.
    function setMaxSpend(uint256 maxSpend_) external onlyTimelock nonReentrant {
        _setMaxSpend(maxSpend_);
    }

    // ───────────────────────────── the launch setup ─────────────────────────────

    /// @inheritdoc IBurnVault
    /// @dev Owner, 2026-11-28: burns start at launch. Each value takes its timelock setter's internal path (the same
    ///      checks, the same events), in the order the setters require (the token before the modules), then the seal.
    ///      Every external call on the way is a capped staticcall (the token's balanceOf, each module's token()).
    function bootstrap(address token_, address priceSource_, address burner_, uint256 maxSpend_) external nonReentrant {
        if (msg.sender != BOOTSTRAPPER) revert NotBootstrapper(msg.sender);
        if (_sealed) revert AlreadySealed();
        _setToken(token_);
        _setPriceSource(priceSource_);
        _setBurner(burner_);
        _setMaxSpend(maxSpend_);
        _seal(true);
    }

    /// @inheritdoc IBurnVault
    /// @dev The bootstrapper, or the timelock (a recovery should a deployment never seal: the timelock can already set
    ///      everything the bootstrap sets, and the seal only ends the bootstrapper's power). bootstrap() stays the
    ///      bootstrapper's alone.
    function seal() external {
        if (msg.sender != BOOTSTRAPPER && msg.sender != TIMELOCK) revert NotBootstrapper(msg.sender);
        if (_sealed) revert AlreadySealed();
        _seal(false);
    }

    // ───────────────────────────── views ─────────────────────────────
    // None is read-guarded: nothing prices from the vault, and a burner may read token() inside its burn().

    function isSealed() external view returns (bool) {
        return _sealed;
    }

    function bootstrapper() external view returns (address) {
        return BOOTSTRAPPER;
    }

    function timelock() external view returns (address) {
        return TIMELOCK;
    }

    function token() external view returns (address) {
        return _token;
    }

    function priceSource() external view returns (address) {
        return _priceSource;
    }

    function burner() external view returns (address) {
        return _burner;
    }

    function maxSpend() external view returns (uint256) {
        return _maxSpend;
    }

    function maxSpendCeiling() external view returns (uint256) {
        return MAX_SPEND_CEILING;
    }

    function floorDiscountBps() external view returns (uint16) {
        return FLOOR_DISCOUNT_BPS;
    }

    function lastBurnAt() external view returns (uint40) {
        return _lastBurnAt;
    }

    function totals() external view returns (uint256 deposited, uint256 spent, uint256 burned) {
        return (_deposited, _spent, _burned);
    }

    function gridFee() external view returns (uint256) {
        return GRID_FEE;
    }

    function owed(address account) external view returns (uint256) {
        return _owed[account];
    }

    function totalOwed() external view returns (uint256) {
        return _totalOwed;
    }

    function creditExpiresAt(address account) external view returns (uint256) {
        if (_owed[account] == 0) return 0;
        return uint256(_creditedAt[account]) + CREDIT_EXPIRY;
    }

    function gridPaid(uint256 tau) external view returns (bool) {
        if (tau == type(uint256).max || (tau + 1) % BURN_PERIOD != 0) return false;
        uint256 j = (tau + 1) / BURN_PERIOD;
        return _gridPaid[j >> 8] >> (j & 255) & 1 == 1;
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev setToken's path (the timelock's and the bootstrap's): once, a contract answering balanceOf(DEAD).
    function _setToken(address token_) internal {
        address current = _token;
        if (current != address(0)) revert TokenAlreadySet(current);
        if (!_answersBalanceOf(token_)) revert NoToken();
        _token = token_;
        emit TokenSet(token_);
    }

    /// @dev setPriceSource's path: the source must answer token() with the token.
    function _setPriceSource(address source) internal {
        _checkModule(source);
        _priceSource = source;
        emit PriceSourceSet(source);
    }

    /// @dev setBurner's path: the burner must answer token() with the token; address(0) disables burns.
    function _setBurner(address burner_) internal {
        if (burner_ != address(0)) _checkModule(burner_);
        _burner = burner_;
        emit BurnerSet(burner_);
    }

    /// @dev setMaxSpend's path: at most MAX_SPEND_CEILING.
    function _setMaxSpend(uint256 maxSpend_) internal {
        if (maxSpend_ > MAX_SPEND_CEILING) revert OutOfBounds("maxSpend");
        _maxSpend = maxSpend_;
        emit MaxSpendSet(maxSpend_);
    }

    /// @dev One-way: nothing clears _sealed.
    function _seal(bool bootstrapped) internal {
        _sealed = true;
        emit Sealed(bootstrapped);
    }

    /// @dev Pays each grid reading the price source reports that is due (a grid second of window k = now / 600 or of
    ///      the GRID_READINGS - 1 windows before it), proven (a poster) and not yet settled: it settles the second and,
    ///      unless the poster is one the vault never pays, credits it GRID_FEE. The source's reply is one VIEW_GAS
    ///      staticcall of exactly 8 words; a revert or any other length is `NoPrice`. At most GRID_READINGS credits.
    ///      Returns what it credited.
    function _creditGridFees() internal returns (uint256 credited) {
        (bool ok, bool exceeded, bytes memory reply) =
            LibCall.tryStaticCall(_priceSource, VIEW_GAS, 256, abi.encodeCall(IBurnPrice.gridReadings, ()));
        if (!ok || exceeded || reply.length != 256) revert NoPrice();
        // eight plain words (4 = GRID_READINGS): each poster's word is checked rather than decoded as an address
        (uint256[4] memory taus, uint256[4] memory posters) = abi.decode(reply, (uint256[4], uint256[4]));
        for (uint256 i; i < GRID_READINGS; ++i) {
            credited += _settleGridReading(taus[i], posters[i]);
        }
        if (credited != 0) _totalOwed += credited;
    }

    /// @dev One reported reading: GRID_FEE credited to its poster, or 0 when it is not due, not proven, already
    ///      settled or posted by an account the vault never pays (then settled, its fee left in the burn).
    function _settleGridReading(uint256 tau, uint256 posterWord) internal returns (uint256) {
        // a grid second of this window or the three before it: tau < now, so tau + 1 cannot overflow
        if (tau == 0 || tau >= block.timestamp || (tau + 1) % BURN_PERIOD != 0) return 0;
        uint256 j = (tau + 1) / BURN_PERIOD;
        if (j + GRID_READINGS <= block.timestamp / BURN_PERIOD) return 0;
        // not proven yet (no poster), or not a clean address: nothing to settle (tokensFor decides the burn)
        if (posterWord == 0 || posterWord >> 160 != 0) return 0;
        // window j's bit in its word: one shifted left by j's low eight bits, as intended
        // forge-lint: disable-next-line(incorrect-shift)
        uint256 bit = 1 << (j & 255);
        uint256 bits = _gridPaid[j >> 8];
        if (bits & bit != 0) return 0;
        _gridPaid[j >> 8] = bits | bit;
        // casting to 'uint160' is safe because the word's upper 96 bits were checked to be zero
        // forge-lint: disable-next-line(unsafe-typecast)
        address poster = address(uint160(posterWord));
        if (_neverPaid(poster)) return 0; // forfeited: the fee stays in the burn
        _owed[poster] += GRID_FEE;
        _creditedAt[poster] = SafeCastLib.toUint40(block.timestamp);
        emit GridFeeCredited(tau, poster, GRID_FEE);
        return GRID_FEE;
    }

    /// @dev The posters the vault never pays (their fee stays in the burn): the vault, the timelock (no governance
    ///      path takes the vault's HYPE), the token, the price source and the burner (contracts that never claim), DEAD,
    ///      and Multicall3 (anyone can make it claim). address(0) never reaches here.
    function _neverPaid(address a) internal view returns (bool) {
        return a == address(this) || a == TIMELOCK || a == _token || a == _priceSource || a == _burner || a == DEAD
            || a == MULTICALL3;
    }

    /// @dev The price source's quote for `ethIn`: a VIEW_GAS staticcall with an exact one-word reply. A revert, a
    ///      reply of any other length or a code-less source (address(0) included) is `NoPrice`.
    function _tokensFor(uint256 ethIn) internal view returns (uint256) {
        (bool ok, bool exceeded, bytes memory reply) =
            LibCall.tryStaticCall(_priceSource, VIEW_GAS, 32, abi.encodeCall(IBurnPrice.tokensFor, (ethIn)));
        if (!ok || exceeded || reply.length != 32) revert NoPrice();
        return abi.decode(reply, (uint256));
    }

    /// @dev Reverts `NoToken` before the token is set (a module bound to "no token" would stay mismatched once it is
    ///      set), else `TokenMismatch` unless the module answers `token()` with it.
    function _checkModule(address module) internal view {
        address token_ = _token;
        if (token_ == address(0)) revert NoToken();
        address moduleToken = _moduleToken(module);
        if (moduleToken != token_) revert TokenMismatch(moduleToken, token_);
    }

    /// @dev `module.token()` as a VIEW_GAS staticcall with an exact one-word reply holding a clean address; any
    ///      failure reads as address(0), which never matches a set token.
    function _moduleToken(address module) internal view returns (address moduleToken) {
        (bool ok, bool exceeded, bytes memory reply) =
            LibCall.tryStaticCall(module, VIEW_GAS, 32, abi.encodeWithSelector(IBurner.token.selector));
        if (ok && !exceeded && reply.length == 32) {
            uint256 word = abi.decode(reply, (uint256));
            // casting to 'uint160' is safe because the word's upper 96 bits are checked to be zero
            // forge-lint: disable-next-line(unsafe-typecast)
            if (word >> 160 == 0) moduleToken = address(uint160(word));
        }
    }

    function _checkTimelock() internal view {
        if (msg.sender != TIMELOCK) revert OnlyTimelock(msg.sender);
    }

    /// @dev Whether `token_` is a contract that answers `balanceOf(DEAD)` with exactly one word.
    function _answersBalanceOf(address token_) internal view returns (bool) {
        if (token_.code.length == 0) return false;
        (bool ok, bool exceeded, bytes memory reply) =
            LibCall.tryStaticCall(token_, VIEW_GAS, 32, abi.encodeCall(IBurnTokenBalance.balanceOf, (DEAD)));
        return ok && !exceeded && reply.length == 32;
    }

    /// @dev The lock always uses transient storage: Elysium and Robinhood Chain run Cancun's TSTORE and TLOAD (core.md
    ///      §1.1).
    function _useTransientReentrancyGuardOnlyOnMainnet() internal pure override returns (bool) {
        return false;
    }
}
