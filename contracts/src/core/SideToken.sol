// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {ERC20} from "solady/tokens/ERC20.sol";
import {LibString} from "solady/utils/LibString.sol";
import {IFactoryBase} from "../interfaces/IMarketFactory.sol";
import {ISideToken} from "../interfaces/ISideToken.sol";

/// @title SideToken
/// @notice One side's share of one market (UP or DOWN): a plain, freely transferable ERC-20 with 18 decimals and
///         EIP-2612 permit. Only its market mints, burns or pulls shares into custody. There are no hooks, fees,
///         pause, blacklist or admin.
/// @dev Implements every function, event and error of `ISideToken` (the ABI of record). It cannot inherit the
///      interface, because the interface redeclares Solady's `Transfer` and `Approval` events and Solidity rejects the
///      duplicate. The interface's events and errors are therefore used by qualified name, and
///      `test/unit/SideToken.t.sol::test_abiMatchesISideToken` checks at compile time that the selectors match.
///
///      Each listing deploys two clones of one implementation per factory, at CREATE2 addresses its salts fix, and
///      initializes them in the same transaction. A clone's runtime is the EIP-1167 proxy, but its creation code is
///      Solady's, not the EIP-1167 reference (`SideTokenClones`). The implementation is locked when it is constructed
///      (market = address(1)), so neither it nor a bound clone can be initialized again.
///
///      Epochs (fix round 4, core.md §5.12): a market rolls a side by deploying a further clone of this
///      implementation itself (CREATE2 from the market, a deterministic salt) and binding it to itself in
///      the same call. So initialize() also accepts a market binding a clone to itself, but only a market the factory
///      created (P1 follow-up: any contract could bind a clone of the verified implementation to itself and mint a
///      working lookalike named like a real side token). A token bound to M was initialized by the factory or by M,
///      and M is one of the factory's markets. The check reads the factory, never the Registry, since a roll happens
///      inside an execution (V2-26, I18).
///
///      Burns: only `burn` lowers the total supply, and it emits `Transfer(market, address(0), amount)`. Solady lets
///      a holder transfer to address(0) too. That emits `Transfer(holder, address(0), amount)`, leaves the total
///      supply alone and strands the shares at address(0), so an indexer counts a burn only when `from` is the market.
///
///      Storage (docs/design/core.md §3.2): Solady's hashed balance, allowance and nonce slots and its fixed
///      total-supply slot, plus slot 0 `address market · uint8 side`, slot 1 the packed name and slot 2 the packed
///      symbol (`LibString.packOne`, 1–31 bytes each). The permit domain hashes the stored name, which never changes
///      once set (D-30). Permit2's infinite allowance is off (D-24): no spender has a standing allowance.
contract SideToken is ERC20 {
    /// @notice initialize() arguments that would leave the token unusable for good: a zero market (the token could
    ///         be bound again), a side other than 0 (UP) or 1 (DOWN), or a name or symbol that is empty or longer
    ///         than 31 bytes (it would read back as the empty string).
    /// @dev Not in `ISideToken`. The factory only passes valid arguments, so this fires only on a factory bug.
    error BadParams();

    /// @dev The account allowed to initialize clones of this implementation: its deployer, the factory. Named in
    ///      SCREAMING_SNAKE_CASE as forge lint and core.md name immutables; Slither's mixedCase rule disagrees.
    // slither-disable-next-line naming-convention
    address internal immutable FACTORY;

    /// @dev Slot 0, low 160 bits. The only account that may mint, burn and pull. address(0) on a clone not yet
    ///      initialized; address(1) on the implementation.
    address internal _market;

    /// @dev Slot 0, bits 160–167. 0 = UP, 1 = DOWN.
    uint8 internal _side;

    /// @dev Slot 1. The ERC-20 name, packed by `LibString.packOne`.
    bytes32 internal _packedName;

    /// @dev Slot 2. The ERC-20 symbol, packed by `LibString.packOne`.
    bytes32 internal _packedSymbol;

    /// @dev Reverts `OnlyMarket(caller)` unless the caller is this token's market.
    modifier onlyMarket() {
        _checkMarket();
        _;
    }

    /// @notice Deploys the implementation. Its deployer becomes the factory, and the implementation itself is locked.
    constructor() {
        FACTORY = msg.sender;
        _market = address(1);
    }

    // ───────────────────────────── Sagitta ─────────────────────────────

    /// @notice One-shot, by the factory or by `market_` itself when the factory created it (an epoch roll): binds
    ///         this clone to its market, side and metadata.
    /// @param market_ The market that alone may mint, burn and pull.
    /// @param side_ 0 = UP, 1 = DOWN.
    /// @param name_ "Sagitta <SYM> UP" or "Sagitta <SYM> DOWN" (1–31 bytes).
    /// @param symbol_ "<SYM>UP" or "<SYM>DN" (1–31 bytes).
    function initialize(address market_, uint8 side_, string calldata name_, string calldata symbol_) external {
        if (msg.sender != FACTORY) {
            // an epoch roll: the market binds its own clone, and the factory vouches for the market (a trusted view
            // of our own factory, which has no admin)
            if (msg.sender != market_ || !IFactoryBase(FACTORY).isMarket(market_)) {
                revert ISideToken.OnlyFactory(msg.sender);
            }
        }
        if (_market != address(0)) revert ISideToken.AlreadyInitialized();
        bytes32 packedName = LibString.packOne(name_);
        bytes32 packedSymbol = LibString.packOne(symbol_);
        if (market_ == address(0) || side_ > 1 || packedName == bytes32(0) || packedSymbol == bytes32(0)) {
            revert BadParams();
        }
        _market = market_;
        _side = side_;
        _packedName = packedName;
        _packedSymbol = packedSymbol;
        emit ISideToken.Initialized(market_, side_, name_, symbol_);
    }

    /// @notice Market only: mints executed shares to `to`.
    /// @param to Recipient.
    /// @param amount Shares.
    function mint(address to, uint256 amount) external onlyMarket {
        _mint(to, amount);
    }

    /// @notice Market only: burns `amount` shares from the market's own balance.
    /// @param amount Shares.
    function burn(uint256 amount) external onlyMarket {
        _burn(msg.sender, amount);
    }

    /// @notice Market only: moves shares from `from` into market custody without an allowance. commitRedeem passes
    ///         from = msg.sender, so only a holder's own commit can move their shares.
    /// @param from Holder.
    /// @param amount Shares.
    function marketPull(address from, uint256 amount) external onlyMarket {
        _transfer(from, msg.sender, amount);
    }

    /// @notice The factory allowed to initialize clones of this implementation.
    /// @return The factory.
    function factory() external view returns (address) {
        return FACTORY;
    }

    /// @notice The market this token belongs to (address(1) on the implementation).
    /// @return The market.
    function market() external view returns (address) {
        return _market;
    }

    /// @notice 0 = UP, 1 = DOWN.
    /// @return The side.
    function side() external view returns (uint8) {
        return _side;
    }

    // ───────────────────────────── ERC-20 metadata ─────────────────────────────

    /// @notice The ERC-20 name, empty until initialized.
    /// @return The name.
    function name() public view override returns (string memory) {
        return LibString.unpackOne(_packedName);
    }

    /// @notice The ERC-20 symbol, empty until initialized.
    /// @return The symbol.
    function symbol() public view override returns (string memory) {
        return LibString.unpackOne(_packedSymbol);
    }

    /// @dev Permit2 gets no standing allowance (D-24). Solady's default would give it an infinite one from every
    ///      holder.
    function _givePermit2InfiniteAllowance() internal pure override returns (bool) {
        return false;
    }

    /// @dev The body of `onlyMarket`. On a clone not yet initialized the market is address(0), which never calls.
    function _checkMarket() internal view {
        if (msg.sender != _market) revert ISideToken.OnlyMarket(msg.sender);
    }
}
