// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

/// @title ISideToken
/// @notice One side's share of one market: a plain, freely transferable Solady ERC-20 (18 decimals) with EIP-2612
///         permit. Only its market mints, burns or moves shares into custody. No hooks, callbacks, pause or blacklist.
/// @dev An EIP-1167 clone of one implementation per factory, at a CREATE2 address its salt fixes. Solady's
///      Permit2 infinite allowance is turned off (`_givePermit2InfiniteAllowance()` returns false), so no standing
///      allowance exists for any holder. The implementation is locked at construction (market = address(1)).
interface ISideToken {
    // ───────────────────────────── ERC-20 / EIP-2612 ─────────────────────────────

    /// @notice Standard ERC-20 transfer event (mint: from = 0; burn: to = 0; commitRedeem custody: to = market; a
    ///         quarantined redeem's shares returned: from = market).
    /// @param from Sender.
    /// @param to Receiver.
    /// @param amount Shares.
    event Transfer(address indexed from, address indexed to, uint256 amount);

    /// @notice Standard ERC-20 approval event.
    /// @param owner Owner.
    /// @param spender Spender.
    /// @param amount Allowance.
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    function name() external view returns (string memory);

    function symbol() external view returns (string memory);

    function decimals() external view returns (uint8);

    function totalSupply() external view returns (uint256);

    function balanceOf(address owner) external view returns (uint256);

    function allowance(address owner, address spender) external view returns (uint256);

    function approve(address spender, uint256 amount) external returns (bool);

    function transfer(address to, uint256 amount) external returns (bool);

    function transferFrom(address from, address to, uint256 amount) external returns (bool);

    function nonces(address owner) external view returns (uint256);

    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;

    // forge-lint: disable-next-line(mixed-case-function)
    function DOMAIN_SEPARATOR() external view returns (bytes32);

    // ───────────────────────────── Sagitta ─────────────────────────────

    /// @notice The token was bound to its market.
    /// @param market The market.
    /// @param side 0 = UP, 1 = DOWN.
    /// @param name The ERC-20 name.
    /// @param symbol The ERC-20 symbol.
    event Initialized(address indexed market, uint8 side, string name, string symbol);

    /// @notice initialize() from anything but the factory, or the market being bound when the factory created it.
    /// @param caller The caller.
    error OnlyFactory(address caller);

    /// @notice mint, burn or marketPull from anything but the market.
    /// @param caller The caller.
    error OnlyMarket(address caller);

    /// @notice initialize() on a bound token or on the implementation.
    error AlreadyInitialized();

    /// @notice One-shot, in the creating transaction: by the factory (the implementation's immutable factory), or by
    ///         `market` binding a clone it deployed to itself (an epoch roll, core.md §5.12) when the factory created
    ///         that market (IFactoryBase.isMarket; P1 follow-up).
    /// @param market The market that alone may mint, burn and pull.
    /// @param side 0 = UP, 1 = DOWN.
    /// @param name "Sagitta <SYM> UP" or "Sagitta <SYM> DOWN" (31 bytes or fewer, stored packed).
    /// @param symbol "<SYM>UP" or "<SYM>DN".
    function initialize(address market, uint8 side, string calldata name, string calldata symbol) external;

    /// @notice The factory allowed to initialize clones of this implementation.
    /// @return The factory.
    function factory() external view returns (address);

    /// @notice The market this token belongs to.
    /// @return The market.
    function market() external view returns (address);

    /// @notice 0 = UP, 1 = DOWN.
    /// @return The side.
    function side() external view returns (uint8);

    /// @notice Market only: mint executed shares to `to`.
    /// @param to Recipient.
    /// @param amount Shares.
    function mint(address to, uint256 amount) external;

    /// @notice Market only: burn `amount` shares from the market's own balance, one redeem ticket per call, inside that
    ///         ticket's settlement (D-58).
    /// @param amount Shares.
    function burn(uint256 amount) external;

    /// @notice Market only: move shares from `from` into market custody without an allowance. commitRedeem passes
    ///         from = msg.sender, so only a holder's own commit can move their shares.
    /// @param from Holder.
    /// @param amount Shares.
    function marketPull(address from, uint256 amount) external;
}
