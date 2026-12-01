// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title IBurnVault
/// @notice Receives every market's accrued burn (and other house deposits). Each buyAndBurn spends
///         min(5% of the free balance, maxSpend), at most once per 60 s and only in the first 10 s of each 600 s
///         window, through a timelocked burner, and requires DEAD to gain at least max(the price source's floor, the
///         burner's minOut) of the token, which is set once. Before the spend it pays for the burn's own price: each
///         grid reading the price source used earns its poster gridFee() once, credited to owed() and claimed with
///         claim() (owner, 2026-11-08: "the burn vault pays for its own grid readings").
/// @dev The timelock names the burner, the price source and maxSpend (<= maxSpendCeiling(), a constructor value
///      fixed at deploy); gridFee() is a constructor value too. The deployer may set the token, the price source, the
///      burner and maxSpend once, before the seal, through the same checks (bootstrap(); owner, 2026-11-28: burns start
///      at launch). Nothing here reaches pot, escrow, owed or accrued HYPE of any market, and no redeem path calls the
///      vault. HYPE leaves the vault only as a buyAndBurn spend, sent to the burner, or as a poster's claim of the grid
///      fees credited to it; the free balance (balance - totalOwed) is what a spend is sized from, so it never spends a
///      credited fee. A credit left unclaimed for 90 days after the account's latest credit can be returned to the free
///      balance by anyone (expire()).
interface IBurnVault {
    event Deposited(address indexed from, uint256 amount);
    event TokenSet(address indexed token);
    event PriceSourceSet(address indexed source);
    event BurnerSet(address indexed burner);
    event MaxSpendSet(uint256 maxSpend);
    /// @notice The bootstrapper's power ended for good: after the launch setup (bootstrapped) or without one.
    event Sealed(bool bootstrapped);
    event BoughtAndBurned(
        address indexed caller,
        address indexed burner,
        uint256 ethSpent,
        uint256 burned,
        uint256 minOut,
        uint256 floorOut
    );
    /// @notice A buyAndBurn paid grid second `tau`'s reading: its poster is owed `amount` (gridFee()).
    event GridFeeCredited(uint256 indexed tau, address indexed poster, uint256 amount);
    /// @notice `account` claimed `amount` of its grid fees to `to`.
    event Claimed(address indexed account, address indexed to, uint256 amount);
    /// @notice `account`'s unclaimed grid fees, `amount`, returned to the burn after CREDIT_EXPIRY (expire()).
    event CreditExpired(address indexed account, uint256 amount);

    error OnlyTimelock(address caller);
    error NoBurner();
    error NoToken();
    error NoPrice();
    error Cooldown(uint256 readyAt);
    error BurnShort(uint256 burned, uint256 minOut);
    error NothingToSpend();
    error TokenAlreadySet(address token);
    error TokenMismatch(address moduleToken, address token);
    error OutOfBounds(bytes32 key);
    error BadFloorDiscount(uint256 bps);
    /// @notice buyAndBurn outside the first 10 s of a 600 s window; `nextOpen` is the next window's start (C3).
    error NotInWindow(uint256 nextOpen);
    /// @notice claim() by an account the vault owes nothing.
    error NothingOwed(address account);
    /// @notice claim() to address(0) or to the vault itself.
    error BadRecipient(address recipient);
    /// @notice expire() before CREDIT_EXPIRY has passed since the account's latest credit; `expiresAt` is when it may.
    error CreditNotExpired(address account, uint256 expiresAt);
    /// @notice bootstrap from anyone but the bootstrapper, or seal from anyone but the bootstrapper and the timelock.
    error NotBootstrapper(address caller);
    /// @notice bootstrap or seal after the seal: the bootstrapper's power is gone.
    error AlreadySealed();

    function deposit() external payable;

    function buyAndBurn() external returns (uint256 spent, uint256 burned);

    /// @notice The spend buyAndBurn would make now from the free balance (balance - totalOwed), ignoring the
    ///         cooldown, the burner, the price source and the grid fees that burn would credit first (at most
    ///         GRID_READINGS of them).
    function previewSpend() external view returns (uint256 spend);

    /// @notice Sends the caller's grid fees to `to` (not address(0) or the vault), all gas; NothingOwed when none.
    function claim(address to) external returns (uint256 amount);

    /// @notice Returns `account`'s grid fees to the burn (owed to 0, totalOwed down by it) once CREDIT_EXPIRY has
    ///         passed since its latest credit; NothingOwed when none, CreditNotExpired before. Anyone may call it.
    function expire(address account) external returns (uint256 amount);

    /// @notice The earliest second at or after now inside a burn window (now % 600 < 10) that the cooldown allows.
    function nextBurnWindow() external view returns (uint256 opensAt);

    function setToken(address token) external;

    function setPriceSource(address source) external;

    function setBurner(address burner) external;

    function setMaxSpend(uint256 maxSpend) external;

    // ── the launch setup (owner, 2026-11-28: burns start at launch) ──

    /// @notice The bootstrapper only, once, while unsealed: setToken, setPriceSource, setBurner and setMaxSpend through
    ///         the timelock setters' own internal paths, checks and events, in that order, then the seal in the same call
    ///         (Sealed(true)). One refused value reverts it all, seal included.
    function bootstrap(address token, address priceSource, address burner, uint256 maxSpend) external;

    /// @notice The bootstrapper or the timelock, while unsealed: ends the bootstrapper's power with no setup
    ///         (Sealed(false)), for a deployment whose burn the timelock sets up later, or as the timelock's recovery
    ///         should a deployment never seal.
    function seal() external;

    /// @notice Whether the bootstrapper's power has ended (bootstrap or seal ran). One-way.
    function isSealed() external view returns (bool);

    /// @notice The deployer named at construction: bootstrap or seal, once; nothing after the seal.
    function bootstrapper() external view returns (address);

    function timelock() external view returns (address);

    function token() external view returns (address);

    function priceSource() external view returns (address);

    function burner() external view returns (address);

    function maxSpend() external view returns (uint256);

    /// @notice MAX_SPEND_CEILING: the most setMaxSpend accepts, fixed at deploy (V2F-21).
    function maxSpendCeiling() external view returns (uint256);

    function floorDiscountBps() external view returns (uint16);

    function lastBurnAt() external view returns (uint40);

    function totals() external view returns (uint256 deposited, uint256 spent, uint256 burned);

    /// @notice GRID_FEE: what each grid reading a burn uses pays its poster, once; fixed at deploy, in
    ///         [MIN_GRID_FEE, MAX_GRID_FEE] = the Registry's proofFee bounds [2e13, 1e15].
    function gridFee() external view returns (uint256);

    /// @notice The grid fees `account` has been credited and not yet claimed.
    function owed(address account) external view returns (uint256);

    /// @notice The sum of owed() over every account: the part of the balance no spend may touch.
    function totalOwed() external view returns (uint256);

    /// @notice When expire(account) becomes possible: the account's latest credit time plus CREDIT_EXPIRY; 0 when it
    ///         is owed nothing.
    function creditExpiresAt(address account) external view returns (uint256);

    /// @notice Whether grid second `tau`'s reading is settled: its fee was credited, or forfeited to the burn because
    ///         its poster is one the vault never pays. Either way no later burn pays it again.
    function gridPaid(uint256 tau) external view returns (bool);
}

/// @title IBurnPrice
/// @notice The burn token's price from stored data only (rule zero), e.g. a V3Oracle reading of its pool (P4.4).
interface IBurnPrice {
    function token() external view returns (address);

    /// @return tokensAtTwap The token amount ethIn buys at the source's reading, before any discount.
    function tokensFor(uint256 ethIn) external view returns (uint256 tokensAtTwap);

    /// @notice The proven grid readings tokensFor uses now, for the vault to pay their posters: up to four grid
    ///         seconds (tau = j·600 - 1, the second before window j opens) and each one's poster as its oracle records
    ///         it (address(0) while it is not proven). A slot with tau 0 is unused; a source that uses no grid reading
    ///         returns zeros. Never reverts for a missing reading (tokensFor does). The vault pays only grid seconds of
    ///         the current window and the three before it, each once.
    function gridReadings() external view returns (uint256[4] memory taus, address[4] memory posters);
}

/// @title IBurner
/// @notice A timelocked module (or the launch setup's) that swaps HYPE for the token and sends it to DEAD (P4.4).
interface IBurner {
    function token() external view returns (address);

    function minOut(uint256 ethIn) external view returns (uint256);

    function burn(uint256 minOut_) external payable returns (uint256 burned);
}

/// @title IV4BurnPrice
/// @notice The house token's burn floor from four proven grid readings of its v4 pool (C3; core.md §7.2): the
///         readings of grid(j) = j·600 - 1 for the current window k and the three before it.
///         tokensFor = max(min(t(grid k), t(grid k-1)), t(median(grid k-1, k-2, k-3)) · 90%), where t(sqrtP) is what
///         ethIn buys at that price. Any of the four readings missing reverts Stale(tau). gridReadings() names the same
///         four seconds, grid(k - i) at index i, with their posters: the BurnVault pays each one gridFee() once.
interface IV4BurnPrice is IBurnPrice {
    error Stale(uint256 tau);
    /// @notice The oracle's pool is not native HYPE (currency0) against the token.
    error NotEthPool();

    /// @notice The lower proven sqrtPriceX96 of grid(k) and grid(k - 1), the pair behind the fresh floor term: the
    ///         proven term of V4Burner's price limit (C3a C1). One held push at either second cannot raise it.
    function freshSqrtP() external view returns (uint160);

    /// @notice grid(j) = j·600 - 1, the second before window j opens.
    function grid(uint256 j) external pure returns (uint256);

    function oracle() external view returns (address);
}

/// @title IV4Burner
/// @notice The BurnVault's v4 burn module (C3; core.md §7.2): exact-input HYPE -> token through the PoolManager, with
///         the swap's sqrtP limited to 15 bps below the higher of the proven fresh price (V4BurnPrice.freshSqrtP) and
///         the pool's live sqrtP, the whole output taken to DEAD. On Elysium the pool is the house token's Montra pool,
///         whose hook keeps its buy fee on the native leg; minOut allows for that fee as read at deployment.
interface IV4Burner is IBurner {
    event Burned(uint256 ethIn, uint256 tokensOut);

    error OnlyVault(address caller);
    error OnlyPoolManager(address caller);
    error Short(uint256 burned, uint256 minOut);
    /// @notice The price limit bound before the whole input was swapped: the spend would move sqrtP more than 15 bps,
    ///         or the live sqrtP is already at or below the limit (swapped 0: the price was pushed up before the burn).
    error Partial(uint256 swapped, uint256 ethIn);
    error NotEthPool();
    /// @notice The pool's hook did not answer its buy fee or its pool config as Montra's launch hook does.
    error BuyFeeUnreadable(address hook);
    /// @notice The pool's early-buy surcharge (Montra's anti-snipe window) runs until `until`: the buy fee is read only
    ///         after it, so the surcharge never sets the burner's allowance.
    error EarlyBuyWindow(uint256 until);
}
